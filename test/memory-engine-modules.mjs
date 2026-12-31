import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
	ensureMemoryFts,
	syncMemoryFtsRow,
	deleteMemoryFtsRow,
	rebuildMemoryFts,
	searchMemoryFts
} from '../lib/memory-fts.js';
import {
	parseTemporalIntent,
	memoryEffectiveTime,
	temporalScoreBoost,
	parseEventDateText
} from '../lib/memory-temporal.js';
import {
	ensureMemoryGraphSchema,
	normalizeEntityName,
	upsertEntity,
	linkMemoryEntity,
	upsertEntityRelation,
	linkMemories,
	extractHeuristicEntities,
	graphRecallRanks,
	getEntityDossier
} from '../lib/memory-graph.js';
import {
	mmrDiversify,
	normalizeRerankConfig,
	RerankClient
} from '../lib/memory-rerank.js';
import { tokenizeForBm25 } from '../lib/segment.js';

const DAY_MS = 86_400_000;
const TZ_MS = 8 * 3600_000;
const utc8 = (y, m, d, h = 0, mi = 0) => Date.UTC(y, m - 1, d, h, mi) - TZ_MS;

function createTestDb() {
	const db = new DatabaseSync(':memory:');
	db.exec('PRAGMA foreign_keys = ON;');
	db.exec(`
CREATE TABLE memory (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id    TEXT NOT NULL DEFAULT 'feiyu',
  owner_id        TEXT NOT NULL DEFAULT 'u1',
  channel         TEXT NOT NULL DEFAULT 'qq',
  channel_id      TEXT NOT NULL DEFAULT 'c1',
  kind            TEXT NOT NULL DEFAULT 'fact',
  content         TEXT NOT NULL,
  keywords        TEXT NOT NULL DEFAULT '',
  importance      INTEGER NOT NULL DEFAULT 1,
  emotion         INTEGER NOT NULL DEFAULT 0,
  source_session  TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  valid_to        INTEGER,
  expires_at      INTEGER,
  superseded_by   INTEGER,
  status          TEXT NOT NULL DEFAULT 'active',
  invalid_kind    TEXT,
  memory_layer    TEXT NOT NULL DEFAULT '',
  confidence      REAL NOT NULL DEFAULT 1.0,
  event_at        INTEGER,
  valid_from      INTEGER,
  source_chat_ids TEXT NOT NULL DEFAULT '[]'
);
`);
	return db;
}

function insertMem(db, { content, keywords = null, status = 'active', invalid_kind = null, created_at = utc8(2026, 4, 15, 10, 0), event_at = null, valid_from = null, valid_to = null }) {
	const kw = keywords === null ? tokenizeForBm25(content) : keywords;
	const info = db.prepare(`
		INSERT INTO memory(content, keywords, status, invalid_kind, created_at, updated_at, event_at, valid_from, valid_to)
		VALUES(?,?,?,?,?,?,?,?,?)
	`).run(content, kw, status, invalid_kind, created_at, created_at, event_at, valid_from, valid_to);
	return Number(info.lastInsertRowid);
}

