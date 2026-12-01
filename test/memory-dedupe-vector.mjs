// #252 ②：写入去重改「向量筛候选 + 老尺子判定」。
//
// 要解决的是 nearDuplicateSync 的**全表扫**：这个人的记忆越多，每写一条都要把全部
// content 归一化一遍再算 Jaccard。改成先用向量从自己的记忆里捞 topK 个「像的」，
// 再让原来的尺子（归一化相同 / 关键词 Jaccard ≥ 0.75）判——预筛只缩范围，**不改判据**。
//
// 🔴 这条路的正确性完全依赖「用不了就退回去」：没配 embedding / 索引 stale / 模型换了 /
//    请求失败 / 维度不符，都必须返回 null 让调用方全表扫描。把 null 当「没有重复」
//    等于把去重悄悄关掉，所以下面每个失败面都单独断言。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

const keep = setTimeout(() => {}, 60_000);
process.env.DSH_HOME = tmpHome('dsh-dedupe-vec-');
const { openDatabase, writeVecMeta } = await import('../lib/db.js');
const { nearDuplicateSync, ChatDigester } = await import('../lib/soul-memory.js');
const { vectorDedupeCandidates, normalizeToBlob } = await import('../lib/retrieval.js');
const { tokenizeForBm25 } = await import('../lib/segment.js');

const db = openDatabase();
const now = Date.now();
const OWNER = 'user:master';
const CFG = { model: 'fake-embed' };

const seed = (content, { owner = OWNER, kind = 'fact', at = now - 60_000 } = {}) => Number(db.prepare(
	`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status, evidence)
	 VALUES ('feiyu', ?, 'qq-private', '10001', ?, ?, ?, 2, ?, ?, 'active', '测试')`
).run(owner, kind, content, tokenizeForBm25(content), at, at).lastInsertRowid);

const putVec = (memoryId, vec) => db.prepare(
	'INSERT OR REPLACE INTO vec (memory_id, model_id, dim, generation_id, blob) VALUES (?,?,?,?,?)'
).run(memoryId, 'fake-embed', vec.length, 1, normalizeToBlob(vec));

const embedderOf = (fn) => ({ embed: async (inputs) => ({ ok: true, vectors: inputs.map(fn) }) });

// ── ① 用不了的时候必须返回 null（null ≠ 没有重复）──
{
	const a = seed('主人周五去打羽毛球');
	putVec(a, [1, 0, 0]);
	writeVecMeta(db, { model_id: 'fake-embed', dim: 3, generation_id: 1, status: 'ready' }, now);

	assert.equal(await vectorDedupeCandidates({ db, embedder: null, ownerId: OWNER, contents: ['羽毛球'], embeddingCfg: CFG, minMemories: 0 }), null, '没有 embedder ⇒ null');
	assert.equal(await vectorDedupeCandidates({ db, embedder: embedderOf(() => [1, 0, 0]), ownerId: OWNER, contents: ['羽毛球'], embeddingCfg: CFG }), null, '记忆太少（不到 minMemories）⇒ null，走全表');
	assert.equal(await vectorDedupeCandidates({ db, embedder: embedderOf(() => [1, 0, 0]), ownerId: OWNER, contents: ['羽毛球'], embeddingCfg: { model: '换了一个模型' }, minMemories: 0 }), null, '配置的模型和索引对不上 ⇒ null');
	assert.equal(await vectorDedupeCandidates({ db, embedder: { embed: async () => { throw new Error('网络挂了'); } }, ownerId: OWNER, contents: ['羽毛球'], embeddingCfg: CFG, minMemories: 0 }), null, 'embedding 抛错 ⇒ null');
	assert.equal(await vectorDedupeCandidates({ db, embedder: embedderOf(() => [1, 0]), ownerId: OWNER, contents: ['羽毛球'], embeddingCfg: CFG, minMemories: 0 }), null, '维度对不上 ⇒ null');
	console.log('  ✓ 五种「这条路用不了」都返回 null（调用方据此退回全表）');
}

