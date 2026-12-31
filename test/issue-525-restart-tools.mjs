/**
 * #525 回归测试：DSH 重启后宿主自行恢复旧鱼会话（绕过 setupAgent / ensureSession），
 * AgentVisibleTools 的 WeakMap 为空时仍须惰性解析条件工具可见性。
 *
 * 覆盖：
 * 1) 单元语义：无 fallback 向后兼容、fallback 过滤未注册名、显式 set(agent, []) 优先、不负缓存且配置实时生效
 * 2) 回退顺序与隔离：活跃鱼会话恢复、普通 DSH 会话返回空（#455）、retired/archived 行返回空、
 *    #534 活跃空槽 turn（channelId: ''）fail-closed 不回退、已过期 sessions 条目跳过、启动期 gateway 未就绪不负缓存、
 *    桌面打字轮（dshTyped、channelId: null）回退 sessions / active 行
 * 3) 真实插件装配（apply）：宿主直接用从未经过 setupAgent/ensureSession 的恢复 Agent 调 tools.get / getAll，
 *    校验条件工具恢复、isRestrictedNativeToolScope 一致性、普通 DSH / retired / archived / #534 空槽隔离；
 *    重启后真实 onSessionEvent 桌面打字仍拿回主人条件工具，turn/start 空槽仍 fail-closed，共享会话抖音轮不泄漏 QQ 主人工具
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-issue-525-');
process.env.DSH_HOME = home;
process.env.DSH_HOST_MODULES = '';

const { AgentVisibleTools, createAgentToolFallback } = await import('../lib/agent-tools.js');
const { buildChatToolWhen } = await import('../lib/index-tools.js');
const { createTurnSessionStore, createWebSearchFacade, scheduleStickerBackfill } = await import('../lib/index-turns.js');
const { isAwaitingTurnSource, resolveTurnChannel, isForeignActiveTurn } = await import('../lib/gateway-util.js');
const { isRestrictedNativeToolScope } = await import('../lib/gateway/host-compat.js');
const { openDatabase, insertChatSession, setChatSessionStatus, findChatSessionBySessionId } = await import('../lib/db.js');
const { apply, testHooks } = await import('../lib/index.js');

const ok = (msg) => console.log('✓', msg);
const MEMORY_TOOLS = ['remember', 'recall', 'forget', 'chat_search', 'memory_dossier'];
const MASTER_CONDITIONAL = [
	...MEMORY_TOOLS,
	'send_elsewhere',
	'say_in_group',
	'send_file_to_qq',
	'scheduled_tasks_list',
	'scheduled_tasks_update'
];

// ── 1) AgentVisibleTools 单元语义 ──
{
	// 无 fallback 时保持向后兼容：未 set 的 Agent 返回 []
	const plain = new AgentVisibleTools();
	plain.register({ name: 'remember' });
	const cold = { id: 'cold-plain' };
	assert.deepEqual(plain.namesFor(cold), []);
	assert.equal(plain.get('remember', cold), undefined);
	assert.deepEqual(plain.getAll(cold), []);
	assert.equal(plain.get('remember')?.name, 'remember', '无 scope 全局视图保持可见');
	assert.deepEqual(plain.getAll().map((d) => d.name), ['remember']);

	// 带 fallback：未注册工具名被过滤；显式 set(agent, []) 优先于 fallback；不负缓存且跟随动态配置
	let dynamicNames = [];
	const reg = new AgentVisibleTools({
		fallbackNames: (agent) => (agent.id === 'fish-dyn' ? [...dynamicNames, 'not_registered'] : [])
	});
	reg.register({ name: 'remember' });
	reg.register({ name: 'fish_search' });

	const dyn = { id: 'fish-dyn' };
	assert.deepEqual(reg.namesFor(dyn), [], '启动期空结果不抛错');
	assert.equal(reg.get('remember', dyn), undefined);
	dynamicNames = ['remember', 'fish_search'];
	assert.deepEqual(reg.namesFor(dyn).sort(), ['fish_search', 'remember'], '不负缓存空集，动态变化即时可见');
	assert.equal(reg.get('not_registered', dyn), undefined, '未注册名字被过滤');
	assert.deepEqual(reg.getAll(dyn).map((d) => d.name).sort(), ['fish_search', 'remember']);

	// 配置关闭后即时消失
	dynamicNames = ['remember'];
	assert.deepEqual(reg.namesFor(dyn), ['remember'], '不写入 WeakMap，配置关闭后即时生效');

	// 显式 set(agent, []) 覆盖 fallback
	reg.set(dyn, []);
	assert.deepEqual(reg.namesFor(dyn), [], '显式 set(agent, []) 必须压过 fallback');
	assert.equal(reg.get('remember', dyn), undefined);
	assert.deepEqual(reg.getAll(dyn), []);

	// 非对象 scope 安全返回空
	assert.deepEqual(reg.namesFor(null), []);
	ok('AgentVisibleTools：兼容默认空行为、过滤未注册名、不负缓存、显式 set([]) 优先');
}

// ── 2) createAgentToolFallback 回退顺序与边界 ──
{
	const db = openDatabase();
	try {
		const now = Date.now();
		insertChatSession(db, { channel: 'qq', channelId: 'private:10001', sessionId: 's-retired', workspacePath: '', title: '旧会话', nowMs: now });
		setChatSessionStatus(db, 's-retired', 'retired');
		insertChatSession(db, { channel: 'qq', channelId: 'private:10001', sessionId: 's-archived', workspacePath: '', title: '归档会话', nowMs: now });
		setChatSessionStatus(db, 's-archived', 'archived');
		insertChatSession(db, { channel: 'qq', channelId: 'private:10001', sessionId: 's-expired', workspacePath: '', title: '轮末过期', nowMs: now });
		setChatSessionStatus(db, 's-expired', 'retired');
		insertChatSession(db, { channel: 'qq', channelId: 'private:10001', sessionId: 's-active', workspacePath: '', title: '主人', nowMs: now });
		db.prepare(`INSERT INTO chat_session (channel, channel_id, session_id, workspace_path, title, created_at, status)
			VALUES ('qq', 'private:10001', 's-empty-slot', '', '共享空槽', ?, 'active')`).run(now);
		assert.equal(findChatSessionBySessionId(db, 's-active')?.status, 'active');
		assert.equal(findChatSessionBySessionId(db, 's-empty-slot')?.status, 'active');

		let gw = null;
		const sessions = new Map();
		const fallback = createAgentToolFallback({
			getGateway: () => gw,
			sessions,
			db,
			findSessionById: findChatSessionBySessionId,
			getVisibleToolNames: () => (ch) => (ch === 'private:10001' ? ['remember', 'send_elsewhere'] : ch === 'douyin:peer' ? ['remember'] : [])
		});
		const reg = new AgentVisibleTools({ fallbackNames: fallback });
		reg.register({ name: 'remember' });
		reg.register({ name: 'send_elsewhere' });

		// 启动期 gateway 尚未赋值：返回 [] 且不负缓存
		const active = { id: 's-active' };
		assert.deepEqual(reg.namesFor(active), []);
		gw = { turns: new Map() };
		assert.deepEqual(reg.namesFor(active).sort(), ['remember', 'send_elsewhere'], 'gateway 就绪后立刻恢复');

		// 普通 DSH 会话返回 []
		assert.deepEqual(reg.namesFor({ id: 'ordinary-dsh' }), []);
		assert.deepEqual(reg.namesFor({}), []);

		// retired / archived 不恢复
		assert.deepEqual(reg.namesFor({ id: 's-retired' }), []);
		assert.deepEqual(reg.namesFor({ id: 's-archived' }), []);

		// #534 活跃空槽（channelId: ''）fail-closed，即使 sessions 与 DB 均指向 QQ 主人也不能回退
		sessions.set('s-empty-slot', { channelId: 'private:10001' });
		gw.turns.set('s-empty-slot', { channelId: '' });
		assert.deepEqual(reg.namesFor({ id: 's-empty-slot' }), [], '#534 空槽不得泄漏主人通道工具');

		// turn/start 空槽 channelId 为 null 且未桌面打字：同样 fail-closed
		gw.turns.set('s-empty-slot', { channelId: null });
		assert.deepEqual(reg.namesFor({ id: 's-empty-slot' }), [], '#534 turn/start 空槽（channelId: null）不得回退');

		// 共享会话活跃轮为抖音时按活跃轮通道走，不拿 DB 的 QQ 主人通道
		gw.turns.set('s-empty-slot', { channelId: 'douyin:peer' });
		assert.deepEqual(reg.namesFor({ id: 's-empty-slot' }), ['remember']);

		// 重启后桌面打字：liveTurn.channelId 仍为 null，但 dshTyped 必须回退 active 行
		gw.turns.set('s-active', { channelId: null, dshTyped: true });
		assert.deepEqual(reg.namesFor(active).sort(), ['remember', 'send_elsewhere'], '#525 桌面打字轮应回退主人通道工具');
		gw.turns.delete('s-active');

		// 已过期 sessions 条目跳过，改看 DB（s-expired 已 retired -> []）
		sessions.set('s-expired', { channelId: 'private:10001', expiredAtTurnEnd: now });
		assert.deepEqual(reg.namesFor({ id: 's-expired' }), [], 'expiredAtTurnEnd 条目不得继续生效');

		// 未过期 sessions 条目（且无活跃轮）可生效
		sessions.set('s-session-hit', { channelId: 'douyin:peer' });
		assert.deepEqual(reg.namesFor({ id: 's-session-hit' }), ['remember']);
		ok('createAgentToolFallback：覆盖启动时序、#455 隔离、retired/archived、#534 空槽与过期 sessions');
	} finally {
		db.close();
	}
}

// ── 3) 真实插件 apply 接线：宿主恢复 Agent 绕过 setupAgent / ensureSession ──
{
	const globals = new Map();
	const includes = [];
	const hostTools = {
		register(def) { globals.set(def.name, def); return () => globals.delete(def.name); },
		include(source) { includes.push(source); return () => includes.splice(includes.indexOf(source), 1); },
		getAll(scope) {
			return [...globals.values(), ...includes.flatMap((src) => src.getAll(scope))];
		},
		get(name, scope) {
			return this.getAll(scope).find((def) => def.name === name);
		},
		guard() { return () => {}; }
	};
	const effects = [];
	const ctx = {
		logger: { info() {}, warn() {}, error(msg) { throw new Error(msg); } },
		effect(fn) { effects.push(fn()); return () => {}; },
		get(name) {
			if (name === 'agents') return {};
			if (name === 'workspaceRegistry') return {};
			return undefined;
		},
		tools: hostTools,
		systemPrompt: { section() { return () => {}; }, context() { return () => {}; } },
		on() { return () => {}; },
		webServer: { register() { return () => {}; } }
	};

	await apply(ctx, { masterQqUin: '10001', update: { enabled: false }, backup: { enabled: false } });
	try {
		const gw = testHooks.gateway;
		assert.ok(gw?.agentTools instanceof AgentVisibleTools, '真实插件挂入了 AgentVisibleTools');
		const now = Date.now();
		insertChatSession(gw.db, { channel: 'qq', channelId: 'private:10001', sessionId: 'fish-soul-restart-retired', workspacePath: '', title: '已退役', nowMs: now });
		setChatSessionStatus(gw.db, 'fish-soul-restart-retired', 'retired');
		insertChatSession(gw.db, { channel: 'qq', channelId: 'private:10001', sessionId: 'fish-soul-restart-archived', workspacePath: '', title: '已归档', nowMs: now });
		setChatSessionStatus(gw.db, 'fish-soul-restart-archived', 'archived');
		insertChatSession(gw.db, { channel: 'qq', channelId: 'private:10001', sessionId: 'fish-soul-restart-master', workspacePath: '', title: '主人', nowMs: now });
		insertChatSession(gw.db, { channel: 'qq', channelId: 'group:777', sessionId: 'fish-soul-restart-group', workspacePath: '', title: '群聊', nowMs: now });
		gw.db.prepare(`INSERT INTO chat_session (channel, channel_id, session_id, workspace_path, title, created_at, status)
			VALUES ('qq', 'private:10001', 'fish-soul-restart-empty-slot', '', '空槽', ?, 'active')`).run(now);
		gw.db.prepare(`INSERT INTO chat_session (channel, channel_id, session_id, workspace_path, title, created_at, status)
			VALUES ('qq', 'private:10001', 'fish-soul-restart-shared', '', '共享主人', ?, 'active')`).run(now);
		assert.equal(findChatSessionBySessionId(gw.db, 'fish-soul-restart-master')?.status, 'active');
		assert.equal(findChatSessionBySessionId(gw.db, 'fish-soul-restart-empty-slot')?.status, 'active');
		assert.equal(findChatSessionBySessionId(gw.db, 'fish-soul-restart-shared')?.status, 'active');
		// 重启恢复：bound 从 active chat_session 填回，但不走 setupAgent / ensureSession
		for (const sid of ['fish-soul-restart-master', 'fish-soul-restart-empty-slot', 'fish-soul-restart-shared']) {
			gw.bound.set(sid, findChatSessionBySessionId(gw.db, sid));
		}
		gw.turns.set('fish-soul-restart-empty-slot', { channelId: '' });

		const restoredMaster = { id: 'fish-soul-restart-master' };
		const restoredGroup = { id: 'fish-soul-restart-group' };
		const restoredRetired = { id: 'fish-soul-restart-retired' };
		const restoredArchived = { id: 'fish-soul-restart-archived' };
		const restoredEmptySlot = { id: 'fish-soul-restart-empty-slot' };
		const restoredShared = { id: 'fish-soul-restart-shared' };
		const ordinaryDesktop = { id: 'ordinary-desktop-session' };

		// 主人私聊恢复：未调 setupAgent / ensureSession，全部预期条件工具均可见
		assert.deepEqual(gw.agentTools.namesFor(restoredMaster).sort(), [...MASTER_CONDITIONAL].sort());
		for (const name of MASTER_CONDITIONAL) {
			assert.ok(hostTools.get(name, restoredMaster), `宿主重启恢复的主人会话看得到 ${name}`);
		}
		assert.deepEqual(
			hostTools.getAll(restoredMaster).map((d) => d.name).filter((n) => MASTER_CONDITIONAL.includes(n)).sort(),
			[...MASTER_CONDITIONAL].sort()
		);

		// 群聊恢复：只见记忆工具，不见主人私聊工具
		assert.deepEqual(gw.agentTools.namesFor(restoredGroup).sort(), [...MEMORY_TOOLS].sort());
		assert.equal(hostTools.get('send_elsewhere', restoredGroup), undefined);
		assert.equal(hostTools.get('say_in_group', restoredGroup), undefined);

		// 隔离：普通 DSH、retired、archived、#534 空槽全部为空
		for (const [label, agent] of [
			['普通 DSH 会话', ordinaryDesktop],
			['retired 会话', restoredRetired],
			['archived 会话', restoredArchived],
			['#534 空槽活跃轮', restoredEmptySlot]
		]) {
			assert.deepEqual(gw.agentTools.namesFor(agent), [], `${label} 必须返回 []`);
			for (const name of MASTER_CONDITIONAL) {
				assert.equal(hostTools.get(name, agent), undefined, `${label} 看不到 ${name}`);
			}
		}

		// isRestrictedNativeToolScope 与惰性 namesFor 一致
		const restrictedTools = {
			getAll(scope) {
				if (scope === undefined) return hostTools.getAll(undefined);
				return [{ name: 'web_search' }, { name: 'web_fetch' }];
			}
		};
		assert.equal(isRestrictedNativeToolScope(restrictedTools, restoredMaster, { agentTools: gw.agentTools }), true, '恢复的鱼会话应被识别出原生白名单过滤了记忆工具');
		assert.equal(isRestrictedNativeToolScope(restrictedTools, ordinaryDesktop, { agentTools: gw.agentTools }), false, '普通 DSH 会话不得误报');

		// #525：重启后桌面端在恢复会话里打字。真实 onSessionEvent 会 turnState 出 channelId: null 且 dshTyped: true
		gw.onSessionEvent({ id: 'fish-soul-restart-master' }, { type: 'user/message', data: { message: { id: 'desktop-1', source: { kind: 'user' } } } });
		const desktopTurn = gw.turns.get('fish-soul-restart-master');
		assert.equal(desktopTurn?.dshTyped, true, '桌面打字必须把活跃轮标成 dshTyped');
		assert.equal(desktopTurn?.channelId, null, '桌面打字不得凭空写入通道');
		assert.deepEqual(gw.agentTools.namesFor(restoredMaster).sort(), [...MASTER_CONDITIONAL].sort(), '重启后桌面打字仍应拿回主人条件工具');
		for (const name of MASTER_CONDITIONAL) {
			assert.ok(hostTools.get(name, restoredMaster), `重启后桌面打字的主人会话看得到 ${name}`);
		}
		assert.deepEqual(
			hostTools.getAll(restoredMaster).map((d) => d.name).filter((n) => MASTER_CONDITIONAL.includes(n)).sort(),
			[...MASTER_CONDITIONAL].sort()
		);

		// #534：真实 turn/start 空槽（channelId: null、未桌面打字）仍 fail-closed
		gw.turns.delete('fish-soul-restart-empty-slot');
		gw.onSessionEvent({ id: 'fish-soul-restart-empty-slot' }, { type: 'turn/start', data: {} });
		const emptyStart = gw.turns.get('fish-soul-restart-empty-slot');
		assert.equal(emptyStart?.channelId, null, 'turn/start 空槽 channelId 应为 null');
		assert.notEqual(emptyStart?.dshTyped, true, 'turn/start 空槽不得标成桌面打字');
		assert.deepEqual(gw.agentTools.namesFor(restoredEmptySlot), [], '#534 turn/start 空槽必须返回 []');
		for (const name of MASTER_CONDITIONAL) {
			assert.equal(hostTools.get(name, restoredEmptySlot), undefined, `#534 turn/start 空槽看不到 ${name}`);
		}

		// 共享主人会话上的活跃抖音轮：只给抖音通道工具，不泄漏 QQ 主人私聊工具
		gw.onSessionEvent({ id: 'fish-soul-restart-shared' }, { type: 'user/message', data: { message: { id: 'dy-1', source: { kind: 'fish-soul/douyin', channelId: 'douyin:Alice' } } } });
		const douyinTurn = gw.turns.get('fish-soul-restart-shared');
		assert.equal(douyinTurn?.channelId, 'douyin:Alice');
		assert.notEqual(douyinTurn?.dshTyped, true);
		const sharedNames = gw.agentTools.namesFor(restoredShared);
		assert.ok(MEMORY_TOOLS.every((name) => sharedNames.includes(name)), '抖音轮应保留记忆工具');
		for (const name of ['send_elsewhere', 'say_in_group', 'send_file_to_qq']) {
			assert.equal(sharedNames.includes(name), false, `抖音轮不得泄漏 QQ 主人工具 ${name}`);
			assert.equal(hostTools.get(name, restoredShared), undefined, `抖音轮宿主看不到 ${name}`);
		}

		// 显式 set(agent, []) 仍压过真实插件回退
		gw.agentTools.set(restoredMaster, []);
		assert.deepEqual(gw.agentTools.namesFor(restoredMaster), []);
		assert.equal(hostTools.get('remember', restoredMaster), undefined);
		ok('真实 apply 装配：重启恢复的主人/群会话惰性拿回条件工具，隔离与 isRestrictedNativeToolScope 一致');
	} finally {
		for (const dispose of effects.reverse()) {
			try { await dispose(); } catch { /* 测试收尾忽略清理异常 */ }
		}
	}
}

