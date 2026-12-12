// #383：检索召回纳入 person 关系阶段（温和乘算），钉住相关性仍主导排序。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'fish-retrieval-relation-'));
process.env.DSH_HOME = home;
const { openDatabase } = await import('../lib/db.js');
const { recallSync, relationWeight, RELATION_STAGE_WEIGHTS } = await import('../lib/retrieval.js');
const db = openDatabase();
try {
	// ① 纯函数：值域四档，缺失/未知一律 ×1.0（新来的人不被冷落）
	assert.deepEqual(RELATION_STAGE_WEIGHTS, { close: 1.15, friend: 1.05 });
	for (const stage of ['close', 'friend']) assert.equal(relationWeight(stage), RELATION_STAGE_WEIGHTS[stage]);
	for (const stage of ['acquaintance', 'stranger', 'unknown', null, undefined, '']) assert.equal(relationWeight(stage), 1);
	for (const stage of ['close', 'friend', 'acquaintance', 'stranger']) assert.ok(relationWeight(stage) <= 1.15);
	console.log('✓ ① 关系权重温和：close 1.15 / friend 1.05 / 其余 ×1.0');

	const NOW = 1_800_000_000_000;
	const put = db.prepare(`INSERT INTO memory(character_id,owner_id,channel,kind,content,keywords,importance,created_at,updated_at,visibility,status,valid_to)
		VALUES(?,?,'qq','fact',?,?,1,?,?,'normal','active',NULL)`);
	const add = db.prepare(`INSERT INTO person(canonical_id,display_name,relation_stage,interaction_count,first_seen_at,last_seen_at)
		VALUES(?,?,?,?,?,?)`);
	const high = Number(put.run('feiyu','self','我们详细聊过杏仁豆腐，杏仁豆腐，杏仁豆腐','杏仁豆腐 杏仁豆腐 杏仁豆腐',NOW - 1000,NOW - 1000).lastInsertRowid);
	const mild = Number(put.run('feiyu','self','顺口提了一句甜点','甜点',NOW - 1000,NOW - 1000).lastInsertRowid);
	for (const [cid, stage] of [['bob','close'],['amy','friend'],['new','stranger']]) add.run(cid,cid,stage,10,NOW-1000000,NOW-1000);

	const base = { db, clock: { now: () => NOW }, config: { topK: 2 }, characterId: 'feiyu', query: '杏仁豆腐 甜点', vec: null };
	const run = (ownerId, explain = false) => recallSync({ ...base, ownerId, explain });

	// ② 正常路径：当前说话人 close 时两位候选都乘 1.15，排列不变（内容相关性主导）
	const closeIds = run('user:bob').map((r) => r.id);
	const friendIds = run('user:amy').map((r) => r.id);
	const strangerIds = run('user:new').map((r) => r.id);
	assert.deepEqual(closeIds, [high, mild], '②close 时高相关记忆仍在第一');
	assert.deepEqual(friendIds, [high, mild], '②friend 时顺序不变');
	assert.deepEqual(strangerIds, [high, mild], '②stranger 时顺序不变');
	console.log('✓ ② 正常路径：召回顺序由内容相关性主导，关系阶段未翻转');

	// ③ 关系缺失路径：没有 person 行、self、ownerId 缺失都不炸，按 ×1.0
	const missingIds = run('user:ghost').map((r) => r.id);
	assert.deepEqual(missingIds, [high, mild], '③person 行不存在时按 ×1.0，不冷落新来的人');
	assert.deepEqual(run('self').map((r) => r.id), [high, mild], '③self 无 person 行也不炸');
	assert.deepEqual(run('').map((r) => r.id), [high, mild], '③ownerId 为空（未解析到说话人）也不炸');
	console.log('✓ ③ 缺失路径：person 行不存在 / self / ownerId 缺失均 ×1.0');

	// ④ 回归钉：乘算只温和微调，高相关的 stranger 记忆 > 仅沾边的 close 记忆。
	// 同一批候选下，close 的分数 = stranger × 1.15，但绝不足以把 mild 抬过 high。
	const eClose = run('user:bob', true).recalled;
	const eStranger = run('user:new', true).recalled;
	const sClose = eClose.find((x) => x.id === high);
	const sStranger = eStranger.find((x) => x.id === high);
	assert.equal(sClose.relation, 1.15, '④explain 的真实算分层必须带 close 权重');
	assert.equal(sStranger.relation, 1, '④explain 的真实算分层：stranger 是 ×1.0');
	assert.ok(Math.abs(sClose.score / sStranger.score - 1.15) < 0.01, '④close 得分恰为 stranger 的 1.15 倍');
	assert.ok(sClose.score > eClose.find((x) => x.id === mild).score, '④高相关陌生人记忆仍高于仅沾边的 close 记忆');
	assert.ok(eStranger.find((x) => x.id === high).score > eStranger.find((x) => x.id === mild).score, '④stranger 下高相关仍第一');
	console.log('✓ ④ 回归钉：乘算温和，高相关陌生人记忆 > 仅沾边的 close 记忆');

	// ⑤ 接线：断言打在真正算分的 explain 层；把 person 行删掉后 relation 必须变化
	add.run('wire','wire','close',10,NOW-1000000,NOW-1000);
	const wired = run('user:wire', true).recalled.find((x) => x.id === high).relation;
	assert.equal(wired, 1.15, '⑤有 person 行时算分层读到 1.15');
	db.prepare('DELETE FROM person WHERE canonical_id = ?').run('wire');
	const cut = run('user:wire', true).recalled.find((x) => x.id === high).relation;
	assert.equal(cut, 1, '⑤删掉 person 行后算分层回落 ×1.0（接线没被兜底洗掉）');
	console.log('✓ ⑤ 接线：explain 算分层真的消费了 person 关系');

	console.log('\nretrieval-relation-383 ok');
} finally { db.close(); rmSync(home, { recursive: true, force: true }); }
