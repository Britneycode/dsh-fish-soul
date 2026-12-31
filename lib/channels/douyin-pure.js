import { createHash } from 'node:crypto';
import { parseTime } from './vendor/douyin-bridge/douyin-util.mjs';
import { parseSingleConversation } from '../douyin-conversation.js';

export const DOUYIN_HOME = 'https://www.douyin.com/';
/**
 * 抖音私信/群聊身份：一键回退开关。
 *
 * 现在有真正的身份机制了（会话 ID + 自己的 uid → 推出对端，见 douyin-conversation.js），
 * 所以这里**关闭**。身份是否可用不再靠这个常量，而是按证据判断：
 * 不知道自己的 uid、或某次读取拿不到会话 ID，都会就地拒绝处理/发送（见 identityReady）。
 *
 * 留这个开关是为了出事时能立刻退回「全停」而不用改逻辑 —— 设成 true 就恢复成
 * 之前那种「私信一律隔离、不处理不发送」的保守状态。
 */
export const DOUYIN_IDENTITY_BLOCKED = false;

export const errText = (e) => String(e instanceof Error ? e.message : e);
export const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex');

/**
 * 媒体地址的稳定键：同一张图跨轮询算出同一个键，不同的图算出不同的键。
 *
 * 抖音图片 CDN 的地址带**会变的签名参数**（?sign=…），直接比地址会把同一张图
 * 判成不同；`messageFingerprint` 早就用「取 /obj/ 之后、去查询串、留尾 60 字符」
 * 这一招。抽成独立函数：判重路径与指纹路径用同一套归一口径。
 *
 * DOM 路的图片是 base64 内嵌本体（data:…），没有 /obj/ —— 按「长度 + 头部片段」
 * 取键：同一张图逐字节一致（键相同），不同的图头部就不同（键不同），
 * 而且不用哈希整段本体（1.5MB 的 data: 串逐条哈希太贵）。
 *
 * @param {string} src 媒体地址（data: 本体或 CDN 地址）
 * @returns {string} 稳定键（空串 = 没有可用地址）
 */
export function mediaKeyOf(src) {
	const s = String(src ?? '');
	if (s === '') return '';
	if (s.startsWith('data:')) return `data:${s.length}:${sha1(s.slice(0, 512)).slice(0, 16)}`;
	const i = s.indexOf('/obj/');
	return (i >= 0 ? s.slice(i) : s).split('?')[0].slice(-60);
}

/** 会话列表里的时间（"03:27" / "5分钟前" / "昨天" / "10月16日"）→ 毫秒，认不出返回 0。 */
export function convTimeMs(s, now = new Date()) {
	const t = String(s ?? '').trim();
	const m = /^(\d{1,2}):(\d{2})$/.exec(t);
	if (m) {
		const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m[1]), Number(m[2]));
		if (d.getTime() > now.getTime() + 60_000) d.setDate(d.getDate() - 1);
		return d.getTime();
	}
	return Date.parse(parseTime(t, now) || '') || 0;
}

/** 抖音私信里一条消息的指纹（对比窗口用）：谁发的 + 正文 + 媒体（图片地址去掉会变的签名参数）。 */
export function messageFingerprint(m) {
	// 分享卡片按平台作品 ID 认：DOM 路只拿得到作者名，同作者的两张不同卡片会撞成同一个指纹。
	// 保留 me/peer 这一维（null 与 false 同按对方算，和下面的规则一致）。
	const card = String(m?.shareAweme ?? '').trim();
	if (card !== '') return sha1(`card|${m?.fromMe === true ? 'me' : 'peer'}|${card}`).slice(0, 16);
	const media = m?.media ?? {};
	let src = String(media.data || media.src || '');
	if (src.startsWith('data:')) src = sha1(src).slice(0, 16);
	else {
		const i = src.indexOf('/obj/');
		src = (i >= 0 ? src.slice(i) : src).split('?')[0].slice(-60);
	}
	// 🔴 表情名是**派生信息**，不是身份：`resolveEmojiNames` 在表情面板打不开时第一轮拿不到名字，
	//    下一轮补上 —— 名字一进指纹，同一条表情就换一个 ID，照样重复入库（#286 真机报的就是表情）。
	//    所以只在 src 为空（没有本体）时才拿名字当兜底身份。
	const nameKey = src === '' ? String(media.name ?? '') : '';
	return sha1([m?.fromMe ? 'me' : 'peer', String(m?.text ?? '').trim().slice(0, 120), m?.type ?? '', src, nameKey, m?.shareAweme ?? ''].join('|')).slice(0, 16);
}

