/**
 * 抖音表情/图片消息在 DOM 路每轮询重复入库（#286）——回归测试。
 *
 * 真机症状（0.19.26，主人抖音小号）：同一张表情在 `douyin_inbox` 里被重复入库，
 * 3 个图片指纹分别重复 8 / 5 / 4 次，每行 `message_id` 的 13 位时间戳都不同，
 * 但 created_at 横跨约 1 小时。
 *
 * 根因：去重键是 `UNIQUE(channel_id, message_id)`，而 DOM 路的 `time` 是从气泡上
 * 「刚刚 / N 分钟前」反解出来的。**「刚刚」那一档返回的是当前时刻**，每轮询一次就变
 * 一个值 ⇒ 同一条消息每读一次换一个 ID ⇒ 唯一约束完全失效。
 *
 * 修法：媒体消息（图片 / 表情 / 视频）只要抓到了源（`media.data` 或 `media.src`），
 * 就用 `<指纹>-<occ>`，**时间不进 ID**。指纹里已含归一化后的源（data: 走 sha1、
 * URL 截 `/obj/` 之后去掉签名参数），跨轮询逐字节稳定。
 *
 * 另外修掉一个指纹漂移源：`emoji` 的 `media.name` 是派生信息（表情面板打不开时
 * 第一轮拿不到名字、下一轮才补上），拼进指纹会让同一条表情换一个新 ID。
 *
 * 这里的取舍（写清楚，别让下一个人误以为能更「完美」）：
 *   · 文本消息不进这支，仍靠时间区分 —— 否则「同一天说两次『在』」第二句会被吞。
 *   · `occ` 取自「本次读到的列表」。窗口整个对不齐时它可能变，代价是**重复入库一次**，
 *     不是漏收；而那条路本来就会记 gap 提示。重复只是烦，漏回是失联。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { messageFingerprint, occurrenceIndexes, messageIdFor } from '../lib/channels/douyin.js';

const DAY = '2026-12-03';

/** 打真实的 messageIdFor（不是复制一份逻辑）—— 复制版测不出「没接进去」。 */
const idOf = (m, opts = {}) => messageIdFor(m, { occ: opts.occ ?? 0, dayKey: opts.day ?? DAY, fallbackTime: 0 }).messageId;

/** DOM 路读出来的图片消息：只有 data: 本体或 CDN 地址，时间是反解的估计值。 */
const domImg = (src, { time = 0, fromMe = false } = {}) =>
	({ fromMe, type: 'image', text: '', media: { src }, time });

/** DOM 路读出来的表情消息：src + name（名字可能晚一轮才有）。 */
const domEmoji = (src, name, { time = 0, fromMe = false } = {}) =>
	({ fromMe, type: 'emoji', text: '', media: name ? { src, name } : { src }, time });

// ── ① 媒体 ID 不掺时间（#286 的核心）────────────────────────────

test('同一张图跨轮询：反解时间每轮都变，去重 ID 必须不变', () => {
	// 真机里「刚刚」这一档最要命：每轮询一次 now 就往后走，反解出的毫秒跟着变
	const ids = [1796262740929, 1796262746233, 1796262756204, 1796262768185]
		.map((time) => idOf(domImg('https://x.com/obj/img/a.jpg?sign=abc', { time })));
	assert.equal(new Set(ids).size, 1, `同一张图四轮询必须同一个 ID，实际：${ids.join(' / ')}`);
});

test('同一张图：time=0 与反解时间算出的 ID 也一致', () => {
	assert.equal(
		idOf(domImg('https://x.com/obj/img/a.jpg', { time: 1796262740929 })),
		idOf(domImg('https://x.com/obj/img/a.jpg', { time: 0 }))
	);
});

test('同一张表情跨轮询 ID 不变（表情也走媒体稳定键）', () => {
	const ids = [1796262740929, 1796262800000, 1796262900000]
		.map((time) => idOf(domEmoji('https://x.com/emoji/heart.png', '爱心', { time })));
	assert.equal(new Set(ids).size, 1, `同一张表情三轮询必须同一个 ID，实际：${ids.join(' / ')}`);
});

