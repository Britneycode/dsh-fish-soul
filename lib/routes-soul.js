/**
 * routes-soul.js —— v0.6 的路由（routes.js 转进来）：
 *  - 记忆纠正：改一条（旧的标 superseded、留着能恢复）、手动加一条、恢复被 Dream 判过时 / 改掉的、立刻整理一次；
 *  - 人物：画像（关系 / 称呼 / 印象 / 各平台身份 / 统计），主人可改关系阶段和印象（改了就锁住，Dream 不再动）；
 *  - 动态："为什么回 / 为什么没回 / 想起了什么"、Dream 的改动记录、暂停中的聊天；暂停 / 恢复某个聊天；
 *  - 备份：状态、立刻备份、自动备份开关；导出全部记忆（JSON，能原样导回）；
 *  - 聊天记录导入：预览 → 开始 → 进度 → 取消。
 */
import { getProfile, setProfile, getKv, setKv } from './db.js';
import { checkDataDir, removeArchived } from './data-dir.js';
import { resolve } from 'node:path';
import { tokenizeForBm25 } from './segment.js';
import { platformOf } from './gateway.js';
import { CHANNEL_ID_RE } from './gateway-util.js';
import { describeEntry } from './diag-log.js';
import { STAGES, PROFILE_FIELDS, stageBase, effectiveAffinity, getMood, mergeProfileFields, digestConfig } from './soul-memory.js';

import { bulkMemory } from './memory-bulk.js';
import { getEntityDossier } from './memory-graph.js';
import { syncMemoryFtsRow } from './memory-fts.js';
import { dateCompact, isCalendarDate } from './time-util.js';

const parseAliases = (raw) => {
	try {
		const arr = JSON.parse(raw || '[]');
		return Array.isArray(arr) ? arr.map(String) : [];
	} catch { return []; /* 损坏的别名 JSON 回落空数组 */ }
};

const KINDS = ['fact', 'event', 'feeling', 'episode'];
const IMPORT_BODY_MAX = 40 * 1024 * 1024;

const ownerToCanonical = (ownerId) => String(ownerId ?? '').replace(/^user:/, '');

function memoryView(m) {
	return {
		id: m.id, ownerId: m.owner_id, channel: m.channel, channelId: m.channel_id, kind: m.kind, content: m.content,
		importance: m.importance, importanceLocked: m.importance_locked === 1, importanceAutoRecalled: m.importance_auto_recalled === 1, emotion: m.emotion, createdAt: m.created_at, sortDate: m.sort_date ?? null, expiresAt: m.expires_at ?? null, updatedAt: m.updated_at, status: m.status,
		expired: m.status === 'archived' && m.expires_at != null && m.valid_to >= m.expires_at,
		supersededBy: m.superseded_by ?? null, evidence: m.evidence ?? '', source: sourceLabel(m.source_session, m.channel),
		// 失效的两种语义。老库这一列是 NULL（升级前写的行），按 status 兜底：
		// outdated / superseded 都当 superseded —— 那时候还没区分，不替它猜；
		// 只有明确写了 corrected 的才当「从来没真过」。
		invalidKind: m.invalid_kind ?? (m.status === 'outdated' || m.status === 'superseded' ? 'superseded' : null),
		visibility: m.visibility ?? 'normal', about: m.about ?? null
	};
}

/**
 * source_session → 给人看的出处。
 *
 * `source_session` 为空的不只有「没回的消息」：刷视频写记忆（`browse.js` / `douyin-browse.js`）
 * 也是空的，以前一律标成「没回的消息」，她自己刷到的视频被标成"一条没回的消息"，
 * 界面上（连她自己看到这段时）都会误读。空的时候按 channel 分：#78 里就是这么被带偏的。
 * @param {string} src memory.source_session
 * @param {string} [channel] memory.channel（bili / douyin 是刷视频，*-private 是私信）
 */
export function sourceLabel(src, channel = '') {
	const s = String(src ?? '');
	if (s === 'import') return '导入（记忆文件）';
	if (s === 'history-import') return '导入（聊天记录）';
	if (s === 'manual') return '主人手动加的';
	if (s === 'weekly') return '周记';
	if (s === '') {
		const ch = String(channel ?? '');
		if (ch === 'bili') return '自己刷B站时记的';
		if (ch === 'douyin') return '自己刷抖音时记的';
		// 日记这类她自己写的：也不是「没回的消息」
		if (ch === 'self') return '她自己记的';
		return '没回的消息';
	}
	return '聊天里记的';
}

/**
 * @returns {Promise<boolean>} 处理了就返回 true
 */
