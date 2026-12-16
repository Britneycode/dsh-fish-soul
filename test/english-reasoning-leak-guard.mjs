/**
 * 英文推理泄漏防线：模型先写一段英文自我推演，空一行，再单独一行 `Final:`，
 * 最后是带引号的正式正文 —— 空行会被当成段落拆分，推理和 `Final:` 一起发出去。
 *
 * 防线（与 maybeRewriteOut → cleanOut 的真实出口接在一起测，不测纯函数幻觉）：
 *  1) stripModelTags 认 analysis/thought 成对块（未闭合只删标签本身，不整段丢，正文留着交给下游）；
 *  2) extractFinalAnswer：只认「单独成行」的 Final:（大小写不敏感、允许 ** 包裹），
 *     第一个标记行之前是推理（丢弃），之后是正文（其余标记行一并删掉）；
 *     正文整体被一对同种引号包住时脱一层；行内 / 引号内的 `Final:` 不算数；
 *  3) 剥不出正文（只有推理或只有标记行）=> 走「思考泄漏」兜底：改写失败 / 改写关闭 => 不发，
 *     绝不把带推理的原文再发出去。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('english-reasoning-leak-');
const bh = await import('../lib/behavior.js');
const { ChatGateway } = await import('../lib/gateway.js');

const REASONING = ['The user asks about the deadline again. Let me think.', 'They mentioned it on Monday, I said Thursday without checking.', 'Keep it short.'].join('\n');
const LEAK = `${REASONING}\n\nFinal:\n"周四之前可以交，放心"`;

const REAL_CFG = { outFilter: { enabled: true, rewrite: true, split: true, softPunct: true, maxChars: 300, completeQq: false } };
const row = { channel_id: 'group:100023', title: '测试群' };

// 真实 ChatGateway 原型上的方法；只挂 maybeRewriteOut / cleanOut 真正读到的字段。
const mkGw = ({ rewriteLlm, outFilter = {} } = {}) => {
	const gw = Object.create(ChatGateway.prototype);
	gw.getConfig = () => ({ behavior: { ...REAL_CFG, outFilter: { ...REAL_CFG.outFilter, ...outFilter } } });
	gw.random = () => 0.99;
	gw.decisions = [];
	gw.note = (kind, payload) => gw.decisions.push({ kind, ...payload });
	gw.soul = { personaName: () => '小鱼', personaAnchor: () => '' };
	gw.rewriteLlm = rewriteLlm;
	return gw;
};
const runOut = async (gw, text) => {
	const rw = await gw.maybeRewriteOut(text, row);
	return { rw, out: gw.cleanOut(rw.text, row) };
};

test('extractFinalAnswer：独立 Final: 标记 → 推理丢弃、正文提取、整体引号脱一层', () => {
	const r = bh.extractFinalAnswer(LEAK);
	assert.equal(r.matched, true);
	assert.equal(r.body, '周四之前可以交，放心');
	assert.ok(r.reasoning.includes('The user asks'));
});

test('extractFinalAnswer：中文冒号 / 粗体 **Final:** 也认，连续多个标记行全删', () => {
	assert.equal(bh.extractFinalAnswer('推理\nFinal：\n正文').body, '正文');
	assert.equal(bh.extractFinalAnswer('推理\n**Final:**\n正文').body, '正文');
	assert.equal(bh.extractFinalAnswer('推理\nFinal:\n正文\nFinal:\n又一个标记行').body, '正文\n又一个标记行');
});

test('extractFinalAnswer：行内 / 引号内 Final: 不算标记', () => {
	for (const s of ['他说"Final: 好的"，我没接话', 'I wrote Final: yesterday, no big deal', 'Note: Final: 只是顺带一提', '我的 Final: 见附件']) {
		assert.equal(bh.extractFinalAnswer(s).matched, false, s);
	}
});

test('extractFinalAnswer：标记前没有推理（正文直接以标记开头）也剥标记行', () => {
	const r = bh.extractFinalAnswer('Final:\n好的');
	assert.equal(r.matched, true);
	assert.equal(r.body, '好的');
	assert.equal(r.reasoning, '');
});

test('extractFinalAnswer：只有标记行、没有正文 ⇒ matched 但 body 为空', () => {
	const r = bh.extractFinalAnswer('reasoning only\nFinal:');
	assert.equal(r.matched, true);
	assert.equal(r.body, '');
	assert.ok(r.reasoning.includes('reasoning only'));
});

test('extractFinalAnswer：正文整体被各种引号包住时只脱一层', () => {
	assert.equal(bh.extractFinalAnswer('r\nFinal:\n“周四见”').body, '周四见');
	assert.equal(bh.extractFinalAnswer('r\nFinal:\n「周四见」').body, '周四见');
	assert.equal(bh.extractFinalAnswer("r\nFinal:\n'周四见'").body, '周四见');
});

test('stripModelTags：成对 analysis / thought 块剥掉，正文保留', () => {
	assert.equal(bh.stripModelTags('前文<analysis>secret reasoning</analysis>后文').text, '前文后文');
	assert.equal(bh.stripModelTags('<thought>step 1\nstep 2</thought>正文').text, '正文');
	assert.equal(bh.stripModelTags('<ANALYSIS>x</ANALYSIS>正文').text, '正文');
});

test('stripModelTags：未闭合 analysis 只删标签本身，不吞正文', () => {
	assert.equal(bh.stripModelTags('正文<analysis>推理残段').text, '正文推理残段');
	assert.equal(bh.stripModelTags('正文<thought>残段').text, '正文残段');
});

test('stripModelTags：普通英文 analysis 字样不动', () => {
	const s = 'The analysis phase is done, analysis paralysis avoided.';
	const r = bh.stripModelTags(s);
	assert.equal(r.text, s);
	assert.equal(r.changed, false);
});

test('接线：推理 + Final: + 引号正文 ⇒ 最终只发正文，无推理无 Final 残留', async () => {
	const gw = mkGw({ rewriteLlm: async () => { throw new Error('不该走到改写'); } });
	const { out } = await runOut(gw, LEAK);
	const paragraphs = out.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
	assert.equal(paragraphs.length, 1);
	assert.equal(paragraphs[0], '周四之前可以交，放心');
	assert.ok(!out.includes('The user'), '不得带推理');
	assert.ok(!/Final\s*[:：]/i.test(out), '不得带 Final: 残留');
});

test('接线：脱敏留痕 —— 命中的 filtered 记录不含正文原文', async () => {
	const gw = mkGw({ rewriteLlm: null });
	await runOut(gw, LEAK);
	const notes = gw.decisions.filter((d) => d.kind === 'filtered' && /Final: 标记/.test(d.reason));
	assert.ok(notes.length >= 1, '必须留一条 Final: 标记的剥除记录');
	for (const n of notes) {
		assert.equal(n.text, '', '留痕不落原始正文');
		assert.ok(!n.reason.includes('The user'), 'reason 里也不带原文');
	}
});

test('接线：改写开关关闭时照样剥（确定性提取不依赖改写）', async () => {
	const gw = mkGw({ rewriteLlm: async () => { throw new Error('rewrite off'); }, outFilter: { rewrite: false } });
	const { out } = await runOut(gw, LEAK);
	assert.equal(out.trim(), '周四之前可以交，放心');
});

test('接线：只有推理和 Final: 没有正文 + 改写可用 → 走提炼，发提炼结果', async () => {
	let calls = 0;
	const gw = mkGw({ rewriteLlm: async () => { calls += 1; return '我晚点回你'; } });
	const { out } = await runOut(gw, 'they keep pushing. I should say something brief\nFinal:');
	assert.equal(calls, 1, '应走一次改写');
	assert.equal(out.trim(), '我晚点回你');
});

test('接线：只有推理和 Final: 没有正文 + 改写返回空 → 不发', async () => {
	const gw = mkGw({ rewriteLlm: async () => '   ' });
	const { out } = await runOut(gw, 'they keep pushing. I should say something brief\nFinal:');
	assert.equal(out, '');
});

test('接线：只有推理和 Final: 没有正文 + 改写抛错 → 不发', async () => {
	const gw = mkGw({ rewriteLlm: async () => { throw new Error('boom'); } });
	const { out } = await runOut(gw, 'they keep pushing. I should say something brief\nFinal:');
	assert.equal(out, '');
});

test('接线：只有推理和 Final: 没有正文 + 改写关闭 → 不发', async () => {
	const gw = mkGw({ rewriteLlm: null, outFilter: { rewrite: false } });
	const { out } = await runOut(gw, 'they keep pushing. I should say something brief\nFinal:');
	assert.equal(out, '');
});

test('接线：行内 / 引号内 Final: 与正常英文闲聊不被误伤', async () => {
	const gw = mkGw({ rewriteLlm: async () => { throw new Error('不该触发改写'); } });
	for (const s of [
		'I need to analyze this report before tomorrow, leave it with me.',
		'他说"Final: 好的"，我就没理他',
		'I wrote Final: yesterday, it was fine',
		'Note: 明天上午开会',
	]) {
		const { out } = await runOut(gw, s);
		assert.ok(out.trim().length > 0, s);
		assert.ok(out.includes('Final') || s.includes('Final') === false, s);
	}
});

test('接线：成对 analysis 块经出口剥掉，正文保留', async () => {
	const gw = mkGw({ rewriteLlm: async () => { throw new Error('不该触发改写'); } });
	const { out } = await runOut(gw, '周四交<analysis>internal reasoning that must not ship</analysis>，别催我');
	assert.ok(!out.includes('internal reasoning'), out);
	assert.ok(out.includes('周四交'), out);
});

test('接线：正常多段正文仍按原契约拆条', async () => {
	const gw = mkGw({ rewriteLlm: async () => { throw new Error('不该触发改写'); } });
	const { out } = await runOut(gw, '第一段短消息\n\n第二段短消息\n\n第三段短消息');
	const paragraphs = out.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
	assert.equal(paragraphs.length, 3);
});

test('接线：正文里的整段复读仍然被去重（既有契约不变）', async () => {
	const dup = '周四之前可以交，明天上午把文件发你确认一下';
	const gw = mkGw({ rewriteLlm: async () => { throw new Error('不该触发改写'); } });
	const { out } = await runOut(gw, `reasoning goes here\n\nFinal:\n${dup}\n\n${dup}`);
	const paragraphs = out.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
	assert.equal(paragraphs.length, 1);
	assert.equal(paragraphs[0], dup);
});

test('cleanOut 兜底：不经 maybeRewriteOut 直接调也能剥推理前言', () => {
	const gw = mkGw({});
	const out = gw.cleanOut(LEAK, row);
	assert.equal(out.trim(), '周四之前可以交，放心');
});

test('cleanOut 兜底：只有推理和 Final: 没有正文 ⇒ 返回空，不回吐原文', () => {
	const gw = mkGw({});
	const out = gw.cleanOut('reasoning only\nFinal:', row);
	assert.equal(out, '');
});
