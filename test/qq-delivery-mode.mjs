// qq.deliveryMode（'followup' | 'steer'）全链路测试：
//   ① 路由往返：默认回显 'followup' → POST 'steer' 落盘回显 → 部分更新不抹键 → 非法值回退 'followup'
//   ② QQ 入站投递：默认 followup / 开启 steer 调 agent.steer / 旧宿主无 steer 时降级 followup
//   ③ 边界隔离：B站、主动开口仍走 followup；共享会话里存在别的通道/桌面端/主动开口活跃轮时自动降级 followup；
//      同一轮内 steer 进来不覆盖已有 voicePaths 授权。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('qq-delivery-mode-');
const { openDatabase } = await import('../lib/db.js');
const { registerRoutes } = await import('../lib/routes.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { normalizeDeliveryMode } = await import('../lib/gateway-util.js');

const db = openDatabase();

// ── ① 路由往返测试 ──
{
	let configFile = {};
	const getConfig = () => configFile;
	const persist = (patch) => { configFile = { ...configFile, ...patch }; };

	let handler = null;
	registerRoutes({ effect: () => {} }, {
		ctx: {},
		db,
		clock: { now: () => Date.now(), getRoleDateParts: () => ({ dateStr: '2026-12-07' }) },
		embedder: null, worker: null,
		life: { browseState: () => ({ count: 0 }) },
		getConfig, saveConfig: persist,
		log: () => {},
		gateway: null, channel: null, bili: null, biliClient: null, browser: null,
		biliSocial: null, persona: null,
		gate: { ready: (h) => { handler = h; } }
	});
	assert.ok(handler, 'registerRoutes 应当交出 handler');

	const call = async (method, path, bodyJson) => {
		const req = new EventEmitter();
		req.headers = { 'sec-fetch-site': 'same-origin' };
		req.method = method;
		req.url = '/api/plugins/fish-soul' + path;
		req.destroy = () => {};
		let status = 0; let payload = null;
		const res = {
			writeHead(code) { status = code; },
			end(buf) { payload = buf ? JSON.parse(Buffer.from(buf).toString()) : null; }
		};
		const promise = handler(req, res);
		if (bodyJson) req.emit('data', Buffer.from(bodyJson));
		req.emit('end');
		await promise;
		return { status, payload };
	};

	const s0 = await call('GET', '/channels/state');
	assert.equal(s0.status, 200);
	assert.equal(s0.payload.qq.deliveryMode, 'followup', '默认 deliveryMode 回显 followup');

	const r1 = await call('POST', '/channels/qq-config', JSON.stringify({ deliveryMode: 'steer' }));
	assert.equal(r1.payload.ok, true);
	assert.equal(configFile.qq?.deliveryMode, 'steer', 'deliveryMode:steer 应落盘');

	const s1 = await call('GET', '/channels/state');
	assert.equal(s1.payload.qq.deliveryMode, 'steer', '保存后回显应为 steer');

	const r2 = await call('POST', '/channels/qq-config', JSON.stringify({ followUpCount: 5 }));
	assert.equal(r2.payload.ok, true);
	assert.equal(configFile.qq?.deliveryMode, 'steer', '保存别的设置时不带 deliveryMode 不应被抹掉');

	const r3 = await call('POST', '/channels/qq-config', JSON.stringify({ deliveryMode: 'invalid-mode' }));
	assert.equal(r3.payload.ok, true);
	assert.equal(configFile.qq?.deliveryMode, 'followup', '非法值应归一为 followup');
}

// ── 归一：schema / qqConfig / 路由回显 / 路由保存共用同一处（非法值与老配置缺键都回 followup）──
{
	assert.equal(normalizeDeliveryMode('steer'), 'steer');
	assert.equal(normalizeDeliveryMode('followup'), 'followup');
	assert.equal(normalizeDeliveryMode('invalid-mode'), 'followup', '非法值归一成 followup');
	assert.equal(normalizeDeliveryMode(undefined), 'followup', '老配置缺键归一成 followup');
}

// ── ②③ 网关投递与边界保护测试 ──
function makeGw(over = {}, { withSteer = true } = {}) {
	const followups = [];
	const steers = [];
	const live = new Map();
	const makeAgent = (id) => {
		const agent = {
			id, session: { id }, ctx: {},
			async followup(msg) { followups.push({ id, msg }); }
		};
		if (withSteer) agent.steer = async (msg) => { steers.push({ id, msg }); };
		return agent;
	};
	const agents = {
		async create(opts) {
			const agent = makeAgent(opts.sessionId);
			live.set(opts.sessionId, agent);
			return { agent, dispose: async () => {} };
		},
		async resume(opts) {
			const agent = makeAgent(opts.resumeSessionId);
			live.set(opts.resumeSessionId, agent);
			return { agent, dispose: async () => {} };
		},
		get: (id) => live.get(id)
	};
	const gw = new ChatGateway({
		ctx: { get: (n) => (n === 'agents' ? agents : undefined) },
		db, clock: { now: () => Date.now() },
		getConfig: () => ({ qq: { enabled: true, allGroups: true, allFriends: true, ...over }, bili: { enabled: true, proactive: true, masterUid: '888' }, masterQqUin: '10001' }),
		log: () => {},
		channel: { connected: true, selfId: '1000', send: async () => '8001', isFriend: () => true, groupName: async () => '测试群', getMessage: async () => null },
		bili: { connected: true, ack: async () => {} },
		soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [] }
	});
	gw.sleep = async () => {};
	return { gw, followups, steers };
}

