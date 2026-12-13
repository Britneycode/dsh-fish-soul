// 系统页「运行日志」。
//
// 为什么要有它：排查「她怎么突然不对劲」时，最常问的是「插件启动挂在第几步」、
// 「人格卡挂上没有」、「会话是新建还是恢复的」。这些以前只写在宿主终端日志里，
// 重启就没了。现在记在内存里（最近 200 条），系统页能看、能贴到 issue。
//
// 这个测试钉住四件事：
//   ① 同一个 key 短时间重复只留一条，不刷屏（启动失败那种每秒一次的不会冲掉缓冲）；
//      同 key 同 detail 不累加 count（#347：已知误报不能被放大成「重复 N 次」）
//   ② 超过上限只留最近 200 条
//   ③ 未知 key 也要能显示（宁可露出机器名，也别悄悄变空白）
//   ④ describeEntry 的中文说明要能覆盖常见 detail
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('diag-log-');
const { openDatabase } = await import('../lib/db.js');
const { DiagLog, describeEntry, redactText } = await import('../lib/diag-log.js');

const db = openDatabase();
const ok = (n) => console.log('✓', n);

{
	// ① 去重：同一 key 同 detail 连发 5 次 → 1 条；同 detail 只刷新时间戳，不累加 count
	let now = 1_000_000;
	const d = new DiagLog({ db, now: () => now });
	for (let i = 0; i < 5; i++) { d.add('mount-no-ctx', { sessionId: 's1' }); now += 100; }
	const list = d.list();
	assert.equal(list.length, 1, '同一 key 短时间重复要合并成一条');
	assert.equal(list[0].count, 1, '同 key 同 detail 不累加 count（#347）');
	ok('同一 key 同 detail 短时间重复：合并成一条，不刷屏也不放大数字');
}

{
	// 去重窗口过了就另起一条
	let now = 2_000_000;
	const d = new DiagLog({ db, now: () => now });
	d.add('mount-no-ctx', { sessionId: 's1' });
	now += 6 * 60_000; // 超过 DEDUPE_MS（5 分钟）
	d.add('mount-no-ctx', { sessionId: 's1' });
	assert.equal(d.list().length, 2, '过了去重窗口要另起一条');
	ok('过了去重窗口：另起一条（不会永远合并）');
}

{
	// 两个 key 交替出现时，各自仍按窗口合并。只看队尾会拆成 4 条。
	// detail 每次不同（真的换了原因），这样还能同时验证 count 仍会累加。
	let now = 2_500_000;
	const d = new DiagLog({ db, now: () => now });
	d.add('douyin-inbox-gap:douyin:某人', { channelId: 'douyin:某人', n: 1 }, 'warn');
	now += 1000;
	d.add('douyin-inbox-gap:douyin:某某', { channelId: 'douyin:某某', n: 1 }, 'warn');
	now += 1000;
	d.add('douyin-inbox-gap:douyin:某人', { channelId: 'douyin:某人', n: 2 }, 'warn');
	now += 1000;
	d.add('douyin-inbox-gap:douyin:某某', { channelId: 'douyin:某某', n: 2 }, 'warn');
	const list = d.list();
	assert.equal(list.length, 2, `交替出现仍应各留一条，实际 ${list.length}`);
	assert.deepEqual(list.map((e) => e.count).sort(), [2, 2]);
	ok('两个 key 交替出现：各自合并，不被队尾拆开');
}

{
	// ② 上限：塞 250 条，只留 200
	let now = 3_000_000;
	const d = new DiagLog({ db, now: () => now });
	for (let i = 0; i < 250; i++) { d.add('startup-step', { step: i }); now += 6 * 60_000; } // 推过去重窗口
	const list = d.list(999);
	assert.equal(list.length, 200, '最多留 200 条');
	// 新的在前：最后一条的 step 是 249
	assert.equal(list[0].detail.step, 249, 'list() 新的在前');
	ok('超过上限只留最近 200 条');
}

