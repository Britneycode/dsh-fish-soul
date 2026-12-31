/**
 * index-turns.js —— 从 lib/index.js 拆出的会话轮次跟踪、联网门面与启动表情补标。
 *
 * 拆分目的（2026-12-30）：`lib/index.js` 长期顶在 1500/1500 行预算天花板，改 1 行即撞红；
 * 将无源码正则强耦合的轮次状态存储、联网状态门面与启动补标定时器拆成独立工厂，
 * 释放约 200 行余量，同时让三块能力可直接隔离单测。
 */
import { findPersonByQq, findPersonByBili, getKv, setKv } from './db.js';
import { composeQuery, markMoodSaid } from './soul-memory.js';
import { vectorRanks } from './retrieval.js';
import { webSearchConfig, ownSearchReady, webSearch } from './websearch.js';
import { platformOf, splitChannelId, sessionChannelOf, isGroupSessionChannel, isAwaitingTurnSource } from './gateway-util.js';

/** 等待本轮预取向量完成（带物理超时，严格 fail-open 永不抛错）。 */
export async function awaitTurnVec(session, maxWaitMs = 850) {
	const ready = session?.vecReady;
	if (!ready || typeof ready.then !== 'function') return false;
	const limit = Number.isFinite(Number(maxWaitMs)) ? Math.max(0, Math.min(10_000, Number(maxWaitMs))) : 850;
	if (limit === 0) return false;
	let timer = null;
	try {
		return await Promise.race([
			Promise.resolve(ready).then(() => true, () => false),
			new Promise((resolve) => {
				timer = setTimeout(() => resolve(false), limit);
			})
		]);
	} finally {
		if (timer !== null) clearTimeout(timer);
	}
}

/**
 * 构造按 DSH sessionId 隔离的本轮上下文存储（beginTurn / endTurn / sessionFor / recallInfo / awaitTurnVec）。
 */
