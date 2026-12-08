/**
 * DouyinChannel.verifySent：发送结果 unknown 时的只读回读核验（issue #306 Fix 2）。
 *
 * 背景：outbox 对发送失败分类 retry / unknown，unknown 不再重发 —— 但 unknown 里有
 * 一类是「其实发出去了，只是回读探针没数到」（被风控吞 / isFromMe 判不出）。
 * 补发前需要通道提供 verifySent 核实：找到了就别补，否则同一条发两遍。
 *
 * 契约（只读，绝不写、绝不重发）：
 *   · host 没在跑            → unknown（不是 absent！没读到 ≠ 没发到）
 *   · 正文归一化后为空        → unknown（空串 includes 空串恒真，不能拿它当证据）
 *   · 读失败 / 异常           → unknown
 *   · 会话身份对不上          → unknown（读到的可能根本不是那个会话，不能按 absent 误报补发）
 *   · 只在 fromMe === true 的消息里比（三态 null 跳过：认不出谁发的不能当自己发的证据）
 *   · 命中                   → found（带 messageId）
 *   · 读成功但没命中          → absent
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const { DouyinChannel } = await import('../lib/channels/douyin.js');

// ⚠️ 明显假的 uid：仓库公开，真实 uid 提交后不可撤回
const SELF = '1234567890123456789';
const PEER = '9876543210987654321';
const CONV = `0:1:${PEER}:${SELF}`;

/**
 * 造一个 DouyinChannel：host 是假的（running + exclusive 直调 fn + spy 记录锁名），
 * driver.read 由场景参数决定返回什么。db 用内存库（channel 构造要摸 kv）。
 */
function makeChannel({ running = true, readResult, readThrows = null }) {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const calls = { read: [], exclusive: [], sendText: 0 };
	const host = {
		running,
		paused: false,
		state: 'running',
		loggedIn: true,
		exclusive: async (label, fn) => { calls.exclusive.push(label); return await fn(); },
	};
	const driver = {
		read: async (name, opts) => {
			calls.read.push({ name, opts });
			if (readThrows) throw readThrows;
			return readResult;
		},
		// 🔴 verifySent 绝不能碰写路径：下面这些只要被调到就记数，测试断言它们恒 0
		sendText: async () => { calls.sendText++; return { ok: true }; },
		sendImage: async () => { calls.sendText++; return { ok: true }; },
		sendEmoji: async () => { calls.sendText++; return { ok: true }; },
	};
	const ch = new DouyinChannel({ host, db, getConfig: () => ({ enabled: true }), log: () => {}, driver });
	return { ch, calls, db };
}

test('host 没在跑 → unknown，且根本没去读', async () => {
	const { ch, calls, db } = makeChannel({ running: false });
	const r = await ch.verifySent('某人', CONV, '在吗', Date.now());
	assert.equal(r.state, 'unknown');
	assert.match(r.reason, /没在运行/);
	assert.equal(calls.read.length, 0, '浏览器没跑时不能去读');
	db.close();
});

test('正文归一化后只剩标点/空白 → unknown（空串不能当命中证据）', async () => {
	const { ch, db } = makeChannel({ readResult: { ok: true, convId: CONV, messages: [{ fromMe: true, text: '，。！' }] } });
	const r = await ch.verifySent('某人', CONV, '，。！ ', 0);
	assert.equal(r.state, 'unknown');
	assert.match(r.reason, /为空/);
	db.close();
});

test('读到会话、自己发的消息里有这条正文 → found 带 messageId（seq）', async () => {
	const now = Date.now();
	const { ch, calls, db } = makeChannel({
		readResult: {
			ok: true, convId: CONV,
			messages: [
				{ fromMe: false, text: '你先睡', time: now - 1000, seq: '279' },
				{ fromMe: true, text: '在吗，刚看到', time: now, seq: '280' },
			],
		},
	});
	const r = await ch.verifySent('某人', CONV, '在吗，刚看到', now - 500);
	assert.equal(r.state, 'found');
	assert.equal(r.messageId, '280');
	assert.deepEqual(calls.exclusive, ['回读核验'], '要跟轮询抢同一把浏览器锁');
	assert.equal(calls.read.length, 1);
	assert.equal(calls.read[0].opts.expectConvId, CONV, '读的时候要把期望会话 ID 带给驱动');
	assert.equal(calls.read[0].opts.minCacheAt, now - 500, 'sinceMs > 0 时必须带 minCacheAt，绕过 8 秒陈旧读缓存防假 absent');
	assert.equal(calls.sendText, 0, '核验是只读的，绝不能碰发送');
	db.close();
});

