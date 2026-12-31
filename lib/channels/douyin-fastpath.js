/**
 * douyin-fastpath.js —— 抖音私信**纯 HTTP 快路径**的会话匹配与读回（从 douyin.js 抽出）。
 *
 * 为什么单独成文件（2026-11-30）：
 *   `lib/channels/douyin.js` 有 < 1500 行的硬约束（test/llm-budget-and-social-backoff.mjs
 *   的行数守卫，是 2026-11-18 五轮模块化拆下来的成果）。#248 把 375 行快路径塞回去
 *   直接把它顶到 1825 行 —— 拆模块的成果被回退了。所以快路径这一半挪到这里。
 *
 * 边界：
 *   · 这个模块**不发任何消息**（只读）。
 *   · 身份判定沿用全仓同一条铁闸：只按 convId / `douyin:<uid>` 匹配，
 *     **绝不按昵称猜**（昵称可改、可同名冒充）。
 *   · 依赖全部由调用方注入（`douyin-http-fast.js` 的 readAllConversations、
 *     cookie 读取、inbox 的 failRead/markReadFailed），所以本项目既有打桩点不变。
 */

import { getKv } from '../db.js';
import { capMap } from '../gateway-util.js';
import { sha1 } from './douyin-pure.js';

/**
 * 读抖音 Cookie 明文（快路径要）。拿不到返回空串 —— 调用方退 DOM。
 * @param {{ cookieHeader?: () => string }} http 注入的 DouyinHttp 实例
 */
export function douyinCookieText(http) {
	try {
		if (http?.cookieHeader) return String(http.cookieHeader() ?? '');
	} catch { /* 往下退 */ }
	return '';
}

/**
 * 快路径：尝试从纯 HTTP 批量快照里读某个会话。
 *
 * 返回 `null` = 这一轮用不了快路径，调用方退 DOM（**不是错误**）。
 * 返回对象 = 读到了，形状与 DOM 路对齐（ok/via/convId/messages/ms）。
 *
 * @param {object} deps
 * @param {{ name: string, expectConvId: string, st: object, key: string }} args
 * @param {object} deps.ctx 调用方（DouyinChannel）—— 本模块只用它的状态槽与注入点
 * @param {(o: object) => Promise<any>} deps.readAllConversations 注入的批量读取器
 * @param {number} deps.readLimit 每会话取多少条
 * @param {() => void} deps.quiet 降级日志（调用方保证同样原因不刷屏）
 * @returns {Promise<null | { ok: true, via: 'http', convId: string, needsPageRead: false, messages: any[], ms: number }>}
 */