export function createTurnSessionStore({
	db, clock, getGateway, embedder, embeddingCfg, retrievalCfg,
	journal, life, getDiary, memoryScopeChannelId, ownerOf, UNKNOWN_OWNER, hasMountedSection
}) {
	/** @type {Map<string, any>} */
	const sessions = new Map();

	function prefetchVec(sp, excludePrivate = false, channelId) {
		if (sp.ownerId === UNKNOWN_OWNER || sp.searchQuery === '') return Promise.resolve();
		const query = sp.searchQuery;
		return vectorRanks({
			db, embedder, characterId: 'feiyu', ownerId: sp.ownerId, query, embeddingCfg: embeddingCfg(), excludePrivate, channelId, channelScope: retrievalCfg().channelScope, now: clock.now()
		}).then((vec) => {
			if (sp.searchQuery === query) { sp.vec = vec; sp.vecQuery = query; }
		}).catch(() => { /* fail-open */ });
	}

	/** 网关在把一批 QQ 消息 / 主动触发递进会话之前调用：登记本轮说话人、预取向量、取到期约定。 */
	function beginTurn(sessionId, { channel: ch, channelId, replyChannel, speakers, workspacePath, backlog = [], interject = false, mentioned = false, voiceIn = false, proactive = false, desktop = false, hint = '' }) {
		const gateway = getGateway();
		const diary = getDiary();
		const recentLines = journal.recent(channelId, 4);
		// 距上次说话多久：必须在本轮 journal.add **之前**取，否则 lastAt 刚被刷新成"现在"
		const lastSpokeAt = journal.lastSpokeAt(channelId);
		const idleMs = lastSpokeAt > 0 ? Math.max(0, Date.now() - lastSpokeAt) : null;
		const sp = (speakers ?? []).map((s) => ({
			ownerId: ownerOf(s.person), person: s.person ?? null, userId: String(s.userId ?? ''),
			displayName: s.displayName || s.person?.display_name || '对方',
			query: String(s.text ?? ''), vec: null, vecQuery: ''
		}));
		for (const one of sp) one.searchQuery = proactive ? one.query : composeQuery(one.query, recentLines);
		// 真的有人说话才进聊天日志（主动开口的触发理由、DSH 主会话不算）
		if (!proactive && ch !== 'dsh' && channelId) {
			for (const one of sp) journal.add(channelId, { who: one.displayName, ownerId: one.ownerId === UNKNOWN_OWNER ? null : one.ownerId, text: one.query });
		}
		const dueReasons = [];
		const prefetches = [];
		for (const one of sp) {
			if (one.ownerId === UNKNOWN_OWNER) continue;
			// #221：硬插回合（proactive）不把别的待办标 surfaced，只在真正有人开口的那轮顺口提起。
			if (!proactive) dueReasons.push(...life.surfacePendingFor(one.ownerId, { channelId: memoryScopeChannelId({ channelId, _sid: String(sessionId) }, isGroupSessionChannel(ch)) }));
			if (!proactive) one.moodFresh = markMoodSaid(db, one.ownerId, clock.now());
			prefetches.push(prefetchVec(one, isGroupSessionChannel(ch), memoryScopeChannelId({ channelId, _sid: String(sessionId) }, isGroupSessionChannel(ch))));
		}
		// 昨晚日记话题只在真正聊上的那一轮提示一次，避免连续几十轮重复注入
		let diaryTopics = [];
		const knownBegin = sp.filter((one) => one.ownerId !== UNKNOWN_OWNER);
		if (!isGroupSessionChannel(ch) && knownBegin.length === 1 && diary) {
			const nowV = clock.now();
			diaryTopics = diary.topicsFor(knownBegin[0].ownerId, nowV, { skipShown: true });
			if (diaryTopics.length > 0) diary.markTopicsShown(knownBegin[0].ownerId, nowV);
		}
		const vecReady = prefetches.length > 0 ? Promise.allSettled(prefetches).then(() => {}) : Promise.resolve();
		sessions.delete(String(sessionId));
		// replyChannel：这一轮的回复最终落到哪个通道（#78 第 3 步「一律回 QQ」时跟进来的通道不一样）。
		sessions.set(String(sessionId), {
			channel: ch, channelId, replyChannel: replyChannel || channelId, speakers: sp, dueReasons, diaryTopics, workspacePath: workspacePath ?? '',
			atReal: Date.now(), backlog, interject, mentioned, voiceIn, desktop, proactiveHint: String(hint ?? ''), recalled: [], recentLines, idleMs, rewriteNudge: !proactive && channelId ? (gateway?.consumeRewriteNudge?.(channelId) ?? '') : '',
			vecReady,
			// 动态页据此区分「瞬态块没跑」「认不出说话人」「跑了但没召回到」（#78）
			recalledAt: 0,
			speakerUnknown: sp.length > 0 && sp.every((x) => x.ownerId === UNKNOWN_OWNER)
		});
		if (sessions.size > 500) sessions.delete(sessions.keys().next().value);
		// #534 ①-D：本轮已见真实轮来源（beginTurn 皆经守卫链）——武装，允许冻结。
		const liveTurn = gateway?.turns?.get(String(sessionId));
		if (liveTurn !== undefined) liveTurn._turnArmed = true;
		return vecReady;
	}

	/** #534 ①-A：轮次结束——sessions 登记打过期标记（sendReply 仍要读，#78），sessionFor 见标记即弃用、转 DB 重建。 */
	function endTurn(sessionId) {
		const gateway = getGateway();
		const key = String(sessionId);
		const hit = sessions.get(key);
		if (hit === undefined) return;
		hit.expiredAtTurnEnd = Date.now();
		// 空槽哨兵（#534 ①-C fail-closed）：不回退残留/row（共享会话 row=QQ），用未知/无人说话视图顶住。
		const liveTurn = gateway?.turns?.get(key);
		if (isAwaitingTurnSource(liveTurn)) {
			liveTurn._awaitingTurnSource = true;
			sessions.set(key, { ...hit, channelId: '', speakers: [], expiredAtTurnEnd: hit.expiredAtTurnEnd, _awaitingTurnSource: true });
		}
	}

	/** 插件重启后会话 Map 是空的：从 chat_session 映射重建（私聊能认出人，群里只知道是哪个群）。 */
	function sessionFor(sessionId) {
		if (sessionId === undefined || sessionId === null || sessionId === '') return undefined;
		const gateway = getGateway();
		const key = String(sessionId);
		// 抖音会话一律当成「认不出说话人」：昵称和 senderId 都不能作为身份证据。
		const douyinView = (channelId) => ({
			channel: sessionChannelOf(channelId), channelId, speakers: [],
			workspacePath: gateway?.chatForSession(key)?.workspace_path ?? gateway?.workspacePath() ?? ''
		});
		const liveTurn = gateway?.turns?.get(key);
		const activeChannel = liveTurn?.channelId;
		// #534 ①-C fail-closed：仅非桌面空槽返回未知/无人说话占位；桌面打字轮（dshTyped）走下方 sessions/DB。
		if (isAwaitingTurnSource(liveTurn)) {
			return {
				channel: '', channelId: '', speakers: [],
				workspacePath: gateway?.chatForSession(key)?.workspace_path ?? gateway?.workspacePath() ?? '',
				atReal: Date.now(), _awaitingTurnSource: true
			};
		}
		if (activeChannel && platformOf(activeChannel) === 'douyin') return douyinView(activeChannel);
		const hit = sessions.get(key);
		// #534 ①-C：已结束轮次的登记跳过，回退下面的 DB 重建。
		if (hit !== undefined && hit.expiredAtTurnEnd === undefined) return platformOf(hit.channelId) === 'douyin' ? douyinView(hit.channelId) : hit;
		const row = gateway?.chatForSession(key);
		if (!row) return undefined;
		const [kind, id] = splitChannelId(row.channel_id);
		const person = kind === 'private' ? findPersonByQq(db, id) : kind === 'bili' ? findPersonByBili(db, id) : null;
		const rebuilt = {
			channel: sessionChannelOf(row.channel_id), channelId: row.channel_id,
			speakers: person !== null ? [{ ownerId: ownerOf(person), person, userId: id, displayName: person.display_name, query: '', searchQuery: '', vec: null, vecQuery: '' }] : [],
			dueReasons: [], workspacePath: row.workspace_path, atReal: Date.now()
		};
		sessions.set(key, rebuilt);
		return rebuilt;
	}

	/** 这一轮瞬态块里召回了哪些记忆（"动态"里显示"她想起了什么"，区分 notMounted / noSession）。 */
	function recallInfo(sessionId, turnState) {
		const gateway = getGateway();
		const key = String(sessionId);
		const se = sessions.get(key);
		const st = turnState ?? gateway?.turns?.get(key);
		const turnAt = Number(st?.recalledAt ?? 0);
		const at = Math.max(turnAt, Number(se?.recalledAt ?? 0));
		const isOurs = gateway?.chatForSession(key) != null;
		const miss = at > 0 ? '' : (isOurs ? 'noSession' : (!hasMountedSection(key) ? 'notMounted' : 'noSession'));
		return { memories: se?.recalled ?? [], at, unknown: se?.speakerUnknown === true, miss };
	}

	return { sessions, beginTurn, endTurn, sessionFor, recallInfo, awaitTurnVec };
}

