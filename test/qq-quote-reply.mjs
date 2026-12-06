// #319：群里每条回复都挂 QQ 引用；一批消息里引用固定挂「批次最后一条」上（答非所问）。
//
// 报告者真机（0.19.35）：某群最近 5 条发言里 4 条带引用，其中引用挂错对象的占多数——
// 她答的是批里前面那条，引用却挂在最后一条上。
// 根因（lib/gateway-dispatch.js）：mentionItem 没人点名时回退成 last（批次最后一条），
// replyTo 只要不是私聊/插话/poke 就无条件取它的 messageId。
//
// 修法：qq.quoteReply 默认 false —— 群里平铺说、不挂引用；打开后也只引用真正 @ 了她那条。
//
// 本测试钉四条（全部走真 dispatch，断言 followup.msg.source.replyTo，不是只测判定表达式）：
//   ① 默认（不配 quoteReply）：群里不挂引用，有人 @ 她也不挂（契约变更，老行为是挂）
//   ② 打开 quoteReply + 有人 @：引用 @ 她那条
//   ③ 打开 quoteReply + 没人 @：不挂引用（不再回退成批次最后一条）
//   ④ 插话 / 戳一戳：开着也不引用
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('qq-quote-reply-');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');

const db = openDatabase();

function makeGw(over = {}) {
	const followups = [];
	const live = new Map();
	const agents = {
		async create(opts) {
			const id = opts.sessionId;
			const agent = { id, session: { id }, ctx: {}, async followup(msg) { followups.push({ id, msg }); } };
			live.set(id, agent);
			return { agent, dispose: async () => {} };
		},
		async resume(opts) {
			const id = opts.resumeSessionId;
			const agent = { id, session: { id }, ctx: {}, async followup(msg) { followups.push({ id, msg }); } };
			live.set(id, agent);
			return { agent, dispose: async () => {} };
		},
		get: (id) => live.get(id)
	};
	const gw = new ChatGateway({
		ctx: { get: (n) => (n === 'agents' ? agents : undefined) },
		db, clock: { now: () => Date.now() },
		getConfig: () => ({ qq: { enabled: true, allGroups: true, ...over }, masterQqUin: '10001' }),
		log: () => {},
		channel: { connected: true, selfId: '1000', send: async () => '8001', isFriend: () => true, groupName: async () => '测试群', getMessage: async () => null },
		soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [] }
	});
	gw.sleep = async () => {};
	return { gw, followups };
}

const mk = (messageId, user, text, extra = {}) => ({
	m: { channel: 'qq', chatType: 'group', channelId: 'group:319', targetId: '319', groupId: '319', userId: String(user), nickname: `u${user}`, messageId: String(messageId), mentioned: false, text, images: [], links: [], timeMs: Date.now(), ...extra },
	person: null
});

// ① 默认不挂引用 —— 有人 @ 她也不挂
{
	const { gw, followups } = makeGw();
	await gw.dispatch('group:319', [mk(1, 20001, '小鱼在吗', { mentioned: true })]);
	assert.equal(followups.length, 1, 'dispatch 应当产生一条 followup');
	assert.equal(followups[0].msg.source.replyTo, null, '默认：有人 @ 也不挂引用');
}

// ② 打开开关 + 有人 @ → 引用那条
{
	const { gw, followups } = makeGw({ quoteReply: true });
	await gw.dispatch('group:319', [mk(2, 20001, '小鱼在吗', { mentioned: true })]);
	assert.equal(followups.length, 1);
	assert.equal(followups[0].msg.source.replyTo, '2', '开关开 + 有人 @ → 引用 @ 她那条');
}

// ③ 打开开关 + 没人 @ → 不挂（不再回退成批次最后一条）
{
	const { gw, followups } = makeGw({ quoteReply: true });
	await gw.dispatch('group:319', [mk(3, 20001, '今天天气不错'), mk(4, 20002, '还容易炸')]);
	assert.equal(followups.length, 1);
	assert.equal(followups[0].msg.source.replyTo, null, '开关开但没人 @ → 不挂引用（修前回退成批次最后一条，答非所问的来源）');
}

// ④ 插话 / 戳一戳：开着也不引用
{
	const { gw, followups } = makeGw({ quoteReply: true });
	await gw.dispatch('group:319', [mk('poke-1', 20001, '', { mentioned: true })]);
	assert.equal(followups[0].msg.source.replyTo, null, '戳一戳：开着也不引用');

	const g2 = makeGw({ quoteReply: true });
	const it = mk(5, 20001, '随便聊聊', { mentioned: true }); it.interject = true;
	await g2.gw.dispatch('group:319', [it]);
	assert.equal(g2.followups[0].msg.source.replyTo, null, '插话：开着也不引用');
}

console.log('✓ qq-quote-reply: 默认不挂 / 开了只引 @ 那条 / 没人 @ 不回退 / 插话戳一戳不引用');
