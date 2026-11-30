#!/usr/bin/env node
/**
 * pr-diff-hygiene.mjs —— PR 增量的两条硬约束（2026-11-30，#250 引出）。
 *
 * 为什么要有这两条：
 *   ① #250 给 `bili.browse.playback` 加了完整 zod schema，但设置页没有任何
 *      入口 —— 用户开了也关不掉，只能改 JSON。schema 是承诺，UI 才是兑现。
 *   ② #250 的 `lib/life.js` import 区被 Prettier 风格整段重排 —— 与 main
 *      上其他在途改动必然冲突，还把 `git blame` 变成噪音。纯格式改动必须
 *      单独标出来，别混在功能 diff 里。
 *
 * 判定基线：只查**新增/变更**，存量（main 上已有的）不算 —— 全仓早就存在
 *   大量「无 UI 的 schema 键」，拿全量当门槛 = 假红，会变成没人敢动 schema。
 *
 * 两条规则：
 *   规则 A（schema 入口）：config-schema.js / config-platforms.js 里新增的
 *     schema 键，必须在 client*.js 有引用（Switch/Num/Input 等），或已在
 *     `SCHEMA_UI_ALLOWLIST` 里登记为「刻意内部键」（带理由）。
 *   规则 B（纯格式改动）：三点 diff 里「整段只有空白/换行变化的块」要报出来。
 *     用 `git diff -w` 对比：带 `-w` 后消失的 hunk = 纯格式 hunk。
 *
 * 用法：
 *   node scripts/pr-diff-hygiene.mjs                       # 工作区 vs origin/main（本地审查用）
 *   node scripts/pr-diff-hygiene.mjs --base <sha> --head <sha>  # 显式指定（CI 用）
 * 退出码：0 = 通过 / 无新增变更；1 = 有违规；2 = 用法错误。
 * 拿不到 base（没 git / 不是仓库）：跳过并打 warning，exit 0（本地测试链不该被 git 环境卡死）。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

/** 刻意不给 UI 的 schema 键（内部状态 / 只读派生 / 高级调参），登记时必须写理由。 */
export const SCHEMA_UI_ALLOWLIST = new Map([
	// 例子（目前为空，main 上现存的都不查 —— 只查新增）：
	// ['bili.browse.maxMinutes', '高级调参，只给会改 JSON 的人；不影响主流程'],
]);

/** 从 config-*.js 源码里抽 schema 键路径（逐行正则 + 对象深度跟踪）。 */
export function extractSchemaKeys(src, file) {
	const keys = [];
	const stack = []; // 对象层级名
	for (const raw of String(src).split('\n')) {
		const line = raw.replace(/\/\/.*$/, '');
		const indent = line.match(/^[\t ]*/)[0].replace(/\t/g, '  ').length;
		// 对象开始：`foo: z.object({` 或 `foo: z.object({...}).default({})`
		const objMatch = line.match(/^\s*([A-Za-z_$][\w$]*)\s*:\s*z\.object\s*\(\s*\{/);
		if (objMatch) {
			stack.push({ name: objMatch[1], indent });
			continue;
		}
		// 闭括号：按缩进出栈（indent 变小且本行含 } 时）
		if (/^\s*[\}\)]/.test(line)) {
			while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
		}
		// 叶子键：`foo: z.xxx(...)`
		const leaf = line.match(/^\s*([A-Za-z_$][\w$]*)\s*:\s*z\.(string|number|boolean|array|enum|union|literal|record|any|unknown)/);
		if (leaf) {
			const path = [...stack.map((s) => s.name), leaf[1]].join('.');
			keys.push({ path, file });
		}
	}
	return keys;
}

/** 判定：新增的 schema 键有没有 UI 入口。 */
export function schemaUiViolations({ addedKeys, clientSources }) {
	const bad = [];
	for (const { path, file } of addedKeys) {
		if (SCHEMA_UI_ALLOWLIST.has(path)) continue;
		const leaf = path.split('.').pop();
		// client 源码里出现这个键名（驼峰 / 原名都算）
		const hit = Object.entries(clientSources).some(([, src]) => src.includes(leaf));
		if (!hit) bad.push(`${file} 新增 schema 键 \`${path}\`，但设置页（client*.js）里没有任何引用 —— 用户够不着。要么补 UI，要么登记进 SCHEMA_UI_ALLOWLIST（写理由）`);
	}
	return bad;
}

