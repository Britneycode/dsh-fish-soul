/**
 * retrieval.js —— 远程向量、补偿 RRF 召回、单队列世代锁 Worker（设计方案 §8/§9，审查 #06/#08）。
 *
 *  - 向量只用远程 OpenAI 兼容 POST {baseURL}/embeddings，内置 fetch，零依赖；
 *  - 写入 vec.blob 前 L2 归一化 + Float32 小端序，检索时纯点积；
 *  - 点积前预过滤有效 memory_id（character/owner/status/valid_to），防脏向量混入；
 *  - 未向量化新记忆向量侧 0.85× 对称补偿（审查 #06，保验收第 2 条"下一轮能召回"）；
 *  - 单队列双优先级串行 Worker：实时队列高优不限速，重建存量 32 条/分钟（物理钟令牌）；
 *  - generation_id 世代锁：切换模型/端点/维度或重建时 +1 清表，Worker 写库前校验世代；
 *  - Fail-open 铁律：未配 Key / 网络异常 / 800ms 物理超时 → 立即降级纯 BM25，绝不断对话。
 */
import { bm25Search, queryForBm25, splitKeywords, tokenizeForBm25, CHAR_WEIGHT } from './segment.js';
import { decayFactor } from './soul-memory.js';
import { bumpGeneration, getKv, readVecMeta, setKv, writeVecMeta } from './db.js';
import { isGroupChannelId, isGroupSessionChannel } from './gateway-util.js';
import { searchMemoryFts } from './memory-fts.js';
import { parseTemporalIntent, temporalScoreBoost, memoryEffectiveTime } from './memory-temporal.js';
import { graphRecallRanks } from './memory-graph.js';
import { mmrDiversify, RerankClient, normalizeRerankConfig } from './memory-rerank.js';

export { RerankClient, normalizeRerankConfig };

const RRF_K = 60;
const GRAPH_RRF_WEIGHT = 0.85;
const TEMPORAL_RRF_WEIGHT = 0.45;
const PENDING_VEC_COMPENSATION = 0.85;
export const VEC_CONTRAST_LOW = 0.015;
export const VEC_CONTRAST_HIGH = 0.05;
export const VEC_CONTRAST_FLOOR = 0.25;
export const LEXICAL_ANCHOR_RATIO = 1.25;
export const LEXICAL_ANCHOR_BOOST = 1.15;
const REBUILD_RATE_PER_MIN = 32;

/**
 * 向量相似度区分度权重：前十名余弦相似度挤在一起时，向量排名信息量低，线性降权至下限。
 * @param {Array<{sim?:number}|number>} sims 按相似度降序排列的列表
 * @returns {number} 区间 [VEC_CONTRAST_FLOOR, 1]
 */
export function vectorContrastWeight(sims) {
	if (!Array.isArray(sims) || sims.length < 4) return 1;
	const top = Number(sims[0]?.sim ?? sims[0]);
	const refItem = sims[Math.min(sims.length - 1, 9)];
	const ref = Number(refItem?.sim ?? refItem);
	if (!Number.isFinite(top) || !Number.isFinite(ref)) return 1;
	const spread = Math.max(0, top - ref);
	if (spread >= VEC_CONTRAST_HIGH) return 1;
	if (spread <= VEC_CONTRAST_LOW) return VEC_CONTRAST_FLOOR;
	return VEC_CONTRAST_FLOOR + (1 - VEC_CONTRAST_FLOOR) * ((spread - VEC_CONTRAST_LOW) / (VEC_CONTRAST_HIGH - VEC_CONTRAST_LOW));
}

/**
 * 从查询文本提取需要精确匹配的词法锚点（编号 / 日期 / 三位及以上数字）。
 * @param {string} query
 * @returns {string[]}
 */
export function extractLexicalAnchors(query) {
	const text = String(query ?? '').toLowerCase();
	if (text === '') return [];
	const patterns = [
		/[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+/gi,
		/[a-z]+\d+[a-z0-9_-]*/gi,
		/\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?/g,
		/\d{1,2}月\d{1,2}[日号]?/g,
		/\b\d{3,}\b/g
	];
	const out = new Set();
	for (const re of patterns) {
		for (const m of text.match(re) ?? []) {
			if (m !== '') out.add(m.toLowerCase());
		}
	}
	return [...out];
}

/**
 * 计算值得在 RRF 中做词法锚点保护的记忆 id：
 *  - 条件 A：查询含编号/日期/数字锚点且该条整词命中并包含全部锚点；
 *  - 条件 B：整词命中的第一名显著领先第二名（>= LEXICAL_ANCHOR_RATIO）或唯一整词命中。
 * @param {{ query: string, rows: Array<{id:number, content?:string, keywords?:string}>, bm25All: Array<{id:number, score:number, full?:boolean}> }} params
 * @returns {Set<number>}
 */
export function computeLexicalAnchorIds({ query, rows, bm25All }) {
	const ids = new Set();
	if (!Array.isArray(bm25All) || bm25All.length === 0) return ids;
	const anchors = extractLexicalAnchors(query);
	if (anchors.length > 0) {
		const rowById = new Map((rows ?? []).map((r) => [r.id, r]));
		for (const hit of bm25All) {
			if (hit.full === false) continue;
			const row = rowById.get(hit.id);
			if (!row) continue;
			const hay = `${String(row.content ?? '')} ${String(row.keywords ?? '')}`.toLowerCase();
			if (anchors.every((a) => hay.includes(a))) ids.add(hit.id);
		}
	}
	const fullHits = bm25All.filter((r) => r.full !== false);
	if (fullHits.length === 1) {
		ids.add(fullHits[0].id);
	} else if (fullHits.length >= 2 && fullHits[1].score > 0 && fullHits[0].score / fullHits[1].score >= LEXICAL_ANCHOR_RATIO) {
		ids.add(fullHits[0].id);
	}
	return ids;
}
const REALTIME_BATCH = 32;
const REBUILD_MAX_BATCH = 8;
const REALTIME_MAX_ATTEMPTS = 5;
const MAX_REALTIME_QUEUE = 2000;

// ───────────────────────── 时间意图（#78） ─────────────────────────
// 问「刚才」问的就是最近的，可检索这一层原来听不出来：
//   ① 刷视频的记忆写进来时 importance 恒为 1（lib/browse.js），30 天半衰期还会淡；
//   ② BM25 里「刷」「视频」在几百条记忆里都出现过，idf 几乎为 0，「刚才」「什么」几乎查不到；
//   ③ 于是「你刚才刷了什么视频呀」没有一个词有区分度，排名全由重要度和分层决定 —— 老记忆赢；
//      刚刷的那几条甚至进不了 BM25 前 50（候选池先被砍掉了，事后加权救不回来）。
// 这里给近期记忆一条通路：查询带时间词时，窗口内的记忆先进候选池（截断之前），排序时再加权。
// 只改排序，不造记忆：没对上词的记忆分数就是 0，进不了池，也不会被捞出来。
const DAY_MS = 86_400_000;
/**
 * 滚动时间窗：时间词 → 往前看几天。
 * 「刚才 / 刚刚 / 刚」是一两天内，「最近 / 近期」是这几天。
 */
const ROLLING_INTENT_DAYS = new Map([
	['刚才', 1], ['刚刚', 1], ['刚刚才', 1], ['方才', 1], ['刚', 1],
	['上次', 3], ['上回', 3],
	['最近', 3], ['近期', 3]
]);
/**
 * 问句里的空词：对上它们不算"对上内容"。
 * 「什么」「怎么」在记忆正文里到处都是（真机库里 33 条含「什么」），拿它们当内容词，
 * 谁都能被算成"对上了" —— 「我最近心情怎么样」会被不相干的近期记忆挤掉。
 * 只在时间意图这条通路上排除，不动 segment.js 的停用词表（那会动到所有查询的老排名）。
 */
const EMPTY_QUERY_TERMS = new Set([
	'什么', '怎么', '怎样', '咋', '啥', '哪个', '哪些', '为什么', '为啥'
]);

/**
 * 指代词与泛动词：命中它们**不代表命中了话题**。
 *
 * 🔴 真机事故：「上次那个梗」里，一条刷视频的记忆因为正文含「那个」被当成了"那个梗"，
 * 直接排到第一 —— 问的是梗，答的却是刷视频，等于想起了一件没发生的事。
 *
 * 这些词不算「内容词」（不该让一条记忆因为它们被提上来），
 * 但它们在问句里仍然算数 —— 所以单列一档，不跟疑问空词混在一起。
 * 「说/问/看」这类在 lib/segment.js 的停用词表里已经滤掉了，不重复列。
 */
const GENERIC_QUERY_TERMS = new Set([
	'那个', '这个', '这些', '那些', '这样', '那样', '这么', '那么',
	'干', '弄', '事', '东西', '会儿',
	// 疑问代词：问法，不是话题。「谁说的」里的「谁」不该让日记靠它被提上来。
	'谁', '谁的', '哪儿', '哪', '哪里', '多少', '几个', '咋样', '如何',
	// 泛指的说法：「他说的」「我讲的」指的是某句话，不是话题
	'说的', '讲的'
]);
/**
 * 时间意图的内容词上限：超过这个数说明这不是一句问话，是一整段转录
 * （整理记忆时把聊天尾巴整段丢进来查，见 lib/index.js 的 related）—— 那种场合不按时间意图重排。
 */
const MAX_INTENT_CORE_TERMS = 12;
/** 一次最多提升多少条近期记忆：免得一整批近期记忆把老记忆的排名全挤到后面。 */
const MAX_PROMOTED_RECENT = 20;
/** 窗口内记忆在最终排序里的加权：要压过分层权重 recent 1.1 / longTerm 1.2 的差距。 */
export const RECENCY_BOOST = 1.5;

// ───────────────────────── 关系阶段加权（#383） ─────────────────────────
// 值域与 soul-memory.js 的 STAGES 一致；权重只做温和乘算，内容相关性仍然主导排序。
// interaction_count 与 stage 高度相关，不再叠乘（双重加权会把老熟人刷屏）。
export const RELATION_STAGE_WEIGHTS = Object.freeze({ close: 1.15, friend: 1.05 });
/** 关系权重的合法区间：只做温和乘算，不许是任意大 / 负数 / NaN。 */
export const RELATION_WEIGHT_MIN = 1;
export const RELATION_WEIGHT_MAX = 1.5;

/**
 * 把一个权重夹进合法区间（非数字 / NaN / 越界一律不放行）。
 * 读侧夹一次还不够：权重一旦被写坏，乘进分数就是 NaN —— 那一行会直接消失，
 * 而且排序比较全是 NaN，整轮次序都不可信。
 */
export function clampRelationWeight(value, fallback = 1) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(RELATION_WEIGHT_MAX, Math.max(RELATION_WEIGHT_MIN, n));
}

