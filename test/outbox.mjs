// QQ 重发队列：没连上排队、连上补发、顺序不乱、超时放弃、可能已发出的不重发。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Outbox, classifySendError } from '../lib/outbox.js';

assert.equal(classifySendError(new Error('QQ 未连接')), 'retry');
assert.equal(classifySendError(new Error('发送失败（retcode 1200）')), 'retry');
assert.equal(classifySendError(new Error('连接已断开')), 'unknown');
assert.equal(classifySendError(new Error('send_group_msg 超时')), 'unknown');

let now = 1_000_000;
const sent = []; const gaveUp = []; const ok = [];
let mode = 'down';
const channel = {
	connected: false,
	async send(cid, segs) {
		if (mode === 'down') throw new Error('QQ 未连接');
		if (mode === 'ambiguous') throw new Error('连接已断开');
		sent.push([cid, segs[0].data.text]);
		return String(sent.length);
	}
};
const db = new DatabaseSync(':memory:');
const box = new Outbox({
	db, channel, windowMs: () => 10 * 60_000, now: () => now,
	onSent: (id, item) => ok.push([id, item.text]),
	onGiveUp: (item, reason) => gaveUp.push([item.text, reason])
});
const seg = (t) => [{ type: 'text', data: { text: t } }];

box.enqueue({ channelId: 'private:1', segs: seg('a'), text: 'a' });
box.enqueue({ channelId: 'private:1', segs: seg('b'), text: 'b' });
box.enqueue({ channelId: 'group:2', segs: seg('c'), text: 'c' });
assert.equal(box.hasQueued('private:1'), true);
assert.equal(box.size(), 3);

// 没连上：不发、不算次数
await box.flush({ force: true });
assert.equal(sent.length, 0);
assert.equal(box.size(), 3);

// 连上了：按顺序补发
channel.connected = true; mode = 'up';
await box.flush({ force: true });
assert.deepEqual(sent, [['private:1', 'a'], ['private:1', 'b'], ['group:2', 'c']]);
assert.equal(box.size(), 0);
assert.equal(ok.length, 3);

// 超过回复时限：放弃
box.enqueue({ channelId: 'private:1', segs: seg('old'), text: 'old' });
now += 11 * 60_000;
await box.flush({ force: true });
assert.equal(box.size(), 0);
assert.match(gaveUp.at(-1)[1], /超过回复时限/);

// 重发时变成"可能已发出"：不再重发，后面的照常
box.enqueue({ channelId: 'private:9', segs: seg('x'), text: 'x' });
mode = 'ambiguous';
await box.flush({ force: true });
assert.equal(box.size(), 0);
assert.match(gaveUp.at(-1)[1], /可能已经发出去了/);

// 一直被拒：退避，重试用完放弃
mode = 'down';
box.enqueue({ channelId: 'private:5', segs: seg('y'), text: 'y' });
for (let i = 0; i < 5; i++) await box.flush({ force: true });
assert.equal(box.size(), 0);
assert.match(gaveUp.at(-1)[1], /重发 5 次都没成功/);

box.stop();

// 断线且已到期时不能用零延迟循环；重连时仍能强制立即发送。
{
 const db2 = new DatabaseSync(':memory:');
 const c = { connected: false, async send() { return 'ok'; } };
 const q = new Outbox({ db: db2, channel: c, windowMs: () => 600_000, now: () => 100_000 });
 q.enqueue({ channelId: 'private:2', segs: seg('offline') });
 db2.prepare("UPDATE outbox SET next_at = ?").run(1);
 let delay;
 q.schedule = (d) => { delay = d; };
 await q.flush();
 assert.ok(delay >= 1000, `断线后不应忙等，delay=${delay}`);
 c.connected = true;
 await q.flush({ force: true });
 assert.equal(q.size(), 0);
 q.stop(); db2.close();
}
// 重启时 sending 是未知结果，绝不可自动重发。
{
 const db2 = new DatabaseSync(':memory:');
 let sends = 0; const warnings = [];
 const c = { connected: true, async send() { sends++; return 'id'; } };
 const q1 = new Outbox({ db: db2, channel: c, windowMs: () => 600_000, now: () => 100_000 });
 q1.enqueue({ channelId: 'private:3', segs: seg('possibly sent'), text: 'possibly sent' });
 db2.prepare("UPDATE outbox SET status = 'sending'").run(); q1.stop();
 const q2 = new Outbox({ db: db2, channel: c, windowMs: () => 600_000, now: () => 100_000, onGiveUp: (item, reason) => warnings.push([item.text, reason]) });
 await q2.flush({ force: true });
 assert.equal(sends, 0);
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'unknown');
 assert.match(warnings[0][1], /可能已经发出/);
 q2.stop(); db2.close();
}
// 发送完成回调出错不能将已发送消息重新标为可重试。
{
 const db2 = new DatabaseSync(':memory:');
 const q = new Outbox({ db: db2, channel: { connected: true, async send() { return 'id'; } }, windowMs: () => 600_000, now: () => 100_000, onSent() { throw Error('未连接'); } });
 q.enqueue({ channelId: 'private:4', segs: seg('sent') });
 await q.flush({ force: true });
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'sent');
 q.stop(); db2.close();
}

