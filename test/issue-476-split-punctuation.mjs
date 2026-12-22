// #476：多行文本里「之前有个 D 级人员」被切成单独一行 "D"。
// 根因：splitLongParagraphs 里「有空格就按空格匀切」优先于中文句末标点切分，
// 中英混排的「D 级」空格被当分词点，target≈75 的均分点正好落在单字母 D 与「级」之间。
// 修法：段落含句末标点时优先按句拆，英文/无标点段落仍走原空格或字数路径。
import assert from 'node:assert/strict';
import { splitLongParagraphs } from '../lib/behavior.js';

const text = [
	'读完 260 章了，《去救他》。',
	'（把书放下）这下明白了。',
	'迷宫的规则也清楚了：从门进去才会迷失，窗户、阳台进去不受影响；房子里原有的东西能无限复制，可东西带不出去，一取门牌，复制出来的一切都会消失——包括吃下去的东西。之前有个 D 级人员在里面住了两年，出来时人饿死了，因为吃的全是迷宫里的东西。墨穷那个仿生人，就是从主卧窗户摔进去的，为了给陈默一个“死人”绝望；窗台上那个“陈默”，也是照着同一个法子弄的。',
].join('\n\n');

const r = splitLongParagraphs(text, { splitLength: true });
const segs = r.text.split('\n\n');
assert.equal(r.changed, true);
assert.ok(!segs.some((s) => [...s].length === 1), '不能切出单字碎片（原 bug：单独一行 "D"）');
assert.ok(segs.some((s) => s.includes('之前有个 D 级人员在里面住了两年')), '「D 级」应完整留在同一条');
assert.equal(segs.join(''), text.replace(/\n\n/g, ''), '切分不丢字、顺序不变');

// 英文按空格拆的老路径不变
const en = 'this is a fairly long english paragraph that should still be split by words because it exceeds the limit';
const er = splitLongParagraphs(en);
assert.equal(er.changed, true);
assert.ok(er.text.split('\n\n').length >= 2);
console.log('issue-476-split-punctuation ok');
