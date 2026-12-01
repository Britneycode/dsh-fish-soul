// #269 收尾（v0.19.23）：`[语音]` 出现在正文里时**不能被当成语音段**。
//
// 背景：v0.19.22 为了修一个用户报障，给 `normalizeVoiceParagraphs` 加了「标记写在句子中间就切一刀」。
// 用户在 #269 里当场指出副作用：「在对话中提及 [语音] 也可能错误转成语音」。
// 实测确认这是回归 —— 而它换来的那个写法，在真机数据里一次都没出现过
// （chat-archive.db 1009 行 / own_message 30 行 / memory 全表，含 `[语音]` 的 0 行）。
// 用户截图里 `[语音]` 本来就在行首，只是**兜底合并**把两段黏进了一个气泡 —— 那是 #273 修的问题。
// 所以 v0.19.23 撤掉行内切分，只认行首；这个文件就是那次的守门测试。
//
// 七种写法的逐一对比（行内切分只在最后两处产生差异，两处都是误报）：
//
//   情形                               行首实现   行内切分(v0.19.22)
//   句中提及                           0 语音     1 语音  ❌
//   词在句尾                           0 语音     1 语音  ❌
//   真语音：紧跟正文单换行               1 语音     1 语音
//   真语音：已有空行                    1 语音     1 语音
//   真语音：缩进行首                    1 语音     1 语音
//   多行语音段（念稿续行）               1 语音     1 语音
//   行内紧贴（争议写法）                 0 语音     1 语音  ← 唯一收益，但真机没有这种写法
//
// 契约（四条）：
//   ① 正文里提到 [语音]（句中 / 句尾 / 方括号引用）⇒ 原样当文字，一个字节都不动
//   ② 四种「真语音」写法都要切出独立语音段（不能为了防误报把真语音也一起废掉）
//   ③ 老行为不变：空行原样 / 缩进保留 / 多行语音段不切 / 无标记逐字节原样 / CRLF 归一 / 幂等
//   ④ 真出站口 cleanOut 之后仍然是「正文 + 语音」两条
import assert from 'node:assert/strict';
import { normalizeVoiceParagraphs } from '../lib/behavior.js';
import { behaviorMethods } from '../lib/gateway-behavior.js';

// 与 gateway.js 的 VOICE_RE 同形（那边是模块私有常量）
const VOICE_RE = /^\s*\[语音\]\s*/;
const parasOf = (s) => String(s).split(/\n{2,}/).map((p) => p.trim()).filter((p) => p !== '');
const voiceCount = (s) => parasOf(s).filter((p) => VOICE_RE.test(p)).length;

// ── ① 正文提及 [语音]：一个字都不能动 ──
// 这条就是用户指出的洞。行内切分会让第二句变成「[语音] 标记，这样就会合成语音」被念出来。
{
	const mentions = {
		'句中提及': '她说可以把要说的话单独写 [语音] 标记，这样就会合成语音。我想试试。',
		'词在句尾': '她跟我说下次想听我说话，让我记得加 [语音]',
		'引号里提到': '你说「[语音]」是什么意思？',
		'在列举': '可用标记有三个：[图片]、[语音]、[表情]，别写错。',
	};
	for (const [name, raw] of Object.entries(mentions)) {
		const out = normalizeVoiceParagraphs(raw);
		assert.equal(out, raw, `${name}：含 [语音] 的普通正文必须原样返回（实际 ${JSON.stringify(out)}）`);
		assert.equal(voiceCount(out), 0, `${name}：不能切出语音段（实际 ${voiceCount(out)}）`);
	}
	console.log('  ✓ 正文提及 [语音]（句中 / 句尾 / 引号 / 列举）一律原样当文字');
}

