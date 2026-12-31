/**
 * mood-guard.js —— 情绪状态机的一道闸 + 提示词护栏（PR3）。
 *
 * 借鉴 anima-brain 的 emotion.py（常量 + 公式都在代码里，真读过的）：
 *   每轴每天的总绝对位移上限 0.12、档位滞回 0.035 ——
 *   挡的都是「同一个话题反复刷让数值滚雪球」和「卡在档位边界反复横跳」。
 *
 * 我们的 mood 是离散标签 + intensity 1~3 + 12h 半衰，不是 PAD 坐标，
 * 所以两个常数不能直接搬数值，只能搬**结构**：
 *
 *   我们只保留**一条**：每日翻转次数上限 —— 一天最多换 4 次标签。
 *   挡的是「开心→委屈→开心→委屈」这种横跳，不是「情绪变强」。
 *
 *   🔴 为什么没有「按强度滞后」那道：既有契约（smoke-v09）要求
 *      同一个 now 下 开心(满格) → 委屈 必须能翻，而且翻完 markMoodSaid
 *      要重新返回 true。那是「模型判断了就是判断了」，是她的主体性。
 *      第一版按 anima-brain 的强度滞后带写（新强度 > 旧残温 × 1.5），
 *      直接打挂那条契约 —— 而且不是测试过时，是我理解的边界错了。
 *
 *   ② 每日翻转次数上限：一天最多换 4 次标签。
 *      挡的是「开心→委屈→开心→委屈」这种横跳，不是「情绪变强」——
 *      同标签叠加（余温加深）是既有契约，不能被这道闸压。
 *
 * 这两道都是**写入侧**的闸，读侧 getMood 不变（衰减照旧）。
 */
import { getKv, setKv } from './db.js';

export const MOOD_FLIPS_PER_DAY = 4;

