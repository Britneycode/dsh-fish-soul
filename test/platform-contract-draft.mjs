import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
import { isPlatformChannel, platformChannelId, parsePlatformChannelId } from '../lib/platform-contract.js';

process.env.DSH_HOME = tmpHome('platform-contract-');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');

const id = { platform: 'tieba', account: 'account:1', peer: '用户:1', conversation: 'dm:1' };
const channel = platformChannelId(id);
assert.deepEqual(parsePlatformChannelId(channel), id);
for (const key of Object.keys(id)) {
	assert.notEqual(platformChannelId({ ...id, [key]: `${id[key]}2` }), channel, `${key} 不能串身份`);
}
assert.notEqual(platformChannelId({ platform: 'tieba', account: 'a:b', peer: 'c', conversation: 'd' }),
	platformChannelId({ platform: 'tieba', account: 'a', peer: 'b:c', conversation: 'd' }));
assert.equal(isPlatformChannel('platform:bad'), true);
for (const bad of ['platform:', 'platform:%%%', 'platform:e30', 'private:123', channel + '=']) assert.equal(parsePlatformChannelId(bad), null);
for (const bad of [{ ...id, peer: '' }, { ...id, platform: 'QQ!' }, { ...id, peer: ' x' }, { ...id, peer: 'a\u0000b' }, { ...id, extra: 1 }]) {
	assert.throws(() => platformChannelId(bad), TypeError);
}

const db = openDatabase();
const sent = [];
let begin = 0;
const gw = new ChatGateway({
	ctx: { get: () => undefined }, db, clock: { now: () => Date.now() },
	getConfig: () => ({ qq: { enabled: true }, sessions: { replyTarget: 'qq' } }), log: () => {},
	channel: { connected: true, send: async (...args) => sent.push(args) },
	soul: { beginTurn: () => { begin++; } }
});
const chat = { channelId: channel, chatType: 'private', targetId: id.peer };
await assert.rejects(() => gw.ensureSession(chat), /尚未启用/);
await assert.rejects(() => gw.createSession(chat), /尚未启用/);
await assert.rejects(() => gw.dispatch(channel, [{ m: chat, person: null }]), /尚未启用/);
gw.bound.set('qq-session', { channel_id: 'private:12345678', session_id: 'qq-session' });
assert.equal(await gw.sendReply('qq-session', { channelId: channel, text: 'private message' }), false);
gw.bound.set('plugin-session', { channel_id: channel, session_id: 'plugin-session' });
assert.equal(await gw.sendReply('plugin-session', { channelId: 'private:12345678', text: 'private message' }), false);
assert.equal(await gw.sendReply('plugin-session', { text: 'private message' }), false);
assert.equal(sent.length, 0);
assert.equal(begin, 0);
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_session').get().n, 0);
gw.stop();
db.close();
console.log('platform contract draft: identity and gateway fail-closed checks passed');

// 未启用平台不能继承 QQ 的身份或“所有会话全放开”的工具权限。
const { platformOf, sessionChannelOf, platformLabelOf } = await import('../lib/gateway-util.js');
assert.equal(platformOf(channel), 'platform');
assert.equal(sessionChannelOf(channel), 'platform-private');
assert.equal(platformLabelOf(channel), '插件平台私信');
assert.equal(platformOf('private:12345678'), 'qq');
assert.equal(sessionChannelOf('private:12345678'), 'qq-private');
const db2 = openDatabase();
const cfg = { qq: { enabled: true }, tools: { sessionAllow: 'all' } };
const guardGw = new ChatGateway({
	ctx: { get: () => undefined }, db: db2, clock: { now: () => Date.now() },
	getConfig: () => cfg, log: () => {}, channel: { connected: true }, soul: {}
});
assert.equal(guardGw.sessionOpenFor('private:12345678'), true, '既有 QQ 全部放开不变');
assert.equal(guardGw.sessionOpenFor(channel), false, '预留平台不能继承全部放开');

