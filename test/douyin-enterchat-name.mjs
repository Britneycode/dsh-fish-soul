/**
 * #379：enterChat 按名字找会话时，标题里的零宽字符会让 === 和 includes 双双失配，
 * 报错却把「看起来一模一样」的名字列出来；not found 还直接 throw，第二遍点击永远走不到。
 *
 * 这里跑的是 enterChat 里**真实的页面脚本**（同 douyin-fromme-self-match.mjs 的做法），
 * 喂假 DOM 执行，不复制一份匹配实现 —— 证明修的是生产路径，不是测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { enterChat } = await import('../lib/channels/vendor/douyin-bridge/douyin-panel.mjs');
const { sendDM, __test } = await import('../lib/channels/vendor/douyin-bridge/douyin-dm.mjs');

// 用 fromCharCode 拼不可见字符，别把看不见的字面量直接写进源码。
const ZW = String.fromCharCode(0x200b);
const NBSP = String.fromCharCode(0x00a0);

/** 假 DOM 只认脚本实际用到的两种选择器。 */
function matches(el, sel) {
  let m = /^\[class\*="([^"]+)"\]$/.exec(sel);
  if (m) return String(el.className || '').includes(m[1]);
  m = /^\[data-e2e="([^"]+)"\]$/.exec(sel);
  if (m) return (el.attrs || {})['data-e2e'] === m[1];
  if (sel === 'div') return true;
  return false;
}

function makeEl(className, innerText, rect, { children = [], attrs = {}, onClick = null, record = null, label = className } = {}) {
  const el = {
    className, innerText, children, attrs, label,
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
    click() { record?.({ label, ev: 'click()' }); if (onClick) onClick(); },
  };
  return el;
}

/** 假的 PointerEvent / MouseEvent：只保留脚本会读的 type。 */
class FakeEvent {
  constructor(type) { this.type = type; }
}
const FakePointerEvent = FakeEvent;
const FakeMouseEvent = FakeEvent;

/**
 * 一条会话项：外层 wrapper + title/time/desc 三个子元素。
 * `attrs` 用来区分「带 data-e2e 的条目」和「只有 class 的条目」。
 */
function makeRow({ title, time, preview, y, attrs = {}, onClick = null, record = null }) {
  const rect = { top: y, left: 0, width: 324, height: 67 };
  return makeEl('conversationConversationItemwrapper', `${title}\n${time}\n${preview}`, rect, {
    attrs, onClick, record, label: title,
    children: [
      makeEl('conversationConversationItemtitle', title, { top: y, left: 0, width: 200, height: 20 }, { record, label: title + '/title' }),
      makeEl('ConversationItemTagNextToTitlewrapper', time, { top: y, left: 200, width: 60, height: 20 }, { record, label: title + '/time' }),
      makeEl('ConversationItemDescwrapper', preview, { top: y + 30, left: 0, width: 300, height: 20 }, { record, label: title + '/desc' }),
    ],
  });
}

function makeDom(rows) {
  const clicked = [];
  const log = [];
  const all = [];
  const dom = {
    clicked,
    log,
    phase: 'idle',
    document: {
      querySelector(sel) { return all.find((el) => matches(el, sel)) || null; },
      querySelectorAll(sel) { return all.filter((el) => matches(el, sel)); },
    },
  };
  const record = (e) => log.push({ phase: dom.phase, ...e });
  const items = rows.map((r, i) => makeRow({
    ...r,
    y: i * 70,
    record,
    onClick: () => clicked.push(r.title),
  }));
  for (const it of items) all.push(it, ...it.children);
  return dom;
}

/**
 * 够用的假 browser：
 *   · 主扫脚本（点到 `FIND.one(target.el, 'conversationDesc')`）和第二遍点击脚本
 *     （结尾 `picked.row.el.click()`）都**原样执行**；
 *   · 发送阶段一旦跑到输入框聚焦就记 typed —— 用来断言失败时根本没走到打字。
 */
