#!/usr/bin/env node
/**
 * new-export-gate.mjs —— 「新增导出必须带测试」的对所有 PR 版本（2026-12-02）。
 *
 * 为什么要有：`check-fork-pr-gate` 的「改代码必须带测试」只对 **fork PR** 生效
 *   （`test.yml` 里带 `head.repo.fork == true` 条件）。而对本仓分支，这条只写在
 *   AGENTS.md 里 —— 也就是「仅文字」。
 *   代价是具体的：AGENTS.md 记着的「接线零覆盖」至少 6 次
 *   （#170 表情兜底 / #219 兴趣词 / #252③ 分层权重 / #269 分条预算 / relaySenderId / PR3 routeOf），
 *   每次都全量绿着进了 main。
 *
 * 判据（**只认可机械判定的形状，宁可漏报也不误伤**）：
 *   · 从 PR diff 里**新增**的 `export function|class|const` 名字（只看 `+` 行）⇒ 必须有一条
 *     `test/*.mjs` 的改动里提到这个名字；
 *   · 纯改注释 / 改实现 / 重命名 / 内部函数 / 新增测试 / 只改文档 ⇒ 一律不拦。
 *
 * 为什么先做 warn（默认退出码 0）：
 *   「新增导出」不等于「新增逻辑」—— 有人会先把内部函数提成导出以便测试，
 *   那类形状会被误判一次。按主人要求先跑一段量化误报，再决定是否转成硬闸。
 *   `--strict` 时才 exit 1。
 *
 * 用法：
 *   node scripts/new-export-gate.mjs --base <sha> --head HEAD          # warn 形态（默认）
 *   node scripts/new-export-gate.mjs --base <sha> --head HEAD --strict # 硬闸
 *   node scripts/new-export-gate.mjs --diff-file <path>                # 用现成 diff（测试用）
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * 把源码里的字符串字面量替换成等长占位（保持引号，内容变空格）。
 *
 * 为什么需要：判「这行是不是有逻辑的代码」时，字符串**内容**绝不能参与判断。
 * `export const HABITS = '…（不带点）…'` 里的全角括号、`'…/…'` 里的斜杠，
 * 都曾把「像箭头函数」的启发式骗过去。抹掉内容后只剩结构，判据才稳。
 *
 * 只处理单/双引号与反引号里的内容，不追求完整的 JS 词法 —— 够用且零依赖。
 * @param {string} line
 * @returns {string}
 */
