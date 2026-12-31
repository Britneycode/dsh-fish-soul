/**
 * #404① 的**生产接线**测试：抖音群聊放行记忆类工具，到底有没有真的接上。
 *
 * 为什么单独一个套件（而不是加在 test/issue-404-douyin-group-tools.mjs 里）：
 *   那个套件直接调 `registerToolGuard(ctx, { ... })`，**自己把 MEMORY_TOOLS 传进去**。
 *   于是它证明的是「护栏逻辑本身对」，证明不了「插件启动时真的把名单传给了护栏」。
 *   🔴 这正是本仓库最常见的 bug 类（**接线零覆盖**）：
 *   生产调用点 `lib/index.js` 里那句 `registerToolGuard(ctx, { ..., MEMORY_TOOLS, ... })`
 *   一旦漏传，护栏里的 `memoryTools` 就是空集 ⇒ 抖音群里一个记忆工具都放行不了，
 *   而**所有既有测试照样全绿**（因为它们自己传了名单）。
 *
 * 所以这里走**真的 `apply()`**（真的 `lib/index.js` 启动流程）：
 *   · 从宿主 `ctx.tools.guard` 拿到**插件真的注册上去的那一个护栏**；
 *   · 用**真的 gateway**（真 ChatGateway 实例、真 soul.db 会话行）驱动它；
 *   · 断言抖音群里 `remember` / `recall` / `forget` / `chat_search` 放行，
 *     而 `run_code` 仍然被拒（run_code 是本仓红线，绝不能因为放行记忆工具而松掉）。
 *
 * 断言打的是**真护栏对真会话的返回值**（undefined = 放行，字符串 = 拒绝），
 * 不是「源码里有没有出现某个名字」——后者会被注释骗过。
 *
 * ⚠️ 不启浏览器、不发网络、不花钱：QQ / B站 / 抖音通道全部关掉。
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-404-douyin-group-wire-');

const { insertChatSession } = await import('../lib/db.js');
const mod = await import('../lib/index.js');

const ok = (m) => console.log('✓', m);
const noop = () => {};

// ── 最小宿主 ctx（照 test/rc5-token-inflation.mjs 的最小集）────────────────────────
// 关键：`ctx.tools.guard` 把插件注册上来的护栏**原样截下来**——
// 我们要验的就是「插件自己接上去的那一个」，不是测试自己造一个。
let guardFn = null;
const registeredTools = new Map();
const agentsSvc = {
	create: async (id) => ({ id, session: { id }, ctx: { agentCtx: {} } }),
	resume: async ({ resumeSessionId }) => ({ id: resumeSessionId, session: { id: resumeSessionId }, ctx: { agentCtx: {} } }),
};
const wsReg = { create: async (p) => ({ path: p, attachSession: async () => {} }), list: () => [] };
const ctx = {
	logger: { info: noop, warn: noop, error: noop, debug: noop },
	agents: agentsSvc,
	workspaceRegistry: wsReg,
	get: (name) => {
		if (name === 'agents') return agentsSvc;
		if (name === 'tools') return ctx.tools;
		if (name === 'workspaceRegistry') return wsReg;
		if (name === 'webServer') return { register: () => noop };
		return null;
	},
	tools: {
		register: (t) => { if (t?.name) registeredTools.set(t.name, t); return noop; },
		get: (n) => registeredTools.get(n),
		definitions: () => [...registeredTools.values()],
		// 🔴 这里就是本套件的全部意义：护栏是插件**真的**挂上来的，不是测试自己造的。
		guard: (fn) => { guardFn = fn; return noop; },
	},
	webServer: { register: () => noop },
	systemPrompt: { section: () => noop, context: () => noop },
	effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : noop; },
	on: () => noop,
};

await mod.apply(ctx, {
	masterQqUin: '10001',
	qq: { enabled: false },
	bili: { enabled: false },
	douyin: { enabled: false },
	embedding: { enabled: false },
});

assert.equal(typeof guardFn, 'function', 'apply() 之后宿主必须拿到工具护栏（插件没挂 = 启动就废了）');
ok('apply() 真挂了工具护栏到宿主 ctx.tools.guard');

const gw = mod.testHooks.gateway;
assert.ok(gw, 'apply() 之后 gateway 必须存在');
const db = gw.db;

// ── 在真库里造一个**抖音群**会话（真的 chat_session 行）─────────────────────────
// 护栏认「这轮是哪个通道」靠的是 turns 里的活跃通道 / 会话行 —— 这里两条都造齐，
// 让护栏走它生产里会走的分支。
const GROUP_ID = 'douyin-group:测试群';
const SESSION_ID = 'sess-douyin-group-wire-1';
insertChatSession(db, {
	channel: 'douyin',
	channelId: GROUP_ID,
	sessionId: SESSION_ID,
	workspacePath: '',
	title: '测试群',
	nowMs: Date.now(),
});
gw.turns.set(SESSION_ID, { channelId: GROUP_ID });
ok('真库里造好抖音群会话 + gateway.turns 登记活跃通道');

/** 打真护栏：返回 undefined = 放行，字符串 = 拒绝。 */
const call = (name) => guardFn({ agent: { id: SESSION_ID }, name, arguments: {} });

// ── ① 记忆类工具必须在抖音群里放行（#404① 的正文症状）────────────────────────
const MEMORY = ['remember', 'recall', 'forget', 'chat_search', 'memory_dossier'];
for (const name of MEMORY) {
	assert.equal(call(name), undefined, `抖音群里的 ${name} 必须放行（#404①）——放行不了就是生产接线漏了名单`);
}
ok('抖音群：remember / recall / forget / chat_search 全部放行（真护栏 + 真会话）');

// ── ② run_code 仍然被拒（本仓红线：放行记忆工具不许顺带放行代码执行）─────────
const rc = call('run_code');
assert.equal(typeof rc, 'string', '抖音群里 run_code 必须被拒');
assert.match(rc, /不能运行代码|不能.*代码/, 'run_code 的拒绝理由要说清是代码执行');
ok('抖音群：run_code 仍被拒');

// ── ③ 名单是逐个写死的：名字像但不在名单里的工具不放行 ────────────────────────
for (const name of ['memory_search', 'memory_list', 'recall_all', 'chat_archive_search']) {
	assert.notEqual(call(name), undefined, `抖音群里 ${name} 不该被放行（名单逐名精确）`);
}
ok('抖音群：名字像但不在名单里的工具不放行');

// ── ④ 其余工具不放行（'memory' 档位下抖音群只开记忆类工具）────────────────────
assert.notEqual(call('send_elsewhere'), undefined, '抖音群里跨平台转达不该放行');
assert.notEqual(call('some_host_tool'), undefined, '抖音群里宿主工具不该放行');
ok('抖音群：其余工具不放行');

// ── ⑤ 名单必须是**真导出**的那一份（接线用的是它，不是复制品）────────────────
const sessionModule = await import('../lib/gateway-session.js');
assert.deepEqual(sessionModule.MEMORY_TOOLS, MEMORY, 'MEMORY_TOOLS 必须就是这四个名字（生产接线用的就是它）');
ok('生产接线的 MEMORY_TOOLS 与真导出一致');

mod.testHooks.douyin = null;
mod.testHooks.douyinSocial = null;
mod.testHooks.webFetch = null;
try { db.close(); } catch { /* 已关 */ }

console.log('\n全部通过：#404① 的生产接线真的接上了（真 apply() → 真护栏 → 真会话）。');
process.exit(0);