// ───────────────────────── 1. FTS5 tests ─────────────────────────
{
	const db = createTestDb();
	ensureMemoryFts(db);
	// Idempotent re-run
	ensureMemoryFts(db);

	const id1 = insertMem(db, { content: '阿二下周要参加高等数学期末考试', keywords: tokenizeForBm25('阿二 下周 高等数学 期末 考试') });
	const id2 = insertMem(db, { content: '今天思考了一下人生的意义', keywords: '思考 一下 人生 意义' });
	const id3 = insertMem(db, { content: '去年搬家去了杭州西湖区', keywords: tokenizeForBm25('去年 搬家 杭州 西湖区'), status: 'superseded' });
	const id4 = insertMem(db, { content: '已归档的旧记录不应该出现考试', keywords: tokenizeForBm25('归档 旧记录 考试'), status: 'archived' });

	syncMemoryFtsRow(db, id1, '阿二 下周 高等数学 期末 考试', { alreadyTokenized: true });
	syncMemoryFtsRow(db, id2, '思考 一下 人生 意义', { alreadyTokenized: true });
	syncMemoryFtsRow(db, id3, '去年 搬家 杭州 西湖区', { alreadyTokenized: true });
	syncMemoryFtsRow(db, id4, '归档 旧记录 考试', { alreadyTokenized: true });

	// Whole-word match vs char-split match (`考试` vs `考` in `思考`)
	// Manually ensure id2 contains single char `考` to test char-split weight deterministically
	syncMemoryFtsRow(db, id2, '考 一下 人生 意义', { alreadyTokenized: true });
	const res = searchMemoryFts(db, '期末考试', new Set([id1, id2, id3]));
	assert.equal(res.ok, true);
	assert.ok(res.hits.length >= 1);
	assert.equal(res.hits[0].id, id1);
	assert.equal(res.hits[0].full, true);
	const charOnlyHit = res.hits.find((h) => h.id === id2);
	assert.ok(charOnlyHit, 'char-split fallback should still recall id2');
	assert.equal(charOnlyHit.full, false, 'single split char match must set full=false');
	assert.ok(res.hits[0].score > charOnlyHit.score * 2, 'whole-word match should score clearly higher than char-split');

	// Superseded row is searchable
	const histRes = searchMemoryFts(db, '杭州 西湖区', new Set([id1, id2, id3]));
	assert.equal(histRes.ok, true);
	assert.ok(histRes.hits.some((h) => h.id === id3));

	// Candidate set filtering excludes id4 even though it's in FTS
	const filtered = searchMemoryFts(db, '考试', new Set([id1]));
	assert.deepEqual(filtered.hits.map((h) => h.id), [id1]);

	// Delete trigger removes memory_fts row automatically
	db.prepare('DELETE FROM memory WHERE id = ?').run(id1);
	const afterDel = db.prepare('SELECT rowid FROM memory_fts WHERE rowid = ?').get(id1);
	assert.equal(afterDel, undefined);

	// Rebuild reconciles missing, stale, orphan, and archived rows
	db.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES(999, 999, ?)').run('孤儿 词项');
	// Insert misaligned rowid != id
	db.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES(888, ?, ?)').run(id3, '旧 错位');
	const rb = rebuildMemoryFts(db);
	assert.equal(rb.ok, true);
	assert.ok(rb.fixed >= 2);
	assert.equal(rb.total, 2); // id2 (active) + id3 (superseded)
	assert.equal(db.prepare('SELECT 1 FROM memory_fts WHERE rowid = 999').get(), undefined);
	assert.equal(db.prepare('SELECT 1 FROM memory_fts WHERE rowid = 888').get(), undefined);
	assert.equal(db.prepare('SELECT 1 FROM memory_fts WHERE rowid = ?').get(id4), undefined, 'archived row must be removed on rebuild');
	assert.ok(db.prepare('SELECT terms FROM memory_fts WHERE rowid = ?').get(id2)?.terms.includes('思考'), 'stale terms must be refreshed from memory.keywords');

	// deleteMemoryFtsRow helper
	assert.equal(deleteMemoryFtsRow(db, id2), 1);
	assert.equal(deleteMemoryFtsRow(db, id2), 0);

	// Empty query & special punctuation safety
	assert.deepEqual(searchMemoryFts(db, '', new Set([id3])), { ok: true, hits: [] });
	assert.deepEqual(searchMemoryFts(db, '"""***() NEAR OR AND ---', new Set([id3])), { ok: true, hits: [] });
	assert.deepEqual(searchMemoryFts(db, '杭州', new Set()), { ok: true, hits: [] });

	// SQLite FTS5 error returns { ok: false, hits: [], error }
	const brokenDb = new DatabaseSync(':memory:');
	const errRes = searchMemoryFts(brokenDb, '测试', null);
	assert.equal(errRes.ok, false);
	assert.deepEqual(errRes.hits, []);
	assert.ok(typeof errRes.error === 'string' && errRes.error.length > 0);
}

