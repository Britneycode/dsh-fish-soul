/**
 * douyin-http.js —— 抖音网页端的纯 HTTP 客户端（不开浏览器）。
 *
 * 三件事，别的模块都靠它：
 *  1. **登录态**：cookie 落盘在 ~/.dsh/fish-soul/douyin-cookie.json；没有就从**正在跑的抖音浏览器**
 *     用 CDP `Network.getCookies` 抓一次明文（Chrome 的 Cookies 文件是 DPAPI+AES 加密的，
 *     浏览器开着时还锁着文件，copy 不了 —— 只能走 CDP）。抓完落盘，之后浏览器可以关。
 *  2. **签名**：两道，都能本地算：
 *     - `x-secsdk-web-signature` = md5(`${uifid}_${timestamp}_${SALT}_${query}`)
 *       （SALT 是 project 34 = douyin_web 的常量；uifid 取自 cookie，名字是**大写** UIFID / UIFID_TEMP）
 *       —— tab/feed、aweme/detail 这类端点只要这一道。
 *     - `a_bogus`（SM3+RC4，见 vendor/douyin-bogus.js）—— comment/* 这类端点还要它，
 *       光有 secsdk 签名会返回 0 字节 / status_code 8。
 *  3. **公共参数**：网页端那组 device_platform/aid/channel/version_code/… **是整体校验的**，
 *     少一个就报「参数不合法」——整组照抄（来源：douyin-cli 油猴脚本的公共参数块）。
 *
 * 实测（2026-11-08 真机）：tab/feed → 200/status_code 0/12 条；aweme/detail → 200/84KB；
 * comment/list → 0 字节（缺 a_bogus）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fishSoulDir } from './db.js';
import { join } from 'node:path';
import { generateABogus } from './vendor/douyin-bogus.js';
import { sessionHealth } from './session-health.js';

export const DOUYIN_WEB_ORIGIN = 'https://www.douyin.com';

/** x-secsdk-web-signature 的盐（project 34 = douyin_web）。抖音换 project id 就得换这个值。 */
export const SECSDK_SALT = 'A96D855A08C0A9707F8BEF0D9A527E4E';

/** cookie 里 uifid 的可能名字。**注意实际是大写**（UIFID / UIFID_TEMP）。 */
export const UIFID_COOKIE_NAMES = ['uifid', 'uifid_temp', 'uifidtemp', 'UIFID', 'UIFID_TEMP', 'UIFIDTEMP'];

export const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

/** 屏指纹：a_bogus 会把它编进签名，必须和 User-Agent 对得上（Win 就用 Windows 那组）。 */
export const WIN_SCREEN_FINGERPRINT = '1920|366|1918|1048|1920|1050|1920|1080|Win32';
const CIRCUIT_OPEN_AFTER = 3;
const CIRCUIT_OPEN_MS = 3 * 60_000;
/** refreshCookies 抓取失败后的冷却期：期间不再探 CDP（掉登录时避免每轮轮询都抓一次）。 */
const REFRESH_FAIL_COOLDOWN_MS = 60_000;
const _liveBrowserProviders = new Map();
const _httpInstancesByPort = new Map();

/** 注册正在运行的抖音浏览器提供者，供同端口 DouyinHttp 复用连接与采集真实指纹。 */
export function registerDouyinBrowserProvider(port, provider) {
	const p = Number(port) || 0;
	if (!(p > 0)) return;
	if (typeof provider === 'function') _liveBrowserProviders.set(p, provider);
	else _liveBrowserProviders.delete(p);
}

/** 通知同端口的 DouyinHttp：浏览器刚刚完成登录，立即刷新 Cookie 与指纹。 */
export function notifyDouyinLogin(port) {
	const set = _httpInstancesByPort.get(Number(port) || 0);
	if (!set) return;
	for (const ref of set) {
		const inst = ref.deref();
		if (!inst) { set.delete(ref); continue; }
		void Promise.resolve(inst.refreshCookies({ force: true })).catch(() => { /* 登录态自动同步失败不影响主流程 */ });
	}
}

/** 对抖音 HTTP 响应做统一分类，供自动刷新 Cookie 与风控熔断决策。 */
export function classifyHttpResponse({ status = 0, ok = false, json = null, text = '' } = {}) {
	const code = json?.status_code;
	const msg = String(json?.status_msg ?? '');
	if (status === 401 || code === 8 || /未登录|登录失效|请先登录/.test(msg)) return 'auth_expired';
	if (status === 429 || status === 403) return 'rate_limit';
	if (status === 200 && String(text ?? '').trim() === '') return 'risk_empty';
	if (status === 0 || status >= 500) return 'transient';
	return ok ? 'ok' : 'error';
}

