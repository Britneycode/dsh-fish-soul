/**
 * memory-fts.js —— soul.db 记忆层的 SQLite FTS5 索引（零依赖）。
 *
 * 复用 segment.js 的 tokenizeForBm25 / queryForBm25（Intl.Segmenter），
 * 与 chat-archive-fts.js 遵循相同的两个 FTS5 硬约束：
 *   1. FTS5 虚表不能起别名（WHERE memory_fts MATCH ?、bm25(memory_fts) 必须写全表名）；
 *   2. 查询串必须是「引号包起来的词项 OR 连接」。
 *
 * 同步范围：active + superseded（历史演进查询也要能命中被替代的旧事实）；
 * archived / outdated / 已删除的行从 memory_fts 清除。
 */
import { tokenizeForBm25, queryForBm25, splitKeywords } from './segment.js';

const MAX_FTS_TERMS = 48;
const MAX_GLOBAL_DF_TERMS = 16;
const FTS_STATS_TTL_MS = 5000;
const BM25_K1 = 1.5;
const BM25_B = 0.75;

const ftsStatsCache = new WeakMap();

function invalidateFtsStats(db) {
	if (db && typeof db === 'object') ftsStatsCache.delete(db);
}

function getFtsStats(db) {
	const now = Date.now();
	let entry = ftsStatsCache.get(db);
	if (!entry || (now - entry.at) > FTS_STATS_TTL_MS || now < entry.at) {
		const total = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_fts').get()?.n ?? 0);
		entry = { at: now, total, df: new Map() };
		ftsStatsCache.set(db, entry);
	}
	return entry;
}

function hasInvalidKindCol(db) {
	try { return db.prepare('PRAGMA table_info(memory)').all().some((c) => c.name === 'invalid_kind'); }
	catch { return false; }
}

function ftsEligibleSql(db, alias = '') {
	const p = alias ? `${alias}.` : '';
	if (hasInvalidKindCol(db)) {
		return `(${p}status = 'active' OR ${p}status = 'superseded' OR (${p}status = 'outdated' AND COALESCE(${p}invalid_kind, 'superseded') = 'superseded'))`;
	}
	return `${p}status IN ('active', 'superseded')`;
}

function realignMisalignedMemoryFts(db) {
	const misaligned = db.prepare('SELECT rowid, id, terms FROM memory_fts WHERE rowid != id').all();
	if (misaligned.length === 0) return 0;
	const hasMemory = db.prepare(`SELECT 1 FROM memory WHERE id = ? AND ${ftsEligibleSql(db)}`);
	const hasAligned = db.prepare('SELECT 1 FROM memory_fts WHERE rowid = ? AND id = ?');
	const del = db.prepare('DELETE FROM memory_fts WHERE rowid = ?');
	const ins = db.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES(?,?,?)');
	let fixed = 0;
	for (const r of misaligned) {
		del.run(Number(r.rowid));
		fixed++;
	}
	const seen = new Set();
	for (const r of misaligned) {
		const id = Number(r.id);
		if (!Number.isSafeInteger(id) || seen.has(id)) continue;
		seen.add(id);
		if (hasMemory.get(id) && !hasAligned.get(id, id)) {
			ins.run(id, id, String(r.terms ?? ''));
		}
	}
	return fixed;
}

function expectedTermsForRow(row) {
	const kw = String(row?.keywords ?? '').trim();
	if (kw !== '') return kw;
	return tokenizeForBm25(String(row?.content ?? ''));
}

/**
 * 幂等建 memory_fts 虚表与 memory_fts_ad 删除触发器，并自愈 rowid != id 错位行。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureMemoryFts(db) {
	db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(id UNINDEXED, terms)');
	const trg = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'memory_fts_ad'").get();
	const needsTrigger = !trg || /WHERE\s+id\s*=\s*old\.id/i.test(String(trg.sql ?? ''));
	const hasMisaligned = Boolean(db.prepare('SELECT 1 FROM memory_fts WHERE rowid != id LIMIT 1').get());
	if (hasMisaligned) {
		db.exec('SAVEPOINT sp_memory_fts_align');
		try {
			if (realignMisalignedMemoryFts(db) > 0) invalidateFtsStats(db);
			db.exec('RELEASE SAVEPOINT sp_memory_fts_align');
		} catch (e) {
			try { db.exec('ROLLBACK TO SAVEPOINT sp_memory_fts_align'); db.exec('RELEASE SAVEPOINT sp_memory_fts_align'); } catch { /* 回滚失败时保留原始错误抛出 */ }
			throw e;
		}
	}
	if (needsTrigger) {
		db.exec('DROP TRIGGER IF EXISTS memory_fts_ad');
		db.exec(`CREATE TRIGGER memory_fts_ad AFTER DELETE ON memory BEGIN
		 DELETE FROM memory_fts WHERE rowid = old.id;
		END`);
	}
}