// ───────────────────────── 2. Temporal tests ─────────────────────────
{
	// Wednesday 2026-04-15 14:30 UTC+8
	const now = utc8(2026, 4, 15, 14, 30);

	const gang = parseTemporalIntent('你刚才在说什么', now);
	assert.equal(gang.hasTemporal, true);
	assert.equal(gang.isRolling, true);
	assert.equal(gang.rollingDays, 1);

	const zuijin = parseTemporalIntent('最近有没有什么好玩的事', now);
	assert.equal(zuijin.hasTemporal, true);
	assert.equal(zuijin.isRolling, true);
	assert.equal(zuijin.rollingDays, 3);

	const yest = parseTemporalIntent('昨天吃了什么', now);
	assert.equal(yest.hasTemporal, true);
	assert.equal(yest.rangeStart, utc8(2026, 4, 14));
	assert.equal(yest.rangeEnd, utc8(2026, 4, 15));

	const lastWeek = parseTemporalIntent('上周去哪玩了', now);
	assert.equal(lastWeek.hasTemporal, true);
	// 2026-04-15 is Wed -> this week Mon is 2026-04-13 -> last week is [2026-04-06, 2026-04-13)
	assert.equal(lastWeek.rangeStart, utc8(2026, 4, 6));
	assert.equal(lastWeek.rangeEnd, utc8(2026, 4, 13));

	const lastMonth = parseTemporalIntent('上个月花了多少钱', now);
	assert.equal(lastMonth.rangeStart, utc8(2026, 3, 1));
	assert.equal(lastMonth.rangeEnd, utc8(2026, 4, 1));

	const ym = parseTemporalIntent('2026年3月发生过什么', now);
	assert.equal(ym.rangeStart, utc8(2026, 3, 1));
	assert.equal(ym.rangeEnd, utc8(2026, 4, 1));

	const threeDays = parseTemporalIntent('三天前聊了什么', now);
	assert.equal(threeDays.rangeStart, utc8(2026, 4, 12));
	assert.equal(threeDays.rangeEnd, utc8(2026, 4, 13));

	const hist = parseTemporalIntent('他以前住在哪里，曾经养过猫吗', now);
	assert.equal(hist.historicalIntent, true);
	assert.equal(hist.hasTemporal, false);
	assert.ok(hist.matchedCues.includes('以前住'));
	assert.ok(hist.matchedCues.includes('曾经'));

	// `temporalScoreBoost` prefers event_at over created_at
	const eventInMarch = { created_at: utc8(2026, 4, 14), event_at: utc8(2026, 3, 20), status: 'active' };
	assert.equal(memoryEffectiveTime(eventInMarch), utc8(2026, 3, 20));
	assert.equal(temporalScoreBoost(eventInMarch, ym, now), 1.65);

	// Near window (±2 days)
	const nearMarch = { created_at: utc8(2026, 4, 2), status: 'active' };
	assert.equal(temporalScoreBoost(nearMarch, ym, now), 1.2);

	// Bi-temporal interval overlap
	const intervalRow = { valid_from: utc8(2026, 1, 1), valid_to: utc8(2026, 3, 10), created_at: utc8(2026, 1, 1), status: 'superseded' };
	assert.equal(temporalScoreBoost(intervalRow, ym, now), 1.65);

	// Rolling boost
	const recentRow = { created_at: now - 2 * 3600_000, status: 'active' };
	assert.equal(temporalScoreBoost(recentRow, gang, now), 1.5);

	// Historical boost: superseded boosted, corrected NEVER boosted
	const supersededRow = { created_at: utc8(2025, 1, 1), status: 'superseded', invalid_kind: 'superseded' };
	const correctedRow = { created_at: utc8(2025, 1, 1), status: 'superseded', invalid_kind: 'corrected' };
	assert.equal(temporalScoreBoost(supersededRow, hist, now), 1.35);
	assert.equal(temporalScoreBoost(correctedRow, hist, now), 1.0);

	// parseEventDateText
	assert.equal(parseEventDateText('2026-03-05', now), utc8(2026, 3, 5));
	assert.equal(parseEventDateText('2026-03', now), utc8(2026, 3, 1));
	assert.equal(parseEventDateText('2026-03-05T09:30', now), utc8(2026, 3, 5, 9, 30));
	assert.equal(parseEventDateText('昨天', now), utc8(2026, 4, 14));
	assert.equal(parseEventDateText('上周', now), utc8(2026, 4, 6));
	assert.equal(parseEventDateText('下周三', now), utc8(2026, 4, 22));
	assert.equal(parseEventDateText('2026-02-30', now), null);
	assert.equal(parseEventDateText('随便说一句话', now), null);
}