// ── 3. 统一 turns / dshTyped 判据（gateway-util + buildChatToolWhen 接线）────────
{
	assert.equal(isAwaitingTurnSource(undefined), false);
	assert.equal(isAwaitingTurnSource({ channelId: null, dshTyped: false }), true);
	assert.equal(isAwaitingTurnSource({ channelId: '', dshTyped: false }), true);
	assert.equal(isAwaitingTurnSource({ channelId: null, dshTyped: true }), false);
	assert.equal(isAwaitingTurnSource({ channelId: 'private:10001', dshTyped: false }), false);

	assert.equal(resolveTurnChannel({
		liveTurn: { channelId: null, dshTyped: false },
		session: { channelId: 'private:10001' },
		row: { status: 'active', channel_id: 'private:10001' }
	}), '', '#534 非桌面空槽必须 fail-closed');
	assert.equal(resolveTurnChannel({
		liveTurn: { channelId: null, dshTyped: true },
		session: { channelId: 'private:10001', expiredAtTurnEnd: 1 },
		row: { status: 'active', channel_id: 'private:10001' },
		requireActiveStatus: true
	}), 'private:10001', '桌面打字轮回退到活跃绑定行');
	assert.equal(resolveTurnChannel({
		liveTurn: { channelId: null, dshTyped: true },
		row: { status: 'archived', channel_id: 'private:10001' },
		requireActiveStatus: true
	}), '', '已归档行不得被 requireActiveStatus 放行');

	assert.equal(isForeignActiveTurn({ dshTyped: true, channelId: null }, 'private:10001'), true);
	assert.equal(isForeignActiveTurn({ dshTyped: true, channelId: null }, 'private:10001', { blockDshTyped: false }), false);
	assert.equal(isForeignActiveTurn({ proactive: true, channelId: 'private:10001' }, 'private:10001', { blockProactive: true }), true);
	assert.equal(isForeignActiveTurn({ fromUs: true, channelId: 'private:10001' }, 'private:10001', { blockFromUs: true }), true);
	assert.equal(isForeignActiveTurn({ channelId: 'douyin:Alice' }, 'private:10001'), true);
	assert.equal(isForeignActiveTurn({ channelId: 'private:10001' }, 'private:10001'), false);

	// 老宿主 when 路径（buildChatToolWhen -> agentChannelFor）与 #534 空槽 / #525 桌面打字语义一致
	const turns = new Map();
	const sessions = new Map([['s1', { channelId: 'private:10001' }]]);
	const { toolWhen } = buildChatToolWhen({
		getGateway: () => ({
			turns,
			chatForSession: (id) => (id === 's1' ? { channel_id: 'private:10001' } : null),
			isMasterPrivateChat: (cid) => cid === 'private:10001',
			isMasterChannel: (cid) => cid === 'private:10001'
		}),
		sessions,
		getConfig: () => ({}),
		webConfig: () => ({ enabled: false }),
		RELAY_TOOL: 'send_elsewhere',
		RELAY_FRIEND_TOOL: 'relay_to_friend',
		SAY_IN_GROUP_TOOL: 'say_in_group',
		QQ_FILE_TOOL: 'send_file_to_qq',
		DOUYIN_VIDEO_TOOL: 'douyin_video',
		DOUYIN_NOTE_TOOL: 'douyin_note',
		OWN_WEB_TOOL: 'own_web',
		MEMORY_TOOLS: ['remember']
	});
	turns.set('s1', { channelId: null, dshTyped: false });
	assert.equal(toolWhen.remember({ agent: { id: 's1' } }), false, 'agentChannelFor 在 #534 空槽下必须 fail-closed');
	turns.set('s1', { channelId: null, dshTyped: true });
	assert.equal(toolWhen.remember({ agent: { id: 's1' } }), true, 'agentChannelFor 在桌面打字轮下应放行');
	ok('统一 turns/dshTyped 判据：isAwaitingTurnSource / resolveTurnChannel / isForeignActiveTurn / buildChatToolWhen 一致');
}

