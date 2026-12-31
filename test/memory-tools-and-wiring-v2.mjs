// Agent 记忆工具 v2 + 启动接线：remember/recall/memory_dossier 行为，以及真实 apply() 装配。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
import { assertWire } from './_wire.mjs';
import { createStrictSchemastery } from './check-schemastery-contract.mjs';

process.env.DSH_HOME = tmpHome('dsh-memory-tools-v2-');
process.env.DSH_HOST_MODULES = '';

const { openDatabase, ensureMasterPerson, resolveOrCreatePerson, insertChatSession, setProfile } = await import('../lib/db.js');
const { registerExtraTools } = await import('../lib/index-tools.js');
const { MEMORY_TOOLS } = await import('../lib/gateway-session.js');
const { fishSoulConfigSchema } = await import('../lib/config-schema.js');
const { insertMemory, nearDuplicateSync, memoryExpirationAt } = await import('../lib/soul-memory.js');
const { tokenizeForBm25 } = await import('../lib/segment.js');
const { parseEventDateText } = await import('../lib/memory-temporal.js');
const { upsertEntity, linkMemoryEntity, upsertEntityRelation } = await import('../lib/memory-graph.js');
const { recall, recallSync } = await import('../lib/retrieval.js');
const { apply, testHooks } = await import('../lib/index.js');

const ok = (m) => console.log('✓', m);
const db = openDatabase();
const now = Date.parse('2026-12-20T12:00:00+08:00');
const clock = { now: () => now };

function registerTools(session, extra = {}) {
	const tools = {};
	registerExtraTools({
		effect: (fn) => fn(),
		tools: { register: (def) => { tools[def.name] = def; return () => {}; } }
	}, {
		defineTool: (d) => d,
		objectSchema: (p) => ({ type: 'object', properties: p }),
		clock, db, life: { armPendingAlarm() {} }, worker: { enqueueRealtime() {} }, embedder: {},
		embeddingCfg: () => ({ enabled: false }),
		retrievalCfg: () => ({ topK: 8, tokenBudget: 1200, channelScope: 'channel', graphEnabled: true, temporalEnabled: true, mmrEnabled: true }),
		memoryLabel: (m) => `-${m.content}`,
		nearDuplicateSync, tokenizeForBm25, parseRoleIso: () => null,
		sessionForTool: () => session,
		UNKNOWN_OWNER: 'user:unknown',
		recall: extra.recall ?? (async (opts) => recall({ ...opts, embedder: { embed: async () => null }, embeddingCfg: { enabled: false } })),
		reinforce() {}, gateway: null, douyinSocial: null, getConfig: () => ({}),
		webConfig: () => ({ enabled: false }), ownSearchReady: () => false,
		runWebSearch: async () => '', formatSearch: () => '',
		relaySenderId: () => '', parseRelayTarget: () => ({ ok: false, error: '' }), log: () => {},
		RELAY_TOOL: 'send_elsewhere', RELAY_FRIEND_TOOL: 'relay_to_friend',
		DOUYIN_VIDEO_TOOL: 'make_douyin_video', DOUYIN_NOTE_TOOL: 'make_douyin_note', OWN_WEB_TOOL: 'fish_search',
		...extra
	});
	return tools;
}

const master = ensureMasterPerson(db, now);
const masterOwner = `user:${master.canonical_id}`;
const guest = resolveOrCreatePerson(db, { qqUin: '20002', nickname: '阿二', nowMs: now, masterQqUin: '10001' });
const guestOwner = `user:${guest.canonical_id}`;

const dmSession = {
	ownerId: masterOwner, person: master, query: '记一下', displayName: master.display_name,
	channel: 'qq-private', channelId: 'private:10001'
};
const groupSession = {
	ownerId: guestOwner, person: guest, query: '群里说', displayName: '阿二',
	channel: 'qq-group', channelId: 'group:777'
};

