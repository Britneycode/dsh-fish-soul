// #547：记忆召回默认严格按会话隔离（#492），可选私聊跨通道共享（retrieval.channelScope: 'channel' | 'private-shared'）。
// 即使开启 'private-shared'，群聊仍严格隔离、不泄露私聊；也不放宽 about / self+private 日记 / 他人 / 空 channel_id。
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-547-');
process.env.DSH_HOME = home;

const { openDatabase, writeVecMeta } = await import('../lib/db.js');
const { recall, recallSync, vectorRanks, excludedMemories, normalizeToBlob, normalizeChannelScope } = await import('../lib/retrieval.js');
const { buildMemoryLines, registerRoutes } = await import('../lib/routes.js');
const { debugRecall } = await import('../lib/behavior.js');
const { tokenizeForBm25 } = await import('../lib/segment.js');

const db = openDatabase();
const NOW = 1_800_000_000_000;
const W = '杨枝甘露';

const insMem = db.prepare(`
	INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
	                    created_at, updated_at, status, visibility, about)
	VALUES ('feiyu', ?, ?, ?, 'fact', ?, ?, 3, 0, ?, ?, 'active', ?, ?)`);
const mem = (owner, channel, channelId, content, visibility = 'normal', about = null) =>
	Number(insMem.run(owner, channel, channelId, `${W} ${content}`, tokenizeForBm25(W), NOW - 1000, NOW - 1000, visibility, about).lastInsertRowid);

// Alice 在多个通道的记忆 + 对照组
const mAliceQqNorm = mem('user:alice', 'qq-private', 'private:123', 'A QQ 私聊 normal');
const mAliceQqPriv = mem('user:alice', 'qq-private', 'private:123', 'A QQ 私聊 private', 'private');
const mAliceBili = mem('user:alice', 'bili-private', 'bili:123', 'A B站私信 normal');
const mAliceDouyin = mem('user:alice', 'douyin-private', 'douyin:0:1:a:b', 'A 抖音私信 normal');
const mAliceExtPriv = mem('user:alice', 'ext-private', 'ext:qqbot:private:123', 'A 外部私聊 normal');
const mAliceSelfNorm = mem('self', 'qq-private', 'private:123', 'A QQ 私聊 self normal');
const mAliceSelfPriv = mem('self', 'qq-private', 'private:123', 'A QQ 私聊 self private 日记', 'private');
const mLegacySelf = mem('self', 'self', '', '老全局 self normal');
const mLegacyAlice = mem('user:alice', 'qq-private', '', '老空频道 A 记忆');
const mLegacyDiary = mem('self', 'self', '', '老空频道日记', 'private');
const mGroupQq = mem('user:alice', 'qq-group', 'group:g1', 'QQ 群记忆');
const mGroupDouyin = mem('user:alice', 'douyin-group', 'douyin-group:foo', '抖音群记忆');
const mGroupExt = mem('user:alice', 'ext-group', 'ext:qqbot:group:g1', '外部群记忆');
const mGroupOddId = mem('user:alice', 'qq-group', 'custom:g9', 'channel 为 qq-group 的群记忆');
const mBobPriv = mem('user:bob', 'qq-private', 'private:bob', 'B 私聊记忆');
const mAboutAliceFromBob = mem('user:bob', 'qq-private', 'private:bob', 'B 私聊记的关于 A', 'normal', 'user:alice');

const allIds = [
	mAliceQqNorm, mAliceQqPriv, mAliceBili, mAliceDouyin, mAliceExtPriv,
	mAliceSelfNorm, mAliceSelfPriv, mLegacySelf, mLegacyAlice, mLegacyDiary,
	mGroupQq, mGroupDouyin, mGroupExt, mGroupOddId, mBobPriv, mAboutAliceFromBob
];

const query = (owner, channelId, opts = {}, config = {}) => recallSync({
	db, clock: { now: () => NOW }, config: { topK: 50, ...config }, characterId: 'feiyu', ownerId: owner, query: W, vec: null,
	...(channelId === undefined ? {} : { channelId }), ...opts
}).map((r) => r.id);
const has = (arr, id) => arr.includes(id);