/**
 * 这次读到的消息（旧 → 新）里，哪些是上次窗口之后新来的。
 * 对齐办法：在这次的列表里找上次窗口最后几条（最多 3 条）连续出现的位置，之后的就是新的；
 * 对不上（中间来了 20 条以上，窗口整个滚走了）就把末尾不在上次窗口里的那一段当新的（调用方再限条数）。
 * @param {string[]} prev 上次的指纹窗口
 * @param {string[]} cur 这次的指纹
 * @returns {number} 新消息从 cur 的哪个下标开始（cur.length = 没有新消息）
 */
export function newFrom(prev, cur) {
	if (!Array.isArray(prev) || prev.length === 0) return 0;
	// 🔴 尾部对齐前先处理「同一句话连发」这个坑：
	//    指纹只含（谁 + 文字 + 类型 + 媒体），连发三条一模一样的话 → 三个相同指纹。
	//    纯按位置匹配尾部时，`prev=[在] cur=[在,在]` 会匹配到**最后一个** `在`，
	//    得出「没有新消息」—— 于是对方连发的第二句永远收不到（真机里很常见）。
	//    正确判据是**数量差**：同指纹的条数多了几条，就是新来了几条。
	const prevCount = new Map();
	for (const h of prev) prevCount.set(h, (prevCount.get(h) ?? 0) + 1);
	const curCount = new Map();
	for (const h of cur) curCount.set(h, (curCount.get(h) ?? 0) + 1);
	let grown = 0;
	for (const [h, n] of curCount) grown += Math.max(0, n - (prevCount.get(h) ?? 0));
	// 新增条数 >= 尾部匹配能解释的条数时，按「末尾 grown 条是新的」算：
	// 这样连发场景不会因为对齐到最后一个而漏掉。
	const byPosition = (() => {
		const tail = prev.slice(-3);
		for (let L = tail.length; L >= 1; L--) {
			const want = tail.slice(-L);
			for (let j = cur.length - 1; j >= L - 1; j--) {
				let ok = true;
				for (let k = 0; k < L; k++) if (cur[j - k] !== want[want.length - 1 - k]) { ok = false; break; }
				if (ok) return j + 1;
			}
		}
		return null;
	})();
	if (grown > 0 && (byPosition === null || cur.length - byPosition < grown)) {
		// 位置对齐算出的「新消息条数」少于真实新增条数 → 说明被同指纹吞了，用数量差修正
		return cur.length - grown;
	}
	if (byPosition !== null) return byPosition;
	const known = new Set(prev);
	const i = cur.findIndex((h, idx) => !known.has(h) && cur.slice(idx).every((x) => !known.has(x)));
	return i < 0 ? cur.length : i;
}

/**
 * 每个指纹在列表里是第几次出现（从 0 数）：['a','b','a','a'] → [0,0,1,2]。
 * 拼进没有 seq 的 messageId，让连发的同一句话 ID 不同（否则网关按 ID 去重会吞掉后几条）。
 * @param {string[]} prints
 * @returns {number[]}
 */
export function occurrenceIndexes(prints) {
	const seen = new Map();
	return (prints ?? []).map((p) => {
		const n = seen.get(p) ?? 0;
		seen.set(p, n + 1);
		return n;
	});
}

/**
 * 媒体消息（图片 / 表情 / 视频）有没有能当稳定键的源（data: 本体或图片地址）。
 * 文本 / 分享卡片 / 没抓到源的媒体返回 false —— 那些走时间或卡片自己的路。
 */
