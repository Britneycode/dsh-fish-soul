/**
 * memory-rerank.js —— MMR 多样性去重与可选远程 Rerank 客户端（零依赖、严格 fail-open）。
 */
import { splitKeywords, tokenizeForBm25 } from './segment.js';

function clamp(n, min, max, fallback) {
	if (n === null || n === undefined || typeof n === 'boolean') return fallback;
	if (typeof n === 'string' && n.trim() === '') return fallback;
	const v = Number(n);
	if (!Number.isFinite(v)) return fallback;
	return Math.min(max, Math.max(min, v));
}

function toFiniteNumber(raw) {
	if (raw === null || raw === undefined || typeof raw === 'boolean') return NaN;
	if (typeof raw === 'string' && raw.trim() === '') return NaN;
	const v = Number(raw);
	return Number.isFinite(v) ? v : NaN;
}

function tokenSetOf(item, textOf) {
	const kw = typeof item?.keywords === 'string' ? item.keywords.trim() : '';
	const tokens = kw !== '' ? splitKeywords(kw.toLowerCase()) : splitKeywords(tokenizeForBm25(String(textOf(item) ?? '')));
	if (tokens.length > 0) return new Set(tokens);
	const raw = String(textOf(item) ?? '').toLowerCase().replace(/\s+/g, '');
	const set = new Set();
	for (let i = 0; i < raw.length - 1; i++) set.add(raw.slice(i, i + 2));
	if (set.size === 0 && raw.length > 0) set.add(raw);
	return set;
}

function jaccard(a, b) {
	if (a.size === 0 || b.size === 0) return 0;
	let inter = 0;
	const [small, large] = a.size <= b.size ? [a, b] : [b, a];
	for (const tok of small) {
		if (large.has(tok)) inter++;
	}
	const union = a.size + b.size - inter;
	return union > 0 ? inter / union : 0;
}

/**
 * Maximal Marginal Relevance (MMR) 多样性重排。
 * 保留第 1 名高分命中，后续候选用 `lambda * rel - (1 - lambda) * maxSim` 惩罚近重复改写。
 *
 * @template T
 * @param {T[]} items
 * @param {{ topK?: number, lambda?: number, textOf?: (x: T) => string, scoreOf?: (x: T) => number }} [opts]
 * @returns {T[]}
 */
export function mmrDiversify(
	items,
	{ topK = 5, lambda = 0.72, textOf = (x) => x?.content ?? '', scoreOf = (x) => x?.score ?? 0 } = {}
) {
	if (!Array.isArray(items) || items.length === 0) return [];
	const k = Math.min(items.length, Math.max(0, Math.floor(Number(topK) || 0)));
	if (k === 0) return [];

	const lam = clamp(lambda, 0, 1, 0.72);
	const entries = items.map((item, idx) => {
		const s = Number(scoreOf(item));
		return {
			item,
			idx,
			rawScore: Number.isFinite(s) ? s : 0,
			tokens: tokenSetOf(item, textOf),
			normScore: 0
		};
	});

	let minS = Infinity;
	let maxS = -Infinity;
	for (const e of entries) {
		if (e.rawScore < minS) minS = e.rawScore;
		if (e.rawScore > maxS) maxS = e.rawScore;
	}
	const span = maxS - minS;
	for (const e of entries) {
		if (span <= 0) {
			e.normScore = 1;
		} else if (minS >= 0 && maxS > 0) {
			// 非负分数按 max 比例归一化，避免候选分数集中时把次优不同主题压成 0
			e.normScore = e.rawScore / maxS;
		} else {
			e.normScore = (e.rawScore - minS) / span;
		}
	}

	const remaining = entries.slice().sort((a, b) => (b.rawScore - a.rawScore) || (a.idx - b.idx));
	const selected = [remaining.shift()];

	while (selected.length < k && remaining.length > 0) {
		let bestPos = 0;
		let bestMmr = -Infinity;
		for (let i = 0; i < remaining.length; i++) {
			const cand = remaining[i];
			let maxSim = 0;
			for (const sel of selected) {
				const sim = jaccard(cand.tokens, sel.tokens);
				if (sim > maxSim) maxSim = sim;
			}
			const mmr = lam * cand.normScore - (1 - lam) * maxSim;
			const best = remaining[bestPos];
			if (
				mmr > bestMmr + 1e-12
				|| (Math.abs(mmr - bestMmr) <= 1e-12 && ((cand.rawScore > best.rawScore) || (cand.rawScore === best.rawScore && cand.idx < best.idx)))
			) {
				bestMmr = mmr;
				bestPos = i;
			}
		}
		selected.push(remaining.splice(bestPos, 1)[0]);
	}

	return selected.map((e) => e.item);
}