function fakeBrowser(dom) {
  const counts = { firstScan: 0, retryScan: 0, typed: 0, hasInput: 0 };
  const b = {
    events: [],
    counts,
    /** 测试可设为布尔数组，按调用顺序决定 hasInput 结果（默认 true）。 */
    hasInputResults: null,
    goto: async () => {},
    eval: async (script) => {
      const s = String(script);
      if (s.includes('location.href')) return 'https://www.douyin.com/jingxuan';
      const runPage = (phase) => {
        dom.phase = phase;
        const fn = new Function('document', 'window', 'PointerEvent', 'MouseEvent', `return (${s})`);
        return fn(dom.document, {}, FakePointerEvent, FakeMouseEvent);
      };
      if (s.includes('const want = ')) {
        counts.firstScan += 1;
        return runPage('first');
      }
      if (s.includes('picked.row.el')) {
        counts.retryScan += 1;
        return runPage('retry');
      }
      if (s.includes('el.focus()')) {
        counts.typed += 1;
        return null;
      }
      if (s.includes('return Boolean((ta')) {
        counts.hasInput += 1;
        if (Array.isArray(b.hasInputResults) && b.hasInputResults.length) return b.hasInputResults.shift();
        return true;
      }
      return { inChat: false, panelOpen: true, convCount: 1, hasMsgBtn: true, name: '' };
    },
  };
  return b;
}

test('标题里夹零宽字符时，仍能按名字进会话（#379）', async () => {
  // 真机现象：available 打印出来是「张三, 别人」，看着干净，实际第一个名字里带零宽字符。
  const dom = makeDom([
    { title: `张${ZW}三`, time: '刚刚', preview: '你好' },
    { title: '别人', time: '昨天 23:29', preview: '在吗' },
  ]);
  const b = fakeBrowser(dom);
  const ok = await enterChat(b, '张三', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, true, '规范化后必须点进「张三」的会话');
  assert.deepEqual(dom.clicked, [`张${ZW}三`], '点的是目标会话，不是列表第一项');
});

test('第一遍没扫到时不抛异常，第二遍点击仍有机会成功（#379）', async () => {
  // 第一扫走 FIND.conversationItem() 的降级链，会停在第一个有结果的 selector 上；
  // 第二遍直接查 [class*="ConversationItemwrapper"]，能看到第一遍漏掉的条目。
  const dom = makeDom([
    { title: '别人', time: '刚刚', preview: '在吗', attrs: { 'data-e2e': 'conversation-item' } },
    { title: '张三', time: '昨天 23:29', preview: '你好' },
  ]);
  const b = fakeBrowser(dom);
  const ok = await enterChat(b, '张三', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, true, 'not found 不能在第一遍就 throw，第二遍点击要能跑');
  assert.equal(b.counts.firstScan, 1);
  assert.equal(b.counts.retryScan, 1, '第二遍点击脚本必须执行');
  assert.deepEqual(dom.clicked, ['张三']);
});

test('两次都找不到时，报错里的「现有」也去掉零宽字符（#379）', async () => {
  const dom = makeDom([
    { title: `张${ZW}三`, time: '刚刚', preview: '你好' },
    { title: '别人', time: '昨天 23:29', preview: '在吗' },
  ]);
  const b = fakeBrowser(dom);
  await assert.rejects(
    () => enterChat(b, '不存在的人', { deadlineMs: Date.now() + 60_000 }),
    (e) => {
      assert.match(e.message, /找不到会话「不存在的人」/);
      assert.ok(!e.message.includes(ZW), '现有列表不能再带看不见的零宽字符');
      assert.match(e.message, /现有：张三, 别人/);
      return true;
    },
  );
  assert.deepEqual(dom.clicked, [], '找不到时不能点任何会话');
});

test('not found 回显的调用方名字也去掉零宽字符（#379）', async () => {
  const dom = makeDom([{ title: '张三', time: '刚刚', preview: '你好' }]);
  const b = fakeBrowser(dom);
  await assert.rejects(
    () => enterChat(b, `不存${ZW}在的人`, { deadlineMs: Date.now() + 60_000 }),
    (e) => {
      assert.match(e.message, /找不到会话「不存在的人」/);
      assert.ok(!e.message.includes(ZW), '回显不能带看不见的零宽字符');
      return true;
    },
  );
});

test('ambiguous 回显的调用方名字也去掉零宽字符（#379）', async () => {
  const dom = makeDom([
    { title: '张三', time: '刚刚', preview: '你好' },
    { title: '张三 2', time: '昨天 23:29', preview: '在吗' },
  ]);
  const b = fakeBrowser(dom);
  await assert.rejects(
    () => enterChat(b, `张${ZW}三`, { deadlineMs: Date.now() + 60_000 }),
    (e) => {
      assert.match(e.message, /会话名「张三」匹配到多个候选/);
      assert.ok(!e.message.includes(ZW), '回显不能带看不见的零宽字符');
      return true;
    },
  );
});

