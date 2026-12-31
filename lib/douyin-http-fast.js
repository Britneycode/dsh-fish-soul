/**
 * douyin-http-fast.js —— 抖音私信**纯 HTTP 快路径**（不启浏览器、不过 Python）
 * ============================================================================
 * 为什么要它（2026-11-29 主人要求）：
 *   轮询路走浏览器 DOM：每读一个会话要「进 DOM → 等渲染 → 抓气泡」，一轮 1–4 分钟，
 *   而且 pollRangeMs=[30s,60s] 是「跑完一轮再等」⇒ 有效周期 2–5 分钟。
 *   真机体感是「消息早就到了，就是不回」。实测 p50 21s、p90 1017s。
 *
 *   而抖音网页版自己的 IM 走 imapi.douyin.com 的 protobuf 接口，只认 Cookie：
 *   一次请求拿回**全部已建立会话 + 每会话最近 20 条**，实测 **878ms**，
 *   每条还带真实毫秒时间戳和发送者 uid（DOM 路拿不到这两样，只能靠头像位置猜）。
 *
 * 🔴 只读红线：这个模块**没有任何发送代码**。发私信仍走原来的 driver（浏览器 / 接口）。
 *
 * 🔴 身份铁闸（沿用全仓同一条原则：验不明就不用）：
 *   本模块只负责「把消息取回来」，**不认识谁是谁**。
 *   身份由调用方（readConversation）用 conversationIdentity(convId, selfUids) 判定，
 *   和浏览器路完全同一套 —— 已固定的 convId 不匹配就退回 DOM，绝不按昵称猜。
 *
 * 为什么不用 Python 版（dsh-douyin-scroll/tools/im-http.py 那套）：
 *   fish-soul 不该依赖另一个插件目录 + curl_cffi 的 venv。这里用 Node 原生 fetch 重写，
 *   协议信封对照真实请求从零构造（没有复制任何第三方常量）。
 * ============================================================================
 */

/** 网页端 UA。必须和 Cookie 签发时的客户端族一致，否则 IM 接口容易回 too many requests。 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const WWW = 'https://www.douyin.com';
const IM_HOST = 'https://imapi.douyin.com';
/** 网页端公共参数（整体校验，少一个就报「参数不合法」）。 */
const COMMON = 'device_platform=webapp&aid=6383&channel=channel_pc_web&pc_client_type=1';

// ───────────────────────── protobuf 最小编解码 ─────────────────────────
// 只要 wire format 层面的读写，不需要 .proto。抖音改版时字段号一般不变（变的只是 DOM）。

/** 编码 varint。用 BigInt：19 位的 short_id / 13 位毫秒时间戳都会超 32 位。 */
function encVarint(n) {
	const out = [];
	let v = BigInt(n);
	for (;;) {
		const b = Number(v & 0x7fn);
		v >>= 7n;
		if (v) out.push(b | 0x80);
		else { out.push(b); return Buffer.from(out); }
	}
}

const tag = (field, wire) => encVarint((BigInt(field) << 3n) | BigInt(wire));

/** length-delimited 字段。 */
function encLd(field, data) {
	const b = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
	return Buffer.concat([tag(field, 2), encVarint(b.length), b]);
}

/** varint 字段。 */
const encVi = (field, n) => Buffer.concat([tag(field, 0), encVarint(n)]);

/**
 * 宽容解码一层 protobuf。
 *
 * 返回 `Map<字段号, 值[]>`，值是 BigInt（wire type 0）或 Buffer（wire type 2）。
 * 「宽容」指坏字节 / 不认识的 wire type 就停在那儿，把已解出的返回 ——
 * 抖音响应里混着 group、截断的 length-delimited，严格解会整包失败。
 *
 * @param {Buffer} buf
 * @returns {Map<number, Array<bigint|Buffer>>}
 */
export function parseFields(buf) {
	const out = new Map();
	let i = 0;
	const push = (f, v) => { let a = out.get(f); if (!a) out.set(f, (a = [])); a.push(v); };
	const readVarint = () => {
		let r = 0n;
		let shift = 0n;
		for (;;) {
			if (i >= buf.length) throw new Error('varint 越界');
			const b = buf[i++];
			r |= BigInt(b & 0x7f) << shift;
			if (!(b & 0x80)) return r;
			shift += 7n;
			if (shift > 70n) throw new Error('varint 太长');
		}
	};
	while (i < buf.length) {
		let t;
		try { t = readVarint(); } catch { break; }
		const field = Number(t >> 3n);
		const wire = Number(t & 7n);
		if (field === 0) break;
		try {
			if (wire === 0) push(field, readVarint());
			else if (wire === 1) i += 8;
			else if (wire === 5) i += 4;
			else if (wire === 2) {
				const len = Number(readVarint());
				if (len < 0 || i + len > buf.length) break;
				push(field, buf.subarray(i, i + len));
				i += len;
			} else break; // group / 其它：停
		} catch { break; }
	}
	return out;
}