// ① normalizeChannelScope 严格归一
{
	assert.equal(normalizeChannelScope('private-shared'), 'private-shared');
	assert.equal(normalizeChannelScope('channel'), 'channel');
	assert.equal(normalizeChannelScope(undefined), 'channel');
	assert.equal(normalizeChannelScope(''), 'channel');
	assert.equal(normalizeChannelScope('global'), 'channel');
	assert.equal(normalizeChannelScope(null), 'channel');
	console.log('ok 1 normalizeChannelScope 归一');
}

// ② 默认 'channel'（含缺省 / 非法值）：100% 等同 #492 严格隔离
for (const scopeCfg of [{}, { channelScope: 'channel' }, { channelScope: 'invalid' }]) {
	const r = query('user:alice', 'bili:123', {}, scopeCfg);
	assert.equal(has(r, mAliceBili), true);
	assert.equal(has(r, mLegacySelf), true);
	assert.equal(has(r, mAliceQqNorm), false, '默认不得跨私聊平台召回');
	assert.equal(has(r, mAliceSelfNorm), false, '默认不得跨私聊召回 self');
	assert.equal(has(r, mAliceDouyin), false);
	assert.equal(has(r, mAliceExtPriv), false);
	assert.equal(has(r, mGroupQq), false);
	assert.equal(has(r, mBobPriv), false);
	assert.equal(has(r, mAboutAliceFromBob), false);
}
console.log('ok 2 默认 / 非法 channelScope 保持 #492 严格隔离');

// ③ private-shared 在已验证私聊通道：允许同人非群私聊 + self/normal 非群，仍挡群/日记/他人/about/空频道
{
	const sharedCfg = { channelScope: 'private-shared' };
	for (const cid of ['bili:123', 'private:123', 'douyin:0:1:a:b', 'ext:qqbot:private:123']) {
		const r = query('user:alice', cid, { excludePrivate: false }, sharedCfg);
		assert.equal(has(r, mAliceQqNorm), true, `${cid} 应能召回 QQ 私聊 normal`);
		assert.equal(has(r, mAliceQqPriv), true, `${cid} 应能召回同人 private 私聊`);
		assert.equal(has(r, mAliceBili), true, `${cid} 应能召回 B站私信`);
		assert.equal(has(r, mAliceDouyin), true, `${cid} 应能召回 抖音私信`);
		assert.equal(has(r, mAliceExtPriv), true, `${cid} 应能召回 外部私聊`);
		assert.equal(has(r, mAliceSelfNorm), true, `${cid} 应能召回非群 self+normal`);
		assert.equal(has(r, mLegacySelf), true, `${cid} 应保留老全局 self+normal`);
		assert.equal(has(r, mAliceSelfPriv), cid === 'private:123', `${cid} 仅同会话可见 self+private，不得跨通道暴露`);
		assert.equal(has(r, mLegacyAlice), false, `${cid} 不得放行空 channel_id 的非 self 记忆`);
		assert.equal(has(r, mLegacyDiary), false, `${cid} 不得放行老空频道日记`);
		assert.equal(has(r, mGroupQq), false, `${cid} 不得串入 QQ 群记忆`);
		assert.equal(has(r, mGroupDouyin), false, `${cid} 不得串入 抖音群记忆`);
		assert.equal(has(r, mGroupExt), false, `${cid} 不得串入 外部群记忆`);
		assert.equal(has(r, mGroupOddId), false, `${cid} 不得串入 channel=qq-group 的记忆`);
		assert.equal(has(r, mBobPriv), false, `${cid} 不得串入他人记忆`);
		assert.equal(has(r, mAboutAliceFromBob), false, `${cid} 不得跨频道放宽 about`);
	}
	// excludePrivate: true 即使在私聊通道也必须退回严格 #492
	const forcedStrict = query('user:alice', 'bili:123', { excludePrivate: true }, sharedCfg);
	assert.equal(has(forcedStrict, mAliceBili), true);
	assert.equal(has(forcedStrict, mLegacySelf), true);
	assert.equal(has(forcedStrict, mAliceQqNorm), false, 'excludePrivate=true 时必须回退严格隔离');
	assert.equal(has(forcedStrict, mAliceSelfNorm), false);
	// 未识别说话人（user:unknown）不得启用跨通道共享
	const unk = query('user:unknown', 'bili:123', { excludePrivate: false }, sharedCfg);
	assert.equal(has(unk, mAliceSelfNorm), false, 'user:unknown 不得借 private-shared 读他人私聊 self');
	assert.equal(has(unk, mLegacySelf), true);
	console.log('ok 3 private-shared 私聊跨通道与全部排除边界');
}

