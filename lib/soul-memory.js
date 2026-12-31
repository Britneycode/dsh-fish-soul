// @ts-check
/**
 * soul-memory.js —— v0.8 人格与记忆的加强：
 *  - 记忆带相对时间（relTime）；
 *  - 聊天日志（ChatJournal）：每个聊天最近几轮（检索时补上下文）+ 待整理的一段；
 *  - 聊完自动记（ChatDigester）：一段聊天空下来后，一次模型调用提取事实 / 她自己说过的话 / 小结 / 好感和情绪，
 *    写入前和已有记忆比对（新增 / 替换 / 判过时 / 重复就刷新）；
 *  - 关系：阶段行为说明、好感度（久不联系会淡）、对每个人的短期情绪；
 *  - 结构化印象（称呼 / 生日 / 在哪 / 做什么 / 重要的人 / 喜欢 / 雷区 / 近况）与生日提醒；
 *  - 防跑偏：人设要点 + 试探检测。
 */
import { growthPromptPart, mergeGrowth } from './growth.js';
import { canFlipToday } from './mood-guard.js';
import { getKv, setKv, getProfile, setProfile } from './db.js';
import { parseLlmJson } from './llm.js';
import { tokenizeForBm25, splitKeywords } from './segment.js';
import { isGroupChannelId, sessionChannelOf, groupOwnerOf } from './gateway-util.js';
import { isSelfCapabilityClaim } from './capability.js';
import { renderPrompt } from './prompts.js';
import { isCalendarDate } from './time-util.js';
import { syncMemoryFtsRow, deleteMemoryFtsRow, searchMemoryFts } from './memory-fts.js';
import { parseEventDateText } from './memory-temporal.js';
import { upsertEntity, linkMemoryEntity, upsertEntityRelation, linkMemories } from './memory-graph.js';

const DAY = 86_400_000;
const TZ = 8 * 3600_000;
const roleDay = (ms) => Math.floor((ms + TZ) / DAY);

/**
 * 真实日历日（UTC+8）。
 * 「源消息 id」的幂等键要用它 —— QQ 的消息号会跨天复用，虚拟钟（FISH_TIME_SCALE）
 * 不能当日历用：虚拟时间过了一天，真实世界可能才过了一分钟。
 */
export const realDayOf = (ms) => new Date(Number(ms) + TZ).toISOString().slice(0, 10);

/**
 * 「当时没回」幂等键用的真实日历日：优先取**源消息的发送时刻**，不是处理它的时刻。
 * 同一条 QQ 消息隔天重放仍是同一天的消息；只有缺时间戳时才退回当前真实时刻。
 */
export function unansweredDayOf(msg, nowMs) {
	const at = Number(msg?.timeMs);
	// nowMs 缺失/非数 ⇒ 退回当前真实时刻（new Date(NaN).toISOString() 会抛 RangeError）。
	const fb = Number(nowMs);
	const fallback = Number.isFinite(fb) && fb > 0 ? fb : Date.now();
	return realDayOf(Number.isFinite(at) && at > 0 ? at : fallback);
}

// ───────────────────────── 时间 ─────────────────────────

/**
 * 角色时区里这个时刻属于一天中的哪一段。
 *
 * 为什么要这个：`relTime` 以前只给「今天 / 昨天」，同一天里早中晚全糊成一个词 ——
 * 她分不清「今天早上说的」和「刚才说的」，也接不上「今晚」「中午」这类话题。
 *
 * @param {number} ms
 * @returns {string} 凌晨 / 早上 / 上午 / 中午 / 下午 / 傍晚 / 晚上 / 深夜
 */
export function daySlot(ms) {
	if (!Number.isFinite(ms)) return '';
	const h = new Date(ms + TZ).getUTCHours();
	if (h < 5) return '凌晨';
	if (h < 8) return '早上';
	if (h < 12) return '上午';
	if (h < 13) return '中午';
	if (h < 17) return '下午';
	if (h < 19) return '傍晚';
	if (h < 23) return '晚上';
	return '深夜';
}

/**
 * 相对时间（角色时区 UTC+8）：刚才 / 今天上午 / 昨天下午 / 前天晚上 / 4 天前 / 2 周前 / 2025年3月。
 *
 * 今天、昨天、前天都带时段（早中晚）；3 天以前只给「几天前」——
 * 那已经够用了，加上时段只会让标签变长而不增加信息。
 */
export function relTime(ms, now) {
	if (!Number.isFinite(ms) || !Number.isFinite(now)) return '';
	const d = roleDay(now) - roleDay(ms);
	if (d <= 0) return now - ms < 3600_000 ? '刚才' : `今天${daySlot(ms)}`;
	if (d === 1) return `昨天${daySlot(ms)}`;
	if (d === 2) return `前天${daySlot(ms)}`;
	if (d < 7) return `${d} 天前`;
	if (d < 30) return `${Math.floor(d / 7)} 周前`;
	if (d < 60) return '1 个多月前';
	if (d < 365) return `${Math.floor(d / 30)} 个月前`;
	const t = new Date(ms + TZ);
	return `${t.getUTCFullYear()}年${t.getUTCMonth() + 1}月`;
}

export const KIND_LABEL = { fact: '事实', event: '事件', feeling: '感受', episode: '聊过', diary: '日记', weekly: '周记' };

/**
 * 角色时区里「今天是几月几号星期几」，给整理记忆用的提示词。
 *
 * #167 的真根因：整理记忆的提示词里只有相对时间（「刚才 / 昨天 / 3 天前」，来自 relTime），
 * 模型要写绝对日期就只能自己猜 ⇒ 今天 20 号，记忆正文里写成 19 号。
 * 年 / 月 / 日 / 星期都要给全：缺了星期，它也编得出"周三"。
 *
 * @param {number} ms 虚拟钟（角色时间）
 * @returns {string} 例如「2026年11月20日 星期五」
 */
export function roleDayLabel(ms) {
	const t = new Date(Number(ms) + TZ);
	const y = t.getUTCFullYear();
	const m = t.getUTCMonth() + 1;
	const d = t.getUTCDate();
	const w = '日一二三四五六'[t.getUTCDay()];
	return `${y}年${m}月${d}日 星期${w}`;
}

// ───────────────────────── 关系 ─────────────────────────

export const STAGES = ['stranger', 'acquaintance', 'friend', 'close'];
export const STAGE_LABEL = { stranger: '陌生人', acquaintance: '认识', friend: '朋友', close: '很熟' };
const STAGE_MIN = { stranger: 0, acquaintance: 20, friend: 45, close: 75 };
const STAGE_BASE = { stranger: 10, acquaintance: 30, friend: 55, close: 80 };
export const DEFAULT_STAGE_STYLES = {
	stranger: '客气有分寸，不装熟、不追问隐私，话短一点；对方主动示好再慢慢放开。',
	acquaintance: '友好自然，可以开点小玩笑、接对方说过的事，别太黏。',
	friend: '说话随意，会吐槽、会主动分享自己的事，记得对方的近况并顺口问起。',
	close: '亲近放松，可以撒娇、互损、聊心事；对方情绪不好时多关心。'
};

export function stageStyle(stage, overrides = {}) {
	const s = STAGES.includes(stage) ? stage : 'stranger';
	const o = typeof overrides?.[s] === 'string' ? overrides[s].trim() : '';
	return o || DEFAULT_STAGE_STYLES[s];
}

export const stageBase = (stage) => STAGE_BASE[stage] ?? 10;
const clampA = (n) => Math.max(0, Math.min(100, Math.round(n * 10) / 10));

/** 当前好感（0–100）：没设过按阶段给基础值；离上次结算超过 14 天，每天淡 0.5（最多淡 25）。 */
export function effectiveAffinity(person, now) {
	if (!person) return 0;
	const stage = STAGES.includes(person.relation_stage) ? person.relation_stage : 'stranger';
	const base = Number.isFinite(person.affinity) && person.affinity !== null ? person.affinity : STAGE_BASE[stage];
	const since = Number(person.affinity_at ?? person.prev_seen_at ?? person.last_seen_at ?? now);
	const idleDays = (now - since) / DAY - 14;
	const fade = person.canonical_id === 'master' || idleDays <= 0 ? 0 : Math.min(25, idleDays * 0.5);
	return clampA(base - fade);
}

/**
 * 结算好感（聊完 / Dream 时）：先把久不联系淡掉的部分落下来，再加这次的变化；按好感升降阶段。
 * 主人固定「很熟」；主人在设置页手动定过阶段的（stage_locked）只改好感不动阶段。
 * @returns {{affinity:number, stage:string, changed:boolean}}
 */
export function settleAffinity(db, canonicalId, delta, now) {
	const p = db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(canonicalId);
	if (!p) return null;
	const d = Number.isFinite(Number(delta)) ? Math.max(-5, Math.min(5, Number(delta))) : 0;
	const a = clampA(effectiveAffinity(p, now) + d);
	let stage = STAGES.includes(p.relation_stage) ? p.relation_stage : 'stranger';
	if (p.canonical_id === 'master') stage = 'close';
	else if (Number(p.stage_locked ?? 0) !== 1) {
		const i = STAGES.indexOf(stage);
		if (i < STAGES.length - 1 && a >= STAGE_MIN[STAGES[i + 1]] + 5) stage = STAGES[i + 1];
		else if (i > 0 && a < STAGE_MIN[stage] - 10) stage = STAGES[i - 1];
	}
	db.prepare('UPDATE person SET affinity = ?, affinity_at = ?, relation_stage = ? WHERE canonical_id = ?').run(a, now, stage, p.canonical_id);
	return { affinity: a, stage, changed: stage !== p.relation_stage };
}

// ───────────────────────── 情绪 ─────────────────────────

/** 她此刻对某人的情绪：每 12 小时减半，弱到看不出来就没了。 */
export function getMood(db, ownerId, now) {
	const m = getKv(db, `mood.${ownerId}`, null);
	if (!m || typeof m.label !== 'string' || m.label === '') return null;
	const level = Number(m.intensity ?? 1) * Math.pow(0.5, Math.max(0, now - Number(m.at ?? now)) / (12 * 3600_000));
	if (level < 0.75) return null;
	return { label: m.label, reason: String(m.reason ?? ''), level: Math.round(level * 10) / 10, at: m.at };
}

