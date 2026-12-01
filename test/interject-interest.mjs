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
// 契约（五条，打真行为）：
//   ① 默认关 = 一个字都不影响（同一入参，分数与以前完全相同）
//   ② 开着时命中加 weight，且只加一次；weight = 0 等于没开
//   ③ 真 ChatGateway.interjectChance 从真 kv 取词；坏数据不影响这条消息
//   ④ 面板保存体里带上 interest（少了这一行，点开关存进去还是 false，界面会「弹回去」）
//   ⑤ 读词走纯函数 `recentSearchKeywords(db)`，不依赖某个类的实例
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-issue219-interest-');
process.env.DSH_HOME = home;

const { openDatabase, setKv, getKv } = await import('../lib/db.js');
const { ChatGateway, interjectConfig, interjectScore } = await import('../lib/gateway.js');
const { recentSearchKeywords } = await import('../lib/browse.js');
const { BiliBrowser } = await import('../lib/browse.js');
const { BiliChannel } = await import('../lib/channels/bilibili.js');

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

// ── ④ 真网关接线：从真 kv 取词，坏数据不影响这条消息 ──
// 🔴 必须写真 kv，不能塞一个假 bili 对象：第一版就是假对象，把真 bug 盖住了 ——
//    生产里 gateway 手里的 bili 是 **BiliChannel**（私信渠道），
//    `recentKeywords` 在 **BiliBrowser** 上，假对象让「取不到词」看起来像「取到了」。
{
	const db = openDatabase();
	const mk = () => {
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
			}
		});
		gw.random = () => 0.5;
		gw.enqueue = () => {}; // 只测判定
		return gw;
	};
	const msg = { channel: 'qq', chatType: 'group', channelId: 'group:991', targetId: '991', groupId: '991', userId: '30003', nickname: '甲', subType: 'normal', messageId: 'm1', mentioned: false, replyId: null, text: '周末去撸猫吗', images: [], links: [], records: [], files: [], forwards: [], timeMs: Date.now() };
	const gw = mk();
	const chanceWith = (interest, text = msg.text) => gw.interjectChance({ ...msg, text }, null, { ...gw.qqConfig(), interject: { ...gw.qqConfig().interject, interest } });

	// 没有搜索记录：关 / 开都不加分
	setKv(db, 'bili.search.recent', '[]');
	const blank = chanceWith({ enabled: false, weight: 0.2 });
	assert.equal(chanceWith({ enabled: true, weight: 0.2 }), blank, '没有搜索记录 ⇒ 开关不影响任何东西');

	// 有记录、命中
	setKv(db, 'bili.search.recent', JSON.stringify(['猫']));
	const off = chanceWith({ enabled: false, weight: 0.2 });
	const on = chanceWith({ enabled: true, weight: 0.2 });
	assert.equal(off, blank, '关着的时候与没有记录时完全一致');
	assert(near(on, off + 0.2), `开着时命中加 0.2（关 ${off} / 开 ${on}）`);

	// 没命中：不加（必须和「同一句话、开关关着」比 —— 分数本身还跟句子形状有关，
	// 「今天好热啊」不带问号，跟「周末去撸猫吗」的基线本来就不同）
	assert(near(chanceWith({ enabled: true, weight: 0.2 }, '今天好热啊'), chanceWith({ enabled: false, weight: 0.2 }, '今天好热啊')), '没命中就不加');

	// 坏数据：不能把分数搞坏（这条在每条群消息上都跑，抛一次就是整条不回）
	for (const bad of ['不是 JSON', '"猫"', '[null, 3]', '[]']) {
		setKv(db, 'bili.search.recent', bad);
		const v = chanceWith({ enabled: true, weight: 0.2 });
		assert(Number.isFinite(v) && v >= 0 && v <= 1, `坏数据（${bad}）不能把分数搞坏：${v}`);
	}

	// 空词跳过，真词仍然命中
	setKv(db, 'bili.search.recent', JSON.stringify(['', '  ', '猫']));
	assert(near(chanceWith({ enabled: true, weight: 0.2 }), off + 0.2), '空词跳过，真词仍然命中');

	// 口径：最多 5 个
	setKv(db, 'bili.search.recent', JSON.stringify(['a', 'b', 'c', 'd', 'e', 'f']));
	assert.equal(recentSearchKeywords(db).length, 5, '最多 5 个');
	assert.equal(gw.interestWords().length, 5, '网关用的是同一份口径');
	assert.equal(getKv(db, 'bili.search.recent', '').includes('a'), true, '数据本来就在 kv 里（不是某个类的实例状态）');
	console.log(`  ✓ 真网关接线（真 kv）：关 ${off} / 开 ${on}；坏数据、空词、超长都按预期`);
}

// ── ⑤ 读词不依赖类的实例：BiliBrowser 与 BiliChannel 现在都能用同一个纯函数 ──
// 这条钉的是这一轮的真教训：网关手里的 `bili` 是 BiliChannel，没有 recentKeywords。
{
	const proto = BiliBrowser.prototype;
	assert.equal(typeof proto.recentKeywords, 'function', 'BiliBrowser 仍保留 recentKeywords（提词那边在用）');
	assert.equal(typeof BiliChannel.prototype.recentKeywords, 'undefined', 'BiliChannel 本来就没有这个方法 —— 所以不能再依赖实例');
	console.log('  ✓ 读词走纯函数：BiliBrowser / 网关共用同一口径，不依赖哪个类的实例');
}

// ── ⑥ 面板保存体必须带上 interest（否则点开关存进去还是 false）──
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