test('图片地址的签名参数 / CDN 子域不同，ID 仍相同（同一张图的不同地址形态）', () => {
	const a = idOf(domImg('https://p3-sign.douyinpic.com/obj/tos-cn-i-abc/x.jpg?x-signature=1'));
	const b = idOf(domImg('https://p26-sign.douyinpic.com/obj/tos-cn-i-abc/x.jpg?x-signature=2'));
	assert.equal(a, b, '同一张图换了 CDN 子域和签名参数，仍要算同一个 ID');
});

test('两张不同的图 → ID 必须不同', () => {
	assert.notEqual(idOf(domImg('https://x.com/obj/img/a.jpg')), idOf(domImg('https://x.com/obj/img/b.jpg')));
});

// ── ② 表情名晚到一轮不能换 ID ────────────────────────────────────

test('表情名晚到一轮：无名字与有名字算出的 ID 必须相同', () => {
	// 表情面板打不开时 resolveEmojiNames 第一轮拿不到名字，下一轮才补上
	const noName = idOf(domEmoji('https://x.com/emoji/heart.png', '', { time: 1796262740929 }));
	const withName = idOf(domEmoji('https://x.com/emoji/heart.png', '爱心', { time: 1796262740929 }));
	assert.equal(noName, withName, '表情名是派生信息，不能进身份；否则名字一补上就重复入库');
});

test('没有 src 的表情仍靠名字区分（名字是唯一身份时不能丢）', () => {
	const a = messageFingerprint({ type: 'emoji', media: { name: '爱心' }, fromMe: false });
	const b = messageFingerprint({ type: 'emoji', media: { name: '比心' }, fromMe: false });
	assert.notEqual(a, b, '没有图片本体时，名字是唯一身份');
});

// ── ③ 重发的同款必须能收到（不能失联）────────────────────────────

test('同一轮连发两张一样的图：occ 让两条都能收到', () => {
	const img = domImg('https://x.com/obj/img/a.jpg');
	const prints = [messageFingerprint(img), messageFingerprint(img)];
	const occ = occurrenceIndexes(prints);
	assert.deepEqual(occ, [0, 1]);
	assert.notEqual(idOf(img, { occ: occ[0] }), idOf(img, { occ: occ[1] }));
});

test('对方重发同一张图（列表里同款出现两次）：第二条拿到不同 ID', () => {
	const oldOne = domImg('https://x.com/obj/img/a.jpg', { time: 1796260000000 });
	const resent = domImg('https://x.com/obj/img/a.jpg', { time: 1796270000000 });
	const prints = [messageFingerprint(oldOne), messageFingerprint(resent)];
	const occ = occurrenceIndexes(prints);
	const ids = occ.map((o) => idOf(resent, { occ: o }));
	assert.equal(new Set(ids).size, 2, '重发的同款必须能收到，不能被唯一约束静默吞掉');
});

// ── ④ 不影响既有行为 ─────────────────────────────────────────────

test('文本消息不走媒体稳定键（同一天说两次「在」第二句不能丢）', () => {
	assert.notEqual(
		idOf({ fromMe: false, type: 'text', text: '在', time: 1796262740929 }),
		idOf({ fromMe: false, type: 'text', text: '在', time: 1796272740929 })
	);
});

test('有 seq 的接口路消息不受影响（seq 优先于一切）', () => {
	const msg = { fromMe: false, type: 'image', media: { src: 'https://x.com/a.jpg' }, seq: '12345', time: 1796262740929 };
	assert.equal(idOf(msg), 's12345');
});

test('分享卡片仍按作品 ID 认（作品 ID 优先于媒体源）', () => {
	const card = { fromMe: false, type: 'share', text: '某作者', media: { title: '某作者' }, shareAweme: '7412345678901234567' };
	assert.equal(idOf(card), 'c7412345678901234567-0');
});

test('没抓到源的媒体退回时间/自然日老路（不因缺字段崩掉）', () => {
	const bare = { fromMe: false, type: 'image', media: {}, time: 1796262740929 };
	assert.match(idOf(bare), /^[0-9a-f]{16}-1796262740929-0$/, '没源的媒体仍走 指纹-timeMs-occ');
});

test('完全没有 media 字段的图片不崩（字段缺失不能抛）', () => {
	const noMedia = { fromMe: false, type: 'image', time: 1796262740929 };
	assert.doesNotThrow(() => idOf(noMedia));
	assert.match(idOf(noMedia), /^[0-9a-f]{16}-/, '缺 media 时退回老路，仍要能算出 ID');
});

console.log('douyin-media-id-dedupe: all assertions passed');
