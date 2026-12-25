// 平台目录的代理感知取数：env / Windows 注册表选代理、注入 fetchImpl 不碰代理、
// 本机假 CONNECT 代理 + 真目标站点的一次真实往返，以及各种失败都收敛成同一句文案。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { connect } from 'node:net';
import { proxyAwareFetch, parseProxyServer, parseProxyRegistryOutput, resolveProxyTarget } from '../lib/proxy-fetch.js';
import { loadPlatformCatalog } from '../lib/platform-catalog.js';
import { readResponseBounded } from '../lib/bounded-response.js';

const ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
for (const key of ENV_KEYS) delete process.env[key];

const CATALOG_ERROR = '目录暂时不可用，请检查网络后重试。';
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const entry = { id: 'example', name: '示例', kind: 'fish-platform', status: 'experimental', source: { type: 'local', path: 'plugins/example' }, capabilities: ['public-read'], summary: '只读示例' };
const defaultBody = JSON.stringify({ schemaVersion: 1, plugins: [entry] });

// ── ① 代理来源：环境变量优先（纯函数，注入 env 与注册表读取器，不真读注册表） ──
const pick = (env, platform = 'linux') => resolveProxyTarget({
	env,
	platform,
	readRegistry: () => { throw new Error('这条用例不该读注册表'); }
});
assert.deepEqual(pick({ HTTPS_PROXY: 'http://127.0.0.1:7897' }), { url: 'http://127.0.0.1:7897', source: 'env' });
assert.deepEqual(pick({ https_proxy: 'http://127.0.0.1:7897' }), { url: 'http://127.0.0.1:7897', source: 'env' });
assert.deepEqual(pick({ ALL_PROXY: 'http://127.0.0.1:7897' }), { url: 'http://127.0.0.1:7897', source: 'env' });
assert.deepEqual(pick({ all_proxy: 'http://127.0.0.1:7897' }), { url: 'http://127.0.0.1:7897', source: 'env' });
// 不带 scheme 的写法补 http://；带账号的地址原样保留（用于 Proxy-Authorization）
assert.deepEqual(pick({ HTTPS_PROXY: '127.0.0.1:7897' }), { url: 'http://127.0.0.1:7897', source: 'env' });
assert.deepEqual(pick({ HTTPS_PROXY: 'http://user:pw@127.0.0.1:7897' }), { url: 'http://user:pw@127.0.0.1:7897', source: 'env' });
// 顺序：HTTPS_PROXY / https_proxy / ALL_PROXY / all_proxy，第一个「有值」的胜出
assert.equal(pick({ HTTPS_PROXY: 'http://127.0.0.1:1111', ALL_PROXY: 'http://127.0.0.1:2222' }).url, 'http://127.0.0.1:1111');
assert.equal(pick({ https_proxy: 'http://127.0.0.1:1111', all_proxy: 'http://127.0.0.1:2222' }).url, 'http://127.0.0.1:1111');
assert.equal(pick({ ALL_PROXY: 'http://127.0.0.1:1111', all_proxy: 'http://127.0.0.1:2222' }).url, 'http://127.0.0.1:1111');
assert.equal(pick({ HTTPS_PROXY: '   ', ALL_PROXY: 'http://127.0.0.1:2222' }).url, 'http://127.0.0.1:2222');
// 取舍：不支持 / 不合法的一律「保守回退直连」，不崩、也不去猜别的代理
assert.deepEqual(pick({ HTTPS_PROXY: 'socks5://127.0.0.1:1080' }), { url: null, source: 'env' });
assert.deepEqual(pick({ ALL_PROXY: 'socks://127.0.0.1:1080' }), { url: null, source: 'env' });
assert.deepEqual(pick({ HTTPS_PROXY: 'https://127.0.0.1:7897' }), { url: null, source: 'env' });
assert.deepEqual(pick({ HTTPS_PROXY: 'http://' }), { url: null, source: 'env' });
// 没有环境变量：非 win32 连注册表都不读
assert.deepEqual(pick({}), { url: null, source: 'none' });

// ── ② Windows 注册表解析（纯函数，输入是 reg query 的输出文本） ──
const REG_OUTPUT = [
	'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
	'    ProxyEnable    REG_DWORD    0x1',
	'    ProxyServer    REG_SZ    127.0.0.1:7897',
	'    ProxyOverride    REG_SZ    <local>',
	''
].join('\r\n');
assert.deepEqual(parseProxyRegistryOutput(REG_OUTPUT), { enabled: true, server: '127.0.0.1:7897' });
assert.deepEqual(parseProxyRegistryOutput(REG_OUTPUT.replace('0x1', '0x0')), { enabled: false, server: '127.0.0.1:7897' });
assert.deepEqual(parseProxyRegistryOutput('    ProxyEnable    REG_DWORD    0x00000001\r\n'), { enabled: true, server: '' });
assert.deepEqual(parseProxyRegistryOutput(null), { enabled: false, server: '' });
assert.deepEqual(parseProxyRegistryOutput(''), { enabled: false, server: '' });
assert.deepEqual(parseProxyRegistryOutput('这个键下面没有值'), { enabled: false, server: '' });

