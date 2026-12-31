// 宿主 0.3.0-rc.1 工具面适配：
//   ① `ctx.tools.register(def, { when })` 的 when 被宿主移除 ⇒ 条件可见性改由「每个 Agent 能看到哪些工具」表达；
//   ② `ctx.tools.definitions()` / `.list()` 被移除 ⇒ 工具名改从 `ctx.tools.getAll(scope)` 读；
//   ③ `restrict({ allow })` 只认「继承来的」工具名，名字不认识就抛错 ⇒ 会话直接建不出来。
//
// 本文件里的 FakeHostTools 是宿主 ctx.tools 的替身，语义逐条照抄 asar 里的宿主源码
// （`D:/App/deepseek harness/resources/app.asar` → dsh/node_modules/@deepseek-ai/dsh-tools/src/index.ts）：
//   · 工具按作用域分层：全局层 + 每个作用域自己的一层（dsh-scope/src/store.ts 的 ScopedLayers）
//   · visible(scope) = 继承来的（全局层）经过各层 restriction 过滤 + **自己作用域的注册项不受 restriction**
//   · restrict({ allow }) 的名字必须来自「继承来的」工具；不认识就抛错（index.ts:290-295）
//   · include(来源) 的来源按查看作用域解析（getAll(scope) / get(name, scope)）
//   · 宿主 setup 回调的签名是 `(agentCtx, agent)`（dsh-agent/src/index.ts:55-58）⇒ agent 就是作用域键
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-host-030-tools-');

const { ChatGateway } = await import('../lib/gateway.js');
const { AgentVisibleTools } = await import('../lib/agent-tools.js');
const { registerExtraTools, buildChatToolWhen, registerToolGuard } = await import('../lib/index-tools.js');
const { openDatabase } = await import('../lib/db.js');
const { VirtualClock } = await import('../lib/clock.js');
const { platformOf, splitChannelId } = await import('../lib/gateway-util.js');

const ok = (m) => console.log('✓', m);

/** 宿主 ctx.tools 的替身（语义见文件头）。 */
class FakeHostTools {
	constructor() {
		this.globalRegs = new Map();
		this.presetRegs = new Map();
		this.globalIncludes = [];
		this.layers = new Map();
		this.restrictCalls = [];
		this.throwOnRestrict = false;
	}

