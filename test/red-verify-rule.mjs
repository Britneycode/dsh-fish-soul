// scripts/red-verify.mjs 的测试。
//
// 为什么必须有这个：
//   红验证工具本身一旦坏了，会给出「已撤回」的假安全感 —— 修复还留在工作区，
//   人却以为验过了。这个工具最危险的两条路径（测试没红 / 还原没成功）都必须被钉住。
//
// 覆盖 4 条分支：
//   ① 正常红：替换 → 测试行为级失败（非 0）→ 退出 0，文件还原
//   ② 假红：替换后测试仍绿 → 退出非 0（守卫没抓住）
//   ③ 替换目标 0 次 / 多次命中 → 退出非 0，文件不动
//   ④ 测试命令偷偷改文件 → 退出非 0 且报「还原后内容被污染」，文件仍还原
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'red-verify.mjs');
const TMP = mkdtempSync(join(tmpdir(), 'red-verify-'));

const TARGET = join(TMP, 'target.mjs');
const ORIGINAL = [
	'export function isAllowed(v) {',
	'\treturn v === 1;',
	'}',
	''
].join('\n');
writeFileSync(TARGET, ORIGINAL, 'utf8');

// 行为级测试：只有真的读 target 的返回值才会红（不是「模块 import 失败」那种假红）。
writeFileSync(join(TMP, 'test-normal.mjs'), [
	"import assert from 'node:assert/strict';",
	"import { isAllowed } from './target.mjs';",
	'assert.equal(isAllowed(1), true);',
	"console.log('green');",
	''
].join('\n'), 'utf8');

// 不覆盖被打补丁那行的测试：补丁再错它也绿。
writeFileSync(join(TMP, 'test-green.mjs'), [
	"import assert from 'node:assert/strict';",
	'assert.equal(1, 1);',
	"console.log('green (patched line not covered)');",
	''
].join('\n'), 'utf8');

// 模拟坏掉的测试命令：跑测试时偷偷篡改目标文件，然后按「红」退出。
writeFileSync(join(TMP, 'test-polluter.mjs'), [
	"import { appendFileSync } from 'node:fs';",
	"appendFileSync(new URL('./target.mjs', import.meta.url), '\\n// dirt\\n');",
	'process.exit(1);',
	''
].join('\n'), 'utf8');

// 多处命中的文件（替换目标必须唯一）。
writeFileSync(join(TMP, 'multi.mjs'), '// dup dup\n', 'utf8');

const quote = (p) => `"${p}"`;
const testCmd = (file) => `${quote(process.execPath)} ${quote(join(TMP, file))}`;
const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: TMP, encoding: 'utf8' });

const assertRestored = (file = TARGET, original = ORIGINAL) => {
	assert.equal(readFileSync(file, 'utf8'), original, `${file} 必须还原成原文`);
};

try {
	// ① 正常红：补丁让行为断言失败 → 退出 0，文件还原
	{
		const r = run([
			'--file', 'target.mjs',
			'--replace', 'return v === 1;=>return v === 2;',
			'--run', testCmd('test-normal.mjs')
		]);
		assert.equal(r.status, 0, `① 应退出 0，实际 ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
		assert.match(r.stdout, /红验证通过/, '① 要打印「红验证通过」');
		assert.match(r.stderr, /AssertionError/, '① 红必须来自行为断言，而不是 import/syntax 之类的假红');
		assertRestored();
		console.log('✓ ① 正常红：行为断言失败 → 退出 0 → 文件已还原');
	}

	// ② 假红：测试没覆盖补丁 → 仍然退出 0 → 工具必须报错
	{
		const r = run([
			'--file', 'target.mjs',
			'--replace', 'return v === 1;=>return v === 2;',
			'--run', testCmd('test-green.mjs')
		]);
		assert.notEqual(r.status, 0, '② 测试仍绿时工具必须退出非 0');
		assert.match(r.stderr, /红验证失败/, '② 要明确报「红验证失败」');
		assertRestored();
		console.log('✓ ② 假红被抓住：测试仍绿 → 退出非 0 → 文件已还原');
	}

	// ③a 替换目标 0 次命中 → 报错且不写盘
	{
		const r = run([
			'--file', 'target.mjs',
			'--replace', 'NOT_PRESENT=>x',
			'--run', testCmd('test-normal.mjs')
		]);
		assert.notEqual(r.status, 0, '③a 0 次命中必须退出非 0');
		assert.match(r.stderr, /0 次命中/, '③a 要报「0 次命中」');
		assertRestored();
		console.log('✓ ③a 0 次命中：退出非 0 → 文件未动');
	}

	// ③b 替换目标多次命中 → 报错且不写盘
	{
		const r = run([
			'--file', 'multi.mjs',
			'--replace', 'dup=>x',
			'--run', testCmd('test-normal.mjs')
		]);
		assert.notEqual(r.status, 0, '③b 多次命中必须退出非 0');
		assert.match(r.stderr, /2 次/, '③b 要报命中次数');
		assertRestored(join(TMP, 'multi.mjs'), '// dup dup\n');
		console.log('✓ ③b 多次命中：退出非 0 → 文件未动');
	}

	// ④ 测试命令偷偷改文件 → 报「还原后内容被污染」，且仍然还原
	{
		const r = run([
			'--file', 'target.mjs',
			'--replace', 'return v === 1;=>return v === 2;',
			'--run', testCmd('test-polluter.mjs')
		]);
		assert.notEqual(r.status, 0, '④ 文件被测试命令污染时必须退出非 0');
		assert.match(r.stderr, /还原后内容被污染/, '④ 要报「还原后内容被污染」');
		assertRestored();
		console.log('✓ ④ 测试命令污染文件：退出非 0 → 原文件仍被还原');
	}
} finally {
	rmSync(TMP, { recursive: true, force: true });
}

console.log('\nred-verify ok');