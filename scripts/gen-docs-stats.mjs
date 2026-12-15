#!/usr/bin/env node
/**
 * 生成 `docs/_stats.md` —— 项目规模事实的唯一权威来源。
 *
 * 为什么要脚本（2026-11-28）：
 *   「套件数 / 并行耗时 / lib 文件数」这几个数字散在 AGENTS.md、PROJECT_INDEX.md、
 *   docs/runbook.md 三处手写。那天核实发现三处写的都不一样（149 / 203 / 205），
 *   真值是 230 —— 也就是说**三个文档全错**。手写数字必然漂移，改成生成。
 *
 * 用法：
 *   node scripts/gen-docs-stats.mjs          # 写 docs/_stats.md
 *   node scripts/gen-docs-stats.mjs --check  # 只检查是否最新（CI 用），旧了就退出 1
 *
 * 只统计能被机械算出来的东西，不写任何需要人判断的结论。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromiumSkipPattern } from '../test/chromium-suites.mjs';

const root = join(import.meta.dirname, '..');
const out = join(root, 'docs', '_stats.md');
const CHECK = process.argv.includes('--check');

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const chain = [...String(pkg.scripts.test).matchAll(/node\s+(test\/[\w.-]+\.mjs)/g)].map((m) => m[1]);

// test/ 下真套件 = 磁盘全部 - check-test-chain 显式排除的辅助脚本
const SUITE_EXCLUDE = new Set([
	'_tmp.mjs', '_wire.mjs', '_wire-limits-fixture.mjs', 'parallel.mjs', 'bench-retrieval.mjs',
	'chromium-suites.mjs', 'affected-suites.mjs',
	'smoke-v05.mjs', 'smoke-v06.mjs', 'smoke-v07.mjs', 'smoke-v08.mjs', 'smoke-v09.mjs',
	'smoke-persona.mjs', 'smoke-social.mjs'
]);
const diskMjs = readdirSync(join(root, 'test')).filter((f) => f.endsWith('.mjs'));
const suites = diskMjs.filter((f) => !SUITE_EXCLUDE.has(f));

// lib 文件数（含子目录，排除 node_modules）
function countJs(dir) {
	let n = 0;
	for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
		if (e.name === 'node_modules') continue;
		if (e.isDirectory()) n += countJs(join(dir, e.name));
		else if (/\.(js|mjs)$/.test(e.name)) n += 1;
	}
	return n;
}
const libCount = countJs('lib');

// 真启 Chromium 的套件（并行批里要排除的那批）
const chromium = JSON.parse(readFileSync(join(root, 'test', 'chromium-suites.json'), 'utf8')).suites;
// 日常并行命令实际跑多少：与 parallel.mjs 一样用 skip 正则过一遍
const dailySuites = suites.filter((f) => !new RegExp(chromiumSkipPattern()).test(f)).length;

// 机械约束闸：**扫描 test/check-*.mjs 自动发现**，不手写清单 ——
// 手写的清单必然漏（2026-11-28 加完 check-package-json-format 就漏了一次）。
//
// 说明文字：取文件头注释里第一句「完整的、以中文句号/冒号收尾」的句子。
// 各种文件头的写法不统一（有的写「为什么要有这个检查（日期）：」，有的直接开头一句），
// 所以按「去掉注释星号后，第一行能整除成完整句子的中文描述」来取；
// 一行里句子被换行截断的，往后拼到出现句号为止（最多拼 3 行）。
function gateDescription(src) {
	const lines = src
		.split('\n')
		.slice(0, 40) // 只看文件头，别掉进正文的注释里
		.map((l) => l.replace(/^\s*\/\*\*?/, '').replace(/^\s*\*\s?/, '').replace(/^\s*\/\/\s?/, '').trim())
		.filter((l) => l !== '' && !/^\*\/$/.test(l));

	for (const l of lines) {
		// 跳过「为什么要有这个检查（…）」这种引导句，它本身不是描述
		if (/^为什么要有这个检查/.test(l)) continue;
		// 跳过「用法：」「边界：」这类小标题
		if (/^(用法|边界|判据|注意)[:：]/.test(l)) continue;
		// 至少要像一句中文说明（含中文、长度够）
		if (!/[\u4e00-\u9fa5]/.test(l) || l.length < 8) continue;
		let sentence = l;
		// 一句还没收尾就往后拼（最多 3 行），拼到出现结束标点
		if (!/[。：]$/.test(sentence)) {
			const idx = lines.indexOf(l);
			for (let k = 1; k <= 2 && idx + k < lines.length; k++) {
				const next = lines[idx + k];
				if (!next || /^(用法|边界|判据|注意|为什么)/.test(next)) break;
				sentence = `${sentence}${next}`;
				if (/[。]$/.test(next)) break;
			}
		}
		return sentence.replace(/[*`]/g, '').replace(/[。：]$/, '').trim().slice(0, 120);
	}
	return '（见文件头注释）';
}

const gateFiles = readdirSync(join(root, 'test'))
	.filter((f) => /^check-.*\.mjs$/.test(f))
	.sort()
	.map((f) => ({ file: `test/${f}`, desc: gateDescription(readFileSync(join(root, 'test', f), 'utf8')) }));

let gitHead = 'unknown';
try {
	gitHead = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
} catch {
	// 不在 git 工作树里（例如从 npm 包解出来）—— 不是错误
}

const body = `# 项目规模与闸门（自动生成，别手改）

> 由 \`node scripts/gen-docs-stats.mjs\` 生成。这个文件是**数字的权威来源**：
> 其他文档要写套件数、文件数时引用这里，别各写各的 —— 2026-11-28 核实发现
> AGENTS.md / PROJECT_INDEX.md / runbook.md 三处写的套件数**互不相同且全都过时**。

| 项 | 值 |
|---|---|
| 版本 | ${pkg.version} |
| Node engines | ${pkg.engines?.node ?? '未声明'} |
| 运行时依赖 | ${Object.keys(pkg.dependencies ?? {}).length === 0 ? '零依赖' : Object.keys(pkg.dependencies).join(', ')} |
| peer 依赖 | ${Object.keys(pkg.peerDependencies ?? {}).join(' / ') || '无'} |
| \`lib/\` 文件数 | ${libCount} |
| \`test/\` 磁盘 \`.mjs\` | ${diskMjs.length} |
| 真套件数 | **${suites.length}**（全部登记在 test 链：${chain.length} 条） |
| 非套件辅助脚本 | ${diskMjs.length - suites.length}（smoke 子套件 / 并行器 / \`_wire\` / \`_tmp\` / bench） |
| 真启 Chromium、必须单跑 | ${chromium.length}：${chromium.map((s) => `\`${s}\``).join(' / ')} |
| 日常命令跑的套件数 | ${dailySuites}（= 真套件 − skip 正则命中的套件） |
| HEAD | \`${gitHead}\` |

## 机械约束闸

这些是**已经由工具保证**的规则，文字文档只需引用、不必重复描述：

${gateFiles.map((g) => `- \`node ${g.file}\` —— ${g.desc}`).join('\n')}
`;

if (CHECK) {
	const old = existsSync(out) ? readFileSync(out, 'utf8') : '';
	// 只比对内容，忽略 HEAD 行（每个提交都会变，不该让 CI 红）
	const strip = (s) => s.replace(/^\| HEAD \|.*$/m, '');
	if (strip(old) !== strip(body)) {
		console.error('docs/_stats.md 已过时，请跑 `node scripts/gen-docs-stats.mjs` 后一并提交');
		process.exit(1);
	}
	console.log('✓ docs/_stats.md 是最新的');
} else {
	writeFileSync(out, body);
	console.log(`✓ 已写 docs/_stats.md（${suites.length} 个真套件 / ${libCount} 个 lib 文件）`);
}