// ProxyServer 两种格式：host:port 与按协议分开的 http=…;https=…
assert.equal(parseProxyServer('127.0.0.1:7897'), '127.0.0.1:7897');
assert.equal(parseProxyServer(' 127.0.0.1:7897 '), '127.0.0.1:7897');
assert.equal(parseProxyServer('http=127.0.0.1:7897;https=127.0.0.1:8443'), '127.0.0.1:8443');
assert.equal(parseProxyServer('http=127.0.0.1:7897;socks=127.0.0.1:1080'), '127.0.0.1:7897');
assert.equal(parseProxyServer('socks=127.0.0.1:1080'), null);
assert.equal(parseProxyServer('HTTP://127.0.0.1:7897'), '127.0.0.1:7897');
assert.equal(parseProxyServer('127.0.0.1'), null);
assert.equal(parseProxyServer('127.0.0.1:99999'), null);
assert.equal(parseProxyServer(''), null);

// 注册表这条来源（win32 + 没有环境变量）：ProxyEnable=0 ⇒ 直连
const win = (text, env = {}) => resolveProxyTarget({ env, platform: 'win32', readRegistry: () => text });
assert.deepEqual(win(REG_OUTPUT), { url: 'http://127.0.0.1:7897', source: 'registry' });
assert.deepEqual(win(REG_OUTPUT.replace('0x1', '0x0')), { url: null, source: 'none' });
assert.deepEqual(win(null), { url: null, source: 'none' });
assert.deepEqual(win(REG_OUTPUT.replace('127.0.0.1:7897', 'http=127.0.0.1:7897;https=127.0.0.1:8443')), { url: 'http://127.0.0.1:8443', source: 'registry' });
assert.deepEqual(win(REG_OUTPUT.replace('127.0.0.1:7897', 'socks=127.0.0.1:1080')), { url: null, source: 'registry' });
// 环境变量有值时注册表根本不读
let registryReads = 0;
assert.deepEqual(resolveProxyTarget({
	env: { HTTPS_PROXY: 'http://127.0.0.1:1111' }, platform: 'win32',
	readRegistry: () => { registryReads++; return REG_OUTPUT; }
}), { url: 'http://127.0.0.1:1111', source: 'env' });
assert.equal(registryReads, 0);
// 非 win32 不读注册表
registryReads = 0;
assert.deepEqual(resolveProxyTarget({ env: {}, platform: 'linux', readRegistry: () => { registryReads++; return REG_OUTPUT; } }), { url: null, source: 'none' });
assert.equal(registryReads, 0);

// ── 本机假 CONNECT 代理 + 本机目标站点（下面几条都是真往返，不是 mock） ──
// 目标主机用不可解析的域名：一旦代码绕过隧道直连，这里会立刻 DNS 失败而不是「碰巧也能通」。
const TARGET_HOST = 'catalog.invalid';
const connects = [];
const requests = [];
let targetStatus = 200;
let targetBody = defaultBody;
const target = createHttpServer((req, res) => {
	requests.push({ url: req.url, accept: req.headers.accept, host: req.headers.host });
	res.writeHead(targetStatus, { 'content-type': 'application/json' });
	res.end(targetBody);
});
await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
const targetPort = target.address().port;
const tunnelTo = (socket, head) => {
	const upstream = connect(targetPort, '127.0.0.1', () => {
		socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
		if (head?.length) upstream.write(head);
		upstream.pipe(socket);
		socket.pipe(upstream);
	});
	upstream.on('error', () => socket.destroy());
	socket.on('error', () => upstream.destroy());
};
let onConnect = (req, socket, head) => tunnelTo(socket, head);
const proxy = createHttpServer();
const proxySockets = [];
proxy.on('connect', (req, socket, head) => {
	connects.push(req.url);
	// 「挂着不回」那条用例的 socket 会在代理侧被晾着：收尾必须显式销毁，否则 close() 永远不返回
	proxySockets.push(socket);
	socket.on('error', () => { /* 用例自己会销毁连接，对端 RST 属于预期 */ });
	onConnect(req, socket, head);
});
proxy.on('request', (req, res) => { res.writeHead(405); res.end('代理只收 CONNECT'); });
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const proxyOrigin = `http://127.0.0.1:${proxy.address().port}`;