/**
 * 同步单条记忆到 memory_fts（先删后插，保证 rowid === id）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @param {string} keywordsOrContent
 * @param {{ alreadyTokenized?: boolean }} [opts]
 */
export function syncMemoryFtsRow(db, id, keywordsOrContent, { alreadyTokenized = false } = {}) {
	const n = Number(id);
	if (!Number.isSafeInteger(n) || n <= 0) return { ok: false, id: n, terms: '' };
	const raw = String(keywordsOrContent ?? '');
	const terms = alreadyTokenized ? raw.trim() : tokenizeForBm25(raw);
	db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(n);
	db.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES(?,?,?)').run(n, n, terms);
	invalidateFtsStats(db);
	return { ok: true, id: n, terms };
}

/**
 * 从 memory_fts 删除单条索引行。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} id
 * @returns {number}
 */
export function deleteMemoryFtsRow(db, id) {
	const n = Number(id);
	if (!Number.isSafeInteger(n) || n <= 0) return 0;
	const changes = Number(db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(n).changes ?? 0);
	if (changes > 0) invalidateFtsStats(db);
	return changes;
}

/**
 * 对账重建 memory_fts：同步 status IN ('active', 'superseded') 的缺失/过期行，清除孤儿与非活跃行。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ batchLimit?: number }} [opts]
 * @returns {{ ok: boolean, fixed: number, total: number, skipped?: boolean, reason?: string }}
 */