	#layer(scope) {
		let layer = this.layers.get(scope);
		if (layer === undefined) {
			layer = { regs: new Map(), restrictions: [] };
			this.layers.set(scope, layer);
		}
		return layer;
	}

	/** 注册工具：不给 scope 就是全局层，给了 scope 就是那个作用域自己的一层。 */
	register(def, scope) {
		const regs = scope === undefined ? this.globalRegs : this.#layer(scope).regs;
		regs.set(def.name, def);
		return () => { regs.delete(def.name); };
	}

	/** 把某个工具从全局层拿走（模拟宿主没装这个工具）。 */
	unregister(name) { this.globalRegs.delete(name); }

	/**
	 * 把某个工具挂到「预设作用域」上：宿主预设的 scope 是 agent 的父作用域（bindScopeParent），
	 * 所以带 scope 的查询看得到，无 scope 的全局视图看不到 —— 这正是 tool-bash / tool-fs / tool-web 的处境。
	 */
	registerInPreset(def) { this.presetRegs.set(def.name, def); }

	include(source) {
		this.globalIncludes.push(source);
		return () => { this.globalIncludes = this.globalIncludes.filter((s) => s !== source); };
	}

	/** 继承来的工具：全局层的注册 + include 来源按查看作用域解析出来的。 */
	#inherited(scope) {
		const map = new Map();
		for (const def of this.globalRegs.values()) map.set(def.name, def);
		// 预设层是 agent 的父作用域：只有带 scope 的视图看得到（无 scope = 全局层）
		if (scope !== undefined) for (const def of this.presetRegs.values()) map.set(def.name, def);
		for (const source of this.globalIncludes) {
			for (const def of (source.getAll(scope) ?? [])) map.set(def.name, def);
		}
		return map;
	}

	getAll(scope) {
		const own = this.layers.get(scope)?.regs ?? new Map();
		const restrictions = this.layers.get(scope)?.restrictions ?? [];
		const out = [];
		for (const [name, def] of this.#inherited(scope)) {
			const admitted = restrictions.every((r) => (r.allow === undefined || r.allow.has(name))
				&& (r.deny === undefined || !r.deny.has(name)));
			if (admitted) out.push(def);
		}
		// 自己作用域的注册项不受 restriction（宿主 index.ts 的 visible()：own 的候选无条件并入）
		for (const def of own.values()) out.push(def);
		return out;
	}

	get(name, scope) {
		return this.getAll(scope).find((def) => def.name === name);
	}

	restrict(scope, spec) {
		// 每次尝试都记下来：抛错的那次也要记，否则失败重试会被洗掉（断言打的是被兜底洗过的外层）
		this.restrictCalls.push({ scope, allow: spec?.allow === undefined ? undefined : [...spec.allow] });
		if (this.throwOnRestrict) throw new Error('宿主 restrict 炸了');
		const allow = spec?.allow;
		// 宿主：allow 的名字必须来自「继承来的」工具（restrictable = 全局层 + 作用域链上除自己那层，
		// 含挂在 agent 父作用域的预设工具）—— 对齐 dsh-tools/src/index.ts:329-335。
		// 旧写法取 #inherited(undefined) 只认全局层，比真宿主更严，会把 shell_exec 误判成 unknown。
		const known = new Set(this.#inherited(scope).keys());
		for (const source of this.globalIncludes) {
			for (const def of (source.getAll(undefined) ?? [])) known.add(def.name);
		}
		const unknown = (allow ?? []).filter((n) => !known.has(n));
		if (unknown.length > 0) {
			throw new Error(`tools.restrict() names unknown inherited tool${unknown.length > 1 ? 's' : ''} ${unknown.map((n) => `"${n}"`).join(', ')}`);
		}
		this.#layer(scope).restrictions.push({ allow: allow === undefined ? undefined : new Set(allow) });
		return () => {};
	}

	names(scope) {
		return this.getAll(scope).map((def) => def.name);
	}

	/** 插件自己的 ctx.tools（无作用域）。 */
	global() {
		return {
			register: (def) => this.register(def),
			include: (source) => this.include(source),
			getAll: (scope) => this.getAll(scope),
			get: (name, scope) => this.get(name, scope),
			restrict: (spec) => this.restrict(undefined, spec),
			guard: () => () => {}
		};
	}

	/** 某个 agent 的 ctx.tools：restrict 落在那个作用域上，读工具仍是不传 scope 的全局视图。 */
	forScope(scope) {
		return {
			register: (def) => this.register(def, scope),
			include: (source) => this.include(source),
			getAll: (s) => this.getAll(s),
			get: (name, s) => this.get(name, s),
			restrict: (spec) => this.restrict(scope, spec),
			guard: () => () => {}
		};
	}
}

const CONDITIONAL_TOOLS = ['send_elsewhere', 'relay_to_friend', 'make_douyin_video', 'make_douyin_note', 'fish_search'];
const MASTER_QQ = 'private:10001';
const GROUP = 'group:88888';
const DOUYIN_MASTER = 'douyin:master-uid';

/** 造一套「插件 + 宿主替身」，返回宿主替身、插件网关、工具表。 */
function scenario({ extraAllow = [], douyin = { enabled: false }, relay = { enabled: false }, web = { enabled: false, provider: 'host' } } = {}) {
	const host = new FakeHostTools();
	const agentTools = new AgentVisibleTools();
	const cfg = {
		masterQqUin: '10001',
		bili: { masterUid: '999' },
		douyin,
		relay,
		tools: { sessionAllow: 'memory', web, extraAllow }
	};
	const gateway = {
		isMasterPrivateChat: (ch) => ch === MASTER_QQ || ch === DOUYIN_MASTER,
		isMasterChannel: (ch) => ch === MASTER_QQ
	};
	const { toolWhen, visibleToolNames } = buildChatToolWhen({
		getGateway: () => gateway,
		sessions: new Map(),
		getConfig: () => cfg,
		webConfig: () => web,
		RELAY_TOOL: 'send_elsewhere',
		RELAY_FRIEND_TOOL: 'relay_to_friend',
		DOUYIN_VIDEO_TOOL: 'make_douyin_video',
		DOUYIN_NOTE_TOOL: 'make_douyin_note',
		OWN_WEB_TOOL: 'fish_search',
		SCHEDULED_TASK_TOOLS: ['scheduled_tasks_list', 'scheduled_tasks_update']
	});
	// 插件自己的无条件工具进全局层；条件工具进「按 Agent 可见」那张表
	for (const name of ['remember', 'recall', 'forget', 'chat_search', 'memory_dossier']) host.register({ name });
	host.register({ name: 'web_search' });
	host.register({ name: 'web_fetch' });
	host.register({ name: 'mcp__openmotion__load_tools' });
	for (const name of [...CONDITIONAL_TOOLS, 'scheduled_tasks_list', 'scheduled_tasks_update']) {
		agentTools.register({ name });
	}
	host.include(agentTools);

	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		ctx: { tools: host.global(), get: () => undefined },
		getConfig: () => cfg,
		log: () => {},
		voiceGuardReady: false,
		isMasterPrivateChat: gateway.isMasterPrivateChat,
		isMasterChannel: gateway.isMasterChannel,
		sessionAllowMode: () => 'memory',
		agentTools,
		visibleToolNames
	});
	return { host, agentTools, gw, cfg };
}

