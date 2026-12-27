/**
 * 发完退回会话列表（2026-12-01 用户报障「发完就不再回复了」）
 *
 * 根因：抖音对**已经打开的会话**不发新请求 ⇒ 下一次发送前 `currentPeer`
 * 拿不到会话 ID，只能退回 `first-item`（会话列表第一项）⇒ 停在 A 却要发给 B
 * 时认错人；靠 `otherConversation` 切走再切回救，而那要求列表里还有第二个会话
 * —— 只剩一个时永远救不回来，表现就是「读得到消息但发不出去」。
 *
 * 修法两层，都要有断言守着：
 *   ① `backToList()` 点面板标题栏那个 ×（实测 = 退回列表，面板不关）
 *   ② `DouyinChannel.send()` 整条流程结束（含失败 / 超时）必须调它
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const { backToList } = await import('../lib/channels/vendor/douyin-bridge/douyin-panel.mjs');
const { DouyinChannel } = await import('../lib/channels/douyin.js');

// 🔴 CI 真机（2026-12-02）：本套件本地 263 全绿，CI 上 4 条 `backToList` 用例报
//    `Promise resolution is still pending but the event loop has already resolved`
//    （`duration_ms: 0` + `cancelledByParent` ⇒ 测试体还没开始就被取消），
//    说明文件级有 await 悬着、事件循环先结束了。
//    通道里的 sleep 是 unref 的（不拖住宿主退出），CI 的 4 vCPU 被抢满时它不算
//    「还有事要做」。挂一个**非 unref** 的 interval 把事件循环钉住。
//    同一个坑本仓踩过，`test/douyin-send-target.mjs:25` 也是这么钉的。
//    ⚠️ 光让 timer 非零不够（`typingMs: [1,1]`）—— 那种仍然算 unref。
const keepAlive = setInterval(() => {}, 1000);
test.after(() => { clearInterval(keepAlive); });

// ⚠️ 明显假的 uid：仓库公开，真实 uid 提交后不可撤回
const SELF = '1234567890123456789';
const PEER = '9876543210987654321';
const CONV = `0:1:${PEER}:${SELF}`;
const NAME = '测试联系人';

/**
 * 假浏览器：`eval` 按表达式里的特征返回不同结果，`send` 记录点击坐标。
 *
 * ⚠️ `evalFails` 和 `verifyFails` 是两件不同的事，必须分开：
 *    · `evalFails`   —— **第一次**探测就断（连按钮在哪都不知道）
 *    · `verifyFails` —— 点完了、**第二次**读状态时断（「退出来了没有」读不回来）
 *    第一版只有一个 `evalFails`，结果「读不回来」那条断言测的其实是「第一次探测失败」，
 *    把验证那一行改坏测试照样绿（验红时抓到的假测试）。
 *
 * @param {{inChat:boolean, hasPanel?:boolean, hasButton?:boolean, evalFails?:boolean, verifyFails?:boolean, stillInChatAfterClick?:boolean}} p
 */
function fakeBrowser(p) {
	const clicks = [];
	const afterClick = p.stillInChatAfterClick === true;
	return {
		sessionId: 'sess',
		clicks,
		async eval(expr) {
			if (p.evalFails === true) throw new Error('CDP 断了');
			// 第一次探测：返回当前状态与按钮坐标
			if (String(expr).includes('closeImPage')) {
				if (p.hasPanel === false) return null;
				if (clicks.length === 0 && p.inChat === true) {
					if (p.hasButton === false) return { noButton: true };
					return { x: 1363, y: 80 };
				}
				// 没点就已经在列表上
				return { already: true };
			}
			// 点完之后的验证：还在会话里吗
			if (p.verifyFails === true) throw new Error('CDP 断了');
			if (clicks.length > 0) return afterClick;
			return p.inChat === true;
		},
		async send(method, params) {
			if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
				clicks.push({ x: params.x, y: params.y });
			}
			return {};
		},
	};
}

// ── ① 在会话里：点那个 ×，退出来了才返回 true ──
test('在会话里时点关闭按钮，退出成功返回 true', async () => {
	const b = fakeBrowser({ inChat: true });
	const ok = await backToList(b);
	assert.equal(ok, true, '退出成功要返回 true');
	assert.deepEqual(b.clicks, [{ x: 1363, y: 80 }], '点的是实测那个按钮的坐标，不是盲坐标');
});