export async function readViaHttp({ name, expectConvId = '', st = null, key = '' }, deps) {
	const { ctx, readAllConversations, readLimit, quiet } = deps;
	const cookie = deps.cookieText();
	if (cookie === '') { quiet('没有 Cookie'); return null; }

	// 一轮只请求一次：快路径一次拿回**全部**会话，同一轮读第 2、3 个时复用。
	// 缓存 8 秒：够一轮里所有会话复用，又短到不会把「这轮新来的消息」算成旧的。
	const now = Date.now();
	let r = ctx._httpBatch;
	if (!(r && now - r.at < 8_000)) {
		try {
			r = { at: now, res: await readAllConversations({ cookie, limit: readLimit }) };
		} catch (error) {
			quiet(`异常：${errText(error)}`);
			return null;
		}
		ctx._httpBatch = r;
	}
	const rr = r.res;
	if (!rr?.ok) {
		// 登录失效要立刻让主人知道（退 DOM 也没用），其余当临时故障静默降级
		if (rr?.kind === 'login') ctx.notify('douyin.login', '抖音小号掉登录了（或者还没登录），去设置页「抖音」里扫码登录一下');
		quiet(rr?.error || '未知');
		return null;
	}

	const convs = Array.isArray(rr.conversations) ? rr.conversations : [];

	/**
	 * 匹配顺序就是可靠性顺序：
	 *   ① `expectConvId`（游标里已验证过的会话 ID）：最硬，直接相等。
	 *   ② 游标的 `identity`（`douyin:<对方uid>`）：会话 ID 由两侧 uid 拼成，
	 *      「对端 uid 相等」等价于「同一个会话」—— 改昵称、重名都不影响。
	 *   ③ 都没有（第一次读这个会话）：返回 null 走 DOM 建身份。
	 */
	const wantPeer = (() => {
		// ⚠️ 刚被归属闸**释放**过的游标：它的 identity 是从可疑会话 ID 推出来的 ⇒
		//    不能拿它当抓取提示（否则会一直去抓同一个别人的会话，本人的反而收不到）。
		if (Number(st?.releasedAt ?? 0) > 0) return '';
		const ident = String(st?.identity ?? '').trim();
		const m = /^douyin:(\d+)$/.exec(ident);
		return m ? m[1] : '';
	})();
	let hit;
	if (expectConvId !== '') {
		hit = convs.find((x) => x.convId === expectConvId);
	} else if (wantPeer !== '') {
		hit = convs.find((x) => String(x.peerUid ?? '') === wantPeer);
	}

	if (hit === undefined) {
		/**
		 * 游标里的会话**稳定地不在**接口返回里 ⇒ 大概率已经没了（对方注销/被删/换号遗留）。
		 * 连续 3 次对不上就按「读失败」走既有熔断，不再每轮白跑一次浏览器。
		 * 用的是现成的 failRead/markReadFailed —— 熔断、缺口提示、重试窗口全都复用。
		 */
		const missKey = wantPeer || expectConvId;
		if (missKey !== '') {
			const miss = (ctx._httpMiss ??= new Map());
			const n = (miss.get(missKey) ?? 0) + 1;
			miss.set(missKey, n);
			if (n >= 3) {
				quiet(`会话 ${name} 连续 ${n} 次不在接口返回里（可能已删除）`);
				// 🔴 key 必须由调用方传进来：这个函数在模块作用域里，拿不到 DouyinChannel 的局部变量。
				//    2026-11-30 审查 #248 时这里是 `key` 未定义的 ReferenceError —— 整段熔断是死代码。
				if (key !== '') {
					ctx.inbox.failRead(key, '会话不在接口返回里（可能已删除/对方注销）');
					ctx.markReadFailed(key);
				}
				return null;
			}
		}
		quiet(expectConvId !== '' || wantPeer !== ''
			? `游标里的会话不在快路径返回里（${convs.length} 个）`
			: '第一次读这个会话（先用浏览器建立身份）');
		return null;
	}
	// 命中了：把这个会话的失配计数清掉
	try { ctx._httpMiss?.delete(wantPeer || expectConvId) } catch { /* 清不掉不影响 */ }

	/**
	 * 快路径交给调用方的消息：**过滤掉「既没文字也没媒体」的**。
	 * 这类消息进到 normalizeDouyinMessage 也会被丢弃，与其在入库阶段静默蒸发，
	 * 不如在这里跳过并记一条 warn —— 字段真的变了的时候日志里能看见。
	 */
	const keep = hit.messages.filter((m) => String(m.text ?? '').trim() !== '' || m.media || m.cardAweme);
	const dropped = hit.messages.length - keep.length;
	if (dropped > 0) {
		ctx.log('warn', `[fish-soul] 抖音会话「${name}」有 ${dropped} 条消息解析不出文字和媒体，已跳过（可能是未知消息类型或接口字段变更）`);
	}
	return {
		ok: true,
		via: 'http',
		convId: hit.convId,
		// 平台会话列表自己给的**对端 uid**（不是游标反查出来的）——
		// 写库前按 uid 对账时用它当「这一轮拿到的会话对端是谁」。
		peerUid: String(hit.peerUid ?? ''),
		needsPageRead: false,
		messages: keep.map((m) => ({ ...m, convId: hit.convId })),
		ms: rr.ms,
	};
}

