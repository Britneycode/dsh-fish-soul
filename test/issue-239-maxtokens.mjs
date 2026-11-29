// #239：记忆「整理成功但记 0 条」——真因是 maxTokens 太小，不是记忆坏了。
//
// 报告者（cphxj123）的真机证据：
//   · 「聊完记一下」7 天 1116 次调用里失败 1005 次（91%）
//   · 「从昨天开始一条聊天记忆都没入库，刷视频那几条除外」
//   · 手动点「现在整理」→ 显示整理成功，记了 0 条
//   · **把 extract / dream / diary 的额度从 2000 / 2000 / 1500 改成 8000 后，立刻恢复正常**
//
// 机制：#181 当年假设「思考吃满预算 ⇒ 放大到 8000 也空」，于是无条件跳过放大重试。
//   但推理模型在 2000 下把额度全花在思考上、正文为空，放到 8000 就能出正文。
//   ⇒ 跳过放大 = 每次都判失败 ⇒ 连续 5 次丢弃整批 ⇒ 记忆永久丢失。
//
// 本测试钉三条：
//   ① 第一次空、放大后成功 → 必须重试，不能跳过
//   ② 放大到 8000 还是空 → 才认定没救（#181 的本意保留，不无限烧钱）
//   ③ 额度可配置（models.<feature>.maxTokens 生效）+ 兜底从 1500 提到 4000
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { LlmRouter, DEFAULT_MAX_TOKENS } from '../lib/llm.js';

const mkKvDb = () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
	return db;
};

/** 造一个「预算给少了就只思考不产出，给够了就出正文」的推理模型。 */
const makeRouter = (db, { thinkOnlyUnder, reply = '{"memories":[]}' } = {}) => {
	const calls = [];
	const router = new LlmRouter({
		db,
		ctx: {
			get: (n) => (n === 'llm' ? {
				listProviders: () => [{ id: 'p1', name: 'P1' }],
				listModels: async () => [{ id: 'm1', name: 'M1' }],
				async *stream(o) {
					calls.push(o);
					if (o.maxTokens < thinkOnlyUnder) {
						// 额度太小：全花在思考上，正文一个字都没挤出来
						yield { type: 'reasoning', text: '想了很多很多' };
						yield { type: 'usage', usage: { inputTokens: 500, outputTokens: o.maxTokens } };
						yield { type: 'finish', reason: { kind: 'length' } };
						return;
					}
					yield { type: 'text-delta', text: reply };
					yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 200 } };
					yield { type: 'finish', reason: { kind: 'stop' } };
				}
			} : undefined),
		},
		getConfig: () => ({}),
	});
	return { router, calls };
};

// ① 第一次空（思考吃满）、放大到 8000 能出正文 → 必须重试成功
{
	const db = mkKvDb();
	const { router, calls } = makeRouter(db, { thinkOnlyUnder: 4000 });
	const out = await router.call('测试', { maxTokens: 2000, feature: 'extract' });
	assert.equal(typeof out, 'string', '放大后应该拿到正文（#239 的核心修复）');
	assert.deepEqual(calls.map((c) => c.maxTokens), [2000, 8000], '第一次 2000 空 → 放大到 8000 重试一次');
	console.log('ok 1 思考吃满预算：放大到 8000 后成功出正文');
	db.close();
}

// ② 放大到 8000 还是空 → 才放弃（#181 的本意：不无限烧钱）
{
	const db = mkKvDb();
	const { router, calls } = makeRouter(db, { thinkOnlyUnder: 99999 }); // 永远只思考
	const out = await router.call('测试', { maxTokens: 2000, feature: 'extract' });
	assert.equal(out, null, '8000 还空就该放弃');
	assert.deepEqual(calls.map((c) => c.maxTokens), [2000, 8000], '只放大一次，不无限重试');
	console.log('ok 2 8000 仍被思考吃光：放弃，不无限烧钱');
	db.close();
}

// ③ 兜底额度从 1500 提到 4000（不传 maxTokens 也不能是 1500）
{
	assert.equal(DEFAULT_MAX_TOKENS, 4000, '没配额度时的兜底必须是 4000（1500 不够推理模型思考）');
	const db = mkKvDb();
	const { router, calls } = makeRouter(db, { thinkOnlyUnder: 3000 });
	const out = await router.call('测试', { feature: 'extract' }); // 不传 maxTokens
	assert.equal(typeof out, 'string', '兜底 4000 应该够思考 + 出正文');
	assert.equal(calls[0].maxTokens, 4000, '兜底额度生效');
	console.log('ok 3 不配额度时兜底 4000');
	db.close();
}

// ④ 配置的额度要真被用上（models.<feature>.maxTokens）
{
	const db = mkKvDb();
	const calls = [];
	const router = new LlmRouter({
		db,
		ctx: {
			get: (n) => (n === 'llm' ? {
				listProviders: () => [{ id: 'p1', name: 'P1' }],
				listModels: async () => [{ id: 'm1', name: 'M1' }],
				async *stream(o) { calls.push(o); yield { type: 'text-delta', text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } }; }
			} : undefined),
		},
		getConfig: () => ({ models: { extract: { provider: 'p1', model: 'm1', maxTokens: 12000 } } }),
	});
	await router.call('测试', { feature: 'extract' });
	assert.equal(calls[0].maxTokens, 12000, '设置页配的额度要真被用上（报告者的诉求：能自己调）');
	console.log('ok 4 配置的 maxTokens 生效');
	db.close();
}

console.log('\nissue-239-maxtokens ok');