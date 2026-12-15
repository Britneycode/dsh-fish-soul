/**
 * douyin-fresh-conv.js —— 写收件箱之前的「会话归属复核」。
 *
 * 主人的原话（判据，一字不改）：
 *   「写 inbox 前重新从 DOM 当前会话取一次 convId，不能复用 conversation_list 缓存里的值；
 *     取回来的 convId 和 channel_id 对不上（按 uid 比对）就丢弃并 warn，宁可这轮不进库。」
 *
 * 这一版按独立复审（2026-12-15）改了四件事。**哪条路做了什么，如实写在这里**：
 *
 *  ① DOM 路（via='dom'）：**真的重取一次当前会话**（currentPeer：聊天区标题栏认人 +
 *     只认进会话之后触发的响应），把重取到的会话 ID 解成对端 uid，再跟独立映射比。
 *  ② 接口路（via='api' / 'api+dom' / 'cache' / 'cache+dom'）：**不重取**（重取要开浏览器，
 *     而这条路本来就不用浏览器），但**照样对账**：
 *       claim  = 这一轮拿到的会话 ID 里解出的对端 uid；
 *       target = 独立映射（页面会话列表 ⋈ HTTP 会话列表 / person 表 / 主人确认过的候选）。
 *     ⚠️ 早期版本把接口路当「新鲜」豁免 —— 是错的：`pickMessages` 在游标钉了会话 ID 时
 *     只接受自带该会话 ID 的响应 ⇒ 接口路写下去的会话 ID 恒等于游标里的旧值 ⇒
 *     「新鲜」这个前提不成立（复审实测：游标钉着别人的会话 ⇒ 别人的消息入库、零告警）。
 *  ③ 快路径（via='http'）：**不额外开浏览器**，只做 uid 交叉对账。
 *     claim 来自**会话 ID 字符串本身**（0:1:<我>:<对方>）——
 *     ⚠️ 不用会话列表项给的 `peerUid` 字段：那个字段本身就是从会话 ID 推出来的
 *     （douyin-http-fast.js 的 peerUidOf）⇒ 拿它当 claim 等于「自己跟自己比」。
 *     target 来自「页面会话列表 ⋈ HTTP 会话列表」（两个列表按最后一条正文对上）。
 *  ④ 群会话：没有「对端 uid」可比 ⇒ 这道闸不适用（跳过）。
 *  ⑤ DOM 路的**会话名**（2026-12-15 复审 MAJOR 修复）：页面此刻打开的会话，标题写着 N，
 *     那它就是 convId X —— 「名字 ↔ 会话 ID」这份映射来自**页面**，不来自游标。
 *     为什么必须用它：独立映射（① 平台侧 / ② person 表 / ③ 主人候选）在生产里
 *     **几乎必然为空**（真机库 134 行 person 只有 2 行有 douyin_uid，真人会话那行根本没有）
 *     ⇒ 没有它，被污染的游标身份会一直钉着 ⇒ 每轮都被拦 ⇒ 消息永远进不来（**永久失联**）。
 *     标题对不上 ⇒ 仍然丢弃 + 告警（这道闸不许放松）。
 *
 * 对不上 ⇒ **丢弃 + 告警**（不写库、不写游标、不插缺口、不进熔断计数），
 * 记轮转时间（不让它每轮排最前把别的会话饿死），并把可疑的会话 ID 从游标上摘掉。
 *
 * 观测档：`FRESH_CONV_MODE.observeOnly = true` ⇒ 只告警、不丢弃（默认 false = 丢弃）。
 */

import { getKv } from '../db.js';
import { peerUidFromConversation } from '../douyin-conversation.js';
import { currentPeer } from './vendor/douyin-bridge/douyin-dm.mjs';

/** 观测档开关：true = 只告警不丢弃。默认 false（丢弃）。 */
export const FRESH_CONV_MODE = { observeOnly: false };

/**
 * 平台侧映射（页面会话列表 ⋈ HTTP 会话列表）的保质期。
 *
 * 这份映射**只在拿到页面会话列表时刷新**（DOM 兜底那轮，或每 3 分钟一次的补扫），
 * 纯快路径的轮次沿用上次的 ⇒ 可能隔很久。平台换号 / 账号切换都会改对端 uid，
 * 映射停在旧值上就会把 legit 批次误判成「对不上」（fail-closed 的代价是漏收）。
 * ⇒ 超过这个时长就不再拿它当判据（改用 person 表 / 主人确认过的候选；都没有就是
 *    「确定不了」⇒ 丢弃）。
 *
 * 一小时 = 连续 20 次补扫（每 3 分钟一次）都没成功，才算真的陈旧。
 */
