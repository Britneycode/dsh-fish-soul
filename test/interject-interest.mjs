// #219：插话打分接「动态兴趣」——她最近搜过的词也算兴趣来源。
//
// 现状（issue 里三层都对得上源码）：`interjectScore` 只收手填的 `keywords`，
// `interjectChance` 只传 `ij.keywords`，memory / `bili.search.recent` 里的东西一个都没接。
//
// 这次只接一层：**B站 最近搜过的词**（kv `bili.search.recent`，最多 5 个），默认关。
//   · 不接 `owner_id='self'` 的记忆：里面混着能力陈述（#76）和计划 / 想象（#75），
//     拿它当兴趣会让她对自己的能力缺陷「感兴趣」。要接得先设计过滤。
//   · 不给「只看 N 天内」的选项：那份 kv 是纯词表、没有时间戳，做了也是假的。
//   · 命中只算一次，不按命中词数叠加 —— 插话本来就是低概率动作，叠加会让
//     「搜过猫和狗」的人几乎每条必插嘴。
//
// 契约（四条，打真行为）：
//   ① 默认关 = 一个字都不影响（同一入参，分数与以前完全相同）
//   ② 开着时命中加 weight，且只加一次；weight = 0 等于没开
//   ③ 真 ChatGateway.interjectChance 会去拿最近搜索词；bili 缺失 / 抛错都不影响这条消息
//   ④ 面板保存体里带上 interest（少了这一行，点开关存进去还是 false，界面会「弹回去」）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-issue219-interest-');
process.env.DSH_HOME = home;

const { openDatabase } = await import('../lib/db.js');
const { ChatGateway, interjectConfig, interjectScore } = await import('../lib/gateway.js');

const near = (a, b) => Math.abs(a - b) < 1e-9;

// ── ① 默认关：分数与以前完全相同 ──
{
	const old = interjectScore({ text: '周末去撸猫', base: 0.05, keywords: [] });
	const withInterestOff = interjectScore({ text: '周末去撸猫', base: 0.05, keywords: [], interest: ['猫'], interestWeight: 0 });
	assert.equal(old, 0.05, `基线：没有关键词命中就是 0.05（实际 ${old}）`);
	assert.equal(withInterestOff, old, 'weight = 0 ⇒ 完全不影响（默认关的语义）');
	assert.deepEqual(interjectConfig(undefined).interest, { enabled: false, weight: 0.2 }, '默认关，默认加分 0.2');
	console.log('  ✓ 默认关：不加分，配置默认 { enabled:false, weight:0.2 }');
}

// ── ② 开着时的加分规则 ──
{
	const hit = interjectScore({ text: '周末去撸猫', base: 0.05, interest: ['猫'], interestWeight: 0.2 });
	assert(near(hit, 0.25), `命中加分：0.05 + 0.2 = 0.25（实际 ${hit}）`);

	// 两个词都命中，也只加一次
	const two = interjectScore({ text: '周末带猫去爬山', base: 0.05, interest: ['猫', '爬山'], interestWeight: 0.2 });
	assert(near(two, 0.25), `两个词都命中也只加一次，不叠加（实际 ${two}）`);

	// 空串不能当成命中（includes('') 恒真 —— 不挡的话兴趣永远是命中）
	const empty = interjectScore({ text: '周末去爬山', base: 0.05, interest: [''], interestWeight: 0.2 });
	assert(near(empty, 0.05), `空兴趣词不能算命中（实际 ${empty}）`);

	// 和手填关键词是两条独立的路
	const both = interjectScore({ text: '周末去撸猫', base: 0.05, keywords: ['猫'], interest: ['猫'], interestWeight: 0.2 });
	assert(near(both, 0.05 + 0.35 + 0.2), `手填 +0.35 与动态 +0.2 各算各的（实际 ${both}）`);

	// 上限仍然是 1
	const capped = interjectScore({ text: '我们家的猫今天又拆家了', base: 0.95, interest: ['猫'], interestWeight: 0.5 });
	assert.equal(capped, 1, '总分夹在 0..1');
	console.log('  ✓ 加分规则：命中一次 +weight，不叠加，空词不算，与手填关键词独立');
}

// ── ③ 配置归一：读侧夹范围（写盘前也会夹，双保险）──
{
	assert.equal(interjectConfig({ interest: { enabled: true, weight: 5 } }).interest.weight, 1, 'weight 上限 1');
	assert.equal(interjectConfig({ interest: { enabled: true, weight: -2 } }).interest.weight, 0, 'weight 下限 0');
	assert.equal(interjectConfig({ interest: { enabled: 'yes' } }).interest.enabled, false, '只认布尔 true（字符串不算）');
	assert.equal(interjectConfig({ interest: { weight: 'x' } }).interest.weight, 0.2, 'NaN 回退默认 0.2');
	console.log('  ✓ 配置归一：weight 夹到 0~1，非 true 一律关，坏值回默认');
}

