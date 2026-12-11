/**
 * 抖音统一超时预算（B）：一轮只给一个 deadline，列表 / 逐会话读取 / 收尾都从里面扣。
 *
 * 以前：轮询锁 3 分钟，每个会话又各给 60 秒 ⇒ 5 个会话最坏 5 分钟，锁超时了读还在跑。
 * 现在走真实入口：
 *   · `DouyinChannel.pollInner(deadline)` 剩余预算不够就提前结束，并记 diag（带原因）；
 *   · `DouyinChannel.readConversation(item, budgetEnd)` 把「本轮剩余」传给驱动 / 硬超时，
 *     单条读取不再固定 60 秒。
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('douyin-poll-budget-');
const { openDatabase, setKv } = await import('../lib/db.js');
const { DouyinChannel } = await import('../lib/channels/douyin.js');

const db = openDatabase();
const SELF = '900001';
const PEER = '7000000000000000001';
const CONV = `0:1:${SELF}:${PEER}`;
setKv(db, 'douyin.selfUid', SELF);

const conversations = [
	{ name: 'A', unread: 1, time: '23:59', preview: 'a' },
	{ name: 'B', unread: 1, time: '23:59', preview: 'b' }
];

function makeChannel({ diag = [], read } = {}) {
	const reads = [];
	const ch = new DouyinChannel({
		db,
		host: { running: true, loggedIn: true, exclusive: async (_l, fn) => await fn() },
		getConfig: () => ({ enabled: true }),
		log: () => {}, onMessage: async () => ({ queued: true }),
		diag: { add: (...args) => diag.push(args) },
		driver: {
			checkLogin: async () => true,
			list: async () => ({ ok: true, conversations }),
			read: read ?? (async (name, opts) => { reads.push({ name, opts }); return { ok: true, convId: CONV, messages: [] }; })
		}
	});
	ch.lastCanaryAt = Date.now();
	ch.reads = reads;
	return ch;
}

{
	// ① 预算已经用完：一个会话都不开，记一条带原因的 diag
	const diag = [];
	const ch = makeChannel({ diag });
	setKv(db, 'douyin.bootstrapped', true);
	await ch.pollInner(Date.now() + 1);
	assert.equal(ch.reads.length, 0, '预算用完就不能再开会话');
	const entry = diag.find(([key]) => key === 'douyin-poll-budget');
	assert.ok(entry, '提前结束要记 diag，否则查不出「为什么这轮没读」');
	assert.equal(entry[1].skipped, 2, '要写清有几个会话被推到下一轮');
	assert.match(String(entry[1].reason), /预算/, '要带人话原因');
}

{
	// ② 单条读取的预算从本轮剩余里扣：剩 8 秒 → 驱动只拿到 ~3 秒（留 5 秒收尾余量）
	const ch = makeChannel();
	const before = Date.now();
	await ch.readConversation({ c: { time: '' }, name: 'A', key: 'budget-read', st: null, sig: 'new', unread: true }, before + 8000);
	const call = ch.reads[0];
	assert.ok(call, '应当真的调用了驱动读取');
	const budget = Number(call.opts.deadlineMs) - Date.now();
	assert.ok(budget >= 0 && budget <= 4000, `驱动截止时间要按剩余预算收紧（实际剩 ${budget}ms）`);
}

{
	// ③ 没有传预算（老调用方 / 测试直调）时保持原来的 60 秒
	const ch = makeChannel();
	await ch.readConversation({ c: { time: '' }, name: 'A', key: 'budget-default', st: null, sig: 'new', unread: true });
	const budget = Number(ch.reads[0].opts.deadlineMs) - Date.now();
	assert.ok(budget >= 50_000, `默认仍给约 55 秒（实际 ${budget}ms）`);
}

{
	// ④ 快路径耗掉的时间要从预算里扣：先花 1.5 秒再走驱动，驱动只能拿到剩下的 ~1.5 秒
	const ch = makeChannel();
	ch.readViaHttp = async () => { await new Promise((r) => setTimeout(r, 1500)); return null; };
	const before = Date.now();
	await ch.readConversation({ c: { time: '' }, name: 'A', key: 'budget-http', st: null, sig: 'new', unread: true }, before + 8000);
	const call = ch.reads[0];
	assert.ok(call, '快路径没结果时应当回落到驱动读取');
	const budget = Number(call.opts.deadlineMs) - (before + 1500);
	assert.ok(budget >= 0 && budget <= 2500, `快路径花掉 1.5 秒后驱动只剩 ~1.5 秒（实际 ${budget}ms）`);
}

{
	// ⑤ 预算充足：照常把该读的会话都读完，不记「预算用完」
	const diag = [];
	const ch = makeChannel({ diag });
	await ch.pollInner(Date.now() + 60_000);
	assert.equal(ch.reads.length, 2, '预算够时两个会话都要读');
	assert.equal(diag.some(([key]) => key === 'douyin-poll-budget'), false, '没超预算就不该记这条');
}

db.close();
console.log('douyin-poll-budget ok');