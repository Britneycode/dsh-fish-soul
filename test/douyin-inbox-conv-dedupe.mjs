/**
 * 抖音收件箱的**会话维度去重**（主人在 0.19.56 那轮报障的直接修法）。
 *
 * 主人的原话（判据，一字不改）：
 * > 同一 messageId 只入库一次（**去重键别带 `channel_id`**）；一个 messageId 对多个
 * > `channel_id` 时**只留和 convId 一致的那行**，其余 **warn**。
 *
 * 旧形状：唯一约束是 `UNIQUE(channel_id, message_id)`，而 `channel_id` 是**昵称**
 * （`douyin:<昵称>`）⇒ 同一条消息落到两个昵称下就是两行，主人看到「一条消息回了两遍」。
 *
 * 🔴 为什么不能直接改成 `UNIQUE(message_id)`：抖音的 messageId 是 `s<seq>`，
 * seq 是**会话内序号**（真机：会话 A 的 seq 1~44，会话 B 的 seq 312~331）
 * ⇒ 两个会话的同号 seq 会互相吞消息。键必须是**会话维度**：`(conv_id, message_id)`。
 *
 * 打的是真 DouyinInbox + 真 SQLite（内存库），走**真实写入入口** `record()`，
 * 不在测试里复制一份判重逻辑（复制一份等于没测）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DouyinInbox } from '../lib/douyin-inbox.js';

const CH_A = 'douyin:甲会话';
const CH_B = 'douyin:乙会话';
const CONV_A = '0:1:111111:222222';
const CONV_B = '0:1:111111:333333';
const KEY_A = 'douyin.conv.test-a';
const KEY_B = 'douyin.conv.test-b';

const cursor = (name) => ({ name, window: [], readAt: Date.now() });

/** 内存库缺 kv 表（record 里 setKv 写游标要用）——补建。 */
const mkInbox = () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	return { db, inbox: new DouyinInbox(db) };
};

/** 造一条待入库消息（normalizeDouyinMessage 之后、record 之前的形状）。 */
function msg({ text, timeMs, messageId, convId = CONV_A, channelId = CH_A }) {
	return {
		channel: 'douyin', chatType: 'private', channelId, targetId: '测试',
		userId: 'douyin:111111', nickname: '测试', peerName: '测试', convId,
		senderId: '111111', subType: '', messageId, mentioned: true, replyId: null,
		text, images: [], links: [], timeMs,
	};
}

const total = (db) => Number(db.prepare('SELECT COUNT(*) n FROM douyin_inbox').get().n);

/** 抓一段时间里的 console.warn。 */
function catchWarns(fn) {
	const warns = [];
	const orig = console.warn;
	console.warn = (...args) => { warns.push(args.map(String).join(' ')); };
	try { fn(); } finally { console.warn = orig; }
	return warns;
}

test('R2+R3：同一 messageId + 同一会话 + 两个昵称 ⇒ 只落 1 行 + 恰好 1 条 warn（保留先到的那行）', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now();
	// 两遍的**正文故意不同** ⇒ 内容判重解释不了「为什么只剩一行」，
	// 唯一可能的解释就是「会话维度的去重键」在起作用。
	const warns = catchWarns(() => {
		inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '甲这边看到的第一句', timeMs: t, messageId: 's99999', channelId: CH_A })]);
		inbox.record(KEY_B, cursor('乙会话'), [msg({ text: '乙这边看到的第一句', timeMs: t, messageId: 's99999', channelId: CH_B })]);
	});
	assert.equal(total(db), 1, '同一条消息（同一会话 + 同一消息号）只能落一行');
	const row = db.prepare('SELECT channel_id, message_id, conv_id FROM douyin_inbox').get();
	assert.equal(row.channel_id, CH_A, '保留先到的那一行（不改它的 channel_id）');
	assert.equal(row.message_id, 's99999');
	assert.equal(row.conv_id, CONV_A, '行上要记着会话标识');
	const w = warns.filter((x) => x.includes('另一个昵称'));
	assert.equal(w.length, 1, `必须恰好一条跨昵称告警，实际：${JSON.stringify(warns)}`);
	assert.ok(w[0].includes(CONV_A), '告警要说清是哪个会话：' + w[0]);
});

test('R2：同一 messageId + **不同**会话 ⇒ 两行都落（seq 是会话内序号，不能互相吞）', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now();
	inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '甲会话里的话', timeMs: t, messageId: 's1', channelId: CH_A, convId: CONV_A })]);
	inbox.record(KEY_B, cursor('乙会话'), [msg({ text: '乙会话里的话', timeMs: t, messageId: 's1', channelId: CH_B, convId: CONV_B })]);
	assert.equal(total(db), 2, '两个会话的同号 seq 是两条不同的消息，都得收');
});