test('第二遍重试发出与第一遍相同的点击序列（#379）', async () => {
  const dom = makeDom([{ title: '张三', time: '刚刚', preview: '你好' }]);
  const b = fakeBrowser(dom);
  b.hasInputResults = [false, true]; // 第一遍点开但还没看到输入框 → 走第二遍
  const ok = await enterChat(b, '张三', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, true);
  assert.equal(b.counts.firstScan, 1);
  assert.equal(b.counts.retryScan, 1, '第二遍点击脚本必须执行');

  const seq = (phase) => dom.log.filter((e) => e.phase === phase).map((e) => e.ev);
  const first = seq('first');
  const retry = seq('retry');
  assert.ok(first.length > 1, '第一遍应是多层事件，不是单点 click()');
  assert.deepEqual(retry, first, '第二遍必须复用同一套点击序列');
});

test('want「刚刚」规范化后为空时，绝不回退到列表第一项（#379 审查）', async () => {
  // 审查复现：want「刚刚」→ normalize 成空串 → 旧实现当作「没给名字」点了第一项「张三」。
  const dom = makeDom([
    { title: '张三', time: '刚刚', preview: '你好' },
    { title: '别人', time: '昨天 23:29', preview: '在吗' },
  ]);
  const b = fakeBrowser(dom);
  await assert.rejects(
    () => enterChat(b, '刚刚', { deadlineMs: Date.now() + 60_000 }),
    /找不到会话「刚刚」/,
  );
  assert.deepEqual(dom.clicked, [], '空归一化不能退化成「点第一项」');
});

test('want「张三 2」优先原始名精确命中，不因归一化撞名点成「张三」（#379 审查）', async () => {
  // 审查复现：两个候选归一化后都是「张三」，旧实现按列表顺序点了第一个。
  const dom = makeDom([
    { title: '张三', time: '刚刚', preview: '你好' },
    { title: '张三 2', time: '昨天 23:29', preview: '在吗' },
  ]);
  const b = fakeBrowser(dom);
  const ok = await enterChat(b, '张三 2', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, true);
  assert.deepEqual(dom.clicked, ['张三 2'], '原始名精确匹配优先，不能按列表顺序猜');
});

test('多个原始候选归一化撞名时诚实失败，不点任何一个（#379 审查）', async () => {
  const dom = makeDom([
    { title: '张三', time: '刚刚', preview: '你好' },
    { title: '张三 2', time: '昨天 23:29', preview: '在吗' },
  ]);
  const b = fakeBrowser(dom);
  await assert.rejects(
    () => enterChat(b, `张${ZW}三`, { deadlineMs: Date.now() + 60_000 }),
    (e) => {
      assert.match(e.message, /匹配到多个候选/);
      assert.match(e.message, /张三, 张三 2/);
      return true;
    },
  );
  assert.deepEqual(dom.clicked, [], '撞名时不能按列表顺序点任何一个');
});

test('发送路径：空归一化的名字不会进错会话，也不会走到打字（#379 审查）', async () => {
  const dom = makeDom([{ title: '张三', time: '刚刚', preview: '你好' }]);
  const b = fakeBrowser(dom);
  await assert.rejects(() => sendDM({ browser: b, text: 'hi', uname: '刚刚' }));
  assert.deepEqual(dom.clicked, []);
  assert.equal(b.counts.typed, 0, '进不去会话时绝不能走到输入框');
});

test('读取路径：撞名时不点会话，避免把错 convId 写进游标（#379 审查）', async () => {
  const dom = makeDom([
    { title: '张三', time: '刚刚', preview: '你好' },
    { title: '张三 2', time: '昨天 23:29', preview: '在吗' },
  ]);
  const b = fakeBrowser(dom);
  const r = await __test.ensureTargetChat({ browser: b, uname: `张${ZW}三` });
  assert.equal(r.ok, false, '撞名必须诚实失败');
  assert.match(r.error, /多个候选/);
  assert.deepEqual(dom.clicked, [], '读取路径不能靠列表顺序进入会话');
});

test('normalizeChatName 剥掉零宽字符、换行尾巴、时间与未读数（#379）', async () => {
  const { normalizeChatName } = await import('../lib/channels/vendor/douyin-bridge/douyin-util.mjs');
  assert.equal(normalizeChatName(`张${ZW}三`), '张三');
  assert.equal(normalizeChatName('张三\n刚刚'), '张三');
  assert.equal(normalizeChatName('张三 37分钟前'), '张三');
  assert.equal(normalizeChatName('张三\n3'), '张三');
  assert.equal(normalizeChatName(`  John${NBSP} Doe  `), 'John Doe');
  assert.equal(normalizeChatName('ＡＢＣ'), 'ABC');
  assert.equal(normalizeChatName('123'), '123', '纯数字名字不能被当成未读数清空');
  assert.equal(normalizeChatName(null), '');
});

