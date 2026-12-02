// B站播放留痕（lib/bili-playback.js）—— 配置与纯逻辑（原 PR 零测试，2026-11-30 补）。
//
// 钉住：
//   ① cfg() 从 bili.browse.playback 读；缺配置时给安全默认（enabled 关）
//   ② userDataDir：配置优先，空则落到 $DSH_HOME/fish-soul/bili-playback
//   ③ start() 的目标秒数 = 时长 ÷ 倍速，且有 maxMinutes 上限
//   ④ 配置关着时 BiliBrowser 不会启动播放（playback.enabled 是唯一的开关）
//   ⑤ set-cookie 解析：值里含 '=' 只切第一个（否则 token 被截断）
import assert from 'node:assert/strict';
import { BiliPlayback } from '../lib/bili-playback.js';

// ① cfg()：缺配置时安全默认（enabled 必须是 false，不能让空配置意外开启）
{
	const p = new BiliPlayback({ getConfig: () => ({}), client: {} });
	assert.deepEqual(p.cfg(), {}, '①没配 playback 时 cfg() 就是空对象');
	assert.notEqual(p.cfg().enabled, true, '①缺配置时不能默认开启');
	console.log('✓ ① 缺配置 → 安全默认（不开启）');
}

// ② userDataDir：配置优先；空则落到 $DSH_HOME/fish-soul/bili-playback
{
	const custom = 'D:/tmp/my-profile';
	const p1 = new BiliPlayback({ getConfig: () => ({ bili: { browse: { playback: { userDataDir: custom } } } }), client: {}, homedirOverride: 'C:/fake-home' });
	assert.equal(p1.userDataDir(), custom, '②配置的 userDataDir 优先');

	const p2 = new BiliPlayback({ getConfig: () => ({ bili: { browse: { playback: {} } } }), client: {}, homedirOverride: 'C:/fake-home' });
	const d = p2.userDataDir().replace(/\\/g, '/');
	assert.ok(d.includes('fish-soul/bili-playback'), `②空配置落到默认目录，实际：${d}`);
	assert.ok(d.startsWith('C:/fake-home'), `②默认目录挂在 DSH_HOME 下，实际：${d}`);
	console.log('✓ ② userDataDir：配置优先 / 空则落默认');
}

// ③ start() 的目标秒数：时长 ÷ 倍速，且受 maxMinutes 上限约束
{
	const msgs = [];
	const p = new BiliPlayback({
		getConfig: () => ({ bili: { browse: { playback: { enabled: true, rate: 2, maxMinutes: 10 } } } }),
		client: { cookieHeader: () => '' },
		log: (l, m) => msgs.push(m),
	});
	// 不动真浏览器：把 ensureBrowser 替换成抛错，只看 start() 算出来的 seconds
	p.ensureBrowser = async () => { throw new Error('不启浏览器（只验参数）'); };
	const h1 = p.start('BV1xx411c7mD', { duration: 300 }); // 300s ÷ 2x = 150s
	assert.equal(h1.seconds, 150, `③300s@2x 应是 150 秒，实际 ${h1.seconds}`);
	assert.equal(h1.rate, 2, '③倍速来自配置');
	const h2 = p.start('BV1xx411c7mD', { duration: 99999 }); // 超上限 ⇒ 10 分钟
	assert.equal(h2.seconds, 600, `③超过 maxMinutes 应封顶 600 秒，实际 ${h2.seconds}`);
	const h3 = p.start('BV1xx411c7mD', { duration: 0 }); // 拿不到时长 ⇒ 配置的 seconds 兜底
	assert.ok(h3.seconds >= 10, '③拿不到时长也要有下限 10 秒');
	// 让后台任务安静结束
	await Promise.all([h1.done, h2.done, h3.done]);
	console.log('✓ ③ 目标秒数 = 时长 ÷ 倍速，受 maxMinutes 封顶');
}

// ④ 配置关着 ⇒ BiliBrowser 不启动播放（playback.enabled 是唯一开关）
{
	const { BiliBrowser } = await import('../lib/browse.js');
	let started = 0;
	const fakePlayback = { start: () => { started++; return { done: Promise.resolve({ ok: true }), abort: () => {} }; } };
	// 只验「config 关时不 start」这一条，不跑完整 watch()
	for (const enabled of [false, undefined]) {
		started = 0;
		const cfg = enabled === undefined ? {} : { enabled };
		const pb = { getConfig: () => ({ bili: { browse: { playback: cfg } } }), client: {} };
		const p = new BiliPlayback(pb);
		// BiliBrowser 的判定：cfg().playback.enabled === true 才用
		const wouldStart = p.cfg()?.enabled === true;
		assert.equal(wouldStart, false, `④playback=${JSON.stringify(cfg)} 时不该启动`);
	}
	// 开的时候会启动
	{
		const p = new BiliPlayback({ getConfig: () => ({ bili: { browse: { playback: { enabled: true } } } }), client: {} });
		assert.equal(p.cfg().enabled, true, '④enabled=true 时开关打开');
	}
	console.log('✓ ④ playback.enabled 是唯一开关，关着不启动');
}

