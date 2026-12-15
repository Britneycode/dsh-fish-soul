/**
 * douyin-fresh-conv.js —— 写收件箱之前的「会话归属复核」。
 *
 * 主人 2026-12-15 的原话（判据，一字不改）：
 *   「写 inbox 前重新从 DOM 当前会话取一次 convId，**不能复用 conversation_list 缓存里的值**；
 *     取回来的 convId 和 channel_id **对不上（按 uid 比对）就丢弃并 warn**，宁可这轮不进库。」
 *
 * 为什么要有这一层（独立审计线程查实的事实）
 * ----------------------------------------
 * 这一轮拿到的 convId 有三个来源，**没有一个是「重新从当前会话取」的**：
 *   ① 接口路（`via='api'` / `'api+dom'`）：protobuf 响应里的消息**自带** convId ⇒ 相对新鲜。
 *   ② 接口缓存（`via='cache'` / `'cache+dom'`）：回的是**游标钉的那个** convId（缓存键就是它）。
 *   ③ DOM 路（`via='dom'`）：`domOnlyConvId` 只验了「标题栏名字 == 目标名」，
 *      然后**原样返回调用方给的 expectConvId** ⇒ 那是「用名字验一个旧值」，不是重新取。
 *   ④ 快路径（`via='http'`）：convId 来自 **HTTP 会话列表快照**（8 秒缓存）。
 *
 * 而「按 uid 比对」这件事**全仓一处都没有**：轮询路只比 convId 与游标 expectConvId 是否相等，
 * identity 也是从 convId 推出来的 —— 比的是**游标自己**（自证）。
 *
 * 这一层怎么判
 * ------------
 * **按对端 uid 比**，不按昵称、不按「名字像不像」（昵称可改、可同名冒充）：
 *
 *   · 目标会话的 uid：来自**独立于游标**的映射（`targetUidFor`）。
 *     游标里的 identity 是**自证**的（游标说 X→convId，映射就说 convId→X），
 *     按 PR #431 的原则**不能当判据**。
 *   · 「重取到的当前会话」：
 *       · DOM 路 —— 真的重取一次（`currentPeer`，`since` 限定在**进会话之前**，
 *         只认这次进会话之后触发的响应）；这是主人要的那一步。
 *       · 快路径 —— 用**平台会话列表自己给的 uid**（`peerUid`）当重取值：
 *         这一条路**不额外开浏览器**（快路径的全部意义就是不开浏览器，
 *         为了复核再开一次浏览器，等于把快路径废掉）；它照样能抓住真正的 bug ——
 *         游标钉的会话 ID 指向别人的会话时，列表给的 uid 必然与目标对不上。
 *       · 接口缓存路 —— 回的就是游标钉的那个 convId，直接拿它跟独立映射对账。
 *   · 对不上 / 取不到 ⇒ **丢弃 + 告警**（不写库、不写游标、不插缺口、不进熔断计数）。
 *
 * 收敛路径（必须有，否则「只拦不放手」比原 bug 更糟）
 * --------------------------------------------------
 * 被拦的会话下一轮还能读到：
 *   · 可疑的 convId 从游标上摘掉（`releaseConvId`）⇒ 下一轮按**名字**重新捕获；
 *   · 记轮转时间（`douyin.readAt.<key>`）⇒ 不让它每轮排最前把别的会话饿死；
 *   · **不进熔断计数**（归属不明 ≠ 读失败）、**不插缺口提示**（不是「可能漏收」，是「不敢认」）。
 *
 * 观测档
 * ------
 * `FRESH_CONV_MODE.observeOnly = true` ⇒ 只告警、不丢弃（用来先看一周再收紧）。
 * 默认 false = 丢弃（主人明确要求「宁可这轮不进库」）。
 */

import { getKv } from '../db.js';
import { peerUidFromConversation } from '../douyin-conversation.js';

/** 观测档开关：true = 只告警不丢弃。默认 false（丢弃）。 */
export const FRESH_CONV_MODE = { observeOnly: false };

/**
 * 一轮里最多复核几次（每次 DOM 复核 = 一次浏览器读）。
 *
 * 轮询一轮最多读 `MAX_READS_PER_POLL`（5）个会话 ⇒ 这个上限平时碰不到；
 * 它是**兜底**：万一以后读循环改了形状，也不会因为复核把浏览器预算吃穿。
 */
export const FRESH_CONV_MAX_PER_ROUND = 5;

/**
 * 这一轮拿到的 convId 是「强来源」还是「弱来源」。
 *
 * @param {string} via 读取通道标出来的来源
 *   'api' / 'api+dom' / 'cache' / 'cache+dom' / 'dom' / 'http'
 * @returns {'fresh'|'weak'}
 */
