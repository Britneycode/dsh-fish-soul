// 「当时没回」记忆的幂等：同一条源消息只落一行。
//
// 真机症状（2026-12-14 只读取证）：同一句「【表情】」在 memory 里落了 18 行，
// 「[嗨]」15 行、「[晚上好]」14 行（跨 11-04 → 11-28）。
// 真因在 lib/soul-memory.js rememberUnanswered 修好之前的判重方式：
//   「同一会话最近 50 条 + 正文语义近似」——窗口一滚过去就查不到，
//   而且命中后 UPDATE updated_at 把老行顶到最新 ⇒ 主动把别的行挤出窗口 ⇒ 自我加剧。
//
// 这里钉住的是**行数**（唯一能区分新旧实现的量），不是"有没有调过某个函数"。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { after } from 'node:test';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('fish-unanswered-idem-');
const { openDatabase } = await import('../lib/db.js');
const { rememberUnanswered, unansweredKeyOf, unansweredDayOf, realDayOf, DUP_SCAN_LIMIT } = await import('../lib/soul-memory.js');
const { messageIdFor, normalizeDouyinMessage } = await import('../lib/channels/douyin-pure.js');

const db = openDatabase();
const worker = { enqueueRealtime() {} };
const person = { display_name: '阿甲' };
const DAY = '2026-12-14';

const call = (msg, over = {}) => rememberUnanswered(db, worker, {
  person,
  msg,
  where: '抖音私信里',
  ownerId: 'user:master',
  now: 1_700_000_000_000,
  realNowMs: 1_700_000_000_000,
  ...over,
});
const rows = (where = 'douyin:甲') => db.prepare('SELECT * FROM memory WHERE channel_id = ?').all(where);
const total = () => db.prepare('SELECT COUNT(*) c FROM memory').get().c;
const msg = (over = {}) => ({ channel: 'douyin', channelId: 'douyin:甲', chatType: 'private', convId: '0:1:900:100001', text: '在吗', userId: 'douyin:100001', ...over });

test('① 同一条源消息重放 10 次，只落一行', () => {
  const m = msg({ messageId: 'aaaa111122223333-2026-12-13-0' });
  for (let i = 0; i < 10; i++) call(m);
  assert.equal(rows().length, 1, '同一 messageId 重放 10 次应只有 1 行');
  assert.equal(rows()[0].source_message_id, 'douyin:100001:p:0:1:900:100001:aaaa111122223333-2026-12-13-0', '应记住带数字 uid、会话类型与会话标识的源消息键');
});

test('② 对方改昵称（channel_id 变了）后，同一条消息仍不重复落行', () => {
  const m = msg({ messageId: 'bbbb111122223333-2026-12-13-0', text: '改名测试句' });
  call(m);
  const renamed = msg({ messageId: 'bbbb111122223333-2026-12-13-0', text: '改名测试句', channelId: 'douyin:新昵称' });
  call(renamed);
  assert.equal(total(), 2, '同一条消息改名后仍只留一行');
  assert.equal(rows('douyin:新昵称').length, 0, '改名后的会话不该再落一行');
  assert.equal(rows('douyin:甲').filter((r) => r.content.includes('在吗')).length, 1, '原会话里测试 ① 的那条仍在');
});

test('② 之二：正文相同但不同源消息 id 仍会被同会话正文兜底收成一行', () => {
  const before = total();
  call(msg({ messageId: 'ffff111122223333-2026-12-13-0', text: '同一句话' }));
  call(msg({ messageId: '9999ffff22223333-2026-12-13-0', text: '同一句话' }));
  assert.equal(total(), before + 1, 'occ 递增会让 id 不同，但同会话同正文只留一行');
  assert.equal(rows().filter((r) => r.content.includes('同一句话')).length, 1);
});


