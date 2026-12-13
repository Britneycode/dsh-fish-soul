// 模型调用失败 / 空回复要能在「运行日志」里看见。
//
// 背景（#3 调研）：LLM 报错以前只写 `lastError`，面板和日志都看不到 ——
// 用户看到的是「她不说话 / 记不住」，实际是 401 / 超时 / 额度用完。
// 这个测试钉住三件事：
//   ① 401 之后面板有一条 error，feature / provider / model / code / status / error / ms 齐全；
//   ② 之后调用成功不会留下残留（lastError / failureInfo / 冷却状态都归零，也不新增失败条目）；
//   ③ 重复报错会被合并成一条（同事件 + 同模型），不会刷屏。
// 另外错误文案里可能带厂商 key：进日志前必须脱敏。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('llm-diag-error-');
const { openDatabase } = await import('../lib/db.js');
const { DiagLog } = await import('../lib/diag-log.js');
const { LlmRouter } = await import('../lib/llm.js');

const db = openDatabase();
const ok = (n) => console.log('✓', n);

const CONFIG = { models: { vision: { provider: 'prov', model: 'vis-model' } } };
// 四类密钥各来一份：厂商 key、裸 Bearer、Authorization 头（Basic）、URL 查询参数。
// 三段文案共同注入 llm-failed / turn-end-failed / image-describe-failed 三条路径。
const LEAK_TEXT = [
	'sk-live-abcdefgh12345678',
	'Bearer pl41nbearerTOKEN888',
	'Authorization: Basic {{SECRET_b4s1c}}',
	'https://api.example.com/v1?key={{SECRET_u4lk3y}}&token={{SECRET_t0k3n}}'
].join(' | ');
const LEAK_MARKERS = ['musszket96767710', 'pl41nbearerTOKEN888', '{{SECRET_b4s1c}}', '{{SECRET_u4lk3y}}', '{{SECRET_t0k3n}}'];
/** 面板（list）与终端输出都过一遍：任何一处出现原文就算泄了。 */
function assertNoLeaks(text, where) {
	for (const marker of LEAK_MARKERS) assert.ok(!String(text).includes(marker), `${where} 里还有密钥原文：${marker}`);
}
const ctx = (stream) => ({
	get: (name) => name === 'llm'
		? { listProviders: () => [{ id: 'prov', name: 'prov' }], listModels: async () => [{ id: 'vis-model', name: 'vis-model' }], stream }
		: undefined
});

function failingStream(message) {
	return async function* () {
		throw Object.assign(new Error(message), { code: 'unauthorized', status: 401 });
	};
}

{
	// ① 401：一条 error，字段齐全
	let now = 1_000_000;
	const diag = new DiagLog({ db, now: () => now });
	const failureInfo = {};
	const router = new LlmRouter({ ctx: ctx(failingStream('Unauthorized sk-secret-123456789-wxyz')), db, getConfig: () => CONFIG, now: () => now, diag });
	const out = await router.call('hi', { feature: 'vision', failureInfo });

	assert.equal(out, null, '401 时返回 null，交给调用方兜底');
	assert.equal(failureInfo.code, 'model_error', '旧的 failureInfo 语义要保留');
	const e = diag.list().find((x) => x.key === 'llm-failed');
	assert.ok(e, '401 之后运行日志里要有一条 llm-failed');
	assert.equal(e.level, 'error', '模型报错要按 error 显示');
	for (const field of ['feature', 'provider', 'model', 'code', 'status', 'error', 'ms']) {
		assert.ok(field in e.detail, `llm-failed 缺字段 ${field}`);
	}
	assert.equal(e.detail.feature, 'vision');
	assert.equal(e.detail.provider, 'prov');
	assert.equal(e.detail.model, 'vis-model');
	assert.equal(e.detail.code, 'unauthorized');
	assert.equal(e.detail.status, 401);
	assert.match(e.detail.error, /Unauthorized/);
	assert.ok(e.detail.ms >= 0);
	assert.ok(!JSON.stringify(e).includes('sk-secret-123456789-wxyz'), '错误文案里的密钥不能写进日志');
	ok('401 之后面板有一条 error，字段齐全且不含密钥');
}

{
	// ② 失败后成功：不残留 lastError / failureInfo / 冷却状态，也不新增失败条目
	let now = 2_000_000;
	let fail = true;
	const diag = new DiagLog({ db, now: () => now });
	const router = new LlmRouter({
		ctx: ctx(async function* () {
			if (fail) throw Object.assign(new Error('Unauthorized'), { code: 'unauthorized', status: 401 });
			yield { type: 'text-delta', text: 'ok' };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}),
		db, getConfig: () => CONFIG, now: () => now, diag
	});

	await router.call('hi', { feature: 'vision' });
	assert.equal(diag.list().filter((x) => x.key === 'llm-failed').length, 1, '先有一条失败');

	fail = false;
	now += 20_000;
	const failureInfo = {};
	const out = await router.call('hi', { feature: 'vision', failureInfo });
	assert.equal(out, 'ok', '之后的调用要能成功');
	assert.equal(router.lastError, '', '成功后 lastError 要清掉');
	assert.equal(failureInfo.code, '', '成功后 failureInfo 要归零');
	assert.deepEqual(router.modelStatus(), {}, '成功一次要清掉失败 streak / 冷却');
	assert.equal(diag.list().filter((x) => x.key === 'llm-failed').length, 1, '成功不新增失败条目');
	ok('失败后成功：状态归零，不留下残留');
}

{
	// ③ 重复报错：同事件 + 同功能 + 同模型合并成一条，count 累加
	let now = 3_000_000;
	let n = 0;
	const diag = new DiagLog({ db, now: () => now });
	const router = new LlmRouter({
		ctx: ctx(async function* () { throw Object.assign(new Error(`bad gateway ${++n}`), { code: 'bad_gateway', status: 502 }); }),
		db, getConfig: () => CONFIG, now: () => now, diag
	});

	await router.call('hi', { feature: 'vision' });
	now += 1_000;
	await router.call('hi', { feature: 'vision' });
	now += 1_000;
	await router.call('hi', { feature: 'vision' });

	const rows = diag.list().filter((x) => x.key === 'llm-failed');
	assert.equal(rows.length, 1, '重复报错要合并成一条');
	assert.equal(rows[0].count, 3, '合并后要记下次数');
	assert.ok(rows[0].firstAt < rows[0].at, '首次时间与最近时间要分开记');
	ok('重复报错合并成一条，带首次时间与次数');
}

{
	// ④ 错误文案里带密钥：llm-failed 这条路的面板与宿主终端都只能看到占位
	let now = 4_000_000;
	const logs = [];
	const diag = new DiagLog({ db, now: () => now, log: (_level, msg) => logs.push(msg) });
	const router = new LlmRouter({ ctx: ctx(failingStream(`unauthorized: ${LEAK_TEXT}`)), db, getConfig: () => CONFIG, now: () => now, diag });
	await router.call('hi', { feature: 'vision' });

	const e = diag.list().find((x) => x.key === 'llm-failed');
	assert.ok(e, '401 之后运行日志里要有一条 llm-failed');
	assertNoLeaks(JSON.stringify(e), 'llm-failed 的 list()');
	assertNoLeaks(router.lastError, 'router.lastError');
	assertNoLeaks(logs.join('\n'), '宿主终端输出');
	assert.match(e.detail.error, /已隐去/, '要能看出这里是脱敏过的，而不是被整段吞掉');
	ok('llm-failed：四类密钥在面板与终端都不出现原文');
}

console.log('llm-diag-error ok');