/**
 * 网页端公共参数（整体校验，少一个就「参数不合法」）。
 * @param {{width?: number, height?: number, chromeVersion?: string}} [opts]
 * @returns {Array<[string, string]>}
 */
export function douyinBaseParams(opts = {}) {
	const chromeVer = opts.chromeVersion ?? '156.0.0.0';
	const platform = opts.platform ?? 'Win32';
	const isMac = /mac/i.test(platform);
	return [
		['device_platform', 'webapp'],
		['aid', '6383'],
		['channel', 'channel_pc_web'],
		['pc_client_type', '1'],
		['pc_libra_divert', isMac ? 'Mac' : 'Windows'],
		['update_version_code', '170400'],
		['support_h265', '1'],
		['support_dash', '1'],
		['version_code', '170400'],
		['version_name', '17.4.0'],
		['cookie_enabled', 'true'],
		['screen_width', String(opts.width ?? 1536)],
		['screen_height', String(opts.height ?? 864)],
		['browser_language', 'zh-CN'],
		['browser_platform', platform],
		['browser_name', 'Chrome'],
		['browser_version', chromeVer],
		['browser_online', 'true'],
		['engine_name', 'Blink'],
		['engine_version', chromeVer],
		['os_name', isMac ? 'Mac OS' : 'Windows'],
		['os_version', isMac ? '10.15.7' : '10'],
		['cpu_core_num', String(opts.cpuCores ?? 12)],
		['device_memory', String(opts.deviceMemory ?? 16)],
		['platform', 'PC'],
		['downlink', '10'],
		['effective_type', '4g'],
		['round_trip_time', '100'],
	];
}

/** 秒级时间戳（签名里用）。 */
export const nowStamp = () => String(Math.floor(Date.now() / 1000));

/**
 * 算 x-secsdk-web-signature。
 * @param {{uifid: string, stamp: string, query: string}} args
 * @returns {string} 32 位小写 hex
 */
export function secsdkSignature({ uifid, stamp, query }) {
	return createHash('md5').update(`${uifid}_${stamp}_${SECSDK_SALT}_${query}`).digest('hex');
}

/**
 * 算 a_bogus（comment/* 这类端点要）。
 * @param {{query: string, body?: string, userAgent?: string, screenFingerprint?: string}} args
 * @returns {string}
 */
export function aBogusSignature({ query, body = '', userAgent = CHROME_UA, screenFingerprint = WIN_SCREEN_FINGERPRINT }) {
	return generateABogus({ query, body, userAgent, screenFingerprint });
}

/** cookie 文件位置（和插件其它数据放一起，不进仓库；跟着 DSH_HOME 走，测试才能隔离）。 */
export function douyinCookiePath() {
	return join(fishSoulDir(), 'douyin-cookie.json');
}

/**
 * 从落盘的 cookie 文件里读登录态还剩多久（**只读文件，不联网、不抓浏览器**）。
 *
 * 为什么单独开一个：诊断页每 10 秒轮询一次，不能为了看一眼过期时间去连 CDP。
 * 文件里有 `sid_guard` 就够了 —— 它自带签发时间和有效期。
 *
 * @returns {{remainingSec: number, expiresAt: number} | null}
 *          没登录 / 没这个文件 / 没有 sid_guard 都返回 null（诊断页照常显示其它项）
 */
export function douyinSessionHealth() {
	try {
		const p = douyinCookiePath();
		if (!existsSync(p)) return null;
		const data = JSON.parse(readFileSync(p, 'utf8'));
		return sessionHealth(data?.cookies ?? null);
	} catch {
		return null;
	}
}

/**
 * 抖音网页端的纯 HTTP 客户端。
 */