/**
 * 关系阶段 → 权重。
 * 🔴 必须用 Object.hasOwn 查表：`RELATION_STAGE_WEIGHTS['constructor']` 不是 undefined，
 *    而是 Object 构造函数本身 —— `?? 1` 拦不住它，乘进分数就是 NaN。
 */
export function relationWeight(stage) {
	if (!Object.hasOwn(RELATION_STAGE_WEIGHTS, stage)) return 1;
	return clampRelationWeight(RELATION_STAGE_WEIGHTS[stage], 1);
}

/**
 * owner_id / about 里存的是 person 键（`user:<canonical_id>`），统一剥成 canonical_id。
 * 'self'（她自己的记忆）和空串都不是 person ⇒ 返回空串。
 */
export function personKeyOf(value) {
	const s = String(value ?? '').trim();
	if (s === '' || s === 'self') return '';
	return s.startsWith('user:') ? s.slice(5) : s;
}

/**
 * 这一行记忆该拿多少关系权重 —— 🔴 必须**按行**差异化（#415）。
 *
 * 原实现对**全体候选**乘同一个正数（当前说话人的关系阶段），而排序只看分数比：
 * 全体同乘一个正数是恒等变换 ⇒ 关系加权在生产路径上数学上完全无效。
 *
 * 现在只给「与当前说话人直接相关」的行加权：他自己的记忆（owner_id 是他）、
 * 关于他的记忆（about 是他）。角色通用记忆（owner_id='self'）保持 ×1.0 ——
 * 通用记忆不因为对面坐着谁而更重要。
 */
export function relationWeightOf(row, speakerKey, stage) {
	const key = personKeyOf(speakerKey);
	if (key === '') return 1;
	const w = relationWeight(stage);
	if (w <= 1) return 1;
	if (personKeyOf(row?.owner_id) === key || personKeyOf(row?.about) === key) return w;
	return 1;
}

/** number[] → L2 归一化后的 Float32 小端序 Buffer。 */
export function normalizeToBlob(vec) {
	let sumSq = 0;
	for (const v of vec) sumSq += v * v;
	const norm = Math.sqrt(sumSq) || 1;
	const f32 = new Float32Array(vec.length);
	for (let i = 0; i < vec.length; i++) f32[i] = vec[i] / norm;
	return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

/** Buffer → Float32Array（小端序，零拷贝视图）。 */
export function blobToF32(blob) {
	if (blob instanceof Uint8Array && blob.byteOffset % 4 === 0) {
		return new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
	}
	const buf = Buffer.from(blob);
	return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

/** 两个 L2 归一化向量的点积（= 余弦相似度）。 */
function dot(a, b) {
	const n = Math.min(a.length, b.length);
	let s = 0;
	for (let i = 0; i < n; i++) s += a[i] * b[i];
	return s;
}

export class EmbeddingClient {
	/** @param {() => object} getConfig 读取当前向量配置（enabled/baseURL/apiKey/model/timeoutMs/writeTimeoutMs） */
	constructor(getConfig) {
		this.getConfig = getConfig;
		this.queryCache = new Map();
	}

	/**
	 * 远程 embedding（带失败原因）。超时用真实物理时钟：
	 * 查询路径默认 800ms（不拖慢回复），写入/重建路径用 writeTimeoutMs（默认 10s，批量 32 条 800ms 必超时）。
	 * @returns {Promise<{ok:true, vectors:number[][], latencyMs:number} | {ok:false, error:string, latencyMs:number}>}
	 */
	async embedDetailed(inputs, { timeoutMs, useCache = false } = {}) {
		const cfg = this.getConfig();
		const started = Date.now();
		if (!cfg.enabled || !cfg.baseURL || !cfg.apiKey || !cfg.model) {
			return { ok: false, error: 'NOT_CONFIGURED', latencyMs: 0 };
		}
		const cacheKey = useCache && inputs.length === 1 ? `${cfg.baseURL}\0${cfg.model}\0${inputs[0]}` : null;
		if (cacheKey !== null && this.queryCache.has(cacheKey)) {
			const cached = this.queryCache.get(cacheKey);
			this.queryCache.delete(cacheKey);
			this.queryCache.set(cacheKey, cached);
			return { ok: true, vectors: [cached], latencyMs: 0 };
		}
		const limit = timeoutMs ?? cfg.timeoutMs ?? 800;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), limit);
		try {
			const res = await fetch(`${cfg.baseURL.replace(/\/+$/, '')}/embeddings`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
				body: JSON.stringify({ model: cfg.model, input: inputs }),
				signal: controller.signal
			});
			if (!res.ok) return { ok: false, error: `HTTP_${res.status}`, latencyMs: Date.now() - started };
			const data = await res.json();
			const rows = Array.isArray(data?.data) ? data.data : [];
			if (rows.length !== inputs.length || !Array.isArray(rows[0]?.embedding)) {
				return { ok: false, error: 'BAD_RESPONSE', latencyMs: Date.now() - started };
			}
			// 按 index 排序：部分网关不保证返回顺序
			rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
			const vectors = rows.map((r) => r.embedding);
			if (cacheKey !== null) {
				this.queryCache.delete(cacheKey);
				this.queryCache.set(cacheKey, vectors[0]);
				if (this.queryCache.size > 128) this.queryCache.delete(this.queryCache.keys().next().value);
			}
			return { ok: true, vectors, latencyMs: Date.now() - started };
		} catch (error) {
			const timedOut = controller.signal.aborted;
			return { ok: false, error: timedOut ? `TIMEOUT_${limit}MS` : 'NETWORK', latencyMs: Date.now() - started };
		} finally {
			clearTimeout(timer);
		}
	}

	/** 兼容旧接口：失败返回 null（fail-open）。 */
	async embed(inputs, opts) {
		const r = await this.embedDetailed(inputs, opts);
		return r.ok ? r : null;
	}

	/** 连通性探测：返回维度/延迟，失败时给出真实原因（401/超时/网络/响应格式）。 */
	async probe() {
		const cfg = this.getConfig();
		const r = await this.embedDetailed(['ping'], { timeoutMs: Math.max(cfg.timeoutMs ?? 800, 3000) });
		if (!r.ok) return { ok: false, latencyMs: r.latencyMs, errorCode: r.error };
		return { ok: true, latencyMs: r.latencyMs, detectedDim: r.vectors[0].length };
	}
}

/** 向量索引当前是否可用于检索：状态非 stale、维度已知、且配置模型与索引模型一致（防混模型）。 */
function vectorIndexUsable(meta, embeddingCfg) {
	return meta !== null && meta.dim > 0 && meta.status !== 'stale' &&
		(embeddingCfg?.model ?? '') === meta.model_id;
}

/** 当前说话人的关系阶段（只按 ownerId 查一个 person 行，群里也不扩大到全群）。 */
function relationStageOf(db, ownerId) {
	const key = personKeyOf(ownerId);
	if (key === '') return null;
	return db.prepare('SELECT relation_stage FROM person WHERE canonical_id = ?')
		.get(key)?.relation_stage ?? null;
}

/** 召回会话作用域归一（#547）：仅认 'private-shared'，其余一律回退默认严格的 'channel'（#492）。 */
export function normalizeChannelScope(value) {
	return value === 'private-shared' ? 'private-shared' : 'channel';
}

/**
 * 会话隔离（#492 / #547）：只放行当前 channelId 的记忆；channel_id = '' 的老数据仅
 * owner_id='self' 且 visibility='normal' 视为全局可见，其余空 channel_id 行不跨会话放行。
 * channelId 传 '' 表示「会话未知」——只放行那类老全局 self（不得回退成全库 self）；
 * channelId 为 undefined 表示调用方没带会话上下文（仅测试 / 离线工具），保持旧的无频道过滤。
 * 当 channelScope === 'private-shared' 且为已识别的说话人、非群聊、!excludePrivate 时，
 * 允许跨非群私聊通道召回同一说话人的记忆及 self+normal 非群记忆（不放宽 about / self+private / 群聊）。
 */