// ── ② 已经在列表上：不该点，直接算成功 ──
test('本来就在会话列表上时直接返回 true，不点任何东西', async () => {
	const b = fakeBrowser({ inChat: false });
	const ok = await backToList(b);
	assert.equal(ok, true, '已经在列表上算成功');
	assert.equal(b.clicks.length, 0, '不需要点任何东西');
});

// ── ③ 找不到按钮：不能装成功 ──
test('找不到关闭按钮时返回 false（不假装退出来了）', async () => {
	const b = fakeBrowser({ inChat: true, hasButton: false });
	const ok = await backToList(b);
	assert.equal(ok, false, '点不了就要如实报失败');
	assert.equal(b.clicks.length, 0, '没按钮就不该瞎点坐标');
});

// ── ④ 面板根本没开：返回 false ──
test('私信面板没开时返回 false', async () => {
	const b = fakeBrowser({ inChat: false, hasPanel: false });
	assert.equal(await backToList(b), false);
});

// ── ⑤ 🔴 eval 读不回来 ≠ 读到「已经退出来了」 ──
test('第一次探测就读不回来时返回 false', async () => {
	const b = fakeBrowser({ inChat: true, evalFails: true });
	const ok = await backToList(b);
	assert.equal(ok, false, '连状态都读不到就是失败');
});

test('🔴 点完之后读不回来状态，也只能算失败', async () => {
	// 这条才是「读不回来 ≠ 读到空」的真正考点：按钮已经点了（可能已经退出来了），
	// 但验证那一步断了。此时**不能**当成成功 —— 那会把「不知道」说成「退出来了」。
	const b = fakeBrowser({ inChat: true, verifyFails: true });
	const ok = await backToList(b);
	assert.equal(ok, false, '验证读不回来必须返回 false，不能默认成功');
	assert.equal(b.clicks.length, 1, '夹具前提：按钮确实点过（所以才会走到验证那一步）');
});

// ── ⑥ 点了但没退出来：返回 false ──
test('点了按钮但还停在会话里时返回 false', async () => {
	const b = fakeBrowser({ inChat: true, stillInChatAfterClick: true });
	const ok = await backToList(b);
	assert.equal(ok, false, '点完还在会话里 = 没成功');
	assert.equal(b.clicks.length, 1, '尝试过一次');
});

// ── ⑦ 🔴 接线：send() 整条流程结束必须调 backToList ──
/** 造一个最小可用的 DouyinChannel，driver 全打桩。 */
function makeChannel({ sendText } = {}) {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const calls = { backToList: 0, sendText: 0 };
	const ch = new DouyinChannel({
		db,
		host: { running: true, exclusive: async (_label, fn) => fn() },
		getConfig: () => ({ enabled: true }),
		log: () => {},
		driver: {
			async sendText() { calls.sendText++; return (sendText ?? (() => ({ ok: true, verified: true })))(); },
			async backToList() { calls.backToList++; return true; },
		},
		onMessage: async () => ({ queued: true }),
		typingMs: [0, 0],
	});
	return { db, ch, calls };
}

test('send() 发完之后会退回会话列表（不留停在会话里）', async () => {
	const { db, ch, calls } = makeChannel();
	try {
		const r = await ch.send(NAME, [{ type: 'text', text: '在的' }], CONV);
		assert.equal(r.ok, true, '夹具前提：这条发成功了');
		assert.equal(calls.sendText, 1, '真的发了一段');
		assert.equal(calls.backToList, 1, '🔴 发完必须退回会话列表，否则下一条拿不到会话 ID');
	} finally { ch.stop?.(); db.close(); }
});

test('发送失败时也要退回会话列表（finally 语义）', async () => {
	const { db, ch, calls } = makeChannel({ sendText: () => ({ ok: false, error: '输入框还有内容' }) });
	try {
		const r = await ch.send(NAME, [{ type: 'text', text: '在的' }], CONV);
		assert.equal(r.ok, false, '夹具前提：这条发失败了');
		assert.equal(calls.backToList, 1, '失败也要退 —— 否则同样是停在会话里，下一条发不出去');
	} finally { ch.stop?.(); db.close(); }
});