const { registerToolGuard } = await import('../lib/index-tools.js');
let guard;
const ctx = { effect(fn) { fn(); }, tools: { guard(fn) { guard = fn; return () => {}; } } };
const gwForGuard = {
	turns: new Map(), chatForSession: () => ({ channel_id: 'private:12345678' }),
	isOurSession: () => true, sessionOpenFor: () => true, sessionAllowMode: () => 'all'
};
registerToolGuard(ctx, {
	getGateway: () => gwForGuard, getConfig: () => cfg, platformOf,
	splitChannelId: (s) => s.split(':'), MEMORY_TOOLS: ['remember'], isAllowedVoiceInput: () => false,
	webConfig: () => ({ enabled: true, provider: 'host', perDay: 100 }), webUsedToday: () => 0,
	countWebUse: () => {}, markHostWebSeen: () => {}, CHAT_TOOLS: ['remember'],
	WEB_TOOLS: ['web_search'], OWN_WEB_TOOL: 'fish_search', isOpenMotionTool: () => false, log: () => {}
});
assert.equal(typeof guard, 'function');
const agent = { id: 'mock' };
gwForGuard.turns.set(agent.id, { channelId: channel });
for (const name of ['remember', 'web_search', 'run_code', 'file_read']) {
	assert.match(guard({ agent, name, arguments: {} }), /平台插件尚未启用/, `${name} 必须拒绝`);
}
gwForGuard.turns.delete(agent.id);
gwForGuard.chatForSession = () => ({ channel_id: channel });
assert.match(guard({ agent, name: 'file_read', arguments: {} }), /平台插件尚未启用/, '绑定通道为平台也拒绝');
gwForGuard.chatForSession = () => ({ channel_id: 'private:12345678' });
assert.equal(guard({ agent, name: 'file_read', arguments: {} }), undefined, 'QQ 全部放开行为不变');
guardGw.stop();
db2.close();
console.log('platform namespace and tool guard checks passed');

// 用真实 apply 装配护栏、真实数据库会话，验证生产接线，而不是只验证上面的护栏函数。
const { apply, testHooks } = await import('../lib/index.js');
const { insertChatSession } = await import('../lib/db.js');
let wiredGuard;
const disposers = [];
const definitions = new Map();
const noop = () => {};
const realCtx = {
	logger: { info: noop, warn: noop, debug: noop, error: noop },
	get: () => undefined,
	tools: {
		register(def) { if (def?.name) definitions.set(def.name, def); return noop; },
		get(name) { return definitions.get(name); },
		guard(fn) { wiredGuard = fn; return noop; }
	},
	webServer: { register: () => noop }, systemPrompt: { section: () => noop, context: () => noop },
	effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return noop; },
	on: () => noop
};
await apply(realCtx, {
	masterQqUin: '10001', qq: { enabled: false }, bili: { enabled: false }, douyin: { enabled: false },
	tools: { sessionAllow: 'all' }, update: { enabled: false }, backup: { enabled: false }, embedding: { enabled: false }
});
assert.equal(typeof wiredGuard, 'function', '真实插件必须注册工具护栏');
const realGw = testHooks.gateway;
assert.ok(realGw, '真实插件必须装配网关');
insertChatSession(realGw.db, { channel: 'platform', channelId: channel, sessionId: 'platform-wire', workspacePath: '', title: 'mock', nowMs: Date.now() });
realGw.turns.set('platform-wire', { channelId: channel });
for (const name of ['remember', 'recall', 'chat_search', 'web_search', 'file_read']) {
	assert.match(wiredGuard({ agent: { id: 'platform-wire' }, name, arguments: {} }), /平台插件尚未启用/, `真实装配护栏拒绝 ${name}`);
}
realGw.turns.delete('platform-wire');
assert.match(wiredGuard({ agent: { id: 'platform-wire' }, name: 'file_read', arguments: {} }), /平台插件尚未启用/, '没有活跃轮时仍按数据库绑定拒绝');
for (const dispose of disposers.reverse()) { try { await dispose(); } catch { /* 关闭测试服务 */ } }
try { realGw.db.close(); } catch { /* 已关闭 */ }
console.log('real apply tool guard: reserved platform denied');
