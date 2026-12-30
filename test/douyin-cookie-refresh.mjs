// 抖音旧 cookie 缓存把整条私信链路卡死（用户报障 2026-12-01）
//
// 报障原文：`douyin-cookie.json` 是三天前存的，文件一直在 ⇒ 每次都拿它去请求 ⇒
// 抖音回「未登录」⇒ 轮询持续报「读不到会话列表」，而同一时刻浏览器里明明是登录着的
// （自检 loggedIn: true、CDP 能读到 sessionid）。手动覆盖文件并重启宿主才恢复。
//
// 根因两处，都要有断言守着：
//   ① `loadCookies()` 没有过期判断，文件在就一直用（`savedAt` 只写不读）；
//   ② `resolveConversationList()` 的登录失效分支 **直接 return（undefined）** ⇒
//      调用方 pollInner 看到 `!list?.ok` 就抛错 ⇒ **永远走不到 DOM 兜底**。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'dsh-dy-cookie-'));
process.env.DSH_HOME = home;

const { DouyinHttp, douyinCookiePath } = await import('../lib/douyin-http.js');
const { resolveConversationList } = await import('../lib/channels/douyin-fastpath.js');

/** 写一份 cookie 文件，savedAt 可控。 */
function writeCookieFile(savedAt, body) {
	const p = douyinCookiePath();
	mkdirSync(join(p, '..'), { recursive: true });
	writeFileSync(p, body ?? JSON.stringify({ savedAt, cookies: { sessionid: 'OLD', sid_guard: 'x' } }));
	return p;
}

// ── ① savedAt 要读出来：cookieAgeMs 能反映缓存多旧 ──
{
	writeCookieFile(Date.now() - 3 * 86_400_000);
	const http = new DouyinHttp({ cdpPort: 0 });
	assert.equal(http.loaded, true, '① 文件在就该载入');
	const age = http.cookieAgeMs();
	assert.ok(age >= 3 * 86_400_000 - 5000, `① cookieAgeMs 要反映落盘时间，实际 ${age}`);
	console.log('✓ ① cookieAgeMs 读得出「这份缓存是三天前的」');
}

// ── ② 落盘时间读不出来时返回 Infinity（宁可当成很旧，不要当成很新） ──
{
	writeCookieFile(0, JSON.stringify({ cookies: { sessionid: 'OLD' } })); // 没有 savedAt
	const http = new DouyinHttp({ cdpPort: 0 });
	assert.equal(http.cookieAgeMs(), Infinity, '② 没有 savedAt 应当成「不知道多久了」');
	console.log('✓ ② 没有 savedAt 时 cookieAgeMs = Infinity');
}

// ── ③ refreshCookies：清掉内存与磁盘状态后重抓 ──
{
	writeCookieFile(Date.now() - 3 * 86_400_000);
	const http = new DouyinHttp({ cdpPort: 0 });
	assert.equal(http.loaded, true);
	let captured = 0;
	http.captureFromBrowser = async () => { captured++; http.jar = new Map([['sessionid', 'NEW']]); http.loaded = true; http.savedAt = Date.now(); return true; };
	const ok = await http.refreshCookies();
	assert.equal(ok, true, '③ 重抓成功要返回 true');
	assert.equal(captured, 1, '③ 必须真的去抓一次');
	assert.equal(http.cookieHeader(), 'sessionid=NEW', '③ jar 要换成新抓的');
	assert.ok(http.cookieAgeMs() < 5000, '③ 抓完 savedAt 要跟着更新，否则「刚刷过」看不出来');
	console.log('✓ ③ refreshCookies 清旧 jar + 重抓 + 刷新 savedAt');
}

// ── ④ saveCookies 要同步 savedAt（否则重抓完还显示「很久没更新」）──
{
	writeCookieFile(Date.now() - 3 * 86_400_000);
	const http = new DouyinHttp({ cdpPort: 0 });
	http.jar = new Map([['sessionid', 'NEW']]);
	http.saveCookies();
	assert.ok(http.cookieAgeMs() < 5000, '④ saveCookies 之后 cookieAgeMs 应接近 0');
	console.log('✓ ④ saveCookies 同步 savedAt');
}

