/**
 * douyin-intelligence.js —— 抖音模块 Phase 3：个性化兴趣画像 + 爆款结构学习 + 互动效果闭环。
 *
 * 三大能力（全部零外部依赖，数据轻量持久化在 SQLite kv 表，自动做时间衰减与容量剪枝）：
 *  1. 个性化兴趣画像：根据刷视频的真实反馈（划走/看完/点赞/收藏/分享）学习话题、作者与关键词亲和度，
 *     并在推荐流拉回后做「兴趣匹配 + 互动质量 + ε-探索槽位」综合预排序，越刷越贴合角色口味。
 *  2. 爆款结构学习：从刷到的高互动视频里零成本提炼开头钩子类型、篇幅节奏与高共鸣表达特征。
 *  3. 互动效果闭环：追踪自己发出的抖音作品收到的评论与互动表现，把「哪类表达最容易引发回复」反哺进下一次创作提示词。
 */
import { getKv, setKv } from './db.js';
import { tokenizeForBm25 } from './segment.js';

const INTEREST_KEY = 'douyin.interest.profile.v1';
const VIRAL_KEY = 'douyin.viral.patterns.v1';
const FEEDBACK_KEY = 'douyin.post.feedback.v1';

const DAY_MS = 86_400_000;
const HALF_LIFE_DAYS = 14;
const MAX_TAGS = 120;
const MAX_AUTHORS = 80;
const MAX_KEYWORDS = 150;
const MAX_POST_RECORDS = 40;

const HOOK_LABELS = {
	question: '反问/提问开头（容易勾起评论区接话）',
	contrast: '反差/反转切片（前抑后扬，记忆点强）',
	story: '第一人称日常瞬间（像随手发给朋友看，真实感强）',
	list: '短清单/盘点体（信息密度高、易收藏）',
	emotion: '情绪共鸣/碎碎念金句（容易引发同频评论）'
};

const STOP_WORDS = new Set(['这个', '那个', '真的', '一下', '一个', '什么', '怎么', '为什么', '因为', '所以', '但是', '然后', '就是', '还是', '觉得', '感觉', '今天', '现在', '视频', '抖音', '作品', '分享']);