const first = (m, f) => { const v = m.get(f); return v ? v[0] : undefined; };
const asStr = (v) => (v === undefined ? '' : Buffer.isBuffer(v) ? v.toString('utf8') : String(v));
const asNum = (v) => (v === undefined ? 0 : typeof v === 'bigint' ? Number(v) : Number(v) || 0);

// ───────────────────────── 请求信封 ─────────────────────────
// 结构对照抖音页面真实请求逐字节比出来的；字段含义见内联注释。
// ⚠️ 不复制任何第三方 base64 常量（公开逆向项目的信封里嵌着他们自己的会话 ID，抄进来是脏东西）。
let seq = 10000 + (Date.now() % 89);

function buildEnvelope(cmd, body) {
	seq += 1;
	const kv = (k, v) => encLd(15, Buffer.concat([encLd(1, k), encLd(2, v)]));
	return Buffer.concat([
		encVi(1, cmd),                     // 命令号
		encVi(2, seq),                     // 序列号
		encLd(3, '0.1.8'),                 // 协议版本（页面同款）
		encLd(4, ''),
		encVi(5, 3),
		encVi(6, 1),
		encLd(7, '0d50935:feat/pc-im-group'), // 前端构建标识
		encLd(8, body),                    // 内层请求体
		encLd(9, '0'),
		encLd(11, 'douyin_pc'),
		encLd(14, '360000'),
		kv('session_aid', '6383'),
		kv('session_did', '0'),
		kv('app_name', 'douyin_pc'),
		kv('priority_region', 'cn'),
		kv('user_agent', UA),
		kv('cookie_enabled', 'true'),
		kv('browser_language', 'zh-CN'),
		kv('browser_platform', 'Win32'),
		kv('browser_name', 'Mozilla'),
		kv('browser_version', '5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'),
		kv('browser_online', 'true'),
		kv('screen_width', '800'),
		kv('screen_height', '600'),
		kv('timezone_name', 'Asia/Shanghai'),
		kv('deviceId', '0'),
		kv('is-retry', '0'),
		encVi(18, 1),
		encLd(21, 'douyin_web'),
		encLd(22, 'web_sdk'),
	]);
}

/**
 * 一条消息的正文 + 媒体。
 *
 * 🔴 2026-11-29 重大修正：**表情/图片的地址就在 content JSON 里**，不需要退 DOM。
 *
 *   之前这里只读 `text` / `content_title`，于是纯表情消息被当成「空消息」，
 *   只能退回浏览器补媒体 —— 实测 DOM 补极不稳定（浏览器页面被刷视频导航走后
 *   直接读不到、`timeMs` 还恒为 0，连对账都没法做），表情丢了一大半。
 *
 *   实际抓包发现两类都自带直链：
 *     · aweType 501（表情/贴纸）→ `url.url_list[]`（多域名备用）+ `display_name`（表情名）
 *     · aweType 2702（图片）    → `resource_url.large_url_list[]` + `resource_url.skey`（AES-256-GCM）
 *     · aweType 800（分享卡）   → `itemId` / `aweme_id` / `awemeId` + `content_title` / `content_name`
 *   `display_name` 有时是空串（个人上传的表情没名字），所以名字只用来补显示，
 *   地址才是关键 —— 有地址就能正常入库，一条都不丢。
 *
 *   分享卡的作品号挂在 `cardAweme` 上，**不要**写成 `shareAweme`：后者会进
 *   `messageFingerprint` / `messageIdFor`，已回过的旧卡会被当成新消息再回一遍。
 *
 * @returns {{text:string, isCard:boolean, media:object|null, cardAweme:string, cardTitle:string, cardAuthor:string}}
 */