/** UTC+8 的日期串（和日记 / 周记同一套时区约定）。 */
export function moodDayOf(ms) {
	return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

/**
 * 判「这次还能不能换标签」的第二个闸：**一天最多翻几次**。
 *
 * 🔴 这里不能写成「每日位移上限」。既有契约（smoke-persona）要求
 *    同一种情绪又来会叠加 1 → 3 → 3 —— 那是「余温加深」，是既有设计，
 *    拿位移上限去压它直接打挂那条测试。
 *
 * 真正要挡的是**反复翻转**（开心→委屈→开心→委屈），不是「情绪变强」。
 * 所以闸② 数的是「今天换了几次标签」，不是「涨了几格强度」。
 *
 * @param {{day:string, flips:number}|null} today 当天的翻转记录
 * @param {number} now 当前虚拟时间
 * @returns {{ok:true, day:string, flips:number}|{ok:false, day:string, flips:number, reason:string}}
 */
export function canFlipToday(today, now) {
	const day = moodDayOf(now);
	const flips = today?.day === day ? Number(today.flips ?? 0) : 0;
	if (flips >= MOOD_FLIPS_PER_DAY) {
		return { ok: false, day, flips, reason: `今天已经翻过 ${flips} 次了，上限 ${MOOD_FLIPS_PER_DAY}` };
	}
	return { ok: true, day, flips };
}

/**
 * 提示词护栏（借鉴 anima-brain 的 emotion.py::note）。
 *
 * 原文：「This is fictional character state, not evidence about the user's feelings.
 *        Character mood must never make the response dismissive during user vulnerability.」
 *
 * 为什么我们的提示词里需要它：这个项目踩过 #75 / #76 两次「虚构内容顺着
 * 提示词变假事实」—— 状态注记不写清「这是你自己的状态，不是对方的证据」，
 * 模型就会把「我现在在生气」推成「他惹我生气了」这个事实，而它会进记忆。
 *
 * 第二句对应真实风险：她在生气时收到对方说「我最近不太好」，
 * 绝不能回「我现在心情不好，你先别烦我」。
 */
export const MOOD_STATE_GUARD = '（这些只是你自己的状态，不是对方情绪的证据，别据此推断对方；对方在说难受、委屈、撑不住这类脆弱的话时，不许敷衍，也不许拿你自己的心情当理由）';

const DAILY_MOOD_TONE_CHECK_MS = 3600_000;

/** 与 soul-memory.js getMood 一致的 12h 半衰判定（避免循环引用）。 */
function activeMoodFrom(raw, now) {
	if (!raw || typeof raw.label !== 'string' || raw.label === '') return null;
	const level = Number(raw.intensity ?? 1) * Math.pow(0.5, Math.max(0, now - Number(raw.at ?? now)) / (12 * 3600_000));
	if (level < 0.75) return null;
	return { label: raw.label, reason: String(raw.reason ?? ''), level: Math.round(level * 10) / 10, at: raw.at };
}

/**
 * 读取当天持续生效的心情基调记录（kv: `daily.moodTone.<date>`）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} date
 */
export function getDailyMoodTone(db, date) {
	if (!date) return null;
	const v = getKv(db, `daily.moodTone.${date}`, null);
	if (!v || typeof v !== 'object' || v.date !== date) return null;
	return v;
}

/**
 * 解析并持久化当天持续生效的心情基调：
 * - `day.plan_json.dailyMoodTone` 始终保留为 `baseTone`（今早起调），不被覆盖；
 * - 一旦出现新情绪事件（`rawMood.at` / 标签 / 原因变化），立即更新为 `source: 'mood'`；
 * - 情绪衰减归零（`getMood` 返回 `null`）后，同一天内保持上次情绪（`source: 'held'`），不回退到 `baseTone`；
 * - 没有新事件且距上次检查未满 1 小时时直接返回旧记录，避免反复写 kv。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{date: string, baseTone?: string, baseReason?: string, ownerId?: string, now?: number, force?: boolean}} opts
 */
export function resolveDailyMoodTone(db, { date, baseTone = '', baseReason = '', ownerId = 'user:master', now = Date.now(), force = false }) {
	const key = `daily.moodTone.${date}`;
	const rawMood = getKv(db, `mood.${ownerId}`, null);
	const activeMood = activeMoodFrom(rawMood, now);
	const prev = getDailyMoodTone(db, date);
	const resolvedBaseTone = baseTone || prev?.baseTone || '';
	const resolvedBaseReason = baseReason || prev?.baseReason || '';
	const rawMoodAt = Number(rawMood?.at || 0);
	const prevMoodAt = Number(prev?.moodAt || 0);
	const hasNewActiveMood = activeMood !== null && (
		rawMoodAt !== prevMoodAt
		|| activeMood.label !== prev?.tone
		|| String(activeMood.reason ?? '') !== String(prev?.reason ?? '')
	);
	const moodFromToday = Number.isFinite(Number(prev?.moodAt))
		&& Number(prev?.moodAt) > 0
		&& moodDayOf(Number(prev.moodAt)) === date;

	if (prev && prev.date === date && !force
		&& (now - Number(prev.checkedAt || 0) < DAILY_MOOD_TONE_CHECK_MS)
		&& !hasNewActiveMood
		&& (prev.source !== 'base' || prev.baseTone === resolvedBaseTone)) {
		return prev;
	}

	let next;
	if (activeMood !== null) {
		const moodAt = Number(activeMood.at ?? now);
		next = {
			date,
			baseTone: resolvedBaseTone,
			baseReason: resolvedBaseReason,
			tone: activeMood.label,
			reason: String(activeMood.reason ?? ''),
			source: 'mood',
			at: moodAt,
			checkedAt: now,
			moodAt
		};
	} else if (prev && prev.date === date && prev.tone && moodFromToday && (prev.source === 'mood' || prev.source === 'held')) {
		next = {
			date,
			baseTone: resolvedBaseTone,
			baseReason: resolvedBaseReason,
			tone: prev.tone,
			reason: String(prev.reason ?? ''),
			source: 'held',
			at: prev.at ?? now,
			checkedAt: now,
			moodAt: prev.moodAt ?? null
		};
	} else {
		next = {
			date,
			baseTone: resolvedBaseTone,
			baseReason: resolvedBaseReason,
			tone: resolvedBaseTone,
			reason: resolvedBaseReason,
			source: 'base',
			at: prev?.date === date ? (prev.at ?? now) : now,
			checkedAt: now,
			moodAt: null
		};
	}
	setKv(db, key, next);
	return next;
}
