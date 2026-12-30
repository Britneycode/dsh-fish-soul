import { sleep } from '../time-util.js';
/**
 * bilibili.js —— B站网页接口客户端（扫码 / Cookie 登录、刷视频、私信收发）与私信轮询渠道。
 *
 * 接口与签名参照 bilibili-API-collect（WBI 签名、web_im 私信、svr_sync 消息记录）。
 *  - 登录凭据只存在 $DSH_HOME/fish-soul/bili-auth.json（0600），不进设置文件、不回传前端；
 *  - 私信没有推送：照网页端的节奏轮询 new_sessions（默认 20 秒），按每个会话的 msg_seqno 游标取新消息；
 *  - msg_key 等大整数在 JSON.parse 前转成字符串，避免精度丢失；
 *  - Cookie 自动续期（扫码登录带 refresh_token，或粘贴 Cookie 时一起给 ac_time_value）：
 *    每天查一次 cookie/info，要刷新时按网页端流程 correspond → cookie/refresh → confirm/refresh；
 *  - 发图：先传 B站图床（/x/dynamic/feed/draw/upload_bfs），再发 msg_type=2 的图片私信。
 */
import { constants as cryptoConstants, createHash, publicEncrypt, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fishSoulDir, getKv, setKv } from '../db.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MIXIN_TAB = [
	46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
	33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
	61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
	36, 20, 34, 44, 52
];
const COOKIE_KEYS = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'buvid3', 'buvid4', 'b_nut'];
const WBI_TTL_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * **非真人**来源（黑名单）：官方推送 / 通知、各类自动回复、系统提示、AI 回复、互关自动消息。
 * 依据 bilibili-API-collect「消息来源列表」（0-4、7 是客户端平台，5-19 是系统/自动）。
 *
 * 🔴 2026-11-12：原来是**白名单** `[0,1,2,3,4,7]`（iOS / Android / H5 / PC / Web / 未知），
 *    鸿蒙端 msg_source=22 不在名单里 → 私信被静默丢弃、完全不回。
 *    其他成熟实现（PiliPlus、bili-msg-helper、BiliBili_Private_Msg、bilibili-message-helper）
 *    **没有一个用来源白名单过滤私信**，最多用来源做展示级标注（自动回复徽标）。
 *    白名单漏了新客户端 = 真人消息被丢（不可发现、不可恢复）；
 *    黑名单漏了新系统来源 = 多回一条系统消息（事后能观察到再补名单）。代价明显不对称。
 *
 * 没列进这个黑名单的值（14/15/20/21/22…）一律按真人处理 —— 新客户端上线即兼容。
 * 22 的确切含义文档里没有（文档停更于 19，早于鸿蒙铺开），**这里不推断、不特判**。
 */
