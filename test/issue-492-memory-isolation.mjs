// #492：记忆 / 待办 / 画像 按会话（channelId）隔离 —— 首刀回归测试（红测先行）。
//
// 规则（#492 首刀定案）：
//   1) 召回只认当前 channelId 的记忆；self / about 分支同规则；
//   2) channel_id = '' 的老数据：只有 owner_id='self' 且 visibility='normal' 视为全局可见，
//      其余空 channel_id 行不跨会话放行；显式传 channelId='' 时只放行这一类（不回退成全库 self）；
//   3) surfacePendingFor(ownerId, { channelId }) 只投放当前会话的待办；空 channel_id 的待办
//      不在群里投放（宁可漏提，不跨群泄露）；Dream missedPending 按来源记忆的 channel_id
//      写入，来源缺失 / 来源 channel_id 为空就跳过；
//   4) 群聊上下文不注入跨会话汇总的 profile.text，私聊照常。
//
// 修复前运行本文件必须非零退出；修复后为 0。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
import { VirtualClock } from '../lib/clock.js';

const home = tmpHome('dsh-492-');
process.env.DSH_HOME = home;

const { openDatabase, writeVecMeta, setProfile } = await import('../lib/db.js');
const db = openDatabase();
const { recallSync, vectorRanks, normalizeToBlob } = await import('../lib/retrieval.js');
const { LifeEngine } = await import('../lib/life.js');
const { buildMemoryLines, buildPersonLines } = await import('../lib/routes.js');

const NOW = 1_800_000_000_000;
const W = '杏仁豆腐';

const insMem = db.prepare(`
	INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
	                    created_at, updated_at, status, visibility, about)
	VALUES ('feiyu', ?, ?, ?, 'fact', ?, ?, 3, 0, ?, ?, 'active', ?, ?)`);
const mem = (owner, channel, channelId, content, visibility = 'normal', about = null) =>
	Number(insMem.run(owner, channel, channelId, `${W} ${content}`, W, NOW - 1000, NOW - 1000, visibility, about).lastInsertRowid);

const mAliceSelf = mem('self', 'qq-private', 'private:alice', 'A 私聊 self 记忆');                       // ①
const mAliceNorm = mem('user:alice', 'qq-private', 'private:alice', 'A 私聊 normal 记忆');              // ②
const mLegacySelf = mem('self', 'self', '', '没渠道的老 self 记忆');                                    // ③
const mLegacyUser = mem('user:alice', 'qq-private', '', '没渠道的普通记忆');                             // ④
const mDiary = mem('self', 'self', '', '日记', 'private');                                              // ⑤
const mGroup = mem('user:alice', 'qq-group', 'group:g1', '群里说的事');                                  // ⑥
const mPrivSame = mem('user:alice', 'qq-private', 'private:alice', 'A 私聊 private 记忆', 'private');   // ⑦
const mAboutBob = mem('user:bob', 'qq-private', 'private:bob', 'B 私聊记的、关于 A 的事', 'normal', 'user:alice'); // ⑧

const ids = (rows) => rows.map((r) => r.id);
const query = (owner, channelId, opts = {}) => ids(recallSync({
	db, clock: { now: () => NOW }, config: { topK: 50 }, characterId: 'feiyu', ownerId: owner, query: W, vec: null,
	...(channelId === undefined ? {} : { channelId }), ...opts
}));
const has = (arr, id) => arr.includes(id);

// ── ① A 私聊记忆不得出现在 B 私聊（self / normal 都算） ──────────────────
{
	const b = query('user:bob', 'private:bob');
	assert.equal(has(b, mAliceSelf), false, 'A 私聊 self 不得被 B 私聊召回');
	assert.equal(has(b, mAliceNorm), false, 'A 私聊 normal 不得被 B 私聊召回');
	assert.equal(has(b, mAboutBob), true, 'B 自己频道的记忆要能召回（反向保护）');
	assert.equal(has(b, mLegacySelf), true, '空 channel_id 的老 self normal 记忆仍全局可见（反向保护）');
	assert.equal(has(b, mLegacyUser), false, '空 channel_id 的非 self 记忆不跨会话放行');
	assert.equal(has(b, mDiary), false, '空 channel_id + private（日记类）不进召回');
	console.log('ok 1 B 私聊：只召回自己频道 + 老全局 self');
}