const mkQq = (messageId, text, chatType = 'private', targetId = '10001') => ({
	m: {
		channel: 'qq', chatType,
		channelId: chatType === 'group' ? `group:${targetId}` : `private:${targetId}`,
		targetId, ...(chatType === 'group' ? { groupId: targetId } : {}),
		userId: '10001', nickname: '主人', messageId: String(messageId),
		mentioned: true, text, images: [], links: [], timeMs: Date.now()
	},
	person: null
});

// 默认 followup
{
	const { gw, followups, steers } = makeGw();
	await gw.dispatch('private:10001', [mkQq(1, '你好')]);
	assert.equal(followups.length, 1);
	assert.equal(steers.length, 0);
}

// 开启 steer → QQ 入站走 agent.steer
{
	const { gw, followups, steers } = makeGw({ deliveryMode: 'steer' });
	await gw.dispatch('private:10001', [mkQq(2, '插一句')]);
	assert.equal(steers.length, 1, 'qq.deliveryMode=steer 时 QQ 入站应调用 agent.steer');
	assert.equal(followups.length, 0);
}

// 旧宿主无 agent.steer → 自动降级 agent.followup
{
	const { gw, followups, steers } = makeGw({ deliveryMode: 'steer' }, { withSteer: false });
	await gw.dispatch('private:10001', [mkQq(3, '兼容旧宿主')]);
	assert.equal(followups.length, 1, '缺少 agent.steer 时应降级为 agent.followup');
	assert.equal(steers.length, 0);
}

