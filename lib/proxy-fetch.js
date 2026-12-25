/**
 * 代理感知的 HTTPS GET（零依赖）：平台目录在「只能走代理」的机器上也要能取到。
 *
 * 为什么需要：Node 的 `globalThis.fetch` 不读任何系统代理设置。本机 Node 直连
 *   raw.githubusercontent.com 直接 ECONNRESET，而浏览器（走 Windows 系统代理）
 *   能正常打开 —— 用户看到的就是设置页「目录加载失败 / 目录暂时不可用」。
 *
 * 为什么自己写：本仓库零 npm 依赖（package.json 的 dependencies 为空），拿不到
 *   undici 的 ProxyAgent；只用 node:http 的 CONNECT 隧道 + node:tls 实现。
 *
 * 代理来源（按顺序，第一个「有值」的胜出）：
 *   1. 环境变量 HTTPS_PROXY / https_proxy / ALL_PROXY / all_proxy
 *   2. win32 且上面都没有：注册表 HKCU\...\Internet Settings 的
 *      ProxyEnable / ProxyServer（Windows 的「系统代理」开关就写在这里）
 * 两处都没有配置 ⇒ 直接走 `globalThis.fetch`，行为与加代理之前完全一致。
 *
 * 取舍（都是「保守回退直连」，宁可失败也不猜）：
 *   · 首要来源有值但不可用（`socks5://` 之类不支持的 scheme、格式错误）⇒ 直连，
 *     不再往下找别的来源：把请求发给一个用户没配置过的代理比直连失败更可疑；
 *   · 只支持 `http://` 代理（CONNECT 隧道）。`https://` 代理要先 TLS 连代理本身，
 *     本仓库的机器上用不到，按不可用处理；
 *   · NO_PROXY / no_proxy 命中的目标直连（标准语义，测试也靠它关掉系统代理）。
 *
 * 模块不加缓存：每次请求现读环境变量 / 注册表。`node:http` 读的是本机 `reg query`
 *   子进程（约几十毫秒），平台目录一次加载最多两个源，代价可接受；缓存反而会让
 *   「用户刚打开系统代理」需要重启进程才生效。
 */
import http from 'node:http';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
const NO_PROXY_ENV_KEYS = ['NO_PROXY', 'no_proxy'];
const DEFAULT_TIMEOUT_MS = 8000;
const REGISTRY_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

/** 读 Windows「Internet Settings」整条键；读不到（非 win32 / 没有 reg / 超时）返回 null。 */
function readWindowsProxyRegistry() {
	try {
		return execFileSync('reg', ['query', REGISTRY_KEY], { encoding: 'utf8', timeout: 3000, windowsHide: true });
	} catch { /* 没装 reg / 没有这个键 / 超时 ⇒ 当成「没配代理」，走直连 */ return null; }
}

/**
 * 纯函数：解析 `reg query` 的输出，取出 ProxyEnable / ProxyServer 两个值。
 * @param {string|null} text `reg query` 的输出（注入用，函数本身不碰注册表）
 * @returns {{ enabled: boolean, server: string }}
 */
export function parseProxyRegistryOutput(text) {
	const values = new Map();
	for (const line of String(text ?? '').split(/\r?\n/u)) {
		const m = /^\s+(\S+)\s+REG_[A-Z_]+\s+(.+?)\s*$/u.exec(line);
		if (m) values.set(m[1], m[2]);
	}
	// ProxyEnable 是 REG_DWORD，reg 打印成 `0x1` / `0x0`；手写夹具里也可能直接写 `1`。
	const rawEnable = String(values.get('ProxyEnable') ?? '').trim().toLowerCase();
	const enable = rawEnable.startsWith('0x') ? String(parseInt(rawEnable.slice(2), 16)) : rawEnable;
	return { enabled: enable === '1', server: values.get('ProxyServer') ?? '' };
}

