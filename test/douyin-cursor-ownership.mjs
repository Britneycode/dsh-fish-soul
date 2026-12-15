import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { DouyinChannel } from '../lib/channels/douyin.js';
import { setKv, getKv } from '../lib/db.js';
import { resolveConversationList } from '../lib/channels/douyin-fastpath.js';
import {
  senderOwnershipVerdict, convIdOwnershipVerdict, occupantsOf, readCursorRows, ownershipGate,
  guardCursorWrite, recordCursor, releaseConvId, deleteCursorRow, mergeWindows,
  noteOwnershipBlocked, noteEvidenceMissing,
} from '../lib/channels/douyin-cursor-ownership.js';

const SELF = '900000000000000001';
const PEER = '900000000000000002';
const THIRD = '900000000000000003';
const PRIVATE_CONV = `0:1:${SELF}:${PEER}`;
const KEY = 'douyin.conv.candidate';

function world({ read, driver } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const logs = [];
  const ch = new DouyinChannel({
    db, host: {}, getConfig: () => ({ groups: [] }), log: (_l, m) => logs.push(String(m)),
    driver: driver ?? { read: read ?? (async () => ({ ok: true, convId: PRIVATE_CONV, messages: [] })) },
    onMessage: async () => ({ queued: true }),
  });
  setKv(db, 'douyin.selfUid', SELF);
  ch.pushStats = { stored: 0 };   // 真实通道在启动时建；这里手搓的通道要补上（推送路要用）
  return { db, ch, logs };
}

const dm = (over = {}) => ({
  fromMe: false, seq: '1', text: '在吗', time: 1700000000000, senderId: PEER, convId: PRIVATE_CONV, ...over,
});

const cursorKey = (name) => `douyin.conv.${createHash('sha1').update(String(name)).digest('hex').slice(0, 16)}`;
const inboxCount = (db, name) =>
  db.prepare('SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=?').get(`douyin:${name}`).n;
const gapCount = (db) => db.prepare('SELECT COUNT(*) n FROM douyin_inbox_gap').get().n;

// ────────────────────────────────────────────────────────────────────────────
// ① 消息自证
// ────────────────────────────────────────────────────────────────────────────

test('① 这批消息的发送者全都不属于这个单聊会话：不写游标、不入库、按读失败记账', async () => {
  const { db, ch, logs } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [
    dm({ senderId: THIRD, text: '这不是这个会话的人' }),
  ] }) });
  try {
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true });

    assert.equal(getKv(db, KEY, null), null, '归属对不上时不能写游标');
    assert.equal(inboxCount(db, '某人'), 0, '不能入库');
    assert.equal(ch.readFailCount(KEY), 1, '消息跟会话对不上＝读失败，照旧熔断');
    assert.ok(logs.some((l) => l.includes('归属')), '要留一条能定位问题的日志');
  } finally { db.close(); }
});

test('①降级：这批消息一条 senderId 都没有（页面路）：不拦，照常入库，但留一条日志', async () => {
  const { db, ch, logs } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [
    dm({ senderId: '', text: '页面路的消息' }),
  ] }) });
  try {
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true });

    const cursor = getKv(db, KEY, null);
    assert.ok(cursor, '没有反证时游标要照常写');
    assert.equal(cursor.convId, PRIVATE_CONV);
    assert.equal(cursor.identity, `douyin:${PEER}`);
    assert.equal(inboxCount(db, '某人'), 1, '消息照常入库');
    assert.ok(logs.some((l) => l.includes('没有发送者 ID')), '证据不足要留痕（只留痕，不据此判失败）');
  } finally { db.close(); }
});

test('① 混合（一部分发送者越界）：不整批拒 —— 越界那条由既有纵深闸丢掉，其余照收', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [
    dm({ seq: '1', text: '对方的话' }),
    dm({ seq: '2', text: '第三方的消息', senderId: THIRD }),
  ] }) });
  try {
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true });

    const texts = db.prepare("SELECT payload FROM douyin_inbox WHERE channel_id='douyin:某人' ORDER BY id").all()
      .map((r) => JSON.parse(r.payload).text);
    assert.ok(texts.includes('对方的话'), '一条野消息不该把整个会话堵住');
    assert.equal(texts.includes('第三方的消息'), false, '越界那条照旧被既有纵深闸丢掉');
    assert.equal(ch.readFailCount(KEY), 0, '不整批拒 ⇒ 不按读失败记账');
    assert.ok(getKv(db, KEY, null), '游标照常写');
  } finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ② 归属唯一（fail-closed：拿不到独立证据就当污染处理）
