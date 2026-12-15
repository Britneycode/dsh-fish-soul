/**
 * douyin-cursor-ownership.js —— 写游标之前的「归属闸」。
 *
 * 为什么需要（2026-12-15，issue「convId 被多个昵称共用 ⇒ 一条消息落多行」）：
 *   轮询游标的 key 是 `sha1(昵称)`，游标里记的 convId 却是**驱动返回的**。
 *   以前两者之间**没有任何校验** —— 驱动返回哪个 convId 就写进哪个昵称的游标。
 *   于是同一个 convId 会被好几个昵称共用：同一批消息按不同 channel_id 各入一行，
 *   而且游标会自我固化（expectConvId 从游标自推 ⇒ 下一轮继续读错的会话）。
 *
 * 两道闸（只判「证据够不够」，不猜）：
 *   ① 消息自证：单聊会话里，消息的发送者必须落在会话 ID 的两端之内。
 *      **整批**都不属于这个会话 ⇒ 驱动返回的 `convId` 与消息自相矛盾 ⇒ 不入库、不写游标。
 *      只有一部分越界 ⇒ 交给既有的「纵深闸」逐条丢弃（那些消息本来就会被过滤掉）——
 *      一条野消息不该把整个会话堵住。
 *      降级：一条 senderId 都没有（页面路的消息就是这样）⇒ 没有证据可判，只留一条日志。
 *   ② 归属唯一：这个 convId 不能同时被**另一个昵称**的游标占用。
 *      · 占用者的 identity 与本会话不同 ⇒ 污染（一个会话 ID 挂着两个身份）⇒ 拦。
 *      · identity 相同且占用者的名字**还在**会话列表里 ⇒ 两个活会话共用一个会话 ID ⇒ 拦。
 *      · identity 相同但占用者的名字**已不在**列表里 ⇒ 对方改了昵称 ⇒ 放行，并把旧行的名字更新成新名字。
 *
 * 纯函数优先：不碰浏览器、不碰数据库（只有 readCursorRows 读一下 kv 行），便于直接测；
 * 接线在 `lib/channels/douyin.js` 的 `readConversation` 里。
 */
import { parseSingleConversation } from '../douyin-conversation.js';
import { getKv, setKv } from '../db.js';

/**
 * 消息的发送者是否都属于这个单聊会话。
 *
 * 范围：只判「自称属于本会话」的消息（自带 convId 等于本会话，或没带 convId）。
 * 明确属于**别的**会话的消息不算 —— 那些消息本来就会被下游过滤掉，
 * 拿它们当证据会误伤（驱动偶尔会一次返回多个会话的消息）。
 *
 * ⚠️ 必须喂**过滤前**的消息：下游那个过滤器会把「发送者不属于本会话」的消息
 *    静默丢掉，只看过滤后的结果这道闸永远为真（等于没设闸）。
 *
 * @param {{convId?: string, messages?: Array<object>}} p
 * @returns {{ok: boolean, reason: string, offenders: string[], checked: number}}
 *   ok=false 时 reason 是人话原因，offenders 是越界的 senderId。
 */
export function senderOwnershipVerdict({ convId = '', messages = [] } = {}) {
	const pair = parseSingleConversation(convId);
	// 群会话没有「会话对端」可言（发言人是群成员），这道闸不适用。
	if (pair === null) return { ok: true, reason: 'not-single-conversation', offenders: [], checked: 0 };
	const sides = new Set([pair.a, pair.b]);
	const offenders = [];
	let checked = 0;
	for (const m of messages ?? []) {
		// 自己发的：senderId 是「我」——「我」也是会话两端之一，fromMe 判不出来时照样要过下面这道。
		if (m?.fromMe === true) continue;
		const own = String(m?.convId ?? '').trim();
		if (own !== '' && own !== String(convId).trim()) continue; // 明确属于别的会话：与本会话无关
		const sid = String(m?.senderId ?? '').trim();
		if (sid === '') continue;                                     // 没有 senderId（页面路）：不能当证据
		if (!/^\d+$/.test(sid)) continue;                             // 非数字 uid（sec_uid 之类）：没法比对，不当证据
		checked++;
		if (!sides.has(sid)) offenders.push(sid);
	}
	if (checked === 0) {
		// 一条 senderId 都没有 ⇒ 没有证据可判（页面路就是这样）。
		// 这时**不能**据此判失败（会误伤正常会话），只留一条日志。
		return { ok: true, reason: 'no-sender-evidence', offenders: [], checked: 0 };
	}
	if (offenders.length > 0 && offenders.length === checked) {
		// 整批都不属于这个会话 ⇒ 会话 ID 与消息自相矛盾（我们在读别人的会话）⇒ 整批拒。
		return { ok: false, reason: `这批消息的发送者都不属于该会话（${[...new Set(offenders)].join('、')}）`, offenders: [...new Set(offenders)], checked };
	}
	if (offenders.length > 0) {
		// 只有一部分越界：交给既有的「纵深闸」逐条丢弃（那些消息本来就会被过滤掉），
		// 其余照常处理 —— 一条野消息不该把整个会话堵住。
		return { ok: true, reason: 'partial-foreign-sender', offenders: [...new Set(offenders)], checked };
	}
	return { ok: true, reason: 'ok', offenders: [], checked };
}

