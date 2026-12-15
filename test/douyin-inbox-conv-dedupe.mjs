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
 * 🔴 2026-12-15 独立复审（BLOCKER）：**只按 (会话, 消息号) 去重会静默吞掉真消息**。
 *    这一版的会话标识**会被污染**（同一个 convId 被好几个会话共用）⇒
 *    「同会话 + 同消息号」可能是**两个会话里的两条不同消息** ⇒ 丢掉后一条 = 主人永远
 *    收不到那一条 = 失联（仓库最不能接受的那种坏，见 lib/channels/douyin-pure.js：
 *    「重复只是烦，漏回是失联」）。
 *    ⇒ **正文也进键**：正文相同 ⇒ 同一条消息的副本 ⇒ 合并（保留先到的那行）+ 告警；
 *      正文不同 ⇒ 两条不同的消息 ⇒ **两行都留** + 「疑似撞车」告警。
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
const mkInbox = (diag = null) => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	return { db, inbox: new DouyinInbox(db, diag) };
};

/** 造一条待入库消息（normalizeDouyinMessage 之后、record 之前的形状）。 */
function msg({ text, timeMs, messageId, convId = CONV_A, channelId = CH_A, images = [] }) {
	return {
		channel: 'douyin', chatType: 'private', channelId, targetId: '测试',
		userId: 'douyin:111111', nickname: '测试', peerName: '测试', convId,
		senderId: '111111', subType: '', messageId, mentioned: true, replyId: null,
		text, images, links: [], timeMs,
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

/** 收集运行日志（缺口提示走这里）。 */
function mkDiag() {
	const logs = [];
	return { logs, add: (key, detail, level) => { logs.push({ key, detail, level }); } };
}

test('同会话 + 同消息号 + 两个昵称 + **正文相同** ⇒ 只落 1 行 + 恰好 1 条告警（保留先到的那行）', () => {
	const diag = mkDiag();
	const { db, inbox } = mkInbox(diag);
	const t = Date.now();
	// 两遍的**正文完全相同** ⇒ 这才是「同一条消息的两个副本」（昵称换了一个）。
	// ⚠️ 正文**不同**的情况是另一组用例：那是两条不同的消息，一条都不能丢。
	const warns = catchWarns(() => {
		inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '同一条消息', timeMs: t, messageId: 's99999', channelId: CH_A })]);
		inbox.record(KEY_B, cursor('乙会话'), [msg({ text: '同一条消息', timeMs: t, messageId: 's99999', channelId: CH_B })]);
	});
	assert.equal(total(db), 1, '同一条消息（同一会话 + 同一消息号 + 同一正文）只能落一行');
	const row = db.prepare('SELECT channel_id, message_id, conv_id FROM douyin_inbox').get();
	assert.equal(row.channel_id, CH_A, '保留先到的那一行（不改它的 channel_id）');
	assert.equal(row.message_id, 's99999');
	assert.equal(row.conv_id, CONV_A, '行上要记着会话标识');
	const w = warns.filter((x) => x.includes('另一个昵称'));
	assert.equal(w.length, 1, `必须恰好一条跨昵称告警，实际：${JSON.stringify(warns)}`);
	assert.ok(w[0].includes(CONV_A), '告警要说清是哪个会话：' + w[0]);
});