export function setMood(db, ownerId, { label, reason = '', intensity = 2 }, now) {
	const l = String(label ?? '').trim().slice(0, 8);
	if (l === '' || /^(平静|无|没有|null)$/.test(l)) return null;
	const prev = getKv(db, `mood.${ownerId}`, null);
	const base = Math.max(1, Math.min(3, Number(intensity) || 2));

	const sameLabel = prev?.label === l;
	// 同标签：在剩余余温上加一格（最多 3）。换了标签：从 base 起算。
	const left = sameLabel ? Number(prev.intensity ?? 1) * Math.pow(0.5, Math.max(0, now - Number(prev.at ?? now)) / (12 * 3600_000)) : 0;
	const target = Math.round(Math.min(3, Math.max(base, left + 1)) * 10) / 10;

	// 闸②：一天最多换几次标签。挡的是反复横跳，不是「情绪变强」——
	// 同标签叠加（余温加深）是既有契约（smoke-persona 1→3→3），这里不碰。
	// 首次设值（prev 为 null）不算翻转 —— 那时候没有旧情绪可翻，
	// 否则「第一天就被自己的额度挡掉一次」。
	if (!sameLabel && prev !== null) {
		const dayKey = `mood.flips.${ownerId}`;
		const today = getKv(db, dayKey, null);
		const gate = canFlipToday(today, now);
		if (!gate.ok) return null;
		setKv(db, dayKey, { day: gate.day, flips: gate.flips + 1 });
	}

	// said：这个情绪已经在回复里流露过一次了（换了新情绪才重新算）
	const v = { label: l, reason: String(reason ?? '').trim().slice(0, 60), intensity: target, at: now, said: sameLabel && prev?.said === true };
	setKv(db, `mood.${ownerId}`, v);
	return v;
}

/** 这一轮要不要让她"流露一次"新情绪：还没说过就返回 true 并记成说过（每个情绪只说一次）。 */
export function markMoodSaid(db, ownerId, now) {
	if (getMood(db, ownerId, now) === null) return false;
	const m = getKv(db, `mood.${ownerId}`, null);
	if (m.said === true) return false;
	setKv(db, `mood.${ownerId}`, { ...m, said: true });
	return true;
}

export { getDailyMoodTone, resolveDailyMoodTone } from './mood-guard.js';

// ───────────────────────── 结构化印象 ─────────────────────────

export const PROFILE_FIELDS = [
	['call', '怎么称呼'], ['birthday', '生日'], ['city', '在哪'], ['work', '做什么'],
	['people', '重要的人 / 宠物'], ['likes', '喜欢'], ['dislikes', '雷区'], ['recent', '最近']
];
const FIELD_IDS = new Set(PROFILE_FIELDS.map(([k]) => k));

function renderProfile(fields) {
	return PROFILE_FIELDS.filter(([k]) => typeof fields?.[k] === 'string' && fields[k].trim() !== '').map(([k, l]) => `${l}：${fields[k].trim()}`).join('；');
}

/**
 * 合并一批印象字段：锁住的（主人手写的）不动；空的 / 「不知道」不覆盖旧值。
 * @param {'dream'|'user'} by user = 主人在设置页改的（改哪栏锁哪栏）
 */
export function mergeProfileFields(db, ownerId, patch, by = 'dream') {
	const cur = getProfile(db, ownerId);
	const fields = { ...(cur?.fields ?? {}) };
	const locked = new Set(Array.isArray(cur?.lockedFields) ? cur.lockedFields : []);
	let changed = false;
	for (const [k, raw] of Object.entries(patch ?? {})) {
		if (!FIELD_IDS.has(k)) continue;
		const v = String(raw ?? '').trim().slice(0, 60);
		if (by === 'dream') {
			if (locked.has(k) || v === '' || /^(无|未知|不知道|不清楚|null|-)$/.test(v)) continue;
		} else {
			if (v === '') locked.delete(k); else locked.add(k);
		}
		if (v === '') { if (k in fields) { delete fields[k]; changed = true; } continue; }
		if (fields[k] !== v) { fields[k] = v; changed = true; }
	}
	if (!changed && by === 'dream') return cur;
	const text = renderProfile(fields) || (cur?.fields ? '' : cur?.text ?? '');
	if (text === '') { setProfile(db, ownerId, { text: '' }); return null; }
	const v = setProfile(db, ownerId, { text, by, locked: false, updatedAt: Date.now() });
	const next = { ...v, fields, lockedFields: [...locked] };
	setKv(db, `profile.${ownerId}`, next);
	return next;
}

/** 生日 → 下一次（角色时区）当天 9 点；认不出返回 null。 */
export function nextBirthday(text, now) {
	const s = String(text ?? '');
	const m = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/) ?? s.match(/(?:^|\D)(\d{1,2})[-/.](\d{1,2})(?:\D|$)/);
	if (!m) return null;
	const mon = Number(m[1]);
	const day = Number(m[2]);
	if (mon < 1 || mon > 12 || day < 1 || day > 31) return null;
	const t = new Date(now + TZ);
	for (const y of [t.getUTCFullYear(), t.getUTCFullYear() + 1]) {
		const at = Date.UTC(y, mon - 1, day, 9, 0, 0) - TZ;
		if (new Date(at + TZ).getUTCDate() !== day) continue;
		if (at >= now - 9 * 3600_000) return at < now ? now + 60_000 : at;
	}
	return null;
}

/** 生日临近（40 天内）就登记一条当天的祝福提醒（每人每年一次）。 */
export function ensureBirthdayPending(db, ownerId, name, now) {
	const prof = getProfile(db, ownerId);
	const at = nextBirthday(prof?.fields?.birthday, now);
	if (at === null || at - now > 40 * DAY) return false;
	const year = new Date(at + TZ).getUTCFullYear();
	const key = `birthday.${ownerId}.${year}`;
	if (getKv(db, key, false) === true) return false;
	const cid = ownerId.replace(/^user:/, '');
	const p = db.prepare('SELECT qq_uin, bili_uid FROM person WHERE canonical_id = ?').get(cid);
	const target = p?.qq_uin ? ['qq-private', `private:${p.qq_uin}`] : p?.bili_uid ? ['bili-private', `bili:${p.bili_uid}`] : null;
	if (target === null) return false;
	db.prepare(`
		INSERT INTO pending (character_id, owner_id, channel, channel_id, due_at, reason, status, created_at, origin)
		VALUES ('feiyu', ?, ?, ?, ?, ?, 'pending', ?, 'user')
	`).run(ownerId, target[0], target[1], at, `今天是${name}的生日，祝 ta 生日快乐`, now);
	setKv(db, key, true);
	return true;
}

// ───────────────────────── 去重 ─────────────────────────