// ── ② 正常路径：按相似度给候选，不像的不给 ──
{
	const a = seed('主人周五去打羽毛球', { at: now - 3 * 86_400_000 });
	const b = seed('主人爱吃螺蛳粉', { at: now - 2 * 86_400_000 });
	const c = seed('主人在准备机设报告', { at: now - 86_400_000 });
	putVec(a, [1, 0, 0]);
	putVec(b, [0, 1, 0]);
	putVec(c, [0, 0, 1]);
	const q = '他说这周还是老样子去打球';
	const m = await vectorDedupeCandidates({
		db, ownerId: OWNER, contents: [q], embeddingCfg: CFG, minMemories: 0,
		embedder: embedderOf(() => [0.98, 0.15, 0.02]),
	});
	assert(m instanceof Map, '能跑就该给 Map');
	const cands = m.get(q);
	assert(Array.isArray(cands), 'content 要有对应候选（哪怕是空数组）');
	assert(cands.includes(a), `最像的那条要进候选：${JSON.stringify(cands)}`);
	assert(!cands.includes(c), '不像的不能进候选');
	console.log('  ✓ 按相似度给候选：像的进、不像的不进');
}

// ── ③ 候选模式与全表模式判定一致（预筛只缩范围，不改尺子）──
{
	const a = seed('主人周五去打羽毛球', { at: now - 4 * 86_400_000 });
	const dup = nearDuplicateSync(db, OWNER, '周五主人去打羽毛球', [a]);
	assert(dup !== null && dup.id === a, '候选里有重复 ⇒ 要认出来');
	assert.equal(nearDuplicateSync(db, OWNER, '周五主人去打羽毛球', []), null, '候选是空集 = 明确没有重复（不能再偷偷扫全表）');
	assert(nearDuplicateSync(db, OWNER, '周五主人去打羽毛球') !== null, '不传候选 ⇒ 老行为（全表）');
	console.log('  ✓ 候选模式判定与全表一致；空候选是「明确的空」，不传才是全表');
}

// ── ④ ChatDigester 接线：整批一次预筛，命中就刷新不新增 ──
{
	const old = seed('主人周五去打羽毛球', { at: now - 5 * 86_400_000 });
	putVec(old, [1, 0, 0]);
	const before = db.prepare('SELECT COUNT(*) AS n FROM memory WHERE owner_id = ?').get(OWNER).n;
	const calls = [];
	const worker = {
		enqueueRealtime: () => {},
		dedupeCandidates: async (ownerId, contents) => {
			calls.push({ ownerId, contents });
			// 故意只给「像的那条」：说明调用方真的用了它的结果（不是自己扫全表）
			return new Map(contents.map((c) => [c, [old]]));
		},
	};
	const digester = new ChatDigester({
		db, clock: { now: () => now }, journal: { take: () => [], due: () => [] }, worker,
		getConfig: () => ({ enabled: true }), related: async () => [],
		callLlm: async () => JSON.stringify({ memories: [{ who: '主人', kind: 'fact', content: '周五主人去打羽毛球', importance: 2 }] }),
		findOwnerByName: () => null, personaName: () => '鱼', titleOf: (c) => c, log: () => {}, note: () => {},
	});
	const res = await digester.run('private:10001', [{ who: '主人', ownerId: OWNER, text: '我周五照旧打球' }]);

	assert.equal(calls.length, 1, `整批只该问一次预筛（不是每条一次），实际 ${calls.length}`);
	assert(calls[0].contents.includes('周五主人去打羽毛球'), `预筛要拿到这批正文：${JSON.stringify(calls[0].contents)}`);
	assert.equal(res.added, 0, '命中重复不能新增');
	assert.equal(res.refreshed, 1, '命中重复只刷新');
	const after = db.prepare('SELECT COUNT(*) AS n FROM memory WHERE owner_id = ?').get(OWNER).n;
	assert.equal(after, before, `库里不该多出行（${before} → ${after}）`);
	console.log('  ✓ ChatDigester：整批一次预筛、命中重复只刷新不新增');
}

