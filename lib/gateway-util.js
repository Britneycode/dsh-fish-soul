/**
 * gateway-util.js —— 网关用的纯函数（从 gateway.js 拆出来，gateway.js 会转导出前三个）：
 * 打字停顿、插话分数 / 插话配置、图片类型判断、路径包含判断、读消息里的图片。
 */
import { createDecipheriv } from 'node:crypto';
import { safeDownload } from './safe-download.js';
import { manualNameOf } from './db.js';
import { parseExtChannelId } from './ext-platform-bridge.js';
import { isInside, remapPathPrefix } from './path-guard.js';

export { isInside, remapPathPrefix };

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * #403：主人手动起过的名字，压过平台昵称。
 *
 * 认出人之后，person.display_name 才是「她心里怎么叫这个人」的真身。
 * 手动改过的（display_name_manual=1）不该被 QQ / B站 / 抖音的昵称盖掉，
 * 否则面板上写着「四哥」、她开口却叫「老李」—— 改名的效果只落一半。
 * 没手动改过的照旧用平台昵称（显示名还是要跟着人走）。
 *
 * ⚠️ 放成自由函数而不是 ChatGateway 的方法：mediaMethods 里的调用点不能多一个
 * 「宿主类上的方法」这种依赖（mediaMethods 要能被单独拿起来用，见
 * test/douyin-inbox-contract.mjs）。
 *
 * @param {any} m 归一化后的入站消息（就地改 nickname）
 * @param {any} person 认出来的人
 * @returns {any} 同一条消息
 */
export function applyManualName(m, person) {
	const manual = manualNameOf(person);
	if (manual !== '') m.nickname = manual;
	return m;
}

/** 连发时下一条之前的停顿：按字数估打字时间（±20%），600ms–4.5s。 */
export function typingDelayMs(text, random = Math.random) {
	const n = [...String(text ?? '')].length;
	const base = 500 + n * 55;
	return Math.round(Math.min(4500, Math.max(600, base * (0.8 + random() * 0.4))));
}

/**
 * 群里没被点名时，想不想插一句（0..1）：基础概率，聊到她感兴趣的话题 +0.35，说话的是熟人 +0.1，
 * 在提问 +0.05；群里刷屏（一分钟 ≥ 8 条）减半，太短的 / 只有图的再打三折。
 */
export function interjectScore({ text, base = 0.05, keywords = [], interest = [], interestWeight = 0, relation = 'stranger', isMaster = false, busyCount = 0 }) {
	const t = String(text ?? '');
	let score = Math.max(0, Math.min(1, Number(base) || 0));
	if (keywords.some((k) => k !== '' && t.includes(k))) score += 0.35;
	// #219 动态兴趣：她最近搜过 / 看过的东西被提及时也算感兴趣。
	// 命中只算一次（不按命中词数叠加）：叠加会让「搜过猫和狗」的消息几乎必插嘴，
	// 而插话本来就是低概率动作。weight = 0 等于没开。
	if (interestWeight > 0 && interest.some((k) => k !== '' && t.includes(k))) score += interestWeight;
	if (isMaster || relation === 'friend' || relation === 'close') score += 0.1;
	if (/[?？]\s*$|[吗呢嘛]\s*$/.test(t)) score += 0.05;
	if (busyCount >= 8) score *= 0.5;
	const plain = t.replace(/【[^】]*】/g, '').trim();
	if ([...plain].length < 4) score *= 0.3;
	return Math.max(0, Math.min(1, score));
}

export function mediaTypeOf(buf) {
	if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
	if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
	if (buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57) return 'image/webp';
	return 'image/jpeg';
}

/** PNG / JPEG / GIF / WebP 魔数：GCM 校验失败后若本身已是明文图才放行（避免 2 字节随机 nonce 误撞）。 */
function looksLikePlainImage(bytes) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 4) return false;
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
		&& bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return true;
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
	if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return true;
	return bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
		&& bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