/** 复用仓库内置分词器提取有效关键词，保证跨视频中文短语召回率。 */
export function extractKeywords(text, limit = 8) {
	const clean = String(text ?? '')
		.replace(/https?:\/\/\S+/g, ' ')
		.replace(/#[^\s#]+/g, ' ')
		.replace(/@[^\s@]+/g, ' ');
	const raw = String(tokenizeForBm25(clean) ?? '').split(/\s+/);
	const tokens = [];
	const seen = new Set();
	for (const tok of raw) {
		const w = tok.trim().toLowerCase();
		if (w.length < 2 || STOP_WORDS.has(w) || /^\d+$/.test(w) || seen.has(w)) continue;
		seen.add(w);
		tokens.push(w);
		if (tokens.length >= limit) break;
	}
	return tokens;
}

/** 识别文案的开头钩子类型与篇幅区间。 */
export function extractViralPattern({ title = '', desc = '', tags = [], comments = [], stats = null } = {}) {
	const text = String(desc || title || '').replace(/#[^\s#]+/g, '').trim();
	const len = text.length;
	const lengthBucket = len <= 15 ? 'short' : len <= 35 ? 'medium' : 'long';

	let hookType = 'story';
	if (/[？?]|有没有人|是不是只有我|你们.*吗|谁懂|咋办|怎么会/.test(text)) hookType = 'question';
	else if (/结果|没想到|反转|以为.*其实|本来.*但是|万万没想到|离谱/.test(text)) hookType = 'contrast';
	else if (/[1-9][.、]|第一|盘点|合集|总结|清单|推荐这/.test(text)) hookType = 'list';
	else if (/破防|治愈|泪目|emo|崩溃|开心|幸福|太难了|好想|怀念|瞬间/.test(text)) hookType = 'emotion';

	const digg = Number(stats?.digg_count ?? stats?.diggCount ?? 0) || 0;
	const comment = Number(stats?.comment_count ?? stats?.commentCount ?? (Array.isArray(comments) ? comments.length : 0)) || 0;
	const share = Number(stats?.share_count ?? stats?.shareCount ?? 0) || 0;
	const collect = Number(stats?.collect_count ?? stats?.collectCount ?? 0) || 0;
	const heatScore = Math.log10(1 + digg + comment * 3 + share * 5 + collect * 4);
	const commentRatio = digg > 0 ? comment / digg : 0;

	return {
		hookType,
		lengthBucket,
		length: len,
		tags: (Array.isArray(tags) ? tags : []).map((t) => String(t ?? '').trim()).filter(Boolean).slice(0, 6),
		heatScore: Number(heatScore.toFixed(3)),
		commentRatio: Number(commentRatio.toFixed(4))
	};
}

function decayedWeight(entry, nowMs) {
	if (!entry || typeof entry.w !== 'number') return 0;
	const ageDays = Math.max(0, (nowMs - (Number(entry.t) || nowMs)) / DAY_MS);
	return entry.w * Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
}

function loadInterest(db) {
	const raw = getKv(db, INTEREST_KEY, null);
	if (!raw || typeof raw !== 'object') return { tags: {}, authors: {}, keywords: {} };
	return {
		tags: raw.tags && typeof raw.tags === 'object' ? { ...raw.tags } : {},
		authors: raw.authors && typeof raw.authors === 'object' ? { ...raw.authors } : {},
		keywords: raw.keywords && typeof raw.keywords === 'object' ? { ...raw.keywords } : {}
	};
}

function bumpMap(map, key, delta, nowMs, maxSize) {
	const k = String(key ?? '').trim().toLowerCase();
	if (!k) return;
	const cur = decayedWeight(map[k], nowMs);
	const next = Math.max(-10, Math.min(20, cur + delta));
	map[k] = { w: Number(next.toFixed(3)), t: nowMs };
	const keys = Object.keys(map);
	if (keys.length > maxSize) {
		keys.sort((a, b) => Math.abs(decayedWeight(map[b], nowMs)) - Math.abs(decayedWeight(map[a], nowMs)));
		for (const drop of keys.slice(maxSize)) delete map[drop];
	}
}

/**
 * 记录一次刷视频后的真实行为反馈，更新角色个性化兴趣画像。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ title?: string, desc?: string, author?: string, tags?: string[], skipped?: boolean, liked?: boolean, collected?: boolean, share?: boolean, now?: number }} signal
 */
export function recordWatchSignal(db, signal = {}) {
	if (!db) return null;
	const nowMs = Number(signal.now) || Date.now();
	let delta = signal.skipped ? -1.0 : 1.0;
	if (!signal.skipped) {
		if (signal.liked) delta += 2.5;
		if (signal.collected) delta += 3.5;
		if (signal.share) delta += 4.0;
	}
	const profile = loadInterest(db);
	for (const tag of Array.isArray(signal.tags) ? signal.tags : []) {
		bumpMap(profile.tags, tag, delta, nowMs, MAX_TAGS);
	}
	if (signal.author) bumpMap(profile.authors, signal.author, delta * 0.85, nowMs, MAX_AUTHORS);
	for (const kw of extractKeywords(`${signal.title ?? ''} ${signal.desc ?? ''}`, 6)) {
		bumpMap(profile.keywords, kw, delta * 0.5, nowMs, MAX_KEYWORDS);
	}
	setKv(db, INTEREST_KEY, profile);
	return profile;
}

/** 计算单条推荐流候选视频的「兴趣分 + 互动质量分」。 */
export function scoreCandidate(db, candidate, nowMs = Date.now()) {
	const profile = db ? loadInterest(db) : { tags: {}, authors: {}, keywords: {} };
	const tags = Array.isArray(candidate?.tags) ? candidate.tags : [];
	const author = String(candidate?.author ?? '').trim().toLowerCase();
	const kws = extractKeywords(`${candidate?.title ?? ''} ${candidate?.desc ?? ''}`, 6);

	let interest = 0;
	for (const t of tags) interest += decayedWeight(profile.tags[String(t).trim().toLowerCase()], nowMs);
	if (author) interest += decayedWeight(profile.authors[author], nowMs) * 1.1;
	for (const k of kws) interest += decayedWeight(profile.keywords[k], nowMs) * 0.6;

	const stats = candidate?.stats ?? candidate?.statistics ?? null;
	const digg = Number(stats?.digg_count ?? stats?.diggCount ?? 0) || 0;
	const comment = Number(stats?.comment_count ?? stats?.commentCount ?? 0) || 0;
	const share = Number(stats?.share_count ?? stats?.shareCount ?? 0) || 0;
	const quality = stats ? Math.min(3.5, Math.log10(1 + digg + comment * 3 + share * 5) * 0.65) : 0;

	return {
		total: Number((interest + quality).toFixed(3)),
		interest: Number(interest.toFixed(3)),
		quality: Number(quality.toFixed(3))
	};
}

/**
 * 对推荐流候选做「个性化兴趣 + 视频质量 + 探索多样性」预排序，挑出最值得细看的 count 条。
 * 同一作者单轮最多选 1 条，并保留 exploreRatio（默认 25%）的新领域探索槽位，防止信息茧房。
 */
export function rankFeedCandidates(db, candidates, count, { exploreRatio = 0.25, now = Date.now() } = {}) {
	const list = Array.isArray(candidates) ? candidates : [];
	const n = Math.max(0, Math.min(list.length, Number(count) || 0));
	if (n === 0) return [];
	const scored = list.map((item, idx) => ({ item, idx, score: scoreCandidate(db, item, now) }));

	const exploreSlots = n >= 3 && exploreRatio > 0 ? Math.max(1, Math.floor(n * exploreRatio)) : 0;
	const exploitSlots = n - exploreSlots;
	const picked = [];
	const usedIds = new Set();
	const usedAuthors = new Set();

	const tryAdd = (entry) => {
		const id = String(entry.item?.id ?? entry.idx);
		const author = String(entry.item?.author ?? '').trim().toLowerCase();
		if (usedIds.has(id)) return false;
		if (author && usedAuthors.has(author)) return false;
		usedIds.add(id);
		if (author) usedAuthors.add(author);
		picked.push(entry.item);
		return true;
	};

	// 1. 利用槽：按综合得分（兴趣 + 质量）降序挑选
	const byTotal = [...scored].sort((a, b) => (b.score.total - a.score.total) || (a.idx - b.idx));
	for (const entry of byTotal) {
		if (picked.length >= exploitSlots) break;
		tryAdd(entry);
	}

	// 2. 探索槽：优先挑选尚未形成强偏好的高质新领域视频（|interest| 较小但 quality 较高）
	if (exploreSlots > 0 && picked.length < n) {
		const byExplore = [...scored]
			.filter((e) => !usedIds.has(String(e.item?.id ?? e.idx)) && e.score.interest > -1.5)
			.sort((a, b) => {
				const noveltyA = (a.score.interest <= 0.5 ? 1 : 0) + a.score.quality;
				const noveltyB = (b.score.interest <= 0.5 ? 1 : 0) + b.score.quality;
				return (noveltyB - noveltyA) || (a.idx - b.idx);
			});
		for (const entry of byExplore) {
			if (picked.length >= n) break;
			tryAdd(entry);
		}
	}

	// 3. 若因同作者去重仍未凑满，放宽作者限制按综合分补齐
	for (const entry of byTotal) {
		if (picked.length >= n) break;
		const id = String(entry.item?.id ?? entry.idx);
		if (usedIds.has(id)) continue;
		usedIds.add(id);
		picked.push(entry.item);
	}
	return picked;
}

/** 生成简短的兴趣偏好提示，供刷视频 LLM 观后感与点赞/划走决策保持一致性。 */
export function interestSummaryForPrompt(db, nowMs = Date.now()) {
	if (!db) return '';
	const profile = loadInterest(db);
	const topOf = (map, positive) => Object.entries(map)
		.map(([k, v]) => ({ k, w: decayedWeight(v, nowMs) }))
		.filter((x) => (positive ? x.w >= 1.2 : x.w <= -1.2))
		.sort((a, b) => (positive ? b.w - a.w : a.w - b.w))
		.slice(0, 4)
		.map((x) => x.k);

	const likes = [...new Set([...topOf(profile.tags, true), ...topOf(profile.keywords, true)])].slice(0, 5);
	const dislikes = [...new Set([...topOf(profile.tags, false), ...topOf(profile.keywords, false)])].slice(0, 4);
	const parts = [];
	if (likes.length) parts.push(`你最近偏爱看：${likes.join('、')}`);
	if (dislikes.length) parts.push(`最近经常划走：${dislikes.join('、')}`);
	return parts.join('；');
}

/** 记录一条高互动/喜欢的爆款结构样本，供创作灵感提炼。 */
export function recordViralObservation(db, sample = {}) {
	if (!db) return null;
	const pattern = extractViralPattern(sample);
	const likedOrStrong = sample.liked === true || sample.collected === true || sample.share === true || pattern.heatScore >= 3.7 || pattern.commentRatio >= 0.03;
	if (!likedOrStrong) return null;

	const raw = getKv(db, VIRAL_KEY, null);
	const state = raw && typeof raw === 'object'
		? { hooks: { ...(raw.hooks ?? {}) }, lengths: { ...(raw.lengths ?? {}) }, samples: Number(raw.samples) || 0 }
		: { hooks: {}, lengths: {}, samples: 0 };

	const weight = Math.max(1, pattern.heatScore || 1.5);
	state.hooks[pattern.hookType] = Number(((Number(state.hooks[pattern.hookType]) || 0) + weight).toFixed(2));
	state.lengths[pattern.lengthBucket] = Number(((Number(state.lengths[pattern.lengthBucket]) || 0) + weight).toFixed(2));
	state.samples += 1;
	setKv(db, VIRAL_KEY, state);
	return state;
}

/** 记录自己发出的一条抖音作品，初始化效果追踪条目。 */
export function recordPostPublished(db, { postId = '', content = '', now = Date.now() } = {}) {
	if (!db) return null;
	const text = String(content ?? '').trim();
	if (!text) return null;
	const pattern = extractViralPattern({ desc: text });
	const list = Array.isArray(getKv(db, FEEDBACK_KEY, [])) ? [...getKv(db, FEEDBACK_KEY, [])] : [];
	const key = String(postId || `local_${now}`);
	const idx = list.findIndex((x) => x.postId === key);
	const entry = {
		postId: key,
		snippet: text.slice(0, 60),
		hookType: pattern.hookType,
		lengthBucket: pattern.lengthBucket,
		comments: 0,
		replies: 0,
		diggs: 0,
		createdAt: now
	};
	if (idx >= 0) list[idx] = { ...list[idx], ...entry, comments: list[idx].comments, replies: list[idx].replies, diggs: list[idx].diggs };
	else list.unshift(entry);
	const trimmed = list.slice(0, MAX_POST_RECORDS);
	setKv(db, FEEDBACK_KEY, trimmed);
	return entry;
}

/** 回流自己作品收到的评论/回复/点赞数据，形成创作效果闭环。 */
export function recordPostEngagement(db, { postId = '', subject = '', commentDelta = 0, replied = false, diggCount = null } = {}) {
	if (!db) return null;
	const list = Array.isArray(getKv(db, FEEDBACK_KEY, [])) ? [...getKv(db, FEEDBACK_KEY, [])] : [];
	const pid = String(postId ?? '').trim();
	const subj = String(subject ?? '').trim().slice(0, 20);
	let item = pid ? list.find((x) => x.postId === pid) : null;
	if (!item && subj) item = list.find((x) => x.snippet && (x.snippet.includes(subj) || subj.includes(x.snippet.slice(0, 12))));
	if (!item) {
		if (!pid && !subj) return null;
		const pattern = extractViralPattern({ desc: subject });
		item = {
			postId: pid || `subj_${Date.now()}`,
			snippet: String(subject ?? '').slice(0, 60),
			hookType: pattern.hookType,
			lengthBucket: pattern.lengthBucket,
			comments: 0,
			replies: 0,
			diggs: 0,
			createdAt: Date.now()
		};
		list.unshift(item);
	}
	if (Number(commentDelta) > 0) item.comments = (Number(item.comments) || 0) + Number(commentDelta);
	if (replied) item.replies = (Number(item.replies) || 0) + 1;
	if (diggCount !== null && Number.isFinite(Number(diggCount))) item.diggs = Math.max(Number(item.diggs) || 0, Number(diggCount));
	setKv(db, FEEDBACK_KEY, list.slice(0, MAX_POST_RECORDS));
	return item;
}

/**
 * 综合「刷到的爆款结构规律 + 自己历史作品的真实互动回流」，生成 1~2 行自然创作参考注入提示词。
 * 若暂无足够样本返回空串，保持零噪音。
 */
export function buildCreationGuidance(db) {
	if (!db) return '';
	const lines = [];

	const viral = getKv(db, VIRAL_KEY, null);
	if (viral && Number(viral.samples) >= 2 && viral.hooks) {
		const topHooks = Object.entries(viral.hooks)
			.sort((a, b) => Number(b[1]) - Number(a[1]))
			.slice(0, 2)
			.map(([k]) => HOOK_LABELS[k])
			.filter(Boolean);
		if (topHooks.length) lines.push(`近期高互动内容规律：${topHooks.join('；')}。`);
	}

	const posts = Array.isArray(getKv(db, FEEDBACK_KEY, [])) ? getKv(db, FEEDBACK_KEY, []) : [];
	const scored = posts
		.map((p) => ({ ...p, eng: (Number(p.diggs) || 0) + (Number(p.comments) || 0) * 3 + (Number(p.replies) || 0) * 2 }))
		.filter((p) => p.eng > 0)
		.sort((a, b) => b.eng - a.eng);
	if (scored.length > 0) {
		const best = scored[0];
		const label = HOOK_LABELS[best.hookType] ?? best.hookType;
		lines.push(`你自己之前发过互动最好的风格是「${label}」（例如《${best.snippet.slice(0, 24)}》收到 ${best.comments} 条评论），可以自然借鉴这种感觉，别照抄原句。`);
	}

	return lines.join('\n');
}
