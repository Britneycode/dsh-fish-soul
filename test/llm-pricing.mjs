// 回归测试：内置模型价格快照、缓存命中价、DeepSeek 官方峰谷时段价。
//
// 钉死三件事：
//  ① model-prices.js 的纯函数：isDeepSeekPeak（工作日 9-12 / 14-18 高峰）、isDeepSeekOfficial（baseURL 判官方）、
//    costOf（缓存命中价 + 空闲价公式）、builtinPriceOf（匹配）。
//  ② LlmRouter.record() 真的把 cacheReadTokens 和 peak 记进用量桶（接线测试 —— 「真的被调用」断言）。
//  ③ LlmRouter.usage() 按缓存价 + 峰谷价算出正确的花费（高峰 / 空闲 / 缓存命中三种 token 各算各的）。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-llm-pricing-');
const prevHome = process.env.DSH_HOME;
process.env.DSH_HOME = home;
const { openDatabase } = await import('../lib/db.js');
const db = openDatabase();
process.env.DSH_HOME = prevHome;

const { LlmRouter } = await import('../lib/llm.js');
const { isDeepSeekPeak, isDeepSeekOfficial, costOf, builtinPriceOf, SNAPSHOT_DATE, BUILTIN_PRICES } = await import('../lib/model-prices.js');

const ok = (msg) => console.log('✓', msg);

