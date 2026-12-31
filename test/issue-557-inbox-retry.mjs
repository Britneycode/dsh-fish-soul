// #557：抖音「待核实」重试会带着同一 messageId 再进 onDouyinMessage / onDouyinGroupMessage。
// 进程内 seen Set 已经记过，不能再判「重复消息」把行标回 done；_inboxRetry 必须能绕过。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-issue-557-');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');

const db = openDatabase();
const PEER = '7000000000000000001';
const MEMBER = '551122334455667788';

function makeGw({ group = false } = {}) {
	const config = {
		qq: { enabled: true }, masterQqUin: '123', tools: { sessionAllow: 'all' },
		douyin: {
			enabled: true, masterName: '主人', autoReply: true, groupReply: true,
			masterUid: group ? `douyin:${MEMBER}` : `douyin:${PEER}`,
			allowList: [], replyAll: true, replyWindowMinutes: 120
		}
	};
	const gw = new ChatGateway({
		ctx: { get: () => undefined }, db, clock: { now: () => Date.now() },
		getConfig: () => config, log: () => {}, channel: { connected: true },
		douyin: { connected: true, send: async () => ({ ok: true, delivered: true }) },
		soul: { memorizeUnanswered: () => {}, recallInfo: () => ({ memories: [], at: 0, unknown: false }) }
	});
	const enqueued = [];
	gw.enqueue = (...args) => { enqueued.push(args); return { queued: true }; };
	return { gw, enqueued };
}

function privateMsg(extra = {}) {
	return {
		channelId: `douyin:${PEER}`, userId: `douyin:${PEER}`, nickname: '某人',
		text: '在吗', messageId: 'retry-1', timeMs: Date.now(), convId: `0:1:900001:${PEER}`,
		...extra
	};
}

function groupMsg(extra = {}) {
	return {
		channelId: 'douyin-group:测试群', userId: `douyin:${MEMBER}`, nickname: '国服玉环',
		peerName: '测试群', chatType: 'group', text: '有人一起玩吗', messageId: 'g-retry-1',
		timeMs: Date.now(),
		...extra
	};
}

test('私信：同一 messageId 第二次仍判重复；带 _inboxRetry 则继续处理并剥掉标记', async () => {
	const { gw, enqueued } = makeGw();
	const first = await gw.onDouyinMessage(privateMsg());
	assert.equal(first?.queued, true, JSON.stringify(first));
	assert.equal(enqueued.length, 1);

	const dup = await gw.onDouyinMessage(privateMsg());
	assert.deepEqual(dup, { done: true, review: '重复消息' });
	assert.equal(enqueued.length, 1);

	const retryMsg = privateMsg({ _inboxRetry: true });
	const retry = await gw.onDouyinMessage(retryMsg);
	assert.equal(retry?.queued, true, JSON.stringify(retry));
	assert.equal(enqueued.length, 2);
	assert.equal('_inboxRetry' in retryMsg, false, '处理前必须删掉 _inboxRetry，避免漏进后续逻辑');
});

test('群消息：同一 messageId 第二次仍判重复；带 _inboxRetry 则继续处理', async () => {
	const { gw, enqueued } = makeGw({ group: true });
	const first = await gw.onDouyinGroupMessage(groupMsg());
	assert.equal(first?.queued, true, JSON.stringify(first));
	assert.equal(enqueued.length, 1);

	const dup = await gw.onDouyinGroupMessage(groupMsg());
	assert.deepEqual(dup, { done: true, review: '重复消息' });
	assert.equal(enqueued.length, 1);

	const retryMsg = groupMsg({ _inboxRetry: true });
	const retry = await gw.onDouyinGroupMessage(retryMsg);
	assert.equal(retry?.queued, true, JSON.stringify(retry));
	assert.equal(enqueued.length, 2);
	assert.equal(retryMsg._inboxRetry, undefined);
});

test('_inboxRetry 不是 true 时不能绕过判重', async () => {
	const { gw, enqueued } = makeGw();
	await gw.onDouyinMessage(privateMsg({ messageId: 'strict-1' }));
	const again = await gw.onDouyinMessage(privateMsg({ messageId: 'strict-1', _inboxRetry: 'yes' }));
	assert.deepEqual(again, { done: true, review: '重复消息' });
	assert.equal(enqueued.length, 1);
});

test('端到端接线：DouyinInbox.resolve(retry) → drainInbox → onDouyinMessage 真正重新入队', async () => {
	const { DouyinChannel } = await import('../lib/channels/douyin.js');
	const { gw, enqueued } = makeGw();
	const ch = new DouyinChannel({
		db,
		host: { running: true, paused: false, loggedIn: true },
		getConfig: () => ({ enabled: true, autoReply: true }),
		onMessage: (m) => gw.onDouyinMessage(m)
	});
	const m = privateMsg({ messageId: 'e2e-retry-1' });
	ch.inbox.record('douyin.conv.e2e', { name: '某人', convId: m.convId, identity: m.userId }, [m], null);
	await ch.drainInbox();
	assert.equal(enqueued.length, 1, '首次入队成功');
	const rowId = db.prepare("SELECT id FROM douyin_inbox WHERE message_id = 'e2e-retry-1'").get().id;
	ch.inbox.settle([rowId], false, '回复没发出去：模拟失败');
	assert.equal(db.prepare('SELECT status FROM douyin_inbox WHERE id = ?').get(rowId).status, 'unknown');

	assert.equal(ch.inbox.resolve(rowId, 'retry'), true);
	await ch.drainInbox();
	assert.equal(enqueued.length, 2, '点重试后必须再次真正入队，不能被 seen 判成重复消息直接 done');
	assert.equal(db.prepare('SELECT status FROM douyin_inbox WHERE id = ?').get(rowId).status, 'processing');
});
