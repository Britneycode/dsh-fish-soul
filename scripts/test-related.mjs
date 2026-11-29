#!/usr/bin/env node
/**
 * 「我改了这几个文件，该跑哪些测试？」—— 给 agent 用的按需验证入口。
 *
 * 为什么要有这个脚本（2026-11-28）：
 *   全量 `npm test` 串跑要 10 分钟，并行 4 也要 2 分半。改一行 `lib/gateway.js`
 *   就等 10 分钟，实际会让人跳过测试 —— 那比没有测试更糟。
 *   而 runbook 里只能手点名「相关套件」，靠人记。
 *
 * 做法（启发式，故意保守）：
 *   ① 输入 = 改动的文件列表；不给就用 `git diff --name-only` 的未提交改动 + 与 main 的差异。
 *   ② 对每个 `lib/*.js`，找**直接 import 它**的测试文件（`from '../lib/x.js'`）。
 *   ③ 再补一层：测试文件里**出现该模块文件名字符串**的（有些测试用字符串路径驱动，不 import）。
 *   ④ 特殊映射：改 `package.json` / `test/check-*.mjs` / `test/_wire.mjs` 这类「影响全局」的
 *      文件时，直接指向快速闸而不是猜。
 *   ⑤ 输出可直接粘贴的命令；`--run` 就真的跑。
 *
 * ⚠️ 边界（别把它当「全量测试的替代」）：
 *   · 只认静态引用。**运行时才建立的关联找不出来**（配置驱动、动态 import、跨进程）。
 *   · **故意偏向「多报」而不是「漏报」**：只要测试文件里出现过那个路径（含
 *     `new ChatGateway()` 这种顺带引用、`readFileSync(new URL(...))` 源码级断言），
 *     就算命中。代价是改核心模块（gateway.js / db.js）会命中几十个套件 ——
 *     那是真的都碰过它，不是误报；只想看「直接 import 的」加 `--strict`。
 *     **反过来漏掉一个才是真事故**：那意味着改完不跑、坏处直接进 main。
 *   · 发版前仍然要跑全量；这个脚本只用于「改完先自查一遍」。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const RUN = argv.includes('--run');
const verbose = argv.includes('--verbose');
// 只看「直接 import」（漏报风险高，但改核心模块时输出更聚焦）
const STRICT = argv.includes('--strict');

// ── ① 输入：改动的文件 ────────────────────────────────────────────────
function changedFiles() {
	const out = new Set();
	const git = (args) => {
		try {
			return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
		} catch {
			return '';
		}
	};
	// 未提交（含暂存）
	for (const line of git(['status', '--porcelain']).split('\n')) {
		const p = line.slice(3).trim();
		if (p) out.add(p.replace(/^.* -> /, '')); // 重命名取新名
	}
	// 与某个基线分支的差异（默认 main / origin/main 都试）
	for (const base of ['origin/main', 'main']) {
		const d = git(['diff', '--name-only', `${base}...HEAD`]).trim();
		if (d) {
			for (const p of d.split('\n')) if (p) out.add(p);
			break;
		}
	}
	return [...out];
}

const explicit = argv.filter((a) => !a.startsWith('--'));
const files = (explicit.length > 0 ? explicit : changedFiles()).map((p) => p.replace(/\\/g, '/'));

if (files.length === 0) {
	console.log('没有检测到改动（工作树干净且与 main 无差异）。');
	console.log('用法：node scripts/test-related.mjs <文件...>   或   node scripts/test-related.mjs --run');
	process.exit(0);
}

// ── ② 全量清单（从 test 链解析，与 CI 同源）────────────────────────────
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const allSuites = [...String(pkg.scripts.test).matchAll(/node\s+(test\/[\w.-]+\.mjs)/g)].map((m) => m[1]);
const suiteSrc = new Map();
for (const s of allSuites) {
	try {
		suiteSrc.set(s, readFileSync(join(root, s), 'utf8'));
	} catch {
		// 磁盘上没有（理论上 check-test-chain 会先报）—— 跳过
	}
}

// ── ③ 全局影响面：这些文件一改，猜单个套件是错的 ─────────────────────────
const GLOBAL = [
	{ test: (f) => f === 'package.json', why: 'package.json 改了 ⇒ test 链 / 依赖 / 版本都变', suites: ['test/check-test-chain.mjs', 'test/check-release-version.mjs', 'test/check-package-json-format.mjs'] },
	{ test: (f) => f === 'tsconfig.check.json', why: '类型检查配置变了', suites: ['test/check-*'] },
	{ test: (f) => f === 'test/chromium-suites.json', why: 'Chromium 名单变了', suites: ['test/check-chromium-suites.mjs', 'test/check-test-chain.mjs'] },
	{ test: (f) => f === 'test/_wire.mjs', why: '接线工具变了（所有用它的套件都受影响）', suites: ['test/_wire.mjs'] },
	{ test: (f) => f === 'types/node-ambient.d.ts', why: '环境类型声明变了', suites: [] }
];

// ── ④ 逐个文件找相关套件 ────────────────────────────────────────────────
const hits = new Map(); // suite -> Set<原因>
const notes = [];
const addHit = (suite, why) => {
	if (!hits.has(suite)) hits.set(suite, new Set());
	hits.get(suite).add(why);
};

for (const f of files) {
	// 全局映射
	const g = GLOBAL.find((x) => x.test(f));
	if (g) {
		if (g.suites.length === 1 && g.suites[0].includes('*')) {
			notes.push(`${f}：${g.why} ⇒ 建议直接跑全量或对应闸门（本脚本不猜）`);
		} else {
			for (const s of g.suites) {
				// 支持通配：在 allSuites 里按前缀匹配
				const matched = s.includes('*') ? allSuites.filter((x) => x.startsWith(s.replace('*', ''))) : [s];
				for (const m of matched) if (existsSync(join(root, m))) addHit(m, `${f}（${g.why}）`);
			}
		}
		continue;
	}

	// 测试文件本身改了 ⇒ 就跑它自己
	if (f.startsWith('test/') && f.endsWith('.mjs')) {
		if (allSuites.includes(f)) addHit(f, '被测文件本身就是测试');
		else notes.push(`${f}：不在 test 链里（辅助脚本 / 夹具），没有对应的套件`);
		continue;
	}

	// lib 模块 ⇒ 找 import 它的测试
	if (f.startsWith('lib/')) {
		// 这个项目里引用一个模块有**四种**写法，只认 `from '...'` 会漏一半
		// （2026-11-28 实测：改 lib/gateway.js 时漏掉了 repeat-guard-cross-turn.mjs）：
		//   ① import x from '../lib/a.js'
		//   ② await import('../lib/a.js')            ← 动态 import
		//   ③ readFileSync(new URL('../lib/a.js', import.meta.url))  ← 源码级断言
		//   ④ 纯字符串 '../lib/a.js'（拼路径 / 读源码比对）
		const rel = f.replace(/^lib\//, '');
		const p = escapeRe(rel); // 含扩展名的完整相对路径
		const base = escapeRe(rel.replace(/\.(js|mjs)$/, ''));
		const strictPatterns = [
			new RegExp(`from\\s+['"\`][^'"\`]*lib/${p}['"\`]`), // ① 静态 import
			new RegExp(`import\\s*\\(\\s*['"\`][^'"\`]*lib/${p}['"\`]`) // ② 动态 import
		];
		const loosePatterns = [
			...strictPatterns,
			new RegExp(`['"\`][^'"\`]*lib/${p}['"\`]`), // ③④ 任何字符串形式（含 new URL(...)）
			new RegExp(`['"\`][^'"\`]*lib/${base}\\.(js|mjs)['"\`]`) // 无扩展名等价写法
		];
		const patterns = STRICT ? strictPatterns : loosePatterns;
		let found = 0;
		for (const [suite, src] of suiteSrc) {
			if (patterns.some((re) => re.test(src))) {
				addHit(suite, `引用 ${f}`);
				found++;
			}
		}
		if (found === 0) notes.push(`${f}：没有测试 import 它（改这里风险最高 —— 建议跑全量）`);
		continue;
	}

	// 其他（文档 / CI / scripts）
	if (f.startsWith('docs/') || f.endsWith('.md')) {
		notes.push(`${f}：文档改动 ⇒ 跑 test/check-docs-freshness.mjs 与 gen-docs-stats --check 即可`);
	} else if (f.startsWith('.github/')) {
		notes.push(`${f}：CI 配置改动 ⇒ 跑 test/release-workflow.mjs + 全量（CI 语义没法本地验）`);
	} else if (f.startsWith('scripts/')) {
		notes.push(`${f}：脚本改动 ⇒ 没有自动对应关系，手动跑一次该脚本`);
	}
}

function escapeRe(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ── ⑤ 输出 ────────────────────────────────────────────────────────────
const suites = [...hits.keys()].sort();
console.log(`改动文件 ${files.length} 个：`);
for (const f of files) console.log(`  · ${f}`);
if (verbose) console.log('');

if (notes.length) {
	console.log('\n需要人判断的：');
	for (const n of notes) console.log(`  ! ${n}`);
}

if (suites.length === 0) {
	console.log('\n没找到相关套件 —— 保守起见建议跑：node test/parallel.mjs 4');
	process.exit(0);
}

const chromium = existsSync(join(root, 'test', 'chromium-suites.json'))
	? JSON.parse(readFileSync(join(root, 'test', 'chromium-suites.json'), 'utf8')).suites
	: [];
const isChromium = (s) => chromium.some((c) => s === `test/${c}.mjs`);

const parallel = suites.filter((s) => !isChromium(s));
const serial = suites.filter(isChromium);

console.log(`\n相关套件 ${suites.length} 个：`);
if (verbose) {
	for (const s of suites) console.log(`  ${s}   ← ${[...hits.get(s)].join('；')}`);
} else {
	for (const s of suites) {
		const why = [...hits.get(s)][0];
		console.log(`  ${s}${why ? `   ← ${why}` : ''}`);
	}
}

console.log('\n命令：');
if (parallel.length) {
	console.log(`  node test/parallel.mjs 4 --only "${parallel.map((s) => s.replace('test/', '').replace('.mjs', '')).join('|')}"`);
}
for (const s of serial) console.log(`  node ${s}    # 真启 Chromium，需单独串行跑`);
console.log('\n（发版前仍要全量：node test/parallel.mjs 4 + 4 个 Chromium 套件）');

if (RUN) {
	console.log('\n── 开始跑 ──');
	if (parallel.length) {
		const only = parallel.map((s) => s.replace('test/', '').replace('.mjs', '')).join('|');
		execFileSync('node', ['test/parallel.mjs', '4', '--only', only, '--skip', '(?!)'], {
			cwd: root,
			stdio: 'inherit'
		});
	}
	for (const s of serial) execFileSync('node', [s], { cwd: root, stdio: 'inherit' });
}
