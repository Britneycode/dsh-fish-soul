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
 *      · identity 相同 ⇒ 同一个会话被两个名字占着。到底是「对方改了昵称」还是
 *        「两个昵称共用一个会话 ID」，**只能问独立的会话名单**：
 *          · 名单里有那个名字 ⇒ 两个活着的会话共用一个会话 ID ⇒ 污染 ⇒ 拦。
 *          · 那个名字不在名单里 ⇒ 它不是这个会话的当前名字 ⇒ 对方改了昵称 ⇒ 放行并迁移游标。
 *          · 拿不到独立名单 ⇒ **按污染处理（拦）**。
 *        ⚠️ 这份名单只覆盖**页面当前渲染出来**的会话（`dmList` 不滚动加载，条数还有上限）。
 *           所以「不在名单里」证明不了「会话已经没了」—— 一个没渲染出来的老会话也会被判成改名，
 *           它的游标行被删掉、下一轮按名字重新捕获（重读一次，不是丢消息）。
 *           要拿到「列表已加载完」的判据得改驱动（滚动到底再取），不在本 PR 范围。
 *
 * 🔴 名单必须是**独立于游标**的（驱动/页面给的会话列表）。
 *    从游标反查出来的名单是**自证**的：游标说「X → convId」，名单就说「convId → X」，
 *    于是「两个名字共用一个会话 ID」永远看不出来 —— 快路径正是这条路
 *    （名字全靠游标反查，一个会话 ID 只留一个名字 ⇒ 另一个名字在名单里「消失」了
 *     ⇒ 老实现把它当成「对方改名」放行 ⇒ 污染原样保留，还多留一个孤儿行）。
 *
 * 纯函数优先：不碰浏览器、不碰数据库（只有 readCursorRows 读一下 kv 行），便于直接测；
 * 接线在 `lib/channels/douyin.js` 的 `readConversation` / `storePushMessages` 里。
 */
import { parseSingleConversation } from '../douyin-conversation.js';
import { getKv, setKv } from '../db.js';
import { capMap } from '../gateway-util.js';
import { verifyFreshConv } from './douyin-fresh-conv.js';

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
 * @param {object} p
 * @param {string} p.convId 本轮读到的会话 ID
 * @param {string} p.identity 本会话的身份（`douyin:<uid>` 或 `group:<convId>`）
 * @param {string} p.name 当前昵称
 * @param {Array<object>} p.occupants 别的游标行（{key, name, identity, convId}）
 * @param {Set<string>|null} p.independentNames **独立于游标**的会话名单（驱动/页面给的）。
 *   null = 这轮没有独立名单（快路径的名字全是游标反查的，不能当证据）。
 *   ⚠️ 只覆盖页面当前渲染出来的会话，不完整（见文件头）。
 * @returns {{ok: boolean, conflicts: Array<{key: string, name: string, reason: string}>, renames: Array<{key: string, name: string}>}}
 *   conflicts 非空 ⇒ 污染，拦；renames 非空 ⇒ 对方改名的残留，放行并迁移映射。
 */
