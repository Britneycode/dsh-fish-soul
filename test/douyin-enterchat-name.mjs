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

function makeEl(className, innerText, rect, { children = [], attrs = {}, onClick = null } = {}) {
  const el = {
    className, innerText, children, attrs,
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
    dispatchEvent() {},
    click() { if (onClick) onClick(); },
  };
  return el;
}

/**
 * 一条会话项：外层 wrapper + title/time/desc 三个子元素。
 * `attrs` 用来区分「带 data-e2e 的条目」和「只有 class 的条目」。
 */
function makeRow({ title, time, preview, y, attrs = {}, onClick = null }) {
  const rect = { top: y, left: 0, width: 324, height: 67 };
  return makeEl('conversationConversationItemwrapper', `${title}\n${time}\n${preview}`, rect, {
    attrs, onClick,
    children: [
      makeEl('conversationConversationItemtitle', title, { top: y, left: 0, width: 200, height: 20 }),
      makeEl('ConversationItemTagNextToTitlewrapper', time, { top: y, left: 200, width: 60, height: 20 }),
      makeEl('ConversationItemDescwrapper', preview, { top: y + 30, left: 0, width: 300, height: 20 }),
    ],
  });
}

function makeDom(rows) {
  const clicked = [];
  const items = rows.map((r, i) => makeRow({
    ...r,
    y: i * 70,
    onClick: () => clicked.push(r.title),
  }));
  const all = [];
  for (const it of items) all.push(it, ...it.children);
  return {
    clicked,
    document: {
      querySelector(sel) { return all.find((el) => matches(el, sel)) || null; },
      querySelectorAll(sel) { return all.filter((el) => matches(el, sel)); },
    },
  };
}

/**
 * 够用的假 browser：
 *   · 主扫脚本（`const want = `）和第二遍点击脚本（`const WANT = `）都**原样执行**；
 *   · 其余脚本按「已经进会话」返回。
 */
function fakeBrowser(dom) {
  const counts = { firstScan: 0, retryScan: 0 };
  return {
    counts,
    goto: async () => {},
    eval: async (script) => {
      const s = String(script);
      if (s.includes('const want = ')) {
        counts.firstScan += 1;
        const fn = new Function('document', 'window', 'PointerEvent', 'MouseEvent', `return (${s})`);
        return fn(dom.document, {}, class {}, class {});
      }
      if (s.includes('const WANT = ')) {
        counts.retryScan += 1;
        const fn = new Function('document', `return (${s})`);
        return fn(dom.document);
      }
      if (s.includes('return Boolean((ta')) return true; // hasInput
      return { inChat: false, panelOpen: true, convCount: 1, hasMsgBtn: true, name: '' };
    },
  };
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