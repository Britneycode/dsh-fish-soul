/**
 * #534 ① 读取侧四连环 —— 行为级验收（evaluator 条件项：不测源码文本，测真实插件输出）。
 *
 * 走真 apply() + 最小假宿主（照 test/smoke.mjs 范式），断言「模型每一步真正看到的瞬态块」：
 *  - QQ 轮登记后：块里 [当前说话人] 是主人、来源 QQ 私聊；
 *  - 同一轮第二次组装：命中 _turnContextBlock 冻结缓存，逐字节相同（冻结机制不废，evaluator 契约第 4 条）；
 *  - QQ 轮 turn/end → 抖音 turn/start 空槽（channelId=null）、user/message 落定前先组装一次 step 1：
 *    块里不得再有上一轮 QQ 说话人（sessionFor fail-closed 占位），且本轮 turns 槽不得写入冻结块（未武装）；
 *  - 抖音 user/message 落定后再组装：块里没有 QQ 说话人残留（冻结没有把空槽期的错误上下文钉死整轮）。
 *
 * 红绿基线：git checkout c2b02a7 -- lib/index.js lib/gateway-dispatch.js 后，
 * 「空槽期 fail-closed / 未武装不冻结 / 钉死整轮」三条断言红；修复（20b093e 系）后全绿。
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('issue-534-reading-');

// ── 假宿主（照 test/smoke.mjs 的最小集）────────────────────────────────
const handlers = {};
/** agentId → { sections, contexts }：per-agent 的 systemPrompt 注册（与真实宿主同语义）。 */
const agentPrompts = new Map();
function promptEntry(agentId) {
	const key = String(agentId);
	let e = agentPrompts.get(key);
	if (!e) { e = { sections: [], contexts: [] }; agentPrompts.set(key, e); }
	return e;
}
function makeAgentCtx(agentId) {
	const entry = promptEntry(agentId);
	return {
		effect: (fn) => { fn(); return () => {}; },
		tools: { restrict: () => {} },
		systemPrompt: {
			section: (s) => { entry.sections.push(s); return () => {}; },
			context: (c) => { entry.contexts.push(c); return () => {}; }
		}
	};
}
const hostLive = new Map();
function makeAgent(id) {
	return { id, session: { id }, ctx: makeAgentCtx(id), async followup() { return { id: 'x' }; } };
}
const agents = {
	async create(opts) {
		await opts.setup?.(makeAgentCtx(opts.sessionId), {});
		const agent = makeAgent(opts.sessionId);
		hostLive.set(agent.id, agent);
		return { agent, dispose: async () => {} };
	},
	async resume(opts) {
		await opts.setup?.(makeAgentCtx(opts.resumeSessionId), {});
		const agent = makeAgent(opts.resumeSessionId);
		hostLive.set(agent.id, agent);
		return { agent, dispose: async () => {} };
	},
	get: (id) => hostLive.get(id)
};
const workspaceRegistry = {
	create: async (path, title) => ({ path, title, attachSession: async () => {} }),
	list: () => []
};
const services = {
	agents, workspaceRegistry,
	sessionTitle: { rename: () => {} },
	attachments: { admitPromptContent: async (parts) => parts }
};
const ctx = {
	logger: { info: () => {}, warn: () => {}, error: (m) => console.error('log.error', m) },
	effect: (fn) => { fn(); return () => {}; },
	get: (name) => services[name],
	agents, workspaceRegistry,
	tools: { register: () => () => {}, get: () => undefined, guard: () => () => {} },
	systemPrompt: { section: () => () => {}, context: () => () => {} },
	on: (ev, h) => { handlers[ev] = h; return () => {}; },
	webServer: { register: () => () => {} }
};

const mod = await import('../lib/index.js');
// 不碰网线、不开浏览器：抖音只当通道 id 用
mod.testHooks.douyin = {
	douyinCdpPort: 0,
	detect: async () => [],
	pollRangeMs: [600_000, 600_000],
	firstPollMs: 600_000,
	typingMs: [0, 0]
};
mod.testHooks.webFetch = async () => { throw new Error('测试不该发网络'); };

await mod.apply(ctx, { masterQqUin: '10001', embedding: { enabled: false } });

const gw = mod.testHooks.gateway;
assert.ok(gw !== null && gw !== undefined, 'testHooks.gateway 要暴露出来');
const context = { text: (arg) => agentPrompts.get(String(arg?.agent?.id))?.contexts[0]?.text(arg) ?? '' };
const at = (id) => ({ agent: { id } });

