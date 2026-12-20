/**
 * #402：发送路径不得仅凭「昵称相等 + 会话列表里唯一」就把当前会话当成目标会话。
 *
 * 背景（issue #402）：
 *   douyin-dm.mjs 的 sendDM 里有一道兜底 —— CDP 拿不到会话 ID 时，只要
 *   「当前打开的会话名 === 目标昵称」且「会话列表里这个名字只出现一次」，
 *   就把 cur.convId 直接写成期望的 convId，等于用昵称当身份。
 *
 *   昵称不是身份：对方可以改名；列表标题带未读数后缀（"(320)"）时名字根本
 *   不相等；列表读的是「列表标题」而当前会话读的是「聊天区标题栏」，两者未必
 *   是同一个会话。于是这条兜底既挡不住同名冒充，又会把本该拦下的发送放行 ——
 *   上层拿到「已确认身份」，实际可能发给了错的人。
 *
 * 修法：删掉这条昵称兜底。CDP 拿不到会话 ID 就是拿不到 —— 宁可发不出去。
 *
 * 本测试跑的是真的 sendDM（假浏览器 + 假 DOM），不是复制一份逻辑：
 *   ① 昵称相等 + 列表唯一 + CDP 没证据 => 必须拒绝发送（红验证点在这）
 *   ② CDP 有证据（响应里就是目标 convId）=> 仍然发得出去（不许误伤）
 *   ③ 列表有重名 / 标题带后缀 => 同样不许放行
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { sendDM } = await import('../lib/channels/vendor/douyin-bridge/douyin-dm.mjs');

const CONV = '0:1:100001:200002';
const OTHER = '0:1:100001:300003';
const UNAME = '测试联系人';

// CI 4 vCPU 被真启 Chromium 的套件抢满时，事件循环认为没事可做直接结束，
// 本测试的 await 永不 resolve。挂一个非 unref 的 keep-alive 钉住事件循环
// （同 douyin-send-failfast.mjs）。
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

// ── protobuf 编码器（同 test/douyin-dm-media-conv.mjs，编出真能解的消息）──
const v = (n) => {
	n = BigInt(n);
	const b = [];
	while (n >= 128n) { b.push(Number(n & 127n) | 128); n >>= 7n; }
	b.push(Number(n));
	return Buffer.from(b);
};
const field = (id, n) => Buffer.concat([v(id * 8), v(n)]);
const bytes = (id, b) => Buffer.concat([v(id * 8 + 2), v(b.length), b]);

/** 一条消息节点：#1 会话 ID、#6 kind、#7 发送者 uid、#8 正文、#10 时间、#17 序号。 */
function node({ convId = CONV, senderId = '200002', kind = 7, seq = '1', time = 1700000000000, payload = { text: '在吗' }, senderName = '' }) {
	const parts = [
		bytes(1, Buffer.from(convId)),
		field(2, 1),
		field(6, kind),
		field(7, senderId),
		bytes(8, Buffer.from(JSON.stringify(payload))),
		field(10, time),
		field(17, seq),
	];
	if (senderName !== '') {
		parts.push(bytes(9, Buffer.concat([bytes(1, Buffer.from('sender_nickname')), bytes(2, Buffer.from(senderName))])));
	}
	return Buffer.concat(parts);
}

/** 包装成一条 hook 抓到的响应 */
function capture(nodes) {
	const body = bytes(6, bytes(301, Buffer.concat(nodes.map((n) => bytes(1, n)))));
	return { kind: 'pb', url: 'https://imapi.douyin.com/v1/message/get_by_conversation', b64: body.toString('base64') };
}

// ── 假 DOM ────────────────────────────────────────────────────────────────
/**
 * 选择器匹配（假 DOM 只认页面脚本真的用到的形状）。
 *   · `[class*="x"]` / `[data-e2e="x"]` / `[contenteditable="true"]`
 *   · 复合选择器（'div[class*="a"][class*="b"]'）按「每个片段都要满足」处理
 */
