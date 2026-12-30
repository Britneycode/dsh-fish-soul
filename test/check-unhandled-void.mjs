/**
 * 裸 void 与无兜底 async 定时器静态闸 —— `void this.foo()` 与 `setTimeout/setInterval(async () => ...)`
 * 不自己 catch，错误会变成 unhandledRejection。
 *
 * 为什么（docs/risks.md）：宿主没有全局 `unhandledRejection` 兜底，
 *   定时器 / 宿主回调里 async 抛出去 = **进程退出**。
 *
 * 判据：
 *   1) 裸 void：命中 `void this.<...>` 且同一语句链（允许跨行）没有 `.catch(` 或 `.then(ok, err)` ⇒ 红；
 *   2) async 定时器：命中 `setTimeout(async ...)` / `setInterval(async ...)` 且回调体未整体包在顶层
 *      `try { ... } catch ...` 中 ⇒ 红（2026-12-30 盘点实测：`lib/channels/douyin-host.js:240` 漏网）。
 *
 * 防误报：经 test/_js-scan.mjs 单遍抹掉字符串与注释后再扫。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { maskStringsAndComments, findMatchingBrace } from './_js-scan.mjs';

/**
 * 找「裸 void this.xxx(...)」的行号。
 * @param {string} src
 * @returns {Array<{ line: number, snippet: string }>}
 */