// ── ⑤ 核心报障：登录失效要先重抓，不能直接 return undefined ──
{
	const calls = { read: 0, refresh: 0 };
	const ctx = {
		douyinCookieText: () => (calls.refresh === 0 ? 'sessionid=OLD' : 'sessionid=NEW'),
		host: { loggedIn: true },
		notify: () => {},
		drainInbox: async () => {},
		driver: { checkLogin: async () => true, list: async () => ({ ok: true, conversations: [] }) },
		http: { cookieAgeMs: () => 0 },
		async refreshCookies() { calls.refresh++; return true; },
		_httpBatch: null,
		_lastDomListAt: Date.now(),
	};
	const readAllConversations = async ({ cookie }) => {
		calls.read++;
		if (String(cookie).includes('OLD')) return { ok: false, kind: 'login', error: '登录态异常（拿不到自己的 uid）' };
		return { ok: true, myUid: '1111', conversations: [] };
	};
	const r = await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 180_000 });
	assert.equal(calls.refresh, 1, '⑤ 登录失效必须重抓一次 cookie');
	assert.equal(calls.read, 2, '⑤ 重抓之后要拿新 cookie 再读一次');
	assert.ok(r !== undefined, '⑤ 🔴 不能再返回 undefined —— 那会让 pollInner 抛「读不到会话列表」，永远走不到 DOM 兜底');
	assert.equal(r?.ok, true, '⑤ 换了新 cookie 就该成功');
	console.log('✓ ⑤ 登录失效 → 重抓 cookie → 用新的再读一次（不再返回 undefined）');
}

// ── ⑥ 重抓救不回来时**必须落到 DOM 兜底**，不能拍死 ──
//    用户报障的核心场景就是「cookie 文件坏了，浏览器里却明明登录着」——
//    那条路只有浏览器能救。以前这里直接 return ⇒ pollInner 抛错 ⇒ DOM 一次都不试。
{
	let checkLogin = 0;
	let domList = 0;
	const ctx = {
		douyinCookieText: () => 'sessionid=OLD',
		host: { loggedIn: true },
		notify: () => {},
		drainInbox: async () => {},
		driver: {
			checkLogin: async () => { checkLogin++; return true; },
			list: async () => { domList++; return { ok: true, conversations: [{ name: '阿六', preview: 'hi', unread: false, time: '' }] }; },
		},
		http: { cookieAgeMs: () => 0 },
		async refreshCookies() { return false; },
		_httpBatch: null,
		_lastDomListAt: 0, // 过期 ⇒ 允许 DOM 补扫
		log: () => {},
	};
	const readAllConversations = async () => ({ ok: false, kind: 'login', error: '登录态异常（拿不到自己的 uid）' });
	const r = await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 180_000 });
	assert.equal(checkLogin, 1, '⑥ 快路径救不回来时要落到浏览器判登录态');
	assert.equal(domList, 1, '⑥ 而且要走 DOM 列表（这是唯一能救回来的路）');
	assert.equal(r?.ok, true, '⑥ 浏览器认得出登录态就算成功');
	// DOM 路返回的是 driver.list() 的原样结果（不带 via 标记），所以断言打「用的是 DOM 那份列表」
	assert.equal(r?.conversations?.length, 1, '⑥ 会话列表来自 DOM');
	assert.equal(r?.conversations?.[0]?.name, '阿六', '⑥ 而且确实是 DOM 那份');
	console.log('✓ ⑥ cookie 救不回来 → 落到 DOM 兜底（不再直接拍死）');
}