// 真实子进程在发送过程中退出，磁盘数据库重开后不可重发。
{
 const { mkdtempSync, rmSync } = await import('node:fs');
 const { tmpdir } = await import('node:os');
 const { join } = await import('node:path');
 const { spawnSync } = await import('node:child_process');
 const dir = mkdtempSync(join(tmpdir(), 'fish-outbox-crash-'));
 const path = join(dir, 'test.db');
 try {
  const script = `import { DatabaseSync } from 'node:sqlite';
   import { Outbox } from './lib/outbox.js';
   const db = new DatabaseSync(process.argv[1]);
   const q = new Outbox({ db, channel: { connected: true, async send() { process.exit(0); } }, windowMs: () => 600000 });
   q.enqueue({ channelId: 'private:5', segs: [{ type: 'text', data: { text: 'x' } }] });
   await q.flush({ force: true });`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, path], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const db2 = new DatabaseSync(path);
  assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'sending');
  let sends = 0;
  const q = new Outbox({ db: db2, channel: { connected: true, async send() { sends++; } }, windowMs: () => 600_000 });
  await q.flush({ force: true });
  assert.equal(sends, 0);
  assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'unknown');
  q.stop(); db2.close();
 } finally { rmSync(dir, { recursive: true, force: true }); }
}
// 重发 await 期间同聊天的新消息也应排队，避免插队。
{
 const db2 = new DatabaseSync(':memory:');
 let release; const waiting = new Promise((resolve) => { release = resolve; });
 const q = new Outbox({ db: db2, channel: { connected: true, async send() { await waiting; return 'id'; } }, windowMs: () => 600_000 });
 q.enqueue({ channelId: 'private:6', segs: seg('first') });
 const pending = q.flush({ force: true });
 assert.equal(q.hasQueued('private:6'), true);
 release(); await pending;
 q.stop(); db2.close();
}

// 写库失败不能让异常冒出去：flush 的两个调用点都是 void（定时器、宿主的 onConnected），
// 仓库里没有 unhandledRejection 兜底，冒出去就是宿主进程退出。
{
 const db2 = new DatabaseSync(':memory:');
 let sends = 0;
 const warnings = [];
 const q = new Outbox({ db: db2, channel: { connected: true, async send() { sends++; return 'id'; } },
  windowMs: () => 600_000, now: () => 100_000, log: (_l, m) => warnings.push(m) });
 q.enqueue({ channelId: 'private:8', segs: seg('x') });
 db2.prepare('UPDATE outbox SET next_at = 1').run();
 const real = db2.prepare.bind(db2);
 let marks = 0;
 db2.prepare = (sql) => {
  const st = real(sql);
  if (sql.includes("SET status = ?, attempts")) {
   return { run: (...a) => { marks++; if (marks === 1) throw new Error('disk I/O error'); return st.run(...a); } };
  }
  return st;
 };
 // 关键：不 catch，异常一旦冒出来这个 await 就会 reject
 await q.flush({ force: true });
 db2.prepare = real;
 assert.equal(sends, 0, '标不上「发送中」就不发（发了记不住，重启会重发刷屏）');
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'queued', '这条留在队列里等下次');
 assert.ok(warnings.some((m) => /重发状态写入失败/.test(m)), '要留一条 warn');
 q.stop(); db2.close();
}
// 发送成功但「记成功」写库失败：不能崩，也不能让这个聊天永久排队。
{
 const db2 = new DatabaseSync(':memory:');
 let sends = 0; const gaveUp = [];
 const q = new Outbox({ db: db2, channel: { connected: true, async send() { sends++; return 'id'; } },
  windowMs: () => 600_000, now: () => 100_000, onGiveUp: (item, reason) => gaveUp.push([item.channel_id, reason]) });
 q.enqueue({ channelId: 'private:9', segs: seg('x') });
 db2.prepare('UPDATE outbox SET next_at = 1').run();
 const real = db2.prepare.bind(db2);
 let marks = 0;
 db2.prepare = (sql) => {
  const st = real(sql);
  if (sql.includes("SET status = ?, attempts")) {
   return { run: (...a) => { marks++; if (marks === 2) throw new Error('disk I/O error'); return st.run(...a); } };
  }
  return st;
 };
 await q.flush({ force: true }); // 不 catch：修复前这里会抛
 assert.equal(sends, 1, '消息真的发出去了');
 db2.prepare = real;
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'sending', '记账失败先停在 sending');
 // 下一轮必须把它收成 unknown，否则 hasQueued 永远为真 → 这个聊天所有回复都进队列干等
 await q.flush({ force: true });
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'unknown');
 assert.equal(q.hasQueued('private:9'), false, '卡住的记录回收后不再堵这个聊天');
 assert.ok(gaveUp.some(([cid, reason]) => cid === 'private:9' && /核实/.test(reason)), '要提示人工核实');
 q.stop(); db2.close();
}
// 清理过期记录写失败也只是卫生工作失败，不能带崩整轮重发。
{
 const db2 = new DatabaseSync(':memory:');
 let sends = 0;
 const q = new Outbox({ db: db2, channel: { connected: true, async send() { sends++; return 'id'; } }, windowMs: () => 600_000, now: () => 100_000 });
 q.enqueue({ channelId: 'private:10', segs: seg('x') });
 db2.prepare('UPDATE outbox SET next_at = 1').run();
 const real = db2.prepare.bind(db2);
 db2.prepare = (sql) => {
  if (sql.includes('DELETE FROM outbox')) throw new Error('disk I/O error');
  return real(sql);
 };
 await q.flush({ force: true }); // 修复前这里会抛
 db2.prepare = real;
 assert.equal(sends, 1, '清理失败不影响正常重发');
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'sent');
 q.stop(); db2.close();
}

