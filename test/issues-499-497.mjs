// #499 + #497 回归测试（红测先行）。
//   #499：群里没点名的合并转发进 backlog 前要展开正文，且占位符替换不能吃 $& / $' / $$；
//         带转发的 backlog 行放宽 120 字截断（普通纯文字仍 120 字）。
//   #497：群里「接着听」的轮次（非插话、非点名）也要在最终注入文本里写明「这轮没人 @ 你」，
//         并把机器人自己的 QQ 号放进群聊上下文，别让她把 @别人的消息当成叫自己。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-499-497-');
process.env.DSH_HOME = home;

const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { apply, testHooks } = await import('../lib/index.js');

const db = openDatabase();

// ═══════════════════════ #499 ═══════════════════════

const FORWARD_DATA = {
	messages: [
		{ sender: { user_id: '10001', nickname: '甲' }, content: [{ type: 'text', data: { text: '第一条：约定改到周六下午三点，别记成周五$& $$ $\x27' } }] },
		{ sender: { user_id: '10002', nickname: '乙' }, content: [{ type: 'text', data: { text: '第二条：地点在老地方' } }] }
	]
};

function gateway499({ forwardData = FORWARD_DATA } = {}) {
	const calls = [];
	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		db,
		log: () => {},
		diag: null,
		stickers: null,
		random: () => 0.5,
		backlog: new Map(),
		interjects: new Map(),
		follow: new Map(),
		closedUntil: new Map(),
		heatOf: () => ({ state: 'normal' }),
		interjectChance: () => 0,
		soul: { personaName: () => '肥鱼' },
		ctx: { get: () => null },
		channel: { connected: true, call: async (action, args) => { calls.push({ action, args }); return forwardData; } },
		getConfig: () => ({
			qq: { groupAllowList: ['9001'], mentionOnly: false, followUpCount: 3, followUpSeconds: 120, replyWindowMinutes: 10, interject: { enabled: false } },
			behavior: { forward: { enabled: true, maxLines: 15 } },
			masterQqUin: '10001'
		}),
		note: () => {}
	});
	return { gw, calls };
}

const groupMsg = (over = {}) => ({
	channel: 'qq', chatType: 'group', channelId: 'group:9001', targetId: '9001', groupId: '9001',
	userId: '20002', nickname: '群友', subType: 'normal', messageId: 'm-fwd-1', mentioned: false,
	replyId: null, text: '【合并转发（暂时看不了）】', images: [], links: [], records: [], files: [],
	forwards: [{ id: 'fwd-abc' }], timeMs: Date.now(), ...over
});

// ① ignore → pushBacklog 前必须调用 get_forward_msg，正文要进 backlog
{
	const { gw, calls } = gateway499();
	await gw.decide(groupMsg(), null, gw.qqConfig());
	const r = gw.takeBacklog('group:9001', new Set());
	assert.equal(calls.length, 1, '进 backlog 前必须展开合并转发（调 get_forward_msg）');
	assert.equal(calls[0].action, 'get_forward_msg');
	assert.equal(r.lines.length, 1);
	assert.ok(r.lines[0].includes('第一条：约定改到周六下午三点'), `backlog 正文不得只剩占位符：${r.lines[0]}`);
	assert.ok(r.lines[0].includes('第二条：地点在老地方'), `多行转发都要在：${r.lines[0]}`);
	assert.ok(!r.lines[0].includes('【合并转发（暂时看不了）】'), '占位符应已被替换');
	console.log('ok 499-1 ignore 进 backlog 前展开转发正文');
}

// ② 转发正文里的 $& / $$ / $' 不得被 String.replace 当模板弄坏
{
	const { gw } = gateway499();
	await gw.decide(groupMsg(), null, gw.qqConfig());
	const r = gw.takeBacklog('group:9001', new Set());
	assert.ok(r.lines[0].includes('周五$& $$'), `替换串里的 $& / $$ 必须原样保留：${r.lines[0]}`);
	console.log('ok 499-2 占位符替换用函数式，不吞 $& / $$');
}

// ③ 带转发的 backlog 行放宽截断，普通纯文字仍 120 字
{
	const { gw } = gateway499();
	await gw.decide(groupMsg(), null, gw.qqConfig());
	const long = '这是很长的纯文字'.repeat(40);
	gw.pushBacklog({ channelId: 'group:9001', nickname: '路人', userId: '20003', messageId: 'm-plain', timeMs: Date.now(), text: long, images: [] });
	const r = gw.takeBacklog('group:9001', new Set());
	const fwdLine = r.lines.find((l) => l.includes('第一条：约定改到周六下午三点'));
	const plainLine = r.lines.find((l) => l.includes('这是很长的纯文字'));
	assert.ok(fwdLine.includes('第二条：地点在老地方'), '转发正文不得被 120 字截断');
	assert.equal(plainLine.length, '路人：'.length + 120, '普通纯文字仍保持 120 字上限');
	console.log('ok 499-3 带转发放宽截断，纯文字 120 字不变');
}

