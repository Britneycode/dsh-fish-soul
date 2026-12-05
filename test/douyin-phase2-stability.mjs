/**
 * 抖音模块 Phase 2 稳定性优化单测：
 *  1. DouyinHttp 响应分类、动态真实浏览器指纹同步、single-flight 自动刷新 Cookie 与读重试（写不重试）、风控熔断器；
 *  2. DouyinHost.exclusive 优先级调度、AbortSignal 超时取消与防永久死锁宽限释放；
 *  3. DouyinHost.withWorkTab 双标签页隔离（不阻塞主私信锁、超时自动销毁）与单会话降级。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DouyinHttp, classifyHttpResponse, registerDouyinBrowserProvider, notifyDouyinLogin } from '../lib/douyin-http.js';
import { DouyinHost } from '../lib/channels/douyin-host.js';
import { openDatabase, setActiveDataDir } from '../lib/db.js';

const tmp = mkdtempSync(join(tmpdir(), 'fish-soul-dy-p2-'));

try {
	// ── 1. classifyHttpResponse + DouyinHttp 自动刷新 Cookie / 动态指纹 / 熔断器 ──
	{
		assert.equal(classifyHttpResponse({ status: 200, ok: true, json: { status_code: 0 }, text: '{"status_code":0}' }), 'ok');
		assert.equal(classifyHttpResponse({ status: 200, ok: true, json: { status_code: 8, status_msg: '用户未登录' }, text: '{"status_code":8}' }), 'auth_expired');
		assert.equal(classifyHttpResponse({ status: 401, ok: false, json: null, text: '' }), 'auth_expired');
		assert.equal(classifyHttpResponse({ status: 200, ok: true, json: null, text: '   ' }), 'risk_empty');
		assert.equal(classifyHttpResponse({ status: 403, ok: false, json: null, text: 'forbidden' }), 'rate_limit');
		assert.equal(classifyHttpResponse({ status: 429, ok: false, json: null, text: '' }), 'rate_limit');
		assert.equal(classifyHttpResponse({ status: 502, ok: false, json: null, text: '' }), 'transient');

		setActiveDataDir(join(tmp, 'h1'));
		let cookieCaptureCount = 0;
		let fetchCount = 0;
		let seenUa = '';
		let seenUrl = '';
		const fakeBrowser = {
			cookies: async () => {
				cookieCaptureCount++;
				await new Promise((r) => setTimeout(r, 20));
				return [
					{ name: 'sessionid', value: `fresh_sess_${cookieCaptureCount}`, domain: '.douyin.com' },
					{ name: 'UIFID', value: 'uifid_test_1', domain: '.douyin.com' }
				];
			},
			eval: async () => ({
				ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36',
				platform: 'MacIntel',
				w: 1728, h: 1117, aw: 1728, ah: 1080, iw: 1440, ih: 900, cores: 10, mem: 16
			})
		};

		const http = new DouyinHttp({
			browserProvider: () => fakeBrowser,
			circuitOpenMs: 60_000,
			fetchImpl: async (url, init) => {
				fetchCount++;
				seenUa = init.headers['User-Agent'];
				seenUrl = String(url);
				if (fetchCount === 1) {
					return { status: 200, ok: true, text: async () => JSON.stringify({ status_code: 8, status_msg: '用户未登录' }) };
				}
				return { status: 200, ok: true, text: async () => JSON.stringify({ status_code: 0, aweme_list: [{ aweme_id: '123' }] }) };
			}
		});
		// 预先塞一份旧 cookie，模拟过期
		http.jar = new Map([['sessionid', 'old_sess'], ['UIFID', 'uifid_old']]);
		http.loaded = true;
		http.savedAt = Date.now();

		// 1a. 读请求遇到 status_code=8 自动刷新 Cookie 并透明重试 1 次，且携带真实浏览器指纹
		const feedRes = await http.feed(5);
		assert.equal(feedRes.ok, true);
		assert.equal(fetchCount, 2, '读请求遇到登录过期应自动刷新 Cookie 并重试一次');
		assert.equal(cookieCaptureCount, 1);
		assert.ok(seenUa.includes('Chrome/131.0.6778.86'), `应同步真实 UA，实际：${seenUa}`);
		assert.ok(seenUrl.includes('browser_platform=MacIntel') && seenUrl.includes('browser_version=131.0.6778.86'));
		assert.equal(http.health().fingerprintSynced, true);

		// 1b. single-flight：并发多次 refreshCookies 只触发一次 CDP 抓取
		const beforeCap = cookieCaptureCount;
		await Promise.all([http.refreshCookies(), http.refreshCookies(), http.refreshCookies()]);
		assert.equal(cookieCaptureCount, beforeCap + 1, '并发 refreshCookies 必须合并为单次 CDP 抓取');

		// 1c. 写请求（digg / post:true）遇到 auth_expired 绝不自动重试，防止重复点赞
		let writeFetchCalls = 0;
		const httpWrite = new DouyinHttp({
			browserProvider: () => fakeBrowser,
			fetchImpl: async () => {
				writeFetchCalls++;
				return { status: 200, ok: true, text: async () => JSON.stringify({ status_code: 8, status_msg: '用户未登录' }) };
			}
		});
		httpWrite.jar = new Map([['sessionid', 'old'], ['UIFID', 'u1']]);
		httpWrite.loaded = true;
		const diggRes = await httpWrite.digg('7429182736451829001');
		assert.equal(diggRes.ok, false);
		assert.equal(writeFetchCalls, 1, '写请求绝不能自动重试');

		// 1d. 风控熔断器：连续 3 次 403/限流后熔断，第 4 次快速失败不发网络请求
		let riskCalls = 0;
		const httpRisk = new DouyinHttp({
			circuitOpenMs: 60_000,
			fetchImpl: async () => {
				riskCalls++;
				return { status: 403, ok: false, text: async () => 'Sign Invalid' };
			}
		});
		httpRisk.jar = new Map([['sessionid', 's1'], ['UIFID', 'u1']]);
		httpRisk.loaded = true;
		await httpRisk.request({ path: '/aweme/v1/web/tab/feed/' });
		await httpRisk.request({ path: '/aweme/v1/web/tab/feed/' });
		await httpRisk.request({ path: '/aweme/v1/web/tab/feed/' });
		assert.equal(riskCalls, 3);
		assert.equal(httpRisk.health().circuitOpen, true);
		const fastFail = await httpRisk.request({ path: '/aweme/v1/web/tab/feed/' });
		assert.equal(fastFail.ok, false);
		assert.equal(fastFail.circuitOpen, true);
		assert.equal(riskCalls, 3, '熔断期间不应再发真实 HTTP 请求');

		// 1e. 半开单发探测：熔断到期后 5 路并发 feed() 只放行 1 路探测，其余 4 路快失败；探测成功后全开闸
		let halfOpenFetches = 0;
		let probeFail = false;
		const httpHalf = new DouyinHttp({
			circuitOpenMs: 1000,
			fetchImpl: async () => {
				halfOpenFetches++;
				await new Promise((r) => setTimeout(r, 25));
				if (probeFail) return { status: 403, ok: false, text: async () => 'blocked' };
				return { status: 200, ok: true, text: async () => JSON.stringify({ status_code: 0, aweme_list: [{ aweme_id: 'ok1' }] }) };
			}
		});
		httpHalf.jar = new Map([['sessionid', 's1'], ['UIFID', 'u1']]);
		httpHalf.loaded = true;
		// 模拟刚触发熔断且窗口恰好到期进入半开态
		httpHalf._riskFailures = 3;
		httpHalf._circuitHalfOpen = true;
		httpHalf._circuitUntil = Date.now() - 1;
		const burst = await Promise.all([httpHalf.feed(5), httpHalf.feed(5), httpHalf.feed(5), httpHalf.feed(5), httpHalf.feed(5)]);
		assert.equal(halfOpenFetches, 1, `熔断到期半开态 5 路并发应只放行 1 路探测，实际=${halfOpenFetches}`);
		assert.equal(burst.filter((r) => r.ok).length, 1);
		assert.equal(burst.filter((r) => r.raw?.circuitOpen === true).length, 4);
		assert.equal(httpHalf.health().circuitHalfOpen, false, '探测成功后应彻底退出半开并全开闸');
		const afterOpen = await Promise.all([httpHalf.feed(5), httpHalf.feed(5)]);
		assert.equal(halfOpenFetches, 3, '全开闸后并发请求应正常放行');
		assert.equal(afterOpen.every((r) => r.ok), true);

		// 半开探测失败时应立刻重新合闸
		probeFail = true;
		httpHalf._circuitHalfOpen = true;
		httpHalf._circuitUntil = Date.now() - 1;
		const failedProbe = await httpHalf.feed(5);
		assert.equal(failedProbe.ok, false);
		assert.equal(httpHalf.health().circuitOpen, true, '半开探测失败必须重新合闸');
		console.log('✓ 1. DouyinHttp 响应分类、动态真实指纹、single-flight 刷新与风控熔断器（含半开单发探测）');
	}

	// ── 2. DouyinHost.exclusive 优先级调度、AbortSignal 取消与防死锁宽限释放 ──
	{
		setActiveDataDir(join(tmp, 'h2'));
		const db = openDatabase();
		const host = new DouyinHost({ db, getConfig: () => ({ window: 'visible' }) });
		const order = [];
		let releaseFirst;
		const firstGate = new Promise((r) => { releaseFirst = r; });

		const p1 = host.exclusive('占位任务', async () => { order.push('first-start'); await firstGate; order.push('first-end'); });
		const pLow = host.exclusive('刷视频', async () => { order.push('low-browse'); });
		const pMid = host.exclusive('读私信', async () => { order.push('mid-poll'); });
		const pHigh = host.exclusive('发私信', async () => { order.push('high-send'); });
		releaseFirst();
		await Promise.all([p1, pLow, pMid, pHigh]);
		assert.deepEqual(order, ['first-start', 'first-end', 'high-send', 'mid-poll', 'low-browse'], `优先级调度顺序错误：${order.join(',')}`);

		// 超时触发 AbortSignal，且永不 settle 的任务在 abandonAfterMs 后强制释放锁不死锁
		let aborted = false;
		await assert.rejects(
			() => host.exclusive('卡死任务', async ({ signal }) => {
				signal.addEventListener('abort', () => { aborted = true; });
				await new Promise(() => {}); // 模拟永远挂死
			}, { maxMs: 30, abandonAfterMs: 40 }),
			/卡死任务超时/
		);
		assert.equal(aborted, true, 'exclusive 超时应触发 AbortSignal');
		const afterStuck = await host.exclusive('后续任务', async () => 'recovered', { maxMs: 200 });
		assert.equal(afterStuck, 'recovered', '宽限期过后锁必须释放，后续任务正常恢复');
		db.close();
		console.log('✓ 2. DouyinHost.exclusive 优先级调度、AbortSignal 取消与防死锁宽限释放');
	}

	// ── 3. DouyinHost.withWorkTab 双标签页隔离（不阻塞主私信锁）与降级回退 ──
	{
		setActiveDataDir(join(tmp, 'h3'));
		const db = openDatabase();
		const closedTargets = [];
		const usedSessions = [];
		const host = new DouyinHost({ db, getConfig: () => ({ window: 'visible' }) });
		host.state = 'running';
		host.browser = {
			sessionId: 'main-dm-session',
			targetId: 'main-dm-target',
			isAlive: () => true,
			send: async (method, params, sessionId) => {
				if (method === 'Target.createTarget') return { targetId: 'work-target-1' };
				if (method === 'Target.attachToTarget') return { sessionId: 'work-session-1' };
				if (method === 'Target.closeTarget') { closedTargets.push(params.targetId); return {}; }
				if (method === 'Runtime.evaluate') { usedSessions.push(sessionId); return { result: { value: `ok:${sessionId}` } }; }
				return {};
			}
		};

		// 主私信锁被占着的同时，withWorkTab 在独立标签页并发跑完，完全不被主锁阻塞
		let releaseDm;
		const dmGate = new Promise((r) => { releaseDm = r; });
		const dmTask = host.exclusive('私信常驻', async () => { await dmGate; return 'dm-done'; });
		const workRes = await host.withWorkTab('后台浏览', async ({ browser }) => {
			assert.equal(browser.sessionId, 'work-session-1');
			return await browser.eval('1+1');
		});
		assert.equal(workRes, 'ok:work-session-1');
		assert.deepEqual(usedSessions, ['work-session-1']);
		assert.deepEqual(closedTargets, ['work-target-1'], '工作标签页结束必须自动关闭回收');
		releaseDm();
		assert.equal(await dmTask, 'dm-done');

		// 底层不支持 Target.createTarget 时透明退回 exclusive()
		host.browser.send = async () => { throw new Error('unsupported'); };
		const fallbackRes = await host.withWorkTab('单页降级', async () => 'fallback-ok');
		assert.equal(fallbackRes, 'fallback-ok');
		db.close();
		console.log('✓ 3. DouyinHost.withWorkTab 双标签页隔离、回收与透明降级');
	}

	// ── 4. 同端口浏览器提供者自动复用与登录态同步通知 ──
	{
		setActiveDataDir(join(tmp, 'h4'));
		const testPort = 49876;
		let synced = 0;
		registerDouyinBrowserProvider(testPort, () => ({
			cookies: async () => {
				synced++;
				return [{ name: 'sessionid', value: 'auto_synced_sid', domain: '.douyin.com' }];
			}
		}));
		const autoHttp = new DouyinHttp({ cdpPort: testPort });
		notifyDouyinLogin(testPort);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(synced, 1);
		assert.equal(autoHttp.jar.get('sessionid'), 'auto_synced_sid');
		registerDouyinBrowserProvider(testPort, null);
		console.log('✓ 4. 同端口浏览器提供者自动复用与登录态同步通知');
	}

	console.log('\ndouyin-phase2-stability ok');
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
