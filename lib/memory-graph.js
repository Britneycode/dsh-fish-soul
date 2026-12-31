/**
 * memory-graph.js —— 轻量本地 Entity + Relation + A-MEM Link 图存储与 PPR 多跳检索（零依赖）。
 *
 * 隐私边界铁律：
 *   - 传给 graphRecallRanks 的 candidateIds 是当前作用域/隐私允许的记忆 ID 集合；
 *   - 子图扩展**不穿过**不在 candidateIds 里的记忆节点，返回结果也严格过滤在 candidateIds 内。
 */

const VALID_ENTITY_TYPES = new Set(['person', 'pet', 'place', 'project', 'hobby', 'topic', 'org', 'other']);
const VALID_LINK_TYPES = new Set(['related', 'supports', 'contradicts', 'follows', 'elaborates']);

/** WeakMap<DatabaseSync, Map<characterId, CachedEntity[]>> */
const entityDictCache = new WeakMap();

function invalidateEntityCache(db, characterId = null) {
	const byChar = entityDictCache.get(db);
	if (!byChar) return;
	if (characterId === null) byChar.clear();
	else byChar.delete(characterId);
}

function parseAliasesJson(raw) {
	try {
		const parsed = JSON.parse(String(raw ?? '[]'));
		return Array.isArray(parsed) ? parsed.map((x) => normalizeEntityName(x)).filter(Boolean) : [];
	} catch {
		return [];
	}
}

function getCachedEntities(db, characterId) {
	let byChar = entityDictCache.get(db);
	if (!byChar) {
		byChar = new Map();
		entityDictCache.set(db, byChar);
	}
	const stampRow = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS u FROM entity WHERE character_id = ?').get(characterId);
	const stamp = `${Number(stampRow?.n ?? 0)}:${Number(stampRow?.u ?? 0)}`;
	const cached = byChar.get(characterId);
	if (cached && cached.stamp === stamp) return cached.list;

	const rows = db.prepare(
		'SELECT id, canonical_name, entity_type, aliases_json, summary, mention_count FROM entity WHERE character_id = ?'
	).all(characterId);
	const list = rows.map((r) => ({
		id: Number(r.id),
		canonical_name: String(r.canonical_name ?? ''),
		entity_type: String(r.entity_type ?? 'topic'),
		aliases: parseAliasesJson(r.aliases_json),
		summary: String(r.summary ?? ''),
		mention_count: Number(r.mention_count ?? 1)
	}));
	byChar.set(characterId, { stamp, list });
	return list;
}

/**
 * 幂等创建实体、记忆-实体关系、双时态实体三元组、A-MEM 记忆关联表及索引。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureMemoryGraphSchema(db) {
	db.exec(`
CREATE TABLE IF NOT EXISTS entity (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id   TEXT NOT NULL DEFAULT 'feiyu',
  canonical_name TEXT NOT NULL,
  entity_type    TEXT NOT NULL DEFAULT 'topic',
  aliases_json   TEXT NOT NULL DEFAULT '[]',
  summary        TEXT NOT NULL DEFAULT '',
  mention_count  INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE(character_id, canonical_name)
);

CREATE TABLE IF NOT EXISTS memory_entity (
  memory_id  INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  entity_id  INTEGER NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  weight     REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (memory_id, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_entity_eid ON memory_entity(entity_id);

CREATE TABLE IF NOT EXISTS entity_relation (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id     TEXT NOT NULL DEFAULT 'feiyu',
  subject_id       INTEGER NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  predicate        TEXT NOT NULL,
  object_id        INTEGER NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  source_memory_id INTEGER REFERENCES memory(id) ON DELETE SET NULL,
  confidence       REAL NOT NULL DEFAULT 1.0,
  valid_from       INTEGER,
  valid_to         INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entity_rel_subj ON entity_relation(character_id, subject_id, valid_to);
CREATE INDEX IF NOT EXISTS idx_entity_rel_obj  ON entity_relation(character_id, object_id, valid_to);

CREATE TABLE IF NOT EXISTS memory_link (
  from_id    INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  to_id      INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  link_type  TEXT NOT NULL DEFAULT 'related',
  weight     REAL NOT NULL DEFAULT 1.0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (from_id, to_id, link_type)
);
CREATE INDEX IF NOT EXISTS idx_memory_link_to ON memory_link(to_id);
`);
}

/**
 * 规范化实体名：去首尾空白与成对引号/括号、合并空白、截断 40 字符。
 * @param {string} name
 * @returns {string}
 */
