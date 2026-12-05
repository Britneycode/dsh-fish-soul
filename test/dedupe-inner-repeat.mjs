/**
 * dedupeParagraphs 段内句级折叠（issue #306 Fix 3）。
 *
 * 原来的洞：dedupeParagraphs 只按 \n{2,} 分段做**跨段**去重，同一段内
 * 「来吧，往里挪了地方　睡吧。来吧，往里挪了地方　睡吧」这种整句复读漏过。
 *
 * 修法：跨段去重之前先对每段做 collapseInnerRepeat ——
 *   ① 相邻整句复读（归一化相等 / bigramDice ≥ 0.9）→ 只留一句；
 *   ② 整段「前半 == 后半」无标点拼接（A A）→ 折成一半，但只在归一化后
 *      半长 ≥ 8 才折（独立审查 P1）：比这短的「前半==后半」基本是中文正常
 *      叠词/重复强调（好好/嗯嗯/我走我走/知道了知道了，半长 1~3），折了语气全变；
 *      issue 报的整句复读（来吧…睡吧，半长 10）不受影响。
 * 保守原则：只在真能折时改文本，正常排比/叠词原样保留。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { collapseInnerRepeat, dedupeParagraphs } from '../lib/behavior.js';

// ── collapseInnerRepeat 纯函数层 ─────────────────────────────

test('相邻整句复读被折成一句', () => {
	const r = collapseInnerRepeat('来吧，往里挪了地方　睡吧。来吧，往里挪了地方　睡吧。');
	assert.equal(r, '来吧，往里挪了地方　睡吧。');
});

test('三连复读折成一句', () => {
	const r = collapseInnerRepeat('晚安。晚安。晚安。');
	assert.equal(r, '晚安。');
});

test('相邻两句只差标点/大小写也算复读（归一化后相等）', () => {
	const r = collapseInnerRepeat('你睡了吗？你睡了吗!');
	assert.equal(r, '你睡了吗？');
});

test('相邻两句几乎一样（bigramDice ≥ 0.9）折掉', () => {
	// 「今晚上我打算要早点睡吧。」vs「今晚上我打算要早点睡了。」—— 只差一个字，
	// 归一化后 11 字、Dice = 20/22 ≈ 0.909 ≥ 0.9，算复读折掉。
	const r = collapseInnerRepeat('今晚上我打算要早点睡吧。今晚上我打算要早点睡了。明天见。');
	assert.equal(r, '今晚上我打算要早点睡吧。明天见。');
});

test('正常排比不误杀：意思不同的相邻句原样保留', () => {
	const src = '你吃了吗。你睡了吗。你到家了吗。';
	assert.equal(collapseInnerRepeat(src), src);
});

test('相似但不相同的相邻句（Dice < 0.9）不折', () => {
	const src = '今天天气不错。明天会下雨。';
	assert.equal(collapseInnerRepeat(src), src);
});

test('段落中间的非相邻复读不折（保守：只折相邻的）', () => {
	const src = '早点睡。路上小心。早点睡。';
	assert.equal(collapseInnerRepeat(src), src, '隔了一句的不算相邻复读，不动');
});

// ── 路径②：半长 ≥ 8 门槛（独立审查 P1：叠词不能折半） ────────

test('路径②：整段「前半==后半」且半长 ≥ 8 才折半', () => {
	// 无句末标点（路径①切不出两句），靠路径②对半折；「来吧…睡吧」归一化 10 字、半长 10 ≥ 8
	assert.equal(collapseInnerRepeat('来吧，往里挪了地方　睡吧来吧，往里挪了地方　睡吧'), '来吧，往里挪了地方　睡吧');
	// 恰好卡门槛：「明天晚上一起吃饭」8 字、半长 8，仍折
	assert.equal(collapseInnerRepeat('明天晚上一起吃饭明天晚上一起吃饭'), '明天晚上一起吃饭');
});

test('路径②：中文正常叠词/重复强调原样保留（半长 1~3 < 8 不折半）', () => {
	for (const src of ['好好', '嗯嗯', '我走我走', '知道了知道了', '晚安晚安', '啦啦啦啦', '晚安 晚安']) {
		assert.equal(collapseInnerRepeat(src), src, `${src} 是叠词/重复强调，不能被折半`);
	}
});

test('路径②：奇数长度 / 前后对不上时原样返回', () => {
	assert.equal(collapseInnerRepeat('啦啦啦'), '啦啦啦');
	assert.equal(collapseInnerRepeat('晚安早安'), '晚安早安');
});

test('空串和单句原样返回', () => {
	assert.equal(collapseInnerRepeat(''), '');
	assert.equal(collapseInnerRepeat('就一句话。'), '就一句话。');
});

// ── dedupeParagraphs 接线层 ──────────────────────────────────

test('dedupeParagraphs 先做段内折叠：段内复读折掉后再走跨段判重', () => {
	const r = dedupeParagraphs('来吧，往里挪了地方　睡吧。来吧，往里挪了地方　睡吧。');
	assert.equal(r.text, '来吧，往里挪了地方　睡吧。');
});

test('dedupeParagraphs：多段里每段各自折叠，跨段去重照常工作', () => {
	const src = '晚安。晚安。\n\n今天很开心。\n\n今天很开心。';
	const r = dedupeParagraphs(src);
	assert.equal(r.text, '晚安。\n\n今天很开心。');
	assert.ok(r.dropped >= 1, '跨段重复照常计数');
});

test('dedupeParagraphs：没有任何重复时原文原样返回（不动格式）', () => {
	const src = '你吃了吗。你睡了吗。\n\n我挺好的。';
	const r = dedupeParagraphs(src);
	assert.equal(r.text, src);
	assert.equal(r.dropped, 0);
});

console.log('dedupe-inner-repeat: all assertions passed');
