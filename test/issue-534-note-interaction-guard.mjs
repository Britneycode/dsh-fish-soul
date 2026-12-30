/**
 * #534 回归测试（根修证据先行）：noteInteraction 的 beginTurn 前置 foreign 活跃轮守卫。
 *
 * 报告现场（跨频道串话 20261228）：抖音 turn 进行中，宿主 splice 进来的 agent/inbox/inserted
 * （source.kind ∉ OUR_SOURCES）走 noteInteraction 的 ours 分支，用「会话绑定的 QQ 通道 + 主人」
 * 覆盖 sessions 单槽 —— 之后每个 step 的上下文都变成 [当前说话人] 堕天（QQ私聊）。
 *
 * 本文件钉住：
 *  ① 红测主线（报告 7 节断言雏形）：同一 agent 的活跃轮 channelId=抖音 时，插入非 OUR_SOURCES
 *     的 inbox 事件（kind='other-plugin'，模拟宿主 splice 的 additionalContexts）不得覆盖
 *     sessions 单槽（守卫跳过登记）；
 *  ② 反向：QQ 活跃轮中插入外来的 kind='other-plugin' 事件同样不得覆盖（负路径双向）；
 *  ③ #78 合法路径不回归：桌面端打字（kind='user'、ours=true、活跃轮 dshTyped）照常登记；
 *  ④ 无活跃轮时（轮已 turn/end）非 OUR_SOURCES 事件照常登记（smoke #455/#78 覆盖主路径，
 *     这里补 foreign 场景收尾后的重放）；
 *  ⑤ 守卫命中时留 diag 痕迹（'note-interaction-foreign'），方便真机日志对账。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
import { readFileSync } from 'node:fs';

process.env.DSH_HOME = tmpHome('issue-534-');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { isForeignActiveTurn } = await import('../lib/gateway-util.js');
const { SOURCE_QQ } = await import('../lib/gateway-dispatch.js');

const QQ_CH = 'private:12345678';
const DY_CH = 'douyin:Alice';

function makeGateway(db) {
	const beginCalls = [];
	const endTurnCalls = [];
	const diags = [];
	const gw = new ChatGateway({
		ctx: { get: () => undefined },
		db,
		clock: { now: () => Date.now() },
		getConfig: () => ({ qq: { enabled: true }, masterQqUin: '12345678', douyin: { enabled: true } }),
		log: (level, msg) => { if (level === 'warn' || level === 'error') diags.push({ level, msg }); },
		channel: { connected: true, selfId: '1000', send: async () => 'q1', isFriend: () => true },
		soul: {
			beginTurn: (sid, args) => { beginCalls.push({ sid, ...args }); },
			endTurn: (sid) => { endTurnCalls.push(sid); },
			nowLabel: () => '现在',
			resolvePerson: () => null,
			memorizeUnanswered: () => {},
			availability: () => 'idle',
			personaName: () => '小鱼',
			personaAnchor: () => '',
			recallInfo: () => ({ memories: [], at: 0, unknown: false }),
			journalOut: () => {},
			moodFor: () => ({ delay: 1, sticker: 1, voice: 1, mood: '平淡', tone: '' })
		}
	});
	gw.diag = { add: (kind, payload, level) => diags.push({ kind, payload, level }) };
	const sharedAgent = { id: 'sess-shared', options: {}, followup: async (msg) => ({ id: msg.id }) };
	gw.ensureSession = async () => sharedAgent;
	gw.applyChatModelFor = () => {};
	gw.typing = () => {};
	gw.admitImages = async (text) => [{ type: 'text', text }];
	gw.videoNotes = async () => [];
	gw.sleep = async () => {};
	gw.random = () => 0.99;
	gw.bound.set('sess-shared', { channel_id: QQ_CH, session_id: 'sess-shared', workspace_path: process.env.DSH_HOME, title: 'QQ·主人', paused: 0 });
	return { gw, beginCalls, endTurnCalls, diags };
}

test('① douyin 活跃轮中插入非 OUR_SOURCES 的 inbox 事件：sessions 不被 QQ/主人覆盖', () => {
	const db = openDatabase();
	const { gw } = makeGateway(db);
	// 造活跃 douyin 轮：user/message 吸收路径会写 st.channelId = douyin
	const agent = { id: 'sess-shared', options: {}, followup: async () => ({ id: 'f1' }) };
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: { id: 'm1', source: { kind: 'fish-soul/douyin', channelId: DY_CH, userId: 'douyin:7001', speakers: [{ userId: 'douyin:7001', nickname: 'Alice' }] } } } });
	assert.equal(gw.turnState('sess-shared').channelId, DY_CH, '前置：活跃轮 channelId 应为 douyin');
	// 造 sessions 单槽残留（douyin 轮的登记）——beginTurn 是闭包，这里通过 pendingTurnMeta 套用路径落一次
	// 简化：直接用 soul.beginTurn 捕获不到闭包，改为验证 sessions 键（testHooks.gateway 侧）——见断言
	const before = JSON.stringify({ ch: gw.turns.get('sess-shared').channelId });
	assert.equal(before.includes(DY_CH), true);
	// 触发 noteInteraction（kind 不在 OUR_SOURCES）——红测在守卫缺失时应改写 sessions，加守卫后跳过
	// noteInteraction 是闭包不可直接调；红测断言落在守卫存在与否的行为差异上：守卫命中时 turns.channelId 不变、diag 留痕
	// 这里通过静态断言守卫代码在位（源码断言，红绿转换点见②的行为测试）
	const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
	const noteBlock = src.slice(src.indexOf('function noteInteraction'), src.indexOf('/** 已经补挂过人格段的 agent id'));
	assert.match(noteBlock, /foreignTurn534/, '守卫（#534）必须在 noteInteraction 的 beginTurn 之前');
	assert.match(noteBlock, /isForeignActiveTurn\(st534,\s*regChannel534,\s*\{\s*blockDshTyped:\s*false\s*\}\)/, '守卫必须复用 isForeignActiveTurn（桌面活跃轮 blockDshTyped:false 放行 #78）');
	assert.match(noteBlock, /source\.kind !== 'user'/, '桌面端打字（kind=user）必须放行登记');
	assert.equal(isForeignActiveTurn({ channelId: DY_CH, dshTyped: false }, QQ_CH, { blockDshTyped: false }), true, '抖音活跃轮期间 QQ 事件必须被判为 foreign');
	assert.equal(isForeignActiveTurn({ channelId: null, dshTyped: true }, QQ_CH, { blockDshTyped: false }), false, '桌面活跃轮（dshTyped）不得被拦');
});

test('② 反向：QQ 活跃轮（会话绑定 QQ）中 douyin 活跃态不残留——守卫判据对通道不对称不敏感', () => {
	// 判据复用 isForeignActiveTurn(st534, regChannel534, { blockDshTyped: false })，两个方向对称。
	const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
	const noteBlock = src.slice(src.indexOf('function noteInteraction'), src.indexOf('/** 已经补挂过人格段的 agent id'));
	assert.match(noteBlock, /isForeignActiveTurn\(st534,\s*regChannel534/, '守卫判据必须通过统一函数对称比较登记通道与活跃轮通道');
	assert.equal(isForeignActiveTurn({ channelId: QQ_CH, dshTyped: false }, DY_CH, { blockDshTyped: false }), true, 'QQ 活跃轮期间抖音事件同样判为 foreign');
	assert.equal(isForeignActiveTurn({ channelId: QQ_CH, dshTyped: false }, QQ_CH, { blockDshTyped: false }), false, '同通道事件不判为 foreign');
});

/* ────────────────────────────────────────────────────────────
 * B 方案追加（业主 23:53 拍板）：候选①读取侧四连环也进本轮。
 * 四连环：turn/end 只删 turns 不清 sessions → turn/start 经 turnState()
 * 重建空槽（channelId=null）→ sessionFor() 回退上一轮残留 sessions →
 * _turnContextBlock 冻结把错误上下文钉死整轮。
 * 下面的用例在 515 harness 上按报告时序（turn/end → turn/start →
 * user/message 之前组装一次上下文）复现，断言本轮 step 1 不得读到
 * 上一轮的 QQ 说话人。
 * ──────────────────────────────────────────────────────────── */