// ────────────────────────────────────────────────────────────────────────────

test('② 同一个 convId 被另一个「还活着」的昵称占用：拦下，不写游标、不入库、单独记账', async () => {
  const { db, ch, logs } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.other', { name: '别人', sig: 's', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, window: [], readAt: 1 });
    await ch.readConversation({
      c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true,
      independentNames: new Set(['某人', '别人']),
    });

    assert.equal(getKv(db, KEY, null), null, '不能写游标');
    assert.equal(inboxCount(db, '某人'), 0, '不能入库');
    assert.equal(ch.readFailCount(KEY), 0, '归属不明不是读失败，不该进熔断计数');
    assert.equal(gapCount(db), 0, '归属不明不是「可能漏收」，不该插缺口提示');
    assert.ok(logs.some((l) => l.includes('归属对不上')), '要留一条「无法确定归属」的日志');
    const other = getKv(db, 'douyin.conv.other', null);
    assert.equal(other.convId, undefined, '可疑的会话 ID 要从游标上摘掉（否则下一轮还钉着它）');
    // ⚠️ 契约变了（复审 2026-12-15）：identity **保留**（uid 级证据），并标 releasedAt。
    assert.equal(other.identity, `douyin:${PEER}`, '身份保留（uid 级证据，不是缓存）');
    assert.ok(Number(other.releasedAt ?? 0) > 0, '要标 releasedAt：它是从可疑会话 ID 推出来的，不能再当抓取提示 / 可信名字绑定');
    assert.equal(other.name, '别人', '别的字段不动（游标是缓存，不是用户数据）');
  } finally { db.close(); }
});

test('② 快路径（没有独立名单）：同一个 convId 被另一个昵称占着 ⇒ 拦下（不再默认当「改名」放行）', async () => {
  // 这就是 P1：快路径的会话名是**从游标反查**的（一个会话 ID 只留一个名字），
  // 拿它当「那个名字还在不在」的证据＝自证 ⇒ 污染永远看不出来。
  const { db, ch, logs } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.other', { name: '别人', sig: 's', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, window: [], readAt: 1 });
    await ch.readConversation({
      c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true,
      independentNames: null,
    });

    assert.equal(getKv(db, KEY, null), null, '拿不到独立证据 ⇒ 按污染处理，不能放行');
    assert.equal(inboxCount(db, '某人'), 0, '不能入库');
    assert.equal(getKv(db, 'douyin.conv.other', null).convId, undefined, '可疑的会话 ID 要摘掉');
    assert.ok(logs.some((l) => l.includes('拿不到独立的会话名单')), '要说清为什么拦');
  } finally { db.close(); }
});

test('② 独立名单里没有占用者的名字 = 对方改了昵称：放行，并迁移游标（不留孤儿行）', async () => {
  // ⚠️ 这份名单只覆盖页面当前渲染出来的会话（dmList 不滚动加载）⇒
  //    一个没渲染出来的老会话也会被判成「改名」⇒ 它的游标行被删掉 ⇒ 下一轮按名字重捕。
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.old', { name: '旧名字', sig: 's', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, window: ['旧窗口'], readAt: 1 });
    await ch.readConversation({
      c: {}, name: '新名字', key: KEY, st: null, sig: 'sig', unread: true,
      independentNames: new Set(['新名字']),
    });

    const cursor = getKv(db, KEY, null);
    assert.ok(cursor, '改名不该被拦');
    assert.equal(cursor.convId, PRIVATE_CONV);
    assert.equal(inboxCount(db, '新名字'), 1, '消息照常入库');
    assert.equal(getKv(db, 'douyin.conv.old', null), null, '旧名字那一行要删掉（不留孤儿行）');
    assert.ok(cursor.window.includes('旧窗口'), '旧行的窗口要并进新游标（别把「读到哪了」弄丢）');
  } finally { db.close(); }
});

