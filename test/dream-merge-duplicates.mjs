// #252 ②：Dream 合并重复（语义判重，不需要字面相似）。
//
// 为什么要有：写入路径的 `nearDuplicateSync` 只做「归一化后相同 / 关键词 Jaccard ≥ 0.75」，
// 同义不同字的说法（「不学吉他了」vs「吉他课停了」）字面相似度很低 ⇒ 记成两条，
// 而且会一直两条。只有看得见全部近期记忆的 Dream 才判得出来。
//
// 语义（和 outdated / corrected 一样）：**留最新那条，旧的标「已替换」**——
// 不是删除：valid_to + superseded_by 记清出处，设置页能恢复。
//
// 断言打「真跑一遍 Dream，库里那些行是什么状态」，不读源码猜。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-dream-dupes-');
const { openDatabase } = await import('../lib/db.js');
const db = openDatabase();
const { LifeEngine } = await import('../lib/life.js');
const { tokenizeForBm25 } = await import('../lib/segment.js');

const now = Date.now();
// keywords 必须填：BM25 靠它召回，空的话「被并掉的召不回」那组测不出来
const seed = (content, { kind = 'fact', importance = 2, at = now } = {}) => Number(db.prepare(
	`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status, evidence)
	 VALUES ('feiyu', 'user:master', 'qq-private', '10001', ?, ?, ?, ?, ?, ?, 'active', '主人说的')`
).run(kind, content, tokenizeForBm25(content), importance, at, at).lastInsertRowid);

const mkLife = (reply, prompts = []) => new LifeEngine({
	db, clock: { now: () => now }, getConfig: () => ({ memory: {} }),
	callLlm: async (prompt) => { prompts.push(prompt); return typeof reply === 'function' ? reply(prompt) : reply; },
	deliver: async () => true, log: () => {}, persona: () => ({}),
});

// ── ① 同义不同字的两条：并成一条，旧的标「已替换」但**行还在** ──
{
	const old = seed('主人不学吉他了', { at: now - 3 * 86_400_000 });
	const neu = seed('主人的吉他课已经停了', { at: now - 60_000 });
	const prompts = [];
	const life = mkLife(JSON.stringify({ duplicates: [[old, neu]] }), prompts);
	await life.runDream('user:master');

	// 接线：提示词里必须真的问了 duplicates（不然模型永远不会填）
	assert(prompts[0].includes('"duplicates"'), `提示词里没有 duplicates 字段：${prompts[0].slice(0, 300)}`);

	const keep = db.prepare('SELECT status, valid_to, superseded_by FROM memory WHERE id = ?').get(neu);
	assert.equal(keep.status, 'active', '留的是最新那条（新的继续生效）');
	assert.equal(keep.valid_to, null);

	const gone = db.prepare('SELECT status, invalid_kind, valid_to, superseded_by, content FROM memory WHERE id = ?').get(old);
	assert(gone !== undefined, '合并不能删行 —— 主人要能查、能恢复');
	assert.equal(gone.status, 'outdated', '旧的标失效');
	assert.equal(gone.invalid_kind, 'superseded', '「被新的说法替换」用 superseded，不是 corrected');
	assert.equal(Number(gone.valid_to), now, 'valid_to 要落在这一轮');
	assert.equal(Number(gone.superseded_by), neu, 'superseded_by 指向留下的那条');

	// 观测点：dream.log 里要能看出这一轮并了谁（没有观测点等于悄悄改数据）
	const log = JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'dream.log'").get().value);
	assert.equal(log[0].merged.length, 1, 'dream.log 要记下合并了哪些');
	assert.equal(log[0].merged[0].id, old);
	assert.equal(log[0].merged[0].by, neu);
	console.log('  ✓ 同义不同字的两条并成一条：留新的、旧的标 superseded 且行还在、dream.log 留痕');
}