// ── ④ 真网关接线：会去拿最近搜过的词，坏掉也不影响这条消息 ──
{
	const db = openDatabase();
	const mk = (bili) => {
		const gw = new ChatGateway({
			ctx: { get: () => undefined }, db, clock: { now: () => Date.now() },
			getConfig: () => ({
				qq: { enabled: true, allGroups: true, allFriends: true, batchMs: 60, followUpCount: 3, followUpSeconds: 120, interject: { enabled: true, chance: 0.05, cooldownMinutes: 0, maxPerHour: 30 } },
				masterQqUin: '10001'
			}),
			log: () => {},
			channel: { connected: true, selfId: '1000', send: async () => '1', groupName: async () => '群', getMessage: async () => null, isFriend: () => true },
			soul: {
				beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {},
				availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => []
			},
			...(bili === undefined ? {} : { bili })
		});
		gw.random = () => 0.5;
		gw.enqueue = () => {}; // 只测判定
		return gw;
	};
	const msg = { channel: 'qq', chatType: 'group', channelId: 'group:991', targetId: '991', groupId: '991', userId: '30003', nickname: '甲', subType: 'normal', messageId: 'm1', mentioned: false, replyId: null, text: '周末去撸猫吗', images: [], links: [], records: [], files: [], forwards: [], timeMs: Date.now() };
	const chanceWith = (gw, interest) => gw.interjectChance(msg, null, { ...gw.qqConfig(), interject: { ...gw.qqConfig().interject, interest } });

	// 关：与没有 bili 时完全一致
	const gw = mk({ recentKeywords: () => ['猫'] });
	const base = chanceWith(gw, { enabled: false, weight: 0.2 });
	const noBili = chanceWith(mk(), { enabled: false, weight: 0.2 });
	assert.equal(base, noBili, '关着的时候和「没有 B站 模块」一模一样');

	// 开：多出 0.2（这个群没别人、热度默认 1）
	const on = chanceWith(gw, { enabled: true, weight: 0.2 });
	assert(near(on, base + 0.2), `开着时命中加 0.2（关 ${base} / 开 ${on}）`);

	// 没命中搜索词：不加
	const miss = gw.interjectChance({ ...msg, text: '今天好热啊' }, null, { ...gw.qqConfig(), interject: { ...gw.qqConfig().interject, interest: { enabled: true, weight: 0.2 } } });
	const missBase = mk().interjectChance({ ...msg, text: '今天好热啊' }, null, { ...mk().qqConfig(), interject: { ...mk().qqConfig().interject, interest: { enabled: false, weight: 0.2 } } });
	assert(near(miss, missBase), `没命中就不加（${miss} vs ${missBase}）`);

	// bili 抛错 / 返回垃圾：不影响这条消息
	const boom = mk({ recentKeywords: () => { throw new Error('浏览器没跑'); } });
	assert(near(chanceWith(boom, { enabled: true, weight: 0.2 }), base), '取词抛错时退回不加分，不把整条消息打挂');
	const junk = mk({ recentKeywords: () => '猫' });
	assert(near(chanceWith(junk, { enabled: true, weight: 0.2 }), base), '返回不是数组就当没有');
	const empty = mk({ recentKeywords: () => ['', '  '] });
	assert(near(chanceWith(empty, { enabled: true, weight: 0.2 }), base), '空词不算命中');
	console.log(`  ✓ 真网关接线：关 ${base} / 开 ${on}；取词抛错、非数组、空词都不影响`);
}

// ── ⑤ 面板保存体必须带上 interest（否则点开关存进去还是 false）──
{
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	let factory;
	vm.runInNewContext(source, { window: { __ModuleLoader__: { load: ({ factory: f }) => { factory = f; } } }, console: { ...console, log: () => {} } });
	const plugin = factory(() => ({ createElement: () => null, Component: class {} }));
	const { qqInterjectBody } = plugin.__test;
	assert.equal(typeof qqInterjectBody, 'function', 'client.js 要把 qqInterjectBody 暴露给测试');

	const body = qqInterjectBody({ enabled: true, chance: 20, cooldownMinutes: 5, maxPerHour: 2, keywords: '猫, 狗', interest: { enabled: true, weight: 0.35 } });
	// 注意：body 来自 vm 里的另一个 realm，原型不同 ⇒ deepEqual 会假红，按 JSON 比
	assert.equal(JSON.stringify(body.interest), JSON.stringify({ enabled: true, weight: 0.35 }), '开关与加分要原样进请求体');
	assert.equal(JSON.stringify(body.keywords), JSON.stringify(['猫', '狗']), '老字段照旧（关键词仍是数组）');
	assert.equal(body.chance, 0.2, '百分数换算没被破坏');

	// 写入口也夹范围：面板输入 5 存成 1，而不是把 5 写进配置
	assert.equal(qqInterjectBody({ interest: { enabled: true, weight: 5 } }).interest.weight, 1, 'weight 写入口夹到 1');
	assert.equal(qqInterjectBody({ interest: { enabled: true, weight: -1 } }).interest.weight, 0, 'weight 写入口夹到 0');
	assert.equal(qqInterjectBody({ interest: { enabled: true, weight: '' } }).interest.weight, 0.2, '空值回默认 0.2');
	assert.equal(qqInterjectBody({}).interest.enabled, false, '没配过就是关');
	console.log('  ✓ 面板保存体：interest 原样进请求体，weight 写入口夹范围');
}
