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

// ── ⑥b 组内人数必须 2~4（提示词承诺的范围，代码也要夹住）──
// 一组成员没上界时，模型抽风返回一堆编号就能一次清掉好几条近期记忆。
{
	const ids = [];
	for (let i = 0; i < 9; i++) ids.push(seed(`第 ${i} 条说法`, { at: now - (500 - i) * 1000 }));
	await mkLife(JSON.stringify({ duplicates: [ids] })).runDream('user:master'); // 一组 9 条
	const victims = ids.filter((id) => db.prepare('SELECT status FROM memory WHERE id = ?').get(id).status === 'outdated');
	assert.equal(victims.length, 0, `一组 9 条超出 2~4 的范围 ⇒ 整组不认，实际并了 ${victims.length} 条`);
	console.log('  ✓ 组内超过 4 条 ⇒ 整组不认（和提示词承诺的范围对齐）');
}

// ── ⑥c 同一轮里被判「记错」的那条不能当 keep（否则真事被并到一条假记忆上）──
// byId 是模型调用前的快照；如果先做 corrected 再做合并，快照里那条还是 active，
// 就会被选成「留下的新说法」，真事反而被它并掉。合并必须先做。
{
	const wrong = seed('主人是医生', { at: now - 60_000 });          // 记错的、而且是较新的那条
	const truth = seed('主人在医学院念书', { at: now - 3 * 86_400_000 });
	await mkLife(JSON.stringify({ corrected: [{ id: wrong, reason: '原文说的是在念书' }], duplicates: [[wrong, truth]] }))
		.runDream('user:master');
	const t = db.prepare('SELECT status, invalid_kind, superseded_by FROM memory WHERE id = ?').get(truth);
	assert.equal(t.status, 'active', '真事不能被并掉');
	assert.equal(t.invalid_kind, null);
	assert.equal(t.superseded_by, null, '更不能指向那条被判「记错」的行');
	assert.equal(db.prepare('SELECT invalid_kind FROM memory WHERE id = ?').get(wrong).invalid_kind, 'corrected', '记错的那条照常落 corrected');
	console.log('  ✓ 同轮 corrected 的行不会被选成 keep（真事不被并到假记忆上）');
}