/**
 * 抖音私信图（aweType 2702）AES-256-GCM 解密。
 * 载荷：前 12 字节 nonce，中间密文，末尾 16 字节 GCM tag；`skey` 是 32 字节密钥的 hex。
 * 优先按 GCM 解密（避免随机 nonce 撞魔数），解密失败但字节已是明文图则原样放行；否则返回 `decrypt-failed`。
 *
 * @param {Buffer} bytes
 * @param {string} skey
 * @returns {{ok: true, bytes: Buffer} | {ok: false, reason: 'decrypt-failed'}}
 */
export function decryptDouyinImage(bytes, skey) {
	const keyHex = String(skey ?? '').trim();
	if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) return { ok: false, reason: 'decrypt-failed' };
	if (!Buffer.isBuffer(bytes)) return { ok: false, reason: 'decrypt-failed' };
	if (bytes.length > 28) {
		try {
			const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), bytes.subarray(0, 12));
			decipher.setAuthTag(bytes.subarray(-16));
			const plain = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
			return { ok: true, bytes: plain };
		} catch {
			// GCM 校验失败后再看是不是服务端直接给了明文图；不是则按解密失败拒绝
		}
	}
	if (looksLikePlainImage(bytes)) return { ok: true, bytes };
	return { ok: false, reason: 'decrypt-failed' };
}

// #147：8 秒对弱网上的大图太苛（真机 3.7KB 的小图就吃了 5.2s）；重试一次。
const INBOUND_IMAGE_TIMEOUT_MS = 20000;

/**
 * 消息里的图片不可信：只接受限额的内联数据或公网 URL。
 * 每个远程源各试两次；inline 过限不重试（当场判死）。失败原因见返回的 ok:false。
 */
export async function fetchInboundImage(img, download = safeDownload, { allowFakeIp = false } = {}) {
	const url = typeof img?.url === 'string' ? img.url.trim() : '';
	const file = typeof img?.file === 'string' ? img.file.trim() : '';
	const skey = typeof img?.skey === 'string' ? img.skey.trim() : '';
	// 带 skey 的抖音私信图下回来是密文：解开再交，失败绝不把密文当图片返回。
	const finish = (bytes) => (skey !== '' ? decryptDouyinImage(bytes, skey) : { ok: true, bytes });
	let fakeIpBlocked = false;
	for (const value of [url, file]) {
		if (/^https?:\/\//i.test(value)) {
			for (let n = 0; n < 2; n++) {
				const bytes = await download(value, { maxBytes: MAX_IMAGE_BYTES, timeoutMs: INBOUND_IMAGE_TIMEOUT_MS, allowFakeIp, onBlocked: (reason) => { if (reason === 'fake-ip') fakeIpBlocked = true; } });
				if (bytes) return finish(bytes);
			}
		} else {
			const m = /^(?:data:[^;,]*;base64,|base64:\/\/)/.exec(value);
			if (!m) continue;
			if (value.length - m[0].length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) return { ok: false, reason: 'too-large' };
			const bytes = Buffer.from(value.slice(m[0].length), 'base64');
			if (bytes.length > 0 && bytes.length <= MAX_IMAGE_BYTES) return finish(bytes);
			if (bytes.length > 0) return { ok: false, reason: 'too-large' };
		}
	}
	return { ok: false, reason: fakeIpBlocked ? 'fake-ip-blocked' : 'download' };
}

/** 对话收尾标记：她觉得这一轮聊完了，就在回复最后单独一行写这个（发出去之前要剥掉）。 */
export const CLOSING_MARK = '【收尾】';

/**
 * 剥掉收尾标记：返回剥干净的正文 + 有没有标记。
 * 标记是内部控制符，永远不发给群里；留不留空行由这里收尾。
 */
export function parseClosing(text) {
	const raw = String(text ?? '');
	if (!raw.includes(CLOSING_MARK)) return { text: raw, closing: false };
	return { text: raw.split(CLOSING_MARK).join('').replace(/\n{3,}/g, '\n\n').trim(), closing: true };
}