test('③ 窗口无关（兜底路径）：那条很早、被后来的 60 行挤出「最近 50 条」窗口，重放仍不新增', () => {
  const before = total();
  // 先记一条很早的（updated_at 最小）
  call(msg({ text: '窗口测试' }), { now: 1_000 });
  // 再灌 60 行更新的噪音 ⇒ 把上面那条挤出「最近 50 条」窗口
  const add = db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, source_session, created_at, updated_at, status)
    VALUES ('feiyu', 'user:master', 'douyin-private', 'douyin:甲', 'event', ?, '', 1, 0, '', ?, ?, 'active')`);
  for (let i = 0; i < 60; i++) add.run(`噪音记忆 ${i}`, 2_000 + i, 2_000 + i);
  // 没有 messageId ⇒ 走正文判重这条兜底路。旧的实现只取「最近 50 条」，
  // 那条被挤出去就查不到 ⇒ 又写一行。这条断言专治那个窗口。
  call(msg({ text: '窗口测试' }), { now: 3_000 });
  assert.equal(total(), before + 61, '只应新增 60 行噪音 + 1 行新消息');
  assert.equal(rows().filter((r) => r.content.includes('窗口测试')).length, 1, '窗口测试那条只能有一行');
});

test('③ 之二：有 messageId 时，那条被挤出旧窗口后重放仍不新增（幂等优先于正文判重）', () => {
  const before = total();
  const m = msg({ messageId: 'cccc111122223333-2026-12-13-0', text: '窗口测试二' });
  call(m, { now: 1_000 });
  const add = db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, source_session, created_at, updated_at, status)
    VALUES ('feiyu', 'user:master', 'douyin-private', 'douyin:甲', 'event', ?, '', 1, 0, '', ?, ?, 'active')`);
  for (let i = 0; i < 60; i++) add.run(`噪音记忆乙 ${i}`, 2_000 + i, 2_000 + i);
  call(m, { now: 3_000 });
  assert.equal(total(), before + 61, '只应新增 60 行噪音 + 1 行新消息');
  assert.equal(rows().filter((r) => r.content.includes('窗口测试二')).length, 1, '窗口测试二那条只能有一行');
});

test('④ 不同消息（不同 messageId、不同正文）照常各记一行', () => {
  const before = total();
  call(msg({ messageId: 'dddd111122223333-2026-12-13-0', text: '第一句' }));
  call(msg({ messageId: 'eeee111122223333-2026-12-13-0', text: '第二句' }));
  assert.equal(total(), before + 2, '两条不同的消息应记两行');
});

test('⑤ 拿不到 messageId 时退回正文判重（兜底路径不回归）', () => {
  const before = total();
  const m = msg({ text: '没有消息号的一句' });
  call(m);
  call(m);
  call(m);
  assert.equal(total(), before + 1, '无 messageId 时同正文只应记一行');
  assert.equal(rows().filter((r) => r.content.includes('没有消息号的一句')).length, 1);
});

test('⑥ 幂等键按通道分形状', () => {
  // 抖音：uid（指纹不含发送者）+ 会话类型 + 会话标识（指纹也不含会话）三段都要
  const dy = (over = {}) => ({ channel: 'douyin', chatType: 'private', channelId: 'douyin:甲', userId: 'douyin:100001', convId: '0:1:900:100001', messageId: 'x1', ...over });
  assert.equal(unansweredKeyOf(dy(), DAY), 'douyin:100001:p:0:1:900:100001:x1');
  // 改名（channel_id 变）不改会话标识 ⇒ 键不变
  assert.equal(unansweredKeyOf(dy({ channelId: 'douyin:新昵称' }), DAY), 'douyin:100001:p:0:1:900:100001:x1');
  // 不同的人（uid 不同）⇒ 键不同
  assert.notEqual(unansweredKeyOf(dy({ userId: 'douyin:200002' }), DAY), unansweredKeyOf(dy(), DAY));
  // 同一个人不同会话（群 vs 私聊）⇒ 键不同
  assert.notEqual(unansweredKeyOf(dy({ convId: '0:1:900:100001' }), DAY), unansweredKeyOf(dy({ convId: 'group-777' }), DAY));
  // **会话类型**也要进键：同一个人、同一 convId、群 vs 私聊 ⇒ 键必须不同
  assert.notEqual(unansweredKeyOf(dy({ chatType: 'group' }), DAY), unansweredKeyOf(dy({ chatType: 'private' }), DAY));
  // convId 拿不到才回退 channelId（昵称形态）
  assert.equal(unansweredKeyOf(dy({ convId: '' }), DAY), 'douyin:100001:p:douyin:甲:x1');
  // uid 拿不到数字 ⇒ 没有键（不猜身份）
  assert.equal(unansweredKeyOf(dy({ userId: '昵称' }), DAY), '');
  // 会话类型认不出 ⇒ 也不生成键（宁可走兜底，也不要拿可能跨会话撞车的键去短路）
  assert.equal(unansweredKeyOf(dy({ chatType: '' }), DAY), '');
  assert.equal(unansweredKeyOf(dy({ chatType: undefined }), DAY), '');
  // QQ：消息号跨天复用 ⇒ 键里必须带真实日期，否则第二天同号消息会被当成已记过而漏记
  assert.equal(unansweredKeyOf({ channel: 'qq', channelId: 'private:1', messageId: '-100' }, '2026-12-14'), 'qq:private:1:-100:2026-12-14');
  assert.notEqual(
    unansweredKeyOf({ channel: 'qq', channelId: 'private:1', messageId: '-100' }, '2026-12-15'),
    unansweredKeyOf({ channel: 'qq', channelId: 'private:1', messageId: '-100' }, '2026-12-14'),
  );
  // B站：messageId 是会话内序号 ⇒ 必须带 channelId
  assert.equal(unansweredKeyOf({ channel: 'bili', channelId: 'bili:u1', messageId: '77' }, DAY), 'bili:bili:u1:77');
  assert.notEqual(
    unansweredKeyOf({ channel: 'bili', channelId: 'bili:u1', messageId: '77' }, DAY),
    unansweredKeyOf({ channel: 'bili', channelId: 'bili:u2', messageId: '77' }, DAY),
  );
  // 没有消息号 ⇒ 没有键（退回正文判重）
  assert.equal(unansweredKeyOf({ channel: 'douyin', channelId: 'douyin:甲' }, DAY), '');
  assert.equal(unansweredKeyOf({ channel: 'douyin', channelId: 'douyin:甲', messageId: '  ' }, DAY), '');
});