test('pickChatRow：精确优先、规范化兜底、空归一化与撞名都失败（#379 审查）', async () => {
  const { pickChatRow } = await import('../lib/channels/vendor/douyin-bridge/douyin-util.mjs');
  const rows = [{ name: '张三' }, { name: '张三 2' }];
  assert.equal(pickChatRow(rows, '张三 2').row.name, '张三 2', '原始名精确优先');
  assert.equal(pickChatRow(rows, '张三').row.name, '张三');
  assert.equal(pickChatRow(rows, `张${ZW}三`).err, 'ambiguous', '撞名不能选');
  assert.equal(pickChatRow([{ name: `张${ZW}三` }], '张三').row.name, `张${ZW}三`, '规范化兜底');
  assert.equal(pickChatRow([{ name: '张三' }], '刚刚').err, 'not found', '空归一化不回退');
  assert.equal(pickChatRow(rows, '').row.name, '张三', '调用方原本传空名才取第一项');
});

// ── #518-C2/C3：stale hasInput 校验 + 视口内 CDP 点击 + 视口外合成点击回退 ──
function makeHeaderDom(rows, { headerName = '', left = 0 } = {}) {
  const dom = makeDom(rows);
  const all = [];
  const record = (e) => dom.log.push({ phase: dom.phase, ...e });
  const items = rows.map((r, i) => {
    const rect = { top: i * 70, left, width: 324, height: 67 };
    return makeEl(r.className ?? 'conversationConversationItemwrapper', `${r.title}\n${r.time}\n${r.preview}`, rect, {
      attrs: r.attrs || {}, record, label: r.title,
      onClick: () => dom.clicked.push(r.title),
      children: [
        makeEl('conversationConversationItemtitle', r.title, { top: i * 70, left, width: 200, height: 20 }, { record, label: r.title + '/title' }),
        makeEl('ConversationItemTagNextToTitlewrapper', r.time, { top: i * 70, left: left + 200, width: 60, height: 20 }, { record, label: r.title + '/time' }),
        makeEl('ConversationItemDescwrapper', r.preview, { top: i * 70 + 30, left, width: 300, height: 20 }, { record, label: r.title + '/desc' }),
      ],
    });
  });
  for (const it of items) all.push(it, ...it.children);
  const headerEl = headerName ? makeEl('StackLayoutStackChatHeaderuser', headerName, { top: 0, left: 0, width: 200, height: 30 }, { record, label: 'header' }) : null;
  if (headerEl) all.push(headerEl);
  dom.headerEl = headerEl;
  dom.document = {
    querySelector(sel) { return all.find((el) => matches(el, sel)) || null; },
    querySelectorAll(sel) { return all.filter((el) => matches(el, sel)); },
  };
  return dom;
}

function makeRichBrowser(dom, { windowObj = {}, send = null, hasInputResults = null, onRetry = null } = {}) {
  const counts = { firstScan: 0, retryScan: 0, cdpClicks: 0, backCalls: 0 };
  const cdpCoords = [];
  const b = {
    sessionId: 'sess',
    events: [],
    counts,
    cdpCoords,
    goto: async () => {},
    eval: async (script) => {
      const s = String(script);
      if (s.includes('location.href')) return 'https://www.douyin.com/jingxuan';
      if (s.includes('StackLayoutStackTitleBarbackBtn')) {
        counts.backCalls += 1;
        return { already: true };
      }
      const runPage = (phase) => {
        dom.phase = phase;
        const fn = new Function('document', 'window', 'PointerEvent', 'MouseEvent', `return (${s})`);
        return fn(dom.document, windowObj, FakePointerEvent, FakeMouseEvent);
      };
      if (s.includes('const want = ')) {
        counts.firstScan += 1;
        return runPage('first');
      }
      if (s.includes('picked.row.el')) {
        counts.retryScan += 1;
        const res = runPage('retry');
        onRetry?.();
        return res;
      }
      if (s.includes('StackLayoutStackChatHeaderuser')) {
        return runPage('header');
      }
      if (s.includes('return Boolean((ta')) {
        if (Array.isArray(hasInputResults) && hasInputResults.length) return hasInputResults.shift();
        return true;
      }
      return { inChat: false, panelOpen: true, convCount: 1, hasMsgBtn: true, name: '' };
    },
  };
  if (send) {
    b.send = async (method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        counts.cdpClicks += 1;
        cdpCoords.push({ x: params.x, y: params.y });
      }
      return send(method, params);
    };
  }
  return b;
}

