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
const { rememberUnanswered, unansweredKeyOf, realDayOf } = await import('../lib/soul-memory.js');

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
  realDay: DAY,
  ...over,
});
const rows = (where = 'douyin:未云') => db.prepare('SELECT * FROM memory WHERE channel_id = ?').all(where);
const total = () => db.prepare('SELECT COUNT(*) c FROM memory').get().c;
const msg = (over = {}) => ({ channel: 'douyin', channelId: 'douyin:未云', chatType: 'private', text: '在吗', ...over });

test('① 同一条源消息重放 10 次，只落一行', () => {
  const m = msg({ messageId: 'aaaa111122223333-2026-12-13-0' });
  for (let i = 0; i < 10; i++) call(m);
  assert.equal(rows().length, 1, '同一 messageId 重放 10 次应只有 1 行');
  assert.equal(rows()[0].source_message_id, 'douyin:aaaa111122223333-2026-12-13-0', '应记住源消息 id');
});

test('② 对方改昵称（channel_id 变了）后，同一条消息仍不重复落行', () => {
  const m = msg({ messageId: 'bbbb111122223333-2026-12-13-0' });
  call(m);
  const renamed = msg({ messageId: 'bbbb111122223333-2026-12-13-0', channelId: 'douyin:新昵称' });
  call(renamed);
  assert.equal(total(), 2, '改名后不该多出第三行（第一行是 ① 那条测试留下的）');
  assert.equal(rows('douyin:新昵称').length, 0, '改名后的会话里不该多出一行');
  assert.equal(rows('douyin:未云').filter((r) => r.content.includes('在吗')).length, 2, '原会话里两条同正文但不同 id 的消息各一行');
});

test('② 之二：正文相同但 messageId 不同 = 两条消息，各记一行（新契约）', () => {
  const before = total();
  call(msg({ messageId: 'ffff111122223333-2026-12-13-0', text: '同一句话' }));
  call(msg({ messageId: '9999ffff22223333-2026-12-13-0', text: '同一句话' }));
  assert.equal(total(), before + 2, '两条不同的消息，正文相同也要记两行（否则新消息的 id 记不下来，将来重放又会多一行）');
  assert.equal(rows().filter((r) => r.content.includes('同一句话')).length, 2);
});

test('③ 窗口无关（兜底路径）：那条很早、被后来的 60 行挤出「最近 50 条」窗口，重放仍不新增', () => {
  const before = total();
  // 先记一条很早的（updated_at 最小）
  call(msg({ text: '窗口测试' }), { now: 1_000 });
  // 再灌 60 行更新的噪音 ⇒ 把上面那条挤出「最近 50 条」窗口
  const add = db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, source_session, created_at, updated_at, status)
    VALUES ('feiyu', 'user:master', 'douyin-private', 'douyin:未云', 'event', ?, '', 1, 0, '', ?, ?, 'active')`);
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
    VALUES ('feiyu', 'user:master', 'douyin-private', 'douyin:未云', 'event', ?, '', 1, 0, '', ?, ?, 'active')`);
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
  // 抖音：键里**不能**有 channelId（对方改名 channel_id 就变，带了就等于幂等失效）
  assert.equal(unansweredKeyOf({ channel: 'douyin', channelId: 'douyin:甲', messageId: 'x1' }, DAY), 'douyin:x1');
  assert.equal(unansweredKeyOf({ channel: 'douyin', channelId: 'douyin:乙', messageId: 'x1' }, DAY), 'douyin:x1');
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

test('⑦ QQ 跨天同号消息不会被漏记', () => {
  const before = total();
  const m = { channel: 'qq', channelId: 'private:3630958828', chatType: 'private', text: '昨天的一句', messageId: '-830492549' };
  call(m, { where: 'QQ私聊', realDay: '2026-12-13' });
  call(m, { where: 'QQ私聊', realDay: '2026-12-14' });
  assert.equal(total(), before + 2, '跨天的同号消息应各记一行（消息号会跨天复用）');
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

after(() => { db.close(); });