/**
 * 构造联网查询配置、宿主能力探测与当日次数统计门面（#26）。
 */
export function createWebSearchFacade({ ctx, db, getConfig, getGateway, getWebFetch, OWN_WEB_TOOL }) {
	const webConfig = () => webSearchConfig(getConfig().tools?.web ?? {});
	let hostWebSeen = Number(getKv(db, 'web.hostSeen', 0)) || 0;
	const markHostWebSeen = () => {
		if (Date.now() - hostWebSeen < 3600_000) return;
		hostWebSeen = Date.now();
		setKv(db, 'web.hostSeen', hostWebSeen);
	};
	const hostWebState = () => {
		try { if (typeof ctx.tools?.get === 'function' && ctx.tools.get('web_search') !== undefined) return 'found'; } catch { /* 当查不到 */ }
		return hostWebSeen > 0 ? 'seen' : 'unknown';
	};
	const hostWebAvailable = () => hostWebState() !== 'unknown';
	const hasWebTools = () => {
		const w = webConfig();
		return w.provider === 'host' ? true : ownSearchReady(w);
	};
	const webToolName = () => (webConfig().provider === 'host' ? 'web_search' : OWN_WEB_TOOL);
	const runWebSearch = async (query, { signal, count } = {}) => webSearch(webConfig(), query, {
		fetchImpl: (...args) => (getWebFetch() ?? globalThis.fetch)(...args), signal, count
	});
	const webDayKey = () => `web.count.${new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)}`;
	const webUsedToday = () => Number(getKv(db, webDayKey(), 0)) || 0;
	const webToolsReady = () => {
		const w = webConfig();
		return w.enabled && hasWebTools() && webUsedToday() < w.perDay;
	};
	const countWebUse = (sessionId, name) => {
		setKv(db, webDayKey(), webUsedToday() + 1);
		const gateway = getGateway();
		gateway?.note('web', { channelId: gateway.bound.get(String(sessionId))?.channel_id ?? '', reason: name === 'web_fetch' ? '打开了一个网页' : '上网查了一下' });
	};
	return { webConfig, markHostWebSeen, hostWebState, hostWebAvailable, hasWebTools, webToolName, runWebSearch, webToolsReady, webUsedToday, countWebUse };
}

/**
 * 启动后延迟 20 秒补一次「老表情包标签」（不阻塞启动，失败 24h 冷却）。
 */
export function scheduleStickerBackfill({ ctx, db, stickersBox, getGateway, embeddingCfg, visionTag, embedder, log, delayMs = 20_000 }) {
	const STICKER_BACKFILL_REV = 1;
	ctx.effect(() => {
		const timer = setTimeout(() => {
			void (async () => {
				try {
					if ((Number(getKv(db, 'stickers.backfilled', 0)) || 0) >= STICKER_BACKFILL_REV) return;
					if (Date.now() - (Number(getKv(db, 'stickers.backfillFailedAt', 0)) || 0) < 24 * 3600_000) return;
					const ws = getGateway()?.workspacePath?.() ?? '';
					if (ws === '') return;
					const ecfg = embeddingCfg();
					const canEmbed = ecfg.enabled !== false && String(ecfg.baseURL ?? '') !== '';
					const r = await stickersBox.backfillTags({
						workspacePath: ws, vision: visionTag,
						embedder: canEmbed ? embedder : null,
						opts: { limit: 40, model: String(ecfg.model ?? '') }
					});
					if (r.tagged > 0) { setKv(db, 'stickers.backfilled', STICKER_BACKFILL_REV); setKv(db, 'stickers.backfillFailedAt', 0); }
					else if (r.total > 0) setKv(db, 'stickers.backfillFailedAt', Date.now());
					log('info', `[fish-soul] 表情包补标签：${r.tagged} 张打上、${r.skipped} 张跳过（共 ${r.total}）`);
				} catch (error) {
					log('warn', `[fish-soul] 表情包补标签失败：${String(error instanceof Error ? error.message : error)}`);
				}
			})();
		}, delayMs);
		timer.unref?.();
		return () => clearTimeout(timer);
	}, 'dsh-fish-soul: sticker backfill');
}