test('② 占用者挂在另一个身份下（同一个 convId 属于两个人）：拦，哪怕那个名字已经不在列表里', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.other', { name: '别人', sig: 's', convId: PRIVATE_CONV, identity: `douyin:${THIRD}`, window: [], readAt: 1 });
    await ch.readConversation({
      c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true,
      independentNames: new Set(['某人']),
    });

    assert.equal(getKv(db, KEY, null), null, '身份对不上必须拦');
    assert.equal(inboxCount(db, '某人'), 0, '不能入库');
  } finally { db.close(); }
});

test('② 群游标占着这个单聊 convId：拦', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.other', { name: '某个群', sig: 's', convId: PRIVATE_CONV, identity: `group:${PRIVATE_CONV}`, window: [], readAt: 1 });
    await ch.readConversation({
      c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true,
      independentNames: new Set(['某人', '某个群']),
    });

    assert.equal(getKv(db, KEY, null), null, '群游标占着的单聊 convId 不能被私聊认领');
  } finally { db.close(); }
});

test('② 占用者没有身份（旧格式游标）但名字还活着：拦（证明不了是同一个会话）', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.other', { name: '别人', sig: 's', convId: PRIVATE_CONV, window: [], readAt: 1 });
    await ch.readConversation({
      c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true,
      independentNames: new Set(['某人', '别人']),
    });

    assert.equal(getKv(db, KEY, null), null, '不能写游标');
  } finally { db.close(); }
});

test('回归：正常单聊（没人占着这个 convId）照旧写游标、认身份、入库', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true });

    const cursor = getKv(db, KEY, null);
    assert.ok(cursor, '游标要写');
    assert.equal(cursor.convId, PRIVATE_CONV);
    assert.equal(cursor.identity, `douyin:${PEER}`);
    assert.equal(cursor.name, '某人');
    assert.equal(inboxCount(db, '某人'), 1, '消息要入库');
    assert.equal(ch.readFailCount(KEY), 0, '不该记读失败');
  } finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// 接线：独立名单真的从轮询层传到读会话那一步
// ────────────────────────────────────────────────────────────────────────────

test('接线：轮询路真的把「独立名单」带到了读会话那一步（对方改名 ⇒ 放行 + 迁移旧行）', async () => {
  // 这一组守的是 **接线**：pollInner → todo → readConversation 的参数传递。
  // 撤掉 todo.push 里那处 independentNames 传递 ⇒ 这里必须红（下游拿不到名单 ⇒ 判成污染）。
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const logs = [];
  const ch = new DouyinChannel({
    db,
    host: { running: true, loggedIn: true, exclusive: async (_l, fn) => await fn() },
    getConfig: () => ({ enabled: true }),
    log: (_l, m) => logs.push(String(m)),
    onMessage: async () => ({ queued: true }),
    driver: {
      checkLogin: async () => true,
      // 页面会话列表里只有「新名字」——「旧名字」已经不在了（对方改了昵称）
      list: async () => ({ ok: true, conversations: [{ name: '新名字', unread: 1, time: '', preview: 'x' }], total: 1 }),
      read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }),
    },
  });
  try {
    setKv(db, 'douyin.selfUid', SELF);
    setKv(db, 'douyin.bootstrapped', true);
    setKv(db, 'douyin.conv.old', { name: '旧名字', sig: 's', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, window: ['旧窗口'], readAt: 1 });
    ch.lastCanaryAt = Date.now();

    await ch.pollInner().catch(() => {});

    // 独立名单到了 readConversation ⇒ 旧名字不在名单里 ⇒ 判成「对方改名」⇒ 放行 + 迁移
    assert.equal(getKv(db, 'douyin.conv.old', null), null, '旧名字那一行要被删掉（改名 ⇒ 迁移，不留孤儿行）');
    const cursor = getKv(db, cursorKey('新名字'), null);
    assert.ok(cursor, '新名字的游标要写上（独立名单真的到了下游）');
    assert.equal(cursor.convId, PRIVATE_CONV);
    assert.ok(cursor.window.includes('旧窗口'), '旧行的窗口要并进新游标');
    assert.equal(inboxCount(db, '新名字'), 1, '消息要入库');
    assert.equal(logs.some((l) => l.includes('归属对不上')), false, '不该被拦（独立名单到了就不该拦）');
  } finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// 推送路（也要过归属闸）
