/**
 * 裸 void 静态闸 —— `void this.foo()` 不自己 catch，错误会变成 unhandledRejection。
 *
 * 为什么（docs/risks.md:114）：宿主没有全局 `unhandledRejection` 兜底，
 *   定时器 / 宿主回调里 async 抛出去 = **进程退出**。仓库的排查口径是
 *   `grep -rn "void this\." | grep -v catch`，这条闸把它变成机器检查。
 *
 * 判据：
 *   · 命中语句级 `void this.<...>`（void 的本体是 this 上的方法调用/取值）；
 *   · 同一语句链（允许跨行续写）里没有 `.catch(` ⇒ 红；
 *   · `void` 位于 `try { ... }` 块体内 ⇒ 过（错误由 try/catch 接住）；
 *   · `void 0` / `void (0)` / `void (async () => {})()` 等非 `this.` 形状不扫。
 *
 * 为什么只盯 `void this.`：这是 risks.md 记录的真实故障形状。`void foo()` 里的
 *   foo 也可能是同步函数（`void gateway?.outbox.flush()`），静态加 `.catch` 反而
 *   会 TypeError；跨文件判断 async 又做不到。宁可不误报，交给 code review。
 *
 * 防误报：先抹掉字符串 / 注释再扫（`'void this.x()'` 这种文案不算代码）。
 *
 * 存量：建闸时 6 处裸 void 已补 `.catch`（任务列的 5 处 + weekly.runOne）。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 找「裸 void this.xxx(...)」的行号。
 * @param {string} src
 * @returns {Array<{ line: number, snippet: string }>}
 */
