/**
 * #335 / #413 抖音私信内容查重 —— 「跨天重放」「同气泡读两遍」「又说一遍不被吞」的回归测试。
 *
 * 背景：DOM 路消息没有稳定身份，时间从气泡「刚刚/N分钟前」反解、跨轮询漂移，
 * 导致 `UNIQUE(channel_id, message_id)` 拦不住同一条内容被反复入库（重复回复 + 烧 token）。
 *
 * 修法（lib/douyin-inbox.js 的 record）：入库前按**内容键**查重 ——
 *   · 内容键 = `normForVerify(text)` + 媒体地址的稳定键（`mediaKeyOf`）：
 *     表情 / 图片消息的正文是占位词【表情】，只比正文会把**不同的两张图**判成同一条（#404②）。
 *   · 正常轮询的同一条气泡被读两遍：内容键相同 且 气泡时间差 ≤ 60s 才拦；
 *   · 窗口对不上补收的旧气泡（`_uncertain`）：内容键相同 且 时间差 ≤ 10 分钟才拦。
 *     🔴 #413 契约变更：以前这一支**无视时间差** ⇒ 近 7 天里说过同一句话就再也收不到
 *     （用户表现「她没理我」）。同一条消息两条路读到的平台时间只差秒级；
 *     差很久基本是两句不同的话。
 *   · 时间戳缺失（反解失败）⇒ 一律**不当重复**：宁可重复一次，也不能吞掉真消息
 *     （仓库原则：重复只是烦，漏回是失联）。
 *
 * 打的是真 DouyinInbox + 真 SQLite（内存库），不复制被测逻辑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DouyinInbox } from '../lib/douyin-inbox.js';

const CH = 'douyin:测试会话';
const KEY = 'douyin.conv.test';
const cursor = () => ({ name: '测试会话', window: [], readAt: Date.now() });

/** 内存库缺 kv 表（record 里 setKv 写游标要用）——补建。 */
const mkInbox = () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	return { db, inbox: new DouyinInbox(db) };
};

/** 造一条待入库消息（normalizeDouyinMessage 之后、record 之前的形状）。 */
function msg({ text, timeMs, messageId, uncertain = false, images = [] }) {
	const m = {
		channel: 'douyin', chatType: 'private', channelId: CH, targetId: '测试会话',
		userId: 'douyin:111', nickname: '测试会话', peerName: '测试会话', convId: '0:1:0:111',
		senderId: '111', subType: '', messageId, mentioned: true, replyId: null,
		text, images, links: [], timeMs,
	};
	if (uncertain) m._uncertain = true;
	return m;
}

const count = (db) => Number(db.prepare('SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=?').get(CH).n);

test('形态二：同一条气泡被读两遍（同文本 + 气泡时间差秒级）→ 第二遍被拦', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now() - 3600_000;
	// 第一遍：正常入库
	inbox.record(KEY, cursor(), [msg({ text: '在干嘛呢', timeMs: t, messageId: 'aaa-1000-0' })]);
	assert.equal(count(db), 1);
	// 第二遍：同一条，时间反解漂了 13 秒（真机形态二），新 messageId
	inbox.record(KEY, cursor(), [msg({ text: '在干嘛呢', timeMs: t + 13_600, messageId: 'aaa-1013-0' })]);
	assert.equal(count(db), 1, '同一条气泡读两遍，第二遍必须被内容查重拦下');
});

test('#413：窗口对不上补收的旧气泡（_uncertain + 同文本 + 时间差 6 小时）→ 不吞', () => {
	const { db, inbox } = mkInbox();
	const yesterday = Date.now() - 6 * 3600_000;
	inbox.record(KEY, cursor(), [msg({ text: '这个还行', timeMs: yesterday, messageId: 'bbb-2026-12-07-0' })]);
	assert.equal(count(db), 1);
	// 6 小时后窗口滚走、补收把旧气泡当新的（_uncertain）：内容相同但**时间差 6 小时**
	// ⇒ 这是两句不同的话，必须放行。
	// （#413：以前这一支无视时间差 ⇒ 近 7 天里说过同一句话就再也收不到 ⇒ 用户表现「她没理我」）
	inbox.record(KEY, cursor(), [msg({ text: '这个还行', timeMs: Date.now(), messageId: 'bbb-2026-12-08-0', uncertain: true })]);
	assert.equal(count(db), 2, '同文本但时间差 6 小时的两条必须都入库（#413）');
});

test('#413：同一条气泡被补收（_uncertain + 同文本 + 时间差 5 分钟）→ 仍要拦', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now() - 3600_000;
	inbox.record(KEY, cursor(), [msg({ text: '刚想起一件事', timeMs: t, messageId: 'bbb2-1-0' })]);
	assert.equal(count(db), 1);
	// 不确定路有 10 分钟容忍窗：同一个气泡两条路读到的时间差在分钟级 ⇒ 仍算重复。
	// 差 5 分钟落在 60 秒窗口之外，只能由不确定路那条拦住 —— 这条断言专门咬住它。
	inbox.record(KEY, cursor(), [msg({ text: '刚想起一件事', timeMs: t + 5 * 60_000, messageId: 'bbb2-2-0', uncertain: true })]);
	assert.equal(count(db), 1, '同一条气泡被补收（时间差在不确定路容忍窗内）必须被拦下');
});

