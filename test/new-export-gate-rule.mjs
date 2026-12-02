// 「新增导出必须带测试」（scripts/new-export-gate.mjs）的测试。
//
// 为什么必须有（2026-12-02）：这条闸门我在同一轮里踩了三个坑，每个都是「看着对、其实错」：
//   ① 只看本次 diff 改过的 test 文件 ⇒ 回放 80 个提交误报 100%（测试常常在别的提交里）；
//   ② `^\s*(const|let)` 判声明类型 ⇒ 永远不成立（行以 export 开头）⇒ 排除逻辑成了死分支；
//   ③ 用「行里有没有 ( / =>」判是不是代码 ⇒ 中文提示词里的全角括号把 `HABITS` 骗过去了。
// 这三条现在都钉在下面，任何一条退回去都会红。
import assert from 'node:assert/strict';
import { addedExports, changedTestText, decide, maskStrings } from '../scripts/new-export-gate.mjs';

const mkDiff = (...lines) => lines.join('\n');

// ① 只认有逻辑的代码；常量/字面量/冻结对象不算（坑③）
{
	const notLogic = [
		"export const HABITS = '像真人打字（不带点）/别端着，不用每条都回满';",
		'export const PROMPT_META = Object.freeze({ a: 1 });',
		'export const MAX_BYTES = 4 * 1024;',
		'export const CFG = { a: 1 };'
	];
	for (const line of notLogic) {
		const got = addedExports(mkDiff('+++ b/lib/x.js', `+${line}`));
		assert.deepEqual(got, [], `①这些不是有逻辑的代码，不该被要求测试：${line.slice(0, 40)}`);
	}
	const logic = [
		'export function foo() {}',
		'export class Bar {}',
		'export const f = (a) => a + 1;',
		'export const g = x => x;',
		"export const re = new RegExp('a');",
		'export async function baz() {}'
	];
	for (const line of logic) {
		const got = addedExports(mkDiff('+++ b/lib/x.js', `+${line}`));
		assert.equal(got.length, 1, `①这是有逻辑的代码，必须被算进来：${line}`);
	}
	// 这条专门钉 maskStrings：字符串**内容**里伪造一段箭头函数，不抹就会误判成有逻辑。
	// （红验证：把 maskStrings 换成 line 后必须红 —— 否则等于这条守卫不存在）
	const trap = "export const NOTE = '示例：const f = (a) => a';";
	assert.deepEqual(
		addedExports(mkDiff('+++ b/lib/x.js', `+${trap}`)),
		[],
		`①字符串里长的箭头函数不算代码 —— 必须先 maskStrings 再判：${trap}`
	);
	console.log(`✓ ① 常量/字面量 ${notLogic.length} 种排除（含字符串内伪造箭头函数），逻辑代码 ${logic.length} 种保留`);
}

// ② maskStrings 必须真的抹掉内容（坑③的根）
{
	const masked = maskStrings("const a = '（全角括号）/(斜杠)';");
	assert.ok(!masked.includes('全角括号'), '②字符串内容必须被抹掉');
	assert.ok(masked.startsWith("const a = '"), '②引号要留着（保持结构可判）');
	assert.equal(maskStrings('const b = 1;'), 'const b = 1;', '②没有字符串时原样返回');
	console.log('✓ ② maskStrings 抹内容、留引号');
}

// ③ 覆盖判据必须看「整个 test/」，不是「本次 diff 改过的测试」（坑①）
{
	const diff = mkDiff(
		'+++ b/lib/foo.js',
		'+export function newThing() {}',
		'+++ b/src/other.js',
		'+nothing here'
	);
	// 情形 A：整个 test/ 里已有引用（哪怕本次没改测试）⇒ 算覆盖
	const covered = decide(diff, { readTest: (f) => (f === 'test/a.mjs' ? 'newThing()' : ''), testFiles: ['test/a.mjs'] });
	assert.equal(covered.uncovered.length, 0, '③已存在于别的测试里 ⇒ 不该报（这正是第一版误报 100% 的原因）');
	// 情形 B：整个 test/ 里都没有 ⇒ 报
	const uncovered = decide(diff, { readTest: () => 'nothing', testFiles: ['test/a.mjs'] });
	assert.deepEqual(uncovered.uncovered.map((u) => u.name), ['newThing'], '③整个 test/ 都没有才报');
	console.log('✓ ③ 覆盖判据看整个 test/（不是本次 diff 的测试文件）');
}

// ④ 缺参数要抛，不能悄悄用空语料算出「全部未覆盖」
{
	assert.throws(() => decide(mkDiff('+++ b/lib/x.js', '+export function f() {}')), /readTest/, '④没有 readTest 必须抛');
	assert.throws(() => decide(mkDiff('+++ b/lib/x.js', '+export function f() {}'), { readTest: () => '' }), /testFiles/, '④没有 testFiles 必须抛');
	console.log('✓ ④ 缺参数就抛（不静默算错）');
}

// ⑤ 没有新增导出 ⇒ 零报告（不能把「改了实现」也拦下来）
{
	const diff = mkDiff(
		'+++ b/lib/foo.js',
		'-  const old = 1;',
		'+  const old = 2;',
		'+++ b/test/a.mjs',
		'+import x from "../lib/foo.js";'
	);
	const r = decide(diff, { readTest: () => '', testFiles: ['test/a.mjs'] });
	assert.deepEqual(r.added, [], '⑤改实现不算新增导出');
	assert.deepEqual(r.uncovered, [], '⑤零报告');
	console.log('✓ ⑤ 只改实现不报');
}

// ⑥ changedTestText 只收 test/*.mjs 的新增行
{
	const diff = mkDiff(
		'+++ b/lib/foo.js',
		'+export function f() {}',
		'+++ b/test/a.mjs',
		'+ newThing();',
		'- old();'
	);
	const t = changedTestText(diff);
	assert.equal(t.length, 1, '⑥只收一个 test 文件');
	assert.ok(t[0].text.includes('newThing'), '⑥只收新增行');
	assert.ok(!t[0].text.includes('old()'), '⑥删除行不入');
	console.log('✓ ⑥ changedTestText 只收 test/*.mjs 的新增行');
}

console.log('\nnew-export-gate ok');