export class DouyinHttp {
	/**
	 * @param {object} deps
	 * @param {() => object} [deps.getConfig] config.douyin（取 browserPort 之类）
	 * @param {(level: string, msg: string) => void} [deps.log]
	 * @param {number} [deps.cdpPort] 抖音浏览器的 CDP 端口（默认 47890）
	 * @param {typeof fetch} [deps.fetchImpl]
	 */
	constructor({ getConfig, log, cdpPort = 47890, fetchImpl, browserProvider = null, circuitOpenMs = CIRCUIT_OPEN_MS } = {}) {
		this.getConfig = getConfig ?? (() => ({}));
		this.log = log ?? (() => {});
		this.cdpPort = cdpPort;
		this.fetch = fetchImpl ?? ((...a) => fetch(...a));
		this.browserProvider = typeof browserProvider === 'function' ? browserProvider : null;
		this.circuitOpenMs = Math.max(1000, Number(circuitOpenMs) || CIRCUIT_OPEN_MS);
		/** @type {Map<string,string>} name → value（同名取第一个） */
		this.jar = new Map();
		this.loaded = false;
		this.lastError = '';
		/** 落盘那份 cookie 的保存时间（毫秒）；0 = 不知道 */
		this.savedAt = 0;
		/** 从真实浏览器采集的 UA/屏幕指纹（为空时退回默认常量） */
		this.fingerprint = null;
		this._refreshing = null;
		this._refreshFailedAt = 0;
		this._riskFailures = 0;
		this._circuitUntil = 0;
		this._circuitHalfOpen = false;
		this._halfOpenProbeInFlight = false;
		this._circuitState = 'closed';
		if (this.cdpPort > 0) {
			let set = _httpInstancesByPort.get(this.cdpPort);
			if (!set) { set = new Set(); _httpInstancesByPort.set(this.cdpPort, set); }
			set.add(new WeakRef(this));
		}
		// 构造时就读一次落盘的 cookie：这样 isLoggedIn() 立刻准（路由层是同步判断）
		this.loadCookies();
	}

	/** cookie 落盘路径。 */
	cookiePath() {
		return douyinCookiePath();
	}

	/** 从磁盘读 cookie（落盘过一次就用它，浏览器可以关）。 */
	loadCookies() {
		const p = this.cookiePath();
		if (!existsSync(p)) return false;
		try {
			const raw = JSON.parse(readFileSync(p, 'utf8'));
			const map = raw?.cookies ?? {};
			this.jar = new Map(Object.entries(map).filter(([, v]) => typeof v === 'string' && v !== ''));
			this.loaded = this.jar.size > 0;
			// 记下落盘时间：`savedAt` 以前只写不读，于是「这份 cookie 是三天前的」
			// 在运行时完全看不出来（用户报障 2026-12-01：旧缓存把整条私信链路卡死）。
			this.savedAt = Number(raw?.savedAt ?? 0) || 0;
			if (raw?.fingerprint && typeof raw.fingerprint === 'object') this.fingerprint = raw.fingerprint;
			return this.loaded;
		} catch (error) {
			this.lastError = `cookie 文件读不了：${error instanceof Error ? error.message : error}`;
			return false;
		}
	}

	/**
	 * 落盘那份 cookie 存了多久（毫秒）。没落盘过 / 读不出 savedAt 返回 Infinity。
	 *
	 * 用途：cookie 不会「文件还在就等于还有效」。放久了 sessionid 早就废了，
	 * 而请求失败的表现和「签名错了」「风控了」一模一样 —— 差别只在这个时间上。
	 */
	cookieAgeMs() {
		if (!(this.savedAt > 0)) return Infinity;
		return Math.max(0, Date.now() - this.savedAt);
	}

	/**
	 * 从浏览器抓取 cookie 的共享 single-flight 入口，供 refreshCookies() 与 ensureCookies() 共用。
	 * @param {{force?: boolean}} [opts]
	 * @returns {Promise<boolean>}
	 */
	async _captureSingleFlight({ force = false } = {}) {
		// single-flight：多路并发遇到登录过期或空 jar 时共享同一轮 CDP 抓取，不轰炸浏览器
		if (this._refreshing !== null) return await this._refreshing;
		// 负缓存：上一次抓取失败后 60 秒内不再抓 —— 掉登录时每个读请求都回 auth_expired，
		// 没这道闸就是「每轮轮询都探一次 CDP」（single-flight 只合并同一时刻的并发，不合并顺序调用）。
		if (!force && this._refreshFailedAt > 0 && Date.now() - this._refreshFailedAt < REFRESH_FAIL_COOLDOWN_MS) return false;
		this._refreshing = (async () => {
			// 🔴 不在 await 前清空现有 jar：并发读请求在 CDP 抓取期间仍能读到旧 cookie，
			//    抓成功才由 captureFromBrowser() 原子替换 this.jar，抓失败或抛错时旧值原样保留。
			let ok = false;
			try {
				ok = (await this.captureFromBrowser()) === true;
			} catch (error) {
				this.lastError = `从浏览器抓 cookie 失败：${error instanceof Error ? error.message : error}`;
				ok = false;
			}
			if (ok) this._refreshFailedAt = 0;
			else this._refreshFailedAt = Date.now();
			return ok;
		})().finally(() => { this._refreshing = null; });
		return await this._refreshing;
	}