export function hasStableMediaSource(m) {
	const t = String(m?.type ?? '').trim();
	if (t !== 'image' && t !== 'emoji' && t !== 'video') return false;
	return String(m?.media?.data || m?.media?.src || '') !== '';
}

/**
 * 一条入站消息的「时间 + 去重 ID」。
 *
 * 入库去重键是 `UNIQUE(channel_id, message_id)` + `INSERT OR IGNORE`，所以 ID 必须满足
 * 两个互相拉扯的要求：
 *
 *   · **同一条消息重复读** ⇒ 同一个 ID（否则每次轮询都新入库一遍，重复回复 + 烧 token）
 *   · **同一个人后来又说了同样的话 / 又发了同一张图** ⇒ 不同的 ID（否则第二句被吞，等于失联）
 *
 * 所以分级，越靠前越准：
 *   ① 有 `seq`（接口路，平台序号）        → `s<seq>`
 *   ② 分享卡片有作品 ID（跨轮询稳定、跨卡片唯一） → `c<作品ID>-<occ>`
 *   ③ 媒体消息有源（图片/表情/视频，指纹里已含归一化后的源） → `<指纹>-<occ>`
 *   ④ 有平台时间（接口路本来有；DOM 路现在从气泡文字反解） → `<指纹>-<timeMs>-<occ>`
 *   ⑤ 两者都没有（极少）                  → `<指纹>-<自然日>-<occ>`
 *
 * ⚠️ ③ 为什么媒体 ID 不能掺时间：DOM 路的「时间」是从气泡上「刚刚 / N 分钟前」反解的，
 *    而「刚刚」那一档返回的是**当前时刻**，每轮询一次就变一个值（#286 真机：同一张表情
 *    入库 8 次、每行 ID 里的时间戳都差几秒）。指纹里的媒体源（data: 本体 hash / URL 截
 *    `/obj/` 后去掉签名参数）跨轮询逐字节稳定，所以用「指纹-occ」当身份。
 *
 *    `occ`（同指纹在**本次读到的列表**里第几次出现）在这里是安全的：正常轮询下
 *    `newFrom` 只把真正的新消息放进 fresh，同一条消息的 `occ` 就是确定的。
 *    窗口整个对不齐时（中间来了 20+ 条）`occ` 可能变，代价是**重复入库一次**，
 *    而不是漏收 —— 而且那条路本来就会记 gap 提示给用户。
 *    「重复只是烦，漏回是失联」是这里的取舍依据。
 *
 *    ⚠️ ④→⑤ 别降级：那会让「同一天说两次『在』」第二句收不到。
 *
 * @param {object} m 入站消息（可能带 `time` / `seq`）
 * @param {{occ?: number, fallbackTime?: number, dayKey?: string}} ctx
 * @returns {{timeMs: number, messageId: string}}
 */
export function messageIdFor(m, { occ = 0, fallbackTime = Date.now(), dayKey = '' } = {}) {
	const print = messageFingerprint((m?.type || m?.isText || m?.kind === 7) ? { ...m, type: m.type ?? 'text' } : m);
	const rawTime = Number(m?.time);
	const hasTime = rawTime > 1e12 || rawTime > 1e9;
	const timeMs = rawTime > 1e12 ? rawTime : rawTime > 1e9 ? rawTime * 1000 : fallbackTime;
	const seq = String(m?.seq ?? '').trim();
	const day = dayKey || new Date().toISOString().slice(0, 10);
	// 分享卡片提到最前：DOM 路的「时间」是从「刚刚 / N 分钟前」反解出来的，每轮询一次就变一个值，
	// 拿它当 ID 等于 UNIQUE(channel_id, message_id) 完全失效（真机：一张卡入库 13 次、回了 13 遍）。
	// 作品 ID 跨轮询稳定、跨卡片唯一，比 seq 还准（DOM 路本来就没有 seq）。
	const card = String(m?.shareAweme ?? '').trim();
	// 媒体同病同修（#286）：没 seq 的图片 / 表情走的也是反解时间，同一张表情入库 8 次。
	// 指纹里的媒体源（data: 本体 hash / URL 去签名参数）跨轮询稳定 ⇒ 用「指纹-occ」，时间不进 ID。
	const media = card === '' && seq === '' && hasStableMediaSource(m);
	const messageId = card !== ''
		? `c${card}-${occ}`
		: seq !== ''
			? `s${seq}`
			: media
				? `${print}-${occ}`
				: hasTime
					? `${print}-${timeMs}-${occ}`
					: `${print}-${day}-${occ}`;
	return { timeMs, messageId };
}