const PLATFORM_MAP_TTL_MS = 60 * 60_000;

/**
 * 会话标识里解出的**对端 uid**；不是单聊 / 解不出返回 ''（调用方必须按「不知道」处理）。
 *
 * ⚠️ uid 一律按**字符串**用：抖音 uid 19 位，过 `Number()` 会截断（仓库老坑）。
 *
 * @param {string} convId
 * @param {Iterable<string>} selfIds 我自己的 uid 候选
 */
export function convPeerUid(convId, selfIds) {
	return peerUidFromConversation(convId, selfIds);
}

/**
 * 独立映射：会话名 → 对端 uid。
 *
 * 三个来源，**都独立于轮询游标**：
 *   ① 平台侧（最可靠）：页面会话列表（name + preview）⋈ HTTP 会话列表（preview + peerUid）
 *      —— 按最后一条正文对上，对不上（撞名 / 没渲染出来）就当没有。
 *      ⚠️ 这份映射带时间戳（`_peerUidByNameAt`）：超过保质期就不作判据（见 PLATFORM_MAP_TTL_MS）。
 *   ② person 表：互动时学到的（display_name / aliases → douyin_uid）。
 *   ③ 主人确认过的候选（`douyin.uinCandidate.<name>`）—— 只对配过 QQ 链接的昵称有。
 *
 * ⚠️ 游标里的 identity **不在这里** —— 它是自证的（PR #431 的原则）。
 *
 * @param {object} ctx 通道实例（要 .db）
 * @param {string} name 会话名（昵称）
 * @returns {{uid: string, source: string}} uid 为空 = 确定不了
 */
export function targetUidFor(ctx, name) {
	const n = String(name ?? '').trim();
	if (n === '') return { uid: '', source: '' };
	// ① 平台侧学到的（**没过期才算数**）
	const map = ctx?._peerUidByName instanceof Map ? ctx._peerUidByName : null;
	const at = Number(ctx?._peerUidByNameAt ?? 0);
	if (map !== null && at > 0 && Date.now() - at < PLATFORM_MAP_TTL_MS) {
		const learned = map.get(n);
		if (learned !== undefined && learned !== null && String(learned) !== '') {
			return { uid: String(learned), source: 'platform' };
		}
	}
	// ② person 表（display_name 或别名精确匹配；别用 LIKE，避免「张」命中「张三」）
	try {
		const rows = ctx?.db?.prepare('SELECT douyin_uid, display_name, aliases FROM person').all() ?? [];
		for (const r of rows) {
			const uid = String(r?.douyin_uid ?? '').replace(/^(douyin:|uid:)/, '');
			if (!/^\d+$/.test(uid)) continue;
			if (String(r?.display_name ?? '') === n) return { uid, source: 'person' };
			let aliases = [];
			try { aliases = JSON.parse(r?.aliases ?? '[]'); } catch { aliases = []; }
			if (Array.isArray(aliases) && aliases.some((a) => String(a ?? '') === n)) {
				return { uid, source: 'person-alias' };
			}
		}
	} catch { /* 读不到就往下找 */ }
	// ③ 主人确认过的候选
	try {
		const c = getKv(ctx?.db, `douyin.uinCandidate.${n}`, null);
		const uid = String(c?.uid ?? '');
		if (/^\d+$/.test(uid)) return { uid, source: 'candidate' };
	} catch { /* 读不到就当没有 */ }
	return { uid: '', source: '' };
}

/**
 * 复核判定（纯函数，便于直接测）。
 *
 * @param {object} p
 * @param {string} p.claimUid 「这一轮拿到的会话」的对端 uid
 * @param {string} p.targetUid 目标会话的对端 uid（独立映射）
 * @param {string} p.writeUid 我们即将写入的会话的对端 uid
 * @returns {{ok: boolean, code: string, reason: string}}
 */
export function freshConvVerdict({ claimUid = '', targetUid = '', writeUid = '' } = {}) {
	if (targetUid === '') {
		return { ok: false, code: 'no-target-uid', reason: '目标会话的 uid 确定不了（没有独立映射，不敢认）' };
	}
	if (claimUid === '') {
		return { ok: false, code: 'no-claim-uid', reason: '重取不到当前会话的会话 ID / 对端 uid' };
	}
	if (claimUid !== targetUid) {
		return { ok: false, code: 'uid-mismatch', reason: `当前会话的对端 uid（${claimUid}）与目标会话（${targetUid}）对不上` };
	}
	if (writeUid !== '' && writeUid !== targetUid) {
		return { ok: false, code: 'write-mismatch', reason: `要写入的会话对端 uid（${writeUid}）与目标会话（${targetUid}）对不上` };
	}
	return { ok: true, code: 'ok', reason: 'ok' };
}

