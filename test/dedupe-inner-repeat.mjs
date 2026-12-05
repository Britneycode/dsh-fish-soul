/**
 * dedupeParagraphs 段内句级折叠（issue #306 Fix 3）。
 *
 * 原来的洞：dedupeParagraphs 只按 \n{2,} 分段做**跨段**去重，同一段内
 * 「来吧，往里挪了地方　睡吧。来吧，往里挪了地方　睡吧」这种整句复读漏过。
 *
 * 修法：跨段去重之前先对每段做 collapseInnerRepeat ——
 *   ① 相邻整句复读（归一化相等 / bigramDice ≥ 0.9）→ 只留一句；
 *   ② 整段「前半 == 后半」无标点拼接（A A）→ 折成一半。
 * 保守原则：只在真能折时改文本，正常排比原样保留。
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

test('无标点的 A A 直接拼接被折成一半', () => {
	assert.equal(collapseInnerRepeat('啦啦啦啦'), '啦啦');
	assert.equal(collapseInnerRepeat('晚安晚安'), '晚安');
});

test('无标点 A A 中间夹空白也折（归一化后前半==后半）', () => {
	assert.equal(collapseInnerRepeat('晚安 晚安'), '晚安 ');
});

test('奇数长度 / 前后对不上时原样返回', () => {
	assert.equal(collapseInnerRepeat('啦啦啦'), '啦啦啦');
	assert.equal(collapseInnerRepeat('晚安早安'), '晚安早安');
});

test('空串和单句原样返回', () => {
	assert.equal(collapseInnerRepeat(''), '');
	assert.equal(collapseInnerRepeat('就一句话。'), '就一句话。');
});

test('段落中间的非相邻复读不折（保守：只折相邻的）', () => {
	const src = '早点睡。路上小心。早点睡。';
	assert.equal(collapseInnerRepeat(src), src, '隔了一句的不算相邻复读，不动');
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