/**
 * #337 fail-fast 判据：这条发送错误是不是「进不去会话 / 认不出会话身份」这类**结构性失败**。
 *
 * 发送驱动（sendDM / sendImage / sendEmoji / ensureTargetChat）进不去目标会话时
 * 返回的错误文案。第一段遇上，后面每段都走同一条进会话路径、必然同样失败，
 * 所以 send() 见到这类错误就放弃整轮（不再逐段重试 7 分钟）。
 *
 * 文案是 vendored 的 douyin-dm.mjs 自己抛的（仓库内可控），集中在这一处判、测试钉住。
 * 风控吞消息（动作做了但回读没看见）不在这列 —— 那种不是「进不去」，不该中断后续段。
 */
export function cannotEnterChat(error) {
	const e = String(error ?? '');
	return e.includes('进不去')
		|| e.includes('打不开私信面板')
		|| e.includes('确认不了当前会话')
		|| e.includes('不是目标会话')
		|| e.includes('不敢发')
		|| e.includes('拿不到会话 ID');
}

/**
 * 这个会话是不是群聊：接口里的会话类型 = 2、会话 ID 不是单聊的 0:1:xxx:yyy 形状、
 * 对方的消息来自两个以上不同的人，或者设置页「抖音群聊」里填了这个会话名。
 */
export function isGroupConversation(msgs, { name = '', groups = [] } = {}) {
	if (groups.includes(String(name).trim())) return true;
	const peers = new Set();
	for (const m of msgs ?? []) {
		if (!m) continue;
		if (Number(m.convType) === 2) return true;
		const cid = String(m.convId ?? '');
		if (cid !== '' && /^\d+:\d+:/.test(cid) && !/^0:1:/.test(cid)) return true;
		// 这里用 !== true 而不是 === false：这个函数是纯函数，输入可能没有 fromMe 字段
		// （DOM 路构造的对象 / 测试直接造的）。群聊判定要数「有几个人」，未知按对方算
		// 才安全 —— 少算会把群当单聊（走错路径永远读不到），多算只是多一个 peer。
		if (m.fromMe !== true) {
			// 🔴 只认 ID，**不认昵称**：DOM 路补的媒体消息没有 senderId、只有 senderName，
			//    拿昵称当「一个人」会把「同一个人 + 他的昵称」数成两个 peer → 单聊被误判成群
			//    （真机见过：会话「某人」的游标被写成 group: true，从此走群聊路径读，永远读不到）。
			const who = String(m.senderId || m.secUid || '');
			if (who !== '') peers.add(who);
		}
	}
	return peers.size >= 2;
}

/**
 * 推送帧能不能处理：**这一帧该入库，还是该丢掉**。
 *
 * 抽成纯函数是因为这是「消息凭空消失」的唯一入口 —— 以前它写在
 * `consumePushFrames` 里、两行静默 `continue`，没有任何测试能碰到，
 * 于是 v0.15.34 上线后真机上「uid 和 convId 都解出来了、消息就是不回复」
 * 查了很久才定位到这两行。
 *
 * @param {{identity?: string, name?: string, convId?: string, selfUidCount?: number}} p
 * @returns {{ok: true, name: string} | {ok: false, reason: string, stat: string, message: string}}
 */