// ── ④b 预筛结果是**权威的**（不是「扫完再拿它作证」）──
// 这条把「接线真的接上了」钉死：预筛说没候选，就不能自己再扫一遍全表。
// 反过来说，预筛的门槛放宽是必要的 —— 它一旦漏掉，这里会真的漏掉一条重复。
{
	const twin = seed('主人周末要去看牙医', { at: now - 6 * 86_400_000 }); // 和下面要写的完全一样
	const unrelated = seed('主人喜欢喝冰美式', { at: now - 5 * 86_400_000 });
	putVec(twin, [1, 0, 0]);
	putVec(unrelated, [0, 1, 0]);
	const worker = {
		enqueueRealtime: () => {},
		// 故意只给一条**不相关**的：如果调用方偷偷扫了全表，就会认出手里那条孪生记录
		dedupeCandidates: async (_ownerId, contents) => new Map(contents.map((c) => [c, [unrelated]])),
	};
	const digester = new ChatDigester({
		db, clock: { now: () => now }, journal: { take: () => [], due: () => [] }, worker,
		getConfig: () => ({ enabled: true }), related: async () => [],
		callLlm: async () => JSON.stringify({ memories: [{ who: '主人', kind: 'fact', content: '主人周末要去看牙医', importance: 2 }] }),
		findOwnerByName: () => null, personaName: () => '鱼', titleOf: (c) => c, log: () => {}, note: () => {},
	});
	const res = await digester.run('private:10001', [{ who: '主人', ownerId: OWNER, text: '周末去看牙' }]);
	assert.equal(res.added, 1, '预筛说没候选 ⇒ 就该新增；如果这里变成了 0，说明它又偷偷扫了全表（接线没接上）');
	assert.equal(res.refreshed, 0);
	assert(db.prepare('SELECT COUNT(*) AS n FROM memory WHERE content = ? AND status = ?').get('主人周末要去看牙医', 'active').n === 2, '确实多了一条（这是预筛漏掉的代价，只在预筛门槛太严时才会发生）');
	console.log('  ✓ 预筛结果是权威的：说没候选就不再扫全表（接线真的接上了）');
}

// ── ④c 「我」说的那条也要过预筛，且 key 的截断长度必须和写入时一致 ──
// 用 >200 字的正文才测得到：300 和 200 的截断在短句上结果相同，回滚修复也照样绿。
{
	// 240 字（>200 且 <300）⇒ slice(0,200) 和 slice(0,300) 得到的 key 不同；正文要有区分度才判得出重复
	const longText = '我喜欢喝冰美式，'.repeat(30);
	const dupId = seed(longText, { owner: 'self', at: now - 7 * 86_400_000 });
	const calls = [];
	const worker = {
		enqueueRealtime: () => {},
		// 只按 **200 字** 截断的 key 建 map：写入侧要是用了 300 字当 key，这里就查不到
		dedupeCandidates: async (ownerId, contents) => { calls.push({ ownerId, contents }); return new Map(contents.map((c) => [c.slice(0, 200), [dupId]])); },
	};
	const digester = new ChatDigester({
		db, clock: { now: () => now }, journal: { take: () => [], due: () => [] }, worker,
		getConfig: () => ({ enabled: true }), related: async () => [],
		callLlm: async () => JSON.stringify({ self: [{ content: longText, importance: 2 }] }),
		findOwnerByName: () => null, personaName: () => '鱼', titleOf: (c) => c, log: () => {}, note: () => {},
	});
	const selfBefore = db.prepare("SELECT COUNT(*) AS n FROM memory WHERE owner_id = 'self' AND status = 'active'").get().n;
	const res = await digester.run('private:10001', [{ who: '主人', ownerId: OWNER, text: '来杯冰美式' }]);
	const selfCall = calls.find((c) => c.ownerId === 'self');
	assert(selfCall !== undefined, `「我」说的那条要单独按 self 过预筛，实际调用：${JSON.stringify(calls.map((c) => c.ownerId))}`);
	assert.equal(selfCall.contents[0].length, 200, `self 分支要按 200 字截断（和写入时一致），实际 ${selfCall.contents[0].length}`);
	assert.equal(res.self, 0, '「我」说的那条已经记过 ⇒ 不能再写一条');
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory WHERE owner_id = 'self' AND status = 'active'").get().n, selfBefore, 'self 的行数不该变');
	console.log('  ✓ 「我」说的那条按 self 过预筛，key 截断（200）与写入一致；命中不重复写');
}