const SELF_LIFE_SQL = `(owner_id = 'self' AND visibility = 'normal' AND channel IN ('bili', 'douyin', 'self') AND (channel_id = '' OR channel_id LIKE 'bili:video:%' OR channel_id LIKE 'douyin:video:%' OR channel_id LIKE 'bili:post:%' OR channel_id LIKE 'douyin:post:%'))`;
const SELF_DIARY_SQL = `(owner_id = 'self' AND kind = 'diary' AND channel_id = '')`;
const CHANNEL_SCOPE_SQL = `((? <> '' AND (channel_id = ? OR ${SELF_LIFE_SQL} OR (? = 1 AND ${SELF_DIARY_SQL}))) OR (channel_id = '' AND owner_id = 'self' AND visibility = 'normal'))`;
const PRIVATE_SHARED_SCOPE_SQL = `(channel_id = ? OR (channel_id = '' AND owner_id = 'self' AND visibility = 'normal') OR (channel_id <> '' AND (owner_id = ? OR (owner_id = 'self' AND visibility = 'normal')) AND COALESCE(channel, '') NOT IN ('qq-group', 'douyin-group', 'ext-group') AND channel_id NOT LIKE 'group:%' AND channel_id NOT LIKE 'douyin-group:%' AND channel_id NOT LIKE 'ext:%:group:%') OR ${SELF_LIFE_SQL} OR (? = 1 AND ${SELF_DIARY_SQL}))`;
const STATUS_ACTIVE_SQL = `status = 'active' AND valid_to IS NULL`;
const STATUS_WITH_HISTORY_SQL = `((status = 'active' AND valid_to IS NULL) OR (status = 'superseded' AND COALESCE(invalid_kind, 'superseded') != 'corrected') OR (status = 'outdated' AND COALESCE(invalid_kind, 'superseded') = 'superseded'))`;

const TIME_RANGE_ALIASES = new Map([
	['today', '今天'],
	['yesterday', '昨天'],
	['this_week', '本周'],
	['last_week', '上周'],
	['this_month', '这个月'],
	['last_month', '上个月'],
	['this_year', '今年'],
	['last_year', '去年']
]);

/** 判断本轮是否允许召回角色私密日记（仅主人非群非空会话或桌面端）。 */
export function canAccessDiary({ ownerId, excludePrivate = false, channelId, allowDiary } = {}) {
	if (allowDiary === false) return false;
	return ownerId === 'user:master'
		&& !excludePrivate
		&& (channelId === undefined || (channelId !== '' && !isGroupChannelId(channelId)));
}

function channelScopeClause(channelId, ownerId, { excludePrivate = false, channelScope = 'channel', allowDiary } = {}) {
	const diaryAllowed = canAccessDiary({ ownerId, excludePrivate, channelId, allowDiary });
	if (channelId === undefined) return { scoped: false, shared: false, allowDiary: diaryAllowed, expr: '', sql: '', params: [] };
	const verifiedOwner = typeof ownerId === 'string' && ownerId !== '' && ownerId !== 'self' && ownerId !== 'user:unknown' && ownerId !== 'unknown';
	const shared = normalizeChannelScope(channelScope) === 'private-shared' && channelId !== '' && verifiedOwner && !excludePrivate && !isGroupChannelId(channelId);
	const expr = shared ? PRIVATE_SHARED_SCOPE_SQL : CHANNEL_SCOPE_SQL;
	const params = shared ? [channelId, ownerId, diaryAllowed ? 1 : 0] : [channelId, channelId, diaryAllowed ? 1 : 0];
	return { scoped: true, shared, allowDiary: diaryAllowed, expr, sql: `AND ${expr}`, params };
}

function mergeTimeRange(baseIntent, timeRange, now) {
	if (!timeRange) return baseIntent;
	if (typeof timeRange === 'string') {
		const raw = timeRange.trim();
		if (raw === '') return baseIntent;
		const mapped = TIME_RANGE_ALIASES.get(raw.toLowerCase()) ?? raw;
		const parsed = parseTemporalIntent(mapped, now);
		if (!parsed.hasTemporal && !parsed.historicalIntent) return baseIntent;
		const rangeStart = parsed.rangeStart ?? baseIntent.rangeStart;
		const rangeEnd = parsed.rangeEnd ?? baseIntent.rangeEnd;
		const isRolling = parsed.isRolling || baseIntent.isRolling;
		const rollingDays = parsed.isRolling
			? (baseIntent.isRolling && baseIntent.rollingDays !== null ? Math.min(parsed.rollingDays, baseIntent.rollingDays) : parsed.rollingDays)
			: baseIntent.rollingDays;
		const cues = [...new Set([...(baseIntent.matchedCues ?? []), ...(parsed.matchedCues ?? [])])];
		return {
			hasTemporal: Boolean(isRolling || (rangeStart !== null && rangeEnd !== null)),
			isRolling,
			rollingDays,
			rangeStart,
			rangeEnd,
			historicalIntent: Boolean(baseIntent.historicalIntent || parsed.historicalIntent),
			matchedCues: cues
		};
	}
	if (typeof timeRange === 'object') {
		const parseBound = (v, isEnd = false) => {
			if (typeof v === 'number' && Number.isFinite(v)) return v;
			if (typeof v === 'string' && v.trim() !== '') {
				const s = v.trim();
				// 纯日期字符串按角色时区 UTC+8 解析，避免与 parseEventDateText 差 8 小时。
				const iso = /^\d{4}-\d{2}-\d{2}$/.test(s)
					? `${s}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+08:00`
					: s;
				const t = Date.parse(iso);
				return Number.isFinite(t) ? t : null;
			}
			return null;
		};
		const start = parseBound(timeRange.start, false);
		const end = parseBound(timeRange.end, true);
		if (start !== null && end !== null && end > start) {
			return {
				...baseIntent,
				hasTemporal: true,
				rangeStart: start,
				rangeEnd: end,
				matchedCues: [...new Set([...(baseIntent.matchedCues ?? []), 'timeRange'])]
			};
		}
	}
	return baseIntent;
}

function hasTable(db, name) {
	return db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(name) !== undefined;
}

function ftsCoversCandidates(db, rows) {
	if (rows.length === 0 || !hasTable(db, 'memory_fts')) return false;
	try {
		if (rows.length <= 500) {
			const placeholders = rows.map(() => '?').join(',');
			const ids = rows.map((r) => r.id);
			const n = Number(db.prepare(`SELECT COUNT(*) AS n FROM memory_fts WHERE rowid IN (${placeholders})`).get(...ids)?.n ?? 0);
			return n === rows.length;
		}
		// >500 时精确核对候选 ID 覆盖率，避免残留的 archived FTS 行掩盖漏同步的活跃记忆。
		const missing = db.prepare(
			'SELECT 1 FROM json_each(?) j LEFT JOIN memory_fts ON memory_fts.rowid = CAST(j.value AS INTEGER) WHERE memory_fts.rowid IS NULL LIMIT 1'
		).get(JSON.stringify(rows.map((r) => r.id)));
		return missing === undefined;
	} catch {
		return false;
	}
}

function hasGraphData(db, characterId) {
	if (!hasTable(db, 'entity') || !hasTable(db, 'memory_entity') || !hasTable(db, 'entity_relation') || !hasTable(db, 'memory_link')) {
		return false;
	}
	try {
		if (db.prepare('SELECT 1 FROM entity WHERE character_id = ? LIMIT 1').get(characterId)) return true;
		if (db.prepare('SELECT 1 FROM memory_link LIMIT 1').get()) return true;
		return false;
	} catch {
		return false;
	}
}

function confidenceWeightOf(row) {
	const layer = String(row?.memory_layer ?? '');
	const conf = Number(row?.confidence ?? 1);
	if (!Number.isFinite(conf)) return 1;
	const clamped = Math.min(1, Math.max(0, conf));
	if ((layer === 'opinion' || layer === 'observation') && clamped < 1) {
		return 0.7 + 0.3 * clamped;
	}
	return 1;
}

function isExactInTemporalRange(row, intent) {
	if (!intent || intent.rangeStart === null || intent.rangeEnd === null) return false;
	const rs = intent.rangeStart;
	const re = intent.rangeEnd;
	const eff = memoryEffectiveTime(row);
	if (eff > 0 && eff >= rs && eff < re) return true;
	const vf = Number(row?.valid_from);
	const vt = row?.valid_to === null || row?.valid_to === undefined ? NaN : Number(row.valid_to);
	const rowStart = Number.isFinite(vf) && vf > 0 ? vf : eff;
	return Number.isFinite(vt) && vt > 0 && rowStart > 0 && vt > rowStart && rowStart < re && vt > rs;
}

function candidateIdsUnion(characterId, ownerId, includeHistory = false) {
	const statusSql = includeHistory ? STATUS_WITH_HISTORY_SQL : STATUS_ACTIVE_SQL;
	// 拆成 UNION 三支，让 SQLite 分别走 idx_memory_owner_active / idx_memory_about 索引，避免 OR 退化为全活跃表扫描。
	const sql = `
		SELECT id FROM memory WHERE character_id = ? AND ${statusSql} AND owner_id = ?
		UNION
		SELECT id FROM memory WHERE character_id = ? AND ${statusSql} AND owner_id = 'self'
		UNION
		SELECT id FROM memory WHERE character_id = ? AND ${statusSql} AND about = ? AND visibility = 'normal'
	`;
	return { sql, params: [characterId, ownerId, characterId, characterId, ownerId] };
}

/**
 * 有效候选集（召回过滤，审查 #07）：角色自身 + 当前说话人 + 别人说的关于当前说话人的事（不含私密的）。
 * excludePrivate：群里不拿私聊里说的私密记忆。
 * channelId：当前会话（#492 会话隔离；undefined = 不过滤频道，仅离线调用）。
 * includeHistory：历史演进查询时额外放行 status='superseded' 且非 corrected 的旧事实。
 */
