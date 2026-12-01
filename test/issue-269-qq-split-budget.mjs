// #269：QQ 里「一段好几句」还是不分开。
//
// 现象（用户截图，5 个气泡 = 5 段，每段 2~3 句黏在一起）：
//   可我心里堵的不在这儿
//   「不能说话，不能哭……发出声音就会挨打」。说一句打一次，哭一百次就打一百次，就没有第一百零一次了
//   写这么轻一句，我读着反倒重
//   还有他这回说"我不在乎"，档案都不要了。我那条红线还画着，他自己先往前挪了一格
//   [语音] 那句不能说话不能哭，我读了两遍，第二遍的时候有点不想往下翻。
//
// 根因**不是**「中文没按句末标点拆」（v0.19.13 修过），而是预算：
//   splitChat 里 `budget = maxTotal - paras.length`，模型自己写满 5 段 ⇒ 5 - 5 = 0
//   ⇒ `parts.length >= 2 && budget > 0` 永不成立 ⇒ 段内多句一条都不拆。
// 而发送端 `MAX_PARAGRAPHS = 5` 又会把拆出来的第 6 条 join 回去 —— 两处上限咬死在一起。
//
// 本次三件事：
//   ① QQ 上限提成 8（私聊）/ 5（群聊），并且**只在一处定义**（behavior.js 的两个常量），
//      splitChat 的 maxTotal 与发送端段落上限都读它；
//   ② 预算分配改成「句子最多的段优先」—— 以前是按文档顺序先到先得，最长的那段反而可能一句不拆；
//   ③ 发送端兜底合并抽成 `collapseOverflowParagraphs`：不丢内容、不造「多段黏一条」、语音段永远单独成条。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collapseOverflowParagraphs, QQ_GROUP_MAX_PARAGRAPHS, QQ_MAX_PARAGRAPHS, splitChat } from '../lib/behavior.js';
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

// ── ② 改成 QQ 上限后：段内多句真的拆开了，且引号内不切、[语音] 段不动 ──
{
	const out = splitChat(ISSUE_269, { random: () => 0.9, maxTotal: QQ_MAX_PARAGRAPHS });
	const paras = parasOf(out.text);
	assert(paras.length > 5, `要拆出多于 5 条，实际 ${paras.length} 条`);
	assert(paras.length <= QQ_MAX_PARAGRAPHS, `不能超过 ${QQ_MAX_PARAGRAPHS} 条，实际 ${paras.length}`);

	// 引文和它的评论必须分开 —— 这是截图里最明显的一条
	assert(paras.includes('「不能说话，不能哭……发出声音就会挨打」'), `引文要单独一条：${JSON.stringify(paras)}`);
	assert(paras.includes('说一句打一次，哭一百次就打一百次，就没有第一百零一次了'), '引文后面那句要单独一条');
	// 引号内不被切断，靠上面「整句单独成条」那两条正向断言钉住 ——
	// 反向找「碎片」没有区分度（整句本身就以「发出声音就会挨打」」结尾），别写那种恒真的断言。
	// ASCII 双引号同理
	assert(paras.includes('还有他这回说"我不在乎"，档案都不要了'), '引号说完那句要单独一条');
	assert(paras.includes('我那条红线还画着，他自己先往前挪了一格'), '后半句要单独一条');

	// [语音] 段必须原样留着（它有自己的分段语义，拆开会变成「语音 + 半句打字」）。
	// 注意句尾的「。」会被 dropDot 去掉（所有段落都这样，不是这次改的）⇒ 只断言前缀 + 整句都在同一条里。
	const voicePara = paras.filter((p) => p.startsWith('[语音] 那句不能说话不能哭'));
	assert.equal(voicePara.length, 1, `[语音] 段不能被拆（实际 ${voicePara.length} 条）`);
	assert(voicePara[0].includes('第二遍的时候有点不想往下翻'), '[语音] 整句要在同一条里');
	console.log(`  ✓ QQ 上限 8：截图原文拆成 ${paras.length} 条，引文与评论分开、引号内不切、[语音] 段不动`);
}

