import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DouyinChannel } from '../lib/channels/douyin.js';
import { setKv, getKv } from '../lib/db.js';
import {
  senderOwnershipVerdict, convIdOwnershipVerdict, occupantsOf, readCursorRows, ownershipGate,
  enforceCursorOwnership, noteEvidenceMissing,
} from '../lib/channels/douyin-cursor-ownership.js';

const SELF = '900000000000000001';
const PEER = '900000000000000002';
const THIRD = '900000000000000003';
const PRIVATE_CONV = `0:1:${SELF}:${PEER}`;
const KEY = 'douyin.conv.candidate';

function world({ read } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const logs = [];
  const ch = new DouyinChannel({
    db, host: {}, getConfig: () => ({ groups: [] }), log: (_l, m) => logs.push(String(m)),
    driver: { read: read ?? (async () => ({ ok: true, convId: PRIVATE_CONV, messages: [] })) },
    onMessage: async () => ({ queued: true }),
  });
  setKv(db, 'douyin.selfUid', SELF);
  return { db, ch, logs };
}

const dm = (over = {}) => ({
  fromMe: false, seq: '1', text: '在吗', time: 1700000000000, senderId: PEER, convId: PRIVATE_CONV, ...over,
});

const inboxCount = (db, name) =>
  db.prepare('SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=?').get(`douyin:${name}`).n;

test('① 这批消息的发送者全都不属于这个单聊会话：不写游标、不入库、按读失败记账', async () => {
  const { db, ch, logs } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [
    dm({ senderId: THIRD, text: '这不是这个会话的人' }),
  ] }) });
  try {
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true, liveNames: new Set(['某人']) });

    assert.equal(getKv(db, KEY, null), null, '归属对不上时不能写游标');
    assert.equal(inboxCount(db, '某人'), 0, '不能入库');
    assert.equal(ch.readFailCount(KEY), 1, '按读失败记账');
    assert.ok(logs.some((l) => l.includes('归属')), '要留一条能定位问题的日志');
  } finally { db.close(); }
});

test('①降级：这批消息一条 senderId 都没有（页面路）：不拦，照常入库，但留一条日志', async () => {
  const { db, ch, logs } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [
    dm({ senderId: '', text: '页面路的消息' }),
  ] }) });
  try {
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true, liveNames: new Set(['某人']) });

    const cursor = getKv(db, KEY, null);
    assert.ok(cursor, '没有反证时游标要照常写');
    assert.equal(cursor.convId, PRIVATE_CONV);
    assert.equal(cursor.identity, `douyin:${PEER}`);
    assert.equal(inboxCount(db, '某人'), 1, '消息照常入库');
    assert.ok(logs.some((l) => l.includes('没有发送者 ID')), '证据不足要留痕（只留痕，不据此判失败）');
  } finally { db.close(); }
});

test('② 同一个 convId 被另一个「还活着」的昵称占用：拦下，不写游标、不入库、不覆盖对方', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.other', { name: '别人', sig: 's', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, window: [], readAt: 1 });
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true, liveNames: new Set(['某人', '别人']) });

    assert.equal(getKv(db, KEY, null), null, '不能写游标');
    assert.equal(inboxCount(db, '某人'), 0, '不能入库');
    assert.equal(ch.readFailCount(KEY), 1, '按读失败记账');
    assert.equal(getKv(db, 'douyin.conv.other', null).convId, PRIVATE_CONV, '占用者的游标不能被覆盖');
  } finally { db.close(); }
});

test('② 同一个 convId 被另一个「已经不在列表里」的昵称占用 = 对方改名：放行，并把旧行的名字更新成新名字', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.other', { name: '旧名字', sig: 's', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, window: [], readAt: 1 });
    await ch.readConversation({ c: {}, name: '新名字', key: KEY, st: null, sig: 'sig', unread: true, liveNames: new Set(['新名字']) });

    const cursor = getKv(db, KEY, null);
    assert.ok(cursor, '改名不该被拦');
    assert.equal(cursor.convId, PRIVATE_CONV);
    assert.equal(inboxCount(db, '新名字'), 1, '消息照常入库');
    assert.equal(getKv(db, 'douyin.conv.other', null).name, '新名字', '旧行的名字要更新（免得「身份→昵称」还指着旧名）');
  } finally { db.close(); }
});

test('② 占用者挂在另一个身份下（同一个 convId 属于两个人）：拦，哪怕那个名字已经不在列表里', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.other', { name: '别人', sig: 's', convId: PRIVATE_CONV, identity: `douyin:${THIRD}`, window: [], readAt: 1 });
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true, liveNames: new Set(['某人']) });

    assert.equal(getKv(db, KEY, null), null, '身份对不上必须拦');
    assert.equal(inboxCount(db, '某人'), 0, '不能入库');
    assert.equal(ch.readFailCount(KEY), 1);
  } finally { db.close(); }
});

test('② 群游标占着这个单聊 convId：拦', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.other', { name: '某个群', sig: 's', convId: PRIVATE_CONV, identity: `group:${PRIVATE_CONV}`, window: [], readAt: 1 });
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true, liveNames: new Set(['某人']) });

    assert.equal(getKv(db, KEY, null), null, '群游标占着的单聊 convId 不能被私聊认领');
    assert.equal(ch.readFailCount(KEY), 1);
  } finally { db.close(); }
});

