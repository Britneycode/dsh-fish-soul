// 「此刻状态」这一行怎么拼 —— 抽成纯函数才测得动。
//
// 为什么要带星期和「距上次说话多久」：
//   原来这行只有「虚拟时间 2026-11-19 18:11」，她能读出几点，但读不出「周几」和
//   「上一条是 5 分钟前还是 3 天前」。前者让「周末」「周一上班」这类话题无从接起，
//   后者让「好久不见」永远不出现 —— 两处都是上下文里从来没有过的信息。
//
// 参考过的做法（2026-11-19 调研）：
//   - SillyTavern：`{{weekday}}` + `{{idleDuration}}`（明确是「距最后一条**用户**消息」）
//   - AstrBot：「现实世界时间感知」附带日期、时间、时区、星期
//   - MaiBot：只给 `当前时间：YYYY-MM-DD HH:MM:SS`
//   ⇒ 星期取前两家的做法，idleDuration 取 SillyTavern 的语义，MaiBot 那套我们已有。
//
// 时间戳一律放在瞬态块里，**不进 system 段** —— 秒级时间戳进稳定前缀会让每一轮
// 缓存全部失效（DESIGN-fish-soul.md 的注入位置约束也是同一条）。

const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 同一段对话里报「刚才」是噪音，短于这个数整段不写。经验阈值，跟主动开口的护栏无关。 */
export const IDLE_SILENT_MS = 30 * 60_000;
/** 再久也只是「很久没说话」，具体几天没有信息量。 */
const IDLE_CAP_DAYS = 7;

/** #380 提示词里「虚拟时间」的显示档位。auto = 原行为；date = 只给日期；minute = 精确到分钟。 */
export const TIME_DISPLAY_MODES = Object.freeze(['auto', 'date', 'minute']);

/** 角色时区（UTC+8）下的星期名。只认 YYYY-MM-DD；认不出返回空串（不猜）。 */
export function weekdayOf(dateStr) {
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr ?? ''));
	if (m === null) return '';
	const y = Number(m[1]);
	const mo = Number(m[2]);
	const d = Number(m[3]);
	if (mo < 1 || mo > 12 || d < 1 || d > 31) return '';
	return WEEKDAY[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()] ?? '';
}

/**
 * 「距上次说话多久」的人话。null = 不值得说（同一个话头里，说了是噪音）。
 */
export function idleLabel(ms) {
	if (!Number.isFinite(ms) || ms < IDLE_SILENT_MS) return null;
	const min = Math.floor(ms / 60_000);
	if (min < 60) return `${min} 分钟`;
	const hour = Math.floor(min / 60);
	if (hour < 24) return `${hour} 小时`;
	const day = Math.floor(hour / 24);
	if (day >= IDLE_CAP_DAYS) return '很久';
	return `${day} 天`;
}

/**
 * 提示词里虚拟时间怎么写（#380）。
 *   auto   = 原行为：常态对齐 30 分钟粒度，问到具体时间时给原始值（含秒）
 *   date   = 只显示日期，不显示时间
 *   minute = 精确到分钟（去掉秒）
 * 认不出的档位按 auto 处理 —— 配置文件被手改坏时不能把「undefined」喂给模型。
 */
export function formatPromptTime(iso, mode = 'auto', needExactTime = false) {
	const s = String(iso ?? '');
	const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(s);
	if (m === null) return s;
	if (mode === 'date') return m[1];
	if (mode === 'minute') return `${m[1]} ${m[2]}:${m[3]}`;
	if (needExactTime) return s;
	return `${m[1]} ${m[2]}:${Number(m[3]) < 30 ? '00' : '30'}`;
}

/**
 * 主动开口 / 定时任务的「现在是 …」前缀（#380）。
 * auto 保持原来的精确到分钟（这个位置以前就是 slice(0,16)）；date 只给日期；
 * minute 同样到分钟。问句标志固定 false —— 这不是回答用户提问，是唤醒文案。
 */
export function nowLabelText(iso, mode = 'auto', suppressTime = false) {
	if (suppressTime) return '';
	return `现在是 ${formatPromptTime(iso, mode === 'date' ? 'date' : 'minute', false)}`;
}

/**
 * 宿主自带的 runtime context（环境 / 时间）要不要屏蔽。
 * 老规则：只有受限会话（没放开工具的）才屏蔽。主人把 tools.sessionAllow 设成 master
 * 之后，主人私聊不再受限 ⇒ 宿主时间照常注入（#380 评论要的就是这里也能单独关掉）。
 */
export function hostContextSuppressed({ configured = false, channelId = '', sessionOpen = false } = {}) {
	return configured === true || !(channelId && sessionOpen);
}

/**
 * 拼「此刻状态」那一行。
 *
 * @param {object} p
 * @param {string} p.virtualIsoLocal 角色时区的「YYYY-MM-DD HH:MM:SS」
 * @param {string} [p.weekday] 星期名，空就不写
 * @param {number|null} [p.idleMs] 距对方上次说话的真实毫秒，null/过短就不写
 * @param {string|null} [p.tone] 当日基调（兼容旧快照）
 * @param {string|null} [p.activeTone] 持续生效的当前心情
 * @param {string|null} [p.baseTone] 今早起调
 * @param {string|null} [p.activeSource] activeTone 来源（mood / held / base）
 * @param {object|null} [p.slot] 当前时段 {range, availability, activity}
 * @param {boolean} [p.scheduleEnabled] 日程开关（#196）；false 时基调和日程整段不注入
 */