	/**
	 * 从浏览器重新抓一份 cookie 并原子替换内存与磁盘上的旧值。
	 *
	 * 调用方是快路径的「登录失效」分支：那里如果直接 return，
	 * 用户只能手动删文件再重启宿主才恢复（用户报障里的复现步骤就是这么写的）。
	 *
	 * @returns {Promise<boolean>} 抓到新的没有
	 */
	async refreshCookies({ force = false } = {}) {
		return await this._captureSingleFlight({ force });
	}

	/** 把 cookie 落盘（本地目录，不进仓库；含登录态，权限设 0600）。 */
	saveCookies() {
		try {
			const p = this.cookiePath();
			mkdirSync(join(p, '..'), { recursive: true });
			const savedAt = Date.now();
			writeFileSync(p, JSON.stringify({ savedAt, cookies: Object.fromEntries(this.jar), ...(this.fingerprint ? { fingerprint: this.fingerprint } : {}) }), { mode: 0o600 });
			this.savedAt = savedAt;
			return true;
		} catch (error) {
			this.lastError = `cookie 存不了：${error instanceof Error ? error.message : error}`;
			return false;
		}
	}

	/**
	 * 从正在跑的抖音浏览器 CDP 抓一次明文 cookie（只读）。
	 * Chrome 的 Cookies 文件是 DPAPI+AES 加密的，浏览器开着时还锁着 —— 只能走 CDP。
	 * @returns {Promise<boolean>} 有没有抓到
	 */
	/** 从正在跑的浏览器采集真实 UA 与屏幕指纹（失败静默退回默认常量）。 */
	async captureFingerprintFrom(browser) {
		if (!browser || typeof browser.eval !== 'function') return null;
		try {
			const fp = await browser.eval(`(() => ({
				ua: navigator.userAgent || '',
				platform: navigator.platform || 'Win32',
				w: screen.width || 1920,
				h: screen.height || 1080,
				aw: screen.availWidth || screen.width || 1920,
				ah: screen.availHeight || screen.height || 1080,
				iw: window.innerWidth || 1536,
				ih: window.innerHeight || 864,
				cores: navigator.hardwareConcurrency || 12,
				mem: navigator.deviceMemory || 16
			}))()`, { timeoutMs: 4000 });
			if (!fp || typeof fp.ua !== 'string' || !fp.ua.includes('Mozilla/')) return null;
			const verMatch = fp.ua.match(/(?:Chrome|Edg)\/(\d+\.\d+\.\d+\.\d+)/);
			const chromeVersion = verMatch ? verMatch[1] : '156.0.0.0';
			const screenFingerprint = `${fp.w}|366|${fp.aw}|${fp.ah}|${fp.w}|${fp.h}|${fp.w}|${fp.h}|${fp.platform}`;
			return {
				userAgent: fp.ua,
				chromeVersion,
				platform: fp.platform,
				width: Number(fp.iw) || 1536,
				height: Number(fp.ih) || 864,
				cpuCores: Number(fp.cores) || 12,
				deviceMemory: Number(fp.mem) || 16,
				screenFingerprint
			};
		} catch {
			return null;
		}
	}