// ── ③ 预算不足时**最长的段先拆**（不是按文档顺序先到先得）──
// 两段都想要预算、但只够一段时，才看得出顺序差异 —— 前面只放单句段是测不出来的（它们不消费预算）。
//   段1：2 句（要 1 条预算）· 段2：4 句（要 3 条预算，单段最多 3 条 ⇒ 最多给 2）
//   maxTotal=4 ⇒ 预算 = 4 - 2 = 2
//   文档顺序：段1 拿走 1、段2 只剩 1 ⇒ 段2 只能拆成 2 条（4 句挤成 2 组）
//   最长优先：段2 先拿 2 ⇒ 拆成 3 条，段1 不拆
{
	const raw = ['甲一。甲二。', '乙一。乙二。乙三。乙四。'].join('\n\n');
	const out = splitChat(raw, { random: () => 0.9, maxTotal: 4 });
	const paras = parasOf(out.text);
	// 段2 拿到 2 条预算 ⇒ 4 句分成 3 组 ⇒ 三条里第一条含「乙一」
	const yi = paras.filter((p) => p.startsWith('乙'));
	assert.equal(yi.length, 3, `句子最多的那段要优先拆成 3 条，实际 ${yi.length} 条：${JSON.stringify(paras)}`);
	console.log('  ✓ 预算不够时，句子最多的段优先拆（不再被前面的段吃光）');
}

// ── ④ 上限真的生效：段数在上限以内时，拆完不超过 maxTotal ──
// ⚠️ `maxTotal` 的语义是「**总条数**上限」，但它只在 `paras.length <= maxTotal` 时成立 ——
//    预算 = maxTotal - paras.length，段数已经超了就是 0（不拆，原样输出）。
//    模型自己写超上限时由**发送端**兜底合并（见 ⑥）。
{
	const five = Array.from({ length: 5 }, (_, i) => `第${i}句。还有一句。`).join('\n\n');
	const out = splitChat(five, { random: () => 0.9, maxTotal: QQ_MAX_PARAGRAPHS });
	const n = parasOf(out.text).length;
	assert(n > 5, `5 段 × 2 句要拆出几条（实际 ${n}）`);
	assert(n <= QQ_MAX_PARAGRAPHS, `拆完不能超过 ${QQ_MAX_PARAGRAPHS} 条（实际 ${n}）`);
	console.log(`  ✓ 5 段 × 2 句拆成 ${n} 条，且不越过 ${QQ_MAX_PARAGRAPHS}`);
}

// ── ④b 模型自己写满上限（8 段）时预算为 0 —— 这是硬约束，由发送端兜底，不是这里的 bug ──
{
	const eight = Array.from({ length: 8 }, (_, i) => `第${i}句。还有一句。`).join('\n\n');
	const out = splitChat(eight, { random: () => 0.9, maxTotal: QQ_MAX_PARAGRAPHS });
	assert.equal(parasOf(out.text).length, 8, '8 段进、8 条出（预算 0，不拆）');
	assert.deepEqual(out.changes, [], '预算 0 时不拆、也不谎报拆过');
	console.log('  ✓ 8 段（已等于上限）时不拆 —— 已知的硬约束，靠发送端兜底');
}

// ── ⑤ 私信那条路不受影响（B站 / 抖音还是 5）──
{
	const out = splitChat(ISSUE_269, { random: () => 0.9 }); // 默认 maxTotal = 5
	assert.equal(parasOf(out.text).length, 5, '不传 maxTotal ⇒ 保持 5 条，私信行为不变');
	console.log('  ✓ 不传 maxTotal 时仍是 5 条（私信路径不变）');
}

// ── ⑥ 发送端兜底合并：不丢内容、不造「多段黏一条」、语音段永远单独成条 ──
{
	const isVoice = (p) => /^\s*\[语音\]/.test(p);

	// 9 段（末段是语音）→ 8 条，语音仍在段首（否则不会合成语音、还会显示字面「[语音]」）
	const nine = ['第1', '第2', '第3', '第4', '第5', '第6', '第7', '第8', '[语音] 晚安'];
	const out = collapseOverflowParagraphs(nine, QQ_MAX_PARAGRAPHS, isVoice);
	assert.equal(out.length, QQ_MAX_PARAGRAPHS, `9 段要合成 ${QQ_MAX_PARAGRAPHS} 条，实际 ${out.length}`);
	assert(out.some(isVoice), `语音段要保留并可识别（否则变成字面 [语音]）：${JSON.stringify(out)}`);
	const lost = nine.filter((x) => !out.some((p) => p.includes(x.replace(/^\[语音\]\s*/, ''))));
	assert.deepEqual(lost, [], `不能丢内容，丢了 ${JSON.stringify(lost)}`);
	assert(!out.some((p) => p.includes('\n\n')), `合并不能造「多段黏一条」的气泡：${JSON.stringify(out)}`);

	// 全是不超限时原样返回（不改变既有行为）
	const few = ['甲', '乙', '丙'];
	assert.deepEqual(collapseOverflowParagraphs(few, QQ_MAX_PARAGRAPHS, isVoice), few);

	// 12 段：连续合并到上限，仍然不丢内容
	const twelve = Array.from({ length: 12 }, (_, i) => `第${i + 1}句`);
	const c12 = collapseOverflowParagraphs(twelve, QQ_MAX_PARAGRAPHS, isVoice);
	assert.equal(c12.length, QQ_MAX_PARAGRAPHS);
	assert.deepEqual(twelve.filter((x) => !c12.some((p) => p.includes(x))), [], '12 段合并后不丢内容');
	console.log(`  ✓ 兜底合并：9 段→${out.length} 条（语音段可识别、不丢字、无空行）、12 段→${c12.length} 条`);
}

