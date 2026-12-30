// 「新增导出必须带测试」（scripts/new-export-gate.mjs）的测试。
//
// 为什么必须有（2026-12-02）：这条闸门我在同一轮里踩了三个坑，每个都是「看着对、其实错」：
//   ① 只看本次 diff 改过的 test 文件 ⇒ 回放 80 个提交误报 100%（测试常常在别的提交里）；
//   ② `^\s*(const|let)` 判声明类型 ⇒ 永远不成立（行以 export 开头）⇒ 排除逻辑成了死分支；
//   ③ 用「行里有没有 ( / =>」判是不是代码 ⇒ 中文提示词里的全角括号把 `HABITS` 骗过去了。
// 这三条现在都钉在下面，任何一条退回去都会红。
import assert from 'node:assert/strict';
import { addedExports, changedTestText, decide, hasUsage, maskStrings } from '../scripts/new-export-gate.mjs';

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

// ②b 落单的引号只影响本行：不能因为某个文件里的撇号 / 反引号把后面整段语料
//    （甚至别的文件）当成字符串抹掉 —— 那会让「新增导出必须有测试」误报。
{
	const src = ["// 别写成 don't", "const a = 'x';", 'newThing();'].join('\n');
	const masked = maskStrings(src);
	assert.ok(!masked.includes("'x'"), '②b 同一行的字符串仍然要抹掉');
	assert.ok(masked.includes('newThing()'), '②b 注释里落单的撇号不能吞掉后面整行/整段');

	const stray = maskStrings('// 落单反引号 `\nnewThing();');
	assert.ok(stray.includes('newThing()'), '②b 落单的反引号也不能跨行抹掉后面的代码');
	console.log('✓ ②b 落单引号只影响本行（不会跨文件吞语料）');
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


// ⑦ 常见词假阴性（审查实测）：add/get/run 在 test/ 里遍地都是，
//    裸 \bname\b 会把它们 100% 判成「有测试」。必须认「调用形状」。
{
	assert.equal(hasUsage('const add = 1; add;', 'add'), false, '⑦只作变量名不算用到');
	assert.equal(hasUsage('add(1);', 'add'), true, '⑦被调用算用到');
	assert.equal(hasUsage('obj.add(1);', 'add'), true, '⑦方法调用算用到');
	assert.equal(hasUsage("import { add } from './x.js';", 'add'), true, '⑦import 绑定算用到');
	assert.equal(hasUsage("import {\n  add\n} from './x.js';", 'add'), true, '⑦跨行 import 也算');
	assert.equal(hasUsage('new Foo();', 'Foo'), true, '⑦new 算用到');
	assert.equal(hasUsage('class A extends Foo {}', 'Foo'), true, '⑦extends 算用到');
	// get / run 与 add 同类：裸出现不算，调用/导入才算。
	assert.equal(hasUsage('const get = 1; get;', 'get'), false, '⑦get 只作变量名不算');
	assert.equal(hasUsage('get();', 'get'), true, '⑦get 被调用算');
	assert.equal(hasUsage("import { run } from './x.js';", 'run'), true, '⑦run 作为 import 绑定算');
	assert.equal(hasUsage('const run = 1; run;', 'run'), false, '⑦run 只作变量名不算');
	assert.equal(hasUsage('', 'add'), false, '⑦空语料不算');

	// ⚠️ 光测 hasUsage **不够**（红验证抓到的）：把 decide 里的判据退回裸 \bname\b 时，
	//    上面这些照样全绿 —— 因为 decide 没走 hasUsage。必须有一条从 decide 进去的断言。
	const diff = mkDiff('+++ b/lib/x.js', '+export function add() {}');
	const r = decide(diff, { readTest: () => 'const add = 1;\n', testFiles: ['test/a.mjs'] });
	assert.deepEqual(r.uncovered.map((u) => u.name), ['add'], '⑦decide 层：同名变量不算覆盖（这一条才钉住接线）');
	console.log('✓ ⑦ 常见词不再因裸出现而被判成「已覆盖」（含 decide 层接线）');
}

// ⑧ 跨行声明 / 包装器 / class 表达式（审查实测的 4 类假阴性）
{
	const names = (...lines) => addedExports(mkDiff("+++ b/lib/x.js", ...lines.map((l) => "+" + l))).map((x) => x.name);
	assert.deepEqual(names('export const g =', '  (a) => a'), ['g'], '⑧跨行箭头函数声明');
	assert.deepEqual(names('export const h = memo(() => 1)'), ['h'], '⑧包装器调用');
	assert.deepEqual(names('export const K = class {}'), ['K'], '⑧class 表达式');
	assert.deepEqual(names('export let x = foo ? () => 1 : () => 2'), ['x'], '⑧三元里两个箭头');
	assert.deepEqual(names('export const f = async (a) => {}'), ['f'], '⑧async 箭头');
	console.log('✓ ⑧ 跨行/包装器/class 表达式都不再漏判');
}

// ⑨ b：只被注释提到 ⇒ 必须报（`// 提到 thick()` 不是调用）
{
	const diff = mkDiff('+++ b/lib/foo.js', '+export function thick() {}');
	const r = decide(diff, { readTest: () => "// 这里提到 thick() 但没调用\n", testFiles: ["test/a.mjs"] });
	// 注释里提到一嘴不能让接线测试凭空成立 ⇒ 计入 uncovered；weaklyCovered 只是说明原因。
	assert.deepEqual(r.uncovered.map((u) => u.name), ['thick'], '⑨注释里提到必须报（不是真实调用）');
	assert.deepEqual(r.weaklyCovered, ['thick'], '⑨同时标成弱覆盖，说明「只在注释/字符串里出现过」');

	const r2 = decide(diff, { readTest: () => 'nothing here\n', testFiles: ["test/a.mjs"] });
	assert.deepEqual(r2.uncovered.map((u) => u.name), ['thick'], '⑨b 完全没出现也必须报');
	assert.deepEqual(r2.weaklyCovered, [], '⑨b 完全没出现不算弱覆盖');
	console.log('✓ ⑨ 只在注释里提到也报；弱覆盖仅作说明');
}

// ⑪ c/d：同名定义、再导出、字符串里的文本都不算「用到」
{
	const text = [
		'function localThing() {}',
		'class LocalThing {}',
		'const o = { localThing(a) { return a; } };',
		"export { localThing as moved } from '../lib/x.js';",
		"'localThing() 只是一段文本';"
	].join('\n');
	assert.equal(hasUsage(text, 'localThing'), false, '⑪同文件定义 / 方法简写 / 再导出 / 字符串都不算调用');
	assert.equal(hasUsage('localThing();', 'localThing'), true, '⑪真调用才算');

	// 从 decide 进去再钉一遍（hasUsage 被替换掉不算数，必须看到闸门真的用它）
	const diff = mkDiff('+++ b/lib/x.js', '+export function localThing() {}');
	const r = decide(diff, { readTest: () => `${text}\n`, testFiles: ['test/a.mjs'] });
	assert.deepEqual(r.uncovered.map((u) => u.name), ['localThing'], '⑪decide 层：定义/再导出/字符串不能豁免新导出');

	// import 绑定与再导出必须分开：前者是真接线，后者只是转手。
	assert.equal(hasUsage("import { localThing } from '../lib/x.js';", 'localThing'), true, '⑪import 绑定算用到');
	assert.equal(hasUsage("export { localThing } from '../lib/x.js';", 'localThing'), false, '⑪再导出不算用到');
	console.log('✓ ⑪ 定义/再导出/字符串不豁免；import 绑定与真调用仍算覆盖');
}

// ⑩ 重构搬移/提升已有声明时不误报；但非 lib/scripts 或缩进局部变量删减不能豁免新导出
{
	// 场景 A：把 lib/a.js 内部顶层声明搬出成 lib/b.js 的导出
	const movedDiff = mkDiff(
		'diff --git a/lib/a.js b/lib/a.js',
		'--- a/lib/a.js',
		'+++ b/lib/a.js',
		'-function helper() {}',
		'-const arrowFn = (x) => x;',
		'diff --git a/lib/b.js b/lib/b.js',
		'--- /dev/null',
		'+++ b/lib/b.js',
		'+export function helper() {}',
		'+export const arrowFn = (x) => x;'
	);
	const rMoved = decide(movedDiff, { readTest: () => '', testFiles: ['test/a.mjs'] });
	assert.deepEqual(rMoved.added, [], '⑩a 已有顶层声明搬出为 export 不算全新逻辑，不应误报');

	// 场景 B：仅删了 test/ 里的函数，或仅删了函数体内的缩进局部变量，不能豁免 lib/ 里的新导出
	const nonExemptDiff = mkDiff(
		'diff --git a/test/x.mjs b/test/x.mjs',
		'--- a/test/x.mjs',
		'+++ b/test/x.mjs',
		'-function fromTest() {}',
		'diff --git a/lib/a.js b/lib/a.js',
		'--- a/lib/a.js',
		'+++ b/lib/a.js',
		'-  const localVar = 1;',
		'diff --git a/lib/b.js b/lib/b.js',
		'--- a/lib/b.js',
		'+++ b/lib/b.js',
		'+export function fromTest() {}',
		'+export function localVar() {}'
	);
	const rNonExempt = decide(nonExemptDiff, { readTest: () => '', testFiles: ['test/a.mjs'] });
	assert.deepEqual(
		rNonExempt.uncovered.map((u) => u.name),
		['fromTest', 'localVar'],
		'⑩b test/ 删减或缩进局部变量不能豁免 lib/ 新增导出'
	);
	console.log('✓ ⑩ 重构搬移声明不误报；test/ 删减与缩进局部变量不豁免新导出');
}

// ⑫ 文档（*.md）与 test/ 里的代码块不计入新增导出，但其他目录 .mjs（如 wechat/adapter.mjs）仍受检
{
	const mdAndMjsDiff = mkDiff(
		'+++ b/wechat/README.md',
		'+export class WeChatChannel {}',
		'+++ b/test/helper.mjs',
		'+export function helperOnlyInTest() {}',
		'+++ b/wechat/adapter.mjs',
		'+export function createAdapter() {}'
	);
	const got = addedExports(mdAndMjsDiff).map((x) => `${x.file}:${x.name}`);
	assert.deepEqual(got, ['wechat/adapter.mjs:createAdapter'], '⑫ 文档和 test/ 不算，非 test 的 .mjs 照常检测');
	console.log('✓ ⑫ Markdown 文档代码块不误报，新增非 test .mjs 导出照常检测');
}

// ⑬ 非 lib/scripts 源码目录（如 wechat/）的同 diff 搬移导出同样豁免
{
	const wechatMovedDiff = mkDiff(
		'diff --git a/wechat/a.mjs b/wechat/a.mjs',
		'--- a/wechat/a.mjs',
		'+++ b/wechat/a.mjs',
		'-export function moveMe() {}',
		'diff --git a/wechat/b.mjs b/wechat/b.mjs',
		'--- /dev/null',
		'+++ b/wechat/b.mjs',
		'+export function moveMe() {}'
	);
	const r = decide(wechatMovedDiff, { readTest: () => '', testFiles: ['test/a.mjs'] });
	assert.deepEqual(r.added, [], '⑬ wechat/a.mjs → wechat/b.mjs 搬移导出不应误报');
	console.log('✓ ⑬ wechat/ 同 diff 搬移导出豁免');
}

// ⑭ 行注释中出现 `/*`（例如 `@deepseek-ai/*`）不得吞掉后续真实调用直到下一个 `*/`
{
	const corpus = [
		'// 依赖 @deepseek-ai/* 包',
		'realExportCall(1);',
		'/* 后面有一段块注释 */'
	].join('\n');
	assert.equal(hasUsage(corpus, 'realExportCall'), true, '⑭ 行注释含 /* 不得吞掉后续真实调用');
	console.log('✓ ⑭ 单遍剥注释：行注释含 /* 不吞后续代码');
}

console.log('\nnew-export-gate ok');