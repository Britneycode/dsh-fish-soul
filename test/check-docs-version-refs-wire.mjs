// `test/check-docs-version-refs.mjs` 的接线测试：闸门必须真的被跑，且扫的目录对。
//
// 为什么单独立一条（2026-12-02）：同 check-commit-author-wire —— 纯函数对 ≠ 闸门生效。
// 这里额外钉一个**真实**事实：盘点时抓到的那两个陈旧点（risks / runbook）必须真的在本仓库里
// 被判为「一致」（修完之后），并且 coverage 边界（history/CHANGELOG 排除）真的成立。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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


const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const testYml = readFileSync(join(root, '.github/workflows/test.yml'), 'utf8');

// ① 登记在 test 链
assert.ok(
	runsCommand(pkg.scripts.test, 'node test/check-docs-version-refs.mjs', true),
	'① check-docs-version-refs.mjs 必须在 package.json 的 test 脚本里'
);
console.log('✓ ① 已登记在 test 链');

// ② 进 CI（纯文档 PR 也要查 —— 它查的就是文档）
// ②b 必须在「纯文档也必跑」那一步里，而且要**真的执行**（不能被注释骗过，见 runsCommand 注释）
const mustRunStep = testYml.slice(testYml.indexOf('安全与版本必跑闸'), testYml.indexOf('fork PR 必须带测试'));
assert.ok(
	runsCommand(mustRunStep, 'node test/check-docs-version-refs.mjs'),
	'② 必须在「安全与版本必跑闸」那一步、并且真的会被执行（不是注释里提到）'
);
console.log('✓ ② CI 里在「纯文档也必跑」那一步');

// ③ 真实仓库回放：当前必须全绿（修完 risks/runbook 之后）
const mod = await import('./check-docs-version-refs.mjs');
const current = pkg.version;
const files = {};
for (const f of ['README.md', 'AGENTS.md', 'PROJECT_INDEX.md', 'docs/risks.md', 'docs/runbook.md']) {
	const abs = join(root, f);
	if (existsSync(abs)) files[f] = readFileSync(abs, 'utf8');
}
const stale = mod.collectStaleRefs(files, current);
assert.deepEqual(
	stale.map((s) => `${s.file}:${s.line} v${s.version}`),
	[],
	`③ 真实仓库里不该有陈旧引用（当前 ${current}）：${stale.map((s) => `${s.file}:${s.line}`).join(', ')}`
);
console.log(`✓ ③ 真实文档全绿（当前 ${current}，扫 ${Object.keys(files).length} 个）`);

// ④ coverage 边界：CHANGELOG / history 的「vX.Y.Z：」历史叙述不能被误报
//    这是规则能立住的前提 —— 误报 100% 的闸门会被 disable 掉。
const hist = '# dsh-fish-soul 变更记录\n- v0.18.9：抖音内部模块化收官\n- v0.15.4：初版';
assert.deepEqual(
	mod.findVersionRefs(hist),
	[],
	'④ CHANGELOG 式的历史叙述（无「当前/回滚点」措辞）不得命中'
);
// ⚠️ 这里**不能**断言「本机某个文件里没有某个字符串」——
//    `docs/risks.md` 在 .gitignore 里，干净检出（CI）上根本不存在，
//    `undefined === false` 为 false ⇒ 这条断言在 CI 必红。
//    第一版就是这么写的，审查在 `git archive` 导出的干净树上复现了。
//    ④ 真正有价值的是上面那条「历史叙述不被误报」；本行只做存在性说明。
console.log(`✓ ④ history/CHANGELOG 式叙述不被误报（本机 risks.md ${files['docs/risks.md'] ? '存在' : '不存在——CI 情形'}）`);

console.log('\ndocs-version-refs-wire ok');