/** 与 douyin.js 里同名的错误文本化（保持不影响循环依赖：这里独立一份最小实现）。 */
function errText(error) {
	return String(error instanceof Error ? error.message : error);
}

/** 落盘 cookie 的默认 TTL（毫秒）。 */
const COOKIE_TTL_MS = 24 * 3600_000;
/** 主动重抓 cookie 的最小间隔。cookieAgeMs() 未知时返回 Infinity，不节流会每轮都抓。 */
const COOKIE_REFRESH_GAP_MS = 3600_000;

/**
 * 平台侧映射：会话名 → 对端 uid。
 *
 * 页面会话列表给的是「名字 + 最后一条正文」，HTTP 会话列表给的是「最后一条正文 + 对端 uid」。
 * 按**最后一条正文**把两边对上，就得到「这个名字对应哪个 uid」——
 * 两边都是平台数据，**不依赖游标**（游标反查出来的名字是自证的，不能当证据）。
 *
 * ⚠️ 对不上（撞名 / 没命中 / 多条命中）就**不猜**：宁可当「这个会话的 uid 确定不了」。
 *
 * @param {Array<{name?: string, preview?: string}>} domRows 页面会话列表
 * @param {Array<{preview?: string, peerUid?: string}>} httpItems HTTP 会话列表
 * @returns {Map<string,string>} 会话名 → 对端 uid
 */
export function peerUidByName(domRows, httpItems) {
	const out = new Map();
	const items = (httpItems ?? []).filter((x) => String(x?.peerUid ?? '') !== '');
	/** 同一个名字出现多次 ⇒ 确定不了（不写，宁可「不知道」也不猜）。 */
	const seen = new Map();
	for (const row of domRows ?? []) {
		const name = String(row?.name ?? '').trim();
		const preview = String(row?.preview ?? '').trim();
		if (name === '') continue;
		// ⚠️ 同名出现多次 ⇒ **不写**：同名不同 preview 时两行会各自命中唯一的 HTTP 项，
		//    后者覆盖前者 ⇒ Map 里只剩一条 ⇒ 两向都坏（legit 批次被误判丢弃 /
		//    「按名字重捕」那轮把别人的会话当成目标放行）。
		const seenTimes = (seen.get(name) ?? 0) + 1;
		seen.set(name, seenTimes);
		if (seenTimes > 1) { out.delete(name); continue; }
		if (preview === '') continue;
		let hits = items.filter((x) => String(x?.preview ?? '').trim() === preview);
		if (hits.length === 0) {
			// 页面上的预览可能被截断 / 带了时间后缀 ⇒ 退一步用「互相包含」，但仍要求唯一命中。
			hits = items.filter((x) => {
				const p = String(x?.preview ?? '').trim();
				return p !== '' && (p.includes(preview) || preview.includes(p));
			});
		}
		if (hits.length !== 1) continue;   // 撞名 / 没命中 ⇒ 不猜
		out.set(name, String(hits[0].peerUid));
	}
	return out;
}

/**
 * 快路径会话列表：先把纯 HTTP 批量快照转成与 DOM 同形状的列表；拿不到就交给 DOM。
 *
 * 从 `DouyinChannel.pollInner` 抽出（2026-11-30）：douyin.js 有 < 1500 行硬约束。
 * 语义一字未改 —— 只是把 `this` 换成注入的 `ctx`。
 *
 * @returns {Promise<null | { ok: boolean, conversations: Array, via?: string, error?: string }>}
 *   `null` = 「这一轮用不了快路径」（调用方退 DOM，**不是错误**）；
 *   对象 = 拿到了，或者明确失败（登录失效会带 `ok:false` + `error`）。
 */