test('⑩ 真实 messageIdFor 对两人同句算同一指纹，但记忆按键各留一行', () => {
  const first = { text: '两个人说同一句', fromMe: false };
  const second = { text: '两个人说同一句', fromMe: false };
  const aId = messageIdFor(first, { occ: 0, fallbackTime: 0 }).messageId;
  const bId = messageIdFor(second, { occ: 0, fallbackTime: 0 }).messageId;
  assert.equal(aId, bId, '复核真实指纹：内容相同即相同 id');
  const before = total();
  const a = msg({ messageId: aId, text: '两个人说同一句', channelId: 'douyin:甲', userId: 'douyin:100001' });
  const b = msg({ messageId: bId, text: '两个人说同一句', channelId: 'douyin:乙', userId: 'douyin:200002' });
  call(a, { person: { display_name: '甲' }, ownerId: 'user:a' });
  call(b, { person: { display_name: '乙' }, ownerId: 'user:b' });
  assert.equal(total(), before + 2, '相同指纹不能被跨人吞掉');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM memory WHERE owner_id = 'user:a' AND channel_id = 'douyin:甲'").get().c, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM memory WHERE owner_id = 'user:b' AND channel_id = 'douyin:乙'").get().c, 1);
  assert.notEqual(unansweredKeyOf(a, DAY), unansweredKeyOf(b, DAY), '同一消息 id 仍须由 uid 区分人');
});

test('⑪ 真实 messageIdFor 的同帧 occ 递增，最终只留一行', () => {
  const before = total();
  const raw = { text: '同帧重复出现', fromMe: false };
  for (let occ = 0; occ < 6; occ++) {
    const id = messageIdFor(raw, { occ, fallbackTime: 0 }).messageId;
    call(msg({ messageId: id, text: raw.text }));
  }
  assert.equal(total(), before + 1, '六个不同 id 的同帧正文只留一行');
  assert.equal(rows().filter((r) => r.content.includes('同帧重复出现')).length, 1);
});

test('⑫ QQ 日期取源消息发送时刻，而不是处理时刻', () => {
  const yesterday = Date.UTC(2026, 11, 13, 15, 30);
  const tomorrow = Date.UTC(2026, 11, 14, 15, 30);
  assert.equal(unansweredDayOf({ timeMs: yesterday }, tomorrow), '2026-12-13');
  assert.equal(unansweredDayOf({}, tomorrow), '2026-12-14', '缺时间戳才退回处理时刻');
  // 行为级：日期由 rememberUnanswered **自己**从源消息时刻算 ——
  // 调用方只给处理时刻当兜底 ⇒ 这里传「处理时刻是 12-14」，落库的键仍应是 12-13。
  const before = total();
  const same = { channel: 'qq', channelId: 'private:10000', chatType: 'private', text: '同一条隔天重放', messageId: '-100', timeMs: yesterday };
  // 处理时刻给 12-14（比源消息晚一天）—— 落库的键必须是**源消息那天**
  call(same, { where: 'QQ私聊', realNowMs: tomorrow });
  call(same, { where: 'QQ私聊', realNowMs: tomorrow });
  assert.equal(total(), before + 1, '同一条消息隔天重放只留一行');
  const key = db.prepare("SELECT source_message_id FROM memory WHERE content LIKE ?").get('%同一条隔天重放%').source_message_id;
  assert.equal(key, 'qq:private:10000:-100:2026-12-13', '键里的日期必须是源消息的发送日，不是处理日');
  const nextDay = { ...same, text: '第二天同号的新消息', timeMs: tomorrow };
  call(nextDay, { where: 'QQ私聊', realNowMs: tomorrow });
  assert.equal(total(), before + 2, '第二天同号但正文不同的消息不被吞');

});