// ── ② A 私聊 normal 记忆不得出现在群聊 ────────────────────────────────
{
	const g = query('user:alice', 'group:g1', { excludePrivate: true });
	assert.equal(has(g, mAliceNorm), false, 'A 私聊 normal 记忆不得被群聊召回');
	assert.equal(has(g, mAliceSelf), false, 'A 私聊 self 记忆不得被群聊召回');
	assert.equal(has(g, mPrivSame), false, 'private 记忆在群里不召回（原有规则）');
	assert.equal(has(g, mGroup), true, '本群自己的记忆照常召回');
	assert.equal(has(g, mLegacySelf), true, '老全局 self normal 仍可见');
	console.log('ok 2 群聊：不召回私聊记忆，本群记忆照常');
}

// ── ③ 私聊同会话召回不回归 + 老数据规则 ────────────────────────────────
{
	const a = query('user:alice', 'private:alice');
	assert.equal(has(a, mAliceSelf), true, 'A 私聊 self 在 A 自己频道要能召回');
	assert.equal(has(a, mAliceNorm), true, 'A 私聊 normal 在 A 自己频道要能召回');
	assert.equal(has(a, mPrivSame), true, '同会话 private 记忆在私聊里照常召回');
	assert.equal(has(a, mLegacySelf), true, '老全局 self normal 在私聊可见');
	assert.equal(has(a, mLegacyUser), false, '空 channel_id 的非 self 记忆私聊也不放行');
	assert.equal(has(a, mDiary), false, '空 channel_id + private 不进召回');
	assert.equal(has(a, mGroup), false, '群里的记忆不得串进私聊');
	assert.equal(has(a, mAboutBob), false, '别人频道里 about=A 的记忆不得跨频道召回');
	console.log('ok 3 私聊同会话：正常召回 + 空 channel_id 规则');
}

// ── ④ 显式 channelId=''：只放行老全局 self，不得回退成全库 self ─────────
{
	const u = query('user:alice', '');
	assert.deepEqual([...u].sort(), [mLegacySelf], "channelId='' 时只能召回老全局 self normal，不能静默回退成全库 self");
	console.log("ok 4 channelId=''：只剩老全局 self");
}

// ── ⑤ 向量预过滤也按 channelId 收紧 ───────────────────────────────────
{
	writeVecMeta(db, { model_id: 'fake-embed', dim: 2, generation_id: 1, status: 'ready', built_at: NOW }, NOW);
	const insVec = db.prepare('INSERT OR REPLACE INTO vec (memory_id, model_id, dim, generation_id, blob) VALUES (?, ?, 2, 1, ?)');
	for (const id of [mAliceSelf, mAliceNorm, mPrivSame, mLegacySelf, mGroup, mLegacyUser]) insVec.run(id, 'fake-embed', normalizeToBlob([1, 0]));
	const embedder = {
		async embed(texts) { return { ok: true, vectors: texts.map(() => [1, 0]), latencyMs: 1 }; },
		getConfig: () => ({ model: 'fake-embed' })
	};
	const vr = (owner, channelId) => vectorRanks({
		db, embedder, characterId: 'feiyu', ownerId: owner, query: W, embeddingCfg: { model: 'fake-embed' },
		excludePrivate: false, ...(channelId === undefined ? {} : { channelId })
	});
	const g = await vr('user:alice', 'group:g1');
	assert.ok(g !== null, '向量索引应可用');
	assert.equal(g.vectorizedIds.has(mGroup), true, '本群记忆参与向量预过滤');
	assert.equal(g.vectorizedIds.has(mLegacySelf), true, '老全局 self 参与向量预过滤');
	assert.equal(g.vectorizedIds.has(mAliceNorm), false, '私聊 normal 不进群聊的向量预过滤');
	assert.equal(g.vectorizedIds.has(mAliceSelf), false, '私聊 self 不进群聊的向量预过滤');
	assert.equal(g.vectorizedIds.has(mLegacyUser), false, '空 channel_id 非 self 不进向量预过滤');
	const a = await vr('user:alice', 'private:alice');
	assert.equal(a.vectorizedIds.has(mAliceNorm), true, '同频道私聊记忆参与向量预过滤');
	assert.equal(a.vectorizedIds.has(mAliceSelf), true);
	assert.equal(a.vectorizedIds.has(mGroup), false, '群记忆不进私聊的向量预过滤');
	const e = await vr('user:alice', '');
	assert.deepEqual([...e.vectorizedIds], [mLegacySelf], "channelId='' 的向量预过滤同样只放行老全局 self");
	console.log('ok 5 vectorRanks：向量预过滤按频道收紧');
}

