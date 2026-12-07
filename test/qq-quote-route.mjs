// #319 / P0-2 路由往返测试：qq.quoteReply 在「保存白名单 → 配置文件 → state 回显」全链路里
// 不丢键（v0.19.36 引入的遗漏：schema / dispatch / client 都有，唯独 routes.js 两处白名单漏了）。
//
// 钉两条（都走真 registerRoutes 处理器，从 HTTP 形状进，不是只测判定表达式）：
//   ① 默认回显 false → POST {quoteReply:true} → 配置落盘 true、回显 true（修前：保存被静默忽略 → 弹回）
//   ② 保存**别的** QQ 设置（body 不带 quoteReply）→ 已开的 quoteReply 不被抹掉；显式关 → false
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('qq-quote-route-');
const { openDatabase } = await import('../lib/db.js');
const { registerRoutes } = await import('../lib/routes.js');
const { EventEmitter } = await import('node:events');

const db = openDatabase();

// saveConfig 落一份内存 configFile（模拟宿主持久化的 fish-soul-config.json），读回真值。
let configFile = {};
const getConfig = () => configFile;
const persist = (patch) => { configFile = { ...configFile, ...patch }; };

let handler = null;
registerRoutes({ effect: () => {} }, {
	ctx: {},
	db,
	clock: { now: () => Date.now(), getRoleDateParts: () => ({ dateStr: '2026-12-07' }) },
	embedder: null, worker: null,
	life: { browseState: () => ({ count: 0 }) },
	getConfig, saveConfig: persist,
	log: () => {},
	gateway: null, channel: null, bili: null, biliClient: null, browser: null,
	biliSocial: null, persona: null,
	gate: { ready: (h) => { handler = h; } }
});
assert.ok(handler, 'registerRoutes 应当交出 handler');

const API_PREFIX = '/api/plugins/fish-soul';

// req mock：EventEmitter 带 destroy()。readBody 会挂 'data'/'end'/'error' 监听，
// handler 先读 path / method，再调 readBody → 监听挂好后我们再发 data + end。
// ⚠️ 不能在 handler 之前 push 数据：那样监听挂上时数据已被「流过」，readBody 读不到
//    （这就是 GET 之后再 POST 会「请求太大」的原因 —— readBody 拿到 0 字节后某条校验误报）。
function fakeReq(method, bodyJson) {
	const req = new EventEmitter();
	req.headers = { 'sec-fetch-site': 'same-origin' };
	req.method = method;
	req.url = API_PREFIX + '/channels/qq-config'; // 占位，真正 url 由调用方传
	req.destroy = () => {};
	req.pipe = undefined;
	return req;
}

async function call(method, path, bodyJson) {
	const req = new EventEmitter();
	req.headers = { 'sec-fetch-site': 'same-origin' };
	req.method = method;
	req.url = API_PREFIX + path;
	req.destroy = () => {};
	let status = 0; let payload = null; let done = false;
	const res = {
		writeHead(code) { status = code; },
		end(buf) { payload = buf ? JSON.parse(Buffer.from(buf).toString()) : null; done = true; }
	};
	const promise = handler(req, res);
	// readBody 监听挂好之后（同一 tick）才发数据。
	if (bodyJson) {
		req.emit('data', Buffer.from(bodyJson));
	}
	req.emit('end');
	await promise;
	return { status, payload };
}

// ── ① 默认回显 false → 保存 quoteReply:true → 落盘 true + 回显 true ──
{
	const s0 = await call('GET', '/channels/state');
	assert.equal(s0.status, 200, 'GET /channels/state 应 200');
	assert.equal(s0.payload.qq.quoteReply, false, '默认 quoteReply 回显 false');

	const r1 = await call('POST', '/channels/qq-config', JSON.stringify({ quoteReply: true }));
	assert.equal(r1.status, 200, 'POST /channels/qq-config 应 200');
	assert.equal(r1.payload.ok, true, `保存应 ok:true（实际：${JSON.stringify(r1.payload)}）`);
	assert.equal(configFile.qq?.quoteReply, true, 'quoteReply:true 应落盘（修前被白名单静默丢）');

	const s1 = await call('GET', '/channels/state');
	assert.equal(s1.payload.qq.quoteReply, true, '保存后回显应为 true（面板开关不再弹回）');
}

// ── ② 保存别的设置不抹掉 quoteReply；显式关 → false ──
{
	const r2 = await call('POST', '/channels/qq-config', JSON.stringify({ followUpCount: 5 }));
	assert.equal(r2.payload.ok, true, '保存别的设置应 ok:true');
	assert.equal(configFile.qq?.quoteReply, true, '保存别的设置时不带 quoteReply 不应被抹掉（沿用当前值）');
	assert.equal(configFile.qq?.followUpCount, 5, '别的字段正常保存');

	const r3 = await call('POST', '/channels/qq-config', JSON.stringify({ quoteReply: false }));
	assert.equal(r3.payload.ok, true, '显式关应 ok:true');
	assert.equal(configFile.qq?.quoteReply, false, '显式关应落盘 false');
	const s3 = await call('GET', '/channels/state');
	assert.equal(s3.payload.qq.quoteReply, false, '回显应为 false');
}

console.log('✓ qq-quote-route: quoteReply 保存落盘 / state 回显 / 不带不抹 / 显式关——四条全过');