test('🔴 BLOCKER：同会话 + 同消息号 + 两个昵称 + **正文不同** ⇒ 两行都留，且**两条都能被投递**', () => {
	const diag = mkDiag();
	const { db, inbox } = mkInbox(diag);
	const t = Date.now();
	// 复审实测的坑：会话标识会被污染（同一个 convId 被好几个会话共用）⇒
	// 「同 conv + 同消息号」可能是两个会话里的**两条不同消息** ⇒ 以前后一条被静默吞掉 ⇒ 失联。
	const warns = catchWarns(() => {
		inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '甲这边看到的第一句', timeMs: t, messageId: 's99998', channelId: CH_A })]);
		inbox.record(KEY_B, cursor('乙会话'), [msg({ text: '乙这边看到的第一句', timeMs: t, messageId: 's99998', channelId: CH_B })]);
	});
	assert.equal(total(db), 2, '正文不同的两条消息都得分两行（吞一条 = 失联）');
	// ⚠️ 只打行数会漏掉「dismissed 的行永远投不出去」这个真坑 ⇒ 真的跑一次 next()。
	const first = inbox.next();
	assert.ok(first, '第一条要能取出来');
	assert.equal(inbox.start(first.id), true, '第一条要能开始处理');
	inbox.settle([first.id], true);
	const second = inbox.next();
	assert.ok(second, '第二条也要能取出来（被判 dismissed 的行永远投不出去）');
	assert.notEqual(Number(first.id), Number(second.id), '两条不同的消息');
	const texts = db.prepare('SELECT payload FROM douyin_inbox ORDER BY id').all().map((r) => JSON.parse(r.payload).text);
	assert.deepEqual(texts.sort(), ['乙这边看到的第一句', '甲这边看到的第一句'], '两条正文都在');
	const w = warns.filter((x) => x.includes('疑似撞车'));
	assert.equal(w.length, 1, `必须恰好一条「疑似撞车」告警，实际：${JSON.stringify(warns)}`);
	assert.ok(!warns.some((x) => x.includes('另一个昵称')), '正文不同 ⇒ 不能报「同一条消息」（那是误判）：' + JSON.stringify(warns));
});

test('🔴 被合并掉的那一条要**走缺口提示**（用户得看得见「可能漏了私信」）', () => {
	const diag = mkDiag();
	const { inbox } = mkInbox(diag);
	const t = Date.now();
	catchWarns(() => {
		inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '同一条消息', timeMs: t, messageId: 's99997', channelId: CH_A })]);
		inbox.record(KEY_B, cursor('乙会话'), [msg({ text: '同一条消息', timeMs: t, messageId: 's99997', channelId: CH_B })]);
	});
	const gaps = diag.logs.filter((l) => String(l.key).startsWith('douyin-inbox-gap:'));
	assert.equal(gaps.length, 1, '拦住一条消息要记一条缺口提示，实际：' + JSON.stringify(diag.logs));
	assert.ok(String(gaps[0].detail?.reason ?? '').includes('重复入库拦截'), '缺口提示要说清拦了什么：' + JSON.stringify(gaps[0]));
});