try {
	// ── ③ 注入 fetchImpl 时不触发代理（代理指向一个必然连不上的端口也一样能用） ──
	process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
	{
		let calls = 0;
		const injected = async (url, init) => {
			calls++;
			assert.equal(init.redirect, 'error');
			assert.equal(init.credentials, 'omit');
			return new Response(defaultBody, { status: 200 });
		};
		const r = await loadPlatformCatalog(injected, { expectedSha256: sha256(defaultBody) });
		assert.equal(r.ok, true);
		assert.equal(r.plugins[0].id, 'example');
		assert.equal(calls, 1);
		assert.equal(connects.length, 0, '注入 fetchImpl 时不该有任何代理隧道');
	}

	// ── ④ 真实往返：CONNECT 隧道 + 目标站点 ──
	process.env.HTTPS_PROXY = proxyOrigin;
	{
		const response = await proxyAwareFetch(`http://${TARGET_HOST}/registry.json`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
		assert.equal(response.ok, true);
		assert.equal(response.status, 200);
		assert.equal(await response.text(), defaultBody);
		assert.deepEqual(connects, [`${TARGET_HOST}:80`], '请求必须真的经过代理隧道');
		assert.deepEqual(requests.at(-1), { url: '/registry.json', accept: 'application/json', host: TARGET_HOST });

		// loadPlatformCatalog 的默认取数就是 proxyAwareFetch；这里把目标换成上面这台机器，
		// 好在不碰真网络的前提下跑完整链路（校验值按真实内容算）。
		const viaTunnel = async (_url, init) => proxyAwareFetch(`http://${TARGET_HOST}/registry.json`, init);
		const ok = await loadPlatformCatalog(viaTunnel, { expectedSha256: sha256(defaultBody) });
		assert.equal(ok.ok, true);
		assert.equal(ok.plugins.length, 1);
		assert.ok(ok.plugins[0].detailsUrl.startsWith('https://github.com/'));

		// NO_PROXY 命中时直连（不再新建隧道）
		const before = connects.length;
		process.env.NO_PROXY = '127.0.0.1';
		const direct = await proxyAwareFetch(`http://127.0.0.1:${targetPort}/registry.json`);
		assert.equal(direct.status, 200);
		await direct.text();
		assert.equal(connects.length, before, 'NO_PROXY 命中的目标必须直连');
		delete process.env.NO_PROXY;

		// 响应体超过 256KB：与目录同一套读取上限，结果是 ok:false
		targetBody = 'x'.repeat(300 * 1024);
		const big = await proxyAwareFetch(`http://${TARGET_HOST}/registry.json`);
		assert.equal(await readResponseBounded(big, 256 * 1024), null, '300KB 的响应必须被判超限');
		const tooBig = await loadPlatformCatalog(viaTunnel, { expectedSha256: sha256(defaultBody) });
		assert.equal(tooBig.ok, false);
		assert.equal(tooBig.error, CATALOG_ERROR);
		assert.match(tooBig.reason, /256KB/);
		assert.doesNotMatch(`${tooBig.error}\n${tooBig.reason}`, /127\.0\.0\.1/, '文案不得带出代理地址');

		// 非 2xx：一样收敛成固定文案
		targetBody = defaultBody;
		targetStatus = 500;
		const bad = await loadPlatformCatalog(viaTunnel, { expectedSha256: sha256(defaultBody) });
		assert.equal(bad.ok, false);
		assert.equal(bad.error, CATALOG_ERROR);
		assert.match(bad.reason, /HTTP 500/);
		assert.doesNotMatch(`${bad.error}\n${bad.reason}`, /127\.0\.0\.1/);
		targetStatus = 200;
	}

	// ── ⑤ 代理侧失败：502 / 3xx（redirect:'error' 不跟随）/ 断开 / 超时 ──
	// 这几条走 loadPlatformCatalog 的默认 fetchImpl，顺带钉住「默认就吃代理」的接线。
	const assertConverged = (result) => {
		assert.equal(result.ok, false);
		assert.equal(result.error, CATALOG_ERROR);
		assert.doesNotMatch(`${result.error}\n${result.reason}`, /127\.0\.0\.1/, '文案不得带出代理地址');
		assert.doesNotMatch(`${result.error}\n${result.reason}`, /ECONN|ETIMEDOUT|CONNECT/, '文案不得透传底层错误');
	};

	onConnect = (req, socket) => { socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); };
	connects.length = 0;
	assertConverged(await loadPlatformCatalog());
	assert.deepEqual(connects, ['raw.githubusercontent.com:443', 'api.github.com:443'], '默认 fetch 必须真的去连代理（主源 + 备用源）');

	onConnect = (req, socket) => { socket.end('HTTP/1.1 302 Found\r\nLocation: http://evil.test/registry.json\r\n\r\n'); };
	assertConverged(await loadPlatformCatalog());

	onConnect = (req, socket) => { socket.destroy(); };
	assertConverged(await loadPlatformCatalog());

	// 超时：第一个源挂在代理上不动（8 秒），第二个源立刻 502
	let hanging = 0;
	onConnect = (req, socket) => {
		hanging++;
		if (hanging === 1) return;
		socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
	};
	const timedOut = await loadPlatformCatalog();
	assertConverged(timedOut);
	assert.match(timedOut.reason, /超时（8 秒）/);
} finally {
	for (const socket of proxySockets) socket.destroy();
	proxy.closeAllConnections?.();
	target.closeAllConnections?.();
	await new Promise((resolve) => proxy.close(resolve));
	await new Promise((resolve) => target.close(resolve));
}

console.log('platform catalog proxy: env/registry selection, real CONNECT tunnel round trip, failure convergence passed');