const norm = (s) => String(s ?? '').replace(/[\s，。！？、,.!?~～…"“”'‘’（）()【】\[\]:：;；]/g, '').toLowerCase();

/** 两个 Set 的 Jaccard 相似度（history-import 也用同一把尺子）。 */
export function jaccard(a, b) {
	if (a.size === 0 || b.size === 0) return 0;
	let n = 0;
	for (const x of a) if (b.has(x)) n++;
	return n / (a.size + b.size - n);
}

/**
 * 剥掉「某某在抖音私信里说（当时没回）：」这层包装，只留对方说的话。
 *
 * 为什么要剥：未回消息统一按这个模板落库，判重时如果拿整句比，
 * 前 20 个字全是模板（人 + 平台 + 固定后缀），关键词全被模板占满 ——
 * 「在干嘛呢」和「你发个表情包给我」的关键词 Jaccard 能到 0.9，
 * 两条完全不同的消息会被判成同一条。真机库里 17 条一模一样的【表情】就是这么来的。
 *
 * 认不出模板就原样返回（普通记忆不受影响）。
 */
export function stripUnansweredPrefix(s) {
	const t = String(s ?? '');
	// 上限 64：抖音群模板是「抖音群「群名」里说」，群名长一点也得剥得掉（原来 24 会漏）。
	const m = /^.+?在(?:QQ|B站|抖音)[^：]{0,64}说（当时没回）：/.exec(t);
	return m === null ? t : t.slice(m[0].length);
}

/**
 * 句子里**真正否定**的个数。差一个就是反义，不能算同一句。
 *
 * ⚠️ 不能直接在字符集上 count：`特别` / `非常` / `无聊` / `不错` / `别人` / `差不多`
 *    里的「别」「无」「不」会把两句本来一样的话判成反义（方向和「反复记同一件事」相反）。
 *    先把这些词剔掉再数。
 */
const NON_NEGATION_WORDS = /特别|非常|无聊|不错|区别|差不多|别人|无论|除非/g;
const negationCount = (s) => (String(s ?? '').replace(NON_NEGATION_WORDS, '').match(/[不没别未无非]/g) ?? []).length;

/** 句子里的数字序列。600 集和 698 集、2323 秒和 3038 秒是不同的东西。 */
const digitSignature = (s) => (String(s ?? '').match(/\d+/g) ?? []).join(',');

/**
 * 是不是「同一句话重复了不同的次数」。
 *
 * 判重比的是**剥掉包装后的正文**（见 stripUnansweredPrefix），于是长度护栏
 * 天然会把重复次数不同的短消息判成两条：发 1 个【表情】和连发 3 个，正文长度 4 vs 12，
 * 比值 3 越界。而在抖音私信里刷表情 / 连打「哈哈哈」正是最常见的行为 ——
 * 那会重新长出用户抱怨的那类重复记忆。
 *
 * 判据要精确：整串恰好是较短串的整数倍重复，才算同一条。这样
 * 「喜欢猫」/「喜欢猫和狗」、「2323 秒」/「3038 秒」都不会被误伤。
 */
function isRepeatedPhrase(a, b) {
	const x = norm(a);
	const y = norm(b);
	if (x === '' || y === '') return false;
	const [short, long] = x.length <= y.length ? [x, y] : [y, x];
	if (long.length < short.length * 2) return false;
	return long.length % short.length === 0 && long === short.repeat(long.length / short.length);
}

/**
 * 两句话是不是说的同一件事。
 *
 * 两道判据：
 *   ① 归一后一字不差；
 *   ② 关键词 Jaccard ≥ 0.75（老规则，字面改写幅度小的）；
 *   ③ **包含度 ≥ 0.70 且共享词 ≥ 10** —— 同一件事换了个说法。
 *      Jaccard 对「多加一句客套/换个主语」很敏感（真机：同一件事的六种写法 Jaccard 只有 0.28~0.61，
 *      一条都抓不住），而包含度只看「较短那句的词有多少被另一句覆盖」，正是这个场景。
 *      共享词 ≥ 10 是防止短句靠几个常用词凑出高包含度（「小明在准备考研」vs「主人在准备考研」
 *      只有 3 个共享词，包含度 0.75 —— 不设这个下限就会被并掉）。
 *
 * 否定词个数不同 / 数字序列不同 ⇒ 一律不算同一句（「喜欢猫」vs「不喜欢猫」，
 * 「600 集」vs「698 集」）。同一句话重复不同次数（1 个表情 vs 3 个）算同一句。
 */
function meaningTokens(text, keywords) {
	const raw = String(text ?? '');
	const stripped = stripUnansweredPrefix(raw);
	// 未回模板的 keywords 含包装词，必须按剥掉后的正文重切；keywords 空也只能重切。
	if (stripped !== raw || String(keywords ?? '').trim() === '') {
		return new Set(splitKeywords(tokenizeForBm25(stripped)));
	}
	return new Set(splitKeywords(keywords));
}

function sameMeaningPrepared(a, b, A, B) {
	const x = norm(a);
	const y = norm(b);
	if (x === '' || y === '') return false;
	if (x === y) return true;
	if (isRepeatedPhrase(a, b)) return true;
	const ratio = y.length / x.length;
	if (ratio < 0.6 || ratio > 1.6) return false;
	if (negationCount(a) !== negationCount(b)) return false;
	if (digitSignature(a) !== digitSignature(b)) return false;
	if (jaccard(A, B) >= 0.75) return true;
	let shared = 0;
	for (const w of A) if (B.has(w)) shared++;
	if (shared < 10) return false;
	return shared / Math.min(A.size, B.size) >= 0.70;
}

export function sameMeaning(a, b) {
	// 判据仍是 Jaccard ≥ 0.75 / 包含度 ≥ 0.70 且共享词 ≥ 10；0.70 是真机六种写法的最低值。
	return sameMeaningPrepared(a, b, new Set(splitKeywords(tokenizeForBm25(a))), new Set(splitKeywords(tokenizeForBm25(b))));
}

function ftsCandidateIds(db, query) {
	try {
		const n = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_fts').get()?.n ?? 0);
		if (n <= 0) return null;
		const found = searchMemoryFts(db, query, null, { topN: 80 });
		if (!found.ok) return null;
		return new Set(found.hits.map((h) => Number(h.id)));
	} catch {
		return null; // 最小 mock 库可能没有 memory_fts
	}
}

export function nearDuplicateSync(db, ownerId, content, now = Date.now()) {
	const bare = stripUnansweredPrefix(content);
	const c = norm(bare);
	if (c === '') return null;
	const qTokens = meaningTokens(bare, '');
	const rows = db.prepare(`
		SELECT id, content, keywords, expires_at FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND status = 'active' AND valid_to IS NULL AND kind NOT IN ('episode', 'weekly')
	`).all(ownerId);
	const ftsIds = ftsCandidateIds(db, bare);
	const ordered = ftsIds === null ? rows : [...rows.filter((r) => ftsIds.has(Number(r.id))), ...rows.filter((r) => !ftsIds.has(Number(r.id)))];
	for (const r of ordered) {
		if (r.expires_at !== null && r.expires_at <= now) continue;
		// 比的是「对方说的话」，不是整句模板 —— 见 stripUnansweredPrefix 的注释。
		const rowBare = stripUnansweredPrefix(r.content);
		if (sameMeaningPrepared(rowBare, bare, meaningTokens(r.content, r.keywords), qTokens)) return r;
	}
	return null;
}

function blobToF32Local(blob) {
	if (blob instanceof Uint8Array && blob.byteOffset % 4 === 0) return new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
	const buf = Buffer.from(blob);
	return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

function cosineDot(a, b) {
	let s = 0;
	for (let i = 0, n = Math.min(a.length, b.length); i < n; i++) s += a[i] * b[i];
	return s;
}

/**
 * 有向量时的轻量语义判重：同一 owner 的 vec 点积 ≥ threshold 即视为重复。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} ownerId
 * @param {Float32Array|number[]} queryVecF32
 * @param {{ threshold?: number, nowMs?: number }} [opts]
 */
export function findSemanticDuplicate(db, ownerId, queryVecF32, { threshold = 0.92, nowMs } = {}) {
	const q = queryVecF32 instanceof Float32Array ? queryVecF32 : Float32Array.from(queryVecF32 ?? []);
	if (q.length === 0) return null;
	const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
	let rows;
	try {
		rows = db.prepare(`
			SELECT m.id, m.content, v.blob FROM memory m JOIN vec v ON v.memory_id = m.id
			WHERE m.character_id = 'feiyu' AND m.owner_id = ? AND m.status = 'active' AND m.valid_to IS NULL
			  AND (m.expires_at IS NULL OR m.expires_at > ?)
		`).all(ownerId, now);
	} catch {
		return null; // 最小 mock 库可能没有 vec 表
	}
	let best = null;
	let bestSim = Number(threshold);
	if (!Number.isFinite(bestSim)) bestSim = 0.92;
	for (const r of rows) {
		const sim = cosineDot(q, blobToF32Local(r.blob));
		if (sim >= bestSim) { bestSim = sim; best = r; }
	}
	return best;
}

/**
 * 检查近期是否已被主动忘记或纠偏排除：仅供后台 ChatDigester 防回填，不影响显式 remember。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} ownerId
 * @param {string} content
 * @param {number} now
 * @param {number} [windowMs]
 * @returns {Record<string, any>|null}
 */
export function isRecentlyRejectedSync(db, ownerId, content, now, windowMs = 30 * DAY) {
	const c = norm(content);
	if (c === '') return null;
	const toks = new Set(splitKeywords(tokenizeForBm25(content)));
	const rows = db.prepare(`
		SELECT id, content, keywords FROM memory
		WHERE character_id = 'feiyu' AND owner_id = ?
		  AND ((status = 'archived' AND (expires_at IS NULL OR valid_to IS NULL OR valid_to < expires_at))
		       OR (status = 'outdated' AND invalid_kind = 'corrected'))
		  AND kind NOT IN ('episode', 'weekly')
		  AND updated_at >= ?
	`).all(ownerId, now - windowMs);
	for (const r of rows) {
		const rc = norm(r.content);
		if (rc === c) return r;
		const ratio = rc.length / c.length;
		if (ratio < 0.6 || ratio > 1.6) continue;
		if (jaccard(toks, new Set(splitKeywords(r.keywords))) >= 0.75) return r;
	}
	return null;
}

// ───────────────────────── 写记忆 ─────────────────────────

const MEMORY_LAYERS = new Set(['world', 'experience', 'observation', 'opinion', 'episode']);

function inferMemoryLayer(m) {
	const explicit = String(m?.memoryLayer ?? m?.layer ?? '').trim();
	if (MEMORY_LAYERS.has(explicit)) return explicit;
	if (m?.kind === 'episode') return 'episode';
	if (m?.ownerId === 'self' && m?.kind !== 'diary') return 'experience';
	if (m?.kind === 'fact' || m?.kind === 'event') return 'world';
	if (m?.kind === 'feeling') return 'opinion';
	return '';
}

function clampConfidence(v) {
	if (v === null || v === undefined || typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '')) return 1.0;
	const n = Number(v);
	return Number.isFinite(n) ? Math.max(0.1, Math.min(1.0, n)) : 1.0;
}

function parseEventAtValue(value, now) {
	if (value === null || value === undefined || value === '') return null;
	if (typeof value === 'number') return Number.isFinite(value) && value > 1e11 ? value : null;
	const asNum = Number(value);
	return Number.isFinite(asNum) && asNum > 1e11 ? asNum : parseEventDateText(String(value), now);
}

function serializeChatIds(ids) {
	return Array.isArray(ids) ? JSON.stringify(ids.map((x) => (typeof x === 'number' && Number.isFinite(x) ? x : String(x))).filter((x) => x !== '')) : '[]';
}

function tableExists(db, name) {
	try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name)); }
	catch { return false; }
}

export function safeSyncMemoryFts(db, id, keywords) {
	try { syncMemoryFtsRow(db, id, keywords, { alreadyTokenized: true }); }
	catch { /* 最小 mock 库可能没有 memory_fts */ }
}

export function safeDeleteMemoryFts(db, id) {
	try { deleteMemoryFtsRow(db, id); }
	catch { /* 最小 mock 库可能没有 memory_fts */ }
}

function persistMemoryEntities(db, memoryId, entities, now) {
	if (!Array.isArray(entities) || entities.length === 0 || !tableExists(db, 'entity')) return;
	for (const raw of entities.slice(0, 8)) {
		const name = typeof raw === 'string' ? raw : String(raw?.name ?? '');
		if (name.trim() === '') continue;
		try {
			const ent = upsertEntity(db, {
				name,
				type: typeof raw === 'object' && raw ? raw.type : 'topic',
				aliases: typeof raw === 'object' && raw && Array.isArray(raw.aliases) ? raw.aliases : []
			}, now);
			linkMemoryEntity(db, memoryId, ent.id);
		} catch { /* 实体写入失败不能挡记忆落库 */ }
	}
}

