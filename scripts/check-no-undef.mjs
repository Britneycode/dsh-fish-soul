#!/usr/bin/env node
/**
 * check-no-undef.mjs —— 轻量级未定义标识符静态检查（零 npm 依赖入口）。
 *
 * 通过 `tsc --checkJs --noEmit` 对 `lib/`、`scripts/`（排除浏览器端 `client*.js`）
 * 只筛选 `TS2304`（Cannot find name）与 `TS2552`（Cannot find name ... Did you mean），
 * 跳过全量严格类型报错，在不引入 ESLint / node_modules 的前提下拦截拼写错误与未导入标识符。
 *
 * 用法：
 *   node scripts/check-no-undef.mjs
 *   npm run check:undef
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = join(import.meta.dirname, '..');

/**
 * 从 tsc 输出文本里筛选出未定义标识符报错行（TS2304 / TS2552）。
 *
 * @param {string} output tsc 的 stdout + stderr 合并输出
 * @returns {string[]} 命中的诊断行
 */
export function parseUndefDiagnostics(output) {
	return String(output ?? '')
		.split(/\r?\n/)
		.map((l) => l.trimEnd())
		.filter((l) => /error TS(2304|2552):/.test(l));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const rootPosix = root.replace(/\\/g, '/');
	const dir = mkdtempSync(join(tmpdir(), 'fish-soul-undef-'));
	let r;
	try {
		const cfg = {
			compilerOptions: {
				noEmit: true,
				allowJs: true,
				checkJs: true,
				target: 'ES2022',
				module: 'NodeNext',
				moduleResolution: 'NodeNext',
				lib: ['ES2023', 'DOM'],
				skipLibCheck: true,
				strict: false
			},
			include: [
				`${rootPosix}/types/node-ambient.d.ts`,
				`${rootPosix}/lib/**/*.js`,
				`${rootPosix}/lib/**/*.mjs`,
				`${rootPosix}/scripts/**/*.mjs`
			],
			exclude: [
				`${rootPosix}/lib/client.js`,
				`${rootPosix}/lib/client.*.js`
			]
		};
		const cfgPath = join(dir, 'tsconfig.json');
		writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
		const cmd = process.platform === 'win32' ? 'cmd' : 'npx';
		const args = process.platform === 'win32'
			? ['/c', 'npx', '--yes', '-p', 'typescript', 'tsc', '-p', cfgPath]
			: ['--yes', '-p', 'typescript', 'tsc', '-p', cfgPath];
		r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	const combined = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
	if (r.error || (r.status !== 0 && !/error TS\d+:/.test(combined))) {
		console.error('✗ no-undef 检查执行失败（无法运行 tsc）：');
		if (r.error) console.error(String(r.error.message || r.error));
		if (combined.trim() !== '') console.error(combined.trim());
		process.exit(2);
	}

	const undef = parseUndefDiagnostics(combined);
	if (undef.length > 0) {
		console.error(`✗ 发现 ${undef.length} 处未定义标识符（TS2304/TS2552）：`);
		for (const line of undef) console.error(`  ${line}`);
		process.exit(1);
	}

	console.log('✓ no-undef 静态检查通过（0 个 TS2304/TS2552 未定义标识符）');
	process.exit(0);
}
