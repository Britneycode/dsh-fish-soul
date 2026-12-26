/**
 * 测试完整性闸 —— PR 的 `test/*.mjs` 增量里不许「把测试改成不会红」。
 *
 * 为什么要有这个检查（2026-12-10）：
 *   全量套件绿是合并前唯一的机器结论。但这个结论只在「断言还是原来的强度」时才成立 ——
 *   删掉 `assert.*`、加 `.skip` / `.only`、包一层 `if (false)`、把 `< 3` 放宽成 `< 5`，
 *   四条路都能让 CI 变绿而代码更坏。AI 与人都能在「让测试通过」时顺手走到这里，
 *   而审查 diff 时最难一眼看出的正是「少了一行断言」。
 *
 * 判据（**只看本次 diff 的新增/删除行**，不碰存量；存量里本来就有很多历史写法）：
 *   · assert-count-drop  同一文件「删的断言行」多于「新增的断言行」，并列出删掉且没有同文替换的行
 *                        （整文件删除不看这条：文件都没了，谈不上「改成不会红」；但 CLI 会把它列出来让人复核）
 *   · skip-only          新增 `.skip(` / `.only(` / `skip: true`
 *   · if-false           新增 `if (false)`（这段代码永远不会执行）
 *   · threshold-loosened 断言行里的比较上限放宽（`< N` 变大、`> N` 变小）
 *   · timeout-loosened   测试超时变大（语气更软：CI 慢时放宽可能合理）
 *
 * 🔴 为什么「删断言」判据是**净减少**而不是「逐行对照」：
 *   2026-12-10 用最近 40 个合并提交实测，逐行判据命中 10 处，其中 9 处是
 *   「一行断言换成两行更严的」「fixture 里的歌名换了」「测试改名」—— 全是假阳性；
 *   唯一真命中是一整段断言被删掉（净减 1）。假阳性高的闸门会被整条关掉，
 *   净减少判据在同样的 40 个提交里只报那 1 处，且确实是断言消失。
 *   代价（已知边界）：删 1 条、再补 1 条不相干的，净数不变 ⇒ 查不出来。
 *
 * 默认 `--warn` 只报告不拦；`--strict` 才 exit 1。行尾写 `test-integrity:ignore` 可豁免单行。
 *
 * 用法：
 *   node test/check-test-integrity.mjs                            # 默认比 origin/main（warn）
 *   node test/check-test-integrity.mjs --base <sha> --head <sha>  # CI 用
 *   node test/check-test-integrity.mjs --strict                   # 命中即 exit 1
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 闸门自己的源码与用例里全是这些字符串，扫自己必然误报。 */
const EXCLUDE_FILES = new Set(['test/check-test-integrity.mjs', 'test/check-test-integrity-rule.mjs']);

/** 单行豁免标记。 */
export const IGNORE_MARK = 'test-integrity:ignore';

