import { readFileSync, writeFileSync } from 'node:fs';
const P = 'test/douyin-cookie-refresh.mjs';
let src = readFileSync(P, 'utf8');

const OLD6_START = "// ── ⑥ 重抓也救不回来：要明确失败（带原因），不能装成「这一轮用不了快路径」 ──";
const OLD6_END = "// ── ⑦ 缓存太旧时先主动刷一次（TTL） ──";
const i6 = src.indexOf(OLD6_START);
const i7 = src.indexOf(OLD6_END);
if (i6 < 0 || i7 < 0) { console.error('anchors missing', i6, i7); process.exit(1); }

const NEW6 = `// ── ⑥ 重抓救不回来时**必须落到 DOM 兜底**，不能拍死 ──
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
	assert.equal(r?.via, 'dom', '⑥ via 标 dom');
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

`;
src = src.slice(0, i6) + NEW6 + src.slice(i7);

const OLD_TAIL = "console.log('\\ndouyin-cookie-refresh ok');";
const ADD = `// ── ⑧ 🔴 重抓失败不能毁掉现有的 jar ──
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
	assert.equal(http.cookieAgeMs(), ageBefore, '⑧ savedAt 也要原样留着');
	console.log('✓ ⑧ 重抓失败时旧 cookie 原样保留（不会静默停摆）');
}

${OLD_TAIL}`;
if (!src.includes(OLD_TAIL)) { console.error('no tail'); process.exit(1); }
src = src.replace(OLD_TAIL, ADD);
writeFileSync(P, src);
console.log('ok');
