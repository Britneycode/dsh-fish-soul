/**
 * memory-consolidate.js —— Dream v2 / Sleep-time Compute：候选挑选、提示词、落库与后台回填。
 *
 * 零 LLM 的部分（选行、回填、心智模型渲染）必须能在 tick 里轻量跑完；
 * 真正的归纳仍由 LifeEngine 调模型，这里只负责把结果安全写进库。
 */
import { getKv, setKv, getProfile, setProfile } from './db.js';
import {
	PROFILE_FIELDS, mergeProfileFields, settleAffinity, ensureBirthdayPending, stageBase,
	roleDayLabel, insertMemory, nearDuplicateSync, safeDeleteMemoryFts
} from './soul-memory.js';
import { syncMemoryFtsRow } from './memory-fts.js';

import { upsertEntity, linkMemoryEntity, upsertEntityRelation, linkMemories, extractHeuristicEntities } from './memory-graph.js';
import { isGroupChannelId } from './gateway-util.js';

const DREAM_COLS = 'id, kind, content, emotion, importance, importance_locked, created_at, updated_at, channel, channel_id, about';
const LINK_TYPES = new Set(['related', 'supports', 'contradicts', 'follows', 'elaborates']);
const ENTITY_TYPES = new Set(['person', 'pet', 'place', 'project', 'hobby', 'topic', 'org', 'other']);

function tableExists(db, name) {
	try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name)); }
	catch { return false; }
}

function activeSql(extra = '') {
	return `character_id = 'feiyu' AND owner_id = ? AND status = 'active' AND valid_to IS NULL AND (expires_at IS NULL OR expires_at > ?) ${extra}`;
}

function takeRows(merged, rows, capRows, capChars, state) {
	for (const r of rows) {
		if (merged.size >= capRows) break;
		if (merged.has(r.id)) continue;
		const len = String(r.content ?? '').length;
		if (merged.size > 0 && state.chars + len > capChars) continue;
		merged.set(r.id, r);
		state.chars += len;
	}
}

/**
 * 打破 35 条盲区：最新 25 + 高重要事实/事件 15 + 未入图的旧记忆 10，去重后最多 50 行 / 4000 字。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} ownerId
 * @param {number} nowMs
 */
export function selectDreamCandidates(db, ownerId, nowMs) {
	const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
	// self Dream 产出全局 visibility='normal' 观察，必须排除私密日记与私密 self 记忆，防止越权外泄。
	const selfFilter = ownerId === 'self' ? "AND kind <> 'diary' AND visibility = 'normal'" : '';
	const latest = db.prepare(
		`SELECT ${DREAM_COLS} FROM memory WHERE ${activeSql(`AND kind <> 'weekly' ${selfFilter}`)} ORDER BY created_at DESC LIMIT 25`
	).all(ownerId, now);
	const core = db.prepare(
		`SELECT ${DREAM_COLS} FROM memory WHERE ${activeSql(`AND kind IN ('fact','event') AND importance >= 3 ${selfFilter}`)} ORDER BY importance DESC, updated_at DESC LIMIT 15`
	).all(ownerId, now);
	let older = [];
	try {
		const graphReady = tableExists(db, 'memory_entity') && tableExists(db, 'memory_link');
		const olderFilter = `AND importance <= 2 AND kind NOT IN ('weekly', 'diary') ${selfFilter}`;
		older = graphReady
			? db.prepare(`
				SELECT ${DREAM_COLS} FROM memory m
				WHERE ${activeSql(olderFilter)}
				  AND NOT EXISTS (SELECT 1 FROM memory_entity e WHERE e.memory_id = m.id)
				  AND NOT EXISTS (SELECT 1 FROM memory_link l WHERE l.from_id = m.id OR l.to_id = m.id)
				ORDER BY updated_at ASC LIMIT 10
			`).all(ownerId, now)
			: db.prepare(
				`SELECT ${DREAM_COLS} FROM memory WHERE ${activeSql(olderFilter)} ORDER BY updated_at ASC LIMIT 10`
			).all(ownerId, now);
	} catch {
		older = []; // 图边表缺失时退回按时间取旧行，不让 Dream 选行失败
	}
	const merged = new Map();
	const state = { chars: 0 };
	takeRows(merged, core, 50, 4000, state);
	takeRows(merged, latest, 50, 4000, state);
	takeRows(merged, older, 50, 4000, state);
	return [...merged.values()].sort((a, b) => (b.created_at - a.created_at) || (b.id - a.id));
}