// ── ⑥ 召回注入（buildMemoryLines）按频道收紧 ──────────────────────────
{
	const deps = { db, clock: { now: () => NOW }, retrievalCfg: () => ({ topK: 50 }), reinforce: () => {}, storage: { noteBudget() {} }, memoryLabel: (m) => `- ${m.content}` };
	const inGroup = buildMemoryLines(deps, 'user:alice', W, null, 4000, null, { excludePrivate: true, channelId: 'group:g1' }).join('\n');
	assert.equal(inGroup.includes('A 私聊'), false, '群聊注入的正文不得含私聊记忆');
	assert.equal(inGroup.includes('群里说的事'), true, '群聊注入要含本群记忆');
	const inPriv = buildMemoryLines(deps, 'user:alice', W, null, 4000, null, { excludePrivate: false, channelId: 'private:alice' }).join('\n');
	assert.equal(inPriv.includes('A 私聊 normal 记忆'), true, '私聊注入照常含本频道记忆');
	console.log('ok 6 buildMemoryLines：注入正文按频道隔离');
}

// ── ⑦ 待办：按 channelId 投放 ─────────────────────────────────────────
{
	const insPend = db.prepare(`INSERT INTO pending (character_id, owner_id, channel, channel_id, due_at, reason, status, created_at)
		VALUES ('feiyu', ?, ?, ?, ?, ?, 'pending', ?)`);
	const pGroup = Number(insPend.run('user:alice', 'qq-group', 'group:g1', NOW - 1000, '群里点名', NOW - 2000).lastInsertRowid);
	const pPriv = Number(insPend.run('user:alice', 'qq-private', 'private:alice', NOW - 1000, '私聊提醒', NOW - 2000).lastInsertRowid);
	const pLegacy = Number(insPend.run('user:alice', 'qq-private', '', NOW - 1000, '老待办没渠道', NOW - 2000).lastInsertRowid);
	const pOtherGroup = Number(insPend.run('user:alice', 'qq-group', 'group:g2', NOW - 1000, '别的群待办', NOW - 2000).lastInsertRowid);
	const pBob = Number(insPend.run('user:bob', 'qq-private', 'private:bob', NOW - 1000, '别人的待办', NOW - 2000).lastInsertRowid);
	const life = new LifeEngine({ db, clock: new VirtualClock(0, NOW), getConfig: () => ({}), callLlm: async () => '{}', deliver: async () => true, log: () => {} });
	const statusOf = (id) => db.prepare('SELECT status FROM pending WHERE id = ?').get(id).status;

	const g = life.surfacePendingFor('user:alice', { channelId: 'group:g1' });
	assert.deepEqual(g, ['群里点名'], '群里只投放本群的待办');
	assert.equal(statusOf(pPriv), 'pending', '群里的顺口提起不得把私聊待办标成 surfaced');
	assert.equal(statusOf(pLegacy), 'pending', '空 channel_id 的待办不得在群里投放（宁可漏提，不跨群泄露）');
	assert.equal(statusOf(pOtherGroup), 'pending', '别的群的待办不得串群投放');
	assert.equal(statusOf(pBob), 'pending', '别人的待办不投放');

	const priv = life.surfacePendingFor('user:alice', { channelId: 'private:alice' });
	assert.equal(priv.includes('私聊提醒'), true, '私聊投放本频道待办');
	assert.equal(priv.includes('老待办没渠道'), true, '空 channel_id 老待办在私聊仍可投放');
	assert.equal(priv.includes('群里点名'), false, '群待办不得串进私聊');
	assert.equal(priv.includes('别人的待办'), false, '别人的待办不投放');
	assert.equal(statusOf(pGroup), 'surfaced', '群待办已在群里顺口提起过');
	console.log('ok 7 surfacePendingFor：待办按频道投放');
}