// ───────────────────────── ① 条件工具的可见性 ─────────────────────────
{
	const { host, gw } = scenario();
	const masterAgent = { id: 'agent-master' };
	const desktopAgent = { id: 'agent-desktop' };
	const groupAgent = { id: 'agent-group' };

	await gw.setupAgent({ tools: host.forScope(masterAgent) }, MASTER_QQ, masterAgent);
	await gw.setupAgent({ tools: host.forScope(groupAgent) }, GROUP, groupAgent);
	await gw.setupAgent({ tools: host.forScope(desktopAgent) }, undefined, desktopAgent);

	const master = host.names(masterAgent);
	assert.ok(master.includes('remember'), '主人私聊看得到记忆工具');
	assert.ok(master.includes('send_elsewhere'), '主人私聊看得到跨平台转达（条件工具）');
	assert.ok(master.includes('scheduled_tasks_list'), '主人私聊看得到定时任务列表');
	assert.equal(master.includes('relay_to_friend'), false, '熟人传话默认关 → 看不见');
	assert.equal(master.includes('make_douyin_video'), false, '抖音发视频默认关 → 看不见');
	assert.equal(master.includes('fish_search'), false, '自建搜索默认关 → 看不见');
	assert.equal(master.includes('web_search'), false, '联网工具没开 → 看不见（说明 restrict 真的收窄了）');
	assert.equal(host.restrictCalls.length, 3, '三个会话各收窄一次');

	const group = host.names(groupAgent);
	assert.ok(group.includes('remember'), '群聊看得到记忆工具');
	assert.equal(group.includes('send_elsewhere'), false, '群聊看不见跨平台转达');
	assert.equal(group.includes('scheduled_tasks_list'), false, '群聊看不见定时任务工具');

	const desktop = host.names(desktopAgent);
	assert.equal(desktop.includes('send_elsewhere'), false, 'DSH 桌面会话看不见条件工具');
	assert.equal(desktop.includes('scheduled_tasks_list'), false, 'DSH 桌面会话看不见定时任务工具');
	ok('① 条件工具的可见性按会话通道走：主人私聊有、群聊没有、桌面会话没有');
}