// B站入站 & 主动开口不受影响，仍走 agent.followup
{
	const { gw, followups, steers } = makeGw({ deliveryMode: 'steer' });
	await gw.dispatch('bili:888', [{
		m: { channel: 'bili', chatType: 'private', channelId: 'bili:888', targetId: '888', userId: '888', nickname: 'up', messageId: 'b1', mentioned: true, text: 'B站消息', images: [], links: [], timeMs: Date.now() },
		person: null
	}]);
	assert.equal(followups.length, 1, 'B站入站不应受 qq.deliveryMode 影响');
	assert.equal(steers.length, 0);

	const p = gw.triggerProactive('private:10001', '想找主人说话');
	// 等待 runTurn 投递完成，然后触发 turn/end 结算 waiter
	for (let i = 0; i < 20 && followups.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
	assert.equal(followups.length, 2, '主动开口应保持 agent.followup');
	assert.equal(steers.length, 0);
	const sid = followups[1].id;
	gw.onSessionEvent({ id: sid }, { type: 'user/message', data: followups[1].msg });
	gw.onSessionEvent({ id: sid }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	await p;
}

// 共享会话里有别的通道 / 桌面端 / 主动开口活跃轮 → 自动降级 followup，不串台
{
	const { gw, followups, steers } = makeGw({ deliveryMode: 'steer' });
	await gw.dispatch('private:20002', [mkQq(10, '先建会话', 'private', '20002')]);
	assert.equal(steers.length, 1);
	const sid = steers[0].id;

	// 模拟当前活跃轮来自 B站
	gw.turnState(sid).channelId = 'bili:20002';
	await gw.dispatch('private:20002', [mkQq(11, '跨通道活跃时发QQ', 'private', '20002')]);
	assert.equal(followups.length, 1, '活跃轮属于别的通道时应降级 followup');
	assert.equal(steers.length, 1);

	// 模拟当前活跃轮来自 DSH 桌面端
	gw.turns.set(sid, { text: '', images: [], fromUs: false, dshTyped: true, messageIds: [], replyTo: null, proactive: false, channelId: 'private:20002', convId: '' });
	await gw.dispatch('private:20002', [mkQq(12, '桌面端活跃时发QQ', 'private', '20002')]);
	assert.equal(followups.length, 2, '桌面端活跃轮中应降级 followup');
	assert.equal(steers.length, 1);

	// 模拟当前活跃轮来自主动开口
	gw.turns.set(sid, { text: '', images: [], fromUs: true, dshTyped: false, messageIds: [], replyTo: null, proactive: true, channelId: 'private:20002', convId: '' });
	await gw.dispatch('private:20002', [mkQq(13, '主动开口活跃时发QQ', 'private', '20002')]);
	assert.equal(followups.length, 3, '主动开口活跃轮中应降级 followup');
	assert.equal(steers.length, 1);
}

// 同轮 steer 保留语音授权，但换通道必须清空（issue-101 的契约）
{
	const { gw } = makeGw({ deliveryMode: 'steer' });
	const sid = 'sess-voice-keep';
	gw.bound.set(sid, { channel_id: 'private:30003', session_id: sid, workspace_path: '', title: 'test', paused: 0 });
	gw.pendingVoicePaths.set('msg-v1', { paths: ['/tmp/v1.wav'], sessionId: sid, at: Date.now() });
	gw.onSessionEvent({ id: sid }, { type: 'user/message', data: { id: 'msg-v1', source: { kind: 'fish-soul/qq', channelId: 'private:30003' } } });
	assert.deepEqual(gw.turnState(sid).voicePaths, ['/tmp/v1.wav']);

	// 同通道第二条（steer 进来的普通文本）：保留
	gw.onSessionEvent({ id: sid }, { type: 'user/message', data: { id: 'msg-v2', source: { kind: 'fish-soul/qq', channelId: 'private:30003' } } });
	assert.deepEqual(gw.turnState(sid).voicePaths, ['/tmp/v1.wav'], '同轮同通道 steer 新消息不应清掉已有 voicePaths');

	// 换通道的自有消息：必须清空（跨通道不得继承 sound_read 的语音授权）
	gw.onSessionEvent({ id: sid }, { type: 'user/message', data: { id: 'msg-v3', source: { kind: 'fish-soul/bili', channelId: 'bili:2' } } });
	assert.deepEqual(gw.turnState(sid).voicePaths, [], '换通道必须清空 voicePaths');

	// 清空后同通道再来消息也不该把旧路径复活
	gw.onSessionEvent({ id: sid }, { type: 'user/message', data: { id: 'msg-v4', source: { kind: 'fish-soul/qq', channelId: 'private:30003' } } });
	assert.deepEqual(gw.turnState(sid).voicePaths, [], '清空后同通道也不应复活旧路径');
}

// steer 提交后这一轮结束仍没被吸收 → 留一条 note（宿主不给回执，见 runtime-types 的 steer 注释）
{
	const { gw, steers } = makeGw({ deliveryMode: 'steer' });
	const notes = [];
	gw.note = (kind, payload) => notes.push({ kind, payload });
	await gw.dispatch('private:40004', [mkQq(20, '插一句', 'private', '40004')]);
	assert.equal(steers.length, 1);
	// 被吸收：这一轮里出现了这条消息 → 销账，不该误报
	gw.onSessionEvent({ id: steers[0].id }, { type: 'user/message', data: steers[0].msg });
	gw.onSessionEvent({ id: steers[0].id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	assert.equal(notes.filter((n) => n.kind === 'steer').length, 0, '被吸收的 steer 不应误报');

	// 没被吸收：直接 turn/end → 必须留痕
	await gw.dispatch('private:40004', [mkQq(21, '插第二句', 'private', '40004')]);
	assert.equal(steers.length, 2);
	gw.onSessionEvent({ id: steers[1].id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	assert.equal(notes.filter((n) => n.kind === 'steer').length, 1, '没被吸收的 steer 要留痕');
}

console.log('✓ qq-delivery-mode: 路由往返 / QQ steer 投递 / 旧宿主降级 / 跨通道保护 / voicePaths 保留全过');
