// #404①：抖音群聊里的记忆类工具被身份闸全拦（一条都发不出去）。
//
// 根因：
//   ① lib/index-tools.js 的 tools.guard：抖音会话先查「唯一对话人是不是主人」，
//      查不到就 return '抖音身份尚未验证，暂不开放聊天工具' —— 这一句在所有工具判断之前。
//   ② lib/douyin-adapter.js 的 douyinUinOf：kind !== 'douyin' 恒返回 ''，
//      而抖音群的 channel_id 是 douyin-group:<群名> ⇒ douyinUin 恒空 ⇒ 群里 100% 被拦。
//      ⇒ 身份闸是「频道级」判定，抖音群没有唯一频道级身份，这道闸对群不适用。
//   ③ tools.sessionAllow 档位对抖音恒不生效（sessionOpenFor 对抖音恒 false）⇒ 对抖音是死开关。
//      本 PR 在护栏的抖音群分支里兑现档位，**不动 sessionOpenFor**（既有契约钉着，见第 8 组）。
//
// 本套件从**真实入口**验：
//   · 护栏用真的 registerToolGuard（不是手搓的假 guard）；
//   · sessionOpenFor / sessionAllowMode 用 ChatGateway.prototype 上的**真实现**
//     （手搓假实现会把真 bug 盖住 —— 见 MEMORY 里「测试 mock 自己造的字面量 = 零覆盖」）。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-issue-404-douyin-group-');

const { ChatGateway } = await import('../lib/gateway.js');
const { registerToolGuard } = await import('../lib/index-tools.js');
const { platformOf, splitChannelId } = await import('../lib/gateway-util.js');
const sessionModule = await import('../lib/gateway-session.js');

const ok = (m) => console.log('✓', m);

// ── 通道与配置 ──
const CH = {
	douyinGroup: 'douyin-group:g1',
	douyinMaster: 'douyin:master-uid',
	douyinGuest: 'douyin:guest-uid',
	qqGroup: 'group:88888',
	qqPrivate: 'private:10001',
	qqGuest: 'private:99999',
	bili: 'bili:999'
};
/** 记忆类工具的契约名单（issue #404 正文给的就是这四个）—— 逐名写死，不做前缀/类别匹配。 */
const MEMORY = ['remember', 'recall', 'forget', 'chat_search', 'memory_dossier'];
/**
 * 真的那份名单（动态取：导出被撤掉时是 undefined 而不是 SyntaxError ——
 * 那样红验证会红在「导入层」，证明不了行为坏了）。
 */
const MEMORY_TOOLS_IMPL = sessionModule.MEMORY_TOOLS;

let cfg = {
	masterQqUin: '10001',
	tools: { sessionAllow: 'memory' },
	douyin: { enabled: true },
	relay: { enabled: false }
};

const gw = Object.assign(Object.create(ChatGateway.prototype), {
	getConfig: () => cfg,
	voiceGuardReady: false,
	turns: new Map(),
	chatForSession: (id) => (Object.prototype.hasOwnProperty.call(CH, id) ? { channel_id: CH[id] } : null),
	isOurSession: (id) => Object.prototype.hasOwnProperty.call(CH, id),
	isMasterChannel: (ch) => ch === 'private:10001',
	isMasterPrivateChat: (ch) => ch === 'private:10001' || ch === 'douyin:master-uid',
	douyinUinOf: ({ channelId }) => (channelId === 'douyin:master-uid' ? '10001' : '')
	// sessionOpenFor / sessionAllowMode 故意用 ChatGateway.prototype 上的真实现
});

let guard = null;
const ctx = {
	tools: { guard: (fn) => { guard = fn; return () => {}; }, get: () => ({}) },
	effect: (fn) => { fn(); return () => {}; }
};
registerToolGuard(ctx, {
	getGateway: () => gw,
	getConfig: () => cfg,
	platformOf,
	splitChannelId,
	MEMORY_TOOLS: Array.isArray(MEMORY_TOOLS_IMPL) ? MEMORY_TOOLS_IMPL : MEMORY,
	isAllowedVoiceInput: () => false,
	webConfig: () => ({ enabled: false, provider: 'host', perDay: 0 }),
	webUsedToday: () => 0, countWebUse: () => {}, markHostWebSeen: () => {},
	CHAT_TOOLS: [...MEMORY, 'send_elsewhere', 'relay_to_friend', 'make_douyin_video', 'make_douyin_note'],
	WEB_TOOLS: ['web_search', 'web_fetch'], OWN_WEB_TOOL: 'fish_search',
	isOpenMotionTool: () => false, log: () => {}
});
assert.equal(typeof guard, 'function', '护栏挂上了');
const call = (id, name) => guard({ agent: { id }, name, arguments: {} });
const setMode = (m) => { cfg = { ...cfg, tools: { ...cfg.tools, sessionAllow: m } }; };

// ── 1. 抖音群：记忆类工具必须放行（这条就是 issue 的正文症状）──
{
	for (const name of MEMORY) {
		assert.equal(call('douyinGroup', name), undefined, `抖音群里的 ${name} 必须放行（#404①）`);
	}
	ok('抖音群：remember / recall / forget / chat_search 全部放行');
}