// ─────────────────── ① 接线：注册走的是「按 Agent 可见」那张表 ───────────────────
{
	const host = new FakeHostTools();
	const agentTools = new AgentVisibleTools();
	const registered = [];
	const ctx = {
		effect: (fn) => { fn(); return () => {}; },
		tools: {
			register: (def, opts) => { registered.push({ name: def.name, when: opts?.when }); return () => {}; },
			include: (source) => host.include(source)
		}
	};
	const db = openDatabase();
	const noop = () => {};
	registerExtraTools(ctx, {
		defineTool: (x) => x,
		objectSchema: (x) => ({ type: 'object', properties: x }),
		clock: new VirtualClock({ db }),
		db,
		life: { armPendingAlarm: noop },
		worker: { enqueueRealtime: noop },
		embedder: null,
		embeddingCfg: () => ({}),
		retrievalCfg: () => ({}),
		memoryLabel: () => '',
		nearDuplicateSync: () => null,
		tokenizeForBm25: (x) => x,
		parseRoleIso: () => null,
		sessionForTool: () => ({ ownerId: 'user:master' }),
		UNKNOWN_OWNER: 'user:unknown',
		recall: async () => [],
		reinforce: noop,
		gateway: null,
		douyinSocial: null,
		getConfig: () => ({}),
		webConfig: () => ({ enabled: false }),
		ownSearchReady: () => false,
		runWebSearch: async () => ({ answer: '', results: [] }),
		formatSearch: () => '',
		relaySenderId: () => '',
		parseRelayTarget: () => ({ ok: false, error: 'no' }),
		log: noop,
		toolWhen: Object.fromEntries(CONDITIONAL_TOOLS.map((name) => [name, () => true])),
		agentTools,
		RELAY_TOOL: 'send_elsewhere',
		RELAY_FRIEND_TOOL: 'relay_to_friend',
		DOUYIN_VIDEO_TOOL: 'make_douyin_video',
		DOUYIN_NOTE_TOOL: 'make_douyin_note',
		OWN_WEB_TOOL: 'fish_search'
	});
	const registeredNames = registered.map((r) => r.name);
	for (const name of ['remember', 'recall', 'forget']) {
		assert.ok(registeredNames.includes(name), `${name} 走无条件注册`);
		assert.equal(registered.find((r) => r.name === name)?.when, undefined, `${name} 不带 when`);
	}
	for (const name of CONDITIONAL_TOOLS) {
		assert.equal(registeredNames.includes(name), false, `${name} 不再走 ctx.tools.register（宿主的 when 被移除了）`);
		assert.ok(agentTools.getAll().some((d) => d.name === name), `${name} 进「按 Agent 可见」那张表`);
	}
	ok('① 接线：条件工具进按 Agent 可见的表（不再用被宿主丢弃的 register(def, { when })）');
}

// ───────────────────────── ② 工具名从 getAll 读 ─────────────────────────
{
	const { host, gw } = scenario({
		douyin: { enabled: true, video: { enabled: true, provider: 'openmotion' }, post: { enabled: true } },
		web: { enabled: true, provider: 'host' }
	});
	const douyinAgent = { id: 'agent-douyin' };
	await gw.setupAgent({ tools: host.forScope(douyinAgent) }, DOUYIN_MASTER, douyinAgent);

	// 宿主把 MCP 工具按 Agent 注册在自己的作用域里（dsh-mcp-client 的 on-demand 加载）
	host.register({ name: 'mcp__openmotion__make_video' }, douyinAgent);

	const names = host.names(douyinAgent);
	assert.ok(names.includes('mcp__openmotion__make_video'), 'agent 自己作用域里的 MCP 工具对这个 Agent 可见');
	assert.equal(host.restrictCalls.length, 1, '只收窄了一次');
	assert.equal(host.restrictCalls[0].allow.includes('mcp__openmotion__make_video'), false,
		'agent 自己作用域的工具名不能进 allow（宿主会抛 unknown inherited tool）');
	assert.ok(host.restrictCalls[0].allow.includes('mcp__openmotion__load_tools'),
		'MCP 的 loader 工具（全局层）进 allow —— 模型才加载得到 MCP 工具');
	assert.ok(host.names(undefined).includes('mcp__openmotion__load_tools'),
		'全局视图（getAll()）能读到 MCP 工具名');
	ok('② MCP 工具名：全局层 loader 进 allow，agent 作用域的工具不进 allow 但照样可见');
}

