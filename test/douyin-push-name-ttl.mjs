import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { tmpHome } from './_tmp.mjs';
import { pushNameHints, rememberPushName, PUSH_NAME_HINT_TTL_MS } from '../lib/channels/douyin-push-names.js';
import { matchConversationByPreviewDetailed } from '../lib/channels/douyin-pure.js';

// 🔴 推送路的昵称绑定必须「可撤销」（PR B）。
//
// 推送路认昵称只有一个办法：拿消息正文去会话列表的预览里找**唯一命中**的那一行 ——
// 撞名（两个人的预览撞了）就会认错。以前认到的名字被**永久**写进 `douyin.name.<identity>`：
//   ① 错绑变永久；
//   ② 更要命的是它会经由游标固化成「一个会话 ID 被好几个昵称共用」
//      ⇒ 同一条消息按不同 channel_id 各入一行（用户报的「一条消息落多行」）。
//
// 守四条判据：
//   - 预览反绑来的昵称**不落库**，只进内存（带 TTL）
//   - 撞名（预览不唯一）时**不绑定**（宁可漏收，也不永久错绑）
//   - 进程重挂后映射消失（内存态）；TTL 到期后也不再命中
//   - 名字不可信时**不写游标的 convId**（钉住会话 ID 正是固化那一步）；可信名字照旧写

process.env.DSH_HOME = tmpHome('douyin-push-name-ttl-');
const { openDatabase, getKv, setKv } = await import('../lib/db.js');
const { DouyinChannel } = await import('../lib/channels/douyin.js');
const { DouyinInbox } = await import('../lib/douyin-inbox.js');

const db = openDatabase();
new DouyinInbox(db).status();

const SELF = '900001';
const STRANGER = '2060933357111416';
const OTHER = '2060933357111417';
const conv = (peer) => `0:1:${SELF}:${peer}`;
const STRANGER_CONV = conv(STRANGER);
const IDENTITY = `douyin:${STRANGER}`;
const keyOf = (name) => `douyin.conv.${createHash('sha1').update(String(name)).digest('hex').slice(0, 16)}`;

function reset() {
  db.exec("DELETE FROM kv WHERE key LIKE 'douyin.%'");
  db.exec('DELETE FROM douyin_inbox');
  db.exec('DELETE FROM douyin_inbox_gap');
  db.exec('DELETE FROM douyin_inbox_read_intent');
  setKv(db, 'douyin.selfUid', SELF);
  setKv(db, 'douyin.bootstrapped', true);
}
const inboxRows = () => db.prepare('SELECT payload FROM douyin_inbox ORDER BY id').all().map((r) => JSON.parse(r.payload));

function varint(n) {
  let v = BigInt(n); const b = [];
  while (v >= 128n) { b.push(Number(v & 127n) | 128); v >>= 7n; }
  b.push(Number(v));
  return Buffer.from(b);
}
const field = (id, n) => Buffer.concat([varint(id * 8), varint(n)]);
const bytesField = (id, buf) => Buffer.concat([varint(id * 8 + 2), varint(buf.length), buf]);

function messageBytes(convId, text, { time = Date.now(), seq = 1, senderId = STRANGER } = {}) {
  return Buffer.concat([
    bytesField(1, Buffer.from(convId)),
    field(2, 1),
    field(6, 7),
    field(7, senderId),
    bytesField(8, Buffer.from(JSON.stringify({ text }))),
    field(10, time),
    field(17, seq),
  ]);
}

function frameEvent(convId, texts, opts = {}) {
  const list = texts.map((t, i) => messageBytes(convId, t, { ...opts, seq: (opts.seq ?? 1) + i }));
  const inner = bytesField(6, bytesField(301, Buffer.concat(list)));
  return {
    method: 'Network.webSocketFrameReceived',
    params: { requestId: 'sock', response: { payloadData: Buffer.concat([Buffer.from([0x42]), varint(inner.length), inner]).toString('base64') } },
  };
}

/** 造一个真 DouyinChannel：只有浏览器 / 驱动是假的。eval 次数用来盯「有没有再读 DOM」。 */
function makeChannel({ rows = [], conversations = [], read = null, logs = [] } = {}) {
  const browser = { events: [], rows, eval: async () => { browser.evalCount++; return browser.rows; }, evalCount: 0 };
  const ch = new DouyinChannel({
    db,
    host: { running: true, loggedIn: true, exclusive: async (_l, fn) => await fn(), browser },
    getConfig: () => ({ enabled: true }),
    log: (level, msg) => logs.push({ level, msg }),
    onMessage: async () => ({ done: true }),
    driver: {
      checkLogin: async () => true,
      list: async () => ({ ok: true, conversations }),
      read: async (name, opts) => (read === null ? { ok: true, convId: STRANGER_CONV, messages: [] } : read(name, opts)),
    },
    pollRangeMs: [1000, 2000],
  });
  ch.lastCanaryAt = Date.now();
  ch.logs = logs;
  ch.browser = browser;
  return ch;
}