/**
 * 这个 convId 是否被**另一个昵称**的游标占用。
 *
 * @param {{convId?: string, identity?: string, name?: string, occupants?: Array<object>, liveNames?: Set<string>|null}} p
 *   occupants：别的游标行（{key, name, identity, convId}）。
 *   liveNames：当前会话列表里的名字（null = 不知道 ⇒ 不据此判「两个活会话共用」）。
 * @returns {{ok: boolean, conflicts: Array<{key: string, name: string, reason: string}>, renames: Array<{key: string, name: string}>}}
 *   conflicts 非空 ⇒ 污染，拦；renames 非空 ⇒ 对方改名的残留，放行并更新映射。
 */
export function convIdOwnershipVerdict({ convId = '', identity = '', name = '', occupants = [], liveNames = null } = {}) {
	const conflicts = [];
	const renames = [];
	for (const occ of occupants ?? []) {
		if (String(occ?.convId ?? '') !== String(convId)) continue;
		if (String(occ?.name ?? '') === String(name)) continue;
		const occIdentity = String(occ?.identity ?? '');
		const live = liveNames instanceof Set ? liveNames.has(String(occ?.name ?? '')) : false;
		if (occIdentity !== '' && occIdentity !== String(identity)) {
			// 同一个会话 ID 已经挂在另一个身份下（群游标污染 / 旧格式游标）⇒ 污染。
			conflicts.push({ key: occ.key, name: occ.name, reason: `这个会话 ID 已经属于另一个身份（${occIdentity}）` });
			continue;
		}
		if (occIdentity === '') {
			// 旧游标没有身份：证明不了是同一个会话。它还在列表里 ⇒ 污染；不在 ⇒ 只当改名残留，忽略。
			if (live) conflicts.push({ key: occ.key, name: occ.name, reason: `这个会话 ID 已被另一个会话「${occ.name}」占用` });
			continue;
		}
		// identity 相同 ⇒ 同一个会话的另一个名字。
		if (live) {
			// 两个都还在列表里的会话共用一个会话 ID ⇒ 污染（昵称撞车 / 预览反绑错）。
			conflicts.push({ key: occ.key, name: occ.name, reason: `两个还活着的会话共用同一个会话 ID（「${occ.name}」）` });
		} else {
			// 对方改了昵称：旧名不再出现 ⇒ 放行，并把旧行的名字更新成新名字。
			renames.push({ key: occ.key, name: occ.name });
		}
	}
	return { ok: conflicts.length === 0, conflicts, renames };
}

/**
 * 从游标行里挑出占用这个 convId 的「别人」。
 *
 * @param {Array<{key?: string, value?: string}>} rows kv 行（key/value 原始形状）
 * @param {{convId?: string, key?: string, name?: string}} p
 * @returns {Array<{key: string, name: string, identity: string, convId: string}>}
 */
export function occupantsOf(rows, { convId = '', key = '', name = '' } = {}) {
	const out = [];
	for (const row of rows ?? []) {
		const rowKey = String(row?.key ?? '');
		if (rowKey === String(key)) continue;              // 自己
		let v = null;
		try { v = JSON.parse(row?.value ?? ''); } catch { continue; }
		if (!v || typeof v !== 'object') continue;
		const rowConv = String(v.convId ?? '');
		if (rowConv === '' || rowConv !== String(convId)) continue;
		const rowName = String(v.name ?? '');
		if (rowName === '' || rowName === String(name)) continue;
		out.push({ key: rowKey, name: rowName, identity: String(v.identity ?? ''), convId: rowConv });
	}
	return out;
}

