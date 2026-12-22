#!/usr/bin/env node
/**
 * check-fork-pr-gate.mjs —— fork PR 的审查前置门槛（2026-11-30）。
 *
 * 为什么要有这个门槛：
 *   fork PR 的 CI 不会自动跑（首次贡献者的 workflow 要维护者批准才触发），
 *   于是「改核心轮询链路 / 起真实浏览器」这类高危 diff 可以完全裸奔着进入
 *   人工审查（2026-11-30 实例：#248 改私信读取、#250 起 B 站浏览器，均
 *   零测试、零 CI、review 时才发现 P0 的 ReferenceError）。
 *   人工审查不该是这类 PR 的第一道防线 —— 在本地审它之前，先把硬条件查完。
 *
 * 规则（全过才 exit 0）：
 *   ① 非 fork PR：直接放行（同仓分支 CI 自动跑，门槛不适用）；
 *   ② fork PR 必须已有 CI 结论（先去批准 workflow），且没有红 check；
 *   ③ 改了 lib/ 或 scripts/ 的代码 ⇒ 必须同时动 test/（没测试的库代码改动直接红）；
 *   ④ 新增/改动的 test/*.mjs 必须登记进 package.json 的 test 链（CI 永不跑 = 等于没写）。
 *
 * 判定逻辑是导出纯函数 gateDecision()，测试直接钉它（check-rings 同款模式）；
 * 本文件只负责 CLI 接线（gh 查询 + 读 package.json）。
 *
 * 用法：node scripts/check-fork-pr-gate.mjs <PR 编号>
 * 退出码：0 = 可进人工审查；1 = 门槛没过（说清差哪条）；2 = 用法错误。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const exec = promisify(execFile);

/** 从 PR diff 还原变更测试的 head 源码，不能读本地旧版本。 */
export function changedTestSources(diff) {
	const out = {};
	const parts = String(diff ?? '').split(/^diff --git /m).slice(1);
	for (const part of parts) {
		const path = part.match(/^a\/(.+?) b\//)?.[1] ?? '';
		if (!/^test\/.+\.mjs$/.test(path)) continue;
		const base = (() => {
			try { return readFileSync(join(import.meta.dirname, '..', path), 'utf8').split('\n'); }
			catch { return []; }
		})();
		const source = [];
		let cursor = 0; // 本地 base 里读过多少行（多 hunk 只补间隙，不重复拼前面的内容）
		let hunk = false;
		for (const line of part.split('\n')) {
			const m = line.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/);
			if (m) {
				const start = Number(m[1]) - 1;
				source.push(...base.slice(cursor, start));
				cursor = start;
				hunk = true;
				continue;
			}
			if (!hunk || line.startsWith('diff --git ')) continue;
			if (line.startsWith('+')) source.push(line.slice(1));
			else if (line.startsWith(' ')) { source.push(line.slice(1)); cursor += 1; }
			else if (line.startsWith('-')) cursor += 1;
		}
		source.push(...base.slice(cursor));
		out[path] = source.join('\n');
	}
	return out;
}

/**
 * 门槛判定（纯函数，可测）。
 * @param {{ isCrossRepository?: boolean, headRefOid?: string, headRepositoryOwner?: {login: string}, files?: Array<{path: string, additions?: number, deletions?: number}> }} meta PR 元信息（gh pr view --json 的形状）
 * @param {Array<{name?: string, status?: string, conclusion?: string}>} rollup statusCheckRollup 的形状
 * @param {string} testChain package.json 的 scripts.test（test 链）
 * @param {Record<string, string>} [testSources] PR head 上变更测试的源码，用于确认覆盖了被改模块
 * @returns {{ code: number, report: string }}
 */