test('预览反绑的昵称：只进内存（不落库），下一帧不用再读 DOM', async () => {
  reset();
  const ch = makeChannel({ rows: [{ name: '陌生人', preview: '在吗' }] });
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();

  assert.equal(inboxRows().length, 0, '预览反绑的名字不可信 ⇒ 不能直接入库（否则同一条消息落两行）');
  assert.equal(ch.pushStats.parked, 1, '不可信 ⇒ 先攒着，等轮询路确认昵称');
  assert.equal(getKv(db, `douyin.name.${IDENTITY}`, null), null,
    '预览反绑的昵称不能写进库（写进去就是永久错绑）');
  assert.equal(ch.pushNameHints().get(IDENTITY), '陌生人', '认到的昵称记在内存里');
  assert.equal(ch.pushNames().get(IDENTITY), undefined, '它**不是**可信来源（可信来源只认轮询游标）');

  const evals = ch.browser.evalCount;
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'], { seq: 2 })];
  await ch.consumePushFrames();
  assert.equal(ch.browser.evalCount, evals, '已经学到的昵称不该再读 DOM');
});

test('撞名（预览不唯一）：不绑定，宁可漏收也不永久错绑', async () => {
  reset();
  const ch = makeChannel({ rows: [{ name: '甲', preview: '在吗' }, { name: '乙', preview: '在吗' }] });
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();

  assert.equal(ch.pushNameHints().get(IDENTITY), undefined, '预览撞名时不能认（认了就是错绑）');
  assert.equal(getKv(db, `douyin.name.${IDENTITY}`, null), null, '更不能落库');
  assert.equal(inboxRows().length, 0, '认不出昵称就先攒着，不硬塞给某个人');
  assert.equal(ch.parkedPush.size, 1, '攒着（等轮询路读到会话再补收）');
});

test('重挂（进程重启）：内存里的映射消失 ⇒ 要重新学', async () => {
  reset();
  const ch = makeChannel({ rows: [{ name: '陌生人', preview: '在吗' }] });
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();
  assert.equal(ch.pushNameHints().get(IDENTITY), '陌生人');

  // 同一个库，重新起一个通道实例（= 进程重启）
  const ch2 = makeChannel({ rows: [{ name: '陌生人', preview: '在吗' }] });
  assert.equal(ch2.pushNameHints().get(IDENTITY), undefined, '重启后内存映射必须消失（可撤销）');
  assert.equal(getKv(db, `douyin.name.${IDENTITY}`, null), null, '库里也不能有（否则就不是可撤销的）');

  const evals = ch2.browser.evalCount;
  ch2.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'], { seq: 5 })];
  await ch2.consumePushFrames();
  assert.equal(ch2.browser.evalCount, evals + 1, '重启后要重新读 DOM 学一次');
  assert.equal(ch2.pushNameHints().get(IDENTITY), '陌生人');
});

test('TTL 到期：映射不再命中（下一轮重新学）', async () => {
  reset();
  const ch = makeChannel({ rows: [{ name: '陌生人', preview: '在吗' }] });
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();
  assert.equal(ch.pushNameHints().get(IDENTITY), '陌生人');

  // 假装过了 31 分钟（TTL 是 30 分钟）
  for (const h of ch.pushHintMap.values()) h.at -= 31 * 60_000;
  assert.equal(ch.pushNameHints().get(IDENTITY), undefined, '过期了就不再命中');
  assert.equal(ch.pushHintMap.size, 0, '过期的要顺手清掉（别让内存无限涨）');

  const evals = ch.browser.evalCount;
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'], { seq: 7 })];
  await ch.consumePushFrames();
  assert.equal(ch.browser.evalCount, evals + 1, '过期后要重新学一次（而不是一直用旧绑定）');
  assert.equal(ch.pushNameHints().get(IDENTITY), '陌生人');
});