// ── 造现场：共享会话绑定 QQ（chat_session row.channel_id = private:10001）──────────
const agent = await gw.ensureSession({ channelId: 'private:10001', chatType: 'private', userId: '10001', userName: '主人', nickname: '主人', title: '主人', targetId: '10001' });
const sid = String(agent.id);
assert.equal(gw.chatForSession(sid)?.channel_id, 'private:10001', '会话绑定 QQ 私聊（报告现场形状）');

const QQ_CH = 'private:10001';
const DY_CH = 'douyin:Alice';

// ── 轮 527（QQ）：user/message 建 turns 槽 → noteInteraction 登记说话人（beginTurn → 武装本轮）──
gw.onSessionEvent({ id: sid }, { type: 'user/message', data: { message: { id: 'q1', source: { kind: 'fish-soul/qq', channelId: QQ_CH, userId: '10001', speakers: [{ userId: '10001', nickname: '主人' }] } } } });
handlers['agent/inbox/inserted']({
	agent: { id: sid, ctx: makeAgentCtx(sid) },
	message: { role: 'user', content: [{ type: 'text', text: '在吗' }], source: { kind: 'other-plugin', userId: '10001', nickname: '主人' } }
});
const B1 = context.text(at(sid));
assert.match(B1, /\[当前说话人\] .*主人/, 'QQ 轮：块里说话人是主人');
assert.match(B1, /QQ 私聊发来的/, 'QQ 轮：来源标 QQ 私聊');
// 冻结机制不废（evaluator 契约第 4 条）：武装轮的第二次组装命中缓存，逐字节相同
const B1b = context.text(at(sid));
assert.equal(B1b, B1, '同一轮第二次组装必须命中 _turnContextBlock 冻结缓存');
assert.equal(typeof gw.turns.get(sid)?._turnContextBlock, 'string', '武装轮要写入冻结缓存（性能语义保留）');

// ── 轮 528（抖音）：QQ 轮 turn/end → turn/start 先到（空槽 channelId=null），step 1 在 user/message 前组装 ──
gw.onSessionEvent({ id: sid }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
gw.onSessionEvent({ id: sid }, { type: 'turn/start', data: {} });
assert.equal(gw.turns.get(sid).channelId, null, 'turn/start 重建空槽（channelId=null）');
const B2 = context.text(at(sid));
// 🔴 落点3 fail-closed：空槽期不得回退上一轮残留 sessions / 绑定通道 row —— 块里不得还有 QQ 说话人
assert.doesNotMatch(B2, /\[当前说话人\][\s\S]*主人/, '空槽期组装的块不得带上一轮 QQ 说话人（fail-closed，红测点）');
// 🔴 落点4 未武装不冻结：空槽期组出的块不得写进 turns 槽
assert.equal(gw.turns.get(sid)?._turnContextBlock, undefined, '未武装轮不得写入冻结缓存（红测点）');

// ── 抖音 user/message 落定后再组装：不得是钉死的 QQ 上下文（冻结钉死 = 整轮都是 B2）──
gw.onSessionEvent({ id: sid }, { type: 'user/message', data: { message: { id: 'd1', source: { kind: 'fish-soul/douyin', channelId: DY_CH, userId: 'douyin:7001', speakers: [{ userId: 'douyin:7001', nickname: 'Alice' }] } } } });
assert.equal(gw.turns.get(sid).channelId, DY_CH, 'user/message 落定后 turns 槽是抖音通道');
const B3 = context.text(at(sid));
assert.doesNotMatch(B3, /\[当前说话人\][\s\S]*主人/, '冻结不得把空槽期的 QQ 上下文钉死整轮（红测点）');

// ── 桌面端打字轮（dshTyped=true, channelId=null）：sessionFor 不得误判为 #534 空槽 ──
gw.onSessionEvent({ id: sid }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
gw.onSessionEvent({ id: sid }, { type: 'user/message', data: { message: { id: 'u-dsh', source: { kind: 'user' } } } });
handlers['agent/inbox/inserted']({
	agent: { id: sid, ctx: makeAgentCtx(sid) },
	message: { role: 'user', content: [{ type: 'text', text: '桌面打字测试' }], source: { kind: 'user' } }
});
assert.equal(gw.turns.get(sid)?.dshTyped, true, '桌面打字轮应标记 dshTyped=true');
assert.equal(gw.turns.get(sid)?.channelId, null, '桌面打字轮 channelId 仍为 null');
const B4 = context.text(at(sid));
assert.match(B4, /\[当前说话人\] .*主人/, '桌面打字轮 sessionFor 不得把 dshTyped=true 误判成空槽丢掉说话人');
assert.match(B4, /DSH 桌面端/, '桌面打字轮应保留桌面端来源标注');

console.log('\nissue-534-reading-chain ok');
// apply() 挂了生活引擎/收集器等定时器，跑完直接退
process.exit(0);