const ASSERT_RE = /\bassert\.\w+\s*\(/;
const CMP_RE = /(<=|>=|<|>)\s*(\d+(?:\.\d+)?)/g;
const TIMEOUT_RE = /\btimeout\s*:\s*(\d+)/;

/** 把数字抹平、空白折叠 —— 用来判断「同一行只改了数字」。 */
function skeleton(text) {
	return String(text).trim().replace(/\s+/g, ' ').replace(/\d+(?:\.\d+)?/g, '#');
}

/**
 * 解析 `git diff --unified=0` 的文本，按文件归集删除/新增行。
 *
 * @param {string} diffText
 * @returns {Array<{ file: string, removed: Array<{line:number,text:string}>, added: Array<{line:number,text:string}>, deleted: boolean }>}
 */
export function parseDiff(diffText) {
	const files = new Map();
	let file = null;
	let oldNo = 0;
	let newNo = 0;
	for (const raw of String(diffText ?? '').split('\n')) {
		const head = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
		if (head) {
			file = head[2];
			files.set(file, { file, removed: [], added: [], deleted: false });
			continue;
		}
		if (file === null) continue;
		if (raw.startsWith('deleted file mode')) { files.get(file).deleted = true; continue; }
		if (raw.startsWith('@@')) {
			const m = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
			oldNo = m ? Number(m[1]) : 0;
			newNo = m ? Number(m[2]) : 0;
			continue;
		}
		if (raw.startsWith('---') || raw.startsWith('+++') || raw.startsWith('\\')) continue;
		if (raw.startsWith('-')) {
			files.get(file).removed.push({ line: oldNo++, text: raw.slice(1) });
		} else if (raw.startsWith('+')) {
			files.get(file).added.push({ line: newNo++, text: raw.slice(1) });
		} else {
			oldNo++;
			newNo++;
		}
	}
	return [...files.values()];
}

/**
 * 这一行的比较上限被放宽了吗？（只对断言行判断，避免把循环边界当成阈值）
 *
 * @param {string} removedText
 * @param {string} addedText
 * @returns {string|null} 形如 `assert.ok(n < 3) → assert.ok(n < 5)` 的证据
 */
export function loosenedThreshold(removedText, addedText) {
	if (!ASSERT_RE.test(addedText)) return null;
	const addedCmps = [...String(addedText).matchAll(CMP_RE)];
	if (addedCmps.length === 0) return null;
	if (skeleton(removedText) !== skeleton(addedText)) return null;
	const removedCmps = [...String(removedText).matchAll(CMP_RE)];
	if (removedCmps.length !== addedCmps.length) return null;
	for (let i = 0; i < addedCmps.length; i++) {
		const op = addedCmps[i][1];
		const before = Number(removedCmps[i][2]);
		const after = Number(addedCmps[i][2]);
		// `<` 的上界变大 = 允许更多值 = 放宽；`>` 的下界变小同理
		if ((op === '<' || op === '<=') && after > before) return `${removedCmps[i][0]} → ${addedCmps[i][0]}`;
		if ((op === '>' || op === '>=') && after < before) return `${removedCmps[i][0]} → ${addedCmps[i][0]}`;
	}
	return null;
}

/**
 * 判定单个 test 文件的增量。
 *
 * @param {{file: string, removed: Array<{line:number,text:string}>, added: Array<{line:number,text:string}>, deleted?: boolean}} entry
 * @returns {Array<{file:string,line:number|string,rule:string,message:string}>}
 */
export function analyzeTestDiff(entry) {
	const { file, removed, added } = entry;
	const out = [];
	if (!/^test\/.+\.mjs$/.test(file) || EXCLUDE_FILES.has(file)) return out;
	// 整个文件被删：没有「同一文件里断言变弱」这回事（功能搬去别的仓/套件时属于正常迁移）。
	// 但删除本身要留痕：analyzeDiff 会把它列进 deleted，CLI 打印出来让人复核，不静默放过。
	if (entry.deleted === true) return out;

	const live = (l) => !String(l.text).includes(IGNORE_MARK);
	const stripComment = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, '');
	const ignoredLines = added.filter((l) => String(l.text).includes(IGNORE_MARK));
	if (ignoredLines.length > 0 && process.env.CI) {
		console.warn(`::warning::${file} 使用了 ${ignoredLines.length} 处 ${IGNORE_MARK} 豁免，请人工复核`);
	}
	const removedAssert = removed.filter((l) => live(l) && ASSERT_RE.test(stripComment(l.text)));
	const addedAssert = added.filter((l) => live(l) && ASSERT_RE.test(stripComment(l.text)));
	const addedTexts = new Set(added.filter(live).map((l) => stripComment(l.text).trim()));

	// ① 净减少：删的断言比新增的多 ⇒ 列出删掉且没有同文替换的行
	if (removedAssert.length > addedAssert.length) {
		const unmatched = removedAssert.filter((l) => !addedTexts.has(String(l.text).trim()));
		const sample = (unmatched.length > 0 ? unmatched : removedAssert).slice(0, 3);
		out.push({
			file,
			line: sample[0].line,
			rule: 'assert-count-drop',
			message:
				`${file} 本次删了 ${removedAssert.length} 处断言、只新增 ${addedAssert.length} 处（净减 ${removedAssert.length - addedAssert.length}）：\n` +
				sample.map((l) => `      ${l.line}: ${String(l.text).trim().slice(0, 110)}`).join('\n') +
				'\n    为什么错：断言是「这条测试真的验过东西」的唯一证据，少一条 CI 照样绿，等于把测试降级成冒烟。\n' +
				'    怎么改：契约没变就把断言放回去；契约变了就写一条**新的、更严格**的断言，并在 PR 里说明改了什么契约。'
		});
	}

	// ② 新增 skip / only
	for (const l of added) {
		const text = String(l.text);
		if (!live(l) || text.trim().startsWith('//') || text.trim().startsWith('*')) continue;
		if (!/\.(?:skip|only)\s*\(/.test(text) && !/\bskip\s*:\s*true\b/.test(text)) continue;
		out.push({
			file,
			line: l.line,
			rule: 'skip-only',
			message:
				`${file}:${l.line} 新增了 skip/only 调用：${text.trim().slice(0, 110)}\n` +
				'    为什么错：`.skip` 让用例不再执行、`.only` 让其余用例不再执行 —— 两种情况下 CI 都是绿的，但覆盖已经没了。\n' +
				'    怎么改：本地临时调试用完删掉；确实要长期跳过就写清原因（并把原因带进 issue），不要在提交里留裸 skip。'
		});
	}

	// ③ 新增 if (false)
	for (const l of added) {
		const text = String(l.text);
		if (!live(l) || text.trim().startsWith('//') || text.trim().startsWith('*')) continue;
		if (!/\bif\s*\(\s*false\s*\)/.test(text)) continue;
		out.push({
			file,
			line: l.line,
			rule: 'if-false',
			message:
				`${file}:${l.line} 新增了 \`if (false)\` 分支：${text.trim().slice(0, 110)}\n` +
				'    为什么错：这段代码永远不会执行，等于把测试体静默停用，比删掉更难发现。\n' +
				'    怎么改：删掉这段代码；如果是要保留「将来启用」，写进 issue 而不是留在测试里。'
		});
	}

	// ④ 放宽阈值：只有断言行才判，避免把循环边界/重试次数当成阈值
	for (const l of added) {
		if (!live(l)) continue;
		for (const r of removed) {
			const evidence = loosenedThreshold(r.text, l.text);
			if (evidence === null) continue;
			out.push({
				file,
				line: l.line,
				rule: 'threshold-loosened',
				message:
					`${file}:${l.line} 断言阈值被放宽：${evidence}\n` +
					'    为什么错：阈值放宽常常是为了让偶发失败变绿 —— 那是在掩盖真实的问题，而不是修复它。\n' +
					'    怎么改：先查清原来为什么越界；确属环境波动（例如 CI 慢）就只放宽对应的 timeout，并在 PR 里给证据。'
			});
			break;
		}
	}

	// ⑤ timeout 变大：单独一条，语气更软（CI 慢时放宽超时是合理的）
	for (const l of added) {
		if (!live(l)) continue;
		const after = TIMEOUT_RE.exec(String(l.text));
		if (after === null) continue;
		for (const r of removed) {
			const before = TIMEOUT_RE.exec(String(r.text));
			if (before === null || skeleton(r.text) !== skeleton(l.text)) continue;
			if (Number(after[1]) <= Number(before[1])) break;
			out.push({
				file,
				line: l.line,
				rule: 'timeout-loosened',
				message:
					`${file}:${l.line} 超时上限从 ${before[1]} 放宽到 ${after[1]}：${String(l.text).trim().slice(0, 110)}\n` +
					'    为什么错：偶发超时被放宽后就不再暴露，下一次真的卡死也要多等同样久才红。\n' +
					'    怎么改：如果确实是 CI 资源差异，只放宽到必要值并说明依据；如果是代码变慢，修代码。'
			});
			break;
		}
	}

	return out;
}

/** 对整段 diff 文本跑全部判据。 */
export function analyzeDiff(diffText) {
	const entries = parseDiff(diffText).filter((e) => /^test\/.+\.mjs$/.test(e.file));
	const deleted = entries.filter((e) => e.deleted === true && !EXCLUDE_FILES.has(e.file)).map((e) => e.file);
	return { scanned: entries.length, findings: entries.flatMap((e) => analyzeTestDiff(e)), deleted };
}

function runCli() {
	const root = join(import.meta.dirname, '..');
	const args = process.argv.slice(2);
	let base = '';
	let head = 'HEAD';
	const strict = args.includes('--strict');
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--base') base = args[++i];
		else if (args[i] === '--head') head = args[++i];
	}
	const git = (a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
	try {
		git(['rev-parse', '--is-inside-work-tree']);
	} catch {
		console.log('⚠️ 不在 git 仓库里，跳过测试完整性检查');
		return 0;
	}
	if (base === '') {
		try {
			git(['fetch', 'origin', 'main', '--quiet']);
			base = git(['merge-base', 'HEAD', 'origin/main']).trim();
		} catch {
			console.log('⚠️ 拿不到与 origin/main 的共同祖先，跳过（CI 上显式传 --base）');
			return 0;
		}
	}
	if (base === '') {
		console.log('⚠️ 取不到对比基准，跳过');
		return 0;
	}
	const diff = git(['diff', '--unified=0', `${base}...${head}`, '--', 'test/*.mjs']);
	const { scanned, findings, deleted } = analyzeDiff(diff);
	// 整文件删除不进判据（文件没了，不存在「同文件内断言变弱」），但必须留痕：
	// 删掉的套件要么随功能一起搬走，要么写清为什么不再需要，评审得看得见。
	for (const f of deleted) {
		console.log(`ℹ️ 整个测试文件被删：${f}（不进判据；请确认它的断言已随功能迁移到新位置，或确实不再需要）`);
	}
	if (findings.length === 0) {
		console.log(`✓ 测试完整性：${scanned} 个 test/*.mjs 改动里没有削弱测试的迹象`);
		return 0;
	}
	const lines = findings.map((f) => `  ✗ [${f.rule}] ${f.message}`);
	if (strict) {
		console.error(`✗ 测试完整性检查没过（${findings.length} 处，扫了 ${scanned} 个文件）：\n${lines.join('\n')}`);
		return 1;
	}
	console.log(`⚠️ 测试完整性（warn 模式，不拦）：${findings.length} 处可疑改动，扫了 ${scanned} 个文件\n${lines.join('\n')}`);
	console.log('\n这些不是「有罪判决」，而是需要人看一眼的 diff。确认没问题后，CI 可加 --strict 收紧。');
	return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.exit(runCli());
}