test('名字不可信（预览反绑）：**不入库**，只攒着等轮询路确认（不钉住会话 ID，也不落多行）', async () => {
  reset();
  const ch = makeChannel({ rows: [{ name: '陌生人', preview: '在吗' }] });
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();

  // 🔴 契约变更（MAJOR-3）：不可信的名字**不再入库**。
  //    channel_id 按昵称拼 ⇒ 用撞名的预览反绑名入库，同一条消息会按两个
  //    昵称各入一行（唯一约束是 (channel_id, message_id)，两个 channel_id 不冲突）。
  assert.equal(inboxRows().length, 0, '不可信名字入库 ⇒ 同一条消息按两个昵称落两行（用户报的症状）');
  assert.equal(ch.pushStats.parked, 1, '不可信 ⇒ 攒着等轮询路确认昵称');
  const cursor = getKv(db, keyOf('陌生人'), null);
  assert.equal(cursor, null, '连游标行都不该写（没有可信昵称，就没有可信游标）');
});

test('名字可信（轮询游标里确认过）：照旧写游标的 convId，不受影响', async () => {
  reset();
  const ch = makeChannel({ rows: [] });
  // 轮询路已经读过这个会话：游标里有 name + identity + convId
  setKv(db, keyOf('陌生人'), {
    name: '陌生人', sig: 'x', convId: STRANGER_CONV, identity: IDENTITY, window: [], readAt: 0,
  });
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();

  assert.equal(inboxRows().length, 1, '消息要收到');
  const cursor = getKv(db, keyOf('陌生人'), null);
  assert.equal(cursor.convId, STRANGER_CONV, '可信名字照旧把会话 ID 写进游标');
  assert.equal(cursor.identity, IDENTITY);
});

test('攒着的帧：预览反绑的名字**不能**用来补收；轮询路确认过的名字才行', async () => {
  reset();
  const ch = makeChannel({ rows: [] });          // 第一轮：DOM 里没有 ⇒ 只能攒着
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();
  assert.equal(ch.parkedPush.size, 1, '先攒着');
  assert.equal(inboxRows().length, 0);

  // 第二轮：DOM 里有了 ⇒ 学到昵称（只进内存）⇒ 但名字不可信 ⇒ 仍然不能补收
  ch.host.browser.rows = [{ name: '陌生人', preview: '在吗呀' }];
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗呀'], { seq: 2 })];
  await ch.consumePushFrames();

  assert.equal(inboxRows().length, 0, '预览反绑名不可信 ⇒ 不能用它补收（会落两行）');
  assert.equal(ch.parkedPush.size, 1, '还攒着（等轮询路确认昵称）');

  // 轮询路读到这个会话 ⇒ 游标里有确认过的昵称（可信来源）
  setKv(db, keyOf('陌生人'), {
    name: '陌生人', sig: 'x', convId: STRANGER_CONV, identity: IDENTITY, window: [], readAt: 0,
  });
  ch.host.browser.events = [];
  await ch.consumePushFrames();

  assert.equal(inboxRows().length, 2, '可信名字 ⇒ 补收（新帧 + 攒着的旧帧）');
  assert.equal(ch.parkedPush.size, 0, '补完要从待补队列里删掉');
  const cursor = getKv(db, keyOf('陌生人'), null);
  assert.equal(cursor.convId, STRANGER_CONV, '可信名字照旧把会话 ID 写进游标');
});

test('纯函数：记忆与 TTL 由模块自己管（记进去 ⇒ 命中；过期 ⇒ 不命中并清掉）', () => {
  const ctx = { db: null, pushHintMap: new Map() };
  rememberPushName(ctx, 'douyin:1', '某人');
  assert.equal(pushNameHints(ctx).get('douyin:1'), '某人', '记进去就能命中');
  rememberPushName(ctx, '', '空身份');          // 身份为空 ⇒ 不记
  rememberPushName(ctx, 'douyin:2', '');        // 名字为空 ⇒ 不记
  assert.equal(pushNameHints(ctx).size, 1, '空的身份 / 空的名字不记');

  ctx.pushHintMap.get('douyin:1').at -= (PUSH_NAME_HINT_TTL_MS + 1000);
  assert.equal(pushNameHints(ctx).get('douyin:1'), undefined, '过期就不命中');
  assert.equal(ctx.pushHintMap.size, 0, '过期的要顺手清掉（内存不能无限涨）');
});

