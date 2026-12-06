/**
 * 抖音模块 Phase 2 三个 P1 后续修复的单测：
 *  P1-1 熔断 vs 真空区分：feed/detail/comments 透传 circuitOpen + error，上游 httpScroll 能分清「熔断」与「没拉到」。
 *  P1-2 refreshCookies 负缓存：抓取失败后冷却期内不再探 CDP（掉登录时避免每轮轮询都抓一次），成功后清零。
 *  P1-3 锁超时僵尸任务：强制放锁记 _zombieCount、status() 暴露 zombies、写类任务（发私信/分享/收藏）遇僵尸直接拒绝。
 * 断言对象都是「拆掉修复后结果会变」的那个值（探 CDP 次数 / circuitOpen 透传 / exclusive reject），不是「函数被调用」。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DouyinHttp, registerDouyinBrowserProvider, notifyDouyinLogin } from '../lib/douyin-http.js';
import { DouyinHost } from '../lib/channels/douyin-host.js';
import { openDatabase, setActiveDataDir } from '../lib/db.js';

const tmp = mkdtempSync(join(tmpdir(), 'fish-phase2-p1-'));

try {
	// ── P1-1 熔断 vs 真空区分 ────────────────────────────────────────────────
	{
		setActiveDataDir(join(tmp, 'h-a'));
		let fetchCount = 0;
		const fakeBrowser = {
			cookies: async () => [
				{ name: 'sessionid', value: 'sess_a', domain: '.douyin.com' },
				{ name: 'UIFID', value: 'uifid_a', domain: '.douyin.com' }
			],
			eval: async () => ({ ua: 'Mozilla/5.0 Chrome/131', platform: 'MacIntel', w: 1728, h: 1117, aw: 1728, ah: 1080, iw: 1440, ih: 900, cores: 10, mem: 16 }),
		};
		const http = new DouyinHttp({
			browserProvider: () => fakeBrowser,
			circuitOpenMs: 60_000, // 构造里钳到 >=1000ms，熔断窗口内必走快失败
			fetchImpl: async () => {
				fetchCount++;
				return { status: 403, ok: false, text: async () => 'forbidden' };
			},
		});
		// 打 3 次触发熔断（第 3 次起 _circuitUntil 续期，窗口内）
		for (let k = 0; k < 3; k++) {
			const r = await http.feed(12);
			assert.equal(r.ok, false, `第 ${k + 1} 次 feed 不应 ok`);
		}
		// 熔断窗口内（_circuitUntil 未到期）：request 走 circuitOpen 快失败，不真发 fetch
		const before = fetchCount;
		const r = await http.feed(12);
		assert.equal(fetchCount, before, '熔断窗口内 feed 应快失败不真发（circuitOpen）');
		// 关键断言：透传的 circuitOpen 让上游能区分「熔断」与「真空」
		assert.equal(r.circuitOpen, true, '熔断窗口内 feed() 必须透传 circuitOpen=true（P1-1）');
		assert.equal(r.ok, false, 'ok 仍为 false');
		assert.equal(typeof r.error, 'string', '透传 error 文案，供日志区分');
		// 对照：真「空列表」时 circuitOpen 必须是 false（透传不能误标）
		const httpOk = new DouyinHttp({
			browserProvider: () => fakeBrowser,
			fetchImpl: async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ status_code: 0, aweme_list: [] }) }),
		});
		const empty = await httpOk.feed(12);
		assert.equal(empty.ok, false, '空列表 ok=false（真「空」）');
		assert.equal(empty.circuitOpen, false, '空列表不能误标 circuitOpen=true');
		console.log('✓ P1-1 熔断期 feed() 透传 circuitOpen=true；空列表 circuitOpen=false（区分）');
	}
	// ── P1-2 refreshCookies 负缓存 + 登录通知绕过冷却 ───────────────────────
	{
		setActiveDataDir(join(tmp, 'h-b'));
		const testPort = 49877;
		let cookieCaptureCount = 0;
		let loggedInNow = false;
		const fakeBrowser = {
			cookies: async () => {
				cookieCaptureCount++;
				if (!loggedInNow) return []; // 掉登录期抓不到
				return [{ name: 'sessionid', value: 'relogin_sid', domain: '.douyin.com' }];
			},
			eval: async () => ({ ua: 'Mozilla/5.0 Chrome/131', platform: 'MacIntel', w: 1728, h: 1117, aw: 1728, ah: 1080, iw: 1440, ih: 900, cores: 10, mem: 16 }),
		};
		registerDouyinBrowserProvider(testPort, () => fakeBrowser);
		const http = new DouyinHttp({
			cdpPort: testPort,
			browserProvider: () => fakeBrowser,
			circuitOpenMs: 60_000,
			fetchImpl: async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ status_code: 8, status_msg: '用户未登录' }) }),
		});
		// 第 1 次读：auth_expired → refreshCookies 抓 CDP（cookieCaptureCount=1）失败
		await http.feed(12).catch(() => {});
		assert.equal(cookieCaptureCount, 1, '第 1 次 auth_expired 应抓 1 次 CDP');
		// 第 2、3 次读（顺序调用，非并发）：负缓存挡下，不再抓
		await http.feed(12).catch(() => {});
		await http.feed(12).catch(() => {});
		// 关键断言：负缓存让顺序调用不再反复探 CDP（P1-2）
		assert.equal(cookieCaptureCount, 1, `负缓存后顺序 3 次读应只抓 1 次 CDP，实际 ${cookieCaptureCount}`);
		// 登录恢复后调用 notifyDouyinLogin 必须立即绕过 60s 负缓存并同步新 cookie
		loggedInNow = true;
		notifyDouyinLogin(testPort);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(cookieCaptureCount, 2, 'notifyDouyinLogin 必须绕过 60s 负缓存立即刷新');
		assert.equal(http.jar.get('sessionid'), 'relogin_sid', '登录通知后 jar 应同步新 sessionid');
		registerDouyinBrowserProvider(testPort, null);
		console.log('✓ P1-2 掉登录时负缓存防重探 + notifyDouyinLogin 绕过冷却立即同步');
	}

	// ── P1-3 锁超时僵尸任务：写类拒绝、读类放行、收尾/关浏览器恢复写能力 ──────
	{
		const db = openDatabase(join(tmp, 'h-c.db'));
		const host = new DouyinHost({ db, log: () => {}, getConfig: () => ({}) });
		// 制造一个僵尸：读类任务挂起，超时 + 宽限耗尽 → 强制放锁记 _zombieCount
		let finishZombie;
		const zombieGate = new Promise((r) => { finishZombie = r; });
		let aFinished = false;
		const aPromise = host.exclusive('读私信', async () => {
			await zombieGate;
			aFinished = true;
			return 'done';
		}, { maxMs: 20, abandonAfterMs: 20 });
		aPromise.catch(() => {});
		// 等它超时+放锁
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(host._zombieCount, 1, '超时未收尾应记 _zombieCount=1');
		assert.equal(aFinished, false, '旧任务仍在跑（僵尸）');
		// 关键断言：写类任务遇僵尸直接拒绝（P1-3，防并发操作输入框）
		let writeRejected = null;
		try {
			await host.exclusive('发私信', async () => 'should-not-run', { maxMs: 10, abandonAfterMs: 10 });
			writeRejected = 'no-reject';
		} catch (e) {
			writeRejected = String(e.message);
		}
		assert.ok(/超时未收尾|拒绝/.test(writeRejected), `写类任务应被拒：实际 ${writeRejected}`);
		// 读类任务照常放行（不连带拒绝）
		const readRes = await host.exclusive('读私信', async () => 'read-ok', { maxMs: 200, abandonAfterMs: 200 });
		assert.equal(readRes, 'read-ok', '读类任务应照常排队放行');
		// status() 暴露 zombies
		assert.equal(host.status().zombies, 1, 'status() 必须暴露 zombies 观测字段（P1-3）');

		// 僵尸任务最终收尾后，计数必须归零并恢复写类任务
		finishZombie();
		await aPromise.catch(() => {});
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(host._zombieCount, 0, '僵尸收尾后 _zombieCount 必须归零');
		assert.equal(host.status().zombies, 0, '僵尸收尾后 status().zombies 必须归零');
		const recoveredWrite = await host.exclusive('发私信', async () => 'write-recovered', { maxMs: 200 });
		assert.equal(recoveredWrite, 'write-recovered', '僵尸收尾后写类任务必须恢复可用');

		// 另一个挂死僵尸在调用 quitBrowser() 时也必须清零（避免重启浏览器后永久卡死）
		let finishStuck2;
		const stuckGate2 = new Promise((r) => { finishStuck2 = r; });
		const p2 = host.exclusive('读私信', async () => { await stuckGate2; }, { maxMs: 20, abandonAfterMs: 20 });
		p2.catch(() => {});
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(host._zombieCount, 1);
		await host.quitBrowser();
		assert.equal(host._zombieCount, 0, 'quitBrowser() 必须清空残留僵尸计数');
		const writeAfterQuit = await host.exclusive('发私信', async () => 'after-quit-ok', { maxMs: 200 });
		assert.equal(writeAfterQuit, 'after-quit-ok', 'quitBrowser() 后写类任务必须恢复可用');
		finishStuck2();
		await p2.catch(() => {});
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(host._zombieCount, 0, '旧任务在 quitBrowser 之后才收尾也不得把计数减成负数');

		db.close?.();
		console.log('✓ P1-3 僵尸任务记数、status 暴露、写类拒绝、读类放行与收尾/关浏览器恢复');
	}

	console.log('douyin-phase2-p1-followups ok');
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
