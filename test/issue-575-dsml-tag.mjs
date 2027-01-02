// #575：模型偶发把全角竖线 DSML 协议标记漏进正文
// （</｜｜DSML｜｜ parameter> 等）。stripModelTags 必须剥掉它们；
// 成对 DSML 块要整块删，不能把内部参数文本发到 QQ。
// sendReply 在剥标签之后再认 [不回]，否则标签或沉默标记会外发。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('issue-575-');
const { stripModelTags } = await import('../lib/behavior.js');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');

const DSML_LEAK = '</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
const DSML_RE = /[|｜]{1,4}DSML[|｜]{1,4}/i;

// ── stripModelTags：#575 生产泄漏与成对块 ──
{
	assert.deepEqual(stripModelTags(DSML_LEAK), { text: '', changed: true }, '三行全角 DSML 闭合标记应剥成空串');
	assert.deepEqual(stripModelTags('哈哈</｜｜DSML｜｜ parameter>好呀'), { text: '哈哈好呀', changed: true });
	assert.deepEqual(stripModelTags('A<｜｜DSML｜｜ invoke name=x>B'), { text: 'AB', changed: true }, '未闭合开标签只剥标签本身，正文 AB 留着');
	assert.deepEqual(stripModelTags('<|im_start|>hello<|im_end|>'), { text: 'hello', changed: true });
	assert.deepEqual(stripModelTags('<｜begin▁of▁sentence｜>你好<｜end▁of▁sentence｜>'), { text: '你好', changed: true });
	assert.deepEqual(
		stripModelTags('<｜DSML｜function_calls>\n<｜DSML｜invoke name="recall">\n<｜DSML｜parameter name="q">内部参数</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>正文'),
		{ text: '正文', changed: true },
		'成对 DSML 块整块删，内部参数文本不能漏出'
	);
	assert.deepEqual(
		stripModelTags('前<｜DSML｜parameter name="a">x</｜DSML｜parameter>中<｜DSML｜parameter name="b">y</｜DSML｜parameter>后'),
		{ text: '前中后', changed: true }
	);
	assert.deepEqual(stripModelTags('A</br>B'), { text: 'A\nB', changed: true }, '#570：</br> 仍换成换行');
	console.log('ok stripModelTags：#575 DSML / 特殊符 / #570 不回退');
}

// ── stripModelTags：不能误伤普通文本 ──
{
	for (const s of ['<b>普通 HTML 不删</b>', 'x < |y| > z', 'a<|b>', '1<2 >0']) {
		const r = stripModelTags(s);
		assert.equal(r.text, s, `非 DSML / 特殊符不该被改：${JSON.stringify(s)}`);
		assert.equal(r.changed, false, `非 DSML / 特殊符 changed=false：${JSON.stringify(s)}`);
	}
	console.log('ok stripModelTags：普通 HTML / 竖线文本不误伤');
}

const mkCleanGw = (enabled) => {
	const gw = Object.create(ChatGateway.prototype);
	gw.getConfig = () => ({ behavior: { outFilter: { enabled, maxChars: 300, split: true, extra: [], completeQq: false, rewrite: false, softPunct: false } } });
	gw.random = () => 0.99;
	gw.decisions = [];
	gw.note = (kind, payload) => gw.decisions.push({ kind, ...payload });
	gw.soul = { personaName: () => '小鱼' };
	gw.moodOf = () => ({ sticker: 1, voice: 1 });
	gw.heatOf = () => ({ factor: 1 });
	return gw;
};
const cleanRow = { channel_id: 'private:12345678', title: '测试私聊' };

// ── cleanOut：outFilter 开 / 关都要剥掉 DSML ──
for (const enabled of [true, false]) {
	const gw = mkCleanGw(enabled);
	const only = gw.cleanOut(DSML_LEAK, cleanRow);
	assert.equal(String(only).trim(), '', `outFilter.enabled=${enabled} 时三行 DSML 泄漏应剥成空`);
	assert.equal(DSML_RE.test(String(only)), false, `outFilter.enabled=${enabled} 时 cleanOut 不能留下 DSML`);

	const around = gw.cleanOut('哈哈</｜｜DSML｜｜ parameter>好呀', cleanRow);
	assert.equal(around, '哈哈好呀', `outFilter.enabled=${enabled} 时应留下标签前后的正文`);
	assert.equal(DSML_RE.test(around), false, `outFilter.enabled=${enabled} 时正文不能带 DSML`);
	console.log(`ok cleanOut：outFilter.enabled=${enabled}`);
}

const db = openDatabase();
const sent = [];
const cfg = { qq: { enabled: true }, masterQqUin: '12345678', behavior: { outFilter: { enabled: true, rewrite: false, split: true, softPunct: false, maxChars: 300, completeQq: false, extra: [] } } };
const gw = new ChatGateway({
	ctx: { get: () => undefined }, db, clock: { now: () => Date.now() },
	getConfig: () => cfg, log: () => {},
	channel: { connected: true, selfId: '1000', send: async (channelId, segs) => { sent.push([channelId, segs]); return `mid-${sent.length}`; }, isFriend: () => true },
	soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => ({ memories: [], at: 0, unknown: false }), journalOut: () => {} }
});
gw.sleep = async () => {};
gw.random = () => 0.99;
gw.bound.set('sess-1', { channel_id: 'private:12345678', session_id: 'sess-1', workspace_path: process.env.DSH_HOME, title: 'QQ·主人', paused: 0 });

const textOf = (segs) => segs.filter((s) => s.type === 'text').map((s) => s.data.text).join('');
const turn = (st) => ({ images: [], fromUs: true, messageIds: [], replyTo: null, channelId: 'private:12345678', ...st });

async function expectSilent(text, label) {
	sent.length = 0;
	gw.decisions = [];
	await gw.sendReply('sess-1', turn({ text }));
	assert.equal(sent.length, 0, `${label} 不能发到 QQ`);
	assert.ok(gw.decisions.some((d) => d.kind === 'silent'), `${label} 必须记 silent 决策`);
}

{
	sent.length = 0;
	gw.decisions = [];
	await gw.sendReply('sess-1', turn({ text: DSML_LEAK }));
	assert.equal(sent.length, 0, '只有三行 DSML 泄漏时不能发到 QQ');
	console.log('ok sendReply：三行 DSML 泄漏不外发');
}

await expectSilent('</｜｜DSML｜｜ parameter>\n\n[不回]', '"</｜｜DSML｜｜ parameter>\\n\\n[不回]"');
console.log('ok sendReply：DSML 后面的沉默标记不外发，并记 silent');

{
	sent.length = 0;
	await gw.sendReply('sess-1', turn({ text: '哈哈</｜｜DSML｜｜ parameter>好呀' }));
	assert.equal(sent.length, 1, '剥掉 DSML 后应只发一条正文');
	assert.equal(textOf(sent[0][1]), '哈哈好呀');
	assert.equal(DSML_RE.test(textOf(sent[0][1])), false, '发出去的正文不能带 DSML');
	console.log('ok sendReply：DSML 剥掉后只发 哈哈好呀');
}

console.log('\nissue-575-dsml-tag ok');
