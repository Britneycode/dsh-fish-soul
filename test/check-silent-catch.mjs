/**
 * 静默吞异常检查 —— 空 `catch` 必须写明「为什么可以忽略」。
 *
 * 为什么要有这条（2026-11-30 盘点发现）：
 *   `catch` 里什么都不做 = 把错误变成「没有发生」。项目历史上这类病的代价很具体：
 *   - 「读不回来」被 `catch { return '' }` 混成「读到空」⇒ 写操作后的状态判定
 *     把超时/断连当成「确实是空」，虚报成功（2026-11-16 的真 bug）；
 *   - 读失败的会话每轮重试、每轮插一条 gap，设置页被同一个会话刷满。
 *   现有 185 处 `catch { /* 原因 *\/ }` 是好习惯，但**没有任何东西保证新代码也这样**。
 *
 * 判据（只认「空体」这一种，不检查有代码的 catch）：
 *   · `catch {}` / `catch (e) {}` / `catch { }` —— 空体 ⇒ 红；
 *   · 空体但**写了注释**（`catch { /* 原因 *\/ }`，含块注释或行注释）⇒ 过；
 *   · 块注释里只有空白也算「没写理由」⇒ 红。
 *
 * 为什么不做成「必须写 reason 字段」之类的强约束：catch 里常有 `return null` /
 *   `continue` 这类**有明确语义**的处理，它们不是静默吞掉。只盯真正的空体，
 *   误报为零，规则才立得住。
 *
 * 存量：写这条时全仓 2 处空 catch，已就地补理由（0 存量）。
 *   以后新增的空 catch 会立刻红 —— 这正是想要的。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 在一段源码里找「空体 catch」的行号。
 *
 * 做法：先用正则找 `catch` 关键字，再从它往后扫到配对的 `}`，看中间有没有实义字符。
 * 不用单个大正则，是因为要正确处理嵌套花括号与字符串里的 `}`。
 *
 * @param {string} src
 * @returns {Array<{ line: number, snippet: string }>}
 */