function loadCandidates(db, characterId, ownerId, { excludePrivate = false, channelId, channelScope = 'channel', includeHistory = false, allowDiary } = {}) {
	const scope = channelScopeClause(channelId, ownerId, { excludePrivate, channelScope, allowDiary });
	const union = candidateIdsUnion(characterId, ownerId, includeHistory);
	const sql = `
		SELECT id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
		       created_at, updated_at, visibility, about, recall_count, last_recalled_at, evidence, expires_at,
		       memory_layer, confidence, event_at, valid_from, status, invalid_kind, valid_to, source_chat_ids
		FROM memory
		WHERE id IN (${union.sql})
		  AND (? = 0 OR visibility = 'normal')
		  AND (NOT (owner_id = 'self' AND kind = 'diary') OR ? = 1)
		  ${scope.sql}
	`;
	return db.prepare(sql).all(...union.params, excludePrivate ? 1 : 0, scope.allowDiary ? 1 : 0, ...scope.params);
}

/**
 * 向量路排名（异步，可预取）：query → memory_id → 1-based 排名。不可用时返回 null。
 */
export async function vectorRanks({ db, embedder, characterId, ownerId, query, embeddingCfg, excludePrivate = false, channelId, channelScope = 'channel', now = Date.now(), includeHistory = false, allowDiary }) {
	const meta = readVecMeta(db);
	if (!vectorIndexUsable(meta, embeddingCfg)) return null;
	const embedded = await embedder.embed([query], { useCache: true });
	if (embedded === null) return null;
	const qf32 = blobToF32(normalizeToBlob(embedded.vectors[0]));
	if (qf32.length !== meta.dim) return null;
	// 只从数据库搬出有权参与本轮排名的向量；保持原先按 memory_id 排序以稳定相同分数。
	// #492 / #547：向量预过滤与主查询复用同一会话作用域 SQL 与 UNION 索引子查询。
	const scope = channelScopeClause(channelId, ownerId, { excludePrivate, channelScope, allowDiary });
	const union = candidateIdsUnion(characterId, ownerId, includeHistory);
	const vecRows = db.prepare(`SELECT memory_id, blob FROM vec WHERE generation_id = ? AND dim = ?
		AND memory_id IN (SELECT id FROM memory WHERE id IN (${union.sql})
		AND (expires_at IS NULL OR expires_at > ?)
		AND (? = 0 OR visibility = 'normal')
		AND (NOT (owner_id = 'self' AND kind = 'diary') OR ? = 1)
		${scope.sql})
		ORDER BY memory_id`).all(meta.generation_id, meta.dim, ...union.params, now, excludePrivate ? 1 : 0, scope.allowDiary ? 1 : 0, ...scope.params);
	const sims = [];
	for (const vr of vecRows) sims.push({ id: vr.memory_id, sim: dot(qf32, blobToF32(vr.blob)) });
	sims.sort((a, b) => b.sim - a.sim);
	return {
		generationId: meta.generation_id,
		ranks: new Map(sims.slice(0, 50).map((r, i) => [r.id, i + 1])),
		vectorizedIds: new Set(vecRows.map((r) => r.memory_id)),
		contrastWeight: vectorContrastWeight(sims)
	};
}

/**
 * 同步召回（§8.2）：BM25（含衰减）+ 可选的已预取向量排名 → 补偿 RRF。
 * 同步是为了在 systemPrompt.context 的同步 text() 里拿到"本轮"结果，消除一轮滞后。
 */
// 分层只修正已匹配结果，不凭层级制造相关性；周记先识别，重要度优先于近期。
export function memoryTier(row, now) {
	if (row.kind === 'weekly') return 'weekly';
	if (Number(row.importance ?? 1) >= 3) return 'longTerm';
	return Number.isFinite(Number(row.created_at)) && now - Number(row.created_at) < 7 * 86_400_000 ? 'recent' : 'longTerm';
}
/** 分层权重的默认值。引擎与面板都读这一份，别在两处各写一套（否则面板显示的数不是实际生效的数）。 */
export const TIER_WEIGHT_DEFAULTS = Object.freeze({ recent: 1.1, longTerm: 1.2, weekly: 0.9 });
const TIER_WEIGHT_MIN = 0.1;
const TIER_WEIGHT_MAX = 2;

export function memoryTierWeight(tier, config = {}) {
	const fallback = TIER_WEIGHT_DEFAULTS[tier] ?? 1;
	const n = Number(config.tierWeights?.[tier] ?? fallback);
	return Number.isFinite(n) ? Math.min(TIER_WEIGHT_MAX, Math.max(TIER_WEIGHT_MIN, n)) : fallback;
}

/**
 * 把面板 / HTTP 送来的分层权重夹成合法值（0.1~2）。
 *
 * 为什么要单独一层（#252）：读侧 memoryTierWeight 已经夹过一次，但那只保护「用」，
 * 不保护「存」—— 把 NaN 或 -5 写进 config 文件之后，面板会显示 0 或者崩在输入框上，
 * 而且下次打开看不出是什么时候被写坏的。写入口也要挡一次，存下来的必须是能看的数。
 * 认不出的值（空串 / 非数字）保持原值，不把已有的权重清成 0。
 */
export function normalizeTierWeights(input, fallback = {}) {
	const out = {};
	for (const tier of ['recent', 'longTerm', 'weekly']) {
		const raw = Number(input?.[tier]);
		if (input?.[tier] !== '' && input?.[tier] !== null && Number.isFinite(raw)) {
			out[tier] = Math.min(TIER_WEIGHT_MAX, Math.max(TIER_WEIGHT_MIN, raw));
		} else {
			// 认不出就给默认值 —— 注意不是 1：面板上显示的数必须就是引擎实际用的数
			const fb = Number(fallback?.[tier]);
			out[tier] = Number.isFinite(fb)
				? Math.min(TIER_WEIGHT_MAX, Math.max(TIER_WEIGHT_MIN, fb))
				: TIER_WEIGHT_DEFAULTS[tier];
		}
	}
	return out;
}

/**
 * 时间词 → 时间窗：以「距今多少毫秒」（年龄）表示的区间 [minAge, maxAge]。
 *   刚才 / 刚刚 / 刚：滚动 1 天
 *   最近 / 近期：滚动 3 天
 *
 * 只认「纯指时间」的词。「今天 / 昨天」不认：中文里「今天晚饭」「昨天写的东西」
 * 是拿今天/昨天修饰话题的（今天晚饭吃什么、昨天写的东西在哪），不是「问哪一段时间的记忆」。
 * 把它们当时间窗会把这类话题问句也一起重排，属于误伤。
 * @returns {[number, number]|null}
 */
function intentWindow(token) {
	const days = ROLLING_INTENT_DAYS.get(token);
	return days === undefined ? null : [0, days * DAY_MS];
}

/**
 * 查询里有没有时间意图（「刚才 / 刚刚 / 最近」这类词），有的话给出时间窗和命中的时间词。
 * 用分词后的词元比对，不用子串：「金刚」不会被当成「刚」。
 */
export function recencyIntent(query, now) {
	const windows = [];
	const tokens = new Set();
	for (const token of tokenizeForBm25(query).split(/\s+/)) {
		const w = intentWindow(token);
		if (w === null) continue;
		tokens.add(token);
		for (const ch of token) tokens.add(ch); // 多字时间词在 BM25 查询里还会拆成单字
		windows.push(w);
	}
	return windows.length > 0 ? { windows, tokens } : null;
}

/** 记忆有多新（毫秒）：以事情发生的时间为准，updated_at 只作兜底；算不出来就当成很老。 */
function memoryAge(row, now) {
	const at = Number(row?.created_at ?? row?.updated_at);
	if (!Number.isFinite(at)) return Infinity;
	return Math.max(0, now - at);
}

/**
 * 这条记忆有没有对上「内容词」（问句里除时间词、空词以外的整词）。
 *
 * 只要对上**一个**具体词就算 —— 问句是「你刚才刷了什么视频」时，
 * 对上「刷」或「视频」就该算数；要求全对上反而会漏（「刷视频」这种组合很少逐字出现）。
 * 泛词（那个/干/事…）已在上游剔除，这里不重复处理。
 */
function matchesCore(row, core) {
	if (!core || core.size === 0) return false;
	for (const k of splitKeywords(row.keywords)) if (core.has(k)) return true;
	return false;
}

/** 记忆的年龄落在任一时间窗里吗。 */
function inWindows(age, windows) {
	for (const [min, max] of windows) if (age >= min && age <= max) return true;
	return false;
}

/**
 * 这条记忆在「带时间词」的查询里该不该被加权：落在时间窗里就加权，否则不加。
 * 只改排序权重，不改记忆本身（不改内容、不改重要度、不新建记忆）。
 */
export function recencyWeight(row, now, intent) {
	if (!intent || !Array.isArray(intent.windows) || intent.windows.length === 0) return 1;
	return inWindows(memoryAge(row, now), intent.windows) ? RECENCY_BOOST : 1;
}

/**
 * 时间意图挑中的近期记忆：落在时间窗里、且对上了内容词的。
 * 只对上了时间词的不算 —— 记忆正文里也写着「最近」时，那是话题词（「我最近心情怎么样」），
 * 不是"问最近的"，硬提上来只会把不相干的近期记忆塞到前面。
 */
function freshSet(scored, rows, intent, core, now) {
	const at = new Map(rows.map((r) => [r.id, r]));
	const ids = new Set();
	for (const s of scored) {
		const row = at.get(s.id);
		if (!inWindows(memoryAge(row, now), intent.windows)) continue;
		// 必须命中**实词**才算对上了这个话题。
		// 泛词（那个/干/事…）不在 core 里 —— 「上次那个梗」的实词是「梗」，
		// 一条只含「那个」的刷视频记忆因此进不来（真机踩过：问梗、答刷视频）。
		if (!matchesCore(row, core)) continue;
		ids.add(s.id);
	}
	return ids;
}

