import { sleep } from '../time-util.js';
import { DouyinInbox } from '../douyin-inbox.js';
import {
	parseSingleConversation, isSingleConversation, conversationIdentity,
	senderBelongsToConversation, peerUidFromConversation, isDouyinConversationId,
	isGroupConversationId
} from '../douyin-conversation.js';
/**
 * douyin.js —— 抖音小号：专用浏览器（Edge / Chrome …，CDP 控制）+ 网页版私信渠道。
 *
 *  - 浏览器用插件自己的 profile（$DSH_HOME/fish-soul/douyin-browser/<浏览器>），和你平时用的浏览器互不影响；
 *    登录就在这个窗口里扫码，登录态留在 profile 里；
 *  - 你自己把窗口 / 标签页关了 = 暂停（不会自己再弹出来），设置页点「启动」才恢复；
 *    浏览器崩了会自动重连，最多 3 次（每次间隔 30 秒），再不行就停下等你点；
 *  - 私信没有推送：每 30–60 秒（随机）看一眼会话列表，有未读 / 有变化的会话进去读最近 20 条，
 *    和上次读到的窗口对比，只把新消息交给网关；第一次见到的会话只记基线（有未读的话补最后几条）；
 *  - 认人只能靠会话里显示的名字（网页版拿不到抖音号）；进会话读消息会把消息标成已读；
 *  - 页面结构自检（canary）：启动时 / 每 6 小时 / 连续失败 3 次后跑一遍，抖音改版认不出页面时
 *    先停掉自动回复，设置页标红，并在 QQ 上提醒主人一次。
 */
import { join } from 'node:path';
import { getKv, setKv } from '../db.js';
import { checkLogin, dmList, readDM, sendDM, sendEmoji, sendImage, drainPushFrames, setBridgeWarn, currentPeer } from './vendor/douyin-bridge/douyin-dm.mjs';
import { eventCursorOf } from './vendor/douyin-bridge/browser.mjs';
import { ensurePanel, backToList } from './vendor/douyin-bridge/douyin-panel.mjs';
import { knownEmojiNames } from './vendor/douyin-bridge/media.mjs';
import { bindDouyinEmojiStore } from './douyin-emoji-store.js';
import { canary } from './vendor/douyin-bridge/selectors.mjs';
import { shareVideoToFriend } from './vendor/douyin-bridge/douyin-share.mjs';
import {
	DOUYIN_HOME, DOUYIN_IDENTITY_BLOCKED, errText, sha1,
	convTimeMs, messageFingerprint, newFrom, occurrenceIndexes, messageIdFor,
	isGroupConversation, pushFrameVerdict, matchConversationByPreview, groupSender,
	selfUidFromKv, stripQuotes, formatDouyinMedia, inferSelfUidFromMessages,
	normalizeDouyinMessage, normForVerify, cannotEnterChat
} from './douyin-pure.js';
import { DouyinHost } from './douyin-host.js';
import {
	consumePushFrames as consumePushFramesImpl,
	learnPushNames as learnPushNamesImpl,
	parkPushFrame as parkPushFrameImpl,
	flushParkedPush as flushParkedPushImpl
} from './douyin-push-consume.js';
import { readViaHttp as readViaHttpImpl, douyinCookieText as douyinCookieTextImpl, resolveConversationList, tryHttpRead, fillGroupSenderNames } from './douyin-fastpath.js';
import { readAllConversations } from '../douyin-http-fast.js';
import { pushNameHints as pushNameHintsImpl, rememberPushName as rememberPushNameImpl } from './douyin-push-names.js';
import { guardCursorWrite, recordCursor, noteEvidenceMissing, blockByOwnership } from './douyin-cursor-ownership.js';
import { verifyFreshConv } from './douyin-fresh-conv.js';

export {
	DOUYIN_HOME, DOUYIN_IDENTITY_BLOCKED,
	convTimeMs, messageFingerprint, newFrom, occurrenceIndexes, messageIdFor,
	isGroupConversation, pushFrameVerdict, matchConversationByPreview, groupSender,
	normalizeDouyinMessage, DouyinHost
};

const POLL_TIMEOUT_MS = 3 * 60_000;
/** 一轮预算里留给收尾（结算、liveReadFailures 等）的余量。 */
const POLL_END_RESERVE_MS = 5_000;
/** 剩余预算低于这个值就不再开新会话 —— 开一个读一个都读不完，只会拖过轮询锁。 */
const MIN_READ_BUDGET_MS = 5_000;
const CANARY_EVERY_MS = 6 * 3600_000;
/**
 * 推送路「丢了一条消息」的日志节流窗口。
 *
 * 推送帧每轮都会重看同一批（未解决的丢包会一直丢），不节流就是几百行 warn。
 * 计数仍然照实累加，所以「丢了多少」查得到，只是不重复喊。
 */
const PUSH_DROP_LOG_GAP_MS = 10 * 60_000;
/** #72：自检没过 → 刷新页面自救的冷却（页面真改版时别一直刷） */
const REFRESH_COOLDOWN_MS = 10 * 60_000;
const READ_LIMIT = 20;
const MAX_READS_PER_POLL = 5;
/**
 * 每隔多久**补扫一次 DOM 会话列表**（毫秒）。
 *
 * 快路径（`get_message_by_init`）只返回「已建立会话」——**陌生人私信在另一个接口**，
 * 它根本看不见。实测 2026-11-29：一个陌生人（`用户3944399403`）发了 2 条分享，
 * 快路径的 4 个会话里没有他，而 fish-soul 因为快路径成功就**不再调 driver.list()**，
 * 于是那次私信从头到尾没人处理（soul.db 里一条记录都没有）。
 *
 * 所以定期回到 DOM 扫一次会话列表，专门捞这种人。
 * 调小的代价是每轮多一次浏览器列表读取（页面不在聊天页时还要导航，5–30 秒）；
 * 调大的代价是陌生人多等一会儿才被看见。
 */
const DOM_LIST_EVERY_MS = 3 * 60_000;
const RECENT_MS = 15 * 60_000;

// 🔴 读失败后**多久才重试**：抖音网页版私信只在首次进会话时请求接口，
// 轮询时 hook 常抓不到 → convId 空 → 读失败。如果失败不写进游标，
// 会话会永远「有变化」→ 每轮都读 → 每轮都失败 → gap 死循环。
// 失败后 5 分钟内不再重读（不是不读了，是等窗口过了 / 有真新消息再来）。
const FAIL_RETRY_MS = 5 * 60_000;
// 连续失败到这个次数后，连「有未读」也不再绕过熔断（否则恒有未读 + 恒失败 = gap 无界增长）
const FAIL_HARD_AFTER = 3;
const WINDOW_KEEP = 30;
const INJECT_ON_FIRST_READ = 3;
/**
 * 推送路「缺昵称」的帧最多攒多久。
 *
 * 陌生人第一次发私信时推送路拿不到昵称（`douyin.name.<identity>` / 游标里都没有），
 * 而轮询路要等下一轮才可能读到那个会话。以前这些帧直接丢掉，于是「两边互等 ⇒
 * 消息永远进不来」。现在先攒在内存里，轮询路学到昵称就补入库。
 *
 * 有时限：超时还是学不到就真丢（记账 + 留痕），不能无限攒。
 */
const PARKED_TTL_MS = 10 * 60_000;
/** 攒的会话数上限（陌生人批量发私信时别把进程内存撑爆）。 */
const PARKED_MAX_CONVS = 20;
/** 单个会话最多攒多少条（更早的丢，记账）。 */
const PARKED_MAX_MESSAGES = 50;
/**
 * 「读失败」计数多久没再被碰过就算孤儿。
 *
 * 会话改名 / 老版本 key 格式不同 / 手动清过 kv 之后，`douyin.fails.*` 会留下
 * 没有对应游标的计数，面板于是误报「1 个会话上次读取失败」。
 * 但**不能**只看「有没有游标」：从没读成功过的陌生人会话本来就没有游标，
 * 那正是要重试的对象。所以按时间判 —— 一小时没动静的才算孤儿。
 */
const ORPHAN_FAIL_TTL_MS = 60 * 60_000;

/** 真正的页面驱动（测试里换成假的）。 */
function pageDriver(host) {
	const b = () => {
		if (!host.running) throw new Error('抖音浏览器没在运行');
		return host.browser;
	};
	let readSince = 0;   // 进会话**之前**的事件序号（重取当前会话时用它限定窗口）
	return {
		checkLogin: async () => (await checkLogin(b())).loggedIn === true,
		list: () => dmList({ browser: b(), limit: 30 }),
		read: (name, options = {}) => { readSince = eventCursorOf(b()); return readDM({ browser: b(), uname: name, limit: READ_LIMIT, ...options }); },
		readSince: () => readSince,
		freshConvId: () => currentPeer({ browser: b(), since: readSince }),
		// expectConvId：发送前用它校验「当前打开的会话确实是目标会话」。
		// 昵称只能用来找会话，不能用来确认身份。
		sendText: (name, text, expectConvId, opts) => sendDM({ browser: b(), text, uname: name, expectConvId, ...opts }),
		sendImage: (name, file, expectConvId, opts) => sendImage({ browser: b(), file, uname: name, expectConvId, ...opts }),
		sendEmoji: (name, emoji, expectConvId, opts) => sendEmoji({ browser: b(), name: emoji, uname: name, expectConvId, ...opts }),
		// 已知的表情名（给提示词用）。被动攒的：只有读完私信发现有不认识的表情才会去抓面板，
		// 所以刚起来时可能是空的 —— 调用方按空处理
		emojiNames: (limit) => knownEmojiNames(limit),
		// 自检前先把私信面板打开 —— conversationItem 只在面板开着时才渲染，
		// 页面停在推荐首页时它必然是 0（ensurePanel 幂等：已开着直接返回）。
		ensurePanel: () => ensurePanel(b()),
		// 发完退回会话列表：抖音对「已打开的会话」不发新请求 ⇒ 下次发送拿不到会话 ID，
		// 只能退回 first-item（列表第一项）⇒ 停在 A 却要发给 B 时认错人。
		// 详见 douyin-panel.mjs 的 backToList 注释。
		backToList: () => backToList(b()),
		canary: () => canary(b())
	};
}

/**
 * 私信轮询渠道。onMessage(m) 收到的是归一化后的入站消息，回不回由网关决定。
 */
export class DouyinChannel {
	/**
	 * @param {object} deps
	 * @param {DouyinHost} deps.host
	 * @param {ReturnType<typeof pageDriver>} [deps.driver]
	 * @param {(key: string, text: string|null) => void} [deps.notify]
	 * @param {[number, number]} [deps.pollRangeMs]
	 * @param {[number, number]} [deps.typingMs] 打字延迟（基础下限 / 上限）
	 */
	constructor({ host, db, getConfig, log, onMessage, notify, driver, diag, http, pollRangeMs = [30_000, 60_000], typingMs = [1500, 3000], firstPollMs = 5000 }) {
		this.host = host;
		this.db = db;
		this.getConfig = getConfig;
		this.log = log ?? (() => {});
		this.onMessage = onMessage;
		// #346：表情名映射从 kv 读回（重启不丢），新学到的增量写回；桥内关面板失败走这里留痕。
		bindDouyinEmojiStore(db);
		setBridgeWarn((msg) => this.log('warn', msg));
		this.inbox = new DouyinInbox(db, diag);
		this.drainingInbox = false;
		/**
		 * 纯 HTTP 客户端（DouyinHttp）：私信快路径要用它的 cookie jar。
		 * 没注入时快路径自动跳过（`douyinCookieText()` 返回空）⇒ 一切照旧走浏览器。
		 */
		this.http = http ?? null;
		this.notify = notify ?? (() => {});
		this.driver = driver ?? pageDriver(host);
		// 给「这一轮预算用完 / 提前结束」留痕用（DiagLog 可能没接）。
		this.diag = diag ?? null;
		this.pollRangeMs = pollRangeMs;
		this.typingMs = typingMs;
		this.firstPollMs = firstPollMs;
		this.timer = null;
		this.running = false;
		this.gen = 0;
		this.polling = false;
		this.lastPollAt = 0;
		this.lastError = '';
		this.failures = 0;
		this.lastCanaryAt = 0;
		this.canaryReport = null;
		/** #72：上一次「刷新页面自救」的时间（冷却用） */
		this.lastRefreshAt = 0;
		/** 抖音改版认不出页面：自动回复先停（只记不回） */
		this.replyPaused = false;
		this.sendChain = Promise.resolve();
	}