/**
 * 纯函数：把 ProxyServer 的值解析成 `host:port`。
 *
 * 值有两种形状：`127.0.0.1:7897` 和按协议分开的 `http=127.0.0.1:7897;https=127.0.0.1:7897`
 * （后者在装过 ccproxy 之类软件的机器上很常见）。`socks=` 之类不支持的条目直接忽略；
 * 一个可用条目都没有 ⇒ null（调用方按「不可用」直连）。
 * @param {string} value
 * @returns {string|null}
 */
export function parseProxyServer(value) {
	const text = String(value ?? '').trim();
	if (text === '') return null;
	if (!text.includes('=')) return hostPort(text);
	const parts = new Map();
	for (const item of text.split(';')) {
		const eq = item.indexOf('=');
		if (eq <= 0) continue;
		const scheme = item.slice(0, eq).trim().toLowerCase();
		const address = hostPort(item.slice(eq + 1));
		if (address && (scheme === 'http' || scheme === 'https')) parts.set(scheme, address);
	}
	return parts.get('https') ?? parts.get('http') ?? null;
}

/** `host:port` / `http://host:port` ⇒ `host:port`；别的一律 null。 */
function hostPort(value) {
	let text = String(value ?? '').trim().toLowerCase();
	if (text === '') return null;
	if (/^[a-z][a-z0-9+.-]*:\/\//u.test(text)) {
		try {
			const url = new URL(text);
			if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
			text = `${url.hostname}:${url.port}`;
		} catch { /* 解析不了的地址当没配 */ return null; }
	}
	const m = /^(\[[0-9a-f:]+\]|[a-z0-9._-]+):(\d{1,5})$/u.exec(text);
	if (!m) return null;
	const port = Number(m[2]);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
	return `${m[1]}:${port}`;
}

/** 规范化代理地址；只认 http:// 代理，其余（socks / https / 乱写）⇒ null。 */
function normalizeProxyUrl(raw) {
	const text = String(raw ?? '').trim();
	if (text === '') return null;
	let url;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(text) ? text : `http://${text}`);
	} catch { /* 解析不了的代理地址当没配 */ return null; }
	if (url.protocol !== 'http:' || url.hostname === '') return null;
	return url.href.replace(/\/+$/u, '');
}

/**
 * 纯函数（`readRegistry` 可注入，不真读注册表）：选出这次请求要用的代理。
 * @param {{ env?: Record<string, string|undefined>, platform?: string, readRegistry?: () => (string|null) }} [options]
 * @returns {{ url: string|null, source: 'env'|'registry'|'none' }}
 *   `source` 是「谁给了值」；`url: null` 表示那个来源的值不可用（调用方直连）。
 */
export function resolveProxyTarget({ env = process.env, platform = process.platform, readRegistry = readWindowsProxyRegistry } = {}) {
	const raw = PROXY_ENV_KEYS
		.map((key) => env?.[key])
		.find((value) => typeof value === 'string' && value.trim() !== '');
	if (raw !== undefined) return { url: normalizeProxyUrl(raw), source: 'env' };
	if (platform !== 'win32') return { url: null, source: 'none' };
	let text = null;
	try {
		text = readRegistry();
	} catch { /* 注入的读取器抛错 = 没有系统代理，直连 */ text = null; }
	const { enabled, server } = parseProxyRegistryOutput(text);
	if (!enabled) return { url: null, source: 'none' };
	const address = parseProxyServer(server);
	return { url: address ? `http://${address}` : null, source: 'registry' };
}

/** NO_PROXY 语义：`*` 全绕过；逗号分隔的域名/后缀（`.example.com` 与 `example.com` 等价）。 */
function matchesNoProxy(hostname, list) {
	const host = String(hostname ?? '').toLowerCase();
	for (const item of String(list ?? '').split(',')) {
		const entry = item.trim().toLowerCase().replace(/^\./u, '').replace(/:\d+$/u, '');
		if (entry === '') continue;
		if (entry === '*' || host === entry || host.endsWith(`.${entry}`)) return true;
	}
	return false;
}