// ④ memorize 路径也要展开转发
{
	const { gw, calls } = gateway499();
	const memorized = [];
	gw.soul = { memorizeUnanswered: (p, m) => memorized.push(m) };
	gw.isPaused = () => true;
	await gw.decide(groupMsg({ mentioned: true }), null, gw.qqConfig());
	assert.equal(calls.length, 1, 'memorize 前也应展开转发');
	assert.ok(memorized[0].text.includes('第一条：约定改到周六下午三点'), 'memorize 用的正文应已展开');
	console.log('ok 499-4 memorize 路径展开转发');
}

// ═══════════════════════ #497 ═══════════════════════

const hostCtx = {
	effect: (f) => { f(); },
	on: () => () => {},
	webServer: { register: () => {} },
	tools: { register: () => {}, get: () => undefined },
	systemPrompt: {},
	log: () => {}
};
await apply(hostCtx, {
	qq: { mentionOnly: false, followUpCount: 3, followUpSeconds: 120, interject: { enabled: true } }
});
// 给 channel 补上自身 QQ 号（真机由 OneBot 登录信息提供）
testHooks.gateway.channel.selfId = '10001';
let contextFn = null;
hostCtx.systemPrompt = {
	section: () => {},
	context: (o) => { contextFn = o.text; }
};
testHooks.gateway.agentSections(hostCtx, 'group:9001');
assert.equal(typeof contextFn, 'function', '要拿到真 buildContextBlock');

// ⑤ 「接着听」轮次（follow 窗口内、mentioned=false、非插话）的注入文本必须写明没人 @ 她，并给出自己的 QQ 号
{
	const gw = testHooks.gateway;
	const agent = { id: 'sess-497-follow' };
	const others = [{ type: 'text', text: '@群友D 这事你咋看' }];
	gw.soul.beginTurn(agent.id, {
		channel: 'qq-group', channelId: 'group:9001', replyChannel: 'group:9001',
		speakers: [{ ownerId: 'user:c', displayName: '群友C', query: '@群友D 这事你咋看', person: { canonical_id: 'c' } }],
		backlog: { lines: [], images: [] },
		interject: false,
		workspacePath: ''
	});
	const text = contextFn({ agent: { id: agent.id } });
	assert.ok(text.includes('这轮没人 @ 你') || text.includes('这轮没人叫你'),
		`「接着听」轮次必须明确提示没人 @ 她，实际：${text.slice(0, 600)}`);
	assert.ok(text.includes('10001') || text.includes('机器人的 QQ') || text.includes('自己的 QQ'),
		`群聊上下文要给出她自己的 QQ 号（或明确说明），实际：${text.slice(0, 600)}`);
	console.log('ok 497-1 接着听轮次注入文本写明没人 @ 她 + 自身 QQ');
}

// ⑥ 反向保护：真被 @ 的轮次不能写「这轮没人 @ 你」
{
	const gw = testHooks.gateway;
	const agent = { id: 'sess-497-mentioned' };
	gw.soul.beginTurn(agent.id, {
		channel: 'qq-group', channelId: 'group:9001', replyChannel: 'group:9001',
		speakers: [{ ownerId: 'user:c', displayName: '群友C', query: '@鱼 这事你咋看', person: { canonical_id: 'c' } }],
		backlog: { lines: [], images: [] },
		interject: false,
		mentioned: true,
		workspacePath: ''
	});
	const text = contextFn({ agent: { id: agent.id } });
	assert.equal(text.includes('这轮没人 @ 你'), false, '点名轮次不得写没人 @ 她');
	assert.ok(text.includes('这轮有人 @ 你'), '点名轮次要明确写有人 @ 她');
	console.log('ok 497-2 点名轮次不误写没人 @ 你');
}

// ⑦ 接线：dispatchInner 必须把 mentioned 传到 beginTurn（拆掉这行上面 ⑤⑥ 都测不到）
{
	const gw = testHooks.gateway;
	const agent = { id: 'sess-497-wire', followup: async () => {} };
	let got = null;
	gw.soul.beginTurn = (sid, p) => { got = p; };
	gw.judgeTurn = async () => {};
	gw.moodOf = () => ({});
	gw.takeBacklog = () => ({ lines: [], images: [] });
	gw.replyChannelFor = () => 'group:9001';
	const mk = (mentioned, id) => ({
		channel: 'qq', chatType: 'group', channelId: 'group:9001', groupId: '9001',
		userId: '20002', nickname: '群友C', messageId: id, mentioned,
		text: mentioned ? '@鱼 在吗' : '@群友D 在吗', timeMs: Date.now(), images: []
	});
	await gw.dispatchInner('group:9001', [{ m: mk(false, 'w1'), person: null }], agent);
	assert.equal(got.mentioned, false, '接着听轮次 mentioned=false 要传到 beginTurn');
	await gw.dispatchInner('group:9001', [{ m: mk(true, 'w2'), person: null }], agent);
	assert.equal(got.mentioned, true, '点名轮次 mentioned=true 要传到 beginTurn');
	console.log('ok 497-3 dispatchInner → beginTurn 接线');
}

console.log('✓ #499 / #497 全部通过');