// ───────────────────────── ③ 未知名容错 / 空名单 / 收窄失败 ─────────────────────────
{
	// ③-1a 主人配了宿主没有的工具名 → 会话照样建得起来
	const { host, gw } = scenario({ extraAllow: ['not_registered_tool'] });
	const agent = { id: 'agent-extra' };
	await gw.setupAgent({ tools: host.forScope(agent) }, MASTER_QQ, agent);
	assert.equal(host.restrictCalls.length, 1, '一次就收窄成功（没有失败重试）');
	assert.equal(host.restrictCalls[0].allow.includes('not_registered_tool'), false, '宿主不认识的工具名在交给宿主之前就被滤掉');
	ok('③-1a extraAllow 里宿主没有的工具名：滤掉而不是炸掉（会话照样建得起来）');
}
{
	// ③-1b 宿主没装某个联网工具 → 那个名字不能进 allow（宿主会抛 unknown inherited tool）
	const { host, gw } = scenario({ web: { enabled: true, provider: 'host' } });
	host.unregister('web_fetch');
	const agent = { id: 'agent-noweb' };
	await gw.setupAgent({ tools: host.forScope(agent) }, MASTER_QQ, agent);
	assert.equal(host.restrictCalls.length, 1, '一次就收窄成功（没有失败重试）');
	assert.equal(host.restrictCalls[0].allow.includes('web_fetch'), false, '宿主没有的联网工具不进 allow');
	assert.equal(host.restrictCalls[0].allow.includes('web_search'), true, '宿主有的联网工具照旧放行');
	ok('③-1b 宿主没装的联网工具：不进 allow（不靠失败重试兜）');
}
{
	// ③-2 allow 名单算出来是空的 → 退回基础名单（绝不把空名单交给宿主）
	const { host, gw } = scenario();
	gw.allowedTools = () => [];
	const agent = { id: 'agent-empty' };
	await gw.setupAgent({ tools: host.forScope(agent) }, MASTER_QQ, agent);
	assert.equal(host.restrictCalls.length, 1, '收窄照常发生（用的是基础名单，不是空名单）');
	assert.deepEqual(host.restrictCalls[0].allow, ['remember', 'recall', 'forget', 'chat_search', 'memory_dossier'], '空名单 → 退回基础名单（记忆工具）');
	assert.equal(host.restrictCalls[0].allow.length > 0, true, '绝不把空 allow 交给宿主（空 allow = 把会话工具全灭）');
	ok('③-2 allow 名单为空：退回基础名单（记忆工具），不交空 allow');
}
{
	// ③-3 收窄失败 → 退回基础名单 + 记 warn，不再抛错（抛错 = 整个聊天哑掉）
	const { host, gw } = scenario();
	host.throwOnRestrict = true;
	const agent = { id: 'agent-fail' };
	await gw.setupAgent({ tools: host.forScope(agent) }, MASTER_QQ, agent);
	assert.equal(host.restrictCalls.length, 2, '两次尝试：第一次炸 → 退回基础名单再试一次（而不是把会话建崩）');
	assert.deepEqual(host.restrictCalls[1].allow, ['remember', 'recall', 'forget', 'chat_search', 'memory_dossier'], '第二次用的是基础名单');
	ok('③-3 收窄失败：退回基础名单 + 记 warn，不抛错');
}