export function pushFrameVerdict({ identity = '', name = '', convId = '', selfUidCount = 0 } = {}) {
	if (String(identity).trim() === '') {
		return {
			ok: false,
			reason: 'noIdentity',
			stat: 'droppedNoIdentity',
			message: `推送帧解不出会话身份（convId=${convId || '空'}，已知 selfUid 数=${selfUidCount}）——还不知道自己是谁，这批消息处理不了`,
		};
	}
	if (String(name).trim() === '') {
		// 昵称只用于「按名字打开会话」，不是身份。
		// 轮询路在已打开的会话上会卡住读超时 → 学不到昵称 → 推送路以前就死等，
		// 两边互等 ⇒ 消息永远进不来。所以至少要能看见「在等什么」。
		//
		// ⚠️ `stat` 是「真丢掉时记在哪个账上」，不是「调用方一定记这个账」：
		//    接线层现在**先攒着**（见 `parkPushFrame`），只有攒到过期还学不到昵称
		//    才真的记进 `droppedNoName`。
		return {
			ok: false,
			reason: 'noName',
			stat: 'droppedNoName',
			message: `推送帧缺昵称映射（identity=${identity}）——先攒着等轮询路读到这个会话`,
		};
	}
	return { ok: true, name: String(name) };
}

/**
 * 用消息正文去会话列表的预览里反查「这是谁的会话」—— 推送路缺昵称时唯一的证据来源。
 *
 * 抽成纯函数是为了把**「什么时候算认出来了」**说清楚：
 *
 *   · 必须**唯一命中**。两行预览都包含这句话时返回 ''（宁可这批消息先不收，
 *     也不能把消息记到别人名下 —— 记错人比晚收严重得多）。
 *   · 先用**最长**的那条文本匹配：对方只发「好」这种单字时，短文本很容易
 *     撞上别的会话的预览（「好的」「好像」…），长文本区分度高。
 *   · 空名字 / 空预览的行不参与匹配。
 *
 * `matchConversationByPreviewDetailed` 是它的带原因版本（认不出时能说清是
 * 「撞名」还是「零命中」）—— 推送路 park 时要把原因写进日志。
 *
 * @param {Array<{name?: string, preview?: string}>} rows 会话列表（DOM 里读的）
 * @param {string[]} texts 帧里「对方发的」消息正文
 * @returns {string} 会话名，认不出返回 ''
 */
export function matchConversationByPreview(rows, texts) {
	return matchConversationByPreviewDetailed(rows, texts).name;
}

/**
 * 预览反查的**带原因**版本（`matchConversationByPreview` 的底座，别复制它的逻辑）。
 *
 * reason 取值：
 *   · `matched`   —— 唯一命中，name 是那个会话名
 *   · `ambiguous` —— 多行预览都命中（**撞名**）：宁可漏收也不认错
 *   · `noHit`     —— 没有一行命中（**零命中**）
 *   · `noText`    —— 帧里没有可匹配的正文
 *   · `noRows`    —— 会话列表是空的
 *
 * @param {Array<{name?: string, preview?: string}>} rows 会话列表（DOM 里读的）
 * @param {string[]} texts 帧里「对方发的」消息正文
 * @returns {{name: string, reason: string}}
 */
export function matchConversationByPreviewDetailed(rows, texts) {
	const want = (texts ?? []).map((t) => String(t ?? '').trim()).filter((t) => t !== '').sort((a, b) => b.length - a.length);
	if (want.length === 0) return { name: '', reason: 'noText' };
	const list = (rows ?? []).filter((r) => String(r?.name ?? '').trim() !== '');
	if (list.length === 0) return { name: '', reason: 'noRows' };
	for (const text of want) {
		const hits = list.filter((r) => String(r.preview ?? '').includes(text));
		if (hits.length === 1) return { name: String(hits[0].name).trim(), reason: 'matched' };
		// 多行都像 → 歧义，换下一条（更短的更没区分度，所以直接放弃）
		if (hits.length > 1) return { name: '', reason: 'ambiguous' };
	}
	return { name: '', reason: 'noHit' };
}

