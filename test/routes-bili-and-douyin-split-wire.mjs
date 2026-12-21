/**
 * 接线测试（#473）：证明 routes.js 确实委托 routes-bili.js、
 * DouyinChannel 确实委托 douyin-health.js。
 */
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { tmpHome } from './_tmp.mjs';
import { assertWire } from './_wire.mjs';

process.env.DSH_HOME = tmpHome('dsh-split-wire-');

const { openDatabase } = await import('../lib/db.js');
const { registerRoutes } = await import('../lib/routes.js');
const { handleBiliRoute } = await import('../lib/routes-bili.js');
const { DouyinChannel } = await import('../lib/channels/douyin.js');
const { canaryOnce, recoverByRefresh, runCanary, selfCheck, verifySent } = await import('../lib/channels/douyin-health.js');

const db = openDatabase();
try {
	// 1. 直接验证 handleBiliRoute 导出契约与未命中返回 false
	let last = null;
	const hitMiss = await handleBiliRoute({
		method: 'GET',
		path: '/unrelated/route',
		url: new URL('http://localhost/unrelated/route'),
		req: { headers: {} },
		send: (code, body) => { last = { code, body }; },
		readBody: async () => '',
		sameOrigin: () => true,
		deps: { db, getConfig: () => ({}), saveConfig: () => {}, log: () => {} }
	});
	assert.equal(hitMiss, false);
	assert.equal(last, null);

	// 2. 通过 registerRoutes 真入口走 B站配置写路由
	let handler;
	const saved = [];
	const cfg = { bili: { enabled: false } };
	registerRoutes({
		effect: (fn) => fn(),
		webServer: { register: ({ handler: h }) => { handler = h; } }
	}, {
		db,
		clock: { now: () => Date.now(), getRoleDateParts: () => ({ dateStr: '2026-12-21' }) },
		getConfig: () => cfg,
		saveConfig: (patch) => { saved.push(patch); Object.assign(cfg, patch); },
		log: () => {},
		bili: { status: () => ({ loggedIn: false }), restart: () => {} },
		biliClient: { qrStart: async () => ({ url: 'https://example.com', key: 'k1' }), qrPoll: async () => ({ status: 'ok' }), logout: () => {} }
	});
	const invoke = async (method, path, body = '') => {
		const req = Readable.from(body ? [Buffer.from(body)] : []);
		req.method = method;
		req.url = `/api/plugins/fish-soul${path}`;
		req.headers = { 'sec-fetch-site': 'same-origin' };
		let out;
		const res = {
			writeHead: (code) => { out = { code, raw: '' }; },
			end: (chunk) => { out.raw = String(chunk ?? ''); }
		};
		await handler(req, res);
		return { code: out.code, body: JSON.parse(out.raw) };
	};
	const cfgRes = await invoke('POST', '/channels/bili-config', JSON.stringify({ enabled: true, masterUid: '123456' }));
	assert.equal(cfgRes.code, 200);
	assert.equal(cfgRes.body.ok, true);
	assert.equal(saved[0].bili.masterUid, '123456');
	// 跨源 403 必须返回 true（不落入后续兜底路由）
	let crossSent = null;
	const crossHandled = await handleBiliRoute({
		method: 'POST',
		path: '/channels/bili-config',
		url: new URL('http://localhost/channels/bili-config'),
		req: { headers: {} },
		send: (code, body) => { crossSent = { code, body }; },
		readBody: async () => '{}',
		sameOrigin: () => false,
		deps: { db, getConfig: () => cfg, saveConfig: () => {}, log: () => {} }
	});
	assert.equal(crossHandled, true);
	assert.equal(crossSent.code, 403);
	const qrRes = await invoke('POST', '/bili/qr/start');
	assert.equal(qrRes.body.ok, true);
	assert.ok(qrRes.body.svg.includes('<svg'));

	// 3. 验证 douyin-health.js 直接导出与 DouyinChannel 委托
	const ch = new DouyinChannel({
		host: {
			running: true,
			refresh: async () => true,
			exclusive: async (_label, fn) => fn()
		},
		db,
		getConfig: () => ({ douyin: {} }),
		log: () => {},
		notify: () => {},
		driver: {
			ensurePanel: async () => {},
			canary: async () => ({ ok: true, broken: [] }),
			checkLogin: async () => true,
			list: async () => ({ ok: true, conversations: [] }),
			read: async () => ({ ok: true, convId: '0:1:2:3', messages: [{ fromMe: true, text: '你好呀', seq: 's1' }] })
		}
	});
	const wCanary = await assertWire({
		run: () => ch.runCanary(),
		target: () => ch,
		method: 'canaryOnce',
		pick: (r) => r?.ok,
		why: 'runCanary 必须经过 canaryOnce'
	});
	assert.equal(wCanary.wired, true);
	assert.equal((await canaryOnce(ch)).ok, true);
	ch.lastRefreshAt = 0;
	assert.equal((await recoverByRefresh(ch)).refreshed, true);
	assert.equal((await runCanary(ch)).ok, true);
	assert.equal((await selfCheck(ch)).ok, true);
	assert.equal((await verifySent(ch, '测试', '0:1:2:3', '你好呀')).state, 'found');
	console.log('✓ routes-bili 与 douyin-health 拆分接线检查通过');
} finally {
	db.close();
}
