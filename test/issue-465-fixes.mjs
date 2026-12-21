/**
 * #465 回归测试：
 * 1) 宿主归档会话后退役新建 + blocked 事件按 sessionId 兜底重试一次 + 熔断保护 + 插件自身归档保持不变
 * 2) SnowLuma onerror 未触发 onclose 时仍关闭连接并调度重连（不重复调度）
 * 3) ensureSession 返回 live 会话前补设 agentTools 条件工具可见性
 * 4) stripModelTags 剥掉 <round> 与 <goal_round>
 * 5) 模型明确写 [语音] 时不被 moodVoice 随机否决
 * 6) askedForVoice 覆盖「用语音告诉我」「语音喊我」「语音回答一下」且不误伤无关词
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-issue-465-');

const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { SnowLumaChannel } = await import('../lib/channels/snowluma.js');
const { stripModelTags } = await import('../lib/behavior.js');
const { askedForVoice } = await import('../lib/voice.js');

const db = openDatabase();
try {
	// 1) & 3) 宿主归档会话 + live 会话补设 agentTools
	const archivedIds = new Set(['s-host-arch']);
	const created = [];
	const toolSets = [];
	const liveAgent = { id: 's-live', options: { model: 'm1' } };
	const gw = new ChatGateway({
		ctx: {
			get: (name) => {
				if (name === 'workspaceRegistry') return { archivedSessionIds: archivedIds };
				if (name === 'agents') {
					return {
						get: (id) => (id === 's-live' ? liveAgent : null),
						create: async () => {
							const id = `s-new-${created.length + 1}`;
							created.push(id);
							return { agent: { id, options: { model: 'm1' }, followup: async () => {} } };
						},
						resume: async () => { throw new Error('should not resume archived'); }
					};
				}
				return null;
			}
		},
		db,
		clock: { now: () => Date.now() },
		getConfig: () => ({ qq: {}, behavior: { moodAffects: true } }),
		soul: { recallInfo: () => ({}), nowLabel: () => '' },
		channel: { connected: true, send: async () => ({ ok: true }) },
		voice: { readyFor: () => true, synthesize: async () => Buffer.from('mp3') },
		log: () => {},
		note: () => {},
		random: () => 0.99
	});
	gw.agentTools = { set: (agent, list) => toolSets.push({ id: agent.id, list }) };
	gw.visibleToolNames = (key) => [`tool:${key}`];

	const now = Date.now();
	// 宿主归档：退役旧行并新建，不解归档宿主
	db.prepare(`INSERT INTO chat_session (channel, channel_id, session_id, workspace_path, title, status, created_at)
		VALUES ('qq', 'private:10001', 's-host-arch', '', '测试私聊', 'active', ?)`).run(now);
	const rebuilt = await gw.ensureSession({ platform: 'qq', channelId: 'private:10001', chatType: 'private', targetId: '10001', title: '测试私聊' });
	assert.equal(rebuilt.id, 's-new-1');
	assert.ok(archivedIds.has('s-host-arch'), '不应自动解归档宿主会话');
	assert.equal(db.prepare("SELECT status FROM chat_session WHERE session_id = 's-host-arch'").get().status, 'retired');

	// 熔断保护
	const latestSid = db.prepare("SELECT session_id FROM chat_session WHERE channel_id = 'private:10001' AND status = 'active'").get().session_id;
	archivedIds.add(latestSid);
	gw.recordRecycleAttempt('private:10001');
	gw.recordRecycleAttempt('private:10001');
	gw.recordRecycleAttempt('private:10001');
	await assert.rejects(
		() => gw.ensureSession({ platform: 'qq', channelId: 'private:10001', chatType: 'private', targetId: '10001', title: '测试私聊' }),
		/暂停自动重建/
	);
	gw.resetRecycleBreaker('private:10001');

	// 插件自身归档保持不自动重建
	db.prepare(`INSERT INTO chat_session (channel, channel_id, session_id, workspace_path, title, status, created_at)
		VALUES ('qq', 'private:10002', 's-plug-arch', '', '插件归档', 'archived', ?)`).run(now);
	await assert.rejects(
		() => gw.ensureSession({ platform: 'qq', channelId: 'private:10002', chatType: 'private', targetId: '10002', title: '插件归档' }),
		/会话已归档/
	);

	// live 会话补设 agentTools
	db.prepare(`INSERT INTO chat_session (channel, channel_id, session_id, workspace_path, title, status, created_at)
		VALUES ('qq', 'private:10003', 's-live', '', '重启恢复', 'active', ?)`).run(now);
	const gotLive = await gw.ensureSession({ platform: 'qq', channelId: 'private:10003', chatType: 'private', targetId: '10003', title: '重启恢复' });
	assert.equal(gotLive.id, 's-live');
	assert.deepEqual(toolSets, [{ id: 's-live', list: ['tool:private:10003'] }]);

	// blocked 事件按 sessionId 兜底找回 retryEntry 并重试一次
	const retried = [];
	gw.dispatch = async (channelId, items, opts) => { retried.push({ channelId, items, opts }); };
	gw.bound.set('s-host-arch', { channel_id: 'private:10001' });
	gw.rememberRetryableTurn('msg-blocked-1', {
		kind: 'dispatch',
		sessionId: 's-host-arch',
		channelId: 'private:10001',
		items: [{ m: { text: '在吗' } }],
		backlog: [],
		inboxIds: [],
		dispatched: false,
		op: 'op-1'
	});
	gw.onSessionEvent({ id: 's-host-arch' }, { type: 'turn/end', data: { reason: { kind: 'blocked' } } });
	await new Promise((r) => setImmediate(r));
	assert.equal(retried.length, 1);
	assert.equal(retried[0].channelId, 'private:10001');
	assert.equal(retried[0].opts.retried, true);
	assert.equal(gw.retryableTurns.size, 0);

	// 2) SnowLuma onerror 未触发 onclose 也重连，且不重复调度
	class FakeWs {
		constructor() { this.closed = 0; }
		close() { this.closed++; this.onclose?.({ code: 1006, reason: '' }); }
	}
	const sl = new SnowLumaChannel({
		getConfig: () => ({ enabled: true, wsUrl: 'ws://127.0.0.1:3001' }),
		log: () => {},
		WebSocketImpl: FakeWs
	});
	let reconnectCalls = 0;
	sl.scheduleReconnect = () => { reconnectCalls++; };
	sl.stopped = false;
	sl.connect();
	const ws = sl.ws;
	ws.onerror({ message: 'ECONNREFUSED' });
	assert.equal(ws.closed, 1);
	assert.equal(reconnectCalls, 1);
	assert.match(sl.lastError, /ECONNREFUSED/);

	// 4) stripModelTags 剥除 round / goal_round
	assert.deepEqual(stripModelTags('<round>内部轮次</round>你好<goal_round>目标</goal_round>呀'), { text: '你好呀', changed: true });

	// 5) 显式 [语音] 不被 moodVoice 否决（即便 moodVoice 返回 false）
	const sent = [];
	gw.channel = { connected: true, send: async (ch, segs) => { sent.push({ ch, segs }); return { ok: true }; } };
	gw.moodVoice = () => false;
	gw.soul.profile = () => ({ mood: '累', tone: 'cold', voice: 0, delay: 0 });
	gw.bound.set('s-voice', { channel_id: 'private:10001', title: '语音测试', workspace_path: '' });
	await gw.sendReply('s-voice', { text: '[语音] 我在呢', images: [], op: 'op-v' });
	assert.equal(sent.length, 1);
	assert.equal(sent[0].segs[0].type, 'record');

	// 6) ASK_VOICE_RE 覆盖新表达且控制误伤
	for (const s of ['用语音告诉我', '语音喊我', '语音回答一下', '来条语音']) {
		assert.equal(askedForVoice([{ query: s }]), true, `应命中：${s}`);
	}
	for (const s of ['语音转文字功能怎么关', '我刚听了首歌']) {
		assert.equal(askedForVoice([{ query: s }]), false, `不应误伤：${s}`);
	}

	console.log('✓ #465 六项回归断言全部通过');
} finally {
	db.close();
}