// 归档与 flush 的竞态：flush 已把行标成 sending 并卡在 send，此时会话归档；随后这次发送
// 以可重试错误失败，失败重排绝不能把已取消的行写回 queued，下一轮也不许补发。
{
 const db2 = new DatabaseSync(':memory:');
 let release; const gate = new Promise((resolve) => { release = resolve; });
 const sentRace = [];
 const q = new Outbox({ db: db2, channel: { connected: true, async send(cid, segs) { sentRace.push(segs[0].data.text); await gate; throw new Error('QQ 未连接'); } }, windowMs: () => 600_000, now: () => 100_000 });
 q.enqueue({ channelId: 'private:race', segs: seg('race'), text: 'race' });
 db2.prepare('UPDATE outbox SET next_at = 1').run();
 const pending = q.flush({ force: true });
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'sending', '前置：flush 已把行标成 sending 并进入 send');
 // 归档走的就是 cancelQueued：它必须连 sending 一起取消，否则重排守卫拦不住。
 const canceledCount = q.cancelQueued('private:race', '会话已归档，排队中的回复不再发送');
 release();
 await pending;
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'canceled', '发送失败不能把已取消的行写回 queued');
 sentRace.length = 0;
 db2.prepare('UPDATE outbox SET next_at = 1').run();
 await q.flush({ force: true });
 assert.equal(sentRace.length, 0, '下一轮 flush 不许补发归档通道');
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'canceled', '取消态保持，不被后续 flush 改写');
 assert.equal(canceledCount, 1, '归档要取消正在发送中的行');
 q.stop(); db2.close();
}
// 24h 卫生清理：canceled 是还没发出去的用户消息文本，绝不能删；既有终态照旧清理。
{
 const db2 = new DatabaseSync(':memory:');
 const now2 = 2_000_000_000_000;
 const q = new Outbox({ db: db2, channel: { connected: true, async send() { return 'id'; } }, windowMs: () => 600_000, now: () => now2 });
 const old = now2 - 25 * 3600_000;
 const ins = db2.prepare("INSERT INTO outbox (channel_id, title, segs, text, attempts, next_at, created_at, status) VALUES (?, '', '[]', ?, 0, 0, ?, ?)");
 ins.run('private:c', 'canceled', old, 'canceled');
 ins.run('private:s', 'sent', old, 'sent');
 ins.run('private:g', 'gave_up', old, 'gave_up');
 await q.flush({ force: true });
 assert.equal(db2.prepare("SELECT COUNT(*) n FROM outbox WHERE status = 'canceled'").get().n, 1, '清理不许删取消行（用户数据）');
 assert.equal(db2.prepare("SELECT COUNT(*) n FROM outbox WHERE status IN ('sent', 'gave_up')").get().n, 0, '既有终态照旧清理');
 q.stop(); db2.close();
}

