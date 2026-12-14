/**
 * #404② 抖音私信内容查重：表情 / 图片消息的正文是**占位词** ⇒ 不同的两张图被判成同一条。
 *
 * 根因：媒体消息的展示正文是【表情】/【图片】/【视频】（`formatDouyinMedia`），
 * 而 `normForVerify` 又把【】剥掉 ⇒ 所有表情消息的「归一正文」完全相同
 * ⇒ 对方连发两张不同表情时，第二张被内容查重吞掉 ⇒ 用户看到的是「她没理我」。
 *
 * 修法（`lib/douyin-inbox.js` 的 `contentKeyOf`）：判重键 = 归一正文 + **媒体地址的稳定键**
 * （`mediaKeyOf`：去掉会变的签名参数，data: 本体按长度 + 头部片段取键）。
 * 同一张图地址稳定（重复读仍能挡住），不同的图键不同（不再互相误判）。
 *
 * `normForVerify` 是纯函数、被多处引用 —— 不动它。
 *
 * 打的是真 DouyinInbox + 真 SQLite（内存库），不复制被测逻辑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DouyinInbox } from '../lib/douyin-inbox.js';
import { mediaKeyOf } from '../lib/channels/douyin-pure.js';

const CH = 'douyin:测试会话';
const KEY = 'douyin.conv.test';
const cursor = () => ({ name: '测试会话', window: [], readAt: Date.now() });

const mkInbox = () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	return { db, inbox: new DouyinInbox(db) };
};

/** 造一条媒体消息（normalizeDouyinMessage 之后的形状）。 */
function msg({ text, timeMs, messageId, url, uncertain = false }) {
	return {
		channel: 'douyin', chatType: 'private', channelId: CH, targetId: '测试会话',
		userId: 'douyin:111', nickname: '测试会话', peerName: '测试会话', convId: '0:1:0:111',
		senderId: '111', subType: '', messageId, mentioned: true, replyId: null,
		text, images: url === undefined ? [] : [{ url, sticker: true }], links: [], timeMs,
		...(uncertain ? { _uncertain: true } : {}),
	};
}

const count = (db) => Number(db.prepare('SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=?').get(CH).n);

const STICKER_A = 'https://p3-sign.douyinpic.com/obj/tos-cn-i-0813/aaa/sticker-a.png?sign=old&expire=1';
const STICKER_B = 'https://p3-sign.douyinpic.com/obj/tos-cn-i-0813/bbb/sticker-b.png?sign=old&expire=1';

test('#404②：两张**不同**的表情（正文都是【表情】）→ 两条都要入库', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now() - 3600_000;
	inbox.record(KEY, cursor(), [msg({ text: '【表情】', timeMs: t, messageId: 'stk-1-0', url: STICKER_A })]);
	inbox.record(KEY, cursor(), [msg({ text: '【表情】', timeMs: t + 30_000, messageId: 'stk-2-0', url: STICKER_B })]);
	assert.equal(count(db), 2, '不同的两张表情不能被当成重复（第二张被吞 = 用户看到「她没理我」）');
});

test('#404②：同一张表情被读两遍（时间差秒级）→ 仍要拦下', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now() - 3600_000;
	inbox.record(KEY, cursor(), [msg({ text: '【表情】', timeMs: t, messageId: 'stk3-1-0', url: STICKER_A })]);
	inbox.record(KEY, cursor(), [msg({ text: '【表情】', timeMs: t + 13_600, messageId: 'stk3-2-0', url: STICKER_A })]);
	assert.equal(count(db), 1, '同一张表情读两遍必须被拦（否则重复回复 + 烧 token）');
});

test('#404②：同一张表情但签名参数变了（?sign= 轮换）→ 仍算同一张', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now() - 3600_000;
	inbox.record(KEY, cursor(), [msg({ text: '【表情】', timeMs: t, messageId: 'stk4-1-0', url: STICKER_A })]);
	const rotated = 'https://p3-sign.douyinpic.com/obj/tos-cn-i-0813/aaa/sticker-a.png?sign=new&expire=9';
	inbox.record(KEY, cursor(), [msg({ text: '【表情】', timeMs: t + 13_600, messageId: 'stk4-2-0', url: rotated })]);
	assert.equal(count(db), 1, 'CDN 签名参数会变，去掉签名后必须还是同一张图');
});

test('#404②：正文恰好是「【表情】」的纯文本消息与真表情 → 不互相误判', () => {
	const { db, inbox } = mkInbox();
	const t = Date.now() - 3600_000;
	// 纯文本（无媒体）
	inbox.record(KEY, cursor(), [msg({ text: '【表情】', timeMs: t, messageId: 'txt-1-0' })]);
	// 真表情（有媒体地址）
	inbox.record(KEY, cursor(), [msg({ text: '【表情】', timeMs: t + 30_000, messageId: 'txt-2-0', url: STICKER_A })]);
	assert.equal(count(db), 2, '纯文本与真表情不是同一条消息，不能互相吞');
});

test('mediaKeyOf：同地址不同查询串同键、不同地址不同键、data: 本体按内容分键', () => {
	const a = mediaKeyOf('https://p3-sign.douyinpic.com/obj/tos-cn-i-0813/aaa/sticker-a.png?sign=old');
	const b = mediaKeyOf('https://p3-sign.douyinpic.com/obj/tos-cn-i-0813/aaa/sticker-a.png?sign=new');
	const c = mediaKeyOf('https://p3-sign.douyinpic.com/obj/tos-cn-i-0813/bbb/sticker-b.png?sign=old');
	assert.equal(a, b, '签名参数不同但地址相同 ⇒ 同一个键');
	assert.notEqual(a, c, '地址不同 ⇒ 不同的键');
	assert.equal(mediaKeyOf(''), '', '没有地址 ⇒ 空键（调用方据此跳过内容判重）');
	const d1 = mediaKeyOf('data:image/png;base64,AAAABBBBCCCC');
	const d2 = mediaKeyOf('data:image/png;base64,AAAABBBBCCCC');
	const d3 = mediaKeyOf('data:image/png;base64,DDDDDDDDEEEE');
	assert.equal(d1, d2, '同一个 data: 本体 ⇒ 同一个键');
	assert.notEqual(d1, d3, '不同的 data: 本体 ⇒ 不同的键');
});