// ── ② 一组三条：只留最新一条，其余两条都标 ──
{
	const a = seed('主人养了只猫叫汤圆', { at: now - 5 * 86_400_000 });
	const b = seed('主人家的猫叫汤圆', { at: now - 3 * 86_400_000 });
	const c = seed('主人的猫汤圆昨天打翻了水杯', { at: now - 120_000 });
	await mkLife(JSON.stringify({ duplicates: [[a, b, c]] })).runDream('user:master');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(a).status, 'outdated');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(b).status, 'outdated');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(c).status, 'active', '三条里留最新的');
	console.log('  ✓ 一组三条：留最新一条，另外两条都标 superseded');
}

// ── ③ 编号编造的 / 只有一条 → 一条都不动（模型乱填不能损坏数据）──
{
	const a = seed('主人周五要交机设报告', { at: now - 60_000 });
	const life = mkLife(JSON.stringify({ duplicates: [[a, 987654321], [a], [], 'nope', null] }));
	await life.runDream('user:master');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(a).status, 'active', '认不出对方是谁就不能并');
	console.log('  ✓ 编号编造 / 组里只有一条 / 形状不对：整组不认，数据不动');
}

// ── ④ episode / weekly 不参与（它们的语义是「某段时间」，并掉等于删一段历史）──
{
	const ep = seed('2026-11-30 那段聊天的小结', { kind: 'episode', at: now - 86_400_000 });
	const wk = seed('第 48 周周记：主人这周在赶报告', { kind: 'weekly', at: now - 2 * 86_400_000 });
	const fact = seed('主人这周都在赶机设报告', { kind: 'fact', at: now - 60_000 });
	await mkLife(JSON.stringify({ duplicates: [[ep, wk, fact]] })).runDream('user:master');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(ep).status, 'active', '聊完小结不能被并');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(wk).status, 'active', '周记不能被并');
	console.log('  ✓ episode / weekly 不参与合并');
}

// ── ⑤ importance >= 5 的一条都不动（主人钉住的不能因为「像」就消失）──
{
	const pinned = seed('主人对花生过敏，这是要紧事', { importance: 5, at: now - 86_400_000 });
	const other = seed('主人吃花生会过敏', { importance: 2, at: now - 60_000 });
	await mkLife(JSON.stringify({ duplicates: [[pinned, other]] })).runDream('user:master');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(pinned).status, 'active', '★5 不能被并');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(other).status, 'active', '只剩一条可并的，整组不成立');
	console.log('  ✓ importance 5 不参与合并（组里剩一条就不成立）');
}

// ── ⑥ 上限：最多 3 组，否则模型一次报一堆会把最近的记忆扫空 ──
{
	const ids = [];
	for (let i = 0; i < 8; i++) ids.push(seed(`第 ${i} 条独立的说法`, { at: now - (900 - i) * 1000 }));
	const groups = [];
	for (let i = 0; i < 4; i++) groups.push([ids[i * 2], ids[i * 2 + 1]]);
	await mkLife(JSON.stringify({ duplicates: groups })).runDream('user:master');
	const victims = ids.filter((id) => db.prepare('SELECT status FROM memory WHERE id = ?').get(id).status === 'outdated');
	assert.equal(victims.length, 3, `最多并 3 组（每组一条 victim），实际 ${victims.length}`);
	console.log('  ✓ 最多 3 组，第 4 组被忽略');
}

// ── ⑦ 被并掉的那条不再参与召回 ──
{
	const { recallSync } = await import('../lib/retrieval.js');
	const old = seed('主人爱吃楼下那家螺蛳粉', { at: now - 4 * 86_400_000 });
	const neu = seed('主人常去楼下的螺蛳粉店', { at: now - 60_000 });
	await mkLife(JSON.stringify({ duplicates: [[old, neu]] })).runDream('user:master');
	const hit = recallSync({
		db, clock: { now: () => now }, config: { topK: 20 }, characterId: 'feiyu',
		ownerId: 'user:master', query: '螺蛳粉', vec: null,
	}).map((m) => m.id);
	assert(!hit.includes(old), '被合并掉的旧说法不该再被想起来');
	assert(hit.includes(neu), '留下的那条要能被想起来');
	console.log('  ✓ 被合并掉的旧说法不再参与召回，留下的那条正常召回');
}
