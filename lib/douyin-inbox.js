import { setKv } from './db.js';
import { mediaKeyOf, normForVerify } from './channels/douyin-pure.js';

/**
 * 缺口（私信可能遗漏）的固定说法。
 * 设置页那块提示已经删了（主人嫌吵），这些说法落到系统页「运行日志」里。
 */
const GAP_STALE = '上次读取未完成，抖音可能已标记为已读但消息未入库，请手动检查';
const GAP_INTERRUPTED = '读取过程中断，抖音可能已标记为已读但消息未入库，请手动检查';
const GAP_UNREAD_TAIL = '抖音可能已标记为已读但消息未入库，请手动检查';
/** 重启前卡在 processing 的消息：处理结果不确定，要主人核实。 */
const UNKNOWN_INTERRUPTED = '处理过程中断，可能已产生回复或其他操作';
/**
 * 一条「待核实」按住同会话后面消息的冷却时间（毫秒）。
 *
 * 以前一条 unknown 挡住同会话**所有**后续消息，而设置页那块核实入口已经删了
 * （v0.15.53）⇒ 一条待核实就能让整个会话永久哑掉。
 * 留 30 秒窗口是给「立刻核实 / 立刻重发」留的余地：连着来的消息别一前一后都发出去；
 * 窗口一过，队列自己就往前走，不靠人点。
 *
 * 窗口从**这条待核实落下那一刻**起算（u.updated_at），不看消息自己什么时候入队 ——
 * 拿入队时间去比，早入队的消息会永远落在窗口里，出不来。
 * 被挡的只是**排在它后面**的消息（u.id < m.id）；排在它前面的本来就该先走。
 */
const UNKNOWN_BLOCK_MS = 30_000;

// #335：内容查重的两个参数（抖音私信重复入库）。
// 跨天重放 / 同气泡读两遍的内容完全一样，区别只在「本条是不是窗口对不上补收的」（_uncertain）。
const DEDUPE_WINDOW_MS = 7 * 86_400_000; // 查重只看近 7 天（对齐 prune 保留期）
const DEDUPE_SAME_BUBBLE_MS = 60_000;   // 同一条气泡被读两遍，气泡时间差在秒级（真机 13.6s）
// #413：窗口对不上补收的旧气泡（_uncertain）**也要有时间约束** —— 同一条消息两条路
// 读到的平台时间只差秒级；差很久基本是两句不同的话。
// 10 分钟：轮询周期本身是 30~60 秒（pollRangeMs），DOM 路的「刚刚 / N 分钟前」
// 反解会随轮询漂 —— 同一条气泡两次读到的差值 ≈ 一个轮询周期 + 读取延迟。
const DEDUPE_UNCERTAIN_MS = 10 * 60_000;

/**
 * 迁移时把老库的重复行标成 dismissed 时写进 error 的说明。
 * 正文（payload）一个字都不动 —— 仓库惯例：只标 superseded/dismissed，不 DELETE。
 */
const DUP_ROW_DISMISSED = '同一会话同一消息号的多行（迁移合并，正文原样保留）';

/**
 * 一组重复行（同 conv_id + message_id）里留哪一行。
 *
 * 优先留**已经处理过**的那行：留 pending 而留 done ⇒ 主人白挨一次回复；
 * 留 done 而留 pending ⇒ 主人再挨一次回复。两头都要避免 ⇒ 已处理的优先。
 * 同档取 id 最小的（先到的那行）。
 *
 * @param {Array<{id:number,status:string}>} rows 这一组的所有行
 * @returns {number} 保留那行的 id
 */
function pickKeeper(rows) {
	const rank = { done: 0, unknown: 1, processing: 2, pending: 3, dismissed: 4 };
	let best = null;
	for (const r of rows) {
		const k = rank[String(r?.status ?? '')] ?? 5;
		const bk = best === null ? 9 : (rank[String(best?.status ?? '')] ?? 9);
		if (best === null || k < bk || (k === bk && Number(r.id) < Number(best.id))) best = r;
	}
	return best === null ? 0 : Number(best.id);
}

/**
 * 只剩占位词的正文（表情 / 图片 / 视频 / 分享视频）——**不带任何内容信息**。
 *
 * 🔴 2026-12-15 复审（MINOR-2）：normForVerify 把【】剥掉 ⇒ 【表情】只剩「表情」
 *    ⇒ 两条**不同**的表情（拿不到媒体地址时就是这个形状，#404②）会被判成同一条
 *    ⇒ 后一条被吞（真消息失联）。
 *    ⇒ 没有媒体地址时，这些正文按「内容不可比」处理（与空正文同待遇）。
 *    无标题分享卡入库正文是【分享视频】，同样只剩占位词。
 */
const PLACEHOLDER_ONLY = new Set(['表情', '图片', '视频', '分享视频']);

/**
 * 内容判重的键。
 *
 * 归一正文对**占位正文**不携带任何内容信息：表情 / 图片 / 视频消息的正文是
 * 【表情】/【图片】/【视频】，而 `normForVerify` 又把【】剥掉 ⇒ 只剩占位词
 * ⇒ 两张**不同**的图被判成同一条（#404②：连发两张不同表情，第二张被吞 ⇒ 她没回）。
 *
 * 所以有媒体时把**媒体地址的稳定键**也算进判重键：
 * 同一张图地址稳定（键相同 ⇒ 重复读仍能挡住），不同的图键不同（不再互相误判）。
 * 分享卡没有图、作品链接在 `links` 里：两张无标题卡正文都是【分享视频】，
 * 必须把链接也拼进键，否则 60 秒 / 10 分钟窗口里后一张会被当成重复丢掉。
 *
 * `normForVerify` 是纯函数、被多处引用 —— 不动它，在这里单独拼键。
 *
 * @param {object} m 入站消息（normalizeDouyinMessage 之后的形状）
 * @returns {string} 判重键（空串 = 没有可比的内容）
 */
