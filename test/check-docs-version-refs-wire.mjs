// `test/check-docs-version-refs.mjs` 的接线测试：闸门必须真的被跑，且扫的目录对。
//
// 为什么单独立一条（2026-12-02）：同 check-commit-author-wire —— 纯函数对 ≠ 闸门生效。
// 这里额外钉一个**真实**事实：盘点时抓到的那两个陈旧点（risks / runbook）必须真的在本仓库里
// 被判为「一致」（修完之后），并且 coverage 边界（history/CHANGELOG 排除）真的成立。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const testYml = readFileSync(join(root, '.github/workflows/test.yml'), 'utf8');

// ① 登记在 test 链
assert.ok(
	pkg.scripts.test.includes('node test/check-docs-version-refs.mjs'),
	'① check-docs-version-refs.mjs 必须在 package.json 的 test 脚本里'
);
console.log('✓ ① 已登记在 test 链');

// ② 进 CI（纯文档 PR 也要查 —— 它查的就是文档）
const mustRunStep = testYml.slice(testYml.indexOf('安全与版本必跑闸'), testYml.indexOf('fork PR 必须带测试'));
assert.ok(
	mustRunStep.includes('test/check-docs-version-refs.mjs'),
	'② 必须在「安全与版本必跑闸」那一步：改文档的 PR 也要被查'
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
assert.ok(files['docs/risks.md']?.includes('version-refs:ignore') === false, '④（本仓 risks 未使用豁免标记，属正常）');
console.log('✓ ④ history/CHANGELOG 式叙述不被误报');

console.log('\ndocs-version-refs-wire ok');