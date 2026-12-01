// #269 收尾：[语音] 标记写在**同一行中间**时，语音永远转不出来。
//
// 用户原话（2026-12-01，QQ 私聊）：「主要是不拆也可以接受，但不拆会导致语音没办法转化，
// 保证语音前面切一段就好了」。
//
// 根因：`normalizeVoiceParagraphs` 只处理「行首是 [语音]」的形状（#210）。
// 模型另一种常见写法是把它粘在正文后面同一行：
//   写这么轻一句，我读着反倒重 [语音] 那句不能说话不能哭，我读了两遍。
// 这时行首不是标记 ⇒ 下游按空行拆段、`VOICE_RE = /^\s*\[语音\]\s*/` 判不出来
// ⇒ 整段当普通文字发出去，标记还留在气泡里（用户截图就是这个）。
//
// 修法：行内出现标记就在标记前切一刀，切成「前面的正文」+「标记段」。
// 行首标记（含缩进）保持原样，多行语音段也不动 —— 它们本来就有自己的分段语义。
import assert from 'node:assert/strict';
import { normalizeVoiceParagraphs } from '../lib/behavior.js';
import { behaviorMethods } from '../lib/gateway-behavior.js';

// 和 gateway.js 的 VOICE_RE 同一个形状（那边是模块私有常量，这里照抄一份）
const VOICE_RE = /^\s*\[语音\]\s*/;
const parasOf = (s) => String(s).split(/\n{2,}/).map((p) => p.trim()).filter((p) => p !== '');
const voiceCount = (s) => parasOf(s).filter((p) => VOICE_RE.test(p)).length;

// ── ① 复现并修好：三种行内写法都要切出独立的语音段 ──
// 这三种是同一个病：标记前面有正文、但中间不是空行。红验证时把切段逻辑撤掉，
// 三条会同时退回 voiceCount = 0（整段被当文字发出去）。
{
	const cases = {
		'中间一个空格': '写这么轻一句，我读着反倒重 [语音] 那句不能说话不能哭，我读了两遍。',
		'紧贴无空格': '写这么轻一句。[语音] 那句不能说话不能哭，我读了两遍。',
		'单换行粘着': '写这么轻一句，我读着反倒重\n[语音] 那句不能说话不能哭，我读了两遍。',
	};
	for (const [name, raw] of Object.entries(cases)) {
		const out = normalizeVoiceParagraphs(raw);
		assert.equal(voiceCount(out), 1, `${name}：要切出 1 个语音段（实际 ${voiceCount(out)}）\n${JSON.stringify(out)}`);
		const paras = parasOf(out);
		assert.equal(paras.length, 2, `${name}：要切成正文 + 语音两段（实际 ${paras.length}）`);
		assert(VOICE_RE.test(paras[1]), `${name}：语音段要在最后、且以标记开头`);
		assert(paras[0].includes('写这么轻一句'), `${name}：正文不能被吃掉`);
		assert(paras[1].includes('我读了两遍'), `${name}：语音的内容不能被吃掉`);
	}
	console.log('  ✓ 行内 / 无空格 / 单换行三种写法都切出独立语音段');
}

// ── ② 老行为一个字都不能变 ──
{
	// 已经是空行分隔：原样返回（连标记后的空格都不动）
	const ok = '正文\n\n[语音] 那句我读了两遍。';
	assert.equal(normalizeVoiceParagraphs(ok), ok, '已经分好段的不该再变');

	// 行首带缩进：只补前面的空行，不碰缩进（下游 VOICE_RE 用 \s，缩进得留着）
	const indent = normalizeVoiceParagraphs('正文\n  [语音] 那句');
	assert.equal(indent, '正文\n\n  [语音] 那句', `行首缩进标记只补空行，实际 ${JSON.stringify(indent)}`);

	// 多行语音段：一个字都不动（第二行是念稿的续行，切开就断了）
	const multi = '[语音] 第一句\n第二行也要念';
	assert.equal(normalizeVoiceParagraphs(multi), multi, '多行语音段不该被切');

	// 没有标记：逐字节原样（空行数量、缩进都保留）
	const plain = '普通文字\n\n  还是普通';
	assert.equal(normalizeVoiceParagraphs(plain), plain, '没有 [语音] 的文本必须一个字节都不动');

	// CRLF：含标记时归一，否则 \r 夹在中间拆不开
	assert.equal(normalizeVoiceParagraphs('正文\r\n\r\n[语音] 那句'), '正文\n\n[语音] 那句', 'CRLF 要归一成 LF');
	console.log('  ✓ 老行为不变：空行原样 / 缩进保留 / 多行语音段不切 / 无标记逐字节原样 / CRLF 归一');
}

// ── ③ 幂等：同一份文本跑两遍结果必须一样 ──
// 这个函数在 QQ 出站（cleanOut）、DSH 本地语音（saveDesktopVoice）都被调用，
// 不幂等的话第二次进来会多插空行，气泡就多一条。
{
	const once = normalizeVoiceParagraphs('正文 [语音] 那句');
	assert.equal(normalizeVoiceParagraphs(once), once, '第二次进来不能再变');
	assert.equal(parasOf(once).length, 2, '幂等后仍是 2 段');
	console.log('  ✓ 幂等：连跑两遍结果一致，不多插空行');
}

// ── ④ 接线：真正的出站口（cleanOut）要能把语音段交到发送端手上 ──
// 只测纯函数不算接线（本项目踩过多次：函数对了，调用点没传/patch 没接上，行为照样坏）。
{
	const mk = () => ({
		behavior: () => ({ outFilter: { enabled: true, maxChars: 300, split: true, completeQq: false, extra: [] } }),
		random: () => 0.9,
		note: () => {},
		soul: { personaName: () => '鱼' },
	});
	const row = { channel_id: 'private:10001', title: 'QQ·主人' };
	const raw = '写这么轻一句，我读着反倒重 [语音] 那句不能说话不能哭，我读了两遍。';
	const out = behaviorMethods.cleanOut.call(mk(), raw, row);
	const paras = parasOf(out);
	assert.equal(voiceCount(out), 1, `cleanOut 之后仍要有一个语音段（实际 ${voiceCount(out)}）\n${JSON.stringify(out)}`);
	assert.equal(paras.length, 2, `cleanOut 之后是两段（实际 ${paras.length}）：${JSON.stringify(paras)}`);
	// 发送端就是按 `\n\n` 拆段后逐段 VOICE_RE 判定 + 合成语音的
	assert(VOICE_RE.test(paras[1]), '最后一段以 [语音] 开头，发送端才会合成语音');
	console.log(`  ✓ cleanOut 接线：${JSON.stringify(paras)}`);
}

// ── ⑤ 拆分之后语音段仍带着完整内容（别把后半句吃进正文） ──
{
	const out = normalizeVoiceParagraphs('前面的话。[语音] 要念的这一整句，别丢了。');
	const [, voice] = parasOf(out);
	assert.equal(voice, '[语音] 要念的这一整句，别丢了。', '语音段要原样保留（含句末标点）');
	assert(!parasOf(out)[0].includes('要念的'), '语音的内容不能留在正文里');
	console.log('  ✓ 内容归属正确：正文与语音不串');
}
