#!/usr/bin/env node
/**
 * 快速静态与结构闸门聚合入口（`npm run check:fast`，本地与 CI 共用同一清单）。
 *
 * 为什么要有（2026-12-30）：
 *   此前 18+ 条零浏览器静态/结构闸分散在 406 项 `npm test` 链与 CI `test.yml` 多处，
 *   CI 快速闸漏跑 import-cycles / file-size-budget / silent-catch / unhandled-void / dep-methods /
 *   tsconfig-ts-check / bridge-versions / channel-enum 等 10+ 项，要等 2.5 分钟并行批才暴雷；
 *   本地也缺少一条 10 秒内可跑完所有静态防线的跨平台命令。
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = join(import.meta.dirname, '..');

/** 零浏览器、秒级完成的静态与契约闸门（本地 `npm run check:fast` 与 CI 快速闸唯一清单）。 */
export const FAST_GATES = [
	'scripts/check-syntax.mjs',
	'test/client-lint.mjs',
	'test/client-syntax.mjs',
	'test/check-test-chain.mjs',
	'test/check-route-guard.mjs',
	'test/check-client-imports.mjs',
	'test/check-schemastery-contract.mjs',
	'test/check-import-cycles.mjs',
	'test/check-file-size-budget.mjs',
	'test/check-silent-catch.mjs',
	'test/check-unhandled-void.mjs',
	'test/check-dep-methods.mjs',
	'test/check-tsconfig-ts-check.mjs',
	'test/check-bridge-versions.mjs',
	'test/check-chromium-suites.mjs',
	'test/check-channel-enum.mjs',
	'test/check-path-prefix.mjs',
	'test/check-no-stash-scripts.mjs',
	'test/check-package-json-format.mjs',
	'test/check-ci-workflow-invariants.mjs'
];

async function runGate(rel) {
	const t0 = Date.now();
	try {
		const { stdout } = await execFileAsync(process.execPath, [join(ROOT, rel)], { cwd: ROOT, maxBuffer: 8 * 1024 * 1024 });
		return { file: rel, ok: true, ms: Date.now() - t0, output: stdout.trim() };
	} catch (error) {
		const out = [error?.stdout, error?.stderr, error?.message].filter(Boolean).join('\n').trim();
		return { file: rel, ok: false, ms: Date.now() - t0, output: out };
	}
}

async function main() {
	const t0 = Date.now();
	const results = new Array(FAST_GATES.length);
	let cursor = 0;
	const workers = Array.from({ length: Math.min(4, FAST_GATES.length) }, async () => {
		while (cursor < FAST_GATES.length) {
			const idx = cursor++;
			results[idx] = await runGate(FAST_GATES[idx]);
		}
	});
	await Promise.all(workers);

	const failed = results.filter((r) => !r.ok);
	for (const r of results) {
		const sec = (r.ms / 1000).toFixed(1);
		if (r.ok) {
			console.log(`✓ ${r.file} (${sec}s)`);
		} else {
			console.error(`✗ ${r.file} (${sec}s)\n${r.output}\n`);
		}
	}
	const totalSec = ((Date.now() - t0) / 1000).toFixed(1);
	if (failed.length > 0) {
		console.error(`✗ 快速静态闸门失败 ${failed.length}/${FAST_GATES.length}（耗时 ${totalSec}s）：${failed.map((f) => f.file).join(', ')}`);
		process.exit(1);
	}
	console.log(`✓ 全部 ${FAST_GATES.length} 项快速静态闸门通过（${totalSec}s）`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	await main();
}