test('② 占用者没有身份（旧格式游标）但名字还活着：拦（证明不了是同一个会话）', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    setKv(db, 'douyin.conv.other', { name: '别人', sig: 's', convId: PRIVATE_CONV, window: [], readAt: 1 });
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true, liveNames: new Set(['某人', '别人']) });

    assert.equal(getKv(db, KEY, null), null, '不能写游标');
    assert.equal(ch.readFailCount(KEY), 1);
  } finally { db.close(); }
});

test('回归：正常单聊（没人占着这个 convId）照旧写游标、认身份、入库', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }) });
  try {
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true, liveNames: new Set(['某人']) });

    const cursor = getKv(db, KEY, null);
    assert.ok(cursor, '游标要写');
    assert.equal(cursor.convId, PRIVATE_CONV);
    assert.equal(cursor.identity, `douyin:${PEER}`);
    assert.equal(cursor.name, '某人');
    assert.equal(inboxCount(db, '某人'), 1, '消息要入库');
    assert.equal(ch.readFailCount(KEY), 0, '不该记读失败');
  } finally { db.close(); }
});

test('纯函数：发送者判定 / 占用者判定 / 游标行读取 / 一站式闸门', () => {
  assert.equal(senderOwnershipVerdict({ convId: '900000000000000011:900000000000000012:0', messages: [] }).reason, 'not-single-conversation');
  assert.equal(senderOwnershipVerdict({ convId: PRIVATE_CONV, messages: [dm({ senderId: '' })] }).reason, 'no-sender-evidence');
  const bad = senderOwnershipVerdict({ convId: PRIVATE_CONV, messages: [dm({ senderId: THIRD })] });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.offenders, [THIRD]);
  assert.equal(senderOwnershipVerdict({ convId: PRIVATE_CONV, messages: [dm({ convId: '0:1:111:222', senderId: THIRD })] }).ok, true);

  const occ = [{ key: 'k', name: '别人', identity: `douyin:${THIRD}`, convId: PRIVATE_CONV }];
  assert.equal(convIdOwnershipVerdict({ convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '某人', occupants: occ, liveNames: new Set(['某人']) }).ok, false);
  const same = [{ key: 'k', name: '别人', identity: `douyin:${PEER}`, convId: PRIVATE_CONV }];
  assert.equal(convIdOwnershipVerdict({ convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '某人', occupants: same, liveNames: new Set(['某人', '别人']) }).ok, false);
  const renamed = convIdOwnershipVerdict({ convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '某人', occupants: same, liveNames: new Set(['某人']) });
  assert.equal(renamed.ok, true);
  assert.deepEqual(renamed.renames, [{ key: 'k', name: '别人' }]);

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
    messages: [dm({ senderId: '' })], liveNames: new Set(['某人']),
  });
  assert.equal(gate.ok, true);
  assert.equal(gate.reason, 'no-sender-evidence');
  assert.equal(gate.renames.length, 1);
  db.close();
});

test('接线用的带副作用版：不通过只给原因（不动任何行）；通过时把「改名」的旧行更新成新名字', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  setKv(db, 'douyin.conv.old', { name: '旧名字', convId: PRIVATE_CONV, identity: `douyin:${PEER}` });
  const logs = [];
  const ctx = { db, log: (_l, m) => logs.push(String(m)) };

  const bad = enforceCursorOwnership(ctx, {
    key: 'douyin.conv.new', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '新名字',
    messages: [dm({ senderId: THIRD })], liveNames: new Set(['新名字']),
  });
  assert.equal(bad.ok, false);
  assert.equal(getKv(db, 'douyin.conv.new', null), null, '不通过时不能写游标');
  assert.equal(getKv(db, 'douyin.conv.old', null).name, '旧名字', '不通过时不许动别人的行');

  const good = enforceCursorOwnership(ctx, {
    key: 'douyin.conv.new', convId: PRIVATE_CONV, identity: `douyin:${PEER}`, name: '新名字',
    messages: [dm({ senderId: '' })], liveNames: new Set(['新名字']),
  });
  assert.equal(good.ok, true);
  assert.equal(getKv(db, 'douyin.conv.old', null).name, '新名字', '对方改名时旧行的名字要更新');
  db.close();
});

test('证据不足的告警：同一会话只喊一次（不刷屏）', () => {
  const logs = [];
  const ctx = { log: (_l, m) => logs.push(String(m)) };
  noteEvidenceMissing(ctx, 'douyin.conv.x', '某人');
  noteEvidenceMissing(ctx, 'douyin.conv.x', '某人');
  assert.equal(logs.length, 1, '10 分钟内不重复告警');
  assert.ok(logs[0].includes('没有发送者 ID'));
});

test('① 混合（一部分发送者越界）：不整批拒 —— 越界那条由既有纵深闸丢掉，其余照收', async () => {
  const { db, ch } = world({ read: async () => ({ ok: true, convId: PRIVATE_CONV, messages: [
    dm({ seq: '1', text: '对方的话' }),
    dm({ seq: '2', text: '第三方的消息', senderId: THIRD }),
  ] }) });
  try {
    await ch.readConversation({ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true, liveNames: new Set(['某人']) });

    const texts = db.prepare("SELECT payload FROM douyin_inbox WHERE channel_id='douyin:某人' ORDER BY id").all()
      .map((r) => JSON.parse(r.payload).text);
    assert.ok(texts.includes('对方的话'), '一条野消息不该把整个会话堵住');
    assert.equal(texts.includes('第三方的消息'), false, '越界那条照旧被既有纵深闸丢掉');
    assert.equal(ch.readFailCount(KEY), 0, '不整批拒 ⇒ 不按读失败记账');
    assert.ok(getKv(db, KEY, null), '游标照常写');
  } finally { db.close(); }
});
