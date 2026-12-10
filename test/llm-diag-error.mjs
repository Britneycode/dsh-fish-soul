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
	const router = new LlmRouter({ ctx: ctx(failingStream('Unauthorized sk-secret-123456789')), db, getConfig: () => CONFIG, now: () => now, diag });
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
	assert.ok(!JSON.stringify(e).includes('sk-secret-123456789'), '错误文案里的密钥不能写进日志');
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

console.log('llm-diag-error ok');