/**
 * 回复时限（分钟）的默认值。
 *
 * 10 分钟太短：主人离线一晚回来，整晚的消息全被判成「太旧了」，只记不回。
 */
export const REPLY_WINDOW_DEFAULT = 120;

/**
 * 回复时限（分钟）：夹到 1~1440；没配 / 填了不是数字的按默认 120。
 *
 * 下限不是 0：判定式是「经过时间 > 分钟数」，0 会把几乎所有消息都判成超时
 * （跟「不限」正好相反）。要支持 0 得改四处判定语义 + 重发队列窗口，不值当。
 *
 * ⚠️ 「没配」和「配了但越界」是两回事：没配 → 默认值；配了 0 → 夹到 1
 *    （直接当默认值等于偷偷改掉用户填的数）。
 */
export function clampReplyWindow(v) {
	if (v === undefined || v === null || v === '') return REPLY_WINDOW_DEFAULT;
	const n = Math.floor(Number(v));
	if (!Number.isFinite(n)) return REPLY_WINDOW_DEFAULT;
	return Math.min(1440, Math.max(1, n));
}

/** 设置里的 qq.interject → 规整后的插话参数（默认关）。 */
export function interjectConfig(raw) {
	const v = raw ?? {};
	const num = (x, d, lo, hi) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
	return {
		enabled: v.enabled === true,
		chance: num(v.chance, 0.05, 0, 1),
		cooldownMinutes: num(v.cooldownMinutes, 15, 0, 1440),
		maxPerHour: Math.floor(num(v.maxPerHour, 3, 0, 30)),
		keywords: Array.isArray(v.keywords) ? v.keywords.map((x) => String(x).trim()).filter(Boolean).slice(0, 50) : [],
		// #59 主人在聊的闸门：默认开，主人最近 masterQuietMinutes 分钟内跟她说过话就少插话
		masterQuiet: v.masterQuiet !== false,
		masterQuietMinutes: num(v.masterQuietMinutes, 5, 0, 1440),
		// #219 动态兴趣（她最近搜过的词）。默认关；weight 写入口也夹一次范围（读侧夹只保护「用」）。
		interest: { enabled: v.interest?.enabled === true, weight: num(v.interest?.weight, 0.2, 0, 1) },
		// #466 关注列表（发言跳过随机骰子必接话，仍受冷却与每小时上限约束）与 busy 允许插话开关（默认关）
		watchUins: Array.isArray(v.watchUins) ? v.watchUins.map((x) => String(x).trim()).filter(Boolean).slice(0, 50) : [],
		allowWhenBusy: v.allowWhenBusy === true
	};
}

/** 传话用的平台身份：把 "qq:123" / "bili:456" / "douyin:789" 规整成统一形态；认不出返回 null。
 * 纯数字默认当 QQ 号（群里最常这么写）。 */
export function normalizeRelayId(raw) {
	const s = String(raw ?? '').trim();
	if (!s) return null;
	if (/^\d+$/.test(s)) return `qq:${s}`;
	const m = /^(qq|bili|douyin):(\d+)$/.exec(s);
	return m === null ? null : `${m[1]}:${m[2]}`;
}

/** 传话工具的收件人解析：`to` + `platform` → `qq:123` / `bili:123` / `douyin:123`。
 *
 * 两种写法都收：「带前缀」（`bili:12345`，面板里就是这么写的）和「纯数字 + platform」。
 * @returns {{ok: true, id: string} | {ok: false, error: string}}
 *   🔴 不认识的 platform **必须拒**，不能静默降级成 qq —— 那会把话发给
 *      「另一个平台上恰好同号的人」。
 */