test('⑬ 抖音缺数字 uid 时不写全局键，正文兜底仍工作，空 id 存 NULL', () => {
  const before = total();
  const a = msg({ messageId: 'missing-uid', channelId: 'douyin:丙', userId: 'douyin:昵称', text: '缺 uid 的兜底' });
  call(a, { ownerId: 'user:c' });
  assert.equal(unansweredKeyOf(a, DAY), '');
  const first = db.prepare("SELECT source_message_id FROM memory WHERE channel_id = 'douyin:丙'").get();
  assert.equal(first.source_message_id, null, '拿不到数字 uid 时写 NULL，不写空串');
  const noId = msg({ channelId: 'douyin:丁', userId: '', text: '缺 id 的兜底' });
  call(noId, { ownerId: 'user:d' });
  call(noId, { ownerId: 'user:d' });
  assert.equal(total(), before + 2);
  assert.equal(db.prepare("SELECT source_message_id FROM memory WHERE channel_id = 'douyin:丁'").get().source_message_id, null);
});

test('⑭ 同一个人、同一 convId、群与私聊说同一句话 ⇒ 落 2 行（键要有会话类型维度）', () => {
  const before = total();
  // 🔴 用**真 normalizeDouyinMessage** 造生产形状消息（复审教训：手搓 msg 对象没有
  //    chatType 差异，靠 channel_id 区分 ⇒ 撤掉会话维度时兜底仍能分开 ⇒ 假绿）。
  //    这里造的是最坏形态：群的游标挂着**单聊形状的 convId**（真机见过，convId 被污染），
  //    接口路 messageId 都是 s1（群与私聊各自从 1 数）⇒ 两条只差 chatType。
  const raw = { text: '群私同句', fromMe: false };
  const groupMsg = normalizeDouyinMessage(
    { ...raw, senderId: '100001', senderName: '群里的他' },
    { name: '测试群', timeMs: 1_700_000_000_000, messageId: 's1', group: true, convId: '0:1:900:100001' },
  );
  const dmMsg = normalizeDouyinMessage(
    { ...raw },
    { name: '甲', timeMs: 1_700_000_000_000, messageId: 's1', identity: 'douyin:100001', convId: '0:1:900:100001' },
  );
  assert.ok(groupMsg && dmMsg, '两条生产形状消息都要造得出来');
  assert.equal(groupMsg.chatType, 'group');
  assert.equal(dmMsg.chatType, 'private');
  assert.equal(groupMsg.messageId, dmMsg.messageId, '复核：群与私聊的第一条 messageId 相同');
  assert.equal(groupMsg.convId, dmMsg.convId, '复核：污染形态下 convId 也相同');
  assert.equal(groupMsg.userId, dmMsg.userId, '复核：同一个人');
  call(groupMsg, { where: '抖音群「测试群」里', ownerId: 'user:a' });
  call(dmMsg, { where: '抖音私信里', ownerId: 'user:a' });
  assert.equal(total(), before + 2, '群与私聊各记一行（键缺会话类型维度就会吞掉第二条）');
});

test('⑯ unansweredDayOf 缺 nowMs 不抛（export 出去的函数不能一调用就炸）', () => {
  assert.doesNotThrow(() => unansweredDayOf({}, undefined));
  assert.doesNotThrow(() => unansweredDayOf({}, NaN));
  assert.equal(unansweredDayOf({ timeMs: Date.UTC(2026, 11, 13, 15, 30) }, undefined), '2026-12-13', '有源消息时刻时不受影响');
});