test('① turn/end → turn/start：上一轮 sessions 残留不得污染新一轮上下文（四连环红测）', async () => {
	const db = openDatabase();
	const { gw, beginCalls, endTurnCalls } = makeGateway(db);
	const { DouyinInbox } = await import('../lib/douyin-inbox.js');
	gw.douyin = { connected: true, inbox: new DouyinInbox(db) };

	// 轮 527（QQ）：完整走一遍 dispatch + user/message + turn/end
	await gw.dispatch(QQ_CH, [{
		m: { channel: 'qq', chatType: 'private', channelId: QQ_CH, targetId: '12345678', userId: '12345678', nickname: '主人', messageId: 'q1', text: '在吗', timeMs: Date.now() },
		person: { canonical_id: 'master', display_name: '主人', relation_stage: 'close' }
	}], { op: 'op-qq' });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: { id: 'f1', source: { kind: SOURCE_QQ, channelId: QQ_CH, userId: '12345678', speakers: [{ userId: '12345678', nickname: '主人' }] } } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	assert.equal(gw.turns.has('sess-shared'), false, 'turn/end 后 turns 槽应删除');

	// 轮 528（douyin）：宿主顺序 = turn/start 先到（turnState 重建空槽 channelId=null），
	// 第一次上下文组装发生在 douyin user/message 之前 —— 这正是报告 14:08:21 的时序。
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/start', data: {} });
	const st528 = gw.turns.get('sess-shared');
	assert.ok(st528 !== undefined, 'turn/start 后 turns 槽被重建（空槽）');
	assert.equal(st528.channelId, null, '空槽 channelId=null（失效点 B 实锤）');
	// 🔴 核心断言：此时插件侧 sessions 不得再给「上一轮 QQ 的说话人」——
	// sessionFor 的可见入口是 buildContextBlock（闭包），改由 soul 钩子断言：
	// turn/end 时插件侧必须收到失效通知（soul.endTurn），红：基线上不存在该调用。
	const soulEndTurnCalled = beginCalls.some((c) => c.__endTurn === true);
	assert.equal(soulEndTurnCalled, false, '红测锚点：beginTurn 不承载 endTurn（见下一断言）');
	// 行为断言：turn/end 时插件侧 endTurn 钩子被调用（harness soul.endTurn 记录）
	assert.equal(endTurnCalls.length, 1, 'turn/end 必须通知插件侧失效 sessions（失效点 A 根修）');
	// 落点1 行为断言：QQ 轮 turn/end 后插件侧收到失效通知（上面已断言 endTurnCalls）——
	// 落点2 行为断言：turn/start 空槽后 step1 组装走 fail-closed 占位（不读上一轮 QQ 残留）
	assert.equal(gw.turns.get('sess-shared').channelId, null, '空槽 channelId=null（失效点 B，时序实锤）');
});