export function rebuildMemoryFts(db, { batchLimit = 20000 } = {}) {
	ensureMemoryFts(db);
	const limit = Math.max(1, Math.floor(Number(batchLimit) || 20000));
	const elig = ftsEligibleSql(db);
	const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM memory WHERE ${elig}`).get()?.n ?? 0);
	if (total > limit) {
		return { ok: false, skipped: true, fixed: 0, total, reason: `memory count (${total}) exceeds batchLimit (${limit})` };
	}

	db.exec('SAVEPOINT sp_memory_fts_rebuild');
	try {
		let fixed = realignMisalignedMemoryFts(db);
		const delRow = db.prepare('DELETE FROM memory_fts WHERE rowid = ?');
		const insRow = db.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES(?,?,?)');

		const rows = db.prepare(
			`SELECT m.id, m.keywords, m.content, memory_fts.terms AS fts_terms FROM memory m LEFT JOIN memory_fts ON memory_fts.rowid = m.id WHERE ${ftsEligibleSql(db, 'm')}`
		).all();
		for (const r of rows) {
			const id = Number(r.id);
			const expected = expectedTermsForRow(r);
			if (r.fts_terms === null || r.fts_terms === undefined) {
				insRow.run(id, id, expected);
				fixed++;
			} else if (String(r.fts_terms) !== expected) {
				delRow.run(id);
				insRow.run(id, id, expected);
				fixed++;
			}
		}

		// 清除孤儿以及不再符合同步范围的索引行
		const orphans = Number(
			db.prepare(`DELETE FROM memory_fts WHERE rowid NOT IN (SELECT id FROM memory WHERE ${elig})`).run().changes ?? 0
		);
		fixed += orphans;

		db.exec('RELEASE SAVEPOINT sp_memory_fts_rebuild');
		invalidateFtsStats(db);
		return { ok: true, fixed, total };
	} catch (e) {
		try { db.exec('ROLLBACK TO SAVEPOINT sp_memory_fts_rebuild'); db.exec('RELEASE SAVEPOINT sp_memory_fts_rebuild'); } catch { /* 回滚失败时保留原始错误返回 */ }
		return { ok: false, fixed: 0, total, reason: e instanceof Error ? e.message : String(e) };
	}
}

/**
 * 基于 FTS5 + 加权 Okapi BM25 的记忆检索。
 *
 * 返回 `{ ok, hits, error? }`：检索出错与「确实没有命中」严格区分。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} query
 * @param {Set<number>|null|undefined} candidateIdSet
 * @param {{ topN?: number, nowMs?: number }} [opts]
 * @returns {{ ok: boolean, hits: Array<{ id: number, score: number, full: boolean }>, error?: string }}
 */
export function searchMemoryFts(db, query, candidateIdSet, { topN = 50, nowMs: _nowMs = Date.now() } = {}) {
	const cleaned = String(query ?? '').replace(/\0/g, '').trim();
	if (cleaned === '') return { ok: true, hits: [] };

	const { terms: rawTerms, weights } = queryForBm25(cleaned);
	// composeQuery 会把当前句重复一遍，queryForBm25 因此给出重复词项。
	// df 若按重复次数累加，单文档语料上 idf 会变成负数，score > 0 把真命中丢掉。
	const terms = [...new Set(rawTerms
		.map((t) => String(t ?? '').replace(/\0/g, '').trim())
		.filter((t) => t.length > 0))]
		.slice(0, MAX_FTS_TERMS);
	if (terms.length === 0) return { ok: true, hits: [] };

	const filterSet = candidateIdSet instanceof Set ? candidateIdSet : null;
	if (filterSet && filterSet.size === 0) return { ok: true, hits: [] };

	const limit = Math.max(1, Math.floor(Number(topN) || 50));
	const match = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');

	try {
		let rows;
		if (filterSet && filterSet.size <= 500) {
			const ids = [...filterSet];
			const placeholders = ids.map(() => '?').join(',');
			// 候选 <= 500 时允许取满整个过滤集合，避免 SQLite 未加权 bm25() 在 JS 重算前挤掉整词命中。
			// 前缀 `+` 阻止 SQLite 3.53.x 将单元素 rowid IN (?) 下推为 FTS5 =M2 约束（该组合会静默丢失 rowid 过滤）。
			const fetchLimit = Math.max(limit * 4, ids.length);
			const sql = `SELECT memory_fts.id AS id, memory_fts.terms AS terms, bm25(memory_fts) AS raw_bm25
			 FROM memory_fts
			 WHERE memory_fts MATCH ? AND +memory_fts.rowid IN (${placeholders})
			 ORDER BY bm25(memory_fts)
			 LIMIT ?`;
			rows = db.prepare(sql).all(match, ...ids, fetchLimit);
		} else if (filterSet) {
			const idsJson = JSON.stringify([...filterSet]);
			const fetchLimit = Math.max(limit * 20, 2000);
			// >500 候选时在 SQL 内先按 json_each() 过滤再 LIMIT，防止热门全局词截断目标人的命中。
			const sql = `SELECT memory_fts.id AS id, memory_fts.terms AS terms, bm25(memory_fts) AS raw_bm25
			 FROM memory_fts
			 WHERE memory_fts MATCH ? AND memory_fts.rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
			 ORDER BY bm25(memory_fts)
			 LIMIT ?`;
			rows = db.prepare(sql).all(match, idsJson, fetchLimit);
		} else {
			const fetchLimit = Math.max(limit * 4, 200);
			const sql = `SELECT memory_fts.id AS id, memory_fts.terms AS terms, bm25(memory_fts) AS raw_bm25
			 FROM memory_fts
			 WHERE memory_fts MATCH ?
			 ORDER BY bm25(memory_fts)
			 LIMIT ?`;
			rows = db.prepare(sql).all(match, fetchLimit);
		}

		if (rows.length === 0) return { ok: true, hits: [] };

		const stats = getFtsStats(db);
		const corpusTotal = stats.total;
		const N = Math.max(corpusTotal, rows.length, 1);

		const parsed = rows.map((r) => {
			const rawTokens = splitKeywords(String(r.terms ?? '').toLowerCase());
			const tokens = [];
			for (const tok of rawTokens) {
				if (/[-_\/\\]/.test(tok)) {
					for (const part of tok.split(/[-_\/\\]+/)) if (part) tokens.push(part);
				} else {
					tokens.push(tok);
				}
			}
			const tf = new Map();
			for (const tok of tokens) tf.set(tok, (tf.get(tok) ?? 0) + 1);
			return { id: Number(r.id), len: tokens.length, tf };
		});

		const avgLen = parsed.reduce((sum, p) => sum + p.len, 0) / parsed.length || 1;
		const df = new Map();
		for (const p of parsed) {
			for (const q of terms) {
				if (p.tf.has(q)) df.set(q, (df.get(q) ?? 0) + 1);
			}
		}
		if (filterSet && corpusTotal > parsed.length) {
			// 仅对整词项（最多 16 个）查并缓存全局 df；bigram 退回局部 parsed df，避免热路径频繁扫描 FTS5。
			let dfStmt = null;
			let queried = 0;
			for (const q of terms) {
				if ((weights.get(q) ?? 1) < 1) continue;
				if (queried >= MAX_GLOBAL_DF_TERMS) break;
				queried++;
				let n = stats.df.get(q);
				if (n === undefined) {
					if (!dfStmt) dfStmt = db.prepare('SELECT COUNT(*) AS n FROM memory_fts WHERE memory_fts MATCH ?');
					const qMatch = `"${q.replace(/"/g, '""')}"`;
					n = Number(dfStmt.get(qMatch)?.n ?? 0);
					stats.df.set(q, n);
				}
				df.set(q, n);
			}
		}

		const hits = [];
		for (const p of parsed) {
			let score = 0;
			let full = false;
			for (const q of terms) {
				const f = p.tf.get(q);
				if (f === undefined) continue;
				const w = weights.get(q) ?? 1;
				if (w >= 1) full = true;
				const n = df.get(q) ?? 0;
				const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
				score += w * idf * (f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + BM25_B * (p.len / avgLen)));
			}
			if (score > 0 && Number.isFinite(score)) {
				hits.push({ id: p.id, score, full });
			}
		}

		hits.sort((a, b) => (b.score - a.score) || (a.id - b.id));
		return { ok: true, hits: hits.slice(0, limit) };
	} catch (e) {
		return { ok: false, hits: [], error: e instanceof Error ? e.message : String(e) };
	}
}