test('正文有零宽字符/全角标点差异也能命中（归一化比对）', async () => {
	const { ch, db } = makeChannel({
		readResult: { ok: true, convId: CONV, messages: [{ fromMe: true, text: '在吗​，刚看到！', seq: '7' }] },
	});
	// 发出的原文没有零宽字符、半角标点
	const r = await ch.verifySent('某人', CONV, '在吗,刚看到!', 0);
	assert.equal(r.state, 'found');
	db.close();
});

test('读成功但没有这条正文 → absent', async () => {
	const { ch, db } = makeChannel({
		readResult: { ok: true, convId: CONV, messages: [{ fromMe: true, text: '完全不同的话', seq: '1' }] },
	});
	const r = await ch.verifySent('某人', CONV, '被风控吞掉的那句', 0);
	assert.equal(r.state, 'absent');
	assert.match(r.reason, /没有这条正文/);
	db.close();
});

test('对方的同文本消息不能当自己发的证据（fromMe === false 跳过）', async () => {
	const { ch, db } = makeChannel({
		readResult: { ok: true, convId: CONV, messages: [{ fromMe: false, text: '被风控吞掉的那句', seq: '9' }] },
	});
	const r = await ch.verifySent('某人', CONV, '被风控吞掉的那句', 0);
	assert.equal(r.state, 'absent', '对方也说过一模一样的话，不能算「发到了」');
	db.close();
});

test('fromMe 三态里的 null（认不出谁发的）也不能当命中证据', async () => {
	const { ch, db } = makeChannel({
		readResult: { ok: true, convId: CONV, messages: [{ fromMe: null, text: '要核验的正文', seq: '5' }] },
	});
	const r = await ch.verifySent('某人', CONV, '要核验的正文', 0);
	assert.equal(r.state, 'absent');
	db.close();
});

test('sinceMs：发出时间之前的同正文旧消息不算命中', async () => {
	const now = Date.now();
	const { ch, db } = makeChannel({
		readResult: { ok: true, convId: CONV, messages: [{ fromMe: true, text: '同样的话', time: now - 60_000, seq: '3' }] },
	});
	const r = await ch.verifySent('某人', CONV, '同样的话', now - 1000);
	assert.equal(r.state, 'absent', '只有发出时间之后的自己消息才算数');
	db.close();
});

test('读回来的会话身份对不上 → unknown（宁可核不出来，也不能按 absent 误报补发）', async () => {
	const { ch, db } = makeChannel({
		readResult: { ok: true, convId: '0:1:1111111111111111111:2222222222222222222', messages: [] },
	});
	const r = await ch.verifySent('某人', CONV, '正文', 0);
	assert.equal(r.state, 'unknown');
	assert.match(r.reason, /身份对不上/);
	db.close();
});

test('读失败（ok:false）→ unknown，不重试不写', async () => {
	const { ch, calls, db } = makeChannel({ readResult: { ok: false, error: '接口路：hook 装不上' } });
	const r = await ch.verifySent('某人', CONV, '正文', 0);
	assert.equal(r.state, 'unknown');
	assert.match(r.reason, /hook/);
	assert.equal(calls.read.length, 1, '只读一次，不自己重试');
	db.close();
});

test('驱动抛异常 → unknown（不往上抛，调用方按三态处理）', async () => {
	const { ch, db } = makeChannel({ readThrows: new Error('CDP 断了') });
	const r = await ch.verifySent('某人', CONV, '正文', 0);
	assert.equal(r.state, 'unknown');
	assert.match(r.reason, /CDP 断了/);
	db.close();
});

test('不传 convId（空串）时按「读到的会话」算，不带身份校验', async () => {
	const { ch, calls, db } = makeChannel({
		readResult: { ok: true, convId: CONV, messages: [{ fromMe: true, text: '正文', seq: '11' }] },
	});
	const r = await ch.verifySent('某人', '', '正文', 0);
	assert.equal(r.state, 'found');
	assert.equal(calls.read[0].opts.expectConvId, '', '空 convId 就原样传给驱动');
	assert.equal(calls.read[0].opts.minCacheAt, undefined, 'sinceMs === 0 时不带 minCacheAt');
	db.close();
});

test('#337 整个会话读空了（一条消息都没有）→ unknown，不是 absent（可能还没渲染）', async () => {
	const { ch, db } = makeChannel({
		readResult: { ok: true, convId: CONV, messages: [] },
	});
	const r = await ch.verifySent('某人', CONV, '刚发的那句', 0);
	// 一条都没读到 ≠ 这条没发到：刚进会话气泡可能还没渲染。unknown 让上层走补发冷却重试，
	// 而不是 absent ⇒ 立即补发 ⇒ 已发的那条被再发一遍（刷屏）。
	assert.equal(r.state, 'unknown', '读空了必须 unknown，不能按 absent 误报触发立即补发');
	assert.match(r.reason, /一条消息都没读到/);
	db.close();
});

console.log('douyin-verify-sent: all assertions passed');