export function stateLineText({ virtualIsoLocal, weekday = '', idleMs = null, tone = null, activeTone = null, baseTone = null, activeSource = null, slot = null, scheduleEnabled = true, suppressTime = false }) {
	const parts = suppressTime ? [] : [`虚拟时间 ${virtualIsoLocal}${weekday ? `（${weekday}）` : ''}`];
	const idle = idleLabel(idleMs);
	if (idle !== null) parts.push(`距上次说话 ${idle}`);
	if (scheduleEnabled) {
		const effectiveBase = baseTone ?? tone ?? null;
		const effectiveActive = activeTone ?? null;
		const showActiveMood = Boolean(effectiveActive) && (
			activeSource === 'mood'
			|| activeSource === 'held'
			|| (Boolean(effectiveBase) && effectiveActive !== effectiveBase)
		);
		if (showActiveMood) {
			parts.push(`现在心情 ${effectiveActive}`);
			if (effectiveBase && effectiveBase !== effectiveActive) parts.push(`今早起调 ${effectiveBase}`);
		} else {
			parts.push(`基调 ${(effectiveActive || tone) || '未生成'}`);
		}
		if (slot) parts.push(`时段 ${slot.range ?? ''}（${slot.availability ?? '?'}）她今天大概这么打算：${slot.activity ?? '未知'}`);
		else parts.push('今天没排日程');
	}
	return parts.length === 0 ? '' : `[此刻状态] ${parts.join('；')}`;
}

/**
 * 从真实快照 / 会话组装「此刻状态」（#380）。index.js 的 stateLine 只是把
 * life 的当前值喂进来；把这层抽出来才测得到「时间档位真的改了显示」。
 *
 * @param {object} p
 * @param {object} p.snapshot life.stateSnapshot() 的结果
 * @param {object|null} [p.session] 本轮的会话登记（speakers / idleMs）
 * @param {string} [p.timeDisplay] auto / date / minute
 * @param {boolean} [p.scheduleEnabled] 日程开关（#196）
 * @param {boolean} [p.suppressTime] 独立时间开关（#446）；false 保持原时间显示
 */
export function stateLineFor({ snapshot, session = null, timeDisplay = 'auto', scheduleEnabled = true, suppressTime = false } = {}) {
	// 常态对话把虚拟时间对齐到 30 分钟粒度，只有问到具体几点/星期时才给精确分钟，
	// 且活跃对聊（<1 小时）不报细粒度空闲时长，避免宿主每轮判定变化而永久追加 system-reminder。
	const qText = (session?.speakers ?? []).map((s) => String(s.query ?? '')).join(' ');
	const needExactTime = /几点|时间|日期|几号|几月|星期|周几|礼拜/.test(qText);
	const rawIdle = session?.idleMs ?? null;
	return stateLineText({
		virtualIsoLocal: formatPromptTime(snapshot?.clock?.virtualIsoLocal, timeDisplay, needExactTime),
		weekday: weekdayOf(snapshot?.clock?.virtualDate),
		idleMs: rawIdle !== null && rawIdle >= 60 * 60_000 ? rawIdle : null,
		tone: snapshot?.today?.dailyMoodTone,
		activeTone: snapshot?.today?.activeMoodTone,
		baseTone: snapshot?.today?.baseMoodTone ?? snapshot?.today?.dailyMoodTone,
		activeSource: snapshot?.today?.activeMoodSource,
		slot: snapshot?.today?.currentSlot,
		scheduleEnabled,
		suppressTime
	});
}

/** #446：只移除宿主的 time-context，第三方 optional context 和消息原样保留。 */
export function registerHostTimeFilter(agentCtx, enabled, log) {
	if (!enabled || typeof agentCtx?.on !== 'function') return;
	try {
		agentCtx.on('system-prompt/assemble', async (_assembly, _context, next) => {
			const result = await next();
			if (!result || !Array.isArray(result.contexts)) return result;
			const contexts = result.contexts.filter((c) => c?.name !== 'time-context');
			return contexts.length === result.contexts.length ? result : { ...result, contexts };
		}, { prepend: true });
	} catch (error) {
		log('error', `[fish-soul] 宿主时间 context 过滤挂不上：${String(error instanceof Error ? error.message : error)}`);
	}
	try {
		agentCtx.on('agent/pre-step', async (_payload, next) => {
			const decision = await next();
			if (!decision || decision.kind === 'reject' || !Array.isArray(decision.messages)) return decision;
			const messages = decision.messages.filter((m) => m?.source?.kind !== 'time-context');
			return messages.length === decision.messages.length ? decision : { ...decision, messages };
		}, { prepend: true });
	} catch (error) {
		log('error', `[fish-soul] 宿主时间 pre-step 过滤挂不上：${String(error instanceof Error ? error.message : error)}`);
	}
}
