/**
 * #337 现象一：发多段私信时「进不去会话」必须 fail-fast，不能逐段重试干等 7 分钟。
 *
 * 背景：send() 对每段调 sendText → ensureTargetChat → enterChat（内部还重试 3 次）。
 * 进不去会话是结构性失败 —— 第一段进不去，后面每段必然也进不去，但旧代码不中断，
 * 12 段 × 每段 3 次重试 ≈ 7 分钟，用户看到「发不出去却干等」。
 *
 * 判据：第一段返回「进不去会话」类错误 ⇒ 立即放弃整轮，后续段不再调驱动。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const { DouyinChannel } = await import('../lib/channels/douyin.js');
const { cannotEnterChat } = await import('../lib/channels/douyin-pure.js');

// ⚠️ 明显假的 uid：仓库公开，真实 uid 提交后不可撤回
const SELF = '1234567890123456789';
const PEER = '9876543210987654321';
const CONV = `0:1:${SELF}:${PEER}`;

// CI 4 vCPU 被真启 Chromium 的套件抢满时，事件循环认为没事可做直接结束，
// 本测试的 await 永不 resolve（unref timer 挡不住）。挂一个非 unref 的
// keep-alive 钉住事件循环，让结论只取决于代码逻辑（同 douyin-send-target.mjs）。
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

// ── ① cannotEnterChat 纯函数判据 ───────────────────────────────────────────
test('cannotEnterChat：进不去会话类错误判 true', () => {
	for (const e of [
		'进不去「某人」的会话', '进不去会话', '进不去会话（无法触发接口）',
		'打不开私信面板', '确认不了当前会话的身份（拿不到会话 ID），不敢发',
		'当前会话不是目标会话（期望 0:1:a:b，实际 0:1:a:c）',
	]) assert.equal(cannotEnterChat(e), true, `「${e}」应判为进不去会话`);
});

test('cannotEnterChat：风控吞消息 / 普通错误不中断后续段', () => {
	for (const e of [
		'', undefined, null, '网络超时', 'CDP 断了', '消息没在列表里回读到，可能被风控吞了',
		'图片不存在：/x.png', '找不到上传图片的按钮',
	]) assert.equal(cannotEnterChat(e), false, `「${e}」不该触发 fail-fast`);
});

// ── ② send() 端到端：第一段进不去 ⇒ 后续段不再调驱动 ────────────────────────
function makeChannel({ sendTextImpl }) {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const calls = { sendText: 0, exclusive: [] };
	const host = {
		running: true, paused: false, state: 'running', loggedIn: true,
		exclusive: async (label, fn) => { calls.exclusive.push(label); return await fn(); },
	};
	const driver = {
		sendText: async (...a) => { calls.sendText++; return sendTextImpl(...a); },
		sendImage: async () => ({ ok: true, verified: true }),
		sendEmoji: async () => ({ ok: true, verified: true }),
		backToList: async () => true,
	};
	const ch = new DouyinChannel({ host, db, getConfig: () => ({ enabled: true }), log: () => {}, driver, typingMs: [0, 0] });
	return { ch, calls, db };
}

test('第一段就「进不去会话」：整轮立即放弃，12 段只调 1 次驱动', async () => {
	const { ch, calls, db } = makeChannel({
		sendTextImpl: async () => ({ ok: false, error: '进不去「某人」的会话' }),
	});
	const parts = Array.from({ length: 12 }, (_, i) => ({ type: 'text', text: `第${i + 1}段` }));
	const r = await ch.send('某人', parts, CONV);
	assert.equal(r.ok, false);
	assert.equal(calls.sendText, 1, `进不去会话必须 fail-fast：12 段只该尝试第 1 段，实际调了 ${calls.sendText} 次`);
	assert.equal(r.parts.length, 1, '只有第一段有结果');
	db.close();
});

test('普通失败（风控吞/网络错）不 fail-fast：后续段照常尝试', async () => {
	const { ch, calls, db } = makeChannel({
		sendTextImpl: async () => ({ ok: false, error: '网络超时' }),
	});
	const parts = Array.from({ length: 3 }, (_, i) => ({ type: 'text', text: `第${i + 1}段` }));
	const r = await ch.send('某人', parts, CONV);
	assert.equal(r.ok, false);
	assert.equal(calls.sendText, 3, `非结构性失败不该中断：3 段都该尝试，实际 ${calls.sendText} 次`);
	db.close();
});

test('前段成功、中段才进不去：成功段保留，进不去后不再试', async () => {
	let n = 0;
	const { ch, calls, db } = makeChannel({
		sendTextImpl: async () => { n++; return n <= 2 ? { ok: true, verified: true } : { ok: false, error: '打不开私信面板' }; },
	});
	const parts = Array.from({ length: 5 }, (_, i) => ({ type: 'text', text: `第${i + 1}段` }));
	const r = await ch.send('某人', parts, CONV);
	assert.equal(r.ok, false, '有一段没成功，整轮 ok=false');
	assert.equal(calls.sendText, 3, `前 2 段成功 + 第 3 段进不去后中断，实际调了 ${calls.sendText} 次`);
	assert.equal(r.delivered, true, '前两段已回读到，delivered 仍是 true');
	db.close();
});

console.log('douyin-send-failfast: all assertions passed');
