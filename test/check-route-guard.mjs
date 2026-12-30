/**
 * 静态检查：写操作路由（POST/PUT/DELETE/PATCH）必须有 sameOrigin 校验。
 *
 * 为什么要有这个测试：
 *   面板路由挂在宿主的 /api/plugins/fish-soul/* 前缀下，任何网页都能发起写请求过来。
 *   sameOrigin 是唯一的 CSRF 防线。漏一个 = 任何网页都能改你的配置 / 删你的记忆。
 *
 * 两种合法模式：
 *   A. 文件级总闸：文件顶部有 if (!sameOrigin(req)) { send(403); return true; }
 *      （routes-douyin.js 就是这种——所有写请求先过总闸，后面不用再逐个加）
 *   B. 逐路由校验：每个写路由（POST/PUT/DELETE/PATCH）if 块里有 sameOrigin(req) 或 guard()
 *      （routes.js / routes-soul.js / routes-v07.js 等是这种）
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { stripCommentsSinglePass } from './_js-scan.mjs';

const dir = join(import.meta.dirname, '..', 'lib');
const files = readdirSync(dir).filter((f) => /^routes(?:-[\w-]+)?\.js$/.test(f)).sort();
assert.ok(files.length >= 10 && files.includes('routes-scheduled-tasks.js'),
	`路由文件扫描范围不完整：仅命中 ${files.join(', ')}`);

const holes = [];

const stripComments = stripCommentsSinglePass;
const ROUTE_BRANCH_RE = /path\s*===\s*'|path\.startsWith\s*\(|path\.match\s*\(|\/[^/\s]+\/\.test\s*\(\s*path\s*\)|\.exec\s*\(\s*path\s*\)/;

for (const f of files) {
	const src = readFileSync(join(dir, f), 'utf8');
	const lines = src.split('\n');

	// 模式 A：真正的文件级总闸 —— 必须在顶层函数体（恰好 1 个 tab 缩进）且在**首个路由分支之前**
	let hasTopLevelGuard = false;
	for (let i = 0; i < Math.min(lines.length, 100); i++) {
		const l = lines[i];
		if (/^\t{1}if\s*\(\s*!sameOrigin\s*\(/.test(l)
			|| (/^\t{1}if\s*\(\s*method\s*!==\s*'POST'\s*\)\s*return\s+false;/.test(l)
				&& /^\t{1}if\s*\(\s*!(?:guard\s*\(\)|sameOrigin\s*\()/.test(lines[i + 1] ?? ''))) {
			hasTopLevelGuard = true;
			break;
		}
		// 跳过早退型路由前缀过滤（如 `if (!path.startsWith('/douyin/')) return false;`），只在进入真正路由分支后停扫
		if (/return\s+false;\s*\}?\s*$/.test(l)) continue;
		if (/^\t{1}(?:const\s+\w+\s*=.*\b)?if\s*\(/.test(l) && ROUTE_BRANCH_RE.test(l)) break;
		if (ROUTE_BRANCH_RE.test(l) && /^\t{1}if\s*\(/.test(l)) break;
		if (/^\t{1}const\s+\w*Match\s*=\s*\/.*\/\.exec\(\s*path\s*\)/.test(l)) break;
	}
	if (hasTopLevelGuard) {
		continue;
	}

	// 模式 B：逐路由检查（剥离注释后再查 sameOrigin / guard()，并覆盖多行 if (method === 'POST') + if (path === ...)）
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const trimmed = line.trim();
		if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
		const indent = line.match(/^(\t*)/)?.[1]?.length ?? 0;
		if (indent > 4) continue;

		const noStrings = line.replace(/'[^']*'|"[^"]*"/g, "''");
		const isWrite = /method\s*===\s*'(?:POST|PUT|DELETE|PATCH)'/.test(line) || /\bpost\b/.test(noStrings);
		const hasPath = ROUTE_BRANCH_RE.test(line);
		const nextHasPath = isWrite && !hasPath && lines.slice(i + 1, i + 4).some((nl) => ROUTE_BRANCH_RE.test(nl));
		if (!isWrite || (!hasPath && !nextHasPath)) continue;

		const window = stripComments(lines.slice(i, i + 7).join('\n'));
		if (!/\bsameOrigin\s*\(|\bguard\s*\(/.test(window)) {
			holes.push(`${f}:${i + 1} ${trimmed.slice(0, 80)}`);
		}
	}
}

assert.deepEqual(holes, [], `这些写路由（POST/PUT/DELETE/PATCH）没有 sameOrigin/guard 校验（CSRF 洞）：\n${holes.join('\n')}`);
console.log(`✓ 写路由 sameOrigin 检查：${files.length} 个路由文件，全部写路由（POST/PUT/DELETE/PATCH）有校验`);
