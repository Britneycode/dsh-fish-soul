#!/usr/bin/env node
/**
 * 递归语法闸 —— 对 lib/（含子目录如 lib/gateway/）、wechat/、受跟踪 scripts/ 跑 `node --check`。
 *
 * 为什么要有这个脚本（2026-12-30）：
 *   CI 原先手写 `for f in lib/*.js lib/*.mjs lib/channels/*.js`，新增子目录 `lib/gateway/` 后
 *   `lib/gateway/host-compat.js` 静默漏出语法检查；同时 bash for 循环在 Windows PowerShell 下不可直接复用。
 *   改成纯 Node 递归扫描并并发校验，保证本地与 CI 覆盖同一份完整文件集合。
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = join(import.meta.dirname, '..');

/**
 * 收集需要做 `node --check` 语法校验的 JS/MJS 源码文件（排除 node_modules 与本地探针脚本）。
 *
 * @param {string} root 仓库根目录
 * @returns {string[]} 相对根路径（posix 分隔、已排序）
 */
export function collectSyntaxTargets(root = ROOT) {
	const out = [];
	const walk = (dir, { excludeVendor = false, excludeProbes = false } = {}) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === 'node_modules') continue;
				if (excludeVendor && entry.name === 'vendor') continue;
				walk(full, { excludeVendor, excludeProbes });
				continue;
			}
			if (!/\.(?:js|mjs)$/.test(entry.name)) continue;
			if (excludeProbes && /^(?:probe|parse|find|diag|dump)-|^verify-(?!pr\.mjs$)/.test(entry.name)) continue;
			out.push(relative(root, full).split('\\').join('/'));
		}
	};
	for (const [sub, opts] of [
		['lib', { excludeVendor: true }],
		['wechat', {}],
		['scripts', { excludeProbes: true }]
	]) {
		const abs = join(root, sub);
		if (existsSync(abs)) walk(abs, opts);
	}
	return out.sort();
}

async function main() {
	const files = collectSyntaxTargets(ROOT);
	if (files.length === 0) {
		console.error('✗ 语法闸受检文件数为 0 —— 检查器失效');
		process.exit(1);
	}
	const failed = [];
	let cursor = 0;
	const workers = Array.from({ length: Math.min(8, files.length) }, async () => {
		while (cursor < files.length) {
			const rel = files[cursor++];
			try {
				await execFileAsync(process.execPath, ['--check', join(ROOT, rel)]);
			} catch (error) {
				const stderr = String(error?.stderr ?? error?.message ?? error).trim();
				failed.push({ file: rel, stderr });
			}
		}
	});
	await Promise.all(workers);
	if (failed.length > 0) {
		console.error(`✗ 语法检查失败（${failed.length}/${files.length} 个文件）：`);
		for (const f of failed) console.error(`  ${f.file}\n${f.stderr}`);
		process.exit(1);
	}
	console.log(`✓ 递归语法闸：${files.length} 个 JS/MJS 文件全部通过 node --check`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	await main();
}
