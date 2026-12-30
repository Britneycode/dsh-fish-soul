/**
 * 静态检查 + 契约测试：禁止在 lib/ 里手写 `+ sep` / `startsWith(...sep)` 路径前缀包含判断，
 * 统一复用 lib/path-guard.js 的 `isInside` / `remapPathPrefix`（PR #527 / #545 盘符根教训）。
 *
 * 为什么要有这个检查（2026-12-30）：
 *   `resolve('D:\\')` 与 UNC 根自带尾分隔符，手写 `oldRoot + sep` 会拼出 `D:\\` 导致漏匹配或双反斜杠。
 *   同时本测试用 `path.win32` 与 `path.posix` 双向验证 `isInside` / `remapPathPrefix` 与 `checkDataDir`。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, posix, relative, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isInside, remapPathPrefix } from '../lib/path-guard.js';
import { checkDataDir } from '../lib/data-dir.js';
import { stripCommentsSinglePass } from './_js-scan.mjs';

const RAW_SEP_PREFIX_RE = /\+\s*sep\b|\.endsWith\(\s*sep\s*\)|\.startsWith\([^)]*\bsep\b/;

/**
 * 扫描源码里手写 `+ sep` / `endsWith(sep)` / `startsWith(...sep)` 路径前缀拼接反模式。
 * @param {string} src
 * @param {string} [rel]
 * @returns {Array<{ line: number, snippet: string }>}
 */
export function findRawPathPrefixChecks(src, rel = '') {
	if (rel === 'lib/path-guard.js') return [];
	const rawLines = String(src ?? '').split('\n');
	const codeLines = stripCommentsSinglePass(String(src ?? '')).split('\n');
	const out = [];
	for (let i = 0; i < codeLines.length; i += 1) {
		const code = codeLines[i].trim();
		if (code === '') continue;
		if (RAW_SEP_PREFIX_RE.test(code)) {
			out.push({ line: i + 1, snippet: (rawLines[i] ?? '').trim().slice(0, 110) });
		}
	}
	return out;
}

function collectLibFiles(root) {
	const out = [];
	const walk = (d) => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const full = join(d, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
				walk(full);
				continue;
			}
			if (/\.(?:js|mjs)$/.test(entry.name)) out.push(relative(root, full).split('\\').join('/'));
		}
	};
	walk(join(root, 'lib'));
	return out.sort();
}

function behaviorTests() {
	// 1) Windows 盘符根、UNC 根、兄弟前缀、大小写、..foo 文件名
	assert.equal(isInside('D:\\', 'D:\\workspace\\a.txt', win32), true, '盘符根包含子路径');
	assert.equal(isInside('D:\\', 'd:\\WORKSPACE\\a.txt', win32), true, 'Windows 盘符根忽略大小写');
	assert.equal(isInside('D:\\fish', 'D:\\fish-2\\a.txt', win32), false, '兄弟前缀不得误判包含');
	assert.equal(isInside('C:\\a', 'D:\\a', win32), false, '跨盘符不得误判包含');
	assert.equal(isInside('\\\\srv\\share', '\\\\srv\\share\\sub\\x.db', win32), true, 'UNC 根包含子路径');
	assert.equal(isInside('/tmp/root', '/tmp/root/..foo', posix), true, '..foo 是合法子文件而非父目录逃逸');
	assert.equal(isInside('/tmp/root', '/tmp/root/../escape', posix), false, '.. 逃逸必须拦截');

	// 2) remapPathPrefix 双向盘符根与 UNC 根（PR #545 实测失败场景）
	assert.equal(
		remapPathPrefix('C:\\Users\\u\\.dsh\\fish-soul\\workspace\\a', 'C:\\Users\\u\\.dsh\\fish-soul', 'D:\\', win32),
		'D:\\workspace\\a',
		'搬入盘符根不得拼出双反斜杠 D:\\\\workspace'
	);
	assert.equal(
		remapPathPrefix('D:\\workspace\\a', 'D:\\', 'C:\\Users\\u\\.dsh\\fish-soul', win32),
		'C:\\Users\\u\\.dsh\\fish-soul\\workspace\\a',
		'从盘符根搬出不得漏匹配或吃分隔符'
	);
	assert.equal(
		remapPathPrefix('\\\\srv\\share\\workspace\\a', '\\\\srv\\share', 'D:\\fish-soul', win32),
		'D:\\fish-soul\\workspace\\a',
		'从 UNC 根搬出应正确重映射'
	);
	assert.equal(
		remapPathPrefix('D:\\fish-2\\a', 'D:\\fish', 'E:\\new', win32),
		null,
		'兄弟前缀路径返回 null'
	);

	// 3) checkDataDir 接线校验
	if (process.platform === 'win32') {
		assert.notEqual(checkDataDir('D:\\sub', 'D:\\'), '', '盘符根下的子目录必须判嵌套');
		assert.notEqual(checkDataDir('D:\\', 'D:\\sub'), '', '父盘符根必须判嵌套');
		assert.equal(checkDataDir('D:\\fish-2', 'D:\\fish'), '', '兄弟目录合法');
	} else {
		assert.notEqual(checkDataDir('/tmp/fish/sub', '/tmp/fish'), '', '子目录必须判嵌套');
		assert.equal(checkDataDir('/tmp/fish-2', '/tmp/fish'), '', '兄弟目录合法');
	}

	// 4) 扫描器自检
	assert.equal(findRawPathPrefixChecks('const c = nCur.endsWith(sep) ? nCur : nCur + sep;', 'lib/x.js').length, 1);
	assert.equal(findRawPathPrefixChecks('if (p.startsWith(root + sep)) {}', 'lib/x.js').length, 1);
	assert.equal(findRawPathPrefixChecks('// root + sep', 'lib/x.js').length, 0);
	assert.equal(findRawPathPrefixChecks('const c = root + sep;', 'lib/path-guard.js').length, 0);
}

function main() {
	behaviorTests();
	const root = join(import.meta.dirname, '..');
	const listOnly = process.argv.includes('--list');
	const files = collectLibFiles(root);
	assert.ok(files.length > 0, '受检文件数为 0 —— 检查器失效');
	const violations = [];
	for (const rel of files) {
		for (const hit of findRawPathPrefixChecks(readFileSync(join(root, rel), 'utf8'), rel)) {
			violations.push({ file: rel, ...hit });
		}
	}
	if (listOnly) {
		console.log(`dry-run（扫描 ${files.length} 个 lib 文件）：命中 ${violations.length} 处`);
		for (const v of violations) console.log(`  ${v.file}:${v.line}  ${v.snippet}`);
		process.exit(0);
	}
	assert.deepEqual(
		violations.map((v) => `${v.file}:${v.line}`),
		[],
		'发现手写 `+ sep` / `endsWith(sep)` 路径前缀判断（盘符根 D:\\ 与 UNC 根极易出错，PR #527/#545 教训）：\n'
		+ violations.map((v) => `  ${v.file}:${v.line}  ${v.snippet}`).join('\n')
		+ '\n怎么改：统一复用 lib/path-guard.js 的 isInside(root, target) / remapPathPrefix(target, from, to)。'
	);
	console.log(`✓ 路径前缀安全闸：${files.length} 个 lib 文件，0 处手写 sep 拼接；盘符根/UNC 根契约全过`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main();
}
