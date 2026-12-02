// `test/check-commit-author.mjs` 的**接线**测试：这个闸门必须真的接进 test 链和 CI。
//
// 为什么单独立一条（2026-12-02）：`check-commit-author-rule.mjs` 只证明纯函数判得对。
// 纯函数正确 ≠ 闸门生效 —— 本项目栽过 6 次「函数写好了但没接进去」（AGENTS.md 记着）。
// 这条从**文件与配置**两个外部事实去断言，撤掉接线就会红。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const testYml = readFileSync(join(root, '.github/workflows/test.yml'), 'utf8');

// ① 必须登记在 package.json 的 test 链里（否则 npm test / check-test-chain 都看不到它）
assert.ok(
	runsCommand(pkg.scripts.test, 'node test/check-commit-author.mjs', true),
	'① test/check-commit-author.mjs 必须出现在 package.json 的 test 脚本里；否则本地 npm test 不会跑它'
);
console.log('✓ ① 已登记在 package.json 的 test 链');

// ② 必须在 CI 里被调用（放在「安全与版本必跑闸」，纯文档 PR 也过）
assert.ok(
	runsCommand(testYml, 'node test/check-commit-author.mjs'),
	'② .github/workflows/test.yml 里必须有 node test/check-commit-author.mjs；否则 CI 不会拦'
);
// ②b 必须在「纯文档也必跑」的那一步里 —— 提交作者跟文档改动无关，但它在任何 PR 上都可能有新提交
const mustRunStep = testYml.slice(testYml.indexOf('安全与版本必跑闸'), testYml.indexOf('fork PR 必须带测试'));
assert.ok(
	mustRunStep.includes('test/check-commit-author.mjs'),
	'②b 它必须在「安全与版本必跑闸」那一步里：放在快速闸里会被纯文档 PR 跳过'
);
console.log('✓ ② CI 里在「纯文档也必跑」那一步');

// ③ 纯函数必须可 import（CLI 守卫没写坏，否则 rule 测试会崩在副作用上）
const mod = await import('./check-commit-author.mjs');
assert.equal(typeof mod.rejectReason, 'function', '③必须导出 rejectReason');
assert.equal(typeof mod.parseAuthors, 'function', '③必须导出 parseAuthors');
console.log('✓ ③ 纯函数可独立 import（import 时不执行 CLI 逻辑）');

/**
 * 文本里是否存在**真的会执行**的这条命令。
 *
 * 为什么不能 `text.includes(cmd)`（2026-12-02 审查实测）：
 *   · YAML 里 `# node test/x.mjs  (disabled)` 是注释，includes 照样命中；
 *   · package.json 的 test 链是**单行** 15KB，`echo "node test/x.mjs"` 也在同一行，
 *     按行判必然失效（红验证②实测仍绿）。
 * ⇒ 正确单位是「一条命令」：按 `&&` 与换行切开，逐条 trim 后**以命令本身开头**才算。
 * @param {string} text
 * @param {string} cmd 形如 `node test/check-commit-author.mjs`（不带参数）
 * @param {boolean} [exact] true = 必须整条相等（package.json 用）；false = 以它开头（YAML 可能带参数）
 * @returns {boolean}
 */
export function runsCommand(text, cmd, exact = false) {
	const units = String(text ?? "")
		.split(/&&|\r?\n/)
		.map((s) => s.trim())
		.filter((s) => s !== "" && !s.startsWith("#") && !s.startsWith("//") && !s.startsWith("*"));
	return units.some((u) => (exact ? u === cmd : u === cmd || u.startsWith(cmd + " ")));
}


console.log('\ncommit-author-wire ok');