// ── 4. lib/index-turns.js 拆出模块接线与隔离契约 ───────────────────────────
{
	const db = openDatabase();
	const turns = new Map();
	const store = createTurnSessionStore({
		db,
		clock: { now: () => Date.now() },
		getGateway: () => ({ turns, chatForSession: () => ({ channel_id: 'private:10001', workspace_path: home }), workspacePath: () => home }),
		embedder: null,
		embeddingCfg: () => ({ enabled: false }),
		retrievalCfg: () => ({ channelScope: 'session' }),
		journal: { recent: () => [], lastSpokeAt: () => 0, add: () => {} },
		life: { surfacePendingFor: () => [] },
		getDiary: () => null,
		memoryScopeChannelId: () => '',
		ownerOf: () => 'unknown',
		UNKNOWN_OWNER: 'unknown',
		hasMountedSection: () => true
	});
	turns.set('s-turn', { channelId: null, dshTyped: false });
	assert.equal(store.sessionFor('s-turn')?._awaitingTurnSource, true, 'index-turns sessionFor 在空槽期必须 fail-closed');
	turns.set('s-turn', { channelId: null, dshTyped: true });
	assert.equal(store.sessionFor('s-turn')?.channelId, 'private:10001', 'index-turns sessionFor 在桌面打字轮回退到绑定通道');
	assert.equal(store.recallInfo('s-turn').miss, 'noSession');

	const web = createWebSearchFacade({
		ctx: { tools: { get: () => undefined } },
		db,
		getConfig: () => ({ tools: { web: { enabled: false, provider: 'host', perDay: 5 } } }),
		getGateway: () => null,
		getWebFetch: () => null,
		OWN_WEB_TOOL: 'fish_search'
	});
	assert.equal(web.hostWebState(), 'unknown');
	assert.equal(web.webToolsReady(), false);

	let effectRegistered = false;
	scheduleStickerBackfill({
		ctx: { effect: (fn) => { effectRegistered = true; const stop = fn(); stop(); } },
		db,
		stickersBox: { backfillTags: async () => ({ tagged: 0, skipped: 0, total: 0 }) },
		getGateway: () => null,
		embeddingCfg: () => ({ enabled: false }),
		visionTag: () => {},
		embedder: null,
		log: () => {},
		delayMs: 60_000
	});
	assert.equal(effectRegistered, true, 'scheduleStickerBackfill 应向 ctx.effect 注册可释放定时器');
	db.close();
	ok('lib/index-turns.js 拆出工厂单测与接线契约通过');
}

console.log('\n#525 重启恢复条件工具可见性：全部通过');
