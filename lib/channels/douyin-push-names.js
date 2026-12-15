/**
 * douyin-push-names.js —— 推送路「昵称从哪来」的分流。
 *
 * 推送路认昵称只有一个办法：拿这批消息的正文，去会话列表的预览里找**唯一命中**的那一行。
 * 撞名时（两个人的预览撞了）就会认错 —— 这是这套机制固有的风险，不是偶发 bug。
 *
 * 以前认到的名字被**永久**写进 `douyin.name.<identity>`：
 *   ① 错绑变永久（对方后来改名 / 换人，绑定还在）；
 *   ② 更要命的是，这个名字会经由游标固化成「一个会话 ID 被好几个昵称共用」
 *      ⇒ 同一条消息按不同 channel_id 各入一行（用户报的「一条消息落多行」）。
 *
 * 现在分成两类来源：
 *   · **可信**（`pushNames()`）：轮询路游标里带 name + identity 的那一份 —— 读会话时确认过。
 *   · **不可信**（`pushNameHints()`）：预览反绑来的 —— 只记在内存里，带 TTL；
 *     存量的 `douyin.name.<identity>` 也归到这一类（它们本来就是预览反绑来的）。
 *
 * 不可信来源的名字**不能用来入库**（MAJOR-3：预览撞名 ⇒ 同一条消息按两个昵称落两行）——
 * 它只用来免掉重复读 DOM、并把 park 的原因写清楚；**不据此写游标的 convId**（那正是「固化」的那一步）。
 */

/** 预览反绑的昵称在内存里活多久（毫秒）。 */
export const PUSH_NAME_HINT_TTL_MS = 30 * 60_000;

/**
 * 预览反绑来的昵称（**不可信来源**）：内存里的临时映射 + 存量的 `douyin.name.<identity>`。
 *
 * @param {object} ctx 通道实例（要 .db）
 * @returns {Map<string,string>} identity → 昵称
 */
export function pushNameHints(ctx) {
	const out = new Map();
	const now = Date.now();
	if (!ctx.pushHintMap) ctx.pushHintMap = new Map();
	for (const [id, h] of [...ctx.pushHintMap]) {
		if (now - Number(h?.at ?? 0) > PUSH_NAME_HINT_TTL_MS) { ctx.pushHintMap.delete(id); continue; }
		const name = String(h?.name ?? '');
		if (name !== '') out.set(String(id), name);
	}
	try {
		// MINOR-2：LIKE 用不上主键索引（每轮推送多一次全表扫）⇒ 改成范围扫描；
		// 上界用「douyin.name/」（/ 的字节比 . 大 1）⇒ 只收 douyin.name.*。
		const learned = ctx.db.prepare("SELECT key, value FROM kv WHERE key >= ? AND key < ?")
			.all('douyin.name.', 'douyin.name/');
		for (const r of learned) {
			const id = String(r.key ?? '').slice('douyin.name.'.length);
			if (!id || !r.value) continue;
			let name = '';
			try { name = String(JSON.parse(r.value) ?? ''); } catch { name = ''; }
			if (name !== '' && !out.has(id)) out.set(id, name);
		}
	} catch { /* 反查失败就当没有 */ }
	return out;
}

/**
 * 记住一个「预览反绑」的昵称：只进内存，带 TTL（**不落库**）。
 *
 * 落库 = 永久错绑。这里宁可漏收（消息照收，只是名字可能不准），也不把错绑写死。
 *
 * @param {object} ctx 通道实例
 * @param {string} identity
 * @param {string} name
 */
export function rememberPushName(ctx, identity, name) {
	const id = String(identity ?? '');
	const n = String(name ?? '');
	if (id === '' || n === '') return;
	if (!ctx.pushHintMap) ctx.pushHintMap = new Map();
	ctx.pushHintMap.set(id, { name: n, at: Date.now() });
}