// ───────────────────────── 3. Graph + PPR tests ─────────────────────────
{
	const db = createTestDb();
	ensureMemoryGraphSchema(db);
	assert.equal(normalizeEntityName('「  土豆  」'), '土豆');

	const t0 = utc8(2026, 4, 1);
	const t1 = utc8(2026, 4, 8);
	const t2 = utc8(2026, 4, 15);

	const eAer = upsertEntity(db, { name: '阿二', type: 'person', aliases: ['二哥'] }, t0);
	const eCat = upsertEntity(db, { name: '橘猫', type: 'topic' }, t0);
	const eTudou = upsertEntity(db, { name: '土豆', type: 'pet', aliases: ['小土豆'] }, t0);
	const eTudouAlias = upsertEntity(db, { name: '小土豆', aliases: ['胖橘'] }, t1);
	assert.equal(eTudouAlias.id, eTudou.id);
	assert.equal(eTudouAlias.created, false);
	assert.ok(eTudouAlias.aliases.includes('胖橘'));

	const mAdopt = insertMem(db, { content: '阿二养了只橘猫叫土豆', created_at: t0, event_at: t0 });
	const mVet = insertMem(db, { content: '土豆上周吐毛球去了宠物医院', created_at: t1, event_at: t1 });
	const mPrivate = insertMem(db, { content: '土豆其实藏了私房鱼干在阳台抽屉', created_at: t2, event_at: t2 });
	const mNoise = insertMem(db, { content: '今天天气不错适合喝美式咖啡', created_at: t2, event_at: t2 });

	linkMemoryEntity(db, mAdopt, eAer.id, 1.0);
	linkMemoryEntity(db, mAdopt, eCat.id, 1.0);
	linkMemoryEntity(db, mAdopt, eTudou.id, 1.0);
	linkMemoryEntity(db, mVet, eTudou.id, 1.0);
	linkMemoryEntity(db, mPrivate, eTudou.id, 1.5);

	const rel1 = upsertEntityRelation(db, {
		subjectId: eAer.id,
		predicate: '养了',
		objectId: eTudou.id,
		sourceMemoryId: mAdopt,
		validFrom: t0
	}, t0);
	assert.equal(rel1.created, true);

	// Bi-temporal edge invalidation when same (subject, predicate) points to new object
	const eCityOld = upsertEntity(db, { name: '上海', type: 'place' }, t0);
	const eCityNew = upsertEntity(db, { name: '杭州', type: 'place' }, t1);
	const rLoc1 = upsertEntityRelation(db, { subjectId: eAer.id, predicate: '住在', objectId: eCityOld.id, sourceMemoryId: mAdopt, validFrom: t0 }, t0);
	const rLoc2 = upsertEntityRelation(db, { subjectId: eAer.id, predicate: '住在', objectId: eCityNew.id, sourceMemoryId: mAdopt, validFrom: t1 }, t1);
	assert.deepEqual(rLoc2.supersededIds, [rLoc1.id]);
	const oldEdge = db.prepare('SELECT valid_to FROM entity_relation WHERE id = ?').get(rLoc1.id);
	assert.equal(Number(oldEdge.valid_to), t1);

	// Self-loop skipped
	assert.equal(linkMemories(db, mAdopt, mAdopt).skipped, true);
	assert.equal(linkMemories(db, mAdopt, mVet, 'follows', 0.8, t1).ok, true);

	// Heuristic extraction matches longest alias first
	const extracted = extractHeuristicEntities('二哥的胖橘真可爱', [
		{ id: eAer.id, canonical_name: '阿二', entity_type: 'person', aliases: ['二哥'] },
		{ id: eTudou.id, canonical_name: '土豆', entity_type: 'pet', aliases: ['小土豆', '胖橘'] }
	]);
	assert.deepEqual(extracted.map((x) => x.canonical_name).sort(), ['土豆', '阿二']);

	// Multi-hop PPR: query has ZERO literal overlap with "宠物医院"
	const allowedPublic = new Set([mAdopt, mVet, mNoise]);
	const recall = graphRecallRanks(db, {
		query: '阿二的橘猫怎么样了',
		candidateIds: allowedPublic,
		maxHops: 2
	});
	assert.deepEqual(recall.matchedEntities.map((e) => e.name).sort(), ['橘猫', '阿二']);
	const vetHit = recall.ranks.find((r) => r.id === mVet);
	assert.ok(vetHit, '2-hop PPR must surface mVet (宠物医院) via 阿二 -> 土豆 -> mVet');
	assert.ok(vetHit.score > 0);
	assert.equal(recall.ranks.find((r) => r.id === mPrivate), undefined, 'privacy boundary: private memory NOT in candidateIds must NEVER be returned');
	assert.equal(recall.ranks.find((r) => r.id === mNoise), undefined);

	// Privacy boundary: out-of-scope private memory cannot act as a bridge either
	const eSecret = upsertEntity(db, { name: '阳台抽屉', type: 'place' }, t2);
	const mAfterPriv = insertMem(db, { content: '抽屉里的东西千万别动', created_at: t2, event_at: t2 });
	linkMemoryEntity(db, mPrivate, eSecret.id, 2.0);
	linkMemoryEntity(db, mAfterPriv, eSecret.id, 2.0);
	const leakCheck = graphRecallRanks(db, {
		query: '土豆',
		candidateIds: new Set([mVet, mAfterPriv]), // mPrivate is excluded!
		maxHops: 3
	});
	assert.equal(leakCheck.ranks.find((r) => r.id === mPrivate), undefined);
	assert.equal(leakCheck.ranks.find((r) => r.id === mAfterPriv), undefined, 'graph traversal must NOT bridge through excluded private memory');

	// Dossier respects alias lookup, allowedMemoryIds, and chronological ordering
	const dossier = getEntityDossier(db, { nameOrAlias: '二哥', allowedMemoryIds: allowedPublic, includeHistory: true });
	assert.ok(dossier);
	assert.equal(dossier.entity.canonical_name, '阿二');
	assert.equal(dossier.relations.outgoing.length, 3); // 养了 土豆, 住在 上海(closed), 住在 杭州(active)
	assert.deepEqual(dossier.memories.map((m) => m.id), [mAdopt]);

	const dossierNoHist = getEntityDossier(db, { nameOrAlias: '阿二', allowedMemoryIds: allowedPublic, includeHistory: false });
	assert.equal(dossierNoHist.relations.outgoing.length, 2); // closed edge hidden
}

