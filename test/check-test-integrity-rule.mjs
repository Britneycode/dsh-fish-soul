// 测试完整性闸（test/check-test-integrity.mjs）的测试。
//
// 两个方向都必须钉住：
//   ① 该报的没报 —— 删断言 / skip / if (false) / 放宽阈值，每条都要有「必须命中」用例；
//   ② 不该报的报了 —— 原样搬运行、断言改写、收紧阈值、普通数字变化，每条都要有「零命中」用例。
// 只写一半等于没测：太松会沦为噪音，太紧会让正常重构寸步难行。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyzeDiff, analyzeTestDiff, IGNORE_MARK, loosenedThreshold, parseDiff } from './check-test-integrity.mjs';

const root = join(import.meta.dirname, '..');
const entry = (removed, added, file = 'test/sample.mjs') => ({
	file,
	removed: removed.map((text, i) => ({ line: i + 10, text })),
	added: added.map((text, i) => ({ line: i + 10, text }))
});
const rules = (findings) => findings.map((f) => f.rule).sort();

// ① 净删一条断言 ⇒ 必须报 assert-count-drop，并列出被删的行
{
	const got = analyzeTestDiff(entry(['\tassert.equal(res.status, 200);'], []));
	assert.deepEqual(rules(got), ['assert-count-drop'], `①实际规则：${rules(got)}`);
	const msg = got[0].message;
	assert.match(msg, /assert\.equal\(res\.status, 200\)/, '①要列出被删掉的断言原文');
	assert.match(msg, /净减 1/, '①要说清净减了几条');
	assert.match(msg, /为什么错/, '①必须解释为什么错');
	assert.match(msg, /怎么改/, '①必须说清怎么改');
	console.log('✓ ① 删除断言被报出（含证据 / why / how）');
}

// ② 原样搬运（- 与 + 同文）⇒ 不该报
{
	const line = '\tassert.deepEqual(ids, [1, 2]);';
	assert.deepEqual(analyzeTestDiff(entry([line], [line])), [], '②原样搬运不该报');
	console.log('✓ ② 断言行搬家（同文 -/+）不误报');
}

// ③ 一行更严的断言替换一行旧断言（净数不减）⇒ 不该报（40 个合并提交里这类占假阳性的 9/10）
{
	const got = analyzeTestDiff(entry(
		['\tassert.deepEqual(options[0], { a: 1 });'],
		['\tassert.equal(options[0].a, 1);', '\tassert.ok(options[0].b > 0);']
	));
	assert.deepEqual(got, [], '③断言变多/变严时不该报');
	assert.deepEqual(
		analyzeTestDiff(entry(['\tassert.equal(list[0].count, 5);'], ['\tassert.equal(list[0].count, 1);'])),
		[],
		'③已知边界：1:1 原地改写查不出来（净数不变），这是刻意接受的代价'
	);
	console.log('✓ ③ 断言改写 / 原地换值不误报（净数不变）');
}

// ④ 新增 .skip / .only / skip: true ⇒ 必须报
{
	const got = analyzeTestDiff(entry([], ['it.skip("x", () => {});', 'describe.only("y", () => {});', 'test("z", { skip: true }, () => {});']));
	assert.equal(got.filter((f) => f.rule === 'skip-only').length, 3, `④三条都该报，实际 ${got.length}`);
	console.log('✓ ④ 新增 skip / only / skip:true 都被报出');
}

// ⑤ if (false) ⇒ 必须报；注释里提到不报
{
	const got = analyzeTestDiff(entry([], ['if (false) { assert.ok(ok); }', '// 别写 if (false) —— 注释不算']));
	assert.deepEqual(rules(got), ['if-false'], `⑤实际规则：${rules(got)}`);
	console.log('✓ ⑤ if (false) 被报出，注释不误报');
}

// ⑥ 阈值放宽 ⇒ 必须报；收紧 ⇒ 不该报；非断言的数字变化 ⇒ 不该报
{
	assert.equal(loosenedThreshold('assert.ok(n < 3);', 'assert.ok(n < 5);'), '< 3 → < 5', '⑥`<` 变大即放宽');
	assert.equal(loosenedThreshold('assert.ok(n > 10);', 'assert.ok(n > 5);'), '> 10 → > 5', '⑥`>` 变小即放宽');
	assert.equal(loosenedThreshold('assert.ok(n < 5);', 'assert.ok(n < 3);'), null, '⑥收紧不是放宽');
	assert.equal(loosenedThreshold('for (let i = 0; i < 3; i++) {', 'for (let i = 0; i < 30; i++) {'), null, '⑥循环边界不当阈值');
	const got = analyzeTestDiff(entry(['assert.ok(items.length <= 5);'], ['assert.ok(items.length <= 50);']));
	assert.deepEqual(rules(got), ['threshold-loosened'], `⑥实际规则：${rules(got)}`);
	console.log('✓ ⑥ 阈值放宽被报出；收紧 / 循环边界不误报');
}

// ⑦ timeout 变大 ⇒ 报 timeout-loosened；变小不报
{
	const got = analyzeTestDiff(entry(['\t{ timeout: 5000 }'], ['\t{ timeout: 30000 }']));
	assert.deepEqual(rules(got), ['timeout-loosened'], `⑦实际规则：${rules(got)}`);
	assert.deepEqual(analyzeTestDiff(entry(['\t{ timeout: 30000 }'], ['\t{ timeout: 5000 }'])), [], '⑦收紧超时不报');
	console.log('✓ ⑦ 超时放宽被报出，收紧不报');
}

// ⑧ 行尾豁免标记 ⇒ 不报
{
	const got = analyzeTestDiff(entry(['\tassert.equal(a, 1); ' + IGNORE_MARK], []));
	assert.deepEqual(got, [], '⑧带豁免标记的行不报');
	console.log('✓ ⑧ 行尾 `test-integrity:ignore` 可豁免');
}