export async function handleSoulRoute({ method, path, url, req, res, send, readBody, sameOrigin, deps }) {
	const { db, clock, worker, life, gateway, backup, historyImporter, getConfig, saveConfig, journal, digester, weekly, storage, chatArchive, diag, debugRecall, rerankClient, rerankCfg } = deps;
	const post = method === 'POST';
	const body = async () => {
		const raw = await readBody(req, null, IMPORT_BODY_MAX);
		if (raw.length > IMPORT_BODY_MAX) throw new Error('文件太大（上限 40 MB），拆开再导');
		return JSON.parse(raw || '{}');
	};
	const guard = () => { if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return false; } return true; };

	// 鱼自己的记忆没有 person 行，单独读取旧档，不伪造人物或关系。
	if (path === '/inspector/self-outdated' && method === 'GET') {
		const offset = Math.min(1000000, Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0)));
		const where = "character_id = 'feiyu' AND owner_id = 'self' AND status IN ('outdated', 'superseded', 'archived')";
		const total = db.prepare(`SELECT COUNT(*) AS n FROM memory WHERE ${where}`).get().n;
		const items = db.prepare(`SELECT * FROM memory WHERE ${where} ORDER BY updated_at DESC, id DESC LIMIT 30 OFFSET ?`).all(offset).map(memoryView);
		send(200, { ok: true, total, items }); return true;
	}

	// ── 4 路召回调试器（含时间窗 / 实体 / 历史 / Rerank 状态） ──
	if (path === '/inspector/recall-debug' && post) {
		if (!guard()) return true;
		if (typeof debugRecall !== 'function') { send(200, { ok: false, error: '检索调试未启动' }); return true; }
		let b;
		try { b = await body(); }
		catch { send(400, { ok: false, error: '请求体 JSON 无效' }); return true; }
		if (!b || typeof b !== 'object' || Array.isArray(b)) { send(400, { ok: false, error: '请求体必须是 JSON 对象' }); return true; }
		const ownerId = String(b.ownerId ?? '');
		const text = String(b.text ?? '').trim();
		if (!/^user:./.test(ownerId) || text === '') { send(200, { ok: false, error: '选一个人、写一句话' }); return true; }
		const timeRange = b.timeRange && typeof b.timeRange === 'object'
			? b.timeRange
			: (typeof b.timeRange === 'string' && b.timeRange.trim() !== '' ? b.timeRange.trim() : null);
		const entity = typeof b.entity === 'string' && b.entity.trim() !== '' ? b.entity.trim() : null;
		const effRerankCfg = rerankCfg !== undefined
			? (typeof rerankCfg === 'function' ? rerankCfg() : rerankCfg)
			: (getConfig?.()?.rerank ?? undefined);
		let res;
		try {
			res = await debugRecall({
				ownerId,
				text,
				inGroup: b.inGroup === true,
				channelId: typeof b.channelId === 'string' && b.channelId !== '' ? b.channelId : undefined,
				includeHistory: b.includeHistory === true,
				timeRange,
				entity,
				...(typeof b.allowDiary === 'boolean' ? { allowDiary: b.allowDiary } : {}),
				...(rerankClient ? { rerankClient } : {}),
				...(effRerankCfg ? { rerankCfg: effRerankCfg } : {})
			});
		} catch {
			send(500, { ok: false, error: '检索调试失败' });
			return true;
		}
		send(200, { ok: true, ...res });
		return true;
	}

	// ── 实体与心智档案（只读） ──
	if (path === '/inspector/dossier' && method === 'GET') {
		const name = String(url.searchParams.get('name') ?? '').trim();
		const ownerId = String(url.searchParams.get('ownerId') ?? '').trim();
		const rawHist = url.searchParams.get('includeHistory');
		const includeHistory = rawHist !== '0' && rawHist !== 'false';
		let entities = [];
		try {
			entities = db.prepare(`
				SELECT id, canonical_name, entity_type, aliases_json, mention_count
				FROM entity
				WHERE character_id = 'feiyu'
				ORDER BY mention_count DESC, updated_at DESC
				LIMIT 30
			`).all().map((e) => ({
				id: Number(e.id),
				canonical_name: String(e.canonical_name ?? ''),
				entity_type: String(e.entity_type ?? 'topic'),
				aliases: parseAliases(e.aliases_json),
				mention_count: Number(e.mention_count ?? 1)
			}));
		} catch { entities = []; /* 老库无 entity 表 */ }
		let observations = [];
		let ownerEntities = [];
		let allowedMemoryIds = null;
		const now = clock.now();
		if (ownerId !== '') {
			const stSql = includeHistory
				? "(status = 'active' AND valid_to IS NULL) OR (status = 'superseded' AND COALESCE(invalid_kind, 'superseded') != 'corrected') OR (status = 'outdated' AND COALESCE(invalid_kind, 'superseded') = 'superseded')"
				: "(status = 'active' AND valid_to IS NULL)";
			const stAliasSql = stSql.replace(/\b(status|valid_to|invalid_kind)\b/g, 'm.$1');
			try {
				const allowedRows = db.prepare(
					`SELECT id FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND (${stSql}) AND (expires_at IS NULL OR expires_at > ?)`
				).all(ownerId, now);
				allowedMemoryIds = new Set(allowedRows.map((r) => Number(r.id)));
			} catch { allowedMemoryIds = new Set(); /* 老库缺列时宁可返回空，不跨用户泄露 */ }
			try {
				observations = db.prepare(`
					SELECT id, content, memory_layer, confidence, created_at, updated_at, event_at, valid_from
					FROM memory
					WHERE character_id = 'feiyu' AND owner_id = ? AND status = 'active' AND valid_to IS NULL
					  AND memory_layer IN ('observation', 'opinion')
					ORDER BY confidence DESC, updated_at DESC
					LIMIT 30
				`).all(ownerId).map((m) => ({
					id: Number(m.id),
					content: String(m.content ?? ''),
					memoryLayer: String(m.memory_layer ?? ''),
					confidence: Number(m.confidence ?? 1),
					createdAt: m.created_at,
					updatedAt: m.updated_at,
					eventAt: m.event_at ?? null,
					validFrom: m.valid_from ?? null
				}));
			} catch { observations = []; /* 老库无 memory_layer 列 */ }
			try {
				ownerEntities = db.prepare(`
					SELECT DISTINCT e.id, e.canonical_name, e.entity_type, e.aliases_json, e.mention_count, e.updated_at
					FROM memory_entity me
					JOIN memory m ON m.id = me.memory_id
					JOIN entity e ON e.id = me.entity_id
					WHERE m.character_id = 'feiyu' AND m.owner_id = ? AND (${stAliasSql})
					ORDER BY e.mention_count DESC, e.updated_at DESC
					LIMIT 20
				`).all(ownerId).map((e) => ({
					id: Number(e.id),
					canonical_name: String(e.canonical_name ?? ''),
					entity_type: String(e.entity_type ?? 'topic'),
					aliases: parseAliases(e.aliases_json),
					mention_count: Number(e.mention_count ?? 1)
				}));
			} catch { ownerEntities = []; /* 老库无 entity 图表 */ }
		}
		let dossier = null;
		if (name !== '') {
			try { dossier = getEntityDossier(db, { nameOrAlias: name, allowedMemoryIds, includeHistory, nowMs: now }); }
			catch { dossier = null; /* 老库无实体图表 */ }
		}
		send(200, { ok: true, name, ownerId, includeHistory, dossier, observations, ownerEntities, entities: ownerId !== '' ? ownerEntities : entities });
		return true;
	}

	// ── 人物画像 ──
	if (path === '/inspector/person' && method === 'GET') {
		const ownerId = String(url.searchParams.get('ownerId') ?? '');
		const p = db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(ownerToCanonical(ownerId));
		if (!p) { send(200, { ok: false, error: '没有这个人' }); return true; }
		const counts = Object.fromEntries(db.prepare(`
			SELECT kind, COUNT(*) AS n FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND status = 'active' AND valid_to IS NULL GROUP BY kind
		`).all(ownerId).map((r) => [r.kind, r.n]));
		const outdated = db.prepare(`
			SELECT * FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND status IN ('outdated', 'superseded', 'archived')
			ORDER BY updated_at DESC LIMIT 30
		`).all(ownerId).map(memoryView);
		const pendings = db.prepare("SELECT id, due_at, reason FROM pending WHERE owner_id = ? AND status = 'pending' ORDER BY due_at LIMIT 20").all(ownerId)
			.map((x) => ({ id: x.id, dueAt: x.due_at, reason: x.reason }));
		const episodes = db.prepare(`
			SELECT id, content, channel_id, created_at FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND kind = 'episode' AND status = 'active'
			ORDER BY created_at DESC LIMIT 5
		`).all(ownerId).map((x) => ({ id: x.id, content: x.content, channelId: x.channel_id, at: x.created_at }));
		const now = clock.now();
		const prof = getProfile(db, ownerId);
		send(200, {
			ok: true,
			person: {
				ownerId, canonicalId: p.canonical_id, displayName: p.display_name, relationStage: p.relation_stage,
				qqUin: p.qq_uin ?? null, biliUid: p.bili_uid ?? null, douyinName: p.douyin_uid ?? null,
				interactionCount: p.interaction_count, firstSeenAt: p.first_seen_at, lastSeenAt: p.last_seen_at,
				affinity: effectiveAffinity(p, now), stageLocked: Number(p.stage_locked ?? 0) === 1 || p.canonical_id === 'master',
				// #403：手动改过的名字锁住，平台昵称不再覆盖它（面板据此显示「改回自动」）
				nameLocked: Number(p.display_name_manual ?? 0) === 1
			},
			profile: prof, profileFields: prof?.fields ?? {}, lockedFields: prof?.lockedFields ?? [],
			fieldDefs: PROFILE_FIELDS.map(([id, label]) => ({ id, label })),
			mood: getMood(db, ownerId, now), episodes, counts, outdated, pendings
		});
		return true;
	}
	if (path === '/inspector/person' && post) {
		if (!guard()) return true;
		const b = await body();
		const ownerId = String(b.ownerId ?? '');
		const cid = ownerToCanonical(ownerId);
		const p = db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(cid);
		if (!p) { send(200, { ok: false, error: '没有这个人' }); return true; }
		// #403：手动改的名字要锁住 —— 平台昵称（QQ / B站 / 抖音）不再把它盖掉。
		// 「改回自动」（displayNameManual=false）是单独的请求，不和改名同时来；
		// 真同时来了以「改名」为准（明确给了名字就是想手动定）。
		const renaming = typeof b.displayName === 'string' && b.displayName.trim() !== '';
		if (renaming) db.prepare('UPDATE person SET display_name = ?, display_name_manual = 1 WHERE canonical_id = ?').run(b.displayName.trim().slice(0, 40), cid);
		else if (b.displayNameManual === false) db.prepare('UPDATE person SET display_name_manual = 0 WHERE canonical_id = ?').run(cid);
		if (b.relationStage !== undefined) {
			if (!STAGES.includes(b.relationStage)) { send(200, { ok: false, error: '关系阶段不对' }); return true; }
			// 主人手动定的阶段：锁住，之后好感只涨跌、不自动升降
			if (b.relationStage !== p.relation_stage) db.prepare('UPDATE person SET relation_stage = ?, stage_locked = 1, affinity = ?, affinity_at = ? WHERE canonical_id = ?').run(b.relationStage, stageBase(b.relationStage), clock.now(), cid);
			else db.prepare('UPDATE person SET stage_locked = 1 WHERE canonical_id = ?').run(cid);
		}
		if (b.stageLocked === false) db.prepare('UPDATE person SET stage_locked = 0 WHERE canonical_id = ?').run(cid);
		if (b.profileFields && typeof b.profileFields === 'object') {
			const prof = mergeProfileFields(db, ownerId, b.profileFields, 'user');
			const p2 = db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(cid);
			send(200, { ok: true, profile: prof, profileFields: prof?.fields ?? {}, lockedFields: prof?.lockedFields ?? [], stageLocked: Number(p2.stage_locked ?? 0) === 1 });
			return true;
		}
		if (typeof b.profile === 'string') setProfile(db, ownerId, { text: b.profile, by: 'user', locked: b.profileLocked !== false, updatedAt: Date.now() });
		else if (b.profileLocked === false) {
			const cur = getProfile(db, ownerId);
			if (cur) setProfile(db, ownerId, { ...cur, locked: false });
		}
		const p2 = db.prepare('SELECT stage_locked FROM person WHERE canonical_id = ?').get(cid);
		send(200, { ok: true, profile: getProfile(db, ownerId), stageLocked: Number(p2?.stage_locked ?? 0) === 1 });
		return true;
	}
	// 立刻整理一次（生成 / 刷新印象）
	if (path === '/inspector/dream' && post) {
		if (!guard()) return true;
		const b = await body();
		const ownerId = String(b.ownerId ?? '');
		if (!db.prepare('SELECT 1 FROM person WHERE canonical_id = ?').get(ownerToCanonical(ownerId))) { send(200, { ok: false, error: '没有这个人' }); return true; }
		if (life?.isDreamRunning) { send(200, { ok: false, error: '正在整理别人，稍等' }); return true; }
		await life.runDream(ownerId);
		send(200, { ok: true, profile: getProfile(db, ownerId) });
		return true;
	}

	// ── 契约 34–35：聊完自动记（状态 / 设置 / 现在整理）──
	// 「整理时对照聊天原文」的配置（回显和保存两侧都要有 —— 少一边就是
	// 「写进去了但读不出来」，上次「允许发表情」就是这个形态）
	const transcriptCfg = (m) => ({
		transcriptReview: m.transcriptReview === true,
		transcriptMaxLines: Math.min(200, Math.max(1, Math.floor(Number(m.transcriptMaxLines) || 40))),
		transcriptMasterOnly: m.transcriptMasterOnly === true,
	});