// ───────────── ④ extraAllow 的宿主工具名按 agent 作用域查（预设作用域的工具无作用域查不到） ─────────────
{
	// 宿主把 tool-bash / tool-fs / tool-web 这类工具挂在**预设作用域**上（预设 scope 是 agent 的父作用域），
	// 而 `ctx.tools.get(name)` 不传 scope = 只看全局层 ⇒ 查不到 ⇒ 主人在设置页配的 extraAllow 静默失效。
	const { host, gw } = scenario({ extraAllow: ['shell_exec'] });
	host.registerInPreset({ name: 'shell_exec' });
	const agent = { id: 'agent-preset' };
	const allow = gw.allowedTools({ tools: host.forScope(agent) }, MASTER_QQ, agent);
	assert.ok(allow.includes('shell_exec'), '预设作用域里的宿主工具名要按 agent 作用域查得到（否则 extraAllow 静默失效）');
	assert.equal(host.get('shell_exec'), undefined, '无 scope 的查询看不到预设层（这正是要修的那条）');
	assert.ok(host.get('shell_exec', agent) !== undefined, '带 agent 作用域就查得到');
	ok('④ 候选名单：预设作用域里的宿主工具按 agent 作用域查得到');
}
{
	// ④-2 接线：最终交给宿主 restrict({allow}) 的名单仍要含预设作用域的 extraAllow 工具。
	//    候选查得到还不够 —— 曾经被 hostToolNameSet（无 scope 的 getAll）在 :389 洗掉，静默失效。
	const { host, gw } = scenario({ extraAllow: ['shell_exec'] });
	host.registerInPreset({ name: 'shell_exec' });
	const agent = { id: 'agent-preset-final-allow' };
	await gw.setupAgent({ tools: host.forScope(agent) }, MASTER_QQ, agent);
	assert.equal(host.restrictCalls.length, 1, '一次收窄成功（预设工具被宿主接受，没有失败重试）');
	assert.ok(host.restrictCalls[0].allow.includes('shell_exec'),
		'最终交给宿主 restrict 的 allow 含预设作用域的 extraAllow 工具（不能被 known 过滤洗掉）');
	assert.ok(host.names(agent).includes('shell_exec'), '收窄后这个 Agent 仍看得到 shell_exec');
	ok('④-2 最终 allow：预设作用域的 extraAllow 工具真的进了 restrict({allow})（不再静默失效）');
}
{
	// 护栏侧：masterExtra 也要按 agent 作用域查，否则主人私聊里这个工具永远被拒
	const PRESET_TOOL = 'shell_exec';
	let guard = null;
	const ctx = {
		tools: {
			guard: (fn) => { guard = fn; return () => {}; },
			get: (name, scope) => (name === PRESET_TOOL && scope !== undefined ? { name } : undefined)
		},
		effect: (fn) => { fn(); return () => {}; }
	};
	const fakeGw = {
		voiceGuardReady: false,
		turns: new Map(),
		chatForSession: (id) => (id === 'master' ? { channel_id: MASTER_QQ } : id === 'guest' ? { channel_id: 'private:99999' } : null),
		isOurSession: (id) => id === 'master' || id === 'guest',
		isMasterChannel: () => false,
		isMasterPrivateChat: (ch) => ch === MASTER_QQ,
		douyinUinOf: () => '',
		sessionOpenFor: () => false,
		sessionAllowMode: () => 'memory'
	};
	registerToolGuard(ctx, {
		getGateway: () => fakeGw,
		getConfig: () => ({ masterQqUin: '10001', tools: { extraAllow: [PRESET_TOOL] } }),
		platformOf,
		splitChannelId,
		MEMORY_TOOLS: ['remember', 'recall', 'forget', 'chat_search', 'memory_dossier'],
		isAllowedVoiceInput: () => false,
		webConfig: () => ({ enabled: false, provider: 'host', perDay: 0 }),
		webUsedToday: () => 0, countWebUse: () => {}, markHostWebSeen: () => {},
		CHAT_TOOLS: ['remember'], WEB_TOOLS: ['web_search', 'web_fetch'], OWN_WEB_TOOL: 'fish_search',
		isOpenMotionTool: () => false, log: () => {}
	});
	assert.equal(typeof guard, 'function', '护栏挂上了');
	assert.equal(guard({ agent: { id: 'master' }, name: PRESET_TOOL, arguments: {} }), undefined,
		'主人私聊放行预设作用域里的宿主工具（extraAllow 不再静默失效）');
	assert.match(guard({ agent: { id: 'guest' }, name: PRESET_TOOL, arguments: {} }), /不能用/, '别人的私聊仍然拒绝');
	ok('④ 护栏：主人私聊放行预设作用域的宿主工具，非主人仍然拒');
}

// ───────────── ⑤ #485：异步 AgentToolRegistry 工具（web_search / web_fetch）不被 known 过滤掉 ─────────────
{
	const { host, gw } = scenario({ web: { enabled: true, provider: 'host' } });
	host.unregister('web_search');
	host.unregister('web_fetch');
	const webRegistry = new AgentVisibleTools();
	webRegistry.register({ name: 'web_search' });
	webRegistry.register({ name: 'web_fetch' });
	host.include(webRegistry);

	const agent = { id: 'agent-async-web' };
	await gw.setupAgent({ tools: host.forScope(agent) }, MASTER_QQ, agent);
	assert.equal(host.restrictCalls.length, 1, '一次收窄成功（未就绪的条件联网工具可被 restrict 点名）');
	assert.ok(host.restrictCalls[0].allow.includes('web_search'), 'allow 保留异步注册的 web_search');
	assert.ok(host.restrictCalls[0].allow.includes('web_fetch'), 'allow 保留异步注册的 web_fetch');
	assert.equal(host.names(agent).includes('web_search'), false, 'set(agent) 前仍不可见');
	assert.equal(host.names(agent).includes('web_fetch'), false, 'set(agent) 前仍不可见');

	webRegistry.set(agent, ['web_search', 'web_fetch']);
	assert.ok(host.names(agent).includes('web_search'), 'set(agent) 后 web_search 正常可见');
	assert.ok(host.names(agent).includes('web_fetch'), 'set(agent) 后 web_fetch 正常可见');
	ok('⑤ #485：异步 AgentToolRegistry 注册的 web_search/web_fetch 在 restrict 时被保留');
}

console.log('\n宿主 0.3.0 工具面适配：全部通过');
