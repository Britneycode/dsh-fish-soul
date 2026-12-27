/**
 * #516 + #518-3：sendDM 双模发送触发回归测试。
 *
 * 背景：Linux Chrome 新版抖音中 CDP Enter 不触发发送，只能对发送按钮派发 DOM MouseEvent('click')；
 * Windows Edge 仍可用 CDP Enter，且页面上可能没有 `.e2e-send-msg-btn`。
 * 因此必须保持「Enter 优先 → 输入框仍非空时 DOM click 兜底 → 重新读输入框 → COUNT_PROBES 回读验证」。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

const { sendDM } = await import('../lib/channels/vendor/douyin-bridge/douyin-dm.mjs');

const keepAlive = setInterval(() => {}, 1000);
describe('sendDM 双模发送触发 (#516/#518-3)', { concurrency: true }, () => {
  test.after(() => clearInterval(keepAlive));

  function matchesOne(el, sel) {
    let rest = sel.trim();
    const tag = rest.match(/^[a-zA-Z]+/);
    if (tag) rest = rest.slice(tag[0].length);
    const dotClasses = [...rest.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
    const classFrags = [...rest.matchAll(/\[class\*="([^"]+)"\]/g)].map((m) => m[1]);
    const e2e = rest.match(/\[data-e2e="([^"]+)"\]/);
    const editable = rest.match(/\[contenteditable="true"\]/);
    const clsList = String(el.className || '').split(/\s+/);
    if (dotClasses.length && !dotClasses.every((c) => clsList.includes(c))) return false;
    if (classFrags.length && !classFrags.every((f) => String(el.className || '').includes(f))) return false;
    if (e2e && (el.attrs || {})['data-e2e'] !== e2e[1]) return false;
    if (editable && !el.editable) return false;
    if (!dotClasses.length && !classFrags.length && !e2e && !editable) return false;
    return true;
  }

  function matches(el, sel) {
    return String(sel).split(',').some((one) => matchesOne(el, one));
  }

  class FakeMouseEvent {
    constructor(type, opts) {
      this.type = type;
      this.opts = opts;
    }
  }

  function makeEl(className, innerText, rect, { children = [], attrs = {}, editable = false, disabled = false, onClick = null } = {}) {
    return {
      className,
      innerText,
      children,
      attrs,
      editable,
      disabled,
      value: '',
      getBoundingClientRect: () => rect,
      getAttribute(k) { return (attrs || {})[k] ?? null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs || {}, k); },
      querySelector(sel) {
        for (const c of children) {
          if (matches(c, sel)) return c;
          const hit = c.querySelector?.(sel);
          if (hit) return hit;
        }
        return null;
      },
      querySelectorAll() { return []; },
      focus() {},
      dispatchEvent(ev) {
        if (onClick) onClick(ev);
        return true;
      },
    };
  }

  function makeScenario({
    enterClears = false,
    enterAddsBubble = false,
    button = null, // { className, attrs, rect, disabled, clears = true, addsBubble = true }
  } = {}) {
    const all = [];
    const btnClicks = [];
    const win = { name: 'fake-window' };
    const input = makeEl('msg-input', '', { top: 600, left: 0, width: 300, height: 40 }, {
      attrs: { 'data-e2e': 'msg-input' },
      editable: true,
    });
    all.push(input);

    const addMessage = (text) => {
      const box = makeEl('messageMessageBox', text, { top: 100 + all.length * 40, left: 0, width: 300, height: 40 }, {
        children: [makeEl('isFromMe', '', { top: 0, left: 0, width: 10, height: 10 })],
      });
      all.push(box, ...box.children);
    };

    if (button) {
      const btnEl = makeEl(
        button.className || '',
        '发送',
        button.rect || { top: 600, left: 320, width: 60, height: 32 },
        {
          attrs: button.attrs || {},
          disabled: button.disabled === true,
          onClick: (ev) => {
            btnClicks.push(ev);
            if (button.addsBubble !== false) addMessage(input.value);
            if (button.clears !== false) input.value = '';
          },
        },
      );
      all.push(btnEl);
    }

    const doc = {
      querySelector(sel) { return all.find((el) => matches(el, sel)) || null; },
      querySelectorAll(sel) { return all.filter((el) => matches(el, sel)); },
    };

    const counts = { insertText: 0, keyDown: 0 };
    const b = {
      sessionId: 'sess',
      events: [],
      btnClicks,
      counts,
      send: async (method, params) => {
        if (method === 'Input.insertText') {
          counts.insertText += 1;
          input.value = String(params?.text ?? '');
        }
        if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyDown') {
          counts.keyDown += 1;
          if (enterAddsBubble) addMessage(input.value);
          if (enterClears) input.value = '';
        }
        return {};
      },
      eval: async (script) => {
        const s = String(script);
        if (s.includes('location.href')) return 'https://www.douyin.com/jingxuan';
        if (s.includes('screen.availWidth')) return { w: 1400, h: 900, sw: 1920, sh: 1080 };
        if (s.includes('panelOpen') && !s.includes('querySelectorAll')) {
          return { inChat: true, panelOpen: true, convCount: 1, hasMsgBtn: true };
        }
        try {
          const fn = new Function('document', 'window', 'PointerEvent', 'MouseEvent', `return (${s})`);
          return fn(doc, win, FakeMouseEvent, FakeMouseEvent);
        } catch {
          return { inChat: true, panelOpen: true, convCount: 1, hasMsgBtn: true, name: '' };
        }
      },
    };
    return { browser: b, win, input };
  }

  test('Enter 已清空输入框时不点击发送按钮，且回读验证成功', async () => {
    const { browser } = makeScenario({
      enterClears: true,
      enterAddsBubble: true,
      button: { className: 'e2e-send-msg-btn' },
    });
    const r = await sendDM({ browser, text: '你好世界', alreadyVerified: true });
    assert.deepEqual(r, { ok: true, verified: true });
    assert.equal(browser.counts.keyDown, 1);
    assert.equal(browser.btnClicks.length, 0, 'Enter 生效时不得再点发送按钮（防重发）');
  });

  test('Enter 没清空输入框时，兜底点击 .e2e-send-msg-btn 清空并通过 COUNT_PROBES', async () => {
    const { browser, win } = makeScenario({
      enterClears: false,
      button: { className: 'e2e-send-msg-btn' },
    });
    const r = await sendDM({ browser, text: '兜底测试消息', alreadyVerified: true });
    assert.deepEqual(r, { ok: true, verified: true });
    assert.equal(browser.counts.keyDown, 1, '仍应先发 Enter');
    assert.equal(browser.btnClicks.length, 1, 'Enter 没清空时应点击一次发送按钮');
    assert.equal(browser.btnClicks[0].type, 'click');
    assert.deepEqual(browser.btnClicks[0].opts, { bubbles: true, cancelable: true, view: win });
  });

  test('Enter 没清空输入框且使用 [data-e2e="send-msg-btn"] 同样兜底成功', async () => {
    const { browser } = makeScenario({
      enterClears: false,
      button: { attrs: { 'data-e2e': 'send-msg-btn' } },
    });
    const r = await sendDM({ browser, text: 'data-e2e 发送测试', alreadyVerified: true });
    assert.deepEqual(r, { ok: true, verified: true });
    assert.equal(browser.btnClicks.length, 1);
  });

  test('Enter 没清空输入框且发送按钮缺失时返回 ok: false', async () => {
    const { browser } = makeScenario({ enterClears: false, button: null });
    const r = await sendDM({ browser, text: '按钮缺失', alreadyVerified: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, '输入框还有内容，可能没发出去');
  });

  test('Enter 没清空输入框且发送按钮禁用时不点击并返回 ok: false', async () => {
    const { browser } = makeScenario({
      enterClears: false,
      button: { className: 'e2e-send-msg-btn', disabled: true },
    });
    const r = await sendDM({ browser, text: '按钮禁用', alreadyVerified: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, '输入框还有内容，可能没发出去');
    assert.equal(browser.btnClicks.length, 0);
  });

  test('aria-disabled="true" 的发送按钮也不点击并返回 ok: false', async () => {
    const { browser } = makeScenario({
      enterClears: false,
      button: { className: 'e2e-send-msg-btn', attrs: { 'aria-disabled': 'true' } },
    });
    const r = await sendDM({ browser, text: 'aria 禁用', alreadyVerified: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, '输入框还有内容，可能没发出去');
    assert.equal(browser.btnClicks.length, 0);
  });

  test('点击按钮清空输入框但消息列表未出现新气泡时仍返回 ok: false（COUNT_PROBES 守卫完好）', async () => {
    const { browser } = makeScenario({
      enterClears: false,
      button: { className: 'e2e-send-msg-btn', clears: true, addsBubble: false },
    });
    const r = await sendDM({ browser, text: '没上屏消息', alreadyVerified: true });
    assert.equal(r.ok, false);
    assert.match(r.error || '', /没在消息列表里看到/);
    assert.equal(browser.btnClicks.length, 1);
  });
});
