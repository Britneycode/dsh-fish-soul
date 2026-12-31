/**
 * memory-temporal.js —— 零 LLM 中文双时态查询解析与时间加权（角色时区 UTC+8）。
 *
 * 与 soul-memory.js 保持同一时区约定：TZ = 8 * 3600_000, DAY = 86_400_000。
 */

import { tokenizeForBm25 } from './segment.js';

const DAY_MS = 86_400_000;
const TZ_MS = 8 * 3600_000;

const CN_DIGITS = {
	'零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3,
	'四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9
};
const CN_WEEKDAY = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0 };

function utc8Parts(ms) {
	const d = new Date(Number(ms) + TZ_MS);
	return {
		year: d.getUTCFullYear(),
		month: d.getUTCMonth() + 1,
		day: d.getUTCDate(),
		weekday: d.getUTCDay(),
		hour: d.getUTCHours(),
		minute: d.getUTCMinutes(),
		second: d.getUTCSeconds()
	};
}

function isValidYmd(year, month, day) {
	if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
	if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
	const dt = new Date(Date.UTC(year, month - 1, day));
	return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function utc8StartOfDay(year, month, day) {
	if (!isValidYmd(year, month, day)) return null;
	return Date.UTC(year, month - 1, day) - TZ_MS;
}

function utc8MonthRange(year, month) {
	if (!Number.isInteger(year) || !Number.isInteger(month) || year < 1970 || year > 2100 || month < 1 || month > 12) {
		return null;
	}
	const start = Date.UTC(year, month - 1, 1) - TZ_MS;
	const nextYear = month === 12 ? year + 1 : year;
	const nextMonth = month === 12 ? 1 : month + 1;
	const end = Date.UTC(nextYear, nextMonth - 1, 1) - TZ_MS;
	return { start, end };
}

function utc8YearRange(year) {
	if (!Number.isInteger(year) || year < 1970 || year > 2100) return null;
	return {
		start: Date.UTC(year, 0, 1) - TZ_MS,
		end: Date.UTC(year + 1, 0, 1) - TZ_MS
	};
}

function utc8WeekStart(nowMs) {
	const p = utc8Parts(nowMs);
	const todayStart = utc8StartOfDay(p.year, p.month, p.day);
	const mondayOffset = (p.weekday + 6) % 7;
	return todayStart - mondayOffset * DAY_MS;
}

function parseCnOrArabicInt(raw) {
	const s = String(raw ?? '').trim();
	if (/^\d+$/.test(s)) return Number(s);
	if (s === '十') return 10;
	if (s.includes('十')) {
		const [left, right] = s.split('十');
		const tens = left === '' ? 1 : (CN_DIGITS[left] ?? NaN);
		const ones = right === '' ? 0 : (CN_DIGITS[right] ?? NaN);
		const val = tens * 10 + ones;
		return Number.isInteger(val) && val >= 0 ? val : null;
	}
	if (s.length === 1 && s in CN_DIGITS) return CN_DIGITS[s];
	return null;
}

function pushUnique(arr, value) {
	if (value && !arr.includes(value)) arr.push(value);
}

const NON_TEMPORAL_GANG = new Set([
	'刚好', '刚强', '刚硬', '刚才', '刚刚', '刚毅', '刚果', '刚性',
	'刚直', '刚烈', '刚健', '刚正', '刚愎', '刚猛', '刚柔', '刚巧'
]);

/**
 * 解析中文查询中的时间窗与历史演进意图（UTC+8）。
 * @param {string} query
 * @param {number} [nowVirtualMs]
 */
export function parseTemporalIntent(query, nowVirtualMs = Date.now()) {
	const text = String(query ?? '');
	const now = Number.isFinite(Number(nowVirtualMs)) ? Number(nowVirtualMs) : Date.now();
	const p = utc8Parts(now);
	const todayStart = utc8StartOfDay(p.year, p.month, p.day);

	const matchedCues = [];
	let isRolling = false;
	let rollingDays = null;
	let rangeStart = null;
	let rangeEnd = null;
	let historicalIntent = false;

	// 1. 历史演进词（可与显式时间范围共存）
	const histRe = /(以前住|以前在|以前是|换之前|改之前|搬之前|后来怎么变|以前|曾经|原来|原本|之前|最早|后来|变化)/g;
	for (const m of text.matchAll(histRe)) {
		historicalIntent = true;
		pushUnique(matchedCues, m[1]);
	}

	// 2. 滚动近期词
	const roll1Re = /(刚刚才|刚才|刚刚|方才)/g;
	for (const m of text.matchAll(roll1Re)) {
		isRolling = true;
		rollingDays = rollingDays === null ? 1 : Math.min(rollingDays, 1);
		pushUnique(matchedCues, m[1]);
	}
	// 用分词整词或「刚」前缀匹配（排除非时间复合词），既避免「金刚经 / 刚好 / 刚毅 / 刚果」误触发，又保留「我刚到 / 刚醒」。
	const segTokens = tokenizeForBm25(text).split(/\s+/);
	if (segTokens.some((tok) => tok === '刚' || (tok.startsWith('刚') && !NON_TEMPORAL_GANG.has(tok)))) {
		isRolling = true;
		rollingDays = rollingDays === null ? 1 : Math.min(rollingDays, 1);
		pushUnique(matchedCues, '刚');
	}
	const roll3Re = /(上次|上回|最近|近期)/g;
	for (const m of text.matchAll(roll3Re)) {
		isRolling = true;
		rollingDays = rollingDays === null ? 3 : Math.min(rollingDays, 3);
		pushUnique(matchedCues, m[1]);
	}

	// 3. 显式日历范围（从最具体到最宽泛匹配，取首个有效区间）
	const setRange = (start, end, cue) => {
		if (rangeStart !== null || start === null || end === null || end <= start) return false;
		rangeStart = start;
		rangeEnd = end;
		pushUnique(matchedCues, cue);
		return true;
	};

	// 3a. YYYY-MM-DD / YYYY/MM/DD / YYYY年M月D日/号（非法完整日期不得退化为整月）
	const fullDateMatch = text.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})[日号]?/);
	let invalidFullDate = false;
	if (fullDateMatch) {
		const y = Number(fullDateMatch[1]);
		const mo = Number(fullDateMatch[2]);
		const d = Number(fullDateMatch[3]);
		const s = utc8StartOfDay(y, mo, d);
		if (s !== null) setRange(s, s + DAY_MS, fullDateMatch[0]);
		else invalidFullDate = true;
	}

	// 3b. YYYY年M月 / YYYY-MM
	if (rangeStart === null && !invalidFullDate) {
		const ymMatch = text.match(/(\d{4})(?:年(\d{1,2})月(?!\d)|-(\d{1,2})(?!\d|[-/]))/);
		if (ymMatch) {
			const y = Number(ymMatch[1]);
			const mo = Number(ymMatch[2] ?? ymMatch[3]);
			const mr = utc8MonthRange(y, mo);
			if (mr) setRange(mr.start, mr.end, ymMatch[0]);
		}
	}

	// 3c0. 今年/去年/前年 M月D日/号（非法日期不得退化为整月或整年）
	if (rangeStart === null && !invalidFullDate) {
		const relYmdMatch = text.match(/(今年|去年|前年)(\d{1,2}|十[一二]?|[一二三四五六七八九])月(\d{1,2})[日号]/);
		if (relYmdMatch) {
			const offset = relYmdMatch[1] === '今年' ? 0 : (relYmdMatch[1] === '去年' ? -1 : -2);
			const mo = parseCnOrArabicInt(relYmdMatch[2]);
			const d = Number(relYmdMatch[3]);
			const s = mo !== null ? utc8StartOfDay(p.year + offset, mo, d) : null;
			if (s !== null) setRange(s, s + DAY_MS, relYmdMatch[0]);
			else invalidFullDate = true;
		}
	}

	// 3c. 今年M月 / 去年M月 / 前年M月（如「去年2月30日」非法日期不退化为整月）
	if (rangeStart === null && !invalidFullDate) {
		const relYmMatch = text.match(/(今年|去年|前年)(\d{1,2}|十[一二]?|[一二三四五六七八九])月(?!\d{1,2}[日号])/);
		if (relYmMatch) {
			const offset = relYmMatch[1] === '今年' ? 0 : (relYmMatch[1] === '去年' ? -1 : -2);
			const mo = parseCnOrArabicInt(relYmMatch[2]);
			const mr = mo !== null ? utc8MonthRange(p.year + offset, mo) : null;
			if (mr) setRange(mr.start, mr.end, relYmMatch[0]);
		}
	}

	// 3d. M月D日 / M月D号
	if (rangeStart === null && !invalidFullDate) {
		const mdMatch = text.match(/(?<!\d)(\d{1,2})月(\d{1,2})[日号]/);
		if (mdMatch) {
			const mo = Number(mdMatch[1]);
			const d = Number(mdMatch[2]);
			const s = utc8StartOfDay(p.year, mo, d);
			if (s !== null) setRange(s, s + DAY_MS, mdMatch[0]);
		}
	}

	// 3e. N天前（禁止截断 4 位及以上数字，如 1000天前 → 000天前）
	if (rangeStart === null) {
		const daysAgoMatch = text.match(/(?<!\d)(\d{1,4}|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])\s*天前/);
		if (daysAgoMatch) {
			const n = parseCnOrArabicInt(daysAgoMatch[1]);
			if (n !== null && n >= 0 && n <= 3650) {
				const s = todayStart - n * DAY_MS;
				setRange(s, s + DAY_MS, daysAgoMatch[0]);
			}
		}
	}

	// 3f. 今天 / 昨天 / 前天
	if (rangeStart === null) {
		if (/今天|今日/.test(text)) {
			const m = text.match(/今天|今日/);
			setRange(todayStart, todayStart + DAY_MS, m[0]);
		} else if (/昨天|昨日/.test(text)) {
			const m = text.match(/昨天|昨日/);
			setRange(todayStart - DAY_MS, todayStart, m[0]);
		} else if (/前天/.test(text)) {
			setRange(todayStart - 2 * DAY_MS, todayStart - DAY_MS, '前天');
		}
	}

	// 3g. 这周 / 本周 / 上周 / 下周（支持可选星期几）
	if (rangeStart === null) {
		const weekStart = utc8WeekStart(now);
		const weekMatch = text.match(/(这周|本周|这星期|本星期|这礼拜|上周|上星期|上礼拜|下周|下星期|下礼拜)([一二三四五六日天])?/);
		if (weekMatch) {
			const delta = weekMatch[1].startsWith('上') ? -7 : (weekMatch[1].startsWith('下') ? 7 : 0);
			if (weekMatch[2]) {
				const wd = CN_WEEKDAY[weekMatch[2]];
				const s = weekStart + (delta + ((wd + 6) % 7)) * DAY_MS;
				setRange(s, s + DAY_MS, weekMatch[0]);
			} else {
				setRange(weekStart + delta * DAY_MS, weekStart + (delta + 7) * DAY_MS, weekMatch[0]);
			}
		}
	}

	// 3h. 这个月 / 本月 / 上个月 / 上月 / N个月前
	if (rangeStart === null) {
		const monthsAgo = text.match(/(?<!\d)(\d{1,3}|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])\s*个月前/);
		const thisM = text.match(/这个月|本月/);
		const lastM = text.match(/上个月|上月/);
		if (monthsAgo) {
			const n = parseCnOrArabicInt(monthsAgo[1]);
			if (n !== null && n >= 0 && n <= 120) {
				const totalM = p.year * 12 + (p.month - 1) - n;
				const mr = utc8MonthRange(Math.floor(totalM / 12), (totalM % 12) + 1);
				if (mr) setRange(mr.start, mr.end, monthsAgo[0]);
			}
		} else if (thisM) {
			const mr = utc8MonthRange(p.year, p.month);
			if (mr) setRange(mr.start, mr.end, thisM[0]);
		} else if (lastM) {
			const prevY = p.month === 1 ? p.year - 1 : p.year;
			const prevM = p.month === 1 ? 12 : p.month - 1;
			const mr = utc8MonthRange(prevY, prevM);
			if (mr) setRange(mr.start, mr.end, lastM[0]);
		}
	}

	// 3i. 今年 / 去年 / 前年（非法具体日期不退化为整年）
	if (rangeStart === null && !invalidFullDate) {
		const yMatch = text.match(/今年|去年|前年/);
		if (yMatch) {
			const offset = yMatch[0] === '今年' ? 0 : (yMatch[0] === '去年' ? -1 : -2);
			const yr = utc8YearRange(p.year + offset);
			if (yr) setRange(yr.start, yr.end, yMatch[0]);
		}
	}

	const hasTemporal = Boolean(isRolling || (rangeStart !== null && rangeEnd !== null));
	return {
		hasTemporal,
		isRolling,
		rollingDays,
		rangeStart,
		rangeEnd,
		historicalIntent,
		matchedCues
	};
}

