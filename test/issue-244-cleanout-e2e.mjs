// #244 端到端：用真实 ChatGateway.cleanOut（模型原始回复 → 真正发到 QQ 的唯一出口）
// 跑报告者的原句，验证「用户最终看到几条」。
//
// 为什么不能只测 splitLongParagraphs：cleanOut 中间还有 deAi（去 AI 味 + maxChars 截断）
// 和 splitChat（按句拆条）。只测最后一环证明不了出口行为 —— 独立审查正是这样发现
// M1（段数膨胀撞 MAX_PARAGRAPHS）的。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('issue-244-cleanout-');
const { ChatGateway } = await import('../lib/gateway.js');

// 真实配置（从 ~/.dsh/fish-soul-config.json 读出来的那一份）
const REAL_CFG = { enabled: true, maxChars: 300, split: true, extra: [], completeQq: false };

const mkGw = (patch = {}) => {
	const gw = Object.create(ChatGateway.prototype);
	gw.getConfig = () => ({ behavior: { ...REAL_CFG, ...patch } });
	gw.random = () => 0.99;
	gw.decisions = [];
	gw.note = (kind, payload) => gw.decisions.push({ kind, ...payload });
	gw.soul = { personaName: () => '小鱼' };
	gw.moodOf = () => ({ sticker: 1, voice: 1 });
	gw.heatOf = () => ({ factor: 1 });
	return gw;
};
const row = { channel_id: 'group:1125962189', title: '测试群' };
const send = (gw, text) => gw.cleanOut(text, row);
const segsOf = (s) => s.split(/\n{2,}/).map((x) => x.trim()).filter(Boolean);

// ① 报告者截图里最后那一条：单换行 + 中文长段
{
	const raw = '再加浅蓝贝壳连衣裙、蓝彩星芒纱裙，还有一件薄荷蓝泳衣，也有点味\n都塞进脏衣篓了，能洗吗？';
	const out = send(mkGw(), raw);
	const segs = segsOf(out);
	assert.ok(segs.length >= 2, `必须拆开，实际 ${segs.length} 条`);
	assert.ok(out.includes('\n\n'), '出口必须用空行分段（发送端只认这个）');
	assert.ok(segs[0].startsWith('再加浅蓝贝壳连衣裙'), '顺序不变');
	console.log(`ok 1 报告者原句 → ${segs.length} 条（${segs.map((s) => [...s].length).join('/')} 字）`);
}

// ② 超长中文（无标点无空格）：旧版因为「没空格」整条漏过
{
	const raw = '这是一段很长的中文内容没有任何空格也没有标点所以旧版本按空格拆根本拆不动整段发出去就像一堵墙必须按字数硬切才行这是后半段继续写让总长度明显超过阈值';
	const segs = segsOf(send(mkGw(), raw));
	assert.ok(segs.length >= 2, '超长中文必须拆');
	assert.ok(segs.every((s) => [...s].length <= 60), `每段 ≤60，实际 ${segs.map((s) => [...s].length).join('/')}`);
	console.log(`ok 2 超长中文 → ${segs.length} 条，每段 ≤60 字`);
}

// ③ 回归：正常多段段数守恒
{
	const segs = segsOf(send(mkGw(), '今天去了公园。\n\n人好多啊。\n\n你呢？'));
	assert.equal(segs.length, 3, '三段还是三段');
	console.log('ok 3 正常多段：段数不变');
}

// ④ 回归：completeQq 时不按长度切
{
	const segs = segsOf(send(mkGw({ completeQq: true }), '甲'.repeat(100) + '\n\n' + '乙'.repeat(100)));
	assert.equal(segs.length, 2, 'completeQq 下不拆');
	console.log('ok 4 回归：completeQq 保持 2 条');
}

// ⑤ 回归：表情码不被切断
{
	const out = send(mkGw(), '这'.repeat(58) + '[比心]' + '那'.repeat(30));
	assert.ok(out.includes('[比心]'), '表情码完整');
	console.log('ok 5 回归：表情码完整');
}

// ⑥ 回归：短消息不被拆
{
	const out = send(mkGw(), '嗯。');
	assert.equal(out, '嗯', '短句不拆（句尾句号由既有逻辑去掉）');
	console.log('ok 6 回归：短消息原样');
}

console.log('\nissue-244-cleanout-e2e ok');