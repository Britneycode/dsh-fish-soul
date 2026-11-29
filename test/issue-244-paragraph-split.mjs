// #244：QQ 聊天「分段不拆分」，特别是最后一句。
//
// 报告者（cphxj123，v0.19.11）的截图：前三条都正常分条，最后一条把
// 「再加浅蓝贝壳连衣裙、蓝彩星芒纱裙，还有一件薄荷蓝泳衣，也有点味」
// 和「都塞进脏衣篓了，能洗吗？」挤在同一段里发出去。
//
// 根因（两处叠加）：
//   ① 发送端只按**空行**（\n\n）拆条（gateway.js 的 paragraphs = 净文字.split(/\n{2,}/)），
//      而模型这一段里用的是**单换行** ⇒ 整段一条发出去；
//   ② splitLongParagraphs 的长度兜底判据是 `!t.includes(' ')` —— **中文没有空格**，
//      整条兜底对中文完全失效；`t.includes('\n')` 还会让单换行段跳过。
//
// 修法：单换行先归一成空行；有空格按空格拆，没空格（纯中文）按句末标点拆，
//   一句都超长就按字数硬切；[语音] 段不动。
import assert from 'node:assert/strict';
import { splitLongParagraphs } from '../lib/behavior.js';

// ① 报告者截图里的原句：单换行 + 中文 ⇒ 必须变成空行分段
{
	const t = '再加浅蓝贝壳连衣裙、蓝彩星芒纱裙，还有一件薄荷蓝泳衣，也有点味\n都塞进脏衣篓了，能洗吗？';
	const r = splitLongParagraphs(t);
	assert.equal(r.changed, true, '单换行的中文段要处理（否则发送端不拆条）');
	assert.ok(r.text.includes('\n\n'), '输出必须用空行分段，发送端才认');
	assert.equal(r.text.split(/\n{2,}/).length, 2, '拆成两条');
	assert.ok(r.text.startsWith('再加浅蓝贝壳连衣裙'), '顺序不变');
	console.log('ok 1 单换行中文段：归一成空行分段');
}

// ② 纯中文超长（没空格、没标点）⇒ 按字数硬切，不能整段发
{
	const t = '这是一段很长的中文内容没有任何空格所以按空格拆不动只能整段发出去看起来像一堵墙必须硬切才行这是第二段延续内容继续写下去让总长度超过六十个字符才触发兜底逻辑';
	const r = splitLongParagraphs(t);
	assert.equal(r.changed, true, '纯中文超长必须被拆（旧实现因为「没空格」直接跳过）');
	const segs = r.text.split(/\n{2,}/);
	assert.ok(segs.length >= 2, `至少拆成两段，实际 ${segs.length}`);
	assert.ok(segs.every((s) => [...s].length <= 60), '每段都不超过 maxLen');
	assert.equal(segs.join(''), t, '内容不丢字（硬切只是加分隔）');
	console.log(`ok 2 纯中文超长：硬切成 ${segs.length} 段`);
}

// ③ 中文带句末标点 ⇒ 优先在句子边界拆，不在词中间切
{
	const t = '第一句话就说完了今天天气不错。第二句话也讲完了我们去了公园。第三句还是挺长的需要拆开才好看一些不然一堵墙。第四句收尾结束今天的记录。';
	const r = splitLongParagraphs(t);
	assert.equal(r.changed, true, '超长中文带标点要拆');
	const segs = r.text.split(/\n{2,}/);
	assert.ok(segs.length >= 2);
	for (const s of segs.slice(0, -1)) assert.ok(s.endsWith('。'), `非末段应在句号后断开，实际结尾：${s.slice(-3)}`);
	console.log(`ok 3 中文带句号：在句子边界拆成 ${segs.length} 段`);
}

// ④ 已经用空行分好的 → 一个字都不动（老行为不能破）
{
	const ok = '第一段内容\n\n第二段内容';
	const r = splitLongParagraphs(ok);
	assert.equal(r.changed, false);
	assert.equal(r.text, ok);
	console.log('ok 4 本来就分好的：不动');
}