export function contentOf(raw) {
	let c;
	try { c = JSON.parse(raw); } catch {
		return { text: String(raw ?? '').slice(0, 200).trim(), isCard: false, media: null, cardAweme: '', cardTitle: '', cardAuthor: '' };
	}
	const aweType = Number(c.aweType || 0);
	const pick = (list) => (Array.isArray(list) ? String(list.find((x) => typeof x === 'string' && x !== '') ?? '') : '');
	const stickerUrl = c.url ? pick(c.url.url_list) : '';
	const picUrl = c.resource_url ? pick(c.resource_url.large_url_list) : '';
	const src = stickerUrl || picUrl;
	const width = Number(c.width) || 0;
	const height = Number(c.height) || 0;
	const name = String(c.display_name ?? '').trim();
	const skey = typeof c.resource_url?.skey === 'string' ? c.resource_url.skey.trim() : '';
	let media = null;
	if (src !== '') {
		media = stickerUrl !== '' || aweType === 501
			? { type: 'emoji', src, width, height, name }
			: { type: 'image', src, width, height, name };
		if (media.type === 'image' && skey !== '') media.skey = skey;
	}
	let cardAweme = '';
	let cardTitle = '';
	let cardAuthor = '';
	if (aweType === 800) {
		const rawId = [c.itemId, c.aweme_id, c.awemeId]
			.map((x) => String(x ?? '').trim())
			.find((x) => x !== '') ?? '';
		if (/^\d+$/.test(rawId)) cardAweme = rawId;
		cardTitle = String(c.content_title ?? '').trim();
		cardAuthor = String(c.content_name ?? '').trim();
	}
	return {
		text: String(c.text || c.content_title || '').trim(),
		isCard: aweType === 800,
		media,
		cardAweme,
		cardTitle,
		cardAuthor,
	};
}

/**
 * 从会话 ID（`0:<type>:<uidA>:<uidB>`）里解出对端数字 uid（去掉自己那个）。
 * 群会话 ID 形状不同，这里只对 `0:1:` 单聊有意义。
 */
function peerUidOf(convId, myUid) {
	const parts = String(convId ?? '').split(':');
	const uids = parts.filter((p) => /^\d{8,}$/.test(p));
	const other = uids.find((u) => u !== myUid);
	return other || uids[uids.length - 1] || '';
}

// ───────────────────────── 对外接口 ─────────────────────────

/**
 * 读一次全部已建立会话 + 每会话最近 N 条消息。
 *
 * 纯 HTTP，不启浏览器。**只读**。
 *
 * @param {object} args
 * @param {string} args.cookie   整行 Cookie（要有 sessionid）
 * @param {number} [args.limit]  每会话取多少条（默认 20，与 READ_LIMIT 对齐）
 * @param {number} [args.timeoutMs] 单次请求超时（默认 12 秒）
 * @param {typeof fetch} [args.fetchImpl] 测试注入
 * @returns {Promise<{ok: true, myUid: string, conversations: Array, ms: number} | {ok: false, error: string, kind: string}>}
 *   `kind` 用来让调用方区分「该退 DOM」还是「该报登录失效」：
 *     · `'login'`  —— Cookie 没了 / 失效：退 DOM 也没用，要提醒重新扫码
 *     · `'http'`   —— 接口临时故障（限流/网络/超时）：退 DOM
 *     · `'parse'`  —— 解不出：可能是抖音改版，退 DOM
 */