	cfg() {
		const d = this.getConfig() ?? {};
		return { enabled: d.enabled === true, autoReply: d.autoReply === true };
	}

	get connected() {
		return this.running && this.host.running && this.host.loggedIn === true;
	}

	status() {
		return {
			running: this.running,
			// 「真的能用」= 轮询循环活着 && 浏览器在跑 && 登录态正常。
			// 🔴 单看 `running` 会误判：`pollOnce` 在 `!this.host.running` 时**直接 return
			//    且不记错误**，所以浏览器崩了/被暂停，轮询循环照样活着、`running` 仍是 true。
			//    `connected` 是那个 getter 的结果，和 QQ 的 `connected`、B站的 `loggedIn`
			//    语义对齐 —— 诊断页判这个才看得出「真的不能用」。
			connected: this.connected,
			// ⚠️ 暂停时 `host.running` 仍是 true（只是停了轮询），所以 `connected` 看不出来 ——
			//    单独给出来，让诊断页能说清「是被暂停了」而不是「没跑」。
			paused: this.host?.paused === true,
			lastPollAt: this.lastPollAt,
			lastError: this.lastError,
			replyPaused: this.replyPaused,
			canary: this.canaryReport,
			bootstrapped: getKv(this.db, 'douyin.bootstrapped', false) === true,
			inbox: this.inbox.status(),
			// 身份是否仍然被阻断。现在**按证据判断**，不是常量：
			//   有会话 ID 才算知道「这是谁的会话」，而会话 ID 要能推出对端，
			//   就得先知道自己是谁（`douyin.selfUid`）。两者缺一，继续按未验证处理。
			// 硬开关 DOUYIN_IDENTITY_BLOCKED 仍然优先 —— 它是一键回退用的保险丝。
			identityBlocked: DOUYIN_IDENTITY_BLOCKED || !this.identityReady(),
			// 给设置页显示「还差什么」，别让用户猜。
			identityState: {
				disabledByFlag: DOUYIN_IDENTITY_BLOCKED,
				knowsSelfUid: this.selfUids().length > 0,
				// 🔴 把学到的 uid **显示出来**。以前只给一个布尔值，用户无从知道
				//    这个抖音号自己是谁。插件能从任意一条私信里学到自己是谁（`learnSelfUid`），
				//    这里把结果交出去 —— 注意这是**机器人自己**的 uid，不是用户的。
				selfUids: this.selfUids(),
				// 🔴 配置错填（填了跟真实 uid 对不上的值，比如账号短号）—— 要显式报出来，
				//    否则「填了但用不上」会静默失效，用户看到的是「她不回我」，
				//    完全想不到是配置。真机踩过：填了短号 → 认领分支比对不上 → 昵称候选永远不弹。
				masterUidMismatch: this.masterUidMismatch(),
				conversationIdSupported: true
			},
			// 推送路的运行计数，用来确认它真的在跑、解出了多少帧。
			pushStats: this.pushStats ?? { runs: 0, frames: 0, stored: 0 }
		};
	}

	/**
	 * 已知的抖音表情名（给提示词用：她知道名字就能写 `[比心]` 发出去）。
	 * 空数组是正常情况——这个表要读完私信发现有不认识的表情才会去抓面板。
	 */
	emojiNames(limit = 40) {
		try { return this.driver.emojiNames?.(limit) ?? []; } catch { return []; }
	}

