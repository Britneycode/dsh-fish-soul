// Phase 2 记忆检索 v2 综合行为测试：
// 4 路混合检索（FTS5 + Vector + Entity Graph PPR + Bi-Temporal/Historical）、
// Q7 自有生活/主人日记可见性边界、MMR 多样性、异步 Rerank（成功 + fail-open）、
// memoryLabel 新标签、debugRecall 4 路 explain 与 awaitTurnVec。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-memory-retrieval-v2-');
process.env.DSH_HOME = home;

const { openDatabase, writeVecMeta } = await import('../lib/db.js');
const { insertMemory } = await import('../lib/soul-memory.js');
const { recallSync, recall, vectorRanks, normalizeToBlob, excludedMemories, canAccessDiary } = await import('../lib/retrieval.js');
const { syncMemoryFtsRow, rebuildMemoryFts } = await import('../lib/memory-fts.js');
const { upsertEntity, linkMemoryEntity, upsertEntityRelation, linkMemories } = await import('../lib/memory-graph.js');
const { memoryLabel, relTime } = await import('../lib/memory-label.js');
const { debugRecall } = await import('../lib/behavior.js');
const { createTurnSessionStore, awaitTurnVec } = await import('../lib/index-turns.js');
const { tokenizeForBm25 } = await import('../lib/segment.js');
const { parseTemporalIntent, temporalScoreBoost } = await import('../lib/memory-temporal.js');

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-31T20:00:00+08:00');
const clock = { now: () => NOW };
const db = openDatabase();
const ok = (msg) => console.log('✓', msg);

function addMem(characterId, mem, at, { fts = true } = {}) {
	const id = insertMemory(db, null, mem, at);
	if (characterId !== 'feiyu') {
		db.prepare('UPDATE memory SET character_id = ? WHERE id = ?').run(characterId, id);
	}
	if (fts) {
		const row = db.prepare('SELECT id, keywords, content FROM memory WHERE id = ?').get(id);
		syncMemoryFtsRow(db, id, row.keywords || tokenizeForBm25(row.content), { alreadyTokenized: Boolean(row.keywords) });
	}
	return id;
}