export async function readAllConversations({ cookie, limit = 20, timeoutMs = 12_000, fetchImpl } = {}) {
	const doFetch = fetchImpl ?? globalThis.fetch;
	const t0 = Date.now();
	const text = String(cookie ?? '').replace(/^\ufeff/, '').trim();
	if (!text.includes('sessionid=')) {
		return { ok: false, error: 'Cookie 里没有 sessionid（还没登录）', kind: 'login' };
	}
	const headers = { 'User-Agent': UA, Cookie: text, Referer: `${WWW}/`, Origin: WWW };

	// ① 我是谁（数字 uid）——判「谁发的」要用；顺带验 Cookie 活没活。
	let myUid = '';
	try {
		const r = await doFetch(`${WWW}/aweme/v1/web/user/profile/self/?${COMMON}`, {
			headers, signal: AbortSignal.timeout(timeoutMs),
		});
		const j = await r.json();
		myUid = String((j.user || {}).uid || '');
	} catch (error) {
		return { ok: false, error: `查登录态失败：${String(error?.message ?? error).slice(0, 120)}`, kind: 'http' };
	}
	if (!myUid) return { ok: false, error: '登录态异常（拿不到自己的 uid）', kind: 'login' };

	// ② 拉全部已建立会话（cmd 2043）
	let buf;
	try {
		const r = await doFetch(`${IM_HOST}/v1/message/get_message_by_init`, {
			method: 'POST',
			headers: { ...headers, 'Content-Type': 'application/x-protobuf', Accept: 'application/x-protobuf' },
			body: buildEnvelope(2043, encLd(2043, Buffer.alloc(0))),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (r.status !== 200) return { ok: false, error: `IM 接口 HTTP ${r.status}`, kind: 'http', myUid };
		buf = Buffer.from(await r.arrayBuffer());
	} catch (error) {
		return { ok: false, error: `IM 请求失败：${String(error?.message ?? error).slice(0, 120)}`, kind: 'http', myUid };
	}

	// ③ 解信封：status 在 #4，数据在 #6.#2043
	let env;
	try { env = parseFields(buf); } catch (error) {
		return { ok: false, error: `信封解码失败：${String(error?.message ?? error)}`, kind: 'parse', myUid };
	}
	const status = asStr(first(env, 4));
	if (status !== 'OK') {
		// 例如 "too many requests" —— 如实报，调用方退 DOM
		return { ok: false, error: `IM 接口返回：${status || '(空)'}`, kind: 'http', status, myUid };
	}
	const wrap = parseFields(first(env, 6) ?? Buffer.alloc(0));
	const sub = parseFields(first(wrap, 2043) ?? Buffer.alloc(0));
	const blobs = (sub.get(1) ?? []).filter((b) => Buffer.isBuffer(b));
	if (!blobs.length) return { ok: false, error: '响应里没有会话', kind: 'parse', myUid };

	const conversations = [];
	for (const blob of blobs) {
		let conv;
		try { conv = parseFields(blob); } catch { continue; }
		const core = parseFields(first(conv, 1) ?? Buffer.alloc(0));
		const convId = asStr(first(core, 1));
		if (convId === '') continue;
		const type = asNum(first(core, 3)); // 1 = 私聊，2 = 群聊
		const messages = [];
		for (const mb of conv.get(2) ?? []) {
			if (!Buffer.isBuffer(mb)) continue;
			let f;
			try { f = parseFields(mb); } catch { continue; }
			const senderId = asStr(first(f, 7));
			// #14 = 发送者 sec_uid。群聊补昵称的唯一线索（IM 用户信息接口只认 sec_uid，不认数字 uid）。
			const secUid = asStr(first(f, 14));
			const timeMs = asNum(first(f, 10));
			const { text: body, isCard, media, cardAweme, cardTitle, cardAuthor } = contentOf(asStr(first(f, 8)));
			const msg = {
				// 字段名对齐 fish-soul 既有的消息形状（normalizeDouyinMessage 吃这套）
				senderId,
				timeMs,
				text: body,
				isCard,
				convId,
				convType: type,
				fromMe: senderId === myUid,
				// 身份仍由 convId 推；secUid 只用来补群成员昵称。
				secUid,
				seq: '',
				// isCard ⇒ 分享卡片；有 media ⇒ 表情/图片；其余按文字
				type: isCard ? 'card' : (media ? media.type : 'text'),
			};
			// 表情/图片把地址带上 —— 有了它 normalizeDouyinMessage 就不会把这条丢掉
			if (media) msg.media = media;
			// 作品号走附加字段，不改 type、不写 shareAweme，指纹 / messageId 与改前逐条相等。
			if (cardAweme) msg.cardAweme = cardAweme;
			if (cardTitle) msg.cardTitle = cardTitle;
			if (cardAuthor) msg.cardAuthor = cardAuthor;
			messages.push(msg);
		}
		// 协议顺序实测不稳定，按时间戳排旧 → 新
		messages.sort((a, b) => a.timeMs - b.timeMs);
		conversations.push({
			convId,
			type,
			peerUid: peerUidOf(convId, myUid),
			messages: limit > 0 ? messages.slice(-limit) : messages,
			// 最后一条「有文字」的正文 —— 这正是 DOM 会话列表里 preview 那一行，
			// 调用方用它把「昵称」和「convId」对上（快路径拿不到昵称）。
			preview: (() => {
				for (let i = messages.length - 1; i >= 0; i--) if (messages[i].text) return messages[i].text.slice(0, 200);
				return '';
			})(),
			lastTimeMs: messages.length ? messages[messages.length - 1].timeMs : 0,
		});
	}

	return { ok: true, myUid, conversations, ms: Date.now() - t0 };
}