// ────────────────────────────────────────────────────────────────────────────

test('推送路：同一个 convId 被另一个昵称占着 ⇒ 这一批不入库、不写游标（宁可漏收不要错绑）', async () => {
  const { db, ch, logs } = world();
  try {
    setKv(db, 'douyin.conv.other', { name: '别人', sig: 's', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, window: [], readAt: 1 });
    const n = ch.storePushMessages({
      name: '某人', convId: PRIVATE_CONV, identity: `douyin:${PEER}`,
      messages: [{ fromMe: false, senderId: PEER, text: '在吗', seq: '1', time: 1700000000000 }],
    });

    assert.equal(n, 0, '不能入库');
    assert.equal(inboxCount(db, '某人'), 0, '不能入库');
    assert.equal(getKv(db, cursorKey('某人'), null), null, '不能写游标');
    assert.equal(getKv(db, 'douyin.conv.other', null).convId, undefined, '可疑的会话 ID 要摘掉');
    assert.ok(logs.some((l) => l.includes('归属对不上')), '要留一条「无法确定归属」的日志');
  } finally { db.close(); }
});

test('推送路：没人占着这个 convId ⇒ 照常入库、写游标', async () => {
  const { db, ch } = world();
  try {
    const n = ch.storePushMessages({
      name: '某人', convId: PRIVATE_CONV, identity: `douyin:${PEER}`,
      messages: [{ fromMe: false, senderId: PEER, text: '在吗', seq: '1', time: 1700000000000 }],
    });

    assert.equal(n, 1, '消息要入库');
    assert.equal(inboxCount(db, '某人'), 1);
    const cursor = getKv(db, cursorKey('某人'), null);
    assert.ok(cursor, '游标要写');
    assert.equal(cursor.convId, PRIVATE_CONV);
  } finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// 独立名单的来源：快路径反查出来的名字**不算**证据
// ────────────────────────────────────────────────────────────────────────────

test('快路径：会话名是从游标反查的 ⇒ 不能当独立名单（independentNames 必须是 null）', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  setKv(db, 'douyin.conv.old', { name: '游标里的名字', convId: 'conv-1', identity: 'douyin:123' });
  const ctx = {
    db,
    douyinCookieText: () => 'cookie',
    driver: { checkLogin: async () => true, list: async () => ({ ok: true, conversations: [], total: 0 }) },
    host: {}, notify: () => {}, log: () => {}, drainInbox: async () => {},
  };
  const readAllConversations = async () => ({
    ok: true,
    conversations: [{ convId: 'conv-1', preview: 'p', messages: [{ fromMe: false, text: 'hi', timeMs: 1 }] }],
  });
  try {
    const list = await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 999999999 });
    assert.equal(list.via, 'http');
    assert.ok(list.conversations.some((c) => c.name === '游标里的名字'), '快路径确实是从游标反查名字');
    assert.equal(list.independentNames, null, '反查来的名字是自证的，不能当独立证据');
  } finally { db.close(); }
});

test('快路径 + 补扫页面列表：独立名单只收页面（驱动）来的名字', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  setKv(db, 'douyin.conv.old', { name: '游标里的名字', convId: 'conv-1', identity: 'douyin:123' });
  const ctx = {
    db,
    douyinCookieText: () => 'cookie',
    driver: {
      checkLogin: async () => true,
      list: async () => ({ ok: true, conversations: [{ name: '页面里的名字', time: '', preview: 'p', unread: false }], total: 1 }),
    },
    host: {}, notify: () => {}, log: () => {}, drainInbox: async () => {},
  };
  const readAllConversations = async () => ({
    ok: true,
    conversations: [{ convId: 'conv-1', preview: 'p', messages: [{ fromMe: false, text: 'hi', timeMs: 1 }] }],
  });
  try {
    const list = await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 0 });
    assert.equal(list.via, 'http+dom');
    assert.ok(list.independentNames instanceof Set, '有独立名单');
    assert.ok(list.independentNames.has('页面里的名字'), '页面来的名字算证据');
    assert.equal(list.independentNames.has('游标里的名字'), false, '游标反查来的名字不算证据');
  } finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// 纯函数
// ────────────────────────────────────────────────────────────────────────────