/**
 * #456：确认过的那条告警不再展示。
 *
 * `ackedAt` 是「用户确认到哪一条记录」的时间戳：只有时间上不晚于它的记录算已确认，
 * 所以之后新发生的失败会重新提醒；`digest.dropped` 本身不动（诊断记录要留着）。
 */
const visibleDropped = (logs, ackedAt) => {
	const list = Array.isArray(logs) ? logs : [];
	const latest = list[0] ?? null;
	if (latest === null) return null;
	const at = Number(latest.at);
	if (!Number.isFinite(at)) return latest; // 没时间戳的旧记录无从比较，照常展示
	return at <= Number(ackedAt) ? null : latest;
};

	const memState = () => {
		const m = getConfig().memory ?? {};
		const c = digestConfig({ enabled: m.autoExtract, idleMinutes: m.idleMinutes, maxLines: m.maxLines });
		return {
			ok: true, autoExtract: c.enabled, idleMinutes: c.idleMinutes, maxLines: c.maxLines,
			...transcriptCfg(m), // 让设置页读得到；也让人从接口能看出这个开关的样子
			pending: journal?.pendingCount() ?? 0, running: digester?.running === true,
			last: digester?.last ?? getKv(db, 'digest.last', null),
			// #239：最近一次「连续失败被丢弃」的记录 —— 没有这个，用户只看到没记住、查不到原因
			// #456：确认过的那条不再展示，但记录本身留着（运行日志仍查得到）。
			dropped: visibleDropped(getKv(db, 'digest.dropped', []), getKv(db, 'digest.dropped.acked', 0)),
		};
	};
	if (path === '/memory/state' && method === 'GET') { send(200, memState()); return true; }
	// #456：告警没有任何办法关掉（面板只有「查看运行日志」，接口也没有确认入口）。
	// 只记「确认到哪一条」，不删 digest.dropped —— 诊断记录要留着；之后新发生的失败照常提醒。
	if (path === '/memory/dropped/ack' && post) {
		if (!guard()) return true;
		const latest = (getKv(db, 'digest.dropped', []) ?? [])[0] ?? null;
		const at = Number(latest?.at);
		if (latest === null || !Number.isFinite(at)) { send(200, memState()); return true; }
		setKv(db, 'digest.dropped.acked', at);
		send(200, memState());
		return true;
	}
	if (path === '/memory/config' && post) {
		if (!guard()) return true;
		const b = await body();
		const s = {};
		if (b.autoExtract !== undefined) s.autoExtract = b.autoExtract === true;
		if (b.idleMinutes !== undefined && Number.isFinite(Number(b.idleMinutes))) s.idleMinutes = Math.min(240, Math.max(1, Math.floor(Number(b.idleMinutes))));
		if (b.maxLines !== undefined && Number.isFinite(Number(b.maxLines))) s.maxLines = Math.min(80, Math.max(10, Math.floor(Number(b.maxLines))));
		if (b.transcriptReview !== undefined) s.transcriptReview = b.transcriptReview === true;
		if (b.transcriptMaxLines !== undefined && Number.isFinite(Number(b.transcriptMaxLines))) s.transcriptMaxLines = Math.min(200, Math.max(1, Math.floor(Number(b.transcriptMaxLines))));
		if (b.transcriptMasterOnly !== undefined) s.transcriptMasterOnly = b.transcriptMasterOnly === true;
		saveConfig({ memory: s });
		send(200, memState());
		return true;
	}
	if (path === '/memory/digest-now' && post) {
		if (!guard()) return true;
		if (!digester) { send(200, { ok: false, error: '整理没启动' }); return true; }
		if (digester.running) { send(200, { ok: false, error: '正在整理，稍等' }); return true; }
		const ids = [...(journal?.chats?.keys() ?? [])];
		let added = 0; let chats = 0;
		for (const id of ids) {
			const r = await digester.digest(id);
			if (r) { chats += 1; added += (r.added ?? 0) + (r.self ?? 0); }
		}
		send(200, { ...memState(), chats, added });
		return true;
	}

	if (path === '/memory/weekly/state' && method === 'GET') { send(200, weekly?.state() ?? { ok: false, error: '周记未启动' }); return true; }
	if (path === '/memory/weekly/config' && post) {
		if (!guard()) return true;
		const b = await body();
		if (typeof b.enabled !== 'boolean') { send(200, {ok:false, error:'参数不对'}); return true; }
		saveConfig({ memory: { weeklyAuto: b.enabled } });
		send(200, weekly?.state() ?? {ok:false,error:'周记未启动'}); return true;
	}
	if (path === '/memory/weekly/run' && post) {
		if (!guard()) return true;
		send(200, weekly ? await weekly.runOne() : {ok:false,error:'周记未启动'}); return true;
	}
	if (path === '/memory/weekly/sources' && method === 'GET') {
		const id = Number(url.searchParams.get('summaryId'));
		if (!Number.isSafeInteger(id) || !db.prepare("SELECT id FROM memory WHERE id=? AND kind='weekly'").get(id)) { send(200,{ok:false,error:'没有找到周记'}); return true; }
		const sources=db.prepare("SELECT m.id,m.content,m.status,m.visibility FROM weekly_source w JOIN memory m ON m.id=w.source_id WHERE w.summary_id=? ORDER BY m.created_at,m.id").all(id);
		send(200, {ok:true,sources}); return true;
	}

	// 全量数据库存档与容量管理；不清理在线记忆。
	if (path === '/storage/state' && method === 'GET') { send(200,storage?.state() ?? {ok:false,error:'存档未启动'}); return true; }
	if (path === '/storage/config' && post) {
		if (!guard()) return true; const b=await body(); const patch={};
		if (b.auto !== undefined) { if(typeof b.auto!=='boolean'){send(200,{ok:false,error:'参数不对'});return true;} patch.auto=b.auto; }
		if (b.keep !== undefined) { const n=Number(b.keep); if(!Number.isFinite(n)||n<0||n>200||!Number.isInteger(n)){send(200,{ok:false,error:'存档份数须在 0–200（0 = 不限）'});return true;} patch.keep=n; }
		for(const k of ['warnMB','freeMB']) if(b[k]!==undefined) { const n=Number(b[k]);if(!Number.isFinite(n)||n<50||n>1048576){send(200,{ok:false,error:'阈值须在 50–1048576 MB'});return true;}patch[k]=Math.floor(n); }
		saveConfig({storage:patch});send(200,storage?.state() ?? {ok:false,error:'存档未启动'});return true;
	}
	// 删掉搬家留下的旧目录（只认记录里登记过的那几个，不接受任意路径）
	if(path === '/storage/archived/delete' && post) {
		if (!guard()) return true; const b=await body();
		const r = await removeArchived(db, String(b.dir ?? ''));
		send(200, r.ok ? (storage?.state() ?? { ok: true }) : { ok: false, error: r.error });
		return true;
	}
	// 换数据目录：只写配置，真正的搬家在下次启动时做（运行中的库文件和浏览器 profile 搬不动）
	if(path === '/storage/datadir' && post) {
		if (!guard()) return true; const b=await body();
		const current = storage?.state?.().dataDir ?? '';
		const bad = checkDataDir(b.dir, current);
		if (bad !== '') { send(200,{ok:false,error:bad}); return true; }
		const value = String(b.dir ?? '').trim();
		saveConfig({ dataDir: value === '' ? '' : resolve(value) });
		send(200,{ok:true, dataDir: value === '' ? '' : resolve(value), restart: true});
		return true;
	}
	if(path === '/storage/snapshot' && post) { if(!guard())return true;send(200,storage?await storage.snapshot({force:true}):{ok:false,error:'存档未启动'});return true; }
	if(path === '/storage/restore' && post) {if(!guard())return true;const b=await body();send(200,storage&&backup?await storage.stageRestore(String(b.file??''),backup):{ok:false,error:'存档未启动'});return true;}
	if(path === '/storage/delete' && post) {if(!guard())return true;const b=await body();send(200,storage?.remove(String(b.file??''))??{ok:false,error:'存档未启动'});return true;}
	if(path === '/storage/search' && method === 'GET') {
		const query=String(url.searchParams.get('q')??'').trim().slice(0,100), before=Math.max(1,Number(url.searchParams.get('before'))||Number.MAX_SAFE_INTEGER);
		const items=db.prepare("SELECT id,owner_id AS ownerId,kind,status,visibility,content,created_at AS createdAt FROM memory WHERE character_id='feiyu' AND id<? AND (?='' OR instr(content,?)>0) ORDER BY id DESC LIMIT 100").all(before,query,query);
		send(200,{ok:true,items,next:items.length===100?items[items.length-1].id:null});return true;
	}
	// 仅保存已明确选择的会话文本，不声称包含平台的所有历史消息。
	if(path === '/chat-archive/state' && method === 'GET') {send(200,chatArchive?.state()??{ok:false,error:'聊天存档未启动'});return true;}
	if(path === '/chat-archive/list' && method === 'GET') {send(200,chatArchive?.list(String(url.searchParams.get('channel')??''),Math.max(1,Number(url.searchParams.get('before'))||Number.MAX_SAFE_INTEGER))??{ok:false,error:'聊天存档未启动'});return true;}
	if(path === '/chat-archive/delete' && post) {if(!guard())return true;const b=await body();send(200,chatArchive?.remove(String(b.channel??''))??{ok:false,error:'聊天存档未启动'});return true;}
	if(path === '/chat-archive/config' && post) {
		if(!guard())return true;const b=await body();
		if(typeof b.enabled!=='boolean'||!Array.isArray(b.channels)||b.channels.length>30||!Number.isInteger(b.days)||b.days<1||b.days>3650) {send(200,{ok:false,error:'存档设置不正确'});return true;}
		const channels=[...new Set(b.channels.map(x=>typeof x==='string'?x.trim():'').filter(x=>x!==''))];
		// 注意：channels 允许留空（= 所有会话都记）。只有**填了才有格式要求**。
		if(channels.some(x=>x.length>160||!/^(private|group|bili|douyin|douyin-group|ext):\S(?:[^\r\n]*\S)?$/.test(x))) {send(200,{ok:false,error:'请填写有效的会话 ID（留空 = 记所有会话）'});return true;}
		saveConfig({chatArchive:{enabled:b.enabled,channels,days:b.days}});chatArchive?.prune();send(200,chatArchive?.state()??{ok:false,error:'聊天存档未启动'});return true;
	}

	// ── 记忆纠正 ──
	// 手动锁定可阻止自动升重要度，解锁不改变当前数值。
	if (path === '/inspector/importance-lock' && post) {
		if (!guard()) return true;
		const b = await body();
		const id = Number(b.id);
		if (!Number.isSafeInteger(id) || typeof b.locked !== 'boolean') { send(200, { ok: false, error: '参数不对' }); return true; }
		const r = db.prepare("UPDATE memory SET importance_locked = ? WHERE id = ? AND character_id = 'feiyu' AND status = 'active' AND valid_to IS NULL").run(b.locked ? 1 : 0, id);
		send(200, r.changes ? { ok: true } : { ok: false, error: '没有找到记忆' }); return true;
	}
	if (path === '/inspector/memory-edit' && post) {
		if (!guard()) return true;
		const b = await body();
		const id = Number(b.id);
		const now = clock.now();
		const m = db.prepare("SELECT * FROM memory WHERE id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)").get(id, now);
		if (!m) { send(200, { ok: false, error: `没有找到记忆 #${b.id}` }); return true; }
		if (m.kind === 'weekly') { send(200, {ok:false,error:'周记由原记忆生成，不能直接编辑'}); return true; }
		const content = typeof b.content === 'string' ? b.content.trim().slice(0, 500) : m.content;
		if (content === '') { send(200, { ok: false, error: '内容不能为空（要删就点删除）' }); return true; }
		const kind = KINDS.includes(b.kind) ? b.kind : m.kind;
		const importance = b.importance === undefined ? m.importance : Math.min(5, Math.max(1, Math.round(Number(b.importance)) || 1));
		const sortDate = b.sortDate === undefined ? m.sort_date : b.sortDate;
		if (sortDate !== null && !isCalendarDate(sortDate)) { send(200, { ok: false, error: '日期无效' }); return true; }
		if (content === m.content) {
			db.prepare('UPDATE memory SET kind = ?, importance = ?, importance_locked = CASE WHEN ? THEN 1 ELSE importance_locked END, importance_auto_recalled = CASE WHEN ? THEN 0 ELSE importance_auto_recalled END, sort_date = ?, updated_at = ? WHERE id = ?').run(kind, importance, b.importance !== undefined ? 1 : 0, b.importance !== undefined ? 1 : 0, sortDate, now, id);
			send(200, { ok: true, id });
			return true;
		}
		// 内容改了：新写一条（保留 v2 元数据列），旧的标 superseded（留着出处，能恢复）
		let newId = 0;
		const newKw = tokenizeForBm25(content);
		const hasV2 = Object.hasOwn(m, 'memory_layer');
		db.exec('BEGIN');
		try {
			const r = hasV2
				? db.prepare(`
					INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
					                    source_session, created_at, updated_at, status, evidence, visibility, about, importance_locked, sort_date, expires_at,
					                    memory_layer, confidence, event_at, valid_from, source_chat_ids)
					VALUES ('feiyu', ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				`).run(m.owner_id, m.channel, m.channel_id, kind, content, newKw, importance, m.emotion, m.created_at, now,
					`主人在设置页改过（原来是：${m.content.slice(0, 120)}）`, m.visibility ?? 'normal', m.about ?? null, b.importance !== undefined ? 1 : Number(m.importance_locked ?? 0), sortDate, m.expires_at ?? null,
					m.memory_layer ?? '', m.confidence ?? 1, m.event_at ?? null, m.valid_from ?? null, m.source_chat_ids ?? '[]')
				: db.prepare(`
					INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
					                    source_session, created_at, updated_at, status, evidence, visibility, about, importance_locked, sort_date, expires_at)
					VALUES ('feiyu', ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, 'active', ?, ?, ?, ?, ?, ?)
				`).run(m.owner_id, m.channel, m.channel_id, kind, content, newKw, importance, m.emotion, m.created_at, now,
					`主人在设置页改过（原来是：${m.content.slice(0, 120)}）`, m.visibility ?? 'normal', m.about ?? null, b.importance !== undefined ? 1 : Number(m.importance_locked ?? 0), sortDate, m.expires_at ?? null);
			newId = Number(r.lastInsertRowid);
			db.prepare("UPDATE memory SET status = 'superseded', valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ?").run(now, newId, now, id);
			db.prepare('DELETE FROM vec WHERE memory_id = ?').run(id);
			try { syncMemoryFtsRow(db, newId, newKw, { alreadyTokenized: true }); } catch { /* 最小 mock 库可能没有 memory_fts */ }
			db.exec('COMMIT');
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}
		worker.enqueueRealtime(newId, content);
		send(200, { ok: true, id: newId, replaced: id });
		return true;
	}
	if (path === '/inspector/memory-add' && post) {
		if (!guard()) return true;
		const b = await body();
		const ownerId = String(b.ownerId ?? '');
		const content = String(b.content ?? '').trim().slice(0, 500);
		if (content === '') { send(200, { ok: false, error: '内容为空' }); return true; }
		if (ownerId !== 'self' && !db.prepare('SELECT 1 FROM person WHERE canonical_id = ?').get(ownerToCanonical(ownerId))) { send(200, { ok: false, error: '先选一个人' }); return true; }
		const p = db.prepare('SELECT qq_uin FROM person WHERE canonical_id = ?').get(ownerToCanonical(ownerId));
		const now = clock.now();
		const addKw = tokenizeForBm25(content);
		const r = db.prepare(`
			INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
			                    source_session, created_at, updated_at, status, evidence, importance_locked)
			VALUES ('feiyu', ?, 'manual', ?, ?, ?, ?, ?, 0, 'manual', ?, ?, 'active', '主人在设置页加的', ?)
		`).run(ownerId, p?.qq_uin ? `private:${p.qq_uin}` : '', KINDS.includes(b.kind) ? b.kind : 'fact', content, addKw,
			Math.min(5, Math.max(1, Math.round(Number(b.importance ?? 3)) || 3)), now, now, b.importance !== undefined ? 1 : 0);
		const addedId = Number(r.lastInsertRowid);
		try { syncMemoryFtsRow(db, addedId, addKw, { alreadyTokenized: true }); } catch { /* 最小 mock 库可能没有 memory_fts */ }
		worker.enqueueRealtime(addedId, content);
		send(200, { ok: true, id: addedId });
		return true;
	}
	// 批量：{ ids[] | filter{ownerId,q,source,visibility,kind,from,to}, action, value, dryRun }
	if (path === '/inspector/bulk' && post) {
		if (!guard()) return true;
		const b = await body();
		send(200, bulkMemory({ db, clock, worker, ids: Array.isArray(b.ids) ? b.ids : undefined, filter: Array.isArray(b.ids) ? undefined : b.filter, action: String(b.action ?? ''), value: b.value, dryRun: b.dryRun === true }));
		return true;
	}
	if (path === '/inspector/memory-restore' && post) {
		if (!guard()) return true;
		const b = await body();
		const id = Number(b.id);
		const m = db.prepare("SELECT * FROM memory WHERE id = ? AND status IN ('outdated', 'superseded', 'archived')").get(id);
		if (!m) { send(200, { ok: false, error: `#${b.id} 不用恢复` }); return true; }
		if (m.kind === 'weekly') { send(200,{ok:false,error:'失效周记不能恢复，请查看原记忆'}); return true; }
		const now = clock.now();
		db.prepare("UPDATE memory SET status = 'active', valid_to = NULL, superseded_by = NULL, invalid_kind = NULL, expires_at = CASE WHEN expires_at <= ? THEN NULL ELSE expires_at END, updated_at = ? WHERE id = ?").run(now, now, id);
		try { syncMemoryFtsRow(db, id, m.keywords ? String(m.keywords) : String(m.content), { alreadyTokenized: Boolean(m.keywords) }); } catch { /* 最小 mock 库可能没有 memory_fts */ }
		worker.enqueueRealtime(id, m.content);
		send(200, { ok: true, id });
		return true;
	}

	// ── 动态 / 暂停 ──
	// ── 运行日志（系统页）──
	// 排查用的装置层面事件：启动卡在哪、人格段挂不上、会话恢复失败、上下文长度。
	// 和 /activity（对话层面的动态）分开：一事实一出处，别混在一起。
	if (path === '/diag-log' && method === 'GET') {
		send(200, { ok: true, entries: (diag?.list?.(200) ?? []).map((e) => ({ ...e, summary: describeEntry(e) })) });
		return true;
	}
	if (path === '/diag-log/clear' && post) {
		if (!guard()) return true;
		diag?.clear?.();
		send(200, { ok: true });
		return true;
	}
	if (path === '/activity' && method === 'GET') {
		const paused = gateway?.pausedMap() ?? {};
		send(200, {
			ok: true,
			decisions: (gateway?.decisions ?? []).slice(0, 150),
			dreamLog: (getKv(db, 'dream.log', []) ?? []).slice(0, 20),
			paused: Object.entries(paused).map(([channelId, until]) => ({ channelId, until, title: gateway?.titleOf(channelId) ?? channelId }))
		});
		return true;
	}
	if (path === '/sessions/pause' && post) {
		if (!guard()) return true;
		const b = await body();
		const channelId = String(b.channelId ?? '');
		if (!CHANNEL_ID_RE.test(channelId)) { send(200, { ok: false, error: '聊天 id 不对' }); return true; }
		const until = gateway?.setPaused(channelId, Number(b.minutes ?? -1)) ?? null;
		gateway?.note(until === null ? 'resumed' : 'paused', { channelId, reason: until === null ? '设置页恢复' : '设置页暂停' });
		send(200, { ok: true, channelId, until, platform: platformOf(channelId) });
		return true;
	}

	// ── 备份 / 导出 ──
	if (path === '/backup/state' && method === 'GET') {
		send(200, { ok: true, ...(backup?.state() ?? {}) });
		return true;
	}
	if (path === '/backup/now' && post) {
		if (!guard()) return true;
		const r = backup.backupNow();
		send(200, { ok: true, ...r });
		return true;
	}
	if (path === '/backup/restore' && post) {
		if (!guard()) return true;
		const b = await body();
		const pending = backup.stageRestore(String(b.file ?? ''));
		send(200, { ok: true, pending, ...(backup?.state() ?? {}) });
		return true;
	}
	if (path === '/backup/restore-cancel' && post) {
		if (!guard()) return true;
		backup.cancelRestore();
		send(200, { ok: true, ...(backup?.state() ?? {}) });
		return true;
	}
	if (path === '/backup/config' && post) {
		if (!guard()) return true;
		const b = await body();
		const cur = getConfig().backup ?? {};
		saveConfig({ backup: { auto: b.auto === undefined ? cur.auto !== false : b.auto === true, keep: Math.min(60, Math.max(1, Math.floor(Number(b.keep ?? cur.keep ?? 7)) || 7)) } });
		send(200, { ok: true, ...(backup?.state() ?? {}) });
		return true;
	}
	if (path === '/export/memories' && method === 'GET') {
		const rows = db.prepare(`
			SELECT m.*, p.qq_uin, p.display_name FROM memory m LEFT JOIN person p ON p.canonical_id = substr(m.owner_id, 6)
			WHERE m.character_id = 'feiyu' AND m.status = 'active' AND m.valid_to IS NULL ORDER BY m.id
		`).all();
		const items = rows.map((m) => ({
			ownerId: m.owner_id, ...(m.qq_uin ? { qqUin: m.qq_uin } : {}), ...(m.display_name ? { nickname: m.display_name } : {}),
			content: m.content, kind: m.kind, importance: m.importance, emotion: m.emotion, channel: m.channel, channelId: m.channel_id,
			createdAt: m.created_at, ...(m.sort_date ? { sortDate: m.sort_date } : {}), ...(m.expires_at ? { expiresAt: m.expires_at } : {}), visibility: m.visibility, ...(m.about ? { about: m.about } : {}), ...(m.evidence ? { evidence: m.evidence } : {})
		}));
		const name = `fish-soul-memories-${dateCompact()}.json`;
		res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="${name}"` });
		res.end(JSON.stringify(items, null, 1));
		return true;
	}

	// ── 聊天记录导入 ──
	if (path === '/import/history/preview' && post) {
		if (!guard()) return true;
		const b = await body();
		send(200, { ok: true, ...historyImporter.preview({ text: String(b.text ?? ''), fileName: String(b.fileName ?? ''), dbPath: String(b.dbPath ?? '') }) });
		return true;
	}
	if (path === '/import/history/start' && post) {
		if (!guard()) return true;
		const b = await body();
		const job = historyImporter.start({
			previewId: String(b.previewId ?? ''), selfKeys: Array.isArray(b.selfKeys) ? b.selfKeys.map(String) : [],
			mapping: b.mapping && typeof b.mapping === 'object' ? b.mapping : {}, maxCalls: b.maxCalls
		});
		send(200, { ok: true, job });
		return true;
	}
	if (path === '/import/history/state' && method === 'GET') {
		send(200, { ok: true, job: historyImporter?.state() ?? null });
		return true;
	}
	if (path === '/import/history/resume' && post) {
		if (!guard()) return true;
		const b = await body();
		const job = historyImporter.resume(b.id ? String(b.id) : '');
		send(200, { ok: true, job });
		return true;
	}
	if (path === '/import/history/discard' && post) {
		if (!guard()) return true;
		const b = await body();
		send(200, historyImporter.discard(String(b.id ?? '')) ? { ok: true } : { ok: false, error: '没有这份导入' });
		return true;
	}
	if (path === '/import/history/cancel' && post) {
		if (!guard()) return true;
		historyImporter?.cancel();
		send(200, { ok: true });
		return true;
	}
	return false;
}
