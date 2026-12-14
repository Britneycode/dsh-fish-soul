// #383：检索召回纳入 person 关系阶段（温和乘算），钉住相关性仍主导排序。
//
// 🔴 契约变更（#415）：原实现对**全体候选**乘同一个正数（当前说话人的关系阶段），
// 而排序只按分数比 —— 全体同乘一个正数是恒等变换 ⇒ 关系加权在生产路径上数学上完全无效。
// 新契约：**按行**差异化 —— 只给「与当前说话人直接相关」的行（他的记忆、关于他的记忆）加权，
// 角色通用记忆（owner_id='self'）保持 ×1.0。
// 所以下面 ④⑤ 里「close ×1.15」的那条断言改打在**他的记忆**上（数值不变：仍是 1.15 倍），
// 通用记忆则明确钉住 ×1.0 —— 断言没有被放宽，是契约本身变了。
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
	// 「他的记忆」：owner 是说话人本人。关键词故意用「馒头」，与上面两条的问句词不重叠 ⇒
	// 不会混进 ② 的候选集，② 的断言不受影响；④⑤ 单独用「馒头」问它。
	const his = Number(put.run('feiyu','user:bob','他爱吃馒头，馒头，馒头','馒头 馒头 馒头',NOW - 1000,NOW - 1000).lastInsertRowid);
	// ⑤ 接线专用的「他的记忆」（owner 是 wire 本人）：wire 不是别人的候选，不干扰上面任何断言
	const wireRow = Number(put.run('feiyu','user:wire','他爱吃馒头，馒头，馒头','馒头 馒头 馒头',NOW - 1000,NOW - 1000).lastInsertRowid);
	for (const [cid, stage] of [['bob','close'],['amy','friend'],['new','stranger']]) add.run(cid,cid,stage,10,NOW-1000000,NOW-1000);

	const base = { db, clock: { now: () => NOW }, config: { topK: 2 }, characterId: 'feiyu', query: '杏仁豆腐 甜点', vec: null };
	const run = (ownerId, explain = false) => recallSync({ ...base, ownerId, explain });
	const runHis = (ownerId, explain = false) => recallSync({ ...base, query: '馒头', ownerId, explain });

	// ② 正常路径：当前说话人不同阶段召回顺序不变（内容相关性主导）
	const closeIds = run('user:bob').map((r) => r.id);
	const friendIds = run('user:amy').map((r) => r.id);
	const strangerIds = run('user:new').map((r) => r.id);
	assert.deepEqual(closeIds, [high, mild], '②close 时高相关记忆仍第一');
	assert.deepEqual(friendIds, [high, mild], '②friend 时顺序不变');
	assert.deepEqual(strangerIds, [high, mild], '②stranger 时顺序不变');
	console.log('✓ ② 正常路径：召回顺序由内容相关性主导，关系阶段未翻转');

	// ③ 关系缺失路径：没有 person 行、self、ownerId 空串都不炸，按 ×1.0
	const missingIds = run('user:ghost').map((r) => r.id);
	assert.deepEqual(missingIds, [high, mild], '③person 行不存在时按 ×1.0，不冷落新来的人');
	assert.deepEqual(run('self').map((r) => r.id), [high, mild], '③self 无 person 行也不炸');
	assert.deepEqual(run('').map((r) => r.id), [high, mild], '③ownerId 为空（未解析到说话人）也不炸');
	console.log('✓ ③ 缺失路径：person 行不存在 / self / ownerId 为空均 ×1.0');

	// ④ 回归钉（#415 契约更新）：
	//  ④a 通用记忆（owner_id='self'）不因关系阶段而加权 —— close 与 stranger 都是 ×1.0；
	//  ④b 「他的记忆」在 close 下真的拿到 ×1.15（数值与旧契约一致，只是换到会被加权的行上）；
	//  ④c 相关性差距仍然主导排序：通用的高相关记忆没有被掀翻。
	const eClose = run('user:bob', true).recalled;
	const eStranger = run('user:new', true).recalled;
	const sHighClose = eClose.find((x) => x.id === high);
	const sHighStranger = eStranger.find((x) => x.id === high);
	assert.equal(sHighClose.relation, 1, '④a通用记忆不因关系阶段加权（×1.0）');
	assert.equal(sHighStranger.relation, 1, '④a通用记忆在 stranger 下也是 ×1.0');
	assert.ok(Math.abs(sHighClose.score / sHighStranger.score - 1) < 0.01, '④a通用记忆的得分与关系阶段无关');
	const hClose = runHis('user:bob', true).recalled.find((x) => x.id === his);
	// 同一个说话人、同一行记忆，只把关系阶段从 close 换成 stranger ⇒ 分数比恰为 1.15
	db.prepare('UPDATE person SET relation_stage = ? WHERE canonical_id = ?').run('stranger', 'bob');
	const hStranger = runHis('user:bob', true).recalled.find((x) => x.id === his);
	db.prepare('UPDATE person SET relation_stage = ? WHERE canonical_id = ?').run('close', 'bob');
	assert.equal(hClose.relation, 1.15, '④b他的记忆在 close 下带 close 权重');
	assert.equal(hStranger.relation, 1, '④b他的记忆在 stranger 下是 ×1.0');
	assert.ok(Math.abs(hClose.score / hStranger.score - 1.15) < 0.01, '④bclose 得分恰为 stranger 的 1.15 倍');
	assert.ok(sHighClose.score > eClose.find((x) => x.id === mild).score, '④c close 下高相关记忆仍高于仅沾边的记忆，未被 ×1.15 翻转');
	assert.ok(eStranger.find((x) => x.id === high).score > eStranger.find((x) => x.id === mild).score, '④c stranger 下高相关仍第一');
	console.log('✓ ④ 回归钉：通用记忆不加权、他的记忆按行加权，内容相关性仍主导排序');

	// ⑤ 接线：断言打在真正算分的 explain 层；把 person 行删掉后 relation 必须变化
	add.run('wire','wire','close',10,NOW-1000000,NOW-1000);
	const wired = runHis('user:wire', true).recalled.find((x) => x.id === wireRow).relation;
	assert.equal(wired, 1.15, '⑤有 person 行时算分层读到 1.15');
	db.prepare('DELETE FROM person WHERE canonical_id = ?').run('wire');
	const cut = runHis('user:wire', true).recalled.find((x) => x.id === wireRow).relation;
	assert.equal(cut, 1, '⑤删掉 person 行后算分层回落 ×1.0（接线没被兜底洗掉）');
	console.log('✓ ⑤ 接线：explain 算分层真的消费了 person 关系');

	console.log('\nretrieval-relation-383 ok');
} finally { db.close(); rmSync(home, { recursive: true, force: true }); }