test('纯函数：发送者判定 / 占用者判定 / 游标行读取 / 一站式闸门', () => {
  assert.equal(senderOwnershipVerdict({ convId: '900000000000000011:900000000000000012:0', messages: [] }).reason, 'not-single-conversation');
  assert.equal(senderOwnershipVerdict({ convId: PRIVATE_CONV, messages: [dm({ senderId: '' })] }).reason, 'no-sender-evidence');
  const bad = senderOwnershipVerdict({ convId: PRIVATE_CONV, messages: [dm({ senderId: THIRD })] });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.offenders, [THIRD]);
  assert.equal(senderOwnershipVerdict({ convId: PRIVATE_CONV, messages: [dm({ convId: '0:1:111:222', senderId: THIRD })] }).ok, true);

  const occ = [{ key: 'k', name: '别人', identity: `douyin:${THIRD}`, convId: PRIVATE_CONV }];
  assert.equal(convIdOwnershipVerdict({ convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '某人', occupants: occ, independentNames: new Set(['某人']) }).ok, false);
  const same = [{ key: 'k', name: '别人', identity: `douyin:${PEER}`, convId: PRIVATE_CONV }];
  assert.equal(convIdOwnershipVerdict({ convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '某人', occupants: same, independentNames: new Set(['某人', '别人']) }).ok, false);
  const renamed = convIdOwnershipVerdict({
    convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '某人', occupants: same,
    independentNames: new Set(['某人']),
  });
  assert.equal(renamed.ok, true);
  assert.deepEqual(renamed.renames, [{ key: 'k', name: '别人' }]);
  // 拿不到独立证据 ⇒ 拦（fail-closed），不能默认放行
  const blind = convIdOwnershipVerdict({ convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '某人', occupants: same });
  assert.equal(blind.ok, false);
  assert.equal(blind.renames.length, 0, '没有独立证据不许走「改名放行」');

  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  setKv(db, 'douyin.conv.a', { name: '别人', convId: PRIVATE_CONV, identity: `douyin:${PEER}` });
  setKv(db, 'douyin.conv.b', { name: '某人', convId: PRIVATE_CONV, identity: `douyin:${PEER}` });
  setKv(db, 'douyin.convId.douyin:x', { convId: PRIVATE_CONV });
  const rows = readCursorRows(db);
  assert.equal(rows.length, 2, '映射行 douyin.convId.* 不算游标行');
  assert.deepEqual(occupantsOf(rows, { convId: PRIVATE_CONV, key: 'douyin.conv.b', name: '某人' }), [
    { key: 'douyin.conv.a', name: '别人', identity: `douyin:${PEER}`, convId: PRIVATE_CONV },
  ]);

  const gate = ownershipGate({
    rows, key: 'douyin.conv.b', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '某人',
    messages: [dm({ senderId: '' })], independentNames: new Set(['某人']),
  });
  assert.equal(gate.ok, true);
  assert.equal(gate.reason, 'no-sender-evidence');
  assert.equal(gate.renames.length, 1);
  db.close();
});

test('带副作用版：被拦时只处理自己那摊（不动别人的行）；放行时给出「要迁的旧行」+ 合并后的窗口', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  setKv(db, 'douyin.conv.old', { name: '旧名字', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, window: ['w1'] });
  const logs = [];
  const ctx = { db, log: (_l, m) => logs.push(String(m)) };

  const bad = guardCursorWrite(ctx, {
    key: 'douyin.conv.new', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '新名字',
    messages: [dm({ senderId: THIRD })], independentNames: new Set(['新名字']),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.kind, undefined, 'kind 只在闸门内部用');
  assert.equal(getKv(db, 'douyin.conv.new', null), null, '不通过时不能写游标');
  assert.equal(getKv(db, 'douyin.conv.old', null).name, '旧名字', '不通过时不许动别人的行');

  // 上一次被拦时已经把可疑的会话 ID 从所有游标上摘掉了 ⇒ 这里要重新摆一个占用者
  setKv(db, 'douyin.conv.old', { name: '旧名字', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, window: ['w1'] });
  const good = guardCursorWrite(ctx, {
    key: 'douyin.conv.new', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '新名字',
    messages: [dm({ senderId: '' })], independentNames: new Set(['新名字']),
    window: ['new1'], keep: 3,
  });
  assert.equal(good.ok, true);
  assert.equal(good.renames.length, 1, '改名要给上游一个「要迁的旧行」');
  assert.deepEqual(good.renames[0].window, ['w1'], '旧行的窗口要带出来（迁移时并进新游标）');
  assert.deepEqual(good.window, ['w1', 'new1'], '窗口合并：旧的在前、新的在后');
  db.close();
});

