/**
 * 共享 JS 词法轻量扫描辅助（零依赖，单遍状态机）。
 *
 * 为什么单独抽出来（2026-12-30）：
 *   ① 此前 `maskStringsAndComments` 在 check-unhandled-void / check-dep-methods / check-silent-catch
 *     三处各抄了一份；
 *   ② `scripts/new-export-gate.mjs` 与 `test/check-route-guard.mjs` 用两遍正则先删块注释再删行注释，
 *     行注释里出现 `/*`（例如 `@deepseek-ai/*`）会把后续代码吞到下一个 `*\/`（docs/engineering-lessons.md 挂账）。
 *   统一走单遍扫描，保持长度与换行不变，索引可直接回原文取行号。
 */

/**
 * 单遍把字符串、模板字面量、行注释、块注释替换成等长空白（保留换行符与引号外廓）。
 * @param {string} src
 * @returns {string}
 */
export function maskStringsAndComments(src) {
	const text = String(src ?? '');
	let out = '';
	let i = 0;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		const next = text[i + 1];
		if (ch === '/' && next === '/') {
			let j = i;
			while (j < n && text[j] !== '\n') { out += ' '; j += 1; }
			i = j;
			continue;
		}
		if (ch === '/' && next === '*') {
			let j = i + 2;
			out += '  ';
			while (j < n && !(text[j] === '*' && text[j + 1] === '/')) {
				out += text[j] === '\n' ? '\n' : ' ';
				j += 1;
			}
			if (j < n) { out += '  '; i = j + 2; }
			else { i = n; }
			continue;
		}
		if (ch === '"' || ch === "'" || ch === '`') {
			const quote = ch;
			out += quote;
			let j = i + 1;
			while (j < n) {
				if (text[j] === '\\') {
					out += ' ';
					if (j + 1 < n) out += text[j + 1] === '\n' ? '\n' : ' ';
					j += 2;
					continue;
				}
				if (text[j] === quote) { out += quote; j += 1; break; }
				out += text[j] === '\n' ? '\n' : ' ';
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

/**
 * 单遍剥离行注释与块注释（保留换行符，调用方应先抹掉字符串或确保不把字符串内 // 误判为注释）。
 * 相比「先删块注释再删行注释」的两遍正则，行注释里的 `/*`（如 `@deepseek-ai/*`）不会吞掉后续代码。
 * @param {string} src
 * @returns {string}
 */
export function stripCommentsSinglePass(src) {
	return String(src ?? '').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

/**
 * 在已 mask 源码里从 `{` 找配对的 `}`；找不到返回 -1。
 * @param {string} masked
 * @param {number} openIdx
 * @returns {number}
 */
export function findMatchingBrace(masked, openIdx) {
	let depth = 0;
	for (let i = openIdx; i < masked.length; i += 1) {
		if (masked[i] === '{') depth += 1;
		else if (masked[i] === '}') {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}
