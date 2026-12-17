// 时间观念：她得读得出「周几」和「上一条是多久之前」。
//
// 为什么要有这个测试：`[此刻状态]` 以前只有「虚拟时间 2026-11-19 18:11」——
// 能读几点，读不出周几、也读不出隔了多久。后者是「好久不见」永远不出现的原因。
//
// 两条硬约束（参考 SillyTavern / AstrBot 的做法 + DESIGN-fish-soul.md）：
//   1. 星期和 idle 只出现在瞬态块里，不进 system 段（秒级时间戳进稳定前缀会毁掉缓存）
//   2. idle 必须在本轮 journal.add **之前**取，否则永远是「刚刚」
import assert from 'node:assert/strict';

import { stateLineText, registerHostTimeFilter, weekdayOf, idleLabel, formatPromptTime, nowLabelText, stateLineFor, hostContextSuppressed, TIME_DISPLAY_MODES } from '../lib/time-awareness.js';
import { ChatJournal } from '../lib/soul-memory.js';

const ok = (m) => console.log('✓', m);

// ── 1. weekdayOf：角色时区（UTC+8）下的星期 ──
assert.equal(weekdayOf('2026-11-19'), '周四', '2026-11-19 是周四');
assert.equal(weekdayOf('2026-11-22'), '周日', '2026-11-22 是周日');
assert.equal(weekdayOf('2026-11-21'), '周六', '2026-11-21 是周六');
assert.equal(weekdayOf(''), '', '空串不猜');
assert.equal(weekdayOf(NaN), '', 'NaN 不猜');
assert.equal(weekdayOf('2026-13-01'), '', '月份越界不猜');
assert.equal(weekdayOf('2026-11-19 18:11:00'), '周四', '带时分秒也能认（取日期部分）');
assert.equal(weekdayOf(undefined), '', 'undefined 不猜');
ok('weekdayOf：日期串算星期，认不出返回空');

// ── 2. idleLabel：30 分钟以内不值得说（同一段对话，报「刚才」是噪音）──
assert.equal(idleLabel(null), null);
assert.equal(idleLabel(29 * 60_000), null, '29 分钟不报');
assert.equal(idleLabel(30 * 60_000), '30 分钟', '30 分钟起报');
assert.equal(idleLabel(90 * 60_000), '1 小时', '整点向下取整');
assert.equal(idleLabel(25 * 3600_000), '1 天', '跨天用天');
assert.equal(idleLabel(3 * 86400_000), '3 天');
ok('idleLabel：分 / 小时 / 天，30 分钟内静默');

// ── 3. stateLineText：整行拼装 ──
{
	const line = stateLineText({
		virtualIsoLocal: '2026-11-19 18:11:00',
		weekday: '周四',
		idleMs: 3 * 3600_000,
		tone: '平静',
		slot: { range: '18:00-22:00', availability: 'idle', activity: '在宿舍刷视频' }
	});
	assert.ok(line.startsWith('[此刻状态] '), '开头标记不变');
	assert.ok(line.includes('2026-11-19 18:11:00（周四）'), `时间后面要带星期，实际：${line}`);
	assert.ok(line.includes('距上次说话 3 小时'), `要带间隔，实际：${line}`);
	assert.ok(line.includes('基调 平静'));
	assert.ok(line.includes('在宿舍刷视频'), '日程照旧');
	ok('stateLineText：星期 + 间隔 + 基调 + 时段都在');
}

// 没有 idle（同一段对话）时不留空话
{
	const line = stateLineText({ virtualIsoLocal: '2026-11-19 18:11:00', weekday: '周四', idleMs: 60_000, tone: '平静', slot: null });
	assert.ok(!line.includes('距上次说话'), `短间隔不该出现，实际：${line}`);
	assert.ok(line.includes('今天没排日程'));
	ok('stateLineText：短间隔静默、没日程照旧说明');
}