const NON_HUMAN_SOURCES = new Set([5, 6, 8, 9, 10, 11, 12, 13, 16, 17, 18, 19]);
const RELATION_TTL_MS = 10 * 60_000;
const MAX_RELATION_CACHE = 500;
const NAME_TTL_MS = 24 * 3600_000;
const SEND_GAP_MS = 1200;
const SPI_PATH = '/x/frontend/finger/spi';
const BUVID_RETRY_MS = 60_000;
/** 网页端 Cookie 刷新用的 RSA 公钥（bilibili-API-collect：cookie_refresh.md）。 */
const REFRESH_PUBKEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDLgd2OAkcGVtoE3ThUREbio0Eg
Uc/prcajMKXvkCKFCWhJYJcLkcM2DKKcSeFpD/j6Boy538YXnR6VhcuUJOhH2x71
nzPjfdTcqMz7djHum0qSZA0AyCBDABUqCrfNgCiJ00Ra7GmRj+YCK1NJEuewlb40
JNrRuoEUXpabUzGB8QIDAQAB
-----END PUBLIC KEY-----`;
const RENEW_CHECK_MS = 24 * 3600_000;
const RENEW_RETRY_MS = 3 * 3600_000;
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export const BILI_HOSTS = {
	api: 'https://api.bilibili.com',
	vc: 'https://api.vc.bilibili.com',
	passport: 'https://passport.bilibili.com',
	www: 'https://www.bilibili.com'
};

/** refresh_{毫秒时间戳} 用公钥做 RSA-OAEP（SHA-256）→ 小写十六进制，即 correspondPath。 */
export function correspondPath(ts = Date.now()) {
	const pem = process.env.FISH_SOUL_BILI_PUBKEY || REFRESH_PUBKEY; // 测试会用假公钥换掉它
	return publicEncrypt({ key: pem, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(`refresh_${ts}`)).toString('hex');
}

/** Set-Cookie 头 → {名字: 值}。 */
function cookiesOf(res) {
	const out = {};
	const lines = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
	for (const line of lines) {
		const [pair] = String(line).split(';');
		const eq = pair.indexOf('=');
		if (eq > 0) out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
	}
	return out;
}

export function mixinKey(imgKey, subKey) {
	const orig = `${imgKey}${subKey}`;
	return MIXIN_TAB.map((n) => orig[n]).join('').slice(0, 32);
}

/** WBI 签名：返回带 wts / w_rid 的查询串。 */
export function wbiSign(params, key, wts = Math.round(Date.now() / 1000)) {
	const all = { ...params, wts };
	const query = Object.keys(all).sort().map((k) =>
		`${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`).join('&');
	return `${query}&w_rid=${createHash('md5').update(query + key).digest('hex')}`;
}

/** 大整数（msg_key 等）先转字符串再解析。 */
/** 弹幕 [{t, text}] → 按时间均匀抽 n 条文字（同样的话只留一条）。 */
export function sampleDanmaku(items, n = 12) {
	const seen = new Set();
	const uniq = [...items].sort((a, b) => a.t - b.t).filter((d) => { const k = d.text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
	if (uniq.length <= n) return uniq.map((d) => d.text);
	const out = [];
	for (let i = 0; i < n; i++) out.push(uniq[Math.floor((i + 0.5) * uniq.length / n)].text);
	return out;
}

export function parseBiliJson(text) {
	return JSON.parse(String(text).replace(/("(?:msg_key|msg_seqno|talker_id|sender_uid|receiver_id|session_ts|ack_ts|top_ts)"\s*:\s*)(\d{16,})/g, '$1"$2"'));
}

const stemOf = (url) => String(url ?? '').slice(String(url).lastIndexOf('/') + 1, String(url).lastIndexOf('.'));

function errorOf(json, fallback) {
	return new Error(`${fallback}：${json?.code ?? '?'} ${json?.message ?? json?.msg ?? ''}`.trim());
}

/** 一条 B站私信 → 入站消息（与 QQ 的 normalizeMessageEvent 同形）。非真人消息返回 null。 */
export function normalizeBiliMessage(msg, { talkerId, nickname = '' } = {}) {
	if (!msg || String(msg.sender_uid) !== String(talkerId)) return null;
	if (Number(msg.msg_status ?? 0) !== 0) return null;
	// 未知来源（含鸿蒙 22）按真人处理；只有已知的非真人来源才拦。
	if (NON_HUMAN_SOURCES.has(Number(msg.msg_source))) return null;
	let content = {};
	try { content = typeof msg.content === 'string' ? JSON.parse(msg.content) : (msg.content ?? {}); } catch { content = { content: String(msg.content ?? '') }; }
	const type = Number(msg.msg_type);
	let text = '';
	const images = [];
	const links = [];
	if (type === 1) text = String(content.content ?? '').replace(/【/g, '〔').replace(/】/g, '〕');
	else if (type === 2) { images.push({ url: content.url }); text = '【图片】'; }
	else if (type === 6) {
		// 标成表情：收藏时优先存表情、面板上也能认出来。以前没有这个标记，
		// B站的表情在一堆图里认不出来，永远排不上「收藏表情」那条路。
		if (content.url) images.push({ url: content.url, sticker: true });
		text = '【表情】';
	}
	else if (type === 7) {
		const title = String(content.title || content.headline || '').slice(0, 60);
		text = `【分享${title ? `：${title}` : ''}】`;
		if (content.bvid) links.push(String(content.bvid));
		else if (content.url) links.push(String(content.url));
	} else return null;
	const mid = String(talkerId);
	return {
		channel: 'bili',
		chatType: 'private',
		channelId: `bili:${mid}`,
		targetId: mid,
		groupId: null,
		userId: mid,
		nickname,
		subType: '',
		messageId: String(msg.msg_seqno ?? ''),
		mentioned: true,
		replyId: null,
		text,
		images,
		links,
		timeMs: Number(msg.timestamp) > 0 ? Number(msg.timestamp) * 1000 : Date.now()
	};
}

export class BiliClient {
	/**
	 * @param {object} [opts]
	 * @param {(level: string, msg: string) => void} [opts.log]
	 * @param {typeof fetch} [opts.fetchImpl]
	 * @param {string} [opts.authPath]
	 */
	constructor({ log, fetchImpl, authPath } = {}) {
		this.log = log ?? (() => {});
		this.fetch = fetchImpl ?? ((...a) => fetch(...a));
		const mock = process.env.FISH_SOUL_BILI_MOCK;
		this.hosts = mock ? { api: mock, vc: mock, passport: mock, www: mock } : { ...BILI_HOSTS };
		this.authPath = authPath ?? join(fishSoulDir(), 'bili-auth.json');
		this.auth = this.loadAuth();
		this.wbi = { key: '', at: 0 };
		this.authInvalid = false;
		this.names = new Map();
		this.buvidFailedAt = 0;
		this.buvidPending = null;
		this.renew = { checkedAt: 0, renewedAt: 0, error: '', pending: null };
	}

	// ───────────── 凭据 ─────────────

	loadAuth() {
		try {
			if (existsSync(this.authPath)) {
				const a = JSON.parse(readFileSync(this.authPath, 'utf8'));
				return { cookies: a.cookies ?? {}, uid: String(a.uid ?? a.cookies?.DedeUserID ?? ''), uname: String(a.uname ?? ''), refreshToken: a.refreshToken ?? '', devId: a.devId ?? '', savedAt: a.savedAt ?? 0, renewedAt: Number(a.renewedAt) || 0 };
			}
		} catch { /* 损坏视为未登录 */ }
		return { cookies: {}, uid: '', uname: '', refreshToken: '', devId: '', savedAt: 0 };
	}

	saveAuth() {
		mkdirSync(dirname(this.authPath), { recursive: true });
		writeFileSync(this.authPath, JSON.stringify({ ...this.auth, savedAt: Date.now() }, null, 2), { mode: 0o600 });
		try { chmodSync(this.authPath, 0o600); } catch { /* Windows 无所谓 */ }
	}

	get loggedIn() {
		const c = this.auth.cookies;
		return Boolean(c.SESSDATA && c.bili_jct && (c.DedeUserID || this.auth.uid));
	}

	get uid() {
		return String(this.auth.uid || this.auth.cookies.DedeUserID || '');
	}

	get devId() {
		if (!this.auth.devId) {
			this.auth.devId = randomUUID().toUpperCase();
			if (this.loggedIn) this.saveAuth();
		}
		return this.auth.devId;
	}

	cookieHeader() {
		return Object.entries(this.auth.cookies).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${v}`).join('; ');
	}

	logout() {
		const devId = this.auth.devId;
		this.auth = { cookies: {}, uid: '', uname: '', refreshToken: '', devId, savedAt: 0 };
		this.authInvalid = false;
		this.buvidFailedAt = 0;
		try { rmSync(this.authPath, { force: true }); } catch { /* 已删 */ }
	}

	// ───────────── HTTP ─────────────

	async raw(url, { method = 'GET', body, referer = 'https://www.bilibili.com/', headers = {} } = {}) {
		const h = { 'User-Agent': UA, Referer: referer, Accept: 'application/json, text/plain, */*', ...headers };
		const cookie = this.cookieHeader();
		if (cookie !== '') h.Cookie = cookie;
		// FormData（传图）让 fetch 自己带 multipart 边界
		if (body !== undefined && !(body instanceof FormData) && !('Content-Type' in h)) h['Content-Type'] = 'application/x-www-form-urlencoded';
		return await this.fetch(url, { method, headers: h, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	}

	/**
	 * @param {'api'|'vc'|'passport'} host
	 * @param {string} path
	 * @param {{params?: object, form?: object, json?: object, wbi?: boolean, referer?: string, allowCodes?: number[]}} [opts]
	 */
	async call(host, path, { params, form, json: jsonBody, wbi = false, referer, allowCodes = [] } = {}) {
		// 没有 buvid3 的请求会被风控直接 412，先领一个设备标识（只放内存，登录时随凭据落盘）
		if (host !== 'passport' && path !== SPI_PATH && !this.auth.cookies.buvid3) await this.ensureBuvid();
		let query = '';
		if (params !== undefined) {
			query = wbi ? wbiSign(params, await this.wbiKey()) : new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
		} else if (wbi) {
			query = wbiSign({}, await this.wbiKey());
		}
		const url = `${this.hosts[host]}${path}${query ? `?${query}` : ''}`;
		const body = jsonBody !== undefined ? JSON.stringify(jsonBody)
			: form === undefined ? undefined : new URLSearchParams(Object.entries(form).map(([k, v]) => [k, String(v)])).toString();
		const ref = referer ?? (host === 'vc' ? 'https://message.bilibili.com/' : 'https://www.bilibili.com/');
		const res = await this.raw(url, {
			method: body === undefined ? 'GET' : 'POST',
			body,
			referer: ref,
			headers: {
				...(host === 'vc' ? { Origin: 'https://message.bilibili.com' } : referer && body !== undefined ? { Origin: new URL(referer).origin } : {}),
				...(jsonBody !== undefined ? { 'Content-Type': 'application/json' } : {})
			}
		});
		const text = await res.text();
		let json;
		try { json = parseBiliJson(text); } catch {
			throw new Error(`B站接口 ${path}：HTTP ${res.status}${res.status === 412 ? '（触发了风控，过会儿再试）' : '（返回的不是 JSON）'}`);
		}
		if (json?.code === -101 && this.loggedIn) {
			this.authInvalid = true;
			this.log('warn', '[fish-soul] B站登录已失效，需要重新扫码');
		}
		if (json?.code !== 0 && !allowCodes.includes(json?.code)) throw errorOf(json, `B站接口 ${path}`);
		return json;
	}

	async ensureBuvid() {
		if (this.auth.cookies.buvid3 || Date.now() - this.buvidFailedAt < BUVID_RETRY_MS) return;
		// 并发的几个请求共用同一次领取
		this.buvidPending ??= (async () => {
			try {
				const json = await this.call('api', SPI_PATH);
				if (!json.data?.b_3) throw new Error('没给 b_3');
				this.auth.cookies.buvid3 = String(json.data.b_3);
				this.auth.cookies.buvid4 = encodeURIComponent(String(json.data.b_4 ?? ''));
			} catch (error) {
				this.buvidFailedAt = Date.now();
				this.log('warn', `[fish-soul] 取 buvid 失败（不影响登录）：${String(error instanceof Error ? error.message : error)}`);
			} finally {
				this.buvidPending = null;
			}
		})();
		await this.buvidPending;
	}

	/** nav：登录态 + WBI 密钥。未登录时 code=-101 但 wbi_img 照给。 */
	async nav() {
		const json = await this.call('api', '/x/web-interface/nav', { allowCodes: [-101] });
		const img = json.data?.wbi_img;
		if (img?.img_url && img?.sub_url) this.wbi = { key: mixinKey(stemOf(img.img_url), stemOf(img.sub_url)), at: Date.now() };
		return json.data ?? {};
	}

	async wbiKey() {
		if (this.wbi.key !== '' && Date.now() - this.wbi.at < WBI_TTL_MS) return this.wbi.key;
		await this.nav();
		if (this.wbi.key === '') throw new Error('拿不到 B站 WBI 签名密钥');
		return this.wbi.key;
	}

	// ───────────── 登录 ─────────────

	async qrStart() {
		const json = await this.call('passport', '/x/passport-login/web/qrcode/generate');
		return { url: String(json.data?.url ?? ''), key: String(json.data?.qrcode_key ?? '') };
	}

	/** @returns {Promise<{status: 'waiting'|'scanned'|'expired'|'ok', uname?: string, uid?: string}>} */
	async qrPoll(key) {
		const url = `${this.hosts.passport}/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`;
		const res = await this.raw(url, { referer: 'https://passport.bilibili.com/login' });
		const json = parseBiliJson(await res.text());
		const code = Number(json.data?.code ?? json.code);
		if (code === 86101) return { status: 'waiting' };
		if (code === 86090) return { status: 'scanned' };
		if (code === 86038) return { status: 'expired' };
		if (code !== 0) throw errorOf(json.data ?? json, '扫码登录');
		const cookies = cookiesOf(res);
		try {
			const q = new URL(String(json.data?.url ?? '')).searchParams;
			for (const k of ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5']) {
				if (!cookies[k] && q.get(k)) cookies[k] = encodeURIComponent(q.get(k));
			}
		} catch { /* url 不完整就只靠 Set-Cookie */ }
		if (!cookies.SESSDATA || !cookies.bili_jct) throw new Error('扫码成功了，但没拿到登录 Cookie');
		await this.adoptCookies(cookies, String(json.data?.refresh_token ?? ''));
		return { status: 'ok', uname: this.auth.uname, uid: this.uid };
	}

	/**
	 * 手动粘贴 Cookie 登录（"SESSDATA=…; bili_jct=…; DedeUserID=…"）。
	 * acTimeValue 是网页 localStorage 里的 ac_time_value（即 refresh_token），给了才能自动续期；
	 * 也可以直接写在 Cookie 文本里（ac_time_value=…）。
	 */
	async loginWithCookie(text, acTimeValue = '') {
		const cookies = {};
		let token = String(acTimeValue ?? '').trim();
		for (const part of String(text ?? '').split(/;\s*/)) {
			const eq = part.indexOf('=');
			if (eq <= 0) continue;
			const k = part.slice(0, eq).trim();
			if (COOKIE_KEYS.includes(k)) cookies[k] = part.slice(eq + 1).trim();
			else if (k === 'ac_time_value' && token === '') token = part.slice(eq + 1).trim();
		}
		if (!cookies.SESSDATA || !cookies.bili_jct) throw new Error('至少要有 SESSDATA 和 bili_jct');
		if (token !== '' && !/^[0-9A-Za-z]{16,128}$/.test(token)) throw new Error('ac_time_value 的格式不对（应该是一串十六进制）');
		await this.adoptCookies(cookies, token);
		return { uname: this.auth.uname, uid: this.uid, canRenew: token !== '' };
	}

	get canRenew() {
		return this.loggedIn && /^[0-9A-Za-z]{16,128}$/.test(String(this.auth.refreshToken ?? ''));
	}

	renewStatus() {
		return { canRenew: this.canRenew, renewedAt: this.auth.renewedAt || this.renew.renewedAt, renewCheckedAt: this.renew.checkedAt, renewError: this.renew.error };
	}

	/**
	 * 需要的话刷新 Cookie。返回 'renewed' | 'fresh'（不用刷） | 'skipped'（没有 refresh_token / 未到时间）。
	 * 出错抛异常（renew.error 记下原因）。force：不查 cookie/info 直接刷。
	 */
	async maybeRenew({ force = false, due = false } = {}) {
		if (!this.canRenew) return 'skipped';
		if (!force && !due && Date.now() - this.renew.checkedAt < (this.renew.error ? RENEW_RETRY_MS : RENEW_CHECK_MS)) return 'skipped';
		this.renew.pending ??= (async () => {
			this.renew.checkedAt = Date.now();
			try {
				const result = await this.renewNow(force);
				this.renew.error = '';
				return result;
			} catch (error) {
				this.renew.error = String(error instanceof Error ? error.message : error);
				throw error;
			} finally {
				this.renew.pending = null;
			}
		})();
		return await this.renew.pending;
	}

	async renewNow(force) {
		const csrf = this.auth.cookies.bili_jct ?? '';
		let ts = Date.now();
		if (!force) {
			const info = await this.call('passport', '/x/passport-login/web/cookie/info', { params: { csrf }, allowCodes: [-101] });
			// -101：Cookie 已经彻底失效，照样拿 refresh_token 试一次
			if (info.code === 0 && info.data?.refresh !== true) return 'fresh';
			if (Number(info.data?.timestamp) > 0) ts = Number(info.data.timestamp);
		}
		const path = correspondPath(ts);
		const page = await this.raw(`${this.hosts.www}/correspond/1/${path}`, { headers: { Accept: 'text/html,*/*' } });
		const html = await page.text();
		const refreshCsrf = (html.match(/<div\s+id="1-name"\s*>([^<]+)<\/div>/) ?? [])[1]?.trim() ?? '';
		if (refreshCsrf === '') throw new Error(`拿不到 refresh_csrf（HTTP ${page.status}）`);
		const oldToken = this.auth.refreshToken;
		const res = await this.raw(`${this.hosts.passport}/x/passport-login/web/cookie/refresh`, {
			method: 'POST',
			body: new URLSearchParams({ csrf, refresh_csrf: refreshCsrf, source: 'main_web', refresh_token: oldToken }).toString(),
			referer: 'https://www.bilibili.com/'
		});
		const json = parseBiliJson(await res.text());
		if (json?.code !== 0) throw errorOf(json, '刷新 B站 Cookie');
		const fresh = cookiesOf(res);
		if (!fresh.SESSDATA || !fresh.bili_jct) throw new Error('刷新成功但没拿到新 Cookie');
		const newToken = String(json.data?.refresh_token ?? '');
		const cookies = { ...this.auth.cookies };
		for (const k of COOKIE_KEYS) if (fresh[k]) cookies[k] = fresh[k];
		this.auth = { ...this.auth, cookies, refreshToken: newToken || oldToken, renewedAt: Date.now() };
		this.authInvalid = false;
		this.saveAuth();
		// 确认更新：用新 Cookie + 旧 refresh_token 让旧 token 作废（失败不影响新 Cookie 使用）
		try {
			await this.call('passport', '/x/passport-login/web/confirm/refresh', { form: { csrf: cookies.bili_jct, refresh_token: oldToken } });
		} catch (error) {
			this.log('warn', `[fish-soul] B站 Cookie 已刷新，确认旧 token 作废失败：${String(error instanceof Error ? error.message : error)}`);
		}
		this.renew.renewedAt = Date.now();
		this.log('info', '[fish-soul] B站 Cookie 已自动续期');
		const nav = await this.nav().catch(() => null);
		if (nav && nav.isLogin === true && nav.uname) { this.auth.uname = String(nav.uname); this.saveAuth(); }
		return 'renewed';
	}

	async adoptCookies(cookies, refreshToken) {
		const prev = this.auth;
		const prevInvalid = this.authInvalid;
		this.auth = { cookies: {}, uid: '', uname: '', refreshToken, devId: prev.devId, savedAt: 0 };
		for (const k of COOKIE_KEYS) if (cookies[k]) this.auth.cookies[k] = cookies[k];
		// 同一台设备：沿用已经领到的 buvid
		for (const k of ['buvid3', 'buvid4']) if (!this.auth.cookies[k] && prev.cookies[k]) this.auth.cookies[k] = prev.cookies[k];
		// 新凭据试失败：原来的登录原样保留（包括"是否失效"标记，不能被这次失败的尝试带坏）
		const rollback = () => { this.auth = prev; this.authInvalid = prevInvalid; };
		let nav;
		try {
			await this.ensureBuvid();
			nav = await this.nav();
		} catch (error) {
			rollback();
			throw error;
		}
		if (nav.isLogin !== true) {
			rollback();
			throw new Error('B站说这个登录无效（Cookie 过期或不完整）');
		}
		this.auth.uid = String(nav.mid ?? this.auth.cookies.DedeUserID ?? '');
		this.auth.uname = String(nav.uname ?? '');
		this.authInvalid = false;
		this.saveAuth();
	}

	/** 启动 / 设置页查看时校验一下登录态（失败不抛）。 */
	async verify() {
		if (!this.loggedIn) return false;
		try {
			const nav = await this.nav();
			this.authInvalid = nav.isLogin !== true;
			if (nav.isLogin === true && nav.uname && nav.uname !== this.auth.uname) { this.auth.uname = String(nav.uname); this.saveAuth(); }
			return nav.isLogin === true;
		} catch {
			return !this.authInvalid;
		}
	}

	// ───────────── 刷视频 ─────────────

	async recommend(ps = 10) {
		const idx = 1 + Math.floor(Math.random() * 8);
		const json = await this.call('api', '/x/web-interface/wbi/index/top/feed/rcmd', {
			wbi: true, params: { ps, fresh_type: 4, fresh_idx: idx, fresh_idx_1h: idx, brush: idx, feed_version: 'V8', web_location: 1430650 }
		});
		return (json.data?.item ?? []).filter((i) => i.goto === 'av' && i.bvid).map((i) => ({
			bvid: String(i.bvid), aid: String(i.id ?? ''), cid: String(i.cid ?? ''), title: String(i.title ?? ''),
			owner: String(i.owner?.name ?? ''), source: 'recommend'
		}));
	}

	async followingVideos() {
		if (!this.loggedIn) return [];
		const json = await this.call('api', '/x/polymer/web-dynamic/v1/feed/all', {
			params: { type: 'video', page: 1, timezone_offset: -480, features: 'itemOpusStyle' }
		});
		const out = [];
		for (const it of json.data?.items ?? []) {
			const arc = it?.modules?.module_dynamic?.major?.archive;
			if (!arc?.bvid) continue;
			out.push({ bvid: String(arc.bvid), aid: String(arc.aid ?? ''), cid: '', title: String(arc.title ?? ''), owner: String(it.modules?.module_author?.name ?? ''), source: 'following' });
		}
		return out;
	}

	async popular(ps = 10) {
		const json = await this.call('api', '/x/web-interface/popular', { params: { ps, pn: 1 } });
		return (json.data?.list ?? []).filter((i) => i.bvid).map((i) => ({
			bvid: String(i.bvid), aid: String(i.aid ?? ''), cid: String(i.cid ?? ''), title: String(i.title ?? ''), owner: String(i.owner?.name ?? ''), source: 'popular'
		}));
	}

	/** 站内搜视频（只读）。搜索结果标题带 <em> 高亮，这里把标签去掉。 */
	async search(keyword, ps = 8) {
		const q = String(keyword ?? '').trim();
		if (q === '') return [];
		const json = await this.call('api', '/x/web-interface/wbi/search/type', {
			wbi: true, params: { search_type: 'video', keyword: q, page: 1, page_size: ps }
		});
		const strip = (s) => String(s ?? '')
			.replace(/<[^>]*>/g, '')
			.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
			.replace(/\s+/g, ' ').trim();
		return (json.data?.result ?? []).filter((i) => i.bvid).map((i) => ({
			bvid: String(i.bvid), aid: String(i.aid ?? ''), cid: '',
			title: strip(i.title), owner: String(i.author ?? ''), source: 'search'
		}));
	}

	async view(bvid) {
		const json = await this.call('api', '/x/web-interface/view', { params: { bvid } });
		const d = json.data ?? {};
		return {
			bvid: String(d.bvid ?? bvid), aid: String(d.aid ?? ''), cid: String(d.cid ?? d.pages?.[0]?.cid ?? ''),
			title: String(d.title ?? ''), desc: String(d.desc ?? ''), tname: String(d.tname ?? ''),
			owner: String(d.owner?.name ?? ''), duration: Number(d.duration ?? 0), views: Number(d.stat?.view ?? 0)
		};
	}

	/** 评论区给的 oid 是 aid，这里换回 bvid（@ 她时读视频要用）。 */
	async viewByAid(aid) {
		const json = await this.call('api', '/x/web-interface/view', { params: { aid } });
		const d = json.data ?? {};
		return {
			bvid: String(d.bvid ?? ''), aid: String(d.aid ?? aid), cid: String(d.cid ?? d.pages?.[0]?.cid ?? ''),
			title: String(d.title ?? ''), desc: String(d.desc ?? ''), tname: String(d.tname ?? '')
		};
	}

	async subtitleText(bvid, cid, maxChars = 1200) {
		if (!cid) return '';
		const json = await this.call('api', '/x/player/wbi/v2', { wbi: true, params: { bvid, cid } });
		const subs = json.data?.subtitle?.subtitles ?? [];
		const pick = subs.find((s) => /^(ai-)?zh/i.test(String(s.lan ?? ''))) ?? subs[0];
		if (!pick?.subtitle_url) return '';
		const url = String(pick.subtitle_url).startsWith('//') ? `https:${pick.subtitle_url}` : String(pick.subtitle_url);
		const res = await this.raw(url);
		const body = (await res.json())?.body ?? [];
		return body.map((b) => String(b.content ?? '')).join('，').slice(0, maxChars);
	}

	/**
	 * 视频评论列表（给"回一条别人的评论"用）：带 rpid / 作者 / 内容，按热度取前 n 条。
	 */
	async commentList(aid, n = 10) {
		if (!aid) return [];
		const json = await this.call('api', '/x/v2/reply/wbi/main', { wbi: true, params: { type: 1, oid: aid, mode: 3, ps: 20 } });
		return (json.data?.replies ?? [])
			.map((r) => ({
				rpid: String(r?.rpid ?? ''),
				mid: String(r?.mid ?? ''),
				name: String(r?.member?.uname ?? '').slice(0, 20),
				content: String(r?.content?.message ?? '').replace(/\s+/g, ' ').slice(0, 120),
				like: Number(r?.like ?? 0)
			}))
			.filter((x) => x.rpid && x.mid && x.content !== '')
			.slice(0, n);
	}

	async hotComments(aid, n = 3) {
		if (!aid) return [];
		const json = await this.call('api', '/x/v2/reply/wbi/main', { wbi: true, params: { type: 1, oid: aid, mode: 3, ps: 5 } });
		return (json.data?.replies ?? []).map((r) => String(r?.content?.message ?? '').replace(/\s+/g, ' ').slice(0, 80)).filter(Boolean).slice(0, n);
	}

	async like(aid) {
		await this.call('api', '/x/web-interface/archive/like', { form: { aid, like: 1, csrf: this.auth.cookies.bili_jct ?? '' } });
	}

	/** 自己的默认收藏夹 id（第一次查完记在内存里）。 */
	async defaultFavFolder() {
		if (!this.uid) throw new Error('B站没登录');
		if (this.favFolder?.uid === this.uid) return this.favFolder.id;
		const json = await this.call('api', '/x/v3/fav/folder/created/list-all', { params: { up_mid: this.uid, type: 2 } });
		const list = json.data?.list ?? [];
		// 默认收藏夹 attr 的二进制最低位是 0（官方没写死顺序，找不到就用第一个）
		const pick = list.find((f) => (Number(f?.attr) & 1) === 0) ?? list[0];
		if (!pick?.id) throw new Error('没找到收藏夹');
		this.favFolder = { uid: this.uid, id: String(pick.id) };
		return this.favFolder.id;
	}

	/** 收藏到默认收藏夹。 */
	async favorite(aid) {
		const folder = await this.defaultFavFolder();
		await this.call('api', '/x/v3/fav/resource/deal', {
			form: { rid: aid, type: 2, add_media_ids: folder, del_media_ids: '', csrf: this.auth.cookies.bili_jct ?? '' },
			referer: `https://www.bilibili.com/video/av${aid}`
		});
	}

	/**
	 * 弹幕抽样（按出现时间均匀取 n 条，去重、去太短的）。接口返回 deflate 压过的 XML，fetch 一般会自己解；
	 * 解不开 / 没弹幕就返回 []，不影响看视频。
	 */
	async danmaku(cid, n = 12) {
		if (!cid) return [];
		const res = await this.raw(`https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(cid)}`);
		if (!res.ok) return [];
		const xml = await res.text();
		const items = [];
		const re = /<d p="([\d.]+)[^"]*">([^<]*)<\/d>/g;
		let m;
		while ((m = re.exec(xml)) !== null && items.length < 3000) {
			const text = m[2].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
			if (text.length >= 2) items.push({ t: Number(m[1]) || 0, text: text.slice(0, 40) });
		}
		return sampleDanmaku(items, n);
	}

	// ───────────── 自己发动态 / 回评论（v0.10）─────────────

	/** 发一条纯文字动态，返回动态 id。 */
	async createDynamic(text) {
		const csrf = this.auth.cookies.bili_jct ?? '';
		const content = String(text ?? '').trim();
		if (content === '') throw new Error('动态内容是空的');
		const json = await this.call('api', '/x/dynamic/feed/create/dyn', {
			params: { platform: 'web', csrf },
			referer: 'https://t.bilibili.com/',
			json: {
				dyn_req: {
					content: { contents: [{ raw_text: content, type: 1, biz_id: '' }] },
					scene: 1,
					attach_card: null,
					upload_id: `${this.uid || '0'}_${Math.floor(Date.now() / 1000)}_${Math.floor(1000 + Math.random() * 9000)}`,
					meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } }
				}
			}
		});
		const id = String(json.data?.dyn_id_str ?? json.data?.dyn_id ?? '');
		if (id === '') throw new Error('B站没返回动态 id（可能被风控拦了）');
		return id;
	}

	/**
	 * "回复我的"消息（新的在前）。归一化成 {id, mid, name, type, oid, rpid, root, title, content, target, time, uri}。
	 * type：评论区类型（1 视频 / 11 图文动态 / 17 文字动态）；rpid 是对方这条评论的 id。
	 */
	async replyFeed() {
		const json = await this.call('api', '/x/msgfeed/reply', { params: { platform: 'web', build: 0, mobi_app: 'web' }, referer: 'https://message.bilibili.com/' });
		return (json.data?.items ?? []).map((it) => {
			const x = it?.item ?? {};
			return {
				id: String(it?.id ?? ''),
				mid: String(it?.user?.mid ?? ''),
				name: String(it?.user?.nickname ?? ''),
				type: Number(x.business_id ?? 0),
				oid: String(x.subject_id ?? ''),
				rpid: String(x.source_id ?? ''),
				root: String(x.root_id && String(x.root_id) !== '0' ? x.root_id : x.source_id ?? ''),
				title: String(x.title ?? ''),
				content: String(x.source_content ?? ''),
				target: String(x.target_reply_content ?? x.root_reply_content ?? ''),
				time: Number(it?.reply_time ?? 0),
				uri: String(x.uri ?? '')
			};
		}).filter((r) => r.id !== '' && r.oid !== '' && r.rpid !== '' && r.type > 0);
	}

	/**
	 * "@我的"消息（新的在前），归一化成和 replyFeed 一样的结构，id 加 "at:" 前缀免得和"回复我的"撞号。
	 * 只留评论区里的 @（item.type === 'reply'）：动态正文里的 @ 没有可回的那条评论。
	 */
	async atFeed() {
		const json = await this.call('api', '/x/msgfeed/at', { params: { platform: 'web', build: 0, mobi_app: 'web' }, referer: 'https://message.bilibili.com/' });
		const list = (json.data?.items ?? []).map((it) => {
			const x = it?.item ?? {};
			return {
				id: it?.id === undefined || it?.id === null ? '' : `at:${it.id}`,
				kind: 'at',
				mid: String(it?.user?.mid ?? ''),
				name: String(it?.user?.nickname ?? ''),
				type: Number(x.business_id ?? 0),
				oid: String(x.subject_id ?? ''),
				rpid: String(x.source_id ?? ''),
				root: String(x.root_id && String(x.root_id) !== '0' ? x.root_id : x.source_id ?? ''),
				// 他是「回复某条评论」时 @ 她的吗？target_id 指向被回复的那条（0 = 顶层新评论）
				targetId: String(x.target_id ?? '0'),
				title: String(x.title ?? ''),
				content: String(x.source_content ?? ''),
				target: '',
				time: Number(it?.at_time ?? 0),
				uri: String(x.uri ?? ''),
				isComment: String(x.type ?? '') === 'reply'
			};
		}).filter((r) => r.id !== '' && r.isComment && r.oid !== '' && r.rpid !== '' && r.type > 0);
		// 「回复某条评论 + @ 她」时，把她被回的那条原文也带上（顶层 @ 没有这条，跳过）
		for (const it of list) {
			if (it.targetId === '' || it.targetId === '0' || it.targetId === it.rpid) continue;
			const text = await this.commentText({ type: it.type, oid: it.oid, root: it.root, rpid: it.targetId });
			if (text !== '') it.target = text;
		}
		return list;
	}

	/** 取一条评论的原文（被 @ 时用来还原"他回的是谁"），拿不到返回空串。 */
	async commentText({ type, oid, root, rpid }) {
		const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
		const want = (r) => (r && String(r.rpid) === String(rpid) ? flat(`${r?.member?.uname ?? ''}：${r?.content?.message ?? ''}`) : '');
		try {
			for (const pn of [1, 2]) {
				const json = await this.call('api', '/x/v2/reply/reply', {
					params: { type, oid, root, ps: 50, pn },
					referer: 'https://www.bilibili.com/'
				});
				const data = json?.data ?? {};
				const hitRoot = want(data.root);
				if (hitRoot !== '') return hitRoot;
				for (const r of data.replies ?? []) {
					const hit = want(r);
					if (hit !== '') return hit;
				}
				if ((data.replies ?? []).length < 50) break;
			}
		} catch { /* 拿不到就当没有 */ }
		return '';
	}

	/** 在评论区回复一条评论（root = 楼主评论，parent = 要回的那条）。返回新评论 id。 */
	async replyComment({ type, oid, root, parent, message }) {
		const csrf = this.auth.cookies.bili_jct ?? '';
		const json = await this.call('api', '/x/v2/reply/add', {
			form: { type, oid, root, parent, message: String(message ?? '').slice(0, 1000), plat: 1, csrf },
			referer: 'https://www.bilibili.com/'
		});
		return String(json.data?.rpid_str ?? json.data?.rpid ?? '');
	}

	/** b23.tv 短链 → BV 号（拿不到返回 ''）。 */
	async resolveShort(url) {
		try {
			const res = await this.fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(5000) });
			const loc = res.headers.get('location') ?? '';
			return (loc.match(/BV[0-9A-Za-z]{10}/) ?? [''])[0];
		} catch {
			return '';
		}
	}

	// ───────────── 私信 ─────────────

	async newSessions(beginTsUs) {
		const json = await this.call('vc', '/session_svr/v1/session_svr/new_sessions', { params: { begin_ts: beginTsUs, build: 0, mobi_app: 'web' } });
		return json.data?.session_list ?? [];
	}

	async fetchMessages(talkerId, beginSeqno, size = 20) {
		const json = await this.call('vc', '/svr_sync/v1/svr_sync/fetch_session_msgs', {
			params: { talker_id: talkerId, session_type: 1, size, begin_seqno: beginSeqno, build: 0, mobi_app: 'web' }
		});
		return json.data?.messages ?? [];
	}

	async updateAck(talkerId, seqno) {
		const csrf = this.auth.cookies.bili_jct ?? '';
		await this.call('vc', '/session_svr/v1/session_svr/update_ack', {
			form: { talker_id: talkerId, session_type: 1, ack_seqno: seqno, csrf_token: csrf, csrf, build: 0, mobi_app: 'web' }
		});
	}

	async sendText(receiverId, text) {
		return await this.sendMsg(receiverId, 1, { content: text });
	}

	/**
	 * 上传一张图到 B站图床（动态图床，私信图片也用它）。
	 * @param {Buffer} bytes png / jpg / gif
	 * @param {string} [type] 'png'|'jpeg'|'gif'
	 * @returns {Promise<{url: string, width: number, height: number, size: number}>}
	 */
	async uploadImage(bytes, type = 'png') {
		if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('图片是空的');
		if (bytes.length > IMAGE_MAX_BYTES) throw new Error('图片太大');
		if (!this.auth.cookies.buvid3) await this.ensureBuvid();
		const mime = type === 'jpeg' || type === 'jpg' ? 'image/jpeg' : type === 'gif' ? 'image/gif' : 'image/png';
		const fd = new FormData();
		fd.append('file_up', new Blob([bytes], { type: mime }), `image.${type === 'jpeg' ? 'jpg' : type}`);
		fd.append('category', 'daily');
		fd.append('csrf', this.auth.cookies.bili_jct ?? '');
		const res = await this.raw(`${this.hosts.api}/x/dynamic/feed/draw/upload_bfs`, { method: 'POST', body: fd, referer: 'https://message.bilibili.com/', headers: { Origin: 'https://message.bilibili.com' } });
		let json;
		try { json = parseBiliJson(await res.text()); } catch { throw new Error(`B站图床：HTTP ${res.status}`); }
		if (json?.code === -101 && this.loggedIn) this.authInvalid = true;
		if (json?.code !== 0 || !json.data?.image_url) throw errorOf(json, 'B站图床');
		return {
			url: String(json.data.image_url),
			width: Number(json.data.image_width) || 0,
			height: Number(json.data.image_height) || 0,
			size: Number(json.data.img_size) || Math.round(bytes.length / 1024)
		};
	}

	/** 发一张已经上传好的图（msg_type=2）。 */
	async sendImageMsg(receiverId, img, type = 'png') {
		return await this.sendMsg(receiverId, 2, {
			url: img.url,
			height: img.height,
			width: img.width,
			imageType: type === 'jpeg' ? 'jpeg' : type,
			original: 1,
			size: img.size
		});
	}

	async sendMsg(receiverId, msgType, content) {
		const csrf = this.auth.cookies.bili_jct ?? '';
		const devId = this.devId;
		const json = await this.call('vc', '/web_im/v1/web_im/send_msg', {
			wbi: true,
			params: { w_sender_uid: this.uid, w_receiver_id: receiverId, w_dev_id: devId },
			form: {
				'msg[sender_uid]': this.uid,
				'msg[receiver_id]': receiverId,
				'msg[receiver_type]': 1,
				'msg[msg_type]': msgType,
				'msg[msg_status]': 0,
				'msg[dev_id]': devId,
				'msg[timestamp]': Math.floor(Date.now() / 1000),
				'msg[new_face_version]': 1,
				'msg[content]': JSON.stringify(content),
				csrf_token: csrf,
				csrf,
				build: 0,
				mobi_app: 'web'
			}
		});
		return String(json.data?.msg_key ?? '');
	}

	/** 我和对方的关注关系。 */
	async relation(mid) {
		const json = await this.call('api', '/x/web-interface/relation', { params: { mid } });
		const rel = Number(json.data?.relation?.attribute ?? 0);
		const be = Number(json.data?.be_relation?.attribute ?? 0);
		const following = rel === 2 || rel === 6;
		const followedBy = be === 2 || be === 6;
		return { following, followedBy, mutual: rel === 6 || (following && followedBy) };
	}

	async userName(mid) {
		const hit = this.names.get(String(mid));
		if (hit !== undefined && Date.now() - hit.at < NAME_TTL_MS) return hit.name;
		let name = '';
		try {
			const json = await this.call('api', '/x/web-interface/card', { params: { mid } });
			name = String(json.data?.card?.name ?? '');
		} catch { /* 取不到就用 UID */ }
		this.names.set(String(mid), { name, at: Date.now() });
		return name;
	}
}