	start() {
		if (this.running) return;
		this.running = true;
		const gen = ++this.gen;
		void this.host.start().catch((error) => this.log('warn', `[fish-soul] 抖音浏览器启动失败：${String(error instanceof Error ? error.message : error)}`));
		const loop = async () => {
			if (!this.running || gen !== this.gen) return;
			const startedAt = Date.now();
			await this.pollOnce().catch(() => {});
			if (!this.running || gen !== this.gen) return;
			const [lo, hi] = this.pollRangeMs;
			// #247：间隔从「本轮开始」算，不是「跑完再等等」——
			// 一轮本身 1~4 分钟时，「跑完再等 30~60s」会让有效周期变成 2~5 分钟。
			const want = lo + Math.floor(Math.random() * Math.max(0, hi - lo));
			const spent = Date.now() - startedAt;
			// 下限跟着间隔缩放：生产 lo=30s ⇒ 最快 1s 后再跑；测试把间隔调到 150ms 时
			// 不能被一个固定 1000ms 的地板卡住（那会让既有 smoke 的 700ms 等待落空）。
			const floor = Math.min(1000, lo);
			this.timer = setTimeout(loop, Math.max(floor, want - spent));
			this.timer.unref?.();
		};
		this.timer = setTimeout(loop, this.firstPollMs);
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

	/**
	 * 推送路丢消息要留痕，但不能刷屏。
	 *
	 * 同一个原因 10 分钟内只写一条 warn —— 推送路每轮都会重看同一批帧，
	 * 一条未解决的丢包会变成几百行日志。计数照常累加（在 `pushStats` 上），
	 * 所以「丢了多少」仍然查得到，只是不重复喊。
	 *
	 * @param {string} reason 原因键（noIdentity / noName）
	 * @param {string} message 人话说明
	 */
	notePushDrop(reason, message) {
		this.pushDropAt = this.pushDropAt ?? {};
		const now = Date.now();
		if (now - Number(this.pushDropAt[reason] ?? 0) < PUSH_DROP_LOG_GAP_MS) return;
		this.pushDropAt[reason] = now;
		this.log('warn', `[fish-soul] ${message}`);
	}

	/** 消费推送帧（实现见 `douyin-push-consume.js`）。保持方法名 —— 测试会替换它。 */
	async consumePushFrames() {
		return consumePushFramesImpl(this);
	}
	/** 已知群会话的 convId → {name, members}（从轮询路游标里反查）。 */
	pushGroupCursors() {
		const map = new Map();
		try {
			// MINOR-2：范围扫描走主键索引（LIKE 默认大小写不敏感，用不上 kv 的主键索引 ⇒ 每轮全表扫）。
			// 上界用「douyin.conv/」（/ 的字节比 . 大 1）⇒ 只收 douyin.conv.*，
			// 顺带把 douyin.convId.* 排除掉（原来靠 NOT LIKE 排）。
			const cursors = this.db.prepare("SELECT value FROM kv WHERE key >= ? AND key < ?")
				.all('douyin.conv.', 'douyin.conv/');
			for (const r of cursors) {
				const v = JSON.parse(r.value);
				if (v?.group === true && v?.convId && v?.name) {
					map.set(String(v.convId), { name: String(v.name), members: v.members ?? {} });
				}
			}
		} catch { /* 反查失败就当没有 */ }
		return map;
	}

	/**
	 * uid → 昵称（**可信来源**）：只认轮询路游标里带 name + identity 的那一份。
	 *
	 * 推送路「预览反绑」来的名字**不在这里**（那是不可信来源，见 `pushNameHints`）——
	 * 混进来等于把「预览撞名 ⇒ 永久错绑」这条路重新打开。
	 */
	pushNames() {
		const nameByIdentity = new Map();
		try {
			// 唯一可信来源：轮询路读会话时写下的游标（带 name 和 identity，且 identity 与 convId 自洽）。
			// MINOR-2：范围扫描走主键索引（每轮推送本来要扫两遍 kv：这里 + pushNameHints 的存量名字）。
			const cursors = this.db.prepare("SELECT value FROM kv WHERE key >= ? AND key < ?")
				.all('douyin.conv.', 'douyin.conv/');
			for (const r of cursors) {
				const v = JSON.parse(r.value);
				if (v?.identity && v?.name) nameByIdentity.set(String(v.identity), String(v.name));
			}
		} catch { /* 反查失败就当没有 */ }
		return nameByIdentity;
	}

	/** 预览反绑来的昵称（不可信来源，内存 + TTL）—— 实现见 `douyin-push-names.js`。 */
	pushNameHints() {
		return pushNameHintsImpl(this);
	}

	/** 记住一个预览反绑的昵称（内存 + TTL，不落库）—— 实现见 `douyin-push-names.js`。 */
	rememberPushName(identity, name) {
		return rememberPushNameImpl(this, identity, name);
	}

	/** 推送路补昵称（实现见 `douyin-push-consume.js`）。 */
	async learnPushNames(frames, nameByIdentity, hints) {
		return learnPushNamesImpl(this, frames, nameByIdentity, hints);
	}
	/** 攒住缺昵称的帧（实现见 `douyin-push-consume.js`）。 */
	parkPushFrame(identity, convId, messages, why) {
		return parkPushFrameImpl(this, identity, convId, messages, why);
	}
	/** 补收/过期攒下的帧（实现见 `douyin-push-consume.js`）。 */
	flushParkedPush(nameByIdentity, hints) {
		return flushParkedPushImpl(this, nameByIdentity, hints);
	}
	/**
	 * 推送路存一批消息。
	 *
	 * 游标只补「这是谁 / 哪个会话」（名字不可信时只补名字），**不动** `window` / `sig` / `readAt` ——
	 * 那些是轮询路的游标语义（读到哪了）。以前这里整个覆盖成
	 * `{name, convId, identity, readAt}`，窗口和 sig 被清掉，下一轮轮询
	 * 会把同样的消息再收一遍（`newFrom` 没有窗口可用）。
	 *
	 * 🔴 `nameTrusted: false`（昵称来自「预览反绑」）时**不写游标的 convId / identity** ——
	 *    游标里的 convId 会被下一轮轮询当成固定目标，错绑于是自我固化。
	 *    名字本身照用（认人靠 identity），只是不把这个会话 ID 钉在这个昵称上。
	 *
	 * 🔴 合并后的判定顺序（PR #431 归属闸 + PR #432 昵称可信度，**冲突取更保守的一侧**）：
	 *   ① 会话 ID 争用（同一个 convId 被另一个昵称占用）⇒ **整批不入库、不写游标**；
	 *   ② 名字不可信（`nameTrusted === false`，预览反绑来的）⇒ 不写游标的 convId / identity；
	 *   ③ 有 uid 级证据（消息自带 convId 且 senderId ∈ convId 两端）⇒ 照常入库。
	 * ⚠️ ② 这一档目前**没有生产调用方**（4 个调用点传的都是可信名字，不可信名字在更上游的
	 *    `consumePushFrames` 就被 park 掉了）⇒ 纵深防御兜底；形态要求的「不可信且消息无法自证归属
	 *    ⇒ 不入库（只 park + 记一条『无法确定归属』的 warn）」等真出现调用方时再改（现在走不到）。
	 *
	 * @param {{name: string, convId: string, identity: string, messages: Array<object>, skipBefore?: number, group?: boolean, members?: object, nameTrusted?: boolean}} p
	 * @returns {number} 入库条数
	 */
	storePushMessages({ name, convId, identity, messages, skipBefore = 0, group = false, members = {}, nameTrusted = true }) {
		const selfIds = new Set(this.selfUids());
		const fresh = messages.filter((m) => m.fromMe !== true && !selfIds.has(String(m.senderId ?? '').trim()));
		if (!fresh.length) return 0;
		const normalized = [];
		// 推送路的 ID 走和轮询路同一套分级（见 messageIdFor）：seq → 平台时间 → 自然日兜底。
		// 以前这里是「没有时间就用内容指纹」—— 同一天发两次同一张表情会撞键（第二次收不到），
		// 而纯 Date.now() 又会让同一条推送重发时新入库一遍。两头的病都躲不掉。
		const dayKey = new Date().toISOString().slice(0, 10);
		const occurrences = occurrenceIndexes(fresh.map(messageFingerprint));
		for (const [i, m] of fresh.entries()) {
			// 指纹用「内容 + 推送内出现次数」：推送帧重放同一批时 occ 一致 ⇒ ID 一致（去重）；
			// 同一批里真有两张一模一样的图 ⇒ occ 递增 ⇒ ID 不同（都收得到）。
			const contentKey = messageFingerprint(m);
			const { timeMs, messageId } = messageIdFor(m, { occ: occurrences[i], dayKey });
			// 轮询路读的时候这条已经在窗口里了 → 已经收过，别重复收
			if (skipBefore > 0 && timeMs <= skipBefore) continue;
			const norm = normalizeDouyinMessage(m, { name, timeMs, messageId, group, members, identity, convId });
			if (norm !== null) { norm.idConfidence = m.seq ? 'platform' : 'heuristic'; normalized.push(norm); }
		}
		if (!normalized.length) return 0;
		const key = `douyin.conv.${sha1(name).slice(0, 16)}`;
		// 🔴 归属闸（闸②）：同一个会话 ID 被另一个昵称占用 ⇒ **整批不入库、不写游标**（更保守的一侧）。
		const pushGate = guardCursorWrite(this, { key, convId, identity, name, messages: [] });
		if (!pushGate.ok) return 0;
		// 🔴 名字不可信时**不写游标的 convId / identity**：游标里的 convId 会被下一轮轮询当成固定目标
		//    （expectConvId），错绑于是自我固化 ⇒ 一个会话 ID 被好几个昵称共用 ⇒ 一条消息落多行。
		const patch = nameTrusted === false
			? { name }
			: { name, convId, identity, ...(group ? { group: true } : {}) };
		this.inbox.record(key, this.mergeCursor(key, patch), normalized, null);
		this.markReadOk(key);
		this.pushStats.stored += normalized.length;
		return normalized.length;
	}

	/** 推送路写游标时保留轮询路那一份的窗口 / sig（只补身份字段）。 */
	mergeCursor(key, { name, convId, identity, group }) {
		let prev = null;
		try { prev = getKv(this.db, key, null); } catch { prev = null; }
		const base = prev !== null && typeof prev === 'object' && !Array.isArray(prev) ? prev : {};
		const patch = {};
		if (name !== undefined) patch.name = name;
		if (convId !== undefined) patch.convId = convId;
		if (identity !== undefined) patch.identity = identity;
		if (group === true) patch.group = true;
		return { ...base, ...patch };
	}

	/**
	 * 清掉「游标已经不在」的失败计数（孤儿）。
	 *
	 * 会话改名 / 老版本 key 格式不同 / 手动清过 kv 之后，`douyin.fails.*` 会留下
	 * 没有对应游标的计数，面板于是误报「1 个会话上次读取失败」，用户点进去什么也没有。
	 *
	 * 🔴 判据不能只是「有没有游标」：**从没读成功过的会话本来就没有游标**，
	 *    那正是要重试的对象（陌生人冷启动就是这种）。所以按时间判 ——
	 *    一小时没再被碰过的才算孤儿。
	 *
	 * 🔴 也不能按「fails 顶到上限」判（2026-12-02 复核推翻）：
	 *    那个上限（`FAIL_HARD_AFTER`）只挡 `needsVerify` 这一条 ——
	 *    会话**后来真的来了新消息**（`unread`）时，`bypass` 分支照样再读它、
	 *    照样可能再失败。所以「我们还在试它」并没有因为它失败过 3 次就停下来，
	 *    拿它当「死会话」的判据会把真在重试的会话藏掉。
	 *    唯一的真判据是时间：一小时没动静 = 我们确实不再碰它了。
	 *
	 * @returns {number} 还活着的失败会话数（面板用）
	 */
	liveReadFailures() {
		const now = Date.now();
		let live = 0;
		let rows = [];
		try { rows = this.db.prepare("SELECT key, value FROM kv WHERE key LIKE 'douyin.fails.douyin.conv.%'").all(); } catch { return 0; }
		for (const row of rows) {
			const failCount = Number(row.value);
			if (!(failCount > 0)) continue;
			const key = row.key.slice('douyin.fails.'.length);
			let hasCursor = false;
			let retryAt = 0;
			try {
				hasCursor = getKv(this.db, key, null) !== null;
				retryAt = Number(getKv(this.db, `douyin.retry.${key}`, 0) ?? 0) || 0;
			} catch { hasCursor = true; }
			const touched = Math.max(retryAt, this.lastReadAt(key));
			if (!hasCursor && touched > 0 && now - touched > ORPHAN_FAIL_TTL_MS) {
				try {
					this.db.prepare('DELETE FROM kv WHERE key IN (?, ?, ?)')
						.run(row.key, `douyin.retry.${key}`, `douyin.readAt.${key}`);
				} catch { /* 清不掉就下一轮再清 */ }
				continue;
			}
			live++;
		}
		return live;
	}

	async pollOnce() {
		if (this.polling || !this.cfg().enabled) return;
		// 一轮只给一个总预算：列表、逐会话读取、收尾都从里面扣。
		// 以前轮询锁 3 分钟、每个会话又各给 60 秒 ⇒ 5 个会话最坏 5 分钟，
		// 锁超时了读还在跑（发送会被僵尸锁挡住）。现在到点就收手。
		const deadline = Date.now() + POLL_TIMEOUT_MS;
		// 🔴 收件箱维护要排在**拿锁之前**，也要排在浏览器检查之前：
		//    读私信 hang 住时锁不放（exclusive 超时只把错误交给调用方，锁要等 fn 真收尾），
		//    锁被占着的时候 pollInner 排不上 —— 挂在它里面的回收一轮都跑不到，
		//    卡在 processing 的消息永远回收不回来（真机 2026-11-13：一条卡了 20 分钟）。
		//    浏览器没在跑时同样要维护：队列不会因为浏览器停了就不该自愈。
		this.sweepInbox();
		/**
		 * 🔴 2026-11-29：浏览器没起来**不再是硬闸门**。
		 *
		 * 原来这里是：浏览器不 running ⇒ `return` ⇒ pollInner 一次都跑不到。
		 * 快路径明明不需要浏览器（纯 HTTP 读私信），却因为这个前置检查被整个拦在外面
		 * —— 实测：鱼这边的抖音浏览器从 16:18 就没开（主人的设置是 window:visible，
		 * 要手动开），于是 `douyin.build` 标记、快路径、新节拍**一个都没生效过**，
		 * 查了半天「为什么还是慢」，实际是压根没跑。
		 *
		 * 现在：只要**有 Cookie**，就算浏览器没起来也继续往下走（pollInner 里
		 * 快路径会自己判断能不能读）。浏览器真的需要时（媒体补读 / 发送 / 自检）
		 * 再按老规矩尝试拉起并放弃本轮。
		 */
		const hasCookie = this.douyinCookieText() !== '';
		if (!this.host.running) {
			// 浏览器没在跑：不是用户暂停的就试着拉起来（崩溃重连由 host 自己管）
			if (!this.host.paused && this.host.state === 'stopped') await this.host.start();
			// 拉不起来但**有 Cookie** ⇒ 仍可走纯 HTTP 快路径，不放弃这一轮
			if (!this.host.running && !hasCookie) return;
		}
		this.polling = true;
		try {
			// 推送帧先消费，不等 pollInner。pollInner 在「已打开的会话」上会卡住
			// （抖音不发新请求，读取超时），推送路排在它后面就永远跑不到。
			await this.consumePushFrames();
			// 超时也不在这里手动放锁：exclusive 的语义是「报错给调用方，锁等 fn 真收尾」，
			// 手动放锁会让下一件事和还在读的页面并发（真机踩过）。fn 自己按 deadline 提前
			// 收手；真拖过头的强制释放 / 僵尸计数由 host.exclusive 负责。
			await this.host.exclusive('读私信', () => this.pollInner(deadline), { maxMs: Math.max(1_000, deadline - Date.now()) });
			this.lastPollAt = Date.now();
			// 只数「还活着」的失败会话：游标早就不在的孤儿计数会让面板误报
			// 「1 个会话上次读取失败」，点进去什么都没有（见 liveReadFailures）。
			const failedReads = this.liveReadFailures();
			this.lastError = failedReads ? `${failedReads} 个会话上次读取失败，等待重试；历史缺口请另行核对` : '';
			this.failures = 0;
		} catch (error) {
			this.lastError = errText(error);
			this.failures++;
			this.log('warn', `[fish-soul] 抖音私信轮询失败：${this.lastError}`);
			if (this.failures >= 3 && this.host.running && this.host.loggedIn === true) {
				this.failures = 0;
				// 自检没过会先刷新页面自救（#72），刷新 + 开面板要时间，超时给宽一点
				await this.host.exclusive('自检', () => this.runCanary(), { maxMs: 90_000 }).catch(() => {});
			}
		} finally {
			this.polling = false;
		}
	}

	/**
	 * 收件箱维护：回收卡住的 processing、过期待核实、清缺口提示。
	 *
	 * 必须在**不占锁**的地方调（pollOnce 拿锁之前）：锁被焊死时 pollInner 排不上，
	 * 挂在它里面的维护一轮都跑不到 —— 卡住的消息就永远摆在那里。
	 */
	sweepInbox() {
		try { this.inbox.reclaimStuck?.(); } catch { /* 回收失败不影响这一轮轮询 */ }
		// 设置页不再展示「私信待核实」和「私信可能遗漏」两块提示（主人要求去掉噪音），
		// 用户没法再逐条核实 ⇒ 超期的 unknown 只能自动作废，否则它会挡住整个会话；
		// 没人点「已知晓」的缺口记录也定期清掉，免得表单调增长。
		try { this.inbox.expireStaleUnknown?.(); this.inbox.pruneGaps?.(); } catch { /* 过期失败不影响这一轮轮询 */ }
	}

	async pollInner(deadline = 0) {
		/**
		 * 🔴 构建标记：每次轮询都写一次，用来确认「进程里跑的确实是打了快路径补丁的代码」。
		 *
		 * 为什么必须有：2026-11-29 早上那个延迟补丁**被插件重装静默覆盖**了，
		 * 而当时没有任何办法从外部看出来 —— 讨论了半天「为什么还是慢」，
		 * 实际代码早就回滚了。之后所有排查都先看这一个 kv：
		 *   SELECT value FROM kv WHERE key='douyin.build'
		 * 值不对就是补丁没了，别再怀疑性能。
		 */
		try { setKv(this.db, 'douyin.build', 'fastpath-2026-11-29'); } catch { /* 记不上不影响轮询 */ }
		/**
		 * ⭐ 2026-11-29：每轮开始时把快路径的批量缓存清掉。
		 *    否则上一轮抓的那批会被 8 秒窗口复用到这一轮，
		 *    「这轮刚来的消息」就被算成「上轮已经见过的」—— 那正是要修的延迟本身。
		 */
		this._httpBatch = null;
		// 快路径会话列表（实现见 `douyin-fastpath.js`）：拿到就整轮不碰浏览器。
		const list = await resolveConversationList({ ctx: this, readAllConversations, readLimit: READ_LIMIT, domListEveryMs: DOM_LIST_EVERY_MS });
		if (!list?.ok) throw new Error(list?.error || '读不到会话列表');
		/**
		 * 🔴 页面自检（canary）只在**这一轮用了浏览器**时才跑。
		 *
		 * canary 是纯 DOM 检查（`canary(browser)`），它要读页面元素。
		 * 快路径这一轮没开浏览器 ⇒ browser 是 null ⇒ 自检必然"没过" ⇒
		 * `replyPaused = true` ⇒ **自动回复被误停**，还会给主人弹一条"抖音改版了"的假警报。
		 * 实测（2026-11-29）：走快路径后第一轮就误报，自动回复停了一整轮。
		 *
		 * 所以判据从「到时间了」改成「到时间了 **且** 这轮真的开了浏览器」。
		 * 纯 HTTP 路径能读到消息，本身就说明接口没变，比 DOM 自检更强的证据。
		 */
		const usedBrowser = list?.via !== 'http';
		if (usedBrowser && (this.lastCanaryAt === 0 || Date.now() - this.lastCanaryAt > CANARY_EVERY_MS)) await this.runCanary();
		const convs = (list.conversations ?? []).filter((c) => c && String(c.name ?? '').trim() !== '');
		const bootstrapped = getKv(this.db, 'douyin.bootstrapped', false) === true;
		const now = Date.now();
		const todo = [];
		// 🔴 独立名单：**只有驱动/页面给的会话名**才算证据（快路径反查的名字是自证的）。
		const independentNames = list.independentNames instanceof Set ? list.independentNames : null;
		for (const c of convs) {
			const name = String(c.name).trim();
			const key = `douyin.conv.${sha1(name).slice(0, 16)}`;
			const st = getKv(this.db, key, null);
			const sig = `${c.time ?? ''}|${String(c.preview ?? '').slice(0, 60)}`;
			// 🔴 基线只补 sig，**不能**把已有的 identity / convId 覆盖掉：
			//    那会让「已经验证过的会话」退回未验证，下一轮又被强制重读。
			if (!bootstrapped) { setKv(this.db, key, { ...(st ?? {}), name, sig, window: st?.window ?? [] }); continue; }
			const unread = Number(c.unread) > 0 || c.unread === true;
			const t = convTimeMs(c.time);
			const changed = st === null || st.sig !== sig;
			const recent = t === 0 ? changed : now - t < RECENT_MS;
			// 🔴 读失败熔断：上一次读失败后，5 分钟内**不再重读**。
			//    没有这行的话，失败的会话永远 changed → 每轮重试 → gap 死循环。
			//    有真新消息（unread）**绕过熔断** —— 熔断只挡「无事硬读」，
			//    不能连真消息都挡掉（那会变成「读失败后永远收不到」）。
			//
			//    ⚠️ 但 unread 绕过必须**有次数上限**：读失败时抖音往往不消未读徽标，
			//    于是「恒有未读 + 恒失败」会每轮重试、每轮插一条 gap（实测 10 轮涨 10 条，
			//    未确认的 gap 永久保留 → 设置页被同一个会话刷满）。
			//    连续失败到 FAIL_HARD_AFTER 次后，连 unread 也一起熔断，等窗口过了再试。
			const failedAt = this.lastReadFailedAt(key);
			const fails = this.readFailCount(key);
			const failedRecently = failedAt > 0 && now - failedAt < FAIL_RETRY_MS;
			const hardFail = fails >= FAIL_HARD_AFTER;
			const bypass = unread && !(hardFail && failedRecently);
			// 🔴 **没验证过的会话必须读一次**，跟预览变没变无关。
			//
			//    陌生人第一次发私信时这里正是死角：基线（bootstrap）只记 sig 不记
			//    identity，所以下一轮 `changed` 是 false → 永远排不进 todo；新会话
			//    如果时间不新鲜（`RECENT_MS` 之外，例如 `11/04` 这种 `convTimeMs`
			//    解不出来的格式，`t` 直接是 0）也一样排不上。排不上就读不到 →
			//    没有游标 → 推送路认不出昵称 → 两边互等，消息永远进不来。
			//
			//    读成功一次就带上 identity，之后自动回到「按变化读」的正常节奏。
			//    ⚠️ 熔断仍然优先：刚失败过的先等窗口；过了窗口再试一次（5 分钟一次），
			//    否则读失败过的陌生人会话会**永远**没有出口（`changed` 也不会再变）。
			//    ⚠️ 但**必须有次数上限**：认不出单聊身份的会话（群聊、页面读不出 convId）
			//    永远验证不了，无上限的话每 5 分钟去开一次会话、插一条 gap。
			//    连续失败到 FAIL_HARD_AFTER 就停手，回到「按变化 / 有未读才读」——
			//    对方真发新消息时 unread 仍然会绕过熔断再试一次，出口不会关死。
			const verified = st !== null && String(st.identity ?? '') !== '';
			const needsVerify = !verified && !failedRecently && fails < FAIL_HARD_AFTER
				&& now - this.lastReadAt(key) > FAIL_RETRY_MS;
			if (bypass || needsVerify || (((changed && recent) || st?.needsPageRead) && !failedRecently)) todo.push({ c, name, key, st, sig, unread, independentNames });
		}
		if (!bootstrapped) {
			setKv(this.db, 'douyin.bootstrapped', true);			this.log('info', `[fish-soul] 抖音私信基线已记下（${convs.length} 个会话），之后的新消息才处理`);
			return;
		}
		// 🔴 未读多的优先，但**要轮转**：以前 `sort` 只按 unread 布尔（不稳定），
		//    8 个会话全有未读时每轮都取列表顺序前 5 个，后 3 个永远轮不到
		//    （实测 12 轮后 F/G/H 一次都没被读过）。
		//    现在按「上次读的时间」升序排 —— 最久没读的排前面，天然公平。
		todo.sort((a, b) => {
			const ua = Number(a.unread) > 0 ? 1 : 0;
			const ub = Number(b.unread) > 0 ? 1 : 0;
			if (ua !== ub) return ub - ua;
			return this.lastReadAt(a.key) - this.lastReadAt(b.key);
		});
		// 总预算扣掉收尾余量后再分给每个会话：剩余不够一个最小读取窗口就提前结束，
		// 并记一条 diag —— 「为什么这轮只读了 2 个」要能在运行日志里查到。
		const budgetEnd = deadline > 0 ? deadline - POLL_END_RESERVE_MS : 0;
		let reads = 0;
		for (const item of todo) {
			if (reads >= MAX_READS_PER_POLL) break;
			if (budgetEnd > 0 && budgetEnd - Date.now() < MIN_READ_BUDGET_MS) {
				const skipped = Math.min(todo.length, MAX_READS_PER_POLL) - reads;
				this.diag?.add('douyin-poll-budget', {
					remainingMs: Math.max(0, budgetEnd - Date.now()),
					skipped,
					reason: '这一轮时间预算用完，剩下的会话下一轮再读'
				}, 'warn');
				break;
			}
			await this.readConversation(item, budgetEnd);
			reads++;
		}
	}

	/** 设置页「抖音群聊」：认不出来的群可以手动填会话名。 */
	groupNames() {
		const g = this.getConfig?.()?.groups;
		return Array.isArray(g) ? g.map((x) => String(x).trim()).filter(Boolean) : [];
	}

	/**
	 * 我自己的抖音 uid 候选（用来从会话 ID 里挑出「对方是哪一侧」）。
	 *
	 * 来源：本地学到的数字 uid（见 `learnSelfUid`）+ 页面上能读到的 sec_uid。
	 * 数字 uid 是首选 —— 会话 ID 里存的就是数字 uid，sec_uid 只作补充。
	 * 拿不到任何候选时返回空数组，上层据此拒绝处理（不猜）。
	 */
	selfUids() {
		const out = [];
		const learned = selfUidFromKv(getKv(this.db, 'douyin.selfUid', ''));
		if (learned !== '') out.push(learned);
		// sec_uid 也走 kv：以前读的是 `this.selfSecUid`，而那个字段**从来没有被赋过值**
		// （vendor 里的 selfSecUid 是另一个对象的入参）—— 等于这段永远是空的死分支。
		// 现在用 `douyin.selfSecUid` 这个 kv 键，谁能读到就 `setKv` 进来。
		const sec = stripQuotes(String(this.selfSecUid ?? getKv(this.db, 'douyin.selfSecUid', '') ?? ''));
		if (sec !== '' && sec !== learned) out.push(sec);
		return out;
	}

	/**
	 * 配置里的「主人身份」跟已学到的会话身份对不上时的警告；对得上 / 没填 / 还学不到则返回 null。
	 *
	 * 🔴 为什么需要这条：**短号和真实 uid 都是纯数字**，用户分不出来。
	 *    界面写「填数字 uid 就行」，他就把短号填进去了 —— 之后认领分支比对不上，
	 *    静默什么都不发生（真机踩过：昵称候选永远不弹，用户看到「她不理我」）。
	 *
	 * 判据：`douyin.conv.*` 游标里的 `identity`（真实 uid，从会话 ID 推出来的）。
	 *    已学到的所有身份里都不等于 `masterUid` ⇒ 它是个错值（短号 / 抄错了 / 换号了）。
	 *    一条都没学到 ⇒ 不警告（那时不能证明它错）。
	 *
	 * @returns {{filled: string, learned: string[]}|null}
	 */
	masterUidMismatch() {
		// 直接读 getConfig()，不走 cfg() —— 那个只返回 {enabled, autoReply}，
		// 没 masterUid（在它上面读会得到 undefined，永远判成「没填」）。
		const filled = String(this.getConfig()?.masterUid ?? '').trim();
		if (filled === '') return null;
		const norm = filled.replace(/^douyin:/, '').replace(/^uid:/, '');
		if (!/^\d+$/.test(norm)) return null;
		// 已学到的会话身份（真实 uid）
		const learned = new Set();
		try {
			const rows = this.db.prepare("SELECT value FROM kv WHERE key LIKE 'douyin.conv.%' AND key NOT LIKE 'douyin.convId.%'").all();
			for (const r of rows) {
				const v = JSON.parse(r.value);
				const id = String(v?.identity ?? '').replace(/^douyin:/, '');
				if (/^\d+$/.test(id)) learned.add(id);
			}
		} catch { /* 查不到就当没学到 */ }
		if (learned.size === 0) return null;   // 还没学到 ⇒ 不判
		return learned.has(norm) ? null : { filled: `douyin:${norm}`, learned: [...learned].slice(0, 5) };
	}

	/**
	 * 身份是否已经可用（能可靠回答「这条消息是谁发的、这条回复发给谁」）。
	 *
	 * 判据只有一条：知道自己是谁。因为会话 ID 自带双方 uid，知道了自己就能
	 * 推出对端 —— 这是整个方案的基础，不是「大概能猜」。
	 * 不知道自己的 uid 时一切照旧按未验证处理（读到的消息不入库、不发送）。
	 */
	identityReady() {
		return this.selfUids().length > 0;
	}

	/**
	 * 从这一批消息里学「我自己的数字 uid」。
	 *
	 * 怎么学：单聊会话 ID 是 `0:1:A:B`，而每条消息带 `senderId`。
	 * 只要有一批消息里既有「我发的」又有「对方发的」，并且两个 senderId
	 * 正好等于会话 ID 的两侧，那「我发的那些」的 senderId 就是我的数字 uid。
	 *
	 * 学到一次就存进 kv，之后不用再猜。学不到不报错 —— 只是这一轮处理不了。
	 */
	learnSelfUid(convId, msgs) {
		if (selfUidFromKv(getKv(this.db, 'douyin.selfUid', '')) !== '') return;
		const hit = inferSelfUidFromMessages(convId, msgs);
		if (hit === null) return;
		setKv(this.db, 'douyin.selfUid', hit.uid);
		this.log('info', hit.via === 'peer'
			? '[fish-soul] 从会话 ID 学到自己的抖音 uid（之后靠会话 ID 认人，不靠昵称）'
			: '[fish-soul] 学到自己的抖音 uid（之后靠会话 ID 认人，不靠昵称）');
	}

	/**
	 * 记「这个会话读失败了一次」。独立 kv（不碰游标 —— 游标语义是「读到哪了」，
	 * 失败时不该动它，否则会丢「还没读」的信息；失败时间单独记，供熔断用）。
	 */
	markReadFailed(key) {
		try {
			setKv(this.db, `douyin.retry.${key}`, Date.now());
			// 连续失败计数：用来给「unread 绕过熔断」封顶（见 pollInner 注释）
			setKv(this.db, `douyin.fails.${key}`, this.readFailCount(key) + 1);
			// 失败也算「这一轮轮到过它」：不记的话它会一直排在最前面，
			// 每轮都占一个 MAX_READS_PER_POLL 名额，把别的会话挤出去（饿死）。
			setKv(this.db, `douyin.readAt.${key}`, Date.now());
		} catch { /* 记不下来不影响主流程 */ }
	}

	/**
	 * 这个会话上次被读的时间（毫秒）。没有记录 = 0（最久没读，排最前面）。
	 * 用途：`MAX_READS_PER_POLL` 截断时按它轮转，避免会话多时后几个永远饿死。
	 */
	lastReadAt(key) {
		try {
			const v = Number(getKv(this.db, `douyin.readAt.${key}`, 0) ?? 0);
			return Number.isFinite(v) && v > 0 ? v : 0;
		} catch { return 0; }
	}

	/** 这个会话连续读失败了几次（成功一次就清零）。 */
	readFailCount(key) {
		try {
			const v = Number(getKv(this.db, `douyin.fails.${key}`, 0) ?? 0);
			return Number.isFinite(v) && v > 0 ? v : 0;
		} catch { return 0; }
	}

	/** 读成功：清掉失败时间 + 失败计数（熔断解除），并记下这次读的时间（供轮转）。 */
	markReadOk(key) {
		try {
			setKv(this.db, `douyin.retry.${key}`, 0);
			setKv(this.db, `douyin.fails.${key}`, 0);
			setKv(this.db, `douyin.readAt.${key}`, Date.now());
		} catch { /* 清不掉下一轮也会被熔断窗口覆盖 */ }
	}

	/** 这个会话最近一次读失败的时间（毫秒），没有或很久以前返回 0。 */
	lastReadFailedAt(key) {
		try {
			const v = Number(getKv(this.db, `douyin.retry.${key}`, 0) ?? 0);
			return Number.isFinite(v) && v > 0 ? v : 0;
		} catch { return 0; }
	}

	/**
	 * 快路径：纯 HTTP 批量读（实现见 `douyin-fastpath.js`）。
	 * 保持方法名不变 —— 既有测试 / 打桩替换的是 `this.readViaHttp`。
	 */
	async readViaHttp({ name, expectConvId, st, key }) {
		return readViaHttpImpl({ name, expectConvId, st, key }, {
			ctx: this,
			readAllConversations,
			readLimit: READ_LIMIT,
			cookieText: () => this.douyinCookieText(),
			quiet: (why) => {
				// 退 DOM 是正常降级，不该每轮刷 warn；同一原因 10 分钟只记一条
				if (this._httpQuietAt && Date.now() - this._httpQuietAt < 600_000) return;
				this._httpQuietAt = Date.now();
				this.log('info', `[fish-soul] 快路径不可用（${String(why).slice(0, 90)}），本轮退回浏览器读`);
			},
		});
	}

	/** 读抖音 Cookie 明文（快路径要）。实现见 `douyin-fastpath.js`。 */
	douyinCookieText() {
		return douyinCookieTextImpl(this.http);
	}

	/**
	 * 登录失效时重新抓一份 cookie（快路径要）。
	 *
	 * 不接这一步的后果（用户报障 2026-12-01）：`douyin-cookie.json` 过期后
	 * 每次都拿旧文件去请求 ⇒ 恒「未登录」⇒ 整条私信链路卡死，
	 * 同一时刻浏览器里明明是登录着的。宿主重启才恢复。
	 */
	async refreshCookies() {
		if (typeof this.http?.refreshCookies !== 'function') return false;
		const ok = await this.http.refreshCookies().catch(() => false);
		if (ok === true) this.log('info', '[fish-soul] 抖音 cookie 失效，已从浏览器重新抓了一份');
		else this.log('warn', `[fish-soul] 抖音 cookie 失效，从浏览器重抓也失败：${this.http.lastError ?? '未知'}`);
		return ok === true;
	}
	async readConversation({ c, name, key, st, sig, unread, independentNames = null }, budgetEnd = 0) {
		// 群游标挂着单聊形状的 convId（真机见过：某个群被钉上另一个私聊的 0:1:…），
		// 按它继续读会把私聊内容记进群频道，回复还会按这个 ID 发进人群。
		// 这里只把污染的固定目标清掉，不改游标：读失败时游标与消息一起留在原地（fail-closed），
		// 读到真正的群 ID 才由下面的流程重新捕获并覆盖。
		const stGroup = st?.group === true;
		const pollutedGroupCursor = stGroup && isSingleConversation(st?.convId);
		if (pollutedGroupCursor) {
			this.log('warn', `[fish-soul] 群聊游标「${name}」挂着单聊会话 ID（${st.convId}），已停止沿用，重新捕获会话`);
		}
		this.inbox.beginRead(key, `${stGroup ? 'douyin-group' : 'douyin'}:${name}`);
		let res;
		// 🔴 已固定的会话要钉住，不能被别的会话顶掉（串会话的防线）。
		//    单聊：用「现在还能不能推出同一个身份」来验证游标还有效 ——
		//    换号后推不出身份 ⇒ 旧身份作废 ⇒ 不沿用旧会话 ID
		//    （test/douyin-read-cache.mjs 守着这条契约：换号后不沿用）。
		//    群聊：没有「会话对端」可言，但游标里记着它是哪个群
		//    （identity 字段 = `group:<convId>`）⇒ 记着同一个群就沿用。
		const priorIdentity = conversationIdentity(st?.convId, this.selfUids());
		const priorIsSingle = priorIdentity !== '' && priorIdentity === st?.identity;
		const priorIsGroup = stGroup && !pollutedGroupCursor && st?.identity === `group:${String(st?.convId ?? '').trim()}`;
		const expectConvId = (priorIsSingle || priorIsGroup) ? String(st?.convId ?? '').trim() : '';
		// 🔴 driver.read 内部是一串 browser.eval / captureImBodies / enterChat，**都没有超时**。
		//    CDP 会话 hang 住 / 页面卡住时它会永远等下去 —— 而 exclusive() 的 maxMs 只让
		//    调用方拿到超时错误，fn() 还在锁里跑 ⇒ 锁永不释放 ⇒ host.busy 一直显示「读私信」、
		//    后面所有入站消息全卡在 processing（真机 2026-11-13 复现：两条消息卡 5 分钟）。
		//    这里给驱动读加一道硬超时，超时按「读失败」处理（已有的熔断 / gap 机制接管）。
		const READ_TIMEOUT_MS = 60_000;
		// 先试快路径（实现见 `douyin-fastpath.js`）：拿到纯文字结果就整轮不碰浏览器。
		const httpRes = await tryHttpRead({ ctx: this, name, expectConvId, st, key, errText });
		let readTimeout = READ_TIMEOUT_MS;
		let readTimer;
		try {
			if (httpRes !== null && httpRes.needsPageRead !== true) {
				// 纯文字 + 身份可证 ⇒ 完全不用碰浏览器
				res = httpRes;
			} else {
				// 单条读取也不能超过本轮剩下的总预算：60 秒 × 5 个会话会顶穿 3 分钟的轮询预算。
				// 快路径已经花掉的时间要扣掉，按**此刻**的剩余预算给驱动 deadline。
				readTimeout = budgetEnd > 0
					? Math.max(1_000, Math.min(READ_TIMEOUT_MS, budgetEnd - Date.now()))
					: READ_TIMEOUT_MS;
				res = await Promise.race([
					// #364：把本轮读的截止时间传给驱动（比外层 60 秒硬超时留 5 秒余量）。
					// 驱动内部的 enterChat 预算用完前会自己收手，并把前几轮失败原因带回来。
					this.driver.read(name, { expectConvId, minCacheAt: Number(st?.readAt) || 0, deadlineMs: Date.now() + Math.max(0, readTimeout - 5000) }),
					new Promise((resolve) => {
						readTimer = setTimeout(() => resolve({ ok: false, error: `读「${name}」超时（${Math.round(readTimeout / 1000)} 秒）` }), readTimeout);
						readTimer.unref?.();
					}),
				]);
			}
		} catch (error) {
			this.inbox.failRead(key, '读取驱动异常或超时');
			this.markReadFailed(key);
			throw error;
		} finally {
			clearTimeout(readTimer);
		}
		if (!res?.ok) {
			this.inbox.failRead(key, '未取得可验证的接口消息');
			this.markReadFailed(key);
			this.log('warn', `[fish-soul] 读「${name}」的私信失败：${res?.error ?? '未知'}（5 分钟内不再重试）`);
			return;
		}
		/**
		 * 🔴 身份关：拿到会话 ID 才继续。
		 *
		 * 昵称不是身份（同名可冒充、改名就断），所以「读到了消息」不等于「知道这是谁的会话」。
		 * 拿不到 convId 就当成读失败：保留读取意图 → 生成缺口提示 → 消息不入库。
		 * 这比「先按昵称信着、以后再修」安全，也是 docs/douyin-identity-validation.md 里
		 * 「缺少验证证据时停止处理」那条的直接实现。
		 *
		 * 🔴 失败要记一下时间（独立 kv，不碰游标）：不记的话这个会话永远 changed →
		 *    每轮重试 → gap 死循环。有真新消息（unread）会绕过熔断重读，不会「卡死收不到」。
		 */
		const convId = String(res.convId ?? '').trim();
		// 🔴 **群会话也要放行**（2026-11-19 真机修）。
		//    这道闸门原来是「必须是单聊形状」—— 群会话 ID 是 `<数字>:<数字>:...`，
		//    于是群里的话一句都过不来（读失败 → 不入库 → 不推进游标）。
		//    群会话的身份靠**会话 ID 本身**（群号），不靠「谁是对端」。
		//    ⚠️ 但「已固定的会话不能被换掉」这条对群同样成立 ——
		//    上面 expectConvId 现在从游标取（不再靠 identity），所以这里统一判。
		// 被污染的群游标只可能重新捕获到群：读回来还是单聊形状，说明拿到的仍不是这个群，
		// 按读失败处理 —— 不能让它顺着单聊频道入库（换个频道串会话）。
		if (pollutedGroupCursor && isSingleConversation(convId)) {
			this.inbox.failRead(key, '读取失败：群聊游标仍指向单聊会话');
			this.markReadFailed(key);
			this.log('warn', `[fish-soul] 读「${name}」仍拿到单聊会话 ID（${convId}），群聊游标未恢复，5 分钟内不再重试`);
			return;
		}
		const groupConv = !isSingleConversation(convId);
		if (convId === '' || (expectConvId && convId !== expectConvId)) {
			this.inbox.failRead(key, '读取失败：会话身份缺失或与已验证目标不符');
			this.markReadFailed(key);
			this.log('warn', `[fish-soul] 读「${name}」拿不到会话 ID（${convId || '空'}），身份无法确认，5 分钟内不再重试`);
			return;
		}
		// 🔴 身份过滤要区分两种消息：
		//    ① 接口路（protobuf）的消息**自带** convId + senderId —— 必须自己证明属于本会话；
		//    ② DOM 路补进来的媒体消息（图片/表情/语音）**没有** convId / senderId ——
		//       它们是按「在当前打开的会话里看到的」抓的，而上面已经确认了 `convId` 就是
		//       这个会话，所以它们属于本会话，只是**继承**这个事实，不该要求自带证据。
		//    以前一律走 ①，结果对方发张图永远收不到（DOM 路白跑）。
		const selfIds = this.selfUids();
		// 分两步走，别在 filter 里带副作用（补 convId 是改数据，不是判断）：
		// ① map：DOM 路补进来的媒体消息（没有 convId / senderId）继承本会话的 convId
		//    —— 它们是「在当前打开的会话里看到的」，上面已确认 convId 就是这个会话；
		// ② filter：自带身份的消息必须自证属于本会话，无身份的媒体消息直接放行
		const inherited = (Array.isArray(res.messages) ? res.messages : []).map((m) => {
			// 推送/新接口可能缺 sec_uid，fromMe=false 不能推翻已知自身数字 uid。
			if (selfIds.includes(String(m?.senderId ?? '').trim())) m = { ...m, fromMe: true };
			const ownConv = String(m?.convId ?? '').trim();
			const hasOwnIdentity = ownConv !== '' || String(m?.senderId ?? '').trim() !== '';
			if (!hasOwnIdentity && m?.type && m.type !== 'text') return { ...m, convId };
			return m;
		});
		const msgs = inherited.filter((m) => {
			const ownConv = String(m?.convId ?? '').trim();
			// 🔴 自带会话 ID 的消息，必须**就是这个会话**。
			//    `senderBelongsToConversation` 只验证「消息内部自洽」（sender 是会话两侧之一），
			//    挡不住「另一个会话的消息混进这一批」—— 那正是串会话 / 冒充的入口。
			if (ownConv !== '' && ownConv !== convId) return false;
			// 上面 map 里继承了 convId 的 DOM 媒体消息没有 senderId：
			// senderBelongsToConversation 会因「没有 sender」拒掉它们 —— 但它们的身份
			// 靠「在当前会话里看到的 + convId 已确认」成立，直接放行
			if (String(m?.senderId ?? '').trim() === '' && m?.type && m.type !== 'text') return true;
			// 单聊的 DOM 纯文本（接口快照陈旧时对方的新话只在这条路上）没有 senderId：
			// 会话 ID 已在上面确认，单聊只有两方，明确是对方发的（fromMe === false）就是对方。
			// 只对单聊放行 —— 群里的发言人必须能对上，不能借这条混进来。
			if (isSingleConversation(convId) && Number(m?.convType) !== 2 && m?.fromMe === false
				&& String(m?.senderId ?? '').trim() === '' && (!m?.type || m.type === 'text')) return true;
			// 🔴 群会话（convType=2 或会话 ID 不是 0:1: 形状）里的发言人是**群成员**，
			//    不在「会话两侧」里 —— 单聊那套判据会把群消息整批丢掉。
			//    群的身份靠「这条消息的 convId 就是当前会话」（上面已经校验过）。
			if (Number(m?.convType) === 2 || !isSingleConversation(convId)) return true;
			return senderBelongsToConversation(m, selfIds);
		});
		const prints = msgs.map(messageFingerprint);
		let fresh = [];
		let freshIndexes = [];
		let truncated = false;
		// #335：窗口对不上（from===0 且非首读）时补收的那几条，可能把跨天旧气泡当新的 ——
		// 打上 _uncertain，record 层对它们按「内容指纹近 7 天已入库」查重拦重放（精确新消息不受影响）。
		let windowMiss = false;
		if (st !== null && Array.isArray(st.window) && st.window.length > 0) {
			const from = newFrom(st.window, prints);
			freshIndexes = msgs.map((_, i) => i).slice(from);
			fresh = freshIndexes.map(i => msgs[i]);
			// 一条都没对上（窗口滚走了 / 两次读法不一样）：最多补最后 3 条，宁少勿重
			if (from === 0 && msgs.length > 0) { windowMiss = true; truncated = freshIndexes.length > INJECT_ON_FIRST_READ; freshIndexes = freshIndexes.slice(-INJECT_ON_FIRST_READ); fresh = freshIndexes.map(i => msgs[i]); }
		} else if (unread) {
			// 第一次读这个会话、而且有未读：补最后几条对方的消息（自己最后一次说话之后的）
			let lastMine = -1;
			for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].fromMe) { lastMine = i; break; }
			const want = typeof c.unread === 'number' && c.unread > 0 ? Math.min(INJECT_ON_FIRST_READ, c.unread) : INJECT_ON_FIRST_READ;
			// 只认**明确是对方发的**（fromMe === false）。fromMe 是 null 表示「算不出谁发的」，
			// 那种也排除掉 —— 否则她自己的话会被当成对方的新消息再注入一遍。
			const eligible = msgs.map((_, i) => i).slice(lastMine + 1).filter(i => msgs[i].fromMe === false && !msgs[i].system && !msgs[i].unsupported);
			truncated = eligible.length > want || (typeof c.unread === 'number' && (c.unread > want || c.unread > eligible.length));
			freshIndexes = eligible.slice(-want);
			fresh = freshIndexes.map(i => msgs[i]);
		}
		// 群聊：认出来一次就记住（之后读到的消息里没带会话类型也按群处理）；顺便记下"发送者 ID → 昵称"
		const groups = this.groupNames();
		// 当前会话 ID 是单聊形状（0:1:）时，旧游标里的 group 标记不算数。
		// 那个标记是之前某轮误判写进去的，沿用下去会让单聊永远走群聊路径
		// （2026-11-11 真机：某人的 convId 是 0:1:...，游标却是 group:true，
		// 私信被当成群消息入库）。
		const singleNow = isSingleConversation(convId);
		// #382：裸 19 位群会话 ID 没有 convType 时也要认成群 —— 群判定不能只靠消息字段。
		const group = singleNow ? false : (st?.group === true || isGroupConversationId(convId) || isGroupConversation(msgs, { name, groups }));
		const members = { ...(st?.members ?? {}) };
		if (group) {
			// 接口路的群消息只有 uid / sec_uid，没有昵称：先按 sec_uid 补一次再学成员表。
			await fillGroupSenderNames(this, msgs, members);
			for (const m of msgs) {
				const id = String(m?.senderId || m?.secUid || '');
				const n = String(m?.senderName ?? '').trim();
				if (id !== '' && n !== '' && m.fromMe === false) members[id] = n;
			}
			const ids = Object.keys(members);
			for (const id of ids.slice(0, Math.max(0, ids.length - 200))) delete members[id];
			if (st?.group !== true) this.log('info', `[fish-soul] 抖音会话「${name}」是群聊，之后按发言的人分开认`);
		}
		// 从这批消息里学「我自己的数字 uid」，然后算出这个会话的稳定身份。
		this.learnSelfUid(convId, msgs);
		const identity = conversationIdentity(convId, this.selfUids());
		// 🔴 群聊**不套**单聊的身份闸门（2026-11-19 真机修）。
		//    群会话 ID 不是 0:1:<我>:<对方> 的形状（是 <数字>:<数字>:...），
		//    `conversationIdentity` 必然返回空 —— 以前这里直接 return，
		//    于是群里的话一条都进不了库、也永远不推进游标，
		//    每轮轮询都判「窗口对不齐」⇒ 日志每分钟刷一条「私信可能有遗漏」。
		//    群里认人靠的是**发言人**（`groupSender` + members 昵称表），不靠会话对端，
		//    所以群聊这条路上 identity 本来就用不上。
		if (identity === '' && !group) {
			// 有会话 ID 但推不出对端（不知道自己是谁）：这一轮不处理，也不推进游标。
			this.inbox.failRead(key);
			this.markReadFailed(key);
			this.log('warn', `[fish-soul] 会话 ${convId} 推不出对方身份（还不知道自己的 uid），5 分钟内不再重试`);
			return;
		}
		// 群聊没有「会话对端」可言，identity 用会话 ID 自己当标识（只作游标标记，不作身份）。
		const sessionKey = identity !== '' ? identity : `group:${convId}`;
		// 🔴 写游标前的「归属闸」（convId 被多个昵称共用 ⇒ 一条消息落多行）：
		//    判据 / 隔离 / 记账都在模块里（`guardCursorWrite`），这里只认「过闸 / 被拦」。
		const gate = guardCursorWrite(this, {
			key, convId, identity: sessionKey, name, messages: inherited, independentNames,
			window: prints.slice(-WINDOW_KEEP), keep: WINDOW_KEEP, rotation: true,
		});
		if (!gate.ok) return;
		if (gate.reason === 'no-sender-evidence') noteEvidenceMissing(this, key, name);
		// 🔴 写库前的「会话归属复核」（主人 2026-12-15）：弱来源的会话 ID 要重取并按对端 uid 对账，
		//    对不上就丢弃 + 告警（宁可这轮不进库）。判据在 douyin-fresh-conv.js。
		const freshCheck = await verifyFreshConv(this, { name, via: res.via, convId, selfIds, since: this.driver.readSince?.() ?? 0, httpPeerUid: res.peerUid, established: Boolean(st?.convId || st?.identity), hasPending: fresh.length > 0 });
		if (!freshCheck.ok) { blockByOwnership(this, { key, name, reason: freshCheck.reason, convId, rotation: true }); return; }
		// 记下「这个身份对应哪个会话 ID」：转达 / 主动私信要靠它找到目标会话，
		// 不能按昵称猜（昵称会变、会重名）。同名身份只留第一次，避免被后来者覆盖。
		try {
			// 🔴 只有单聊才记「身份 → 会话 ID」（转达 / 主动私信要靠它找目标会话）。
			//    群聊记了也没用：群里没有唯一的「对方」。
			if (identity !== '') {
				const k = `douyin.convId.${identity}`;
				if (String(getKv(this.db, k, '') ?? '') === '') setKv(this.db, k, convId);
			}
		} catch { /* 记不下来不影响这一轮 */ }
		// 判据保持「这次读到的消息一条都不在上次窗口里」= 窗口对不齐。
		// ⚠️ 这条在「正常来新消息」时也会命中（抖音只返回最近几条，旧的滚出去了），
		//    所以会**误报**缺口。曾试着加「窗口变小」条件收紧，但那会把
		//    「上次窗口只有 1 条、这次读到 2 条全新的」这种**真可能漏收**的场景
		//    也一起放过（test/douyin-inbox.mjs 的契约就红在这）。
		//    取舍：宁可误报（只多记一条缺口，7 天后自动清理），不能漏报（真丢消息）。
		const hasWindowGap = st !== null && Array.isArray(st.window) && st.window.length > 0 && prints.length > 0 && !prints.some(p => st.window.includes(p));
		// 游标带上会话身份：以后哪怕昵称变了，也知道这仍是同一个会话。
		/**
		 * `via` 记下这一轮这条会话是**怎么读到的**：
		 *   `http` = 纯 HTTP 快路径（没开浏览器）
		 *   `dom`  = 走了浏览器（第一次读 / 需要补媒体 / 快路径不可用）
		 * 排障时一眼就能看出快路径到底有没有在工作 —— 之前没有这个字段，
		 * 只能靠猜（实测：明明走的快路径，体检脚本却显示「via=DOM」）。
		 */
		const cursor = { name, sig, convId, identity: sessionKey, window: gate.window, readAt: Date.now(), via: res.via === 'http' ? 'http' : 'dom', ...(group ? { group: true, members } : {}) };
		// 缓存只交接接口消息；下一轮仍需读取页面媒体，不能把预览当作完整收取。
		if (res.needsPageRead) cursor.needsPageRead = true;
		const normalized = [];
		const fallbackTime = convTimeMs(c.time) || Date.now();
		// 没有平台时间时，ID 里不能塞 Date.now()：每读一次就变一次，UNIQUE(channel_id,message_id) 形同虚设
		// （真机：同一张图被入库五六遍，既重复回复又烧 token）。
		//
		// 🔴 但也**不能只按自然日兜底**：那样「同一天说了两次『在』」「同一天发了两次同一张表情」
		//    会算出同一个 ID，第二句被 UNIQUE 直接吞掉 —— 用户看到的是「她没回我」，
		//    比重复回复严重得多（重复只是烦，漏回是失联）。
		//
		// 正确的分级：
		//   ① 有 `seq`（接口路，最准）        → `s<seq>`
		//   ② 有平台时间（DOM 路现在会从气泡反解，或接口路本来就有） → `<指纹>-<timeMs>-<occ>`
		//   ③ 两者都没有（极少）              → `<指纹>-<自然日>-<occ>`（保底不重复入库）
		const dayKey = new Date().toISOString().slice(0, 10);
		// 同一指纹在这次读到的列表里是第几次出现：对方连发同一句话时，没 seq 的 ID 也不会撞
		const occ = occurrenceIndexes(msgs.map(messageFingerprint));
		for (const [i, m] of fresh.entries()) {
			const { timeMs, messageId } = messageIdFor(m, {
				occ: occ[freshIndexes[i]], fallbackTime, dayKey,
			});
			const norm = normalizeDouyinMessage(m, { name, timeMs, messageId, group, members, identity, convId });
			if (norm !== null) { norm.idConfidence = m.seq ? 'platform' : 'heuristic'; if (windowMiss) norm._uncertain = true; normalized.push(norm); }
		}
		// 消息与游标一起落盘：任何一项失败都不能前移游标。
		// （改名留下的旧行在**新游标写成功之后**才删 —— `recordCursor` 里做。）
		recordCursor(this, { key, cursor, messages: normalized, renames: gate.renames, gap: (hasWindowGap || truncated) ? { channelId: `${group ? 'douyin-group' : 'douyin'}:${name}`, reason: '消息窗口无法完整对齐或超过补收条数，可能有遗漏，请手动检查' } : null });
		// 读成功了，清掉失败标记 + 失败计数（熔断解除，恢复正常轮询）
		this.markReadOk(key);
		await this.drainInbox();
	}

	async drainInbox() {
		if (this.drainingInbox) return;
		this.drainingInbox = true;
		try {
			for (;;) {
				const row = this.inbox.next();
				if (!row || !this.inbox.start(row.id)) break;
				try {
					const m = JSON.parse(row.payload); m.inboxId = row.id;
					const result = await this.onMessage(m);
					if (result?.queued === true) continue; // 完成与发送结果由网关回写
					if (result?.done === true) this.inbox.settle([row.id], true);
					else this.inbox.settle([row.id], false, result?.review || '未取得处理确认，请核实');
				} catch (error) {
					this.inbox.settle([row.id], false, errText(error));
					this.log('warn', `[fish-soul] 抖音私信处理结果待核实：${errText(error)}`);
				}
			}
		} finally { this.drainingInbox = false; }
	}

	/** 跑一次页面自检（不含自救）。 */
	async canaryOnce() {
		// 🔴 先开面板再自检。canary 把 conversationItem 当关键项（「无论在什么页面都该存在」），
		//    但它其实只在私信面板开着时才渲染 —— 页面停在推荐首页时必然是 0 个。
		//    手动自检（selfCheck）本来就走 driver.list() 先开面板，所以一直是过的；
		//    自动轮询这条路径没开 ⇒ 误报「改版」⇒ replyPaused=true 误停自动回复。
		//    ensurePanel 幂等，面板已开着时直接返回，不多点。
		try { await this.driver.ensurePanel?.(); } catch { /* 开不开得了都继续自检，自检自己会报 broken */ }
		try { return await this.driver.canary(); } catch (error) { return { ok: false, broken: ['canary'], error: errText(error) }; }
	}

	/**
	 * #72：自检没过 ≠ 改版 —— 抖音页面放久了会被浏览器睡掉（白屏），
	 * 刷新一下就认得回来了。所以先刷新自救一次，再决定要不要报「改版」。
	 * 冷却 10 分钟：页面真的改版时不会一直刷。
	 * @returns {Promise<{refreshed:boolean, skipped?:string, at:number}>} 刷了没有
	 */
	async recoverByRefresh() {
		const now = Date.now();
		if (typeof this.host?.refresh !== 'function') return { refreshed: false, skipped: 'no-refresh', at: now };
		if (now - this.lastRefreshAt < REFRESH_COOLDOWN_MS) return { refreshed: false, skipped: 'cooldown', at: now };
		this.lastRefreshAt = now;
		this.log('info', '[fish-soul] 抖音页面自检没过，刷新一次试试能不能救回来');
		let refreshed = false;
		try { refreshed = await this.host.refresh(); } catch (error) {
			this.log('warn', `[fish-soul] 刷新抖音页面失败：${errText(error)}`);
		}
		return { refreshed, at: now };
	}

	async runCanary() {
		this.lastCanaryAt = Date.now();
		let r = await this.canaryOnce();
		let recovered = null;
		if (!r?.ok) {
			// 白屏 / 睡死 → 刷新一次再来；刷新完认回来了就当没发生过
			const rec = await this.recoverByRefresh();
			if (rec.refreshed) {
				const again = await this.canaryOnce();
				recovered = { ...rec, ok: again?.ok === true };
				r = again;
			} else {
				recovered = { ...rec, ok: false };
			}
		}
		this.canaryReport = { ...r, at: Date.now(), recovered };
		if (r?.ok) {
			if (this.replyPaused) this.log('info', '[fish-soul] 抖音页面自检恢复正常，自动回复继续');
			this.replyPaused = false;
			this.notify('douyin.page', null);
		} else {
			this.replyPaused = true;
			this.log('warn', `[fish-soul] 抖音页面自检没过（${(r?.broken ?? []).join('、') || r?.error || '?'}），自动回复先停`);
			this.notify('douyin.page', '抖音网页好像改版了，鱼认不出私信页面，抖音自动回复先停了（设置页「抖音」里有自检报告，可以复制给开发者）');
		}
		return this.canaryReport;
	}

	/** 设置页手动自检（会打开私信面板）。 */
	async selfCheck() {
		if (!this.host.running) return { ok: false, error: '抖音浏览器没在运行' };
		return await this.host.exclusive('自检', async () => {
			const loggedIn = await this.driver.checkLogin();
			const list = loggedIn ? await this.driver.list().catch((e) => ({ ok: false, error: errText(e) })) : { ok: false, error: '没登录' };
			const report = await this.runCanary();
			return { ok: report.ok === true && list.ok === true, loggedIn, list: { ok: list.ok, count: list.conversations?.length ?? 0, error: list.error ?? '' }, canary: report };
		}, { maxMs: 90_000 });
	}

	// 当前没有生产调用方：Outbox.verify 的接线在 PR2 审查后已删除，只有
	// test/douyin-verify-sent.mjs 还在直接调它。这是预留的只读核验能力，
	// 要删请另开 PR（本 PR 只删死代码，不动它）。
	/**
	 * 只读回读核验：发出后到会话里找「自己刚发的那条」。
	 *
	 * 背景：outbox 对发送结果分类 retry / unknown，unknown 不再重发（可能是
	 * 「其实发出去了，只是回读没数到」）。补发前调这个核实一下 —— 找到了就别补，
	 * 否则同一条会发两遍。
	 *
	 * 🔴 只读：不写任何东西、不触发重发。只复用轮询同一条读路径（driver.read → readDM）。
	 *    身份对不上（读回来的会话 ID ≠ 期望的会话 ID）不算「没发到」，只算「核不出来」。
	 *
	 * @param {string} name     会话名（只能用来找会话，不能证明身份）
	 * @param {string} convId   期望的会话 ID（'' 表示不带身份校验，能找到就算）
	 * @param {string} text     刚发出去的正文（归一化后比对）
	 * @param {number} sinceMs  发出时间（毫秒）；消息带时间且早于它就跳过
	 * @returns {Promise<{state:'found'|'absent'|'unknown', messageId?: string, reason?: string}>}
	 */
	async verifySent(name, convId = '', text = '', sinceMs = 0) {
		if (!this.host.running) return { state: 'unknown', reason: '抖音浏览器没在运行' };
		// 正文归一化后为空就没法比对（传了空 text，或剥完只剩标点/空白）
		const target = normForVerify(text);
		if (target === '') return { state: 'unknown', reason: '正文归一化后为空，没法比对' };
		const expectConvId = String(convId ?? '').trim();
		const since = Number(sinceMs) || 0;
		try {
			// 跟轮询抢同一把浏览器锁（FIFO，排在发送/轮询后面），读的还是那条会话
			// 传入 minCacheAt：跳过发送之前写入的会话读缓存（按 convId 索引的 apiCachedMessages 常驻缓存，
			// 无 TTL，命中条件是 cached.at > minCacheAt），防止误报 absent 后重复发送。verifySent 走 driver.read，
			// 不经过 fastpath，与此处无关的 8 秒窗口是 douyin-fastpath.js 的 HTTP 批量快照（ctx._httpBatch）。
			const res = await this.host.exclusive('回读核验', () =>
				this.driver.read(String(name ?? ''), { expectConvId, ...(since > 0 ? { minCacheAt: since } : {}) }), { maxMs: 60_000 });
			if (!res?.ok) return { state: 'unknown', reason: '读会话失败：' + (res?.error || '未知') };
			// 会话身份校验：期望的 ID 给了，读回来的就必须是它 ——
			// 对不上说明读到的可能根本不是那个会话，宁可 unknown 也不能按 absent 误报补发。
			const gotConvId = String(res.convId ?? '').trim();
			if (expectConvId !== '' && gotConvId !== expectConvId) {
				return { state: 'unknown', reason: '会话身份对不上，读到的是 ' + (gotConvId || '空') };
			}
			// 只在自己发的（fromMe === true）里找。三态里的 null（认不出谁发的）跳过：
			// 它不能当「发到了」的证据（那会把对方的同文本消息当成自己的）。
			const mine = (res.messages ?? []).filter((m) => m.fromMe === true
				&& (since <= 0 || !(Number(m.time) > 0) || Number(m.time) >= since));
			const hit = mine.find((m) => {
				const t = normForVerify(m.text);
				return t !== '' && (t === target || t.includes(target) || target.includes(t));
			});
			if (hit) {
				const messageId = String(hit.seq ?? hit.messageId ?? hit.id ?? '').trim();
				return messageId !== '' ? { state: 'found', messageId } : { state: 'found' };
			}
			// #337：「一条消息都没读到」不等于「这条没发出去」—— 可能刚进会话还没渲染出气泡
			// （风控吞消息的判据必须保守）。整个会话读空了 ⇒ unknown，让上层走补发冷却重试，
			// 而不是直接 absent ⇒ 立即补发 ⇒ 已发的那条被再发一遍（刷屏）。
			// 判据是「messages 整体为空」，不是「自己发的为空」：读到了对面的消息（会话渲染正常）
			// 但自己那条就是不在 ⇒ 那才是真的没发到，可以判 absent。
			if ((res.messages ?? []).length === 0) {
				return { state: 'unknown', reason: '会话里一条消息都没读到（可能还没渲染），无法确认这条发没发出去' };
			}
			return { state: 'absent', reason: mine.length === 0 ? '会话里一条自己发的都没读到' : '自己发的消息里没有这条正文' };
		} catch (error) {
			return { state: 'unknown', reason: errText(error) };
		}
	}

	/** 模拟打字的停顿：1.5–3 秒 + 每字 80 毫秒，最多 8 秒。 */
	typingDelay(text) {
		const [lo, hi] = this.typingMs;
		if (hi <= 0) return 0;
		return Math.min(8000, lo + Math.floor(Math.random() * Math.max(0, hi - lo)) + 80 * String(text ?? '').length);
	}

	/**
	 * 发一组内容（串行、每段之间模拟打字）。
	 * parts: [{type:'text', text} | {type:'image', path} | {type:'emoji', name}]
	 *
	 * @returns {Promise<{ok: boolean, delivered: boolean, parts: Array<object>}>}
	 *   `ok`        —— 每段的发送动作都执行完、driver 没报错
	 *   `delivered` —— 至少有一段落到了「回读能看见」的证据
	 *
	 * 🔴 为什么要把这两个分开：
	 *   抖音风控会**静默吞消息** —— Enter 按了、UI 没报错，但消息根本没进会话。
	 *   以前 send() 只返回一个 allOk，被吞的时候照样 true，上层以为发出去了。
	 *   现在 driver 的回读结果（sendDM 的 `verified` / sendImage 的 `verified`）
	 *   一路带上来，上层才能说清「动作做了」和「对方真能看见」是两回事。
	 */
	send(name, parts, convId = '') {
		const run = async () => {
			if (!this.host.running) throw new Error('抖音浏览器没在运行');
			/**
			 * 🔴 没有会话 ID 就不发。
			 *
			 * 昵称只能用来「找到会话」，不能证明「打开的就是这个人」。以前只靠名字
			 * 做包含比对，同名或名字互相包含时会把消息发给错的人（而且是静默的）。
			 * 拿不到 convId 说明这条会话的身份没确认过，宁可失败也不猜。
			 */
			// 🔴 群会话的 convId 不是 `0:1:` 形状（`<数字>:<数字>:...`），
			//    以前这里把群全拒了 ⇒ 群里回不了话（2026-11-19 真机修）。
			//    判据改成「必须非空」：有没有会话 ID 是身份确认的关键，
			//    形状不是。驱动的 sendDM 拿 expectConvId 做**字符串相等**比对，
			//    群会话 ID 一样能比。
			if (!isDouyinConversationId(convId)) {
				throw new Error('这个抖音会话没有确认过身份（缺少会话 ID），不发，以免发错人');
			}
			let allOk = true;
			let delivered = false;
			let verifiedTarget = false;
			const details = [];
			/** 发一段（表情面板里没这个名字就退回文字）。整条流程都在锁里，直接调驱动。 */
			const sendPart = async (part) => {
				const opts = verifiedTarget ? { alreadyVerified: true } : undefined;
				if (part.type === 'image') {
					return opts
						? await this.driver.sendImage(name, part.path, convId, opts)
						: await this.driver.sendImage(name, part.path, convId);
				}
				if (part.type === 'emoji') {
					const e = opts
						? await this.driver.sendEmoji(name, part.name, convId, opts)
						: await this.driver.sendEmoji(name, part.name, convId);
					// 表情面板里没有这个名字（且没点出去）：当文字发；点出去了但没回读到不要重复发文字
					if (e?.ok) return e;
					if (e?.submitted === true) return e;
					return await this.driver.sendText(name, `[${part.name}]`, convId);
				}
				return opts
					? await this.driver.sendText(name, part.text, convId, opts)
					: await this.driver.sendText(name, part.text, convId);
			};
			/**
			 * 🔴 整条发送流程（所有段 + 打字停顿 + 进会话）必须**独占浏览器锁**。
			 *
			 *    以前锁只包住「每一段的发送动作」：段与段之间、以及第一段之前的打字停顿，
			 *    锁都是空着的 —— 轮询（读私信）正好插进来 readDM → enterChat：
			 *    进别的会话，还把会话列表滚到那儿（抖音的会话列表是虚拟滚动的，
			 *    眼下只有几个会话在 DOM 里）。下一段再进目标会话就点不到了 ——
			 *    enterChat 抛「找不到会话「X」」，整条回复被判「回复没发出去（发送失败）」
			 *    （真机 2026-11-12：两个会话的发送窗口撞在一起）。
			 *
			 *    锁是 FIFO 的：轮询排在整条发送**之后**，发送中途就插不进来了。
			 *    ⚠️ 这里不能再套一层 exclusive（自己抢自己的锁会死锁）。
			 */
			// 超时预算：一次性的 90 秒（开面板、打字停顿余量）+ 每段 60 秒（进会话 + 发送 + 回读）
			const maxMs = 90_000 + parts.length * 60_000;
			await this.host.exclusive('发私信', async () => {
				try {
					for (const part of parts) {
						await sleep(this.typingDelay(part.type === 'text' ? part.text : ''));
						const r = await sendPart(part).catch((error) => ({ ok: false, error: errText(error) }));
						if (r?.ok === true || r?.verified === true || r?.submitted === true) verifiedTarget = true;
						// 回读确认：文字（sendDM）/ 图片（sendImage）/ 表情（sendEmoji）三条都会
						// 在发完之后数一遍气泡，真的多出来才回 verified。所以这里统一认 verified。
						// ⚠️ 表情走文字兜底（面板里没这个名字）时就没有 verified 了 ——
						//    那条是当普通消息发的，`type` 仍是 emoji，只能按「没回读」算。
						const seen = r?.ok === true && r.verified === true;
						if (seen) delivered = true;
						if (!r?.ok) {
							allOk = false;
							this.log('error', `[fish-soul] 发抖音私信给「${name}」失败：${r?.error ?? '未知'}`);
						} else if (part.type !== 'emoji' && r.verified !== true) {
							// 动作做了但回读没看见 —— 大概率被风控吞了，这条要留下来
							this.log('warn', `[fish-soul] 发给「${name}」的${part.type === 'image' ? '图片' : '消息'}没在列表里回读到，可能被风控吞了`);
						}
						details.push({ type: part.type, ok: r?.ok === true, delivered: seen, error: r?.error ?? '' });
						// #337 fail-fast：进不去会话是「结构性失败」—— 第一段进不去，
						// 后面每段都走同一条 ensureTargetChat / enterChat，必然也进不去。
						// 不中断的话 12 段各重试一遍进会话（每段内部还重试 3 次）≈ 7 分钟，
						// 真机用户看到「发不出去却干等」。第一段就遇到，直接放弃整轮。
						if (!r?.ok && cannotEnterChat(r?.error)) {
							this.log('warn', `[fish-soul] 进不去「${name}」的会话，剩下 ${parts.length - details.length} 段不再逐个重试`);
							break;
						}
					}
				} finally {
					/**
					 * 🔴 发完退回会话列表（放在 finally 里：失败 / 超时也要退）。
					 *
					 * 不退的后果（真机 2026-12-01，用户报障「发完就不再回复了」）：
					 *   抖音对**已打开的会话**不发新请求 ⇒ 下一次发送前 `currentPeer`
					 *   拿不到会话 ID ⇒ 退回 `first-item`（会话列表第一项）⇒ 停在 A
					 *   却要发给 B 时认错人；靠 `otherConversation` 切走再切回来救，
					 *   而那要求列表里还有第二个会话 —— 只剩一个时永远救不回来，
					 *   表现就是「读得到消息但发不出去」，手动关掉会话才恢复一次。
					 *
					 * 退出来之后 `enterChat` 必然从「未选中 → 选中」，会触发一次新请求，
					 * 身份就能确认 —— 不用在身份判定上放松任何一道。
					 * ⚠️ 这里已经在锁里，不能调 exclusive（自己抢自己的锁会死锁）。
					 */
					const back = await Promise.resolve(this.driver.backToList?.()).catch(() => false);
					if (back !== true) this.log('warn', '[fish-soul] 发完没能退回抖音会话列表，下一条消息可能拿不到会话 ID');
				}
			}, { maxMs }).catch((error) => {
				// 整条流程超时（锁的 maxMs 到了）：记失败。⚠️ exclusive 超时不取消 fn，
				// 那一节还在锁里跑完 —— 结果已经交出去了，下面只快照此刻已知的部分。
				allOk = false;
				this.log('error', `[fish-soul] 发抖音私信给「${name}」中断：${errText(error)}`);
			});
			// 自己发出去的消息进窗口，下一轮不当成新消息（下一轮读的时候它们是"我"发的，本来也不会回）
			return { ok: allOk, delivered, parts: details.slice() };
		};
		const p = this.sendChain.then(run, run);
		this.sendChain = p.catch(() => {});
		return p;
	}

	/**
	 * 把一个视频以**原生卡片**分享给主人（走页面里的「分享给朋友」面板）。
	 *
	 * 不是发链接、也不是下载文件再上传 —— 是抖音私信里那条点开就播的原生卡片。
	 *
	 * 🔴 收件人只认**会话身份确认过的对端**（`0:1:<我的uid>:<对端uid>`，对端从会话 ID 推出来）。
	 *    以前这里还额外要求「对端必须是设置页填的主人」—— 现在不要求了：
	 *    主人要求「聊天里发抖音链接对所有会话都发原生卡片」。
	 *
	 *    为什么放开仍然安全：
	 *      ① 收件人 uid **只**来自会话 ID，而会话 ID 来自抖音自己的帧，不是用户输入；
	 *      ② 卡片按 **uid** 分享（分享面板里 `data-userid` 唯一可见才点），不按昵称；
	 *      ③ 面板里没有这个人 ⇒ 分享失败 ⇒ 调用方退回文字，不会发错人。
	 *    ⚠️ 调用方传了 peerUid 就必须和会话推出的对端一致 —— 不一致说明它认错了人，宁可不发。
	 *
	 * @param {{videoId: string, peerUid: string, convId: string, friendName: string}} p 收件人身份与作品
	 * @param {() => void} [onSubmitted] 点击**之前**落盘用（提交了就可能已经发出去了）
	 * @returns {Promise<{ok: boolean, verified: boolean, submitted: boolean, error?: string}>}
	 */
	async shareCard({ videoId, peerUid, convId, friendName }, onSubmitted = () => {}) {
		const run = async () => {
			if (!this.host.running) return { ok: false, verified: false, submitted: false, error: '抖音浏览器没在运行' };
			const cfg = this.getConfig() ?? {};
			if (cfg.enabled !== true) return { ok: false, verified: false, submitted: false, error: '抖音通道关着' };
			// 会话 ID 的对端 = 收件人；自己不在会话里、或会话 ID 不认识，都不发。
			const peer = peerUidFromConversation(convId, this.selfUids());
			if (peer === '') return { ok: false, verified: false, submitted: false, error: '缺少明确收件人会话身份，未分享' };
			// 传了 peerUid 就必须和会话 ID 推出的对端一致 —— 不一致说明调用方认错了人，宁可不发。
			// 不传（普通私信里发链接）就以会话 ID 为准：能推出对端就说明身份是确认过的。
			// ⚠️ 以前这里还要求 peer === masterUid，于是**只给主人发得出卡片**；
			//    现在所有会话都发卡片，主人这道限制去掉，但「对端必须能从 convId 推出来」留着。
			if (peerUid !== undefined && peerUid !== null && String(peerUid).trim() !== '' && peer !== String(peerUid).trim()) {
				return { ok: false, verified: false, submitted: false, error: '收件人和会话身份对不上，未分享' };
			}
			const browser = this.host.browser;
			if (browser === null || browser === undefined) return { ok: false, verified: false, submitted: false, error: '抖音浏览器没在运行' };
			return await this.host.exclusive('分享视频卡片', () => shareVideoToFriend({
				browser,
				videoId: String(videoId ?? ''),
				peerUid: peer,
				friendName: String(friendName ?? ''),
				onSubmitted,
				log: (stage, info) => this.log('info', `[fish-soul] ${stage} ${JSON.stringify(info)}`),
				// 分享用的是另开的标签页；窗口要不要留在屏幕外，沿用宿主当前的显示模式
				windowMode: typeof browser.windowMode === 'function' ? browser.windowMode() : 'background',
			}), { maxMs: 120_000 }).catch((error) => ({ ok: false, verified: false, submitted: false, error: errText(error) }));
		};
		const task = this.sendChain.then(run, run);
		this.sendChain = task.catch(() => {});
		return task;
	}
}