function isWrappedByPair(s, l, r) {
	if (!s.startsWith(l) || !s.endsWith(r) || s.length < l.length + r.length) return false;
	const inner = s.slice(l.length, s.length - r.length);
	if (l === r) return !inner.includes(l);
	let depth = 1;
	for (let i = 0; i < s.length - r.length; i++) {
		if (i === 0) continue;
		if (s.startsWith(l, i)) depth++;
		else if (s.startsWith(r, i)) {
			depth--;
			if (depth === 0) return false;
		}
	}
	return depth === 1;
}

export function normalizeEntityName(name) {
	let s = String(name ?? '').trim();
	const pairs = [
		['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'],
		['「', '」'], ['『', '』'], ['《', '》'], ['【', '】'],
		['(', ')'], ['（', '）'], ['[', ']']
	];
	let changed = true;
	while (changed && s.length >= 2) {
		changed = false;
		for (const [l, r] of pairs) {
			if (isWrappedByPair(s, l, r)) {
				s = s.slice(l.length, s.length - r.length).trim();
				changed = true;
			}
		}
	}
	s = s.replace(/\s+/g, ' ').trim();
	return s.length > 40 ? s.slice(0, 40).trim() : s;
}

function mergeAliases(canonicalName, existingAliases, incomingAliases) {
	const canonLower = canonicalName.toLowerCase();
	const seen = new Set([canonLower]);
	const out = [];
	for (const raw of [...existingAliases, ...incomingAliases]) {
		const n = normalizeEntityName(raw);
		if (!n) continue;
		const key = n.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(n);
	}
	return out;
}

/**
 * 插入或合并实体（按 character_id 内 canonical_name 或 aliases 忽略大小写匹配）。
 */
export function upsertEntity(db, { characterId = 'feiyu', name, type = 'topic', aliases = [], summary = '' }, nowMs = Date.now()) {
	const charId = String(characterId || 'feiyu');
	const normName = normalizeEntityName(name);
	if (!normName) throw new Error('entity name must not be empty');
	const normType = VALID_ENTITY_TYPES.has(type) ? type : 'topic';
	const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
	const normSummary = String(summary ?? '').trim();
	const incomingAliases = Array.isArray(aliases) ? aliases : [];

	const cached = getCachedEntities(db, charId);
	const lower = normName.toLowerCase();
	let existing = cached.find((e) => e.canonical_name.toLowerCase() === lower);
	if (!existing) {
		existing = cached.find((e) => e.aliases.some((a) => a.toLowerCase() === lower));
	}

	if (existing) {
		const merged = mergeAliases(existing.canonical_name, existing.aliases, incomingAliases);
		const nextType = existing.entity_type === 'topic' && normType !== 'topic' ? normType : existing.entity_type;
		const nextSummary = normSummary !== '' ? normSummary : existing.summary;
		db.prepare(
			'UPDATE entity SET entity_type = ?, aliases_json = ?, summary = ?, mention_count = mention_count + 1, updated_at = ? WHERE id = ?'
		).run(nextType, JSON.stringify(merged), nextSummary, now, existing.id);
		invalidateEntityCache(db, charId);
		return { id: existing.id, canonical_name: existing.canonical_name, entity_type: nextType, aliases: merged, created: false };
	}

	const cleanAliases = mergeAliases(normName, [], incomingAliases);
	const info = db.prepare(
		'INSERT INTO entity(character_id, canonical_name, entity_type, aliases_json, summary, mention_count, created_at, updated_at) VALUES(?,?,?,?,?,1,?,?)'
	).run(charId, normName, normType, JSON.stringify(cleanAliases), normSummary, now, now);
	invalidateEntityCache(db, charId);
	return { id: Number(info.lastInsertRowid), canonical_name: normName, entity_type: normType, aliases: cleanAliases, created: true };
}

/**
 * 幂等关联记忆与实体。
 */