// 归档取消行不能被 expired 覆盖：同一轮 flush 里前一条的 send 在途时，后一条到期行被归档
// 标成 canceled；到期判定必须保留取消态，也不能对已归档会话再发一条放弃动态。
{
 const db2 = new DatabaseSync(':memory:');
 const now2 = 10_000_000;
 let release; const gate = new Promise((resolve) => { release = resolve; });
 const gaveUp = [];
 const q = new Outbox({ db: db2, channel: { connected: true, async send(cid) { if (cid === 'private:exp-a') await gate; return 'id'; } },
  windowMs: () => 600_000, now: () => now2, onGiveUp: (item, reason) => gaveUp.push([item.channel_id, reason]) });
 q.enqueue({ channelId: 'private:exp-a', segs: seg('a'), text: 'a' });
 q.enqueue({ channelId: 'private:exp-b', segs: seg('old'), text: 'old' });
 db2.prepare('UPDATE outbox SET next_at = 1').run();
 db2.prepare("UPDATE outbox SET created_at = 1 WHERE channel_id = 'private:exp-b'").run();
 const pending = q.flush({ force: true });
 assert.equal(db2.prepare("SELECT status FROM outbox WHERE channel_id = 'private:exp-b'").get().status, 'queued', '前置：到期行还在队列里等判定');
 q.cancelQueued('private:exp-b', '会话已归档，排队中的回复不再发送');
 release(); await pending;
 assert.equal(db2.prepare("SELECT status FROM outbox WHERE channel_id = 'private:exp-b'").get().status, 'canceled', '归档取消后到期不能覆盖成 expired');
 assert.equal(gaveUp.filter(([cid]) => cid === 'private:exp-b').length, 0, '已归档会话不该再发放弃动态');
 q.stop(); db2.close();
}
// 归档取消行不能被 gave_up 覆盖：发送在途时被归档，随后以不可重试错误失败。
{
 const db2 = new DatabaseSync(':memory:');
 let release; const gate = new Promise((resolve) => { release = resolve; });
 const gaveUp = [];
 const q = new Outbox({ db: db2, channel: { connected: true, async send() { await gate; throw new Error('连接已断开'); } },
  windowMs: () => 600_000, now: () => 100_000, onGiveUp: (item, reason) => gaveUp.push([item.channel_id, reason]) });
 q.enqueue({ channelId: 'private:gu', segs: seg('x'), text: 'x' });
 db2.prepare('UPDATE outbox SET next_at = 1').run();
 const pending = q.flush({ force: true });
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'sending', '前置：flush 已进入 send');
 q.cancelQueued('private:gu', '会话已归档，排队中的回复不再发送');
 release(); await pending;
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'canceled', '归档取消后不可重试失败不能覆盖成 gave_up');
 assert.equal(gaveUp.length, 0, '已归档会话不该再发放弃动态');
 q.stop(); db2.close();
}
// 没归档时 expired / gave_up 照旧：状态与放弃动态都不变。
{
 const db2 = new DatabaseSync(':memory:');
 const now2 = 10_000_000;
 const gaveUp = [];
 const q = new Outbox({ db: db2, channel: { connected: true, async send() { throw new Error('连接已断开'); } },
  windowMs: () => 600_000, now: () => now2, onGiveUp: (item, reason) => gaveUp.push([item.channel_id, reason]) });
 q.enqueue({ channelId: 'private:normal', segs: seg('x'), text: 'x' });
 db2.prepare('UPDATE outbox SET next_at = 1').run();
 await q.flush({ force: true });
 assert.equal(db2.prepare('SELECT status FROM outbox').get().status, 'gave_up', '未归档时不可重试失败照旧 gave_up');
 assert.equal(gaveUp.length, 1, '未归档时放弃动态照发');
 q.enqueue({ channelId: 'private:normal-old', segs: seg('y'), text: 'y' });
 db2.prepare('UPDATE outbox SET next_at = 1, created_at = 1 WHERE status = ?').run('queued');
 await q.flush({ force: true });
 assert.equal(db2.prepare("SELECT status FROM outbox WHERE channel_id = 'private:normal-old'").get().status, 'expired', '未归档时到期照旧 expired');
 q.stop(); db2.close();
}

console.log('✓ QQ 重发队列：退避、顺序、重连、崩溃恢复及未知状态保护');