/**
 * 重取「当前打开的会话」的会话 ID。
 *
 * · DOM 路：真的重取一次（聊天区标题栏认人 + 只认进会话之后触发的响应）。
 * · 快路径 / 接口路：**不重取**（不额外开浏览器），只靠会话 ID 字符串里的对端 uid 对账。
 *
 * @param {object} ctx 通道实例
 * @returns {Promise<{convId: string, name: string}>}
 */
async function currentConvIdOf(ctx) {
	// 替换点：驱动自己实现了 freshConvId 就用它（测试里换假的驱动）。
	if (typeof ctx?.driver?.freshConvId === 'function') {
		const r = await ctx.driver.freshConvId().catch(() => null);
		return { convId: String(r?.convId ?? ''), name: String(r?.name ?? '') };
	}
	// 生产路径：浏览器归 host 管 ⇒ 会话 ID 与「进会话之前的事件序号」都问 host 要。
	const host = ctx?.host ?? null;
	const browser = host?.running ? host.browser : null;
	if (!browser) return { convId: '', name: '' };
	const since = Number(host.readSinceOf?.() ?? 0) || 0;
	try {
		const cur = await currentPeer({ browser, since });
		return { convId: String(cur?.convId ?? ''), name: String(cur?.name ?? '') };
	} catch {
		return { convId: '', name: '' };
	}
}

/**
 * 两个会话名是不是同一个（宽松比较）。
 *
 * 为什么不能直接 `===`：
 *   · 标题栏的名字带未读角标「张三(3)」⇒ 先剥掉；
 *   · 会话列表解析（douyin-dm.mjs）会把末尾 1~3 位数字当未读数剥掉（"用户3944399403" → "用户394439940"），
 *     标题栏不剥 ⇒ 仅容忍「一方是另一方严格前缀且多出的尾巴是 1~3 位数字」，且不放行孤立通用词「用户」，
 *     防止不同抖音默认账号（如「用户3944399403」与「用户8123456789」）或「小号1 / 小号2」被误判同名。
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameConvName(a, b) {
	const norm = (s) => String(s ?? '')
		.replace(/[（(]\s*\d+\s*[）)]\s*$/u, '')
		.replace(/\s+/gu, ' ')
		.trim();
	const x = norm(a), y = norm(b);
	if (x === '' || y === '') return false;
	if (x === y) return true;
	const [short, long] = x.length < y.length ? [x, y] : [y, x];
	if (short === '用户') return false;
	return long.startsWith(short) && /^\s*\d{1,3}$/.test(long.slice(short.length));
}

/**
 * 写库前的复核（判据在这里，接线在 douyin-cursor-ownership.js 的 guardFreshConv）。
 *
 * @param {object} ctx 通道实例（要 .db / .driver / .host / .log）
 * @param {object} p
 * @param {string} p.name 会话名
 * @param {string} p.via 这一轮的读取来源
 * @param {string} p.convId 这一轮拿到的会话 ID
 * @param {Iterable<string>} p.selfIds 我自己的 uid 候选
 * @param {boolean} [p.established] 游标里是不是已经钉过这个会话（之前接触）
 * @param {boolean} [p.hasPending] 这一轮有没有待写的新消息
 * @param {boolean} [p.previouslyBlocked] 这个会话**以前被归属闸拦过**吗（拦过 ⇒ 下一轮也要复核）
 * @param {string} [p.pinnedUid] 游标里钉着的身份（`douyin:<uid>` 里的 uid）—— 独立映射没有时的兜底
 * @returns {Promise<{ok: boolean, skipped: boolean, code: string, reason: string}>}
 *   ok=false ⇒ 归属对不上，调用方必须丢弃这一批（不入库、不写游标）。
 */
