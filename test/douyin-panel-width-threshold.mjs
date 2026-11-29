// #236：抖音私信面板 1800 宽门槛误杀小屏 / 125% 缩放机器。
//
// 报告者的真机实测（0.19.9 + 抖音网页版，1600×781 视口，dpr 1）：
//   面板已是固定 336px 宽的右侧栏（紧贴右边缘），1600 宽下完整可见、
//   输入框 / 表情 / 上传确认框全部可用 ⇒ 1800 门槛对现在的抖音是纯误伤，
//   availWidth < 1800 的机器（1600×900 屏、1920 物理 + 125% 缩放）永远不撑窗口。
//
// 修法：门槛按当前界面重算为 1200×700（面板 336 + 会话列表 + 余量）；
//   高度上限 1040 → 1120（带窗口装饰的桌面 1040 - 143 = 897，差 3px
//   永远命中不了「够大就别动」）；ensurePanel 不再先拦 sw（growWindow 内部
//   自己会放弃，先拦反而把小屏机器挡在门外、还让那道检查变成死代码）。
//
// 本测试验证 growWindow 的判定分支（够大不动 / 屏幕太小不动 / 该撑就撑），
// 不真启浏览器 —— 用假 browser 记录 setWindowBounds 调用。
import assert from 'node:assert/strict';
import { growWindow, PANEL_MIN_W, PANEL_MIN_H } from '../lib/channels/vendor/douyin-bridge/douyin-panel.mjs';

// 门槛必须是 2026-11 实测值：改回 1800 会重新误杀 1600/125% 机器（#236）
assert.equal(PANEL_MIN_W, 1200, 'PANEL_MIN_W 按固定 336px 侧栏重算，不再是 1800');
assert.equal(PANEL_MIN_H, 700, 'PANEL_MIN_H 视口 781 时输入框底边 752，余量 29px');
console.log('ok 1 门槛常量：1200×700');

const calls = [];
const fakeBrowser = (vp) => ({
  targetId: 'T1',
  eval: async () => vp,
  send: async (method, params) => { calls.push({ method, params }); return { windowId: 1 }; },
});

// ① 屏幕 1600 但窗口只有 1100 宽（还没达标）：以前 sw<1800 直接放弃 → 现在要撑
calls.length = 0;
let ok = await growWindow(fakeBrowser({ w: 1100, h: 700, sw: 1600, sh: 900 }));
assert.equal(ok, true, '屏幕装得下但窗口偏小，要撑（以前 sw<1800 直接放弃，#236）');
assert.equal(calls.filter((c) => c.method === 'Browser.setWindowBounds').length, 1, '真的调了 setWindowBounds');
const bounds = calls.find((c) => c.method === 'Browser.setWindowBounds').params.bounds;
assert.equal(bounds.height, 900, '高度取 min(1120, sh)，不再卡 1040');
console.log('ok 2 屏幕够宽窗口偏小：该撑就撑');

// ② 够大就别动（动了会把面板关掉）
calls.length = 0;
ok = await growWindow(fakeBrowser({ w: 1600, h: 781, sw: 1600, sh: 900 }));
assert.equal(ok, false, '1600×781 已达标，别去动窗口');
assert.equal(calls.length, 0, '一次 CDP 调用都不该有');
console.log('ok 3 够大不动：1600×781 不再 resize');

// ③ 真不够宽的屏幕（如 1024）仍然不动 —— growWindow 内部自己放弃
calls.length = 0;
ok = await growWindow(fakeBrowser({ w: 1000, h: 700, sw: 1024, sh: 768 }));
assert.equal(ok, false, '屏幕本身装不下就放弃');
assert.equal(calls.length, 0);
console.log('ok 4 屏幕太小：仍然不动');

// ④ 高度上限 1120 生效（#236 附带①）：旧上限 1040 在带窗口装饰的桌面
//    （1040 - 143 = 897 < 旧门槛 900）永远命中不了「够大就别动」⇒ 每次读私信都 resize。
//    新上限 1120 + 新门槛 700：高度 650 的窗口能撑到 min(1120, sh)。
calls.length = 0;
ok = await growWindow(fakeBrowser({ w: 1100, h: 650, sw: 1600, sh: 1043 }));
assert.equal(ok, true, '650 高还没达标，要撑');
const b2 = calls.find((c) => c.method === 'Browser.setWindowBounds').params.bounds;
assert.equal(b2.height, 1043, '高度取 min(1120, sh=1043) = 1043（旧代码会卡 1040）');
console.log('ok 5 高度上限 1120：不再卡在 1040');

console.log('\ndouyin-panel-width-threshold ok');