export function linkMemoryEntity(db, memoryId, entityId, weight = 1.0) {
	const mid = Number(memoryId);
	const eid = Number(entityId);
	if (!Number.isSafeInteger(mid) || mid <= 0 || !Number.isSafeInteger(eid) || eid <= 0) return false;
	const w = Number.isFinite(Number(weight)) && Number(weight) > 0 ? Number(weight) : 1.0;
	db.prepare(
		'INSERT INTO memory_entity(memory_id, entity_id, weight) VALUES(?,?,?) ON CONFLICT(memory_id, entity_id) DO UPDATE SET weight = MAX(weight, excluded.weight)'
	).run(mid, eid, w);
	return true;
}

/**
 * 写入或更新双时态实体关系边；若同一 (character_id, subject_id, predicate) 指向不同 object_id
 * 且 supersedeOld 为 true，自动把旧边 valid_to 设为 validFrom ?? nowMs。
 */
export function upsertEntityRelation(
	db,
	{ characterId = 'feiyu', subjectId, predicate, objectId, sourceMemoryId = null, confidence = 1.0, validFrom = null, validTo = null, supersedeOld = true },
	nowMs = Date.now()
) {
	const charId = String(characterId || 'feiyu');
	const subj = Number(subjectId);
	const obj = Number(objectId);
	const pred = normalizeEntityName(predicate);
	if (!Number.isSafeInteger(subj) || subj <= 0 || !Number.isSafeInteger(obj) || obj <= 0 || !pred) {
		throw new Error('invalid entity relation arguments');
	}
	const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
	const conf = Number.isFinite(Number(confidence)) && Number(confidence) >= 0 ? Math.min(1, Number(confidence)) : 1.0;
	const srcMid = sourceMemoryId !== null && sourceMemoryId !== undefined && Number.isSafeInteger(Number(sourceMemoryId)) ? Number(sourceMemoryId) : null;
	const vf = validFrom !== null && validFrom !== undefined && Number.isFinite(Number(validFrom)) ? Number(validFrom) : null;
	const vt = validTo !== null && validTo !== undefined && Number.isFinite(Number(validTo)) ? Number(validTo) : null;

	db.exec('SAVEPOINT sp_entity_rel');
	try {
		const srcOwnerRow = srcMid !== null
			? db.prepare('SELECT owner_id FROM memory WHERE id = ?').get(srcMid)
			: null;
		const srcOwner = srcOwnerRow ? String(srcOwnerRow.owner_id ?? '') : null;
		const activeEdges = db.prepare(
			`SELECT r.id, r.object_id, r.valid_from, r.source_memory_id, m.owner_id AS source_owner
			 FROM entity_relation r
			 LEFT JOIN memory m ON m.id = r.source_memory_id
			 WHERE r.character_id = ? AND r.subject_id = ? AND r.predicate = ? AND r.valid_to IS NULL`
		).all(charId, subj, pred);
		// 只在同一说话人/归属域内合并与替代关系边，避免 Bob 的陈述覆盖 Alice 的历史边。
		const sameScope = (e) => {
			if (srcOwner === null) return e.source_memory_id === null;
			return e.source_owner === srcOwner;
		};
		const scopedEdges = activeEdges.filter(sameScope);

		const same = scopedEdges.find((e) => Number(e.object_id) === obj);
		if (same) {
			const nextVf = same.valid_from ?? vf;
			db.prepare(
				'UPDATE entity_relation SET confidence = MAX(confidence, ?), source_memory_id = COALESCE(?, source_memory_id), valid_from = ?, valid_to = COALESCE(?, valid_to), updated_at = ? WHERE id = ?'
			).run(conf, srcMid, nextVf, vt, now, Number(same.id));
			db.exec('RELEASE SAVEPOINT sp_entity_rel');
			return { id: Number(same.id), created: false, updated: true, supersededIds: [] };
		}

		const supersededIds = [];
		if (supersedeOld && vt === null) {
			const endAt = vf ?? now;
			const closeEdge = db.prepare('UPDATE entity_relation SET valid_to = ?, updated_at = ? WHERE id = ?');
			for (const e of scopedEdges) {
				closeEdge.run(endAt, now, Number(e.id));
				supersededIds.push(Number(e.id));
			}
		}

		const info = db.prepare(
			'INSERT INTO entity_relation(character_id, subject_id, predicate, object_id, source_memory_id, confidence, valid_from, valid_to, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
		).run(charId, subj, pred, obj, srcMid, conf, vf, vt, now, now);
		db.exec('RELEASE SAVEPOINT sp_entity_rel');
		return { id: Number(info.lastInsertRowid), created: true, updated: false, supersededIds };
	} catch (e) {
		try { db.exec('ROLLBACK TO SAVEPOINT sp_entity_rel'); db.exec('RELEASE SAVEPOINT sp_entity_rel'); } catch { /* 回滚失败时保留原始错误抛出 */ }
		throw e;
	}
}