// ── 4. 接线：idleMs 必须在 journal.add 之前取 ──
// 直接测 Journal 的语义：add 之后 lastAt 立刻变，所以「先取再 add」和「先 add 再取」结果不同。
{
	const j = new ChatJournal({});
	const t0 = Date.now() - 5 * 3600_000;
	j.add('qq-private:1', { who: '他', text: '在吗', at: t0 });
	const before = j.lastSpokeAt('qq-private:1');
	assert.equal(before, t0, 'lastSpokeAt 读的是最后一条的时刻');
	const idle = Date.now() - before;
	assert.ok(idle > 4.9 * 3600_000, `先取能算出真实间隔，实际 ${idle}`);

	j.add('qq-private:1', { who: '他', text: '又来了' });
	const after = j.lastSpokeAt('qq-private:1');
	assert.ok(after > before, 'add 之后 lastAt 被刷新');
	assert.ok(Date.now() - after < 1000, '刷新后算出来就是「刚刚」—— 这就是必须先取的原因');
	ok('Journal.lastSpokeAt：先取才有真实间隔，后取永远是刚刚');
}

// 没人说过话的通道返回 0，不编造
{
	const j = new ChatJournal({});
	assert.equal(j.lastSpokeAt('qq-private:nobody'), 0);
	ok('Journal.lastSpokeAt：没说过话返回 0');
}

// ── 5. #196：关掉日程后，基调和日程整段都不该再注入 ──
{
	const off = stateLineText({
		virtualIsoLocal: '2026-11-23 23:08:00', weekday: '周一', tone: '平静', slot: null, scheduleEnabled: false
	});
	assert.equal(off, '[此刻状态] 虚拟时间 2026-11-23 23:08:00（周一）', `关掉日程后只剩时间，实际：${off}`);
	assert.ok(!off.includes('基调'), '不该再有基调');
	assert.ok(!off.includes('今天没排日程'), '不该再有「今天没排日程」');

	// 关掉时即使 slot 还在（快照里有），也不能漏出来
	const offSlot = stateLineText({
		virtualIsoLocal: '2026-11-23 23:08:00', weekday: '周一', tone: '平静',
		slot: { range: '22:00-24:00', availability: 'idle', activity: '刷视频' }, scheduleEnabled: false
	});
	assert.ok(!offSlot.includes('时段'), '关掉日程后时段也不能出现');
	assert.ok(!offSlot.includes('刷视频'), '关掉日程后活动内容也不能出现');

	// 默认不传 = 开（旧调用方行为不变）
	const def = stateLineText({ virtualIsoLocal: '2026-11-23 23:08:00', weekday: '周一', tone: '平静', slot: null });
	assert.ok(def.includes('基调 平静') && def.includes('今天没排日程'), '不传 scheduleEnabled 保持旧行为');

	// 关掉时 idle 仍要保留（它跟日程无关，是「距上次说话」）
	const offIdle = stateLineText({
		virtualIsoLocal: '2026-11-23 23:08:00', weekday: '周一', idleMs: 3 * 3600_000, scheduleEnabled: false
	});
	assert.ok(offIdle.includes('距上次说话 3 小时'), '关掉日程不影响 idle 提示');
	ok('stateLineText：#196 关掉日程后基调/时段/没排日程整段不注入，idle 不受影响');
}

// ── 6. #196 接线：index.js 的 stateLine 必须把 life.scheduleEnabled() 传进去 ──
// 只测纯函数不够——函数写对了但没人传参，关掉日程照样注入。读源码断言参数确实接上。
{
	const { readFileSync } = await import('node:fs');
	const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
	assert.ok(/scheduleEnabled:\s*life\.scheduleEnabled\(\)/.test(src),
		'index.js 的 stateLine 必须把 life.scheduleEnabled() 传给 stateLineText');
	ok('#196 接线：stateLine 把 life.scheduleEnabled() 传进 stateLineText');
}

