/**
 * #394 / #398：currentPeer() 把置顶会话或列表首行当成「当前打开的会话」，
 * 导致主动私信认错人、拿不到 convId 而拒发。
 *
 * 这里跑的是 currentPeer 里真实的页面脚本（从源码里按 `const CUR_JS = String.raw` 抽出，
 * 注入真实的 pageFindHelper()），喂假 DOM 执行；不复制一份匹配实现 —— 证明修的是生产路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pageFindHelper } from '../lib/channels/vendor/douyin-bridge/selectors.mjs';
import { __test } from '../lib/channels/vendor/douyin-bridge/douyin-dm.mjs';

/** 从源码抽出 currentPeer 页面脚本，插值换成真实的 pageFindHelper()。 */
function readCurScript() {
  const src = readFileSync(new URL('../lib/channels/vendor/douyin-bridge/douyin-dm.mjs', import.meta.url), 'utf8');
  const startAt = src.indexOf('const CUR_JS = String.raw`');
  assert.ok(startAt > 0, '要找到 currentPeer 里的 CUR_JS');
  const bodyStart = startAt + 'const CUR_JS = String.raw`'.length;
  const tailAt = src.indexOf('\n  })()`', bodyStart);
  assert.ok(tailAt > bodyStart, '要找到 CUR_JS 的结尾');
  const raw = src.slice(bodyStart, tailAt + '\n  })()'.length);
  assert.ok(raw.includes('${pageFindHelper()}'), 'CUR_JS 要注入 pageFindHelper');
  return raw.replace('${pageFindHelper()}', pageFindHelper());
}

const CUR_SCRIPT = readCurScript();

/** 假 DOM 只认脚本实际用到的选择器：[class*="X"]、[data-e2e="X"]、textarea。 */
function matches(el, sel) {
  for (const part of sel.split(',').map((x) => x.trim()).filter(Boolean)) {
    if (part === 'textarea') { if (el.tagName === 'textarea') return true; continue; }
    const dot = /^\.([A-Za-z0-9_-]+)$/.exec(part);
    if (dot) { if (String(el.className || '').split(/\s+/).includes(dot[1])) return true; continue; }
    const cls = /^\[class\*="([^"]+)"\]$/.exec(part);
    if (cls) { if (String(el.className || '').includes(cls[1])) return true; continue; }
    const e2e = /^\[data-e2e="([^"]+)"\]$/.exec(part);
    if (e2e) { if ((el.attrs?.['data-e2e'] ?? '') === e2e[1]) return true; continue; }
  }
  return false;
}

function makeEl(tagName, className, { text = '', children = [], rect = { width: 300, height: 120, top: 10 }, attrs = {} } = {}) {
  const node = {
    tagName, className, children, attrs, parentElement: null,
    get innerText() { return [text, ...children.map((c) => c.innerText)].filter(Boolean).join('\n'); },
    getBoundingClientRect: () => rect,
    querySelector(sel) { const hit = this.querySelectorAll(sel); return hit.length ? hit[0] : null; },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => { if (matches(n, sel)) out.push(n); for (const c of n.children ?? []) walk(c); };
      for (const c of children) walk(c);
      return out;
    },
  };
  for (const c of children) c.parentElement = node;
  return node;
}

/**
 * 造一页私信：输入框让 inChat 为真；会话项按 top 排。
 * rows 里 pinned 行带实测的 isStickOnTop class，active 行带选中 class。
 * header 是聊天区标题栏（真实页面在 .componentsEntrywrapper 里）。
 */
function runPage(rows, { header = '', globalHeader = '', entry = true } = {}) {
  const items = rows.map((r) => makeEl('div', r.className ?? 'conversationConversationItemwrapper', {
    rect: { top: r.y, left: 0, width: 324, height: 67 },
    children: [makeEl('div', 'conversationConversationItemtitle', { text: r.name })],
  }));
  const input = makeEl('div', 'msg-input', { rect: { top: 1000, left: 0, width: 400, height: 40 }, attrs: { 'data-e2e': 'msg-input' } });
  const headerEls = header
    ? [makeEl('div', 'StackLayoutStackChatHeaderuser', { text: header })]
    : [];
  const entryEl = entry
    ? makeEl('div', 'componentsEntrywrapper', {
      children: [...headerEls, makeEl('div', 'StackLayoutStackChatHeadertitle', { text: '消息' })],
    })
    : null;
  const outsideEl = !entry && globalHeader
    ? makeEl('div', 'StackLayoutStackChatHeaderuser', { text: globalHeader })
    : null;
  const root = makeEl('div', 'im-root', { children: [...items, input, ...(entryEl ? [entryEl] : []), ...(outsideEl ? [outsideEl] : [])] });
  const document = {
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    querySelector: (sel) => root.querySelector(sel),
  };
  return new Function('document', `return (${CUR_SCRIPT})`)(document);
}