test('同消息号 + **不同**会话 ⇒ 两行都落（seq 是会话内序号，不能互相吞）', () => {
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

test('老库迁移：同正文的老重复行保留一行、其余**先备份**再标 dismissed、正文一字未改、幂等', () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	// 老库形状：**没有** conv_id / content_key 列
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
	const rows = db.prepare('SELECT id, channel_id, message_id, conv_id, content_key, status, payload FROM douyin_inbox ORDER BY id').all();
	assert.equal(rows.length, 2, '不 DELETE：两行都还在（仓库惯例：只标 dismissed）');
	assert.equal(rows.filter((r) => r.status === 'dismissed').length, 1, '多出来的那一行被标 dismissed');
	assert.equal(rows.filter((r) => r.status !== 'dismissed').length, 1, '只留一行有效');
	assert.equal(rows[0].status, 'pending', '留先到的那一行');
	assert.equal(rows[0].channel_id, CH_A, '留的那一行还是原来的昵称');
	assert.equal(rows[0].payload, p1, '正文（payload）一个字都不能动');
	assert.equal(rows[1].payload, p2, '正文（payload）一个字都不能动');
	assert.equal(rows[0].conv_id, CONV_A, 'conv_id 要从 payload 回填');
	assert.equal(rows[1].conv_id, CONV_A, 'conv_id 要从 payload 回填');
	assert.notEqual(rows[1].content_key, '', 'content_key 要回填');
	// 🔴 MINOR-1：改用户既有行**之前必须备份**（恢复 = 把备份行的 status 抄回去）。
	const backup = db.prepare('SELECT source_id, channel_id, message_id, conv_id, content_key, payload, status FROM douyin_inbox_dup_backup').all();
	assert.equal(backup.length, 1, '被标 dismissed 的那行要先整行备份');
	assert.equal(backup[0].channel_id, CH_B, '备份的是被标记的那行');
	assert.equal(backup[0].payload, p2, '备份要带正文（能恢复）');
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
	// 备份也要幂等：不会重复插（source_id 唯一索引 + INSERT OR IGNORE）
	assert.equal(db.prepare('SELECT COUNT(*) n FROM douyin_inbox_dup_backup').get().n, 1, '备份不重复插');
});

test('🔴 老库迁移：**正文不同**的老重复行 ⇒ 两行都留、一行都不标 dismissed（不能永久不投递）', () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	db.exec(`CREATE TABLE douyin_inbox (
   id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
   payload TEXT NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',
   created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(channel_id, message_id)
  )`);
	const p1 = JSON.stringify({ channel: 'douyin', channelId: CH_A, convId: CONV_A, text: '甲会话里的一句', messageId: 'dup-2', timeMs: Date.now() });
	const p2 = JSON.stringify({ channel: 'douyin', channelId: CH_B, convId: CONV_A, text: '乙会话里的另一句', messageId: 'dup-2', timeMs: Date.now() });
	const now = Date.now();
	db.prepare('INSERT INTO douyin_inbox(channel_id,message_id,payload,status,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(CH_A, 'dup-2', p1, 'pending', now, now);
	db.prepare('INSERT INTO douyin_inbox(channel_id,message_id,payload,status,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(CH_B, 'dup-2', p2, 'pending', now, now);

	const warns = catchWarns(() => { new DouyinInbox(db); });
	const rows = db.prepare('SELECT id, channel_id, status, payload FROM douyin_inbox ORDER BY id').all();
	assert.equal(rows.length, 2, '两行都还在');
	assert.equal(rows.filter((r) => r.status === 'dismissed').length, 0, '正文不同 ⇒ 一行都不标 dismissed（标了 = 永久不投递 = 失联）');
	assert.equal(rows.filter((r) => r.status === 'pending').length, 2, '两行都还能被投递');
	assert.equal(db.prepare('SELECT COUNT(*) n FROM douyin_inbox_dup_backup').get().n, 0, '没改任何行 ⇒ 不用备份');
	assert.ok(warns.some((w) => w.includes('疑似撞车')), '要留一条「疑似撞车」诊断：' + JSON.stringify(warns));
	const idx = db.prepare("PRAGMA index_list('douyin_inbox')").all().map((i) => i.name);
	assert.ok(idx.includes('douyin_inbox_conv_msg'), '部分唯一索引要建得起来（正文进键 ⇒ 两行不冲突）：' + JSON.stringify(idx));
});

test('判据查询用得上索引（不是全表扫描）', () => {
	const { db } = mkInbox();
	const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id, channel_id, content_key FROM douyin_inbox WHERE conv_id=? AND message_id=? AND channel_id<>?").all('c', 'm', 'x');
	const text = plan.map((p) => Object.values(p).map(String).join(' ')).join(' | ');
	// 🔴 NIT-2：部分索引带 WHERE ⇒ SQLite 无法从 `conv_id=?` 推出 `conv_id<>''`
	//    ⇒ 判据查询会退化成全表扫描 ⇒ 另建的普通索引 (conv_id, message_id) 必须被用上。
	assert.ok(text.includes('douyin_inbox_conv_msg_scan'), '判据查询要用上普通索引：' + text);
	assert.ok(/SEARCH/.test(text), '判据查询要走索引查找而不是扫表：' + text);
	assert.ok(!/\bSCAN douyin_inbox\b/.test(text), '不能是全表扫描：' + text);
});

test('老库形状：已经有 conv_id、但还没有 content_key ⇒ 两列都要能补上（别把补列写进别的 if 里）', () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	// 这是「上一版本分支」留下的库形状：加过 conv_id、还没加 content_key。
	db.exec(`CREATE TABLE douyin_inbox (
   id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
   conv_id TEXT NOT NULL DEFAULT '',
   payload TEXT NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',
   created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(channel_id, message_id)
  )`);
	const now = Date.now();
	const p1 = JSON.stringify({ channel: 'douyin', channelId: CH_A, convId: CONV_A, text: '只有一列的老库', messageId: 'dup-3', timeMs: now });
	db.prepare('INSERT INTO douyin_inbox(channel_id,message_id,conv_id,payload,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(CH_A, 'dup-3', CONV_A, p1, 'pending', now, now);
	const warns = catchWarns(() => { new DouyinInbox(db); });
	const cols = db.prepare('PRAGMA table_info(douyin_inbox)').all().map((c) => String(c.name));
	assert.ok(cols.includes('content_key'), 'content_key 列必须补上：' + JSON.stringify(cols));
	assert.equal(db.prepare('SELECT COUNT(*) n FROM douyin_inbox').get().n, 1, '老行不能少');
	assert.ok(!warns.some((w) => w.includes('失败')), '迁移不许报错：' + JSON.stringify(warns));
	const row = db.prepare('SELECT content_key FROM douyin_inbox').get();
	assert.notEqual(row.content_key, '', 'content_key 要回填');
});

test("🔴 MINOR-1：撞车但正文不同、插入又被唯一索引挡掉 ⇒ 文案不许说「两行都保留」，而且要记缺口", () => {
	const diag = mkDiag();
	const { db, inbox } = mkInbox(diag);
	const t = Date.now();
	// 已存在 A(昵称X, 正文K1) + B(昵称Y, 正文K2)，再来 C(昵称Z, 正文K2)：
	// C 的内容键与 B 相同 ⇒ 唯一索引 (会话, 消息号, 正文) 冲突 ⇒ INSERT OR IGNORE 静默吞。
	// 以前这里照旧说「判定为两条不同的消息，两行都保留」——**实际没保留**（文案说谎），
	// 而且这条路不走 noteGap ⇒ 主人那边完全看不见。
	const wA = catchWarns(() => {
		inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '第一句', timeMs: t, messageId: 's88881', channelId: CH_A })]);
	});
	const wB = catchWarns(() => {
		inbox.record(KEY_B, cursor('乙会话'), [msg({ text: '第二句', timeMs: t, messageId: 's88881', channelId: CH_B })]);
	});
	const wC = catchWarns(() => {
		inbox.record('douyin.conv.probe-c', cursor('丙会话'), [msg({ text: '第二句', timeMs: t, messageId: 's88881', channelId: 'douyin:丙会话' })]);
	});
	assert.equal(total(db), 2, 'C 没被插进去（同样内容已由 B 存着）⇒ 库里还是 2 行');
	// B 那一轮是真插进去了 ⇒ 文案说「两行都保留」是对的。
	assert.ok(wB.some((x) => x.includes('疑似撞车') && x.includes('两行都保留')), 'B 插进去了 ⇒ 文案可以说「两行都保留」：' + JSON.stringify(wB));
	// C 那一轮被唯一索引挡掉 ⇒ 文案**不许**再说「两行都保留」。
	const c = wC.filter((x) => x.includes('疑似撞车'));
	assert.equal(c.length, 1, 'C 要有撞车告警：' + JSON.stringify(wC));
	assert.ok(!c[0].includes('两行都保留'), '被唯一索引挡掉时文案不许说「两行都保留」（说谎）：' + c[0]);
	assert.ok(c[0].includes('未能单独入库'), '文案要说清这次没单独入库：' + c[0]);
	// 缺口提示：用户得看得见「有条消息没能单独入库」（NIT-2）。
	const gaps = diag.logs.filter((l) => String(l.key).startsWith('douyin-inbox-gap:'));
	assert.equal(gaps.length, 1, '插入被挡掉要记一条缺口提示：' + JSON.stringify(diag.logs));
	assert.ok(String(gaps[0].detail?.reason ?? '').includes('唯一约束'), '缺口提示要说清为什么：' + JSON.stringify(gaps[0]));
})

