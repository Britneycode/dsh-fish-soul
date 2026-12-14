// #340：tools.extraAllow —— 主人私聊会话额外放行插件工具（如 search_meme_wiki）。
// 从真实入口验：allowedTools（建会话时的收窄）+ tools.guard（每次工具调用的兜底）+ /models/config 回显。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-tools-extra-allow-');

const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { registerToolGuard } = await import('../lib/index-tools.js');
const { registerRoutes } = await import('../lib/routes.js');
const { platformOf, splitChannelId } = await import('../lib/gateway-util.js');

const db = openDatabase();
const ok = (m) => console.log('✓', m);
const TOOL = 'search_meme_wiki';
const UNKNOWN = 'not_registered_tool';

// ── 1. allowedTools：extraAllow 只并进主人私聊的候选；宿主没注册的名字被过滤 ──
{
	const cfg = {
		masterQqUin: '10001',
		bili: { masterUid: '999' },
		douyin: { enabled: false },
		relay: { enabled: false },
		tools: { sessionAllow: 'memory', web: { enabled: false, provider: 'host' }, extraAllow: [TOOL, UNKNOWN] }
	};
	const registered = new Set(['remember', 'recall', 'forget', 'chat_search', TOOL]);
	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		ctx: { tools: { get: (n) => (registered.has(n) ? {} : undefined) } },
		getConfig: () => cfg,
		voiceGuardReady: false,
		douyinIdentityOfChannel: (ch) => (ch === 'douyin:master-uid' ? 'master-uid' : ch === 'douyin:guest-uid' ? 'guest-uid' : ''),
		masterDouyinIdentity: () => 'master-uid'
	});
	const master = gw.allowedTools(null, 'private:10001');
	assert.ok(master.includes(TOOL), '主人 QQ 私聊放行 extraAllow 工具');
	assert.equal(master.includes(UNKNOWN), false, '宿主没注册的工具名不并入候选');
	const biliMaster = gw.allowedTools(null, 'bili:999');
	assert.ok(biliMaster.includes(TOOL), '主人 B站私聊同样放行');
	const douyinMaster = gw.allowedTools(null, 'douyin:master-uid');
	assert.ok(douyinMaster.includes(TOOL), '主人抖音私聊同样放行（按 uid 认身份）');
	assert.equal(gw.allowedTools(null, 'douyin:guest-uid').includes(TOOL), false, '非主人抖音私聊不放行');
	assert.equal(gw.allowedTools(null, undefined).includes(TOOL), false, '桌面会话（channelId === undefined）不放行 extraAllow');
	for (const ch of ['private:99999', 'group:88888', 'bili:1000']) {
		assert.equal(gw.allowedTools(null, ch).includes(TOOL), false, `${String(ch)} 不放行 extraAllow 工具`);
	}
	ok('allowedTools：只在主人私聊并入 extraAllow，未知工具名不放大');
}