export function maskStrings(line) {
	return String(line ?? '').replace(
		/(['"`])(?:\\.|(?!\1)[^\\])*\1/g,
		(m) => m[0] + ' '.repeat(Math.max(0, m.length - 2)) + m[0]
	);
}

/**
 * 从 diff 里抽出「新增的导出名」。
 *
 * 只认 `export function|class|const|let|async function` 这几种**直接导出**形状；
 * `export { a, b }` 列表与 `export * from` 不认 —— 它们是重组已有的东西，
 * 数量大、噪音高，且真正的死代码是「新写的逻辑没人用」。
 *
 * @param {string} diff 统一的 diff 文本（git diff / gh pr diff）
 * @returns {Array<{ file: string, name: string, line: string }>}
 */
export function addedExports(diff) {
	const out = [];
	let file = '';
	for (const raw of String(diff ?? '').split('\n')) {
		const fileMatch = raw.match(/^\+\+\+ b\/(.+)$/);
		if (fileMatch) { file = fileMatch[1]; continue; }
		if (!raw.startsWith('+') || raw.startsWith('+++')) continue;
		const line = raw.slice(1);
		const m = line.match(/^export\s+(?:async\s+)?(?:function|class|const|let)\s+(\w+)/);
		if (!m) continue;
		// 只认「有逻辑的代码」，而且**判之前先把字符串字面量抹掉**。
		//
		// 为什么必须抹：`export const HABITS = '像真人…（不带点）…'` 里那串中文恰好含
		// 全角括号与斜杠，任何「看这行像不像表达式」的正则都会被它骗到（我连踩两次）。
		// 同一坑也让 `Object.freeze({a:1})` 的 `({a:1})` 被当成箭头函数参数列表。
		// ⇒ 先 `maskStrings()`，再用最窄的形状判据。
		//
		// 判据：函数 / 类 / 箭头函数 / `new` 表达式。字符串、数字、`Object.freeze({})`、
		// 数组/对象字面量一律不算（回放实测 `HABITS`、`PROMPT_META`、`MAX_BYTES` 都是这类噪音）。
		// ⚠️ 判的是「这条声明是不是 const/let」，不能拿 `^\s*(const|let)` 去测 —— 那永远不成立
		//    （`line` 以 `export` 开头）。第一版就这么写的，成了死分支，四个噪音样例全漏过。
		if (/^export\s+(?:const|let)\b/.test(line)) {
			const masked = maskStrings(line);
			const isLogic = /=\s*(?:async\s+)?(?:\([^)]*\)|\w+)\s*=>/.test(masked)
				|| /=\s*(?:async\s+)?function\b/.test(masked)
				|| /=\s*new\s+[A-Z]/.test(masked);
			if (!isLogic) continue;
		}
		out.push({ file, name: m[1], line: line.trim().slice(0, 80) });
	}
	return out;
}

/** 从 diff 里抽出「改动到的 test/*.mjs」及其新增内容文本（用来查名字有没有被提到）。 */
export function changedTestText(diff) {
	const out = [];
	let file = '';
	let buf = [];
	const flush = () => { if (file !== '' && buf.length > 0) out.push({ file, text: buf.join('\n') }); buf = []; };
	for (const raw of String(diff ?? '').split('\n')) {
		const fileMatch = raw.match(/^\+\+\+ b\/(.+)$/);
		if (fileMatch) {
			flush();
			file = /^test\/.+\.mjs$/.test(fileMatch[1]) ? fileMatch[1] : '';
			continue;
		}
		if (file === '') continue;
		if (raw.startsWith('+') && !raw.startsWith('+++')) buf.push(raw.slice(1));
	}
	flush();
	return out;
}

/**
 * 判定：哪些新增导出没有任何测试提到。
 *
 * 🔴 **判据必须是「PR 结束时整个 test/ 里有没有提到」，不是「本次 diff 里的测试有没有提到」**。
 *   第一版写的是后者，回放最近 60 个提交：23 个含新增导出，**23 个全 warn —— 误报 100%**。
 *   原因很具体：`df287ee` 明明在 `test/bili-playback.mjs` 里为 `readDevToolsRecord` 写了断言，
 *   但那条测试是在**合并前**的某个提交里加的，本次 diff 里看不到它。
 *   ⇒ 用「diff 里改过哪些 test 文件」当覆盖证据，等于要求「同一个提交里既加代码又加测试」，
 *     这只是本项目的一个习惯，不是契约。真实契约是「最终仓库里有测试覆盖它」。
 *
 * @param {string} diff
 * @param {(file: string) => string} readTest  读某个 test 文件（默认读工作区）
 * @param {string[]} testFiles  仓库里全部 test/*.mjs
 * @returns {{ added: object[], uncovered: object[], touchedTests: string[] }}
 */
export function decide(diff, { readTest, testFiles } = {}) {
	const added = addedExports(diff);
	if (added.length === 0) return { added, uncovered: [], touchedTests: [] };
	if (typeof readTest !== 'function' || !Array.isArray(testFiles)) {
		throw new Error('decide 需要 { readTest, testFiles } —— 覆盖判据要读整个 test/，不能只看 diff');
	}
	// 整个 test/ 拼一次（几百 KB，可接受），比每个名字扫一遍快
	let corpus = '';
	for (const f of testFiles) {
		try { corpus += `\n${readTest(f)}`; } catch { /* 读不到就当没有 */ }
	}
	const uncovered = added.filter((e) => !new RegExp(`\\b${e.name}\\b`).test(corpus));
	const touched = changedTestText(diff).map((t) => t.file);
	return { added, uncovered, touchedTests: touched };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const argv = process.argv.slice(2);
	const val = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
	const strict = argv.includes('--strict');
	const diffFile = val('--diff-file');
	let diff = '';
	if (diffFile) {
		diff = readFileSync(diffFile, 'utf8');
	} else {
		const base = val('--base') ?? 'origin/main';
		const head = val('--head') ?? 'HEAD';
		try {
			diff = execFileSync('git', ['diff', `${base}...${head}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
		} catch (error) {
			console.log(`⚠️ 取不到 diff（${base}...${head}）：${String(error instanceof Error ? error.message : error).slice(0, 80)} —— 跳过`);
			process.exit(0);
		}
	}

	// 覆盖判据读的是**工作区的整个 test/**（PR head 检出后的状态），不是 diff 里那几个文件
	const { readdirSync } = await import('node:fs');
	const { join } = await import('node:path');
	const root = join(import.meta.dirname, '..');
	const testFiles = readdirSync(join(root, 'test')).filter((f) => f.endsWith('.mjs')).map((f) => `test/${f}`);
	const readTest = (f) => readFileSync(join(root, f), 'utf8');

	const { added, uncovered, touchedTests } = decide(diff, { readTest, testFiles });
	if (added.length === 0) {
		console.log('✓ 没有新增导出');
		process.exit(0);
	}
	if (uncovered.length === 0) {
		console.log(`✓ 新增 ${added.length} 个导出，都已在 test/ 里有引用${touchedTests.length > 0 ? `（本次改动到的测试：${touchedTests.join(', ')}）` : ''}`);
		process.exit(0);
	}

	const why = '为什么该有测试：本仓历史上「函数写好了但没接线」至少 6 次，每次都全量绿着进了 main。';
	const how = '应该怎么改：给这些新导出补一条断言（或在既有套件里加一组），证明它被真正调用、结果有差异。';
	const body = [
		`${strict ? '✗' : '⚠️'} 新增了 ${uncovered.length}/${added.length} 个导出，但本次 diff 的 test/*.mjs 里没提到它们：`,
		...uncovered.map((u) => `  ${u.file} :: ${u.name}  「${u.line}」`),
		'',
		why,
		how,
		strict ? '' : '（当前是 warn 形态：只提示不拦。验完误报后会转硬闸。）'
	].filter(Boolean).join('\n');

	if (strict) {
		console.error(body);
		process.exit(1);
	}
	console.log(body);
	process.exit(0);
}