{
	// ③ 未知 key：label 回落成 key 本身，不能变空白
	const d = new DiagLog({ db, now: () => 4_000_000 });
	d.add('some-new-event', { reason: 'x' });
	const list = d.list();
	assert.equal(list[0].label, 'some-new-event', '没登记的 key 要原样显示，别变空白');
	ok('没登记的 key 原样显示（宁可露机器名也不装没事）');
}

{
	// ④ describeEntry 中文说明
	const cases = [
		[{ key: 'startup-step', detail: { step: 3, name: '人格' }, count: 1 }, /第 3 步.*人格/],
		[{ key: 'context-size', detail: { chars: 1500, budget: 1200, over80: true }, count: 1 }, /1500 字.*预算 1200.*超 80%/],
		[{ key: 'resume-failed', detail: { sessionId: 'fish-soul-abc123', reason: 'not found' }, count: 1 }, /会话 fish-soul-ab.*not found/],
		[{ key: 'session-model-switch-blocked', detail: { code: 'MODEL_SWITCH_COMPACTION_FAILED', channelId: 'private:1' }, count: 1 }, /错误码 MODEL_SWITCH_COMPACTION_FAILED/],
		[{ key: 'mount-failed', detail: {}, count: 2 }, /重复 2 次/],
		[{ key: 'x', detail: {}, count: 1 }, /没有细节/]
	];
	for (const [entry, re] of cases) {
		assert.match(describeEntry(entry), re, `describeEntry 要说人话：${JSON.stringify(entry)}`);
	}
	ok('describeEntry 把常见 detail 翻成人话');
}

{
	// ⑤ 会话回收与熔断相关 key 都有中文 label
	const d = new DiagLog({ db, now: () => 4_500_000 });
	const expected = {
		'session-overflow': '上下文超限',
		'session-model-switch-blocked': '换模型被压缩闸门挡住',
		'session-overflow-recycle': '上下文满了，已换新会话',
		'session-switch-recycle': '换模型被挡，已换新会话',
		'session-switch-preflight': '换模型前预检超窗，直接换新会话',
		'session-recycle-breaker': '连续换新会话仍超限，已熔断',
		'session-manual-reset': '手动换了新会话'
	};
	for (const k of Object.keys(expected)) d.add(k, { channelId: 'private:1' }, 'warn');
	const byKey = Object.fromEntries(d.list().map((e) => [e.key, e.label]));
	for (const [k, label] of Object.entries(expected)) assert.equal(byKey[k], label, `${k} 缺少中文标签`);
	ok('会话回收与熔断 key 都有中文 label');
}

{
	// 清空
	const d = new DiagLog({ db, now: () => 5_000_000 });
	d.add('startup-step', { step: 1 });
	d.clear();
	assert.equal(d.list().length, 0, 'clear() 要清空');
	ok('清空');
}

{
	// ⑥ 启动步骤：每步一条，17 步不能被去重合并成一条（key 带步骤序号）
	let now = 6_000_000;
	const d = new DiagLog({ db, now: () => now });
	for (let i = 1; i <= 17; i++) { d.add(`startup-step:${i}`, { step: i, name: `第${i}步` }); now += 50; }
	const steps = d.list().filter((e) => e.key.startsWith('startup-step'));
	assert.equal(steps.length, 17, '17 个启动步骤要各留一条，不能被合并');
	assert.equal(steps[0].detail.step, 17, '最新的启动步骤在前');
	ok('17 个启动步骤不被合并');
}

{
	// ⑦ list() 按最近时间倒序（不是插入顺序），首次时间与最近时间分开记
	let now = 7_000_000;
	const d = new DiagLog({ db, now: () => now });
	d.add('event-a', { n: 0 });
	now += 1000;
	d.add('event-b', { n: 0 });
	now += 1000;
	d.add('event-a', { n: 1 }); // 同事件 + 同实体：合并，最近时间被刷新
	const list = d.list();
	assert.deepEqual(list.map((e) => e.key), ['event-a', 'event-b'], 'list() 要按 at 倒序，而不是插入顺序');
	assert.equal(list[0].count, 2, '合并后要记次数');
	assert.ok(list[0].firstAt < list[0].at, '首次时间与最近时间要分开');
	for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].at >= list[i].at, '时间必须倒序');
	ok('list() 按最近时间倒序，同时保留首次时间与次数');
}