function contentKeyOf(m) {
	const text = normForVerify(m?.text);
	const media = (Array.isArray(m?.images) ? m.images : [])
		.map((i) => mediaKeyOf(i?.url)).filter((k) => k !== '').join(',');
	const links = (Array.isArray(m?.links) ? m.links : [])
		.map((u) => String(u ?? '').trim()).filter((u) => u !== '').join(',');
	const extra = [media, links].filter(Boolean).join('|');
	if (extra !== '') return text + '|' + extra;
	// 占位正文（且没有媒体地址 / 链接）⇒ 内容不可比 ⇒ 判重键为空
	// （唯一索引的 WHERE 排除空键 ⇒ 两行都留：宁可重复，别吞真消息）。
	if (PLACEHOLDER_ONLY.has(text)) return '';
	return text;
}

/** Durable handoff. Processing interrupted after callback starts is ambiguous. */
export class DouyinInbox {
 /**
  * @param {object} db
  * @param {{ add: (key: string, detail?: object, level?: string) => void } | null} [diag]
  *        运行日志（可选）：设置页不显示缺口 / 待核实了，排查还得查得到，落这儿。
  */
 constructor(db, diag = null) {
  this.db = db;
  this.diag = diag ?? null;
  db.exec(`CREATE TABLE IF NOT EXISTS douyin_inbox (
   id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
   conv_id TEXT NOT NULL DEFAULT '', content_key TEXT NOT NULL DEFAULT '',
   payload TEXT NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',
   created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(channel_id, message_id)
  ); CREATE INDEX IF NOT EXISTS douyin_inbox_status_id ON douyin_inbox(status,id);
   CREATE TABLE IF NOT EXISTS douyin_inbox_gap(id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS douyin_inbox_read_intent (cursor_key TEXT PRIMARY KEY, channel_id TEXT NOT NULL, started_at INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS douyin_inbox_dup_backup (
   id INTEGER PRIMARY KEY AUTOINCREMENT, source_id INTEGER NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
   conv_id TEXT NOT NULL DEFAULT '', content_key TEXT NOT NULL DEFAULT '',
   payload TEXT NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',
   created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, backed_up_at INTEGER NOT NULL
  ); CREATE UNIQUE INDEX IF NOT EXISTS douyin_inbox_dup_backup_src ON douyin_inbox_dup_backup(source_id);`);
  // 🔴 会话维度去重的迁移（加列 → 回填 → 合并老库重复行 → 建部分唯一索引）。
  //    必须在「查 processing」之前跑：新加的列不影响那几行，但迁移会改 status。
  this.migrateConvId();
  // 重启前卡在 processing 的：跟运行时的 reclaimStuck 同一件事，落待核实。
  const stuck = db.prepare("SELECT channel_id FROM douyin_inbox WHERE status='processing'").all();
  db.prepare("UPDATE douyin_inbox SET status='unknown',error=?,updated_at=? WHERE status='processing'").run(UNKNOWN_INTERRUPTED, Date.now());
  if (stuck.length) this.noteUnknown(stuck.map((r) => r.channel_id), UNKNOWN_INTERRUPTED);
  this.prune();
  this.recoverReads();
 }
 /**
  * 会话维度去重的迁移：加列 → 回填 → 合并老库重复行 → 建部分唯一索引。
  *
  * 背景：去重键原来是 `UNIQUE(channel_id, message_id)`，而 `channel_id` 是**昵称**
  * （`douyin:<昵称>`）⇒ 同一条消息落到两个昵称下就是两行（主人的报障）。
  *
  * 🔴 为什么**不能**改成 `UNIQUE(message_id)`：抖音的 messageId 是 `s<seq>`，
  * seq 是**会话内序号**（真机：会话 A 的 seq 1~44，会话 B 的 seq 312~331）
  * ⇒ 两个会话的同号 seq 会互相吞消息。所以键必须是**会话维度**：`(conv_id, message_id)`。
  *
  * `conv_id = ''` 的行（拿不到会话标识的老行）**不参与**这个唯一约束
  * ⇒ 两个不同会话的 `'' + 同一个 message_id` 不会互相塌缩。
  *
  * 迁移必须**幂等**：老库升级后连开三次，结果要一模一样（不重复标记、不重复建索引）。
  */
 migrateConvId() {
  const db = this.db;
  // ① 加列（幂等）：老库靠 ALTER TABLE 补；新库建表时已带这一列。
  try {
   const cols = db.prepare('PRAGMA table_info(douyin_inbox)').all();
   if (!cols.some((c) => String(c.name) === 'conv_id')) {
    db.exec("ALTER TABLE douyin_inbox ADD COLUMN conv_id TEXT NOT NULL DEFAULT ''");
   }
   if (!cols.some((c) => String(c.name) === 'content_key')) {
    db.exec("ALTER TABLE douyin_inbox ADD COLUMN content_key TEXT NOT NULL DEFAULT ''");
   }
  } catch (e) {
   this.noteConvMigration('加列失败', String(e?.message ?? e));
   return;
  }
  // ② 回填：payload 里就有 convId（normalizeDouyinMessage 的输出）。
  //    json_valid 先挡一道：坏 JSON 的老行别去碰（json_extract 遇坏 JSON 会整条语句报错）。
  try {
   db.exec("UPDATE douyin_inbox SET conv_id = COALESCE(CAST(json_extract(payload,'$.convId') AS TEXT),'') WHERE conv_id='' AND json_valid(payload)");
  } catch (e) {
   this.noteConvMigration('回填失败', String(e?.message ?? e));
  }
  // ③ 回填内容键：用现成的 contentKeyOf（不另造一套判重口径）。
  //    它是 JS 函数 ⇒ 逐行算（表里只有 7 天窗口的行，量不大）。
  try {
   const rows = db.prepare("SELECT id, payload FROM douyin_inbox WHERE content_key='' AND json_valid(payload)").all();
   for (const r of rows) {
    let p = null;
    try { p = JSON.parse(r.payload); } catch { continue; }
    const ck = contentKeyOf(p);
    // 内容不可比（正文空 + 没有媒体）⇒ 保持空：索引里排除空值，宁可多留一行也不吞。
    if (ck === '') continue;
    db.prepare('UPDATE douyin_inbox SET content_key=? WHERE id=?').run(ck, r.id);
   }
  } catch (e) {
   this.noteConvMigration('回填内容键失败', String(e?.message ?? e));
  }
  // ④ 老库里同一 (conv_id, message_id) 可能有多行 ⇒ 建唯一索引会失败。
  //    **不 DELETE**（仓库惯例：只标 superseded/dismissed，正文一字不动）。
  //
  // 🔴 2026-12-15 复审修正：只有**正文相同**的多余行才是「同一条消息的副本」才标 dismissed。
  //    正文不同的两行是**两条不同的消息** —— 这一版的会话标识会被污染（同一个 convId
  //    被好几个会话共用）⇒ 标 dismissed = 永久不投递 = 真消息失联。
  //    ⇒ 正文不同的行**一行都不动**，只记一条诊断让主人知道有撞车。
  //    标之前**先备份**到 douyin_inbox_dup_backup（整行留档 ⇒ 恢复只需把 status 改回去）。
  try {
   const groups = db.prepare("SELECT conv_id, message_id FROM douyin_inbox WHERE conv_id<>'' AND content_key<>'' GROUP BY conv_id, message_id HAVING COUNT(*)>1").all();
   for (const g of groups) {
    const rows = db.prepare("SELECT id, status, content_key FROM douyin_inbox WHERE conv_id=? AND message_id=? ORDER BY id").all(g.conv_id, g.message_id);
    // 按正文分组：只有**同正文**的那些行才是同一条消息的副本。
    const byKey = new Map();
    for (const r of rows) {
     const k = String(r?.content_key ?? '');
     if (k === '') continue;
     if (!byKey.has(k)) byKey.set(k, []);
     byKey.get(k).push(r);
    }
    for (const [k, same] of byKey) {
     if (same.length < 2) continue;
     const keep = pickKeeper(same);
     // 先备份再改：整行留档（恢复 = 把 status 改回去即可）。
     for (const r of same) {
      if (Number(r.id) === keep) continue;
      db.prepare("INSERT OR IGNORE INTO douyin_inbox_dup_backup(source_id,channel_id,message_id,conv_id,content_key,payload,status,error,created_at,updated_at,backed_up_at) SELECT id,channel_id,message_id,conv_id,content_key,payload,status,error,created_at,updated_at,? FROM douyin_inbox WHERE id=?").run(Date.now(), r.id);
     }
     const changed = db.prepare("UPDATE douyin_inbox SET status='dismissed', error=?, updated_at=? WHERE conv_id=? AND message_id=? AND content_key=? AND id<>? AND status<>'dismissed'").run(DUP_ROW_DISMISSED, Date.now(), g.conv_id, g.message_id, k, keep);
     if (Number(changed.changes) > 0) this.noteConvMigration('合并重复行', '会话 ' + g.conv_id + ' 消息 ' + g.message_id + '：保留 #' + keep + '，其余标 dismissed（正文未改，已备份到 douyin_inbox_dup_backup）');
    }
    // 正文各不相同 / 内容不可比的行 ⇒ 一行都不动，只记诊断（主人能看到「这里撞过车」）。
    const blanks = rows.filter((r) => String(r?.content_key ?? '') === '');
    if (byKey.size > 1 || blanks.length > 0) {
     this.noteConvMigration('疑似撞车（未改动任何行）', '会话 ' + g.conv_id + ' 消息 ' + g.message_id + '：不同正文 ' + byKey.size + ' 种 / 内容不可比 ' + blanks.length + ' 行 ⇒ 都是可能不同的消息，原样保留（不标 dismissed）');
    }
   }
  } catch (e) {
   this.noteConvMigration('标记重复行失败', String(e?.message ?? e));
  }
  // ⑤ 建索引（幂等）。
  //    部分唯一索引：(会话, 消息号, **正文**)。
  //    🔴 正文必须进键：会话标识会被污染（同一个 convId 被好几个会话共用）⇒
  //    只按 (会话, 消息号) 去重会把「两个会话里的两条不同消息」吞掉 = 失联。
  //    🔴 status 要进 WHERE：迁移把老库的重复行标成 dismissed 而不是删掉
  //    （仓库惯例：不 DELETE）⇒ dismissed 行若参与约束，索引**根本建不出来**
  //    （两行同键还在表里）⇒ 索引建不出来 = 运行时没有兜底。
  //    🔴 content_key<>'' 也要进 WHERE：内容不可比的行（正文空 + 没媒体）走的是
  //    「两行都留」那条路 ⇒ 若索引还管它，第二行会被 INSERT OR IGNORE **静默吞掉**
  //    （那正是本次要堵的坑）。
  try {
   const cols = db.prepare("PRAGMA index_info('douyin_inbox_conv_msg')").all().map((c) => String(c?.name ?? '')).join(',');
   if (cols !== 'conv_id,message_id,content_key') {
    db.exec("DROP INDEX IF EXISTS douyin_inbox_conv_msg");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS douyin_inbox_conv_msg ON douyin_inbox(conv_id, message_id, content_key) WHERE conv_id<>'' AND content_key<>'' AND status<>'dismissed'");
   }
  } catch (e) {
   this.noteConvMigration('建唯一索引失败', String(e?.message ?? e));
  }
  // 判据查询要**用得上索引**（复审 NIT-2）：部分索引带 WHERE ⇒ SQLite 无法从
  // `conv_id=?` 推出 `conv_id<>''` ⇒ 判据查询会退化成全表扫描 ⇒ 另建一个普通索引。
  try {
   db.exec("CREATE INDEX IF NOT EXISTS douyin_inbox_conv_msg_scan ON douyin_inbox(conv_id, message_id)");
  } catch (e) {
   this.noteConvMigration('建查询索引失败', String(e?.message ?? e));
  }
 }
 /**
  * 迁移期的诊断（运行日志）。
  * @param {string} what 出了什么事
  * @param {string} detail 细节
  */
 noteConvMigration(what, detail) {
  const msg = '抖音收件箱会话维度去重迁移：' + String(what ?? '') + '（' + String(detail ?? '').slice(0, 200) + '）';
  try { console.warn('[fish-soul] ' + msg); } catch { /* 日志失败不影响开库 */ }
  try { this.diag?.add('douyin-inbox-migrate:' + String(what ?? ''), { detail: String(detail ?? '').slice(0, 300) }, 'warn'); } catch { /* 诊断失败不影响开库 */ }
 }
 /**
  * 同一条消息落到了另一个昵称下 —— 告警。
  *
  * 主人的原话：「一个 messageId 对多个 channel_id 时只留和 convId 一致的那行，其余 warn」。
  * 这里已经做到：保留先到的那一行（不插入新行、也不改旧行的 channel_id）。
  *
  * @param {object} m 入站消息（normalizeDouyinMessage 之后的形状）
  * @param {{id:number, channel_id:string}} hit 已存在的那行
  */
 noteConvCollision(m, hit) {
  const convId = String(m?.convId ?? '');
  const messageId = String(m?.messageId ?? '');
  const detail = '同一条消息（会话 ' + convId + ' / 消息号 ' + messageId + '）也落到了另一个昵称下，已保留先到的那一行（' + String(hit?.channel_id ?? '') + '），本次不重复入库';
  try { console.warn('[fish-soul] ' + detail); } catch { /* 日志失败不影响入库 */ }
  try { this.diag?.add('douyin-inbox-conv-collision:' + convId + ':' + messageId, { channelId: String(m?.channelId ?? ''), keptChannelId: String(hit?.channel_id ?? ''), convId, messageId }, 'warn'); } catch { /* 诊断失败不影响入库 */ }
 }
 /**
  * 会话 + 消息号撞上了，但**正文不同** ⇒ 这是两条不同的消息。
  *
  * 🔴 2026-12-15 复审：这种行**一条都不能丢**。
  *    会话标识在这一版的代码里会被污染（同一个 convId 被好几个会话共用）⇒
  *    「同会话 + 同消息号 + 正文不同」= 两个会话里的两条不同消息
  *    ⇒ 丢掉其中一条 = 主人永远收不到那一条 = 失联（仓库最不能接受的那种坏）。
  *    ⇒ 两行都留，只记一条「疑似撞车」告警。
  *
  * @param {object} m 入站消息（normalizeDouyinMessage 之后的形状）
  * @param {{id:number, channel_id:string}} hit 已存在的那行
  */
 noteConvSuspicion(m, hit, inserted = true) {
  const convId = String(m?.convId ?? '');
  const messageId = String(m?.messageId ?? '');
  // 🔴 2026-12-15 复审（MINOR-1）：文案必须按**实际插入结果**说。
  //    说「两行都保留」而实际被唯一索引挡掉 = 撒谎 ⇒ 主人按文案判断会得出错误结论。
  const detail = inserted
   ? '疑似撞车：会话 ' + convId + ' / 消息号 ' + messageId + ' 与另一行（' + String(hit?.channel_id ?? '') + '）相同但正文不同 ⇒ 判定为两条不同的消息，两行都保留'
   : '疑似撞车：会话 ' + convId + ' / 消息号 ' + messageId + ' 与另一行（' + String(hit?.channel_id ?? '') + '）相同但正文不同 ⇒ 判定为两条不同的消息，但本次未能单独入库（同样内容已由另一行保存，未漏收）';
  try { console.warn('[fish-soul] ' + detail); } catch { /* 日志失败不影响入库 */ }
  try { this.diag?.add('douyin-inbox-conv-suspicion:' + convId + ':' + messageId, { channelId: String(m?.channelId ?? ''), otherChannelId: String(hit?.channel_id ?? ''), convId, messageId, kept: inserted !== false }, 'warn'); } catch { /* 诊断失败不影响入库 */ }
 }
 /**
  * 插入被唯一约束挡掉（没能单独入库）——主人得看得见。
  *
  * 🔴 2026-12-15 复审（MINOR-1 / NIT-2）：INSERT OR IGNORE 静默吞掉 ⇒
  *    以前这条消息就那么「消失」了，主人那边完全不可见。
  *
  * @param {object} m 入站消息（normalizeDouyinMessage 之后的形状）
  */
 noteInsertRefused(m) {
  const convId = String(m?.convId ?? '');
  const messageId = String(m?.messageId ?? '');
  const detail = '入库被唯一约束挡下：会话 ' + convId + ' / 消息号 ' + messageId + ' 已有同键的行 ⇒ 本次未单独入库（那一行的内容可能与本次不同）';
  try { console.warn('[fish-soul] ' + detail); } catch { /* 日志失败不影响入库 */ }
  try { this.diag?.add('douyin-inbox-insert-refused:' + convId + ':' + messageId, { channelId: String(m?.channelId ?? ''), convId, messageId }, 'warn'); } catch { /* 诊断失败不影响入库 */ }
 }
 /**
  * 记一条「私信可能遗漏」到运行日志。
  *
  * 设置页那块提示删了，但排查「消息怎么没回」还得查得到 —— 落到系统页「运行日志」。
  * key 带会话名：不同会话各记一条，同一会话反复出问题才合并计数 ——
  * 一次驱动挂掉会同时影响好几个会话，合成一条就只看得见最后一个会话漏了消息。
  */
 noteGap(channelId, reason) {
  if (!this.diag) return;
  const ch = String(channelId ?? '');
  this.diag.add(`douyin-inbox-gap:${ch}`, { channelId: ch, reason: String(reason ?? '').slice(0, 200) }, 'warn');
 }
 /**
  * 记一条「私信待核实」到运行日志（一个会话一条）。
  * @param {string[]} channelIds 变成 unknown 的消息分别属于哪些会话
  */
 noteUnknown(channelIds, error) {
  if (!this.diag || !channelIds.length) return;
  const why = String(error || '处理结果不确定，请核实').slice(0, 200);
  const byChannel = new Map();
  for (const c of channelIds) {
   const ch = String(c ?? '');
   byChannel.set(ch, (byChannel.get(ch) ?? 0) + 1);
  }
  for (const [ch, count] of byChannel) {
   this.diag.add(`douyin-inbox-unknown:${ch}`, { channelId: ch, count, error: why }, 'warn');
  }
 }
 // Persist before opening the conversation: the platform may mark it read before
 // returning data. A surviving intent proves uncertainty, not actual data loss.
 recoverReads() {
  let left = [];
  this.db.exec('BEGIN');
  try {
   left = this.db.prepare('SELECT DISTINCT channel_id FROM douyin_inbox_read_intent').all();
   // 同一会话已有未确认的提示就不再插：反复失败会把设置页刷成一长串重复行。
   this.db.prepare("INSERT INTO douyin_inbox_gap(channel_id,reason,created_at) SELECT i.channel_id,?,? FROM douyin_inbox_read_intent i WHERE NOT EXISTS (SELECT 1 FROM douyin_inbox_gap g WHERE g.channel_id=i.channel_id AND g.acknowledged=0)").run(GAP_INTERRUPTED, Date.now());
   this.db.exec('DELETE FROM douyin_inbox_read_intent; COMMIT');
  } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  for (const r of left) this.noteGap(r.channel_id, GAP_INTERRUPTED);
 }
 beginRead(key, channelId) {
  // 声明在 try 块外：事务结束后还要用它决定要不要记日志。
  let left = null;
  this.db.exec('BEGIN');
  try {
   // 上一次这个会话没读完（读取意图还留着）→ 可能漏了消息
   left = this.db.prepare('SELECT channel_id FROM douyin_inbox_read_intent WHERE cursor_key=?').get(key);
   this.db.prepare("INSERT INTO douyin_inbox_gap(channel_id,reason,created_at) SELECT i.channel_id,?,? FROM douyin_inbox_read_intent i WHERE i.cursor_key=? AND NOT EXISTS (SELECT 1 FROM douyin_inbox_gap g WHERE g.channel_id=i.channel_id AND g.acknowledged=0)").run(GAP_STALE, Date.now(), key);
   this.db.prepare('INSERT OR REPLACE INTO douyin_inbox_read_intent(cursor_key,channel_id,started_at) VALUES(?,?,?)').run(key,channelId,Date.now());
   this.db.exec('COMMIT');
  } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  // 🔴 记日志在**事务之外**（2026-11-19 真机修）：诊断日志器一旦抛错，
  //    catch 会去 ROLLBACK 一个**已经提交**的事务 ⇒ 「no transaction is active」
  //    ⇒ 整条读取流程抛出去 ⇒ 读取被一条日志搞崩。
  try {
  //    去重交给 DiagLog（它按 key 合并计数，窗口比轮询间隔大）。
   if (left) this.noteGap(left.channel_id, GAP_STALE);
  } catch { /* 记日志失败不影响读取流程 */ }
 }
 /**
  * 清掉「读取意图」行，但**不**插缺口提示。
  *
  * 归属对不上时用：那一批消息是「不敢认」，不是「可能漏收」——
  * 缺口提示会写进设置页 / 运行日志说「私信可能遗漏」，那是另一回事。
  * 但读取意图必须清掉：留着的话下一轮 beginRead 会以为「上次没读完」（插一条缺口），
  * 重启时 recoverReads 也会插一条「读取过程中断」。
  *
  * @param {string} key 游标 key
  */
 clearReadIntent(key) {
  try {
   this.db.prepare('DELETE FROM douyin_inbox_read_intent WHERE cursor_key=?').run(String(key ?? ''));
  } catch { /* 清不掉不影响主流程 */ }
 }
 failRead(key, cause = '读取失败') {
  const reason = `${cause}，${GAP_UNREAD_TAIL}`;
  // 声明在 try 块外：事务结束后还要用它决定要不要记日志。
  let intent = null;
  this.db.exec('BEGIN');
  try {
   // 读之前记过读取意图：这里拿得到是哪个会话
   intent = this.db.prepare('SELECT channel_id FROM douyin_inbox_read_intent WHERE cursor_key=?').get(key);
   this.db.prepare("INSERT INTO douyin_inbox_gap(channel_id,reason,created_at) SELECT i.channel_id,?,? FROM douyin_inbox_read_intent i WHERE i.cursor_key=? AND NOT EXISTS (SELECT 1 FROM douyin_inbox_gap g WHERE g.channel_id=i.channel_id AND g.acknowledged=0)").run(reason,Date.now(),key);
   this.db.prepare('DELETE FROM douyin_inbox_read_intent WHERE cursor_key=?').run(key);
   this.db.exec('COMMIT');
  } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  // 🔴 记日志在**事务之外**（2026-11-19 真机修）：诊断日志器一旦抛错，
  //    catch 会去 ROLLBACK 一个**已经提交**的事务 ⇒ 「no transaction is active」
  //    ⇒ 整条读取流程抛出去 ⇒ 读取被一条日志搞崩。
  try {
   // 表里那条提示可能因为「这个会话已经有未确认的提示」而没插进去，
   // 但这次读确实失败了 —— 日志记的是**这件事**，不是表里多了一行。
   if (intent) this.noteGap(intent.channel_id, reason);
  } catch { /* 记日志失败不影响读取流程 */ }
 }
 record(key, cursor, messages, gap = null) {
  let dropped = 0; // #335：事务内拦截计数，提到外层是「记日志在事务之外」要用它。
  let collisions = []; // 会话维度撞车（正文相同 = 同一条消息的副本）：事务内收集，事务外告警。
  let suspicions = []; // 会话维度撞车但**正文不同** = 两条不同的消息：两行都留，只告警。
  let swallowed = []; // 插入被唯一约束挡掉（没能单独入库）：事务内收集，事务外告警 + 记缺口。
  this.db.exec('BEGIN');
  try {
   const stmt=this.db.prepare("INSERT OR IGNORE INTO douyin_inbox(channel_id,message_id,conv_id,content_key,payload,status,created_at,updated_at) VALUES(?,?,?,?,?,'pending',?,?)");
   const now=Date.now();
   // #335：先按内容查重再入库。已有行的 print 字段不存在（历史数据）→ 用 normForVerify(text) 比对，
   // 跨路（接口 s<seq> / DOM 指纹）的文本都过同一份 normalize，归一后一致。
   // ⚠️ 判重范围**仍按 channel_id（昵称）**，故意不改成会话维度：
   //    抖音的会话标识在这一版代码里**会被污染**（审计实证：15 个昵称共用一个 convId）
   //    ⇒ 按 convId 划范围 ⇒ 那 15 个会话互相吞消息（真消息被吞 = 失联，
   //    仓库最不能接受的那种坏，见 lib/douyin-inbox.js 顶上的原则）。
   //    主人的要求（「同一 messageId 只入库一次」）由**消息号级**去重满足
   //    （(conv_id, message_id) + 跨昵称撞车告警），与这一层的范围无关。
   const recent = this.db.prepare("SELECT payload FROM douyin_inbox WHERE channel_id=? AND updated_at>?").all(messages[0]?.channelId ?? '', now - DEDUPE_WINDOW_MS);
   const seen = recent.map((r) => { try { const p = JSON.parse(r.payload); return { key: contentKeyOf(p), timeMs: Number(p.timeMs) || 0 }; } catch { return null; } }).filter(Boolean);
   for(const m of messages) {
   	const key = contentKeyOf(m);
   	const tMs = Number(m.timeMs) || 0;
   	// 🔴 会话维度去重：同一 (会话, 消息号) 已经落在**另一个昵称**下。
   	//    🔴 2026-12-15 复审修正：**正文也进键**。
   	//       以前只看 (会话, 消息号) ⇒ 会话标识被污染时（同一个 convId 被好几个会话共用）
   	//       两个会话里的两条**不同**消息会被当成同一条 ⇒ 后一条被静默吞掉 ⇒ 失联。
   	//       现在：正文相同 ⇒ 同一条消息的副本 ⇒ 合并（保留先到的那行）+ 告警；
   	//             正文不同 ⇒ 两条不同的消息 ⇒ **两行都留** + 疑似撞车告警。
   	//    不能只靠唯一索引：INSERT OR IGNORE 会静默吞掉，主人要的告警就没了。
   	//    判据放在内容判重**之前**：身份撞车比内容撞车更具体，先报它。
   	const convId = String(m?.convId ?? '');
   	let hit = null;
   	if (convId !== '') {
   		hit = this.db.prepare('SELECT id, channel_id, content_key FROM douyin_inbox WHERE conv_id=? AND message_id=? AND channel_id<>?').get(convId, String(m.messageId ?? ''), String(m.channelId ?? '')) ?? null;
   		if (hit) {
   			const hitKey = String(hit?.content_key ?? '');
   			// 内容不可比（正文空 / 只剩占位词 / 没有媒体）⇒ 不当重复：宁可多留一行，也不能吞掉真消息。
   			if (hitKey !== '' && hitKey === key) {
   				collisions.push({ m, hit });
   				continue;
   			}
   			// 正文不同 ⇒ 两条不同的消息 ⇒ 一条都不能丢（丢 = 失联）。
   			// ⚠️ 但「能不能真留下」看**插入结果**：唯一索引可能把这次插入挡掉
   			//    （同会话同消息号 + 同样正文已经存着）⇒ 插入后核对，别先说「两行都保留」。
   		}
   	}
   	if (key !== '') {
   		const dup = seen.some((s) => s.key === key && (
   			// 正常轮询的同一条气泡被读两遍：气泡时间差在秒级。严格窗口，别把「隔几小时又说同一句」吞了。
   			(tMs > 0 && s.timeMs > 0 && Math.abs(tMs - s.timeMs) <= DEDUPE_SAME_BUBBLE_MS)
   			// 🔴 #413：窗口对不上补收的旧气泡（_uncertain）**也要有时间约束**。
   			//    以前这一支无视时间差 ⇒ 近 7 天里说过同一句话就再也收不到（用户表现「她没理我」）。
   			//    同一条消息两条路读到的平台时间只差秒级；差很久基本是两句不同的话。
   			//    缺时间（反解失败）⇒ 不当重复：宁可重复一次，也不能把真消息吞掉
   			//    （仓库原则见 lib/channels/douyin-pure.js：重复只是烦，漏回是失联）。
   			|| (m._uncertain === true && tMs > 0 && s.timeMs > 0 && Math.abs(tMs - s.timeMs) <= DEDUPE_UNCERTAIN_MS)
   		));
   		if (dup) { dropped++; continue; }
   	}
   	delete m._uncertain; // 临时标记，不落盘
   	const inserted = Number(stmt.run(m.channelId, m.messageId, convId, key, JSON.stringify(m), now, now).changes) > 0;
   	if (hit) suspicions.push({ m, hit, inserted });
   	// 插入被唯一约束挡掉 ⇒ 这条**没能单独入库** ⇒ 主人必须看得见
   	// （否则「消息被吞了」在主人那边完全不可见）。
   	if (!inserted) swallowed.push({ m, hit });
   }
   // 同一会话的同一类读取缺口在用户确认前只保留一条；轮询会反复看到
   // 相同的窗口错位，不能把一条问题放大成几十条提示。
   // 缺口表自带去重（同一会话 + 同一原因，未确认的只留一条）。
   // 运行日志的去重交给 DiagLog（它按 key 合并计数，窗口比轮询间隔大）。
   if (gap) {
    this.db.prepare("INSERT INTO douyin_inbox_gap(channel_id,reason,created_at) SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM douyin_inbox_gap WHERE channel_id=? AND reason=? AND acknowledged=0)").run(gap.channelId,gap.reason,now,gap.channelId,gap.reason);
   }
   setKv(this.db,key,cursor);
   this.db.prepare('DELETE FROM douyin_inbox_read_intent WHERE cursor_key=?').run(key);
   this.db.exec('COMMIT');
  } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  // 🔴 记日志在**事务之外**（2026-11-19 真机修）。
  //    以前 noteGap 在 try 块里、COMMIT 之后：诊断日志器一旦抛错，
  //    catch 会去 ROLLBACK 一个**已经提交**的事务 ⇒ 「no transaction is active」
  //    ⇒ 整条 record 抛出去 ⇒ 消息入库被一条日志搞崩。
  //    日志记不进去不该影响消息入库 —— 两件事要分开。
  try {
   if (dropped > 0) { try { console.warn('[fish-soul] 抖音私信内容判重拦下 ' + dropped + ' 条（会话 ' + String(messages[0]?.channelId ?? '') + '）'); } catch { /* 日志失败不影响入库 */ } }
   if (dropped > 0) this.noteGap(messages[0]?.channelId ?? '', `内容重复拦截 ${dropped} 条（跨天重放/同气泡读两遍）`);
   // 🔴 2026-12-15 复审（MINOR-2）：**拦住一条消息就要让主人看得见**。
   //    合并掉的那条（跨昵称副本）以前只留一行运行日志 ⇒ 用户看不到「可能漏了私信」。
   if (collisions.length > 0) this.noteGap(String(collisions[0]?.m?.channelId ?? messages[0]?.channelId ?? ''), `同一会话同一消息号重复入库拦截 ${collisions.length} 条（跨昵称副本，已保留先到的那行）`);
   // 🔴 2026-12-15 复审（MINOR-1 / NIT-2）：插入被唯一约束挡掉 ⇒ 主人得看得见。
   //    文案不许说「两行都保留」而实际没保留 ⇒ 告警按**实际插入结果**说话。
   if (swallowed.length > 0) this.noteGap(String(swallowed[0]?.m?.channelId ?? messages[0]?.channelId ?? ''), '入库被唯一约束挡下 ' + swallowed.length + ' 条（本次未单独入库）');
   if (gap) this.noteGap(gap.channelId, gap.reason);
   for (const c of collisions) this.noteConvCollision(c.m, c.hit);
   for (const s of suspicions) this.noteConvSuspicion(s.m, s.hit, s.inserted);
   for (const s of swallowed) if (!s.hit) this.noteInsertRefused(s.m);
  } catch { /* 记日志失败不影响已经入库的消息 */ }
 }
 /**
  * 收件表保留期。暂停期间每轮轮询都会继续入库，而 UI 只显示前 10 条，
  * 不清理的话表单调增长、用户既清不掉也看不到全貌。
  * 只删已了结的状态（done / dismissed），pending / processing / unknown 一律保留。
  */
 prune(keepMs = 7 * 86_400_000) {
  try {
   this.db.prepare("DELETE FROM douyin_inbox WHERE status IN ('done','dismissed') AND updated_at < ?").run(Date.now() - keepMs);
   this.db.prepare('DELETE FROM douyin_inbox_gap WHERE acknowledged = 1 AND created_at < ?').run(Date.now() - keepMs);
   this.pruneGaps(keepMs);
  } catch { /* 卫生工作失败不影响收件 */ }
 }
 /**
  * 缺口提示的保留期。
  *
  * 设置页不再展示缺口提示（主人要求去掉噪音），于是没人会点「已知晓」——
  * 未确认的缺口会永远留着，表单调增长。超过 maxAgeMs 直接删掉。
  */
 pruneGaps(maxAgeMs = 7 * 86_400_000) {
  try {
   return Number(this.db.prepare('DELETE FROM douyin_inbox_gap WHERE acknowledged=0 AND created_at < ?').run(Date.now() - maxAgeMs).changes);
  } catch { return 0; }
 }
 next() {
  // 一条「待核实」最多只按住同会话**排在它后面**的消息 UNKNOWN_BLOCK_MS（见 UNKNOWN_BLOCK_MS）。
  // 判据是「**距这条待核实过去了多久**」（u.updated_at），不是消息自己什么时候入队 ——
  // 拿入队时间去比，早入队的消息永远落在窗口里，一条待核实就把整个会话永久哑掉。
  return this.db.prepare("SELECT m.id,m.payload FROM douyin_inbox m WHERE m.status='pending' AND NOT EXISTS (SELECT 1 FROM douyin_inbox u WHERE u.channel_id=m.channel_id AND u.id<m.id AND u.status='unknown' AND u.updated_at+?>?) ORDER BY m.id LIMIT 1").get(UNKNOWN_BLOCK_MS, Date.now()) ?? null;
 }
 /** 一条 unknown 挡住的同会话待处理消息数（给「全部忽略」用）。 */
 blockedBehind(id) {
  const row = this.db.prepare('SELECT channel_id FROM douyin_inbox WHERE id=?').get(id);
  if (row === undefined) return 0;
  return Number(this.db.prepare("SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=? AND id>? AND status='pending'").get(row.channel_id, id).n);
 }
 /** 一次把所有 unknown 标成 dismissed（用户核实过、不想逐条点）。 */
 dismissAllUnknown() {
  return Number(this.db.prepare("UPDATE douyin_inbox SET status='dismissed',error='用户已核实并全部忽略',updated_at=? WHERE status='unknown'").run(Date.now()).changes);
 }
 /** 一次把所有未确认的缺口提示标成已知晓。 */
 acknowledgeAllGaps() {
  return Number(this.db.prepare('UPDATE douyin_inbox_gap SET acknowledged=1 WHERE acknowledged=0').run().changes);
 }
 start(id) { return Number(this.db.prepare("UPDATE douyin_inbox SET status='processing',error='',updated_at=? WHERE id=? AND status='pending'").run(Date.now(),id).changes)===1; }
 /**
  * 回收卡住的 processing。
  *
  * 两种情况都会让消息卡在 processing：
  *   ① turn/end 丢了（会话恢复 / 事件丢失 / provider 异常）⇒ 没人回写结算；
  *   ② 驱动读 hang 住，整条队列停摆（真机 2026-11-13：一条卡了 20 分钟）。
  *
  * 判据：processing 且 updated_at 超过 maxAgeMs 没动过。标 unknown（「可能已产生回复」），
  * 让用户自己核实 —— 不直接重试，因为那一轮可能已经把话发出去了，重发会刷屏。
  *
  * 🔴 阈值 180 秒（原来是 90 秒，2026-12-01 真机误报后放宽）。
  *
  *    90 秒是按「正常一轮 54 秒」定的，但那一轮只是聊天。带**分享视频卡片**的一轮
  *    实测 105 秒：模型 40 秒 + 分享卡片 30 秒 + 发私信 25 秒，中间没有任何东西
  *    刷新 updated_at ⇒ 25 秒后被标成「待核实」，19 秒后才被迟到的成功确认改回 done。
  *    正常轮次被标 unknown 的代价不只是难看：`next()` 里一条 unknown 会挡住
  *    同会话后面 30 秒内的消息（UNKNOWN_BLOCK_MS）。
  *
  *    留足余量取 180 秒（实测最长 105 秒）。迟到的成功确认仍会把 unknown 改回 done
  *    （见 settle），所以再慢一点的正常轮次也不会一直停在「要核实」里。
  */
 reclaimStuck(maxAgeMs = 180_000) {
  const cut = Date.now() - maxAgeMs;
  const label = maxAgeMs < 120_000 ? `${Math.round(maxAgeMs / 1000)} 秒` : `${Math.round(maxAgeMs / 60000)} 分钟`;
  const error = `处理超过 ${label}没等到确认，可能已产生回复或其他操作`;
  const stuck = this.db.prepare("SELECT channel_id FROM douyin_inbox WHERE status='processing' AND updated_at<?").all(cut);
  const changed = Number(this.db.prepare(
   "UPDATE douyin_inbox SET status='unknown',error=?,updated_at=? WHERE status='processing' AND updated_at<?"
  ).run(error, Date.now(), cut).changes);
  if (changed > 0) this.noteUnknown(stuck.map((r) => r.channel_id), error);
  return changed;
 }
 /**
  * 超期没核实的自动作废。
  *
  * 设置页不再展示「私信待核实」，用户没法再逐条核实 —— 而一条 unknown 会挡住
  * 同会话**后面所有**消息（next() 里的 NOT EXISTS）。不自动过期，那个会话就永久哑掉。
  *
  * 阈值取 24 小时：主人离线一晚回来时、昨天的 unknown 不该还挡着队列。
  */
 expireStaleUnknown(maxAgeMs = 24 * 3600_000) {
  const cut = Date.now() - maxAgeMs;
  return Number(this.db.prepare(
   "UPDATE douyin_inbox SET status='dismissed',error='已自动忽略（超过 "+Math.round(maxAgeMs/3600000)+" 小时未核实）',updated_at=? WHERE status='unknown' AND updated_at<?"
  ).run(Date.now(), cut).changes);
 }
 settle(ids, ok, error='') {
  // ok=true 允许把 unknown 改回 done：兜底超时（reclaimStuck）先落了「待核实」，
  // 那一轮其实成功的话（turn/end 迟到、模型慢），状态要跟回来，不能留在「要核实」里。
  const q = ok
   ? this.db.prepare("UPDATE douyin_inbox SET status='done',error='',updated_at=? WHERE id=? AND status IN ('processing','unknown')")
   : this.db.prepare("UPDATE douyin_inbox SET status='unknown',error=?,updated_at=? WHERE id=? AND status='processing'");
  const flipped=[];
  for(const id of ids) {
   const changes = ok
    ? q.run(Date.now(), id).changes
    : q.run(String(error || '处理结果不确定，请核实').slice(0,300), Date.now(), id).changes;
   if (changes===1) flipped.push(id);
  }
  // 只有「待核实」这条冷路径才回头查是哪个会话；正常收到私信不走这里
  if (!ok && flipped.length) {
   const channels=[];
   for(const id of flipped) {
    const row=this.db.prepare('SELECT channel_id FROM douyin_inbox WHERE id=?').get(id);
    if (row) channels.push(row.channel_id);
   }
   this.noteUnknown(channels, error);
  }
 }
 resolve(id, action) {
  if (!['retry','dismiss'].includes(action)) return false;
  if (action === 'retry') {
   const row = this.db.prepare("SELECT payload FROM douyin_inbox WHERE id=? AND status='unknown'").get(id);
   if (!row) return false;
   let payload = row.payload;
   try {
    const parsed = JSON.parse(row.payload);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
     parsed._inboxRetry = true;
     payload = JSON.stringify(parsed);
    }
   } catch { /* 坏 JSON 保持原样，不挡重试状态流转 */ }
   return Number(this.db.prepare("UPDATE douyin_inbox SET status='pending',error='用户核实后重新处理',payload=?,updated_at=? WHERE id=? AND status='unknown'").run(payload,Date.now(),id).changes)===1;
  }
  return Number(this.db.prepare("UPDATE douyin_inbox SET status='dismissed',error='用户已核实并忽略',updated_at=? WHERE id=? AND status='unknown'").run(Date.now(),id).changes)===1;
 }
 acknowledgeGap(id) { return Number(this.db.prepare('UPDATE douyin_inbox_gap SET acknowledged=1 WHERE id=? AND acknowledged=0').run(id).changes)===1; }
 status() {
  const counts=this.db.prepare("SELECT status,COUNT(*) AS n FROM douyin_inbox WHERE status IN ('pending','processing','unknown') GROUP BY status").all();
  const review=this.db.prepare("SELECT id,payload,error FROM douyin_inbox WHERE status='unknown' ORDER BY id LIMIT 10").all().map(r=>{
   let m={};try {m=JSON.parse(r.payload);} catch { /* present error, not raw blob */ }
   return {id:r.id, channelId:m.channelId??'', text:String(m.text??'').slice(0,200),confidence:m.idConfidence??'heuristic',error:r.error};
  });
  const gaps=this.db.prepare('SELECT id,channel_id AS channelId,reason FROM douyin_inbox_gap WHERE acknowledged=0 ORDER BY id LIMIT 10').all();
  const gapCount=this.db.prepare('SELECT COUNT(*) n FROM douyin_inbox_gap WHERE acknowledged=0').get().n;
  // 界面只显示前 10 条，所以「还有多少条没显示」要单独给，否则用户以为清完了。
  const unknownTotal=Number(this.db.prepare("SELECT COUNT(*) n FROM douyin_inbox WHERE status='unknown'").get().n);
  const pendingTotal=Number(this.db.prepare("SELECT COUNT(*) n FROM douyin_inbox WHERE status='pending'").get().n);
  return {counts:Object.fromEntries(counts.map(x=>[x.status,x.n])),unknownTotal,pendingTotal,review,gaps,gapCount};
 }
}