// ④ private-shared 在群聊：即使调用方忘了传 excludePrivate: true，也绝不泄露 DM！
{
	const sharedCfg = { channelScope: 'private-shared' };
	for (const [gid, ownMem] of [['group:g1', mGroupQq], ['douyin-group:foo', mGroupDouyin], ['ext:qqbot:group:g1', mGroupExt]]) {
		const g = query('user:alice', gid, { excludePrivate: false }, sharedCfg);
		assert.equal(has(g, ownMem), true, `${gid} 应照常召回本群记忆`);
		assert.equal(has(g, mLegacySelf), true, `${gid} 应保留老全局 self+normal`);
		for (const dmId of [mAliceQqNorm, mAliceQqPriv, mAliceBili, mAliceDouyin, mAliceExtPriv, mAliceSelfNorm, mAliceSelfPriv, mBobPriv, mAboutAliceFromBob]) {
			assert.equal(has(g, dmId), false, `${gid} 即使忘了 excludePrivate=true 也绝不得泄露 DM #${dmId}`);
		}
	}
	console.log('ok 4 private-shared 群聊严格隔离（含未传 excludePrivate）');
}

// ⑤ private-shared + channelId === ''：仍然 fail-closed
{
	const u = query('user:alice', '', {}, { channelScope: 'private-shared' });
	assert.deepEqual([...u].sort((a, b) => a - b), [mLegacySelf]);
	console.log("ok 5 private-shared + channelId='' 仍然 fail-closed");
}