// ── ⑥d 被周记引用过的记忆：照常合并，但周记**不能**被连带标废 ──
// weekly_source_changed 触发器会在来源记忆失效时把周记标成 outdated，而 weekly_protect
// 禁止恢复 ⇒ 一次合并 = 静默删掉一段历史。修法不是「不合并」（真机库里 449/558 条都被周记
// 引用，那样等于关掉功能），而是合并前把 weekly_source 从 victim 改指 keep。
{
	const src = seed('主人十一月在找工作', { at: now - 20 * 86_400_000 });
	const dup = seed('主人十一月忙着找工作', { at: now - 60_000 });
	db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status, evidence)
	 VALUES ('feiyu','user:master','qq-private','10001','weekly','第 48 周：主人在找工作','找工作',3,?,?,'active','周记')`).run(now - 86_400_000, now - 86_400_000);
	const wkId = Number(db.prepare("SELECT id FROM memory WHERE kind = 'weekly' ORDER BY id DESC LIMIT 1").get().id);
	db.prepare('INSERT INTO weekly_source (summary_id, source_id) VALUES (?,?)').run(wkId, src);
	await mkLife(JSON.stringify({ duplicates: [[src, dup]] })).runDream('user:master');

	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(src).status, 'outdated', '被周记引用的记忆照样能并（否则功能在真机上等于关掉）');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(wkId).status, 'active', '周记不能被连带标废');
	const links = db.prepare('SELECT source_id FROM weekly_source WHERE summary_id = ?').all(wkId).map((r) => Number(r.source_id));
	assert(links.includes(dup), `周记的来源要改指留下的那条，实际 ${JSON.stringify(links)}`);
	assert(!links.includes(src), '不能再指着已经被并掉的那条');
	// 周记仍然可读、而且没被 weekly_protect 挡住（它压根没被 UPDATE 过）
	assert.equal(db.prepare('SELECT content FROM memory WHERE id = ?').get(wkId).content, '第 48 周：主人在找工作');
	console.log('  ✓ 被周记引用的记忆照常合并，周记不被连带标废（来源改指 keep）');
}

// ── ⑥e importance_locked 的行不参与（「主人钉住」靠的是这个标志，不是 ★5）──
{
	const pinned = seed('主人的生日是 3 月 14 日', { importance: 2, at: now - 86_400_000 });
	db.prepare('UPDATE memory SET importance_locked = 1 WHERE id = ?').run(pinned);
	const other = seed('主人 3 月 14 日过生日', { at: now - 60_000 });
	await mkLife(JSON.stringify({ duplicates: [[pinned, other]] })).runDream('user:master');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(pinned).status, 'active', '锁住的行不能被并');
	console.log('  ✓ importance_locked 的行不参与合并');
}

// ── ⑥f about 不同的记忆不能并（「关于谁」不一样就不是同一件事）──
// 「小明在准备考研」和「主人在准备考研」字面很像，并掉等于把别人的事记到主人头上。
{
	const aboutMing = seed('小明在准备考研');
	db.prepare('UPDATE memory SET about = ? WHERE id = ?').run('user:xiaoming', aboutMing);
	const aboutMaster = seed('主人在准备考研', { at: now - 60_000 });
	await mkLife(JSON.stringify({ duplicates: [[aboutMing, aboutMaster]] })).runDream('user:master');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(aboutMing).status, 'active', 'about 不同的两条不能并');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(aboutMaster).status, 'active');
	console.log('  ✓ about 不同（记的是不同的人）⇒ 不并');
}

// ── ⑥g 前一组刚并掉的行不能再当 keep（否则 superseded_by 指向已失效的行）──
{
	const a = seed('主人周末去看牙', { at: now - 30 * 86_400_000 });   // 最旧
	const b = seed('主人周末要去看牙医', { at: now - 20 * 86_400_000 });
	const c = seed('主人这周末去看牙医了', { at: now - 60_000 });       // 最新
	await mkLife(JSON.stringify({ duplicates: [[b, c], [a, b]] })).runDream('user:master');
	const rowB = db.prepare('SELECT status, superseded_by FROM memory WHERE id = ?').get(b);
	assert.equal(rowB.status, 'outdated', '第一组里 b 被并');
	const rowA = db.prepare('SELECT status, superseded_by FROM memory WHERE id = ?').get(a);
	if (rowA.status === 'outdated') {
		assert.notEqual(Number(rowA.superseded_by), b, 'superseded_by 不能指向一条已经失效的记忆');
	}
	console.log('  ✓ 前一组并掉的行不再当 keep（superseded_by 不指向失效行）');
}

// ── ⑥h outdated.by 不能指向本轮刚被并掉的行 ──
// 否则「被谁推翻」指向一条已经失效、且内容被换掉的记忆，时间线会断在中间。
{
	const x = seed('主人住在成都', { at: now - 40 * 86_400_000 });
	const y = seed('主人搬到杭州了', { at: now - 20 * 86_400_000 });
	const z = seed('主人已经搬去杭州住了', { at: now - 60_000 });
	await mkLife(JSON.stringify({ duplicates: [[y, z]], outdated: [{ id: x, by: y, reason: '搬家了' }] })).runDream('user:master');
	const rowX = db.prepare('SELECT status, superseded_by FROM memory WHERE id = ?').get(x);
	if (rowX.status === 'outdated') {
		assert.notEqual(Number(rowX.superseded_by), y, 'superseded_by 不能指向本轮被并掉的那条');
	} else {
		assert.equal(rowX.status, 'active', 'by 指向已失效行时这条先不动（下一轮再说）');
	}
	console.log('  ✓ outdated.by 不指向本轮被并掉的行');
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