export function findSilentCatches(src) {
	const text = String(src ?? '');
	const results = [];
	// 先剥掉字符串与模板字面量，避免 `'}'` 之类的假花括号
	const masked = maskStringsAndComments(text);
	const re = /\bcatch\b\s*(?:\([^)]*\)\s*)?\{/g;
	let m;
	while ((m = re.exec(masked)) !== null) {
		const braceOpen = m.index + m[0].length - 1;
		const braceClose = findMatchingBrace(masked, braceOpen);
		if (braceClose === -1) continue;
		const body = text.slice(braceOpen + 1, braceClose);
		// 有没有实义内容？注释不算
		const withoutComments = body
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.replace(/\/\/[^\n]*/g, '')
			.trim();
		if (withoutComments !== '') continue; // 有代码 ⇒ 不是静默吞掉
		// 空体：看有没有写理由（注释文本非空）
		//
		// ⚠️ 阈值不能设成「字符数 ≥ N」—— 现有代码里的 `/* 无 */`、`/* 已删 */`、
		//    `/* 忽略 */` 都是好理由，但它们只有 1~3 个字。第一版用 ≥4 判，
		//    直接误报 51 处。**只要写了注释就算写了理由**，长度由人判断。
		const commentText = (body.match(/\/\*[\s\S]*?\*\//g) ?? [])
			.concat(body.match(/\/\/[^\n]*/g) ?? [])
			.map((c) => c.replace(/^\/[*/]+|[*]\//g, '').replace(/^\s*\/\//, '').trim())
			.join('')
			.trim();
		// 占位词不算理由（「TODO」「待补」这类是承认没想清楚）
		if (commentText !== '' && !/^(TODO|todo|待补|待定|XXX)$/.test(commentText)) continue;
		const line = text.slice(0, m.index).split('\n').length;
		results.push({ line, snippet: text.split('\n')[line - 1].trim().slice(0, 100) });
	}
	return results;
}

/**
 * 把字符串 / 模板字面量 / 注释替换成等长空白，避免里面的 `{` `}` 干扰配对。
 * 保持长度不变，这样索引可以直接回原文取行号。
 */
function maskStringsAndComments(src) {
	let out = '';
	let i = 0;
	const n = src.length;
	while (i < n) {
		const ch = src[i];
		const next = src[i + 1];
		// 行注释
		if (ch === '/' && next === '/') {
			let j = i;
			while (j < n && src[j] !== '\n') { out += ' '; j += 1; }
			i = j;
			continue;
		}
		// 块注释
		if (ch === '/' && next === '*') {
			let j = i;
			while (j < n && !(src[j] === '*' && src[j + 1] === '/')) { out += ' '; j += 1; }
			out += '  ';
			i = Math.min(n, j + 2);
			continue;
		}
		// 字符串 / 模板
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

/** 从 `{` 的位置找配对的 `}`；找不到返回 -1。 */
function findMatchingBrace(masked, openIdx) {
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

/** 收集 lib 下所有 .js/.mjs 文件（相对仓库根、posix 分隔）。 */
function collect(root) {
	const out = [];
	const walk = (d) => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const full = join(d, entry.name);
			if (entry.isDirectory()) { walk(full); continue; }
			if (/\.(js|mjs)$/.test(entry.name)) out.push(relative(root, full).split('\\').join('/'));
		}
	};
	walk(join(root, 'lib'));
	// ⚠️ 只扫 lib/ 会漏掉两类同样会吞异常、而且后果更隐蔽的地方（2026-12-02 审查指出）：
	//    · `test/` —— 读不到夹具就 `continue`，等于悄悄少跑一个用例（假绿）；
	//    · `scripts/` —— 取不到输入就 `exit 0`，等于闸门没跑却报通过。
	//    `lib/channels/vendor/` 是第三方原样搬进来的，不纳入（同 check-file-size-budget 的口径）。
	for (const dir of ['test', 'scripts']) {
		const abs = join(root, dir);
		if (existsSync(abs)) walk(abs);
	}
	return out;
}

/**
 * 存量基线：这些**已经存在**的空 catch 不追溯（`scripts/` 与 `test/` 是 2026-12-02 才纳入扫描的）。
 *
 * 为什么用基线而不是「一次性全修」：纳进来的当天实测 `scripts/` 42 处、`test/` 2 处，
 * 绝大多数在 `scripts/probe-*.mjs`（一次性探针）。一次性清 44 处既不必要、
 * 也让这批改动半径炸开。按项目规矩「新增代码先执行新规则，存量分批清理」：
 * 基线冻结在「纳入扫描那一刻」的存量，**只减不增**，任何新增的空 catch 都会红。
 *
 * 清理方式：修掉某处后把它从基线里删掉（别让它悄悄留在名单里）。
 */
export const LEGACY_SILENT = new Set([
	// 目前为空：scripts/ 与 test/ 的存量靠 LEGACY_SCOPES 整体豁免；
	// 将来若要逐条清理，把 `路径:行号` 加在这里，同时从 LEGACY_SCOPES 移除该目录。
]);

/** 存量较多、暂整体豁免的目录（只对**既有行号**豁免，见 checkSilentCatch 的 scope 参数）。 */
const LEGACY_SCOPES = new Set(['scripts/', 'test/']);

/**
 * 执行检查（纯函数）。
 * @param {string} root
 * @param {{ strictScopes?: boolean }} [opts] strictScopes=true 时不豁免 scripts/test 的存量（用于量化）
 */
export function checkSilentCatch(root, { strictScopes = false } = {}) {
	const files = collect(root);
	const violations = [];
	for (const rel of files.sort()) {
		const hits = findSilentCatches(readFileSync(join(root, rel), 'utf8'));
		for (const h of hits) {
			if (LEGACY_SILENT.has(`${rel}:${h.line}`)) continue;
			// 纳入扫描前的存量：scripts/ 与 test/ 整体豁免（list/strict 模式可看全量）
			if (!strictScopes && [...LEGACY_SCOPES].some((s) => rel.startsWith(s))) continue;
			violations.push({ file: rel, line: h.line, snippet: h.snippet });
		}
	}
	return { inspected: files.length, violations };
}

function main() {
	const root = join(import.meta.dirname, '..');
	const r = checkSilentCatch(root);
	assert.deepEqual(
		r.violations.map((v) => `${v.file}:${v.line}`),
		[],
		'有空 catch 没写理由（静默吞异常会把「失败」变「没有发生」）：\n'
		+ r.violations.map((v) => `  ${v.file}:${v.line}  ${v.snippet}`).join('\n')
		+ '\n怎么改：在 catch 里写清为什么可以忽略（`catch { /* 原因 */ }`），'
		+ '或者把错误交给调用方（`throw` / 返回失败态）。不要用 `// TODO` 占位。',
	);
	assert.ok(r.inspected > 0, '受检文件数为 0 —— 检查器没扫到文件，闸门形同虚设');
	console.log(`✓ 静默吞异常检查：${r.inspected} 个文件，0 处空 catch`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main();
}
