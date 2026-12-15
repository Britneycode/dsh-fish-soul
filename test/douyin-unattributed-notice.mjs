import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DouyinChannel } from '../lib/channels/douyin.js';
import { noteUnattributed, noteOwnershipBlocked } from '../lib/channels/douyin-cursor-ownership.js';
import { setKv, getKv } from '../lib/db.js';

const SELF = '900000000000000001';
const PEER = '900000000000000002';
const OTHER = '900000000000000004';
const PRIVATE_CONV = `0:1:${SELF}:${PEER}`;
const KEY = 'douyin.conv.candidate';

function world(read) {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const logs = [];
	const ch = new DouyinChannel({
		db, host: {}, getConfig: () => ({ groups: [] }), log: (_l, m) => logs.push(String(m)),
		driver: { read: read ?? (async () => ({ ok: true, convId: PRIVATE_CONV, messages: [] })) },
		onMessage: async () => ({ queued: true }),
	});
	setKv(db, 'douyin.selfUid', SELF);
	ch.pushStats = { stored: 0 };
	return { db, ch, logs };
}

const dm = (over = {}) => ({
	fromMe: false, seq: '1', text: '在吗', time: 1700000000000, senderId: PEER, convId: PRIVATE_CONV, ...over,
});
const unattr = (logs) => logs.filter((l) => l.includes('无法确定归属'));
const gapCount = (db) => db.prepare('SELECT COUNT(*) n FROM douyin_inbox_gap').get().n;
const inboxCount = (db, name) =>
	db.prepare('SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=?').get(`douyin:${name}`).n;
const readOnce = (ch, over = {}) => ch.readConversation(
	{ c: {}, name: '某人', key: KEY, st: null, sig: 'sig', unread: true, ...over },
);

// ────────────────────────────────────────────────────────────────────────────
// 「读不到确定的会话 ID」这一档：不入库（早就有）+ **额外**记一条「无法确定归属」
// ────────────────────────────────────────────────────────────────────────────

test('① 读不到会话 ID：不入库 + 一条「无法确定归属」+ 读失败记账（熔断/缺口）照旧', async () => {
	const { db, ch, logs } = world(async () => ({ ok: true, convId: '', messages: [dm()] }));
	try {
		await readOnce(ch);

		assert.equal(inboxCount(db, '某人'), 0, '拿不到会话 ID ⇒ 不许入库');
		assert.equal(getKv(db, KEY, null), null, '不许写游标');
		assert.equal(unattr(logs).length, 1, '要恰好一条「无法确定归属」的告警');
		assert.ok(/无法确定归属/.test(unattr(logs)[0]), '文案要写明「无法确定归属」');
		// ⚠️ 这一档**也是读失败**：熔断计数与缺口提示不能被「加告警」这件事改掉
		assert.equal(ch.readFailCount(KEY), 1, '读失败记账（熔断计数）照旧');
		assert.equal(gapCount(db), 1, '缺口提示（可能漏收）照旧');
	} finally { db.close(); }
});

test('② 10 分钟去重：连打两次只有 1 条告警（读失败记账照旧累加）', async () => {
	const { db, ch, logs } = world(async () => ({ ok: true, convId: '', messages: [dm()] }));
	try {
		await readOnce(ch);
		await readOnce(ch);

		assert.equal(unattr(logs).length, 1, '10 分钟内同一会话同一档只喊一次');
		assert.equal(ch.readFailCount(KEY), 2, '两次都是读失败 ⇒ 熔断计数照旧累加（去重只管告警）');
		assert.equal(inboxCount(db, '某人'), 0, '还是不许入库');
	} finally { db.close(); }
});

test('③ 会话 ID 与已验证目标不符（读到了别的会话）：同样记一条「无法确定归属」', async () => {
	const { db, ch, logs } = world(async () => ({ ok: true, convId: `0:1:${SELF}:${OTHER}`, messages: [dm()] }));
	try {
		await readOnce(ch, { st: { convId: PRIVATE_CONV, identity: `douyin:${PEER}` } });

		assert.equal(inboxCount(db, '某人'), 0, '对不上已验证目标 ⇒ 不许入库');
		assert.equal(unattr(logs).length, 1, '这一档也要记「无法确定归属」');
		assert.equal(ch.readFailCount(KEY), 1, '读失败记账照旧');
	} finally { db.close(); }
});