/**
 * 时间意图的候选池：挑中的近期记忆提到池子前面（按新到旧，跟 browse.js 瞬态块一个顺序），
 * 老行为的前 50 原样跟在后面 —— 只加不减，谁都没被挤掉。
 * 必须在这一步做 —— BM25 前 50 的截断就在这里，截完再加权救不回已经被砍掉的。
 */
function poolWithRecent(scored, rows, now, fresh) {
	const at = new Map(rows.map((r) => [r.id, r]));
	const age = (s) => memoryAge(at.get(s.id), now);
	const promoted = scored.filter((s) => fresh.has(s.id)).sort((a, b) => age(a) - age(b)).slice(0, MAX_PROMOTED_RECENT);
	const promotedIds = new Set(promoted.map((s) => s.id));
	const old = scored.slice(0, 50).filter((s) => !promotedIds.has(s.id));
	return [...promoted, ...old];
}

export function recallSync({
	db, clock, config = {}, characterId, ownerId, query, vec,
	excludePrivate = false, excludeIds = null, explain = false, channelId,
	includeHistory = false, timeRange = null, entity = null, allowDiary
}) {
	const topK = config.topK === undefined ? 5 : Math.max(0, Math.floor(Number(config.topK) || 0));
	const now = clock.now();
	const temporalEnabled = config?.temporalEnabled !== false;
	const rawTemporal = temporalEnabled
		? parseTemporalIntent(query, now)
		: { hasTemporal: false, isRolling: false, rollingDays: null, rangeStart: null, rangeEnd: null, historicalIntent: false, matchedCues: [] };
	const temporalIntent = mergeTimeRange(rawTemporal, timeRange, now);
	const includeHistorical = Boolean(includeHistory || temporalIntent.historicalIntent);

	const rows = loadCandidates(db, characterId, ownerId, {
		excludePrivate, channelId, channelScope: config?.channelScope, includeHistory: includeHistorical, allowDiary
	}).filter((row) => row.expires_at === null || row.expires_at > now);
	if (rows.length === 0) {
		return explain
			? { recalled: [], others: [], topK, vector: vec !== null && vec !== undefined, matchedEntities: [], temporalIntent, ftsUsed: false, rerankStatus: 'disabled' }
			: [];
	}

	const candidateIdSet = new Set(rows.map((r) => r.id));
	const { terms: queryTerms, weights: queryWeights } = queryForBm25(query);
	const intent = recencyIntent(query, now);
	// 内容词 = 问句里除时间词、空词以外的整词（单字扩展太弱，不算）
	// 泛词（那个/干/故事…）单列一档：它们不算内容词，但也不是完全无关 ——
	// 一条记忆要是只靠它们沾边，就不算"对上了这个话题"。
	const core = intent === null ? new Set() : new Set(queryTerms.filter((t) =>
		!intent.tokens.has(t) && !EMPTY_QUERY_TERMS.has(t) && !GENERIC_QUERY_TERMS.has(t) && (queryWeights.get(t) ?? 1) >= 1));
	// 只有一句聚焦的问话才按时间意图走：没有内容词（「刚才？」）、内容词太多（整段转录）都按老样子
	const useIntent = core.size > 0 && core.size <= MAX_INTENT_CORE_TERMS;
	const scanLimit = useIntent || temporalIntent.hasTemporal ? rows.length : 50;

	// Way 1: SQLite FTS5 lexical branch with automatic fallback to JS bm25Search
	let bm25All;
	let ftsUsed = false;
	if (ftsCoversCandidates(db, rows)) {
		const ftsRes = searchMemoryFts(db, query, candidateIdSet, { topN: scanLimit, nowMs: now });
		if (ftsRes.ok) {
			bm25All = ftsRes.hits;
			ftsUsed = true;
		} else {
			bm25All = bm25Search(rows, queryTerms, now, scanLimit, { decay: false, weights: queryWeights });
		}
	} else {
		bm25All = bm25Search(rows, queryTerms, now, scanLimit, { decay: false, weights: queryWeights });
	}
	const maxB = bm25All.length > 0 ? bm25All[0].score : 1;
	const fresh = useIntent ? freshSet(bm25All, rows, intent, core, now) : new Set();
	const bm25Top = useIntent ? poolWithRecent(bm25All, rows, now, fresh) : bm25All;
	const bm25Rank = new Map(bm25Top.map((r, i) => [r.id, i + 1]));
	const bm25Score = new Map(bm25Top.map((r) => [r.id, r.score]));
	// 只靠拆出来的单字对上的，RRF 里也按单字的权重算（排名靠前也不能挤掉真正对上的）
	const bm25Full = new Map(bm25Top.map((r) => [r.id, r.full !== false]));

	// Way 2: Semantic vector branch
	const vecActive = vec !== null && vec !== undefined;
	const vecRank = vecActive ? vec.ranks : new Map();
	const scope = channelScopeClause(channelId, ownerId, { excludePrivate, channelScope: config?.channelScope, allowDiary });
	const union = candidateIdsUnion(characterId, ownerId, includeHistorical);
	const vectorizedIds = vecActive
		? (vec.vectorizedIds instanceof Set ? vec.vectorizedIds : new Set(db.prepare(`SELECT memory_id FROM vec WHERE generation_id = ? AND memory_id IN (
			SELECT id FROM memory WHERE id IN (${union.sql})
			AND (? = 0 OR visibility = 'normal')
			AND (NOT (owner_id = 'self' AND kind = 'diary') OR ? = 1)
			${scope.sql})`)
			.all(vec.generationId, ...union.params, excludePrivate ? 1 : 0, scope.allowDiary ? 1 : 0, ...scope.params).map((r) => r.memory_id)))
		: new Set();

	// Way 3: Entity graph PPR multi-hop branch
	const graphEnabled = config?.graphEnabled !== false;
	const entityFilter = typeof entity === 'string' && entity.trim() !== '' ? entity.trim() : null;
	const seedTop = [];
	const seenSeed = new Set();
	for (const r of bm25Top.slice(0, 2)) {
		if (!seenSeed.has(r.id)) { seenSeed.add(r.id); seedTop.push(r.id); }
	}
	if (vecActive) {
		for (const id of vecRank.keys()) {
			if (!seenSeed.has(id)) { seenSeed.add(id); seedTop.push(id); }
			if (seedTop.length >= 3) break;
		}
	}
	const directSeedMemoryIds = seedTop.slice(0, 3);
	const directSeedSet = new Set(directSeedMemoryIds);
	const graphRank = new Map();
	let matchedEntities = [];
	let entityFilterIds = null;
	if (hasGraphData(db, characterId)) {
		if (graphEnabled) {
			try {
				const graphRes = graphRecallRanks(db, {
					characterId, query, candidateIds: candidateIdSet,
					directSeedMemoryIds, maxHops: 3, maxNodes: 400, topN: 40
				});
				matchedEntities = graphRes.matchedEntities ?? [];
				const ranks = graphRes.ranks ?? [];
				const hasTraversedEdge = matchedEntities.length > 0 || ranks.some((item) => !directSeedSet.has(item.id));
				if (hasTraversedEdge) {
					for (const item of ranks) {
						// 避免无图关联的种子记忆因 PPR 自环白拿图路高分，压过正常 BM25/向量排序
						if (directSeedSet.has(item.id) && (item.seedEntities?.length ?? 0) === 0) continue;
						graphRank.set(item.id, item.rank);
					}
				}
			} catch { /* 图表结构异常时降级跳过图路 */ }
		}
		if (entityFilter !== null) {
			try {
				const entityRes = graphRecallRanks(db, {
					characterId, query: entityFilter, candidateIds: candidateIdSet,
					directSeedMemoryIds: [], maxHops: 3, maxNodes: 400, topN: 40
				});
				entityFilterIds = new Set((entityRes.ranks ?? []).map((item) => item.id));
				const seenEnt = new Set(matchedEntities.map((e) => e.id));
				for (const e of entityRes.matchedEntities ?? []) {
					if (!seenEnt.has(e.id)) { seenEnt.add(e.id); matchedEntities.push(e); }
				}
				for (const item of entityRes.ranks ?? []) {
					const prev = graphRank.get(item.id);
					if (prev === undefined || item.rank < prev) graphRank.set(item.id, item.rank);
				}
			} catch {
				entityFilterIds = new Set();
			}
		}
	} else if (entityFilter !== null) {
		entityFilterIds = new Set();
	}

	const fusionMethod = config.fusionMethod ?? 'rrf';
	const vecContrast = vecActive && Number.isFinite(Number(vec.contrastWeight))
		? Math.min(1, Math.max(VEC_CONTRAST_FLOOR, Number(vec.contrastWeight)))
		: 1;
	const anchorIds = (vecActive || graphRank.size > 0) && fusionMethod !== 'weighted'
		? computeLexicalAnchorIds({ query, rows, bm25All })
		: new Set();
	const speakerKey = personKeyOf(ownerId);
	const relStage = relationStageOf(db, ownerId);
	const candidates = [];
	const hasExplicitRange = temporalEnabled && temporalIntent.rangeStart !== null && temporalIntent.rangeEnd !== null;
	const calHistIntent = temporalEnabled
		? { ...temporalIntent, isRolling: false }
		: null;
	const rollOnlyIntent = temporalEnabled
		? { ...temporalIntent, rangeStart: null, rangeEnd: null, historicalIntent: false }
		: null;

	for (const row of rows) {
		if (!explain && excludeIds?.has(row.id)) continue;
		if (entityFilterIds !== null && !entityFilterIds.has(row.id)) continue;
		const br = bm25Rank.get(row.id);
		const vr = vecRank.get(row.id);
		const gr = graphRank.get(row.id);
		const inExplicitRange = hasExplicitRange && isExactInTemporalRange(row, temporalIntent);
		const temporalCandidate = inExplicitRange && (
			br !== undefined || vr !== undefined || gr !== undefined
			|| row.kind === 'event' || row.kind === 'diary'
			|| row.channel === 'bili' || row.channel === 'douyin'
		);
		if (!explain && br === undefined && vr === undefined && gr === undefined && !temporalCandidate) continue;

		let score;
		let bm25Part = 0;
		let vecPart = 0;
		let graphPart = 0;
		let temporalPart = 0;
		let isAnchor = false;
		if (fusionMethod === 'weighted') {
			const bNorm = br !== undefined ? (bm25Score.get(row.id) ?? 0) / maxB : 0;
			const vNorm = vr !== undefined && Number.isFinite(vr) && vr >= 1 ? Math.max(0, (51 - vr) / 50) : 0;
			const gNorm = gr !== undefined && Number.isFinite(gr) && gr >= 1 ? Math.max(0, (41 - Math.min(gr, 40)) / 40) : 0;
			bm25Part = 0.5 * bNorm;
			vecPart = 0.5 * vNorm;
			graphPart = 0.25 * gNorm;
			temporalPart = temporalCandidate && br === undefined && vr === undefined && gr === undefined ? 0.15 : 0;
			score = bm25Part + vecPart + graphPart + temporalPart;
		} else {
			isAnchor = br !== undefined && Boolean(bm25Full.get(row.id)) && anchorIds.has(row.id);
			const baseBm25 = br !== undefined ? (bm25Full.get(row.id) ? 1 : CHAR_WEIGHT) / (RRF_K + br) : 0;
			bm25Part = isAnchor ? baseBm25 * (1 + LEXICAL_ANCHOR_BOOST) : baseBm25;
			if (vr !== undefined && Number.isFinite(vr) && vr >= 1) vecPart = vecContrast / (RRF_K + vr);
			else if (vecActive && !vectorizedIds.has(row.id) && br !== undefined) {
				// 仅在向量路真正参与时才补偿；向量路整体不可用时纯 BM25，不额外偏袒新记忆
				vecPart = PENDING_VEC_COMPENSATION * vecContrast * baseBm25;
			}
			if (gr !== undefined) graphPart = GRAPH_RRF_WEIGHT / (RRF_K + gr);
			if (temporalCandidate && br === undefined && vr === undefined && gr === undefined) {
				temporalPart = TEMPORAL_RRF_WEIGHT / (RRF_K + 1);
			}
			score = bm25Part + vecPart + graphPart + temporalPart;
		}
		const tier = memoryTier(row, now);
		const tierWeight = memoryTierWeight(tier, config);
		// 时间意图：问「刚才」的，近期记忆加权排在前面（只影响排序，不新增任何记忆）
		const recency = fresh.has(row.id) ? recencyWeight(row, now, intent) : 1;
		// Way 4: Bi-temporal & historical boost（与 recency 取 max，避免滚动近期词双重乘算）
		const calHistBoost = calHistIntent ? temporalScoreBoost(row, calHistIntent, now) : 1;
		const rollBoost = rollOnlyIntent && rollOnlyIntent.isRolling && fresh.has(row.id)
			? temporalScoreBoost(row, rollOnlyIntent, now)
			: 1;
		const temporalBoost = Math.max(calHistBoost, rollBoost);
		const combinedTemporal = Math.max(recency, temporalBoost);
		// 关系阶段：只给「与当前说话人直接相关」的行加权
		// （#415：全体同乘一个正数在排序里是恒等变换，等于没加权）
		const relation = relationWeightOf(row, speakerKey, relStage);
		const confidenceWeight = confidenceWeightOf(row);
		const decay = decayFactor(row, now);
		const finalScore = score * decay * tierWeight * combinedTemporal * relation * confidenceWeight;
		if (explain) {
			candidates.push([row, finalScore, {
				bm25Rank: br ?? null,
				vecRank: vr ?? null,
				graphRank: gr ?? null,
				bm25: bm25Score.get(row.id) ?? 0,
				bm25Part,
				vec: vecPart,
				graph: graphPart,
				temporal: temporalBoost,
				raw: score,
				decay,
				tier,
				tierWeight,
				recency,
				relation,
				confidenceWeight,
				vecContrast,
				lexicalAnchor: isAnchor,
				isAnchor,
				historical: row.status === 'superseded' || (row.status === 'outdated' && (row.invalid_kind ?? 'superseded') === 'superseded'),
				memoryLayer: String(row.memory_layer ?? ''),
				eventAt: row.event_at ?? null
			}]);
		} else if (score > 0) {
			candidates.push([row, finalScore]);
		}
	}
	candidates.sort((a, b) => (b[1] - a[1]) || (a[0].id - b[0].id));

	const mmrEnabled = config?.mmrEnabled !== false;
	const mmrLambda = Number.isFinite(Number(config?.mmrLambda)) ? Number(config.mmrLambda) : 0.72;
	const poolSize = Math.max(topK * 4, 20);

	if (explain) {
		// 记忆调试器：每条候选的分数和"为什么没想起来"
		const hit = candidates.filter((c) => c[1] > 0);
		const pool = hit.slice(0, poolSize);
		const selected = mmrEnabled && pool.length > 1
			? mmrDiversify(pool, { topK, lambda: mmrLambda, textOf: (item) => item[0].content, scoreOf: (item) => item[1] })
			: pool.slice(0, topK);
		const recalledIds = new Set(selected.map(([row]) => row.id));
		const mmrRankMap = new Map(selected.map(([row], idx) => [row.id, idx + 1]));
		const view = ([row, final, d], i) => ({
			id: row.id, content: row.content, kind: row.kind, ownerId: row.owner_id, visibility: row.visibility, importance: row.importance,
			createdAt: row.created_at, rank: final > 0 ? i + 1 : null, score: Math.round(final * 1e5) / 1e5, raw: Math.round(d.raw * 1e5) / 1e5,
			decay: Math.round(d.decay * 100) / 100, tier: d.tier, tierWeight: d.tierWeight, recency: d.recency, relation: d.relation,
			bm25Rank: d.bm25Rank, vecRank: d.vecRank, graphRank: d.graphRank,
			bm25: Math.round(d.bm25 * 1e4) / 1e4,
			vec: Math.round(d.vec * 1e5) / 1e5,
			graph: Math.round(d.graph * 1e5) / 1e5,
			temporal: Math.round(d.temporal * 100) / 100,
			mmr: mmrRankMap.get(row.id) ?? null,
			rerank: null,
			vecContrast: Math.round(d.vecContrast * 1000) / 1000,
			lexicalAnchor: d.lexicalAnchor,
			isAnchor: d.isAnchor,
			historical: d.historical,
			memoryLayer: d.memoryLayer,
			eventAt: d.eventAt,
			why: recalledIds.has(row.id) ? '想起来了'
				: final <= 0 ? (vecActive ? '关键词和意思都对不上' : '关键词对不上（向量没开 / 还没算好）')
					: d.decay < 0.3 ? `排第 ${i + 1}，太久没提、淡了（×${Math.round(d.decay * 100) / 100}）` : `排第 ${i + 1}，只取前 ${topK} 条`
		});
		const preRank = new Map(candidates.map(([row], idx) => [row.id, idx]));
		return {
			recalled: selected.map((item, idx) => view(item, idx)),
			others: candidates.filter(([row]) => !recalledIds.has(row.id)).map((item) => view(item, preRank.get(item[0].id))).slice(0, 30),
			topK,
			vector: vecActive,
			matchedEntities,
			temporalIntent,
			ftsUsed,
			rerankStatus: 'disabled'
		};
	}

	const pool = candidates.slice(0, poolSize);
	const selected = mmrEnabled && pool.length > 1
		? mmrDiversify(pool, { topK, lambda: mmrLambda, textOf: (item) => item[0].content, scoreOf: (item) => item[1] })
		: pool.slice(0, topK);
	return selected.map(([row]) => row);
}