// ── ④e 预筛漏了这条正文（接线断了）⇒ 必须退回全表，而不是当成「没有重复」──
// 这是安全默认的方向问题：漏判会让去重从此静默失效，而多扫一遍只是慢。
{
	const dup = seed('主人喜欢在雨天散步', { at: now - 10 * 86_400_000 });
	const before = db.prepare('SELECT COUNT(*) AS n FROM memory WHERE owner_id = ?').get(OWNER).n;
	const digester = new ChatDigester({
		db, clock: { now: () => now }, journal: { take: () => [], due: () => [] },
		// 有这个人，但返回的 map 里一条 key 都对不上（模拟截断长度 / 空白处理变了）
		worker: { enqueueRealtime: () => {}, dedupeCandidates: async () => new Map([['完全不同的正文', []]]) },
		getConfig: () => ({ enabled: true }), related: async () => [],
		callLlm: async () => JSON.stringify({ memories: [{ who: '主人', kind: 'fact', content: '主人喜欢在雨天散步', importance: 2 }] }),
		findOwnerByName: () => null, personaName: () => '鱼', titleOf: (c) => c, log: () => {}, note: () => {},
	});
	const res = await digester.run('private:10001', [{ who: '主人', ownerId: OWNER, text: '下雨了' }]);
	assert.equal(res.refreshed, 1, '预筛没覆盖到 ⇒ 退回全表照样认得出重复（当「没有重复」会静默漏记）');
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory WHERE owner_id = ?').get(OWNER).n, before, '不该多出行');
	void dup;
	console.log('  ✓ 预筛没覆盖到这条 ⇒ 退回全表，重复照样认出来');
}

// ── ④d 索引覆盖率不全 ⇒ 预筛必须放弃（否则「库越大去重越安静地失效」）──
{
	seed('主人最近在学做饭', { at: now - 9 * 86_400_000 }); // 故意不给它写向量
	const withVec = seed('主人在学做饭', { at: now - 8 * 86_400_000 });
	putVec(withVec, [1, 0, 0]);
	const m = await vectorDedupeCandidates({
		db, ownerId: OWNER, contents: ['主人最近学做饭'], embeddingCfg: CFG, minMemories: 0,
		embedder: embedderOf(() => [1, 0, 0]),
	});
	assert.equal(m, null, '这个人还有记忆没向量化 ⇒ 候选集不完整 ⇒ 必须退回全表（返回 null），不能当成「没有重复」');
	console.log('  ✓ 向量覆盖不全（有记忆没索引）⇒ 返回 null 退回全表');
}

// ── ⑤ 没配向量（worker 还是老样子）⇒ 全表路径照旧能去重 ──
{
	const old = seed('主人不爱吃香菜', { at: now - 6 * 86_400_000 });
	const before = db.prepare('SELECT COUNT(*) AS n FROM memory WHERE owner_id = ?').get(OWNER).n;
	const digester = new ChatDigester({
		db, clock: { now: () => now }, journal: { take: () => [], due: () => [] },
		worker: { enqueueRealtime: () => {} }, // 没有 dedupeCandidates
		getConfig: () => ({ enabled: true }), related: async () => [],
		callLlm: async () => JSON.stringify({ memories: [{ who: '主人', kind: 'fact', content: '主人不爱吃香菜', importance: 2 }] }),
		findOwnerByName: () => null, personaName: () => '鱼', titleOf: (c) => c, log: () => {}, note: () => {},
	});
	const res = await digester.run('private:10001', [{ who: '主人', ownerId: OWNER, text: '我不吃香菜' }]);
	assert.equal(res.refreshed, 1, '没有向量预筛也要能靠全表认出重复');
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory WHERE owner_id = ?').get(OWNER).n, before, '不该多出行');
	console.log('  ✓ 没有向量预筛 ⇒ 全表路径照旧去重（行为不变）');
}

clearTimeout(keep);