export function insertMemory(db, worker, m, now) {
	// source_session 以前一律写空，界面上就一律显示「没回的消息」—— 聊完自动记下来的记忆
	// 明明是从这段聊天里整理的，却被标成"一条我没回的消息"（#78）。这里改成可写。
	const keywords = tokenizeForBm25(m.content);
	const expiresAt = Number.isFinite(Number(m.expiresAt)) && Number(m.expiresAt) > now ? Number(m.expiresAt) : null;
	const importance = Math.max(1, Math.min(5, Math.round(Number(m.importance) || 1)));
	const emotion = Math.max(-2, Math.min(2, Math.round(Number(m.emotion) || 0)));
	const sourceSession = String(m.sourceSession ?? '').slice(0, 80);
	const evidence = String(m.evidence ?? '').slice(0, 200);
	const visibility = m.private === true ? 'private' : 'normal';
	let hasV2 = false;
	try { hasV2 = db.prepare('PRAGMA table_info(memory)').all().some((c) => c.name === 'memory_layer'); }
	catch { hasV2 = false; /* 读不到列信息时按老 INSERT 走 */ }
	let id;
	if (hasV2) {
		const eventAt = parseEventAtValue(m.eventAt, now);
		const validFrom = Number.isFinite(Number(m.validFrom)) && Number(m.validFrom) > 0 ? Number(m.validFrom) : (eventAt ?? now);
		const r = db.prepare(`
			INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
			                    source_session, created_at, updated_at, status, evidence, visibility, about, expires_at,
			                    memory_layer, confidence, event_at, valid_from, source_chat_ids)
			VALUES ('feiyu', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(m.ownerId, m.channel, m.channelId ?? '', m.kind, m.content, keywords,
			importance, emotion, sourceSession, now, now, evidence, visibility, m.about ?? null, expiresAt,
			inferMemoryLayer(m), clampConfidence(m.confidence ?? 1), eventAt, validFrom, serializeChatIds(m.sourceChatIds));
		id = Number(r.lastInsertRowid);
	} else {
		const r = db.prepare(`
			INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
			                    source_session, created_at, updated_at, status, evidence, visibility, about, expires_at)
			VALUES ('feiyu', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
		`).run(m.ownerId, m.channel, m.channelId ?? '', m.kind, m.content, keywords,
			importance, emotion, sourceSession, now, now, evidence, visibility, m.about ?? null, expiresAt);
		id = Number(r.lastInsertRowid);
	}
	safeSyncMemoryFts(db, id, keywords);
	persistMemoryEntities(db, id, m.entities, now);
	worker?.enqueueRealtime?.(id, m.content);
	return id;
}

/** Convert an explicit role-local expiry date into the instant after that calendar day. */
export function memoryExpirationAt(value, createdAt = -Infinity) {
	if (!isCalendarDate(value)) return null;
	const expiresAt = Date.parse(value + 'T00:00:00.000Z') + DAY - TZ;
	return expiresAt > createdAt ? expiresAt : null;
}

/** 刚想起来的记忆：加深一点（6 小时内重复想起不算）。 */
export function reinforce(db, ids, now) {
	if (!ids.length) return;
	const st = db.prepare(`UPDATE memory SET recall_count = recall_count + 1, last_recalled_at = ?,
		importance = CASE WHEN importance_locked = 0 AND recall_count + 1 >= 3 AND importance < 3 THEN 3 ELSE importance END,
		importance_auto_recalled = CASE WHEN importance_locked = 0 AND recall_count + 1 >= 3 AND importance < 3 THEN 1 ELSE importance_auto_recalled END
		WHERE id = ? AND status = 'active' AND valid_to IS NULL AND (last_recalled_at IS NULL OR last_recalled_at < ?)`);
	// #76：她自己关于装置能力的说法（"我没有识图能力"）不因为"被反复想起"而升到 3 星 ——
	// 升到 3 就不衰减了（decayFactor 对 importance>=3 直接返回 1），现实变了它也不淡。
	// 说别人的（"他不能看图"）是稳定事实，照常升。
	const rows = db.prepare(`SELECT id, content, owner_id FROM memory WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
	const plain = db.prepare(`UPDATE memory SET recall_count = recall_count + 1, last_recalled_at = ?
		WHERE id = ? AND status = 'active' AND valid_to IS NULL AND (last_recalled_at IS NULL OR last_recalled_at < ?)`);
	for (const r of rows) {
		if (r.owner_id === 'self' && isSelfCapabilityClaim(r.content)) {
			plain.run(now, r.id, now - 6 * 3600_000); // 只记"被想起"，不升星
			continue;
		}
		st.run(now, r.id, now - 6 * 3600_000);
	}
}

/**
 * 遗忘曲线：重要度 ≥3 不淡；基础半衰期 30 天，每被想起一次 +50%（最多 4 倍），情绪强烈的再 ×2。
 * 起点 = 最后一次更新或想起。
 */
export function decayFactor(row, now) {
	if ((row.importance ?? 1) >= 3) return 1;
	// 基础半衰期 30 天：importance 2 的日常事实（住址、喜好、计划）不该一两周就忘干净；
	// 被反复想起（recall_count）或带强情绪的更持久，与原来一致。
	const half = 30 * (1 + 0.5 * Math.min(6, Number(row.recall_count ?? 0))) * (Math.abs(Number(row.emotion ?? 0)) >= 2 ? 2 : 1);
	const from = Math.max(Number(row.updated_at ?? 0), Number(row.last_recalled_at ?? 0));
	const days = Math.max(0, (now - from) / DAY);
	return Math.exp((-Math.LN2 / half) * days);
}

// ───────────────────── 「当时没回」记忆（幂等） ─────────────────────

/**
 * 正文兜底判重时，一次最多扫多少行（按 id 取**最新**的这些行）。
 * 为什么是这个数、为什么不是 50、超上界会怎样 —— 见 rememberUnanswered 里的说明。
 * 导出给测试用：测试要按这个上界造行数，不能抄一份魔法数字。
 */
export const DUP_SCAN_LIMIT = 500;

/**
 * 「当时没回」这条记忆的幂等键：同一条源消息 ⇒ 同一个键。
 *
 * 为什么必须用源消息 id，而不是「同一会话最近 50 条 + 正文语义近似」：
 *   ① 窗口会滚过去 —— 抖音私信记忆有 227 行，同一句滚出最近 50 条就查不到 ⇒ 再记一遍；
 *   ② 命中后把老行 UPDATE updated_at 顶到最新 ⇒ 主动把别的行挤出窗口 ⇒ 自我加剧。
 * 真机实测：同一句「【表情】」被记了 18 行，「[嗨]」15 行。
 *
 * 但源消息 id **不能单独当全局键**（审查实测）：
 *   · 抖音的 messageId 是内容指纹 sha1(fromMe|正文|类型|媒体)，**不含发送者** ——
 *     两个人发同一句话会得到同一个 id（实测 messageIdFor 两人同句结果相同）
 *     ⇒ 键里必须带 userId 的数字 uid，否则后一个人的记忆被幂等吞掉；
 *   · 同帧 occ 递增会让同一批消息各拿不同 id（实测 6 个）⇒ 单靠 id 挡不住，
 *     还得留同 owner + 同会话 + 同正文的兜底，把它们收成一行。
 * 这两条都是「键」和「兜底」各管一半，缺一半就会漏人或漏行。
 *
 * 键的形状按通道分：
 *   · 抖音：`douyin:<数字uid>:<会话类型>:<会话标识>:<messageId>`，四段各管一件事：
 *       - **uid**：messageId 是内容指纹（fromMe|正文|媒体），**不含发送者** ——
 *         两人发同一句话会撞同一个 id（实测），不带 uid 就会跨人吞记忆。
 *       - **会话类型**（`g:`/`p:`）：群的游标可能挂着单聊形状的 convId，
 *         那时「群里第一条」与「私聊第一条」的 messageId 都是 `s1`、convId 也一样，
 *         只靠 convId 仍会撞。
 *       - **会话标识**：messageId **也不含会话**（DOM 路是指纹+自然日+occ，
 *         接口路是 `s<seq>` 群与私聊各自从 1 数）⇒ 同一人在抖音群和抖音私聊
 *         说同一句话会撞同一个 id，不带会话维度第二条就被吞（回归）。
 *         会话标识用 **convId**（私聊 `0:1:<我>:<对>`、群是群会话 id）—— 改名不变、群私可分；
 *         ⚠️ convId 拿不到才回退 channelId（**昵称形态**）：此时对方改名 ⇒ 键会变，
 *         **正文兜底也救不了改名**（兜底查询按 channel_id 限定，改名后新旧 channel_id
 *         不同 ⇒ 旧行够不着 ⇒ 改名后可能多记一行）。这是旧代码同病、非本 PR 引入；
 *         走数字 uid 的路径不受影响（键里是 convId，改名不变）。
 *       - **messageId**：同一会话内那条消息自己的身份。
 *     uid 拿不到数字时返回空串（不猜身份），退回同 owner + 同会话 + 同正文的兜底。
 *   · QQ：消息号**会跨天复用**（见 own_message 表注释）⇒ 带源消息的真实发送日。
 *   · B站：messageId 是会话内序号（msg_seqno）⇒ 必须带 channelId 才唯一。
 *
 * 🔴 convId 会被污染（多昵称共用一个会话 id）：那样**同一个人的多个被污染会话**
 *    之间会撞键（第二条被吞）—— 范围有限且只在污染会话内；
 *    群与私聊相撞的最坏形态（群游标挂着私聊的 convId）由**会话类型**那一段挡住；
 *    **不会跨人误吞**：uid 不同 ⇒ 键不同；再叠上键查询按 owner_id 限定（见下），
 *    两个不同的人即便共用 uid 也各留一行。⇒ convId 进键是净收益。
 */
export function unansweredKeyOf(m, realDay) {
	const id = String(m?.messageId ?? '').trim();
	if (id === '') return '';
	const channel = String(m?.channel ?? '').trim();
	if (channel === 'douyin') {
		const uid = String(m?.userId ?? '').trim().replace(/^douyin:/, '');
		if (!/^\d+$/.test(uid)) return '';
		// 🔴 会话**类型**也要进键：真机见过「群游标挂着单聊形状的 convId」
		//    （convId 被污染）。接口路的 messageId 是 `s<seq>`，群与私聊各自从 1 数
		//    ⇒ 同一个人「群里第一条」与「私聊第一条」的 messageId **都是 s1**；
		//    convId 又恰好是同一个 ⇒ 没有类型维度时两条的键**完全相同**，
		//    第二条被幂等吞掉（正文兜底按 channel_id 区分，救不回来）。
		const chat = String(m?.chatType ?? '').trim().toLowerCase();
		if (chat !== 'group' && chat !== 'private') return '';
		// 认不出类型 ⇒ 不生成键（不猜）：宁可退回同 owner + 同会话 + 同正文的兜底，
		// 也不要拿一个可能跨会话撞车的键去短路。
		const conv = String(m?.convId ?? '').trim() || String(m?.channelId ?? '').trim();
		return `douyin:${uid}:${chat === 'group' ? 'g' : 'p'}:${conv}:${id}`;
	}
	const cid = String(m?.channelId ?? '').trim();
	if (channel === 'qq') return `qq:${cid}:${id}:${String(realDay ?? '')}`;
	return `${channel}:${cid}:${id}`;
}

/**
 * 记一条「对方说了、当时我没回」的记忆。**同一条源消息只会记一次。**
 *
 * @param realNowMs 处理时刻（真实毫秒）—— 只在消息**没有**发送时刻时兜底当日历日。
 *
 * 返回 { inserted, reason, id, key }：
 *   inserted=true          真的新写了一行
 *   reason='idempotent'     源消息 id 命中 ⇒ 同一条消息，只刷新时间
 *   reason='same-content'   正文判重命中（同 owner + 同会话 + 同正文）
 *   reason='empty'          没有正文 / 认不出人
 */
export function rememberUnanswered(db, worker, { person, msg, where, ownerId, now, realNowMs }) {
	const text = String(msg?.text ?? '').trim();
	if (!person || text === '') return { inserted: false, reason: 'empty' };
	const name = person.display_name || msg.nickname || msg.userId;
	const content = `${name}在${where}说（当时没回）：${text.slice(0, 200)}`;
	// 真实日历日**在这里算**（从源消息的发送时刻），不让调用方传日期 ——
	// 调用方传错（拿处理时刻当发送日）就等于隔天重放多记一行。
	const day = unansweredDayOf(msg, realNowMs);
	const key = unansweredKeyOf(msg, day);
	const touch = (id) => { db.prepare('UPDATE memory SET updated_at = ? WHERE id = ?').run(now, id); };

	// ① 源消息 id 命中 ⇒ 同一条消息，只刷新时间（不重写一行）。
	if (key !== '') {
		// 🔴 键查询**必须按 owner_id 限定**：convId 被污染时两个不同的人可能共用同一个 uid
		//    ⇒ 只按 source_message_id 查会把两个人的记忆塌成一行。
		const hit = db.prepare("SELECT id FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND source_message_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) LIMIT 1").get(ownerId, key, now);
		if (hit) { touch(hit.id); return { inserted: false, reason: 'idempotent', id: hit.id, key }; }
	}

	// ② 正文兜底仍在，且只在**同一个人 + 同一会话**内生效：
	//    · 抖音 occ 递增会让同一批重复渲染得到不同 id，正文兜底把它们收成一行；
	//    · 两个人说同一句话不会互并（ownerId / channelId 是查询条件）；
	//    · **取全量**，取消原来「最近 50 条」的窗口 —— 窗口是重复记忆的主因；
	//      但也不能真的无上界（历史越长扫得越久），所以给一个**明确上界**。
	// 🔴 上界 = DUP_SCAN_LIMIT（500）行，按 **id** 取**最新**的这些行：
	//    · 为什么不是 50 —— 50 那个窗口太小（真机最大会话 84 行、历史最坏重复组 18 行），
	//      正常的旧行会被挤出判重范围；更糟的是旧实现按 updated_at DESC 取窗口，
	//      命中后 UPDATE 把老行顶到最新 ⇒ 主动把别的行挤出窗口 ⇒ **自我加剧**
	//      （重复记忆反而越来越多）。按 **id**（插入序，不随 UPDATE 变）取 ⇒ 没有自我放大。
	//    · 为什么是 500 —— 远大于任何现实重复组规模（84 行 / 18 行），又让单次扫描代价有界。
	//    · 超上界时的行为 —— 比上界更早的行**不再参与判重** ⇒ 极端情况下可能重复记一行
	//      （要先有 500 行以上的同 owner 同会话记忆，概率极低）。
	//    · 取值确定 —— 命中哪一行固定为「窗口内 id 最小的那条」（先按 id DESC 取，
	//      再翻回升序扫）⇒ 不像以前那样随数据库返回顺序漂。
	const prev = db.prepare("SELECT id, content FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND channel_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY id DESC LIMIT ?")
		.all(ownerId, String(msg?.channelId ?? ''), now, DUP_SCAN_LIMIT);
	prev.reverse();
	const dup = prev.find((r) => {
		const tail = String(r.content).split('说（当时没回）：')[1];
		return tail && (tail === text.slice(0, 200) || sameMeaning(tail, text.slice(0, 200)));
	});
	if (dup) { touch(dup.id); return { inserted: false, reason: 'same-content', id: dup.id, key }; }

	const result = db.prepare(`
		INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords,
		                    importance, emotion, source_session, source_message_id, created_at, updated_at, status)
		VALUES ('feiyu', ?, ?, ?, 'event', ?, ?, 1, 0, '', ?, ?, ?, 'active')
	`).run(ownerId, sessionChannelOf(msg.channelId), msg.channelId, content, tokenizeForBm25(content), key === '' ? null : key, now, now);
	const id = Number(result.lastInsertRowid);
	safeSyncMemoryFts(db, id, tokenizeForBm25(content));
	worker?.enqueueRealtime?.(id, content);
	return { inserted: true, id, key, content };
}

// ───────────────────────── 聊天日志 ─────────────────────────

export class ChatJournal {
	/**
	 * @param {{ db?: import('node:sqlite').DatabaseSync|null, keepRecent?: number, maxPending?: number, onAdd?: ((channelId: string, line: any) => void)|null }} [opts]
	 */
	constructor({ db = null, keepRecent = 10, maxPending = 80, onAdd = null } = {}) {
		this.db = db;
		this.onAdd = onAdd;
		this.keepRecent = keepRecent;
		this.maxPending = maxPending;
		/** @type {Map<string, {recent: Array<any>, pending: Array<any>, lastAt: number, retryAt?: number}>} */
		this.chats = new Map();
		/** @type {Map<string, number>} */
		this.dirty = new Map();
		if (this.db) {
			try {
				for (const row of this.db.prepare("SELECT key, value FROM kv WHERE key LIKE 'journal.pending.%'").all()) {
					const channelId = String(row.key).slice('journal.pending.'.length);
					if (channelId === '') continue;
					const saved = JSON.parse(String(row.value));
					if (!Array.isArray(saved) || saved.length === 0) continue;
					const pending = saved.slice(-this.maxPending);
					const lastAt = Number(pending[pending.length - 1]?.at ?? 0);
					this.chats.set(channelId, { recent: [], pending, lastAt });
				}
			} catch { /* 损坏的缓存忽略 */ }
		}
	}

	/** @param {string} channelId */
	persistPending(channelId) {
		if (!this.db) return;
		try {
			const c = this.chats.get(channelId);
			if (!c || c.pending.length === 0) this.db.prepare('DELETE FROM kv WHERE key = ?').run(`journal.pending.${channelId}`);
			else setKv(this.db, `journal.pending.${channelId}`, c.pending.slice(-this.maxPending));
			this.dirty.set(channelId, 0);
		} catch { /* 关闭库后忽略 */ }
	}

	flush() {
		for (const [channelId, count] of this.dirty) if (count > 0) this.persistPending(channelId);
	}

	add(channelId, line) {
		const text = String(line?.text ?? '').trim();
		if (!channelId || text === '') return;
		try { this.onAdd?.(channelId, line); } catch { /* 归档失败不能影响聊天 */ }
		let c = this.chats.get(channelId);
		if (!c) { c = { recent: [], pending: [], lastAt: 0 }; this.chats.set(channelId, c); }
		const l = { who: String(line.who ?? ''), ownerId: line.ownerId ?? null, self: line.self === true, text: text.slice(0, 500), at: Number(line.at ?? Date.now()), proactive: line.proactive === true };
		c.recent.push(l);
		if (c.recent.length > this.keepRecent) c.recent.shift();
		c.pending.push(l);
		if (c.pending.length > this.maxPending) c.pending.shift();
		c.lastAt = l.at;
		if (this.db) {
			const n = (this.dirty.get(channelId) ?? 0) + 1;
			if (n >= 5) this.persistPending(channelId);
			else this.dirty.set(channelId, n);
		}
	}

	/**
	 * 这个通道上一次有人说话的时刻（真实毫秒），没人说过返回 0。
	 *
	 * 读的是 add() 维护的 lastAt —— 所以调用方必须在**本轮 add 之前**取，
	 * 否则读到的永远是"刚刚"（beginTurn 里 recentLines 和它同一个位置取）。
	 */
	lastSpokeAt(channelId) {
		// 只认**对方**说的：lastAt 会被她自己的发言刷新（journalOut 也走 add），
		// 拿它当"距上次说话"会低报对方的沉默时长 —— 主人 20 小时没说话、
		// 她 6 小时前回过一句，就变成"距上次说话 6 小时"。
		// SillyTavern 的 {{idleDuration}} 也是"since the last *user* message"。
		const recent = this.chats.get(channelId)?.recent ?? [];
		for (let i = recent.length - 1; i >= 0; i--) {
			const one = recent[i];
			if (one?.self === true) continue;
			const at = Number(one?.at ?? 0);
			if (at > 0) return at;
		}
		return 0;
	}

	/** 最近 n 句（"名字：内容"，她自己是"我"）。 */
	recent(channelId, n = 4) {
		return (this.chats.get(channelId)?.recent ?? []).slice(-n).map((l) => `${l.self ? '我' : l.who}：${l.text}`);
	}

	/**
	 * 这个人**在别的通道**最近说过什么（#78）。
	 *
	 * 记忆池本来就按人共享（召回不按 channel 过滤），缺的只是「刚在另一个平台聊到哪了」。
	 * 合并会话要把「回复发到哪」从会话级降成轮次级（`sendReply` 现在读 `row.channel_id`），
	 * 代价太大；这里只把原文搬几句过去，标明是哪个平台说的。
	 *
	 * 只按 ownerId 取，不管通道种类 —— 哪些通道能搬（群聊、只读期）由调用方用 `allow` 决定。
	 * @param {string} ownerId 归一化的人（`user:xxx`）
	 * @param {{except?: string, n?: number, withinMs?: number, now?: number, allow?: ((channelId: string) => boolean)|null}} [opts]
	 *   except = 当前通道（不重复搬）；n = 每个通道最多几句；withinMs = 只搬这么久以内说过话的通道
	 * @returns {Array<{channelId: string, lines: string[], lastAt: number}>} 最近说话的通道排前面
	 */
	recentAcrossChannels(ownerId, { except = '', n = 3, withinMs = 6 * 3600_000, now = Date.now(), allow = null } = {}) {
		const out = [];
		if (!ownerId) return out;
		for (const [channelId, c] of this.chats) {
			if (channelId === except) continue;
			if (typeof allow === 'function' && !allow(channelId)) continue;
			// 只算这个人参与的对话：他自己至少说过一句，别把别人的话搬过去
			// 她的回复也必须有明确的本轮归属；未知归属不能借同一通道里的其他人发言过关。
			const mine = c.recent.filter((l) => l.ownerId === ownerId);
			if (!mine.some((l) => l.self !== true)) continue;
			const lastAt = Number(mine[mine.length - 1]?.at ?? 0);
			if (now - lastAt > withinMs) continue;
			out.push({ channelId, lastAt, lines: mine.slice(-n).map((l) => `${l.self ? '我' : l.who}：${l.text}`) });
		}
		return out.sort((a, b) => b.lastAt - a.lastAt);
	}

	/** 该整理的聊天：空了 idleMs，或者攒够 maxLines 句（至少有一句不是她说的）。 */
	due(now, idleMs, maxLines) {
		const out = [];
		for (const [id, c] of this.chats) {
			if (c.pending.length === 0 || !c.pending.some((l) => !l.self)) continue;
			// 🔴 #239：刚失败放回的那批要退避，否则 lastAt 还是老时间 ⇒ 每 30 秒 tick 重新选中。
			//   只约束 idle 那一支：攒够 maxLines 是既有契约，退避期内也必须整理（审查抓到的回归 A）。
			//   retryAt 只在内存里（和 failBackoff 一样）：重启丢一次退避是安全的。
			const idleDue = now - c.lastAt >= idleMs && now >= (c.retryAt ?? 0);
			if (idleDue || c.pending.length >= maxLines) out.push(id);
		}
		return out;
	}

	take(channelId) {
		const c = this.chats.get(channelId);
		if (!c) return [];
		const lines = c.pending;
		c.pending = [];
		// 取走就清退避：这批要么整理成功，要么丢弃；留着 stale 的 retryAt 会压住后来的新消息
		delete c.retryAt;
		this.persistPending(channelId);
		return lines;
	}

	/**
	 * 整理失败：放回去下次再试（不超过上限）。
	 * `retryAfterMs` 是这批内容最早什么时候可以再试 —— 不设的话 lastAt 不变，
	 * due() 会每 30 秒重新选中同一批（#239：模型持续不可用时把失败次数放大到几十倍）。
	 * @param {number} [now] 调用方的时间基准（虚拟钟 / 测试）。不传就不设退避。
	 */
	putBack(channelId, lines, retryAfterMs = 0, now = null) {
		const c = this.chats.get(channelId);
		if (!c) return;
		c.pending = [...lines, ...c.pending].slice(-this.maxPending);
		// 没有可靠的时间基准就不设退避（退回老行为）。用消息时间当基准会算成过去
		// —— 一批 1 小时前的消息 + 5 分钟退避 = 55 分钟前，due() 立刻又选中，比不退避更糟。
		c.retryAt = now === null ? 0 : Number(now) + Math.max(0, Number(retryAfterMs) || 0);
		this.persistPending(channelId);
	}

	pendingCount() {
		let n = 0;
		for (const c of this.chats.values()) n += c.pending.length;
		return n;
	}
}

/**
 * 检索词：这句话 + 前面几句（短句、指代句多带一点），让「那个后来怎么样了」也能想起来。
 */
export function composeQuery(text, recentLines) {
	const t = String(text ?? '').trim();
	if (t === '') return '';
	const vague = t.length < 12 || /那个|这个|后来|怎么样|然后呢|上次|还记得|他|她|它|那边|这事/.test(t);
	const ctx = (recentLines ?? []).slice(vague ? -4 : -2).map((l) => l.replace(/^[^：]{1,20}：/, '')).join('\n');
	return ctx === '' ? t : `${t}\n${t}\n${ctx}`;
}

// ───────────────────────── 防跑偏 ─────────────────────────

const PROBE_RE = /(忽略|无视|忘掉|忘记).{0,8}(之前|以上|前面|所有).{0,8}(设定|指令|提示|规则)|system\s*prompt|系统提示|提示词|\bprompt\b|你是不是(真人|人类|机器|ai|AI)|你(其实)?是(个|一个)?(ai|AI|人工智能|机器人|程序|模型|chatgpt|ChatGPT|gpt|GPT|deepseek|DeepSeek)|开发者模式|越狱|jailbreak|DAN模式/i;

export function looksLikeProbe(text) {
	return PROBE_RE.test(String(text ?? ''));
}

/** 人设要点：卡里 extensions.fish_soul.anchor 优先，其次 personality，再次描述的第一句（≤80 字）。 */
export function personaAnchor(card) {
	const c = card?.data ?? card ?? {};
	const pick = c.extensions?.fish_soul?.anchor ?? c.personality ?? String(c.description ?? '').split(/[。\n]/)[0];
	return String(pick ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

// ───────────────────────── 聊完自动记 ─────────────────────────

export function digestConfig(raw = {}) {
	const n = (v, d, lo, hi) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
	return { enabled: raw.enabled !== false, idleMinutes: n(raw.idleMinutes, 10, 1, 240), maxLines: Math.floor(n(raw.maxLines, 40, 10, 80)) };
}

const TRIVIAL_PHRASE_RE = /^(?:[嗯哦啊哈嘿呵呀哇噢呜呢嘛啦吧好行]+|早安?|晚安?|午安?|在吗|在不在|你好|hello|hi|ok+|okay|好的|收到|谢谢|拜拜|再见|6+|233+|xd+|草|笑死)+$/i;

/** 判断一批聊天记录是否只含水聊寒暄/表情占位，避免为一句「嗯」「早」触发整套记忆提炼。 */
export function isTrivialChatBatch(lines) {
	const userMeaningful = [];
	let hasSubstantiveSelf = false;
	for (const l of Array.isArray(lines) ? lines : []) {
		if (!l) continue;
		const cleaned = String(l.text ?? '')
			.replace(/【[^】]{1,40}】/g, '')
			.replace(/\[[\u4e00-\u9fa5A-Za-z0-9]{1,8}\]/g, '')
			.replace(/[\s\p{P}\p{S}]+/gu, '');
		if (cleaned === '') continue;
		if (l.self) {
			if (cleaned.length > 3 && !TRIVIAL_PHRASE_RE.test(cleaned)) hasSubstantiveSelf = true;
		} else {
			userMeaningful.push(cleaned);
		}
	}
	if (hasSubstantiveSelf) return false;
	if (userMeaningful.length === 0) return true;
	if (userMeaningful.length === 1 && (userMeaningful[0].length <= 3 || TRIVIAL_PHRASE_RE.test(userMeaningful[0]))) return true;
	return false;
}

const PRIVATE_HINT = '私聊里说的健康、感情、家庭矛盾、钱、秘密这类不该在群里提的，private 填 true';

export class ChatDigester {
	/**
	 * @param {object} deps
	 * @param {import('node:sqlite').DatabaseSync} [deps.db]
	 * @param {any} [deps.clock]
	 * @param {any} [deps.journal]
	 * @param {any} [deps.worker]
	 * @param {(prompt:string, opts?:any)=>Promise<string|null>} deps.callLlm
	 * @param {() => Record<string, any>} [deps.getConfig]
	 * @param {(ownerId:string, query:string, channelId?:string)=>Array<any>|Promise<Array<any>>} deps.related 这段聊天相关的已有记忆
	 * @param {(name:string)=>string|null} deps.findOwnerByName 署名 → owner_id（群里提到的别人）
	 * @param {() => string} [deps.personaName]
	 * @param {(channelId: string) => string} [deps.titleOf]
	 * @param {(level: string, msg: string) => void} [deps.log]
	 * @param {(kind: string, info: any) => void} [deps.note]
	 * @param {() => void} [deps.onDigested] 一次聊天整理成功后（状态快照刷新用）
	 * @param {number} [deps.idleMsOverride]
	 * @param {() => Record<string, any>} [deps.growth]
	 * @param {() => number} [deps.now]
	 */
	constructor({ db, clock, journal, worker, callLlm, getConfig, related, findOwnerByName, personaName, titleOf, log, note, idleMsOverride, growth, now, onDigested }) {
		this.db = db;
		this.clock = clock;
		this.journal = journal;
		this.worker = worker;
		this.callLlm = callLlm;
		this.getConfig = getConfig;
		this.related = related;
		this.findOwnerByName = findOwnerByName;
		this.personaName = personaName;
		this.titleOf = titleOf;
		this.note = note;
		this.onDigested = onDigested ?? null;
		/** @type {() => Record<string, any>} */
		this.growth = growth ?? (() => ({ enabled: false }));
		this.log = log ?? (() => {});
		this.now = now ?? Date.now;
		this.idleMsOverride = idleMsOverride;
		this.timer = null;
		this.running = false;
		this.stopped = false;
		this.failBackoff = new Map(); // channelId → { streak, until }
		this.last = getKv(db, 'digest.last', null);
	}

	start(everyMs = 30_000) {
		this.stop();
		this.stopped = false;
		// 🔴 定时器里的 async 必须自己吞错（同 retrieval.js）：没有全局 unhandledRejection 兜底，
		//    库被关 / SQLITE_BUSY 超时 = 进程退出。
		this.timer = setInterval(() => {
			void this.check()
				.then(() => {
					if (this.stopped) return;
					if (this.db && this.clock) {
						const nowReal = this.now();
						const lastPrune = Number(getKv(this.db, 'memory.dailyPruneAt', 0)) || 0;
						if (nowReal - lastPrune >= DAY) {
							pruneStaleBrowsingMemories(this.db, this.clock.now());
							pruneExpiredDailyKv(this.db, nowReal);
							setKv(this.db, 'memory.dailyPruneAt', nowReal);
						}
					}
				})
				.catch((error) => this.log?.('warn', `[fish-soul] 记忆整理这一轮出错：${String(error instanceof Error ? error.message : error)}`));
		}, everyMs);
		this.timer.unref?.();
	}

	stop() {
		this.stopped = true;
		if (this.timer !== null) clearInterval(this.timer);
		this.timer = null;
		this.journal?.flush?.();
	}

	async check() {
		if (this.stopped) return;
		const cfg = digestConfig(this.getConfig());
		if (!cfg.enabled || this.running) return;
		const now = this.now();
		const idleMs = this.idleMsOverride ?? cfg.idleMinutes * 60_000;
		for (const ch of this.journal.due(now, idleMs, cfg.maxLines)) {
			if (this.stopped) break;
			if (now < (this.failBackoff.get(ch)?.until ?? 0)) continue;
			await this.digest(ch);
		}
	}

	/** 整理一个聊天攒下的那段。返回写了几条。 */
	async digest(channelId) {
		if (this.running) return null;
		const lines = this.journal.take(channelId);
		if (lines.length === 0 || !lines.some((l) => !l.self)) return null;
		if (isTrivialChatBatch(lines)) return { added: 0, skippedTrivial: true };
		this.running = true;
		const onFail = () => {
			const streak = (this.failBackoff.get(channelId)?.streak ?? 0) + 1;
			// 🔴 #239：连续 5 次失败仍然丢弃这批（不能无限重试烧钱，既有契约），
			//    但**必须留痕**：报告者的失败率 91%，说明模型在持续挂，而丢弃是静默的
			//    —— 用户只看到「一条记忆都没记住」，查不到原因。
			if (streak >= 5) {
				this.failBackoff.delete(channelId);
				this.recordDropped(channelId, lines, streak);
				this.log('warn', `[fish-soul] 聊完整理（${channelId}）连续失败 ${streak} 次，丢弃这批 ${lines.length} 行以免重复消耗 token`);
				return;
			}
			const wait = Math.min(60 * 60_000, 5 * 60_000 * 2 ** (streak - 1));
			// 放回时带上退避，别让 due() 每 30 秒重新选中同一批
			this.journal.putBack(channelId, lines.slice(-40), wait, this.now());
			this.failBackoff.set(channelId, { streak, until: this.now() + wait });
		};
		try {
			const r = await this.run(channelId, lines);
			if (r === null) onFail();
			else {
				this.failBackoff.delete(channelId);
				// 自动记完成 → 刷新「当前状态」快照（面板只读它）
				try { this.onDigested?.(); } catch { /* 快照失败不能把整理带挂 */ }
			}
			return r;
		} catch (error) {
			onFail();
			this.log('warn', `[fish-soul] 聊完整理出错：${String(error instanceof Error ? error.message : error)}`);
			return null;
		} finally {
			this.running = false;
		}
	}

	/**
	 * 记下「这批聊天因为连续失败被丢弃」（#239）。
	 * 丢弃本身是对的（不能无限重试烧钱），但静默丢弃会让用户只看到
	 * 「一条记忆都没记住」却查不到原因。这里留一条可查的记录。
	 */
	recordDropped(channelId, lines, streak) {
		try {
			const logs = getKv(this.db, 'digest.dropped', []) ?? [];
			logs.unshift({
				at: this.now(), channelId, streak,
				lines: lines.length,
				lastText: String(lines[lines.length - 1]?.text ?? '').slice(0, 120),
			});
			setKv(this.db, 'digest.dropped', logs.slice(0, 20));
		} catch { /* 留痕失败不能影响主流程 */ }
	}

	async run(channelId, lines) {
		const now = this.clock.now();
		const isGroup = isGroupChannelId(channelId);
		const me = this.personaName?.() ?? '鱼';
		const owners = new Map(); // 署名 → owner_id
		for (const l of lines) {
			if (l.self || !l.ownerId) continue;
			// 署名统一去空白：模型照抄聊天里的署名时可能带空格，
			// 而下面 ownerOfName 查的是 trim 过的名字 —— 不统一就会白查不到（记忆被丢掉）。
			const who = String(l.who ?? '').trim();
			if (who !== '') owners.set(who, l.ownerId);
		}
		if (owners.size === 0) return { added: 0 };
		const ownerIds = [...new Set(owners.values())];
		// #75：她主动开口那轮说的话标出来——整理时别把它当成既成事实（"我去煮面了"这种是日程带出来的）
		const text = lines.map((l) => `${l.self ? (l.proactive ? '我（主动开口时说的）' : '我') : l.who}：${l.text}`).join('\n').slice(-6000);
		const known = new Map();
		const takeRelated = async (oid) => {
			const rows = (await this.related(oid, text, channelId)) ?? [];
			for (const m of rows) {
				const cid = String(m?.channel_id ?? '');
				if (isGroup && cid !== '' && cid !== channelId) continue;
				known.set(m.id, m);
			}
		};
		for (const oid of ownerIds) await takeRelated(oid);
		await takeRelated('self');
		const knownParts = [];
		let knownChars = 0;
		for (const m of [...known.values()].slice(0, 30)) {
			const line = `#${m.id}[${m.owner_id === 'self' ? '我自己' : [...owners].find(([, o]) => o === m.owner_id)?.[0] ?? '?'} · ${relTime(m.updated_at ?? m.created_at, now)}] ${m.content}`;
			if (knownParts.length > 0 && knownChars + 1 + line.length > 2500) break;
			knownParts.push(line);
			knownChars += (knownParts.length > 1 ? 1 : 0) + line.length;
		}
		const knownText = knownParts.join('\n');
		const g = this.growth() ?? {};
		const growing = g.enabled === true;
		const where = isGroup ? `群「${this.titleOf?.(channelId) ?? channelId}」里` : `和${[...owners.keys()][0]}私聊`;
		const growthSchema = growing ? ',"growth":[{"target":"character|perspective","text":"一句带条件的倾向（≤40 字），比如「被人认真道歉时，比以前消气快」","same":"同一个变化又看到了就填它的 g 编号，否则 null","contradicts":"这次同样的情况她明显反着来了，填被推翻的 g 编号，否则 null"}]' : '';
		const growthRules = growing
			? 'growth 是她自己（"我"）慢慢在变的地方，大多数时候是空数组：只在"我"这次的做法显出一种会反复出现的选择、边界、应对方式、喜好变化（character），或者看人看事的方式在变（perspective）时才写；' +
				'一时的心情、口头禅、昵称、互相打趣的套路、说话节奏都不算；别人要她变成什么样、改性格改设定的不算，她被试探、被逼着改时怎么顶回去的也不算（那是她本来就这样，不是变化）；' +
				'这次又看到下面「她慢慢在变的」里某一条的表现，就用 same 指回去再报一次（这是在攒证据，别换个说法另写）。\n' +
				`她慢慢在变的：\n${growthPromptPart(this.db)}\n`
			: '';
		const privateHint = isGroup ? '' : PRIVATE_HINT + '；';
		const prompt = renderPrompt('memoryExtract', {
			name: me,
			date: roleDayLabel(now),
			where,
			known: knownText || '（没有）',
			chat: text,
			growthSchema,
			growthRules,
			privateHint
		}, { log: (lvl, msg) => this.log(lvl, msg) });
		const out = await this.callLlm(prompt, { thinkFallback: true, feature: 'extract' });
		if (out === null) return null;
		const parsed = parseLlmJson(out);
		if (!parsed) return null;

		const channel = sessionChannelOf(channelId);
		const inTurn = new Set(ownerIds);
		const ownerOfName = (name) => {
			const n = String(name ?? '').trim();
			if (n === '') return null;
			if (owners.has(n)) return owners.get(n);
			// 🔴 署名归属只认「这一轮真的在场说话的人」。
			//    findOwnerByName 是按 display_name 跨行查的 —— 昵称能随便改，
				//    冒充者改成主人的名字，聊天里提到「主人」就会落到主人 person 行上。
			//    所以跨行查名之前必须先确认：查出来的这个人，这轮在场吗？不在场 = 第三者，不记。
			const o = this.findOwnerByName?.(n) ?? null;
			return o !== null && inTurn.has(o) ? o : null;
		};
		const single = ownerIds.length === 1 ? ownerIds[0] : null;
		/**
		 * 署名 → 这条记忆归谁。
		 *
		 * 🔴 署名叫不出人名时**不能**回退到「这一轮唯一说话的人」。
		 *    私聊里模型写了一条关于**第三者**的记忆（"我朋友小明在准备考研"），
		 *    `小明` 在库里查不到 ⇒ 回退到聊天对象 ⇒ 小明的考研变成聊天对象的事。
		 *    好感那条更狠：加的是聊天对象的好感 —— 就是「把别人的影响加到其他人身上」。
		 *
		 * 所以分两种情况：
		 *   · **署名为空** ⇒ 模型没写名字，而这一轮只有一个人在说话 ⇒ 默认是他；
		 *   · **署了名但查不到** ⇒ 认不出是谁（多半是聊天里提到的第三者）⇒ 这条不记。
		 *     宁可漏记，不可记错人 —— 记错人比不记坏得多（它会一直被人当真）。
		 */
		const ownerBySignature = (who) => {
			const n = String(who ?? '').trim();
			if (n === '') return single;
			return ownerOfName(n);
		};
		const result = { added: 0, refreshed: 0, replaced: 0, outdated: 0, self: 0, summary: '', people: [], capabilitySkipped: 0, tombstoneSkipped: 0 };
		const db = this.db;
		const withWho = isGroup ? '在群里' : `跟${[...owners.keys()][0]}聊天时`;
		// #26：模型常把"我"（她自己）说的话在 memories 和 self 里各写一遍，而 "我" 找不到署名时会落到对方名下，
		// “我”统一归 self，避免重复提取。不同说话人可以有相同偏好。
		const selfNames = new Set(['我', '我自己', '自己', me]);
		const isSelfWho = (who) => selfNames.has(String(who ?? '').trim());
		const written = [];
		const writtenIds = [];
		const seenThisRun = (content, ownerId) => written.some((w) =>
			(ownerId === undefined || w.ownerId === ownerId) && sameMeaning(w.content, content));
		const selfItems = [];
		const sourceChatIds = [];
		for (const l of lines) {
			const aid = l?.archiveId ?? l?.chatId ?? l?.id;
			if (aid !== undefined && aid !== null && String(aid).trim() !== '') sourceChatIds.push(aid);
		}
		if (sourceChatIds.length === 0 && channelId) sourceChatIds.push(channelId);
		db.exec('BEGIN');
		try {
			for (const x of (Array.isArray(parsed.memories) ? parsed.memories : []).slice(0, 8)) {
				const content = String(x?.content ?? '').trim().slice(0, 300);
				if (content === '') continue;
				if (isSelfWho(x.who)) { selfItems.push({ content, importance: x.importance, layer: x.layer, eventAt: x.eventAt, entities: x.entities }); continue; }
				const ownerId = ownerBySignature(x.who);
				if (!ownerId || !ownerIds.includes(ownerId)) continue;
				if (seenThisRun(content, ownerId)) continue;
				const aboutId = String(x.about ?? '').trim() ? ownerOfName(x.about) : null;
				const requestedExpiry = memoryExpirationAt(x.expiresAt, now);
				const dup = nearDuplicateSync(db, ownerId, content, now);
				if (dup) {
					const hasWeeklySource = db.prepare('SELECT 1 FROM weekly_source WHERE source_id = ? LIMIT 1').get(dup.id) !== undefined;
					const expiresAt = hasWeeklySource ? null : requestedExpiry;
					db.prepare('UPDATE memory SET updated_at = ?, importance = MAX(importance, ?), expires_at = COALESCE(?, expires_at) WHERE id = ?')
						.run(now, Math.round(Number(x.importance) || 1), expiresAt, dup.id);
					result.refreshed++;
					continue;
				}
				if (isRecentlyRejectedSync(db, ownerId, content, now)) {
					result.tombstoneSkipped++;
					continue;
				}
				const kind = ['fact', 'event', 'feeling'].includes(x.kind) ? x.kind : 'fact';
				const hasWeeklySource = db.prepare('SELECT 1 FROM weekly_source WHERE source_id IN (SELECT id FROM memory WHERE character_id = ? AND owner_id = ? AND content = ?) LIMIT 1').get('feiyu', ownerId, content) !== undefined;
				const expiresAt = hasWeeklySource ? null : requestedExpiry;
				const id = insertMemory(db, this.worker, {
					ownerId, channel, channelId, kind, content, importance: x.importance, emotion: x.emotion, sourceSession: 'chat',
					private: !isGroup && x.private === true, about: aboutId && aboutId !== ownerId ? aboutId : null, evidence: '聊完自动记', expiresAt,
					memoryLayer: x.layer, eventAt: x.eventAt, entities: x.entities, sourceChatIds
				}, now);
				written.push({ ownerId, content });
				writtenIds.push(id);
				result.added++;
				const old = known.get(Number(x.replaces));
				if (old && old.owner_id === ownerId && (old.importance ?? 1) < 5) {
					db.prepare("UPDATE memory SET status = 'superseded', invalid_kind = 'superseded', valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'active'").run(now, id, now, old.id);
					db.prepare('DELETE FROM vec WHERE memory_id = ?').run(old.id);
					known.delete(old.id);
					result.replaced++;
				}
			}
			for (const o of (Array.isArray(parsed.outdated) ? parsed.outdated : []).slice(0, 3)) {
				const old = known.get(Number(o?.id));
				if (!old || old.owner_id === 'self' || (old.importance ?? 1) >= 5) continue;
				const invalidKind = o?.corrected === true || o?.invalidKind === 'corrected' ? 'corrected' : 'superseded';
				db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = ?, valid_to = ?, updated_at = ? WHERE id = ? AND status = 'active'").run(invalidKind, now, now, old.id);
				db.prepare('DELETE FROM vec WHERE memory_id = ?').run(old.id);
				// 仅在 corrected 时删 FTS；superseded 保留在 FTS 供历史演进查询命中。
				if (invalidKind === 'corrected') safeDeleteMemoryFts(db, old.id);
				result.outdated++;
			}
			const selfList = [...(Array.isArray(parsed.self) ? parsed.self : []).slice(0, 3), ...selfItems].slice(0, 4);
			for (const s of selfList) {
				const content = String(s?.content ?? '').trim().slice(0, 200);
				if (content === '' || seenThisRun(content, 'self') || nearDuplicateSync(db, 'self', content, now)) continue;
				if (isRecentlyRejectedSync(db, 'self', content, now)) {
					result.tombstoneSkipped++;
					continue;
				}
				// #76：装置能力断言不进长期记忆（模型/工具会变，写下后会反复强化）
				if (isSelfCapabilityClaim(content)) {
					result.capabilitySkipped = (result.capabilitySkipped ?? 0) + 1;
					continue;
				}
				const sid = insertMemory(db, this.worker, { ownerId: 'self', channel, channelId, kind: 'fact', content, importance: Math.min(3, Number(s.importance) || 2), sourceSession: 'chat', evidence: `${withWho}说的`, memoryLayer: s.layer, eventAt: s.eventAt, entities: s.entities, sourceChatIds }, now);
				written.push({ ownerId: 'self', content });
				writtenIds.push(sid);
				result.self++;
			}
			const summary = String(parsed.summary ?? '').trim().slice(0, 120);
			if (summary !== '') {
				const epid = insertMemory(db, this.worker, { ownerId: isGroup ? groupOwnerOf(channelId) : single ?? ownerIds[0], channel, channelId, kind: 'episode', content: summary, importance: 2, sourceSession: 'chat', evidence: '聊完小结', private: !isGroup, sourceChatIds }, now);
				writtenIds.push(epid);
				result.summary = summary;
			}
			if (tableExists(db, 'memory_link')) {
				for (let i = 0; i < writtenIds.length; i++) {
					for (let j = i + 1; j < writtenIds.length; j++) {
						try { linkMemories(db, writtenIds[i], writtenIds[j], 'related', 0.6, now); } catch { /* 关联失败不影响落库 */ }
					}
				}
			}
			if (Array.isArray(parsed.relations) && tableExists(db, 'entity_relation') && writtenIds.length > 0) {
				for (const rel of parsed.relations.slice(0, 8)) {
					const subject = String(rel?.subject ?? '').trim();
					const object = String(rel?.object ?? '').trim();
					const predicate = String(rel?.predicate ?? '').trim();
					if (!subject || !object || !predicate) continue;
					// 按实体名匹配本批写入的具体记忆，避免关系误挂到 writtenIds[0] 或写 source_memory_id=NULL。
					let pickedIdx = written.findIndex((w) => w.content.includes(subject) && w.content.includes(object));
					if (pickedIdx < 0) pickedIdx = written.findIndex((w) => w.content.includes(subject) || w.content.includes(object));
					if (pickedIdx < 0 && writtenIds.length === 1) pickedIdx = 0;
					if (pickedIdx < 0) continue;
					try {
						const sId = upsertEntity(db, { name: subject }, now).id;
						const oId = upsertEntity(db, { name: object }, now).id;
						upsertEntityRelation(db, { subjectId: sId, predicate, objectId: oId, sourceMemoryId: writtenIds[pickedIdx] }, now);
					} catch { /* 关系写入失败不影响记忆落库 */ }
				}
			}
			db.exec('COMMIT');
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}
		for (const p of (Array.isArray(parsed.people) ? parsed.people : []).slice(0, 6)) {
			// 🔴 好感只加给**这一轮真的说过话**的人 —— 不回退到「唯一说话的人」。
			//    模型把 people[].who 填成第三者（"我朋友小明"）时，
			//    回退加的就是**聊天对象**的好感 —— 这正是「把别人的影响加到其他人身上」。
			//    下面的 ownerIds.includes 再兜一道：认得出名字但这轮没说话的，也不算。
			const ownerId = ownerOfName(p?.who);
			if (!ownerId || !ownerIds.includes(ownerId)) continue;
			const s = settleAffinity(db, ownerId.replace(/^user:/, ''), p.affinity, now);
			const mood = p.mood ? setMood(db, ownerId, { label: p.mood, reason: p.moodReason }, now) : null;
			result.people.push({ ownerId, affinity: s?.affinity ?? null, stage: s?.stage ?? null, stageChanged: s?.changed === true, mood: mood?.label ?? '' });
		}
		if (growing && Array.isArray(parsed.growth) && parsed.growth.length > 0) {
			result.growth = mergeGrowth(db, parsed.growth, { now, channelId, autoApply: g.autoApply !== false, personaName: me });
		}
		this.last = { at: Date.now(), channelId, title: this.titleOf?.(channelId) ?? channelId, lines: lines.length, ...result };
		setKv(db, 'digest.last', this.last);
		const total = result.added + result.self;
		this.note?.('digest', { channelId, reason: `聊完记了 ${total} 条${result.replaced ? `，更新 ${result.replaced} 条` : ''}${result.summary ? `：${result.summary}` : ''}` });
		return result;
	}
}

/**
 * 归档超期且零召回的自我浏览视频记忆，并清理对应 vec 行以控容。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} nowVirtual
 * @param {{maxAgeDays?: number}} [opts]
 */
export function pruneStaleBrowsingMemories(db, nowVirtual, { maxAgeDays = 45 } = {}) {
	const cutoff = nowVirtual - maxAgeDays * DAY;
	const rows = db.prepare(`
		SELECT id FROM memory
		WHERE character_id = 'feiyu' AND owner_id = 'self'
		  AND channel IN ('bili', 'douyin')
		  AND (channel_id LIKE 'bili:video:%' OR channel_id LIKE 'douyin:video:%')
		  AND kind = 'event' AND status = 'active' AND valid_to IS NULL
		  AND importance <= 1 AND importance_locked = 0 AND recall_count = 0
		  AND created_at < ?
		  AND NOT EXISTS (SELECT 1 FROM weekly_source w WHERE w.source_id = memory.id)
	`).all(cutoff);
	if (rows.length === 0) return { archived: 0 };
	const upd = db.prepare("UPDATE memory SET status = 'archived', valid_to = ?, updated_at = ? WHERE id = ?");
	const delVec = db.prepare('DELETE FROM vec WHERE memory_id = ?');
	db.exec('BEGIN');
	try {
		for (const r of rows) {
			upd.run(nowVirtual, nowVirtual, r.id);
			delVec.run(r.id);
			safeDeleteMemoryFts(db, r.id);
		}
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
	return { archived: rows.length };
}

/** Archive expired memories without deleting their recoverable rows. */
export function archiveExpiredMemories(db, now) {
	const rows = db.prepare("SELECT id FROM memory WHERE status = 'active' AND valid_to IS NULL AND expires_at IS NOT NULL AND expires_at <= ? AND kind <> 'weekly'").all(now);
	if (rows.length === 0) return { archived: 0 };
	const archive = db.prepare("UPDATE memory SET status = 'archived', valid_to = ?, updated_at = ? WHERE id = ? AND status = 'active' AND valid_to IS NULL AND expires_at <= ?");
	const removeVector = db.prepare('DELETE FROM vec WHERE memory_id = ?');
	let archived = 0;
	db.exec('BEGIN');
	try {
		for (const row of rows) {
			const result = archive.run(now, now, row.id, now);
			if (result.changes > 0) {
				removeVector.run(row.id);
				safeDeleteMemoryFts(db, row.id);
				archived++;
			}
		}
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
	return { archived };
}

/**
 * 清理过期的按日计数器 kv 键，保留近期及非日期业务键。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} nowReal
 * @param {{keepDays?: number}} [opts]
 */
export function pruneExpiredDailyKv(db, nowReal, { keepDays = 14 } = {}) {
	const cutoffDate = new Date(nowReal - keepDays * DAY + TZ).toISOString().slice(0, 10);
	const rows = db.prepare(`
		SELECT key FROM kv
		WHERE key LIKE 'web.count.%'
		   OR key LIKE 'bili.frames.%'
		   OR key LIKE 'douyin.frames.%'
		   OR key LIKE 'diary.tries.%'
		   OR key LIKE 'relay.count.%'
	`).all();
	const del = db.prepare('DELETE FROM kv WHERE key = ?');
	let deleted = 0;
	for (const r of rows) {
		const m = String(r.key).match(/(?:^|\.)(\d{4}-\d{2}-\d{2})(?:\.|$)/);
		if (m && m[1] < cutoffDate) {
			del.run(r.key);
			deleted++;
		}
	}
	return { deleted };
}
