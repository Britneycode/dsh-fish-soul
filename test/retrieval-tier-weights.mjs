// 分层权重可调（#252 ③）—— 纯逻辑 + 面板/引擎一致性。
//
// 钉住：
//   ① 没配时面板显示的数 = 引擎实际用的数（不能面板 1/1/1、引擎 1.1/1.2/0.9）
//   ② 写入口夹范围：NaN / 负数 / 超上限都夹进 0.1~2，绝不把坏值存进 config
//   ③ 认不出的值保持原值（不把已有权重清成 0 或 1）
//   ④ 引擎读侧同样夹范围（纵深：配置被手工改坏也不至于让某一层彻底消失）
//   ⑤ 周记权重能调高到超过另外两层（这正是 #252 想要的那个动作）
import assert from 'node:assert/strict';
import { TIER_WEIGHT_DEFAULTS, memoryTierWeight, normalizeTierWeights } from '../lib/retrieval.js';

// ① 默认值只有一个来源
{
	assert.deepEqual(normalizeTierWeights({}), TIER_WEIGHT_DEFAULTS, '①空输入要给默认值，不是 1/1/1');
	assert.deepEqual(normalizeTierWeights(undefined), TIER_WEIGHT_DEFAULTS, '①undefined 同样给默认值');
	for (const tier of ['recent', 'longTerm', 'weekly']) {
		assert.equal(
			memoryTierWeight(tier, {}),
			TIER_WEIGHT_DEFAULTS[tier],
			`①引擎默认与 TIER_WEIGHT_DEFAULTS 要一致（${tier}）`
		);
	}
	console.log('✓ ① 面板与引擎共用同一份默认值');
}

// ② 写入口夹范围
{
	const r = normalizeTierWeights({ recent: -5, longTerm: 99, weekly: 'NaN' }, TIER_WEIGHT_DEFAULTS);
	assert.equal(r.recent, 0.1, '②负数夹到下限');
	assert.equal(r.longTerm, 2, '②超上限夹到上限');
	assert.equal(r.weekly, TIER_WEIGHT_DEFAULTS.weekly, '②非数字要回退原值，不能存 NaN');
	assert.ok(Object.values(r).every(Number.isFinite), '②存下来的必须全是有限数');
	console.log('✓ ② 写入口把坏值夹进 0.1~2');
}

// ③ 认不出的值保持原值
{
	const existing = { recent: 1.3, longTerm: 1.5, weekly: 1.15 };
	const r = normalizeTierWeights({ recent: '', longTerm: null, weekly: undefined }, existing);
	assert.deepEqual(r, existing, '③空值不能把已有权重清掉');
	// 只改一层时，另外两层必须原样保留 —— 面板一次只动一个框
	const one = normalizeTierWeights({ weekly: 1.2 }, existing);
	assert.deepEqual(one, { recent: 1.3, longTerm: 1.5, weekly: 1.2 }, '③只改周记，另外两层不能跟着变');
	console.log('✓ ③ 认不出的值保持原值，单层修改不影响其他层');
}

// ④ 引擎读侧也夹范围（配置被手工改坏时兜住）
{
	assert.equal(memoryTierWeight('recent', { tierWeights: { recent: -3 } }), 0.1, '④读侧夹下限');
	assert.equal(memoryTierWeight('recent', { tierWeights: { recent: 999 } }), 2, '④读侧夹上限');
	assert.equal(memoryTierWeight('recent', { tierWeights: { recent: 'abc' } }), TIER_WEIGHT_DEFAULTS.recent, '④读侧非数字回默认');
	console.log('✓ ④ 引擎读侧同样夹范围');
}

// ⑤ 周记能调到比另外两层高（#252 的核心诉求）
{
	const raised = normalizeTierWeights({ weekly: 1.2 }, TIER_WEIGHT_DEFAULTS);
	assert.equal(memoryTierWeight('weekly', { tierWeights: raised }), 1.2, '⑤周记权重真的能调到 1.2');
	assert.ok(
		memoryTierWeight('weekly', { tierWeights: raised }) > memoryTierWeight('recent', { tierWeights: raised }),
		'⑤调高后周记要高于近期层（默认 0.9 是低于，这是本 issue 要改的现象）'
	);
	assert.ok(memoryTierWeight('weekly', {}) < memoryTierWeight('recent', {}), '⑤对照：默认时周记仍低于近期（没改默认值）');
	console.log('✓ ⑤ 周记权重可调高；默认值未变');
}

console.log('\nretrieval-tier-weights ok');
