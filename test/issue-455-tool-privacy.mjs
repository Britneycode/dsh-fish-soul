// #455：普通 DSH 工程会话不能得到鱼的主人记忆或跨库聊天检索。
// 从真实插件 apply 装配工具，走宿主 tools.get / setupAgent / guard / execute 四层。
// 修前实测：tools.get('remember', ordinary) 返回定义；execute 返回「已记住 #1」。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-issue-455-');
process.env.DSH_HOME = home;
process.env.DSH_HOST_MODULES = '';
const { apply, testHooks } = await import('../lib/index.js');
const { AgentVisibleTools } = await import('../lib/agent-tools.js');
const { ensureMasterPerson, resolveOrCreatePerson, insertChatSession } = await import('../lib/db.js');
const { ChatArchive } = await import('../lib/chat-archive.js');
const archive = new ChatArchive({ getConfig: () => ({ chatArchive: { enabled: true, channels: [], days: 30 } }), log() {} });
archive.add('private:10001', { who: '主人', text: '主人隐私：隔离测试口令' });
archive.add('group:777', { who: '群友', text: '群聊里也有隔离测试口令' });
assert.equal(archive.search('隔离测试口令').rows.length, 2, '隔离存档夹具有两个通道的敏感记录');
archive.stop();

const TOOLS = ['remember', 'recall', 'forget', 'chat_search'];
const ok = (msg) => console.log('✓', msg);

/** 最小宿主 0.3 语义：include 源按 agent 过滤，restrict 再收窄继承工具。 */
function host03() {
	const globals = new Map();
	const includes = [];
	const scopes = new Map();
	const layer = (agent) => {
		if (!scopes.has(agent)) scopes.set(agent, { allow: null });
		return scopes.get(agent);
	};
	const inherited = (agent) => new Map([...globals, ...includes.flatMap((src) => src.getAll(agent).map((def) => [def.name, def]))]);
	const getAll = (agent) => [...inherited(agent)].filter(([name]) => layer(agent).allow === null || layer(agent).allow.has(name)).map(([, def]) => def);
	const tools = {
		register(def) { globals.set(def.name, def); return () => globals.delete(def.name); },
		include(source) { includes.push(source); return () => includes.splice(includes.indexOf(source), 1); },
		get(name, agent) { return getAll(agent).find((def) => def.name === name); },
		getAll,
		restrict(agent, { allow }) {
			const known = inherited(agent);
			for (const name of allow) assert.ok(known.has(name), `restrict 只接受已继承的工具 ${name}`);
			layer(agent).allow = new Set(allow);
		},
		guard() { return () => {}; }
	};
	return { tools, getAll, restrict: (agent, spec) => tools.restrict(agent, spec) };
}

function makeCtx(host) {
	const effects = [];
	const handlers = new Map();
	return {
		effects, handlers,
		logger: { info() {}, warn() {}, error(msg) { throw new Error(msg); } },
		effect(fn) { effects.push(fn()); return () => {}; },
		get(name) {
			if (name === 'agents') return {};
			if (name === 'workspaceRegistry') return {};
			return undefined;
		},
		tools: host,
		systemPrompt: { section() { return () => {}; }, context() { return () => {}; } },
		on(name, fn) { handlers.set(name, fn); return () => {}; },
		webServer: { register() { return () => {}; } }
	};
}