/**
 * 记忆的有效发生时间戳：优先 event_at，其次 valid_from，最后 created_at。
 * @param {Record<string, any>} row
 * @returns {number}
 */
export function memoryEffectiveTime(row) {
	if (!row || typeof row !== 'object') return 0;
	const eventAt = Number(row.event_at);
	if (Number.isFinite(eventAt) && eventAt > 0) return eventAt;
	const validFrom = Number(row.valid_from);
	if (Number.isFinite(validFrom) && validFrom > 0) return validFrom;
	const createdAt = Number(row.created_at);
	if (Number.isFinite(createdAt) && createdAt > 0) return createdAt;
	return 0;
}

/**
 * 根据时间意图与双时态区间计算排序加成系数（纯函数，永不返回 NaN）。
 * - 显式时间窗命中：精确 1.65，±2 天邻窗 1.2，否则 1.0；
 * - 滚动近期命中（rollingDays 内）：1.5；
 * - 历史演进查询 + status === 'superseded'（严禁 invalid_kind === 'corrected'）：1.35。
 * @param {Record<string, any>} row
 * @param {ReturnType<typeof parseTemporalIntent>} intent
 * @param {number} [nowVirtualMs]
 * @returns {number}
 */
export function temporalScoreBoost(row, intent, nowVirtualMs = Date.now()) {
	if (!row || typeof row !== 'object' || !intent || typeof intent !== 'object') return 1.0;

	const isCorrected = row.invalid_kind === 'corrected';
	const now = Number.isFinite(Number(nowVirtualMs)) ? Number(nowVirtualMs) : Date.now();
	const eff = memoryEffectiveTime(row);
	let boost = 1.0;

	if (intent.rangeStart !== null && intent.rangeEnd !== null && Number.isFinite(intent.rangeStart) && Number.isFinite(intent.rangeEnd)) {
		const rs = intent.rangeStart;
		const re = intent.rangeEnd;
		const validFromNum = Number(row.valid_from);
		const validToNum = row.valid_to === null || row.valid_to === undefined ? NaN : Number(row.valid_to);
		const rowStart = Number.isFinite(validFromNum) && validFromNum > 0 ? validFromNum : eff;
		const hasInterval = Number.isFinite(validToNum) && validToNum > 0 && rowStart > 0 && validToNum > rowStart;

		const exactEff = eff > 0 && eff >= rs && eff < re;
		const overlaps = hasInterval && rowStart < re && validToNum > rs;
		if (exactEff || overlaps) {
			boost = Math.max(boost, 1.65);
		} else if (eff > 0 && eff >= rs - 2 * DAY_MS && eff < re + 2 * DAY_MS) {
			boost = Math.max(boost, 1.2);
		}
	}

	if (intent.isRolling && Number.isFinite(intent.rollingDays) && intent.rollingDays > 0 && eff > 0) {
		const windowMs = intent.rollingDays * DAY_MS;
		if (eff <= now + DAY_MS && (now - eff) <= windowMs) {
			boost = Math.max(boost, 1.5);
		}
	}

	const isSuperseded = row.status === 'superseded' || (row.status === 'outdated' && (row.invalid_kind ?? 'superseded') === 'superseded');
	if (intent.historicalIntent && isSuperseded && !isCorrected) {
		boost = Math.max(boost, 1.35);
	}

	return Number.isFinite(boost) && boost > 0 ? boost : 1.0;
}

