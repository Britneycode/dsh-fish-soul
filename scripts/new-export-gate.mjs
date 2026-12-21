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
 * 判据（**只认可机械判定的形状**）：
 *   · 从 PR diff 里**新增**的 `export function|class|const` 名字（只看 `+` 行）⇒ 必须在整个
 *     `test/` 里有真实调用；
 *   · 「提到」只能算**调用形状**：`name(` / `import { name }` / `new name(` / `extends name`；
 *   · 先抹字符串字面量、再剥注释 —— `// 提到 foo()` 或 `'foo()'` 都不算用；
 *   · `export { x } from`（再导出）与测试里同名的本地定义（`function x()`、方法简写）也不算用；
 *   · 纯改注释 / 改实现 / 重命名 / 内部函数 / 新增测试 / 只改文档 ⇒ 一律不拦。
 *
 * 为什么默认仍是 warn（退出码 0）：
 *   本地手跑要能先看效果；CI 的 test.yml 已经带 `--strict`（2026-12-06 起），
 *   只有确实「新增导出但接线零覆盖」时才 exit 1。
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
 * 判「有没有被调用」时同样要先用它：`'foo()'` 只是一段文本，不是调用。
 *
 * 只处理单/双引号与反引号里的内容，不追求完整的 JS 词法 —— 够用且零依赖。
 * @param {string} line
 * @returns {string}
 */