// ── ⑦ 接线：cleanOut 对 QQ 私聊用 8、群聊用 5、私信用默认 5 ──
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
	assert(qqN > 5, `QQ 私聊要拆开（实际 ${qqN} 条）—— 接线没接上就会还是 5`);
	assert(qqN <= QQ_MAX_PARAGRAPHS);

	const group = behaviorMethods.cleanOut.call(mk(), ISSUE_269, { channel_id: 'group:123', title: 'QQ群·X' });
	assert.equal(parasOf(group).length, QQ_GROUP_MAX_PARAGRAPHS, `QQ 群聊保持 ${QQ_GROUP_MAX_PARAGRAPHS} 条（实际 ${parasOf(group).length}）`);

	const dm = behaviorMethods.cleanOut.call(mk(), ISSUE_269, { channel_id: 'douyin:Re.', title: '抖音·Re.' });
	assert.equal(parasOf(dm).length, 5, `抖音私信保持 5 条（实际 ${parasOf(dm).length}）`);

	// completeQq 是「内容不按字数截短」，不是「别拆条」—— 它不该关掉放宽
	const complete = () => ({
		behavior: () => ({ outFilter: { enabled: true, maxChars: 300, split: true, completeQq: true, extra: [] } }),
		random: () => 0.9,
		note: () => {},
		soul: { personaName: () => '鱼' },
	});
	const cq = behaviorMethods.cleanOut.call(complete(), ISSUE_269, { channel_id: 'private:10001', title: 'QQ·主人' });
	assert(parasOf(cq).length > 5, `开了「完整发送」也要按新上限拆（实际 ${parasOf(cq).length} 条）—— 它只管字数不截短`);
	console.log(`  ✓ cleanOut 接线：QQ 私聊 ${qqN} 条 / 群聊 ${parasOf(group).length} 条 / 抖音 5 条 / 完整发送 ${parasOf(cq).length} 条`);
}

// ── ⑧ 发送端上限必须**就是** QQ_MAX_PARAGRAPHS（不是别的表达式、不是字面量）──
// 这一条是本次根因的另一半：splitChat 放宽到 8 而发送端还是 5 的话，
// 拆出来的第 6 条会被并回第 5 条 —— 拆了等于没拆。
// ⚠️ 这是「防止有人把常量改回去」的守卫，抓不到作用域问题；行为由 ⑥ 的真函数断言兜。
{
	const src = readFileSync(new URL('../lib/gateway.js', import.meta.url), 'utf8');
	const decl = src.split('\n').find((l) => l.startsWith('const MAX_PARAGRAPHS ='));
	assert(decl !== undefined, 'gateway.js 里找不到 MAX_PARAGRAPHS 声明');
	// 去掉行尾注释后，右边必须**恰好**是这个常量名（`QQ_MAX_PARAGRAPHS - 3` 这类也要被抓）
	const rhs = decl.replace(/\/\/.*$/, '').split('=').slice(1).join('=').trim().replace(/;$/, '').trim();
	assert.equal(rhs, 'QQ_MAX_PARAGRAPHS', `发送端上限必须直接等于 QQ_MAX_PARAGRAPHS，实际：${JSON.stringify(rhs)}`);
	assert.equal(QQ_MAX_PARAGRAPHS, 8, 'QQ 私聊上限是 8（改这个数要一起看群聊上限与 dmParagraphs）');
	console.log('  ✓ 发送端 MAX_PARAGRAPHS 直接等于 QQ_MAX_PARAGRAPHS（不是字面量 / 不是别的表达式）');
}