// ── remember：eventAt / expiresAt / entities / self / FTS ──
{
	const tools = registerTools(dmSession);
	assert.equal(tools.remember.parameters.properties.eventAt.type, 'string');
	assert.equal(tools.remember.parameters.properties.entities.type, 'array');
	const r = await tools.remember.execute({
		content: '土豆三月去医院打疫苗', kind: 'event', importance: 3,
		eventAt: '2026-03-14', expiresAt: '2026-12-31', entities: ['土豆', '宠物医院']
	}, { agent: { id: 'dm' } });
	assert.match(r, /^已记住 #\d+。$/, `remember 返回串必须向后兼容，实际：${r}`);
	const id = Number(/#(\d+)/.exec(r)?.[1]);
	const row = db.prepare('SELECT owner_id, event_at, valid_from, expires_at, memory_layer FROM memory WHERE id = ?').get(id);
	assert.equal(Number(row.event_at), parseEventDateText('2026-03-14', now));
	assert.equal(Number(row.valid_from), parseEventDateText('2026-03-14', now));
	assert.equal(Number(row.expires_at), memoryExpirationAt('2026-12-31', now));
	assert.equal(db.prepare('SELECT 1 FROM memory_fts WHERE rowid = ?').get(id) !== undefined, true, 'remember 后 memory_fts 必须立刻可见');
	const linked = db.prepare('SELECT e.canonical_name FROM memory_entity me JOIN entity e ON e.id = me.entity_id WHERE me.memory_id = ?').all(id).map((x) => x.canonical_name);
	assert.equal(linked.includes('土豆') && linked.includes('宠物医院'), true, `实体应挂上土豆和宠物医院，实际 ${JSON.stringify(linked)}`);
	ok('remember 写入 eventAt / expiresAt / entities，并立刻同步 memory_fts');

	const selfOk = await tools.remember.execute({ content: '我答应周末去喂猫', kind: 'event', self: true }, { agent: { id: 'dm' } });
	assert.match(selfOk, /^已记住 #\d+。$/);
	const selfId = Number(/#(\d+)/.exec(selfOk)?.[1]);
	const selfRow = db.prepare('SELECT owner_id, memory_layer FROM memory WHERE id = ?').get(selfId);
	assert.equal(selfRow.owner_id, 'self');
	assert.equal(selfRow.memory_layer, 'experience');
	const cap = await tools.remember.execute({ content: '我没有识图能力', kind: 'fact', self: true }, { agent: { id: 'dm' } });
	assert.match(cap, /能力|过期|先不记/);
	assert.equal(db.prepare("SELECT COUNT(*) n FROM memory WHERE content = '我没有识图能力'").get().n, 0);
	ok('remember self:true 写入 experience；能力断言被拒绝');
}

// ── recall：timeRange / entity / includeHistory / rerank 透传 ──
{
	const owner = masterOwner;
	const current = insertMemory(db, null, {
		ownerId: owner, channel: 'qq-private', channelId: 'private:10001', kind: 'fact',
		content: '现在养的猫叫土豆', importance: 3, entities: ['土豆']
	}, now);
	const superseded = insertMemory(db, null, {
		ownerId: owner, channel: 'qq-private', channelId: 'private:10001', kind: 'fact',
		content: '以前养的猫叫橘座', importance: 3, entities: ['土豆']
	}, now - 86400_000);
	db.prepare("UPDATE memory SET status = 'superseded', invalid_kind = 'superseded', valid_to = ? WHERE id = ?").run(now, superseded);
	const corrected = insertMemory(db, null, {
		ownerId: owner, channel: 'qq-private', channelId: 'private:10001', kind: 'fact',
		content: '记错过的猫名其实是错的', importance: 2
	}, now - 90000_000);
	db.prepare("UPDATE memory SET status = 'superseded', invalid_kind = 'corrected', valid_to = ? WHERE id = ?").run(now, corrected);
	insertMemory(db, null, {
		ownerId: owner, channel: 'qq-private', channelId: 'private:10001', kind: 'event',
		content: '上个月带土豆去打疫苗', importance: 3, eventAt: '2026-11-12', entities: ['土豆']
	}, now);

	let seen = null;
	const tools = registerTools(dmSession, {
		recall: async (opts) => {
			seen = opts;
			return recall({ ...opts, embedder: { embed: async () => null }, embeddingCfg: { enabled: false } });
		},
		rerankClient: { async rerank() { return { ok: false, reason: 'disabled', scores: null }; } },
		rerankCfg: () => ({ enabled: false })
	});
	assert.equal(tools.recall.parameters.properties.timeRange.type, 'string');
	const plain = await tools.recall.execute({ query: '土豆' }, { agent: { id: 'dm' } });
	assert.equal(seen.includeHistory, false);
	assert.equal(seen.timeRange, null);
	assert.ok(seen.rerankClient, 'recall 必须把 rerankClient 传下去');
	assert.equal(typeof seen.rerankCfg, 'object');
	assert.match(plain, /现在养的猫叫土豆/);
	assert.doesNotMatch(plain, /以前养的猫叫橘座/);

	const hist = await tools.recall.execute({ query: '橘座', includeHistory: true }, { agent: { id: 'dm' } });
	assert.equal(seen.includeHistory, true);
	assert.match(hist, /以前养的猫叫橘座/);
	const correctedOut = await tools.recall.execute({ query: '记错过的猫名', includeHistory: true }, { agent: { id: 'dm' } });
	assert.doesNotMatch(correctedOut, /记错过的猫名其实是错的/);

	const timed = await tools.recall.execute({ query: '土豆', timeRange: '上个月' }, { agent: { id: 'dm' } });
	assert.equal(seen.timeRange, '上个月');
	assert.match(timed, /上个月带土豆去打疫苗/);

	const byEntity = await tools.recall.execute({ query: '近况', entity: '土豆' }, { agent: { id: 'dm' } });
	assert.equal(seen.entity, '土豆');
	assert.match(byEntity, /土豆/);
	ok('recall 透传 timeRange / entity / includeHistory / rerank，历史含 superseded 不含 corrected');
}

// ── memory_dossier：私聊档案、群聊隔离、未知实体 ──
{
	const pet = upsertEntity(db, { name: '土豆', type: 'pet', summary: '家里的橘猫' }, now);
	const clinic = upsertEntity(db, { name: '宠物医院', type: 'place' }, now);
	const dmMem = insertMemory(db, null, {
		ownerId: masterOwner, channel: 'qq-private', channelId: 'private:10001', kind: 'event',
		content: '三月十四带土豆去宠物医院', importance: 3, eventAt: '2026-03-14', entities: ['土豆']
	}, now);
	linkMemoryEntity(db, dmMem, pet.id);
	upsertEntityRelation(db, { subjectId: pet.id, predicate: '去过', objectId: clinic.id, sourceMemoryId: dmMem }, now);
	insertMemory(db, null, {
		ownerId: masterOwner, channel: 'qq-private', channelId: 'private:10001', kind: 'feeling',
		content: '主人最近很依赖土豆陪着', importance: 3, memoryLayer: 'observation'
	}, now);
	setProfile(db, masterOwner, { text: '主人把土豆当家人', by: 'dream', locked: false, updatedAt: now });
	const privateMem = insertMemory(db, null, {
		ownerId: guestOwner, channel: 'qq-private', channelId: 'private:20002', kind: 'fact',
		content: '阿二私下说土豆其实是别人的猫', importance: 3, private: true, entities: ['土豆']
	}, now);
	linkMemoryEntity(db, privateMem, pet.id);
	const otherMem = insertMemory(db, null, {
		ownerId: guestOwner, channel: 'qq-private', channelId: 'private:20002', kind: 'fact',
		content: '阿二自己的秘密不该给主人看', importance: 3, entities: ['土豆']
	}, now);
	linkMemoryEntity(db, otherMem, pet.id);

	const dmTools = registerTools({ ...dmSession, displayName: '主人' });
	const dmOut = await dmTools.memory_dossier.execute({ query: '土豆' }, { agent: { id: 'dm' } });
	assert.match(dmOut, /土豆/);
	assert.match(dmOut, /去过/);
	assert.match(dmOut, /三月十四带土豆去宠物医院/);
	assert.ok(dmOut.length <= 2400);

	const personOut = await dmTools.memory_dossier.execute({ query: '主人' }, { agent: { id: 'dm' } });
	assert.match(personOut, /主人最近很依赖土豆陪着|主人把土豆当家人/);
	ok('memory_dossier 私聊返回实体关系、时间线与心智印象');

	const groupTools = registerTools(groupSession);
	const groupOut = await groupTools.memory_dossier.execute({ query: '土豆' }, { agent: { id: 'g' } });
	assert.doesNotMatch(groupOut, /阿二私下说土豆其实是别人的猫/);
	assert.doesNotMatch(groupOut, /主人最近很依赖土豆陪着/);
	assert.doesNotMatch(groupOut, /主人把土豆当家人/);
	const groupPerson = await groupTools.memory_dossier.execute({ query: '阿二' }, { agent: { id: 'g' } });
	assert.doesNotMatch(groupPerson, /主人最近很依赖土豆陪着|主人把土豆当家人/);
	ok('memory_dossier 群聊不泄露私密记忆与心智印象（#492）');

	const strangerTools = registerTools({
		ownerId: masterOwner, person: master, query: '', displayName: '主人',
		channel: 'qq-private', channelId: 'private:10001'
	});
	const leak = await strangerTools.memory_dossier.execute({ query: '土豆' }, { agent: { id: 'dm' } });
	assert.doesNotMatch(leak, /阿二自己的秘密不该给主人看/);
	ok('memory_dossier 不返回其他用户的私聊记忆');

	const unknown = await dmTools.memory_dossier.execute({ query: '不存在的实体XYZ' }, { agent: { id: 'dm' } });
	assert.equal(unknown, '没有找到关于「不存在的实体XYZ」的档案或记忆。');
	ok('memory_dossier 未知实体返回明确空结果');
}

// ── schema 默认值 ──
{
	const schema = fishSoulConfigSchema(createStrictSchemastery());
	assert.equal(schema.__shape.retrieval.__shape.graphEnabled.__def, true);
	assert.equal(schema.__shape.retrieval.__shape.temporalEnabled.__def, true);
	assert.equal(schema.__shape.retrieval.__shape.mmrEnabled.__def, true);
	assert.equal(schema.__shape.rerank.__shape.enabled.__def, false);
	assert.equal(schema.__shape.memory.__shape.transcriptReview.__def, true);
	ok('config-schema 默认 graph/temporal/mmr 开、rerank 关、transcriptReview 开');
}

assert.equal(MEMORY_TOOLS.includes('memory_dossier'), true, 'MEMORY_TOOLS 必须包含 memory_dossier');
ok('MEMORY_TOOLS 含 memory_dossier');

db.close();

// ── 真实 apply() 接线 ──
{
	const handlers = new Map();
	const registered = new Map();
	const effects = [];
	const ctx = {
		logger: { info() {}, warn() {}, error() {} },
		effect(fn) { const off = fn(); effects.push(off); return () => {}; },
		get(name) {
			if (name === 'agents') return {};
			if (name === 'workspaceRegistry') return {};
			return undefined;
		},
		tools: {
			register(def) { registered.set(def.name, def); return () => registered.delete(def.name); },
			guard() { return () => {}; }
		},
		systemPrompt: { section() { return () => {}; }, context() { return () => {}; } },
		on(name, fn) { handlers.set(name, fn); return () => {}; },
		webServer: { register() { return () => {}; } }
	};
	await apply(ctx, { masterQqUin: '10001', update: { enabled: false }, backup: { enabled: false }, chatArchive: { enabled: false } });
	assert.ok(registered.has('memory_dossier'), '真实插件必须注册 memory_dossier');
	assert.ok(handlers.has('agent/turn/start'), '必须挂上 agent/turn/start 以等待向量预取');
	assert.equal(typeof handlers.get('agent/inbox/inserted'), 'function', 'inbox 登记仍是同步钩子');

	const liveDb = testHooks.gateway.db;
	const owner = 'user:master';
	insertMemory(liveDb, null, {
		ownerId: owner, channel: 'qq-private', channelId: 'private:10001', kind: 'fact',
		content: '主人这边的吉他课', importance: 3
	}, Date.now());
	insertMemory(liveDb, null, {
		ownerId: owner, channel: 'qq-group', channelId: 'group:777', kind: 'fact',
		content: '群里才说的吉他比赛', importance: 3
	}, Date.now());
	const related = await testHooks.soul.digester.related(owner, '吉他', 'private:10001');
	assert.ok(related.some((m) => String(m.content).includes('主人这边的吉他课')), '本通道记忆应进入 related');
	assert.equal(related.some((m) => String(m.channel_id) === 'group:777'), false, 'related 不得串到其他通道');
	ok('真实 apply：memory_dossier 已注册，ChatDigester.related 按 channelId 隔离');

	await assertWire({
		run: async () => testHooks.soul.digester.related(owner, '吉他', 'private:10001'),
		target: () => testHooks.soul.digester,
		method: 'related',
		pick: (rows) => (rows ?? []).map((m) => m.channel_id).sort().join(','),
		why: 'ChatDigester.related 必须按通道取记忆'
	});
	ok('assertWire 证明 digester.related 接线仍被走到');

	for (const dispose of effects.reverse()) {
		try { await dispose?.(); } catch { /* 测试收尾忽略清理异常 */ }
	}
}

console.log('\n全部通过：记忆工具 v2 与启动接线。');