// ⑥ vectorRanks + recallSync(vectorizedIds 回退) + recall 工具 + excludedMemories + buildMemoryLines + debugRecall 口径完全一致
{
	writeVecMeta(db, { model_id: 'fake-embed', dim: 2, generation_id: 1, status: 'ready', built_at: NOW }, NOW);
	const insVec = db.prepare('INSERT OR REPLACE INTO vec (memory_id, model_id, dim, generation_id, blob) VALUES (?, ?, 2, 1, ?)');
	for (const id of allIds) insVec.run(id, 'fake-embed', normalizeToBlob([1, 0]));
	const embedder = {
		async embed(texts) { return { ok: true, vectors: texts.map(() => [1, 0]), latencyMs: 1 }; },
		getConfig: () => ({ model: 'fake-embed' })
	};
	const embeddingCfg = { model: 'fake-embed' };
	const clock = { now: () => NOW };
	const sharedCfg = { topK: 50, channelScope: 'private-shared' };

	// 私聊：vectorRanks / recall / recallSync(fallback) / debugRecall 一致
	const vPriv = await vectorRanks({ db, embedder, characterId: 'feiyu', ownerId: 'user:alice', query: W, embeddingCfg, excludePrivate: false, channelId: 'bili:123', channelScope: 'private-shared', now: NOW });
	const expectedPriv = query('user:alice', 'bili:123', { excludePrivate: false }, sharedCfg).sort((a, b) => a - b);
	assert.deepEqual([...vPriv.vectorizedIds].sort((a, b) => a - b), expectedPriv, 'vectorRanks 私聊集合应与 recallSync 一致');

	const rFallback = recallSync({
		db, clock, config: sharedCfg, characterId: 'feiyu', ownerId: 'user:alice', query: W,
		vec: { generationId: 1, ranks: new Map(allIds.map((id, i) => [id, i + 1])), vectorizedIds: null },
		excludePrivate: false, channelId: 'bili:123'
	}).map((r) => r.id).sort((a, b) => a - b);
	assert.deepEqual(rFallback, expectedPriv, 'recallSync vectorizedIds 回退路径应与主查询一致');

	const rTool = (await recall({ db, embedder, clock, config: sharedCfg, characterId: 'feiyu', ownerId: 'user:alice', query: W, embeddingCfg, excludePrivate: false, channelId: 'bili:123' }))
		.map((r) => r.id).sort((a, b) => a - b);
	assert.deepEqual(rTool, expectedPriv, 'recall 工具异步路径应与 recallSync 一致');

	const exclPriv = excludedMemories(db, 'feiyu', 'user:alice', { inGroup: false, channelId: 'bili:123', channelScope: 'private-shared' });
	const exclPrivIds = new Set(exclPriv.map((x) => x.id));
	assert.equal(exclPrivIds.has(mAliceQqNorm), false, 'excludedMemories 不得把私聊跨通道放行的记忆标成排除');
	assert.equal(exclPrivIds.has(mAliceDouyin), false);
	assert.equal(exclPrivIds.has(mGroupQq), true, 'excludedMemories 应标出群聊记忆被排除');
	assert.equal(exclPrivIds.has(mAboutAliceFromBob), true, 'excludedMemories 应标出跨频道 about 被排除');
	assert.equal(exclPriv.find((x) => x.id === mGroupQq)?.why, '群聊里说的，不串进私聊');

	const dbgPriv = await debugRecall({ db, clock, embedder, embeddingCfg, config: sharedCfg, ownerId: 'user:alice', text: W, inGroup: false, channelId: 'bili:123' });
	assert.deepEqual(dbgPriv.recalled.map((x) => x.id).sort((a, b) => a - b), expectedPriv, 'debugRecall 应与 recallSync 一致');
	assert.equal(dbgPriv.excluded.some((x) => x.id === mAliceQqNorm), false);
	assert.equal(dbgPriv.excluded.some((x) => x.id === mGroupQq), true);

	// 群聊：vectorRanks / recall / buildMemoryLines / debugRecall 一致且无 DM 泄露
	const expectedGroup = query('user:alice', 'group:g1', { excludePrivate: false }, sharedCfg).sort((a, b) => a - b);
	const vGroup = await vectorRanks({ db, embedder, characterId: 'feiyu', ownerId: 'user:alice', query: W, embeddingCfg, excludePrivate: false, channelId: 'group:g1', channelScope: 'private-shared', now: NOW });
	assert.deepEqual([...vGroup.vectorizedIds].sort((a, b) => a - b), expectedGroup, 'vectorRanks 群聊集合不得泄露 DM');

	const dbgGroup = await debugRecall({ db, clock, embedder, embeddingCfg, config: sharedCfg, ownerId: 'user:alice', text: W, inGroup: true, channelId: 'group:g1' });
	assert.deepEqual(dbgGroup.recalled.map((x) => x.id).sort((a, b) => a - b), expectedGroup, 'debugRecall 群聊不得泄露 DM');
	assert.equal(dbgGroup.excluded.some((x) => x.id === mAliceQqNorm), true);

	const deps = { db, clock, retrievalCfg: () => sharedCfg, reinforce: () => {}, storage: { noteBudget() {} }, memoryLabel: (m) => `- ${m.content}` };
	const privLines = buildMemoryLines(deps, 'user:alice', W, null, 4000, null, { excludePrivate: false, channelId: 'bili:123' }).join('\n');
	assert.equal(privLines.includes('A QQ 私聊 normal'), true);
	assert.equal(privLines.includes('QQ 群记忆'), false);
	const groupLines = buildMemoryLines(deps, 'user:alice', W, null, 4000, null, { excludePrivate: false, channelId: 'group:g1' }).join('\n');
	assert.equal(groupLines.includes('A QQ 私聊'), false);
	assert.equal(groupLines.includes('QQ 群记忆'), true);
	console.log('ok 6 vectorRanks / recall / fallback / excludedMemories / debugRecall / buildMemoryLines 全部一致');
}