// ── ② 四种真语音写法都要切得出来 ──
// 防误报不能顺手把真语音废掉 —— 这是撤掉行内切分的唯一风险，必须钉住。
{
	const reals = {
		'紧跟正文单换行': '写这么轻一句，我读着反倒重\n[语音] 那句不能说话不能哭。',
		'已有空行': '写这么轻一句，我读着反倒重\n\n[语音] 那句不能说话不能哭。',
		'缩进行首': '正文\n  [语音] 那句不能说话不能哭。',
		'文首就是语音': '[语音] 那句不能说话不能哭。',
	};
	for (const [name, raw] of Object.entries(reals)) {
		const paras = parasOf(normalizeVoiceParagraphs(raw));
		assert.equal(voiceCount(normalizeVoiceParagraphs(raw)), 1, `${name}：要切出 1 个语音段（实际 ${voiceCount(normalizeVoiceParagraphs(raw))}）`);
		const voice = paras.find((p) => VOICE_RE.test(p));
		assert(voice.includes('不能说话不能哭'), `${name}：语音正文不能丢（实际 ${JSON.stringify(voice)}）`);
	}
	console.log('  ✓ 四种真语音写法（单换行 / 空行 / 缩进 / 文首）都切出独立语音段');
}

// ── ③ 老行为不变 ──
{
	const ok = '正文\n\n[语音] 那句我读了两遍。';
	assert.equal(normalizeVoiceParagraphs(ok), ok, '已经分好段的不该再变');

	const indent = normalizeVoiceParagraphs('正文\n  [语音] 那句');
	assert.equal(indent, '正文\n\n  [语音] 那句', `行首缩进标记只补空行，实际 ${JSON.stringify(indent)}`);

	const multi = '[语音] 第一句\n第二行也要念';
	assert.equal(normalizeVoiceParagraphs(multi), multi, '多行语音段不该被切（第二行是念稿续行）');

	const plain = '普通文字\n\n  还是普通';
	assert.equal(normalizeVoiceParagraphs(plain), plain, '没有 [语音] 的文本必须一个字节都不动');

	assert.equal(normalizeVoiceParagraphs('正文\r\n\r\n[语音] 那句'), '正文\n\n[语音] 那句', 'CRLF 要归一成 LF');

	const once = normalizeVoiceParagraphs('正文\n[语音] 那句');
	assert.equal(normalizeVoiceParagraphs(once), once, '幂等：第二次进来不能再变（cleanOut 与 saveDesktopVoice 都会调它两遍）');
	console.log('  ✓ 老行为不变：空行原样 / 缩进保留 / 多行语音段不切 / 无标记逐字节原样 / CRLF 归一 / 幂等');
}

// ── ④ 真出站口：cleanOut 之后仍是「正文 + 语音」两条 ──
// 只测纯函数不算接线（本项目踩过多次）。
{
	const mk = () => ({
		behavior: () => ({ outFilter: { enabled: true, maxChars: 300, split: true, completeQq: false, extra: [] } }),
		random: () => 0.9,
		note: () => {},
		soul: { personaName: () => '鱼' },
	});
	const row = { channel_id: 'private:10001', title: 'QQ·主人' };

	const real = behaviorMethods.cleanOut.call(mk(), '写这么轻一句，我读着反倒重\n[语音] 那句不能说话不能哭。', row);
	const realParas = parasOf(real);
	assert.equal(voiceCount(real), 1, `cleanOut 之后要有一个语音段（实际 ${voiceCount(real)}）`);
	assert(VOICE_RE.test(realParas.at(-1)), '最后一段以 [语音] 开头，发送端才会合成语音');

	// 误报场景走同一个出站口：不能被念出来
	const mention = '她说可以把要说的话单独写 [语音] 标记，这样就会合成语音。';
	const mentionOut = behaviorMethods.cleanOut.call(mk(), mention, row);
	assert.equal(voiceCount(mentionOut), 0, `正文提及 [语音] 经 cleanOut 后不能冒出语音段：${JSON.stringify(parasOf(mentionOut))}`);
	console.log(`  ✓ cleanOut 接线：真语音 ${JSON.stringify(realParas)}；提及 [语音] 仍是 ${parasOf(mentionOut).length} 条纯文字`);
}