export function maskStrings(line) {
	// 一律按行配对：跨行模板字符串只抹第一行，但**不会**因为某个文件里落单的
	// 引号 / 反引号把后面整段语料（甚至别的文件）当成字符串抹掉 —— 那会让
	// 「新增导出必须有测试」的闸门误报（2026-12-10 实测：smoke.mjs 里一个落单
	// 反引号把 test/stable-channel.mjs 整份吞掉）。宁可少数多行模板内容没抹，
	// 也不能让一个撇号毁掉后面所有文件的判据。
	return String(line ?? '').replace(
		/(['"`])(?:\\.|(?!\1)[^\\\n])*\1/g,
		(m) => m[0] + ' '.repeat(Math.max(0, m.length - 2)) + m[0]
	);
}

/**
 * 一条声明是不是「有逻辑的代码」（决定要不要要求测试）。
 *
 * 判之前**必须**先 maskStrings：中文提示词里的全角括号、路径里的斜杠
 * 都曾把「像箭头函数」的启发式骗过去（本文件连踩两次）。
 *
 * 认：函数 / 类 / 箭头函数 / new 大写 / 包装器调用（如 memo(fn)）。
 * 不认：字符串、数字、布尔、Object.freeze({…})、数组/对象字面量。
 */
export function looksLikeLogic(decl) {
	const masked = maskStrings(String(decl ?? ""));
	if (/^(?:export\s+)?(?:async\s+)?(?:function|class)\b/.test(masked)) return true;
	if (/=\s*(?:async\s+)?(?:function|class)\b/.test(masked)) return true;
	if (/=>/.test(masked)) return true;
	if (/=\s*new\s+[A-Z]/.test(masked)) return true;
	// 包装器调用：右侧出现 foo(...) 说明有求值行为
	if (/=\s*[A-Za-z_$][\w$]*\s*\(/.test(masked)) return true;
	return false;
}

/**
 * 从 diff 里抽出「新增的导出名」。
 *
 * 只认 export function|class|const|let|async function 这几种**直接导出**形状；
 * export { a, b } 列表与 export * from 不认 —— 它们是重组已有的东西，
 * 数量大、噪音高，且真正的死代码是「新写的逻辑没人用」。
 *
 * ⚠️ **必须支持跨行声明**（2026-12-02 独立审查实跑指出）：
 *    export const g = 换行后才写 (a) => a，逐行判会 100% 漏掉这类。
 *    做法是把以 export 开头的行与其后续行拼起来，直到圆/方/花括号配平。
 *
 * @param {string} diff 统一的 diff 文本（git diff / gh pr diff）
 * @returns {Array<{ file: string, name: string, line: string }>}
 */
export function addedExports(diff) {
	const out = [];
	// movedNames is a diff-level GLOBAL set of removed top-level export names: names deleted
	// anywhere in this diff are pooled together and later matched purely by NAME against the
	// added exports, with no "source file -> destination file" pairing (by design — a cheap
	// "did this symbol move?" heuristic, not a per-file tracker).
	//
	// Known boundary (documented, accepted): if lib/a.js removes `function foo` while lib/b.js
	// adds a semantically DIFFERENT `export function foo` in the SAME diff, the shared name makes
	// the gate treat the addition as a "move" and wrongly exempt it. The window is deliberately
	// narrow: same name + same diff + different logic must all hold. Probe evidence: under the
	// `node scripts/safe-patch.mjs` path, a synthetic diff of that shape made addedExports()
	// return [] (the fake addition was filtered out as a "move").
	const movedNames = new Set();
	let file = "";
	let srcFile = "";
	let pending = "";
	let depth = 0;
	const take = (decl) => {
		const m = decl.match(/^export\s+(?:async\s+)?(?:function|class|const|let)\s+(\w+)/);
		if (!m) return;
		if (/^export\s+(?:async\s+)?(?:function|class)\b/.test(decl) || looksLikeLogic(decl)) {
			out.push({ file, name: m[1], line: decl.trim().replace(/\s+/g, " ").slice(0, 80) });
		}
	};
	const balance = (s) => (s.match(/[([{]/g) ?? []).length - (s.match(/[)\]}]/g) ?? []).length;

	for (const raw of String(diff ?? "").split("\n")) {
		if (raw.startsWith("diff --git ")) { file = ""; srcFile = ""; pending = ""; depth = 0; continue; }
		const srcMatch = raw.match(/^--- (?:a\/(.+)|\/dev\/null)$/);
		if (srcMatch) { srcFile = srcMatch[1] ?? ""; pending = ""; depth = 0; continue; }
		const fileMatch = raw.match(/^\+\+\+ b\/(.+)$/);
		if (fileMatch) {
			const nextFile = fileMatch[1];
			// 只检查非 test/ 下的 JS/TS 源码，避免 README.md 等文档代码示例误触门禁
			const isCode = /\.(?:js|mjs|cjs|ts|mts)$/.test(nextFile) && !nextFile.startsWith('test/');
			file = isCode ? nextFile : "";
			pending = "";
			depth = 0;
			continue;
		}
		if (file === "") continue;
		if (raw.startsWith("-") && !raw.startsWith("---")) {
			pending = ""; depth = 0;
			if (/\.(?:js|mjs|cjs|ts|mts)$/.test(srcFile) && !srcFile.startsWith('test/')) {
				const rmMatch = raw.slice(1).match(/^(?:export\s+)?(?:async\s+)?(?:function|class|const|let)\s+(\w+)/);
				if (rmMatch) movedNames.add(rmMatch[1]);
			}
			continue;
		}
		if (!raw.startsWith("+") || raw.startsWith("+++")) { pending = ""; depth = 0; continue; }
		const line = raw.slice(1);

		if (pending !== "") {
			pending += " " + line.trim();
			depth += balance(line);
			if (depth <= 0) { take(pending); pending = ""; depth = 0; }
			continue;
		}

		if (!/^export\s+(?:async\s+)?(?:function|class|const|let)\s+\w+/.test(line)) continue;
		const d = balance(line);
		// 纯声明且「还没写完整」⇒ 攒起来等续行。
		//    判据两条：括号没收口（`= (a`）**或** 等号在行尾（`export const g =`）。
		//    只看 depth 会漏掉后者 —— 它的括号深度是 0（审查实跑指出）。
		const danglingEq = /=\s*$/.test(maskStrings(line));
		if (/^export\s+(?:const|let)\b/.test(line) && (d > 0 || danglingEq) && !looksLikeLogic(line)) {
			pending = line;
			depth = d;
			continue;
		}
		take(line);
	}
	if (pending !== "") take(pending);
	// Exemption by NAME only, against the diff-global movedNames set documented above: an added
	// export whose name was removed ANYWHERE in this diff is skipped. No file pairing, so the
	// documented same-name + same-diff + different-logic false positive lands HERE.
	return out.filter((e) => !movedNames.has(e.name));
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
 * 判定：哪些新增导出没有任何测试用到。
 *
 * 🔴 **判据必须是「PR 结束时整个 test/ 里有没有用到」，不是「本次 diff 里的测试有没有用到」**。
 *   第一版写的是后者，回放最近 60 个提交：23 个含新增导出，**23 个全 warn —— 误报 100%**。
 *   原因很具体：`df287ee` 明明在 `test/bili-playback.mjs` 里为 `readDevToolsRecord` 写了断言，
 *   但那条测试是在**合并前**的某个提交里加的，本次 diff 里看不到它。
 *   ⇒ 用「diff 里改过哪些 test 文件」当覆盖证据，等于要求「同一个提交里既加代码又加测试」，
 *     这只是本项目的一个习惯，不是契约。真实契约是「最终仓库里有测试覆盖它」。
 *
 * 覆盖证据只认**调用形状**（见 hasUsage）：注释、字符串、再导出、同名定义都不算。
 *
 * @param {string} diff
 * @param {(file: string) => string} readTest  读某个 test 文件（默认读工作区）
 * @param {string[]} testFiles  仓库里全部 test/*.mjs
 * @returns {{ added: object[], uncovered: object[], weaklyCovered: string[], touchedTests: string[] }}
 */
export function decide(diff, { readTest, testFiles } = {}) {
	const added = addedExports(diff);
	if (added.length === 0) return { added, uncovered: [], weaklyCovered: [], touchedTests: [] };
	if (typeof readTest !== 'function' || !Array.isArray(testFiles)) {
		throw new Error('decide 需要 { readTest, testFiles } —— 覆盖判据要读整个 test/，不能只看 diff');
	}
	// 整个 test/ 拼一次（几百 KB，可接受），比每个名字扫一遍快
	let corpus = '';
	for (const f of testFiles) {
		// 读不到就跳过：会让该文件里的覆盖证据消失 ⇒ 该导出被判成「没测试」（假阳性方向，尚安全）。
		// 反过来若因此判成「有测试」才是危险的，所以这里不用 catch 兜内容。
		try { corpus += `\n${readTest(f)}`; } catch { /* 读不到就当没有 */ }
	}
	const used = new Map(added.map((e) => [e.name, hasUsage(corpus, e.name)]));
	const uncovered = added.filter((e) => !used.get(e.name));
	// weaklyCovered 只用于说明「为什么被判成没用到」：名字在注释/字符串里出现过，但不是调用。
	// 它仍然算「未覆盖」—— 注释里提一嘴不能让接线测试凭空成立。
	const weaklyCovered = uncovered.filter((e) => rawMention(corpus, e.name)).map((e) => e.name);
	const touched = changedTestText(diff).map((t) => t.file);
	return { added, uncovered, weaklyCovered, touchedTests: touched };
}

/**
 * 去掉行注释与块注释。
 *
 * 为什么需要：`// 这里提到 thick() 但没调用` 会让调用形状正则命中 ⇒
 * 「只在注释里提到」被当成「真的用了」—— 本闸门最该抓的假阴性之一。
 *
 * 调用方必须**先 maskStrings** 再调它：否则字符串里的 `http://…` 会被当成行注释，
 * 把同一行后面的真实调用一起吃掉。
 * @param {string} src
 * @returns {string}
 */
export function stripComments(src) {
	return String(src ?? '')
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/\/\/.*$/gm, ' ');
}

/** 名字在原文里出现过（含注释/字符串），用于给「弱覆盖」贴标签。 */
function rawMention(corpus, name) {
	const safe = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`(?:^|[^\\w$])${safe}(?![\\w$])`, 'm').test(corpus);
}

/**
 * 判定某个名字在测试语料里是否真的被「用到」。
 *
 * 🔴 **不能只判 `\bname\b`**（第一版就是）。审查实跑：`add` / `get` / `run` / `parse` / `send` / `push`
 *    这类常见词在本仓 test/ 里分别出现在 58~174 个文件中 ⇒ 任何叫这些名字的新导出
 *    **必然被判成「有测试」**，无论实际有没有。而「接线零覆盖」最常发生的就是
 *    `getX` / `parseY` / `runZ` 这类小工具函数 —— 恰好是必然漏判的那一类。
 *
 * 判据：出现 `name(`（调用）或 import 行里出现该名字，才算「被用到」；
 *    只有裸标识符出现（比如局部变量同名）不算。
 *
 * 另外三类**看着像、其实不是**的命中也要排除（否则等于给闸门开后门）：
 *   · `function name(` / 方法简写 `name(...) {` —— 测试自己定义的同名函数，不是调用；
 *   · `export { name } from './x.js'` —— 再导出，没人执行它；
 *   · `'name()'` —— 字符串字面量里的文本（maskStrings 抹掉）。
 * @param {string} corpus
 * @param {string} name
 * @returns {boolean}
 */
export function hasUsage(corpus, name) {
	// 顺序很重要：先抹字符串（保留引号与 import/from 结构），再剥注释。
	// 反过来的话 `'http://x'` 里的 `//` 会被当注释，吃掉整行。
	const text = stripComments(maskStrings(String(corpus ?? '')));
	const safe = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	// ① 作为函数/方法被调用：`name(` / `name (` / `obj.name(`
	//    先剔除自身的定义形状，避免「测试里定义了一个同名函数」被当成调用。
	const noDef = text
		.replace(new RegExp(`\\b(?:function|class)\\s+${safe}\\b`, 'g'), ' ')
		.replace(new RegExp(`(?:^|[^\\w$])${safe}\\s*\\([^)]*\\)\\s*\\{`, 'gm'), ' ');
	if (new RegExp(`(?:^|[^\\w$])${safe}\\s*\\(`, 'm').test(noDef)) return true;
	// ② 作为 import 绑定出现：`import { name }` / `import { x as name }`
	//    （跨行 import 也要认，所以用 [\s\S] 而不是 .）。
	//    `export { … } from` 是再导出 —— 排除掉再判，否则测试只要转手一次就算「已覆盖」。
	const noReExport = text.replace(/\bexport\s*\{[^}]*\}\s*from\b/g, ' ');
	if (new RegExp(`\\{[^}]*\\b${safe}\\b[^}]*\\}\\s*from`, 's').test(noReExport)) return true;
	// ③ 作为 class 被 extends / new 使用
	if (new RegExp(`(?:new\\s+|extends\\s+)${safe}\\b`).test(text)) return true;
	return false;
}

/** 是否在**非注释**代码里出现过（用于识别「只在注释/字符串里提到」的弱覆盖）。 */
export function hasRealCall(corpus, name) {
	const text = String(corpus ?? '');
	const safe = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const re = new RegExp(`(?:^|[^\\w$])${safe}\\s*\\(`, 'm');
	// 粗略去掉注释与字符串后重新判一次：宁可偏保守（判成弱覆盖只是多一行提示，不拦）
	const stripped = maskStrings(text)
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/^\s*\/\/.*$/gm, ' ');
	return re.test(stripped);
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
		// 🔴 **空 base 必须当错误，不能当「没有改动」**。
		//    `git diff ...HEAD`（base 为空串）**不报错**，只返回 0 字节 ——
		//    于是旧版会打印「✓ 没有新增导出」并 exit 0，闸门形同虚设。
		//    CI 里 `BASE=$(git merge-base ...)` 一旦取空就会走到这条路（审查实跑复现）。
		if (String(base).trim() === '') {
			console.error('✗ --base 是空串 —— 取不到 base 就等于没有对比基准，不能当作「没有改动」放行。');
			console.error('  修法：显式传 --base <sha>，或先确认 `git merge-base HEAD origin/main` 有输出。');
			process.exit(2);
		}
		let baseSha = '';
		try {
			baseSha = execFileSync('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { encoding: 'utf8' }).trim();
		} catch {
			console.error(`✗ base \`${base}\` 不是有效提交 —— 无法比对，拒绝放行（避免闸门静默全绿）。`);
			process.exit(2);
		}
		try {
			diff = execFileSync('git', ['diff', `${baseSha}...${head}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
		} catch (error) {
			// 环境问题 ≠ 没有改动。用 2 退出，让 CI 明确看出「闸门没跑成」。
			console.error(`✗ 取不到 diff（${baseSha}...${head}）：${String(error instanceof Error ? error.message : error).slice(0, 120)}`);
			process.exit(2);
		}
		if (diff.trim() === '') console.log(`（${baseSha.slice(0, 7)}...${head} 没有任何差异）`);
	}

	// 覆盖判据读的是**工作区的整个 test/**（PR head 检出后的状态），不是 diff 里那几个文件
	const { readdirSync } = await import('node:fs');
	const { join } = await import('node:path');
	const root = join(import.meta.dirname, '..');
	const testFiles = readdirSync(join(root, 'test')).filter((f) => f.endsWith('.mjs')).map((f) => `test/${f}`);
	const readTest = (f) => readFileSync(join(root, f), 'utf8');

	const { added, uncovered, weaklyCovered, touchedTests } = decide(diff, { readTest, testFiles });
	if (added.length === 0) {
		console.log('✓ 没有新增导出');
		process.exit(0);
	}
	const weakLine = weaklyCovered.length > 0
		? `
（其中 ${weaklyCovered.length} 个只在注释/字符串里出现过、没有真实调用：${weaklyCovered.join(', ')}）`
		: '';
	if (uncovered.length === 0) {
		console.log(`✓ 新增 ${added.length} 个导出，都已在 test/ 里有真实调用${touchedTests.length > 0 ? `（本次改动到的测试：${touchedTests.join(', ')}）` : ''}${weakLine}`);
		process.exit(0);
	}

	const why = '为什么该有测试：本仓历史上「函数写好了但没接线」至少 6 次，每次都全量绿着进了 main。';
	const how = '应该怎么改：给这些新导出补一条断言（或在既有套件里加一组），证明它被真正调用、结果有差异。';
	const body = [
		`${strict ? '✗' : '⚠️'} 新增了 ${uncovered.length}/${added.length} 个导出，但 test/ 里没有真实调用它们：`,
		...uncovered.map((u) => `  ${u.file} :: ${u.name}  「${u.line}」`),
		'',
		why,
		how,
		strict ? '' : '（当前是 warn 形态：只提示不拦；CI 用的是 --strict。）'
	].filter(Boolean).join('\n');

	if (strict) {
		console.error(body);
		process.exit(1);
	}
	console.log(body);
	process.exit(0);
}