export async function resolveConversationList({ ctx, readAllConversations, readLimit, domListEveryMs }) {
	/**
	 * ⭐ 2026-11-29：**快路径优先**。
	 *
	 * 原来这里第一件事就是 `driver.checkLogin()` + `driver.list()`，两个都要浏览器：
	 * `checkLogin` 走 CDP，`list` 要打开私信面板并读 DOM（实测几十秒到几分钟）。
	 * 也就是说「消息早就到了」这段时间全花在**为了读一条消息而先开浏览器**上。
	 *
	 * 现在：先用纯 HTTP 拿一次批量快照（~1s）。
	 *   · 拿到 ⇒ 登录态由它自己证明（profile/self 返回 uid 就是活着），会话列表用它，
	 *     于是这一轮**完全不用碰浏览器**。
	 *   · 拿不到 ⇒ 老路一行不改（checkLogin → list → 逐会话读 DOM）。
	 * `_httpBatch` 同时给下面的 readViaHttp 复用，一轮只请求一次。
	 */
	/**
	 * 🔴 落盘 cookie 会过期，而这里以前**没有过期判断**（用户报障，2026-12-01）：
	 *    `douyin-cookie.json` 是三天前存的，文件一直在 ⇒ 每次都拿它去请求 ⇒
	 *    抖音回「未登录」⇒ 整条私信链路卡死，而同一时刻浏览器里明明是登录着的
	 *    （自检 `loggedIn: true`、CDP 能读到 sessionid）。
	 *
	 *    更糟的是 `kind === 'login'` 那条分支以前直接 `return`（返回 undefined）：
	 *    调用方 `pollInner` 看到 `!list?.ok` 就抛「读不到会话列表」，
	 *    于是**永远走不到 DOM 兜底** —— 页面明明是活的也读不了。
	 *
	 *    两道保护：
	 *      ① 落盘太久（TTL）就先主动重抓 —— 防的是「连它还有没有效都无从判断」，
	 *         不是「放一天就一定过期」（有效期由 sid_guard 决定，见下方注释）；
	 *      ② 真回「未登录」再重抓一次，仍然失败才报明确错误。
	 */
	/**
	 * ⚠️ 必须节流：`cookieAgeMs()` 在「不知道落盘时间」时返回 Infinity
	 *    （老版本写的文件、或 `saveCookies` 写盘失败），而 `Infinity > TTL` 恒真 ——
	 *    不节流就是**每轮轮询都去 CDP 抓一次**（最坏 5s + 10s），把快路径的意义全吃掉。
	 *    一小时最多试一次。
	 */
	const nowMs = Date.now();
	if (ctx.douyinCookieText() !== ''
		&& (ctx.http?.cookieAgeMs?.() ?? 0) > COOKIE_TTL_MS
		&& nowMs - (ctx._lastCookieRefreshAt ?? 0) > COOKIE_REFRESH_GAP_MS) {
		ctx._lastCookieRefreshAt = nowMs;
		const ok = await ctx.refreshCookies?.().catch(() => false);
		if (ok !== true) ctx.log?.('warn', '[fish-soul] 抖音 cookie 缓存过旧，重新抓取失败，这轮仍用旧的重试');
	}
	let batch = null;
	/** 快路径报「未登录」的原因。DOM 兜底也失败时用它给出更具体的错误文案。 */
	let loginError = '';
	if (ctx.douyinCookieText() !== '') {
		try {
			const r = await readAllConversations({ cookie: ctx.douyinCookieText(), limit: readLimit });
			if (r?.ok) batch = r;
			else if (r?.kind === 'login') {
				const refreshed = await ctx.refreshCookies?.().catch(() => false);
				if (refreshed === true) {
					const again = await readAllConversations({ cookie: ctx.douyinCookieText(), limit: readLimit }).catch((error) => ({ ok: false, kind: 'http', error: errText(error) }));
					if (again?.ok) batch = again;
				}
				// 🔴 救不回来时**不要在这里 return** —— 那会让 pollInner 抛错，
				//    DOM 兜底一次都不会试。而用户报障的核心场景正是「cookie 文件坏了、
				//    浏览器里却明明登录着」：那条路只有浏览器能救。
				//    所以只是记下原因，落到下面的 checkLogin() → DOM 路径；
				//    DOM 也认不出登录态时才真的失败（见下面那个分支）。
				if (batch === null) loginError = String(r?.error ?? '拿不到会话列表');
			}
		} catch { /* 异常 ⇒ batch 保持 null，走老路 */ }
	}
	const loggedIn = batch !== null ? true : await ctx.driver.checkLogin();
	ctx.host.loggedIn = loggedIn;
	if (!loggedIn) {
		ctx.notify('douyin.login', '抖音小号掉登录了（或者还没登录），去设置页「抖音」里扫码登录一下');
		// 快路径和浏览器都说没登录，才是真的没登录。带上快路径的原因，别让用户只看到一句空话。
		return { ok: false, conversations: [], error: loginError === '' ? '抖音未登录（浏览器里也认不出登录态）' : `抖音登录态失效：${loginError}` };
	}
	ctx.notify('douyin.login', null);
	await ctx.drainInbox();
	/**
	 * 会话列表：快路径有就用它「伪造」一份和 DOM 同形状的列表。
	 *
	 * ⚠️ 形状必须和 `dmList` 完全一致（name / time / preview / unread），否则下面那段
	 *    「判 changed / 判 unread / 排 todo」的逻辑会读到 undefined。
	 *    快路径没有昵称，所以 name 只能从**已有游标**反查（convId → name）。
	 *    反查不到的新会话 name 留空 ⇒ 下面 `filter` 会把它滤掉 ⇒
	 *    它这一轮不进 todo，下一轮由「浏览器路」正常接管（第一次见必须靠 DOM 建身份）。
	 */
	let list;
	if (batch !== null) {
		const nameByConv = new Map();
		try {
			for (const row of ctx.db.prepare("SELECT value FROM kv WHERE key LIKE 'douyin.conv.%' AND key NOT LIKE 'douyin.convId.%'").all()) {
				const v = JSON.parse(row.value);
				if (v?.convId && v?.name) nameByConv.set(String(v.convId), String(v.name));
			}
		} catch { /* 反查失败 ⇒ 会退化成空列表 ⇒ 走下面 DOM 兜底 */ }
		/**
		 * `unread` 用**真实时间戳**算，别抄 DOM 角标：
		 * 「最后一条不是自己发的 且 比上次读到的还新」就是有没读过的新消息。
		 * 这比角标准 —— 角标会因为「在别的端读过」而消失，消息其实还没入库。
		 */
		const lastTheirsMs = (x) => {
			for (let i = x.messages.length - 1; i >= 0; i--) if (!x.messages[i].fromMe) return x.messages[i].timeMs;
			return 0;
		};
		const mapped = batch.conversations.map((x) => {
			const name = nameByConv.get(x.convId) ?? '';
			const st = name === '' ? null : getKv(ctx.db, `douyin.conv.${sha1(name).slice(0, 16)}`, null);
			const seenAt = Number(st?.readAt) || 0;
			return {
				name,
				// 下面 sig 由 `${time}|${preview}` 拼成 —— preview 用真实的最后一条正文，
				// 它变了就说明有变化，判 changed 与 DOM 路完全一致
				preview: x.preview,
				unread: lastTheirsMs(x) > seenAt,
				/**
				 * 时间给**真实毫秒**而不是 DOM 那种「3分钟前」文本。
				 * `convTimeMs` 认不出毫秒串会返回 0，而 0 会让下面的
				 * `recent = changed`（保守：变了就认为新鲜）—— 那正是我们要的语义，
				 * 所以这里干脆交空串，把判断权交给 preview/changed，不伪造人类可读时间。
				 */
				time: '',
			};
		});
		// 一条名字都反查不到 ⇒ 游标还不成体系（刚装 / 刚换号），老实走 DOM
		list = mapped.some((x) => x.name !== '') ? { ok: true, conversations: mapped, via: 'http', independentNames: null } : null;
	}
	if (list === undefined || list === null) {
		const domList = await ctx.driver.list();
		// 平台侧映射：这一轮拿到的 DOM 会话列表 ⋈ 上面取到的 HTTP 会话列表。
		ctx._peerUidByName = peerUidByName(domList?.conversations, batch?.conversations);
		ctx._peerUidByNameAt = Date.now();
		// 🔴 驱动给的会话名才是**独立于游标**的证据（快路径那批名字是从游标反查的 ⇒ 自证 ⇒ 不算）。
		//    ⚠️ 这份名单只覆盖**页面当前渲染出来**的会话（dmList 不滚动加载，条数还有上限），
		//    所以「不在名单里」证明不了「会话已经没了」—— 判据与代价见 PR 正文。
		const domNames = (domList?.conversations ?? []).map((r) => String(r?.name ?? '').trim()).filter(Boolean);
		list = domList?.ok ? { ...domList, via: 'dom', independentNames: new Set(domNames) } : domList;
		ctx._httpBatch = null;   // 走了 DOM ⇒ 这一轮的快照不算数，别让 readViaHttp 复用它
	} else {
		// 快路径这份快照直接交给 readViaHttp 复用，省掉重复请求
		ctx._httpBatch = { at: Date.now(), res: batch };
		/**
		 * ⭐ 定期补扫 DOM 会话列表：捞「快路径看不见的会话」。
		 *
		 * 快路径只返回已建立会话，**陌生人不在里面**（实测见 DOM_LIST_EVERY_MS 注释）。
		 * 不补这一步，陌生人发的私信会永远收不到 —— 这是快路径引入的回归。
		 *
		 * 合并规则：**DOM 为准**（名字准、含陌生人），快路径补上 DOM 没列出来的。
		 * 拿到陌生人之后它只是个名字，`readViaHttp` 匹配不上会返回 null，
		 * 自动退回 DOM 建立身份 —— 这正是「第一次见」该走的路。
		 */
		if (Date.now() - (ctx._lastDomListAt ?? 0) > domListEveryMs) {
			ctx._lastDomListAt = Date.now();
			try {
				const dom = await ctx.driver.list();
				// 平台侧映射：DOM 会话列表（name + preview）⋈ HTTP 会话列表（preview + peerUid）。
				// 两边都是平台数据，**不依赖游标** ⇒ 可以当「目标会话是谁」的独立证据。
				ctx._peerUidByName = peerUidByName(dom?.conversations, batch?.conversations);
				ctx._peerUidByNameAt = Date.now();
				if (dom?.ok && Array.isArray(dom.conversations) && dom.conversations.length) {
					const byName = new Map();
					for (const row of list.conversations) {
						const n = String(row?.name ?? '').trim();
						if (n !== '') byName.set(n, row);
					}
					for (const row of dom.conversations) {
						const n = String(row?.name ?? '').trim();
						if (n !== '') byName.set(n, row);   // DOM 覆盖（名字/未读角标更准）
					}
					const added = [...byName.keys()].filter((n) => !list.conversations.some((r) => String(r?.name ?? '').trim() === n));
					if (added.length) ctx.log('info', `[fish-soul] 补扫发现快路径看不到的会话 ${added.length} 个：${added.join('、')}`);
					// 独立名单只收**页面（驱动）来的**名字；快路径那批（游标反查）不算证据。
					const domNames = new Set(dom.conversations.map((r) => String(r?.name ?? '').trim()).filter(Boolean));
					list = { ok: true, conversations: [...byName.values()], via: 'http+dom', independentNames: domNames };
				}
			} catch { /* 补扫失败不影响这一轮快路径 */ }
		}
	}
	if (!list?.ok) throw new Error(list?.error || '读不到会话列表');
	return list;
}

