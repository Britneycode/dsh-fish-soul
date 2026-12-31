import { isGroupSessionChannel, isGroupChannelId, platformOf, capMap, resolveTurnChannel } from './gateway-util.js';
import {
	checkQqFileTurn, resolveQqExportFile, stageQqExportFile, qqExportDirOf, qqExportLabelOf, qqSendFileLimitOf,
	formatQqFileSize, sanitizeQqFileFailureReason, isQqFileTimeoutError,
	QQ_FILE_TEXTS, qqFileInvalidText, qqFileMissingText, qqFileReadonlyText,
	qqFileTooLargeText, qqFileSuccessText, qqFileFailureText
} from './qq-send-file.js';
import { isSelfCapabilityClaim } from './capability.js';
import { parseEventDateText } from './memory-temporal.js';
import { memoryExpirationAt } from './soul-memory.js';
import { syncMemoryFtsRow, deleteMemoryFtsRow } from './memory-fts.js';
import { upsertEntity, linkMemoryEntity, getEntityDossier } from './memory-graph.js';
import { formatMentalModelLines } from './memory-consolidate.js';
import { getProfile } from './db.js';
import { canAccessDiary, normalizeChannelScope } from './retrieval.js';

/**
 * run_code 在聊天会话里永远不放行 —— 它能跑任意程序。
 * 抖音群的提前分支和通用闸共用同一句，别写两遍（写两遍就会有一处先改）。
 */
const RUN_CODE_DENIED = '聊天会话里不能运行代码（放开工具也不放 run_code：它能跑任意程序）';
const DAY_MS = 86_400_000;
const TZ_MS = 8 * 3600_000;
const SELF_LIFE_SQL = `(owner_id = 'self' AND visibility = 'normal' AND channel IN ('bili', 'douyin', 'self') AND (channel_id = '' OR channel_id LIKE 'bili:video:%' OR channel_id LIKE 'douyin:video:%' OR channel_id LIKE 'bili:post:%' OR channel_id LIKE 'douyin:post:%'))`;
const SELF_DIARY_SQL = `(owner_id = 'self' AND kind = 'diary' AND channel_id = '')`;
const CHANNEL_SCOPE_SQL = `((? <> '' AND (channel_id = ? OR ${SELF_LIFE_SQL} OR (? = 1 AND ${SELF_DIARY_SQL}))) OR (channel_id = '' AND owner_id = 'self' AND visibility = 'normal'))`;
const PRIVATE_SHARED_SCOPE_SQL = `(channel_id = ? OR (channel_id = '' AND owner_id = 'self' AND visibility = 'normal') OR (channel_id <> '' AND (owner_id = ? OR (owner_id = 'self' AND visibility = 'normal')) AND COALESCE(channel, '') NOT IN ('qq-group', 'douyin-group', 'ext-group') AND channel_id NOT LIKE 'group:%' AND channel_id NOT LIKE 'douyin-group:%' AND channel_id NOT LIKE 'ext:%:group:%') OR ${SELF_LIFE_SQL} OR (? = 1 AND ${SELF_DIARY_SQL}))`;

function resolveExpiresAt(value, nowVirtual) {
	const text = String(value ?? '').trim();
	if (text === '') return null;
	const calendar = memoryExpirationAt(text, nowVirtual);
	if (calendar !== null) return calendar;
	const eventAt = parseEventDateText(text, nowVirtual);
	if (eventAt === null) return null;
	const end = eventAt + DAY_MS;
	return end > nowVirtual ? end : null;
}

function resolveAboutOwner(db, name) {
	const raw = String(name ?? '').trim();
	if (raw === '') return null;
	if (raw.startsWith('user:') || raw === 'self') return raw;
	try {
		const rows = db.prepare('SELECT canonical_id FROM person WHERE display_name = ? LIMIT 2').all(raw);
		return rows.length === 1 ? `user:${rows[0].canonical_id}` : raw;
	} catch {
		return raw; /* 老库没有 person 表时仍把名字记进 about */
	}
}

function insertRememberedMemory(db, row) {
	let hasV2 = false;
	try { hasV2 = db.prepare('PRAGMA table_info(memory)').all().some((c) => c.name === 'memory_layer'); }
	catch { hasV2 = false; /* 读不到列信息时按老 INSERT 走 */ }
	if (hasV2) {
		const result = db.prepare(`
			INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords,
			                    importance, emotion, source_session, created_at, updated_at, status, evidence, visibility,
			                    about, expires_at, memory_layer, event_at, valid_from)
			VALUES ('feiyu', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)
		`).run(row.ownerId, row.channel, row.channelId, row.kind, row.content, row.keywords,
			row.importance, row.emotion, row.sourceSession, row.nowVirtual, row.nowVirtual,
			row.evidence, row.visibility, row.about, row.expiresAt, row.memoryLayer, row.eventAt, row.validFrom);
		return Number(result.lastInsertRowid);
	}
	const result = db.prepare(`
		INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords,
		                    importance, emotion, source_session, created_at, updated_at, status, evidence, visibility, about, expires_at)
		VALUES ('feiyu', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
	`).run(row.ownerId, row.channel, row.channelId, row.kind, row.content, row.keywords,
		row.importance, row.emotion, row.sourceSession, row.nowVirtual, row.nowVirtual,
		row.evidence, row.visibility, row.about, row.expiresAt);
	return Number(result.lastInsertRowid);
}

function safeSyncRememberedFts(db, memoryId, keywords) {
	try { syncMemoryFtsRow(db, memoryId, keywords, { alreadyTokenized: true }); }
	catch { /* 最小 mock 库可能没有 memory_fts */ }
}

function linkRememberedEntities(db, memoryId, entities, now) {
	if (!Array.isArray(entities) || entities.length === 0) return;
	for (const raw of entities.slice(0, 8)) {
		const name = String(raw ?? '').trim();
		if (name === '') continue;
		try {
			const ent = upsertEntity(db, { name }, now);
			linkMemoryEntity(db, memoryId, ent.id);
		} catch { /* 实体写入失败不能挡记忆落库 */ }
	}
}

