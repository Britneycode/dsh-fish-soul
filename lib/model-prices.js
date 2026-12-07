// @ts-check
/**
 * model-prices.js —— 内置模型价格快照（元 / 百万 token）与 DeepSeek 官方峰谷时段。
 *
 * 三个事实决定了这张表的形态（2026-12-07 核实）：
 *  1. litellm 的公开价格数据对国产模型官方直连覆盖很差（qwen/glm/moonshot 基本没有，
 *     只有 bedrock/azure 的二道贩子条目），且价格滞后（DeepSeek 输出价还是老价）——不能搬。
 *  2. 价格按「服务商 × 模型」定，同一个 deepseek-chat 在官方 / 硅基流动 / 聚合商是三个价，
 *     所以内置价永远只是「兜底默认值」，面板必须标快照日期、手填优先。
 *  3. DeepSeek 官方有峰谷时段价（官网 2026-12 截图：工作日 9:00–12:00 / 14:00–18:00 高峰，
 *     其余空闲半价），这是唯一有公开峰谷规则的服务商，单独写死；别的服务商一律平价。
 *
 * 单位约定：面板与配置里存的是「元 / 百万 token」；这张表也是。
 * 快照日期：SNAPSHOT_DATE。改表必须更新它（check 脚本盯着）。
 */

/** 价格快照日期（改表必改）。 */
export const SNAPSHOT_DATE = '2026-12-07';

/**
 * DeepSeek 官方的高峰时段判定（北京时间）。
 * 规则（官网截图，2026-12-07）：周一至周五（不含法定节假日）9:00–12:00、14:00–18:00 为高峰；
 * 其余时段（含周末、法定节假日全天）为空闲。
 * ⚠️ 法定节假日表没法内置（每年国务院发新的）——节假日那几天按周末处理会算成空闲价，
 *    这是估算不是账单，可接受。
 * @param {number} ms 本地时间戳（调用时刻）
 * @returns {boolean} true = 高峰
 */
export function isDeepSeekPeak(ms) {
	// 转成北京时间（UTC+8）再判
	const bj = new Date(ms + 8 * 3600_000);
	const dow = bj.getUTCDay(); // 0=周日 … 6=周六
	if (dow === 0 || dow === 6) return false; // 周末空闲
	const hh = bj.getUTCHours();
	return (hh >= 9 && hh < 12) || (hh >= 14 && hh < 18);
}

/**
 * 一个模型的价格条目。
 * in / out：高峰（或平价）输入 / 输出价，元 / 百万 token。
 * cacheIn：缓存命中输入价（可选；宿主把命中折进 prompt_tokens 的适配器会减出来，见 llm.js 的 cacheRead）。
 * off：空闲时段价（可选，目前只有 DeepSeek 官方有），{ in, out, cacheIn? }。
 * @typedef {{ in: number, out: number, cacheIn?: number, off?: { in: number, out: number, cacheIn?: number } }} PriceEntry
 */

/**
 * 内置价格表：key = `${providerHint}/${modelId}` 或裸 modelId（providerHint 用于区分服务商）。
 * 只收用户真正会用的场景；宁缺毋滥——没有就留空让面板显示「未设价」。
 * @type {Record<string, PriceEntry>}
 */
export const BUILTIN_PRICES = {
	// ── DeepSeek 官方（api.deepseek.com）。高峰价 + 空闲半价 + 缓存命中价。──
	// 官网 2026-12-07 截图（deepseek-v3.2 档）：输入 2 / 空闲 1；缓存命中 0.04 / 空闲 0.02；输出 8 / 空闲 4。
	'deepseek/deepseek-chat': { in: 2, out: 8, cacheIn: 0.04, off: { in: 1, out: 4, cacheIn: 0.02 } },
	'deepseek/deepseek-v3.2': { in: 2, out: 8, cacheIn: 0.04, off: { in: 1, out: 4, cacheIn: 0.02 } },
	'deepseek/deepseek-reasoner': { in: 2, out: 8, cacheIn: 0.04, off: { in: 1, out: 4, cacheIn: 0.02 } },
	// deepseek-chat 也常直接裸模型名出现在别的 provider 里 —— 那个不算官方，不给时段价（匹配时按 provider 过滤）。
	'deepseek-chat': { in: 2, out: 8, cacheIn: 0.04, off: { in: 1, out: 4, cacheIn: 0.02 } },
	'deepseek-v3.2': { in: 2, out: 8, cacheIn: 0.04, off: { in: 1, out: 4, cacheIn: 0.02 } },
	'deepseek-reasoner': { in: 2, out: 8, cacheIn: 0.04, off: { in: 1, out: 4, cacheIn: 0.02 } },
};

/**
 * 判断一个 provider 是不是 DeepSeek 官方（api.deepseek.com）。
 * 依据宿主 listConfigurableProviders() 的 defaultBaseURL / 用户自配的 baseURL。
 * 用户自配网关（baseURL 指到别处）的不算官方 → 不给时段价（这正是「只对官方生效」的闸门）。
 * @param {string} providerId
 * @param {string} [baseURL] provider 的实际 baseURL（listConfigurableProviders 的 defaultBaseURL 或配置值）
 * @returns {boolean}
 */
export function isDeepSeekOfficial(providerId, baseURL) {
	const url = String(baseURL ?? '').toLowerCase();
	if (url !== '') return url.includes('api.deepseek.com');
	// baseURL 拿不到时的保守兜底：只认宿主内置 deepseek provider id（defaultBaseURL 本就是 api.deepseek.com）
	return providerId === 'deepseek';
}

/**
 * 查一个模型的内置价。
 * 优先 `${provider}/${model}`，再裸 `model`；都没有返回 null。
 * @param {string} provider
 * @param {string} model
 * @returns {PriceEntry | null}
 */
export function builtinPriceOf(provider, model) {
	const m = String(model ?? '').trim();
	if (m === '') return null;
	return BUILTIN_PRICES[`${provider}/${m}`] ?? BUILTIN_PRICES[m] ?? null;
}

/**
 * 估算一次调用的花费（元）。
 * @param {PriceEntry} price
 * @param {{ inputTokens: number, outputTokens: number, cacheReadTokens?: number, peak?: boolean }} u
 *   peak：这次调用是否发生在高峰时段；price.off 存在时才看（没有 off 的模型不分峰谷）。
 * @returns {number} 元
 */
export function costOf(price, u) {
	if (!price) return 0;
	const inTok = Math.max(0, Number(u.inputTokens) || 0);
	const outTok = Math.max(0, Number(u.outputTokens) || 0);
	const cacheTok = Math.max(0, Number(u.cacheReadTokens) || 0);
	const useOff = price.off !== undefined && u.peak === false;
	const inPrice = useOff ? price.off.in : price.in;
	const outPrice = useOff ? price.off.out : price.out;
	const cachePrice = useOff && price.off.cacheIn !== undefined ? price.off.cacheIn : (price.cacheIn ?? inPrice);
	return (inTok * inPrice + outTok * outPrice + cacheTok * cachePrice) / 1e6;
}