export function findBareVoids(src) {
	const text = String(src ?? '');
	const masked = maskStringsAndComments(text);
	const results = [];
	for (const m of masked.matchAll(/\bvoid\b/g)) {
		const exprStart = skipSpaces(masked, m.index + 4);
		// 只认 `void this.…`（含 this?. / this[...]），其余形状不在本闸口径内
		if (!masked.startsWith('this', exprStart)) continue;
		const afterThis = exprStart + 4;
		if (!/[.?\[]/.test(masked[afterThis] ?? '')) continue;
		const statement = readStatement(masked, m.index);
		if (hasRejectionHandler(statement)) continue;
		const line = text.slice(0, m.index).split('\n').length;
		results.push({ line, snippet: text.split('\n')[line - 1].trim().slice(0, 120) });
	}
	return results;
}

/**
 * 找「未整体包在顶层 try/catch 里的 setTimeout/setInterval(async ...)」行号。
 * @param {string} src
 * @returns {Array<{ line: number, snippet: string }>}
 */
export function findUnhandledAsyncTimers(src) {
	const text = String(src ?? '');
	const masked = maskStringsAndComments(text);
	const lines = text.split('\n');
	const results = [];
	const re = /\bset(?:Timeout|Interval)\s*\(\s*async\b/g;
	for (const m of masked.matchAll(re)) {
		const line = text.slice(0, m.index).split('\n').length;
		const snippet = (lines[line - 1] ?? '').trim().slice(0, 120);
		// 找到 async 回调的参数列表结束位置（arrow `=>` 或 function `)` 后紧跟的 `{`）
		let i = m.index + m[0].length;
		i = skipSpaces(masked, i);
		if (masked.startsWith('function', i) && !/[\w$]/.test(masked[i + 8] ?? '')) {
			i = skipSpaces(masked, i + 8);
			// 可选具名函数名
			if (/[A-Za-z_$]/.test(masked[i] ?? '')) {
				while (i < masked.length && /[\w$]/.test(masked[i])) i += 1;
				i = skipSpaces(masked, i);
			}
		}
		if (masked[i] === '(') {
			let p = 0;
			while (i < masked.length) {
				if (masked[i] === '(') p += 1;
				else if (masked[i] === ')') { p -= 1; if (p === 0) { i += 1; break; } }
				i += 1;
			}
		} else {
			// 单参数箭头函数：async x => ...
			while (i < masked.length && /[\w$]/.test(masked[i])) i += 1;
		}
		i = skipSpaces(masked, i);
		if (masked.startsWith('=>', i)) i = skipSpaces(masked, i + 2);
		// 表达式体箭头函数（没有 `{`）不可能有顶层 try/catch ⇒ 直接命中
		if (masked[i] !== '{') {
			results.push({ line, snippet });
			continue;
		}
		const bodyClose = findMatchingBrace(masked, i);
		if (bodyClose === -1) continue;
		const innerStart = skipSpaces(masked, i + 1);
		if (!masked.startsWith('try', innerStart) || /[\w$]/.test(masked[innerStart + 3] ?? '')) {
			results.push({ line, snippet });
			continue;
		}
		const tryOpen = skipSpaces(masked, innerStart + 3);
		if (masked[tryOpen] !== '{') { results.push({ line, snippet }); continue; }
		const tryClose = findMatchingBrace(masked, tryOpen);
		if (tryClose === -1 || tryClose >= bodyClose) { results.push({ line, snippet }); continue; }
		const afterTry = skipSpaces(masked, tryClose + 1);
		// 必须有 catch 块（仅有 finally 不吸收 rejection）
		if (!masked.startsWith('catch', afterTry) || /[\w$]/.test(masked[afterTry + 5] ?? '')) {
			results.push({ line, snippet });
			continue;
		}
		let c = skipSpaces(masked, afterTry + 5);
		if (masked[c] === '(') {
			let p = 0;
			while (c < masked.length) {
				if (masked[c] === '(') p += 1;
				else if (masked[c] === ')') { p -= 1; if (p === 0) { c += 1; break; } }
				c += 1;
			}
			c = skipSpaces(masked, c);
		}
		if (masked[c] !== '{') { results.push({ line, snippet }); continue; }
		const catchClose = findMatchingBrace(masked, c);
		if (catchClose === -1 || catchClose >= bodyClose) { results.push({ line, snippet }); continue; }
		// 允许 catch 后可选跟一个 finally { ... }，但不能在 try/catch 外还有额外语句
		let tail = skipSpaces(masked, catchClose + 1);
		if (masked.startsWith('finally', tail) && !/[\w$]/.test(masked[tail + 7] ?? '')) {
			const finOpen = skipSpaces(masked, tail + 7);
			const finClose = masked[finOpen] === '{' ? findMatchingBrace(masked, finOpen) : -1;
			if (finClose === -1 || finClose >= bodyClose) { results.push({ line, snippet }); continue; }
			tail = skipSpaces(masked, finClose + 1);
		}
		while (tail < bodyClose && (masked[tail] === ';' || /\s/.test(masked[tail]))) tail += 1;
		if (tail !== bodyClose) {
			results.push({ line, snippet });
		}
	}
	return results;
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

/** 收集 lib 与 wechat 下的 .js/.mjs（vendor 是第三方原样搬入的，不扫）。 */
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
	try { walk(join(root, 'wechat')); } catch { /* wechat 目录不存在时忽略 */ }
	return out;
}

/** 检查器自检：裸 void 与 async 定时器边界。 */
function selfCheck() {
	const hits = (src) => findBareVoids(src).length;
	assert.equal(hits('void this.foo();'), 1, '裸 void 必须命中');
	assert.equal(hits('if (x) void this.foo();'), 1, 'if 后面的裸 void 必须命中');
	assert.equal(hits('void this.foo()\n\t.then((v) => v);'), 1, '.then 不算兜底，必须命中');
	assert.equal(hits('// void this.foo();'), 0, '行注释里的 void 不算');
	assert.equal(hits('/* void this.foo(); */'), 0, '块注释里的 void 不算');
	assert.equal(hits('const s = "void this.foo();";'), 0, '字符串里的 void 不算');
	assert.equal(hits('void 0; void (0);'), 0, 'void 0 是合法用法');
	assert.equal(hits('try { void this.foo(); } catch (e) { report(e); }'), 1, 'try/catch 接不住异步 rejection，必须命中');
	assert.equal(hits('void this.foo().then((ok) => ok, (e) => report(e));'), 0, '.then 的第二个参数也是兜底');
	assert.equal(hits('void this.foo().catch((e) => report(e));'), 0, '链式 catch 就算兜底');
	assert.equal(hits('void this.foo()\n\t.catch((e) => report(e));'), 0, '跨行 catch 也算兜底');

	const tHits = (src) => findUnhandledAsyncTimers(src).length;
	assert.equal(tHits('setTimeout(async () => { await foo(); }, 100);'), 1, '无 try/catch 的 async setTimeout 必须命中');
	assert.equal(tHits('setInterval(async () => await foo(), 100);'), 1, '表达式体 async setInterval 必须命中');
	assert.equal(tHits('setTimeout(async () => { try { await foo(); } finally { clean(); } }, 100);'), 1, '仅有 try/finally 不吸收异常，必须命中');
	assert.equal(tHits('setTimeout(async () => { try { await foo(); } catch (e) { log(e); } await bar(); }, 100);'), 1, 'try/catch 外仍有语句，必须命中');
	assert.equal(tHits('setTimeout(async () => { try { await foo(); } catch (e) { log(e); } }, 100);'), 0, '整体包在 try/catch 里应放行');
	assert.equal(tHits('setInterval(async function() { try { await foo(); } catch { /* 忽略 */ } finally { done(); } }, 100);'), 0, '完整 try/catch/finally 应放行');
	assert.equal(tHits('// setTimeout(async () => { await foo(); }, 100);'), 0, '注释里的 async timer 不算');
}

function main() {
	selfCheck();
	const root = join(import.meta.dirname, '..');
	const files = collect(root);
	const violations = [];
	const timerViolations = [];
	for (const rel of files.sort()) {
		const src = readFileSync(join(root, rel), 'utf8');
		for (const hit of findBareVoids(src)) violations.push({ file: rel, ...hit });
		for (const hit of findUnhandledAsyncTimers(src)) timerViolations.push({ file: rel, ...hit });
	}
	assert.ok(files.length > 0, '受检文件数为 0 —— 检查器没扫到文件，闸门形同虚设');
	assert.deepEqual(
		violations.map((v) => `${v.file}:${v.line}`),
		[],
		'有裸 void 没兜底（宿主没有全局 unhandledRejection，抛出去就是进程退出）：\n'
		+ violations.map((v) => `  ${v.file}:${v.line}  ${v.snippet}`).join('\n')
		+ '\n怎么改：给调用链补 `.catch(错误处理)`，或 `.then(onOk, onErr)`。'
	);
	assert.deepEqual(
		timerViolations.map((v) => `${v.file}:${v.line}`),
		[],
		'有 setTimeout/setInterval(async ...) 未整体包在顶层 try/catch 中（抛出去即 unhandledRejection 退进程）：\n'
		+ timerViolations.map((v) => `  ${v.file}:${v.line}  ${v.snippet}`).join('\n')
		+ '\n怎么改：将整个 async 回调体包进 `try { ... } catch (error) { ... }`，或改为同步回调 + `.catch(...)`。'
	);
	console.log(`✓ 裸 void 与 async 定时器闸：${files.length} 个文件，0 处未兜底`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main();
}