// ⑤ 短句不动（别为了拆而拆）
{
	for (const t of ['嗯。', '好的', '行吧行吧', '今天有点累']) {
		const r = splitLongParagraphs(t);
		assert.equal(r.changed, false, `短句不该被拆：${t}`);
	}
	console.log('ok 5 短句不动');
}

// ⑥ [语音] 段有自己的分段语义 → 不拆
{
	const t = '[语音] 这一段不该被拆因为在语音里有自己的分段语义不用管长度限制应该原样保留下来继续写长一点超过六十个字符也不要动它';
	const r = splitLongParagraphs(t);
	assert.equal(r.changed, false, '[语音] 段不参与长度拆分');
	console.log('ok 6 [语音] 段不拆');
}

// ⑦ 英文/中英混排仍然按空格拆（老路径不能破）
{
	const t = 'this is a fairly long english paragraph that should still be split by words because it exceeds the limit';
	const r = splitLongParagraphs(t);
	assert.equal(r.changed, true, '英文超长按空格拆');
	assert.ok(r.text.split(/\n{2,}/).length >= 2);
	console.log('ok 7 英文按空格拆（老路径不变）');
}

// ⑧ 审查 M2：句子多到超过 maxParts 时，不能靠「合并」凑段数造巨块
//    审查实测旧版：20 句 → [56,56,179]，40 句 → [56,56,479]，maxLen=60 的承诺落空
{
	const many = Array.from({ length: 20 }, (_, i) => `第${i + 1}句话讲完了`).join('。') + '。';
	const r = splitLongParagraphs(many);
	const segs = r.text.split(/\n\n/);
	assert.ok(segs.every((s) => [...s].length <= 60), `每段都要 ≤60 字，实际：${segs.map((s) => [...s].length).join('/')}`);
	assert.equal(segs.join(''), many, '内容不丢');
	console.log(`ok 8 20 句超长：切成 ${segs.length} 段，最长 ${Math.max(...segs.map((s) => [...s].length))} 字（不造巨块）`);
}

// ⑧b 审查 M1：多段回复（每段略超 60）不能被拆碎 —— 段数必须守恒
{
	const mk = (n) => '字'.repeat(n);
	const input = [mk(67), mk(62), mk(51), mk(46)].join('\n\n');
	const segs = splitLongParagraphs(input).text.split(/\n\n/);
	assert.equal(segs.length, 4, `多段回复段数要守恒（拆碎会撞 MAX_PARAGRAPHS=5 把两段无关的话焊一起），实际 ${segs.length} 段`);
	console.log('ok 8b 多段回复（67/62/51/46）：段数守恒');
}

// ⑨ 审查 M3：硬切不能把 [表情码] / ![图](url) 拦腰截断
{
	const t = '这'.repeat(58) + '[比心]' + '那'.repeat(30);
	const r = splitLongParagraphs(t);
	assert.ok(r.text.includes('[比心]'), '表情码要完整保留（切断了下游匹配不上，用户会看到方括号）');
	assert.equal(r.text.split(/\n\n/).join(''), t, '内容不丢');
	const withImg = '前'.repeat(50) + '![图](https://example.com/a.png)' + '后'.repeat(40);
	const r2 = splitLongParagraphs(withImg);
	assert.ok(r2.text.includes('![图](https://example.com/a.png)'), 'Markdown 图片不能切断');
	console.log('ok 9 硬切避开表情码与图片链接');
}

// ⑩ 审查：CRLF 不该多切出空段
{
	const crlf = '第一段内容\r\n\r\n第二段内容';
	const r = splitLongParagraphs(crlf);
	assert.equal(r.changed, false, '正常的 CRLF 两段不该被当成需要处理');
	assert.equal(r.text, crlf, '原样返回');
	console.log('ok 10 CRLF 不多切空段');
}

// ⑪ 审查：多段 [语音] 不能被单换行归一拆成「语音 + 文字」
{
	const multiVoice = '[语音] 第一句要说的话，这后面还有第二行\n第二行也该念出来，别变成打字';
	const r = splitLongParagraphs(multiVoice);
	assert.equal(r.changed, false, '[语音] 段豁免单换行归一（否则后半句突然变打字）');
	console.log('ok 11 多行 [语音] 段不归一');
}

console.log('\nissue-244-paragraph-split ok');