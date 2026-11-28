/**
 * 静态检查：仓库里的脚本不能调用 `git stash`。
 *
 * 为什么要有这个检查（2026-11-28）：
 *   `git stash` 是这台机器上最容易造成不可恢复损失的操作之一：
 *   ① `git stash push -- <path>` 会连**未跟踪文件**一起 stash；
 *   ② `git stash pop` 可能把**别的 stash** 的内容解进工作树
 *     —— 2026-11-16 就真把主人两个 stash 解进了工作树；
 *   ③ 验红本该用 `git checkout <base> -- <file>`，用 stash 验红是错的。
 *   「别用 stash」这条本身机械化不了（它是人的操作习惯），
 *   但「脚本里写了 git stash」可以 —— 那就是自动化的、无人看管的、更危险的版本。
 *
 * 允许的例外：注释里提到 `git stash`（讲道理不算调用）。
 * 判据是**代码行**（去掉行注释后）里出现 `git stash` / `stash push` / `stash pop` / `stash drop`。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const SCAN_DIRS = ['scripts', 'test', 'lib'];
const CODE_EXT = /\.(mjs|cjs|js|sh|bash|ps1)$/;

/** 去掉行注释与块注释，只留代码 */
function stripComments(src) {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.split('\n')
		.map((l) => l.replace(/(^|\s)\/\/.*$/, ''))
		.join('\n');
}

function walk(dir, out = []) {
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		if (e.name === 'node_modules') continue;
		const p = join(dir, e.name);
		if (e.isDirectory()) walk(p, out);
		else if (CODE_EXT.test(e.name)) out.push(p);
	}
	return out;
}

// 这些文件自己就是在讲 stash 规矩（含本检查），跳过自指
const SELF = new Set([join(root, 'test', 'check-no-stash-scripts.mjs')]);

const RISKY = /\bgit\s+stash\b|\bstash\s+(push|pop|drop|apply|list)\b/;
const hits = [];

for (const d of SCAN_DIRS) {
	let files;
	try {
		files = walk(join(root, d));
	} catch {
		continue; // 目录不存在（例如裁剪过的分发包）
	}
	for (const f of files) {
		if (SELF.has(f)) continue;
		const code = stripComments(readFileSync(f, 'utf8'));
		code.split('\n').forEach((line, i) => {
			if (RISKY.test(line)) hits.push(`${f.replace(root, '').slice(1)}:${i + 1}  ${line.trim()}`);
		});
	}
}

assert.deepEqual(
	hits,
	[],
	'仓库脚本里出现 git stash 调用 —— 它会连未跟踪文件一起暂存、pop 还可能解错 stash。\n' +
		'验红请用 `git checkout <base> -- <file>`，验完 `git checkout HEAD -- <file>` 还原。\n' +
		`命中：\n${hits.join('\n')}`
);

console.log('✓ 仓库脚本里没有 git stash 调用');