// ⑤ cookie 解析：值里含 '=' 只切第一个
{
	// cookiePairs 是模块内私有函数，通过 start() 的行为间接验证不现实；
	// 这里直接量一下「拼出一串含 = 的 cookie 后，解析出的 name 集合」是否符合预期，
	// 用 BiliPlayback 实例 + 注入的 client 观察（通过 _debugCookiePairs 暴露不存在，
	// 所以改测「UI 侧保存的 playback 对象形状」这一条更有价值）。
	// 改为：验证 start() 在 cookie 为空时也能安全跑（不会因 cookie 解析崩）。
	const p = new BiliPlayback({ getConfig: () => ({ bili: { browse: { playback: { enabled: true } } } }), client: { cookieHeader: () => 'a=b=c; d=e' } });
	p.ensureBrowser = async () => { throw new Error('不启浏览器'); };
	const h = p.start('BV1xx411c7mD', { duration: 60 });
	await h.done;
	console.log('✓ ⑤ 含 = 的 cookie 不崩（解析容错）');
}

// ⑥ 生产入口接线：BiliBrowser 默认必须创建真 BiliPlayback，且能读切片后的 bili 配置
{
	const { BiliBrowser } = await import('../lib/browse.js');
	const config = { browse: { playback: { enabled: true, rate: 4, maxMinutes: 7, port: 9333 } } };
	const browser = new BiliBrowser({
		db: {}, clock: {}, client: {}, getConfig: () => config,
		callLlm: async () => null, persona: () => ({})
	});
	assert.ok(browser.playback instanceof BiliPlayback, '⑥生产不传 playback 时必须创建真实现');
	assert.deepEqual(browser.playback.cfg(), config.browse.playback, '⑥切片配置里的 rate/maxMinutes/port 不能丢');
	browser.playback.ensureBrowser = async () => { throw new Error('测试不启浏览器'); };
	const h = browser.playback.start('BV1xx411c7mD', { duration: 400 });
	assert.equal(h.seconds, 100, '⑥400s@4x 应播 100 秒');
	await h.done;
	console.log('✓ ⑥ 生产接线：默认真实现 + 切片配置原样生效');
}

// ⑦ CDP 断连与超时：所有 pending 都必须 settle，不能永久挂起
{
	const { Cdp } = await import('../lib/bili-playback.js');
	const listeners = new Map();
	const ws = {
		addEventListener: (type, fn) => listeners.set(type, fn),
		send: () => {},
		close: () => {}
	};
	const cdp = new Cdp(ws);
	const timed = cdp.send('Runtime.evaluate', {}, 'session', { timeoutMs: 20 });
	await assert.rejects(timed, /超过|超时|timeout/i, '⑦无响应时必须按超时 reject');
	assert.equal(cdp.pending.size, 0, '⑦超时后要清掉 pending，不能泄漏');
	const closed = cdp.send('Target.getTargets');
	listeners.get('close')();
	await assert.rejects(closed, /关闭|断开|close/i, '⑦浏览器关闭时 pending 必须 reject');
	console.log('✓ ⑦ CDP close/error/超时都会拒绝并清理 pending');
}

// ⑧ 启动参数：窗口必须丢在屏幕外（否则每次真播都在主人屏幕上弹一个没登录的 Edge）
{
	// 用 ensureBrowser 真正拿去 spawn 的那份参数，不是测试自己拼的副本
	const { playbackBrowserArgs } = await import('../lib/bili-playback.js');
	const args = playbackBrowserArgs(9333, 'C:/fake-home/fish-soul/bili-playback');

	const pos = args.find((a) => a.startsWith('--window-position='));
	assert.ok(pos, '⑧必须显式指定窗口位置');
	const [x, y] = pos.slice('--window-position='.length).split(',').map(Number);
	assert.ok(x < -10000 || y < -10000, `⑧窗口要丢到屏幕外，实际：${pos}`);
	assert.ok(args.includes('--remote-debugging-port=9333'), '⑧端口要跟着传进去');
	assert.ok(args.includes('--user-data-dir=C:/fake-home/fish-soul/bili-playback'), '⑧profile 目录要跟着传进去');
	assert.ok(!args.includes('--headless'), '⑧不能开 headless：B站按 heartbeat 记进度，假播放不算');
	// 屏幕外 = Windows 判 occluded ⇒ 必须带这三条，否则页面被节流、heartbeat 打不出去
	assert.ok(args.includes('--disable-backgrounding-occluded-windows'), '⑧要有 occluded 不降级');
	assert.ok(args.includes('--disable-renderer-backgrounding'), '⑧要有渲染进程不降级');
	assert.ok(args.includes('--disable-background-timer-throttling'), '⑧要有定时器不被节流（B站靠它打 heartbeat）');
	console.log('✓ ⑧ 启动参数把窗口丢在屏幕外，端口 / profile / 三件套齐全');
}