test('MAJOR-2：存量 `douyin.name.*` 归不可信 —— 不进可信结果，也不据此钉会话 ID', async () => {
  reset();
  // 存量：老版本把预览反绑来的名字**永久**写进了 douyin.name.<identity>。
  setKv(db, `douyin.name.${IDENTITY}`, '预览反绑的旧名字');

  const ch = makeChannel({ rows: [] });
  assert.equal(ch.pushNames().get(IDENTITY), undefined,
    '存量 douyin.name.* 不许出现在可信结果里（可信来源只有轮询游标）');
  assert.equal(ch.pushNameHints().get(IDENTITY), '预览反绑的旧名字',
    '它仍然被认出来（只是来源不可信）—— 不可信 ≠ 不认');

  // 推送帧来一条：只有存量名字（不可信）⇒ 不能入库、不能钉 convId
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();
  assert.equal(inboxRows().length, 0, '不可信名字入库 ⇒ 同一条消息会按两个昵称落两行');
  assert.equal(ch.pushStats.parked, 1, '不可信 ⇒ 攒着等轮询路确认');
  assert.equal(getKv(db, keyOf('预览反绑的旧名字'), null), null,
    '不能因为存量名字就写出游标（那正是固化那一步）');
});

test('MAJOR-3：同一条消息不会因为两个昵称落两行（预览名入库 ⇒ 轮询路真名再入库一次）', async () => {
  reset();
  const ch = makeChannel({ rows: [{ name: '预览名', preview: '在吗' }] });
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();
  assert.equal(inboxRows().length, 0, '第一轮只有预览名 ⇒ 不入库');

  // 轮询路读到这个会话（真名）⇒ 补收
  setKv(db, keyOf('真名'), {
    name: '真名', sig: 'x', convId: STRANGER_CONV, identity: IDENTITY, window: [], readAt: 0,
  });
  ch.host.browser.events = [];
  await ch.consumePushFrames();

  const rows = inboxRows();
  assert.equal(rows.length, 1, '同一条消息只落一行（channel_id 必须唯一）');
  assert.equal(rows[0].channelId, 'douyin:真名', '落在可信名字上');
  assert.equal(rows[0].userId, IDENTITY, '认人靠会话身份，不靠昵称');
});

test('park 时要留痕：warn 里写清「无法确定归属」和原因（撞名）', async () => {
  reset();
  const logs = [];
  const ch = makeChannel({ rows: [{ name: '甲', preview: '在吗' }, { name: '乙', preview: '在吗' }], logs });
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();

  const warn = logs.filter((l) => l.level === 'warn').map((l) => l.msg).join('\n');
  assert.ok(/无法确定归属/.test(warn), `park 必须留痕（写明无法确定归属），实际：${warn}`);
  assert.ok(/撞名/.test(warn), `撞名要写明原因，实际：${warn}`);
});

test('park 时要留痕：零命中（DOM 认不出来）也要写明原因', async () => {
  reset();
  const logs = [];
  const ch = makeChannel({ rows: [{ name: '别的会话', preview: '晚安' }], logs });
  ch.host.browser.events = [frameEvent(STRANGER_CONV, ['在吗'])];
  await ch.consumePushFrames();

  const warn = logs.filter((l) => l.level === 'warn').map((l) => l.msg).join('\n');
  assert.ok(/无法确定归属/.test(warn), `park 必须留痕，实际：${warn}`);
  assert.ok(/零命中/.test(warn), `零命中要写明原因，实际：${warn}`);
});

test('预览反查的 reason：撞名 / 零命中 / 命中 要分得清（park 的 warn 靠它写原因）', () => {
  const hit = matchConversationByPreviewDetailed([{ name: '陌生人', preview: '在吗' }], ['在吗']);
  assert.equal(hit.name, '陌生人');
  assert.equal(hit.reason, 'matched', '唯一命中');

  const ambiguous = matchConversationByPreviewDetailed(
    [{ name: '甲', preview: '在吗' }, { name: '乙', preview: '在吗' }], ['在吗']);
  assert.equal(ambiguous.name, '', '撞名 ⇒ 不认（宁可漏收也不认错人）');
  assert.equal(ambiguous.reason, 'ambiguous', '撞名要能说清是撞名，不是零命中');

  const noHit = matchConversationByPreviewDetailed([{ name: '别人', preview: '晚安' }], ['在吗']);
  assert.equal(noHit.name, '');
  assert.equal(noHit.reason, 'noHit', '一行都没命中 ⇒ 零命中');

  assert.equal(matchConversationByPreviewDetailed([], ['在吗']).reason, 'noRows', '会话列表是空的');
  assert.equal(matchConversationByPreviewDetailed([{ name: '甲', preview: 'x' }], []).reason, 'noText', '没有可匹配的正文');
});