function formatMemParts(recent) {
	const day = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
	const parts = [];
	let chars = 0;
	for (const m of recent) {
		const part = `#${m.id}[${day(m.created_at)}] ${String(m.content ?? '').slice(0, 200)}`;
		if (parts.length > 0 && chars + part.length > 4000) break;
		parts.push(part);
		chars += part.length;
	}
	return parts;
}

/**
 * Dream v2 提示词。user:* 保留旧 JSON 字段；self 走自我整理，不写关系阶段 / 印象栏。
 */
export function buildDreamPrompt({ ownerId, name, recent, profile, writeProfile, nowMs, transcriptLines }) {
	const memParts = formatMemParts(recent);
	const today = roleDayLabel(nowMs);
	const v2Tail =
		',"observations":[{"content":"多条证据归纳出的稳定规律/习惯","evidenceIds":[1],"confidence":0.5到1.0}]' +
		',"opinions":[{"content":"她对这个人/某件事的主观印象或看法","evidenceIds":[1],"confidence":0.5到1.0}]' +
		',"entities":[{"name":"实体名","type":"person|pet|place|project|hobby|topic|org|other","aliases":[],"memoryIds":[1]}]' +
		',"relations":[{"subject":"实体A","predicate":"关系","object":"实体B","memoryId":1}]' +
		',"links":[{"from":1,"to":2,"type":"related|supports|contradicts|follows|elaborates"}]';
	const transcript = String(transcriptLines ?? '');
	if (ownerId === 'self') {
		return `整理她自己（self）的近期记忆（共 ${recent.length} 条，新的在前）。今天是 ${today}。只输出 JSON：` +
			`{"outdated":[{"id":旧记忆编号,"by":推翻它的新记忆编号,"reason":"..."}],` +
			`"corrected":[{"id":记错的记忆编号,"reason":"原文说的是什么，这条记错在哪"}],` +
			`"duplicates":[[编号,编号,...]]` +
			v2Tail + '}。' +
			'outdated 只填被更新的记忆明确推翻的旧自我状态；corrected 只填和原文明确冲突的，拿不准就空着 —— 宁可漏填，别把真事判成记错。' +
			'duplicates 只填「说的是同一件事、只是换了说法」的记忆编号分组（每组 2~4 个编号），拿不准就空着。' +
			'observations 最多 2 条，必须能被 evidenceIds 里的记忆支撑；entities / relations / links 只引用上面出现过的编号。' +
			'要写具体日期时以开头给的「今天」为准，别自己估。' +
			`近期记忆：${memParts.join('；')}` +
			(transcript !== ''
				? `\n\n同一时期的部分聊天原文（用来核对上面的记忆有没有记错；原文和你记的不一样，以原文为准，把错的填进 corrected）：\n${transcript}`
				: '');
	}
	return `整理「${name}」（${ownerId}）的近期记忆（共 ${recent.length} 条，新的在前）。今天是 ${today}。只输出 JSON：` +
		`{"missedPending":[{"dueInHours":数字,"reason":"...","source":记忆编号}],` +
		`missedPending 的 source 必填：填上面「#编号」里触发这条提醒的那条记忆的编号，没有能对上的就不要填这条 missedPending；` +
		`"suggestedRelationStage":"stranger|acquaintance|friend|close|null"` +
		(writeProfile ? `,"profileFields":{${PROFILE_FIELDS.map(([k, l]) => `"${k}":"${l}（≤30 字，不知道就空）"`).join(',')}}` : '') +
		',"outdated":[{"id":旧记忆编号,"by":推翻它的新记忆编号,"reason":"..."}],' +
		'"corrected":[{"id":记错的记忆编号,"reason":"原文说的是什么，这条记错在哪"}],' +
		'"duplicates":[[编号,编号,...]]' +
		v2Tail + '}。' +
		'outdated 只填被更新的记忆明确推翻的旧事实（比如搬家、换工作、分手），拿不准就空着；' +
		'corrected 只填和原文明确冲突的（下面给了原文时才有意义），拿不准就空着 —— 宁可漏填，别把真事判成记错。' +
		'duplicates 只填「说的是同一件事、只是换了说法」的记忆编号分组（每组 2~4 个编号，必须都在上面的近期记忆里），' +
		'拿不准就空着 —— 宁可漏合并，别把两件不同的事并成一件。' +
		'observations / opinions 各最多 2 条，必须能被 evidenceIds 支撑；entities / relations / links 只引用上面出现过的编号。' +
		'要写具体日期（几月几号）时以开头给的「今天」为准，别自己估；不确定就写相对说法，别编一个日期。' +
		(profile ? `现在的印象：${profile.text}。` : '') +
		(writeProfile && profile?.lockedFields?.length ? `（${profile.lockedFields.map((k) => PROFILE_FIELDS.find(([f]) => f === k)?.[1] ?? k).join('、')}是主人写的，不用填）` : '') +
		`近期记忆：${memParts.join('；')}` +
		(transcript !== ''
			? `\n\n同一时期的部分聊天原文（用来核对上面的记忆有没有记错；原文和你记的不一样，以原文为准，把错的填进 corrected）：\n${transcript}`
			: '');
}