function matchesOne(el, sel) {
	let rest = sel.trim();
	const tag = rest.match(/^[a-zA-Z]+/);
	if (tag) rest = rest.slice(tag[0].length);
	const classFrags = [...rest.matchAll(/\[class\*="([^"]+)"\]/g)].map((m) => m[1]);
	const e2e = rest.match(/\[data-e2e="([^"]+)"\]/);
	const editable = rest.match(/\[contenteditable="true"\]/);
	if (classFrags.length && !classFrags.every((f) => String(el.className || '').includes(f))) return false;
	if (e2e && (el.attrs || {})['data-e2e'] !== e2e[1]) return false;
	if (editable && !el.editable) return false;
	if (!classFrags.length && !e2e && !editable) return false;
	return true;
}
function matches(el, sel) {
	return String(sel).split(',').some((one) => matchesOne(el, one));
}

function makeEl(className, innerText, rect, { children = [], attrs = {}, record = null, label = className, editable = false } = {}) {
	return {
		className, innerText, children, attrs, label, editable,
		value: '',
		parentElement: null,
		getBoundingClientRect: () => rect,
		querySelector(sel) {
			for (const c of children) {
				if (matches(c, sel)) return c;
				const hit = c.querySelector?.(sel);
				if (hit) return hit;
			}
			return null;
		},
		querySelectorAll() { return []; },
		dispatchEvent(ev) { record?.({ label, ev: (ev && ev.type) || String(ev) }); return true; },
		click() { record?.({ label, ev: 'click()' }); },
	};
}

/** 一条会话项：外层 wrapper + title/time/desc 三个子元素。 */
function makeRow({ title, time = '刚刚', preview = '你好', y = 0, attrs = {}, record = null }) {
	const rect = { top: y, left: 0, width: 324, height: 67 };
	return makeEl('conversationConversationItemwrapper', title + '\n' + time + '\n' + preview, rect, {
		attrs, record, label: title,
		children: [
			makeEl('conversationConversationItemtitle', title, { top: y, left: 0, width: 200, height: 20 }, { record, label: title + '/title' }),
			makeEl('ConversationItemTagNextToTitlewrapper', time, { top: y, left: 200, width: 60, height: 20 }, { record, label: title + '/time' }),
			makeEl('ConversationItemDescwrapper', preview, { top: y + 30, left: 0, width: 300, height: 20 }, { record, label: title + '/desc' }),
		],
	});
}

/**
 * 假 DOM：
 *   · 会话列表 = rows（title 就是列表里显示的名字，含 "(320)" 这类后缀）
 *   · 聊天区标题栏 = headerName（当前打开的会话显示的名字）
 *   · 输入框 = 一个 contenteditable（宽度 > 100，页面脚本认它）
 */
function makeDom({ rows = [], headerName = '', messages = [] } = {}) {
	const all = [];
	const dom = {
		rows,
		all,
		document: {
			querySelector(sel) { return all.find((el) => matches(el, sel)) || null; },
			querySelectorAll(sel) { return all.filter((el) => matches(el, sel)); },
		},
	};
	const record = () => {};
	for (const [i, r] of rows.entries()) {
		const it = makeRow({ ...r, y: i * 70, record });
		all.push(it, ...it.children);
	}
	// 聊天区标题栏（currentPeer 优先读它）
	if (headerName !== '') {
		all.push(makeEl('StackLayoutStackChatHeaderuser', headerName, { top: 0, left: 0, width: 200, height: 30 }, { record, label: 'header' }));
	}
	// 输入框
	dom.input = makeEl('msg-input', '', { top: 600, left: 0, width: 300, height: 40 }, {
		record, label: 'input', attrs: { 'data-e2e': 'msg-input' }, editable: true,
	});
	all.push(dom.input);
	/** 追加一条「自己发的」消息气泡 */
	dom.addMessage = (text) => {
		const box = makeEl('messageMessageBox', text, { top: 100 + all.length * 40, left: 0, width: 300, height: 40 }, {
			record, label: 'msg',
			children: [makeEl('isFromMe', '', { top: 0, left: 0, width: 10, height: 10 }, { record, label: 'fromMe' })],
		});
		all.push(box, ...box.children);
	};
	for (const text of messages) dom.addMessage(text);
	return dom;
}

class FakeEvent {
	constructor(type) { this.type = type; }
}

/**
 * 假 browser：
 *   · eval 收到的真页面脚本原样跑在假 DOM 上（同 douyin-enterchat-name.mjs 的做法）
 *   · cdpResponses 里的响应会进 captureImBodies => CDP 那条路能拿到证据
 *   · 输入框的值随 insertText 变化，Enter 后清空并冒出一条新消息气泡
 */
function fakeBrowser(dom, { cdpResponses = [], hookCaptures = [] } = {}) {
	const counts = { insertText: 0, keyEvents: 0, nameProbe: 0, uniqueProbe: 0 };
	const sent = [];
	const b = {
		counts, sent,
		events: [],
		imResponses: () => cdpResponses.map((c, i) => ({
			requestId: 'r' + i,
			url: c.url,
			status: 200,
			finished: true,
		})),
		responseBody: async (requestId) => {
			const c = cdpResponses.find((x, i) => 'r' + i === requestId);
			return Buffer.from(String(c.b64 || ''), 'base64');
		},
		send: async (method, params) => {
			sent.push({ method, params });
			if (method === 'Input.insertText') {
				counts.insertText += 1;
				dom.input.value = String(params?.text ?? '');
			}
			if (method === 'Input.dispatchKeyEvent') {
				counts.keyEvents += 1;
				if (params?.type === 'keyDown') {
					dom.addMessage(dom.input.value);
					dom.input.value = '';
				}
			}
			return {};
		},
		goto: async () => {},
		eval: async (script) => {
			const s = String(script);
			if (s.includes('location.href')) return 'https://www.douyin.com/jingxuan';
			if (s.includes('__dyIM.peek')) return hookCaptures;
			if (s.includes('localStorage.getItem')) return { secUid: '', nickname: '' };
			if (s.includes('screen.availWidth')) return { w: 1400, h: 900, sw: 1920, sh: 1080 };
			// 昵称唯一性探针（sendDM 里被删掉的那道）—— 留着能证明它不再被调用
			if (s.includes('conversation-item') && s.includes('names.filter')) {
				counts.uniqueProbe += 1;
				return dom.rows.filter((r) => r.title === UNAME).length === 1;
			}
			try {
				const fn = new Function('document', 'window', 'PointerEvent', 'MouseEvent', 'return (' + s + ')');
				return fn(dom.document, {}, FakeEvent, FakeEvent);
			} catch {
				return { inChat: false, panelOpen: true, convCount: dom.rows.length, hasMsgBtn: true, name: '' };
			}
		},
	};
	return b;
}

// ── ① 昵称相等 + 列表唯一 + CDP 没证据 => 必须拒绝 ─────────────────────────
test('昵称相等且列表唯一，但 CDP 拿不到会话 ID 时不许发送（#402）', async () => {
	const dom = makeDom({ rows: [{ title: UNAME }], headerName: UNAME });
	const b = fakeBrowser(dom, { cdpResponses: [], hookCaptures: [] });

	const r = await sendDM({ browser: b, text: '在吗', uname: UNAME, expectConvId: CONV });

	assert.equal(r.ok, false, '拿不到会话 ID 时不能算发送成功');
	assert.match(r.error || '', /拿不到会话 ID|不敢发/, '必须明确说不敢发：' + (r.error || ''));
	assert.equal(b.counts.insertText, 0, '一个字都不能打进输入框');
	assert.equal(b.counts.keyEvents, 0, '不能按 Enter（没进会话就不该有发送动作）');
});

// ── ② CDP 有证据 => 仍然发得出去（不许误伤正常路径） ───────────────────────
test('CDP 响应里就是目标会话 ID 时，发送照旧走通（#402 不得误伤）', async () => {
	const dom = makeDom({ rows: [{ title: UNAME }], headerName: UNAME });
	const cap = capture([node({ convId: CONV, senderId: '200002', payload: { text: '在吗' } })]);
	const b = fakeBrowser(dom, { cdpResponses: [cap], hookCaptures: [] });

	const r = await sendDM({ browser: b, text: '在吗', uname: UNAME, expectConvId: CONV });

	assert.equal(r.ok, true, '有会话 ID 证据时必须能发出去，实际：' + JSON.stringify(r));
	assert.ok(b.counts.insertText >= 1, '文字必须真的打进输入框');
});

// ── ③ 列表里有重名 / 标题带后缀 => 同样不许放行 ────────────────────────────
test('会话列表里有重名时，不许仅凭昵称放行（#402）', async () => {
	const dom = makeDom({ rows: [{ title: UNAME }, { title: UNAME }], headerName: UNAME });
	const b = fakeBrowser(dom, { cdpResponses: [], hookCaptures: [] });

	const r = await sendDM({ browser: b, text: '在吗', uname: UNAME, expectConvId: CONV });

	assert.equal(r.ok, false, '重名时不能凭昵称认身份');
	assert.equal(b.counts.insertText, 0, '一个字都不能打进输入框');
});

test('会话标题带未读数后缀时，昵称比对不上就不许放行（#402）', async () => {
	const dom = makeDom({ rows: [{ title: UNAME + ' (320)' }], headerName: UNAME + ' (320)' });
	const b = fakeBrowser(dom, { cdpResponses: [], hookCaptures: [] });

	const r = await sendDM({ browser: b, text: '在吗', uname: UNAME, expectConvId: CONV });

	assert.equal(r.ok, false, '标题带后缀时昵称压根不等，不能当成身份');
	assert.equal(b.counts.insertText, 0, '一个字都不能打进输入框');
});

// ── ④ CDP 证据指向别的会话 => 必须拒发 ────────────────────────────────────
test('CDP 里的会话 ID 是别人的时，必须拒发（#402）', async () => {
	const dom = makeDom({ rows: [{ title: UNAME }], headerName: UNAME });
	const cap = capture([node({ convId: OTHER, senderId: '300003', payload: { text: '在吗' } })]);
	const b = fakeBrowser(dom, { cdpResponses: [cap], hookCaptures: [] });

	const r = await sendDM({ browser: b, text: '在吗', uname: UNAME, expectConvId: CONV });

	assert.equal(r.ok, false, '会话对不上不能算成功');
	assert.equal(b.counts.insertText, 0, '一个字都不能打进输入框');
});