{
	// ⑧ 按「事件 + 实体」去重：同一事件发生在不同会话上，不能并成一条
	let now = 8_000_000;
	const d = new DiagLog({ db, now: () => now });
	d.add('session-overflow', { sessionId: 's1', channelId: 'c1' }, 'warn');
	now += 100;
	d.add('session-overflow', { sessionId: 's2', channelId: 'c2' }, 'warn');
	assert.equal(d.list().length, 2, '不同会话的同名事件要各留一条');
	ok('同事件不同实体不合并');
}

{
	// ⑨ 会话新建不参与合并
	let now = 9_000_000;
	const d = new DiagLog({ db, now: () => now });
	d.add('session-create', { sessionId: 's1', channelId: 'c1' });
	now += 100;
	d.add('session-create', { sessionId: 's1', channelId: 'c1' });
	assert.equal(d.list().length, 2, '会话新建要一条一条看，不能被合并');
	ok('会话新建不被合并');
}

{
	// ⑩ expected：预期内的降级按 info 显示，不占警告 / 错误计数
	const d = new DiagLog({ db, now: () => 10_000_000 });
	d.add('image-skip', { reason: 'no-service', expected: true }, 'warn');
	assert.equal(d.list()[0].level, 'info', '标了 expected 的降级不该显示成警告');
	ok('预期内降级标 expected 后按 info 显示');
}

{
	// ⑪ 脱敏下沉：detail 里任何字符串（含嵌套 / 数组）进 list() 与终端前都要抹掉密钥
	const logs = [];
	const d = new DiagLog({ db, now: () => 11_000_000, log: (_level, msg) => logs.push(msg) });
	d.add('some-new-event', {
		error: 'sk-live-abcdefgh12345678 and Bearer pl41nbearerTOKEN888',
		header: 'Authorization: Basic {{SECRET_b4s1c}}',
		url: 'https://api.example.com/v1?key={{SECRET_u4lk3y}}&token={{SECRET_t0k3n}}',
		list: ['sk-live-abcdefgh12345678'],
		nested: { note: 'Authorization: Bearer {{SECRET_n3st3d}}' }
	}, 'warn');
	const text = JSON.stringify(d.list());
	assert.equal(redactText('sk-live-abcdefgh12345678'), '[已隐去]', 'redactText 也能单独复用（llm.lastError 走同一份规则）');
	for (const marker of ['musszket96767710', 'pl41nbearerTOKEN888', '{{SECRET_b4s1c}}', '{{SECRET_u4lk3y}}', '{{SECRET_t0k3n}}', '{{SECRET_n3st3d}}']) {
		assert.ok(!text.includes(marker), `list() 里还有密钥原文：${marker}`);
		assert.ok(!logs.join('\n').includes(marker), `终端输出里还有密钥原文：${marker}`);
	}
	ok('detail 里的密钥在 list() 与终端都被抹掉（含嵌套与数组）');
}

{
	// ⑫ lastKeyAt 只服务窗口内去重：条目被淘汰后 map 也要跟着收缩，不能只增不减
	let now = 12_000_000;
	const d = new DiagLog({ db, now: () => now });
	for (let i = 0; i < 250; i++) { d.add(`unique-event-${i}`, { n: i }); now += 1000; }
	assert.equal(d.list(999).length, 200, '条目仍只留 200 条');
	assert.ok(d.lastKeyAt.size <= 200, `淘汰条目后 lastKeyAt 要有界，实际 ${d.lastKeyAt.size}`);
	// 早已滑出窗口的 key 必须按新条目计，而不是被一条看不见的旧记录合并
	d.add('unique-event-0', { n: 0 });
	assert.equal(d.list(999).length, 200, '滑出窗口的旧 key 重新出现时要按新条目算');
	assert.ok(d.lastKeyAt.size <= 200, 'Map 仍然有界');
	ok('lastKeyAt 随条目淘汰收缩（有界）');
}

console.log('diag-log ok');