// ── 7. #380 时间显示三档：auto（原行为）/ date / minute ──
{
	assert.deepEqual([...TIME_DISPLAY_MODES], ['auto', 'date', 'minute']);
	const iso = '2026-11-19 18:11:00';
	// auto：常态对齐到 30 分钟，问到时间才给原始值（含秒）——与改动前逐字节一致
	assert.equal(formatPromptTime(iso, 'auto', false), '2026-11-19 18:00', 'auto 常态对齐');
	assert.equal(formatPromptTime('2026-11-19 18:47:00', 'auto', false), '2026-11-19 18:30', 'auto 后半段对齐到 30');
	assert.equal(formatPromptTime(iso, 'auto', true), iso, 'auto 问到时间保持原值（含秒）');
	// date：只给日期
	assert.equal(formatPromptTime(iso, 'date', false), '2026-11-19', 'date 只留日期');
	assert.equal(formatPromptTime(iso, 'date', true), '2026-11-19', 'date 即使问到时间也不带时分');
	// minute：精确到分钟，不带秒
	assert.equal(formatPromptTime(iso, 'minute', false), '2026-11-19 18:11', 'minute 精确到分钟');
	assert.equal(formatPromptTime(iso, 'minute', true), '2026-11-19 18:11', 'minute 不受 needExactTime 影响');
	// 非法档位 / 认不出的时间串：不猜、不把 undefined 喂给模型
	assert.equal(formatPromptTime(iso, 'bogus', false), '2026-11-19 18:00', '未知档位按 auto');
	assert.equal(formatPromptTime('', 'date'), '', '空串原样返回');
	assert.equal(formatPromptTime(undefined, 'minute'), '', 'undefined 不变成字符串');
	ok('#380 formatPromptTime：auto 保持原行为，date / minute 各自生效');
}

// ── 8. #380 stateLineFor：时间档位真的进了「此刻状态」整行 ──
{
	const snapshot = {
		clock: { virtualIsoLocal: '2026-11-19 18:11:00', virtualDate: '2026-11-19' },
		today: { dailyMoodTone: '平静', currentSlot: null }
	};
	const auto = stateLineFor({ snapshot, session: null, timeDisplay: 'auto' });
	assert.ok(auto.includes('虚拟时间 2026-11-19 18:00（周四）'), `auto 常态对齐到 30 分钟，实际：${auto}`);
	const date = stateLineFor({ snapshot, timeDisplay: 'date' });
	assert.ok(date.includes('虚拟时间 2026-11-19（周四）'), `date 不带时间，实际：${date}`);
	assert.ok(!date.includes('18:'), `date 不该出现时分，实际：${date}`);
	const minute = stateLineFor({ snapshot, timeDisplay: 'minute' });
	assert.ok(minute.includes('虚拟时间 2026-11-19 18:11（周四）'), `minute 精确到分钟，实际：${minute}`);
	// auto 下用户问到时间才给精确值；这条防「为了新档位把 needExactTime 逻辑弄丢」
	const asked = stateLineFor({ snapshot, session: { speakers: [{ query: '现在几点' }] }, timeDisplay: 'auto' });
	assert.ok(asked.includes('虚拟时间 2026-11-19 18:11:00（周四）'), `auto + 问时间要给原始值，实际：${asked}`);
	// 日程开关仍走同一个入参（#196 行为不能回退）
	const noSchedule = stateLineFor({ snapshot, timeDisplay: 'minute', scheduleEnabled: false });
	assert.ok(!noSchedule.includes('基调') && !noSchedule.includes('今天没排日程'), `关掉日程后不该注入基调/日程，实际：${noSchedule}`);
	ok('#380 stateLineFor：auto / date / minute 都体现在整行里，问答精确与日程开关不回退');
}

// ── 9. #380 宿主 runtime context 屏蔽：独立开关不受工具放行影响 ──
{
	// 旧行为：受限会话（sessionOpen=false）屏蔽；工具放开的主人私聊不屏蔽
	assert.equal(hostContextSuppressed({ configured: false, channelId: 'private:10001', sessionOpen: false }), true, '受限会话照旧屏蔽');
	assert.equal(hostContextSuppressed({ configured: false, channelId: 'private:10001', sessionOpen: true }), false, '工具放开且没开开关：保持旧行为不屏蔽');
	// 新开关：工具放开的会话也屏蔽
	assert.equal(hostContextSuppressed({ configured: true, channelId: 'private:10001', sessionOpen: true }), true, '开了开关，放开工具的会话也屏蔽');
	// 没有通道（桌面会话等）本来就屏蔽
	assert.equal(hostContextSuppressed({ configured: false }), true, '没有通道时屏蔽');
	ok('#380 hostContextSuppressed：独立开关压过工具放行，默认行为不变');
}

