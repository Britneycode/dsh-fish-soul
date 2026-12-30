/**
 * #518-D：抖音读私信轮询在会话间让锁，避免 180s 轮询持续霸占浏览器锁饿死 priority-10 发私信。
 *
 * 覆盖：
 *   ① DouyinHost.hasHigherPriority(priority) 的空队列 / 低优先级 / 同优先级 / 高优先级 / 僵尸拒绝边界；
 *   ② 真实 DouyinChannel + DouyinHost：读会话 #1 期间入队发私信（priority 10）⇒ #1 结束后立刻放锁先发，
 *      #2/#3 推到下一轮并因 readAt 轮转优先读到；
 *   ③ 列表阶段入队发私信 ⇒ 在读 #1 之前立刻让锁（reads: 0）；
 *   ④ 没有更高优先级任务（含同优先级读私信 / 低优先级刷视频排队）⇒ 本轮正常读完所有会话，不提前让锁；
 *   ⑤ 读会话 #1 抛错 ⇒ 仍正常释放锁并唤醒等待中的发私信。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rmSync } from 'node:fs';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('issue-518-poll-yield-');
process.env.DSH_HOME = home;
const { openDatabase, setKv } = await import('../lib/db.js');
const { DouyinChannel, DouyinHost } = await import('../lib/channels/douyin.js');

const SELF = '900001';
const CONVS = {
	A: `0:1:${SELF}:7000000000000000001`,
	B: `0:1:${SELF}:7000000000000000002`,
	C: `0:1:${SELF}:7000000000000000003`,
};
const CONV_LIST = Object.keys(CONVS).map((name) => ({ name, unread: 1, time: '23:59', preview: `msg-${name}` }));

const keepAlive = setInterval(() => {}, 1000);
test.after(() => {
	clearInterval(keepAlive);
	rmSync(home, { recursive: true, force: true });
});

function openCleanDb() {
	const db = openDatabase();
	db.prepare("DELETE FROM kv WHERE key LIKE 'douyin.%'").run();
	return db;
}

function makeHost(db) {
	const host = new DouyinHost({ db, getConfig: () => ({ enabled: true, window: 'visible' }), log: () => {} });
	host.state = 'running';
	host.loggedIn = true;
	host.browser = { isAlive: () => true };
	host.tidyWindow = async () => false;
	return host;
}

function makeChannel({ db, host, driver, diag = [] }) {
	const ch = new DouyinChannel({
		db,
		host,
		typingMs: [1, 1],
		getConfig: () => ({ enabled: true }),
		log: () => {},
		onMessage: async () => ({ queued: true }),
		diag: { add: (...args) => diag.push(args) },
		driver,
	});
	ch.lastCanaryAt = Date.now();
	ch.consumePushFrames = async () => {};
	return ch;
}

test('DouyinHost.hasHigherPriority 严格比较优先级且不误报僵尸拒绝', async () => {
	const db = openCleanDb();
	const host = makeHost(db);
	try {
		assert.equal(host.hasHigherPriority(5), false, '空队列返回 false');

		let releaseHolder;
		const holderGate = new Promise((r) => { releaseHolder = r; });
		const holder = host.exclusive('占位', async () => { await holderGate; });

		const pLow = host.exclusive('刷视频', async () => 'low');
		assert.equal(host.hasHigherPriority(5), false, 'priority-0 不高于 5');
		assert.equal(host.hasHigherPriority(undefined), false, 'undefined 按 0 处理，priority-0 不高于 0');

		const pSame = host.exclusive('读私信', async () => 'same');
		assert.equal(host.hasHigherPriority(5), false, '同优先级（5）不抢占 5');
		assert.equal(host.hasHigherPriority(undefined), true, 'priority-5 高于 0');

		const pHigh = host.exclusive('发私信', async () => 'high');
		assert.equal(host.hasHigherPriority(5), true, 'priority-10 高于 5');
		assert.equal(host.hasHigherPriority(10), false, 'priority-10 不高于自身 10');

		releaseHolder();
		await Promise.all([holder, pLow, pSame, pHigh]);
		assert.equal(host.hasHigherPriority(5), false, '队列清空后恢复 false');

		// 僵尸任务期间写类任务直接拒绝、不入队，hasHigherPriority 不能误报为 true
		let finishZombie;
		const zombieGate = new Promise((r) => { finishZombie = r; });
		const zombie = host.exclusive('读私信', async () => { await zombieGate; }, { maxMs: 20, abandonAfterMs: 20 });
		zombie.catch(() => {});
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(host._zombieCount, 1);
		await assert.rejects(() => host.exclusive('发私信', async () => 'nope'), /超时未收尾|拒绝/);
		assert.equal(host.hasHigherPriority(5), false, '被拒绝的写任务不应留在队列里');
		finishZombie();
		await zombie.catch(() => {});
		await new Promise((r) => setTimeout(r, 20));
	} finally {
		db.close();
	}
});

test('读会话 #1 期间入队发私信：#1 完立刻让锁发私信，其余会话下一轮轮转读到', async () => {
	const db = openCleanDb();
	setKv(db, 'douyin.selfUid', SELF);
	setKv(db, 'douyin.bootstrapped', true);
	const host = makeHost(db);
	const events = [];
	const diag = [];
	let sendPromise = null;
	let pollReads = [];

	const ch = makeChannel({
		db,
		host,
		diag,
		driver: {
			checkLogin: async () => true,
			list: async () => ({ ok: true, conversations: CONV_LIST }),
			read: async (name) => {
				events.push(`read:start:${name}`);
				pollReads.push(name);
				if (name === 'A' && !sendPromise) {
					events.push('send:enqueue');
					sendPromise = ch.send('A', [{ type: 'text', text: '马上回' }], CONVS.A);
					await new Promise((r) => setTimeout(r, 10));
				}
				events.push(`read:end:${name}`);
				return { ok: true, convId: CONVS[name], messages: [] };
			},
			sendText: async (name, text) => {
				events.push(`send:start:${name}:${text}`);
				await new Promise((r) => setTimeout(r, 5));
				events.push(`send:end:${name}`);
				return { ok: true, verified: true };
			},
			backToList: async () => true,
		},
	});

	try {
		await ch.pollOnce();
		assert.ok(sendPromise, '读 #1 时应当已经入队了发私信');
		const sendRes = await sendPromise;
		assert.equal(sendRes.ok, true, '发私信应成功发出');
		assert.equal(sendRes.delivered, true);

		assert.deepEqual(pollReads, ['A'], '入队发私信后本轮不得继续读 B/C');
		const readAEnd = events.indexOf('read:end:A');
		const sendStart = events.indexOf('send:start:A:马上回');
		assert.ok(readAEnd >= 0 && sendStart > readAEnd, `发私信必须在 read A 完成后立刻运行（实际：${events.join(' -> ')}）`);

		const yieldEntry = diag.find(([k]) => k === 'douyin-poll-yield');
		assert.ok(yieldEntry, '提前让锁应记录 douyin-poll-yield 诊断条目');
		assert.equal(yieldEntry[1].reads, 1);
		assert.equal(yieldEntry[1].skipped, 2);

		// 下一轮没有高优先级任务：B、C 的 readAt 为 0，应当优先于已读过的 A 被读完
		pollReads = [];
		await ch.pollOnce();
		assert.deepEqual(pollReads.slice(0, 2), ['B', 'C'], '未读到的 B/C 应在下一轮排到最前');
		assert.deepEqual(pollReads, ['B', 'C', 'A'], '没有高优先级任务时本轮读完所有会话');
	} finally {
		db.close();
	}
});

test('列表阶段入队发私信：在读 #1 之前立刻让锁', async () => {
	const db = openCleanDb();
	setKv(db, 'douyin.selfUid', SELF);
	setKv(db, 'douyin.bootstrapped', true);
	const host = makeHost(db);
	const events = [];
	const diag = [];
	let sendPromise = null;

	const ch = makeChannel({
		db,
		host,
		diag,
		driver: {
			checkLogin: async () => true,
			list: async () => {
				events.push('list');
				sendPromise = ch.send('A', [{ type: 'text', text: '先发' }], CONVS.A);
				await new Promise((r) => setTimeout(r, 10));
				return { ok: true, conversations: CONV_LIST };
			},
			read: async (name) => {
				events.push(`read:${name}`);
				return { ok: true, convId: CONVS[name], messages: [] };
			},
			sendText: async (name) => {
				events.push(`send:${name}`);
				return { ok: true, verified: true };
			},
			backToList: async () => true,
		},
	});

	try {
		await ch.pollOnce();
		const sendRes = await sendPromise;
		assert.equal(sendRes.ok, true);
		assert.deepEqual(events, ['list', 'send:A'], `列表阶段已有发私信等待时应跳过读会话直接让锁（实际：${events.join(' -> ')}）`);
		const yieldEntry = diag.find(([k]) => k === 'douyin-poll-yield');
		assert.ok(yieldEntry);
		assert.equal(yieldEntry[1].reads, 0);
		assert.equal(yieldEntry[1].skipped, 3);
	} finally {
		db.close();
	}
});

test('无高优先级任务（含同级读私信与低级刷视频等待）时本轮正常读完所有会话', async () => {
	const db = openCleanDb();
	setKv(db, 'douyin.selfUid', SELF);
	setKv(db, 'douyin.bootstrapped', true);
	const host = makeHost(db);
	const events = [];
	const diag = [];
	let waiters = [];

	const ch = makeChannel({
		db,
		host,
		diag,
		driver: {
			checkLogin: async () => true,
			list: async () => ({ ok: true, conversations: CONV_LIST }),
			read: async (name) => {
				events.push(`read:${name}`);
				if (name === 'A') {
					waiters = [
						host.exclusive('刷视频', async () => { events.push('wait:browse'); }),
						host.exclusive('读私信', async () => { events.push('wait:poll'); }),
					];
					await new Promise((r) => setTimeout(r, 10));
				}
				return { ok: true, convId: CONVS[name], messages: [] };
			},
		},
	});

	try {
		await ch.pollOnce();
		await Promise.all(waiters);
		assert.deepEqual(events, ['read:A', 'read:B', 'read:C', 'wait:poll', 'wait:browse'], '同级/低级任务不得打断本轮读取，且完成后按优先级出队');
		assert.equal(diag.some(([k]) => k === 'douyin-poll-yield'), false, '不应误记提前让锁');
	} finally {
		db.close();
	}
});

test('读会话 #1 抛错时仍释放锁并唤醒等待中的发私信', async () => {
	const db = openCleanDb();
	setKv(db, 'douyin.selfUid', SELF);
	setKv(db, 'douyin.bootstrapped', true);
	const host = makeHost(db);
	const events = [];
	let sendPromise = null;

	const ch = makeChannel({
		db,
		host,
		driver: {
			checkLogin: async () => true,
			list: async () => ({ ok: true, conversations: CONV_LIST }),
			read: async (name) => {
				events.push(`read:start:${name}`);
				if (name === 'A') {
					sendPromise = ch.send('A', [{ type: 'text', text: '容错发送' }], CONVS.A);
					await new Promise((r) => setTimeout(r, 10));
					events.push('read:throw:A');
					throw new Error('模拟读异常');
				}
				return { ok: true, convId: CONVS[name], messages: [] };
			},
			sendText: async (name) => {
				events.push(`send:${name}`);
				return { ok: true, verified: true };
			},
			backToList: async () => true,
		},
	});

	try {
		await ch.pollOnce();
		assert.match(ch.lastError, /模拟读异常/);
		const sendRes = await sendPromise;
		assert.equal(sendRes.ok, true, '读抛错后发私信仍应拿到锁并成功');
		assert.deepEqual(events, ['read:start:A', 'read:throw:A', 'send:A'], `抛错后必须放锁唤醒发私信且不读 B/C（实际：${events.join(' -> ')}）`);
	} finally {
		db.close();
	}
});
