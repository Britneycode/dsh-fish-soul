/**
 * test/memory-routes-and-ui-v2.mjs
 *
 * Phase 3A 路由 + UI 分块回归测试：
 *   1) GET /retrieval/state & POST /retrieval/config round-trip（graphEnabled / temporalEnabled / mmrEnabled + rerank，apiKey 掩码、部分保存、sameOrigin 403）
 *   2) GET /inspector/overview 返回 memoryLayer / confidence / eventAt / validFrom，且仅按当页 ID 查 vec 表（Audit Bug #5）
 *   3) GET /inspector/dossier 返回实体关系、时间线记忆、心智模型 observations/opinions 与热门实体列表（含 includeHistory=0）
 *   4) POST /inspector/recall-debug 返回 4 路评分拆解（bm25 / graph / temporal / matchedEntities / ftsUsed / rerankStatus）及 CSRF 保护
 *   5) buildPersonLines 私聊注入心智模型、群聊严禁注入（#492）
 *   6) lib/client.memory.js 在 VM + mocked __ModuleLoader__ 下可正常加载并导出 { RecallDebuggerPane, RetrievalV2Section }，
 *      且全部新 schema 键通过 scripts/pr-diff-hygiene.mjs 的 Rule A 入口检查。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import vm from 'node:vm';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-mem-v2-');
process.env.DSH_HOME = home;

const { openDatabase, writeVecMeta, setProfile } = await import('../lib/db.js');
const { registerRoutes, buildPersonLines } = await import('../lib/routes.js');
const { normalizeToBlob } = await import('../lib/retrieval.js');
const { debugRecall } = await import('../lib/behavior.js');
const { schemaUiViolations } = await import('../scripts/pr-diff-hygiene.mjs');

const db = openDatabase();
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

// 种子人物 + 记忆 + 向量 + 实体图
db.prepare(`
	INSERT INTO person (canonical_id, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at)
	VALUES ('alice', 'Alice', 'friend', 12, ?, ?)
`).run(NOW - 30 * DAY, NOW - 1000);

const insMem = db.prepare(`
	INSERT INTO memory (
		character_id, owner_id, channel, channel_id, kind, content, keywords,
		importance, emotion, created_at, updated_at, status, visibility,
		memory_layer, confidence, event_at, valid_from, valid_to
	) VALUES ('feiyu', 'user:alice', 'qq-private', 'private:alice', ?, ?, ?, ?, 0, ?, ?, ?, 'normal', ?, ?, ?, ?, ?)
`);

const m1 = Number(insMem.run('fact', 'Alice 养了一只橘猫叫团子', 'Alice 橘猫 团子', 4, NOW - 20 * DAY, NOW - 20 * DAY, 'superseded', 'experience', 0.9, NOW - 25 * DAY, NOW - 25 * DAY, NOW - 5 * DAY).lastInsertRowid);
const m2 = Number(insMem.run('fact', 'Alice 现在住在成都并和团子一起生活', 'Alice 成都 团子', 5, NOW - 2 * DAY, NOW - 2 * DAY, 'active', 'experience', 0.95, NOW - 3 * DAY, NOW - 3 * DAY, null).lastInsertRowid);
const m3 = Number(insMem.run('fact', 'Alice 很重视小动物的日常照顾', 'Alice 动物 照顾', 4, NOW - 1 * DAY, NOW - 1 * DAY, 'active', 'observation', 0.9, NOW - 1 * DAY, NOW - 1 * DAY, null).lastInsertRowid);
const m4 = Number(insMem.run('feeling', '我觉得 Alice 是个很细心的人', 'Alice 细心', 3, NOW - 1 * DAY, NOW - 1 * DAY, 'active', 'opinion', 0.85, NOW - 1 * DAY, NOW - 1 * DAY, null).lastInsertRowid);
const mOther = Number(insMem.run('fact', 'Alice 昨天喝了美式咖啡', 'Alice 美式 咖啡', 2, NOW - 1 * DAY, NOW - 1 * DAY, 'active', 'experience', 0.8, NOW - 1 * DAY, NOW - 1 * DAY, null).lastInsertRowid);

// 写入 vec（m2 为最新 generation=2，m3 为过期 generation=1，m4 无向量）
writeVecMeta(db, { model_id: 'fake-embed', dim: 2, generation_id: 2, status: 'ready', built_at: NOW }, NOW);
const insVec = db.prepare('INSERT OR REPLACE INTO vec (memory_id, model_id, dim, generation_id, blob) VALUES (?, ?, 2, ?, ?)');
insVec.run(m2, 'fake-embed', 2, normalizeToBlob([1, 0]));
insVec.run(m3, 'fake-embed', 1, normalizeToBlob([0.9, 0.1]));
insVec.run(mOther, 'fake-embed', 2, normalizeToBlob([0, 1]));

// 写入实体与关系三元组
const insEnt = db.prepare(`
	INSERT INTO entity (character_id, canonical_name, entity_type, aliases_json, summary, mention_count, created_at, updated_at)
	VALUES ('feiyu', ?, ?, ?, ?, ?, ?, ?)
`);
const eCat = Number(insEnt.run('团子', 'object', JSON.stringify(['小橘猫', '橘猫']), 'Alice 养的橘猫', 6, NOW - 25 * DAY, NOW - 1 * DAY).lastInsertRowid);
const eCity = Number(insEnt.run('成都', 'place', JSON.stringify(['蓉城']), 'Alice 现居城市', 3, NOW - 3 * DAY, NOW - 1 * DAY).lastInsertRowid);
const eOldCity = Number(insEnt.run('上海', 'place', JSON.stringify(['沪']), 'Alice 曾经居住的城市', 2, NOW - 25 * DAY, NOW - 5 * DAY).lastInsertRowid);

const insMe = db.prepare('INSERT INTO memory_entity (memory_id, entity_id, weight) VALUES (?, ?, ?)');
insMe.run(m1, eCat, 1.0);
insMe.run(m1, eOldCity, 0.8);
insMe.run(m2, eCat, 1.0);
insMe.run(m2, eCity, 1.0);

const insRel = db.prepare(`
	INSERT INTO entity_relation (character_id, subject_id, predicate, object_id, source_memory_id, confidence, valid_from, valid_to, created_at, updated_at)
	VALUES ('feiyu', ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
insRel.run(eCat, '曾经住在', eOldCity, m1, 0.8, NOW - 25 * DAY, NOW - 5 * DAY, NOW - 25 * DAY, NOW - 5 * DAY);
insRel.run(eCat, '现在住在', eCity, m2, 0.95, NOW - 3 * DAY, null, NOW - 3 * DAY, NOW - 3 * DAY);

let cfg = {
	embedding: { enabled: false, baseURL: '', apiKey: '', model: '', timeoutMs: 800 },
	retrieval: { fusionMethod: 'rrf', topK: 5, tokenBudget: 1200, channelScope: 'channel' },
	rerank: { enabled: false, baseURL: '', apiKey: '', model: '', timeoutMs: 800, topN: 15, weight: 0.6 }
};

const deps = {
	db,
	clock: { getRoleDateParts: () => ({ dateStr: '2027-01-15' }), now: () => NOW },
	embedder: { async embed(texts) { return { ok: true, vectors: texts.map(() => [1, 0]), latencyMs: 1 }; }, getConfig: () => cfg.embedding },
	embeddingCfg: () => cfg.embedding,
	worker: { coverageSnapshot: () => ({ totalActiveCount: 4, vectorizedCount: 3, isWorkerRunning: false }), enqueueRealtime: () => {}, lastError: null, lastProbeLatencyMs: 12 },
	life: { browseState: () => ({ count: 0 }), stateSnapshot: () => ({}), isDreamRunning: false },
	getConfig: () => cfg,
	saveConfig: (patch) => {
		cfg = {
			...cfg,
			...patch,
			embedding: { ...(cfg.embedding ?? {}), ...(patch.embedding ?? {}) },
			retrieval: { ...(cfg.retrieval ?? {}), ...(patch.retrieval ?? {}) },
			rerank: { ...(cfg.rerank ?? {}), ...(patch.rerank ?? {}) }
		};
	},
	log: () => {},
	gateway: { workspacePath: () => '/ws', listWorkspaces: () => [], isPaused: () => false },
	channel: { status: () => ({ connected: true }), restart() {} },
	bili: { status: () => ({ loggedIn: false }), restart() {} },
	biliClient: null,
	browser: null,
	biliSocial: null,
	douyin: { status: () => ({ running: false }) },
	douyinHost: { browsers: [], status: () => ({ state: 'stopped' }) },
	douyinBrowser: null,
	douyinSocial: null,
	debugRecall: (o) => debugRecall({ db, clock: deps.clock, embedder: deps.embedder, embeddingCfg: cfg.embedding, config: cfg.retrieval, ...o })
};

let handler = null;
registerRoutes({ effect: (fn) => fn(), webServer: { register: (o) => { handler = o.handler; } } }, deps);

const call = async (path, method = 'GET', body = null, headers = {}) => {
	let statusCode = 0;
	let out = '';
	const req = new Readable({ read() { this.push(body === null ? null : JSON.stringify(body)); if (body !== null) this.push(null); } });
	req.url = `/api/plugins/fish-soul${path}`;
	req.method = method;
	req.headers = headers;
	await handler(req, { writeHead: (code) => { statusCode = code; }, end: (t) => { out = t; } });
	return { status: statusCode, json: JSON.parse(out) };
};

// ── 1) GET /retrieval/state & POST /retrieval/config round-trip ──
{
	const st0 = await call('/retrieval/state');
	assert.equal(st0.status, 200);
	assert.equal(st0.json.config.graphEnabled, true);
	assert.equal(st0.json.config.temporalEnabled, true);
	assert.equal(st0.json.config.mmrEnabled, true);
	assert.equal(st0.json.rerank.enabled, false);
	assert.equal(st0.json.rerank.hasApiKey, false);
	assert.equal('apiKey' in st0.json.rerank, false, 'GET /retrieval/state 不得泄漏明文 rerank.apiKey');

	const save1 = await call('/retrieval/config', 'POST', {
		retrieval: { graphEnabled: false, temporalEnabled: true, mmrEnabled: false },
		rerank: {
			enabled: true,
			baseURL: 'https://api.example.com/v1/',
			apiKey: 'rk-secret-12345678',
			model: 'bge-reranker-v2-m3',
			timeoutMs: 99999,
			topN: 0,
			weight: 2.5
		}
	});
	assert.equal(save1.json.ok, true);

	const st1 = await call('/retrieval/state');
	assert.equal(st1.json.config.graphEnabled, false);
	assert.equal(st1.json.config.temporalEnabled, true);
	assert.equal(st1.json.config.mmrEnabled, false);
	assert.equal(st1.json.rerank.enabled, true);
	assert.equal(st1.json.rerank.baseURL, 'https://api.example.com/v1');
	assert.equal(st1.json.rerank.hasApiKey, true);
	assert.equal('apiKey' in st1.json.rerank, false, 'GET /retrieval/state 仍不得泄漏明文 rerank.apiKey');
	assert.match(st1.json.rerank.apiKeyMasked, /••/);
	assert.equal(st1.json.rerank.model, 'bge-reranker-v2-m3');
	assert.equal(st1.json.rerank.timeoutMs, 5000, 'timeoutMs 应被钳制到 5000');
	assert.equal(st1.json.rerank.topN, 1, 'topN 应被钳制到 1');
	assert.equal(st1.json.rerank.weight, 1, 'weight 应被钳制到 1');

	// 部分保存不冲掉现有字段（且空 apiKey 不覆盖已存密钥）
	const save2 = await call('/retrieval/config', 'POST', {
		topK: 7,
		rerank: { apiKey: '', topN: 20 }
	});
	assert.equal(save2.json.ok, true);
	const st2 = await call('/retrieval/state');
	assert.equal(st2.json.config.topK, 7);
	assert.equal(st2.json.config.graphEnabled, false);
	assert.equal(st2.json.config.mmrEnabled, false);
	assert.equal(st2.json.rerank.topN, 20);
	assert.equal(st2.json.rerank.hasApiKey, true, '空 apiKey 不得清空已存密钥');
	assert.equal(cfg.rerank.apiKey, 'rk-secret-12345678');

	// 跨站 POST 被 sameOrigin 拦截
	const xs = await call('/retrieval/config', 'POST', { retrieval: { graphEnabled: true } }, { 'sec-fetch-site': 'cross-site' });
	assert.equal(xs.status, 403);
	assert.equal(cfg.retrieval.graphEnabled, false);
	console.log('ok 1 /retrieval/state 与 /retrieval/config round-trip、掩码、部分保存与 CSRF 保护');
}

// ── 2) GET /inspector/overview 新字段与 targeted vec 查询 ──
{
	const origPrepare = db.prepare.bind(db);
	const vecSqls = [];
	db.prepare = (sql, ...args) => {
		if (/FROM\s+vec\b/i.test(sql)) vecSqls.push(String(sql));
		return origPrepare(sql, ...args);
	};
	let ov;
	try {
		ov = await call('/inspector/overview?ownerId=user:alice&limit=20');
	} finally {
		db.prepare = origPrepare;
	}
	assert.equal(ov.status, 200);
	assert.equal(ov.json.ok, true);
	assert.ok(vecSqls.length > 0, '应该执行了 vec 查询');
	for (const sql of vecSqls) {
		assert.match(sql, /WHERE\s+memory_id\s+IN\s*\(/i, `vec 查询必须限定当页 memory_id IN (...)，实际为：${sql}`);
	}
	const byId = new Map(ov.json.memories.map((m) => [m.id, m]));
	assert.equal(byId.get(m2).vecStatus, 'vectorized');
	assert.equal(byId.get(m2).memoryLayer, 'experience');
	assert.equal(byId.get(m2).eventAt, NOW - 3 * DAY);
	assert.equal(byId.get(m2).validFrom, NOW - 3 * DAY);
	assert.equal(byId.get(m3).vecStatus, 'stale');
	assert.equal(byId.get(m3).memoryLayer, 'observation');
	assert.equal(byId.get(m3).confidence, 0.9);
	assert.equal(byId.get(m4).vecStatus, 'unvectorized_compensated');
	assert.equal(byId.get(m4).memoryLayer, 'opinion');
	console.log('ok 2 /inspector/overview 暴露 memoryLayer/eventAt 且按当页 ID 精准查 vec');
}

// ── 3) GET /inspector/dossier 实体档案与心智模型 ──
{
	const dFull = await call('/inspector/dossier?name=%E5%B0%8F%E6%A9%98%E7%8C%AB&ownerId=user:alice&includeHistory=1');
	assert.equal(dFull.status, 200);
	assert.equal(dFull.json.ok, true);
	assert.equal(dFull.json.dossier.entity.canonical_name, '团子');
	assert.equal(dFull.json.dossier.relations.all.length, 2, 'includeHistory=1 应含当前和历史关系');
	assert.equal(dFull.json.dossier.memories.length, 2, '时间线应含 m1(superseded) 与 m2(active)');
	assert.ok(dFull.json.dossier.memories[0].effective_time <= dFull.json.dossier.memories[1].effective_time, '记忆须按时间升序排列');
	assert.equal(dFull.json.observations.length, 2, '应返回 Alice 的 observation 与 opinion');
	assert.deepEqual(new Set(dFull.json.observations.map((o) => o.memoryLayer)), new Set(['observation', 'opinion']));
	assert.ok(dFull.json.ownerEntities.some((e) => e.canonical_name === '团子'));
	assert.ok(dFull.json.entities.length >= 3, 'entities 应列出热门实体供 UI chip 展示');

	const dCur = await call('/inspector/dossier?name=%E5%9B%A2%E5%AD%90&includeHistory=0');
	assert.equal(dCur.json.dossier.relations.all.length, 1, 'includeHistory=0 仅返回当前有效关系');
	assert.equal(dCur.json.dossier.memories.length, 1, 'includeHistory=0 仅返回 active 记忆');
	console.log('ok 3 /inspector/dossier 返回实体关系、时间线记忆、心智模型与热门实体列表');
}

// ── 4) POST /inspector/recall-debug 4 路评分拆解 ──
{
	cfg.retrieval.graphEnabled = true;
	cfg.retrieval.temporalEnabled = true;
	cfg.retrieval.mmrEnabled = true;
	cfg.rerank.enabled = false;

	const xs = await call('/inspector/recall-debug', 'POST', { ownerId: 'user:alice', text: '团子' }, { 'sec-fetch-site': 'cross-site' });
	assert.equal(xs.status, 403);

	const dbg = await call('/inspector/recall-debug', 'POST', {
		ownerId: 'user:alice',
		text: '以前团子住在哪里',
		inGroup: false,
		channelId: 'private:alice',
		includeHistory: true
	});
	assert.equal(dbg.status, 200);
	assert.equal(dbg.json.ok, true);
	assert.equal(typeof dbg.json.ftsUsed, 'boolean');
	assert.ok(Array.isArray(dbg.json.matchedEntities));
	assert.ok(dbg.json.matchedEntities.some((e) => e?.name === '团子' || e?.canonical_name === '团子' || String(e).includes('团子')), '应命中实体 团子');
	assert.ok(dbg.json.recalled.length >= 1, '应至少召回一条团子相关记忆');
	const top = dbg.json.recalled[0];
	for (const k of ['bm25', 'vec', 'graph', 'temporal', 'score', 'memoryLayer', 'historical']) {
		assert.ok(k in top, `召回结果缺少字段 ${k}`);
	}
	assert.ok('rerankStatus' in dbg.json);
	console.log('ok 4 /inspector/recall-debug 返回完整 4 路拆解与 CSRF 保护');
}

// ── 5) buildPersonLines 私聊注入心智模型、群聊严禁注入（#492） ──
{
	setProfile(db, 'user:alice', { text: '老朋友，喜欢猫', by: 'dream', locked: false, updatedAt: NOW });
	const sp = { ownerId: 'user:alice', displayName: 'Alice', moodFresh: false };
	const privLines = buildPersonLines(db, {}, { moods: {} }, sp, NOW, false);
	assert.ok(privLines.some((l) => l.includes('[你对 Alice 的了解]')), '私聊应保留 profile 行');
	assert.ok(privLines.some((l) => l.includes('[你对 Alice 的印象与判断]') && (l.includes('[观察]') || l.includes('[看法]'))), '私聊应附加心智模型观察/看法');

	const grpLines = buildPersonLines(db, {}, { moods: {} }, sp, NOW, true);
	assert.equal(grpLines.some((l) => l.includes('[你对 Alice 的了解]')), false, '群聊严禁注入 profile.text');
	assert.equal(grpLines.some((l) => l.includes('[你对 Alice 的印象与判断]') || l.includes('[观察]') || l.includes('[看法]')), false, '群聊严禁注入心智模型观察/看法（#492）');
	console.log('ok 5 buildPersonLines 私聊注入心智模型、群聊严禁注入（#492）');
}

// ── 6) lib/client.memory.js VM 加载 + schema Rule A 检查 ──
{
	const src = readFileSync(new URL('../lib/client.memory.js', import.meta.url), 'utf8');
	let registered = null;
	const reactStub = {
		Fragment: Symbol('Fragment'),
		createElement: (...args) => ({ args }),
		useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
		useRef: (v) => ({ current: v }),
		useEffect: () => {},
		useCallback: (fn) => fn
	};
	const sandbox = {
		window: {
			__ModuleLoader__: {
				load: (spec) => { registered = spec; }
			}
		},
		URLSearchParams,
		Date,
		Number,
		String,
		Boolean,
		Math,
		Array,
		Object,
		console
	};
	vm.runInNewContext(src, sandbox, { filename: 'client.memory.js' });
	assert.ok(registered, 'client.memory.js 必须调用 window.__ModuleLoader__.load');
	assert.equal(registered.id, 'dsh-fish-soul');
	assert.equal(registered.chunk, 'client.memory.js');
	const mod = registered.factory((name) => {
		assert.equal(name, 'react', `client.memory.js 只能 require('react')，实际 require('${name}')`);
		return reactStub;
	});
	assert.equal(typeof mod.RecallDebuggerPane, 'function');
	assert.equal(typeof mod.RetrievalV2Section, 'function');

	// Rule A: 所有新增 schema 键必须在 client.memory.js 中同时具备父键与叶子键引用
	const newKeys = [
		'fishSoul.retrieval.graphEnabled',
		'fishSoul.retrieval.temporalEnabled',
		'fishSoul.retrieval.mmrEnabled',
		'fishSoul.rerank.enabled',
		'fishSoul.rerank.baseURL',
		'fishSoul.rerank.apiKey',
		'fishSoul.rerank.model',
		'fishSoul.rerank.timeoutMs',
		'fishSoul.rerank.topN',
		'fishSoul.rerank.weight'
	].map((p) => ({ path: p, file: 'lib/config-schema.js' }));
	const violations = schemaUiViolations({ addedKeys: newKeys, clientSources: { 'lib/client.memory.js': src } });
	assert.deepEqual(violations, [], `client.memory.js 未通过 Rule A schema 入口检查：${JSON.stringify(violations)}`);
	console.log('ok 6 lib/client.memory.js VM 加载成功、导出正确且通过 Rule A 检查');
}

// ── 7) 独立审计缺陷回归锁：dossier 隐私 / stale / rerank URL 与密钥 / recall-debug 状态码 / memory-edit v2 列 ──
{
	// 种子 Bob 私密记忆并挂到共享实体 成都
	db.prepare(`
		INSERT INTO person (canonical_id, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at)
		VALUES ('bob', 'Bob', 'acquaintance', 3, ?, ?)
	`).run(NOW - 10 * DAY, NOW - 1000);
	const mBob = Number(db.prepare(`
		INSERT INTO memory (
			character_id, owner_id, channel, channel_id, kind, content, keywords,
			importance, emotion, created_at, updated_at, status, visibility,
			memory_layer, confidence, event_at, valid_from, valid_to
		) VALUES ('feiyu', 'user:bob', 'qq-private', 'private:bob', 'fact', 'Bob 私密成都面试', 'Bob 成都 面试', 5, 0, ?, ?, 'active', 'private', 'experience', 0.9, ?, ?, NULL)
	`).run(NOW - DAY, NOW - DAY, NOW - DAY, NOW - DAY).lastInsertRowid);
	insMe.run(mBob, eCity, 1.0);
	insRel.run(eCity, 'Bob私密关系', eOldCity, mBob, 0.9, NOW - DAY, null, NOW - DAY, NOW - DAY);
	const aliceDossier = await call('/inspector/dossier?name=%E6%88%90%E9%83%BD&ownerId=user:alice&includeHistory=1');
	assert.equal(aliceDossier.status, 200);
	assert.equal(aliceDossier.json.dossier.memories.some((m) => String(m.content).includes('Bob 私密')), false, 'Alice 实体档案不得泄露 Bob 私密记忆');
	assert.equal(aliceDossier.json.dossier.relations.all.some((r) => r.predicate === 'Bob私密关系'), false, 'Alice 实体档案不得泄露 Bob 关系');

	// 部分保存 v2 / 尾斜杠不误触 stale
	writeVecMeta(db, { model_id: 'fake-embed', dim: 2, generation_id: 2, status: 'ready', built_at: NOW }, NOW);
	cfg.embedding.model = '';
	const partial = await call('/retrieval/config', 'POST', { retrieval: { graphEnabled: true } });
	assert.equal(partial.json.staleTriggered, false, '部分保存 v2 开关不得误触 stale');
	assert.equal(partial.json.vecMeta.status, 'ready');

	// rerank.baseURL 协议校验 + 换源清密钥 + clearApiKey + 非法数字保留旧值
	const badUrl = await call('/retrieval/config', 'POST', { rerank: { baseURL: 'javascript:alert(1)' } });
	assert.equal(badUrl.status, 400);
	await call('/retrieval/config', 'POST', { rerank: { baseURL: 'https://rr1.example.com/v1', apiKey: 'rr-orig-key', timeoutMs: 1234, topN: 22, weight: 0.77 } });
	await call('/retrieval/config', 'POST', { rerank: { timeoutMs: '', topN: 'NaN', weight: null } });
	assert.equal(cfg.rerank.timeoutMs, 1234);
	assert.equal(cfg.rerank.topN, 22);
	assert.equal(cfg.rerank.weight, 0.77);
	await call('/retrieval/config', 'POST', { rerank: { baseURL: 'https://rr2.example.com/v1' } });
	assert.equal(cfg.rerank.apiKey, '', 'rerank 换源未重填密钥时必须清空旧密钥');

	// recall-debug null body → 400
	const nullReq = new Readable({ read() { this.push('null'); this.push(null); } });
	nullReq.url = '/api/plugins/fish-soul/inspector/recall-debug';
	nullReq.method = 'POST';
	nullReq.headers = {};
	let nullCode = 0;
	await handler(nullReq, { writeHead: (c) => { nullCode = c; }, end: () => {} });
	assert.equal(nullCode, 400);

	// memory-edit 保留 v2 列并同步 FTS；memory-add / forget 同步 FTS
	const editRes = await call('/inspector/memory-edit', 'POST', { id: m3, content: 'Alice 对小动物特别细心照顾' });
	assert.equal(editRes.json.ok, true);
	const editedRow = db.prepare('SELECT memory_layer, confidence, event_at, valid_from FROM memory WHERE id = ?').get(editRes.json.id);
	assert.equal(editedRow.memory_layer, 'observation');
	assert.equal(editedRow.confidence, 0.9);
	assert.ok(db.prepare('SELECT 1 FROM memory_fts WHERE rowid = ?').get(editRes.json.id), 'memory-edit 新行必须同步 FTS');
	console.log('ok 7 独立审计缺陷回归锁（dossier 隐私 / stale / rerank 安全 / edit v2 列与 FTS）通过');
}

// ── 8) PR #567 回归：rerank.baseURL 非法不触发 stale；UI 渲染 outdated+superseded 历史标签与延迟保存 rerank.enabled ──
{
	writeVecMeta(db, { model_id: 'fake-embed', dim: 2, generation_id: 2, status: 'ready', built_at: NOW }, NOW);
	cfg.embedding.baseURL = 'https://emb-old.example.com/v1';
	const badWithEmb = await call('/retrieval/config', 'POST', {
		baseURL: 'https://emb-new.example.com/v1',
		rerank: { baseURL: 'javascript:alert(1)' }
	});
	assert.equal(badWithEmb.status, 400);
	assert.equal(db.prepare('SELECT status FROM vec_meta WHERE id = 1').get().status, 'ready', '400 校验失败不得把 vec_meta 标为 stale');

	// 重新加载 client.memory.js 并用最小 React hooks 驱动组件行为
	const src = readFileSync(new URL('../lib/client.memory.js', import.meta.url), 'utf8');
	let registered = null;
	const stateSlots = [];
	let stateCursor = 0;
	const makeHooks = () => ({
		Fragment: Symbol('Fragment'),
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
		useState: (init) => {
			const idx = stateCursor++;
			if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init;
			const set = (v) => { stateSlots[idx] = typeof v === 'function' ? v(stateSlots[idx]) : v; };
			return [stateSlots[idx], set];
		},
		useRef: (v) => {
			const idx = stateCursor++;
			if (!(idx in stateSlots)) stateSlots[idx] = { current: v };
			return stateSlots[idx];
		},
		useEffect: () => {},
		useCallback: (fn) => fn
	});
	const reactStub = makeHooks();
	vm.runInNewContext(src, {
		window: { __ModuleLoader__: { load: (spec) => { registered = spec; } } },
		URLSearchParams, Date, Number, String, Boolean, Math, Array, Object, console
	}, { filename: 'client.memory.js' });
	const mod = registered.factory(() => reactStub);

	const ui = {
		h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
		Group: (props, ...children) => ({ type: 'Group', props, children }),
		Row: (props, ...children) => ({ type: 'Row', props, children }),
		Input: (props) => ({ type: 'Input', props }),
		Num: (props) => ({ type: 'Num', props }),
		Secret: (props) => ({ type: 'Secret', props }),
		Switch: (props) => ({ type: 'Switch', props }),
		Button: (props, ...children) => ({ type: 'Button', props, children }),
		Tag: (text, tone) => ({ type: 'Tag', text, tone }),
		Pill: (props) => ({ type: 'Pill', props }),
		Muted: (text) => ({ type: 'Muted', text }),
		Select: (props, ...children) => ({ type: 'Select', props, children }),
		Fold: (props, ...children) => ({ type: 'Fold', props, children }),
		Notice: (props) => ({ type: 'Notice', props }),
		Empty: (props) => ({ type: 'Empty', props }),
		Skeleton: (props) => ({ type: 'Skeleton', props }),
		useForm: (_data, init) => {
			const idx = stateCursor++;
			if (!(idx in stateSlots)) stateSlots[idx] = init();
			const setForm = (v) => { stateSlots[idx] = typeof v === 'function' ? v(stateSlots[idx]) : v; };
			return [stateSlots[idx], setForm, (p) => setForm((f) => ({ ...f, ...p }))];
		}
	};
	const collect = (node, pred, out = []) => {
		if (!node || typeof node !== 'object') return out;
		if (Array.isArray(node)) { for (const c of node) collect(c, pred, out); return out; }
		if (pred(node)) out.push(node);
		if (node.children) collect(node.children, pred, out);
		return out;
	};

	// (a) outdated + superseded 在档案时间线中渲染 "历史" 标签
	stateSlots.length = 0;
	stateCursor = 0;
	stateSlots[0] = [{ ownerId: 'user:alice', displayName: 'Alice' }]; // persons
	stateSlots[2] = 'user:alice'; // ownerId
	stateSlots[12] = { // dossierData
		entities: [], ownerEntities: [], observations: [],
		dossier: {
			entity: { id: 1, entity_type: 'place', canonical_name: '成都', mention_count: 1, aliases: [] },
			relations: { all: [] },
			memories: [
				{ id: 10, content: '旧地址记忆', status: 'outdated', invalid_kind: 'superseded', effective_time: NOW - DAY },
				{ id: 11, content: '纠错记忆', status: 'outdated', invalid_kind: 'corrected', effective_time: NOW - DAY }
			]
		}
	};
	const paneTree = mod.RecallDebuggerPane({ api: async () => ({ ok: true }), notify: () => {}, ui, goSetting: () => {} });
	const historyTags = collect(paneTree, (n) => n.type === 'Tag' && n.text === '历史');
	assert.equal(historyTags.length, 1, '仅 outdated+superseded 渲染「历史」标签，outdated+corrected 不渲染');

	// (b) rerankEnabled 开启但仅填 baseURL 失焦时不得落库 enabled: true；两项齐备后才落库 enabled: true
	const posts = [];
	const apiStub = async (method, path, body) => { posts.push({ method, path, body }); return { ok: true }; };
	stateSlots.length = 0;
	const renderV2 = () => {
		stateCursor = 0;
		return mod.RetrievalV2Section({
			api: apiStub,
			data: { config: { graphEnabled: true, temporalEnabled: true, mmrEnabled: true }, rerank: { enabled: false, baseURL: '', model: '' } },
			refresh: () => {},
			notify: () => {},
			ui
		});
	};
	let tree = renderV2();
	const rerankSwitch = collect(tree, (n) => (n.type === 'Switch' || n.type === ui.Switch) && n.props?.label === '启用远程 Rerank 重排')[0];
	rerankSwitch.props.onChange(true);
	assert.equal(posts.length, 0, '缺 baseURL/model 时开启开关只本地展开，不立刻 POST');

	tree = renderV2();
	const baseInput = collect(tree, (n) => n.type === 'Input' && String(n.props?.placeholder ?? '').includes('https://'))[0];
	baseInput.props.onChange({ target: { value: 'https://rr.example.com/v1' } });
	tree = renderV2();
	const baseInput2 = collect(tree, (n) => n.type === 'Input' && String(n.props?.placeholder ?? '').includes('https://'))[0];
	await baseInput2.props.onBlur();
	assert.equal(posts.length, 1);
	assert.equal(posts[0].body.rerank.enabled, false, 'model 仍为空时失焦 baseURL 不得落库 rerank.enabled: true');

	tree = renderV2();
	const modelInput = collect(tree, (n) => n.type === 'Input' && String(n.props?.placeholder ?? '').includes('bge-reranker'))[0];
	modelInput.props.onChange({ target: { value: 'bge-reranker-v2-m3' } });
	tree = renderV2();
	const modelInput2 = collect(tree, (n) => n.type === 'Input' && String(n.props?.placeholder ?? '').includes('bge-reranker'))[0];
	await modelInput2.props.onBlur();
	assert.equal(posts.length, 2);
	assert.equal(posts[1].body.rerank.enabled, true, 'baseURL 与 model 均非空后失焦才落库 rerank.enabled: true');

	console.log('ok 8 PR #567 回归：400 不置 stale、UI 历史标签与 rerank 延迟持久化');
}

console.log('memory-routes-and-ui-v2 ok');