// ⑦ /retrieval/state 与 /retrieval/config 路由 round-trip
{
	let cfg = { embedding: { enabled: false }, retrieval: {} };
	const deps = {
		db, clock: { getRoleDateParts: () => ({ dateStr: '2030-01-01' }), now: () => NOW },
		embedder: {}, worker: { coverageSnapshot: () => ({ totalActiveCount: 0, vectorizedCount: 0, isWorkerRunning: false }) },
		life: { browseState: () => ({ count: 0 }), stateSnapshot: () => ({}) },
		getConfig: () => cfg,
		saveConfig: (patch) => { cfg = { ...cfg, ...patch, retrieval: { ...(cfg.retrieval ?? {}), ...(patch.retrieval ?? {}) } }; },
		log: () => {}, gateway: { workspacePath: () => '/ws', listWorkspaces: () => [], isPaused: () => false },
		channel: { status: () => ({ connected: true }), restart() {} },
		bili: { status: () => ({ loggedIn: false }), restart() {} },
		biliClient: null, browser: null, biliSocial: null,
		douyin: { status: () => ({ running: false }) }, douyinHost: { browsers: [], status: () => ({ state: 'stopped' }) },
		douyinBrowser: null, douyinSocial: null
	};
	let handler = null;
	registerRoutes({ effect: (fn) => fn(), webServer: { register: (o) => { handler = o.handler; } } }, deps);
	const call = async (path, method = 'GET', body = null, headers = {}) => {
		let out = '';
		const req = new Readable({ read() { this.push(body === null ? null : JSON.stringify(body)); if (body !== null) this.push(null); } });
		req.url = `/api/plugins/fish-soul${path}`; req.method = method; req.headers = headers;
		await handler(req, { writeHead: () => {}, end: (t) => { out = t; } });
		return JSON.parse(out);
	};

	assert.equal((await call('/retrieval/state')).config.channelScope, 'channel', '默认回显应为 channel');
	assert.equal((await call('/retrieval/config', 'POST', { channelScope: 'private-shared' })).ok, true);
	assert.equal(cfg.retrieval.channelScope, 'private-shared');
	assert.equal((await call('/retrieval/state')).config.channelScope, 'private-shared');

	// 部分保存不冲掉 channelScope
	assert.equal((await call('/retrieval/config', 'POST', { topK: 8 })).ok, true);
	assert.equal(cfg.retrieval.channelScope, 'private-shared', '部分保存必须保留 channelScope');
	assert.equal((await call('/retrieval/state')).config.channelScope, 'private-shared');

	// 跨站 POST 被拒且不改配置
	const xs = await call('/retrieval/config', 'POST', { channelScope: 'channel' }, { 'sec-fetch-site': 'cross-site' });
	assert.equal(xs.ok, false);
	assert.equal(cfg.retrieval.channelScope, 'private-shared');

	// 非法值归一为 channel
	assert.equal((await call('/retrieval/config', 'POST', { channelScope: 'bogus' })).ok, true);
	assert.equal(cfg.retrieval.channelScope, 'channel', '非法 channelScope 必须归一为 channel');
	assert.equal((await call('/retrieval/state')).config.channelScope, 'channel');
	console.log('ok 7 /retrieval/state 与 /retrieval/config round-trip 全部通过');
}

// ⑧ ownerId='self' 不得借 private-shared 跨通道放出 self+private 记忆
{
	const mSelfPriv = Number(db.prepare(`
		INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
		                    created_at, updated_at, status, visibility, about)
		VALUES ('feiyu', 'self', 'qq-private', 'private:self-a', 'fact', '桂花糕 私密自记', '桂花糕 私密自记', 3, 0, ?, ?, 'active', 'private', NULL)`)
		.run(NOW - 500, NOW - 500).lastInsertRowid);
	const rows = recallSync({
		db, clock: { now: () => NOW }, config: { topK: 50, channelScope: 'private-shared' },
		characterId: 'feiyu', ownerId: 'self', query: '桂花糕', vec: null, channelId: 'private:self-b'
	});
	assert.equal(rows.some((r) => r.id === mSelfPriv), false, "ownerId='self' 不得跨通道召回 self+private");
	console.log("ok 8 ownerId='self' 在 private-shared 下仍隔离 self+private");
}

console.log('✓ #547 记忆召回私聊跨通道开关全部通过');
