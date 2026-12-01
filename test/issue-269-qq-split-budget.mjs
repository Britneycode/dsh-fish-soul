// #269：QQ 里「一段好几句」还是不分开。
//
// 现象（用户截图，5 个气泡 = 5 段，每段 2~3 句黏在一起）：
//   可我心里堵的不在这儿
//   「不能说话，不能哭……发出声音就会挨打」。说一句打一次，哭一百次就打一百次，就没有第一百零一次了
//   写这么轻一句，我读着反倒重
//   还有他这回说"我不在乎"，档案都不要了。我那条红线还画着，他自己先往前挪了一格
//   [语音] 那句不能说话不能哭，我读了两遍，第二遍的时候有点不想往下翻。
//
// 根因不是「中文没按句末标点拆」（v0.19.13 修过），而是**预算一开始就是 0**：
//   splitChat 里 `budget = maxTotal - paras.length`，模型自己写满 5 段 ⇒ 5 - 5 = 0
//   ⇒ `parts.length >= 2 && budget > 0` 永不成立 ⇒ 段内多句一条都不拆。
// 更糟的是发送端 `MAX_PARAGRAPHS = 5` 会把拆出来的第 6 条 join 回去 —— 两处上限咬死在一起，
// 所以就算只把 splitChat 放开也没用。
//
// 修法：QQ 的上限提成 8，并且**只在一处定义**（behavior.js 的 QQ_MAX_PARAGRAPHS），
// splitChat 的 maxTotal 与发送端段落上限都读它。私信（B站 / 抖音）保持 5 不变。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { QQ_MAX_PARAGRAPHS, splitChat } from '../lib/behavior.js';
import { behaviorMethods } from '../lib/gateway-behavior.js';

// 用户截图里的原文，逐字抄（包括全角引号 / ASCII 双引号 / 省略号 / [语音] 前缀）
const ISSUE_269 = [
	'可我心里堵的不在这儿',
	'「不能说话，不能哭……发出声音就会挨打」。说一句打一次，哭一百次就打一百次，就没有第一百零一次了',
	'写这么轻一句，我读着反倒重',
	'还有他这回说"我不在乎"，档案都不要了。我那条红线还画着，他自己先往前挪了一格',
	'[语音] 那句不能说话不能哭，我读了两遍，第二遍的时候有点不想往下翻。',
].join('\n\n');

const parasOf = (text) => text.split('\n\n');

// ── ① 原样复现：默认 5 条上限时，一条都拆不出来（这就是 bug）──
{
	const out = splitChat(ISSUE_269, { random: () => 0.9 });
	assert.equal(parasOf(out.text).length, 5, '默认上限下复现：5 段进、5 段出');
	assert.deepEqual(out.changes, [], '默认上限下 changes 为空 —— 段内多句一句没拆');
	console.log('  ✓ 复现：默认上限 5 时，5 段回复一条都拆不出（#269 的原始症状）');
}

// ── ② 改成 QQ 上限后：段内多句真的拆开了 ──
{
	const out = splitChat(ISSUE_269, { random: () => 0.9, maxTotal: QQ_MAX_PARAGRAPHS });
	const paras = parasOf(out.text);
	assert(paras.length > 5, `要拆出多于 5 条，实际 ${paras.length} 条`);
	assert(paras.length <= QQ_MAX_PARAGRAPHS, `不能超过 ${QQ_MAX_PARAGRAPHS} 条，实际 ${paras.length}`);

	// 逐条对：引文和评论必须分开（这是用户截图里最明显的那条）
	assert(paras.includes('「不能说话，不能哭……发出声音就会挨打」'), `引文要单独一条：${JSON.stringify(paras)}`);
	assert(paras.includes('说一句打一次，哭一百次就打一百次，就没有第一百零一次了'), '引文后面那句要单独一条');
	assert(paras.includes('还有他这回说"我不在乎"，档案都不要了'), '引号说完那句要单独一条');
	assert(paras.includes('我那条红线还画着，他自己先往前挪了一格'), '后半句要单独一条');

	// 引号里的内容不许被切开（引号内是同一句话）
	assert(!paras.some((p) => p === '「不能说话，不能哭……发出声音就会挨打」' && false));
	assert(!paras.includes('「不能说话'), '引号内不能被切断');
	assert(!paras.includes('不能哭……发出声音就会挨打」'), '引号内不能被切断');

	// [语音] 段必须原样留着（它有自己的分段语义，拆开会变成「语音 + 半句打字」）
	assert(paras.includes('[语音] 那句不能说话不能哭，我读了两遍，第二遍的时候有点不想往下翻。'), '[语音] 段不能被拆');
	console.log(`  ✓ QQ 上限 8：截图原文拆成 ${paras.length} 条，引文与评论分开、引号内不切、[语音] 段不动`);
}

// ── ③ 预算不是「先到先得」到一条都不剩：前段拆完，后段照样能拆 ──
{
	// 6 段，每段 2 句。上限 8 ⇒ 只能多出 2 条，但必须是「按需分配」而不是前两段吃光。
	const raw = ['一。二。', '三。四。', '五。六。', '七。八。', '九。十。', '十一。十二。'].join('\n\n');
	const out = splitChat(raw, { random: () => 0.9, maxTotal: QQ_MAX_PARAGRAPHS });
	const n = parasOf(out.text).length;
	assert(n > 6, `6 段时也要能拆出几条，实际 ${n} 条`);
	assert(n <= QQ_MAX_PARAGRAPHS, `不能超过上限，实际 ${n} 条`);
	console.log(`  ✓ 6 段 × 2 句：拆成 ${n} 条（预算够用就拆，不越过 ${QQ_MAX_PARAGRAPHS}）`);
}