/** 记忆调试器用：这个人在这个场合下根本不会参与检索的记忆（私密的在群里、已归档 / 失效、别的会话里的）。 */
export function excludedMemories(db, characterId, ownerId, { inGroup = false, channelId, channelScope = 'channel', allowDiary } = {}) {
	const scope = channelScopeClause(channelId, ownerId, { excludePrivate: inGroup, channelScope, allowDiary });
	const rows = db.prepare(`
		SELECT id, content, kind, visibility, status, valid_to, owner_id, channel, channel_id,
		       ${scope.scoped ? `CASE WHEN ${scope.expr} THEN 1 ELSE 0 END` : '1'} AS in_channel
		FROM memory
		WHERE character_id = ? AND (owner_id = ? OR about = ?)
		  AND (status != 'active' OR valid_to IS NOT NULL OR (? = 1 AND visibility != 'normal') OR (owner_id != ? AND visibility != 'normal')
		       ${scope.scoped ? `OR NOT (${scope.expr})` : ''})
		ORDER BY updated_at DESC LIMIT 20
	`).all(...scope.params, characterId, ownerId, ownerId, inGroup ? 1 : 0, ownerId, ...scope.params);
	return rows.map((m) => ({
		id: m.id, content: m.content, kind: m.kind,
		why: m.status !== 'active' ? ({ archived: '已经归档（淡忘）了', superseded: '被新的说法替换了', outdated: '主人标成过时了' }[m.status] ?? `状态是 ${m.status}`)
			: m.valid_to !== null ? '已经被新的说法替换（失效）'
				: m.visibility !== 'normal' && inGroup ? '私聊里说的，群里不想起'
					: !m.in_channel ? (scope.shared && (isGroupSessionChannel(m.channel) || isGroupChannelId(m.channel_id)) ? '群聊里说的，不串进私聊' : '不在这个会话里（别的频道说的）')
						: '别人私聊说的关于他的事，不拿出来'
	}));
}