/**
 * 私信轮询渠道。onMessage(m) 收到的是归一化后的入站消息，回不回由网关决定。
 */
export class BiliChannel {
	constructor({ client, db, getConfig, log, onMessage, notify }) {
		this.client = client;
		/** notify(key, text | null)：给主人发一次提醒（text 为 null 表示这件事好了，下次可以再提醒）。 */
		this.notify = notify ?? (() => {});
		this.db = db;
		this.getConfig = getConfig;
		this.log = log ?? (() => {});
		this.onMessage = onMessage;
		this.timer = null;
		this.running = false;
		this.gen = 0;
		this.polling = false;
		this.lastPollAt = 0;
		this.lastError = '';
		this.relations = new Map();
		this.sendChain = Promise.resolve();
		this.lastSendAt = 0;
	}

	cfg() {
		const b = this.getConfig() ?? {};
		const poll = Number(b.pollSeconds);
		return { enabled: b.enabled === true, pollSeconds: Number.isFinite(poll) ? Math.min(300, Math.max(10, poll)) : 20 };
	}

	get connected() {
		return this.running && this.client.loggedIn && !this.client.authInvalid;
	}

	status() {
		return {
			running: this.running,
			loggedIn: this.client.loggedIn,
			authInvalid: this.client.authInvalid,
			uid: this.client.uid,
			uname: this.client.auth.uname,
			lastPollAt: this.lastPollAt,
			lastError: this.lastError,
			...this.client.renewStatus()
		};
	}