test('④ 模块口径：同一会话 10 分钟只喊一次，不同会话各喊一次', () => {
	const logs = [];
	const ctx = { log: (_l, m) => logs.push(String(m)) };

	noteUnattributed(ctx, 'k1', '某人', '拿不到会话 ID');
	noteUnattributed(ctx, 'k1', '某人', '拿不到会话 ID');
	assert.equal(logs.length, 1, '同一会话 10 分钟内只喊一次');
	assert.ok(/无法确定归属/.test(logs[0]), '文案要写明「无法确定归属」');

	noteUnattributed(ctx, 'k2', '别人', '拿不到会话 ID');
	assert.equal(logs.length, 2, '不同会话各喊各的（去重按会话，不是全局）');
	assert.doesNotThrow(() => noteUnattributed(null, 'k3', '某人', '拿不到会话 ID'), '没有 ctx 也不能抛');
});

test('⑤ 两档互不挤掉：同一会话先「归属对不上」再「无法确定归属」，两条都在（反序也要两条）', () => {
	// 🔴 这一组守的是「两档共用同一张去重表、只靠 key 前缀区分」那个前提：
	//    去掉前缀 ⇒ 两档互相挤掉 ⇒ 主人要的「无法确定归属」整条消失，而别的测试照样全绿。
	const blocked = (l) => l.includes('归属对不上');
	const unattrd = (l) => l.includes('无法确定归属');
	for (const order of ['先blocked', '先unattributed']) {
		const logs = [];
		const ctx = { log: (_l, m) => logs.push(String(m)) };
		if (order === '先blocked') {
			noteOwnershipBlocked(ctx, 'k1', '某人', '理由');
			noteUnattributed(ctx, 'k1', '某人', '拿不到会话 ID');
		} else {
			noteUnattributed(ctx, 'k1', '某人', '拿不到会话 ID');
			noteOwnershipBlocked(ctx, 'k1', '某人', '理由');
		}
		assert.equal(logs.length, 2, `${order}：两条告警都要在（不能互相挤掉）`);
		assert.equal(logs.filter(blocked).length, 1, `${order}：「归属对不上」那条要在`);
		assert.equal(logs.filter(unattrd).length, 1, `${order}：「无法确定归属」那条要在`);
	}
});

test('⑥ 群游标污染（游标挂着单聊形状）却读到单聊会话：也有一条「无法确定归属」告警', async () => {
	// 这一支与 ①（拿不到会话 ID / 与已验证目标不符）是**不同的 code path**：
	// 读到的会话 ID 确定不了归属，但文案原文只有「群聊游标未恢复」⇒ 主人按字面查会漏掉它。
	const { db, ch, logs } = world(async () => ({ ok: true, convId: PRIVATE_CONV, messages: [dm()] }));
	try {
		await readOnce(ch, { st: { group: true, convId: PRIVATE_CONV } });

		assert.equal(unattr(logs).length, 1, '这一档也要记「无法确定归属」');
		assert.ok(/无法确定归属/.test(unattr(logs)[0]), '文案要写明「无法确定归属」');
		assert.ok(/群聊游标仍指向单聊会话/.test(unattr(logs)[0]), '文案要钉住 reason「群聊游标仍指向单聊会话」（不能只断言条数）');
		// ⚠️ 只加日志，不改行为：熔断 / 缺口 / 不入库全部照旧
		assert.equal(ch.readFailCount(KEY), 1, '读失败记账（熔断计数）照旧');
		assert.equal(gapCount(db), 1, '缺口提示（可能漏收）照旧');
		assert.equal(inboxCount(db, '某人'), 0, '还是不许入库');
	} finally { db.close(); }
});