/**
 * 规范化 Rerank 配置（默认关闭、超时钳制 200..5000ms）。
 * @param {any} raw
 */
export function normalizeRerankConfig(raw) {
	const r = raw && typeof raw === 'object' ? raw : {};
	return {
		enabled: Boolean(r.enabled),
		baseURL: String(r.baseURL ?? '').trim().replace(/\/+$/, ''),
		apiKey: String(r.apiKey ?? '').trim(),
		model: String(r.model ?? '').trim(),
		timeoutMs: Math.round(clamp(r.timeoutMs, 200, 5000, 800)),
		topN: Math.round(clamp(r.topN, 1, 100, 15)),
		weight: clamp(r.weight, 0, 1, 0.6)
	};
}

/**
 * 标准 /rerank 客户端（兼容 Cohere / Jina / SiliconFlow / vLLM）。
 * 严格 fail-open：任何关闭、缺配、超时、HTTP 非 2xx 或格式异常都返回 `{ ok: false, reason, scores: null }`，绝不抛错。
 */
export class RerankClient {
	/**
	 * @param {() => any} getConfig
	 * @param {typeof fetch} [fetchImpl]
	 */
	constructor(getConfig, fetchImpl = fetch) {
		this.getConfig = getConfig;
		this.fetchImpl = fetchImpl;
	}

	/**
	 * @param {string} query
	 * @param {string[]} documents
	 * @param {{ topN?: number }} [opts]
	 * @returns {Promise<{ ok: boolean, reason?: string, scores: number[] | null, results?: Array<{ index: number, score: number }> }>}
	 */
	async rerank(query, documents, { topN } = {}) {
		const rawCfg = typeof this.getConfig === 'function' ? this.getConfig() : this.getConfig;
		const cfg = normalizeRerankConfig(rawCfg);
		if (!cfg.enabled) return { ok: false, reason: 'disabled', scores: null };
		if (!cfg.baseURL || !cfg.model) return { ok: false, reason: 'missing_config', scores: null };

		const q = String(query ?? '').trim();
		if (q === '' || !Array.isArray(documents) || documents.length === 0) {
			return { ok: false, reason: 'empty_input', scores: null };
		}

		const effectiveTopN = Math.min(documents.length, Math.max(1, Math.round(Number(topN) || cfg.topN)));
		const endpoint = cfg.baseURL.endsWith('/rerank') ? cfg.baseURL : `${cfg.baseURL}/rerank`;
		try {
			const parsedUrl = new URL(endpoint);
			if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
				return { ok: false, reason: 'invalid_url', scores: null };
			}
		} catch {
			return { ok: false, reason: 'invalid_url', scores: null };
		}
		const headers = { 'Content-Type': 'application/json' };
		if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);

		try {
			const res = await this.fetchImpl(endpoint, {
				method: 'POST',
				headers,
				redirect: 'error',
				signal: controller.signal,
				body: JSON.stringify({
					model: cfg.model,
					query: q,
					documents: documents.map((d) => String(d ?? '')),
					top_n: effectiveTopN
				})
			});
			if (!res || !res.ok) {
				return { ok: false, reason: `http_${res?.status ?? 0}`, scores: null };
			}
			const payload = await res.json();
			const rawList = Array.isArray(payload?.results)
				? payload.results
				: (Array.isArray(payload?.data) ? payload.data : null);
			if (!rawList) return { ok: false, reason: 'invalid_response', scores: null };

			// 未返回的索引保留 null，避免负分 logits 模型下 0 分反超已评分文档。
			const scores = new Array(documents.length).fill(null);
			const seenIdx = new Set();
			const results = [];
			for (const entry of rawList) {
				const idx = toFiniteNumber(entry?.index);
				const sc = toFiniteNumber(entry?.relevance_score ?? entry?.score);
				if (!Number.isInteger(idx) || idx < 0 || idx >= documents.length || !Number.isFinite(sc) || seenIdx.has(idx)) continue;
				seenIdx.add(idx);
				scores[idx] = sc;
				results.push({ index: idx, score: sc });
			}
			if (results.length === 0) return { ok: false, reason: 'invalid_response', scores: null };

			results.sort((a, b) => (b.score - a.score) || (a.index - b.index));
			return { ok: true, scores, results };
		} catch (e) {
			if (e?.name === 'AbortError') return { ok: false, reason: 'timeout', scores: null };
			return { ok: false, reason: e instanceof Error ? e.message : String(e), scores: null };
		} finally {
			clearTimeout(timer);
		}
	}
}