export function convIdOwnershipVerdict({ convId = '', identity = '', name = '', occupants = [], independentNames = null } = {}) {
	const conflicts = [];
	const renames = [];
	const hasIndependent = independentNames instanceof Set;
	for (const occ of occupants ?? []) {
		if (String(occ?.convId ?? '') !== String(convId)) continue;
		if (String(occ?.name ?? '') === String(name)) continue;
		const occIdentity = String(occ?.identity ?? '');
		if (occIdentity !== '' && occIdentity !== String(identity)) {
			// 同一个会话 ID 已经挂在另一个身份下（群游标污染 / 旧格式游标）⇒ 污染。
			conflicts.push({ key: occ.key, name: occ.name, reason: `这个会话 ID 已经属于另一个身份（${occIdentity}）` });
			continue;
		}
		// 同一个身份（或者旧游标没有身份）：同一个会话 ID 被两个名字占着。
		// 「那个名字还在不在」只能用**独立于游标**的名单回答 —— 游标反查出来的名单是自证的。
		if (hasIndependent && independentNames.has(String(occ?.name ?? ''))) {
			// 两个都还活着的会话共用一个会话 ID ⇒ 污染（昵称撞车 / 预览反绑错）。
			conflicts.push({ key: occ.key, name: occ.name, reason: `两个还活着的会话共用同一个会话 ID（「${occ.name}」）` });
			continue;
		}
		if (hasIndependent) {
			// 那个名字不在**独立**名单里 ⇒ 它不是这个会话的当前名字 ⇒ 对方改了昵称
			// （同一个会话换了名字）⇒ 放行并迁移游标。
			renames.push({ key: occ.key, name: occ.name });
			continue;
		}
		// 拿不到独立证据 ⇒ **按污染处理（拦）**。
		// 这里绝不能「默认走改名放行」—— 那正是「一个会话 ID 被好几个昵称共用」长存下去的路。
		conflicts.push({
			key: occ.key, name: occ.name,
			reason: `拿不到独立的会话名单，没法确认「${occ.name}」是不是还活着 ⇒ 按归属不明处理`,
		});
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
 * @param {Set<string>|null} [p.independentNames] **独立于游标**的会话名单（null = 没有独立名单）
 * @param {boolean} [p.independentComplete] 这份独立名单是不是完整的
 * @returns {{ok: boolean, reason: string, detail: any, renames: Array<{key: string, name: string}>, conflicts: Array<object>}}
 */
export function ownershipGate({ db = null, rows = null, key = '', convId = '', identity = '', name = '', messages = [], independentNames = null } = {}) {
	const sender = senderOwnershipVerdict({ convId, messages });
	// kind='sender'：消息自己跟会话对不上（读到了别的会话）。
	// kind='occupancy'：这个会话 ID 被另一个昵称占着 ⇒ 归属不明。
	// 两者记账方式不同（前者算读失败，后者只留一条日志），所以要分得清。
	if (!sender.ok) return { ok: false, kind: 'sender', reason: sender.reason, detail: sender.offenders, renames: [], conflicts: [] };
	const list = rows ?? (db ? readCursorRows(db) : []);
	const occupants = occupantsOf(list, { convId, key, name });
	const owner = convIdOwnershipVerdict({ convId, identity, name, occupants, independentNames });
	if (!owner.ok) {
		return { ok: false, kind: 'occupancy', reason: owner.conflicts.map((c) => c.reason).join('；'), detail: owner.conflicts, renames: [], conflicts: owner.conflicts };
	}
	return { ok: true, kind: 'occupancy', reason: sender.reason, detail: [], renames: owner.renames, conflicts: [] };
}

/**
 * 「归属对不上」的统一记账：清读取意图（**不插缺口提示**）、记轮转时间（**不进熔断计数**）、
 * 留一条告警（10 分钟去重）。
 *
 * 归属不明 ≠ 读失败：不是「可能漏收」，是「不敢认」—— 所以既不插缺口，也不计入熔断，
 * 更不能让它每轮排最前把别的会话饿死（所以要记轮转时间）。
 *
 * 传了 convId 会顺手把**这个可疑会话 ID 从所有游标上摘掉**（隔离）——
 * 下一轮按**名字**重新捕获（游标里的会话 ID 是缓存，不是用户数据）⇒ 收敛路径。
 *
 * @param {object} ctx 通道实例（要 .db / .log / .inbox）
 * @param {object} p
 */
export function blockByOwnership(ctx, { key = '', name = '', reason = '', convId = '', rotation = false } = {}) {
	if (String(convId ?? '') !== '') releaseConvId(ctx, { convId });
	ctx?.inbox?.clearReadIntent?.(key);
	if (rotation) {
		// 轮转时间：这一轮轮到过它（跟 markReadFailed 一样）——
		// 不记的话它每轮都排在最前面，把别的会话挤出本轮名额（饿死）。
		// ⚠️ 只记轮转时间，不记熔断计数：归属不明不是读失败。
		try { setKv(ctx.db, `douyin.readAt.${key}`, Date.now()); } catch { /* 记不下来不影响 */ }
	}
	// 「被拦过」的标记：拦过一次 ⇒ 下一轮**仍要复核**（否则「丢弃 → 摘掉会话 ID →
	// 变成第一次接触」就等于「拦一次、以后不查了」）。
	markBlocked(ctx, key);
	noteOwnershipBlocked(ctx, key, name, reason);
}

/**
 * 写游标前的归属闸（带副作用版）：跑闸 + 处理被拦 / 备好改名迁移。
 *
 * 上层只需要认三件事：
 *   · ok=false ⇒ 已被拦（这一轮不入库、不写游标），reason 是人话原因；
 *   · ok=true  ⇒ 可以写；`window` 是「本轮窗口 + 旧行的窗口」合并后的窗口；
 *   · renames  ⇒ 改名时要删的旧行 —— **写完新游标之后**交给 `recordCursor` 删
 *                （顺序反过来的话，新游标写失败就等于把唯一的线索也弄没了）。
 *
 * 被拦时按 kind 分开记账：
 *   · kind='occupancy'（归属不明）：**单独记账** —— 不进读失败熔断、不插缺口提示，
 *     只留一条（10 分钟去重的）日志；同时把可疑的会话 ID 从所有游标上摘掉（隔离），
 *     下一轮按名字重新捕获。`rotation=true` 时再记轮转时间（见 `releaseConvId` 注释）。
 *   · kind='sender'（消息跟会话对不上）：那是读失败，照旧走熔断 + 缺口提示。
 *
 * @param {object} ctx 通道实例（要 .db / .log / .inbox）
 * @param {object} p
 * @param {string[]} [p.window] 本轮读到的窗口（改名迁移时要跟旧行的窗口合并）
 * @param {number} [p.keep] 合并后最多留几条
 * @param {boolean} [p.rotation] 轮询路传 true：被拦也要记轮转时间
 * @returns {{ok: boolean, reason: string, window: Array<string>, renames: Array<{key: string, name: string, window: string[]}>}}
 */
export function guardCursorWrite(ctx, {
	key = '', convId = '', identity = '', name = '', messages = [], independentNames = null,
	window: currentWindow = [], keep = 0, rotation = false,
} = {}) {
	const gate = ownershipGate({ db: ctx?.db ?? null, key, convId, identity, name, messages, independentNames });
	if (!gate.ok) {
		// 归属对不上 ⇒ 把这个会话 ID 从所有游标上摘掉：钉着它就永远读同一个可疑会话，
		// 症状（一条消息落多行）消不掉；摘掉之后下一轮按**名字**重新捕获
		// （游标里的会话 ID 是缓存，不是用户数据）。
		releaseConvId(ctx, { convId });
		if (gate.kind === 'occupancy') {
			// 🔴 归属不明**单独记账**（不熔断、不插缺口提示）—— 见 blockByOwnership。
			blockByOwnership(ctx, { key, name, reason: gate.reason, rotation });
		} else {
			// 消息跟会话对不上（读到了别的会话）＝ 读失败：照旧走熔断 + 缺口提示。
			ctx?.inbox?.failRead?.(key, `读取失败：${gate.reason}`);
			ctx?.markReadFailed?.(key);
			ctx?.log?.('warn', `[fish-soul] 读「${name}」的会话归属对不上（${gate.reason}），不入库也不写游标，5 分钟内不再重试`);
		}
		return { ok: false, reason: gate.reason, window: [], renames: [] };
	}
	// 改名迁移要继承旧行的窗口（别把「读到哪了」弄丢 —— 丢了会把收过的旧气泡当新消息再收一遍）。
	const renames = gate.renames.map((r) => {
		const row = getKv(ctx?.db, r.key, null);
		return { ...r, window: Array.isArray(row?.window) ? row.window : [] };
	});
	return { ok: true, reason: gate.reason, window: mergeWindows(currentWindow, renames.map((r) => r.window), keep), renames };
}

/**
 * 写游标 + 删掉「改名」留下的旧行。
 *
 * 旧行**必须在新游标写成功之后**删：反过来的话，新游标写失败就等于把唯一的线索也弄没了。
 *
 * @param {object} ctx 通道实例（要 .db / .inbox）
 * @param {{key: string, cursor: object, messages: object[], gap: object|null, renames: Array<{key: string}>}} p
 */
export function recordCursor(ctx, { key = '', cursor = null, messages = [], gap = null, renames = [] } = {}) {
	ctx?.inbox?.record(key, cursor, messages, gap);
	for (const r of renames) deleteCursorRow(ctx?.db, r.key);
}

/**
 * 隔离一个「归属不明」的会话 ID：把它从**所有**游标上摘掉。
 *
 * 为什么这么做：归属对不上时，正确的做法不是「永远记着这个可疑的会话 ID」——
 * 那样每一轮都会读到同一个可疑会话，症状（一条消息落多行）永远消不掉。
 * 游标里的 convId / identity 是**缓存**（不是用户数据），摘掉之后下一轮会
 * 按**名字**重新捕获会话（没钉住 ⇒ expectConvId 为空 ⇒ 走「按名字读」那条路），
 * 捕获到真正的会话 ID 后再钉回去。
 *
 * 顺带清掉「读失败」计数与轮转时间：这不是读失败（没超时、没报错），
 * 不该进熔断计数；而清掉轮转时间能让它下一轮就被重新读一次。
 *
 * @param {object} ctx 通道实例（要 .db）
 * @param {{convId?: string}} p
 * @returns {Array<{key: string, name: string}>} 被摘掉的游标行
 */
export function releaseConvId(ctx, { convId = '' } = {}) {
	const db = ctx?.db;
	const target = String(convId ?? '').trim();
	if (!db || target === '') return [];
	const touched = [];
	for (const row of readCursorRows(db)) {
		let v = null;
		try { v = JSON.parse(row?.value ?? ''); } catch { continue; }
		if (!v || typeof v !== 'object') continue;
		if (String(v.convId ?? '').trim() !== target) continue;
		const next = { ...v };
		delete next.convId;   // 会话 ID：正是可疑的那一栏
		// ⚠️ identity **保留**（复审 2026-12-15）：它是 uid 级证据（「这个会话是谁」），
		//    不是缓存 —— 一起摘掉的话这一行就退化成「第一次接触」，下一轮会整段跳过复核。
		//    但它是从**可疑的会话 ID** 推出来的 ⇒ 不能当「可信的名字绑定」用
		//    （pushNames 只认 identity 与 convId 自洽的行）⇒ 标一下 releasedAt：
		//    快路径不再拿它当抓取提示（否则会一直去抓同一个别人的会话）。
		next.releasedAt = Date.now();
		try { setKv(db, row.key, next); } catch { continue; }
		// 轮转时间清零：让这个会话下一轮就被重新读一次（它现在没有钉住的会话 ID，要按名字重新捕获）。
		// ⚠️ 熔断计数（douyin.fails.* / douyin.retry.*）**不动** —— 那是读失败的账，
		//    归属不明不算读失败，但真读失败时熔断还得照常生效。
		try { setKv(db, `douyin.readAt.${row.key}`, 0); } catch { /* 清不掉不影响 */ }
		touched.push({ key: row.key, name: String(v.name ?? '') });
	}
	return touched;
}

/**
 * 删掉一个游标行（改名迁移用：旧名字那一行不留残骸）。
 *
 * @param {object} db
 * @param {string} key
 */
export function deleteCursorRow(db, key) {
	if (!db || String(key ?? '') === '') return;
	try { db.prepare('DELETE FROM kv WHERE key = ?').run(String(key)); } catch { /* 删不掉不影响 */ }
}

/**
 * 改名迁移：把旧行的窗口并进新游标（别把「读到哪了」弄丢 ——
 * 丢了就会把已经收过的旧气泡当成新消息再收一遍）。
 *
 * @param {Array<string>} current 本轮读到的窗口（新的在前）
 * @param {Array<Array<string>>} oldWindows 旧行的窗口
 * @param {number} keep 最多留几条
 * @returns {Array<string>}
 */
export function mergeWindows(current = [], oldWindows = [], keep = 0) {
	const out = [];
	// 顺序很重要：旧窗口是**上一轮**读到的（更早），本轮窗口是更新的 ⇒ 旧的在前、新的在后。
	// 反过来的话 slice(-keep) 留下的是旧条目，把本轮的丢掉 ⇒ 窗口对齐会错。
	for (const list of [...oldWindows, current]) {
		for (const p of Array.isArray(list) ? list : []) {
			if (!out.includes(p)) out.push(p);
		}
	}
	return keep > 0 ? out.slice(-keep) : out;
}

/**
 * 「这个会话的归属对不上」的告警：同一个会话 10 分钟内只喊一次，别刷屏。
 *
 * ⚠️ 这类判定**不进读失败熔断**（不是读失败）、**不插缺口提示**（不是「可能漏收」，
 *    是「不敢认」），只留一条日志 —— 用户要的就是「记一条无法确定归属」。
 *
 * @param {object} ctx 通道实例（要 .log）
 * @param {string} key
 * @param {string} name
 * @param {string} reason
 */
export function noteOwnershipBlocked(ctx, key, name, reason) {
	if (!ctx) return;
	if (!ctx._ownershipWarnAt) ctx._ownershipWarnAt = new Map();
	const now = Date.now();
	const k = String(key ?? '');
	if (now - Number(ctx._ownershipWarnAt.get(k) ?? 0) < 600000) return;
	ctx._ownershipWarnAt.set(k, now);
	capMap(ctx._ownershipWarnAt, 1000);
	ctx.log?.('warn', `[fish-soul] 读「${name}」的会话归属对不上（${reason}），这一批不入库也不写游标；已把这个会话 ID 从游标上摘掉，下一轮按名字重新认（10 分钟内不再重复提醒）`);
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
	capMap(ctx._evidenceWarnAt, 1000);
	ctx.log?.('warn', `[fish-soul] 读「${name}」的消息没有发送者 ID（页面路），没法核对会话归属，按未核对处理`);
}

/**
 * 「读到了消息但确定不了归属」的告警：**读不到确定的会话 ID**（缺、或与已验证目标不符）。
 *
 * ⚠️ 这一档**也是一次读失败**（会话 ID 拿不到 ⇒ 主人可能漏收）⇒ 熔断计数与缺口提示照旧
 *    （douyin.js 的 failRead / markReadFailed 不动），这里**只额外**补一句归属口径的告知 ——
 *    与 noteOwnershipBlocked 是**两档不同的东西**（那一档是「不敢认」，不是读失败）。
 * 去重与它**共用同一张表、同一个 10 分钟窗口**（不另造一套机制），只按「档」分开计数，两档互不挤掉
 *    （否则这条会被「归属对不上」盖掉，主人就看不到「无法确定归属」了）。
 *
 * @param {object} ctx 通道实例（要 .log）
 * @param {string} key
 * @param {string} name
 * @param {string} reason
 */
export function noteUnattributed(ctx, key, name, reason) {
	if (!ctx) return;
	if (!ctx._ownershipWarnAt) ctx._ownershipWarnAt = new Map();
	const now = Date.now();
	const k = `unattributed:${String(key ?? '')}`;
	if (now - Number(ctx._ownershipWarnAt.get(k) ?? 0) < 600000) return;
	ctx._ownershipWarnAt.set(k, now);
	capMap(ctx._ownershipWarnAt, 1000);
	ctx.log?.('warn', `[fish-soul] 读「${name}」无法确定归属（${reason}），这一批不入库；已记缺口提示（可能漏收），5 分钟内不再重试（10 分钟内不再重复提醒）`);
}

/**
 * 「这个会话被归属闸拦过」的标记。
 *
 * 为什么要有：归属复核被拦 ⇒ 丢弃 ⇒ 可疑的会话 ID 从游标上摘掉 ⇒ 下一轮看游标就像
 * 「第一次接触这个会话」（没有钉过的会话 ID 可复核）⇒ 要是这时跳过复核，就等于
 * 「拦一次、以后不查了」—— 被拦过的会话下一批消息会**未经复核**就写进库。
 *
 * 所以：拦过一次 ⇒ 下一轮照常复核（哪怕游标已经空了）。
 */
const BLOCKED_KEY = (key) => `douyin.blocked.${String(key ?? '')}`;

/** 记下「这个会话被拦过」。 */
export function markBlocked(ctx, key) {
	if (!ctx?.db || String(key ?? '') === '') return;
	try { setKv(ctx.db, BLOCKED_KEY(key), Date.now()); } catch { /* 记不下来不影响 */ }
}

/** 这个会话被拦过吗？ */
export function wasBlocked(ctx, key) {
	if (!ctx?.db || String(key ?? '') === '') return false;
	try { return Number(getKv(ctx.db, BLOCKED_KEY(key), 0)) > 0; } catch { return false; }
}

/** 复核通过 ⇒ 标记可以清掉（下一轮不必再「因为被拦过」而复核）。 */
function clearBlocked(ctx, key) {
	if (!ctx?.db || String(key ?? '') === '') return;
	try { ctx.db.prepare('DELETE FROM kv WHERE key = ?').run(BLOCKED_KEY(key)); } catch { /* 清不掉不影响 */ }
}

/**
 * 写库前的「会话归属复核」接线（主人 2026-12-15）。
 *
 * 判据在 `douyin-fresh-conv.js`（那一层只判「对不对得上」）；
 * 这里负责「没过怎么办」：丢弃 + 告警 + 记账 + 隔离（把可疑的会话 ID 从游标上摘掉）。
 *
 * @param {object} ctx 通道实例（要 .db / .log / .inbox）
 * @param {object} p
 * @param {string} p.name 会话名
 * @param {object} [p.res] 这一轮的读取结果（要 .via）
 * @param {string} [p.convId] 这一轮拿到的会话 ID
 * @param {Iterable<string>} [p.selfIds] 我自己的 uid 候选
 * @param {object} [p.st] 游标行（判断「是不是已经钉过这个会话」）
 * @param {number} [p.pending] 这一轮待写的新消息条数
 * @param {string} [p.key] 游标 key
 * @returns {Promise<boolean>} true = 可以写库；false = 这一批被丢弃
 */
export async function guardFreshConv(ctx, {
	name = '', res = null, convId = '', selfIds = [], st = null, pending = 0, key = '',
} = {}) {
	const check = await verifyFreshConv(ctx, {
		name,
		via: String(res?.via ?? ''),
		convId,
		selfIds,
		// 「已经钉过这个会话」= 游标里有会话 ID 或身份（两者都是 uid 级证据）。
		established: Boolean(st?.convId || st?.identity),
		hasPending: Number(pending) > 0,
		previouslyBlocked: wasBlocked(ctx, key),
		// 兜底判据：游标里钉着的身份（独立映射没有时用；见 douyin-fresh-conv.js 的说明）。
		pinnedUid: String(st?.identity ?? '').replace(/^douyin:/, ''),
	});
	if (check.ok) {
		// 只有**真的复核过**才清标记：跳过复核（没待写消息 / 群会话）不算数。
		if (!check.skipped) clearBlocked(ctx, key);
		return true;
	}
	// 丢弃这一批：告警 + 记轮转时间 + 把可疑的会话 ID 从游标上摘掉（收敛路径）。
	blockByOwnership(ctx, { key, name, reason: check.reason, convId, rotation: true });

	return false;
}