export async function verifyFreshConv(ctx, {
	name = '', via = '', convId = '', selfIds = [], established = false, hasPending = true, previouslyBlocked = false, pinnedUid = '',
} = {}) {
	// ① 这一轮**没有待写的新消息** ⇒ 没有东西会被记到别的会话名下 ⇒ 不必复核。
	//    （游标里的会话 ID 仍由归属闸（PR #431）看着；这一层只管「消息会不会落错会话」。）
	if (!hasPending) {
		return { ok: true, skipped: true, code: 'no-pending', reason: '这一轮没有待写的新消息，不用复核' };
	}
	// ② 群会话没有「对端 uid」可比（群的身份就是会话 ID 本身）⇒ 这道复核不适用。
	//    解不出对端也走这里（还不知道自己的 uid ⇒ 不猜）。
	const writeUid = convPeerUid(convId, selfIds);
	if (writeUid === '') {
		return { ok: true, skipped: true, code: 'not-single', reason: '不是单聊会话（群会话没有对端 uid 可比）' };
	}
	// ③ 第一次接触这个会话：游标里没有钉过的会话 ID ⇒ 这一轮的会话 ID 只可能来自
	//    「平台刚给的消息」⇒ 没有「拿旧值当新值」的问题可查。
	//    ⚠️ 但「以前被归属闸拦过」的会话不能走这条路：被拦过 ⇒ 丢弃 ⇒ 摘掉会话 ID
	//    ⇒ 下一轮就成了「第一次接触」⇒ 要是这时跳过复核，就等于「拦一次、以后不查了」。
	if (!established && !previouslyBlocked) {
		return { ok: true, skipped: true, code: 'first-contact', reason: '第一次接触这个会话（没有钉过的会话 ID 可复核）' };
	}
	// ④ claim：这一轮拿到的会话 ID 里的对端 uid。
	//    ⚠️ 从**会话 ID 字符串**解出来，不抄会话列表给的 uid 字段（那个字段就是从
	//    会话 ID 推出来的 ⇒ 同源，等于自己跟自己比）。
	let claimUid = writeUid;
	let freshConvId = '';
	let freshName = '';
	if (String(via ?? '').trim() === 'dom') {
		// DOM 路：真的重取一次当前会话。
		const fresh = await currentConvIdOf(ctx);
		freshConvId = String(fresh?.convId ?? '');
		freshName = String(fresh?.name ?? '');
		claimUid = convPeerUid(freshConvId, selfIds);
		if (claimUid === '') {
			return { ok: false, skipped: false, code: 'no-claim-uid', reason: '重取不到当前会话的会话 ID' };
		}
	}
	let { uid: targetUid, source: targetSource } = targetUidFor(ctx, name);
	let verdict = null;
	if (freshConvId !== '' && freshName !== '' && !sameConvName(freshName, name)) {
		// 🔴 标题对不上 ⇒ 当前打开的根本不是要写的那个会话 ⇒ 不许入库。
		//    （这道闸不许放松：名字对不上时，宁可这轮不进库。）
		verdict = { ok: false, code: 'dom-name-mismatch', reason: `当前打开的会话标题是「${freshName}」，与要写的「${name}」对不上` };
	} else {
		if (targetUid === '' && freshConvId !== '' && freshName !== '') {
			// 🔴 DOM 路：名字对上了 ⇒ 页面说的就是这个会话 ⇒ 目标 uid 就是它。
			//    这份证据**独立于游标**（来自页面标题），所以能救回被污染的游标身份
			//    ⇒ 否则每一轮都被拦 ⇒ 消息永远进不来（永久失联，见文件头 ⑤）。
			targetUid = claimUid;
			targetSource = 'dom-name';
		}
		if (targetUid === '') {
			// 独立映射没有、页面名也用不上 ⇒ 最后退化成「跟游标里钉着的身份比」。
			// ⚠️ 这是**弱证据**：它可能就是被污染的那个身份（接口路 / 快路径更是恒等）。
			//    所以它只是**最后一档**兜底，前面两档（独立映射 / 页面会话名）都拿不到才用它。
			const pinned = String(pinnedUid ?? '').trim();
			if (/^\d+$/.test(pinned)) { targetUid = pinned; targetSource = 'pinned'; }
		}
		verdict = freshConvVerdict({ claimUid, targetUid, writeUid });
	}
	if (verdict.ok) return { ...verdict, skipped: false, claimUid, targetUid, targetSource };
	if (FRESH_CONV_MODE.observeOnly) {
		// 观测档：只告警，不丢弃（收紧之前先看一周）。
		ctx.log?.('warn', `[fish-soul] 观测档：读「${name}」的会话归属复核没过（${verdict.reason}），本轮仍然入库（把 FRESH_CONV_MODE.observeOnly 改成 false 才会丢弃）`);
		return { ...verdict, ok: true, skipped: false, observeOnly: true, claimUid, targetUid, targetSource };
	}
	return { ...verdict, skipped: false, claimUid, targetUid, targetSource };
}