test('多段时只在整条流程结束时退一次，不是每段都退', async () => {
	const { db, ch, calls } = makeChannel();
	try {
		const r = await ch.send(NAME, [
			{ type: 'text', text: '第一段' },
			{ type: 'text', text: '第二段' },
			{ type: 'text', text: '第三段' },
		], CONV);
		assert.equal(r.ok, true);
		assert.equal(calls.sendText, 3, '三段都发了');
		assert.equal(calls.backToList, 1, '🔴 退一次就够 —— 段与段之间退会让 alreadyVerified 快路径失效，每段都要重新进会话');
	} finally { ch.stop?.(); db.close(); }
});

test('驱动没提供 backToList 时不炸（兼容老桩）', async () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const ch = new DouyinChannel({
		db,
		host: { running: true, exclusive: async (_label, fn) => fn() },
		getConfig: () => ({ enabled: true }),
		log: () => {},
		driver: { async sendText() { return { ok: true, verified: true }; } }, // 没有 backToList
		onMessage: async () => ({ queued: true }),
		typingMs: [0, 0],
	});
	try {
		const r = await ch.send(NAME, [{ type: 'text', text: '在的' }], CONV);
		assert.equal(r.ok, true, '没有 backToList 也必须照常发出去');
	} finally { ch.stop?.(); db.close(); }
});

// ── ⑧ #518-C1：StackLayoutStackTitleBarbackBtn 新版返回按钮（真实页面脚本）──
function makeBackDom({ backBtnRect = null, closeBtnRect = null, inChat = true } = {}) {
	const makeNode = (className, rect) => ({
		className,
		getBoundingClientRect: () => rect,
	});
	const dialog = {
		querySelectorAll(sel) {
			if (sel.includes('StackLayoutStackTitleBarbackBtn')) {
				return backBtnRect ? [makeNode('StackLayoutStackTitleBarbackBtn', backBtnRect)] : [];
			}
			if (sel.includes('closeImPage')) {
				return closeBtnRect ? [makeNode('closeImPage', closeBtnRect)] : [];
			}
			return [];
		},
	};
	const input = inChat ? [makeNode('input', { width: 200, height: 40 })] : [];
	return {
		querySelector(sel) {
			if (sel === '[data-e2e="im-dialog"]') return dialog;
			if (sel === 'textarea') return inChat ? { getBoundingClientRect: () => ({ width: 200, height: 40 }) } : null;
			return null;
		},
		querySelectorAll(sel) {
			if (sel === '[contenteditable="true"]') return input;
			return [];
		},
	};
}

function realDomBackBrowser(opts) {
	const clicks = [];
	let exited = false;
	return {
		sessionId: 'sess',
		clicks,
		async eval(expr) {
			const dom = makeBackDom({ ...opts, inChat: exited ? false : (opts.inChat ?? true) });
			return new Function('document', `return (${expr})`)(dom);
		},
		async send(method, params) {
			if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
				clicks.push({ x: params.x, y: params.y });
				exited = true;
			}
			return {};
		},
	};
}

test('新版 StackLayoutStackTitleBarbackBtn 能正常点中并退回列表（#518-C1）', async () => {
	const b = realDomBackBrowser({
		backBtnRect: { left: 1200, top: 60, width: 24, height: 24 },
	});
	const ok = await backToList(b);
	assert.equal(ok, true);
	assert.deepEqual(b.clicks, [{ x: 1212, y: 72 }]);
});

test('新版 backBtn 与 closeImPage 同时存在时优先点 backBtn（#518-C1/#402(4)）', async () => {
	const b = realDomBackBrowser({
		backBtnRect: { left: 1200, top: 60, width: 24, height: 24 },
		closeBtnRect: { left: 1350, top: 60, width: 24, height: 24 },
	});
	const ok = await backToList(b);
	assert.equal(ok, true);
	assert.deepEqual(b.clicks, [{ x: 1212, y: 72 }], '应优先点 backBtn，避免 closeImPage 关掉整个面板');
});

test('backBtn 不可见（0×0）时回退到 closeImPage（#518-C1）', async () => {
	const b = realDomBackBrowser({
		backBtnRect: { left: 1200, top: 60, width: 0, height: 0 },
		closeBtnRect: { left: 1350, top: 60, width: 24, height: 24 },
	});
	const ok = await backToList(b);
	assert.equal(ok, true);
	assert.deepEqual(b.clicks, [{ x: 1362, y: 72 }]);
});