// ⑧b 注释掉断言（+// assert.equal(...)）必须被抓成 assert-count-drop
{
	const got = analyzeTestDiff(entry(['\tassert.equal(real(), true);'], ['\t// assert.equal(real(), true);']));
	assert.deepEqual(rules(got), ['assert-count-drop'], `⑧b 注释断言必须命中 assert-count-drop，实际：${rules(got)}`);
	console.log('✓ ⑧b 注释掉断言无法绕过 assert-count-drop');
}

// ⑨ 非 test/*.mjs 文件 ⇒ 不看（lib/ 里删 assert 不关测试完整性的事）
{
	assert.deepEqual(analyzeTestDiff(entry(['\tassert.equal(a, 1);'], [], 'lib/foo.js')), [], '⑨非测试文件不扫');
	console.log('✓ ⑨ 只看 test/*.mjs');
}

// ⑩ parseDiff：文件归集与行号
{
	const diff = [
		'diff --git a/test/a.mjs b/test/a.mjs',
		'--- a/test/a.mjs',
		'+++ b/test/a.mjs',
		'@@ -10,2 +10,2 @@',
		'-assert.ok(x);',
		'-assert.ok(y);',
		'+assert.ok(z);',
		' context',
		'diff --git a/lib/b.js b/lib/b.js',
		'--- a/lib/b.js',
		'+++ b/lib/b.js',
		'@@ -1,1 +1,1 @@',
		'-old',
		'+new'
	].join('\n');
	const parsed = parseDiff(diff);
	assert.equal(parsed.length, 2, '⑩两个文件各一条');
	const a = parsed.find((p) => p.file === 'test/a.mjs');
	assert.deepEqual(a.removed.map((r) => [r.line, r.text]), [[10, 'assert.ok(x);'], [11, 'assert.ok(y);']], '⑩删除行号从 hunk 起点起');
	assert.deepEqual(a.added.map((r) => [r.line, r.text]), [[10, 'assert.ok(z);']], '⑩新增行号从 hunk 起点起');
	console.log('✓ ⑩ diff 解析的文件归集与行号正确');
}

// ⑪ analyzeDiff 只统计 test/*.mjs，且 scanned 数正确
{
	const diff = [
		'diff --git a/test/a.mjs b/test/a.mjs',
		'@@ -1,0 +1,1 @@',
		'+it.skip("x", () => {});',
		'diff --git a/docs/x.md b/docs/x.md',
		'@@ -1,0 +1,1 @@',
		'+it.skip in prose'
	].join('\n');
	const { scanned, findings } = analyzeDiff(diff);
	assert.equal(scanned, 1, '⑪只扫 test/*.mjs');
	assert.deepEqual(rules(findings), ['skip-only'], '⑪只在测试文件里命中');
	console.log('✓ ⑪ analyzeDiff 的文件过滤正确');
}

// ⑫ 接线：闸门在 package.json test 链里（CI 的 parallel runner 就是按链跑的）
{
	const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	assert.match(pkg.scripts.test, /node test\/check-test-integrity\.mjs/, '⑫闸门必须登记在 test 链里，否则本地/CI 都不会跑它');
	console.log('✓ ⑫ 闸门已接进 test 链');
}

// ⑬ 接线：CI 必须传 --strict。PR 与 push 共用这一步，补上后两条路径都是硬闸；
//     warn 模式只记录不退出非零，删断言照样能合进 main（#414）。
{
	const wf = readFileSync(join(root, '.github', 'workflows', 'test.yml'), 'utf8');
	assert.match(
		wf,
		/node test\/check-test-integrity\.mjs --base "\$AUTHOR_BASE" --strict/,
		'CI 的测试完整性检查必须带 --strict：warn 模式不会拦下删断言 / 放宽测试的 PR 或 push（#414）'
	);
	console.log('✓ ⑬ CI 测试完整性检查已启用 --strict 硬闸');
}

// ⑭ 整文件删除（deleted file mode）⇒ 不进 assert-count-drop，但要列进 analyzeDiff().deleted 留痕
{
	const diff = [
		'diff --git a/test/gone.mjs b/test/gone.mjs',
		'deleted file mode 100644',
		'--- a/test/gone.mjs',
		'+++ /dev/null',
		'@@ -1,3 +0,0 @@',
		'-assert.equal(a, 1);',
		'-assert.equal(b, 2);',
		'-assert.equal(c, 3);',
		'diff --git a/test/edited.mjs b/test/edited.mjs',
		'--- a/test/edited.mjs',
		'+++ b/test/edited.mjs',
		'@@ -5,1 +5,1 @@',
		'-assert.equal(d, 4);',
		'+'
	].join('\n');
	const parsed = parseDiff(diff);
	assert.equal(parsed.find((p) => p.file === 'test/gone.mjs').deleted, true, '⑭整文件删除要打上 deleted 标记');
	assert.equal(parsed.find((p) => p.file === 'test/edited.mjs').deleted, false, '⑭部分编辑不算删除');
	const { findings, deleted } = analyzeDiff(diff);
	assert.deepEqual(deleted, ['test/gone.mjs'], '⑭整文件删除要列出来让人复核');
	assert.deepEqual(rules(findings), ['assert-count-drop'], '⑭同一文件内删断言仍要报（删除豁免不能顺手把编辑也放过）');
	assert.equal(findings.every((f) => f.file === 'test/edited.mjs'), true, '⑭命中项只来自被编辑的那个文件');
	console.log('✓ ⑭ 整文件删除留痕不误报，同文件删断言照报');
}

console.log('\ncheck-test-integrity ok');