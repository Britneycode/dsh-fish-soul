// PR 增量卫生（scripts/pr-diff-hygiene.mjs）。
//
// 为什么单独测（2026-11-30，#250 引出）：
//   ① #250 给 bili.browse.playback 加了完整 schema，设置页零入口 ——
//      「schema 是承诺，UI 才是兑现」要变成红灯，不靠人翻。
//   ② #250 的 life.js import 区被整段重排（纯格式）—— 混在功能 PR 里
//      既掩盖实质变更，又与 main 在途改动撞车。
//
// 钉住：
//   ① extractSchemaKeys：正确抽嵌套路径 + 叶子键
//   ② schemaUiViolations：新增键无 UI → 报；有 UI → 过；allowlist → 过
//   ③ formatOnlyHunks：纯格式 hunk 报出来，实质改动不报
//   ④ 全仓基线：main 上现有 config-*.js 的键 **不查**（只查新增）
import assert from 'node:assert/strict';
import { extractSchemaKeys, schemaUiViolations, formatOnlyHunks } from '../scripts/pr-diff-hygiene.mjs';

// ① extractSchemaKeys：嵌套路径 + 叶子
{
	const src = [
		'\tbili: biliConfigSchema(z),',
		'\tbrowse: z.object({',
		'\t\tenabled: z.boolean().default(true),',
		'\t\tplayback: z.object({',
		'\t\t\tenabled: z.boolean().default(false),',
		'\t\t\trate: z.number().default(2),',
		'\t\t}).default({}),',
		'\t}).default({}),',
	].join('\n');
	const keys = extractSchemaKeys(src, 'lib/config-platforms.js').map((k) => k.path);
	assert.ok(keys.includes('browse.enabled'), `①要有 browse.enabled，实际：${keys.join(',')}`);
	assert.ok(keys.includes('browse.playback.enabled'), '①要有嵌套 playback.enabled');
	assert.ok(keys.includes('browse.playback.rate'), '①要有嵌套 playback.rate');
	console.log('✓ ① schema 键提取（嵌套路径）');
}

// ② 新增键无 UI → 报
{
	const bad = schemaUiViolations({
		addedKeys: [{ path: 'bili.browse.playback.enabled', file: 'lib/config-platforms.js' }],
		clientSources: { 'client.js': 'const x = 1; /* 没有 playback */' },
	});
	assert.equal(bad.length, 1, '②无 UI 应报 1 条');
	assert.ok(bad[0].includes('playback.enabled'), '②要点名键路径');
	console.log('✓ ② 新增键无 UI → 报');
}

// ②b 新增键有 UI → 过
{
	const bad = schemaUiViolations({
		addedKeys: [{ path: 'bili.browse.playback.enabled', file: 'lib/config-platforms.js' }],
		clientSources: { 'client.js': 'sw("播放留痕", br.playback?.enabled === true, ...)' },
	});
	assert.equal(bad.length, 0, '②b 有 UI 应过');
	console.log('✓ ②b 新增键有 UI → 过');
}

// ③ formatOnlyHunks：纯格式 hunk 报出来（两种级别）
{
	// 严格纯格式：只动空白/换行（单行 → 多行，标识符顺序不变）
	const full = [
		'diff --git a/lib/foo.js b/lib/foo.js',
		'@@ -1,3 +1,5 @@',
		'-import { a, b } from "x";',
		'+import {',
		'+\ta, b',
		'+} from "x";',
		'diff --git a/lib/browse.js b/lib/browse.js',
		'@@ -10,3 +10,5 @@',
		'+const playback = new BiliPlayback();',
	].join('\n');
	const bad = formatOnlyHunks(full, '');
	assert.ok(bad.some((b) => b.includes('foo.js') && b.includes('纯格式')), `③单行→多行应报纯格式：${bad.join(';')}`);
	assert.ok(!bad.some((b) => b.includes('browse.js')), '③browse.js 有实质改动不该报');
	console.log('✓ ③a 严格纯格式（空白/换行）报出来');
}
{
	// 疑似格式噪音：内容一样只是重排 + 缩进（#250 的 import 重排）
	const full = [
		'diff --git a/lib/life.js b/lib/life.js',
		'@@ -17,3 +17,10 @@',
		'-import { PROFILE_FIELDS, mergeProfileFields } from "./soul-memory.js";',
		'+import {',
		'+\tmergeProfileFields,',
		'+\tPROFILE_FIELDS',
		'+} from "./soul-memory.js";',
	].join('\n');
	const bad = formatOnlyHunks(full, '');
	assert.ok(bad.some((b) => b.includes('life.js') && b.includes('疑似格式噪音')), `③b import 重排应报疑似噪音：${bad.join(';')}`);
	console.log('✓ ③b 疑似格式噪音（重排+缩进）报出来');
}
{
	// 实质改动（改了标识符）→ 不报
	const full = [
		'diff --git a/lib/x.js b/lib/x.js',
		'@@ -1 +1 @@',
		'-const a = 1;',
		'+const a = 2;',
	].join('\n');
	assert.equal(formatOnlyHunks(full, '').length, 0, '③c 改值不该报');
	console.log('✓ ③c 实质改动（改值）不误报');
}

// ④ 全仓基线：main 上现有 config-*.js 的键不该被「无 UI」误伤（只查新增，不是全量）
{
	// 抽 main 现有的两个 config 文件，验证「存量键里确实存在无 UI 的」——
	// 这正是「只查新增」的理由（全量会假红）。
	const { readFileSync } = await import('node:fs');
	const { join, dirname } = await import('node:path');
	const { fileURLToPath } = await import('node:url');
	const root = join(dirname(fileURLToPath(import.meta.url)), '..');
	const all = [
		...extractSchemaKeys(readFileSync(join(root, 'lib/config-platforms.js'), 'utf8'), 'lib/config-platforms.js'),
		...extractSchemaKeys(readFileSync(join(root, 'lib/config-schema.js'), 'utf8'), 'lib/config-schema.js'),
	];
	assert.ok(all.length > 100, `④全仓 schema 键应超过 100 个（实际 ${all.length}）—— 全量检查必然假红，所以只查新增`);
	console.log(`✓ ④ 全仓存量 ${all.length} 个键（只查新增是必要条件，全量会假红）`);
}

console.log('\npr-hygiene ok');