/** 异步召回（recall 工具用）：先取向量排名再同步融合，可选远程 Rerank 重排（严格 fail-open）。 */
export async function recall({
	db, embedder, clock, config = {}, characterId, ownerId, query, embeddingCfg,
	excludePrivate = false, excludeIds = null, channelId, includeHistory = false,
	timeRange = null, entity = null, allowDiary, rerankClient = null, rerankCfg = null,
	explain = false, vec: prefetchedVec
}) {
	const topK = config.topK === undefined ? 5 : Math.max(0, Math.floor(Number(config.topK) || 0));
	const now = clock.now();
	const rawRerankCfg = rerankCfg ?? config?.rerank ?? null;
	const normalizedRerank = normalizeRerankConfig(rawRerankCfg);
	const useRerank = normalizedRerank.enabled;
	const temporalEnabled = config?.temporalEnabled !== false;
	const mergedTemporal = mergeTimeRange(
		temporalEnabled
			? parseTemporalIntent(query, now)
			: { hasTemporal: false, isRolling: false, rollingDays: null, rangeStart: null, rangeEnd: null, historicalIntent: false, matchedCues: [] },
		timeRange,
		now
	);
	const effectiveIncludeHistory = Boolean(includeHistory || mergedTemporal.historicalIntent);
	const vec = prefetchedVec !== undefined
		? prefetchedVec
		: await vectorRanks({
			db, embedder, characterId, ownerId, query, embeddingCfg,
			excludePrivate, channelId, channelScope: config?.channelScope,
			now, includeHistory: effectiveIncludeHistory, allowDiary
		}).catch(() => null);

	if (!useRerank) {
		return recallSync({
			db, clock, config, characterId, ownerId, query, vec,
			excludePrivate, excludeIds, explain, channelId,
			includeHistory, timeRange, entity, allowDiary
		});
	}

	const poolTopK = Math.max(topK, normalizedRerank.topN);
	const exp = recallSync({
		db, clock, config: { ...config, topK: poolTopK }, characterId, ownerId, query, vec,
		excludePrivate, excludeIds, explain: true, channelId,
		includeHistory, timeRange, entity, allowDiary
	});
	const recalledRows = !explain && excludeIds?.size
		? exp.recalled.filter((r) => !excludeIds.has(r.id))
		: exp.recalled;
	if (recalledRows.length <= 1) {
		if (explain) return { ...exp, topK, rerankStatus: 'skipped' };
		const rowMap = new Map(loadCandidates(db, characterId, ownerId, {
			excludePrivate, channelId, channelScope: config?.channelScope, includeHistory: effectiveIncludeHistory, allowDiary
		}).map((r) => [r.id, r]));
		return recalledRows.slice(0, topK).map((x) => rowMap.get(x.id)).filter(Boolean);
	}

	const client = rerankClient ?? new RerankClient(() => normalizedRerank);
	let rerankRes = { ok: false, reason: 'disabled', scores: null };
	try {
		rerankRes = await client.rerank(query, recalledRows.map((r) => r.content), { topN: normalizedRerank.topN });
	} catch (e) {
		rerankRes = { ok: false, reason: e instanceof Error ? e.message : String(e), scores: null };
	}

	if (!rerankRes?.ok || !Array.isArray(rerankRes.scores)) {
		const fallback = recallSync({
			db, clock, config, characterId, ownerId, query, vec,
			excludePrivate, excludeIds, explain, channelId,
			includeHistory, timeRange, entity, allowDiary
		});
		if (explain) return { ...fallback, rerankStatus: `fallback:${rerankRes?.reason ?? 'error'}` };
		return fallback;
	}

	const w = normalizedRerank.weight;
	const maxRrf = Math.max(...recalledRows.map((r) => r.score), 0);
	const validScores = recalledRows.map((_, idx) => {
		const raw = rerankRes.scores[idx];
		if (raw === null || raw === undefined || typeof raw === 'boolean' || raw === '') return NaN;
		return Number(raw);
	});
	const finiteScores = validScores.filter(Number.isFinite);
	const minRr = finiteScores.length > 0 ? Math.min(...finiteScores) : 0;
	const maxRr = finiteScores.length > 0 ? Math.max(...finiteScores) : 0;
	const spanRr = maxRr - minRr;

	const blended = recalledRows.map((item, idx) => {
		const rrfNorm = maxRrf > 0 ? item.score / maxRrf : 0;
		const rawRr = validScores[idx];
		const rerankNorm = Number.isFinite(rawRr)
			? (spanRr > 0 ? (rawRr - minRr) / spanRr : (rawRr > 0 ? 1 : 0))
			: 0;
		const blendedScore = w * rerankNorm + (1 - w) * rrfNorm;
		return { ...item, rerank: Number.isFinite(rawRr) ? Math.round(rerankNorm * 1000) / 1000 : null, score: Math.round(blendedScore * 1e5) / 1e5, _blended: blendedScore };
	}).sort((a, b) => (b._blended - a._blended) || (a.id - b.id));

	const mmrEnabled = config?.mmrEnabled !== false;
	const mmrLambda = Number.isFinite(Number(config?.mmrLambda)) ? Number(config.mmrLambda) : 0.72;
	const finalItems = mmrEnabled && blended.length > 1
		? mmrDiversify(blended, { topK, lambda: mmrLambda, textOf: (x) => x.content, scoreOf: (x) => x._blended })
		: blended.slice(0, topK);

	if (explain) {
		const selectedIds = new Set(finalItems.map((x) => x.id));
		const strip = (x, i, mmr, why) => {
			const { _blended, ...rest } = x;
			return { ...rest, rank: i + 1, mmr, ...(why !== undefined ? { why } : {}) };
		};
		return {
			...exp,
			topK,
			rerankStatus: 'ok',
			recalled: finalItems.map((x, i) => strip(x, i, i + 1, '想起来了')),
			others: [
				...blended.filter((x) => !selectedIds.has(x.id)).map((x, i) => strip(x, finalItems.length + i, null, `排第 ${finalItems.length + i + 1}，只取前 ${topK} 条`)),
				...exp.others
			].slice(0, 30)
		};
	}

	const rowMap = new Map(loadCandidates(db, characterId, ownerId, {
		excludePrivate, channelId, channelScope: config?.channelScope, includeHistory: effectiveIncludeHistory, allowDiary
	}).map((r) => [r.id, r]));
	return finalItems.map((x) => rowMap.get(x.id)).filter(Boolean);
}

/**
 * 单队列双优先级串行 Worker + 世代锁（审查 #08）。
 *
 *  - 实时队列：高优、不限速；失败带退避重试（最多 5 次），不再"失败即丢"；
 *  - 重建队列：按"条"计的 32 条/分钟物理令牌；只有写库成功才推进游标（失败不留空洞），
 *    游标落 kv，重启后 status='building' 自动续传；
 *  - 写库前校验世代 + 模型：配置模型与 vec_meta.model_id 不一致 → 置 stale，拒绝写入混模型向量；
 *  - vec_meta 为空或 dim=0 时，以首个成功响应自举（模型/维度），无需先点"测试连接"。
 */
export class VectorWorker {
	constructor({ db, embedder, clock, getEmbeddingConfig }) {
		this.db = db;
		this.embedder = embedder;
		this.clock = clock;
		this.getEmbeddingConfig = getEmbeddingConfig ?? (() => embedder.getConfig());
		/** @type {Array<{memoryId:number, content:string, generationId:number, attempts:number, notBefore:number}>} */
		this.realtimeQueue = [];
		const meta = readVecMeta(db);
		this.rebuildRunning = meta?.status === 'building';
		this.rebuildCursor = Number(getKv(db, 'vec.rebuildCursor', 0)) || 0;
		this.rebuildGen = meta?.generation_id ?? 1;
		this.rebuildBackoffUntil = 0;
		this.tokens = REBUILD_RATE_PER_MIN;
		this.lastTokenAt = Date.now();
		this.timer = null;
		this.lastError = null;
		this._busy = false;
		this.stopped = false;
		this.nextBackfillCheckAt = 0;
	}

	start() {
		this.stopped = false;
		if (this.timer !== null) return;
		// 🔴 定时器里的 async 必须自己吞错：宿主没有全局 unhandledRejection 兜底，
		//    库被关（插件卸载）或 SQLITE_BUSY 超时时这一轮 reject 会让进程直接退出。
		//    同类（behavior / slang / life / social）都带 catch，只有这里和 soul-memory 漏了。
		this.timer = setInterval(() => { void this.tick().catch((error) => this.log?.('warn', `[fish-soul] 向量索引这一轮出错：${String(error instanceof Error ? error.message : error)}`)); }, 500);
		this.timer.unref?.();
	}

	stop() {
		this.stopped = true;
		if (this.timer !== null) clearInterval(this.timer);
		this.timer = null;
	}

	enqueueRealtime(memoryId, content) {
		if (this.realtimeQueue.some((t) => t.memoryId === memoryId)) return;
		if (this.realtimeQueue.length >= MAX_REALTIME_QUEUE) this.realtimeQueue.shift();
		const gen = readVecMeta(this.db)?.generation_id ?? 1;
		this.realtimeQueue.push({ memoryId, content, generationId: gen, attempts: 0, notBefore: 0 });
	}