function dominantChannelOf(recent, isSelf) {
	if (isSelf) return { channel: 'self', channelId: '' };
	const counts = new Map();
	for (const m of recent) {
		const key = `${m.channel ?? ''}\t${m.channel_id ?? ''}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	let best = '';
	let n = -1;
	for (const [k, c] of counts) if (c > n) { best = k; n = c; }
	const [channel, channelId] = best.split('\t');
	return { channel: channel || 'qq-private', channelId: channelId || '' };
}

function clampDreamConfidence(v) {
	if (v === null || v === undefined || typeof v === 'boolean') return 0.7;
	if (typeof v === 'string' && v.trim() === '') return 0.7;
	const n = Number(v);
	if (!Number.isFinite(n)) return 0.7;
	return Math.max(0.5, Math.min(1.0, n));
}

function persistMentalRows(db, worker, ownerId, items, layer, recent, nowVirtual, isSelf) {
	const out = [];
	const { channel, channelId } = dominantChannelOf(recent, isSelf);
	const byId = new Map(recent.map((m) => [m.id, m]));
	for (const item of (Array.isArray(items) ? items : []).slice(0, 2)) {
		const content = String(item?.content ?? '').trim().slice(0, 300);
		if (content === '') continue;
		const evidenceIds = (Array.isArray(item?.evidenceIds) ? item.evidenceIds : []).map(Number).filter((id) => byId.has(id));
		if (evidenceIds.length === 0) continue; // 无有效证据支撑的归纳不落库
		if (nearDuplicateSync(db, ownerId, content, nowVirtual)) continue;
		const id = insertMemory(db, worker, {
			ownerId, channel, channelId, kind: layer === 'opinion' ? 'feeling' : 'fact', content,
			importance: layer === 'observation' ? 3 : 2, sourceSession: 'dream', evidence: 'Dream 归纳',
			memoryLayer: layer, confidence: clampDreamConfidence(item?.confidence), private: !isSelf
		}, nowVirtual);
		for (const evId of evidenceIds) {
			try { linkMemories(db, id, evId, 'supports', 1.0, nowVirtual); } catch { /* 证据边写失败不回滚已落库的归纳 */ }
		}
		out.push({ id, content, evidenceIds });
	}
	return out;
}

/**
 * 把 Dream 模型输出原子写入：旧字段语义保持不变，并追加 v2 的观察 / 实体 / 边。
 */
export function applyDreamResult({ db, worker, ownerId, recent, parsed, person, profile, writeProfile, nowVirtual }) {
	const isSelf = ownerId === 'self';
	const byId = new Map(recent.map((m) => [m.id, m]));
	const outdated = [];
	const corrected = [];
	const mergedDupes = [];
	let missedPendingAdded = 0;
	let stageChanged = false;
	let observations = [];
	let opinions = [];
	let entitiesLinked = 0;
	let linksAdded = 0;
	db.exec('BEGIN');
	try {
		if (!isSelf) {
			const dupCheck = db.prepare(`
				SELECT 1 FROM pending WHERE character_id = 'feiyu' AND owner_id = ? AND reason = ?
				  AND status IN ('pending', 'done', 'surfaced') LIMIT 1
			`);
			for (const mp of (Array.isArray(parsed.missedPending) ? parsed.missedPending : []).slice(0, 3)) {
				const hours = Number(mp?.dueInHours);
				if (!Number.isFinite(hours) || hours <= 0) continue;
				const reasonText = String(mp?.reason ?? '').trim();
				if (reasonText === '' || dupCheck.get(ownerId, reasonText) !== undefined) continue;
				const srcId = Number(mp?.source);
				const src = Number.isInteger(srcId) && srcId > 0
					? db.prepare('SELECT channel, channel_id FROM memory WHERE id = ? AND owner_id = ?').get(srcId, ownerId)
					: undefined;
				const srcChannelId = src ? String(src.channel_id ?? '') : '';
				if (srcChannelId === '') continue;
				db.prepare(`
					INSERT INTO pending (character_id, owner_id, channel, channel_id, due_at, reason, status, created_at, origin)
					VALUES ('feiyu', ?, ?, ?, ?, ?, 'pending', ?, 'dream')
				`).run(ownerId, src.channel || 'qq-private', srcChannelId, nowVirtual + hours * 3600_000, reasonText, nowVirtual);
				missedPendingAdded++;
			}
		}
		const doomed = new Set();
		for (const o of [...(Array.isArray(parsed.outdated) ? parsed.outdated : []), ...(Array.isArray(parsed.corrected) ? parsed.corrected : [])]) {
			const n = Number(o?.id);
			if (Number.isInteger(n)) doomed.add(n);
		}
		const mergedAway = new Set();
		const repointWeekly = (victimId, keepId) => {
			const sums = db.prepare('SELECT summary_id FROM weekly_source WHERE source_id = ?').all(victimId);
			if (sums.length === 0) return;
			db.prepare('DELETE FROM weekly_source WHERE source_id = ?').run(victimId);
			const ins = db.prepare('INSERT OR IGNORE INTO weekly_source (summary_id, source_id) VALUES (?, ?)');
			for (const s of sums) ins.run(s.summary_id, keepId);
		};
		for (const group of (Array.isArray(parsed.duplicates) ? parsed.duplicates : []).slice(0, 3)) {
			if (!Array.isArray(group)) continue;
			const rows = [];
			for (const raw of group) {
				const row = byId.get(Number(raw));
				if (row === undefined) continue;
				if (!['fact', 'event', 'feeling'].includes(String(row.kind))) continue;
				if ((row.importance ?? 1) >= 5 || Number(row.importance_locked ?? 0) === 1) continue;
				if (doomed.has(row.id) || mergedAway.has(row.id)) continue;
				if (rows.some((x) => x.id === row.id)) continue;
				if (rows.length > 0 && String(rows[0].about ?? '') !== String(row.about ?? '')) continue;
				rows.push(row);
			}
			if (rows.length < 2 || rows.length > 4) continue;
			rows.sort((a, b) => (b.created_at - a.created_at) || (b.id - a.id));
			const keep = rows[0];
			for (const old of rows.slice(1)) {
				if (mergedDupes.length >= 6) break;
				repointWeekly(old.id, keep.id);
				const r = db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'superseded', valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'active' AND valid_to IS NULL AND importance < 5 AND COALESCE(importance_locked, 0) = 0")
					.run(nowVirtual, keep.id, nowVirtual, old.id);
				if (r.changes === 0) continue;
				db.prepare('DELETE FROM vec WHERE memory_id = ?').run(old.id);
				// duplicates 合并写 invalid_kind='superseded'，保留在 memory_fts 供历史演进查询命中。
				mergedAway.add(old.id);
				mergedDupes.push({ id: old.id, by: keep.id, content: String(old.content ?? '').slice(0, 80) });
			}
		}
		for (const o of (Array.isArray(parsed.outdated) ? parsed.outdated : [])) {
			if (outdated.length >= 3) break;
			const old = byId.get(Number(o?.id));
			const by = byId.get(Number(o?.by));
			if (!old || !by || old.id === by.id || mergedAway.has(by.id) || by.created_at < old.created_at) continue;
			if ((old.importance ?? 1) >= 5 || Number(old.importance_locked ?? 0) === 1 || ['weekly', 'diary'].includes(String(old.kind))) continue;
			const r = db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'superseded', valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'active' AND importance < 5 AND COALESCE(importance_locked, 0) = 0")
				.run(nowVirtual, by.id, nowVirtual, old.id);
			if (r.changes === 0) continue;
			db.prepare('DELETE FROM vec WHERE memory_id = ?').run(old.id);
			// invalid_kind='superseded' 的历史记录保留在 memory_fts，供 includeHistory 查询命中。
			outdated.push({ id: old.id, by: by.id, reason: String(o.reason ?? '').slice(0, 80), content: String(old.content ?? '').slice(0, 80) });
		}
		for (const o of (Array.isArray(parsed.corrected) ? parsed.corrected : [])) {
			if (corrected.length >= 3) break;
			const old = byId.get(Number(o?.id));
			if (!old || (old.importance ?? 1) >= 5 || Number(old.importance_locked ?? 0) === 1 || ['weekly', 'diary'].includes(String(old.kind))) continue;
			const r = db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'corrected', valid_to = ?, updated_at = ? WHERE id = ? AND status = 'active' AND importance < 5 AND COALESCE(importance_locked, 0) = 0")
				.run(nowVirtual, nowVirtual, old.id);
			if (r.changes === 0) continue;
			db.prepare('DELETE FROM vec WHERE memory_id = ?').run(old.id);
			safeDeleteMemoryFts(db, old.id);
			corrected.push({ id: old.id, reason: String(o.reason ?? '').slice(0, 80), content: String(old.content ?? '').slice(0, 80) });
		}
		if (!isSelf && person !== undefined && person !== null) {
			const stageRank = { stranger: 0, acquaintance: 1, friend: 2, close: 3 };
			let next = parsed.suggestedRelationStage;
			if (next === null || !(next in stageRank)) {
				const avgEmotion = recent.reduce((s, m) => s + (m.emotion ?? 0), 0) / recent.length;
				const count = person.interaction_count ?? 0;
				if (count >= 50 && avgEmotion >= 0.5) next = 'friend';
				else if (count >= 10 && avgEmotion >= 0) next = 'acquaintance';
			}
			if (next !== null && next in stageRank && stageRank[next] > stageRank[person.relation_stage] && Number(person.stage_locked ?? 0) !== 1) {
				db.prepare(
					'UPDATE person SET relation_stage = ?, affinity = MAX(COALESCE(affinity, 0), ?), affinity_at = ? WHERE canonical_id = ?'
				).run(next, stageBase(next), nowVirtual, person.canonical_id);
				stageChanged = true;
			}
		}
		observations = persistMentalRows(db, worker, ownerId, parsed.observations, 'observation', recent, nowVirtual, isSelf);
		opinions = isSelf ? [] : persistMentalRows(db, worker, ownerId, parsed.opinions, 'opinion', recent, nowVirtual, isSelf);
		if (tableExists(db, 'entity')) {
			for (const ent of (Array.isArray(parsed.entities) ? parsed.entities : []).slice(0, 12)) {
				const name = String(ent?.name ?? '').trim();
				const validMids = (Array.isArray(ent?.memoryIds) ? ent.memoryIds : []).map(Number).filter((mid) => byId.has(mid));
				if (name === '' || validMids.length === 0) continue;
				try {
					const saved = upsertEntity(db, {
						name,
						type: ENTITY_TYPES.has(ent?.type) ? ent.type : 'topic',
						aliases: Array.isArray(ent?.aliases) ? ent.aliases : []
					}, nowVirtual);
					for (const mid of validMids) {
						if (linkMemoryEntity(db, mid, saved.id)) entitiesLinked++;
					}
				} catch { /* 单条实体失败不影响其余 Dream 落库 */ }
			}
		}
		if (tableExists(db, 'entity_relation')) {
			for (const rel of (Array.isArray(parsed.relations) ? parsed.relations : []).slice(0, 12)) {
				const subject = String(rel?.subject ?? '').trim();
				const object = String(rel?.object ?? '').trim();
				const predicate = String(rel?.predicate ?? '').trim();
				const memoryId = Number(rel?.memoryId);
				if (!subject || !object || !predicate || !byId.has(memoryId)) continue;
				try {
					const sEnt = upsertEntity(db, { name: subject }, nowVirtual);
					const oEnt = upsertEntity(db, { name: object }, nowVirtual);
					upsertEntityRelation(db, {
						subjectId: sEnt.id, predicate, objectId: oEnt.id,
						sourceMemoryId: memoryId
					}, nowVirtual);
				} catch { /* 单条关系失败不影响其余 Dream 落库 */ }
			}
		}
		if (tableExists(db, 'memory_link')) {
			for (const link of (Array.isArray(parsed.links) ? parsed.links : []).slice(0, 16)) {
				const from = Number(link?.from);
				const to = Number(link?.to);
				if (!byId.has(from) || !byId.has(to)) continue;
				const type = LINK_TYPES.has(link?.type) ? link.type : 'related';
				try {
					const r = linkMemories(db, from, to, type, 1.0, nowVirtual);
					if (r.ok) linksAdded++;
				} catch { /* 单条记忆边失败不影响其余 Dream 落库 */ }
			}
		}
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
	let profileText = '';
	let profileChanged = false;
	if (!isSelf && writeProfile && parsed.profileFields && typeof parsed.profileFields === 'object') {
		const before = getProfile(db, ownerId)?.text ?? '';
		const merged = mergeProfileFields(db, ownerId, parsed.profileFields, 'dream');
		if (merged && merged.text !== before) { profileText = merged.text; profileChanged = true; }
	} else if (!isSelf && typeof parsed.profile === 'string') {
		profileText = parsed.profile.trim();
		if (writeProfile && profileText !== '') {
			setProfile(db, ownerId, { text: profileText, by: 'dream', updatedAt: Date.now() });
			profileChanged = true;
		}
	}
	if (!isSelf && person !== undefined && person !== null) {
		try { settleAffinity(db, person.canonical_id, 0, nowVirtual); } catch { /* 老库没有列 */ }
		try { ensureBirthdayPending(db, ownerId, person.display_name ?? ownerId, nowVirtual); } catch { /* 不要紧 */ }
	}
	return {
		outdated, corrected, mergedDupes, observations, opinions, entitiesLinked, linksAdded,
		stageChanged, profileChanged, missedPendingAdded, profileText
	};
}

function knownEntitiesForBackfill(db, characterId) {
	const list = [];
	try {
		for (const r of db.prepare('SELECT id, canonical_name, entity_type, aliases_json FROM entity WHERE character_id = ?').all(characterId)) {
			let aliases = [];
			try { aliases = JSON.parse(String(r.aliases_json ?? '[]')); } catch { aliases = []; /* 坏别名 JSON 当没有别名 */ }
			list.push({ id: Number(r.id), canonical_name: String(r.canonical_name ?? ''), entity_type: String(r.entity_type ?? 'topic'), aliases });
		}
	} catch { /* 还没有 entity 表 */ }
	try {
		const have = new Set(list.map((e) => e.canonical_name.toLowerCase()));
		for (const p of db.prepare("SELECT display_name FROM person WHERE deleted_at IS NULL AND display_name IS NOT NULL AND display_name <> ''").all()) {
			const name = String(p.display_name ?? '').trim();
			if (name.length < 2 || have.has(name.toLowerCase())) continue;
			const saved = upsertEntity(db, { characterId, name, type: 'person' }, Date.now());
			list.push({ id: saved.id, canonical_name: saved.canonical_name, entity_type: 'person', aliases: saved.aliases ?? [] });
			have.add(saved.canonical_name.toLowerCase());
		}
	} catch { /* 没有 person 表时跳过播种 */ }
	return list;
}

/**
 * 后台增量回填：先补 memory_fts，再按游标把已知实体链到旧记忆。零 LLM。
 */
export function backfillMemoryIndex(db, { batchSize = 50, nowMs = Date.now(), characterId = 'feiyu' } = {}) {
	const limit = Math.max(1, Math.floor(Number(batchSize) || 50));
	const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
	let ftsSynced = 0;
	let entityLinksAdded = 0;
	let scanned = 0;
	const eligSql = `(status = 'active' OR status = 'superseded' OR (status = 'outdated' AND COALESCE(invalid_kind, 'superseded') = 'superseded'))`;
	const eligAliasSql = `(m.status = 'active' OR m.status = 'superseded' OR (m.status = 'outdated' AND COALESCE(m.invalid_kind, 'superseded') = 'superseded'))`;
	try {
		db.prepare(`DELETE FROM memory_fts WHERE rowid NOT IN (SELECT id FROM memory WHERE ${eligSql})`).run();
		const missing = db.prepare(`
			SELECT m.id, m.keywords, m.content FROM memory m
			LEFT JOIN memory_fts ON memory_fts.rowid = m.id
			WHERE ${eligAliasSql} AND memory_fts.rowid IS NULL
			LIMIT ?
		`).all(limit);
		for (const r of missing) {
			const kw = String(r.keywords ?? '').trim();
			syncMemoryFtsRow(db, Number(r.id), kw !== '' ? kw : String(r.content ?? ''), { alreadyTokenized: kw !== '' });
			ftsSynced++;
		}
	} catch { /* 没有 memory_fts 时这一步跳过，留给下次升级 */ }
	if (tableExists(db, 'memory_entity') && tableExists(db, 'entity')) {
		const cursor = Number(getKv(db, 'memory.backfillCursor', 0)) || 0;
		let rows = [];
		try {
			rows = db.prepare(`
				SELECT id, content FROM memory
				WHERE character_id = ? AND status = 'active' AND id > ?
				  AND NOT EXISTS (SELECT 1 FROM memory_entity e WHERE e.memory_id = memory.id)
				ORDER BY id ASC LIMIT ?
			`).all(characterId, cursor, limit);
		} catch { rows = []; /* 图边表读失败时本轮不推进实体回填 */ }
		const known = knownEntitiesForBackfill(db, characterId);
		let maxId = cursor;
		for (const r of rows) {
			scanned++;
			maxId = Math.max(maxId, Number(r.id));
			const hits = extractHeuristicEntities(String(r.content ?? ''), known, { discoverNew: false });
			for (const hit of hits) {
				if (!Number.isSafeInteger(Number(hit.id))) continue;
				try {
					if (linkMemoryEntity(db, Number(r.id), Number(hit.id))) entityLinksAdded++;
				} catch { /* 单条链接失败继续扫下一行 */ }
			}
		}
		if (rows.length > 0) setKv(db, 'memory.backfillCursor', maxId);
	}
	let ftsLeft = 0;
	let entityLeft = 0;
	try {
		ftsLeft = Number(db.prepare(`
			SELECT COUNT(*) AS n FROM memory m LEFT JOIN memory_fts ON memory_fts.rowid = m.id
			WHERE ${eligAliasSql} AND memory_fts.rowid IS NULL
		`).get()?.n ?? 0);
	} catch { ftsLeft = 0; /* 没有 FTS 表就当这一步已经完成 */ }
	try {
		const cursor = Number(getKv(db, 'memory.backfillCursor', 0)) || 0;
		entityLeft = Number(db.prepare(`
			SELECT COUNT(*) AS n FROM memory
			WHERE character_id = ? AND status = 'active' AND id > ?
			  AND NOT EXISTS (SELECT 1 FROM memory_entity e WHERE e.memory_id = memory.id)
		`).get(characterId, cursor)?.n ?? 0);
	} catch { entityLeft = 0; /* 没有图边表就当实体回填完成 */ }
	return { ftsSynced, entityLinksAdded, scanned, done: ftsLeft === 0 && entityLeft === 0, nowMs: now };
}

/**
 * 把观察 / 看法压成短行，供提示词注入。群聊一律返回空，避免私聊心智模型漏进群。
 */
export function formatMentalModelLines(db, ownerId, { maxChars = 400, inGroup = false, channelId = undefined } = {}) {
	if (inGroup === true || (channelId !== undefined && isGroupChannelId(channelId))) return [];
	let rows = [];
	try {
		rows = db.prepare(`
			SELECT content, memory_layer, confidence FROM memory
			WHERE character_id = 'feiyu' AND owner_id = ? AND status = 'active' AND valid_to IS NULL
			  AND memory_layer IN ('observation', 'opinion')
			ORDER BY confidence DESC, updated_at DESC
		`).all(ownerId);
	} catch { return []; /* 老库没有 memory_layer 列 */ }
	const lines = [];
	let chars = 0;
	const cap = Math.max(1, Math.floor(Number(maxChars) || 400));
	for (const r of rows) {
		const tag = r.memory_layer === 'opinion' ? '看法' : '观察';
		const line = `[${tag}] ${String(r.content ?? '').trim()}`;
		if (line === `[${tag}] `) continue;
		if (chars + (lines.length > 0 ? 1 : 0) + line.length > cap) break;
		lines.push(line);
		chars += (lines.length > 1 ? 1 : 0) + line.length;
	}
	return lines;
}