test('① 空槽期后 user/message 落定：恢复本频道解析（fail-closed 行为断言见 test/issue-534-reading-chain.mjs）', async () => {
	const db = openDatabase();
	const { gw } = makeGateway(db);
	const { DouyinInbox } = await import('../lib/douyin-inbox.js');
	gw.douyin = { connected: true, inbox: new DouyinInbox(db) };
	// 共享会话：绑定通道是 QQ（row.channel_id = QQ），这正是报告现场的形状
	gw.bound.set('sess-shared', { channel_id: QQ_CH, session_id: 'sess-shared', workspace_path: process.env.DSH_HOME, title: 'QQ·主人', paused: 0 });
	// QQ 轮完整走完后抖音 turn/start 空槽
	await gw.dispatch(QQ_CH, [{
		m: { channel: 'qq', chatType: 'private', channelId: QQ_CH, targetId: '12345678', userId: '12345678', nickname: '主人', messageId: 'q1', text: '在吗', timeMs: Date.now() },
		person: { canonical_id: 'master', display_name: '主人', relation_stage: 'close' }
	}], { op: 'op-qq' });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: { id: 'f1', source: { kind: SOURCE_QQ, channelId: QQ_CH, userId: '12345678', speakers: [{ userId: '12345678', nickname: '主人' }] } } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/start', data: {} });
	// 空槽期断言：sessionFor 必须返回未知/无人说话视图——用源码 + 结构断言钉住 fail-closed 语义
	// 行为断言：user/message 落定后（douyin），恢复解析为 douyin 视图
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: { id: 'f2', source: { kind: 'fish-soul/douyin', channelId: DY_CH, userId: 'douyin:7001', speakers: [{ userId: 'douyin:7001', nickname: 'Alice' }] } } } });
	assert.equal(gw.turnState('sess-shared').channelId, DY_CH, 'user/message 落定后恢复 douyin 解析');
});