// ── ⑧ Dream missedPending 按来源记忆的 channel_id 写入，来源缺失就跳过 ──
{
	const dreamOwner = 'user:dreamer';
	const dSrc = mem(dreamOwner, 'qq-private', 'private:dreamer', '明天提醒我买牛奶');
	const dNoChannel = mem(dreamOwner, 'self', '', '渠道丢了的老记忆');
	const dreamJson = JSON.stringify({
		missedPending: [
			{ dueInHours: 3, reason: '提醒买牛奶', source: dSrc },
			{ dueInHours: 5, reason: '没来源不写' },
			{ dueInHours: 7, reason: '来源不存在', source: 999999 },
			{ dueInHours: 9, reason: '来源无渠道不写', source: dNoChannel }
		]
	});
	const life2 = new LifeEngine({
		db, clock: new VirtualClock(0, NOW), getConfig: () => ({}),
		callLlm: async () => dreamJson, deliver: async () => true, log: () => {}
	});
	try { await life2.runDream(dreamOwner); } catch { /* 收尾的 captureStatus 等不影响待办断言 */ }
	const rows = db.prepare('SELECT * FROM pending WHERE owner_id = ?').all(dreamOwner);
	assert.equal(rows.length, 1, '只有带有效来源记忆的 missedPending 才落库');
	assert.equal(rows[0].reason, '提醒买牛奶');
	assert.equal(rows[0].channel_id, 'private:dreamer', 'missedPending 要写来源记忆的 channel_id');
	assert.equal(rows[0].channel, 'qq-private', 'missedPending 要写来源记忆的 channel');
	console.log('ok 8 Dream missedPending：按来源记忆频道写入，来源缺失跳过');
}

// ── ⑨ 群聊上下文不注入跨会话 profile.text；私聊照常 ──────────────────
{
	setProfile(db, 'user:alice', { text: '甲私下告诉她家里出事了（跨渠道绝密）', by: 'dream', updatedAt: NOW });
	db.prepare(`INSERT OR IGNORE INTO person (canonical_id, display_name, first_seen_at, last_seen_at) VALUES ('alice', '小A', ?, ?)`).run(NOW, NOW);
	const sp = { ownerId: 'user:alice', displayName: '小A', moodFresh: false };
	const persona = { moods: {} };
	const priv = buildPersonLines(db, {}, persona, sp, NOW, false).join('\n');
	const group = buildPersonLines(db, {}, persona, sp, NOW, true).join('\n');
	assert.equal(priv.includes('跨渠道绝密'), true, '私聊仍注入画像 profile.text');
	assert.equal(group.includes('跨渠道绝密'), false, '群聊不得注入跨会话 profile.text');
	console.log('ok 9 buildPersonLines：群聊不注入私聊画像，私聊照常');
}

console.log('✓ #492 记忆隔离全部通过');
