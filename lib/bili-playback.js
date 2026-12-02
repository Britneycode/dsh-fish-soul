/**
 * bili-playback.js —— 用真播放在 B 站留观看痕迹。
 *
 * 为什么要有它：`browse.js` 的 `gather()` 只读接口（view/字幕/热评/弹幕），
 * 账号那边一条记录都不会有，首页推荐永远是白板。想看「她真的看过」，
 * 就得让视频在浏览器里放起来——B 站按 heartbeat 记播放进度，历史里就能看到。
 *
 * 三件事：
 *  1. **起浏览器**：用专用 profile 起一个 Edge/Chrome（`--remote-debugging-port=0`，端口由它自己挑），
 *     进程 detached，插件重启也不影响它继续活着；下次按 profile 里记的端点复用（须自证归属）。
 *  2. **注 cookie**：Cookie 从 `BiliClient.cookieHeader()` 拿（和接口用的是同一份登录态），
 *     逐个 `Network.setCookie` 写到 `.bilibili.com`。
 *  3. **播**：navigate 到视频页 → 等 `<video>` 出现 → 静音、按倍速播 → 播够目标秒数关标签。
 *
 * 目标秒数 = 视频时长 ÷ 倍速（默认 2 倍速，也就是「真看完」）。
 * 中途叫停：`handle.abort()` 立刻关标签——模型判了「划走」（最不喜欢那档）时用，
 * 让平台看到的是「看到一半就退出去」，而不是「看完还不喜欢」。
 *
 * 失败一律只 log，不抛：留痕是加分项，不能因为它把整轮 watch() 拖死。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { detectBrowsers, pickBrowser } from './browsers.js';
import { dshHome, fishSoulDir } from './db.js';

const CDP_READY_TIMEOUT_MS = 15_000;
const VIDEO_READY_TIMEOUT_MS = 25_000;
const POLL_MS = 1000;
const DEVTOOLS_PORT_FILE = 'DevToolsActivePort';

/** 极简 CDP 客户端：连浏览器的 webSocketDebuggerUrl，按 sessionId 收发。 */
export class Cdp {
	constructor(ws) {
		this.ws = ws;
		this.nextId = 1;
		this.pending = new Map();
		this.closed = false;
		ws.addEventListener('message', (ev) => {
			let msg = null;
			try { msg = JSON.parse(String(ev.data)); } catch { return; }
			if (!msg?.id || !this.pending.has(msg.id)) return;
			const { resolve, reject, timer } = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			clearTimeout(timer);
			if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
			else resolve(msg.result ?? {});
		});
		const disconnect = () => {
			if (this.closed) return;
			this.closed = true;
			this.rejectAll(new Error('CDP 连接已关闭'));
		};
		ws.addEventListener('close', disconnect);
		ws.addEventListener('error', disconnect);
	}

	rejectAll(error) {
		for (const { reject, timer } of this.pending.values()) {
			clearTimeout(timer);
			reject(error);
		}
		this.pending.clear();
	}

