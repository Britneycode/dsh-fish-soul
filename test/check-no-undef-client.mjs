// client*.js 是浏览器面板，拼错的名字只会在真宿主里变成 ReferenceError；
// 因此必须走与仓库 no-undef 完全相同的 CLI，而不是另写一套近似规则。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'fish-soul-client-undef-'));
try {
	for (const subdir of ['lib', 'scripts', 'types']) mkdirSync(join(dir, subdir), { recursive: true });
	// 只带一个真实面板，tsc 不必解析整个仓库；缺 React 类型等其它诊断会被原 CLI 照常过滤。
	cpSync(join(root, 'lib/client.js'), join(dir, 'lib/client.js'));
	cpSync(join(root, 'scripts/check-no-undef.mjs'), join(dir, 'scripts/check-no-undef.mjs'));
	cpSync(join(root, 'types/node-ambient.d.ts'), join(dir, 'types/node-ambient.d.ts'));
	const broken = join(dir, 'lib/client.probe.js');
	writeFileSync(broken, `${readFileSync(join(root, 'lib/client.js'), 'utf8')}\nclientUndefProbe414();\n`);

	const r = spawnSync(process.execPath, [join(dir, 'scripts/check-no-undef.mjs')], {
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
	});
	const output = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
	assert.equal(r.error, undefined, r.error?.message);
	assert.equal(r.status, 1, `client.probe.js 的未定义标识符必须被原 CLI 拦下：\n${output}`);
	assert.match(output, /client\.probe\.js.*error TS(2304|2552): Cannot find name 'clientUndefProbe414'/);
	console.log('✓ no-undef 原 CLI 能抓住 client.probe.js 里的未定义标识符（#414）');
} finally {
	rmSync(dir, { recursive: true, force: true });
}