test('写游标 + 删改名旧行：旧行在新游标写成功之后才删', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  setKv(db, 'douyin.conv.old', { name: '旧名字' });
  const calls = [];
  const ctx = { db, inbox: { record: (...a) => calls.push(a) } };
  recordCursor(ctx, { key: 'douyin.conv.new', cursor: { name: '新名字' }, messages: [{ x: 1 }], renames: [{ key: 'douyin.conv.old' }] });
  assert.equal(calls.length, 1, '游标要先写');
  assert.equal(getKv(db, 'douyin.conv.old', null), null, '旧行随后删掉（不留孤儿行）');
  db.close();
});

test('隔离：把可疑的会话 ID 从所有游标上摘掉（身份保留，其余字段不动，不动熔断计数）', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  setKv(db, 'douyin.conv.a', { name: '别人', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, window: ['w'], readAt: 5 });
  setKv(db, 'douyin.conv.b', { name: '某人', convId: '0:1:1:2', identity: 'douyin:9', window: [], readAt: 5 });
  setKv(db, 'douyin.fails.douyin.conv.a', 2);
  const touched = releaseConvId({ db }, { convId: PRIVATE_CONV });

  assert.equal(touched.length, 1, '只摘占着这个会话 ID 的行');
  const a = getKv(db, 'douyin.conv.a', null);
  assert.equal(a.convId, undefined, '会话 ID 要摘掉');
  // ⚠️ 契约变了（复审 2026-12-15）：identity **保留** —— 它是 uid 级证据（「这个会话是谁」），
  //    一起摘掉的话这一行就退化成「第一次接触」，下一轮会整段跳过归属复核。
  assert.equal(a.identity, `douyin:${PEER}`, '身份保留（uid 级证据，不是缓存）');
  assert.ok(Number(a.releasedAt ?? 0) > 0, '要标 releasedAt：它是从可疑会话 ID 推出来的，不能再当抓取提示 / 可信名字绑定');
  assert.equal(a.name, '别人', '别的字段不动');
  assert.deepEqual(a.window, ['w'], '窗口不动（游标是缓存，不是用户数据）');
  assert.equal(getKv(db, 'douyin.fails.douyin.conv.a', null), 2, '熔断计数不动（归属不明不是读失败）');
  assert.equal(getKv(db, 'douyin.conv.b', null).convId, '0:1:1:2', '别的会话不受影响');
  db.close();
});

test('小工具：删游标行 / 合并窗口', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  setKv(db, 'douyin.conv.old', { name: '旧名字' });
  deleteCursorRow(db, 'douyin.conv.old');
  assert.equal(getKv(db, 'douyin.conv.old', null), null);
  deleteCursorRow(db, ''); // 空 key 不能炸
  // 旧的在前、新的在后；只留最近 keep 条
  assert.deepEqual(mergeWindows(['new1', 'new2'], [['old1', 'old2']], 3), ['old2', 'new1', 'new2']);
  assert.deepEqual(mergeWindows(['new1'], [['old1']], 0), ['old1', 'new1']);
  db.close();
});

test('证据不足的告警：同一会话只喊一次（不刷屏）', () => {
  const logs = [];
  const ctx = { log: (_l, m) => logs.push(String(m)) };
  noteEvidenceMissing(ctx, 'douyin.conv.x', '某人');
  noteEvidenceMissing(ctx, 'douyin.conv.x', '某人');
  assert.equal(logs.length, 1, '10 分钟内不重复告警');
  assert.ok(logs[0].includes('没有发送者 ID'));

  logs.length = 0;
  noteOwnershipBlocked(ctx, 'douyin.conv.x', '某人', '理由');
  noteOwnershipBlocked(ctx, 'douyin.conv.x', '某人', '理由');
  assert.equal(logs.length, 1, '归属不明的告警也不刷屏');
  assert.ok(logs[0].includes('归属对不上'));
});