/**
 * 先试纯 HTTP 快路径；任何异常都当「不可用」返回 null，调用方原样走 DOM。
 *
 * 从 `DouyinChannel.readConversation` 抽出（2026-11-30，<1500 行约束）。
 * 语义一字未改 —— 只是把 `this` 换成注入的 `ctx`、`errText` 由调用方传入。
 *
 * @returns {Promise<null | { ok: true, via: 'http', convId: string, messages: any[], ms: number }>}
 */
export async function tryHttpRead({ ctx, name, expectConvId, st, key, errText }) {
	let httpRes = null;
	try {
		httpRes = await ctx.readViaHttp({ name, expectConvId, st, key });
	} catch (error) {
		ctx.log('info', `[fish-soul] 快路径异常（当成不可用，走浏览器）：${String(errText ? errText(error) : error).slice(0, 120)}`);
		httpRes = null;
	}
	return httpRes;
}

/** uid → { name, at }。补名只在「cursor 里还没有这个人」时发请求，缓存兜住改名前的重复查询。 */
const senderNameCache = new Map();
const SENDER_NAME_TTL_MS = 6 * 3600_000;
/** 单次补名的批次上限（每批 20 个、单批超时 10s）：大群首读别让补名把读循环卡住；没查到的靠后续轮询缓存补齐。 */
const SENDER_NAME_MAX_BATCHES = 2;