/**
 * 将事件日期文本转为 UTC+8 毫秒时间戳（无法解析时返回 null）。
 * 支持 YYYY-MM-DD、YYYY-MM、YYYY-MM-DDTHH:mm、M月D日、昨天/上周/下周三 等。
 * @param {string} text
 * @param {number} [nowVirtualMs]
 * @returns {number|null}
 */
export function parseEventDateText(text, nowVirtualMs = Date.now()) {
	const s = String(text ?? '').trim();
	if (s === '') return null;
	const now = Number.isFinite(Number(nowVirtualMs)) ? Number(nowVirtualMs) : Date.now();
	const p = utc8Parts(now);
	const todayStart = utc8StartOfDay(p.year, p.month, p.day);

	// ISO 日期时间：无时区后缀时按 UTC+8 解释
	const isoDt = s.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?$/);
	if (isoDt) {
		const y = Number(isoDt[1]);
		const mo = Number(isoDt[2]);
		const d = Number(isoDt[3]);
		const h = Number(isoDt[4]);
		const mi = Number(isoDt[5]);
		const sec = Number(isoDt[6] ?? 0);
		if (!isValidYmd(y, mo, d) || h > 23 || mi > 59 || sec > 59) return null;
		if (isoDt[7]) {
			const parsed = Date.parse(s.replace(' ', 'T'));
			return Number.isFinite(parsed) ? parsed : null;
		}
		return Date.UTC(y, mo - 1, d, h, mi, sec) - TZ_MS;
	}

	// YYYY-MM-DD / YYYY/MM/DD / YYYY年M月D日/号
	const ymd = s.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})[日号]?$/);
	if (ymd) {
		return utc8StartOfDay(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
	}

	// YYYY-MM / YYYY年M月
	const ym = s.match(/^(\d{4})[-/年](\d{1,2})月?$/);
	if (ym) {
		const mr = utc8MonthRange(Number(ym[1]), Number(ym[2]));
		return mr ? mr.start : null;
	}

	// M月D日/号
	const md = s.match(/^(\d{1,2})月(\d{1,2})[日号]?$/);
	if (md) {
		return utc8StartOfDay(p.year, Number(md[1]), Number(md[2]));
	}

	// 相对日
	if (s === '今天' || s === '今日') return todayStart;
	if (s === '昨天' || s === '昨日') return todayStart - DAY_MS;
	if (s === '前天') return todayStart - 2 * DAY_MS;
	if (s === '明天' || s === '明日') return todayStart + DAY_MS;
	if (s === '后天') return todayStart + 2 * DAY_MS;

	const daysRel = s.match(/^(\d{1,3}|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])\s*天(前|后)$/);
	if (daysRel) {
		const n = parseCnOrArabicInt(daysRel[1]);
		if (n !== null) return todayStart + (daysRel[2] === '前' ? -n : n) * DAY_MS;
	}

	// 上周/这周/本周/下周 [一二三四五六日天]?
	const weekRel = s.match(/^(上周|这周|本周|下周|上星期|这星期|本星期|下星期)([一二三四五六日天])?$/);
	if (weekRel) {
		const weekStart = utc8WeekStart(now);
		const delta = weekRel[1].startsWith('上') ? -7 : (weekRel[1].startsWith('下') ? 7 : 0);
		if (!weekRel[2]) return weekStart + delta * DAY_MS;
		const wd = CN_WEEKDAY[weekRel[2]];
		const offset = (wd + 6) % 7;
		return weekStart + (delta + offset) * DAY_MS;
	}

	// 月 / 年
	if (s === '这个月' || s === '本月') return utc8MonthRange(p.year, p.month)?.start ?? null;
	if (s === '上个月' || s === '上月') {
		const py = p.month === 1 ? p.year - 1 : p.year;
		const pm = p.month === 1 ? 12 : p.month - 1;
		return utc8MonthRange(py, pm)?.start ?? null;
	}
	if (s === '下个月' || s === '下月') {
		const ny = p.month === 12 ? p.year + 1 : p.year;
		const nm = p.month === 12 ? 1 : p.month + 1;
		return utc8MonthRange(ny, nm)?.start ?? null;
	}
	if (s === '今年') return utc8YearRange(p.year)?.start ?? null;
	if (s === '去年') return utc8YearRange(p.year - 1)?.start ?? null;
	if (s === '前年') return utc8YearRange(p.year - 2)?.start ?? null;

	return null;
}