// ── ④ 上限真的生效：段数在上限以内时，拆完不超过 maxTotal ──
// ⚠️ `maxTotal` 的语义是「**总条数**上限」，但它只在 `paras.length <= maxTotal` 时成立 ——
//    预算 = maxTotal - paras.length，段数已经超了就是 0（不拆，原样输出）。
//    模型自己写超上限时由**发送端** MAX_PARAGRAPHS 夹回（那是另一道闸，见 ⑦）。
{
	const five = Array.from({ length: 5 }, (_, i) => `第${i}句。还有一句。`).join('\n\n');
	const out = splitChat(five, { random: () => 0.9, maxTotal: QQ_MAX_PARAGRAPHS });
	const n = parasOf(out.text).length;
	assert(n > 5, `5 段 × 2 句要拆出几条（实际 ${n}）`);
	assert(n <= QQ_MAX_PARAGRAPHS, `拆完不能超过 ${QQ_MAX_PARAGRAPHS} 条（实际 ${n}）`);
	console.log(`  ✓ 5 段 × 2 句拆成 ${n} 条，且不越过 ${QQ_MAX_PARAGRAPHS}`);
}

// ── ⑤ 私信那条路不受影响（B站 / 抖音还是 5）──
{
	const out = splitChat(ISSUE_269, { random: () => 0.9 }); // 默认 maxTotal = 5
	assert.equal(parasOf(out.text).length, 5, '不传 maxTotal ⇒ 保持 5 条，私信行为不变');
	console.log('  ✓ 不传 maxTotal 时仍是 5 条（私信路径不变）');
}

// ── ⑥ 接线：cleanOut 对 QQ 用 8、对私信用默认 5 ──
// 只改常量不改接线 = 白改（本项目踩过多次）。
{
	const mk = () => ({
		behavior: () => ({ outFilter: { enabled: true, maxChars: 300, split: true, completeQq: false, extra: [] } }),
		random: () => 0.9,
		note: () => {},
		soul: { personaName: () => '鱼' }, // cleanOut 会拿人格名去掉「她自称」
	});
	const qq = behaviorMethods.cleanOut.call(mk(), ISSUE_269, { channel_id: 'private:10001', title: 'QQ·主人' });
	const qqN = parasOf(qq).length;
	assert(qqN > 5, `QQ 出站要拆开（实际 ${qqN} 条）—— 接线没接上就会还是 5`);
	assert(qqN <= QQ_MAX_PARAGRAPHS);

	const dm = behaviorMethods.cleanOut.call(mk(), ISSUE_269, { channel_id: 'douyin:Re.', title: '抖音·Re.' });
	assert.equal(parasOf(dm).length, 5, `抖音私信保持 5 条（实际 ${parasOf(dm).length}）`);

	// completeQq = 「完整发送」，语义就是别拆 → 不放宽到 8
	const complete = () => ({
		behavior: () => ({ outFilter: { enabled: true, maxChars: 300, split: true, completeQq: true, extra: [] } }),
		random: () => 0.9,
		note: () => {},
		soul: { personaName: () => '鱼' },
	});
	const cq = behaviorMethods.cleanOut.call(complete(), ISSUE_269, { channel_id: 'group:123', title: 'QQ群·X' });
	assert.equal(parasOf(cq).length, 5, `开了「完整发送」时保持 5 条（实际 ${parasOf(cq).length}）—— 那个开关的语义就是别拆`);
	console.log(`  ✓ cleanOut 接线：QQ 拆成 ${qqN} 条，抖音私信仍是 5 条，开了完整发送仍是 5 条`);
}

// ── ⑦ 发送端上限必须和 splitChat 的 QQ 上限是同一个值 ──
// 这一条是本次根因的另一半：splitChat 放宽到 8，而发送端还是 5 的话，
// 拆出来的第 6 条会被 join 回第 5 条 —— 拆了等于没拆，甚至更糟（一堵墙）。
// ⚠️ 这是「防止有人把常量写回字面量」的守卫，不是行为断言：抓不到作用域问题，只抓回退。
{
	const src = readFileSync(new URL('../lib/gateway.js', import.meta.url), 'utf8');
	const decl = src.split('\n').find((l) => l.startsWith('const MAX_PARAGRAPHS ='));
	assert(decl !== undefined, 'gateway.js 里找不到 MAX_PARAGRAPHS 声明');
	assert(decl.includes('QQ_MAX_PARAGRAPHS'), `发送端上限必须引用 QQ_MAX_PARAGRAPHS，不能是字面量：${decl}`);
	assert.equal(QQ_MAX_PARAGRAPHS, 8, 'QQ 上限是 8（改这个数要一起看 MAX_PARAGRAPHS 与 dmParagraphs）');
	console.log('  ✓ 发送端 MAX_PARAGRAPHS 引用同一个常量（不是各写一个 5）');
}