	async captureFromBrowser() {
		// 优先复用宿主现成的 Browser 连接，零额外 WebSocket 开销并顺手同步真实指纹
		const liveBrowser = this.browserProvider?.() ?? _liveBrowserProviders.get(this.cdpPort)?.() ?? null;
		if (liveBrowser && typeof liveBrowser.cookies === 'function') {
			try {
				const cookies = await liveBrowser.cookies(['https://www.douyin.com/']);
				const jar = new Map();
				for (const c of Array.isArray(cookies) ? cookies : []) {
					if (!String(c?.domain ?? '').includes('douyin.com')) continue;
					if (!jar.has(c.name)) jar.set(c.name, String(c.value ?? ''));
				}
				if (jar.size > 0) {
					const fp = await this.captureFingerprintFrom(liveBrowser);
					if (fp) this.fingerprint = fp;
					this.jar = jar;
					this.loaded = true;
					this.saveCookies();
					return true;
				}
			} catch { /* 复用连接失败时退回端口直连 */ }
		}
		if (!(this.cdpPort > 0)) {
			this.lastError = '没配 CDP 端口，抓不了 cookie';
			return false;
		}
		try {
			const listRes = await this.fetch(`http://127.0.0.1:${this.cdpPort}/json/list`, { signal: AbortSignal.timeout(5000) });
			const targets = await listRes.json();
			const page = targets.find((t) => t.type === 'page' && String(t.url).includes('douyin.com'));
			if (page === undefined) {
				this.lastError = `CDP ${this.cdpPort} 上没有抖音页面`;
				return false;
			}
			const cookies = await new Promise((resolve, reject) => {
				const ws = new WebSocket(page.webSocketDebuggerUrl);
				const timer = setTimeout(() => { ws.close(); reject(new Error('CDP 超时')); }, 10_000);
				ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method: 'Network.getCookies', params: { urls: ['https://www.douyin.com/'] } })));
				ws.addEventListener('message', (ev) => {
					let msg;
					try { msg = JSON.parse(String(ev.data)); }
					catch { clearTimeout(timer); ws.close(); reject(new Error('CDP 返回了非 JSON 帧')); return; }
					if (msg.id !== 1) return;
					clearTimeout(timer);
					ws.close();
					if (msg.error) { reject(new Error(`CDP 报错：${JSON.stringify(msg.error)}`)); return; }
					resolve(msg.result?.cookies ?? []);
				});
				ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error(`WS 出错：${e.message ?? e}`)); });
			});
			const jar = new Map();
			for (const c of cookies) {
				if (!String(c.domain ?? '').includes('douyin.com')) continue;
				if (!jar.has(c.name)) jar.set(c.name, String(c.value ?? '')); // 同名取第一个
			}
			if (jar.size === 0) {
				this.lastError = 'CDP 拿到的 cookie 是空的';
				return false;
			}
			this.jar = jar;
			this.loaded = true;
			this.saveCookies();
			return true;
		} catch (error) {
			this.lastError = `从浏览器抓 cookie 失败：${error instanceof Error ? error.message : error}`;
			return false;
		}
	}

	/** 有 cookie 就用；没有就先去浏览器抓一次（抓不到就返回 false）。 */
	async ensureCookies() {
		if (this.loaded && this.jar.size > 0) return true;
		if (this.loadCookies()) return true;
		return await this._captureSingleFlight();
	}

	/** 登录态：有没有 sessionid。 */
	isLoggedIn() {
		return (this.jar.get('sessionid') ?? '') !== '' || (this.jar.get('sessionid_ss') ?? '') !== '';
	}

	/** uifid（secsdk 签名要用；cookie 里是大写名字）。 */
	uifid() {
		for (const n of UIFID_COOKIE_NAMES) {
			const v = this.jar.get(n);
			if (v !== undefined && v !== '') return v;
		}
		return '';
	}

	/** Cookie 头。 */
	cookieHeader() {
		return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
	}

	/**
	 * 发一个网页端请求（GET / POST）。
	 * @param {object} args
	 * @param {string} args.path 例如 '/aweme/v1/web/tab/feed/'
	 * @param {Array<[string,string]>} [args.params] 端点自己的参数
	 * @param {string} [args.body] POST 的表单体（会自动算 a_bogus 的 body 摘要）
	 * @param {boolean} [args.aBogus] 是否要 a_bogus（comment/* 要）
	 * @param {boolean} [args.post] 用 POST
	 * @param {string} [args.referer]
	 * @returns {Promise<{status: number, ok: boolean, json: any, text: string}>}
	 */
	/** 当前 HTTP 客户端健康快照（Cookie 年龄、熔断状态、是否已同步真实浏览器指纹）。 */
	health() {
		return {
			loggedIn: this.isLoggedIn(),
			cookieAgeMs: this.cookieAgeMs(),
			circuitOpen: Date.now() < this._circuitUntil || this._halfOpenProbeInFlight,
			circuitHalfOpen: this._circuitHalfOpen,
			circuitUntil: this._circuitUntil,
			consecutiveRiskFailures: this._riskFailures,
			fingerprintSynced: Boolean(this.fingerprint?.userAgent)
		};
	}

	async _sendOnce({ path, params, body, aBogus, aBogusScope, post, referer, timeoutMs }) {
		const fp = this.fingerprint;
		const ua = fp?.userAgent || CHROME_UA;
		const screenFp = fp?.screenFingerprint || WIN_SCREEN_FINGERPRINT;
		const stamp = nowStamp();
		const uifid = this.uifid();
		const pairs = [...douyinBaseParams(fp ? { width: fp.width, height: fp.height, chromeVersion: fp.chromeVersion, platform: fp.platform, cpuCores: fp.cpuCores, deviceMemory: fp.deviceMemory } : {}), ...params];
		if (uifid !== '') pairs.push(['uifid', uifid]);
		pairs.push(['timestamp', stamp]);
		const query = new URLSearchParams(pairs).toString();
		const headers = {
			'User-Agent': ua,
			Referer: referer,
			Accept: 'application/json, text/plain, */*',
			...(uifid !== '' ? { uifid } : {}),
			'x-secsdk-web-expire': stamp,
			Cookie: this.cookieHeader(),
		};
		let url = `${DOUYIN_WEB_ORIGIN}${path}?${query}&x-secsdk-web-signature=${secsdkSignature({ uifid, stamp, query })}`;
		if (aBogus) {
			// ⚠️ 不同端点要的 a_bogus preimage 不一样（抖音网页端不同接口用不同版本的 a_bogus）：
			//   'full'    = 完整 query（含公共参数）—— comment/list 用这个；
			//   'business'= 只有业务参数 —— commit/*（点赞等）用这个，含公共参数会被拒（403 Sign Invalid）。
			const preimage = aBogusScope === 'business' ? new URLSearchParams(params).toString() : query;
			const ab = aBogusSignature({ query: preimage, body, userAgent: ua, screenFingerprint: screenFp });
			url += `&a_bogus=${encodeURIComponent(ab)}`;
			headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
		}
		const init = { method: post ? 'POST' : 'GET', headers, signal: AbortSignal.timeout(timeoutMs) };
		if (post) init.body = body;
		let res;
		try {
			res = await this.fetch(url, init);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.lastError = message;
			return { status: 0, ok: false, json: null, text: '', error: message };
		}
		const text = await res.text();
		let json = null;
		try { json = JSON.parse(text); } catch { /* 不是 JSON 就原样返回 */ }
		return { status: res.status, ok: res.ok, json, text, url };
	}

	/** 显式三态熔断器（closed / open / half_open）：请求前准入检查。 */
	_circuitAcquire() {
		if (Date.now() < this._circuitUntil) {
			this._circuitState = 'open';
			return { allowed: false, isHalfOpenProbe: false, error: '抖音 HTTP 触发风控熔断，暂缓请求并自动降级' };
		}
		if (this._circuitState === 'open' || this._circuitHalfOpen) {
			this._circuitState = 'half_open';
			this._circuitHalfOpen = true;
			if (this._halfOpenProbeInFlight) {
				return { allowed: false, isHalfOpenProbe: false, error: '抖音 HTTP 熔断半开探测中，暂缓并发请求' };
			}
			this._halfOpenProbeInFlight = true;
			return { allowed: true, isHalfOpenProbe: true, error: null };
		}
		return { allowed: true, isHalfOpenProbe: false, error: null };
	}

	/** 显式三态熔断器：请求成功后复位为 closed。 */
	_circuitRecordSuccess() {
		this._riskFailures = 0;
		this._circuitUntil = 0;
		this._circuitHalfOpen = false;
		this._circuitState = 'closed';
	}

	/** 显式三态熔断器：记录风控/限流或半开探测失败。 */
	_circuitRecordFailure(kind, isHalfOpenProbe) {
		if (isHalfOpenProbe) {
			// 半开探测未成功：立刻重新合闸为 open，避免放开并发再次触发风控
			this._circuitUntil = Date.now() + this.circuitOpenMs;
			this._circuitHalfOpen = true;
			this._circuitState = 'open';
			this.log('warn', `[fish-soul] 抖音 HTTP 熔断半开探测失败（${kind}），继续熔断 ${Math.round(this.circuitOpenMs / 1000)} 秒`);
		} else if (kind === 'risk_empty' || kind === 'rate_limit') {
			this._riskFailures += 1;
			if (this._riskFailures >= CIRCUIT_OPEN_AFTER) {
				this._circuitUntil = Date.now() + this.circuitOpenMs;
				this._circuitHalfOpen = true;
				this._circuitState = 'open';
				this.log('warn', `[fish-soul] 抖音 HTTP 连续 ${this._riskFailures} 次风控/限流（${kind}），熔断 ${Math.round(this.circuitOpenMs / 1000)} 秒`);
			}
		}
	}

	async request({ path, params = [], body = '', aBogus = false, aBogusScope = 'full', post = false, referer = `${DOUYIN_WEB_ORIGIN}/`, timeoutMs = 20_000, _retried = false }) {
		let isHalfOpenProbe = false;
		if (!_retried) {
			const gate = this._circuitAcquire();
			if (!gate.allowed) {
				return { status: 0, ok: false, json: null, text: '', circuitOpen: true, error: gate.error };
			}
			isHalfOpenProbe = gate.isHalfOpenProbe;
		}
		try {
			if (!(await this.ensureCookies())) {
				if (isHalfOpenProbe) this._circuitRecordFailure('no_cookies', true);
				return { status: 0, ok: false, json: null, text: '', error: this.lastError || '没有抖音登录态' };
			}
			const out = await this._sendOnce({ path, params, body, aBogus, aBogusScope, post, referer, timeoutMs });
			const kind = classifyHttpResponse(out);
			if (kind === 'ok') {
				this._circuitRecordSuccess();
				return out;
			}
			// 读操作遇到登录过期或风控空包：single-flight 刷新一次 Cookie 后透明重试一次（写操作不自动重试，防重复点赞/收藏）
			if (!post && !_retried && (kind === 'auth_expired' || kind === 'risk_empty')) {
				const refreshed = await this.refreshCookies();
				if (refreshed) {
					const retryOut = await this.request({ path, params, body, aBogus, aBogusScope, post, referer, timeoutMs, _retried: true });
					if (isHalfOpenProbe) {
						const retryKind = classifyHttpResponse(retryOut);
						if (retryKind !== 'ok') this._circuitRecordFailure(retryKind, true);
					}
					return retryOut;
				}
			}
			this._circuitRecordFailure(kind, isHalfOpenProbe);
			return out;
		} finally {
			if (isHalfOpenProbe) this._halfOpenProbeInFlight = false;
		}
	}

	/**
	 * IM 用户资料：按 sec_uid 批量取昵称（2026-12-09 #342）。
	 *
	 * 抖音群消息的 protobuf 只有发送者数字 uid 和 sec_uid，**没有昵称**；
	 * 这个接口（实测只认 Cookie，不需要 msToken / a_bogus）能把 sec_uid 换成昵称。
	 * 一次最多 20 个，返回 \`{ data: [{ uid, nickname, ... }] }\`。
	 *
	 * @param {string[]} secUids
	 * @returns {Promise<{ ok: boolean, data: Array<object> }>}
	 */
	async imUserInfo(secUids) {
		const ids = [...new Set((Array.isArray(secUids) ? secUids : []).map((x) => String(x ?? '').trim()).filter(Boolean))];
		if (ids.length === 0) return { ok: false, data: [] };
		if (!(await this.ensureCookies())) return { ok: false, data: [] };
		const ua = this.fingerprint?.userAgent || CHROME_UA;
		try {
			const res = await this.fetch(DOUYIN_WEB_ORIGIN + '/aweme/v1/web/im/user/info/', {
				method: 'POST',
				headers: {
					'User-Agent': ua,
					'Content-Type': 'application/x-www-form-urlencoded',
					Cookie: this.cookieHeader(),
					Referer: DOUYIN_WEB_ORIGIN + '/',
				},
				body: 'sec_user_ids=' + encodeURIComponent(JSON.stringify(ids)),
				signal: AbortSignal.timeout(10_000),
			});
			if (!res.ok) return { ok: false, data: [] };
			const json = await res.json().catch(() => null); /* 非 JSON（风控空包）按无数据处理 */
			const data = Array.isArray(json?.data) ? json.data : [];
			return { ok: data.length > 0, data };
		} catch (error) {
			this.lastError = error instanceof Error ? error.message : String(error);
			return { ok: false, data: [] };
		}
	}

	/** 首页推荐流。实测每次请求都是全新的一批（0 条重复），所以要更多就多请求几次。 */
	async feed(count = 12) {
		const r = await this.request({ path: '/aweme/v1/web/tab/feed/', params: [['count', String(count)], ['refresh_index', '1'], ['video_type_select', '1'], ['aweme_type', '0'], ['disable_group_auto_play', '1'], ['is_home_taken_down', 'false'], ['need_time_list', '0']] });
		const list = r.json?.aweme_list ?? r.json?.data?.aweme_list ?? [];
		return { ok: r.ok && Array.isArray(list) && list.length > 0, list, raw: r, circuitOpen: r.circuitOpen === true, error: r.error ?? null };
	}

	/** 单个视频详情（要 a_bogus 的端点用 aBogus: true）。 */
	async detail(awemeId) {
		const r = await this.request({ path: '/aweme/v1/web/aweme/detail/', params: [['aweme_id', String(awemeId)]] });
		const d = r.json?.aweme_detail ?? r.json?.data?.aweme_detail ?? null;
		return { ok: r.ok && d !== null, detail: d, raw: r, circuitOpen: r.circuitOpen === true, error: r.error ?? null };
	}

	/** 评论列表（**要 a_bogus**，否则返回 0 字节）。 */
	async comments(awemeId, { cursor = '0', count = 20 } = {}) {
		const r = await this.request({
			path: '/aweme/v1/web/comment/list/',
			params: [['aweme_id', String(awemeId)], ['cursor', String(cursor)], ['count', String(count)], ['item_type', '0'], ['insert_ids', '']],
			aBogus: true,
		});
		const list = r.json?.comments ?? r.json?.data?.comments ?? [];
		return { ok: r.ok && Array.isArray(list) && list.length > 0, list, raw: r, circuitOpen: r.circuitOpen === true, error: r.error ?? null };
	}

	/**
	 * 点赞（写操作）。
	 *
	 * ⚠️ 两处和读接口不一样：
	 *  - **a_bogus 的 preimage 只含业务参数**（含公共参数会被拒：403 Sign Invalid）；
	 *  - 必须 POST，body 是业务参数的表单。
	 *
	 * 抖音对写接口一律要求有效登录态：登录态没了会回 `status_code: 8`（文案是「用户未登录」）。
	 * 那不是签名错 —— 签名错是 403。
	 *
	 * @param {string} awemeId
	 * @param {{diggType?: 1|0}} opts diggType=1 点赞、=0 取消
	 */
	async digg(awemeId, { diggType = 1 } = {}) {
		const pairs = [['aweme_id', String(awemeId)], ['digg_type', String(diggType)]];
		const body = new URLSearchParams(pairs).toString();
		const r = await this.request({
			path: '/aweme/v1/web/commit/item/digg/',
			params: pairs,
			body,
			aBogus: true,
			aBogusScope: 'business',
			post: true,
			referer: `${DOUYIN_WEB_ORIGIN}/video/${awemeId}`,
		});
		const code = r.json?.status_code;
		return {
			ok: r.ok && code === 0,
			statusCode: code ?? null,
			statusMsg: String(r.json?.status_msg ?? r.error ?? ''),
			raw: r,
		};
	}

	/**
	 * 收藏 / 取消收藏（纯 HTTP 版）。
	 *
	 * ⚠️ 端点是 aweme/collect（完整路径见下面的 path），不是 commit/collect —— 后者
	 * 会回「404 Unsupported path(Janus)」，2026-11-08 实测。而且必须带完整公共参数。
	 *
	 * 纯 Node 这条路要 msToken（页面里发不需要，secSDK 自己补），所以它排在
	 * 页面桥之后当兜底 —— 见 douyin-browse 的 httpWatch。
	 */
	async collect(awemeId, { collect = true } = {}) {
		const pairs = [['aweme_id', String(awemeId)], ['action', collect ? '1' : '0']];
		const body = new URLSearchParams(pairs).toString();
		const r = await this.request({
			path: '/aweme/v1/web/aweme/collect/',
			params: pairs,
			body,
			aBogus: true,
			aBogusScope: 'business',
			post: true,
			referer: `${DOUYIN_WEB_ORIGIN}/video/${awemeId}`,
		});
		const code = r.json?.status_code;
		return {
			ok: r.ok && code === 0,
			statusCode: code ?? null,
			statusMsg: String(r.json?.status_msg ?? r.error ?? ''),
			raw: r,
		};
	}
}