/**
 * 群聊里这条是谁说的：有昵称用昵称（和私信里一样按名字认人，同一个人私信 / 群聊归到一起）；
 * 只有发送者 ID 就查这个群之前对上过的昵称，再不行用「群友 + ID 后四位」。
 */
export function groupSender(m, members = {}) {
	const id = String(m?.senderId || m?.secUid || '');
	const name = String(m?.senderName ?? '').trim() || (id !== '' ? String(members[id] ?? '').trim() : '');
	if (name !== '') return { userId: name, nickname: name };
	if (id !== '') return { userId: `uid:${id}`, nickname: `群友${id.slice(-4)}` };
	return { userId: '', nickname: '' };
}

/**
 * 历史上的 `douyin.selfUid` 曾被存成 JSON 字符串本身（kv 里是带引号的 "\"123\""），
 * 而消息的 senderId 是裸数字 —— 不剥引号就永远比对不上，自己的消息被当成对方发的。
 * 剥完引号还必须是纯数字：不是的（手填的昵称 / 截断值）视为没学到，走未验证路径，不拿脏值去比对。
 */
export function selfUidFromKv(raw) {
	const s = stripQuotes(String(raw ?? ''));
	return /^\d+$/.test(s) ? s : '';
}

/** 去掉首尾空白与一层成对的引号。 */
export function stripQuotes(raw) {
	return String(raw ?? '').trim().replace(/^["'](.*)["']$/, '$1').trim();
}

/** 从私信/协议/分享卡字段提取入站展示文案、图片和链接。 */
export function formatDouyinMedia(m) {
	const media = m.media ?? {};
	const images = [];
	const links = [];
	let text = String(m.text ?? '').trim();
	if (m.type === 'image') {
		const src = String(media.data || media.src || '');
		const w = Number(media.width) || 0;
		const h = Number(media.height) || 0;
		const mime = String(media.mime || media.format || media.type || '').toLowerCase();
		const looksLikeSticker = (w > 0 && h > 0 && Math.max(w, h) <= 300) || /gif|webp/.test(mime);
		const skey = String(media.skey ?? '').trim();
		if (src) images.push({ url: src, ...(looksLikeSticker ? { sticker: true } : {}), ...(skey ? { skey } : {}) });
		text = looksLikeSticker ? '【表情】' : '【图片】';
	} else if (m.type === 'emoji') {
		const n = String(media.name ?? '').trim();
		const src = String(media.data || media.src || '');
		if (src) images.push({ url: src, sticker: true });
		text = n ? `[${n}]` : '【表情】';
	} else if (m.type === 'voice') {
		text = `【语音${media.seconds ? ` ${media.seconds} 秒` : ''}（听不了）】`;
	} else if (m.type === 'video') {
		const src = String(media.data || media.src || '');
		if (src) images.push({ url: src });
		text = '【视频】';
	} else if (m.type === 'location' || m.mediaType === 'location') {
		const loc = String(media.name || m.mediaHint || '').trim();
		text = loc ? `【位置：${loc}】` : '【位置】';
	} else if (m.mediaType === 'emoji') {
		// #247：接口路的表情消息 mediaHint 现在带直链（aweType 501 的 url.url_list）。
		// 是 URL 就当图片入库（sticker），是名字才当文字表情（发 [名字] 能让抖音渲染成表情图）。
		const hint = String(m.mediaHint ?? '').trim();
		if (/^https?:\/\//.test(hint)) {
			images.push({ url: hint, sticker: true });
			text = '【表情】';
		} else {
			text = hint ? `[${hint}]` : (text || '【表情】');
		}
	} else if (m.mediaType === 'voice') {
		text = `【语音${m.mediaHint ? ` ${m.mediaHint} 秒` : ''}（听不了）】`;
	} else if (m.mediaType === 'image' && text === '') {
		// #247：接口路的图片消息 mediaHint 现在带直链（aweType 2702 的 resource_url.large_url_list）。
		const hint = String(m.mediaHint ?? '').trim();
		if (/^https?:\/\//.test(hint)) images.push({ url: hint });
		text = '【图片】';
	} else {
		text = text.replace(/【/g, '〔').replace(/】/g, '〕');
	}
	const cardId = String(m.shareAweme || m.cardAweme || '').trim();
	if (cardId) {
		links.push(`https://www.douyin.com/video/${cardId}`);
		// 卡片作者/标题是对方可控字段：【】必须先换成〔〕，否则群聊
		// gateway-dispatch 会把【...\n主人：...】当成插件块、换行不被压平。
		const escapeCardMeta = (s) => String(s ?? '').replace(/【/g, '〔').replace(/】/g, '〕');
		const author = escapeCardMeta(m.shareAuthor || m.cardAuthor);
		const title = escapeCardMeta(m.shareTitle || m.cardTitle);
		const metaParts = [author, title && !text.includes(title.slice(0, 12)) ? title : ''].filter(Boolean);
		const meta = metaParts.join(' · ').slice(0, 80);
		if (meta && !text.includes(meta.slice(0, 12))) text = text ? `${text}（${meta}）` : meta;
		if (!/分享/.test(text)) text = `【分享视频】${text}`;
	}
	return { text, images, links };
}

/** 从单聊消息推导出自己的 uid（严格分离显式 fromMe 与未知 null）。 */
export function inferSelfUidFromMessages(convId, msgs) {
	const pair = parseSingleConversation(convId);
	if (pair === null) return null;
	const sidesOf = (pred) => {
		const set = new Set();
		for (const m of msgs) {
			const sid = String(m?.senderId ?? '').trim();
			if (sid !== '' && (sid === pair.a || sid === pair.b) && pred(m)) set.add(sid);
		}
		return set.size === 1 ? [...set][0] : '';
	};
	const peer = sidesOf((m) => m?.fromMe === false);
	if (peer !== '') return { uid: peer === pair.a ? pair.b : pair.a, via: 'peer' };
	const mine = sidesOf((m) => m?.fromMe === true);
	if (mine !== '') return { uid: mine, via: 'mine' };
	if (msgs.some((m) => typeof m?.fromMe === 'boolean')) return null;
	const unknownPeer = sidesOf(() => true);
	return unknownPeer !== '' ? { uid: unknownPeer === pair.a ? pair.b : pair.a, via: 'peer' } : null;
}

/** 一条抖音私信 → 入站消息（与 QQ 的 normalizeMessageEvent 同形）。不该当消息的返回 null。群聊按发送者分人。 */
export function normalizeDouyinMessage(m, { name, timeMs, messageId, group = false, members = {}, identity = '', convId = '' }) {
	// 🔴 fromMe 是三态：true（我发的）/ false（对方发的）/ null（算不出，拿不到 selfSecUid）。
	//    这个函数是纯函数，输入也可能**没有** fromMe 字段（DOM 路 / 测试构造）——
	//    那种按「对方发的」处理（保持原有契约：不知道就当成要处理的消息）。
	//    只有**明确是自己发的**（true）才拒。注入那侧已收紧（eligible 只认 === false）。
	if (!m || m.fromMe === true || m.system || m.unsupported) return null;
	let { text, images, links } = formatDouyinMedia(m);
	if (text === '' && images.length === 0) return null;
	const refText = String(m.refText ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
	const replyId = m.refMsgId ? String(m.refMsgId) : null;
	if (group) {
		const who = groupSender(m, members);
		// 认不出是谁说的（DOM 里的媒体消息、接口没带发送者）：不能把整个群当成一个人，丢掉
		if (who.userId === '') return null;
		const senderUid = String(m?.senderId || m?.secUid || '').trim();
		const groupIdentity = /^\d+$/.test(senderUid) ? `douyin:${senderUid}` : '';
		return {
			channel: 'douyin',
			chatType: 'group',
			channelId: `douyin-group:${name}`,
			targetId: name,
			groupId: name,
			convId: convId || String(m?.convId ?? ''),
			// 🔴 身份键必须是 `douyin:<数字uid>`（2026-11-19 真机修）。
			//    网关的群消息入口按 isIdentityKey(userId) 判身份 —— 昵称 / `uid:<id>`
			//    都过不了 ⇒ 群里每条消息都被「群成员身份未确认」拒掉，一条都回不了。
			//    跟私信对齐（2026-11-10 那次「私信不用昵称」的同一条道理）：
			//    昵称可改名、可同名冒充，认出「是谁」不该靠它；昵称留在 nickname 里。
			//    `groupSender` 的 userId 是**昵称**（它是有契约的纯函数，不动它），
			//    所以身份键在这儿用**消息自己的 senderId** 拼。
			//    认不出数字 uid 的退回昵称 —— 网关会按「身份未确认」拒掉，
			//    但**不猜**：昵称不能当身份（可同名冒充）。
			userId: groupIdentity !== '' ? groupIdentity : who.userId,
			nickname: who.nickname,
			// 群聊的「会话名」是整个群，不是发言的人 —— 跟私信的语义对齐，出口不用改
			peerName: name,
			subType: '',
			messageId,
			mentioned: false,
			replyId,
			...(refText ? { refText } : {}),
			text: text.slice(0, 1000),
			images,
			links,
			timeMs
		};
	}
	// 🔴 单聊认人：只用**会话身份**（`douyin:<对方uid>`）。
	//
	//    以前这里硬编码 `userId: name`（会话名 = 抖音昵称），于是「主人是谁」靠昵称比对 ——
	//    主人一改昵称就认不出来，别人起个同名就能冒充。
	//
	//    身份键统一是 `douyin:<数字uid>`：入库前由 `normalizeDouyinIdentity` 归一
	//    （`uid:<id>` 群聊老格式、裸数字都折成这一种），所以同一个人在群里和私信里
	//    是同一行 person，不会各记一套记忆。
	//
	//    ⚠️ `channelId` **仍然按会话名**：私信面板是按名字打开会话的，
	//    改成 ID 会导致 sendDM/enterChat 全部找不到人。这两件事必须分开：
	//    认人用 ID，找会话用名字。
	// 昵称、以及单条消息的 senderId 都**不**当作身份：前者可被同名冒充，
	// 后者无法证明属于当前会话（见 docs/douyin-identity-validation.md）。
	// 拿不到会话身份时返回 null —— 上层会把这条当成「身份未验证」隔离，而不是猜一个。
	if (identity === '') return null;
	const sid = String(m?.senderId ?? '').trim();
	return {
		channel: 'douyin',
		chatType: 'private',
		channelId: `douyin:${name}`,
		targetId: name,
		groupId: null,
		userId: identity,
		nickname: name,
		// 会话名单独留一份：出口要靠它找会话，认人不能靠它。
		// 名字只作为展示信息，不能用于身份授权。
		peerName: name,
		// 会话 ID（`0:1:uidA:uidB`）—— 发送前用它校验目标，不用昵称。
		convId,
		senderId: sid,
		subType: '',
		messageId,
		mentioned: true,
		replyId,
		...(refText ? { refText } : {}),
		text: text.slice(0, 1000),
		images,
		links,
		timeMs
	};
}

/**
 * 核验用的正文归一化：剥空白、零宽字符、中英文标点后转小写。
 *
 * 回读出来的气泡文本和发出去的原文常有肉眼看不见的差别（换行变空格、
 * 全角标点被页面改过、零宽字符），直接 includes 必漏 —— 比对前先归一。
 * 空串返回 ''，调用方把它当「没东西可比」，不算命中（防止空串 includes 空串恒真）。
 */
export function normForVerify(s) {
	return String(s ?? '').toLowerCase()
		.replace(/[\s\u200B-\u200F\u202A-\u202E\u2060\uFEFF。，、！？!?～~…·,.:;:""'“”‘’「」『』()（）【】\[\]<>《》*#\-—|]/g, '');
}
