// #477：设置页最后一条的「?」悬浮提示看不到。
// 根因：.fs-tip-pop 默认向上弹（bottom: calc(100% + 6px)），只有「首行」被特例翻到下方。
// 悬浮提示挂在行标题栏，上一行的控件/卡片会盖住向上弹的气泡；统一向下弹即可，
// 最后一行下方仍有滚动区留白，不会再被裁剪。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../lib/panel.css', import.meta.url), 'utf8');
const pop = css.split('\n').find((l) => l.startsWith('.fs-tip-pop{'));
assert.ok(pop, 'panel.css 应有 .fs-tip-pop 规则');
assert.match(pop, /top:calc\(100% \+ 6px\)/, '悬浮提示默认向下弹出');
assert.ok(!/bottom:calc\(100%/.test(pop), '不再默认向上弹出（会盖在上一行下面被挡）');
assert.ok(!css.includes('.fs-pane>.fs-group:first-child .fs-row:first-of-type .fs-tip-pop'), '不再需要「首行才向下」的特例');
assert.match(css.split('\n').find((l) => l.startsWith('@starting-style{.fs-tip-wrap')), /translate3d\(0,-4px,0\)/, '入场动画方向与向下弹出一致');

// 折叠区（语音文件 / 文字转语音 / 高级设置等）的最后一行业务提示：
// .fs-fold / .fs-step 原本 overflow:hidden，details::details-content 又是 overflow:clip；
// 展开后不放开，最后一行向下弹出的 .fs-tip-pop 会被卡片下边框截断。
assert.match(css, /\.fs-fold\[open\],\.fs-step\[open\]\{overflow:visible\}/, '展开的折叠区不能裁剪悬浮提示');
assert.match(css, /details\.fs-fold\[open\]::details-content,details\.fs-step\[open\]::details-content\{overflow:visible\}/, '展开的 details-content 不能裁剪悬浮提示');
assert.match(css, /details\.fs-fold\[open\]>summary\.fs-fold-head,details\.fs-step\[open\]>summary\.fs-step-head\{border-top-left-radius:inherit;border-top-right-radius:inherit\}/, '放开 overflow 后 summary 仍保持圆角');
console.log('issue-477-tooltip-direction ok');