export function parseRelayTarget(toRaw, platformRaw) {
	const raw = String(toRaw ?? '').trim();
	if (raw === '') return { ok: false, error: '没带收件人（要给对方的平台 uid），话说不了。' };
	if (/^(qq|bili|douyin):\d+$/.test(raw)) return { ok: true, id: raw };
	if (/^\d+$/.test(raw)) {
		const p = platformRaw === undefined || platformRaw === null || String(platformRaw).trim() === ''
			? 'qq' : String(platformRaw).trim().toLowerCase();
		if (!['qq', 'bili', 'douyin'].includes(p)) {
			return { ok: false, error: `不认识的平台「${String(platformRaw).trim()}」，只认 qq / bili / douyin，这次没带。` };
		}
		return { ok: true, id: `${p}:${raw}` };
	}
	return { ok: false, error: `收件人「${raw}」看不出是哪个平台的号。要么给纯数字 + platform，要么写成 qq:123 / bili:123 / douyin:123。` };
}

/** 宿主 user/message 事件里的正文（content 可能是字符串，也可能是 block 数组）。 */
export function textOfUserMessage(message) {
	const content = message?.content;
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
}

/** channel_id → 平台：bili:<UID> 是 B站私信，douyin:<名字> / douyin-group:<群名> 是抖音私信 / 群聊，ext:<平台>:... 是外置平台插件，其余（private:/group:）是 QQ。 */
export function platformOf(channelId) {
	const s = String(channelId ?? '');
	if (s.startsWith('bili:')) return 'bili';
	if (s.startsWith('douyin:') || s.startsWith('douyin-group:')) return 'douyin';
	if (s.startsWith('ext:')) return 'ext';
	return 'qq';
}

/** channel_id → [种类, id]（抖音名字里可能有冒号，只切第一个）。 */
export function splitChannelId(channelId) {
	const s = String(channelId ?? '');
	const i = s.indexOf(':');
	return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i + 1)];
}

/**
 * 会话 → 发起人的平台 uid（`qq:123` / `bili:456` / `douyin:789`）；认不出返回空串。
 *
 * 2026-11-19 的真实事故：这个函数曾经签名是 `relaySenderId(db, session)`，但调用点只传了一个参数
 * ⇒ db 顶掉 session 位 ⇒ 恒返回空串 ⇒ 白名单里任何人传话都回「认不出你是谁」。
 * 抽成纯函数 + 依赖注入后，参数错位在类型层面就写不出来（只有一个参数，且必须传 session）。
 *
 * @param {object|undefined} session      会话对象（要有 channelId）
 * @param {object} deps                   依赖注入
 * @param {(db:any, qq:string) => object|undefined} [deps.findPersonByQq]
 * @param {(db:any, uid:string) => object|undefined} [deps.findPersonByBili]
 * @param {any} [deps.db]                 传给上面两个查询函数的库句柄
 * @param {(channelId:string) => string} [deps.douyinIdentityOfChannel] 抖音那支要的游标反查
 * @returns {string}
 */
export function relaySenderIdOf(session, deps = {}) {
	const channelId = String(session?.channelId ?? '');
	if (channelId === '') return '';
	const [kind, id] = splitChannelId(channelId);
	if (kind === 'private') {
		const person = deps.findPersonByQq?.(deps.db, id);
		return person?.qq_uin ? `qq:${person.qq_uin}` : '';
	}
	if (kind === 'bili') {
		const person = deps.findPersonByBili?.(deps.db, id);
		return person?.bili_uid ? `bili:${person.bili_uid}` : '';
	}
	if (kind === 'douyin') {
		// 抖音的 channel_id 是昵称（`douyin:<昵称>`），**不是身份** —— 昵称能改、能撞名。
		// 真实身份要从游标反查（`douyin.conv.<sha1(昵称)>` 里的 identity）。
		const identity = String(deps.douyinIdentityOfChannel?.(channelId) ?? '').trim();
		return /^douyin:\d+$/.test(identity) ? identity : '';
	}
	return '';
}

/** 内部 channel 名（memory.channel / 会话上下文用）。 */
export function sessionChannelOf(channelId) {
	const ext = parseExtChannelId(channelId);
	if (ext) return ext.chatType === 'group' ? 'ext-group' : 'ext-private';
	const [kind] = splitChannelId(channelId);
	if (kind === 'bili') return 'bili-private';
	if (kind === 'douyin') return 'douyin-private';
	if (kind === 'douyin-group') return 'douyin-group';
	return kind === 'group' ? 'qq-group' : 'qq-private';
}