function allowedMemoryIdSet(db, { ownerId, channelId, excludePrivate, channelScope, includeHistory, now }) {
	const diaryOk = canAccessDiary({ ownerId, excludePrivate, channelId }) ? 1 : 0;
	const statusSql = includeHistory
		? `((status = 'active' AND valid_to IS NULL) OR (status = 'superseded' AND COALESCE(invalid_kind, 'superseded') != 'corrected') OR (status = 'outdated' AND COALESCE(invalid_kind, 'superseded') = 'superseded'))`
		: `(status = 'active' AND valid_to IS NULL)`;
	let scopeSql = '';
	let scopeParams = [];
	if (channelId !== undefined) {
		const verifiedOwner = typeof ownerId === 'string' && ownerId !== '' && ownerId !== 'self' && ownerId !== 'user:unknown' && ownerId !== 'unknown';
		const shared = normalizeChannelScope(channelScope) === 'private-shared' && channelId !== '' && verifiedOwner && !excludePrivate && !isGroupChannelId(channelId);
		scopeSql = `AND ${shared ? PRIVATE_SHARED_SCOPE_SQL : CHANNEL_SCOPE_SQL}`;
		scopeParams = shared ? [channelId, ownerId, diaryOk] : [channelId, channelId, diaryOk];
	}
	try {
		const rows = db.prepare(`
			SELECT id FROM memory
			WHERE character_id = 'feiyu' AND ${statusSql}
			  AND (expires_at IS NULL OR expires_at > ?)
			  AND (owner_id IN ('self', ?) OR (about = ? AND visibility = 'normal'))
			  AND (? = 0 OR visibility = 'normal')
			  AND (NOT (owner_id = 'self' AND kind = 'diary') OR ? = 1)
			  ${scopeSql}
		`).all(now, ownerId, ownerId, excludePrivate ? 1 : 0, diaryOk, ...scopeParams);
		return new Set(rows.map((r) => Number(r.id)));
	} catch {
		return new Set(); /* 老库缺列时宁可不返回档案，也不放宽可见范围 */
	}
}

function personOwnerForDossier(db, query, session) {
	const q = String(query ?? '').trim();
	if (q === '') return null;
	const speakerName = String(session?.displayName ?? '').trim();
	if (q === speakerName) return session.ownerId;
	if (session.ownerId === 'user:master' && (q === '主人' || q === 'master')) return 'user:master';
	try {
		const row = db.prepare('SELECT display_name FROM person WHERE canonical_id = ?').get(String(session.ownerId ?? '').replace(/^user:/, ''));
		if (row && String(row.display_name ?? '') === q) return session.ownerId;
	} catch { /* 没有 person 表时只按当前说话人署名匹配 */ }
	return null;
}

function formatDossierWhen(ms) {
	const n = Number(ms);
	if (!Number.isFinite(n) || n <= 0) return '';
	return new Date(n + TZ_MS).toISOString().slice(0, 10);
}

/**
 * 扩展工具注册（记忆写入/检索/遗忘 + 跨平台传话 + 抖音发视频 + 自建联网搜索）。
 *
 * 从 lib/index.js 拆出以保持启动装配文件职责单一、体积可控；
 * chat_search 与 scheduled_tasks_* 仍留在 lib/index.js 中。
 */