// ───────────────────────── 4. Rerank & MMR tests ─────────────────────────
{
	// MMR selects diverse memories over 3 near-duplicate paraphrases
	const items = [
		{ id: 1, score: 1.0, content: '土豆上周吐毛球去了宠物医院检查身体' },
		{ id: 2, score: 0.98, content: '土豆上周吐毛球去宠物医院做了检查' },
		{ id: 3, score: 0.96, content: '土豆上周因为吐毛球去宠物医院检查' },
		{ id: 4, score: 0.85, content: '阿二周末带电脑去咖啡馆写前端代码' }
	];
	const picked = mmrDiversify(items, { topK: 2, lambda: 0.65 });
	assert.equal(picked.length, 2);
	assert.equal(picked[0].id, 1, 'MMR must preserve #1 top hit');
	assert.equal(picked[1].id, 4, 'MMR must prefer diverse topic over near-duplicate paraphrases');

	// Config normalization clamps bounds
	const cfg = normalizeRerankConfig({ enabled: true, baseURL: 'https://api.example.com/v1/', model: 'bge-reranker', timeoutMs: 50, topN: 500, weight: 2 });
	assert.equal(cfg.baseURL, 'https://api.example.com/v1');
	assert.equal(cfg.timeoutMs, 200);
	assert.equal(cfg.topN, 100);
	assert.equal(cfg.weight, 1);

	// Disabled client
	const disabledClient = new RerankClient(() => ({ enabled: false }));
	assert.deepEqual(await disabledClient.rerank('q', ['a']), { ok: false, reason: 'disabled', scores: null });

	// Valid Cohere/SiliconFlow response
	const okClient = new RerankClient(
		() => ({ enabled: true, baseURL: 'https://rerank.test/v1', apiKey: 'k', model: 'm1' }),
		async (url, init) => {
			assert.equal(url, 'https://rerank.test/v1/rerank');
			assert.equal(init.headers.Authorization, 'Bearer k');
			return {
				ok: true,
				json: async () => ({
					results: [
						{ index: 1, relevance_score: 0.92 },
						{ index: 0, relevance_score: 0.31 }
					]
				})
			};
		}
	);
	const okRes = await okClient.rerank('土豆', ['咖啡', '橘猫']);
	assert.equal(okRes.ok, true);
	assert.deepEqual(okRes.scores, [0.31, 0.92]);
	assert.equal(okRes.results[0].index, 1);

	// HTTP 500 fail-open
	const http500Client = new RerankClient(
		() => ({ enabled: true, baseURL: 'https://rerank.test/v1', model: 'm1' }),
		async () => ({ ok: false, status: 500, json: async () => ({}) })
	);
	const r500 = await http500Client.rerank('q', ['a']);
	assert.equal(r500.ok, false);
	assert.equal(r500.reason, 'http_500');
	assert.equal(r500.scores, null);

	// Invalid JSON / malformed response fail-open
	const badJsonClient = new RerankClient(
		() => ({ enabled: true, baseURL: 'https://rerank.test/v1', model: 'm1' }),
		async () => ({ ok: true, json: async () => ({ weird: true }) })
	);
	const rBad = await badJsonClient.rerank('q', ['a']);
	assert.equal(rBad.ok, false);
	assert.equal(rBad.reason, 'invalid_response');
	assert.equal(rBad.scores, null);

	// Timeout fail-open via AbortController
	const timeoutClient = new RerankClient(
		() => ({ enabled: true, baseURL: 'https://rerank.test/v1', model: 'm1', timeoutMs: 200 }),
		async (_url, init) => new Promise((_resolve, reject) => {
			init.signal.addEventListener('abort', () => {
				const err = new Error('aborted');
				err.name = 'AbortError';
				reject(err);
			});
		})
	);
	const rTo = await timeoutClient.rerank('q', ['a']);
	assert.equal(rTo.ok, false);
	assert.equal(rTo.reason, 'timeout');
	assert.equal(rTo.scores, null);
}