/** 通道 id → 给人看的平台名（跨平台注入时标明「这句是在哪儿说的」）。 */
export function platformLabelOf(channelId) {
	// 桌面端先认原始 channelId：sessionChannelOf('dsh') 会落到 'qq-private'（它只按
	// bili / douyin / group 前缀分流），所以以前那个 `kind === 'dsh'` 分支永远不命中。
	// 这里不去改 sessionChannelOf —— 它还用来判「是不是群 / 是不是私聊」，动它会牵一片。
	if (String(channelId ?? '') === 'dsh') return 'DSH 桌面端';
	const kind = sessionChannelOf(channelId);
	if (kind === 'bili-private') return 'B站私信';
	if (kind === 'douyin-private') return '抖音私信';
	if (kind === 'douyin-group') return '抖音群';
	if (kind === 'ext-group') return '外部平台群聊';
	if (kind === 'ext-private') return '外部平台私聊';
	if (kind === 'qq-group') return 'QQ 群';
	return 'QQ 私聊';
}

/**
 * 这一轮的消息是从哪儿发来的（#78）。
 *
 * 🔴 不能用「会话绑定的通道」推断：会话合并之后 B站/抖音私信都并进了 QQ 会话，
 *    boundChannel 永远是 QQ ⇒ DSH 里打的字会被说成 QQ。权威来源有两个：
 *    ① `desktop`：宿主在 DSH 界面里打字的轮次（beginTurn 的 desktop 标志）；
 *    ② 这一轮的 channelId：B站 / 抖音 / 群 是从哪个通道进来的。
 *
 * @param {{desktop?: boolean, channelId?: string}} o
 * @returns {string} 例如「QQ 私聊」「DSH 桌面端」
 */
export function sourceLabelOf({ desktop = false, channelId = '' } = {}) {
	if (desktop === true) return 'DSH 桌面端';
	return platformLabelOf(channelId);
}

/** 是不是群聊（QQ 群 / 抖音群 / 外置平台群）。 */
export function isGroupChannelId(channelId) {
	const s = String(channelId ?? '');
	return s.startsWith('group:') || s.startsWith('douyin-group:') || parseExtChannelId(s)?.chatType === 'group';
}

/** 支持持久会话的平台通道列表（单一来源）。 */
export const SESSION_CHANNELS = ['qq', 'bili', 'douyin', 'ext'];

/** 合法聊天 channelId 前缀正则（单一来源）。 */
export const CHANNEL_ID_RE = /^(private|group|bili|douyin|douyin-group|ext):./;

/** 内部 sessionChannel 名（sessionChannelOf 返回值）是不是群聊。 */
export function isGroupSessionChannel(ch) {
	return ch === 'qq-group' || ch === 'douyin-group' || ch === 'ext-group';
}

/** 群聊小结记在谁名下：QQ 群是 group:<群号>，抖音群是 group:douyin-group:<群名>。 */
export function groupOwnerOf(channelId) {
	const s = String(channelId ?? '');
	return s.startsWith('group:') ? s : `group:${s}`;
}

/**
 * 写入 Map 并限制最大条目数。已有 key 先删再写，刷新 LRU/FIFO 顺序；
 * 超出 max 时按插入顺序淘汰最旧键。
 * @param {Map<any, any>} map
 * @param {any} key
 * @param {any} value
 * @param {number} [max]
 */
export function setBounded(map, key, value, max = 500) {
	if (map.has(key)) map.delete(key);
	map.set(key, value);
	while (map.size > max) {
		const oldest = map.keys().next().value;
		if (oldest === undefined && !map.has(undefined)) break;
		map.delete(oldest);
	}
	return map;
}

/** 限制 Map 最大条目数，超出时按插入顺序淘汰最旧键。 */
export function capMap(map, max) {
	while (map.size > max) {
		const oldest = map.keys().next().value;
		if (oldest === undefined && !map.has(undefined)) break;
		map.delete(oldest);
	}
	return map;
}