function readNoProxy() {
	return NO_PROXY_ENV_KEYS
		.map((key) => process.env[key])
		.find((value) => typeof value === 'string' && value.trim() !== '') ?? '';
}

function timeoutError() {
	const error = new Error('proxy fetch timed out');
	error.name = 'TimeoutError';
	return error;
}

function abortError() {
	const error = new Error('proxy fetch aborted');
	error.name = 'AbortError';
	return error;
}

/** 单次请求的截止时间：自身 8 秒定时器 + 调用方的 AbortSignal（`AbortSignal.timeout(8000)`）。 */
function createDeadline(signal) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(timeoutError()), DEFAULT_TIMEOUT_MS);
	const onAbort = () => controller.abort(signal?.reason ?? abortError());
	if (signal?.aborted) controller.abort(signal.reason ?? abortError());
	else signal?.addEventListener('abort', onAbort, { once: true });
	return {
		signal: controller.signal,
		done() {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
		}
	};
}

/** 起一条 CONNECT 隧道：成功时 resolve 出已连到目标主机的裸 socket。 */
function openTunnel(proxy, hostname, port, signal) {
	return new Promise((resolve, reject) => {
		if (signal.aborted) { reject(signal.reason ?? abortError()); return; }
		const headers = { host: `${hostname}:${port}` };
		if (proxy.username || proxy.password) {
			const raw = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
			headers['proxy-authorization'] = `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
		}
		const req = http.request({
			host: proxy.hostname,
			port: Number(proxy.port || 80),
			method: 'CONNECT',
			path: `${hostname}:${port}`,
			headers
		});
		const onAbort = () => { req.destroy(); reject(signal.reason ?? abortError()); };
		signal.addEventListener('abort', onAbort, { once: true });
		const settle = (fn) => (value) => { signal.removeEventListener('abort', onAbort); fn(value); };
		req.once('connect', (res, socket) => {
			if (res.statusCode !== 200) {
				socket.destroy();
				settle(reject)(Object.assign(new Error(`proxy CONNECT ${res.statusCode}`), { name: 'TypeError' }));
				return;
			}
			settle(resolve)(socket);
		});
		// 代理不认 CONNECT（直接回一个普通响应）时不会发 'connect' 事件
		req.once('response', (res) => {
			res.resume();
			settle(reject)(Object.assign(new Error(`proxy CONNECT ${res.statusCode}`), { name: 'TypeError' }));
		});
		req.once('error', (error) => settle(reject)(error));
		req.end();
	});
}

/** 等 TLS 握手完成（`tls.connect` 的 `secureConnect`）。 */
function secureConnected(socket, signal) {
	return new Promise((resolve, reject) => {
		if (signal.aborted) { reject(signal.reason ?? abortError()); return; }
		const onAbort = () => { socket.destroy(); reject(signal.reason ?? abortError()); };
		signal.addEventListener('abort', onAbort, { once: true });
		socket.once('secureConnect', () => { signal.removeEventListener('abort', onAbort); resolve(); });
		socket.once('error', (error) => { signal.removeEventListener('abort', onAbort); reject(error); });
	});
}

/** 把 `init.headers` 抄成普通对象（我们的调用方给的是 `{ accept }`，也兼容 Headers 实例）。 */
function plainHeaders(headers) {
	const out = {};
	if (!headers) return out;
	if (typeof headers.forEach === 'function') { headers.forEach((value, key) => { out[key] = String(value); }); return out; }
	for (const [key, value] of Object.entries(headers)) if (value !== undefined) out[key] = String(value);
	return out;
}

/** 用已连好的 socket 发 GET，拿回一个与 `fetch` 同形的 Response（ok / status / headers / body / text）。 */
function sendRequest(connection, target, init, deadline) {
	return new Promise((resolve, reject) => {
		const { signal } = deadline;
		if (signal.aborted) { connection.destroy(); reject(signal.reason ?? abortError()); return; }
		const req = http.request({
			host: target.hostname,
			port: Number(target.port || (target.protocol === 'https:' ? 443 : 80)),
			path: `${target.pathname}${target.search}`,
			method: 'GET',
			headers: { ...plainHeaders(init?.headers), host: target.host },
			// ⚠️ 不能写 agent: false —— 那样 node 会新建一个 Agent 并忽略 createConnection，
			// 请求会静默绕过隧道直连目标（本机测试里看不出来，走代理的机器上直接 ECONNRESET）。
			// 只有「不传 agent + 传 createConnection」才走我们已连好的隧道 socket。
			createConnection: () => connection
		});
		const onAbort = () => { connection.destroy(); reject(signal.reason ?? abortError()); };
		signal.addEventListener('abort', onAbort, { once: true });
		req.once('error', (error) => { signal.removeEventListener('abort', onAbort); reject(error); });
		req.once('response', (res) => {
			signal.removeEventListener('abort', onAbort);
			// 3xx 一律算失败：对齐 fetch 的 redirect:'error'（不给代理/跳转留改道的口子）
			if (res.statusCode >= 300 && res.statusCode < 400) {
				res.destroy();
				deadline.done();
				reject(Object.assign(new Error('redirect not allowed'), { name: 'TypeError' }));
				return;
			}
			resolve(buildResponse(res, deadline));
		});
		req.end();
	});
}

function buildResponse(res, deadline) {
	const headers = new Headers();
	for (const [key, value] of Object.entries(res.headers)) {
		if (value === undefined) continue;
		headers.set(key, Array.isArray(value) ? value.join(', ') : String(value));
	}
	const destroy = () => res.destroy();
	deadline.signal.addEventListener('abort', destroy, { once: true });
	const finish = () => {
		deadline.signal.removeEventListener('abort', destroy);
		deadline.done();
	};
	res.once('end', finish);
	res.once('close', finish);
	res.once('error', finish);
	// 204/205/304 是「无响应体」状态码，Response 构造器不接受给它们传 body
	const empty = res.statusCode === 204 || res.statusCode === 205 || res.statusCode === 304;
	if (empty) { res.resume(); finish(); }
	return new Response(empty ? null : Readable.toWeb(res), {
		status: res.statusCode,
		statusText: res.statusMessage ?? '',
		headers
	});
}

/**
 * `loadPlatformCatalog` 的默认 fetch：配了代理就走 CONNECT 隧道，没配就完全等同于
 * `globalThis.fetch`（所以打桩 globalThis.fetch 的既有测试照旧生效）。
 * @param {string} url
 * @param {{ headers?: Record<string, string>, signal?: AbortSignal }} [init]
 * @returns {Promise<Response>}
 */
export async function proxyAwareFetch(url, init = {}) {
	const target = new URL(String(url));
	const proxy = resolveProxyTarget().url;
	if (!proxy || matchesNoProxy(target.hostname, readNoProxy())) return globalThis.fetch(url, init);
	const deadline = createDeadline(init?.signal);
	const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
	let connection = null;
	try {
		// 生产路径都是 https（CONNECT 之后套 tls）；http 目标同样走 CONNECT 隧道，
		// 测试用它证明隧道真的通了（本机自签证书的 TLS 没法在默认校验下跑往返）。
		connection = await openTunnel(new URL(proxy), target.hostname, port, deadline.signal);
		if (target.protocol === 'https:') {
			const secured = tls.connect({ socket: connection, host: target.hostname, servername: target.hostname });
			await secureConnected(secured, deadline.signal);
			connection = secured;
		}
		return await sendRequest(connection, target, init, deadline);
	} catch (error) {
		connection?.destroy();
		deadline.done();
		throw error;
	}
}