// ── ⑥b 快路径和浏览器都说没登录 ⇒ 才算真失败，且文案带快路径的原因 ──
{
	const ctx = {
		douyinCookieText: () => 'sessionid=OLD',
		host: { loggedIn: true },
		notify: () => {},
		drainInbox: async () => {},
		driver: { checkLogin: async () => false, list: async () => ({ ok: true, conversations: [] }) },
		http: { cookieAgeMs: () => 0 },
		async refreshCookies() { return false; },
		_httpBatch: null,
		_lastDomListAt: Date.now(),
		log: () => {},
	};
	const readAllConversations = async () => ({ ok: false, kind: 'login', error: '登录态异常（拿不到自己的 uid）' });
	const r = await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 180_000 });
	assert.equal(r?.ok, false, '⑥b 两边都说没登录才是真失败');
	assert.match(String(r?.error ?? ''), /登录态失效/, '⑥b 文案要带快路径的原因，别只给一句空话');
	assert.match(String(r?.error ?? ''), /拿不到自己的 uid/, '⑥b 原因要透传');
	console.log('✓ ⑥b 两边都没登录 → 明确失败且透传原因');
}

// ── ⑦ 缓存太旧时先主动刷一次（TTL） ──
{
	let refreshed = 0;
	let cookie = 'sessionid=OLD';
	const ctx = {
		douyinCookieText: () => cookie,
		host: { loggedIn: true },
		notify: () => {},
		drainInbox: async () => {},
		driver: { checkLogin: async () => true, list: async () => ({ ok: true, conversations: [] }) },
		http: { cookieAgeMs: () => 3 * 86_400_000 }, // 三天前
		async refreshCookies() { refreshed++; cookie = 'sessionid=NEW'; return true; },
		_httpBatch: null,
		_lastDomListAt: Date.now(),
	};
	const readAllConversations = async () => ({ ok: true, myUid: '1111', conversations: [] });
	const r = await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 180_000 });
	assert.equal(refreshed, 1, '⑦ 缓存超过 TTL 要先主动刷一次');
	assert.equal(r?.ok, true);
	console.log('✓ ⑦ 缓存超过 24 小时先主动重抓一次');
}

// ── ⑧ 🔴 重抓失败不能毁掉现有的 jar ──
//    第一版是先 clear 再抓：浏览器没开时抓不到 ⇒ jar 清空、loaded=false，
//    而快路径的两个闸门都是 cookieHeader() !== '' ⇒ 桶空了就再也不会调接口，
//    也走不到 request() → ensureCookies() → loadCookies() 那条自愈路。
//    后果是 pollOnce 每轮静默 return、一条私信都不收，且不报错。
{
	writeCookieFile(Date.now() - 3 * 86_400_000);
	const http = new DouyinHttp({ cdpPort: 0 }); // cdpPort 0 ⇒ captureFromBrowser 必然失败
	assert.equal(http.loaded, true, '⑧ 前置：文件在就该载入');
	const headerBefore = http.cookieHeader();
	const ageBefore = http.cookieAgeMs();
	const ok = await http.refreshCookies();
	assert.equal(ok, false, '⑧ 抓不到就该返回 false');
	assert.equal(http.loaded, true, '⑧ 🔴 抓失败不能把 loaded 打回 false（那会让快路径永久关闭）');
	assert.equal(http.cookieHeader(), headerBefore, '⑧ cookie 要原样留着');
	// cookieAgeMs 是「有保存时间」的回声，两次调用之间会走 1 毫秒 —— 比数量级，别比绝对值
	assert.ok(Math.abs(http.cookieAgeMs() - ageBefore) < 5000, '⑧ savedAt 也要原样留着');
	console.log('✓ ⑧ 重抓失败时旧 cookie 原样保留（不会静默停摆）');
}

// ── ⑨ TTL 刷新必须节流 ──
//    cookieAgeMs() 在「不知道落盘时间」时返回 Infinity，而 Infinity > TTL 恒真 ⇒
//    不节流就是**每轮轮询都去 CDP 抓一次**（最坏 5s + 10s），把快路径的意义全吃掉。
{
	let refreshed = 0;
	const ctx = {
		douyinCookieText: () => 'sessionid=OLD',
		host: { loggedIn: true },
		notify: () => {},
		drainInbox: async () => {},
		driver: { checkLogin: async () => true, list: async () => ({ ok: true, conversations: [] }) },
		http: { cookieAgeMs: () => Infinity }, // 老文件没有 savedAt 就是这个值
		async refreshCookies() { refreshed++; return false; },
		_httpBatch: null,
		_lastDomListAt: Date.now(),
		log: () => {},
	};
	const readAllConversations = async () => ({ ok: true, myUid: '1111', conversations: [] });
	for (let i = 0; i < 5; i++) {
		await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 180_000 });
	}
	assert.equal(refreshed, 1, '⑨ cookieAgeMs=Infinity 时 5 轮只该抓一次（节流 1 小时），实际 ' + refreshed);
	console.log('✓ ⑨ TTL 刷新节流：未知保存时间也只抓一次');
}