/**
 * 读出全部轮询游标行（`douyin.conv.*`，不含 `douyin.convId.*` 映射）。
 *
 * @param {object} db
 * @returns {Array<{key: string, value: string}>}
 */
export function readCursorRows(db) {
	try {
		return db.prepare("SELECT key, value FROM kv WHERE key LIKE 'douyin.conv.%' AND key NOT LIKE 'douyin.convId.%'").all();
	} catch {
		return []; // 读不到就当没有占用者（不据此判污染）
	}
}

/**
 * 一站式闸门：写游标之前跑一遍，返回能不能写。
 *
 * @param {object} p
 * @param {object} [p.db] kv（读游标行）
 * @param {Array<{key: string, value: string}>} [p.rows] 直接给游标行（测试用）
 * @param {string} p.key 当前游标 key
 * @param {string} p.convId 这一轮读到的会话 ID
 * @param {string} p.identity 这一轮算出来的会话身份（`douyin:<uid>` 或 `group:<convId>`）
 * @param {string} p.name 当前昵称
 * @param {Array<object>} [p.messages] 这一轮读到的**过滤前**消息
 * @param {Set<string>|null} [p.liveNames] 当前会话列表里的名字
 * @returns {{ok: boolean, reason: string, detail: any, renames: Array<{key: string, name: string}>}}
 */
export function ownershipGate({ db = null, rows = null, key = '', convId = '', identity = '', name = '', messages = [], liveNames = null } = {}) {
	const sender = senderOwnershipVerdict({ convId, messages });
	if (!sender.ok) return { ok: false, reason: sender.reason, detail: sender.offenders, renames: [] };
	const list = rows ?? (db ? readCursorRows(db) : []);
	const occupants = occupantsOf(list, { convId, key, name });
	const owner = convIdOwnershipVerdict({ convId, identity, name, occupants, liveNames });
	if (!owner.ok) {
		return { ok: false, reason: owner.conflicts.map((c) => c.reason).join('；'), detail: owner.conflicts, renames: [] };
	}
	return { ok: true, reason: sender.reason, detail: [], renames: owner.renames };
}

/**
 * 写游标前的归属闸（带副作用版）：不通过就把原因交给上层（上层负责 failRead + 告警）；
 * 通过时顺手把「对方改名」留下的旧行更新成新名字。
 *
 * @param {object} ctx 通道实例（要 .db / .log）
 * @returns {{ok: boolean, reason: string, renames?: Array<{key: string, name: string}>}}
 */
export function enforceCursorOwnership(ctx, { key = '', convId = '', identity = '', name = '', messages = [], liveNames = null } = {}) {
	const gate = ownershipGate({ db: ctx?.db ?? null, key, convId, identity, name, messages, liveNames });
	if (!gate.ok) return { ok: false, reason: gate.reason, renames: [] };
	// 对方改名：旧名字的游标还占着这个 convId ⇒ 把它的名字更新成现在的名字，
	// 免得「身份 → 昵称」的映射还指着旧名字（发送时按旧名字找不到会话）。
	for (const occ of gate.renames) {
		const row = getKv(ctx.db, occ.key, null);
		if (row && typeof row === 'object') setKv(ctx.db, occ.key, { ...row, name });
	}
	return { ok: true, reason: gate.reason, renames: gate.renames };
}

/**
 * 「这批消息没有 senderId」的告警：同一会话 10 分钟内只喊一次，别刷屏。
 *
 * @param {object} ctx 通道实例（要 .log）
 * @param {string} key
 * @param {string} name
 */
export function noteEvidenceMissing(ctx, key, name) {
	if (!ctx) return;
	if (!ctx._evidenceWarnAt) ctx._evidenceWarnAt = new Map();
	const now = Date.now();
	if (now - Number(ctx._evidenceWarnAt.get(key) ?? 0) < 600000) return;
	ctx._evidenceWarnAt.set(key, now);
	ctx.log?.('warn', `[fish-soul] 读「${name}」的消息没有发送者 ID（页面路），没法核对会话归属，按未核对处理`);
}