/**
 * 幂等写入 A-MEM 记忆关联边（跳过自环）。
 */
export function linkMemories(db, fromId, toId, linkType = 'related', weight = 1.0, nowMs = Date.now()) {
	const a = Number(fromId);
	const b = Number(toId);
	if (!Number.isSafeInteger(a) || a <= 0 || !Number.isSafeInteger(b) || b <= 0 || a === b) {
		return { ok: false, skipped: true };
	}
	const lt = VALID_LINK_TYPES.has(linkType) ? linkType : 'related';
	const w = Number.isFinite(Number(weight)) && Number(weight) > 0 ? Number(weight) : 1.0;
	const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
	db.prepare(
		'INSERT INTO memory_link(from_id, to_id, link_type, weight, created_at) VALUES(?,?,?,?,?) ON CONFLICT(from_id, to_id, link_type) DO UPDATE SET weight = MAX(weight, excluded.weight)'
	).run(a, b, lt, w, now);
	return { ok: true, skipped: false };
}

/**
 * 零 LLM 启发式实体匹配（优先最长匹配，支持别名，忽略大小写）。
 * @param {string} text
 * @param {Array<{id?:number, canonical_name:string, entity_type?:string, aliases?:string[]}>} knownEntities
 * @param {{ discoverNew?: boolean }} [opts]
 */
export function extractHeuristicEntities(text, knownEntities = [], { discoverNew = false } = {}) {
	const raw = String(text ?? '');
	if (raw === '') return [];
	const lower = raw.toLowerCase();

	const patterns = [];
	for (const ent of knownEntities) {
		if (!ent) continue;
		const canon = normalizeEntityName(ent.canonical_name ?? ent.name ?? '');
		const names = [canon, ...(Array.isArray(ent.aliases) ? ent.aliases.map((a) => normalizeEntityName(a)) : [])];
		for (const term of names) {
			if (!term) continue;
			const isAscii = /^[\x00-\x7f]+$/.test(term);
			const allowSingleCjk = !isAscii && term.length === 1 && ent.id !== undefined;
			if (term.length < 2 && !allowSingleCjk) continue;
			patterns.push({ term, termLower: term.toLowerCase(), isAsciiWord: /^[a-z0-9_]+$/i.test(term), entity: ent, canon });
		}
	}
	patterns.sort((a, b) => (b.termLower.length - a.termLower.length) || a.termLower.localeCompare(b.termLower));

	const occupied = new Uint8Array(lower.length);
	const matched = [];
	const seenKeys = new Set();

	for (const p of patterns) {
		let idx = lower.indexOf(p.termLower);
		while (idx !== -1) {
			const end = idx + p.termLower.length;
			const boundaryOk = !p.isAsciiWord || (
				(idx === 0 || !/[a-z0-9_]/i.test(lower[idx - 1]))
				&& (end === lower.length || !/[a-z0-9_]/i.test(lower[end]))
			);
			let free = boundaryOk;
			for (let i = idx; free && i < end; i++) {
				if (occupied[i]) free = false;
			}
			if (free) {
				for (let i = idx; i < end; i++) occupied[i] = 1;
				const key = p.entity.id !== undefined ? `id:${p.entity.id}` : `name:${p.canon.toLowerCase()}`;
				if (!seenKeys.has(key)) {
					seenKeys.add(key);
					matched.push({
						id: p.entity.id,
						name: p.canon,
						canonical_name: p.canon,
						type: p.entity.entity_type ?? p.entity.type ?? 'topic',
						matchedText: raw.slice(idx, idx + p.termLower.length)
					});
				}
				break;
			}
			idx = lower.indexOf(p.termLower, idx + 1);
		}
	}

	if (discoverNew) {
		const quoteRe = /[「『“"]([^「『“"」』”"\n，。！？；：、]{2,16})[」』”"]/g;
		for (const m of raw.matchAll(quoteRe)) {
			const candidate = normalizeEntityName(m[1]);
			if (candidate.length < 2) continue;
			const key = `name:${candidate.toLowerCase()}`;
			if (seenKeys.has(key)) continue;
			seenKeys.add(key);
			matched.push({
				name: candidate,
				canonical_name: candidate,
				type: 'topic',
				matchedText: m[1]
			});
		}
	}

	return matched;
}