export function gateDecision(meta, rollup, testChain, testSources = {}) {
	const lines = [];
	const isFork = meta?.isCrossRepository === true;
	if (!isFork) {
		return { code: 0, report: '✓ 不是 fork PR（同仓分支），CI 会自动跑 —— 本门槛不适用' };
	}
	const files = Array.isArray(meta?.files) ? meta.files : [];
	const codeFiles = files.filter((f) => /^(lib|scripts|wechat)\/.+\.(js|mjs|py)$/.test(f.path));
	const testFiles = files.filter((f) => /^test\/.+\.mjs$/.test(f.path));
	const roll = Array.isArray(rollup) ? rollup : [];

	// ② CI 必须有结论
	const hasConclusion = roll.some((c) => String(c?.status ?? '') === 'COMPLETED' || c?.conclusion);
	if (!hasConclusion) {
		return {
			code: 1,
			report: '✗ 没有任何 check 出结论 —— fork PR 的 CI 还没被批准/触发。先去 PR 页面批准 workflow 运行（或让作者推个新提交重触发），CI 绿了再进人工审查。（gh 不可用或网络断时：先修通道再审，别裸审 fork PR）',
		};
	}
	const failing = roll.filter((c) => c?.conclusion && !/^(SUCCESS|success|NEUTRAL|neutral|SKIPPED|skipped)$/.test(String(c.conclusion)));
	if (failing.length > 0) {
		return {
			code: 1,
			report: `✗ CI 有红的：${failing.map((c) => `${c.name}=${c.conclusion}`).join('、')} —— 先让 CI 全绿再进人工审查`,
		};
	}
	lines.push(`✓ ② CI 已有结论且无红（${roll.length} 个 check）`);

	// ③ 改代码必须带测试
	if (codeFiles.length > 0 && testFiles.length === 0) {
		return {
			code: 1,
			report: `✗ 改了 ${codeFiles.length} 个 lib/scripts 代码文件却没动任何 test/ 文件 —— 高危路径裸奔，fork PR 改库代码必须带测试（新增或改既有套件都行）：\n${codeFiles.map((f) => `  ${f.path} (+${f.additions ?? '?'}/-${f.deletions ?? '?'})`).join('\n')}`,
		};
	}
	lines.push(`✓ ③ 代码文件 ${codeFiles.length} 个 / 测试文件 ${testFiles.length} 个${codeFiles.length > 0 ? '（带了测试）' : ''}`);

	// ③b 改了 lib/ 时，至少一个测试必须真实引用被改模块（与 test-related.mjs 同判据）。
	// 只数 test/*.mjs 文件名，改一个无关门控测试就能给任意生产改动放行。
	const libFiles = codeFiles.filter((f) => f.path.startsWith('lib/'));
	const testSource = Object.values(testSources).join('\n');
	const uncovered = libFiles.filter((f) => {
		const escaped = f.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		return !new RegExp(`['"\`][^'"\`]*${escaped}['"\`]`).test(testSource);
	});
	if (uncovered.length > 0) {
		return {
			code: 1,
			report: `✗ 测试文件没有引用这些被改模块（改无关测试不算覆盖）：\n${uncovered.map((f) => `  ${f.path}`).join('\n')}`,
		};
	}

	// ④ 新测试必须登记进 test 链
	if (testFiles.length > 0) {
		const unregistered = testFiles.filter((f) => !testChain.includes(`test/${f.path.replace(/^test\//, '')}`));
		if (unregistered.length > 0) {
			return {
				code: 1,
				report: `✗ 这些测试没登记进 package.json 的 test 链 —— CI 永远不会跑它们，等于没写：\n${unregistered.map((f) => `  test/${f.path}`).join('\n')}`,
			};
		}
		lines.push('✓ ④ 测试已登记在 test 链里');
	}

	return { code: 0, report: lines.join('\n') };
}

/** CLI 入口。 */
async function main() {
	const pr = process.argv[2];
	if (!/^\d+$/.test(pr ?? '')) {
		console.error('用法：node scripts/check-fork-pr-gate.mjs <PR 编号>');
		process.exit(2);
	}
	let meta;
	let rollup = [];
	let diff = '';
	try {
		meta = JSON.parse((await exec('gh', ['pr', 'view', pr, '--json', 'isCrossRepository,headRefOid,headRepositoryOwner,baseRefOid,files'], { maxBuffer: 16 * 1024 * 1024 })).stdout);
		rollup = JSON.parse((await exec('gh', ['pr', 'view', pr, '--json', 'statusCheckRollup'], { maxBuffer: 16 * 1024 * 1024 })).stdout).statusCheckRollup ?? [];
		diff = (await exec('gh', ['pr', 'diff', pr], { maxBuffer: 32 * 1024 * 1024 })).stdout;
	} catch (error) {
		console.error(`✗ gh 命令失败：${String(error.message).split('\n')[0]}（先修通道再审，别裸审 fork PR）`);
		process.exit(1);
	}
	if (meta.isCrossRepository === true) {
		console.log(`PR #${pr}：fork 自 ${meta.headRepositoryOwner?.login}，head ${String(meta.headRefOid ?? '').slice(0, 7)}`);
	}
	const chain = String(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).scripts.test ?? '');
	const testSources = changedTestSources(diff);
	const { code, report } = gateDecision(meta, rollup, chain, testSources);
	if (code === 0 && meta.isCrossRepository === true) console.log('fork-PR 审查门槛全过，可以进入人工审查。');
	console.log(report);
	process.exit(code);
}

// 被 CLI 直接运行时才跑 main（被测试 import 时不跑 —— main 里的 process.exit 会杀测试进程）
// 判「是不是直接跑本文件」要看真实路径（import.meta.url），不能比 basename——
// 测试文件 test/check-fork-pr-gate.mjs 与本脚本同名，import 本模块时 argv[1] 是测试路径。
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	await main();
}