// ── 10. #380 接线：index.js 必须把配置和开关真的传给新函数 ──
{
	const { readFileSync } = await import('node:fs');
	const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
	assert.ok(/timeDisplay:\s*currentConfig\.proactive\?\.timeDisplay\s*\?\?\s*'auto'/.test(src),
		'index.js 的 stateLine 必须把 proactive.timeDisplay 传进 stateLineFor');
	assert.ok(/configured:\s*currentConfig\.proactive\?\.suppressHostContext\s*===\s*true/.test(src),
		'index.js 必须把 proactive.suppressHostContext 传给宿主屏蔽判定');
	assert.ok(/return nowLabelText\(life\.stateSnapshot\(\)\.clock\.virtualIsoLocal,\s*currentConfig\.proactive\?\.timeDisplay\s*\?\?\s*'auto',\s*currentConfig\.proactive\?\.suppressHostContext\s*===\s*true\)/.test(src),
		'index.js 的 nowLabel 必须跟随 proactive.timeDisplay 与独立屏蔽开关');
	assert.ok(/suppressTime:\s*currentConfig\.proactive\?\.suppressHostContext\s*===\s*true/.test(src),
		'index.js 的 stateLine 必须把独立屏蔽开关传给 stateLineFor');
	assert.equal((src.match(/suppressHostContext:\s*hostContextSuppressedFor\(/g) ?? []).length, 2,
		'mountSectionsFor 与 gateway.agentSections 两处都得保留受限会话判定');
	ok('#380 接线：时间档位与宿主屏蔽开关都接进 index.js');
}

// ── 11. #380 nowLabel：主动开口 / 定时任务的前缀也跟随档位 ──
{
	const iso = '2026-11-19 18:11:00';
	assert.equal(nowLabelText(iso, 'auto'), '现在是 2026-11-19 18:11', 'auto 保持原来的精确到分钟');
	assert.equal(nowLabelText(iso, 'minute'), '现在是 2026-11-19 18:11', 'minute 精确到分钟');
	assert.equal(nowLabelText(iso, 'date'), '现在是 2026-11-19', 'date 只给日期');
	ok('#380 nowLabelText：auto/minute 保持原行为，date 不泄露时间');
}

// ── 12. #380 date 模式：主动开口唤醒文本不泄露完整时间（真走 triggerProactive）──
{
	const { tmpHome } = await import('./_tmp.mjs');
	const prevHome = process.env.DSH_HOME;
	process.env.DSH_HOME = tmpHome('dsh-380-wake-');
	const { openDatabase } = await import('../lib/db.js');
	const { ChatGateway } = await import('../lib/gateway.js');
	const db = openDatabase();
	try {
		let wake = '';
		const gw = new ChatGateway({
			ctx: { get: () => undefined },
			db,
			clock: { now: () => Date.now() },
			getConfig: () => ({ qq: { enabled: true }, masterQqUin: '10001' }),
			log: () => {},
			channel: { connected: true, selfId: '1000', send: async () => 'mid-1', isFriend: () => true },
			soul: {
				beginTurn: () => {},
				nowLabel: () => nowLabelText('2026-11-19 18:11:00', 'date'),
				resolvePerson: () => null, memorizeUnanswered: () => {},
				availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => []
			}
		});
		gw.judgeTurn = async () => {};
		const agent = { id: 'sess-380-wake', followup: async (payload) => { wake = payload.content[0].text; } };
		gw.ensureSession = async () => agent;
		gw.bound.set(agent.id, { channel_id: 'private:10001', session_id: agent.id, workspace_path: process.env.DSH_HOME, title: 'QQ·主人', paused: 0 });
		const p = gw.triggerProactive('private:10001', '好久没说话了');
		await new Promise((r) => setTimeout(r, 40));
		assert.ok(wake.startsWith('【主动开口】'), `应取到唤醒文本，实际：${wake}`);
		assert.ok(wake.includes('2026-11-19'), `日期仍要在，实际：${wake}`);
		assert.ok(!/\d{2}:\d{2}/.test(wake), `date 模式唤醒文本不能出现完整时间，实际：${wake}`);
		const waiterKey = [...gw.waiters.keys()][0];
		gw.waiters.get(waiterKey)?.resolve(true);
		clearTimeout(gw.waiters.get(waiterKey)?.timer);
		gw.waiters.delete(waiterKey);
		await p;
	} finally {
		db.close();
		if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
	}
	ok('#380 date 模式：主动开口唤醒文本只剩日期，不泄露完整时间');
}

// #446 新导出直接调用：关闭时不注册任何监听器。
{
	const listeners = new Map();
	registerHostTimeFilter({ on: (name) => listeners.set(name, true) }, false, () => {});
	assert.equal(listeners.size, 0);
}

// ── 13. #446：独立开关也关掉插件自己的时间，其它状态与默认行为不变 ──
{
	const snapshot = {
		clock: { virtualIsoLocal: '2026-12-17 14:58:00', virtualDate: '2026-12-17' },
		today: { dailyMoodTone: '平静', currentSlot: { range: '14:00-18:00', availability: 'idle', activity: '看书' } }
	};
	const off = stateLineFor({ snapshot, suppressTime: true });
	assert.equal(off, '[此刻状态] 基调 平静；时段 14:00-18:00（idle）她今天大概这么打算：看书');
	assert.ok(!off.includes('2026-12-17') && !off.includes('14:58') && !off.includes('周四'));
	assert.ok(!off.includes('虚拟时间'));
	const on = stateLineFor({ snapshot, suppressTime: false });
	assert.ok(on.includes('虚拟时间 2026-12-17 14:30（周四）'));
	assert.equal(nowLabelText(snapshot.clock.virtualIsoLocal, 'auto', true), '');
	assert.equal(nowLabelText(snapshot.clock.virtualIsoLocal, 'date', true), '');
	assert.equal(nowLabelText(snapshot.clock.virtualIsoLocal, 'minute', false), '现在是 2026-12-17 14:58');
	assert.equal(stateLineFor({ snapshot, scheduleEnabled: false, suppressTime: true }), '', '时间/日程都关且无 idle 时不留空状态块');
	ok('#446：关闭时间后仍保留心情/日程；主动开口不注入时间；默认显示不变');
}

// ── 14. #446 接线：真实主动开口不带时间，也不留下空逗号 ──
{
	const { tmpHome } = await import('./_tmp.mjs');
	const prevHome = process.env.DSH_HOME;
	process.env.DSH_HOME = tmpHome('dsh-446-wake-');
	const { openDatabase } = await import('../lib/db.js');
	const { ChatGateway } = await import('../lib/gateway.js');
	const db = openDatabase();
	try {
		let wake = '';
		const gw = new ChatGateway({
			ctx: { get: () => undefined }, db, clock: { now: () => Date.now() },
			getConfig: () => ({ qq: { enabled: true }, masterQqUin: '10001' }),
			log: () => {}, channel: { connected: true, selfId: '1000', send: async () => 'mid-1', isFriend: () => true },
			soul: { beginTurn: () => {}, nowLabel: () => nowLabelText('2026-12-17 14:58:00', 'auto', true), resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [] }
		});
		gw.judgeTurn = async () => {};
		const agent = { id: 'sess-446-wake', followup: async (payload) => { wake = payload.content[0].text; } };
		gw.ensureSession = async () => agent;
		gw.bound.set(agent.id, { channel_id: 'private:10001', session_id: agent.id, workspace_path: process.env.DSH_HOME, title: 'QQ·主人', paused: 0 });
		const pending = gw.triggerProactive('private:10001', '好久没说话了');
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.ok(wake.startsWith('【主动开口】你想主动找对方说话。'), `关闭时间后不留空逗号，实际：${wake}`);
		assert.ok(!wake.includes('2026-12-17') && !wake.includes('14:58') && !wake.includes('现在是'), `唤醒不能带时间，实际：${wake}`);
		const waiterKey = [...gw.waiters.keys()][0];
		gw.waiters.get(waiterKey)?.resolve(true);
		clearTimeout(gw.waiters.get(waiterKey)?.timer);
		gw.waiters.delete(waiterKey);
		await pending;
	} finally {
		db.close();
		if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
	}
	ok('#446 主动开口：独立开关关闭插件时间且不留空标点');
}

console.log('时间观念：测试全部通过');