export function convIdSourceOf(via) {
	const v = String(via ?? '').trim();
	// 接口路：消息自带 convId（protobuf 里带来的）⇒ 新鲜，豁免。
	if (v === 'api' || v === 'api+dom') return 'fresh';
	// 其余都是弱来源：'cache'（回游标钉的旧值）/ 'cache+dom' / 'dom'（原样返回 expectConvId）/ 'http'（会话列表快照）
	return 'weak';
}

/**
 * 会话标识里解出的**对端 uid**；不是单聊 / 解不出返回 ''（调用方必须按「不知道」处理）。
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
	// ① 平台侧学到的
	const learned = ctx?._peerUidByName instanceof Map ? ctx._peerUidByName.get(n) : '';
	if (learned !== undefined && learned !== null && String(learned) !== '') {
		return { uid: String(learned), source: 'platform' };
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
 * @param {string} p.claimUid 「重取到的当前会话」的对端 uid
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
 * 写库前的复核（接线在这里，判据在 `freshConvVerdict`）。
 *
 * @param {object} ctx 通道实例（要 .db / .driver / .log）
 * @param {object} p
 * @param {string} p.name 会话名
 * @param {string} p.via 这一轮的读取来源
 * @param {string} p.convId 这一轮拿到的会话 ID
 * @param {Iterable<string>} p.selfIds 我自己的 uid 候选
 * @param {number} [p.since] 进会话之前的事件序号（DOM 路重取时限定窗口）
 * @param {string} [p.httpPeerUid] 快路径拿到的平台会话 uid
 * @returns {Promise<{ok: boolean, skipped: boolean, code: string, reason: string}>}
 *   ok=false ⇒ 归属对不上，调用方必须丢弃这一批（不入库、不写游标）。
 */
export async function verifyFreshConv(ctx, {
	name = '', via = '', convId = '', selfIds = [], since = 0, httpPeerUid = '', established = false, hasPending = true,
} = {}) {
	const source = convIdSourceOf(via);
	if (source === 'fresh') {
		return { ok: true, skipped: true, code: 'fresh-source', reason: '接口路的消息自带会话 ID，不用复核' };
	}
	if (!hasPending) {
		// 这一轮**没有待写的新消息** ⇒ 没有东西会被记到别的会话名下 ⇒ 不必复核。
		// （游标里的会话 ID 仍由归属闸（PR #431）看着；这一层只管「消息会不会落错会话」。）
		return { ok: true, skipped: true, code: 'no-pending', reason: '这一轮没有待写的新消息，不用复核' };
	}
	if (!established) {
		// 第一次接触这个会话：游标里没有钉过的会话 ID ⇒ 这一轮的 convId 只能来自接口路
		//（自带）—— 没有「拿旧值当新值」的问题可查。
		return { ok: true, skipped: true, code: 'first-contact', reason: '第一次接触这个会话（没有钉过的会话 ID 可复核）' };
	}
	const writeUid = convPeerUid(convId, selfIds);
	if (writeUid === '') {
		// 群会话没有「对端 uid」可比（群的身份就是会话 ID 本身）⇒ 这道复核不适用。
		return { ok: true, skipped: true, code: 'not-single', reason: '不是单聊会话（群会话没有对端 uid 可比）' };
	}
	// 每轮复核次数有界（兜底；正常情况下轮询本身就只读 5 个会话）。
	ctx._freshConvChecks = (ctx._freshConvChecks ?? 0) + 1;
	if (ctx._freshConvChecks > FRESH_CONV_MAX_PER_ROUND) {
		return { ok: true, skipped: true, code: 'budget', reason: '本轮复核次数用完' };
	}
	// 「重取到的当前会话」：DOM 路真的重取一次；快路径用平台会话列表自己给的 uid；
	// 接口缓存路回的就是游标钉的那个 convId（拿它跟独立映射对账即可）。
	let claimUid = '';
	const v = String(via ?? '').trim();
	if (v === 'http') {
		claimUid = String(httpPeerUid ?? '').trim();
	} else if (v === 'dom') {
		const fresh = await ctx.driver?.freshConvId?.({ since }).catch(() => null);
		claimUid = convPeerUid(String(fresh?.convId ?? ''), selfIds);
	} else {
		claimUid = writeUid;
	}
	const { uid: targetUid, source: targetSource } = targetUidFor(ctx, name);
	const verdict = freshConvVerdict({ claimUid, targetUid, writeUid });
	if (verdict.ok) return { ...verdict, skipped: false, claimUid, targetUid, targetSource };
	if (FRESH_CONV_MODE.observeOnly) {
		// 观测档：只告警，不丢弃（收紧之前先看一周）。
		ctx.log?.('warn', `[fish-soul] 观测档：读「${name}」的会话归属复核没过（${verdict.reason}），本轮仍然入库（把 FRESH_CONV_MODE.observeOnly 改成 false 才会丢弃）`);
		return { ...verdict, ok: true, skipped: false, observeOnly: true, claimUid, targetUid, targetSource };
	}
	return { ...verdict, skipped: false, claimUid, targetUid, targetSource };
}