// ── 2. 放行名单逐名精确：像记忆的名字也得拒（不许前缀/类别匹配放开一整片）──
{
	for (const name of ['memory_search', 'memory_list', 'recall_all', 'remember_notes', 'chat_archive_search', 'Run_Code']) {
		assert.notEqual(call('douyinGroup', name), undefined, `抖音群里 ${name} 不该被放行（名单逐名精确）`);
	}
	ok('抖音群：名字像但不在名单里的工具不放行');
}

// ── 3. run_code 在抖音群里仍然不放行（本仓红线）──
{
	const r = call('douyinGroup', 'run_code');
	assert.equal(typeof r, 'string', '抖音群里 run_code 必须被拒');
	assert.match(r, /不能运行代码|不能.*代码/, 'run_code 的拒绝理由要说清是代码执行');
	ok('抖音群：run_code 仍被拒');
}

// ── 4. 「替谁动手」那类不放行（主人没在私聊里，就不能替他发东西）──
{
	for (const name of ['send_elsewhere', 'relay_to_friend', 'make_douyin_video', 'make_douyin_note']) {
		assert.notEqual(call('douyinGroup', name), undefined, `抖音群里 ${name} 不该放行`);
	}
	assert.notEqual(call('douyinGroup', 'some_host_tool'), undefined, '抖音群里宿主工具不该放行');
	ok('抖音群：替谁动手的工具与宿主工具都不放行');
}

// ── 5. 抖音私信：身份闸原样保留（私聊行为不许变）──
{
	for (const name of MEMORY) {
		assert.notEqual(call('douyinGuest', name), undefined, `抖音私信（陌生人）里 ${name} 仍被身份闸拦`);
	}
	for (const name of MEMORY) {
		assert.equal(call('douyinMaster', name), undefined, `抖音私信（主人）里 ${name} 照旧放行`);
	}
	ok('抖音私信：陌生人仍被拦、主人照旧放行');
}

// ── 6. 其它平台不许变（QQ 群 / QQ 私聊 / B站）──
{
	for (const id of ['qqGroup', 'qqPrivate', 'qqGuest', 'bili']) {
		for (const name of MEMORY) {
			assert.equal(call(id, name), undefined, `${id} 里 ${name} 照旧放行`);
		}
	}
	ok('QQ 群 / QQ 私聊 / B站：记忆类工具照旧放行');
}

// ── 7. sessionAllow='all' 对抖音群不再是死开关（run_code 仍然不放行）──
{
	setMode('all');
	assert.equal(call('douyinGroup', 'some_host_tool'), undefined, "抖音群 + 'all'：宿主工具放开（死开关修好了）");
	assert.equal(call('douyinGroup', 'send_elsewhere'), undefined, "抖音群 + 'all'：主人显式全开，其余工具也放开");
	const rc = call('douyinGroup', 'run_code');
	assert.equal(typeof rc, 'string', "抖音群 + 'all'：run_code 仍然不放行");
	assert.match(rc, /不能运行代码|不能.*代码/, "抖音群 + 'all'：run_code 的拒绝理由要说清是代码执行");
	setMode('memory');
	assert.notEqual(call('douyinGroup', 'some_host_tool'), undefined, "sessionAllow='memory' 时抖音群不放行宿主工具");
	ok("抖音群：sessionAllow='all' 生效，run_code 仍不放行");
}

// ── 8. sessionOpenFor：抖音（含抖音群）恒 false —— 既有契约不许动 ──
//    抖音的 channel_id 是昵称拼的，给它「完全放开」的会话等于拿昵称当身份
//    （test/douyin-quarantine.mjs 钉着这条）；档位由护栏的抖音群分支单独兑现。
{
	for (const mode of ['memory', 'master', 'all']) {
		setMode(mode);
		assert.equal(gw.sessionOpenFor('douyin:master-uid'), false, `sessionAllow='${mode}' 时抖音私信仍不放开`);
		assert.equal(gw.sessionOpenFor('douyin-group:g1'), false, `sessionAllow='${mode}' 时抖音群仍不做完全放开的会话`);
		assert.equal(gw.sessionOpenFor('group:88888'), mode === 'all', `sessionAllow='${mode}' 时 QQ 群照旧`);
	}
	setMode('memory');
	ok('sessionOpenFor：抖音私信与抖音群恒 false，QQ 群按档位（既有契约未动）');
}

// ── 9. 记忆类工具名单本身逐名写死（不许偷偷加进「替谁动手」那类）──
{
	assert.deepEqual(sessionModule.MEMORY_TOOLS, MEMORY, 'MEMORY_TOOLS 必须就是这四个名字');
	assert.equal(sessionModule.QQ_SESSION_TOOLS.join(','), MEMORY.join(','), 'QQ_SESSION_TOOLS 仍是这四个（没有多也没有少）');
	ok('MEMORY_TOOLS 名单就是 remember / recall / forget / chat_search');
}

console.log('\n全部通过：抖音群记忆类工具放行，其余一律不放行。');