console.log('✓ memory-engine-modules: FTS5 / Temporal / Graph+PPR / Rerank+MMR 全部通过');

// ───────────────────────── 5. 独立审计缺陷回归锁 ─────────────────────────
{
	// 5a. FTS >500 过滤在 SQL 内完成，<=500 整词命中不被截断，hyphen 拆分一致，全局 df 区分稀缺词
	const fdb = createTestDb();
	ensureMemoryFts(fdb);
	const targetIds = new Set();
	for (let i = 0; i < 501; i++) {
		const id = insertMem(fdb, { content: `无关填充${i}`, keywords: `填充${i}` });
		syncMemoryFtsRow(fdb, id, `填充${i}`, { alreadyTokenized: true });
		targetIds.add(id);
	}
	const rareId = insertMem(fdb, { content: '目标长文里有苹果', keywords: '目标 长文 苹果 每天 开心 健康 散步' });
	syncMemoryFtsRow(fdb, rareId, '目标 长文 苹果 每天 开心 健康 散步', { alreadyTokenized: true });
	targetIds.add(rareId);
	for (let i = 0; i < 2050; i++) {
		const id = insertMem(fdb, { content: '苹果 苹果', keywords: '苹果 苹果' });
		syncMemoryFtsRow(fdb, id, '苹果 苹果', { alreadyTokenized: true });
	}
	const fts500 = searchMemoryFts(fdb, '苹果', targetIds, { topN: 20 });
	assert.equal(fts500.ok, true);
	assert.ok(fts500.hits.some((h) => h.id === rareId), '>500 候选不得被其他用户的热门词 LIMIT 截断');

	const fdb2 = createTestDb();
	ensureMemoryFts(fdb2);
	const smallIds = new Set();
	for (let i = 0; i < 250; i++) {
		const id = insertMem(fdb2, { content: '考', keywords: '考' });
		syncMemoryFtsRow(fdb2, id, '考', { alreadyTokenized: true });
		smallIds.add(id);
	}
	const wholeId = insertMem(fdb2, { content: '期末 考试 复习 笔记', keywords: '期末 考试 复习 笔记 详细 整理' });
	syncMemoryFtsRow(fdb2, wholeId, '期末 考试 复习 笔记 详细 整理', { alreadyTokenized: true });
	smallIds.add(wholeId);
	const ftsSmall = searchMemoryFts(fdb2, '考试', smallIds, { topN: 10 });
	assert.equal(ftsSmall.hits[0]?.id, wholeId, '<=500 候选整词命中不得被单字拆分挤掉');
	assert.equal(ftsSmall.hits[0]?.full, true);

	const hyId = insertMem(fdb2, { content: 'x-y', keywords: 'x-y' });
	syncMemoryFtsRow(fdb2, hyId, 'x-y', { alreadyTokenized: true });
	assert.ok(searchMemoryFts(fdb2, 'x', new Set([hyId])).hits.some((h) => h.id === hyId));

	const fdbDf = createTestDb();
	ensureMemoryFts(fdbDf);
	const idCat = insertMem(fdbDf, { content: '猫', keywords: '猫' });
	const idRocket = insertMem(fdbDf, { content: '火箭', keywords: '火箭' });
	syncMemoryFtsRow(fdbDf, idCat, '猫', { alreadyTokenized: true });
	syncMemoryFtsRow(fdbDf, idRocket, '火箭', { alreadyTokenized: true });
	for (let i = 0; i < 30; i++) {
		const id = insertMem(fdbDf, { content: '猫', keywords: '猫' });
		syncMemoryFtsRow(fdbDf, id, '猫', { alreadyTokenized: true });
	}
	const dfRes = searchMemoryFts(fdbDf, '猫 火箭', new Set([idCat, idRocket]));
	assert.equal(dfRes.hits[0]?.id, idRocket, '全局更稀缺的词应得分更高');

	// 5b. Temporal: 刚 整词、非法全日期不回退整月、1000天前不截断
	const tNow = utc8(2026, 12, 31, 20);
	assert.equal(parseTemporalIntent('金刚经是什么', tNow).hasTemporal, false);
	assert.equal(parseTemporalIntent('她性格很刚毅', tNow).hasTemporal, false);
	assert.equal(parseTemporalIntent('刚果有什么好吃的', tNow).hasTemporal, false);
	assert.equal(parseTemporalIntent('2026年2月30日发生了什么', tNow).hasTemporal, false);
	assert.equal(parseTemporalIntent('去年2月30日', tNow).hasTemporal, false);
	const ago1000 = parseTemporalIntent('1000天前发生的事', tNow);
	assert.equal(ago1000.rangeStart, utc8(2026, 12, 31) - 1000 * 86_400_000);

	// 5c. Graph: normalizeEntityName 配对括号、ASCII 词边界、缓存直删失效、关系按 owner 隔离与 dossier 隐私
	assert.equal(normalizeEntityName('(a) and (b)'), '(a) and (b)');
	assert.equal(normalizeEntityName('《甲》和《乙》'), '《甲》和《乙》');
	assert.equal(extractHeuristicEntities('Wait, it will rain', [{ id: 1, canonical_name: 'ai', entity_type: 'topic' }]).length, 0);
	const gdb = createTestDb();
	ensureMemoryGraphSchema(gdb);
	const eGhost = upsertEntity(gdb, { name: '幽灵实体', type: 'topic' }, tNow);
	assert.equal(graphRecallRanks(gdb, { query: '幽灵实体', candidateIds: new Set([1]) }).matchedEntities.length, 1);
	gdb.prepare('DELETE FROM entity WHERE id = ?').run(eGhost.id);
	assert.equal(graphRecallRanks(gdb, { query: '幽灵实体', candidateIds: new Set([1]) }).matchedEntities.length, 0);

	const eBob = upsertEntity(gdb, { name: '鲍勃', type: 'person' }, tNow);
	const eRoom = upsertEntity(gdb, { name: '密室', type: 'place' }, tNow);
	const eCity1 = upsertEntity(gdb, { name: '北京', type: 'place' }, tNow);
	const eCity2 = upsertEntity(gdb, { name: '上海', type: 'place' }, tNow);
	const mAlice = Number(gdb.prepare("INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status) VALUES ('feiyu', 'user:alice', 'qq-private', 'private:alice', 'fact', '北京的家', '北京 家', 3, ?, ?, 'active')").run(tNow, tNow).lastInsertRowid);
	const mBob = Number(gdb.prepare("INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status) VALUES ('feiyu', 'user:bob', 'qq-private', 'private:bob', 'fact', '鲍勃秘密去密室', '鲍勃 密室', 3, ?, ?, 'active')").run(tNow, tNow).lastInsertRowid);
	const mPub = Number(gdb.prepare("INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status) VALUES ('feiyu', 'user:alice', 'qq-private', 'private:alice', 'fact', '密室有吊灯', '密室 吊灯', 3, ?, ?, 'active')").run(tNow, tNow).lastInsertRowid);
	linkMemoryEntity(gdb, mPub, eRoom.id, 1);
	upsertEntityRelation(gdb, { subjectId: eBob.id, predicate: '偷偷去', objectId: eRoom.id, sourceMemoryId: mBob }, tNow);
	assert.equal(graphRecallRanks(gdb, { query: '鲍勃怎么了', candidateIds: new Set([mPub]) }).ranks.length, 0, '不得穿过他人私密关系边');
	const relA = upsertEntityRelation(gdb, { subjectId: eRoom.id, predicate: '位于', objectId: eCity1.id, sourceMemoryId: mAlice }, tNow);
	const relB = upsertEntityRelation(gdb, { subjectId: eRoom.id, predicate: '位于', objectId: eCity2.id, sourceMemoryId: mBob }, tNow);
	assert.deepEqual(relB.supersededIds, [], 'Bob 的关系不得关闭 Alice 的活跃边');
	assert.equal(gdb.prepare('SELECT valid_to FROM entity_relation WHERE id = ?').get(relA.id).valid_to, null);
	assert.equal(getEntityDossier(gdb, { nameOrAlias: '鲍勃', allowedMemoryIds: new Set([mAlice]) }), null, '无授权记忆与关系时应返回 null');

	// 5d. Rerank: 负分 logits 未返回保持 null、拒 null/""/重复索引、拒非 http(s)、redirect:'error'、defaults on null/""
	assert.equal(normalizeRerankConfig({ timeoutMs: null, topN: '', weight: null }).timeoutMs, 800);
	assert.equal(normalizeRerankConfig({ timeoutMs: null, topN: '', weight: null }).topN, 15);
	assert.equal(normalizeRerankConfig({ timeoutMs: null, topN: '', weight: null }).weight, 0.6);
	let seenOpts = null;
	const negClient = new RerankClient(
		() => ({ enabled: true, baseURL: 'https://rr.example/v1', model: 'm' }),
		async (_url, opts) => {
			seenOpts = opts;
			return {
				ok: true,
				async json() {
					return {
						results: [
							{ index: null, relevance_score: 0.99 },
							{ index: '', relevance_score: 0.88 },
							{ index: 0, relevance_score: '' },
							{ index: 0, relevance_score: -0.5 },
							{ index: 0, relevance_score: -9.0 },
							{ index: 1, relevance_score: -2.0 }
						]
					};
				}
			};
		}
	);
	const negRes = await negClient.rerank('q', ['a', 'b', 'c'], { topN: 2 });
	assert.equal(negRes.ok, true);
	assert.equal(seenOpts?.redirect, 'error');
	assert.deepEqual(negRes.scores, [-0.5, -2.0, null]);
	const badSchemeClient = new RerankClient(() => ({ enabled: true, baseURL: 'file:///etc/passwd', model: 'm' }), async () => { throw new Error('must not fetch'); });
	assert.equal((await badSchemeClient.rerank('q', ['a'])).reason, 'invalid_url');
	console.log('✓ 独立审计缺陷回归锁（FTS / Temporal / Graph / Rerank）全部通过');
}