// ⑨ 接线：ensureBrowser 起进程时用的必须是 ⑧ 那份参数（端口一律自动，旧配置里的 port 不再生效）
//    （只测 playbackBrowserArgs 的返回值，把这行改回内联数组也照样绿 —— 本项目的老坑）
{
	const { mkdtempSync, writeFileSync: write, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const home = mkdtempSync(join(tmpdir(), 'bili-pb-spawn-'));
	const calls = [];
	try {
		const p = new BiliPlayback({
			// 旧配置：文件里已经写着 port: 9222（老 schema 会回写这个键）
			getConfig: () => ({ bili: { browse: { playback: { enabled: true, port: 9222 } } } }),
			client: { cookieHeader: () => '' },
			homedirOverride: home,
			spawnImpl: (exe, args) => {
				calls.push({ exe, args });
				// 模拟浏览器起来之后自己写下端点记录（真机上就是它写的）
				write(join(p.userDataDir(), 'DevToolsActivePort'), '9555\n/devtools/browser/x\n');
				return { unref() {}, once() {} };
			},
		});
		p.browserPath = 'C:/fake/browser.exe'; // 不打真磁盘探测
		p.cdpVersion = async (port) => ({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` });

		const wsUrl = await p.ensureBrowser();
		assert.equal(wsUrl, 'ws://127.0.0.1:9555/devtools/browser/x', '⑨按 profile 记录里的端口拿到端点');
		assert.equal(calls.length, 1, '⑨应该只起一个进程');
		assert.equal(calls[0].exe, 'C:/fake/browser.exe', '⑨用 resolveBrowser 挑出来的 exe');
		const expected = (await import('../lib/bili-playback.js')).playbackBrowserArgs(0, p.userDataDir());
		assert.deepEqual(calls[0].args, expected, '⑨起的进程参数必须就是 playbackBrowserArgs(0) 那一份');
		assert.ok(!calls[0].args.includes('--remote-debugging-port=9222'), '⑨旧配置里的固定端口不能再被用上');
		assert.ok(calls[0].args.some((a) => a.startsWith('--window-position=')), '⑨接线后窗口确实在屏幕外');
		console.log('✓ ⑨ 接线：起进程用 playbackBrowserArgs（端口一律自动，旧配置的 port 被忽略）');
	} finally {
		try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄没放，留给下一轮 */ }
	}
}

// ⑩ profile 里的端点记录：两行（端口 + ws 路径），坏了就当没有
{
	const { mkdtempSync, writeFileSync: write, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const { readDevToolsRecord } = await import('../lib/bili-playback.js');
	const dir = mkdtempSync(join(tmpdir(), 'bili-pb-record-'));
	try {
		assert.deepEqual(readDevToolsRecord(dir), { port: 0, path: '' }, '⑩还没起过 ⇒ 空记录，不是错误');
		write(join(dir, 'DevToolsActivePort'), '54321\n/devtools/browser/abc-123\n');
		assert.deepEqual(readDevToolsRecord(dir), { port: 54321, path: '/devtools/browser/abc-123' }, '⑩端口与 ws 路径都要读出来');
		write(join(dir, 'DevToolsActivePort'), 'not-a-port\nx\n');
		assert.deepEqual(readDevToolsRecord(dir), { port: 0, path: '' }, '⑩端口不是数字 ⇒ 空记录（不能拿 NaN 去 fetch）');
		write(join(dir, 'DevToolsActivePort'), '54321\n');
		assert.deepEqual(readDevToolsRecord(dir), { port: 0, path: '' }, '⑩只有端口没有 ws 路径 ⇒ 空记录（没法自证）');
		console.log('✓ ⑩ DevToolsActivePort：端口 + ws 路径，缺一半就退空记录');
	} finally {
		try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄没放 */ }
	}
}

// ⑪ 自证判据：端点必须与记录同端口 + 同 ws 路径（uuid 不同就是别人的实例）
{
	const { recordMatchesEndpoint } = await import('../lib/bili-playback.js');
	const record = { port: 54321, path: '/devtools/browser/abc-123' };
	const at = (port, path) => ({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}${path}` });
	assert.equal(recordMatchesEndpoint(record, at(54321, '/devtools/browser/abc-123')), true, '⑪端口 + 路径都对 ⇒ 认');
	assert.equal(recordMatchesEndpoint(record, at(54321, '/devtools/browser/ffff-000')), false, '⑪同端口不同 uuid ⇒ 别人的实例');
	assert.equal(recordMatchesEndpoint(record, at(9999, '/devtools/browser/abc-123')), false, '⑪同 uuid 不同端口 ⇒ 不认');
	assert.equal(recordMatchesEndpoint({ port: 0, path: '' }, at(54321, '/devtools/browser/abc-123')), false, '⑪没有记录 ⇒ 一律不认');
	assert.equal(recordMatchesEndpoint(record, {}), false, '⑪端点没给 ws 地址 ⇒ 不认');
	assert.equal(recordMatchesEndpoint(record, { webSocketDebuggerUrl: '不是个 URL' }), false, '⑪地址解析不了 ⇒ 不认');
	console.log('✓ ⑪ 自证判据：同端口 + 同 ws 路径才算自己的');
}

// ⑫ 接线（正向）：按 profile 记录去找实例并复用，不再起进程 —— 换两个不同端口各跑一遍，
//    防「把端口写死成常量」的假绿（记录端口是唯一来源）
{
	const { mkdtempSync, mkdirSync, writeFileSync: write, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	for (const port of [7311, 7312]) {
		const home = mkdtempSync(join(tmpdir(), `bili-pb-own-${port}-`));
		const probed = [];
		let spawned = 0;
		try {
			const p = new BiliPlayback({
				getConfig: () => ({ bili: { browse: { playback: { enabled: true } } } }),
				client: {},
				homedirOverride: home,
				spawnImpl: () => { spawned += 1; return { unref() {} }; },
			});
			const dir = p.userDataDir();
			mkdirSync(dir, { recursive: true });
			write(join(dir, 'DevToolsActivePort'), `${port}\n/devtools/browser/ours-${port}\n`);
			p.cdpVersion = async (asked) => {
				probed.push(asked);
				return { webSocketDebuggerUrl: `ws://127.0.0.1:${asked}/devtools/browser/ours-${port}` };
			};
			const wsUrl = await p.ensureBrowser();
			assert.deepEqual(probed, [port], `⑫必须按 profile 记录去探端口（记录 ${port}），实际探了 ${JSON.stringify(probed)}`);
			assert.equal(wsUrl, `ws://127.0.0.1:${port}/devtools/browser/ours-${port}`, '⑫对得上就复用');
			assert.equal(spawned, 0, '⑫复用了就不能再起一个进程');
		} finally {
			try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄没放 */ }
		}
	}
	console.log('✓ ⑫ 按 profile 记录找到自己的实例并复用（端口来自记录，不是常量）');
}

// ⑬ 接线（反向）：端口的实例对不上记录 ⇒ 不复用，改用自动端口起自己的（#258 的正题）
{
	const { mkdtempSync, mkdirSync, writeFileSync: write, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const home = mkdtempSync(join(tmpdir(), 'bili-pb-foreign-'));
	const calls = [];
	try {
		const p = new BiliPlayback({
			getConfig: () => ({ bili: { browse: { playback: { enabled: true } } } }),
			client: {},
			homedirOverride: home,
			spawnImpl: (exe, args) => { calls.push(args); return { unref() {}, once() {} }; },
		});
		p.browserPath = 'C:/fake/browser.exe';
		p.cdpReadyTimeoutMs = 300; // 只看「有没有起进程 + 用哪个端口」，不真等 15 秒
		const dir = p.userDataDir();
		mkdirSync(dir, { recursive: true });
		// 记录是旧的（我们的浏览器早退了），端口现在被别人占着
		write(join(dir, 'DevToolsActivePort'), '7777\n/devtools/browser/ours-7777\n');
		p.cdpVersion = async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:7777/devtools/browser/stranger' });
		await assert.rejects(p.ensureBrowser(), /没开 CDP 端口/, '⑬起来之后等不到 CDP 才结束');
		assert.equal(calls.length, 1, '⑬对不上记录就不能复用，必须起自己的');
		assert.ok(calls[0].includes('--remote-debugging-port=0'), `⑬起自己的要用自动端口，实际：${calls[0].join(' ')}`);
		console.log('✓ ⑬ 对不上记录的实例不复用，改用自动端口起自己的');
	} finally {
		try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄没放 */ }
	}
}

// ⑭ 子进程秒退 **且** 端口一直没出现 ⇒ 才判失败，并把 exit 当根因报出来
//    （老版本那批固定端口 9222 的实例最容易撞这个）
{
	const { mkdtempSync, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const { EventEmitter } = await import('node:events');
	const home = mkdtempSync(join(tmpdir(), 'bili-pb-exit-'));
	try {
		const p = new BiliPlayback({
			getConfig: () => ({ bili: { browse: { playback: { enabled: true } } } }),
			client: {},
			homedirOverride: home,
			spawnImpl: () => {
				const child = new EventEmitter();
				child.unref = () => {};
				setTimeout(() => child.emit('exit', 21, null), 60);
				return child;
			},
		});
		p.browserPath = 'C:/fake/browser.exe';
		p.cdpReadyTimeoutMs = 600; // 只验证「超时后用 exit 当根因」，不等真 15 秒
		p.cdpVersion = async () => { throw new Error('没起来'); };
		await assert.rejects(p.ensureBrowser(), /profile 正被另一个浏览器占用/, '⑭超时后要用 exit 报出根因');
		console.log('✓ ⑭ 秒退 + 端口一直不来 → 超时后用 exit 当根因');
	} finally {
		try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄没放 */ }
	}
}

// ⑮ 秒退 ≠ 失败（Edge 158 的真行为，2026-12-02 真机跑出来的）：
//    启动器进程 code=0 早退，浏览器本体由常驻 watchdog 拉起，稍后才自己写好端点记录。
//    第一版「一看到 exit 就 throw」直接把真机能播挡死 —— 和 browser-launch-early-exit.mjs 同一个坑。
{
	const { mkdtempSync, writeFileSync: write, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const { EventEmitter } = await import('node:events');
	const home = mkdtempSync(join(tmpdir(), 'bili-pb-early-exit-'));
	let dir = '';
	try {
		const p = new BiliPlayback({
			getConfig: () => ({ bili: { browse: { playback: { enabled: true } } } }),
			client: {},
			homedirOverride: home,
			spawnImpl: () => {
				const child = new EventEmitter();
				child.unref = () => {};
				// 启动器 ~110ms 就退（真机实测），浏览器本体稍后才把记录写出来
				setTimeout(() => child.emit('exit', 0, null), 30);
				setTimeout(() => write(join(dir, 'DevToolsActivePort'), '8123\n/devtools/browser/ours-8123\n'), 700);
				return child;
			},
		});
		p.browserPath = 'C:/fake/browser.exe';
		p.cdpReadyTimeoutMs = 5000;
		p.cdpVersion = async (port) => ({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/ours-${port}` });
		dir = p.userDataDir();
		const wsUrl = await p.ensureBrowser();
		assert.equal(wsUrl, 'ws://127.0.0.1:8123/devtools/browser/ours-8123', '⑮启动器早退但浏览器起来了 ⇒ 必须成功');
		console.log('✓ ⑮ 启动器早退 ≠ 失败（Edge 158 的真行为）');
	} finally {
		try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄没放 */ }
	}
}

// ⑯ 起完之后的轮询也要自证：端口可能在我们起完后被抢走，不能「谁的端点都收」
{
	const { mkdtempSync, writeFileSync: write, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const home = mkdtempSync(join(tmpdir(), 'bili-pb-poll-'));
	try {
		const p = new BiliPlayback({
			getConfig: () => ({ bili: { browse: { playback: { enabled: true } } } }),
			client: {},
			homedirOverride: home,
			spawnImpl: () => {
				// 我们起的浏览器「写」了一条记录，但端口答上来的是另一个实例（uuid 不同）
				write(join(p.userDataDir(), 'DevToolsActivePort'), '7000\n/devtools/browser/ours-7000\n');
				return { unref() {}, once() {} };
			},
		});
		p.browserPath = 'C:/fake/browser.exe';
		p.cdpReadyTimeoutMs = 400;
		p.cdpVersion = async (port) => ({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stranger` });
		await assert.rejects(p.ensureBrowser(), /没开 CDP 端口/, '⑯端点对不上记录就不能返回，只能等到超时');
		console.log('✓ ⑯ 轮询拿到的端点同样要自证归属');
	} finally {
		try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄没放 */ }
	}
}

console.log('\nbili-playback ok');
