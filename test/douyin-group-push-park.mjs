/**
 * #336 现象一：抖音群推送帧「认不出群（没群游标）」不能静默丢 —— 先攒着，游标登记后补收。
 *
 * 背景：群游标（convId → {name, members}）只在轮询路读到那个群时才首次写入。
 * 新群第一次来推送帧时没游标，旧代码 `if (!g) continue` 直接静默丢 ——
 * 丢了不写游标、下次推送还丢，死循环（没游标→丢帧→不写游标→继续丢）。
 * 私信侧早就有对称机制（parkPushFrame 攒帧 / flushParkedPush 补收），群侧没有。
 *
 * 判据（真 DouyinChannel + 真 SQLite，假 driver / 假浏览器帧）：
 *   ① 群帧没游标 → 不入库，但攒进 parkedGroupPush + 记账（droppedNoGroupCursor 不涨、parkedGroup 涨）+ 留痕
 *   ② 群游标登记后 → 下一轮 flush 把攒的帧补收入库（群消息进 inbox）
 *   ③ 超时还学不到游标 → 真丢，droppedNoGroupCursor 记账 + 留痕
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('douyin-group-push-park-');
const { openDatabase, setKv } = await import('../lib/db.js');
const { DouyinChannel } = await import('../lib/channels/douyin.js');
const { DouyinInbox } = await import('../lib/douyin-inbox.js');
const { createHash } = await import('node:crypto');

const db = openDatabase();
new DouyinInbox(db).status();

const SELF = '1888295424633712';
const GROUP_CONV = '7' + '000111222' + ':333:444'; // 命中 GROUP_CONV_RE（<数字>:<数字>:<数字>）
// #382：实测的群会话 ID 是裸 19 位数字（运行时日志 898 条），不是冒号形状。
const BARE_GROUP = '7512345678901234567';
const GROUP_NAME = '测试群';
const keyOf = (name) => `douyin.conv.${createHash('sha1').update(String(name)).digest('hex').slice(0, 16)}`;

// ── 推送帧（protobuf → #8 外壳 → base64），与 douyin-push-poll-dedupe 同一条路 ──
function varint(n) { let v = BigInt(n); const b = []; while (v >= 128n) { b.push(Number(v & 127n) | 128); v >>= 7n; } b.push(Number(v)); return Buffer.from(b); }
const field = (id, n) => Buffer.concat([varint(id * 8), varint(n)]);
const bytesField = (id, buf) => Buffer.concat([varint(id * 8 + 2), varint(buf.length), buf]);
function messageBytes(convId, text, { time = Date.now(), senderId } = {}) {
	return Buffer.concat([
		bytesField(1, Buffer.from(convId)), field(2, 1), field(6, 7),
		field(7, senderId), bytesField(8, Buffer.from(JSON.stringify({ text }))), field(10, time),
	]);
}
function groupFrame(convId, texts, { senderId } = {}) {
	const list = texts.map((t) => messageBytes(convId, t, { senderId }));
	const inner = bytesField(6, bytesField(301, Buffer.concat(list)));
	return { method: 'Network.webSocketFrameReceived', params: { requestId: 'sock', response: { payloadData: Buffer.concat([Buffer.from([0x42]), varint(inner.length), inner]).toString('base64') } } };
}

function makeChannel(logs = []) {
	return new DouyinChannel({
		db,
		host: { running: true, loggedIn: true, exclusive: async (_l, fn) => await fn(), browser: { events: [], eval: async () => [] } },
		getConfig: () => ({ enabled: true }),
		log: (level, msg) => logs.push({ level, msg }),
		onMessage: async () => ({ queued: true }),
		driver: { checkLogin: async () => true, list: async () => ({ ok: true, conversations: [] }) },
		pollRangeMs: [1000, 2000],
	});
}

// 真实进程里只有一个 channel 实例跨轮共享 parkedGroupPush —— 测试也必须共用一个，
// 否则 ① 攒在实例 A、② 用实例 B 永远取不到（第一版就这么红的）。
const sharedLogs = [];
const shared = makeChannel(sharedLogs);

const SENDER = '7000000000000000002'; // 群成员（不是 SELF）
const inboxTexts = () => db.prepare('SELECT payload FROM douyin_inbox ORDER BY id').all().map((r) => JSON.parse(r.payload).text);

test('① 群帧没游标：不入库、攒进 parkedGroupPush、记账 + 留痕', async () => {
	db.exec('DELETE FROM douyin_inbox');
	sharedLogs.length = 0;
	const ch = shared;
	ch.host.browser.events = [groupFrame(GROUP_CONV, ['群里第一句话'], { senderId: SENDER })];
	await ch.consumePushFrames();

	assert.deepEqual(inboxTexts(), [], '没游标不该入库（不能瞎编群名）');
	assert.ok(ch.parkedGroupPush?.size >= 1, '帧必须攒进 parkedGroupPush');
	assert.ok((ch.pushStats.parkedGroup ?? 0) >= 1, 'parkedGroup 计数要涨');
	assert.equal(ch.pushStats.droppedNoGroupCursor ?? 0, 0, '攒着不算丢，droppedNoGroupCursor 不该涨');
	assert.ok(sharedLogs.some((l) => /缺游标|攒着/.test(l.msg)), `要留痕（缺游标攒着），实际日志 ${JSON.stringify(sharedLogs.map(l => l.msg))}`);
});

test('② 群游标登记后：flush 把攒的帧补收入库', async () => {
	// 不清 inbox —— 沿用 ① 攒下的帧。先确认还攒着。
	const ch = shared;
	// 手工登记群游标（模拟轮询路读到了这个群、写出 {group:true, name, members, convId}）
	setKv(db, keyOf(GROUP_NAME), { name: GROUP_NAME, convId: GROUP_CONV, group: true, members: { [SENDER]: '群成员甲' }, window: [], readAt: 0 });
	// 触发一轮 consume（无新帧也要 flush —— 游标是轮询路写的）
	ch.host.browser.events = [];
	await ch.consumePushFrames();

	assert.ok(inboxTexts().includes('群里第一句话'), `游标登记后攒的帧必须补收入库，实际 ${JSON.stringify(inboxTexts())}`);
	assert.equal(ch.parkedGroupPush?.size ?? 0, 0, '补收后 parkedGroupPush 应清空');
});

test('③ 超时还学不到游标：真丢，记账 + 留痕', async () => {
	db.exec('DELETE FROM douyin_inbox');
	db.prepare("DELETE FROM kv WHERE key LIKE 'douyin.conv.%'").run();
	const ch = shared;
	ch.host.browser.events = [groupFrame(GROUP_CONV, ['这条会超时丢'], { senderId: SENDER })];
	await ch.consumePushFrames();
	assert.ok(ch.parkedGroupPush?.size >= 1, '先攒上');
	// 把攒帧的时间戳改成 11 分钟前（超过 PARKED_TTL_MS = 10 分钟）
	for (const e of ch.parkedGroupPush.values()) e.at = Date.now() - 11 * 60_000;
	ch.host.browser.events = [];
	await ch.consumePushFrames();
	assert.equal(ch.parkedGroupPush?.size ?? 0, 0, '超时该真丢、清空');
	assert.ok((ch.pushStats.droppedNoGroupCursor ?? 0) >= 1, '真丢要记 droppedNoGroupCursor');
	assert.ok(!inboxTexts().includes('这条会超时丢'), '超时丢弃的不该入库');
});

test('④ #382 裸 19 位群 convId：推送帧按群处理，登记游标后补收入库', async () => {
	db.exec('DELETE FROM douyin_inbox');
	db.prepare("DELETE FROM kv WHERE key LIKE 'douyin.conv.%'").run();
	shared.host.browser.events = [groupFrame(BARE_GROUP, ['裸号群推送'], { senderId: SENDER })];
	const noIdentityBefore = shared.pushStats.droppedNoIdentity ?? 0;
	await shared.consumePushFrames();
	assert.equal(shared.pushStats.droppedNoIdentity ?? 0, noIdentityBefore, '不能被当成「解不出身份的私信帧」丢掉');
	assert.ok(shared.parkedGroupPush?.size >= 1, '没有游标时要攒进群侧（说明已经认出是群）');
	// 登记群游标后下一轮补收 —— 和冒号式群走同一条路
	setKv(db, keyOf('裸号群'), { name: '裸号群', convId: BARE_GROUP, group: true, members: { [SENDER]: '群成员甲' }, window: [], readAt: 0 });
	shared.host.browser.events = [];
	await shared.consumePushFrames();
	assert.ok(inboxTexts().includes('裸号群推送'), `登记游标后必须补收入库，实际 ${JSON.stringify(inboxTexts())}`);
	assert.equal(shared.parkedGroupPush?.size ?? 0, 0, '补收后清空');
});

console.log('douyin-group-push-park: all assertions passed');
