/**
 * Issue #518-A：空 cardParts 不能让 every() 谎报发送成功，textError 也要收集 tr.parts[].error。
 *
 * 契约：
 *   ① 纯文字发送失败（无卡片，通道把原因放在 parts[].error）→ ok=false, delivered=false, error 带出原因
 *   ② 同时存在 tr.error 与 tr.parts[].error 且重复时 → error 不重复拼接；不同时都保留
 *   ③ 纯文字发送成功 → ok=true, delivered=true, error=''
 *   ④ 纯卡片成功 → ok=true, delivered=true, cardOk=true, error=''
 *   ⑤ 纯卡片失败且退回文字也失败 → ok=false, delivered=false, cardOk=false, error 带出原因
 *   ⑥ 混发（文字失败 + 卡片成功）→ 内容确实发出了，ok=true, delivered=true, cardOk=true, error=''
 */
import assert from 'node:assert/strict';

import { DouyinAdapter } from '../lib/douyin-adapter.js';

const ok = (m) => console.log(`✓ ${m}`);
const CONV = '0:1:123:456';
const ROW = { channel_id: 'douyin:某人' };
const LINK = 'https://www.douyin.com/video/7707911549709601777';

function makeAdapter({ send, shareCard } = {}) {
	return new DouyinAdapter({
		db: () => ({}),
		getConfig: () => ({ douyin: { enabled: true, shareCard: true } }),
		inbox: () => null,
		channel: () => ({
			send: send ?? (async () => ({ ok: true, delivered: true, parts: [] })),
			shareCard: shareCard ?? (async () => ({ ok: true, verified: true })),
		}),
		sendText: async () => ({ ok: false }),
		note: () => {},
		log: () => {},
		diag: () => {},
	});
}

// ── ① 纯文字失败（仅 parts[].error）──
{
	const adapter = makeAdapter({
		send: async () => ({
			ok: false,
			delivered: false,
			parts: [{ type: 'text', ok: false, delivered: false, error: '进不去会话' }],
		}),
	});
	const r = await adapter.send(ROW, '你好', [], CONV);
	assert.equal(r.ok, false, '纯文字失败且无卡片时 ok 必须是 false');
	assert.equal(r.delivered, false, 'delivered 必须是 false');
	assert.equal(r.error, '进不去会话', 'error 必须从 tr.parts[].error 提取');
	ok('纯文字失败（parts[].error）→ ok=false, delivered=false, error 正确');
}

// ── ② tr.error 与 tr.parts[].error 去重与合并 ──
{
	const adapter = makeAdapter({
		send: async () => ({
			ok: false,
			delivered: false,
			error: '输入框还有内容',
			parts: [
				{ type: 'text', ok: false, delivered: false, error: '输入框还有内容' },
				{ type: 'text', ok: false, delivered: false, error: 'Enter 未触发' },
			],
		}),
	});
	const r = await adapter.send(ROW, '第一段\n\n第二段', [], CONV);
	assert.equal(r.ok, false);
	assert.equal(r.delivered, false);
	assert.equal(r.error, '输入框还有内容；Enter 未触发', '重复错误只保留一次，不同错误用 ； 连接');
	ok('tr.error 与 tr.parts[].error 去重合并正确');
}

// ── ③ 纯文字成功 ──
{
	const adapter = makeAdapter({
		send: async () => ({ ok: true, delivered: true, parts: [{ type: 'text', ok: true, delivered: true, error: '' }] }),
	});
	const r = await adapter.send(ROW, '你好', [], CONV);
	assert.equal(r.ok, true);
	assert.equal(r.delivered, true);
	assert.equal(r.error, '');
	ok('纯文字成功 → ok=true, delivered=true, error=""');
}

// ── ④ 纯卡片成功 ──
{
	const adapter = makeAdapter({
		shareCard: async () => ({ ok: true, verified: true }),
	});
	const r = await adapter.send(ROW, LINK, [], CONV);
	assert.equal(r.ok, true);
	assert.equal(r.delivered, true);
	assert.equal(r.cardOk, true);
	assert.equal(r.error, '');
	ok('纯卡片成功 → ok=true, delivered=true, cardOk=true');
}

// ── ⑤ 纯卡片失败且退回文字也失败 ──
{
	const adapter = makeAdapter({
		shareCard: async () => ({ ok: false, verified: false, error: '分享面板没打开' }),
		send: async () => ({
			ok: false,
			delivered: false,
			parts: [{ type: 'text', ok: false, delivered: false, error: '退回文字也失败' }],
		}),
	});
	const r = await adapter.send(ROW, LINK, [], CONV);
	assert.equal(r.ok, false);
	assert.equal(r.delivered, false);
	assert.equal(r.cardOk, false);
	assert.equal(r.cardFailed, '分享面板没打开');
	assert.equal(r.error, '退回文字也失败');
	ok('纯卡片失败 + 退回文字失败 → ok=false, delivered=false, cardOk=false');
}

// ── ⑥ 混发：文字失败 + 卡片成功 ──
{
	const adapter = makeAdapter({
		send: async () => ({
			ok: false,
			delivered: false,
			parts: [{ type: 'text', ok: false, delivered: false, error: '进不去会话' }],
		}),
		shareCard: async () => ({ ok: true, verified: true }),
	});
	const r = await adapter.send(ROW, `看这个\n\n${LINK}`, [], CONV);
	assert.equal(r.ok, true, '卡片确实发出去了，ok 应为 true');
	assert.equal(r.delivered, true, '卡片已回读确认，delivered 应为 true');
	assert.equal(r.cardOk, true);
	assert.equal(r.error, '', '有内容发出时 error 保持为空');
	ok('混发（文字失败 + 卡片成功）→ ok=true, delivered=true, cardOk=true, error=""');
}

console.log('\nissue-518-card-parts ok');