// 宿主 0.3：真实插件注册 + 真正 setupAgent 收窄；普通 DSH 与鱼桌面/QQ/群分别建 agent。
{
	const host = host03();
	const ctx = makeCtx(host.tools);
	await apply(ctx, { masterQqUin: '10001', chatArchive: { enabled: true }, update: { enabled: false }, backup: { enabled: false } });
	const gw = testHooks.gateway;
	assert.ok(gw, '真实插件启动完成');
	const makeAgent = async (id, channelId) => {
		const agent = { id };
		const agentCtx = {
			effect: (fn) => fn(),
			tools: { restrict: (spec) => host.restrict(agent, spec) },
			systemPrompt: { section() { return () => {}; }, context() { return () => {}; } }
		};
		await gw.setupAgent(agentCtx, channelId, agent);
		return agent;
	};
	const ordinary = await makeAgent('ordinary-work', '');
	const desktop = await makeAgent('fish-desktop', 'private:10001');
	const group = await makeAgent('fish-group', 'group:777');
	for (const name of TOOLS) {
		assert.equal(host.tools.get(name, ordinary), undefined, `普通 DSH 看不到 ${name}`);
	}
	for (const name of TOOLS) {
		assert.ok(host.tools.get(name, desktop), `鱼桌面看得到 ${name}`);
		assert.ok(host.tools.get(name, group), `鱼群看得到 ${name}`);
	}
	ok('宿主 0.3：普通 DSH 不可见，鱼桌面 / QQ / 群从 setupAgent 仍可见');
	const ordinaryCtx = { agent: ordinary };
	const before = gw.db.prepare("SELECT COUNT(*) n FROM memory WHERE owner_id = 'user:master'").get().n;
	const def = host.tools.get('remember');
	assert.ok(def, 'remember 仍有定义可供手工执行');
	for (const name of TOOLS) {
		const tool = host.tools.get(name);
		const args = name === 'remember' ? { content: '普通会话不得写入', kind: 'fact' }
			: name === 'forget' ? { id: 1 }
				: { query: '主人隐私', channel: 'private:10001' };
		const result = await tool.execute(args, ordinaryCtx);
		assert.match(result, /只.*鱼|不能.*普通/, `${name} 直接执行必须拒绝，实际：${result}`);
	}
	assert.equal(await host.tools.get('chat_search').execute({ query: '主人隐私' }, ordinaryCtx), '鱼记忆工具只给鱼的聊天会话用，普通 DSH 工程会话不能访问鱼的记忆', '空通道也不得全库跨查');
	const result = await def.execute({ content: '普通会话不得写入', kind: 'fact' }, ordinaryCtx);
	assert.match(result, /只.*鱼|不能.*普通/, `remember 直接执行必须拒绝，实际：${result}`);
	assert.equal(gw.db.prepare("SELECT COUNT(*) n FROM memory WHERE owner_id = 'user:master'").get().n, before, '直接 execute 未写主人记忆');
	ok('普通 DSH 手工拿定义执行四个工具也全部拒绝，且不依赖 desktopAsMaster=false');

	// 鱼绑定桌面会话从 chat_session 恢复 channelId（不是凭 channel=dsh 认主）。
	insertChatSession(gw.db, { channel: 'qq', channelId: 'private:10001', sessionId: desktop.id, workspacePath: '', title: '鱼桌面', nowMs: Date.now() });
	insertChatSession(gw.db, { channel: 'qq', channelId: 'group:777', sessionId: group.id, workspacePath: '', title: '鱼群', nowMs: Date.now() });
	gw.soul.beginTurn(desktop.id, { channel: 'qq-private', channelId: 'private:10001', speakers: [{ person: ensureMasterPerson(gw.db, Date.now()), text: '桌面消息' }] });
	assert.match(await host.tools.get('chat_search', desktop).execute({ query: '隔离测试口令', channel: 'private:10001' }, { agent: desktop }), /主人：主人隐私：隔离测试口令/, '鱼桌面仍可跨通道查主人原话');
	for (const name of TOOLS) {
		const def = host.tools.get(name, desktop);
		const args = name === 'remember' ? { content: '鱼桌面仍可记', kind: 'fact' }
			: name === 'forget' ? { id: 999999 }
				: { query: '没有这条隐私', channel: 'private:10001' };
		const result = await def.execute(args, { agent: desktop });
		assert.doesNotMatch(result, /只.*鱼|不能.*普通/, `鱼桌面 ${name} 不得被普通 DSH 闸误伤`);
	}
	gw.soul.beginTurn(group.id, { channel: 'qq-group', channelId: 'group:777', speakers: [{ person: resolveOrCreatePerson(gw.db, { qqUin: '20002', nickname: '群友', nowMs: Date.now() }), text: '群记忆' }] });
	const groupResult = await host.tools.get('remember', group).execute({ content: '群友记忆仍可用', kind: 'fact' }, { agent: group });
	assert.match(groupResult, /已记住|已经记过/);
	assert.match(await host.tools.get('chat_search', group).execute({ query: '隔离测试口令' }, { agent: group }), /群友：群聊里也有隔离测试口令/, '鱼群默认只查当前会话');
	assert.match(await host.tools.get('chat_search', group).execute({ query: '隔离测试口令', channel: 'private:10001' }, { agent: group }), /不能翻别人的私聊/);
	ok('鱼桌面主人记忆及鱼群按人记忆路径不回归');
	for (const dispose of ctx.effects.reverse()) { try { await dispose(); } catch { /* 测试收尾忽略清理异常 */ } }
}

