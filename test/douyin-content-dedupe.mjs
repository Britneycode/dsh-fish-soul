/**
 * #335 抖音私信内容查重 —— 「跨天重放」「同气泡读两遍」与「又说一遍不被吞」的回归测试。
 *
 * 背景：DOM 路消息没有稳定身份，时间从气泡「刚刚/N分钟前」反解、跨轮询漂移，
 * 导致 `UNIQUE(channel_id, message_id)` 拦不住同一条内容被反复入库（重复回复 + 烧 token）。
 *
 * 修法（lib/douyin-inbox.js 的 record）：入库前按 `normForVerify(text)` 内容查重——
 *   · `_uncertain`（轮询路窗口对不上补收的旧气泡）：内容相同即拦（无视时间差，跨天重放的时间本就可能反解失败）；
 *   · 正常轮询（同一条气泡被读两遍）：内容相同 且 气泡时间差 ≤ 60s 才拦；
 *   · 「隔几小时又说同一句话」：时间差 > 60s ⇒ 不拦（漏回是失联，重复只是烦）。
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
function msg({ text, timeMs, messageId, uncertain = false }) {
	const m = {
		channel: 'douyin', chatType: 'private', channelId: CH, targetId: '测试会话',
		userId: 'douyin:111', nickname: '测试会话', peerName: '测试会话', convId: '0:1:0:111',
		senderId: '111', subType: '', messageId, mentioned: true, replyId: null,
		text, images: [], links: [], timeMs,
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

test('形态一：跨天重放旧气泡（_uncertain + 内容相同，时间差 6 小时）→ 拦', () => {
	const { db, inbox } = mkInbox();
	const yesterday = Date.now() - 6 * 3600_000;
	inbox.record(KEY, cursor(), [msg({ text: '这个还行', timeMs: yesterday, messageId: 'bbb-2026-12-07-0' })]);
	assert.equal(count(db), 1);
	// 6 小时后窗口滚走、补收把旧气泡当新的（_uncertain），内容相同 → 拦（无视时间差）
	inbox.record(KEY, cursor(), [msg({ text: '这个还行', timeMs: Date.now(), messageId: 'bbb-2026-12-08-0', uncertain: true })]);
	assert.equal(count(db), 1, '跨天重放的旧气泡必须被拦');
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
	// 另一个会话发同样的文本，必须照常入
	const other = { ...msg({ text: '在干嘛', timeMs: Date.now(), messageId: 'fff-2-0' }), channelId: 'douyin:另一个' };
	inbox.record('douyin.conv.other', { name: '另一个', window: [], readAt: Date.now() }, [other]);
	assert.equal(Number(db.prepare("SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id='douyin:另一个'").get().n), 1);
});