	/** 每天看一次要不要续期；登录失效时（有 refresh_token）半小时最多抢救一次。 */
	async renewTick() {
		const c = this.client;
		if (!c.loggedIn) return;
		if (!c.canRenew) {
			if (c.authInvalid) this.notify('bili.auth', 'B站小号的登录失效了（这种登录不能自动续期），去设置里重新扫码登录一下吧');
			return;
		}
		const due = c.authInvalid && Date.now() - c.renew.checkedAt > 30 * 60_000;
		try {
			const r = await c.maybeRenew({ due });
			if (r === 'renewed' || r === 'fresh') { this.notify('bili.auth', null); this.notify('bili.renew', null); }
		} catch (error) {
			const why = String(error instanceof Error ? error.message : error);
			this.log('warn', `[fish-soul] B站 Cookie 续期失败：${why}`);
			this.notify(c.authInvalid ? 'bili.auth' : 'bili.renew', c.authInvalid
				? `B站小号的登录失效了，自动续期也没成功（${why}），去设置里重新扫码登录一下吧`
				: `B站小号的 Cookie 自动续期没成功（${why}），过几个小时会再试；一直不行就重新扫码登录`);
		}
	}

	start() {
		if (this.running) return;
		this.running = true;
		// 代号：restart 时还在途的旧一轮轮询醒来后不再续定时器，避免两条轮询链并行
		const gen = ++this.gen;
		void this.client.verify().catch(() => {}); // 校验失败不影响轮询（后面每轮自己会重试）
		const loop = async () => {
			if (!this.running || gen !== this.gen) return;
			await this.renewTick().catch(() => {});
			await this.pollOnce().catch(() => {});
			if (!this.running || gen !== this.gen) return;
			this.timer = setTimeout(loop, this.cfg().pollSeconds * 1000);
			this.timer.unref?.();
		};
		this.timer = setTimeout(loop, 1500);
		this.timer.unref?.();
	}