/** 判定：diff 里哪些 hunk 是纯格式改动。 */
export function formatOnlyHunks(fullDiff, _ignoreWsDiff) {
	// 判据（比 `git diff -w` 强）：逐 hunk 把「删掉的行」和「新增的行」分别拼接、
	//   去掉**所有空白字符（含换行 / tab / 空格）**后比对。
	//   完全相等 = 纯格式；字符多重集相等（内容一样只是重排）= 疑似格式噪音。
	//   为什么不用 `git diff -w`：它只忽略空白**字符**，不忽略「换行插入/删除」
	//   和「标识符重排序」—— #250 的 import 重排（单行 → 多行 + 排序）`-w` 消不掉。
	const strip = (s) => s.replace(/\s+/g, '');
	const multiset = (s) => [...strip(s)].sort().join('');
	const out = [];
	let file = '';
	let minus = [];
	let plus = [];
	let hunkLines = 0;
	const flush = () => {
		if (hunkLines === 0) return;
		const a = minus.join('\n');
		const b = plus.join('\n');
		if (strip(a) === strip(b)) out.push(`${file}：1 个 hunk 是纯格式改动（只动了空白/换行），建议从功能 PR 里摘出去`);
		else if (multiset(a) === multiset(b) && a !== b) out.push(`${file}：1 个 hunk 疑似格式噪音（内容一样只是重排/重排缩进），建议从功能 PR 里摘出去`);
		hunkLines = 0; minus = []; plus = [];
	};
	for (const line of fullDiff.split('\n')) {
		const m = line.match(/^diff --git a\/(.+?) b\//);
		if (m) { flush(); file = m[1]; continue; }
		if (line.startsWith('@@')) { flush(); hunkLines = 1; continue; }
		if (hunkLines === 0) continue;
		if (line.startsWith('---') || line.startsWith('+++')) continue;
		if (line.startsWith('-')) minus.push(line.slice(1));
		else if (line.startsWith('+')) plus.push(line.slice(1));
	}
	flush();
	return out;
}

/** 本地工作区 vs origin/main 的增量入口。 */
function runCli() {
	const args = process.argv.slice(2);
	let base = '';
	let head = '';
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--base') base = args[++i];
		else if (args[i] === '--head') head = args[++i];
	}
	const git = (a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
	try { git(['rev-parse', '--is-inside-work-tree']); } catch { console.log('⚠️ 不在 git 仓库里，跳过'); return 0; }
	if (!base) {
		try { git(['fetch', 'origin', 'main', '--quiet']); base = git(['merge-base', 'HEAD', 'origin/main']).trim(); head = 'HEAD'; }
		catch { console.log('⚠️ 拿不到与 origin/main 的共同祖先，跳过'); return 0; }
	}
	const diff = git(['diff', `${base}...${head}`, '--', 'lib/config-schema.js', 'lib/config-platforms.js']);
	const fullDiff = git(['diff', `${base}...${head}`]);
	const wsDiff = git(['diff', '-w', `${base}...${head}`]);

	// 规则 A：新增的 schema 键
	const violations = [];
	if (diff.trim() !== '') {
		const newKeys = [];
		for (const file of ['lib/config-schema.js', 'lib/config-platforms.js']) {
			const oldSrc = (() => { try { return git(['show', `${base}:${file}`]); } catch { return ''; } })();
			const newSrc = (() => { try { return git(['show', `${head}:${file}`]); } catch { return readFileSync(join(root, file), 'utf8'); } })();
			const oldSet = new Set(extractSchemaKeys(oldSrc, file).map((k) => k.path));
			for (const k of extractSchemaKeys(newSrc, file)) if (!oldSet.has(k.path)) newKeys.push(k);
		}
		const clientSources = {};
		for (const f of readdirSync(join(root, 'lib')).filter((x) => /^client(\..+)?\.js$/.test(x))) {
			clientSources[f] = readFileSync(join(root, 'lib', f), 'utf8');
		}
		violations.push(...schemaUiViolations({ addedKeys: newKeys, clientSources }));
	}
	// 规则 B：纯格式 hunk
	const fmt = formatOnlyHunks(fullDiff, wsDiff);
	if (fmt.length > 0) violations.push(...fmt);

	if (violations.length > 0) {
		console.error('✗ PR 增量卫生检查没过：\n' + violations.map((v) => '  ' + v).join('\n'));
		return 1;
	}
	console.log('✓ PR 增量卫生：无新增无 UI 的 schema 键，无纯格式 hunk');
	return 0;
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('scripts/pr-diff-hygiene.mjs');
if (invoked) {
	process.exit(runCli());
}