test("🔴 MINOR-2：正文只剩占位词（【表情】）且没有媒体地址 ⇒ 内容不可比 ⇒ 两行都留（不能合并成一条）", () => {
	const { db, inbox } = mkInbox();
	const t = Date.now();
	// 【表情】经 normForVerify 只剩「表情」⇒ 两条**不同**的表情被判成同一条 ⇒ 后一条被吞。
	inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '【表情】', timeMs: t, messageId: 's77771', channelId: CH_A })]);
	inbox.record(KEY_B, cursor('乙会话'), [msg({ text: '【表情】', timeMs: t, messageId: 's77771', channelId: CH_B })]);
	assert.equal(total(db), 2, '两条【表情】内容不可比 ⇒ 不能合并成一条（合并 = 丢一条真消息）');
})

test("MINOR-2 的另一半：有媒体地址时按媒体地址可比（同一张 = 副本，不同张 = 两条）", () => {
	const u1 = 'https://p3-sign.douyinpic.com/obj/tos-cn-i-0813/aaa/s1.png?sign=old';
	const u2 = 'https://p3-sign.douyinpic.com/obj/tos-cn-i-0813/bbb/s2.png?sign=old';
	const t = Date.now();
	const { db, inbox } = mkInbox();
	inbox.record(KEY_A, cursor('甲会话'), [msg({ text: '【表情】', timeMs: t, messageId: 's77772', channelId: CH_A, images: [{ url: u1 }] })]);
	inbox.record(KEY_B, cursor('乙会话'), [msg({ text: '【表情】', timeMs: t, messageId: 's77772', channelId: CH_B, images: [{ url: u2 }] })]);
	assert.equal(total(db), 2, '不同的两张表情 ⇒ 两条都要在（媒体地址可比 ⇒ 键不同）');
	const { db: db2, inbox: inbox2 } = mkInbox();
	inbox2.record(KEY_A, cursor('甲会话'), [msg({ text: '【表情】', timeMs: t, messageId: 's77773', channelId: CH_A, images: [{ url: u1 }] })]);
	inbox2.record(KEY_B, cursor('乙会话'), [msg({ text: '【表情】', timeMs: t, messageId: 's77773', channelId: CH_B, images: [{ url: u1 }] })]);
	assert.equal(total(db2), 1, '同一张表情（地址可比）⇒ 同一条消息的副本 ⇒ 合并成一行');
})

test("NIT-1：会话维度唯一索引的**列形状**被钉住（正文必须在键里）", () => {
	const { db } = mkInbox();
	const cols = db.prepare("PRAGMA index_info('douyin_inbox_conv_msg')").all().map((c) => String(c?.name ?? ''));
	assert.deepEqual(cols, ['conv_id', 'message_id', 'content_key'], '索引形状：会话 + 消息号 + 正文（正文进键才不吞真消息）');
	const list = db.prepare("PRAGMA index_list('douyin_inbox')").all().find((i) => String(i.name) === 'douyin_inbox_conv_msg');
	assert.ok(list, '唯一索引要建得起来');
	assert.equal(Number(list.unique), 1, '必须是唯一索引');
	// 部分索引的 WHERE 也要带上「已标 dismissed 的行不算」——少了它索引根本建不出来。
	const sql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='douyin_inbox_conv_msg'").get()?.sql ?? '');
	assert.ok(/content_key<>''/.test(sql), 'WHERE 要排除空内容键（内容不可比的行走「两行都留」那条路）：' + sql);
	assert.ok(/status<>'dismissed'/.test(sql), 'WHERE 要排除已标 dismissed 的行（不然索引建不出来）：' + sql);
})