export function findBareVoids(src) {
	const text = String(src ?? '');
	const masked = maskStringsAndComments(text);
	const tryRanges = findTryBlocks(masked);
	const results = [];
	for (const m of masked.matchAll(/\bvoid\b/g)) {
		const exprStart = skipSpaces(masked, m.index + 4);
		// 只认 `void this.…`（含 this?. / this[...]），其余形状不在本闸口径内
		if (!masked.startsWith('this', exprStart)) continue;
		const afterThis = exprStart + 4;
		if (!/[.?\[]/.test(masked[afterThis] ?? '')) continue;
		if (tryRanges.some(([open, close]) => m.index > open && m.index < close)) continue;
		const statement = readStatement(masked, m.index);
		if (hasRejectionHandler(statement)) continue;
		const line = text.slice(0, m.index).split('\n').length;
		results.push({ line, snippet: text.split('\n')[line - 1].trim().slice(0, 120) });
	}
	return results;
}

/** 把字符串 / 模板 / 注释替换成等长空白，避免里面的 `void` / `{` 参与判断。 */
function maskStringsAndComments(src) {
	let out = '';
	let i = 0;
	const n = src.length;
	while (i < n) {
		const ch = src[i];
		const next = src[i + 1];
		if (ch === '/' && next === '/') {
			let j = i;
			while (j < n && src[j] !== '\n') { out += ' '; j += 1; }
			i = j;
			continue;
		}
		if (ch === '/' && next === '*') {
			let j = i;
			while (j < n && !(src[j] === '*' && src[j + 1] === '/')) { out += ' '; j += 1; }
			out += '  ';
			i = Math.min(n, j + 2);
			continue;
		}
		if (ch === '"' || ch === "'" || ch === '`') {
			const quote = ch;
			out += quote;
			let j = i + 1;
			while (j < n) {
				if (src[j] === '\\') { out += '  '; j += 2; continue; }
				if (src[j] === quote) { out += quote; j += 1; break; }
				out += ' ';
				j += 1;
			}
			i = j;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}

/** `try { ... }` 的块体区间（闭合花括号位置）。字符串已抹掉，配对可靠。 */
function findTryBlocks(masked) {
	const ranges = [];
	for (const m of masked.matchAll(/\btry\b\s*\{/g)) {
		const open = m.index + m[0].length - 1;
		let depth = 0;
		for (let i = open; i < masked.length; i += 1) {
			if (masked[i] === '{') depth += 1;
			else if (masked[i] === '}') {
				depth -= 1;
				if (depth === 0) { ranges.push([open, i]); break; }
			}
		}
	}
	return ranges;
}

/**
 * 从 `void` 起截到语句结束：分号；或在括号深度 0 处遇到换行且下一行不是
 * `.catch` / `.then` 这类链式续行；或所在块提前闭合。
 */
function readStatement(masked, start) {
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	for (let i = start; i < masked.length; i += 1) {
		const ch = masked[i];
		if (ch === '(') paren += 1;
		else if (ch === ')') { if (paren > 0) paren -= 1; }
		else if (ch === '[') bracket += 1;
		else if (ch === ']') { if (bracket > 0) bracket -= 1; }
		else if (ch === '{') brace += 1;
		else if (ch === '}') {
			if (brace > 0) brace -= 1;
			else return masked.slice(start, i);
		} else if (ch === ';' && paren === 0 && bracket === 0 && brace === 0) {
			return masked.slice(start, i);
		} else if (ch === '\n' && paren === 0 && bracket === 0 && brace === 0) {
			const next = skipSpaces(masked, i + 1);
			if (masked[next] === '.' || (masked[next] === '?' && masked[next + 1] === '.')) continue;
			return masked.slice(start, i);
		}
	}
	return masked.slice(start);
}

/**
 * 语句链里有没有兜底：`.catch(`，或 `.then(onOk, onErr)` 的第二参数。
 * 第二参数是 rejected 处理器，等价于 catch（gateway-dispatch 里有这种写法）。
 */
function hasRejectionHandler(statement) {
	if (/\.catch\s*\(/.test(statement)) return true;
	for (const m of statement.matchAll(/\.then\s*\(/g)) {
		const open = m.index + m[0].length - 1;
		let depth = 0;
		for (let i = open; i < statement.length; i += 1) {
			const ch = statement[i];
			if (ch === '(' || ch === '[' || ch === '{') depth += 1;
			else if (ch === ')' || ch === ']' || ch === '}') {
				depth -= 1;
				if (depth === 0) break;
			} else if (ch === ',' && depth === 1) return true;
		}
	}
	return false;
}

function skipSpaces(src, i) {
	while (i < src.length && /\s/.test(src[i])) i += 1;
	return i;
}

/** 收集 lib 下的 .js/.mjs（vendor 是第三方原样搬入的，不扫）。 */
function collect(root) {
	const out = [];
	const walk = (d) => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const full = join(d, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === 'vendor') continue;
				walk(full);
				continue;
			}
			if (/\.(js|mjs)$/.test(entry.name)) out.push(relative(root, full).split('\\').join('/'));
		}
	};
	walk(join(root, 'lib'));
	return out;
}

/** 检查器自检：字符串/注释、try、链式 catch、合法 void 的边界。 */
function selfCheck() {
	const hits = (src) => findBareVoids(src).length;
	assert.equal(hits('void this.foo();'), 1, '裸 void 必须命中');
	assert.equal(hits('if (x) void this.foo();'), 1, 'if 后面的裸 void 必须命中');
	assert.equal(hits('void this.foo()\n\t.then((v) => v);'), 1, '.then 不算兜底，必须命中');
	assert.equal(hits('// void this.foo();'), 0, '行注释里的 void 不算');
	assert.equal(hits('/* void this.foo(); */'), 0, '块注释里的 void 不算');
	assert.equal(hits('const s = "void this.foo();";'), 0, '字符串里的 void 不算');
	assert.equal(hits('void 0; void (0);'), 0, 'void 0 是合法用法');
	assert.equal(hits('try { void this.foo(); } catch (e) { report(e); }'), 0, 'try 块内由 catch 接住');
	assert.equal(hits('void this.foo().then((ok) => ok, (e) => report(e));'), 0, '.then 的第二个参数也是兜底');
	assert.equal(hits('void this.foo().catch((e) => report(e));'), 0, '链式 catch 就算兜底');
	assert.equal(hits('void this.foo()\n\t.catch((e) => report(e));'), 0, '跨行 catch 也算兜底');
}

function main() {
	selfCheck();
	const root = join(import.meta.dirname, '..');
	const files = collect(root);
	const violations = [];
	for (const rel of files.sort()) {
		for (const hit of findBareVoids(readFileSync(join(root, rel), 'utf8'))) {
			violations.push({ file: rel, ...hit });
		}
	}
	assert.ok(files.length > 0, '受检文件数为 0 —— 检查器没扫到文件，闸门形同虚设');
	assert.deepEqual(
		violations.map((v) => `${v.file}:${v.line}`),
		[],
		'有裸 void 没兜底（宿主没有全局 unhandledRejection，抛出去就是进程退出）：\n'
		+ violations.map((v) => `  ${v.file}:${v.line}  ${v.snippet}`).join('\n')
		+ '\n怎么改：给调用链补 `.catch(错误处理)`，或把调用放进 try/catch。'
	);
	console.log(`✓ 裸 void 闸：${files.length} 个文件，0 处未兜底`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main();
}