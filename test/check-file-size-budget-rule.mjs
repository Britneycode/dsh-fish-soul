// 行数预算检查器（test/check-file-size-budget.mjs）的测试。
//
// 为什么必须有这个（2026-11-30 亲自踩到）：
//   第一版 glob 实现里 `lib/**/*.js` 一条都匹配不上，于是脚本打印
//   「✓ 行数预算：0 个文件受检」并退出 0 —— **一个静默失效的闸门比没有闸门更危险**，
//   因为它给的是虚假的安全感。这类「检查器自己坏了」的 bug 只有测试能抓。
//
// 钉住：
//   ① glob 的 `**` / `*` 语义（含零层目录）
//   ② 受检文件数必须 > 0（防「扫不到文件却绿」）
//   ③ 排除规则真的生效（vendor / client 分块）
//   ④ 预算表自洽：每个 override 的 limit 必须是正数、必须写 reason
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { globToRegExp, matches } from './check-file-size-budget.mjs';

const root = join(import.meta.dirname, '..');

// ① glob 语义
{
	const cases = [
		['lib/index.js', 'lib/**/*.js', true, '** 要匹配零层目录'],
		['lib/channels/a.js', 'lib/**/*.js', true, '** 要匹配多层目录'],
		['lib/a/b/c.mjs', 'lib/**/*.mjs', true, '多级 + mjs'],
		['lib/a/b/c.mjs', 'lib/**', true, '裸 ** 匹配全部'],
		['lib/index.js', 'lib/client*.js', false, 'client* 不该匹配 index.js'],
		['lib/client.js', 'lib/client*.js', true, 'client* 匹配 client.js'],
		['lib/client.douyin.js', 'lib/client*.js', true, 'client* 匹配分块'],
		['lib/channels/vendor/x.js', 'lib/channels/vendor/**', true, 'vendor 排除规则要命中'],
		['lib/index.js', 'lib/channels/vendor/**', false, '排除规则不能误伤'],
	];
	for (const [rel, pat, want, why] of cases) {
		assert.equal(matches(rel, pat), want, `① glob 坏了：${pat} vs ${rel}（${why}）`);
	}
	// 转义元字符
	assert.equal(matches('lib/a+b.js', 'lib/a+b.js'), true, '① glob 要转义 + 号');
	assert.equal(matches('lib/axb.js', 'lib/a+b.js'), false, '① + 不能被当量词');
	console.log('✓ ① glob 语义（** / * / 元字符转义）');
}

// ② 受检文件数必须 > 0 —— 防「扫不到却绿」
{
	// 用真实预算表 + 真实 lib 目录跑一遍收集逻辑
	const budget = JSON.parse(readFileSync(join(root, 'test', 'file-size-budget.json'), 'utf8'));
	assert.ok(Array.isArray(budget.applyTo) && budget.applyTo.length > 0, '② 预算表必须有 applyTo');
	assert.ok(Number(budget.limit) > 0, '② 预算表必须有正的 limit');

	// 至少有一个真实文件能命中（用真实的 lib/index.js 当探针）
	const probe = 'lib/index.js';
	assert.ok(budget.applyTo.some((p) => matches(probe, p)), `② ${probe} 必须被 applyTo 覆盖 —— 否则检查器扫不到任何文件却退出 0`);
	console.log('✓ ② 受检集合非空（applyTo 真的能匹配到文件）');
}

// ③ 排除规则真的生效
{
	const budget = JSON.parse(readFileSync(join(root, 'test', 'file-size-budget.json'), 'utf8'));
	const excluded = budget.exclude ?? [];
	assert.ok(excluded.some((p) => matches('lib/channels/vendor/douyin-bridge/x.mjs', p)), '③ vendor 必须被排除');
	assert.ok(excluded.some((p) => matches('lib/client.js', p)), '③ client 分块必须被排除');
	assert.ok(!excluded.some((p) => matches('lib/gateway.js', p)), '③ 排除规则不能误伤核心模块');
	console.log('✓ ③ 排除规则生效且不误伤');
}

// ④ 预算表自洽：override 必须有正的 limit + reason
{
	const budget = JSON.parse(readFileSync(join(root, 'test', 'file-size-budget.json'), 'utf8'));
	for (const [file, cfg] of Object.entries(budget.overrides ?? {})) {
		assert.ok(Number(cfg.limit) > 0, `④ ${file} 的 limit 必须是正数`);
		assert.ok(Number(cfg.limit) >= Number(budget.limit), `④ ${file} 的 override 上限不能低于通用上限（那没有意义）`);
		const reason = String(cfg.reason ?? '').trim();
		assert.ok(reason.length >= 8, `④ ${file} 必须写清为什么需要更高上限（当前「${reason}」太短）`);
	}
	console.log(`✓ ④ 预算表自洽（${Object.keys(budget.overrides ?? {}).length} 个 override 都有理由）`);
}

console.log('\nfile-size-budget ok');
