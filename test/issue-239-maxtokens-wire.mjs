// #239 接线测试：额度从设置页 → 配置 → /models/state → LlmRouter 全程打通。
//
// 为什么要单独测：`issue-239-maxtokens` 只 stub 了 getConfig，证明「LlmRouter 读得到配置」。
// 但「POST 进来能存住」「GET 能读回去」「白名单外被丢」「调用点不写死额度」这几环
// 一行测试都没有 —— 独立审查就是这样发现三处额度仍写死、输入框缺 onChange 的。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
import { readFileSync } from 'node:fs';

process.env.DSH_HOME = tmpHome('issue-239-wire-');
const { openDatabase } = await import('../lib/db.js');
const { handleV07Route } = await import('../lib/routes-v07.js');
const { LlmRouter } = await import('../lib/llm.js');

const db = openDatabase();
const cfg = {};
const deps = {
	db,
	getConfig: () => cfg,
	saveConfig: (patch) => Object.assign(cfg, patch),
	llmRouter: new LlmRouter({
		db,
		ctx: { get: (n) => (n === 'llm' ? { listProviders: () => [], listModels: async () => [] } : undefined) },
		getConfig: () => cfg,
	}),
};

const callRoute = async (method, path, body) => {
	let sent = null;
	await handleV07Route({
		method,
		path,
		url: new URL(`http://localhost${path}`),
		req: {},
		res: {},
		send: (status, obj) => { sent = { status, ...obj }; },
		readBody: async () => JSON.stringify(body),
		sameOrigin: () => true,
		deps,
	});
	return sent;
};

// ① POST 存额度 → 配置里真有
{
	const models = { extract: { provider: 'p1', model: 'm1', maxTokens: 9000 } };
	const r = await callRoute('POST', '/models/config', { models });
	assert.equal(r?.ok, true, '保存成功');
	assert.equal(cfg.models?.extract?.maxTokens, 9000, 'maxTokens 要真的存进配置（cleanModels 不能把它丢掉）');
	console.log('ok 1 POST /models/config 存住 maxTokens');
}

// ② GET /models/state 读得回
{
	const r = await callRoute('GET', '/models/state');
	const f = (r?.features ?? []).find((x) => x.id === 'extract');
	assert.equal(f?.selection?.maxTokens, 9000, '/models/state 要把 maxTokens 吐给前端（否则输入框永远是空的）');
	console.log('ok 2 GET /models/state 读得回 maxTokens');
}

// ③ 白名单外 / 非法值被钳制或丢弃
{
	await callRoute('POST', '/models/config', { models: { extract: { provider: 'p1', model: 'm1', maxTokens: 999999 } } });
	assert.equal(cfg.models.extract.maxTokens, 32000, '超过上限要钳到 32000');
	await callRoute('POST', '/models/config', { models: { extract: { provider: 'p1', model: 'm1', maxTokens: -5 } } });
	assert.equal(cfg.models.extract.maxTokens, null, '负数当作没配（有旧值时写 null 让 deepMerge 清除，不留脏值）');
	await callRoute('POST', '/models/config', { models: { extract: { provider: 'p1', model: 'm1', maxTokens: 'abc' } } });
	assert.equal(cfg.models.extract.maxTokens, undefined, '非数字当作没配');
	await callRoute('POST', '/models/config', { models: { 不存在的功能: { provider: 'p1', model: 'm1', maxTokens: 5000 } } });
	assert.equal(cfg.models['不存在的功能'], undefined, '不在 FEATURES 里的功能要丢掉');
	console.log('ok 3 非法值钳制 / 白名单过滤');
}

// ④ 三个曾经写死额度的调用点：不再传 maxTokens（配置才能生效）
{
	const src = {
		slang: readFileSync(new URL('../lib/slang.js', import.meta.url), 'utf8'),
		behavior: readFileSync(new URL('../lib/behavior.js', import.meta.url), 'utf8'),
		import: readFileSync(new URL('../lib/history-import.js', import.meta.url), 'utf8'),
	};
	assert.ok(!/slangPrompt\([^)]*\)\s*,\s*\{\s*maxTokens/.test(src.slang), 'slang 不能再写死 maxTokens');
	assert.ok(!/callLlm\(prompt,\s*\{\s*maxTokens:\s*300\s*\}\)/.test(src.behavior), 'mood 的 300 必须去掉（推理模型 300 必空）');
	assert.ok(!/extractPrompt\([^)]*\)\s*,\s*\{\s*signal,\s*maxTokens/.test(src.import), 'import 不能再写死 maxTokens');
	console.log('ok 4 三个调用点不再写死额度');
}

// ⑤ 额度真能改变 LlmRouter 发给模型的值（端到端串起来）
{
	cfg.models = { extract: { provider: 'p1', model: 'm1', maxTokens: 12000 } };
	const calls = [];
	const router = new LlmRouter({
		db,
		ctx: {
			get: (n) => (n === 'llm' ? {
				listProviders: () => [{ id: 'p1', name: 'P1' }],
				listModels: async () => [{ id: 'm1', name: 'M1' }],
				async *stream(o) { calls.push(o.maxTokens); yield { type: 'text-delta', text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } }; },
			} : undefined),
		},
		getConfig: () => cfg,
	});
	await router.call('测试', { feature: 'extract' });
	assert.equal(calls[0], 12000, '设置页配的额度要一路传到模型');
	console.log('ok 5 配置 → LlmRouter → 模型 全链路生效');
}

// ⑥ 设置页的额度输入框必须既有 onChange 又有 onBlur（受控输入缺 onChange 打不进字）
{
	const src = readFileSync(new URL('../lib/client.models.js', import.meta.url), 'utf8');
	const block = src.slice(src.indexOf('const mtInput'), src.indexOf('const providerName'));
	assert.ok(/onChange:/.test(block), 'mtInput 必须有 onChange（否则受控输入键盘改不动值）');
	assert.ok(/onBlur:/.test(block), 'mtInput 保留 onBlur 落库');
	console.log('ok 6 额度输入框 onChange + onBlur 齐全');
}

console.log('\nissue-239-maxtokens-wire ok');