/** 限制 Set 最大条目数，超出时按插入顺序淘汰最旧值。 */
export function capSet(set, max) {
	while (set.size > max) {
		const oldest = set.values().next().value;
		if (oldest === undefined && !set.has(undefined)) break;
		set.delete(oldest);
	}
	return set;
}

/** 可选宿主服务：先 ctx.get（不触发未声明 inject 的告警），再退回属性访问。 */
export function service(ctx, name) {
	try {
		const v = typeof ctx.get === 'function' ? ctx.get(name) : undefined;
		if (v !== undefined && v !== null) return v;
	} catch { /* 往下 */ }
	try { return ctx[name] ?? null; } catch { return null; }
}

/** 群消息行里的说话人标注：主人加「（主人）」后缀，其余原样。masterQq 为空串时谁都不标。 */
export function masterTagOf(userId, masterQq) {
	const m = String(masterQq ?? '');
	return m !== '' && String(userId) === m ? '（主人）' : '';
}

/** qq.deliveryMode 归一：只认 steer，其余（非法值 / 老配置缺键）一律 followup。 */
export function normalizeDeliveryMode(value) {
	return value === 'steer' ? 'steer' : 'followup';
}

/**
 * 这一轮的 turns 槽是不是「刚 turn/start、消息来源尚未落定」的空槽（#534 fail-closed 单一判据）。
 * 桌面打字轮（dshTyped === true）的 channelId 同样为 null，但来源已确定为桌面端，不算空槽。
 *
 * @param {any} liveTurn
 * @returns {boolean}
 */
export function isAwaitingTurnSource(liveTurn) {
	return liveTurn !== undefined && liveTurn !== null && liveTurn.dshTyped !== true && !liveTurn.channelId;
}

/**
 * 统一解析某会话当前有效的 channelId（#534 fail-closed + #525 桌面打字回退的唯一判据）。
 * 顺序：非桌面打字的活跃轮（空槽返回 ''，有通道返回该通道）→ 未过期 sessions → 活跃 chat_session 行。
 *
 * @param {{ liveTurn?: any, session?: any, row?: any, requireActiveStatus?: boolean }} [opts]
 * @returns {string}
 */
export function resolveTurnChannel({ liveTurn = undefined, session = undefined, row = undefined, requireActiveStatus = false } = {}) {
	if (liveTurn !== undefined && liveTurn !== null && liveTurn.dshTyped !== true) {
		return liveTurn.channelId ? String(liveTurn.channelId) : '';
	}
	if (session !== undefined && session !== null && session.expiredAtTurnEnd === undefined) {
		return session.channelId ? String(session.channelId) : '';
	}
	if (row !== undefined && row !== null) {
		if (requireActiveStatus && row.status !== 'active') return '';
		if (!requireActiveStatus && row.status !== undefined && row.status !== 'active') return '';
		return row.channel_id ? String(row.channel_id) : '';
	}
	return '';
}

/**
 * 当前活跃轮是否属于「不能被本消息插队/覆盖」的外来轮（#515 / #534 统一守卫）。
 *
 * @param {any} activeTurn
 * @param {string} channelId
 * @param {{ blockDshTyped?: boolean, blockProactive?: boolean, blockFromUs?: boolean }} [opts]
 * @returns {boolean}
 */
export function isForeignActiveTurn(activeTurn, channelId, { blockDshTyped = true, blockProactive = false, blockFromUs = false } = {}) {
	if (activeTurn === undefined || activeTurn === null) return false;
	if (blockDshTyped && activeTurn.dshTyped === true) return true;
	if (blockProactive && activeTurn.proactive === true) return true;
	if (blockFromUs && activeTurn.fromUs === true) return true;
	if (!blockDshTyped && activeTurn.dshTyped === true) return false;
	return Boolean(activeTurn.channelId) && activeTurn.channelId !== channelId;
}
