/**
 * verifySent 接到 outbox 补发之前（C）。
 *
 * 三种结果各自的行为（走真实入口 `Outbox.flush`）：
 *   found   → 标成已送达，不重发
 *   absent  → 才允许重发
 *   unknown → 保持待核实、不重发，并记 warn
 * 这一步的目标是「绝不重复发送」：found / unknown 都必须零发送。
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('outbox-verify-');
const { DatabaseSync } = await import('node:sqlite');
const { Outbox } = await import('../lib/outbox.js');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');

const CONV = '0:1:1234567890123456789:9876543210987654321';

function makeBox(verdict) {
	const db = new DatabaseSync(':memory:');
	const sends = [];
	const verified = [];
	const logs = [];
	const box = new Outbox({
		db,
		channel: { connected: true, send: async (_cid, _segs, _convId) => { sends.push(_cid); return 'mid'; } },
		windowMs: () => 10 * 60_000,
		verify: typeof verdict === 'function' ? verdict : async () => verdict,
		onVerified: (item, state) => verified.push([item.channel_id, state]),
		log: (level, msg) => logs.push([level, msg])
	});
	db.prepare(`INSERT INTO outbox (channel_id, title, segs, text, next_at, created_at, last_error, conv_id, status, attempts)
		VALUES ('douyin:某人', '某人', ?, '在吗', 0, ?, '', ?, 'queued', 0)`)
		.run(JSON.stringify([{ type: 'text', data: { text: '在吗' } }]), Date.now(), CONV);
	return { db, box, sends, verified, logs };
}

{
	// found：已经发出去了 → 标成已送达，绝不能重发
	const { db, box, sends, verified } = makeBox({ state: 'found', messageId: '1' });
	await box.flush({ force: true });
	assert.equal(sends.length, 0, 'found 时绝不能重发（否则对方收到两遍）');
	assert.equal(db.prepare('SELECT status FROM outbox').get().status, 'sent', '要标成已送达');
	assert.deepEqual(verified, [['douyin:某人', 'found']], '要通知界面「已送达」');
	box.stop(); db.close();
}

{
	// absent：会话里确实没有 → 允许重发
	const { db, box, sends } = makeBox({ state: 'absent' });
	await box.flush({ force: true });
	assert.deepEqual(sends, ['douyin:某人'], 'absent 才允许重发');
	assert.equal(db.prepare('SELECT status FROM outbox').get().status, 'sent');
	box.stop(); db.close();
}

{
	// unknown：核不出来 → 保持待核实，不重发，并记 warn
	const { db, box, sends, verified, logs } = makeBox({ state: 'unknown', reason: '会话里一条消息都没读到' });
	await box.flush({ force: true });
	assert.equal(sends.length, 0, 'unknown 时绝不能重发');
	assert.equal(db.prepare('SELECT status FROM outbox').get().status, 'unknown', '保持待核实');
	assert.deepEqual(verified, [['douyin:某人', 'unknown']]);
	assert.ok(logs.some(([level, msg]) => level === 'warn' && /保持待核实/.test(msg)), '要记一条 warn 说明为什么不重发');
	box.stop(); db.close();
}

{
	// 核验本身抛错：按 unknown 处理（绝不因为核验崩了就重发）
	const { db, box, sends } = makeBox(async () => { throw new Error('CDP 断了'); });
	await box.flush({ force: true });
	assert.equal(sends.length, 0, '核验抛错不能变成重发');
	assert.equal(db.prepare('SELECT status FROM outbox').get().status, 'unknown');
	box.stop(); db.close();
}

{
	// QQ / B站：verify 返回 null → 原来的重发逻辑不变
	const { db, box, sends } = makeBox(null);
	await box.flush({ force: true });
	assert.equal(sends.length, 1, '没有核验手段的平台照旧重发');
	box.stop(); db.close();
}

{
	// 网关接线：只有抖音行才去调通道的 verifySent，且把 convId / 正文 / 发送时间带齐
	const db = openDatabase();
	const calls = [];
	const gw = new ChatGateway({
		ctx: { get: () => undefined }, db, clock: { now: () => Date.now() },
		getConfig: () => ({}), log: () => {}, channel: { connected: true },
		douyin: {
			connected: true,
			verifySent: async (...args) => { calls.push(args); return { state: 'absent' }; },
			send: async () => ({ ok: true, delivered: true, parts: [] })
		},
		soul: { memorizeUnanswered: () => {}, recallInfo: () => ({ memories: [], at: 0, unknown: false }) }
	});
	await gw.outbox.verify({ channel_id: 'douyin:某人', conv_id: CONV, text: '在吗', created_at: 1234 });
	assert.deepEqual(calls[0], ['某人', CONV, '在吗', 1234], '网关要把核验参数带齐');
	assert.equal(await gw.outbox.verify({ channel_id: 'private:1', conv_id: CONV, text: '在吗', created_at: 1234 }), null, 'QQ 行不核验');
	assert.equal(await gw.outbox.verify({ channel_id: 'douyin:某人', conv_id: CONV, text: '[图片]', created_at: 1234 }), null, '图片占位符没法按文字核验');
	gw.outbox.stop();
	db.close();
}

console.log('outbox-verify-sent ok');