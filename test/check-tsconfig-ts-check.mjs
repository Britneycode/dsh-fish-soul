/**
 * 静态检查：tsconfig.check.json 与 `// @ts-check` 双向一致。
 *
 * 正向：tsconfig.check.json 的 include 列表里每个 .js/.mjs 文件必须实际开启类型检查
 *   （要么全局 checkJs:true，要么文件头部前 5 行有 `// @ts-check`），防假 typecheck（PR #444 / #475）。
 * 反向：lib/（不含 vendor）与 wechat/ 下凡标了 `// @ts-check` 的文件，必须登记进
 *   tsconfig.check.json include，防止写了 `// @ts-check` 却从未被 CI typecheck 跑过
 *   （2026-12-30 盘点实测：`lib/gateway/host-compat.js` 漏在 include 外）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const TS_CHECK_RE = /^\s*\/\/\s*@ts-check\b/m;

/** 判断源码前 5 行是否标注 `// @ts-check`。 */
export function hasTsCheckHeader(src) {
	return TS_CHECK_RE.test(String(src ?? '').split('\n').slice(0, 5).join('\n'));
}

/**
 * 纯函数双向比对：找出 include 里漏标 `@ts-check` 的文件，以及磁盘已标 `@ts-check` 却漏进 include 的文件。
 *
 * @param {{ compilerOptions?: { checkJs?: boolean }, include?: string[] }} cfg
 * @param {Array<{ file: string, src: string }>} diskFiles
 * @returns {{ uncheckedInInclude: string[], unlistedTsCheck: string[] }}
 */
export function findTsCheckMismatches(cfg, diskFiles) {
	const includes = Array.isArray(cfg?.include) ? cfg.include : [];
	const jsIncludes = includes.filter((f) => typeof f === 'string' && /\.(?:js|mjs)$/.test(f));
	const includeSet = new Set(jsIncludes);
	const byFile = new Map(diskFiles.map((d) => [d.file, d.src]));

	const uncheckedInInclude = [];
	if (cfg?.compilerOptions?.checkJs !== true) {
		for (const rel of jsIncludes) {
			const src = byFile.get(rel);
			if (src !== undefined && !hasTsCheckHeader(src)) uncheckedInInclude.push(rel);
		}
	}

	const unlistedTsCheck = [];
	for (const { file, src } of diskFiles) {
		if (hasTsCheckHeader(src) && !includeSet.has(file)) unlistedTsCheck.push(file);
	}
	return { uncheckedInInclude, unlistedTsCheck };
}

function collectSourceFiles(root) {
	const out = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
				walk(full);
				continue;
			}
			if (/\.(?:js|mjs)$/.test(entry.name)) out.push(relative(root, full).split('\\').join('/'));
		}
	};
	for (const top of ['lib', 'wechat']) {
		const abs = join(root, top);
		if (existsSync(abs)) walk(abs);
	}
	return out.sort();
}

function selfCheck() {
	const r1 = findTsCheckMismatches(
		{ compilerOptions: { checkJs: false }, include: ['lib/a.js', 'lib/b.js'] },
		[
			{ file: 'lib/a.js', src: '// @ts-check\nexport const a = 1;\n' },
			{ file: 'lib/b.js', src: 'export const b = 2;\n' },
			{ file: 'lib/gateway/c.js', src: '// @ts-check\nexport const c = 3;\n' }
		]
	);
	assert.deepEqual(r1.uncheckedInInclude, ['lib/b.js'], '正向：include 里缺 // @ts-check 必须命中');
	assert.deepEqual(r1.unlistedTsCheck, ['lib/gateway/c.js'], '反向：写了 // @ts-check 却未进 include 必须命中');
	const r2 = findTsCheckMismatches(
		{ compilerOptions: { checkJs: true }, include: ['lib/b.js'] },
		[{ file: 'lib/b.js', src: 'export const b = 2;\n' }]
	);
	assert.deepEqual(r2.uncheckedInInclude, [], 'checkJs:true 时不要求头部 // @ts-check');
	assert.deepEqual(r2.unlistedTsCheck, []);
}

function main() {
	selfCheck();
	const root = join(import.meta.dirname, '..');
	const cfg = JSON.parse(readFileSync(join(root, 'tsconfig.check.json'), 'utf8'));
	const includes = Array.isArray(cfg.include) ? cfg.include : [];
	const jsFiles = includes.filter((f) => typeof f === 'string' && /\.(?:js|mjs)$/.test(f));
	assert.ok(jsFiles.length > 0, 'tsconfig.check.json include 中没有 JS/MJS 文件');

	const diskPaths = collectSourceFiles(root);
	assert.ok(diskPaths.length > 0, '受检源码文件数为 0 —— 检查器失效');
	const allPaths = [...new Set([...diskPaths, ...jsFiles])];
	const diskFiles = allPaths.map((file) => ({ file, src: readFileSync(join(root, file), 'utf8') }));
	const { uncheckedInInclude, unlistedTsCheck } = findTsCheckMismatches(cfg, diskFiles);

	assert.deepEqual(
		uncheckedInInclude,
		[],
		'tsconfig.check.json 里 checkJs:false 且这些文件缺少 // @ts-check（形同未做类型检查）：\n  '
		+ uncheckedInInclude.join('\n  ')
		+ '\n怎么改：在文件首行添加 `// @ts-check`，或从 tsconfig.check.json 移除。'
	);
	assert.deepEqual(
		unlistedTsCheck,
		[],
		'这些文件已标注 // @ts-check 但未登记进 tsconfig.check.json（CI 里的 npm run typecheck 根本不会检查它们）：\n  '
		+ unlistedTsCheck.join('\n  ')
		+ '\n怎么改：把它们加入 tsconfig.check.json 的 include 数组并运行 npm run typecheck。'
	);
	console.log(`✓ tsconfig.check.json 双向一致：全部 ${jsFiles.length} 个 @ts-check 文件均纳入类型检查（扫描 ${diskPaths.length} 个源码文件）`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main();
}
