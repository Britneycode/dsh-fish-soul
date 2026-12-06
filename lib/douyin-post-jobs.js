/** 发布确认前的持久化记录。unknown 不自动重发，必须由用户核实。 */
export class DouyinPostJobs {
 constructor(db) {
  this.db = db;
  db.exec(`CREATE TABLE IF NOT EXISTS douyin_post_job (
   id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, role_date TEXT NOT NULL,
   status TEXT NOT NULL, card_path TEXT NOT NULL DEFAULT '', music TEXT NOT NULL DEFAULT '',
   error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`);
  // kind 列（'note' 图文 / 'video' 视频）是后加的，老库要补上。
  // ⚠️ 迁移只能待在这个类里：这张表是本类自己 CREATE 的，新库时表还不存在，
  //    放进 lib/db.js 的 MIGRATIONS 会被 try/catch 吞掉 ⇒ 列永远不存在（静默失效）。
  try { db.exec("ALTER TABLE douyin_post_job ADD COLUMN kind TEXT NOT NULL DEFAULT 'note'"); } catch { /* 列已存在 */ }
  db.prepare("UPDATE douyin_post_job SET status='unknown', error='上次提交中断，结果未知，请先核实', updated_at=? WHERE status='submitting'").run(Date.now());
  db.prepare("UPDATE douyin_post_job SET status='failed', error='发布准备中断，未提交', updated_at=? WHERE status='preparing'").run(Date.now());
 }
 /**
  * 待核实的提交。
  *
  * @param {string|null} kind null = 任一类型（面板用）；'note' / 'video' = 只看这一类（begin 用）
  */
 pending(kind = null) {
  // 两条 SQL 分支：node:sqlite 绑 null 的行为不保证，两种写法都别冒险。
  if (kind === null || kind === undefined) {
   return this.db.prepare("SELECT * FROM douyin_post_job WHERE status IN ('submitting','unknown') ORDER BY id LIMIT 1").get() ?? null;
  }
  return this.db.prepare("SELECT * FROM douyin_post_job WHERE status IN ('submitting','unknown') AND kind=? ORDER BY id LIMIT 1").get(String(kind)) ?? null;
 }
 begin(text, roleDate, kind = 'note') {
  if (this.pending(kind)) throw Error('有作品提交结果未知，请先核实后处理');
  return Number(this.db.prepare("INSERT INTO douyin_post_job(text,role_date,kind,status,created_at,updated_at) VALUES (?,?,?,'preparing',?,?)").run(text,roleDate,String(kind),Date.now(),Date.now()).lastInsertRowid);
 }
 /** 这条任务是图文还是视频（老库的行没有这一列时按图文算）。 */
 kindOf(id) { return String(this.db.prepare("SELECT kind FROM douyin_post_job WHERE id=?").get(id)?.kind ?? 'note'); }
 prepared(id, card, music) { this.db.prepare("UPDATE douyin_post_job SET card_path=?, music=?, updated_at=? WHERE id=? AND status='preparing'").run(card,music,Date.now(),id); }
 submitting(id) {
  const r=this.db.prepare("UPDATE douyin_post_job SET status='submitting',updated_at=? WHERE id=? AND status='preparing'").run(Date.now(),id);
  if (Number(r.changes)!==1) throw Error('发布任务状态异常，停止发布');
 }
 confirm(id) {
  const r=this.db.prepare("UPDATE douyin_post_job SET status='confirmed',error='',updated_at=? WHERE id=? AND status='submitting'").run(Date.now(),id);
  if (Number(r.changes)!==1) throw Error('发布任务状态异常，需核实');
 }
 fail(id, error, { notAttempted = false } = {}) {
  const nextStatus = notAttempted ? "'failed'" : "CASE status WHEN 'submitting' THEN 'unknown' ELSE 'failed' END";
  this.db.prepare(`UPDATE douyin_post_job SET status=${nextStatus}, error=?,updated_at=? WHERE id=? AND status IN ('preparing','submitting')`).run(String(error).slice(0,300),Date.now(),id);
 }
 resolvePublished(id) {
  const row = this.db.prepare("SELECT kind, card_path FROM douyin_post_job WHERE id=? AND status='unknown'").get(Number(id));
  const changed = Number(this.db.prepare("UPDATE douyin_post_job SET status='confirmed_manual',error='用户核实已发布',updated_at=? WHERE id=? AND status='unknown'").run(Date.now(), Number(id)).changes) === 1;
  if (changed && row?.kind === 'video' && String(row.card_path ?? '') !== '') {
   this.markConsumedByPath(row.card_path, id);
  }
  return changed;
 }
 resolveNotPublished(id) {
  return Number(this.db.prepare("UPDATE douyin_post_job SET status='not_published',error='用户核实未发布',updated_at=? WHERE id=? AND status='unknown'").run(Date.now(),id).changes) === 1;
 }
 /** 最近一条「已生成本地 MP4 但发布未成功」的视频任务，供下次重发直接续传免重复扣费。 */
 resumableVideo(maxAgeMs = 24 * 3600_000) {
  const since = Date.now() - Math.max(0, Number(maxAgeMs) || 0);
  return this.db.prepare("SELECT * FROM douyin_post_job WHERE kind='video' AND status='failed' AND card_path<>'' AND updated_at>=? ORDER BY id DESC LIMIT 1").get(since) ?? null;
 }
 /** 标记某条旧任务的本地文件已被接管或失效，避免再次被复用。 */
 markConsumed(id) {
  this.db.prepare("UPDATE douyin_post_job SET card_path='', updated_at=? WHERE id=?").run(Date.now(), Number(id));
 }
 /** 清理同一本地视频路径上的所有其它 failed 任务，防止多轮失败续传链条留存旧任务导致重复投稿。 */
 markConsumedByPath(cardPath, excludeId = null) {
  const p = String(cardPath ?? '').trim();
  if (p === '') return;
  if (excludeId === null || excludeId === undefined) {
   this.db.prepare("UPDATE douyin_post_job SET card_path='', updated_at=? WHERE kind='video' AND status='failed' AND card_path=?").run(Date.now(), p);
  } else {
   this.db.prepare("UPDATE douyin_post_job SET card_path='', updated_at=? WHERE kind='video' AND status='failed' AND card_path=? AND id<>?").run(Date.now(), p, Number(excludeId));
  }
 }
 /** 原子接管已付费本地 MP4 到当前准备中的视频任务，同时清掉旧 failed 任务的 card_path 持有权。 */
 adoptVideo(id, cardPath, text = '') {
  const p = String(cardPath ?? '').trim();
  const caption = String(text ?? '').trim();
  const now = Date.now();
  this.db.exec('BEGIN');
  try {
   if (caption !== '') {
    this.db.prepare("UPDATE douyin_post_job SET card_path=?, text=?, updated_at=? WHERE id=? AND status='preparing'").run(p, caption, now, Number(id));
   } else {
    this.db.prepare("UPDATE douyin_post_job SET card_path=?, updated_at=? WHERE id=? AND status='preparing'").run(p, now, Number(id));
   }
   this.markConsumedByPath(p, id);
   this.db.exec('COMMIT');
  } catch (error) {
   this.db.exec('ROLLBACK');
   throw error;
  }
 }
 /** 当前仍需保留在磁盘上的视频路径集合（含准备中 / 待核实 / 24h 内可续传的已付费 MP4）。 */
 protectedPaths(maxAgeMs = 24 * 3600_000) {
  const since = Date.now() - Math.max(0, Number(maxAgeMs) || 0);
  const rows = this.db.prepare("SELECT card_path FROM douyin_post_job WHERE kind='video' AND card_path<>'' AND (status IN ('preparing','submitting','unknown') OR (status='failed' AND updated_at>=?))").all(since);
  return new Set(rows.map((r) => String(r.card_path)).filter(Boolean));
 }
}