	stop() {
		this.running = false;
		this.gen++;
		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = null;
	}

	restart() {
		this.stop();
		if (this.cfg().enabled) this.start();
	}

	/** 轮询一次：新会话 → 每个会话按游标取新消息 → 交给网关。 */
	async pollOnce() {
		if (this.polling || !this.cfg().enabled || !this.client.loggedIn || this.client.authInvalid) return;
		this.polling = true;
		try {
			const selfUid = this.client.uid;
			const begin = Number(getKv(this.db, 'bili.sessionTs', 0)) || (Date.now() - 10 * 60_000) * 1000;
			const list = await this.client.newSessions(begin);
			let maxTs = begin;
			for (const s of [...list].reverse()) {
				const ts = Number(s.session_ts ?? 0);
				if (ts > maxTs) maxTs = ts;
				if (Number(s.session_type) !== 1 || Number(s.system_msg_type ?? 0) !== 0) continue;
				const talker = String(s.talker_id ?? '');
				if (talker === '' || talker === selfUid) continue;
				const key = `bili.cursor.${talker}`;
				let cursor = Number(getKv(this.db, key, null) ?? s.ack_seqno ?? 0) || 0;
				const lastSeq = Number(s.last_msg?.msg_seqno ?? s.max_seqno ?? Infinity);
				if (lastSeq <= cursor) continue;
				const msgs = await this.client.fetchMessages(talker, cursor, 20);
				const fresh = msgs.filter((m) => Number(m.msg_seqno) > cursor).sort((a, b) => Number(a.msg_seqno) - Number(b.msg_seqno));
				let nickname = '';
				for (const m of fresh) {
					cursor = Math.max(cursor, Number(m.msg_seqno));
					if (String(m.sender_uid) !== talker) continue;
					if (nickname === '') nickname = await this.client.userName(talker);
					const norm = normalizeBiliMessage(m, { talkerId: talker, nickname });
					if (norm === null) continue;
					try { await this.onMessage(norm); } catch (error) {
						this.log('error', `[fish-soul] B站私信处理失败：${String(error instanceof Error ? error.message : error)}`);
					}
				}
				setKv(this.db, key, cursor);
			}
			setKv(this.db, 'bili.sessionTs', maxTs);
			this.lastPollAt = Date.now();
			this.lastError = '';
		} catch (error) {
			this.lastError = String(error instanceof Error ? error.message : error);
		} finally {
			this.polling = false;
		}
	}