/**
 * 群消息补发送者昵称（2026-12-09 #342）。
 *
 * 两条接口路（快路径 / protobuf 桥）的群消息都只有发送者数字 uid + sec_uid，
 * **没有昵称**；DOM 路有昵称却没有 uid。IM 用户资料接口（只认 Cookie）能把
 * sec_uid 换成昵称，于是接口路自己就能落真实名字，不用再等 DOM 对齐。
 *
 * 只补「当前 cursor 里还没有、且这批消息也没带名字」的发送者：
 *   · 已学到的成员直接跳过，不重复请求；
 *   · 任一步失败都静默放弃 —— 补名是锦上添花，不能影响消息入库。
 *
 * @param {object} ctx DouyinChannel（用它的 http 客户端）
 * @param {object[]} messages 本批消息（原地写 senderName）
 * @param {Record<string,string>} members cursor 里已学到的 uid → 昵称
 */
export async function fillGroupSenderNames(ctx, messages, members = {}) {
	if (!Array.isArray(messages) || messages.length === 0) return;
	if (typeof ctx?.http?.imUserInfo !== 'function') return;

	const need = new Map(); // uid → secUid
	for (const m of messages) {
		if (!m || m.fromMe !== false) continue;
		if (String(m.senderName ?? '').trim() !== '') continue;
		const uid = String(m.senderId ?? '').trim();
		if (uid === '' || !/^\d+$/.test(uid)) continue;
		if (String(members?.[uid] ?? '').trim() !== '') continue;
		const sec = String(m.secUid ?? '').trim();
		if (sec === '') continue; // 没有 sec_uid 就无从查起（DOM 路消息就是这样）
		if (!need.has(uid)) need.set(uid, sec);
	}
	if (need.size === 0) return;

	const now = Date.now();
	const names = new Map(); // uid → name
	const toQuery = [];
	for (const [uid, sec] of need) {
		const hit = senderNameCache.get(uid);
		if (hit && hit.sec === sec && now - hit.at < SENDER_NAME_TTL_MS) names.set(uid, hit.name);
		else toQuery.push(sec);
	}
	const maxQueryIds = 20 * SENDER_NAME_MAX_BATCHES;
	for (let i = 0; i < toQuery.length && i < maxQueryIds; i += 20) {
		const batch = toQuery.slice(i, i + 20);
		let r;
		try {
			r = await ctx.http.imUserInfo(batch);
		} catch {
			continue; /* 补名失败不影响入库：下一轮还会再试 */
		}
		const data = Array.isArray(r?.data) ? r.data : [];
		for (const u of data) {
			const uid = String(u?.uid ?? '').trim();
			const name = String(u?.nickname ?? '').trim();
			if (uid === '' || name === '') continue;
			names.set(uid, name);
			senderNameCache.set(uid, { name, sec: need.get(uid) || '', at: now });
			capMap(senderNameCache, 5000);
		}
	}
	if (names.size === 0) return;
	for (const m of messages) {
		if (!m || m.fromMe !== false) continue;
		if (String(m.senderName ?? '').trim() !== '') continue;
		const name = names.get(String(m.senderId ?? '').trim());
		if (name !== undefined) m.senderName = name;
	}
}
