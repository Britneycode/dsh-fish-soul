/**
 * 静态检查：tsconfig.check.json 的 include 列表里每个 .js/.mjs 文件必须实际开启类型检查
 * （要么全局 checkJs:true，要么文件头部有 `// @ts-check`）。
 *
 * 防止「把文件加进 tsconfig.check.json 但 checkJs:false 且漏写 // @ts-check」造成的假 typecheck（PR #444 / #475 复盘）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const cfg = JSON.parse(readFileSync(join(root, 'tsconfig.check.json'), 'utf8'));
const includes = Array.isArray(cfg.include) ? cfg.include : [];
const jsFiles = includes.filter((f) => typeof f === 'string' && /\.(?:js|mjs)$/.test(f));
assert.ok(jsFiles.length > 0, 'tsconfig.check.json include 中没有 JS/MJS 文件');

if (cfg.compilerOptions?.checkJs !== true) {
	const unchecked = [];
	for (const rel of jsFiles) {
		const head = readFileSync(join(root, rel), 'utf8').split('\n').slice(0, 5).join('\n');
		if (!/^\s*\/\/\s*@ts-check\b/m.test(head)) unchecked.push(rel);
	}
	assert.deepEqual(
		unchecked,
		[],
		`tsconfig.check.json 里 checkJs:false 且这些文件缺少 // @ts-check（形同未做类型检查）：\n  ${unchecked.join('\n  ')}`
	);
}

console.log(`✓ tsconfig.check.json 全部 ${jsFiles.length} 个 JS/MJS 文件均已实际开启类型检查`);