try {
	// ── ① 纯函数 ──

	// isDeepSeekPeak：北京时间工作日 9:00-12:00 / 14:00-18:00 高峰
	// 2026-12-07 是周一。UTC 时间 01:00 = 北京 09:00（高峰）；UTC 02:59 = 北京 10:59（高峰）；UTC 05:00 = 北京 13:00（非高峰，午休）；
	// UTC 06:00 = 北京 14:00（高峰）；UTC 09:59 = 北京 17:59（高峰）；UTC 10:00 = 北京 18:00（非高峰）。
	const t = (utcH) => Date.UTC(2026, 11, 7, utcH, 0, 0); // 2026-12-07 周一
	assert.equal(isDeepSeekPeak(t(1)), true, '周一 北京 09:00 高峰');
	assert.equal(isDeepSeekPeak(t(2)), true, '周一 北京 10:00 高峰');
	assert.equal(isDeepSeekPeak(t(5)), false, '周一 北京 13:00 空闲（午休）');
	assert.equal(isDeepSeekPeak(t(6)), true, '周一 北京 14:00 高峰');
	assert.equal(isDeepSeekPeak(t(9)), true, '周一 北京 17:00 高峰');
	assert.equal(isDeepSeekPeak(t(10)), false, '周一 北京 18:00 空闲');
	// 周末：2026-12-06 周日、2026-12-05 周六，任何时间都空闲
	const sat = Date.UTC(2026, 11, 5, 3, 0, 0); // 周六 北京 11:00
	const sun = Date.UTC(2026, 11, 6, 8, 0, 0); // 周日 北京 16:00
	assert.equal(isDeepSeekPeak(sat), false, '周六 北京 11:00 空闲');
	assert.equal(isDeepSeekPeak(sun), false, '周日 北京 16:00 空闲');
	ok('isDeepSeekPeak：工作日 9-12 / 14-18 高峰，周末空闲');

	// isDeepSeekOfficial：baseURL 含 api.deepseek.com 才算官方；拿不到 baseURL 时只认内置 provider id 'deepseek'
	assert.equal(isDeepSeekOfficial('deepseek', 'https://api.deepseek.com/anthropic'), true, '官方 baseURL');
	assert.equal(isDeepSeekOfficial('deepseek', 'https://api.deepseek.com/v1'), true, '官方 baseURL v1');
	assert.equal(isDeepSeekOfficial('my-ds', 'https://api.deepseek.com/v1'), true, '自配 provider 指到官方也算');
	assert.equal(isDeepSeekOfficial('my-ds', 'https://api.siliconflow.cn/v1'), false, '硅基流动不算官方');
	assert.equal(isDeepSeekOfficial('my-ds', ''), false, '拿不到 baseURL 的非内置 id 不算');
	assert.equal(isDeepSeekOfficial('deepseek', undefined), true, '内置 deepseek id 兜底算官方');
	ok('isDeepSeekOfficial：baseURL 优先，内置 id 兜底');

	// costOf：高峰 / 空闲 / 缓存命中各算各的
	const dsPrice = BUILTIN_PRICES['deepseek/deepseek-chat']; // { in:2, out:8, cacheIn:0.04, off:{ in:1, out:4, cacheIn:0.02 } }
	// 高峰 1000 输入 + 1000 输出 + 500 缓存命中：1000*2 + 1000*8 + 500*0.04 = 10020 / 1e6 = 0.01002
	assert.ok(Math.abs(costOf(dsPrice, { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 500, peak: true }) - 0.01002) < 1e-9, '高峰价');
	// 空闲同量：1000*1 + 1000*4 + 500*0.02 = 5010 / 1e6 = 0.00501
	assert.ok(Math.abs(costOf(dsPrice, { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 500, peak: false }) - 0.00501) < 1e-9, '空闲价');
	// 无峰谷的模型（没 off）：peak 是啥都按平价
	const flat = { in: 1, out: 2 };
	assert.ok(Math.abs(costOf(flat, { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, peak: null }) - (1000 * 1 + 500 * 2) / 1e6) < 1e-9, '平价');
	ok('costOf：高峰 / 空闲 / 缓存命中 / 平价四种');

	// builtinPriceOf：provider/model 键优先，裸模型兜底
	assert.equal(builtinPriceOf('deepseek', 'deepseek-chat'), dsPrice, 'provider/model 键命中');
	assert.equal(builtinPriceOf('anything', 'deepseek-chat'), BUILTIN_PRICES['deepseek-chat'], '裸模型兜底');
	assert.equal(builtinPriceOf('anything', 'no-such-model'), null, '没有的模型 null');
	ok('builtinPriceOf：两种匹配 + miss');

	// ── ② record() 接线：cacheReadTokens / peak 真的进桶 ──

	const makeRouter = (now) => {
		const ctx = { get: (n) => (n === 'llm' ? { listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }], stream: () => {}, listModels: async () => [{ id: 'deepseek-chat', name: 'DS' }], listConfigurableProviders: () => [{ provider: 'deepseek', defaultBaseURL: 'https://api.deepseek.com/anthropic' }] } : undefined) };
		return new LlmRouter({ ctx, db, getConfig: () => ({}), now });
	};

	// 高峰时刻（周一 北京 10:00 = UTC 02:00）记一次：cacheRead 进桶，peak=true 不进 offIn/offOut
	const peakMs = Date.UTC(2026, 11, 7, 2, 0, 0);
	const router = makeRouter(() => peakMs);
	router.record('dream', 'deepseek-chat', { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200, peak: true, estimated: false, failed: false });
	const { getKv } = await import('../lib/db.js');
	const dayKey = `usage.${new Date(peakMs + 8 * 3600_000).toISOString().slice(0, 10)}`;
	const bucket = getKv(db, dayKey, {})?.dream;
	assert.ok(bucket, '桶存在');
	assert.equal(bucket.cacheRead, 200, 'cacheRead 进桶');
	assert.equal(bucket.offIn ?? 0, 0, '高峰不进 offIn');
	assert.equal(bucket.models['deepseek-chat'].cacheRead, 200, '模型行 cacheRead 进桶');

	// 空闲时刻（周一 北京 13:00 = UTC 05:00）再记一次：offIn/offOut 进桶
	const offMs = Date.UTC(2026, 11, 7, 5, 0, 0);
	router.record('dream', 'deepseek-chat', { inputTokens: 800, outputTokens: 400, cacheReadTokens: 100, peak: false, estimated: false, failed: false });
	const bucket2 = getKv(db, dayKey, {})?.dream;
	assert.equal(bucket2.offIn, 800, '空闲进 offIn');
	assert.equal(bucket2.offOut, 400, '空闲进 offOut');
	assert.equal(bucket2.cacheRead, 200, 'cacheRead 只记高峰');
	assert.equal(bucket2.offCacheRead, 100, 'offCacheRead 记空闲');
	ok('record()：cacheReadTokens / peak 真的进桶（接线断言）');

	// ── ③ usage() 花费公式：高峰 + 空闲 + 缓存命中混在一起时算对 ──

	// 手填价优先：配了 modelPrices 的用手填的（即便内置表里有）
	const cfgWithPrice = { modelPrices: { 'deepseek-chat': { in: 3, out: 9, cacheIn: 0.05 } } };
	const router2 = makeRouter(() => peakMs);
	// 重新构造带配置的 router：getConfig 换成有价格的
	const ctx2 = { get: (n) => (n === 'llm' ? { listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }], stream: () => {}, listModels: async () => [{ id: 'deepseek-chat', name: 'DS' }], listConfigurableProviders: () => [{ provider: 'deepseek', defaultBaseURL: 'https://api.deepseek.com/anthropic' }] } : undefined) };
	const router3 = new LlmRouter({ ctx: ctx2, db, getConfig: () => cfgWithPrice, now: () => peakMs });
	const usage = router3.usage(7);
	const bm = usage.byModel['deepseek-chat'];
	assert.ok(bm, 'byModel 有 deepseek-chat');
	// 高峰 1000*3 + 500*9 + 缓存 200*0.05；空闲 800*3 + 400*9 + 缓存 100*0.05
	// 手填价没有 off，所以 offIn/offOut 也按平价算（off 缺失时 offInPrice=peakIn=3, offOutPrice=peakOut=9）
	const expected = ((1000 * 3 + 500 * 9) + (800 * 3 + 400 * 9) + 200 * 0.05 + 100 * 0.05) / 1e6;
	assert.ok(Math.abs(bm.cost - expected) < 1e-9, `手填价花费 ${bm.cost} ≈ ${expected}`);
	assert.equal(bm.costSource, 'manual', '手填优先标记');
	assert.equal(bm.cacheRead, 300, 'byModel cacheRead 汇总（高峰 200 + 空闲 100）');
	ok('usage()：手填价优先，缓存命中价算进花费');

	// 内置价兜底：没手填时按内置表 + 峰谷算（deepseek-chat 内置 { in:2, out:8, cacheIn:0.04, off:{in:1,out:4,cacheIn:0.02} }）
	const ctx3 = { get: (n) => (n === 'llm' ? { listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }], stream: () => {}, listModels: async () => [{ id: 'deepseek-chat', name: 'DS' }], listConfigurableProviders: () => [{ provider: 'deepseek', defaultBaseURL: 'https://api.deepseek.com/anthropic' }] } : undefined) };
	const router4 = new LlmRouter({ ctx: ctx3, db, getConfig: () => ({}), now: () => peakMs });
	const usage2 = router4.usage(7);
	const bm2 = usage2.byModel['deepseek-chat'];
	// 高峰部分 1000*2 + 500*8；空闲部分 800*1 + 400*4；缓存 300*0.04（不分峰谷，用高峰缓存价）
	const expectedBuiltin = ((1000 * 2 + 500 * 8) + (800 * 1 + 400 * 4) + 200 * 0.04 + 100 * 0.02) / 1e6;
	assert.ok(Math.abs(bm2.cost - expectedBuiltin) < 1e-9, `内置价花费 ${bm2.cost} ≈ ${expectedBuiltin}`);
	assert.equal(bm2.costSource, 'builtin', '内置价标记');
	ok('usage()：内置价兜底 + DeepSeek 峰谷价算对');

	// 空闲时段的缓存命中也必须进 byModel 汇总（#415 ②）：
	// record() 在 peak=false（夜间/周末）时把命中记进 offCacheRead 而不是 cacheRead，
	// 汇总时漏加 offCacheRead ⇒ 空闲时段的「缓存命中 token」统计偏低。
	const offOnlyRouter = makeRouter(() => offMs);
	offOnlyRouter.record('chat', 'ds-off-peak-only', { inputTokens: 10, outputTokens: 5, cacheReadTokens: 777, peak: false, estimated: false, failed: false });
	const offOnlyUsage = offOnlyRouter.usage(7);
	assert.equal(offOnlyUsage.byModel['ds-off-peak-only'].cacheRead, 777, '空闲时段缓存命中单独进 byModel 汇总');
	// 汇总口径 = 高峰桶 + 空闲桶（高峰 200 + 空闲 100 = 300）
	assert.equal(offOnlyUsage.byModel['deepseek-chat'].cacheRead, 300, '高峰 200 + 空闲 100 都进汇总');
	ok('usage()：空闲时段的缓存命中也进 byModel 汇总');

	// ④ SNAPSHOT_DATE 存在且是日期格式（面板要显示它）
	assert.match(SNAPSHOT_DATE, /^\d{4}-\d{2}-\d{2}$/, '快照日期格式');
	ok('SNAPSHOT_DATE 格式');

	console.log('\n全部通过');
} catch (error) {
	console.error('\n✗', error.message);
	console.error(error.stack);
	process.exit(1);
}
