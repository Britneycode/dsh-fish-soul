// #318：GLM-5.3-Flash 每个请求都被 400/1210 拒 —— llm.stream 没传 reasoningEffort。
//
// 报告者实测（直打 bigmodel 端点）：不传 effort → HTTP 200；low → 200；medium → 400 code 1210
// 「该模型始终思考，不支持关闭思考；请使用 low、high 或 max」。
// 宿主语义（asar 核实）：调用方省略 reasoningEffort ⇒ adapter 按默认档下发 ⇒ GLM 默认 medium ⇒ 必 400。
// 插件以前不传 ⇒ 配了 GLM 做后台任务的，每一次调用都稳定失败、回退到别的模型。
//
// 本测试钉三条：
//   ① 模型声明了 effort 档位 → stream 请求里必须带 reasoningEffort，且取声明里最低的一档
//   ② 声明取不到 / 没有 efforts → 不传（老行为，不能影响没声明档位的模型）
//   ③ 带的档位要真能过 GLM 的校验：拿报告者给的规则（只认 low/high/max、medium 拒）做一次模拟
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { LlmRouter } from '../lib/llm.js';

const mkDb = () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
	return db;
};

/** 一个「只认 low/high/max」的假 GLM：收到 medium 就抛 400/1210。 */
const makeRouter = ({ efforts = ['low', 'high', 'max'], rejectMedium = true } = {}) => {
	const calls = [];
	const router = new LlmRouter({
		db: mkDb(),
		ctx: {
			get: (n) => (n === 'llm' ? {
				listProviders: () => [{ id: 'glm', name: 'GLM' }],
				listModels: async () => [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }],
				resolveModelInfo: async () => (efforts ? { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } } : {}),
				async *stream(o) {
					calls.push(o);
					if (rejectMedium && o.reasoningEffort === 'medium') {
						throw new Error('该模型始终思考，不支持关闭思考；请使用 low、high 或 max。 [1210]（HTTP 400）');
					}
					yield { type: 'text-delta', text: 'ok' };
					yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
					yield { type: 'finish', reason: { kind: 'stop' } };
				},
			} : undefined),
		},
		getConfig: () => ({ models: { dream: { provider: 'glm', model: 'glm-5.3-flash' } } }),
	});
	return { router, calls };
};

// ① 声明了档位 → 带 reasoningEffort，且是最低档
{
	const { router, calls } = makeRouter();
	const out = await router.call('写日记', { feature: 'dream' });
	assert.equal(out, 'ok', 'GLM 调用应该成功');
	assert.equal(calls.length, 1);
	assert.equal(calls[0].reasoningEffort, 'low', '必须显式带声明里最低的一档（GLM 默认 medium 会被 400/1210 拒）');
}

// ② 没声明档位 → 不传，老行为
{
	const { router, calls } = makeRouter({ efforts: null, rejectMedium: false });
	const out = await router.call('写日记', { feature: 'dream' });
	assert.equal(out, 'ok');
	assert.equal(calls.length, 1);
	assert.equal('reasoningEffort' in calls[0], false, '没声明档位的模型不能凭空带 effort（会改变老用户的行为）');
}

// ③ 声明为空数组 → 也当没声明
{
	const { router, calls } = makeRouter({ efforts: [], rejectMedium:false });
	const out = await router.call('写日记', { feature: 'dream' });
	assert.equal(out, 'ok');
	assert.equal('reasoningEffort' in calls[0], false, '空数组 = 没声明');
}

// ④ 带对 effort 后 GLM 不再稳败（报告者的症状是 extract 10 次 GLM 失败 8 次，每次都回退到别的模型）
{
	const { router, calls } = makeRouter({ rejectMedium: true });
	const out = await router.call('提取', { feature: 'extract' });
	assert.equal(out, 'ok', '带 low 后 GLM 不再稳败，不会每次都回退到 deepseek');
	assert.equal(calls.length, 1, '一次成功，不需要 fallback 再打一次');
}
console.log('✓ llm-reasoning-effort: 声明档位取最低 / 未声明不传 / 空数组当未声明 / GLM 不再稳败');