test('#413：_uncertain + 同文本但时间反解失败（timeMs=0）→ 不吞', () => {
	const { db, inbox } = mkInbox();
	inbox.record(KEY, cursor(), [msg({ text: '这个还行', timeMs: 0, messageId: 'bbb3-1-0' })]);
	assert.equal(count(db), 1);
	// 缺时间没法比 ⇒ 不当重复（宁可重复一次，也不能吞掉真消息）
	inbox.record(KEY, cursor(), [msg({ text: '这个还行', timeMs: 0, messageId: 'bbb3-2-0', uncertain: true })]);
	assert.equal(count(db), 2, '缺时间戳时不得当成重复（#413 的取舍：宁重复勿漏回）');
});

test('红线：隔两小时的「又说一遍同一句」（非 uncertain）→ 不吞，两条都收', () => {
	const { db, inbox } = mkInbox();
	const morning = Date.now() - 2 * 3600_000;
	inbox.record(KEY, cursor(), [msg({ text: '在', timeMs: morning, messageId: 'ccc-1000-0' })]);
	// 下午又说「在」：内容相同，但时间差 2 小时 > 60s，且非 uncertain → 必须放行
	inbox.record(KEY, cursor(), [msg({ text: '在', timeMs: Date.now(), messageId: 'ccc-2000-0' })]);
	assert.equal(count(db), 2, '隔几小时又说同一句话是真实发言，绝不能在正常轮询里被吞');
});

test('红线：正常轮询（非 uncertain）内容相同但时间反解失败（timeMs=0）→ 不拦', () => {
	const { db, inbox } = mkInbox();
	inbox.record(KEY, cursor(), [msg({ text: '好', timeMs: 0, messageId: 'ddd-day1-0' })]);
	// 正常轮询、无时间（反解失败）→ 不进 60s 窗口分支（tMs=0），也不进 _uncertain 分支 → 放行
	inbox.record(KEY, cursor(), [msg({ text: '好', timeMs: 0, messageId: 'ddd-day2-0' })]);
	assert.equal(count(db), 2, '无时间的正常轮询重复句不该被拦（判据保守，宁重复勿漏）');
});

test('不同内容照常入库；_uncertain 临时标记不落盘', () => {
	const { db, inbox } = mkInbox();
	inbox.record(KEY, cursor(), [msg({ text: '第一句', timeMs: Date.now(), messageId: 'eee-1-0' })]);
	inbox.record(KEY, cursor(), [msg({ text: '第二句', timeMs: Date.now(), messageId: 'eee-2-0', uncertain: true })]);
	assert.equal(count(db), 2, '不同内容照常入');
	const row = db.prepare("SELECT payload FROM douyin_inbox WHERE message_id='eee-2-0'").get();
	assert.ok(row, '第二句入了');
	assert.ok(!JSON.parse(row.payload)._uncertain, '_uncertain 是临时标记，不能写进 payload');
});

test('查重按 channel 隔离：别的会话的同文本不影响本会话', () => {
	const { db, inbox } = mkInbox();
	inbox.record(KEY, cursor(), [msg({ text: '在干嘛', timeMs: Date.now(), messageId: 'fff-1-0' })]);
	// 另一个会话发同样的文本，必须照常入。
	// 🔴 2026-12-15：这里给「另一个会话」一个**真的不同**的 convId ——
	//    原来两条共用 msg() 里写死的 '0:1:0:111'，那是**同一个**会话，
	//    脚手架与「别的会话」这个语义对不上。断言本身没动：仍然是「别的会话 1 行」。
	//    （判重范围仍按昵称隔离 —— 见 lib/douyin-inbox.js 的说明：会话标识会被污染。）
	const other = { ...msg({ text: '在干嘛', timeMs: Date.now(), messageId: 'fff-2-0' }), channelId: 'douyin:另一个', convId: '0:1:999888:777666' };
	inbox.record('douyin.conv.other', { name: '另一个', window: [], readAt: Date.now() }, [other]);
	assert.equal(Number(db.prepare("SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id='douyin:另一个'").get().n), 1);
});

test('#413 可观测性：被内容判重拦下的消息必须留痕（没有诊断器也要 warn 一次）', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now() - 3600_000;
	const warns = [];
	const orig = console.warn;
	console.warn = (...args) => { warns.push(args.map(String).join(' ')); };
	try {
		inbox.record(KEY, cursor(), [msg({ text: '在干嘛呢', timeMs: t, messageId: 'ggg-1-0' })]);
		inbox.record(KEY, cursor(), [msg({ text: '在干嘛呢', timeMs: t + 13_600, messageId: 'ggg-2-0' })]);
	} finally {
		console.warn = orig;
	}
	assert.equal(count(db), 1, '第二条被内容判重拦下');
	assert.ok(warns.length > 0, '被拦下的消息必须留痕：没有诊断器时也要 warn 一次');
	assert.ok(warns.some((w) => w.includes('判重')), `warn 要说明是判重拦下的，实际：${JSON.stringify(warns)}`);
});