	/** 已读回执（自动回复打开时才发：只读阶段保留未读，方便你在 App 里看）。 */
	async ack(mid, seqno) {
		try { await this.client.updateAck(mid, seqno); } catch { /* 无所谓 */ }
	}

	async isMutual(mid) {
		const key = String(mid);
		const hit = this.relations.get(key);
		if (hit !== undefined && Date.now() - hit.at < RELATION_TTL_MS) return hit.mutual;
		let mutual = false;
		try { mutual = (await this.client.relation(mid)).mutual; } catch { mutual = hit?.mutual ?? false; }
		this.relations.delete(key);
		this.relations.set(key, { mutual, at: Date.now() });
		while (this.relations.size > MAX_RELATION_CACHE) {
			const oldest = this.relations.keys().next().value;
			this.relations.delete(oldest);
		}
		return mutual;
	}

	/** 串行发送，两条之间至少隔 1.2 秒。 */
	send(mid, text) {
		return this.queue(() => this.client.sendText(mid, text));
	}

	/** 发图（img = imageconv.prepareImage 的结果：{bytes, type}）：传图床 → 发图片私信，同样排队。 */
	sendImage(mid, img) {
		return this.queue(async () => {
			const up = await this.client.uploadImage(img.bytes, img.type);
			if (!up.width && img.width) { up.width = img.width; up.height = img.height; }
			return await this.client.sendImageMsg(mid, up, img.type);
		});
	}

	queue(fn) {
		const run = async () => {
			const wait = SEND_GAP_MS - (Date.now() - this.lastSendAt);
			if (wait > 0) await sleep(wait + Math.floor(Math.random() * 600));
			try {
				return await fn();
			} finally {
				this.lastSendAt = Date.now();
			}
		};
		const p = this.sendChain.then(run, run);
		this.sendChain = p.catch(() => {});
		return p;
	}
}