	send(method, params = {}, sessionId, { timeoutMs = 15_000 } = {}) {
		if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
		const id = this.nextId++;
		const msg = { id, method, params };
		if (sessionId) msg.sessionId = sessionId;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP ${method} 超过 ${timeoutMs}ms 未响应`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			try { this.ws.send(JSON.stringify(msg)); } catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error);
			}
		});
	}

	close() {
		this.closed = true;
		this.rejectAll(new Error('CDP 连接已关闭'));
		try { this.ws.close(); } catch { /* 已经关了 */ }
	}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 起浏览器用的命令行参数。
 *
 * 窗口丢到屏幕外（和抖音那个浏览器一样）：这是「后台放片子留痕迹」用的，
 * 不该在主人屏幕上弹出来。以前只给了 --window-size，于是它每次都开到屏幕正中 ——
 * 全量测试跑到 B站那一节就会弹一个没登录的 Edge 窗（profile 是临时目录，永远是空账号）。
 * 用 --window-position 而不是 --headless：B站按 heartbeat 记进度，headless 容易被判不真。
 */
export function playbackBrowserArgs(port, dir) {
	return [
		`--remote-debugging-port=${port}`,
		`--user-data-dir=${dir}`,
		'--window-position=-20000,0',
		'--no-first-run',
		'--no-default-browser-check',
		'--disable-sync',
		'--mute-audio',
		'--autoplay-policy=no-user-gesture-required',
		'--disable-backgrounding-occluded-windows',
		'--disable-renderer-backgrounding',
		// 窗口在屏幕外 ⇒ Windows 判 OCCLUDED（不是 hidden）。前两条把它翻回 VISIBLE，
		// 第三条保住页面里的定时器 —— B站靠页面定时器打 heartbeat，被节流就白播。
		// 三件套和抖音那个浏览器一致（douyin-bridge/browser.mjs、douyin-panel.mjs）。
		'--disable-background-timer-throttling',
		'--window-size=800,600',
		'about:blank'
	];
}

/** "a=1; b=2" → [["a","1"],["b","2"]]（cookie 值里可能有 '='，只切第一个）。 */
function cookiePairs(header) {
	const out = [];
	for (const part of String(header ?? '').split(';')) {
		const i = part.indexOf('=');
		if (i <= 0) continue;
		const name = part.slice(0, i).trim();
		const value = part.slice(i + 1).trim();
		if (name !== '' && value !== '') out.push([name, value]);
	}
	return out;
}

/**
 * 读本插件 profile 里浏览器自己写的调试端点（只有 `--remote-debugging-port=0` 才会写）。
 * 文件两行：端口、`/devtools/browser/<uuid>`。读不到 ⇒ {port:0, path:''}（没起过，不是错误）。
 */
export function readDevToolsRecord(dir) {
	try {
		const [portLine = '', pathLine = ''] = readFileSync(join(dir, DEVTOOLS_PORT_FILE), 'utf8').split(/\r?\n/);
		const port = Number(portLine.trim());
		const path = pathLine.trim();
		if (!Number.isInteger(port) || port <= 0 || port >= 65536 || !path.startsWith('/')) return { port: 0, path: '' };
		return { port, path };
	} catch {
		return { port: 0, path: '' };
	}
}

/**
 * 自证归属（#258）：端口答上来的端点，正好是 profile 里记录的那一个（同端口 + 同 ws 路径）。
 * 同机别的浏览器就算占着这个端口，它的 uuid 也不会等于我们记录里的。
 *
 * ⚠️ 本来想用 Browser.getBrowserCommandLine 直接比 --user-data-dir，真机实测它会回
 *   「Command line not returned because --enable-automation not set」——为它加
 *   --enable-automation 会把 navigator.webdriver 打开，反而更容易被 B站判成机器播放。
 */
export function recordMatchesEndpoint(record, info) {
	if (!record || record.port <= 0 || !record.path) return false;
	try {
		const url = new URL(String(info?.webSocketDebuggerUrl ?? ''));
		return Number(url.port) === record.port && url.pathname === record.path;
	} catch {
		return false;
	}
}

export class BiliPlayback {
	constructor({ getConfig, client, log = () => {}, homedirOverride = '', spawnImpl = spawn }) {
		this.getConfig = getConfig;
		this.client = client;
		this.log = log;
		// 起进程这一步可替换，测试才能验「ensureBrowser 真的用了 playbackBrowserArgs」
		// 而不只是验那个函数返回了什么（本项目栽过好几次「函数对、没接线」）。
		this.spawn = spawnImpl;
		this.homeOverride = homedirOverride;
		this.home = homedirOverride !== '' ? homedirOverride : dshHome();
		this.browserPath = '';
		this.launching = null;
		// 同时在播的条数：每条占自己的标签，归零才关浏览器（一轮三条可以并行）
		this.active = 0;
		// 等 CDP 就绪的上限；测试把它调小，免得为一条失败路径真等 15 秒
		this.cdpReadyTimeoutMs = CDP_READY_TIMEOUT_MS;
	}

	/**
	 * 配置形状契约：**收的是已切片的 `bili` 配置**（和宿主 `BiliBrowser` 一样）。
	 *
	 * `{ browse: { playback: {...} } }` —— 不是全量 `{ bili: { browse: ... } }`。
	 * 生产入口 `lib/index.js` 给 `BiliBrowser` 和本类的是同一个 `biliCfg`，
	 * 所以两者必须同形；`BiliBrowser.cfg()` 读 `.browse`，这里也必须读 `.browse`。
	 *
	 * ⚠️ 别再写成「两种形状都吃」（`(root.bili ?? root).browse`）：
	 *    那样会把「传错层级」这件事藏起来 —— 而传错的后果是**静默回退默认值**
	 *    （#258 的 P0：`rate` / `maxMinutes` / `port` 全变默认且不报错）。
	 *    现在形状错了就由 `test/config-shape-contract.mjs` 当场红。
	 */
	cfg() {
		const sliced = this.getConfig?.() ?? {};
		const browse = sliced.browse ?? {};
		return browse.playback ?? {};
	}

	userDataDir() {
		const configured = String(this.cfg().userDataDir ?? '').trim();
		if (configured !== '') return configured;
		// `this.home` 是测试注入的假 DSH_HOME；没注入时跟着数据目录走（可能被改到别的盘）
		if (this.homeOverride !== '') return join(this.home, 'fish-soul', 'bili-playback');
		return join(fishSoulDir(), 'bili-playback');
	}

	/** 找浏览器（配置指定的优先，否则按 detectBrowsers 的顺序挑第一个）。 */
	async resolveBrowser() {
		if (this.browserPath !== '') return this.browserPath;
		const cfg = this.cfg();
		const list = await detectBrowsers();
		const picked = pickBrowser(list, { kind: cfg.browserKind ?? '', customPath: cfg.customPath ?? '' });
		const path = picked?.path ?? picked?.exePath ?? picked?.file ?? '';
		if (path === '') throw new Error('没找到可用的 Chromium 系浏览器');
		this.browserPath = path;
		return path;
	}

	async cdpVersion(port) {
		const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
		if (!res.ok) throw new Error(`CDP ${res.status}`);
		return res.json();
	}

	/** 连上 CDP 端点，返回带断连清理与超时的客户端。 */
	async openCdp(wsUrl) {
		const ws = new WebSocket(wsUrl);
		await new Promise((resolve, reject) => {
			ws.addEventListener('open', resolve, { once: true });
			ws.addEventListener('error', () => {
				try { ws.close(); } catch { /* 已经关了 */ }
				reject(new Error('CDP 连接失败'));
			}, { once: true });
		});
		return new Cdp(ws);
	}

	/**
	 * 找到（必要时起一个）浏览器；返回 webSocketDebuggerUrl。
	 *
	 * 🔴 端口上有 CDP 应答 ≠ 那是我们的浏览器（#258）。同机任何程序都可能占着某个调试端口，
	 *   直接复用就是把 B站 cookie 注进一个不相干的 profile，还在人家窗口里放片子。
	 *   ⇒ 一律 `--remote-debugging-port=0` 让浏览器自己挑，端点由它写进 profile 里的
	 *     DevToolsActivePort；只有「端口 + ws 路径（uuid）都对得上这份记录」才复用。
	 *   ⇒ 配置里也因此不再接受固定端口：固定端口既没法自证归属，还得跟别人抢。
	 *
	 * ⚠️ 单实例假设：同一个 userDataDir 只能有一个浏览器（Chrome 自己会锁 profile）。
	 *   多个进程共用同一 profile 时，后收尾的那个会关掉前一个正在用的浏览器。
	 */
	async ensureBrowser() {
		// 有人正在起浏览器就直接等它：探端口前先看这一眼，免得第二个调用方在
		// 「记录还没写出来」的窗口里另起一个（同 profile 会被 Chrome 锁住、白失败一次）。
		if (this.launching !== null) return this.launching;
		const dir = this.userDataDir();
		const record = readDevToolsRecord(dir);
		if (record.port > 0) {
			try {
				const info = await this.cdpVersion(record.port);
				if (recordMatchesEndpoint(record, info)) return info.webSocketDebuggerUrl;
				this.log('warn', `[fish-soul] ${record.port} 端口上的实例对不上本插件 profile 的记录（不是本插件起的），不复用`);
			} catch { /* 那个端口上没东西，往下起自己的 */ }
		}
		if (this.launching !== null) return this.launching;
		this.launching = (async () => {
			const exe = await this.resolveBrowser();
			mkdirSync(dir, { recursive: true });
			// 旧的端点记录会骗到下面的轮询 ⇒ 起之前先清掉
			rmSync(join(dir, DEVTOOLS_PORT_FILE), { force: true });
			const child = this.spawn(exe, playbackBrowserArgs(0, dir), { detached: true, stdio: 'ignore', windowsHide: true });
			child.unref();
			// 子进程的 exit 只是**线索**，不能当判决：Edge 158 把「拉起真正的浏览器」交给常驻
			// watchdog，我们 spawn 的那个启动器 ~110ms 就以 code=0 退出，而真端口要 ~800ms 才应答
			// （抖音那条路 2026-11-22 已为同一件事踩过一次，见 test/browser-launch-early-exit.mjs）。
			// ⇒ 先探端口，能自证就用；只有**等到超时**才把 exit 当根因报出来。
			let exited = null;
			child.once?.('exit', (code, signal) => { exited = { code, signal }; });
			this.log('info', `[fish-soul] 起了播放用浏览器：${exe}（端口 自动）`);
			const deadline = Date.now() + this.cdpReadyTimeoutMs;
			while (Date.now() < deadline) {
				await sleep(500);
				const now = readDevToolsRecord(dir);
				if (now.port <= 0) continue;
				try {
					const info = await this.cdpVersion(now.port);
					// 我们那个可能已经死了、端口被抢走 ⇒ 这里同样按记录比一次
					if (recordMatchesEndpoint(now, info)) return info.webSocketDebuggerUrl;
				} catch { /* 还没起来 */ }
			}
			if (exited !== null) {
				throw new Error(`播放用浏览器启动后立刻退出（code ${exited.code ?? exited.signal}），${this.cdpReadyTimeoutMs / 1000}s 内也没等到 CDP 端口 —— 多半是 profile 正被另一个浏览器占用：${dir}。旧版本（≤0.19.23）固定用 CDP 端口 9222，那时候留下的浏览器如果还在跑，先把它关掉。`);
			}
			throw new Error(`浏览器 ${this.cdpReadyTimeoutMs / 1000}s 内没开 CDP 端口`);
		})();
		try {
			return await this.launching;
		} finally {
			this.launching = null;
		}
	}

	/**
	 * 收尾：把剩下的页面都关掉，然后让浏览器自己退出——
	 * 不然它会一直挂着一张 about:blank 的空白页在任务栏上。
	 */
	async shutdown(cdp) {
		if (!cdp) return;
		try {
			const { targetInfos } = await cdp.send('Target.getTargets');
			for (const t of (targetInfos ?? []).filter((x) => x.type === 'page')) {
				try { await cdp.send('Target.closeTarget', { targetId: t.targetId }); } catch { /* 已经没了 */ }
			}
			await cdp.send('Browser.close');
		} catch { /* 浏览器可能已经自己退了 */ }
	}

	/**
	 * 开始播一条。立刻返回 handle，播放本身在后台跑。
	 * @param {string} bvid
	 * @param {{duration?: number, rate?: number}} [opts] duration 是视频总秒数（接口给的）
	 * @returns {{bvid:string, seconds:number, rate:number, abort:Function, done:Promise<object>}}
	 */
	start(bvid, { duration = 0, rate } = {}) {
		const cfg = this.cfg();
		const speed = Number(rate ?? cfg.rate ?? 2) > 0 ? Number(rate ?? cfg.rate ?? 2) : 2;
		const maxSeconds = Math.max(10, Number(cfg.maxMinutes ?? 60) * 60);
		const fromDuration = Number(duration) > 0 ? Number(duration) / speed : Number(cfg.seconds ?? 30);
		const seconds = Math.round(Math.min(maxSeconds, Math.max(10, fromDuration || 30)));
		const state = { aborted: false, targetId: '', sessionId: '', cdp: null, played: 0, closed: false };

		const closeTarget = async () => {
			if (state.closed || state.targetId === '') return;
			state.closed = true;
			try { await state.cdp?.send('Target.closeTarget', { targetId: state.targetId }); } catch { /* 已经没了 */ }
		};

		// 收尾：自己那条标签已经关了。active 归零才关整个浏览器
		// （归零时 shutdown 会把剩下的页面——包括启动时那张 about:blank——一起关掉再退）。
		const release = async (cdp) => {
			this.active = Math.max(0, this.active - 1);
			if (this.active > 0) return;
			await this.shutdown(cdp);
		};

		const done = (async () => {
			this.active += 1;
			try {
				const wsUrl = await this.ensureBrowser();
				const cdp = await this.openCdp(wsUrl);
				state.cdp = cdp;
				// 每条播放开自己的标签：以前是抢同一张 about:blank，两条并行时
				// 谁先收尾谁把它关掉，另一条的 session 就报 -32001。
				const attach = async (id) => cdp.send('Target.attachToTarget', { targetId: id, flatten: true });
				let targetId = (await cdp.send('Target.createTarget', { url: 'about:blank' })).targetId;
				state.targetId = targetId;
				let sessionId;
				try {
					({ sessionId } = await attach(targetId));
				} catch (error) {
					// 标签刚好被别人收掉时重建一次
					if (!String(error instanceof Error ? error.message : error).includes('-32001')) throw error;
					targetId = (await cdp.send('Target.createTarget', { url: 'about:blank' })).targetId;
					state.targetId = targetId;
					({ sessionId } = await attach(targetId));
				}
				state.sessionId = sessionId;
				await cdp.send('Page.enable', {}, sessionId);
				await cdp.send('Runtime.enable', {}, sessionId);
				await cdp.send('Network.enable', {}, sessionId);
				for (const [name, value] of cookiePairs(this.client?.cookieHeader?.() ?? '')) {
					try {
						await cdp.send('Network.setCookie', {
							name, value, domain: '.bilibili.com', path: '/', secure: true, sameSite: 'None'
						}, sessionId);
					} catch { /* 单个 cookie 失败不致命 */ }
				}
				if (state.aborted) return { ok: false, aborted: true, bvid };
				await cdp.send('Page.navigate', { url: `https://www.bilibili.com/video/${bvid}` }, sessionId);

				const evalJs = async (expression) => {
					const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
					return r?.result?.value;
				};
				const readyDeadline = Date.now() + VIDEO_READY_TIMEOUT_MS;
				let started = false;
				while (Date.now() < readyDeadline && !started && !state.aborted) {
					await sleep(700);
					started = Boolean(await evalJs(`(() => {
						const v = document.querySelector('video');
						if (!v) return false;
						v.muted = true;
						v.playbackRate = ${speed};
						if (v.paused) { const p = v.play(); if (p && p.catch) p.catch((e) => { window.__playErr = String(e); }); }
						return !v.paused || v.currentTime > 0;
					})()`));
				}
				if (!started) return { ok: false, error: '播放器没起来', bvid };

				const deadline = Date.now() + seconds * 1000 + 5000;
				// 注意单位：currentTime 是「片子里的秒」，走完一条片子要 duration 秒的片子时间，
				// 墙上时间才是 duration ÷ 倍速。别拿墙上的秒数去比 currentTime，2 倍速下会只看一半。
				const mediaTarget = Number(duration) > 0 ? Number(duration) : seconds * speed;
				let last = 0;
				while (Date.now() < deadline) {
					await sleep(POLL_MS);
					if (state.aborted) break;
					const info = await evalJs(`(() => {
						const v = document.querySelector('video');
						return v ? { t: v.currentTime, p: v.paused, d: v.duration, err: window.__playErr || null } : { gone: true };
					})()`);
					if (!info || info.gone) break;
					last = Number(info.t ?? last);
					if (Number(info.d) > 0 && last >= Number(info.d) - 0.5) break; // 放完了
					if (last >= mediaTarget - 0.5) break; // 目标长度到了
				}
				state.played = last;
				return { ok: true, bvid, seconds, rate: speed, played: Math.round(last), aborted: state.aborted };
			} catch (error) {
				this.log('warn', `[fish-soul] 播放留痕失败（${bvid}）：${String(error instanceof Error ? error.message : error)}`);
				return { ok: false, bvid, error: String(error instanceof Error ? error.message : error) };
			} finally {
				try { await closeTarget(); } catch { /* 标签可能已经被收掉 */ }
				try { await release(state.cdp); } catch { /* 浏览器已经没了 */ }
				state.cdp?.close();
			}
		})();

		return {
			bvid,
			seconds,
			rate: speed,
			abort: () => {
				state.aborted = true;
				// 立刻把标签关掉：让平台看到的是「中途退出」，不是「看完再暂停」
				void closeTarget();
			},
			done
		};
	}
}