test('拿不到会话标识的行（conv_id 为空）⇒ 不同昵称下也不互相塌缩', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now();
	inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '甲的话', timeMs: t, messageId: 's2', channelId: CH_A, convId: '' })]);
	inbox.record(KEY_B, cursor('乙会话'), [msg({ text: '乙的话', timeMs: t, messageId: 's2', channelId: CH_B, convId: '' })]);
	assert.equal(total(db), 2, 'conv_id 为空时不能塌缩（塌缩 = 真消息被吞）');
});

test('正常路径不受影响：同一会话同一条消息重放 ⇒ 还是 1 行（既有契约）', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now();
	inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '在吗', timeMs: t, messageId: 's3', channelId: CH_A })]);
	inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '在吗', timeMs: t, messageId: 's3', channelId: CH_A })]);
	assert.equal(total(db), 1, '同会话同消息号重放只留一行');
	assert.equal(Number(db.prepare("SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=? AND message_id=?").get(CH_A, 's3').n), 1);
});

test('内容判重仍按昵称隔离：换昵称后同一句话两边都收（故意的取舍）', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now();
	// 对方改了昵称，同一句话又来一次（消息号不同 ⇒ 是两条不同的消息）。
	// ⚠️ 内容判重**故意仍按昵称隔离**（2026-12-15 定）：会话标识在这一版代码里会被污染
	//    （审计实证：15 个昵称共用一个 convId）⇒ 按会话划范围 ⇒ 那 15 个会话互相吞消息
	//    （真消息被吞 = 失联，仓库最不能接受的那种坏）。
	//    主人的要求由**消息号级**去重满足（见上面第 1 组），与这一层的范围无关。
	inbox.record(KEY_A, cursor('旧名'), [msg({ text: '在干嘛', timeMs: t, messageId: 's4-1', channelId: CH_A })]);
	inbox.record(KEY_B, cursor('新名'), [msg({ text: '在干嘛', timeMs: t + 5000, messageId: 's4-2', channelId: CH_B })]);
	assert.equal(total(db), 2, '内容判重按昵称隔离 ⇒ 换昵称后同一句话两边都收（不跨会话吞消息）');
});

test('老库迁移：同会话同消息号的老重复行 ⇒ 保留一行、其余标 dismissed、正文一字未改、幂等', () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	// 老库形状：**没有** conv_id 列
	db.exec(`CREATE TABLE douyin_inbox (
   id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
   payload TEXT NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',
   created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(channel_id, message_id)
  )`);
	const p1 = JSON.stringify({ channel: 'douyin', channelId: CH_A, convId: CONV_A, text: '老库里的一条消息', messageId: 'dup-1', timeMs: Date.now() });
	const p2 = JSON.stringify({ channel: 'douyin', channelId: CH_B, convId: CONV_A, text: '老库里的一条消息', messageId: 'dup-1', timeMs: Date.now() });
	const now = Date.now();
	db.prepare('INSERT INTO douyin_inbox(channel_id,message_id,payload,status,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(CH_A, 'dup-1', p1, 'pending', now, now);
	db.prepare('INSERT INTO douyin_inbox(channel_id,message_id,payload,status,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(CH_B, 'dup-1', p2, 'pending', now, now);

	const warns = catchWarns(() => { new DouyinInbox(db); });
	const rows = db.prepare('SELECT id, channel_id, message_id, conv_id, status, payload FROM douyin_inbox ORDER BY id').all();
	assert.equal(rows.length, 2, '不 DELETE：两行都还在（仓库惯例：只标 dismissed）');
	assert.equal(rows.filter((r) => r.status === 'dismissed').length, 1, '多出来的那一行被标 dismissed');
	assert.equal(rows.filter((r) => r.status !== 'dismissed').length, 1, '只留一行有效');
	assert.equal(rows[0].status, 'pending', '留先到的那一行');
	assert.equal(rows[0].channel_id, CH_A, '留的那一行还是原来的昵称');
	assert.equal(rows[0].payload, p1, '正文（payload）一个字都不能动');
	assert.equal(rows[1].payload, p2, '正文（payload）一个字都不能动');
	assert.equal(rows[0].conv_id, CONV_A, 'conv_id 要从 payload 回填');
	assert.equal(rows[1].conv_id, CONV_A, 'conv_id 要从 payload 回填');
	const idx = db.prepare("PRAGMA index_list('douyin_inbox')").all().map((i) => i.name);
	assert.ok(idx.includes('douyin_inbox_conv_msg'), `部分唯一索引要建起来，实际：${JSON.stringify(idx)}`);
	assert.ok(warns.some((w) => w.includes('重复行')), '迁移要留一条诊断日志：' + JSON.stringify(warns));

	// 幂等：连开三次，结果一模一样（不重复标记、不重复建索引、updated_at 不动）
	const snap = () => db.prepare('SELECT id, status, updated_at, payload FROM douyin_inbox ORDER BY id').all();
	const before = snap();
	new DouyinInbox(db);
	new DouyinInbox(db);
	const after = snap();
	assert.deepEqual(after, before, '迁移必须幂等：连开三次结果一致');
});
