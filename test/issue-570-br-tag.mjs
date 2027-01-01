// #570：模型偶发把 HTML 换行标签（<br> / </br> / <br/>）漏进正文。
// stripModelTags 必须剥掉它们；sendReply 必须在剥标签之后再认 [不回] / [skip]，
// 否则 "</br>\n\n[不回]" 会把标签或沉默标记发到 QQ。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('issue-570-');
const { stripModelTags } = await import('../lib/behavior.js');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');

const BR_RE = /<\s*\/?\s*br\s*\/?\s*>/i;

// ── stripModelTags：#570 四条真实原文 ──
{
	const cases = [
		['</br>\n\n[不回]', '[不回]'],
		['</br>\n\n\n\n这有啥，本鲸还被说过早上活跃度低呢～', '这有啥，本鲸还被说过早上活跃度低呢～'],
		['\n</br>\n\n\n\n本鲸今天三碗，账记得清清楚楚～', '本鲸今天三碗，账记得清清楚楚～'],
		['\n\n</br>收到，本鲸这就去查～', '收到，本鲸这就去查～']
	];
	for (const [raw, want] of cases) {
		const r = stripModelTags(raw);
		assert.equal(r.text, want, `真实原文应剥掉 </br>：${JSON.stringify(raw)}`);
		assert.equal(r.changed, true, `剥到 <br> 家族时 changed=true：${JSON.stringify(raw)}`);
		assert.equal(BR_RE.test(r.text), false, '剥完正文里不能再留 br 标签');
	}
	console.log('ok stripModelTags：#570 四条真实原文');
}

// ── stripModelTags：<br> 家族各种写法 ──
{
	for (const tag of ['<br>', '<br/>', '<br />', '</br>', '<BR>', '< / br >']) {
		const r = stripModelTags(`前句${tag}后句`);
		assert.equal(r.text, '前句\n后句', `${tag} 应换成换行，避免前后粘成一句`);
		assert.equal(r.changed, true, `${tag} 必须记 changed`);
	}
	assert.deepEqual(stripModelTags('</br>'), { text: '', changed: true }, '单独的 </br> 剥完应为空');
	console.log('ok stripModelTags：<br> 家族写法与单独标签');
}

// ── stripModelTags：不能误伤普通文本 ──
{
	for (const s of ['<brand>', '<bravo>', '1<2 >0', '今晚早点睡']) {
		const r = stripModelTags(s);
		assert.equal(r.text, s, `非 br 标签不该被改：${JSON.stringify(s)}`);
		assert.equal(r.changed, false, `非 br 标签 changed=false：${JSON.stringify(s)}`);
	}
	console.log('ok stripModelTags：<brand> / <bravo> / 1<2 >0 不误伤');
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

// ── cleanOut：outFilter 开 / 关都要剥掉 br ──
for (const enabled of [true, false]) {
	const gw = mkCleanGw(enabled);
	const silent = gw.cleanOut('</br>\n\n[不回]', cleanRow);
	assert.equal(BR_RE.test(silent), false, `outFilter.enabled=${enabled} 时 cleanOut 不能留下 </br>`);
	assert.match(silent, /^\s*\[不回\]/, `outFilter.enabled=${enabled} 时剥完应露出 [不回]`);

	const body = gw.cleanOut('\n\n</br>收到，本鲸这就去查～', cleanRow);
	assert.equal(BR_RE.test(body), false, `outFilter.enabled=${enabled} 时正文不能带 </br>`);
	assert.match(body, /收到，本鲸这就去查/, `outFilter.enabled=${enabled} 时应留下正文`);

	const only = gw.cleanOut('</br>', cleanRow);
	assert.equal(String(only).trim(), '', `outFilter.enabled=${enabled} 时单独 </br> 应剥成空`);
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

await expectSilent('</br>\n\n[不回]', '"</br>\\n\\n[不回]"');
await expectSilent('</br>\n\n[不回] 不用插话', '"</br>\\n\\n[不回] 不用插话"');
await expectSilent('</br>\n\n[skip]', '"</br>\\n\\n[skip]"');
await expectSilent('<think>思考</think>\n\n[不回] 原因', '"<think>思考</think>\\n\\n[不回] 原因"');
console.log('ok sendReply：标签后面的沉默标记不外发，并记 silent');

{
	sent.length = 0;
	gw.decisions = [];
	await gw.sendReply('sess-1', turn({ text: '', pretext: ['</br>\n\n[不回]'] }));
	assert.equal(sent.length, 0, 'pretext 里的 "</br>\\n\\n[不回]" 不能发到 QQ');
	console.log('ok sendReply：pretext 沉默段不外发');
}

{
	sent.length = 0;
	await gw.sendReply('sess-1', turn({ text: '</br>' }));
	assert.equal(sent.length, 0, '单独的 </br> 不能发到 QQ');
	console.log('ok sendReply：单独 </br> 不外发');
}

{
	sent.length = 0;
	await gw.sendReply('sess-1', turn({ text: '\n\n</br>收到，本鲸这就去查～' }));
	assert.equal(sent.length, 1, '剥掉 </br> 后应只发一条正文');
	assert.equal(textOf(sent[0][1]), '收到，本鲸这就去查～');
	assert.equal(BR_RE.test(textOf(sent[0][1])), false, '发出去的正文不能带 </br>');
	console.log('ok sendReply：</br> 前缀剥掉后只发正文');
}

{
	let spoken = 0;
	gw.voice = { synthesize: async () => { spoken++; return Buffer.from('x'); } };
	gw.getConfig = () => ({ ...cfg, voice: { enabled: true, desktopTts: true } });
	await gw.saveDesktopVoice('</br>\n\n[不回]\n\n[语音] 不该读');
	assert.equal(spoken, 0, 'saveDesktopVoice 也要在剥标签后认出 [不回]');
	console.log('ok saveDesktopVoice：标签后的 [不回] 不合成语音');
}

console.log('\nissue-570-br-tag ok');
