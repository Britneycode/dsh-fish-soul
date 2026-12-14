// #415：关系阶段加权必须**按行**差异化。
//
// 原实现（#383 / PR #396）：在循环外算一次 `relWeight = relationWeight(relationStageOf(db, ownerId))`，
// 然后对**全体候选**乘同一个正数；排序只按分数比 `candidates.sort((a, b) => b[1] - a[1])`。
// 全体同乘一个正数是**恒等变换** ⇒ 关系加权在生产路径（explain=false）上数学上完全无效。
//
// 现在只给「与当前说话人直接相关」的行加权：他自己的记忆（owner_id 是他）、关于他的记忆（about 是他）。
// 角色通用记忆（owner_id='self'）保持 ×1.0 —— 通用记忆不因为对面坐着谁而更重要。
//
// 断言全部打在**排序结果**上（谁排前面），不拿「权重值 > 1」当证据：那种断言坏实现也过得去。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'fish-retrieval-relation-415-'));
process.env.DSH_HOME = home;
const { openDatabase } = await import('../lib/db.js');
const {
	recallSync, relationWeight, clampRelationWeight, personKeyOf, relationWeightOf,
	RELATION_STAGE_WEIGHTS, RELATION_WEIGHT_MIN, RELATION_WEIGHT_MAX
} = await import('../lib/retrieval.js');
const db = openDatabase();
try {
	const NOW = 1_800_000_000_000;
	const W = '杏仁豆腐';
	const put = db.prepare(`INSERT INTO memory(character_id,owner_id,channel,kind,content,keywords,importance,created_at,updated_at,visibility,status,valid_to,about)
		VALUES(?,?,'qq','fact',?,?,1,?,?,'normal','active',NULL,?)`);
	const addPerson = db.prepare(`INSERT OR IGNORE INTO person(canonical_id,display_name,relation_stage,interaction_count,first_seen_at,last_seen_at)
		VALUES(?,?,?,?,?,?)`);
	/** 造一条记忆：keywords 重复次数决定 BM25 的 tf（tf 越大分数越高）。 */
	const mem = (character, owner, about, tf, tag) => {
		const kw = Array.from({ length: tf }, () => W).join(' ');
		return Number(put.run(character, owner, `${tag}：${W}`, kw, NOW - 1000, NOW - 1000, about).lastInsertRowid);
	};
	/** 摆一个 person 行（stage=null 表示没有 person 行）。 */
	const person = (cid, stage) => {
		if (stage === null) { db.prepare('DELETE FROM person WHERE canonical_id = ?').run(cid); return; }
		addPerson.run(cid, cid, stage, 10, NOW - 1000000, NOW - 1000);
		db.prepare('UPDATE person SET relation_stage = ? WHERE canonical_id = ?').run(stage, cid);
	};
	const recall = (characterId, ownerId, topK = 5, explain = false) => recallSync({
		db, clock: { now: () => NOW }, config: { topK }, characterId, ownerId, query: W, vec: null, explain
	});

	// ── ① 纯函数：权重值域、夹范围、原型链 ─────────────────────────────
	assert.deepEqual(RELATION_STAGE_WEIGHTS, { close: 1.15, friend: 1.05 });
	assert.equal(relationWeight('close'), 1.15);
	assert.equal(relationWeight('friend'), 1.05);
	for (const stage of ['acquaintance', 'stranger', 'unknown', null, undefined, '']) {
		assert.equal(relationWeight(stage), 1, '未知阶段一律 ×1.0');
	}
	// 🔴 原型链：'constructor' 在对象上**不是** undefined —— `?? 1` 拦不住，乘进分数就是 NaN。
	for (const stage of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) {
		assert.equal(relationWeight(stage), 1, '原型链上的键不能漏成函数/对象');
	}
	assert.equal(clampRelationWeight(NaN), 1, 'NaN 回落默认值');
	assert.equal(clampRelationWeight(Infinity), 1, '非有限数回落默认值（不加权）');
	assert.equal(clampRelationWeight(-Infinity), 1);
	assert.equal(clampRelationWeight('abc'), 1);
	assert.equal(clampRelationWeight(99), RELATION_WEIGHT_MAX, '有限但越界 → 夹到上界');
	assert.equal(clampRelationWeight(-3), RELATION_WEIGHT_MIN, '有限但越界 → 夹到下界');
	assert.equal(clampRelationWeight(0.5), RELATION_WEIGHT_MIN);
	assert.equal(clampRelationWeight(1.05), 1.05, '区间内的数原样放行');
	assert.equal(RELATION_WEIGHT_MIN, 1);
	assert.equal(RELATION_WEIGHT_MAX, 1.5);
	console.log('✓ ① 权重值域夹取：未知阶段/原型链/NaN/越界全部挡在外面');

	// ── ② personKeyOf：owner_id / about 统一剥成 canonical_id ───────────
	assert.equal(personKeyOf('user:bob'), 'bob');
	assert.equal(personKeyOf('bob'), 'bob');
	assert.equal(personKeyOf('self'), '', '她自己的记忆不是 person');
	assert.equal(personKeyOf(''), '');
	assert.equal(personKeyOf(null), '');
	console.log('✓ ② personKeyOf：user: 前缀统一剥掉，self/空串不是 person');

	// ── ③ relationWeightOf：按行差异化（纯函数层） ─────────────────────
	const rowSelf = { owner_id: 'self', about: null };
	const rowBob = { owner_id: 'user:bob', about: null };
	const rowAboutBob = { owner_id: 'user:amy', about: 'user:bob' };
	const rowOther = { owner_id: 'user:new', about: null };
	assert.equal(relationWeightOf(rowBob, 'bob', 'close'), 1.15, '他本人的记忆加权');
	assert.equal(relationWeightOf(rowAboutBob, 'bob', 'close'), 1.15, '关于他的记忆加权');
	assert.equal(relationWeightOf(rowSelf, 'bob', 'close'), 1, '角色通用记忆不加权');
	assert.equal(relationWeightOf(rowOther, 'bob', 'close'), 1, '别人的记忆不加权');
	assert.equal(relationWeightOf(rowBob, 'bob', 'stranger'), 1, '陌生人阶段不加权');
	assert.equal(relationWeightOf(rowBob, '', 'close'), 1, '没有说话人 → 不加权');
	assert.equal(relationWeightOf(rowBob, 'self', 'close'), 1, 'self 不是 person → 不加权');
	console.log('✓ ③ 按行差异化：只给「与他直接相关」的行加权');

	// ── ④ 两条记忆分数相近：只改关系阶段，排序必须变 ───────────────────
	// 这是 issue 的核心验收：A（他的记忆）与 B（通用记忆）分数接近，
	// close 时 A 温和胜出，stranger 时 B 仍然第一 ⇒ 加权真的作用在排序上。
	const c4 = 'c4';
	const aBob = mem(c4, 'user:bob', null, 2, '他的');
	const bSelf = mem(c4, 'self', null, 3, '通用');
	const run4 = (stage) => {
		person('bob', stage);
		return recall(c4, 'user:bob').map((r) => r.id);
	};
	assert.deepEqual(run4('close'), [aBob, bSelf], '④close：与说话人直接相关的记忆排前面');
	assert.deepEqual(run4('stranger'), [bSelf, aBob], '④stranger：没有加权，回到内容相关性主导');
	assert.deepEqual(run4(null), [bSelf, aBob], '④没有 person 行 → 回落 ×1.0，排序回到相关性主导');
	console.log('✓ ④ 排序真的变了：同一批候选，只因关系阶段不同而次序不同');

	// ── ⑤ about 维度也生效：关于他的记忆（别人 owner）同样加权 ──────────
	const c5 = 'c5';
	const mSelf5 = mem(c5, 'self', null, 3, '通用');
	const mAbout = mem(c5, 'user:amy', 'user:bob', 2, '关于他的');
	const run5 = (stage) => {
		person('amy', stage);
		return recall(c5, 'user:amy').map((r) => r.id);
	};
	assert.deepEqual(run5('friend'), [mAbout, mSelf5], '⑤friend：关于他的记忆排前面');
	assert.deepEqual(run5('stranger'), [mSelf5, mAbout], '⑤stranger：回到内容相关性主导');
	console.log('✓ ⑤ about 维度：别人记的、关于他的记忆同样加权');

	// ── ⑥ 相关性差距很大时，1.15× 翻不动 ─────────────────────────────
	// 分数差距大 ⇒ BM25 名次差得远 ⇒ RRF 分差也大 ⇒ 加权不该把它掀翻。
	const c6 = 'c6';
	const gTop = mem(c6, 'self', null, 10, '最相关');
	for (let i = 0; i < 20; i++) mem(c6, 'self', null, 5, `填充${i}`);
	const gBob = mem(c6, 'user:bob', null, 1, '他的');
	person('bob', 'close');
	const order6 = recall(c6, 'user:bob', 30).map((r) => r.id);
	assert.equal(order6[0], gTop, '⑥相关性差距很大时，最高相关的那条仍然第一');
	assert.ok(order6.indexOf(gBob) > 0, '⑥低相关的他的记忆没有插到最前面');
	console.log('✓ ⑥ 相关性差距大时不被 1.15× 掀翻');

	// ── ⑦ 接线：explain 的算分层按行给权重；脏阶段值不得毒化整轮排序 ────
	const c7 = 'c7';
	const m7 = mem(c7, 'user:bob', null, 3, '他的');
	person('bob', 'close');
	const e7 = recall(c7, 'user:bob', 5, true);
	assert.equal(e7.recalled.find((x) => x.id === m7).relation, 1.15, '⑦他的记忆在算分层里拿到 ×1.15');
	assert.ok(e7.recalled.length > 0, '⑦算分层真的有结果');
	// 脏值：relation_stage 被写成 'constructor' —— 旧写法 `?? 1` 会漏出 Object 构造函数，
	// 乘进分数变 NaN ⇒ 那一行直接消失、排序也乱。这里必须回落 ×1.0 且行还在。
	person('bob', 'constructor');
	const eDirty = recall(c7, 'user:bob', 5, true);
	const dirtyIds = eDirty.recalled.map((x) => x.id);
	assert.ok(dirtyIds.includes(m7), '⑦脏阶段值不得让记忆凭空消失');
	for (const x of eDirty.recalled) {
		assert.ok(Number.isFinite(x.score), '⑦脏阶段值不得把分数变成 NaN');
		assert.equal(x.relation, 1, '⑦脏阶段值回落 ×1.0');
	}
	person('bob', 'close');
	console.log('✓ ⑦ 接线：算分层按行给权重，脏阶段值不毒化排序');

	// ── ⑧ 缺失路径：没有 person 行 / self / 空 ownerId 都不炸 ─────────
	const c8 = 'c8';
	mem(c8, 'self', null, 3, '通用');
	const order8 = (ownerId) => recall(c8, ownerId).map((r) => r.id);
	assert.deepEqual(order8('user:ghost'), order8('self'), '⑧没有 person 行时按 ×1.0');
	assert.ok(order8('self').length > 0, '⑧self 也召回到');
	assert.ok(order8('').length > 0, '⑧ownerId 为空也召回到');
	console.log('✓ ⑧ 缺失路径：person 行不存在 / self / 空 ownerId 均不炸');

	console.log('\nretrieval-relation-weight-415 ok');
} finally { db.close(); rmSync(home, { recursive: true, force: true }); }