// 老宿主（没有 include）在独立进程重新装配真实插件：when 不能放行空 channel，guard 也拒绝。
{
	const file = new URL(import.meta.url).pathname;
	const probe = `
import assert from 'node:assert/strict';
import { tmpHome } from './test/_tmp.mjs';
process.env.DSH_HOME = tmpHome('dsh-issue-455-legacy-');
const { apply, testHooks } = await import('./lib/index.js');
const { insertChatSession } = await import('./lib/db.js');
const defs = new Map(); const effects = []; let guard;
const ctx = {
 logger: { info() {}, warn() {}, error() {} }, effect(fn) { effects.push(fn()); return () => {}; }, get() {},
 tools: { register(def, opts) { defs.set(def.name, { def, when: opts?.when }); return () => {}; }, get(name) { return defs.get(name)?.def; }, guard(fn) { guard = fn; return () => {}; } },
 systemPrompt: { section() {}, context() {} }, on() {}, webServer: { register() {} }
};
await apply(ctx, { masterQqUin: '10001', tools: { desktopAsMaster: true }, update: { enabled: false }, backup: { enabled: false } });
const ordinary = { id: 'legacy-work' };
for (const name of ['remember', 'recall', 'forget', 'chat_search']) {
 const item = defs.get(name); assert.ok(item, name + ' 已注册');
 assert.equal(item.when?.({ agent: ordinary }), false, name + ' 老宿主 when 必须拒绝普通 DSH');
 assert.match(guard({ agent: ordinary, name, arguments: {} }), /只.*鱼/, name + ' 老宿主 guard 拒绝');
 const args = name === 'remember' ? { content: '不许写', kind: 'fact' } : name === 'forget' ? { id: 1 } : { query: '秘密', channel: 'private:10001' };
 assert.match(await item.def.execute(args, { agent: ordinary }), /只.*鱼|不能.*普通/, name + ' 老宿主直接执行拒绝');
}
const master = { id: 'legacy-master' };
insertChatSession(testHooks.gateway.db, { channel: 'qq', channelId: 'private:10001', sessionId: master.id, workspacePath: '', title: '鱼主人', nowMs: Date.now() });
testHooks.gateway.soul.beginTurn(master.id, { channel: 'qq-private', channelId: 'private:10001', speakers: [] });
assert.equal(defs.get('remember').when({ agent: master }), true, '老宿主鱼会话仍可见');
assert.equal(guard({ agent: master, name: 'remember', arguments: {} }), undefined, '老宿主鱼主人 guard 仍放行');
console.log('✓ 老宿主：普通 DSH when/guard/execute 全拒绝，鱼主人路径保留');
for (const dispose of effects.reverse()) { try { await dispose(); } catch {} }
`;
	const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 30_000, env: { ...process.env, DSH_HOME: home } });
	assert.equal(run.status, 0, run.stderr || run.stdout);
	process.stdout.write(run.stdout);
}

console.log('\n#455 工具隐私：新旧宿主可见性、直接执行拒绝与鱼会话路径全部通过');