function addUndirectedEdge(adj, a, b, weight) {
	if (a === b || !Number.isFinite(weight) || weight <= 0) return;
	let mapA = adj.get(a);
	if (!mapA) { mapA = new Map(); adj.set(a, mapA); }
	mapA.set(b, Math.max(mapA.get(b) ?? 0, weight));
	let mapB = adj.get(b);
	if (!mapB) { mapB = new Map(); adj.set(b, mapB); }
	mapB.set(a, Math.max(mapB.get(a) ?? 0, weight));
}

/**
 * 基于局部子图 Personalized PageRank (8 轮迭代) 的多跳关联检索。
 * 严格受 candidateIds 约束：越权/私密记忆既不会被扩展经过，也不会被返回。
 */
export function graphRecallRanks(
	db,
	{
		characterId = 'feiyu',
		query = '',
		candidateIds = null,
		directSeedMemoryIds = [],
		maxHops = 3,
		maxNodes = 400,
		damping = 0.85,
		topN = 40,
		includeContradicts = false
	} = {}
) {
	const charId = String(characterId || 'feiyu');
	const allowed = candidateIds instanceof Set ? candidateIds : null;
	if (allowed && allowed.size === 0) return { ranks: [], matchedEntities: [] };

	const entities = getCachedEntities(db, charId);
	const matched = extractHeuristicEntities(query, entities, { discoverNew: false });
	const matchedEntities = matched
		.filter((e) => Number.isSafeInteger(Number(e.id)))
		.map((e) => ({ id: Number(e.id), name: e.canonical_name, type: e.type }));

	const seedEntityIds = matchedEntities.map((e) => e.id);
	const seedMemoryIds = [];
	const seenSeedMem = new Set();
	for (const rawId of directSeedMemoryIds ?? []) {
		const id = Number(rawId);
		if (!Number.isSafeInteger(id) || id <= 0 || seenSeedMem.has(id)) continue;
		if (allowed && !allowed.has(id)) continue;
		seenSeedMem.add(id);
		seedMemoryIds.push(id);
	}

	if (seedEntityIds.length === 0 && seedMemoryIds.length === 0) {
		return { ranks: [], matchedEntities: [] };
	}

	const hopLimit = Math.max(1, Math.min(4, Math.floor(Number(maxHops) || 2)));
	const nodeLimit = Math.max(10, Math.min(2000, Math.floor(Number(maxNodes) || 400)));
	const d = Number.isFinite(Number(damping)) ? Math.min(0.99, Math.max(0.05, Number(damping))) : 0.85;
	const limit = Math.max(1, Math.floor(Number(topN) || 40));

	const entityNameById = new Map(entities.map((e) => [e.id, e.canonical_name]));
	const adj = new Map();
	const nodeSeeds = new Map(); // nodeKey -> Set<entityName>
	const visited = new Set();
	const frontier = [];

	const visitNode = (nodeKey, depth, seedNameSet) => {
		if (!visited.has(nodeKey)) {
			if (visited.size >= nodeLimit) return false;
			visited.add(nodeKey);
			if (depth < hopLimit) frontier.push({ nodeKey, depth });
		}
		if (seedNameSet && seedNameSet.size > 0) {
			let cur = nodeSeeds.get(nodeKey);
			if (!cur) { cur = new Set(); nodeSeeds.set(nodeKey, cur); }
			for (const name of seedNameSet) cur.add(name);
		}
		return true;
	};

	for (const eid of seedEntityIds) {
		const s = new Set([entityNameById.get(eid) ?? '']);
		s.delete('');
		visitNode(`e:${eid}`, 0, s);
	}
	for (const mid of seedMemoryIds) {
		visitNode(`m:${mid}`, 0, null);
	}

	const stmtMemByEntity = db.prepare('SELECT memory_id, weight FROM memory_entity WHERE entity_id = ?');
	const stmtRelOut = db.prepare('SELECT object_id AS other_id, confidence, source_memory_id FROM entity_relation WHERE character_id = ? AND subject_id = ? AND valid_to IS NULL');
	const stmtRelIn = db.prepare('SELECT subject_id AS other_id, confidence, source_memory_id FROM entity_relation WHERE character_id = ? AND object_id = ? AND valid_to IS NULL');
	const stmtEntityByMem = db.prepare('SELECT entity_id, weight FROM memory_entity WHERE memory_id = ?');
	const stmtMemLinkOut = includeContradicts
		? db.prepare('SELECT to_id AS other_id, weight FROM memory_link WHERE from_id = ?')
		: db.prepare("SELECT to_id AS other_id, weight FROM memory_link WHERE from_id = ? AND link_type != 'contradicts'");
	const stmtMemLinkIn = includeContradicts
		? db.prepare('SELECT from_id AS other_id, weight FROM memory_link WHERE to_id = ?')
		: db.prepare("SELECT from_id AS other_id, weight FROM memory_link WHERE to_id = ? AND link_type != 'contradicts'");

	for (let i = 0; i < frontier.length; i++) {
		const { nodeKey, depth } = frontier[i];
		const mySeeds = nodeSeeds.get(nodeKey);
		const isEntity = nodeKey.startsWith('e:');
		const rawId = Number(nodeKey.slice(2));

		if (isEntity) {
			for (const r of stmtMemByEntity.all(rawId)) {
				const mid = Number(r.memory_id);
				if (allowed && !allowed.has(mid)) continue; // 隐私边界：不穿过越权记忆
				const mKey = `m:${mid}`;
				if (visitNode(mKey, depth + 1, mySeeds)) {
					addUndirectedEdge(adj, nodeKey, mKey, Number(r.weight) || 1.0);
				}
			}
			for (const r of stmtRelOut.all(charId, rawId)) {
				if (allowed && (r.source_memory_id === null || !allowed.has(Number(r.source_memory_id)))) continue;
				const eKey = `e:${Number(r.other_id)}`;
				if (visitNode(eKey, depth + 1, mySeeds)) {
					addUndirectedEdge(adj, nodeKey, eKey, Number(r.confidence) || 1.0);
				}
			}
			for (const r of stmtRelIn.all(charId, rawId)) {
				if (allowed && (r.source_memory_id === null || !allowed.has(Number(r.source_memory_id)))) continue;
				const eKey = `e:${Number(r.other_id)}`;
				if (visitNode(eKey, depth + 1, mySeeds)) {
					addUndirectedEdge(adj, nodeKey, eKey, Number(r.confidence) || 1.0);
				}
			}
		} else {
			for (const r of stmtEntityByMem.all(rawId)) {
				const eKey = `e:${Number(r.entity_id)}`;
				if (visitNode(eKey, depth + 1, mySeeds)) {
					addUndirectedEdge(adj, nodeKey, eKey, Number(r.weight) || 1.0);
				}
			}
			for (const r of stmtMemLinkOut.all(rawId)) {
				const oid = Number(r.other_id);
				if (allowed && !allowed.has(oid)) continue;
				const mKey = `m:${oid}`;
				if (visitNode(mKey, depth + 1, mySeeds)) {
					addUndirectedEdge(adj, nodeKey, mKey, Number(r.weight) || 1.0);
				}
			}
			for (const r of stmtMemLinkIn.all(rawId)) {
				const oid = Number(r.other_id);
				if (allowed && !allowed.has(oid)) continue;
				const mKey = `m:${oid}`;
				if (visitNode(mKey, depth + 1, mySeeds)) {
					addUndirectedEdge(adj, nodeKey, mKey, Number(r.weight) || 1.0);
				}
			}
		}
	}

	const nodes = [...visited];
	const teleport = new Map();
	const hasEntSeeds = seedEntityIds.length > 0;
	const hasMemSeeds = seedMemoryIds.length > 0;
	const entTotalWeight = hasEntSeeds && hasMemSeeds ? 0.7 : (hasEntSeeds ? 1.0 : 0.0);
	const memTotalWeight = hasEntSeeds && hasMemSeeds ? 0.3 : (hasMemSeeds ? 1.0 : 0.0);

	if (hasEntSeeds) {
		const w = entTotalWeight / seedEntityIds.length;
		for (const eid of seedEntityIds) teleport.set(`e:${eid}`, (teleport.get(`e:${eid}`) ?? 0) + w);
	}
	if (hasMemSeeds) {
		const w = memTotalWeight / seedMemoryIds.length;
		for (const mid of seedMemoryIds) teleport.set(`m:${mid}`, (teleport.get(`m:${mid}`) ?? 0) + w);
	}

	const outWeight = new Map();
	for (const u of nodes) {
		const edges = adj.get(u);
		if (!edges) { outWeight.set(u, 0); continue; }
		let sum = 0;
		for (const w of edges.values()) sum += w;
		outWeight.set(u, sum);
	}

	let rank = new Map();
	for (const u of nodes) rank.set(u, teleport.get(u) ?? 0);

	const ITERATIONS = 8;
	for (let iter = 0; iter < ITERATIONS; iter++) {
		const next = new Map();
		for (const u of nodes) next.set(u, (1 - d) * (teleport.get(u) ?? 0));

		let danglingMass = 0;
		for (const u of nodes) {
			const r = rank.get(u) ?? 0;
			if (r === 0) continue;
			const ow = outWeight.get(u) ?? 0;
			if (ow <= 0) {
				danglingMass += r;
				continue;
			}
			const edges = adj.get(u);
			for (const [v, w] of edges.entries()) {
				next.set(v, (next.get(v) ?? 0) + d * r * (w / ow));
			}
		}

		if (danglingMass > 0) {
			for (const [u, tw] of teleport.entries()) {
				next.set(u, (next.get(u) ?? 0) + d * danglingMass * tw);
			}
		}
		rank = next;
	}

	const scored = [];
	for (const [nodeKey, score] of rank.entries()) {
		if (!nodeKey.startsWith('m:')) continue;
		const id = Number(nodeKey.slice(2));
		if (allowed && !allowed.has(id)) continue;
		if (!Number.isFinite(score) || score <= 0) continue;
		scored.push({
			id,
			score,
			seedEntities: [...(nodeSeeds.get(nodeKey) ?? [])].sort()
		});
	}

	scored.sort((a, b) => (b.score - a.score) || (a.id - b.id));
	const ranks = scored.slice(0, limit).map((item, idx) => ({
		id: item.id,
		score: item.score,
		rank: idx + 1,
		seedEntities: item.seedEntities
	}));

	return { ranks, matchedEntities };
}