// ── ⑩ 并发 refreshCookies 期间不能清空 jar（调用方仍可读到旧登录态）──
{
	writeCookieFile(Date.now());
	const http = new DouyinHttp({ cdpPort: 0 });
	assert.equal(http.isLoggedIn(), true);
	let releaseCapture;
	let captures = 0;
	http.captureFromBrowser = async () => {
		captures++;
		await new Promise((r) => { releaseCapture = r; });
		http.jar = new Map([['sessionid', 'ATOMIC_NEW']]);
		http.loaded = true;
		http.savedAt = Date.now();
		return true;
	};
	const p1 = http.refreshCookies({ force: true });
	const p2 = http.refreshCookies({ force: true });
	assert.equal(http.isLoggedIn(), true, '⑩ 抓取 pending 期间不能清空现有 jar');
	assert.equal(http.cookieHeader().includes('sessionid=OLD'), true, '⑩ 抓取 pending 期间仍能读到旧 cookie');
	releaseCapture();
	const [r1, r2] = await Promise.all([p1, p2]);
	assert.deepEqual([r1, r2, captures], [true, true, 1], '⑩ 并发刷新必须共享同一次抓取');
	assert.equal(http.cookieHeader(), 'sessionid=ATOMIC_NEW');
	console.log('✓ ⑩ 并发 refreshCookies 不清空 jar 且共享 single-flight');
}

// ── ⑪ captureFromBrowser 抛错时保留旧 jar 并进入冷却期 ──
{
	writeCookieFile(Date.now());
	const http = new DouyinHttp({ cdpPort: 0 });
	const before = http.cookieHeader();
	let captures = 0;
	http.captureFromBrowser = async () => {
		captures++;
		throw new Error('CDP 连接炸了');
	};
	const r1 = await http.refreshCookies({ force: true });
	assert.equal(r1, false, '⑪ 抛错必须返回 false');
	assert.equal(http.isLoggedIn(), true, '⑪ 抛错后旧登录态必须保留');
	assert.equal(http.cookieHeader(), before, '⑪ 抛错后旧 cookie 必须原样保留');
	assert.match(http.lastError, /CDP 连接炸了/, '⑪ lastError 要记录抛错原因');
	const r2 = await http.refreshCookies();
	assert.equal(r2, false, '⑪ 冷却期内应直接返回 false');
	assert.equal(captures, 1, '⑪ 冷却期内不能再探 CDP');
	console.log('✓ ⑪ captureFromBrowser 抛错保留旧 jar 并触发冷却期');
}

// ── ⑫ 并发 ensureCookies + refreshCookies 共享同一次 CDP 抓取 ──
{
	const http = new DouyinHttp({ cdpPort: 0 });
	http.jar = new Map();
	http.loaded = false;
	http.loadCookies = () => false;
	let releaseCapture;
	let captures = 0;
	http.captureFromBrowser = async () => {
		captures++;
		await new Promise((r) => { releaseCapture = r; });
		http.jar = new Map([['sessionid', 'SHARED']]);
		http.loaded = true;
		http.savedAt = Date.now();
		return true;
	};
	const pEnsure = http.ensureCookies();
	const pRefresh = http.refreshCookies({ force: true });
	releaseCapture();
	const [rEnsure, rRefresh] = await Promise.all([pEnsure, pRefresh]);
	assert.deepEqual([rEnsure, rRefresh, captures], [true, true, 1], '⑫ ensureCookies 与 refreshCookies 必须共享 single-flight');
	assert.equal(http.cookieHeader(), 'sessionid=SHARED');
	console.log('✓ ⑫ ensureCookies 与 refreshCookies 共享 single-flight');
}

console.log('\ndouyin-cookie-refresh ok');