	/** 物理钟令牌桶（按条计）。 */
	refillTokens() {
		const now = Date.now();
		this.tokens = Math.min(REBUILD_RATE_PER_MIN, this.tokens + ((now - this.lastTokenAt) / 60_000) * REBUILD_RATE_PER_MIN);
		this.lastTokenAt = now;
		return Math.floor(this.tokens);
	}

	async tick() {
		if (this.stopped || this._busy) return;
		this._busy = true;
		try {
			const now = Date.now();
			const ready = this.realtimeQueue.filter((t) => t.notBefore <= now);
			if (ready.length > 0) {
				const batch = ready.slice(0, REALTIME_BATCH);
				const ids = new Set(batch);
				this.realtimeQueue = this.realtimeQueue.filter((t) => !ids.has(t));
				const ok = await this.embedBatch(batch);
				if (!ok) {
					for (const t of batch) {
						t.attempts += 1;
						if (t.attempts < REALTIME_MAX_ATTEMPTS) {
							t.notBefore = Date.now() + Math.min(60_000, 2_000 * 2 ** t.attempts);
							this.realtimeQueue.push(t);
						}
						// 超过重试次数：留给"重建索引"兜底，覆盖率面板会显示未向量化条数
					}
				}
			} else if (this.rebuildRunning && Date.now() >= this.rebuildBackoffUntil) {
				await this.rebuildStep();
			} else if (!this.rebuildRunning && Date.now() >= this.rebuildBackoffUntil && Date.now() >= this.nextBackfillCheckAt) {
				await this.backfillStep();
			}
		} catch (error) {
			this.lastError = String(error instanceof Error ? error.message : error);
		} finally {
			this._busy = false;
		}
	}

	/**
	 * 批量 embedding 并写 vec。返回是否成功（失败调用方决定重试/不推进游标）。
	 * @returns {Promise<boolean>}
	 */
	async embedBatch(tasks) {
		if (tasks.length === 0) return true;
		const cfg = this.getEmbeddingConfig();
		const r = await this.embedder.embedDetailed(tasks.map((t) => t.content), {
			timeoutMs: cfg.writeTimeoutMs ?? 10_000
		});
		if (this.stopped) return false;
		if (!r.ok) {
			this.lastError = `embedding 失败（${r.error}），已排队重试；对话侧照常 BM25`;
			return false;
		}
		let meta = readVecMeta(this.db);
		const dim = r.vectors[0].length;
		if (meta === null || meta.dim === 0) {
			// 自举：首个成功响应确定模型与维度
			meta = writeVecMeta(this.db, {
				model_id: cfg.model,
				dim,
				status: meta?.status === 'building' ? 'building' : 'ready'
			}, this.clock.now());
			meta = readVecMeta(this.db);
		}
		if (cfg.model !== meta.model_id || dim !== meta.dim) {
			// 配置模型/维度与索引不一致：拒绝写入，标 stale 等用户重建（防同维度混模型）
			writeVecMeta(this.db, { status: 'stale' }, this.clock.now());
			this.lastError = `模型/维度与索引不一致（索引 ${meta.model_id}/${meta.dim}，当前 ${cfg.model}/${dim}），请重建索引`;
			return true; // 不是网络失败，不重试
		}
		const insert = this.db.prepare(`
			INSERT OR REPLACE INTO vec (memory_id, model_id, dim, generation_id, blob)
			VALUES (?, ?, ?, ?, ?)
		`);
		this.db.exec('BEGIN');
		try {
			for (let i = 0; i < tasks.length; i++) {
				if (tasks[i].generationId !== meta.generation_id) continue; // 世代锁
				const alive = this.db.prepare("SELECT 1 FROM memory WHERE id = ? AND status = 'active'").get(tasks[i].memoryId);
				if (alive === undefined) continue; // 飞行期间被 forget
				insert.run(tasks[i].memoryId, meta.model_id, meta.dim, meta.generation_id, normalizeToBlob(r.vectors[i]));
			}
			this.db.exec('COMMIT');
		} catch (error) {
			this.db.exec('ROLLBACK');
			throw error;
		}
		this.lastError = null;
		return true;
	}

	/** 重建推进一小步：按令牌数取批，成功才推进游标并持久化。 */
	async rebuildStep() {
		const meta = readVecMeta(this.db);
		if (meta === null || meta.status !== 'building') {
			this.rebuildRunning = false;
			return;
		}
		const budget = Math.min(REBUILD_MAX_BATCH, this.refillTokens());
		if (budget < 1) return;
		const rows = this.db.prepare(`
			SELECT id, content FROM memory
			WHERE status = 'active' AND valid_to IS NULL AND id > ?
			ORDER BY id ASC LIMIT ?
		`).all(this.rebuildCursor, budget);
		if (rows.length === 0) {
			this.rebuildRunning = false;
			writeVecMeta(this.db, { status: 'ready', built_at: this.clock.now() }, this.clock.now());
			setKv(this.db, 'vec.rebuildCursor', 0);
			return;
		}
		this.tokens -= rows.length;
		const ok = await this.embedBatch(rows.map((r) => ({ memoryId: r.id, content: r.content, generationId: meta.generation_id })));
		if (!ok) {
			this.tokens += rows.length; // 失败不计入限速
			this.rebuildBackoffUntil = Date.now() + 15_000; // 不推进游标，15s 后重试同一批
			return;
		}
		if (readVecMeta(this.db)?.status === 'stale') { this.rebuildRunning = false; return; }
		this.rebuildCursor = rows[rows.length - 1].id;
		setKv(this.db, 'vec.rebuildCursor', this.rebuildCursor);
	}

	/** 空闲增量补漏：仅在索引 ready 且模型一致时按限速补充未向量化活跃记忆，不清空现有 vec。 */
	async backfillStep() {
		const meta = readVecMeta(this.db);
		const cfg = this.getEmbeddingConfig();
		if (!meta || meta.status !== 'ready' || !(meta.dim > 0) || !cfg.enabled || !cfg.baseURL || !cfg.apiKey || cfg.model !== meta.model_id) {
			this.nextBackfillCheckAt = Date.now() + 10_000;
			return;
		}
		const budget = Math.min(REBUILD_MAX_BATCH, this.refillTokens());
		if (budget < 1) return;
		const rows = this.db.prepare(`
			SELECT m.id, m.content FROM memory m
			WHERE m.status = 'active' AND m.valid_to IS NULL
			  AND NOT EXISTS (SELECT 1 FROM vec v WHERE v.memory_id = m.id AND v.generation_id = ?)
			ORDER BY m.id ASC LIMIT ?
		`).all(meta.generation_id, budget);
		if (rows.length === 0) {
			this.nextBackfillCheckAt = Date.now() + 10_000;
			return;
		}
		this.tokens -= rows.length;
		const ok = await this.embedBatch(rows.map((r) => ({ memoryId: r.id, content: r.content, generationId: meta.generation_id })));
		if (!ok) {
			this.tokens += rows.length;
			this.rebuildBackoffUntil = Date.now() + 15_000;
		}
	}

	/** 启动重建：世代 +1、清空旧 vec、dim 置 0 由首个成功响应自举（换模型时维度可能变化）。 */
	startRebuild({ modelId }) {
		this.rebuildGen = bumpGeneration(this.db, { modelId, dim: 0, nowMs: this.clock.now() });
		this.rebuildCursor = 0;
		setKv(this.db, 'vec.rebuildCursor', 0);
		this.rebuildRunning = true;
		// 实时队列中旧世代任务作废
		this.realtimeQueue = this.realtimeQueue.map((t) => ({ ...t, generationId: this.rebuildGen }));
		return { generationId: this.rebuildGen };
	}

	pauseRebuild() {
		this.rebuildRunning = false;
		writeVecMeta(this.db, { status: 'stale' }, this.clock.now());
	}

	resumeRebuild() {
		const meta = readVecMeta(this.db);
		if (meta !== null) {
			this.rebuildGen = meta.generation_id;
			writeVecMeta(this.db, { status: 'building' }, this.clock.now());
			this.rebuildRunning = true;
		}
	}

	/** 覆盖率快照（路由 /retrieval/state 用）。 */
	coverageSnapshot() {
		const meta = readVecMeta(this.db);
		const gen = meta?.generation_id ?? 1;
		const total = this.db.prepare(
			"SELECT COUNT(*) AS n FROM memory WHERE status = 'active' AND valid_to IS NULL"
		).get().n;
		const vectorized = this.db.prepare(`
			SELECT COUNT(*) AS n FROM vec v
			JOIN memory m ON m.id = v.memory_id
			WHERE v.generation_id = ? AND m.status = 'active' AND m.valid_to IS NULL
		`).get(gen).n;
		const unvectorizedNew = this.db.prepare(`
			SELECT COUNT(*) AS n FROM memory m
			WHERE m.status = 'active' AND m.valid_to IS NULL
			  AND NOT EXISTS (SELECT 1 FROM vec v WHERE v.memory_id = m.id AND v.generation_id = ?)
		`).get(gen).n;
		return {
			vectorizedCount: vectorized,
			totalActiveCount: total,
			unvectorizedNewCount: unvectorizedNew,
			rateLimitPerMin: REBUILD_RATE_PER_MIN,
			lastCursorMemoryId: this.rebuildCursor,
			isWorkerRunning: this.rebuildRunning || this.realtimeQueue.length > 0,
			realtimeQueueLength: this.realtimeQueue.length
		};
	}
}