/**
 * 获取实体档案（元数据、双向关系三元组、时间线排序的关联记忆）。
 */
export function getEntityDossier(db, { characterId = 'feiyu', nameOrAlias, allowedMemoryIds = null, includeHistory = true, nowMs = Date.now() } = {}) {
	const charId = String(characterId || 'feiyu');
	const norm = normalizeEntityName(nameOrAlias);
	if (!norm) return null;
	const lower = norm.toLowerCase();
	const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

	const entities = getCachedEntities(db, charId);
	let target = entities.find((e) => e.canonical_name.toLowerCase() === lower);
	if (!target) {
		target = entities.find((e) => e.aliases.some((a) => a.toLowerCase() === lower));
	}
	if (!target) return null;

	const entityRow = db.prepare(
		'SELECT id, character_id, canonical_name, entity_type, aliases_json, summary, mention_count, created_at, updated_at FROM entity WHERE id = ?'
	).get(target.id);
	if (!entityRow) return null;

	const memCols = new Set(db.prepare('PRAGMA table_info(memory)').all().map((c) => String(c.name)));
	const hasEventAt = memCols.has('event_at');
	const hasValidFrom = memCols.has('valid_from');
	const hasInvalidKind = memCols.has('invalid_kind');
	const hasExpiresAt = memCols.has('expires_at');
	const memStatusSql = includeHistory
		? (hasInvalidKind
			? "(m.status = 'active' OR m.status = 'superseded' OR (m.status = 'outdated' AND COALESCE(m.invalid_kind, 'superseded') = 'superseded'))"
			: "m.status IN ('active', 'superseded')")
		: "(m.status = 'active' AND m.valid_to IS NULL)";
	const memExpirySql = !includeHistory && hasExpiresAt ? 'AND (m.expires_at IS NULL OR m.expires_at > ?)' : '';
	const memCorrectedSql = hasInvalidKind ? "AND COALESCE(m.invalid_kind, '') != 'corrected'" : '';
	const allowed = allowedMemoryIds instanceof Set ? allowedMemoryIds : null;

	const relSql = `
		SELECT r.id, r.subject_id, r.predicate, r.object_id, r.source_memory_id, r.confidence, r.valid_from, r.valid_to, r.created_at, r.updated_at,
		       s.canonical_name AS subject_name, s.entity_type AS subject_type,
		       o.canonical_name AS object_name, o.entity_type AS object_type
		FROM entity_relation r
		JOIN entity s ON s.id = r.subject_id
		JOIN entity o ON o.id = r.object_id
		LEFT JOIN memory m ON m.id = r.source_memory_id
		WHERE r.character_id = ? AND (r.subject_id = ? OR r.object_id = ?)
		  ${includeHistory ? '' : 'AND r.valid_to IS NULL'}
		  AND m.id IS NOT NULL AND m.character_id = ?
		  AND ${memStatusSql}
		  ${memExpirySql}
		  ${memCorrectedSql}
		ORDER BY COALESCE(r.valid_from, r.created_at) ASC, r.id ASC
	`;
	const relParams = !includeHistory && hasExpiresAt
		? [charId, target.id, target.id, charId, now]
		: [charId, target.id, target.id, charId];
	const relRows = db.prepare(relSql).all(...relParams)
		.filter((r) => !allowed || (r.source_memory_id !== null && allowed.has(Number(r.source_memory_id))))
		.map((r) => ({
			id: Number(r.id),
			subject_id: Number(r.subject_id),
			subject_name: String(r.subject_name ?? ''),
			subject_type: String(r.subject_type ?? 'topic'),
			predicate: String(r.predicate ?? ''),
			object_id: Number(r.object_id),
			object_name: String(r.object_name ?? ''),
			object_type: String(r.object_type ?? 'topic'),
			source_memory_id: r.source_memory_id === null ? null : Number(r.source_memory_id),
			confidence: Number(r.confidence ?? 1),
			valid_from: r.valid_from === null ? null : Number(r.valid_from),
			valid_to: r.valid_to === null ? null : Number(r.valid_to),
			created_at: Number(r.created_at),
			updated_at: Number(r.updated_at)
		}));

	const outgoing = relRows.filter((r) => r.subject_id === target.id);
	const incoming = relRows.filter((r) => r.object_id === target.id);

	const memSql = `
		SELECT m.id, m.kind, m.content, m.status, m.importance, m.created_at, m.updated_at, m.valid_to
		       ${hasEventAt ? ', m.event_at' : ''}
		       ${hasValidFrom ? ', m.valid_from' : ''}
		       ${hasInvalidKind ? ', m.invalid_kind' : ''}
		       , me.weight AS entity_weight
		FROM memory_entity me
		JOIN memory m ON m.id = me.memory_id
		WHERE me.entity_id = ?
		  AND m.character_id = ?
		  AND ${memStatusSql}
		  ${memExpirySql}
		  ${memCorrectedSql}
	`;
	const memParams = !includeHistory && hasExpiresAt ? [target.id, charId, now] : [target.id, charId];
	const memories = db.prepare(memSql).all(...memParams)
		.filter((m) => !allowed || allowed.has(Number(m.id)))
		.map((m) => ({
			...m,
			id: Number(m.id),
			entity_weight: Number(m.entity_weight ?? 1),
			effective_time: Number(m.event_at) || Number(m.valid_from) || Number(m.created_at) || 0
		}))
		.sort((a, b) => (a.effective_time - b.effective_time) || (a.id - b.id));

	if (allowed && memories.length === 0 && relRows.length === 0) return null;

	return {
		entity: {
			id: Number(entityRow.id),
			character_id: String(entityRow.character_id),
			canonical_name: String(entityRow.canonical_name),
			entity_type: String(entityRow.entity_type),
			aliases: parseAliasesJson(entityRow.aliases_json),
			summary: String(entityRow.summary ?? ''),
			mention_count: Number(entityRow.mention_count ?? 1),
			created_at: Number(entityRow.created_at),
			updated_at: Number(entityRow.updated_at)
		},
		relations: { outgoing, incoming, all: relRows },
		memories
	};
}