function rows(...names) {
  return names.map((name, i) => ({ name, y: 109 + i * 67 }));
}

test('置顶行在最上面、无 active 信号时，兜底不得返回置顶会话', () => {
  const r = runPage([
    { name: '置顶群', y: 109, className: 'conversationConversationItemwrapper conversationConversationItemisStickOnTop' },
    ...rows('目标好友', '其他会话').map((x, i) => ({ ...x, y: 176 + i * 67 })),
  ]);
  assert.equal(r.inChat, true, '在会话里');
  assert.equal(r.via, 'first-item', '仍走 first-item 兜底');
  assert.equal(r.name, '目标好友', '置顶行不能当成当前会话');
});

test('置顶行处于 active 态时仍能命中（active 扫描保留置顶命中能力）', () => {
  const r = runPage([
    { name: '置顶群', y: 109, className: 'conversationConversationItemwrapper conversationConversationItemisStickOnTop active' },
    ...rows('目标好友', '其他会话').map((x, i) => ({ ...x, y: 176 + i * 67 })),
  ]);
  assert.equal(r.via, 'active-item', 'active 扫描要命中');
  assert.equal(r.name, '置顶群', '真的选中置顶会话时照常返回它');
});

test('非置顶场景行为与旧版一致：按位置取最上面一项', () => {
  const r = runPage(rows('目标好友', '其他会话'));
  assert.equal(r.inChat, true);
  assert.equal(r.via, 'first-item');
  assert.equal(r.name, '目标好友', '没有置顶行时仍取列表第一项');
});

test('页面脚本里确实带置顶过滤（防止只改测试不改生产脚本）', () => {
  assert.ok(/isStickOnTop/.test(CUR_SCRIPT), 'currentPeer 的页面脚本要认 isStickOnTop 标记');
  assert.ok(typeof __test === 'object', '模块加载正常');
});

test('#398：无 active、目标不在首行时，按聊天区标题栏认当前会话', () => {
  const r = runPage(rows('首行别人', '目标好友', '别的会话'), { header: '目标好友(320)' });
  assert.equal(r.inChat, true);
  assert.equal(r.via, 'chat-header', '标题栏是当前会话的可靠信号');
  assert.equal(r.name, '目标好友', '不得拿首行的名字当当前会话');
});

test('#398：标题栏群成员数只剥括号，昵称尾部裸数字保留', () => {
  const withDigits = runPage(rows('别的会话'), { header: '好友123' });
  assert.equal(withDigits.name, '好友123', '昵称尾部裸数字不能剥');
  const group = runPage(rows('别的会话'), { header: '群名(320)' });
  assert.equal(group.name, '群名', '括号包裹的成员数要剥掉');
  const sidebarOnly = runPage(rows('目标好友'), { header: '消息' });
  assert.equal(sidebarOnly.name, '目标好友', '侧边栏「消息」不算标题栏，回退继续走列表');
});

test('#398 review：半角计数「消息(N)」同样不算标题栏昵称', () => {
  const r = runPage(rows('目标好友'), { header: '消息(320)' });
  assert.equal(r.name, '目标好友', '半角侧边栏标题不能污染 name');
});

test('#398 review：找不到 componentsEntrywrapper 时不把整页标题栏当当前会话', () => {
  const r = runPage(rows('目标好友'), { globalHeader: '页面别处的标题', entry: false });
  assert.equal(r.via, 'first-item', '没有聊天面板容器时继续走列表兜底');
  assert.equal(r.name, '目标好友', '不能误认聊天面板外的同名标题栏元素');
});

console.log('douyin-current-peer: all assertions passed');