test('stale hasInput：标题栏仍是别的会话时不得直接返回 true，必须重试；仍不符则返回 false（#518-C3）', async () => {
  const dom = makeHeaderDom([{ title: '张三', time: '刚刚', preview: '你好' }], { headerName: '别人' });
  const b = makeRichBrowser(dom);
  const ok = await enterChat(b, '张三', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, false, '有输入框但标题栏是别人时必须返回 false');
  assert.equal(b.counts.backCalls, 1, '切换命名会话前应调用 backToList');
  assert.equal(b.counts.firstScan, 1);
  assert.equal(b.counts.retryScan, 1, '第一遍标题不符必须走重试');
});

test('stale hasInput：第一遍停在别人，重试后标题栏切到目标会话则返回 true（#518-C3）', async () => {
  const dom = makeHeaderDom([{ title: '张三', time: '刚刚', preview: '你好' }], { headerName: '别人' });
  const b = makeRichBrowser(dom, {
    onRetry: () => { dom.headerEl.innerText = '张三'; },
  });
  const ok = await enterChat(b, '张三', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, true);
  assert.equal(b.counts.retryScan, 1);
});

test('视口内且有 send() 时优先走 CDP 鼠标点击，不在第一遍发合成点击（#518-C2）', async () => {
  const dom = makeHeaderDom([{ title: '张三', time: '刚刚', preview: '你好' }], { headerName: '张三', left: 100 });
  const b = makeRichBrowser(dom, {
    windowObj: { innerWidth: 1280, innerHeight: 720 },
    send: async () => ({}),
  });
  const ok = await enterChat(b, '张三', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, true);
  assert.equal(b.counts.cdpClicks, 1, '视口内必须发一次 CDP 点击');
  assert.deepEqual(b.cdpCoords, [{ x: 262, y: 34 }]);
  assert.equal(dom.log.filter((e) => e.phase === 'first').length, 0, 'CDP 接管时第一遍不再发合成点击');
});

test('视口外（窄窗口滑出）时即使有 send() 也回退到合成点击（#518-C2）', async () => {
  const dom = makeHeaderDom([{ title: '张三', time: '刚刚', preview: '你好' }], { headerName: '张三', left: 1400 });
  const b = makeRichBrowser(dom, {
    windowObj: { innerWidth: 1280, innerHeight: 720 },
    send: async () => ({}),
  });
  const ok = await enterChat(b, '张三', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, true);
  assert.equal(b.counts.cdpClicks, 0, '视口外不得发 CDP 鼠标点击');
  assert.ok(dom.log.filter((e) => e.phase === 'first').length > 1, '必须回退到合成多层点击');
});

test('CDP 点击未打开目标会话时，重试回退到合成点击并成功打开（#518-C2）', async () => {
  const dom = makeHeaderDom([{ title: '张三', time: '刚刚', preview: '你好' }], { headerName: '别人', left: 100 });
  const b = makeRichBrowser(dom, {
    windowObj: { innerWidth: 1280, innerHeight: 720 },
    send: async () => ({}),
    onRetry: () => { dom.headerEl.innerText = '张三'; },
  });
  const ok = await enterChat(b, '张三', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, true);
  assert.equal(b.counts.cdpClicks, 1, '第一遍先试 CDP 点击');
  assert.ok(dom.log.filter((e) => e.phase === 'retry').length > 1, 'CDP 未打开时重试必须回退到合成点击');
});

test('uname 为空时沿用 hasInput 语义，不受标题栏校验阻塞（#518-C3）', async () => {
  const dom = makeHeaderDom([{ title: '张三', time: '刚刚', preview: '你好' }], { headerName: '别人' });
  const b = makeRichBrowser(dom);
  const ok = await enterChat(b, '', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, true);
  assert.equal(b.counts.backCalls, 0, '空名不强制退回列表');
});

test('重试选择器保留 [data-e2e="conversation-item"]（只有 data-e2e 属性无 wrapper class 也能命中）', async () => {
  const dom = makeHeaderDom([
    { title: '张三', time: '刚刚', preview: '你好', className: 'plain-row', attrs: { 'data-e2e': 'conversation-item' } },
  ], { headerName: '张三' });
  const b = makeRichBrowser(dom, { hasInputResults: [false, true] });
  const ok = await enterChat(b, '张三', { deadlineMs: Date.now() + 60_000 });
  assert.equal(ok, true);
  assert.equal(b.counts.retryScan, 1);
  assert.deepEqual(dom.clicked, ['张三', '张三']);
});