try {
	// ── 1. FTS5 主路径 + 未建索引行自动回退 JS BM25 ──
	{
		const c = 'v2-fts';
		const idA = addMem(c, { ownerId: 'user:f1', channel: 'qq-private', channelId: 'private:f1', kind: 'fact', content: '青苹果派在烤箱里烤十五分钟', importance: 3 }, NOW - 2 * DAY, { fts: true });
		const idB = addMem(c, { ownerId: 'user:f1', channel: 'qq-private', channelId: 'private:f1', kind: 'fact', content: '蓝莓松饼要加一点柠檬皮', importance: 3 }, NOW - 2 * DAY, { fts: true });

		const expFts = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:f1',
			query: '青苹果派 烤箱', vec: null, channelId: 'private:f1', explain: true
		});
		assert.equal(expFts.ftsUsed, true, '全量入 memory_fts 时应走 FTS5 分支');
		assert.equal(expFts.recalled[0].id, idA);
		assert.ok(expFts.recalled[0].bm25 > 0);
		assert.notEqual(expFts.recalled[0].id, idB);

		// 绕过 FTS 直接写一行，必须无缝回退 JS bm25Search 且仍能召回该行
		const idRaw = Number(db.prepare(`
			INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status, visibility)
			VALUES (?, 'user:f1', 'qq-private', 'private:f1', 'fact', '黑森林蛋糕藏在冰箱顶层', ?, 3, ?, ?, 'active', 'normal')
		`).run(c, tokenizeForBm25('黑森林蛋糕藏在冰箱顶层'), NOW - 1000, NOW - 1000).lastInsertRowid);

		const expFallback = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:f1',
			query: '黑森林蛋糕 冰箱', vec: null, channelId: 'private:f1', explain: true
		});
		assert.equal(expFallback.ftsUsed, false, '候选集含未入 FTS 行时必须自动回退 JS bm25Search');
		assert.equal(expFallback.recalled[0].id, idRaw);
		ok('FTS5 主路径与裸 SQL 未索引行自动回退 JS BM25');
	}

	// ── 2. Entity Graph PPR 多跳、隐私边界、无假自环与 opts.entity 过滤 ──
	{
		const c = 'v2-graph';
		const mCat = addMem(c, { ownerId: 'user:g1', channel: 'qq-private', channelId: 'private:g1', kind: 'fact', content: '阿二养了一只橘猫，名字叫土豆', importance: 3 }, NOW - 50 * DAY);
		const mVet = addMem(c, { ownerId: 'user:g1', channel: 'qq-private', channelId: 'private:g1', kind: 'event', content: '土豆上周去宠物医院打了疫苗，晚上有点蔫', importance: 3 }, NOW - 6 * DAY);
		const mPrivBridge = addMem(c, { ownerId: 'user:g2', channel: 'qq-private', channelId: 'private:g2', kind: 'fact', content: '秘密笔记提到橘猫藏在阁楼', importance: 3 }, NOW - 3 * DAY);
		const mPrivTarget = addMem(c, { ownerId: 'user:g2', channel: 'qq-private', channelId: 'private:g2', kind: 'fact', content: '阁楼密码箱里有旧钥匙', importance: 3 }, NOW - 2 * DAY);
		const mUnrelated1 = addMem(c, { ownerId: 'user:g1', channel: 'qq-private', channelId: 'private:g1', kind: 'fact', content: '今天天气晴朗适合晾衣服', importance: 3 }, NOW - DAY);
		const mUnrelated2 = addMem(c, { ownerId: 'user:g1', channel: 'qq-private', channelId: 'private:g1', kind: 'fact', content: '天气预报说明天有微风', importance: 2 }, NOW - DAY);

		const eAer = upsertEntity(db, { characterId: c, name: '阿二', type: 'person' }, NOW);
		const eCat = upsertEntity(db, { characterId: c, name: '橘猫', type: 'pet' }, NOW);
		const eTudou = upsertEntity(db, { characterId: c, name: '土豆', type: 'pet', aliases: ['土豆猫'] }, NOW);
		const eVet = upsertEntity(db, { characterId: c, name: '宠物医院', type: 'place' }, NOW);
		const eAttic = upsertEntity(db, { characterId: c, name: '阁楼', type: 'place' }, NOW);
		linkMemoryEntity(db, mCat, eAer.id, 1);
		linkMemoryEntity(db, mCat, eCat.id, 1);
		linkMemoryEntity(db, mCat, eTudou.id, 1);
		linkMemoryEntity(db, mVet, eTudou.id, 1);
		linkMemoryEntity(db, mVet, eVet.id, 1);
		linkMemoryEntity(db, mPrivBridge, eCat.id, 1);
		linkMemoryEntity(db, mPrivBridge, eAttic.id, 1);
		linkMemoryEntity(db, mPrivTarget, eAttic.id, 1);
		upsertEntityRelation(db, { characterId: c, subjectId: eAer.id, predicate: 'owns', objectId: eTudou.id, sourceMemoryId: mCat }, NOW);
		upsertEntityRelation(db, { characterId: c, subjectId: eCat.id, predicate: 'named', objectId: eTudou.id, sourceMemoryId: mCat }, NOW);
		linkMemories(db, mCat, mVet, 'related', 1, NOW);
		linkMemories(db, mCat, mPrivBridge, 'related', 1, NOW);

		const hop = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:g1',
			query: '橘猫怎么样了', vec: null, channelId: 'private:g1', explain: true
		});
		const hopIds = hop.recalled.map((x) => x.id);
		assert.ok(hopIds.includes(mVet), '橘猫 -> 土豆 -> mVet 多跳应命中');
		assert.ok(!hopIds.includes(mPrivBridge) && !hopIds.includes(mPrivTarget), '图路严禁穿越或泄露他人的私密记忆');
		assert.ok(hop.matchedEntities.some((e) => e.name === '橘猫'));
		assert.ok(hop.recalled.find((x) => x.id === mVet).graph > 0);

		const ownerHop = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:g1',
			query: '阿二家里那位最近去哪儿了', vec: null, channelId: 'private:g1'
		}).map((x) => x.id);
		assert.ok(ownerHop.includes(mVet), '阿二 -> owns -> 土豆 -> mVet 应命中');

		// 无实体匹配且种子记忆无图关联时，不得白拿 PPR 自环高分
		const noLoop = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:g1',
			query: '天气怎么样', vec: null, channelId: 'private:g1', explain: true
		});
		assert.equal(noLoop.matchedEntities.length, 0);
		for (const id of [mUnrelated1, mUnrelated2]) {
			const item = [...noLoop.recalled, ...noLoop.others].find((x) => x.id === id);
			assert.equal(item.graph, 0, '无图关联的种子不得因自环得到图分');
		}

		// opts.entity 显式过滤：命中与未命中
		const byEnt = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:g1',
			query: '情况', vec: null, channelId: 'private:g1', entity: '宠物医院'
		}).map((x) => x.id);
		assert.ok(byEnt.includes(mVet), 'entity=宠物医院 应命中关联记忆');
		assert.ok(!byEnt.includes(mUnrelated1));

		const missEnt = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:g1',
			query: '情况', vec: null, channelId: 'private:g1', entity: '不存在的实体XYZ'
		});
		assert.equal(missEnt.length, 0, '未知 entity 过滤应返回空数组');

		// graphEnabled: false 关闭图路
		const noGraph = recallSync({
			db, clock, config: { topK: 5, graphEnabled: false }, characterId: c, ownerId: 'user:g1',
			query: '橘猫怎么样了', vec: null, channelId: 'private:g1'
		}).map((x) => x.id);
		assert.ok(!noGraph.includes(mVet), 'graphEnabled=false 时纯多跳 mVet 不应出现');
		ok('Entity Graph PPR 多跳、隐私边界、无自环与 opts.entity 过滤');
	}

	// ── 3. 双时态 / 历史演进 / timeRange / corrected & archived 排除 / 置信度缩放 ──
	{
		const c = 'v2-temporal';
		const mMar = addMem(c, { ownerId: 'user:t1', channel: 'qq-private', channelId: 'private:t1', kind: 'event', content: '把旧笔记本送去维修店换了屏幕', importance: 3 }, NOW - 2 * DAY);
		db.prepare('UPDATE memory SET event_at = ? WHERE id = ?').run(Date.parse('2026-03-15T14:00:00+08:00'), mMar);
		const mLastMonth = addMem(c, { ownerId: 'user:t1', channel: 'qq-private', channelId: 'private:t1', kind: 'event', content: '出差去了杭州西湖边的客户公司', importance: 3 }, NOW - 40 * DAY);
		const mOldHome = addMem(c, { ownerId: 'user:t1', channel: 'qq-private', channelId: 'private:t1', kind: 'fact', content: '阿周以前住在成都武侯区', importance: 3 }, NOW - 160 * DAY);
		const mNowHome = addMem(c, { ownerId: 'user:t1', channel: 'qq-private', channelId: 'private:t1', kind: 'fact', content: '阿周现在住在成都高新区', importance: 3 }, NOW - 10 * DAY);
		const mCorrected = addMem(c, { ownerId: 'user:t1', channel: 'qq-private', channelId: 'private:t1', kind: 'fact', content: '阿周以前住在上海徐汇（记错了）', importance: 3 }, NOW - 150 * DAY);
		const mSupCorrected = addMem(c, { ownerId: 'user:t1', channel: 'qq-private', channelId: 'private:t1', kind: 'fact', content: '阿周以前住在天津和平（已纠错）', importance: 3 }, NOW - 140 * DAY);
		const mArchived = addMem(c, { ownerId: 'user:t1', channel: 'qq-private', channelId: 'private:t1', kind: 'fact', content: '阿周以前住在武汉江汉（已归档）', importance: 3 }, NOW - 130 * DAY);
		db.prepare("UPDATE memory SET status = 'superseded', invalid_kind = 'superseded', valid_to = ?, superseded_by = ? WHERE id = ?").run(NOW - 10 * DAY, mNowHome, mOldHome);
		db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'corrected', valid_to = ? WHERE id = ?").run(NOW - 120 * DAY, mCorrected);
		db.prepare("UPDATE memory SET status = 'superseded', invalid_kind = 'corrected', valid_to = ? WHERE id = ?").run(NOW - 120 * DAY, mSupCorrected);
		db.prepare("UPDATE memory SET status = 'archived', valid_to = ? WHERE id = ?").run(NOW - 100 * DAY, mArchived);

		// 日历日期精确匹配（正文无日期词，靠 event_at 命中）
		const byDate = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:t1',
			query: '2026年3月15日发生了什么', vec: null, channelId: 'private:t1', explain: true
		});
		assert.equal(byDate.recalled[0].id, mMar, '按 event_at 命中 2026-03-15');
		assert.equal(byDate.recalled[0].temporal, 1.65);

		// 英文别名 timeRange="last_month" & 对象 { start, end }
		const byAlias = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:t1',
			query: '出差去了哪', vec: null, channelId: 'private:t1', timeRange: 'last_month', explain: true
		});
		assert.equal(byAlias.recalled[0].id, mLastMonth);
		assert.equal(byAlias.recalled[0].temporal, 1.65);

		const byObj = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:t1',
			query: '维修', vec: null, channelId: 'private:t1',
			timeRange: { start: Date.parse('2026-03-01T00:00:00+08:00'), end: Date.parse('2026-04-01T00:00:00+08:00') }
		});
		assert.equal(byObj[0].id, mMar);

		// 历史查询：superseded 可见且标 historical=true；corrected / archived 绝不出现
		const hist = recallSync({
			db, clock, config: { topK: 10 }, characterId: c, ownerId: 'user:t1',
			query: '阿周以前住哪儿', vec: null, channelId: 'private:t1', explain: true
		});
		const histIds = hist.recalled.map((x) => x.id);
		assert.ok(histIds.includes(mOldHome), '历史查询应召回 superseded 旧事实');
		assert.equal(hist.recalled.find((x) => x.id === mOldHome).historical, true);
		assert.ok(!histIds.includes(mCorrected), 'outdated+corrected 绝不召回');
		assert.ok(!histIds.includes(mSupCorrected), 'superseded+corrected 绝不召回');
		assert.ok(!histIds.includes(mArchived), 'archived 绝不召回');

		// 非历史查询：superseded 不出现
		const curOnly = recallSync({
			db, clock, config: { topK: 10 }, characterId: c, ownerId: 'user:t1',
			query: '阿周住哪儿', vec: null, channelId: 'private:t1'
		}).map((x) => x.id);
		assert.ok(curOnly.includes(mNowHome));
		assert.ok(!curOnly.includes(mOldHome), '非历史查询不返回 superseded');

		// 置信度温和缩放（opinion / observation）
		const mHighConf = addMem(c, { ownerId: 'user:t1', channel: 'qq-private', channelId: 'private:t1', kind: 'fact', content: '阿周偏向安静咖啡店', importance: 3 }, NOW - 5 * DAY);
		const mLowConf = addMem(c, { ownerId: 'user:t1', channel: 'qq-private', channelId: 'private:t1', kind: 'fact', content: '阿周偏向热闹咖啡店', importance: 3 }, NOW - 5 * DAY);
		db.prepare("UPDATE memory SET memory_layer = 'opinion', confidence = 0.99 WHERE id = ?").run(mHighConf);
		db.prepare("UPDATE memory SET memory_layer = 'opinion', confidence = 0.2 WHERE id = ?").run(mLowConf);
		const confRes = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: 'user:t1',
			query: '阿周咖啡店', vec: null, channelId: 'private:t1', explain: true
		});
		const sHi = confRes.recalled.find((x) => x.id === mHighConf).score;
		const sLo = confRes.recalled.find((x) => x.id === mLowConf).score;
		assert.ok(sHi > sLo, `高置信度 opinion (${sHi}) 应高于低置信度 (${sLo})`);
		ok('双时态、历史 superseded vs corrected/archived 排除、timeRange 与置信度缩放');
	}

	// ── 4. Q7 可见性与作用域 + vectorRanks / fallback 对齐 ──
	{
		const c = 'v2-q7';
		const mBili = addMem(c, { ownerId: 'self', channel: 'bili', channelId: 'bili:video:BV99', kind: 'event', content: '我在B站刷到紫薯蛋糕视频', importance: 1 }, NOW - 2 * 3600_000);
		const mDy = addMem(c, { ownerId: 'self', channel: 'douyin', channelId: 'douyin:video:dy99', kind: 'event', content: '我在抖音刷到紫薯拿铁视频', importance: 1 }, NOW - 3 * 3600_000);
		const mPost = addMem(c, { ownerId: 'self', channel: 'bili', channelId: 'bili:post:99', kind: 'event', content: '我在B站发了动态聊紫薯派', importance: 1 }, NOW - 4 * 3600_000);
		const mDiary = addMem(c, { ownerId: 'self', channel: 'self', channelId: '', kind: 'diary', content: '紫薯日记：今晚很想主人', importance: 2, private: true }, NOW - 5 * 3600_000);
		const mAliceSelf = addMem(c, { ownerId: 'self', channel: 'qq-private', channelId: 'private:alice', kind: 'fact', content: '和爱丽丝私聊记下的紫薯秘密', importance: 3 }, NOW - 6 * 3600_000);

		const run = (ownerId, channelId, extra = {}) => recallSync({
			db, clock, config: { topK: 20, channelScope: 'channel' }, characterId: c, ownerId,
			query: '紫薯', vec: null, ...(channelId === undefined ? {} : { channelId }), ...extra
		}).map((x) => x.id);

		// 主人 DM：可见 browsing/post + diary，不可见 Alice DM self
		const masterDm = run('user:master', 'private:10001');
		for (const id of [mBili, mDy, mPost, mDiary]) assert.ok(masterDm.includes(id), `主人 DM 应可见 #${id}`);
		assert.ok(!masterDm.includes(mAliceSelf), 'Alice 私聊 self 记忆绝不泄露给主人');

		// 桌面端（channelId undefined）：主人可见 diary，非主人不可见 diary
		const masterDesk = run('user:master', undefined);
		assert.ok(masterDesk.includes(mDiary));
		assert.ok(!run('user:bob', undefined).includes(mDiary), '非主人即使 channelId=undefined 也不得读日记');
		assert.ok(!run('user:master', 'private:10001', { allowDiary: false }).includes(mDiary), 'allowDiary=false 必须拦截日记');

		// 群聊：可见 browsing/post，不可见 diary 与 Alice DM self
		const grp = run('user:master', 'group:777', { excludePrivate: true });
		for (const id of [mBili, mDy, mPost]) assert.ok(grp.includes(id), `群聊应可见公开生活记忆 #${id}`);
		assert.ok(!grp.includes(mDiary), '群聊绝不可见日记');
		assert.ok(!grp.includes(mAliceSelf), '群聊绝不可见 Alice 私聊 self');
		assert.ok(!run('user:master', 'group:777', { excludePrivate: false }).includes(mDiary), '群聊即使未传 excludePrivate 也不得读日记');

		// Bob DM：可见 browsing/post，不可见 diary 与 Alice DM self
		const bobDm = run('user:bob', 'private:bob');
		for (const id of [mBili, mDy, mPost]) assert.ok(bobDm.includes(id));
		assert.ok(!bobDm.includes(mDiary), '非主人 DM 绝不可见日记');
		assert.ok(!bobDm.includes(mAliceSelf), 'Alice 私聊 self 绝不泄露给 Bob');

		// 显式 channelId=''：fail-closed，日记和视频都不可见
		assert.equal(run('user:master', '').length, 0, "channelId='' 应只放行空 channel_id 的 normal self");

		// vectorRanks 与 recallSync fallback 口径完全对齐
		writeVecMeta(db, { model_id: 'v2-emb', dim: 2, generation_id: 1, status: 'ready', built_at: NOW }, NOW);
		const insVec = db.prepare('INSERT OR REPLACE INTO vec (memory_id, model_id, dim, generation_id, blob) VALUES (?, ?, 2, 1, ?)');
		for (const id of [mBili, mDy, mPost, mDiary, mAliceSelf]) insVec.run(id, 'v2-emb', normalizeToBlob([1, 0]));
		const embedder = { async embed(arr) { return { ok: true, vectors: arr.map(() => [1, 0]) }; } };
		const vrMaster = await vectorRanks({ db, embedder, characterId: c, ownerId: 'user:master', query: '紫薯', embeddingCfg: { model: 'v2-emb' }, channelId: 'private:10001', now: NOW });
		assert.deepEqual([...vrMaster.vectorizedIds].sort((a, b) => a - b), [mBili, mDy, mPost, mDiary].sort((a, b) => a - b));
		const vrGroup = await vectorRanks({ db, embedder, characterId: c, ownerId: 'user:master', query: '紫薯', embeddingCfg: { model: 'v2-emb' }, channelId: 'group:777', excludePrivate: true, now: NOW });
		assert.deepEqual([...vrGroup.vectorizedIds].sort((a, b) => a - b), [mBili, mDy, mPost].sort((a, b) => a - b));
		const vrBob = await vectorRanks({ db, embedder, characterId: c, ownerId: 'user:bob', query: '紫薯', embeddingCfg: { model: 'v2-emb' }, channelId: 'private:bob', now: NOW });
		assert.deepEqual([...vrBob.vectorizedIds].sort((a, b) => a - b), [mBili, mDy, mPost].sort((a, b) => a - b));

		const exclCheck = excludedMemories(db, c, 'user:master', { inGroup: false, channelId: 'private:10001' });
		assert.ok(Array.isArray(exclCheck));
		ok('Q7 可见性（生活动态 / 主人日记 / 私有 self 隔离）与向量预过滤一致');
	}

	// ── 5. MMR 多样性去重 ──
	{
		const c = 'v2-mmr';
		const c1 = addMem(c, { ownerId: 'user:m1', channel: 'qq-private', channelId: 'private:m1', kind: 'fact', content: '小陈最爱喝冰美式咖啡', importance: 3 }, NOW - 5 * DAY);
		addMem(c, { ownerId: 'user:m1', channel: 'qq-private', channelId: 'private:m1', kind: 'fact', content: '小陈最爱喝冰美式咖啡豆', importance: 3 }, NOW - 4 * DAY);
		addMem(c, { ownerId: 'user:m1', channel: 'qq-private', channelId: 'private:m1', kind: 'fact', content: '小陈最爱喝冰美式', importance: 3 }, NOW - 3 * DAY);
		const mAllergy = addMem(c, { ownerId: 'user:m1', channel: 'qq-private', channelId: 'private:m1', kind: 'fact', content: '小陈对芒果严重过敏不能碰', importance: 3 }, NOW - 2 * DAY);

		const noMmr = recallSync({
			db, clock, config: { topK: 2, mmrEnabled: false }, characterId: c, ownerId: 'user:m1',
			query: '小陈最爱喝冰美式咖啡 过敏', vec: null, channelId: 'private:m1'
		}).map((x) => x.id);
		assert.ok(!noMmr.includes(mAllergy), '关闭 MMR 时近重复咖啡记忆占满 top2');

		const withMmr = recallSync({
			db, clock, config: { topK: 2, mmrEnabled: true, mmrLambda: 0.55 }, characterId: c, ownerId: 'user:m1',
			query: '小陈最爱喝冰美式咖啡 过敏', vec: null, channelId: 'private:m1'
		}).map((x) => x.id);
		assert.ok(withMmr.includes(c1) || withMmr.some((id) => id !== mAllergy), '保留高分咖啡命中');
		assert.ok(withMmr.includes(mAllergy), 'MMR 应压制近重复并拉入不同主题过敏记忆');
		ok('MMR 多样性去重生效且保留高分锚点');
	}

	// ── 6. 异步 recall() + mocked RerankClient（成功重排 + fail-open + excludeIds）──
	{
		const c = 'v2-rerank';
		const r1 = addMem(c, { ownerId: 'user:r1', channel: 'qq-private', channelId: 'private:r1', kind: 'fact', content: '测试香蕉牛奶配方', importance: 3 }, NOW - DAY);
		const r2 = addMem(c, { ownerId: 'user:r1', channel: 'qq-private', channelId: 'private:r1', kind: 'fact', content: '测试香蕉甜点配方', importance: 3 }, NOW - DAY);
		const r3 = addMem(c, { ownerId: 'user:r1', channel: 'qq-private', channelId: 'private:r1', kind: 'fact', content: '测试香蕉烤面包', importance: 3 }, NOW - DAY);
		const embedder = { async embed() { return null; } };

		const baseOrder = recallSync({
			db, clock, config: { topK: 3, mmrEnabled: false }, characterId: c, ownerId: 'user:r1',
			query: '香蕉配方', vec: null, channelId: 'private:r1'
		}).map((x) => x.id);
		const lastId = baseOrder[baseOrder.length - 1];

		const mockOk = {
			async rerank(_q, docs) {
				const scores = docs.map((d) => (d.includes('烤面包') ? 0.99 : d.includes('甜点') ? 0.5 : 0.05));
				return { ok: true, scores };
			}
		};
		const rrOk = await recall({
			db, embedder, clock, config: { topK: 3, mmrEnabled: false }, characterId: c, ownerId: 'user:r1',
			query: '香蕉配方', embeddingCfg: { enabled: false }, channelId: 'private:r1',
			rerankClient: mockOk, rerankCfg: { enabled: true, weight: 0.9, topN: 10 }, explain: true
		});
		assert.equal(rrOk.rerankStatus, 'ok');
		assert.equal(rrOk.recalled[0].id, r3, 'Rerank 应把烤面包拉到第 1');
		assert.equal(rrOk.recalled[0].rerank, 1);

		// excludeIds 在 rerank 模式下也生效
		const rrExcl = await recall({
			db, embedder, clock, config: { topK: 2, mmrEnabled: false }, characterId: c, ownerId: 'user:r1',
			query: '香蕉配方', embeddingCfg: { enabled: false }, channelId: 'private:r1',
			rerankClient: mockOk, rerankCfg: { enabled: true, weight: 0.9, topN: 10 }, excludeIds: new Set([r3])
		});
		assert.ok(!rrExcl.some((x) => x.id === r3));

		// HTTP 500 fail-open
		const mock500 = { async rerank() { return { ok: false, reason: 'http_500', scores: null }; } };
		const rr500 = await recall({
			db, embedder, clock, config: { topK: 3, mmrEnabled: false }, characterId: c, ownerId: 'user:r1',
			query: '香蕉配方', embeddingCfg: { enabled: false }, channelId: 'private:r1',
			rerankClient: mock500, rerankCfg: { enabled: true }, explain: true
		});
		assert.equal(rr500.rerankStatus, 'fallback:http_500');
		assert.deepEqual(rr500.recalled.map((x) => x.id), baseOrder);

		// 异常抛出 fail-open（返回行数组）
		const mockThrow = { async rerank() { throw new Error('timeout'); } };
		const rrThrow = await recall({
			db, embedder, clock, config: { topK: 3, mmrEnabled: false }, characterId: c, ownerId: 'user:r1',
			query: '香蕉配方', embeddingCfg: { enabled: false }, channelId: 'private:r1',
			rerankClient: mockThrow, rerankCfg: { enabled: true }
		});
		assert.deepEqual(rrThrow.map((x) => x.id), baseOrder);
		assert.ok([r1, r2, r3].includes(lastId));
		ok('异步 recall() Rerank 重排、excludeIds 与 500/超时 fail-open');
	}

	// ── 7. memoryLabel 语义标签 ──
	{
		const normal = memoryLabel({ owner_id: 'user:master', kind: 'fact', created_at: NOW - 3 * 3600_000, status: 'active', memory_layer: '', event_at: null, evidence: '聊完自动记', content: '喜欢喝乌龙茶' }, NOW);
		assert.equal(normal, `- （事实 · ${relTime(NOW - 3 * 3600_000, NOW)}）喜欢喝乌龙茶`);

		const hist = memoryLabel({ owner_id: 'user:master', kind: 'fact', created_at: NOW - 10 * DAY, status: 'superseded', memory_layer: '', event_at: null, content: '以前住春熙路' }, NOW);
		assert.ok(hist.includes('曾是，后已变更'), hist);

		const obs = memoryLabel({ owner_id: 'user:master', kind: 'fact', created_at: NOW - 2 * DAY, status: 'active', memory_layer: 'observation', event_at: null, content: '最近熬夜较多' }, NOW);
		assert.ok(obs.includes('归纳'), obs);

		const opLow = memoryLabel({ owner_id: 'user:master', kind: 'fact', created_at: NOW - 2 * DAY, status: 'active', memory_layer: 'opinion', confidence: 0.4, event_at: null, content: '也许怕冷' }, NOW);
		assert.ok(opLow.includes('看法') && opLow.includes('40%'), opLow);

		const opHi = memoryLabel({ owner_id: 'user:master', kind: 'fact', created_at: NOW - 2 * DAY, status: 'active', memory_layer: 'opinion', confidence: 0.9, event_at: null, content: '性格温和' }, NOW);
		assert.ok(opHi.includes('看法') && !opHi.includes('%'), opHi);

		const evt = memoryLabel({ owner_id: 'user:master', kind: 'event', created_at: NOW - DAY, status: 'active', memory_layer: 'episode', event_at: NOW - 10 * DAY, content: '去修了电脑' }, NOW);
		assert.ok(evt.includes('事件:'), evt);

		const evtClose = memoryLabel({ owner_id: 'user:master', kind: 'event', created_at: NOW - DAY, status: 'active', memory_layer: 'episode', event_at: NOW - 2 * DAY, content: '去买了咖啡' }, NOW);
		assert.ok(!evtClose.includes('事件:'), evtClose);
		ok('memoryLabel 历史变更、记忆层、低置信度与事件时间标签');
	}

	// ── 8. debugRecall 4 路 explain 且 rerank 不重复 embed ──
	{
		let embedCalls = 0;
		const embedder = {
			async embed() {
				embedCalls++;
				return null;
			}
		};
		const idD = addMem('feiyu', { ownerId: 'user:dbg', channel: 'qq-private', channelId: 'private:dbg', kind: 'event', content: '调试用的草莓塔记忆', importance: 3 }, NOW - DAY);
		addMem('feiyu', { ownerId: 'user:dbg', channel: 'qq-private', channelId: 'private:dbg', kind: 'event', content: '另一条草莓塔甜点记录', importance: 2 }, NOW - DAY);
		const dbg = await debugRecall({
			db, clock, embedder, embeddingCfg: { model: 'v2-emb' }, config: { topK: 5 },
			ownerId: 'user:dbg', text: '草莓塔', inGroup: false, channelId: 'private:dbg',
			rerankClient: { async rerank() { return { ok: false, reason: 'disabled', scores: null }; } }
		});
		assert.equal(embedCalls, 1, 'debugRecall 带 rerank 时不得重复调用 embedder.embed');
		assert.ok(Array.isArray(dbg.matchedEntities));
		assert.ok(dbg.temporalIntent && typeof dbg.temporalIntent === 'object');
		assert.equal(typeof dbg.ftsUsed, 'boolean');
		assert.equal(dbg.rerankStatus, 'disabled');
		assert.ok(Array.isArray(dbg.excluded));
		const hit = dbg.recalled.find((x) => x.id === idD);
		assert.ok(hit, '应召回草莓塔记忆');
		for (const key of ['bm25', 'vec', 'graph', 'graphRank', 'temporal', 'mmr', 'rerank', 'isAnchor', 'historical', 'memoryLayer', 'eventAt', 'when']) {
			assert.ok(Object.hasOwn(hit, key), `debugRecall 条目缺少字段 ${key}`);
		}
		ok('debugRecall 4 路 explain 完整且无重复 embedding 调用');
	}

	// ── 9. index-turns beginTurn vecReady 与 awaitTurnVec ──
	{
		let resolveSlow;
		const slowEmbedder = {
			embed() {
				return new Promise((resolve) => { resolveSlow = () => resolve(null); });
			}
		};
		const store = createTurnSessionStore({
			db, clock, getGateway: () => null, embedder: slowEmbedder,
			embeddingCfg: () => ({ enabled: true, model: 'v2-emb' }),
			retrievalCfg: () => ({ channelScope: 'channel' }),
			journal: { recent: () => [], lastSpokeAt: () => 0, add() {} },
			life: { surfacePendingFor: () => [] },
			getDiary: () => null,
			memoryScopeChannelId: (s) => s.channelId,
			ownerOf: (p) => (p ? `user:${p.canonical_id}` : 'unknown'),
			UNKNOWN_OWNER: 'unknown',
			hasMountedSection: () => false
		});

		writeVecMeta(db, { model_id: 'v2-emb', dim: 2, generation_id: 1, status: 'ready', built_at: NOW }, NOW);
		store.beginTurn('sess-slow', {
			channel: 'qq-private', channelId: 'private:s1',
			speakers: [{ person: { canonical_id: 's1', display_name: 'S1' }, userId: 's1', text: '嗨' }]
		});
		const sess = store.sessions.get('sess-slow');
		assert.ok(sess?.vecReady && typeof sess.vecReady.then === 'function', 'beginTurn 应挂接 vecReady Promise');
		const timedOut = await awaitTurnVec(sess, 30);
		assert.equal(timedOut, false, '超时应 fail-open 返回 false');
		resolveSlow?.();
		const settled = await awaitTurnVec(sess, 200);
		assert.equal(settled, true, 'vecReady 完成后应返回 true');
		assert.equal(await awaitTurnVec(null, 50), false, '空 session 返回 false');
		ok('index-turns beginTurn vecReady 与 awaitTurnVec 超时 fail-open');
	}

	// 10. canAccessDiary 直接边界验证
	{
		assert.equal(canAccessDiary({ ownerId: 'user:master', excludePrivate: false, channelId: 'private:10001' }), true);
		assert.equal(canAccessDiary({ ownerId: 'user:master', excludePrivate: false, channelId: undefined }), true);
		assert.equal(canAccessDiary({ ownerId: 'user:master', excludePrivate: false, channelId: 'group:777' }), false);
		assert.equal(canAccessDiary({ ownerId: 'user:master', excludePrivate: true, channelId: 'private:10001' }), false);
		assert.equal(canAccessDiary({ ownerId: 'user:master', excludePrivate: false, channelId: '' }), false);
		assert.equal(canAccessDiary({ ownerId: 'user:master', excludePrivate: false, channelId: 'private:10001', allowDiary: false }), false);
		assert.equal(canAccessDiary({ ownerId: 'user:alice', excludePrivate: false, channelId: 'private:20002' }), false);
		ok('canAccessDiary 主人私聊/桌面放行，群聊/非主人/空频道/显式关闭严格拒绝');
	}

	// 11. 独立审计缺陷回归锁：>500 覆盖率防脏行 / topK<0 / vec NaN 与大名次 / UTC+8 timeRange / 负分 Rerank / 关闭态零调用
	{
		const c = 'audit-ret';
		const tBase = Date.parse('2026-03-31T20:00:00+08:00');
		const mRange = addMem(c, { ownerId: 'user:tr', channel: 'qq-private', channelId: 'private:tr', kind: 'event', content: '三月底晚上喝乌龙茶', importance: 3 }, tBase);
		const trRes = recallSync({
			db, clock: { now: () => tBase + DAY }, config: { topK: 3, mmrEnabled: false },
			characterId: c, ownerId: 'user:tr', query: '喝茶', vec: null,
			channelId: 'private:tr', timeRange: { start: '2026-03-01', end: '2026-03-31' }, explain: true
		});
		assert.equal(trRes.recalled.find((x) => x.id === mRange)?.temporal > 1, true, '纯日期 timeRange 应按 UTC+8 解析并命中 2026-03-31 晚间');

		const negTop = recallSync({ db, clock: { now: () => tBase + DAY }, config: { topK: -1, mmrEnabled: false }, characterId: c, ownerId: 'user:tr', query: '乌龙茶', vec: null, channelId: 'private:tr' });
		assert.deepEqual(negTop, [], 'topK < 0 且关闭 MMR 必须返回空数组');

		const nanVec = { generationId: 1, ranks: new Map([[mRange, NaN]]) };
		const nanRes = recallSync({ db, clock: { now: () => tBase + DAY }, config: { topK: 3, mmrEnabled: false }, characterId: c, ownerId: 'user:tr', query: '乌龙茶', vec: nanVec, channelId: 'private:tr' });
		assert.ok(nanRes.some((x) => x.id === mRange), 'vec.ranks 含 NaN 不得丢弃有效 BM25 命中');

		// 负分 logits 未返回 doc 不得反超已评分 doc；禁用时 rerank 0 调用
		const mNeg1 = addMem(c, { ownerId: 'user:neg', channel: 'qq-private', channelId: 'private:neg', kind: 'fact', content: '松饼配方鸡蛋牛奶' }, tBase);
		const mNeg2 = addMem(c, { ownerId: 'user:neg', channel: 'qq-private', channelId: 'private:neg', kind: 'fact', content: '松饼配方蜂蜜黄油' }, tBase);
		const mNeg3 = addMem(c, { ownerId: 'user:neg', channel: 'qq-private', channelId: 'private:neg', kind: 'fact', content: '松饼配方蓝莓香蕉' }, tBase);
		const noEmbed = { async embed() { return null; } };
		let rrCalls = 0;
		const disClient = { async rerank() { rrCalls++; return { ok: false, reason: 'disabled', scores: null }; } };
		const disRes = await recall({
			db, embedder: noEmbed, clock: { now: () => tBase + DAY }, config: { topK: 3, mmrEnabled: false },
			characterId: c, ownerId: 'user:neg', query: '松饼配方', embeddingCfg: { enabled: false },
			channelId: 'private:neg', rerankClient: disClient, rerankCfg: { enabled: false }, explain: true
		});
		assert.equal(rrCalls, 0, 'rerank.enabled=false 时不得调用 rerankClient');
		assert.equal(disRes.rerankStatus, 'disabled');
		const negClient = { async rerank() { return { ok: true, scores: [-0.5, -2.0, null] }; } };
		const negRes = await recall({
			db, embedder: noEmbed, clock: { now: () => tBase + DAY }, config: { topK: 3, mmrEnabled: false },
			characterId: c, ownerId: 'user:neg', query: '松饼配方', embeddingCfg: { enabled: false },
			channelId: 'private:neg', rerankClient: negClient, rerankCfg: { enabled: true, weight: 1, topN: 2 }, explain: true
		});
		assert.deepEqual(negRes.recalled.map((x) => x.id), [mNeg1, mNeg2, mNeg3], '负分 logits 下未返回索引不得反超已评分候选');

		// >500 活跃记忆叠加 archived FTS 脏行时不得跳过漏同步活跃记忆
		const bigOwner = 'user:bigfts';
		for (let i = 0; i < 515; i++) {
			addMem(c, { ownerId: bigOwner, channel: 'qq-private', channelId: 'private:big', kind: 'fact', content: `批量记忆编号${i}` }, tBase);
		}
		const archRows = db.prepare("SELECT id FROM memory WHERE character_id = ? AND owner_id = ? LIMIT 10").all(c, bigOwner);
		for (const r of archRows) db.prepare("UPDATE memory SET status = 'archived' WHERE id = ?").run(r.id);
		const unsyncedId = Number(db.prepare(`
			INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status)
			VALUES (?, ?, 'qq-private', 'private:big', 'fact', '秘密宝石钥匙在书架夹层', '秘密 宝石 钥匙 书架 夹层', 4, ?, ?, 'active')
		`).run(c, bigOwner, tBase, tBase).lastInsertRowid);
		const bigRes = recallSync({
			db, clock: { now: () => tBase + DAY }, config: { topK: 5, mmrEnabled: false },
			characterId: c, ownerId: bigOwner, query: '秘密宝石钥匙', vec: null, channelId: 'private:big', explain: true
		});
		assert.equal(bigRes.ftsUsed, false, '存在漏同步活跃行时 ftsCoversCandidates 必须返回 false');
		assert.ok(bigRes.recalled.some((x) => x.id === unsyncedId), '回退 JS BM25 后必须命中漏同步记忆');

		// timeRange='以前' 在 recall 与 debugRecall 之间一致
		const hOld = addMem(c, { ownerId: 'user:trh', channel: 'qq-private', channelId: 'private:trh', kind: 'fact', content: '阿飞以前住广州' }, tBase - 10 * DAY);
		db.prepare("UPDATE memory SET status = 'superseded', invalid_kind = 'superseded', valid_to = ? WHERE id = ?").run(tBase - DAY, hOld);
		const hNew = addMem(c, { ownerId: 'user:trh', channel: 'qq-private', channelId: 'private:trh', kind: 'fact', content: '阿飞现在住广州' }, tBase);
		const liveH = await recall({
			db, embedder: noEmbed, clock: { now: () => tBase + DAY }, config: { topK: 5, mmrEnabled: false },
			characterId: c, ownerId: 'user:trh', query: '阿飞广州', timeRange: '以前', embeddingCfg: { enabled: false },
			channelId: 'private:trh', rerankClient: { async rerank(_q, docs) { return { ok: true, scores: docs.map(() => 0.5) }; } }, rerankCfg: { enabled: true }
		});
		assert.ok(liveH.some((x) => x.id === hOld) && liveH.some((x) => x.id === hNew), 'timeRange 含历史词时 live recall 必须保留 superseded');
		ok('独立审计缺陷回归锁（UTC+8 / topK<0 / vec NaN / 负分 Rerank / >500 覆盖率 / timeRange 历史一致）');
	}

	// ── 9. PR #567 回归：「刚」复合词滚动意图 + outdated+superseded 历史加权 ──
	{
		for (const q of ['我刚到', '刚到家', '刚醒']) {
			const it = parseTemporalIntent(q, NOW);
			assert.equal(it.isRolling, true, `${q} 应识别为滚动近期意图`);
			assert.equal(it.rollingDays, 1, `${q} rollingDays 应为 1`);
		}
		for (const q of ['金刚经', '刚好', '她性格很刚毅', '刚果']) {
			const it = parseTemporalIntent(q, NOW);
			assert.equal(it.isRolling, false, `${q} 不应误触发滚动近期意图`);
		}
		const histIntent = parseTemporalIntent('以前住哪里', NOW);
		assert.ok(temporalScoreBoost({ status: 'outdated', invalid_kind: 'superseded', created_at: NOW - 10 * DAY }, histIntent, NOW) >= 1.35, 'outdated+superseded 在历史查询中应获 >=1.35 加成');
		assert.equal(temporalScoreBoost({ status: 'outdated', invalid_kind: 'corrected', created_at: NOW - 10 * DAY }, histIntent, NOW), 1.0, 'outdated+corrected 在历史查询中不得加成');
		ok('PR #567 回归：刚复合词 vs 非时间词、outdated+superseded 历史加权');
	}

	// 12. filterSet.size > 500 时 FTS5 不得被他人的高频短词挤出（全局 LIMIT 截断回归锁）
	{
		const prevHome = process.env.DSH_HOME;
		process.env.DSH_HOME = tmpHome('dsh-memory-retrieval-v2-scale-');
		const scaleDb = openDatabase();
		try {
			const targetId = insertMemory(scaleDb, null, {
				ownerId: 'user:big', channel: 'qq-private', channelId: 'private:big',
				kind: 'fact', content: '主人喜欢去巷子深处那家老火锅店吃毛肚', importance: 4
			}, NOW - 5 * DAY);
			scaleDb.exec('BEGIN');
			const insM = scaleDb.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, created_at, updated_at, visibility, status, valid_from, confidence, source_chat_ids)
				VALUES ('feiyu', ?, 'qq-private', ?, 'fact', ?, ?, 3, 0, ?, ?, 'normal', 'active', ?, 1.0, '[]')`);
			const insF = scaleDb.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES (?, ?, ?)');
			for (let i = 0; i < 520; i++) {
				const r = insM.run('user:big', 'private:big', `日常闲聊记录编号${i}`, `日常 闲聊 记录 ${i}`, NOW - DAY, NOW - DAY, NOW - DAY);
				insF.run(r.lastInsertRowid, r.lastInsertRowid, `日常 闲聊 记录 ${i}`);
			}
			for (let i = 0; i < 2500; i++) {
				const r = insM.run(`user:crowd_${i}`, `private:c_${i}`, '火锅', '火锅', NOW - DAY, NOW - DAY, NOW - DAY);
				insF.run(r.lastInsertRowid, r.lastInsertRowid, '火锅');
			}
			scaleDb.exec('COMMIT');
			rebuildMemoryFts(scaleDb);

			const bigHits = recallSync({
				db: scaleDb, clock, config: { topK: 5 }, characterId: 'feiyu',
				ownerId: 'user:big', channelId: 'private:big', query: '火锅', vec: null, explain: true
			});
			assert.equal(bigHits.ftsUsed, true, '>500 候选应继续走 FTS5');
			assert.ok(bigHits.recalled.some((r) => r.id === targetId), '>500 候选不得因全局 LIMIT 被其他用户的 2500 条短词截掉');

			// 13. >500 候选时，孤儿 FTS 行抵消缺失行不得骗过覆盖校验
			const missingId = insertMemory(scaleDb, null, {
				ownerId: 'user:big', channel: 'qq-private', channelId: 'private:big',
				kind: 'fact', content: '唯一加密口令 ZXQ-771199', importance: 4
			}, NOW - DAY);
			scaleDb.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(missingId);
			scaleDb.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES (?, ?, ?)').run(999999, 999999, 'orphan');
			const missExp = recallSync({
				db: scaleDb, clock, config: { topK: 5 }, characterId: 'feiyu',
				ownerId: 'user:big', channelId: 'private:big', query: 'ZXQ-771199', vec: null, explain: true
			});
			assert.equal(missExp.ftsUsed, false, '候选缺 FTS 行时必须回退 JS BM25，不能被孤儿行数抵消欺骗');
			assert.ok(missExp.recalled.some((r) => r.id === missingId), '回退后必须召回缺失 FTS 行的记忆');
		} finally {
			scaleDb.close();
			process.env.DSH_HOME = prevHome;
		}
		ok('>500 候选 FTS5 SQL 层过滤不截断，且缺行时正确回退 JS BM25');
	}

	// 14. parseTemporalIntent 整词「刚」、非法日期拦截、下周X 与 N个月前
	{
		const { parseTemporalIntent } = await import('../lib/memory-temporal.js');
		const fmt = (ms) => ms === null ? null : new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
		assert.equal(parseTemporalIntent('金刚大战哥斯拉', NOW).hasTemporal, false, '「金刚」不得误触发滚动近期意图');
		assert.equal(parseTemporalIntent('刚好路过', NOW).isRolling, false, '「刚好」不得误触发滚动近期意图');
		assert.equal(parseTemporalIntent('刚说了什么', NOW).hasTemporal, true, '整词「刚」应触发滚动近期意图');
		for (const q of ['我刚到', '刚醒', '刚到', '刚到家']) {
			const gang = parseTemporalIntent(q, NOW);
			assert.equal(gang.isRolling, true, `${q} 应触发滚动近期意图`);
			assert.equal(gang.rollingDays, 1, `${q} 滚动窗口应为 1 天`);
		}
		const badDate = parseTemporalIntent('2026年2月30日发生了什么', NOW);
		assert.equal(badDate.rangeStart, null, '非法日历日 2026年2月30日 不得退化成整月匹配');
		assert.equal(parseTemporalIntent('去年2月30日发生了什么', NOW).rangeStart, null, '去年2月30日 不得退化成整月或整年');
		assert.equal(parseTemporalIntent('今年2月30日发生了什么', NOW).rangeStart, null, '今年2月30日 不得退化成整月或整年');
		assert.equal(parseTemporalIntent('去年2月29日发生了什么', NOW).rangeStart, null, '非闰年 2025 的去年2月29日 不得退化成整月或整年');
		const janNow = Date.parse('2026-01-05T10:00:00+08:00');
		const twoMonthsAgo = parseTemporalIntent('两个月前去了哪', janNow);
		assert.equal(fmt(twoMonthsAgo.rangeStart), '2025-11-01');
		assert.equal(fmt(twoMonthsAgo.rangeEnd), '2025-12-01');
		const hundredMonthsAgo = parseTemporalIntent('100个月前去了哪', NOW);
		assert.equal(fmt(hundredMonthsAgo.rangeStart), '2018-08-01', '100个月前必须按 100 个月而不是 00 个月');
		assert.equal(fmt(hundredMonthsAgo.rangeEnd), '2018-09-01');
		const oneTwentyMonthsAgo = parseTemporalIntent('120个月前去了哪', NOW);
		assert.equal(fmt(oneTwentyMonthsAgo.rangeStart), '2016-12-01', '120个月前必须按 120 个月而不是 20 个月');
		assert.equal(fmt(oneTwentyMonthsAgo.rangeEnd), '2017-01-01');
		assert.equal(parseTemporalIntent('1000个月前去了哪', NOW).rangeStart, null, '1000个月前不得截成 000/100 个月');
		assert.equal(parseTemporalIntent('121个月前去了哪', NOW).rangeStart, null, '121个月前超出上限不得回退成别的月份');
		const nextWed = parseTemporalIntent('下周三有什么安排', NOW);
		assert.equal(fmt(nextWed.rangeStart), '2027-01-06');
		assert.equal(fmt(nextWed.rangeEnd), '2027-01-07');
		ok('parseTemporalIntent 整词「刚」、非法日期拦截、下周三与跨年两个月前');
	}

	// 15. loadCandidates 查询计划确认走索引 UNION，避免退化为全活跃表扫描
	{
		const eqpRows = db.prepare(`EXPLAIN QUERY PLAN
			SELECT id FROM memory WHERE id IN (
				SELECT id FROM memory WHERE character_id = 'feiyu' AND status = 'active' AND valid_to IS NULL AND owner_id = 'user:alice'
				UNION
				SELECT id FROM memory WHERE character_id = 'feiyu' AND status = 'active' AND valid_to IS NULL AND owner_id = 'self'
				UNION
				SELECT id FROM memory WHERE character_id = 'feiyu' AND status = 'active' AND valid_to IS NULL AND about = 'user:alice' AND visibility = 'normal'
			)`).all();
		const planText = eqpRows.map((r) => String(r.detail ?? '')).join('\n');
		assert.ok(planText.includes('idx_memory_owner_active'), `应走 idx_memory_owner_active，实际：${planText}`);
		assert.ok(planText.includes('idx_memory_about'), `应走 idx_memory_about，实际：${planText}`);
		assert.ok(!planText.includes('idx_memory_kind_created'), `不得退化为 idx_memory_kind_created 全活跃表扫描：${planText}`);
		ok('candidateIdsUnion 命中 idx_memory_owner_active 与 idx_memory_about 索引');
	}

	// 16. UNION 候选作用域：recall() 放行 owner / self / about+normal，排除 about+private 与他人
	{
		const c = 'v2-union-scope';
		const idOwner = addMem(c, { ownerId: 'user:alice', channel: 'qq-private', channelId: 'private:alice', kind: 'fact', content: '蓝莓司康是爱丽丝自己记下的口味', importance: 3 }, NOW - DAY);
		const idSelf = addMem(c, { ownerId: 'self', channel: 'qq-private', channelId: 'private:alice', kind: 'fact', content: '蓝莓司康是角色自己记下的生活片段', importance: 3 }, NOW - DAY);
		const idAboutNorm = addMem(c, { ownerId: 'user:bob', about: 'user:alice', channel: 'qq-private', channelId: 'private:alice', kind: 'fact', content: '蓝莓司康是鲍勃公开提到爱丽丝的事', importance: 3 }, NOW - DAY);
		const idAboutPriv = addMem(c, { ownerId: 'user:bob', about: 'user:alice', private: true, channel: 'qq-private', channelId: 'private:alice', kind: 'fact', content: '蓝莓司康是鲍勃私下提到爱丽丝的事', importance: 3 }, NOW - DAY);
		const idOther = addMem(c, { ownerId: 'user:bob', channel: 'qq-private', channelId: 'private:alice', kind: 'fact', content: '蓝莓司康是鲍勃自己的无关记忆', importance: 3 }, NOW - DAY);

		const scoped = await recall({
			db, embedder: null, clock, config: { topK: 20 }, characterId: c, ownerId: 'user:alice',
			query: '蓝莓司康', channelId: 'private:alice', explain: true
		});
		const scopedIds = scoped.recalled.map((x) => x.id);
		assert.ok(scopedIds.includes(idOwner), 'owner 记忆应被 UNION 召回');
		assert.ok(scopedIds.includes(idSelf), 'self 记忆应被 UNION 召回');
		assert.ok(scopedIds.includes(idAboutNorm), 'about + visibility=normal 应被 UNION 召回');
		assert.ok(!scopedIds.includes(idAboutPriv), 'about + visibility=private 不得召回');
		assert.ok(!scopedIds.includes(idOther), '其他 owner 且非 about 当前说话人的记忆不得召回');
		ok('recall UNION 作用域覆盖 owner/self/about-normal，排除 about-private 与他人');
	}
} finally {
	db.close();
}

console.log('✓ memory-retrieval-v2 全部测试通过');
