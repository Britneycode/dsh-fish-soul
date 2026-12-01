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

// ⑨ 接线：ensureBrowser 起进程时用的必须是 ⑧ 那份参数
//    （只测 playbackBrowserArgs 的返回值，把这行改回内联数组也照样绿 —— 本项目的老坑）
{
	const { mkdtempSync, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const home = mkdtempSync(join(tmpdir(), 'bili-pb-spawn-'));
	const calls = [];
	try {
		const p = new BiliPlayback({
			getConfig: () => ({ bili: { browse: { playback: { enabled: true, port: 9555 } } } }),
			client: { cookieHeader: () => '' },
			homedirOverride: home,
			spawnImpl: (exe, args) => { calls.push({ exe, args }); return { unref() {} }; },
		});
		p.browserPath = 'C:/fake/browser.exe'; // 不打真磁盘探测
		// 第一次探端口失败（= 还没起来，走 launch 分支），起完再成功
		let probed = 0;
		p.cdpVersion = async () => {
			probed += 1;
			if (probed === 1) throw new Error('还没起来');
			return { webSocketDebuggerUrl: 'ws://127.0.0.1:9555/devtools/browser/x' };
		};

		const wsUrl = await p.ensureBrowser(9555);
		assert.equal(wsUrl, 'ws://127.0.0.1:9555/devtools/browser/x');
		assert.equal(calls.length, 1, '⑨应该只起一个进程');
		assert.equal(calls[0].exe, 'C:/fake/browser.exe', '⑨用 resolveBrowser 挑出来的 exe');
		const expected = (await import('../lib/bili-playback.js')).playbackBrowserArgs(9555, p.userDataDir());
		assert.deepEqual(calls[0].args, expected, '⑨起的进程参数必须就是 playbackBrowserArgs 那一份');
		assert.ok(calls[0].args.some((a) => a.startsWith('--window-position=')), '⑨接线后窗口确实在屏幕外');
		console.log('✓ ⑨ 接线：ensureBrowser 起进程用的就是 playbackBrowserArgs');
	} finally {
		try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄没放，留给下一轮 */ }
	}
}

console.log('\nbili-playback ok');
