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
console.log('issue-477-tooltip-direction ok');