// ── 2. tools.guard：真实工具入口按会话判主；非主人 / 群里拒绝 ──
{
	const cfg = { masterQqUin: '10001', tools: { extraAllow: [TOOL, UNKNOWN] } };
	const registered = new Set(['remember', TOOL]);
	const channels = { master: 'private:10001', guest: 'private:99999', group: 'group:88888', douyinMaster: 'douyin:master-uid' };
	const fakeGw = {
		voiceGuardReady: false,
		turns: new Map(),
		chatForSession: (id) => (Object.prototype.hasOwnProperty.call(channels, id) ? { channel_id: channels[id] } : null),
		isOurSession: (id) => Object.prototype.hasOwnProperty.call(channels, id),
		isMasterChannel: (ch) => ch === 'private:10001',
		isMasterPrivateChat: (ch) => ch === 'private:10001' || ch === 'douyin:master-uid',
		douyinUinOf: ({ channelId }) => (channelId === 'douyin:master-uid' ? '10001' : ''),
		sessionOpenFor: () => false,
		sessionAllowMode: () => 'memory'
	};
	let guard = null;
	const ctx = {
		tools: { guard: (fn) => { guard = fn; return () => {}; }, get: (n) => (registered.has(n) ? {} : undefined) },
		effect: (fn) => { fn(); return () => {}; }
	};
	registerToolGuard(ctx, {
		getGateway: () => fakeGw,
		getConfig: () => cfg,
		platformOf,
		splitChannelId,
		MEMORY_TOOLS: ['remember', 'recall', 'forget', 'chat_search'],
		isAllowedVoiceInput: () => false,
		webConfig: () => ({ enabled: false, provider: 'host', perDay: 0 }),
		webUsedToday: () => 0, countWebUse: () => {}, markHostWebSeen: () => {},
		CHAT_TOOLS: ['remember'], WEB_TOOLS: ['web_search', 'web_fetch'], OWN_WEB_TOOL: 'fish_search',
		isOpenMotionTool: () => false, log: () => {}
	});
	assert.equal(typeof guard, 'function', '护栏挂上了');
	const call = (id, name) => guard({ agent: { id }, name, arguments: {} });
	assert.equal(call('master', TOOL), undefined, '主人私聊放行 extraAllow 工具');
	assert.equal(call('douyinMaster', TOOL), undefined, '主人抖音私聊放行 extraAllow 工具');
	assert.match(call('guest', TOOL), /不能用/, '非主人私聊拒绝');
	assert.match(call('group', TOOL), /不能用/, '群聊拒绝');
	assert.match(call('master', UNKNOWN), /不能用/, '配置里没注册的工具名仍然拒绝');
	assert.equal(call('guest', 'remember'), undefined, '内置记忆工具不受影响');
	ok('tools.guard：主人私聊放行、非主人/群聊拒绝、未知工具名拒绝');
}

// ── 3. /models/config：保存 → web 回显；不带该字段时不清掉已存值 ──
{
	let cfg = { qq: {}, bili: {}, douyin: {}, masterQqUin: '10001', tools: {} };
	let handler = null;
	registerRoutes({
		effect: (fn) => { fn(); },
		webServer: { register: (o) => { handler = o.handler; } }
	}, {
		db,
		clock: { getRoleDateParts: () => ({ dateStr: '2030-01-01' }) },
		embedder: {}, worker: {},
		life: { browseState: () => ({ count: 0 }), stateSnapshot: () => ({ today: {} }) },
		getConfig: () => cfg,
		saveConfig: (patch) => { cfg = { ...cfg, ...patch, tools: { ...cfg.tools, ...(patch.tools ?? {}) } }; },
		log: () => {},
		gateway: { workspacePath: () => '/ws', listWorkspaces: () => [], isPaused: () => false, sessionAllowMode: () => 'memory' },
		channel: { status: () => ({ connected: true }), restart() {} },
		bili: { status: () => ({ loggedIn: false }), restart() {} },
		biliClient: null, browser: null, biliSocial: null,
		douyin: { status: () => ({ running: false }) },
		douyinHost: { browsers: [], status: () => ({ state: 'stopped' }) },
		douyinBrowser: null, douyinSocial: null
	});
	const callRoute = async (path, method = 'GET', body = null) => {
		let out = '';
		const { Readable } = await import('node:stream');
		const req = new Readable({ read() { this.push(body === null ? null : JSON.stringify(body)); if (body !== null) this.push(null); } });
		req.url = `/api/plugins/fish-soul${path}`;
		req.method = method;
		req.headers = {};
		const res = { writeHead: () => {}, end: (text) => { out = text; } };
		await handler(req, res);
		return JSON.parse(out);
	};
	const saved = await callRoute('/models/config', 'POST', { extraAllow: [` ${TOOL} `, TOOL, '', UNKNOWN] });
	assert.equal(saved.ok, true, '保存成功');
	assert.deepEqual(saved.web.extraAllow, [TOOL, UNKNOWN], '去空 / 去重后回显');
	assert.deepEqual(cfg.tools.extraAllow, [TOOL, UNKNOWN], '落进配置');
	await callRoute('/models/config', 'POST', { sessionAllow: 'master' });
	assert.deepEqual(cfg.tools.extraAllow, [TOOL, UNKNOWN], '改别的设置不清掉 extraAllow');
	ok('/models/config：extraAllow 保存、回显、局部更新不冲掉');
}