export function registerExtraTools(ctx, deps) {
	const {
		defineTool, objectSchema, clock, db, life, worker, embedder,
		embeddingCfg, retrievalCfg, memoryLabel, nearDuplicateSync, tokenizeForBm25,
		parseRoleIso, sessionForTool, UNKNOWN_OWNER, recall, reinforce,
		gateway, douyinSocial, getConfig, webConfig, ownSearchReady, runWebSearch, formatSearch,
		relaySenderId, parseRelayTarget, log, toolWhen = {}, fishToolDenied = () => null, agentTools = null,
		RELAY_TOOL, RELAY_FRIEND_TOOL, SAY_IN_GROUP_TOOL, QQ_FILE_TOOL, DOUYIN_VIDEO_TOOL, DOUYIN_NOTE_TOOL, OWN_WEB_TOOL,
		rerankClient = null, rerankCfg = () => null, chatArchive = null
	} = deps;
	const sayGroupCooldown = new Map();

	const textOutput = {
		schema: { type: 'string' },
		render: (_args, value) => [{ type: 'text', text: String(value) }]
	};

	// 宿主 0.3.0 起 `register(def, { when })` 的第二个参数被丢弃（条件可见性改由「每个 Agent 能看到哪些工具」表达）。
	// 有 agentTools（宿主支持 include）时，带条件的工具进那张表；老宿主才退回旧写法。
	const reg = (def, label) => {
		const when = toolWhen[def.name];
		if (when === undefined) return ctx.effect(() => ctx.tools.register(def), label);
		if (agentTools) return ctx.effect(() => agentTools.register(def), label);
		return ctx.effect(() => ctx.tools.register(def, { when }), label);
	};

	// ── 工具：remember / recall / forget ──
	reg(defineTool({
		name: 'remember',
		description: '写入长期记忆（fact/event/feeling）。有未来约定或提醒时同填 dueInMinutes（优先）或 dueAtIso + proactiveReason。',
		parameters: objectSchema({
			content: { type: 'string', required: true, description: '要记住的完整一句话' },
			kind: { type: 'string', enum: ['fact', 'event', 'feeling'], required: true, description: "'fact' | 'event' | 'feeling'" },
			importance: { type: 'number', description: '1..5，>=3 豁免衰减' },
			emotion: { type: 'number', description: '-2..+2' },
			dueInMinutes: { type: 'number', description: '相对当前虚拟时间的分钟数（优先）' },
			dueAtIso: { type: 'string', description: '或绝对时间 YYYY-MM-DDTHH:mm（UTC+8）' },
			proactiveReason: { type: 'string', description: '到期主动提醒理由' },
			speaker: { type: 'string', description: '群里说话人署名，私聊留空' },
			private: { type: 'boolean', description: '私聊里的健康/感情/家庭/钱/秘密填 true' },
			eventAt: { type: 'string', description: '事件发生日期，如 YYYY-MM-DD / 昨天 / 上周（可选）' },
			expiresAt: { type: 'string', description: '临时约定的截止日期 YYYY-MM-DD（可选）' },
			about: { type: 'string', description: '这条记忆是关于另一个人的名字时填写（可选）' },
			self: { type: 'boolean', description: '记她自己的经历或承诺时填 true（可选）' },
			entities: { type: 'array', items: { type: 'string' }, description: '相关实体名列表，如宠物名/地点/项目名（可选）' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			const denied = fishToolDenied(toolCtx);
			if (denied !== null) return denied;
			const content = String(args.content ?? '').trim();
			const kind = ['fact', 'event', 'feeling'].includes(args.kind) ? args.kind : 'fact';
			if (content === '') return '内容为空，未写入。';
			const session = sessionForTool(toolCtx, args.speaker);
			if (session.ownerId === UNKNOWN_OWNER) return '没识别出说话人是谁，这条先不记（避免记到别人名下）。';
			const nowVirtual = clock.now();
			const importance = Math.min(5, Math.max(1, Number(args.importance ?? 1) || 1));
			const emotion = Math.min(2, Math.max(-2, Number(args.emotion ?? 0) || 0));
			const writeSelf = args.self === true;
			if (writeSelf && isSelfCapabilityClaim(content)) {
				return '这是她对自己能力的说法，装置变了就可能过期，先不记。';
			}
			const ownerId = writeSelf ? 'self' : session.ownerId;
			const memoryLayer = writeSelf ? 'experience' : (kind === 'feeling' ? 'opinion' : 'world');
			const eventAt = typeof args.eventAt === 'string' && args.eventAt.trim() !== ''
				? parseEventDateText(args.eventAt, nowVirtual) : null;
			const expiresAt = resolveExpiresAt(args.expiresAt, nowVirtual);
			const about = resolveAboutOwner(db, args.about);
			const validFrom = eventAt ?? nowVirtual;
			const keywords = tokenizeForBm25(content);

			let dueAt = null;
			const minutes = Number(args.dueInMinutes);
			if (args.dueInMinutes !== undefined && args.dueInMinutes !== null && Number.isFinite(minutes) && minutes > 0) {
				dueAt = nowVirtual + minutes * 60_000;
			} else if (typeof args.dueAtIso === 'string' && args.dueAtIso !== '') {
				// 模型看到的是瞬态块里的虚拟时间，所以绝对时间就是虚拟时间轴上的点
				dueAt = parseRoleIso(args.dueAtIso);
				if (dueAt !== null && dueAt <= nowVirtual) dueAt = null;
			}

			// 去重：同一人同一句（或几乎一样的话）已记过就只刷新时间
			const dup = db.prepare(`
				SELECT id FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND content = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) LIMIT 1
			`).get(ownerId, content, nowVirtual) ?? nearDuplicateSync(db, ownerId, content, nowVirtual) ?? undefined;
			const isPrivate = args.private === true && !isGroupSessionChannel(session.channel);

			let memoryId = 0;
			db.exec('BEGIN');
			try {
				if (dup !== undefined) {
					memoryId = dup.id;
					db.prepare('UPDATE memory SET updated_at = ?, importance = MAX(importance, ?) WHERE id = ?')
						.run(nowVirtual, importance, memoryId);
				} else {
					memoryId = insertRememberedMemory(db, {
						ownerId, channel: session.channel, channelId: session.channelId, kind, content, keywords,
						importance, emotion, sourceSession: String(toolCtx?.sessionId ?? toolCtx?.agent?.id ?? ''),
						nowVirtual, evidence: session.query ? `${session.displayName}：${session.query.slice(0, 200)}` : '',
						visibility: isPrivate ? 'private' : 'normal', about, expiresAt, memoryLayer, eventAt, validFrom
					});
				}
				if (dueAt !== null) {
					db.prepare(`
						INSERT INTO pending (character_id, owner_id, channel, channel_id, due_at, reason, status, created_at)
						VALUES ('feiyu', ?, ?, ?, ?, ?, 'pending', ?)
					`).run(session.ownerId, session.channel, session.channelId, dueAt,
						String(args.proactiveReason ?? content.slice(0, 60)), nowVirtual);
				}
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
			if (dup === undefined) safeSyncRememberedFts(db, memoryId, keywords);
			linkRememberedEntities(db, memoryId, args.entities, nowVirtual);
			// 新登记的提醒要马上挂闹钟，不然它得等下一轮 tick 才被发现（#80）
			if (dueAt !== null) life.armPendingAlarm?.();
			if (dup === undefined) worker.enqueueRealtime(memoryId, content);
			const tail = dueAt !== null ? `，并登记到期提醒（${new Date(dueAt + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')}）` : '';
			return `${dup !== undefined ? '已经记过了，已刷新' : '已记住'} #${memoryId}${tail}。`;
		}
	}), 'dsh-fish-soul: remember');

	reg(defineTool({
		name: 'recall',
		description: '主动检索当前说话人的长期记忆（BM25 + 向量融合）。',
		parameters: objectSchema({
			query: { type: 'string', required: true, description: '检索词或问题' },
			speaker: { type: 'string', description: '群里说话人署名，私聊留空' },
			timeRange: { type: 'string', description: '时间范围，如 上个月 / 上周 / 2026-03（可选）' },
			entity: { type: 'string', description: '按实体名过滤相关记忆（可选）' },
			includeHistory: { type: 'boolean', description: '是否包含已被新事实替换的历史记忆，默认 false' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			const denied = fishToolDenied(toolCtx);
			if (denied !== null) return denied;
			const session = sessionForTool(toolCtx, args.speaker);
			if (session.ownerId === UNKNOWN_OWNER) return '没识别出说话人，不检索。';
			const memories = await recall({
				db, embedder, clock, config: retrievalCfg(), characterId: 'feiyu',
				ownerId: session.ownerId, query: String(args.query ?? ''), embeddingCfg: embeddingCfg(), excludePrivate: isGroupSessionChannel(session.channel), channelId: session.channelId || undefined,
				timeRange: typeof args.timeRange === 'string' && args.timeRange.trim() !== '' ? args.timeRange.trim() : null,
				entity: typeof args.entity === 'string' && args.entity.trim() !== '' ? args.entity.trim() : null,
				includeHistory: args.includeHistory === true,
				rerankClient, rerankCfg: typeof rerankCfg === 'function' ? rerankCfg() : rerankCfg
			});
			if (memories.length === 0) return '没有检索到相关记忆。';
			const now = clock.now();
			const budget = Math.max(400, Number(retrievalCfg().tokenBudget ?? 1200) || 1200);
			const out = [];
			const ids = [];
			let spent = 0;
			for (const m of memories) {
				const line = `#${m.id}${memoryLabel(m, now).slice(1)}`;
				const nextSpent = spent + line.length + (out.length > 0 ? 1 : 0);
				if (out.length > 0 && nextSpent > budget) break;
				out.push(line);
				ids.push(m.id);
				spent = nextSpent;
			}
			reinforce(db, ids, now);
			return out.join('\n');
		}
	}), 'dsh-fish-soul: recall');

	reg(defineTool({
		name: 'forget',
		description: '按 id 删除当前说话人的长期记忆，不可删他人记忆。',
		parameters: objectSchema({
			id: { type: 'number', required: true, description: '记忆 id' },
			speaker: { type: 'string', description: '群里说话人署名' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			const denied = fishToolDenied(toolCtx);
			if (denied !== null) return denied;
			const id = Number(args.id);
			if (!Number.isInteger(id)) return 'id 必须是整数。';
			const session = sessionForTool(toolCtx, args.speaker);
			const row = db.prepare("SELECT owner_id FROM memory WHERE id = ? AND status = 'active'").get(id);
			if (row === undefined) return `没有找到记忆 #${id}。`;
			// 归属校验：只能删自己的；主人可删任何人（含 self）
			const isMaster = session.ownerId === 'user:master';
			if (!isMaster && row.owner_id !== session.ownerId) return `记忆 #${id} 不属于当前说话人，不能删除。`;
			const nowVirtual = clock.now();
			db.exec('BEGIN');
			try {
				db.prepare("UPDATE memory SET status = 'archived', valid_to = ?, updated_at = ? WHERE id = ?")
					.run(nowVirtual, nowVirtual, id);
				db.prepare('DELETE FROM vec WHERE memory_id = ?').run(id);
				try { deleteMemoryFtsRow(db, id); } catch { /* 最小 mock 库可能没有 memory_fts */ }
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
			return `已删除记忆 #${id}。`;
		}
	}), 'dsh-fish-soul: forget');

	reg(defineTool({
		name: 'memory_dossier',
		description: '查询某个人或某个实体（宠物、地点、项目、梗等）的结构化档案：心智印象、实体关系网、按时间排序的演进时间线与原话线索。',
		parameters: objectSchema({
			query: { type: 'string', required: true, description: '人名或实体名（如 土豆 / 阿二 / FS-2048）' },
			speaker: { type: 'string', description: '群里说话人署名，私聊留空' },
			includeHistory: { type: 'boolean', description: '是否包含历史变更，默认 true' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			const denied = fishToolDenied(toolCtx);
			if (denied !== null) return denied;
			const session = sessionForTool(toolCtx, args.speaker);
			if (session.ownerId === UNKNOWN_OWNER) return '没识别出说话人，不检索。';
			const query = String(args.query ?? '').trim();
			if (query === '') return '没有找到关于「」的档案或记忆。';
			const includeHistory = args.includeHistory !== false;
			const inGroup = isGroupSessionChannel(session.channel);
			const excludePrivate = inGroup;
			const channelId = session.channelId || undefined;
			const channelScope = retrievalCfg()?.channelScope;
			const now = clock.now();
			const allowedMemoryIds = allowedMemoryIdSet(db, {
				ownerId: session.ownerId, channelId, excludePrivate, channelScope, includeHistory, now
			});
			const parts = [];
			const dossier = getEntityDossier(db, { nameOrAlias: query, allowedMemoryIds, includeHistory, nowMs: now });
			if (dossier !== null) {
				const rels = (dossier.relations?.all ?? []).filter((r) => r.source_memory_id !== null && allowedMemoryIds.has(Number(r.source_memory_id)));
				const mems = dossier.memories ?? [];
				if (rels.length > 0 || mems.length > 0) {
					parts.push(`【${dossier.entity.canonical_name}】${dossier.entity.entity_type}${dossier.entity.summary ? `：${dossier.entity.summary}` : ''}`);
					if (rels.length > 0) {
						parts.push('关系：');
						for (const r of rels.slice(0, 12)) parts.push(`- ${r.subject_name} —${r.predicate}→ ${r.object_name}`);
					}
					if (mems.length > 0) {
						parts.push('时间线：');
						for (const m of mems) {
							const when = formatDossierWhen(m.effective_time || m.event_at || m.created_at);
							const hist = (m.status === 'superseded' || (m.status === 'outdated' && (m.invalid_kind ?? 'superseded') === 'superseded')) ? '（曾是）' : '';
							parts.push(`- ${when} #${m.id}${hist} ${String(m.content ?? '').slice(0, 160)}`);
						}
					}
				}
			}
			const personOwner = personOwnerForDossier(db, query, session);
			if (personOwner !== null && !inGroup) {
				const mental = formatMentalModelLines(db, personOwner, { maxChars: 350, inGroup: false });
				if (mental.length > 0) {
					parts.push('心智印象：');
					parts.push(...mental);
				}
				const profile = getProfile(db, personOwner);
				if (profile?.text) parts.push(`现在的印象：${String(profile.text).slice(0, 300)}`);
			}
			if (chatArchive !== null && typeof chatArchive.search === 'function') {
				const archiveChannel = inGroup || session.ownerId !== 'user:master' ? (session.channelId || '') : '';
				try {
					const found = chatArchive.search(query, { channel: archiveChannel, limit: 3 });
					const rows = Array.isArray(found?.rows) ? found.rows.slice(0, 3) : [];
					if (rows.length > 0) {
						parts.push('原话：');
						for (const row of rows) parts.push(`- ${row.who ?? ''}：${String(row.snippet ?? row.content ?? '').slice(0, 120)}`);
					}
				} catch { /* 存档检索失败不影响档案主体 */ }
			}
			if (parts.length === 0) return `没有找到关于「${query}」的档案或记忆。`;
			const text = parts.join('\n');
			return text.length > 2400 ? text.slice(0, 2400) : text;
		}
	}), 'dsh-fish-soul: memory_dossier');

	// ── 工具：send_elsewhere（主人在 QQ 私聊里让她去抖音 / B站 私信自己一条）──
	reg(defineTool({
		name: RELAY_TOOL,
		description: '在抖音/B站给主人发私信。仅主人明确要求时在主人私聊里用，直接写要发的原话。',
		parameters: objectSchema({
			platform: { type: 'string', enum: ['douyin', 'bili'], required: true, description: "'douyin' | 'bili'" },
			text: { type: 'string', required: true, description: '要发出去的原话（一段，别加引号）' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			const session = sessionForTool(toolCtx);
			const channelId = String(session.channelId ?? '');
			if (channelId === '' || gateway === null) return '不知道现在是在哪个聊天里，先不发。';
			if (!gateway.isMasterPrivateChat(channelId)) return '这个只能在主人的私聊里用。';
			const text = String(args.text ?? '').trim();
			if (text === '') return '内容是空的，没发。';
			const platform = String(args.platform ?? '');
			const where = platform === 'bili' ? 'B站' : '抖音';
			try {
				const r = await gateway.relayTo(platform, text);
				if (!r.ok) return `没发成：${r.reason}。`;
				return r.delivered ? `已经发到${where}了。` : `发到${where}了，但回读没看到，可能被风控吞了。`;
			} catch (error) {
				const msg = String(error instanceof Error ? error.message : error);
				log('warn', `[fish-soul] 跨平台转达失败：${msg}`);
				return `没发成：${msg.slice(0, 120)}。`;
			}
		}
	}), 'dsh-fish-soul: send_elsewhere');

	// ── 工具：relay_to_friend（白名单里的人 A 托她给白名单里的 B 带句话；默认关）──
	reg(defineTool({
		name: RELAY_FRIEND_TOOL,
		description: '帮白名单里的熟人给另一位白名单熟人带话。仅对方明确要求时用；to 必须填平台 uid（不认昵称）；失败时如实告知原因。',
		parameters: objectSchema({
			to: { type: 'string', required: true, description: "收件人平台 uid，如 to='12345' 配 platform='qq' 或 to='bili:12345'" },
			platform: { type: 'string', description: "平台：'qq' | 'bili' | 'douyin'（to 已带前缀可省略；不认的值会拒）" },
			text: { type: 'string', required: true, description: '要带的那句话（一段，别加引号）' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			if (gateway === null) return '网关没起来，带不了话。';
			const session = sessionForTool(toolCtx);
			// 发起人：从会话绑定身份反查平台 uid。认不出是谁就不发 —— 白名单比的是 uid，
			// 认不出 = 给不了 uid，宁可拒了也不能按昵称猜（昵称可以随便改）。
			const fromId = relaySenderId(session);
			if (fromId === '') return '认不出你是谁（这个会话没绑到认识的人），带不了话。';
			const target = parseRelayTarget(args.to, args.platform);
			if (target.ok !== true) return target.error;
			const toId = target.id;
			const text = String(args.text ?? '').trim();
			if (text === '') return '要带的话是空的，没发。';
			try {
				const r = await gateway.relayToFriend(fromId, toId, text);
				if (!r.ok) return `没带到：${r.reason}。`;
				return r.delivered ? '带到了。' : '发出去了，但回读没看到，可能没真到。';
			} catch (error) {
				const msg = String(error instanceof Error ? error.message : error);
				log('warn', `[fish-soul] 传话失败：${msg}`);
				return `没带成：${msg.slice(0, 120)}。`;
			}
		}
	}), 'dsh-fish-soul: relay_to_friend');

	// ── 工具：make_douyin_video（主人在私聊里让她做一条视频并发到抖音）──
	reg(defineTool({
		name: DOUYIN_VIDEO_TOOL,
		description: '生成一条短视频并发到抖音。仅主人在私聊里明确要求时用。',
		parameters: objectSchema({
			text: { type: 'string', description: '画面/配文（15～80 字；不填按此刻心情自拟）' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			const session = sessionForTool(toolCtx);
			const channelId = String(session.channelId ?? '');
			if (channelId === '' || gateway === null) return '不知道现在是在哪个聊天里，先不发。';
			if (!gateway.isMasterPrivateChat(channelId)) return '这个只能在主人的私聊里用。';
			if ((getConfig().douyin ?? {}).enabled !== true) return '抖音总开关没开（设置页「抖音」→ 抖音接入）。';
			if (!douyinSocial) return '抖音模块没加载。';
			if (!douyinSocial.cfg().video.enabled) return '还没打开「自己发视频」（设置页「抖音」→ 作品和评论 → 自己发视频）。';
			const blocked = douyinSocial.postBlockReason?.();
			if (blocked) return `现在发不了：${blocked}。`;
			if (douyinSocial.posting) return '正在发另一条作品，稍等会儿再试。';
			if (!douyinSocial.ready) return `抖音还没准备好：${douyinSocial.notReadyText()}。`;
			const quotaErr = douyinSocial.videoQuotaError?.();
			if (quotaErr) return `今天发不了：${quotaErr}。`;
			const text = String(args?.text ?? '').trim();
			try {
				const r = await douyinSocial.post({ force: true, kind: 'video', ...(text !== '' ? { text } : {}) });
				if (!r?.ok) return `没发成：${r?.error ?? '原因不明'}。`;
				return `已经生成并发布到抖音了：${r.text}。`;
			} catch (error) {
				const msg = String(error instanceof Error ? error.message : error);
				log('warn', `[fish-soul] 聊天触发发抖音视频失败：${msg}`);
				return `没发成：${msg.slice(0, 120)}。`;
			}
		}
	}), 'dsh-fish-soul: make_douyin_video');

	// ── 工具：make_douyin_note（主人在私聊里让她发一条图文到抖音）──
	reg(defineTool({
		name: DOUYIN_NOTE_TOOL,
		description: '把文字做成卡片发一条抖音图文。仅主人在私聊里明确要求时用。',
		parameters: objectSchema({
			text: { type: 'string', description: '图文配文（不填按此刻心情自拟）' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			const session = sessionForTool(toolCtx);
			const channelId = String(session.channelId ?? '');
			if (channelId === '' || gateway === null) return '不知道现在是在哪个聊天里，先不发。';
			if (!gateway.isMasterPrivateChat(channelId)) return '这个只能在主人的私聊里用。';
			if ((getConfig().douyin ?? {}).enabled !== true) return '抖音总开关没开（设置页「抖音」→ 抖音接入）。';
			if (!douyinSocial) return '抖音模块没加载。';
			if (!douyinSocial.cfg().post.enabled) return '还没打开「自己发图文」（设置页「抖音」→ 作品和评论 → 自己发图文）。';
			const blocked = douyinSocial.postBlockReason?.();
			if (blocked) return `现在发不了：${blocked}。`;
			if (douyinSocial.posting) return '正在发另一条作品，稍等会儿再试。';
			if (!douyinSocial.ready) return `抖音还没准备好：${douyinSocial.notReadyText()}。`;
			const text = String(args?.text ?? '').trim();
			try {
				const r = await douyinSocial.post({ force: true, kind: 'post', ...(text !== '' ? { text } : {}) });
				if (!r?.ok) return `没发成：${r?.error ?? '原因不明'}。`;
				return `已经发布到抖音了：${r.text}。`;
			} catch (error) {
				const msg = String(error instanceof Error ? error.message : error);
				log('warn', `[fish-soul] 聊天触发发抖音图文失败：${msg}`);
				return `没发成：${msg.slice(0, 120)}。`;
			}
		}
	}), 'dsh-fish-soul: make_douyin_note');

	// ── 工具：say_in_group（#466：仅主人 QQ 私聊可用，去白名单群看上下文自然接一句）──
	if (SAY_IN_GROUP_TOOL) reg(defineTool({
		name: SAY_IN_GROUP_TOOL,
		description: '主人在私聊里叫你“去群里说两句 / 去群里冒个泡”时用：给目标 QQ 群递一个主动开口触发，让你自己看群上下文自然接一句。不要直接把主人原话贴过去。',
		parameters: objectSchema({
			hint: { type: 'string', description: '可选：主人给的意图/大致方向（一句话），没给就留空' },
			group: { type: 'string', description: '可选：群号（不填就用 QQ 群白名单里的第一个群）' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			if (gateway === null) return '网关没起来，去不了。';
			const session = sessionForTool(toolCtx);
			const channelId = String(session.channelId ?? '');
			if (channelId === '' || platformOf(channelId) !== 'qq' || !gateway.isMasterPrivateChat(channelId)) return '这个只能在主人的 QQ 私聊里用。';
			const qq = getConfig()?.qq ?? {};
			const allow = Array.isArray(qq.groupAllowList) ? qq.groupAllowList.map((x) => String(x).trim()).filter(Boolean) : [];
			if (allow.length === 0) return '没配 QQ 群白名单（qq.groupAllowList），不知道去哪个群。';
			const want = String(args?.group ?? '').trim().replace(/^group:/, '');
			const gid = want !== '' ? want : allow[0];
			if (!allow.includes(gid)) return `群 ${gid} 不在 QQ 群白名单里，去不了。`;
			if (!gateway.channel || gateway.channel.connected !== true) return 'QQ 没连上，去不了。';
			const target = `group:${gid}`;
			if (typeof gateway.isPaused === 'function' && gateway.isPaused(target)) return `群 ${gid} 的聊天现在是暂停的，先不打扰。`;
			const now = Date.now();
			const lastAt = sayGroupCooldown.get(target) ?? 0;
			if (now - lastAt < 60_000) return `刚去过群 ${gid}，等 ${Math.ceil((60_000 - (now - lastAt)) / 1000)} 秒再喊吧。`;
			sayGroupCooldown.set(target, now);
			capMap(sayGroupCooldown, 500);
			const hint = String(args?.hint ?? '').trim().slice(0, 200);
			const reason = '主人在私聊里叫你来群里接一句。自己看群里现在在聊什么，顺着上下文自然地插一句，别暴露是主人叫你来的。'
				+ (hint !== '' ? `（主人意思：${hint}）` : '');
			void Promise.resolve(gateway.triggerProactive(target, reason, { origin: 'master-ask' }))
				.catch((error) => { log('warn', `[fish-soul] say_in_group 触发失败：${String(error instanceof Error ? error.message : error)}`); });
			return `已经去群里（${gid}）看了，会顺着群里的上下文自己接话。`;
		}
	}), 'dsh-fish-soul: say_in_group');

	// ── 工具：send_file_to_qq（#507：仅主人 QQ 私聊可用，把导出目录里的一个文件作为原生 QQ 文件发给主人）──
	// 目标只从本轮真实会话取（不接受模型指定 QQ/群号）；执行时重新做三重校验（见 qq-send-file.js），
	// 护栏里还有一道同样的兜底（registerToolGuard），可见性放宽（sessionAllow=all）也绕不过去。
	// upload_private_file 经 gateway.uploadQqPrivateFile 恰调一次：超时算「结果未知」不重试。
	if (QQ_FILE_TOOL) reg(defineTool({
		name: QQ_FILE_TOOL,
		description: '把导出目录（默认 exports/）里的一个文件作为原生 QQ 文件发给主人（一次一个）。仅主人在私聊里明确让你发某个导出文件时用；path 只填相对导出目录的路径（如 report.md），不要绝对路径，不要 QQ 号；caption 可选，是文件之外另发的一句话。',
		parameters: objectSchema({
			path: { type: 'string', required: true, description: '相对导出目录的文件路径，如 report.md 或 sub/report.pdf' },
			caption: { type: 'string', description: '可选：文件之外另发的一句话说明' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			if (gateway === null || typeof gateway.uploadQqPrivateFile !== 'function' || gateway.channel?.connected !== true) {
				return qqFileFailureText('QQ 没连上');
			}
			const sessionId = String(toolCtx?.agent?.id ?? toolCtx?.sessionId ?? '');
			const turn = sessionId === '' ? undefined : gateway.turns?.get(sessionId);
			const session = sessionForTool(toolCtx);
			const boundChannelId = String(gateway.chatForSession?.(sessionId)?.channel_id ?? '');
			const cfg = getConfig() ?? {};
			const masterUin = String(cfg.masterQqUin ?? (typeof gateway.masterQq === 'function' ? gateway.masterQq() : '') ?? '').trim();
			const check = checkQqFileTurn({
				turn,
				sessionChannelId: String(session?.channelId ?? ''),
				boundChannelId,
				masterUin,
				isMasterPrivateChat: (cid) => gateway.isMasterPrivateChat?.(cid) === true
			});
			if (check.group) return QQ_FILE_TEXTS.group;
			if (!check.ok) return QQ_FILE_TEXTS.turn;
			const qqCfg = cfg.qq ?? {};
			const workspacePath = typeof gateway.workspacePath === 'function' ? gateway.workspacePath() : '';
			const exportLabel = qqExportLabelOf(qqCfg);
			const limit = qqSendFileLimitOf(qqCfg);
			const exportDir = qqExportDirOf(qqCfg, workspacePath);
			const resolved = resolveQqExportFile(args?.path, exportDir, limit.bytes);
			if (!resolved.ok) {
				if (resolved.code === 'missing') return qqFileMissingText(exportLabel);
				if (resolved.code === 'too-large') return qqFileTooLargeText(limit.mb);
				return qqFileInvalidText(exportLabel);
			}
			const staged = stageQqExportFile(resolved);
			if (!staged.ok) {
				if (staged.code === 'readonly') return qqFileReadonlyText(exportLabel);
				return qqFileFailureText('文件读不出来');
			}
			try {
				await gateway.uploadQqPrivateFile(masterUin, staged.stagePath, resolved.name, 60_000);
			} catch (error) {
				if (isQqFileTimeoutError(error)) return qqFileFailureText('发送超时，结果未知');
				log('warn', `[fish-soul] send_file_to_qq 发送失败：${sanitizeQqFileFailureReason(error)}`);
				return qqFileFailureText(sanitizeQqFileFailureReason(error));
			} finally {
				staged.cleanup();
			}
			const ownerId = turn?.journalOwnerId ?? null;
			try { gateway.soul?.journalOut?.(check.channelId, `[文件] ${resolved.name}`, { ownerId }); } catch { /* 记日志失败不影响已发出的文件 */ }
			gateway.note?.('sent', { channelId: check.channelId, text: `[文件] ${resolved.name}`, reason: '发了导出文件' });
			const caption = String(args?.caption ?? '').trim().slice(0, 500);
			if (caption !== '' && typeof gateway.sendQqCaption === 'function') {
				try {
					await gateway.sendQqCaption(check.channelId, caption, { ownerId });
				} catch (error) {
					// 文件已经发出去了：说明那句没跟上不算发送失败，只记日志，别让主人以为文件没发。
					log('warn', `[fish-soul] send_file_to_qq 说明发送失败：${sanitizeQqFileFailureReason(error)}`);
				}
			}
			return qqFileSuccessText(resolved.name, formatQqFileSize(staged.size));
		}
	}), 'dsh-fish-soul: send_file_to_qq');

	// ── 工具：fish_search（自己填 key 的搜索服务；只在鱼的聊天会话里能用，开关 / 次数由上面的护栏管）──
	reg(defineTool({
		name: OWN_WEB_TOOL,
		description: '上网查不知道或可能过时的事（新闻/比赛/新梗），返回标题和摘要。',
		parameters: objectSchema({
			query: { type: 'string', required: true, description: '简短具体的搜索词' }
		}),
		output: textOutput,
		async execute(args, toolCtx) {
			const w = webConfig();
			if (!ownSearchReady(w)) return '搜索服务没配好（设置页「模型」→ 上网查），这次查不了，不知道就直说。';
			const q = String(args.query ?? '').trim();
			try {
				return formatSearch(q, await runWebSearch(q, { signal: toolCtx?.signal }));
			} catch (error) {
				const msg = String(error instanceof Error ? error.message : error);
				log('warn', `[fish-soul] 上网查失败：${msg}`);
				return `这次没搜成（${msg.slice(0, 120)}），不知道就直说。`;
			}
		}
	}), 'dsh-fish-soul: fish_search');
}

/**
 * 构造聊天专有工具（及定时任务工具）的作用域判定：非鱼会话（如 DSH 桌面）不挂载定义，省下首轮 schema token。
 *
 * 条件按**会话通道**判定，不按运行时上下文：宿主 0.3.0 起 `register(def, { when })` 的 when 已经被移除，
 * 可见性改由「每个 Agent 能看到哪些工具」决定，而那张表在建会话时按通道算一次。
 */
export function buildChatToolWhen({ getGateway, sessions, getConfig, webConfig, RELAY_TOOL, RELAY_FRIEND_TOOL, SAY_IN_GROUP_TOOL, QQ_FILE_TOOL, DOUYIN_VIDEO_TOOL, DOUYIN_NOTE_TOOL, OWN_WEB_TOOL, SCHEDULED_TASK_TOOLS = [], MEMORY_TOOLS = [] }) {
	const agentChannelFor = (toolCtx) => {
		const id = String(toolCtx?.agent?.id ?? toolCtx?.scope?.id ?? toolCtx?.sessionId ?? '');
		if (id === '') return '';
		const gw = getGateway();
		const liveTurn = gw?.turns?.get(id);
		const hit = sessions.get(id);
		const needRow = (liveTurn === undefined || liveTurn.dshTyped === true)
			&& (hit === undefined || hit.expiredAtTurnEnd !== undefined);
		return resolveTurnChannel({ liveTurn, session: hit, row: needRow ? gw?.chatForSession(id) : undefined });
	};
	const isFishChannel = (channelId) => channelId !== undefined && channelId !== null && String(channelId) !== '';
	const isMasterPrivateChannel = (channelId) => {
		const gw = getGateway();
		return isFishChannel(channelId) && gw !== null && typeof gw.isMasterPrivateChat === 'function' && gw.isMasterPrivateChat(String(channelId));
	};
	const isMasterChannel = (channelId) => {
		const gw = getGateway();
		return isFishChannel(channelId) && gw !== null && typeof gw.isMasterChannel === 'function' && gw.isMasterChannel(String(channelId));
	};
	// 每个条件工具的可见条件（按会话通道判定）
	const conditions = {
		...Object.fromEntries(MEMORY_TOOLS.map((name) => [name, isFishChannel])),
		[RELAY_TOOL]: (channelId) => isMasterPrivateChannel(channelId),
		...(SAY_IN_GROUP_TOOL ? { [SAY_IN_GROUP_TOOL]: (channelId) => isMasterPrivateChannel(channelId) && platformOf(channelId) === 'qq' } : {}),
		...(QQ_FILE_TOOL ? { [QQ_FILE_TOOL]: (channelId) => isMasterPrivateChannel(channelId) && platformOf(channelId) === 'qq' } : {}),
		[RELAY_FRIEND_TOOL]: (channelId) => isFishChannel(channelId) && getConfig().relay?.enabled === true,
		[DOUYIN_VIDEO_TOOL]: (channelId) => isMasterPrivateChannel(channelId) && getConfig().douyin?.enabled === true && getConfig().douyin?.video?.enabled === true,
		[DOUYIN_NOTE_TOOL]: (channelId) => isMasterPrivateChannel(channelId) && getConfig().douyin?.enabled === true && getConfig().douyin?.post?.enabled === true,
		[OWN_WEB_TOOL]: (channelId) => isFishChannel(channelId) && webConfig().enabled === true && webConfig().provider !== 'host',
		...Object.fromEntries(SCHEDULED_TASK_TOOLS.map((name) => [name, (channelId) => isMasterChannel(channelId)]))
	};
	// 老宿主（register(def, { when })）用的条件函数：按运行时上下文里的会话通道求值
	const toolWhen = Object.fromEntries(Object.entries(conditions).map(([name, cond]) => [name, (toolCtx) => cond(agentChannelFor(toolCtx))]));
	const isMasterChatWhen = (toolCtx) => isMasterChannel(agentChannelFor(toolCtx));
	/** 这个会话能看到哪些条件工具（宿主 0.3.0 的可见性判定）。 */
	const visibleToolNames = (channelId) => Object.entries(conditions).filter(([, cond]) => cond(channelId)).map(([name]) => name);
	return { isMasterChatWhen, toolWhen, visibleToolNames };
}

/** 兜底工具护栏：即使会话按默认预设恢复或未走 restrict，仍按通道/档位与本轮身份实时鉴权。 */
export function registerToolGuard(ctx, {
	getGateway, getConfig, platformOf, splitChannelId, MEMORY_TOOLS, isAllowedVoiceInput,
	webConfig, webUsedToday, countWebUse, markHostWebSeen,
	CHAT_TOOLS, WEB_TOOLS, OWN_WEB_TOOL, QQ_FILE_TOOL = 'send_file_to_qq', isOpenMotionTool, log
}) {
	try {
		if (typeof ctx.tools.guard !== 'function') {
			log('warn', '[fish-soul] 宿主没有 tools.guard：QQ 会话的工具限制只靠建会话时的 restrict');
			return;
		}
		const allowed = new Set(CHAT_TOOLS);
		/** 记忆类工具名单（逐名，不做前缀/类别匹配）—— 抖音群按它放行。 */
		const memoryTools = new Set(Array.isArray(MEMORY_TOOLS) ? MEMORY_TOOLS : []);
		const sessionOpen = (id) => {
			const gw = getGateway();
			const row = gw?.chatForSession(id);
			return row !== null && row !== undefined && gw.sessionOpenFor(row.channel_id) === true;
		};
		const isMasterSession = (id) => {
			const gw = getGateway();
			const row = gw?.chatForSession(id);
			return row !== null && row !== undefined && typeof gw.isMasterPrivateChat === 'function' && gw.isMasterPrivateChat(row.channel_id) === true;
		};
		/** #340：主人私聊里额外放行的工具；只认宿主已注册的名字，未知工具名直接忽略。 */
		const masterExtra = (id, name, agent) => {
			if (!isMasterSession(id)) return false;
			const extra = getConfig()?.tools?.extraAllow;
			if (!Array.isArray(extra) || !extra.includes(name)) return false;
			try { return typeof ctx.tools?.get !== 'function' || ctx.tools.get(name, agent) !== undefined; } catch { return false; }
		};
		ctx.effect(() => {
			const off = ctx.tools.guard((exec) => {
				const gw = getGateway();
				const cfg = getConfig();
				const id = exec?.agent?.id;
				const activeChannel = gw?.turns?.get(String(id))?.channelId;
				const boundChannel = gw?.chatForSession(String(id))?.channel_id;
				// #507 发文件：可见性/档位放开都绕不过执行时三重校验 —— 必须赶在 sessionOpen / 抖音群全开之前拦。
				if (exec?.name === QQ_FILE_TOOL) {
					const check = checkQqFileTurn({
						turn: gw?.turns?.get(String(id)),
						sessionChannelId: String(boundChannel ?? ''),
						boundChannelId: String(boundChannel ?? ''),
						masterUin: String(cfg?.masterQqUin ?? (typeof gw?.masterQq === 'function' ? gw.masterQq() : '') ?? '').trim(),
						isMasterPrivateChat: (cid) => gw?.isMasterPrivateChat?.(cid) === true
					});
					if (check.group) return QQ_FILE_TEXTS.group;
					return check.ok ? undefined : QQ_FILE_TEXTS.turn;
				}
				let douyinMaster = false;
				// 抖音群 + 档位=all ⇒ 主人显式要「所有会话全放开」；在 run_code 之后统一兑现。
				let douyinGroupAll = false;
				const douyinChannel = (activeChannel && platformOf(activeChannel) === 'douyin')
					? activeChannel
					: (boundChannel && platformOf(boundChannel) === 'douyin') ? boundChannel : '';
				if (douyinChannel !== '') {
					if (splitChannelId(douyinChannel)[0] === 'douyin-group') {
						// #404①：抖音群没有唯一对话人 ⇒ 频道级身份无从判定（昵称不是授权身份），身份闸对群不适用。
						// 记忆类工具自己按说话人归属（认不出说话人就什么都不写/不读）⇒ 与身份无关，逐名放行。
						if (memoryTools.has(exec?.name)) return undefined;
						// run_code 永远不放行（它能跑任意程序）—— 提前分支里也要说清是代码执行。
						if (exec?.name === 'run_code') return RUN_CODE_DENIED;
						// 其余工具（含「替谁动手」那类）仍按原逻辑拦；主人把档位显式设成 all 才全开。
						if (gw.sessionAllowMode() !== 'all') return '抖音群里只开放记忆类工具（要全开去设置页「模型」里把会话放行档位设成全部）';
						douyinGroupAll = true;
					} else {
						const douyinUin = String(gw?.douyinUinOf?.({ channelId: douyinChannel }) ?? '');
						const masterUin = String(cfg.masterQqUin ?? '').trim();
						if (douyinUin === '' || masterUin === '' || douyinUin !== masterUin) return '抖音身份尚未验证，暂不开放聊天工具';
						douyinMaster = gw.sessionAllowMode() !== 'memory';
					}
				}
				const ours = id !== undefined && id !== null && gw?.isOurSession(id) === true;
				if (!ours && WEB_TOOLS.includes(exec?.name)) markHostWebSeen();
				if (!ours) {
					if (memoryTools.has(exec?.name)) return `${exec.name} 只给鱼的聊天会话用，普通 DSH 工程会话不能访问鱼的记忆`;
					return exec?.name === OWN_WEB_TOOL ? `${OWN_WEB_TOOL} 只给鱼的聊天会话用（DSH 自己的会话请用 web_search）` : undefined;
				}
				if (WEB_TOOLS.includes(exec.name) || exec.name === OWN_WEB_TOOL) {
					const w = webConfig();
					if (!w.enabled) return `聊天会话里现在不能上网（设置页「模型」里打开「聊天时可以上网查」）`;
					if (exec.name === OWN_WEB_TOOL && w.provider === 'host') return `现在用的是 DSH 自带的搜索，请用 web_search`;
					if (exec.name !== OWN_WEB_TOOL && w.provider !== 'host') return `现在用的是自己配的搜索服务，请用 ${OWN_WEB_TOOL}`;
					if (webUsedToday() >= w.perDay) return `今天上网查的次数用完了（每天 ${w.perDay} 次）`;
					if (WEB_TOOLS.includes(exec.name)) markHostWebSeen();
					countWebUse(id, exec.name);
					return undefined;
				}
				if (exec.name === 'sound_read' && cfg.voice?.saveIncoming === true && !sessionOpen(id)) {
					const st = gw?.turns?.get(String(id));
					return st?.fromUs === true && st.channelId && platformOf(st.channelId) === 'qq' && cfg.voice?.enabled === true && isAllowedVoiceInput(exec.arguments, st.voicePaths)
						? undefined : '只能分析当前 QQ 说话人本轮保存的语音，且只允许 input 参数';
				}
				if (exec.name === 'run_code') return RUN_CODE_DENIED;
				// 抖音群 + 档位=all：主人显式全开（run_code 仍然不放行，上面刚拦过）。
				if (douyinGroupAll) return undefined;
				if (sessionOpen(id)) return undefined;
				if (douyinMaster && !isOpenMotionTool(exec.name)) return undefined;
				if (isOpenMotionTool(exec.name)) {
					return isMasterSession(id) ? undefined : 'OpenMotion 视频工具只能在主人的私聊里用';
				}
				return allowed.has(exec.name) || masterExtra(id, exec.name, exec?.agent) ? undefined : `聊天会话（QQ / B站 / 抖音）里不能用 ${exec.name}（只开放记忆工具、跨平台转达、熟人传话和上网查；设置页「模型」里可以放开）`;
			});
			const gw = getGateway();
			if (gw) gw.voiceGuardReady = true;
			return () => { const curGw = getGateway(); if (curGw) curGw.voiceGuardReady = false; off?.(); };
		}, 'dsh-fish-soul: qq tool guard');
	} catch (error) {
		log('error', `[fish-soul] 工具护栏挂不上：${String(error instanceof Error ? error.message : error)}`);
	}
}