test('⑮ 两个不同的人共用同一个 uid ⇒ 各留一行（键查询必须按 owner 限定）', () => {
  const before = total();
  const shared = 'douyin:100001';
  const a = {
    channel: 'douyin', chatType: 'private', channelId: 'douyin:甲', convId: '0:1:900:100001',
    userId: shared, messageId: 'shared-id-1', text: '共用 uid 的同句',
  };
  const b = {
    channel: 'douyin', chatType: 'private', channelId: 'douyin:乙', convId: '0:1:900:100001',
    userId: shared, messageId: 'shared-id-1', text: '共用 uid 的同句',
  };
  call(a, { ownerId: 'user:a', person: { display_name: '甲' } });
  call(b, { ownerId: 'user:b', person: { display_name: '乙' } });
  assert.equal(total(), before + 2, '两个 owner 各留一行（只按 source_message_id 查会塌成一行）');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM memory WHERE owner_id = 'user:a' AND content LIKE '%共用 uid 的同句%'").get().c, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM memory WHERE owner_id = 'user:b' AND content LIKE '%共用 uid 的同句%'").get().c, 1);
});

test('⑧ 接线：记忆插入只发生在 rememberUnanswered 里（委托关系在）', () => {
  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('memorizeUnanswered(person, m) {'));
  const end = body.indexOf('\n\t\t\t}');
  const fn = body.slice(0, end);
  assert.match(fn, /rememberUnanswered\(/, 'lib/index.js 的 memorizeUnanswered 应委托给 rememberUnanswered');
  assert.doesNotMatch(fn, /INSERT INTO memory/, '插入 SQL 不该再内联在 lib/index.js 里');
  assert.doesNotMatch(src.slice(src.indexOf('memorizeUnanswered(person, m) {')), /sameMeaning\(/, '语义近似判重应已移出委托体');
});

test('⑨ realDayOf 用真实日历日（UTC+8）', () => {
  assert.equal(realDayOf(Date.UTC(2026, 11, 13, 16, 30)), '2026-12-14', 'UTC 16:30 应是 UTC+8 的次日 0:30');
  assert.equal(realDayOf(Date.UTC(2026, 11, 13, 15, 30)), '2026-12-13');
});

// 造同 owner 同 channel 的噪音行（占判重窗口的名额）。
const addNoise = (ownerId, channelId, n) => {
  const add = db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, source_session, created_at, updated_at, status)
    VALUES ('feiyu', ?, 'douyin-private', ?, 'event', ?, '', 1, 0, '', ?, ?, 'active')`);
  for (let i = 0; i < n; i++) add.run(ownerId, channelId, '占位噪音行 ' + i, 2_000 + i, 2_000 + i);
};

test('⑰ 正文兜底扫描有明确上界：窗口内的旧行仍参与判重，超上界的更早行不再参与', () => {
  // 上界以内的旧行 ⇒ 仍参与判重 ⇒ 重放不新增（这是「窗口无关」那条契约的延续）
  const chA = 'douyin:上界内';
  const ownerA = 'user:bound-a';
  const mA = msg({ text: '上界内的重复句', channelId: chA });
  const beforeA = total();
  call(mA, { ownerId: ownerA });
  assert.equal(total(), beforeA + 1, '首次应记一行');
  // 再灌到「正好上限」行 ⇒ 目标行仍在窗口内（最新 DUP_SCAN_LIMIT 行里）
  addNoise(ownerA, chA, DUP_SCAN_LIMIT - 1);
  const beforeA2 = total();
  call(mA, { ownerId: ownerA });
  assert.equal(total(), beforeA2, '窗口内的旧行仍参与判重 ⇒ 重放不新增');

  // 超出上界的更早行 ⇒ 按注释写明的行为：**不再参与判重** ⇒ 极端情况下会重复记一行
  const chB = 'douyin:上界外';
  const ownerB = 'user:bound-b';
  const mB = msg({ text: '上界外的重复句', channelId: chB });
  const beforeB = total();
  call(mB, { ownerId: ownerB });
  assert.equal(total(), beforeB + 1, '首次应记一行');
  // 再灌满上限行 ⇒ 目标行被挤出「最新 DUP_SCAN_LIMIT 行」窗口
  addNoise(ownerB, chB, DUP_SCAN_LIMIT);
  const beforeB2 = total();
  call(mB, { ownerId: ownerB });
  assert.equal(total(), beforeB2 + 1, '超上界的更早行不再参与判重 ⇒ 会多记一行（注释里写明的行为）');
});

test('⑱ 迁移把没被用上的 source_message_id 索引撤掉了（pragma 断言，不是 grep）', () => {
  const names = db.prepare("PRAGMA index_list('memory')").all().map((r) => String(r.name));
  assert.ok(!names.includes('idx_memory_source_msg'), 'idx_memory_source_msg 不该存在；实际索引：' + names.join(' | '));
});

after(() => { db.close(); });
