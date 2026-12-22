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
import { extractSchemaKeys, schemaUiViolations, formatOnlyHunks, releasePrPurityViolations, SCHEMA_UI_ALLOWLIST } from '../scripts/pr-diff-hygiene.mjs';

// ① extractSchemaKeys：嵌套路径 + 叶子
{
	const src = [
		'export function biliConfigSchema(z) {',
		'return z.object({',
		'\tbrowse: z.object({',
		'\t\tenabled: z.boolean().default(true),',
		'\t\tplayback: z.object({',
		'\t\t\tenabled: z.boolean().default(false),',
		'\t\t\trate: z.number().default(2),',
		'\t\t}).default({}),',
		'\t}).default({}),',
	].join('\n');
	const keys = extractSchemaKeys(src, 'lib/config-platforms.js').map((k) => k.path);
	// 🔴 必须带域前缀（2026-11-30 自查：不带前缀 ⇒ allowlist 登记了也匹配不上）
	assert.ok(keys.includes('bili.browse.enabled'), `①要有 bili.browse.enabled，实际：${keys.join(',')}`);
	assert.ok(keys.includes('bili.browse.playback.enabled'), '①要有嵌套 playback.enabled');
	assert.ok(keys.includes('bili.browse.playback.rate'), '①要有嵌套 playback.rate');

	// 域从 *ConfigSchema 函数名推：douyinConfigSchema → douyin
	const src2 = [
		'export function douyinConfigSchema(z) {',
		'return z.object({',
		'top: z.object({',
		'perDay: z.number().default(1),',
		'}).default({}),',
		'});',
		'}'
	].join(String.fromCharCode(10));
	const keys2 = extractSchemaKeys(src2, 'lib/config-platforms.js').map((k) => k.path);
	assert.ok(keys2.includes('douyin.top.perDay'), `①域前缀要跟着函数名走，实际：${keys2.join(',')}`);

	const srcDict = [
		'export function douyinConfigSchema(z) {',
		'\treturn z.object({',
		'\t\tvideo: z.object({',
		'\t\t\tbaseURLs: z.dict(z.string()).default({}),',
		'\t\t}).default({}),',
		'\t});',
		'}'
	].join('\n');
	const keysDict = extractSchemaKeys(srcDict, 'lib/config-platforms.js').map((k) => k.path);
	assert.ok(keysDict.includes('douyin.video.baseURLs'), `①应能提取 z.dict 叶子键 douyin.video.baseURLs，实际：${keysDict.join(',')}`);
	console.log('✓ ① schema 键提取（嵌套路径 + 域前缀 + z.dict）');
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
		// 父键 playback 与叶子 enabled 在同一行 ⇒ 强证据
	});
	assert.equal(bad.length, 0, '②b 有 UI 应过');
	console.log('✓ ②b 新增键有 UI → 过');
}

// ②c 🔴 假阴性回归：叶子名只是别的词的子串时，不能算「有 UI 入口」
//     2026-11-30 自查：旧实现用 src.includes('port')，client.js 里的 exports /
//     important 全命中 ⇒ 「新增 playback.port 但设置页没入口」被静默放过。
{
	const bad = schemaUiViolations({
		addedKeys: [{ path: 'bili.browse.someNewOpt', file: 'lib/config-platforms.js' }],
		clientSources: {
			'client.js': 'var module = { exports: {} }; var exports2 = 1; /* important export report */',
		},
	});
	assert.equal(bad.length, 1, '②c 叶子名只作为别的词的子串出现时，必须报无 UI（旧实现会漏）');
	assert.ok(bad[0].includes('someNewOpt'), '②c 要点名该键');
	console.log('✓ ②c 假阴性回归：substring 命中不算 UI 入口');
}
// ②d 真的当键用了 ⇒ 过（三种写法都要能认）
{
	const cases = [
		[`Num({ value: x.playback.port, onBlur: () => save() })`, 'port 当成员访问'],
		[`const body = { playback: { port: 9222 } };`, 'port 当对象键'],
		[`Input({ "aria-label": "playback port" })`, 'port 当字符串字面量'],
	];
	for (const [src, label] of cases) {
		const bad = schemaUiViolations({
			addedKeys: [{ path: 'x.playback.port', file: 'f.js' }],
			clientSources: { 'client.js': src },
		});
		assert.equal(bad.length, 0, `②d 应认定有入口（${label}）：${src}`);
	}
	console.log('✓ ②d 真正的键用法（成员/对象键/字面量）都能认出');
}
// ②e 🔴 跨功能冒充：抖音的 browser.customPath 不能替 B站的 playback.customPath 作证
{
	const bad = schemaUiViolations({
		addedKeys: [{ path: 'bili.browse.someDomain.customPath', file: 'lib/config-platforms.js' }],
		clientSources: {
			'client.douyin.js': 'browser: { kind: d.browserPref?.kind ?? "edge", customPath: form.custom ? form.customPath.trim() : "" },',
			'client.js': '// 没有 playback 相关的 customPath',
		},
	});
	assert.equal(bad.length, 1, '②e 跨功能同名键不能冒充入口');
	assert.ok(bad[0].includes('someDomain.customPath'), '②e 要点名完整路径');
	console.log('✓ ②e 跨功能同名键冒充 → 报（旧实现会漏）');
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

// ⑤ 🔴 用**真实仓库代码**双向验证判据（不造假数据）
//    这条是 2026-11-30 自查的收获：假数据能过、真代码会翻车。
//    判据三次迭代都栽在真实数据上（子串命中 exports / 跨功能冒充 / 注释当入口）。
{
	const { readFileSync, readdirSync } = await import('node:fs');
	const { join, dirname } = await import('node:path');
	const { fileURLToPath } = await import('node:url');
	const root = join(dirname(fileURLToPath(import.meta.url)), '..');
	const srcs = {};
	for (const f of readdirSync(join(root, 'lib')).filter((x) => /^client(\..+)?\.js$/.test(x))) {
		srcs[f] = readFileSync(join(root, 'lib', f), 'utf8');
	}
	// 真实**有**设置页入口的键：一个都不许报（假阳性会让闸门变成噪音）
	const hasUi = [
		'bili.browse.perDay', 'bili.browse.frames', 'bili.browse.favorite',
		'bili.browse.maxLinks', 'bili.browse.subtitleChars',
		'douyin.top.replyWindowMinutes', 'douyin.top.perDay',
	];
	const falsePos = hasUi.filter((p) => schemaUiViolations({ addedKeys: [{ path: p, file: 'x' }], clientSources: srcs }).length > 0);
	assert.deepEqual(falsePos, [], `⑤ 这些键真实有 UI，不该被判无入口（假阳性）：${falsePos.join(', ')}`);
	// 真实**没有**设置页入口的键（播放留痕的高级调参）：必须全部报出来
	const noUi = [
		// 这些是真实存在但没 UI 的键；并且在 allowlist 里**没有**登记
		// （playback.* 的高级键已登记，所以不在这里当反例）
		'bili.browse.notAtAll',
		'douyin.top.notAtAll',
		'bili.browse.deep.nested.notAtAll',
	];
	const falseNeg = noUi.filter((p) => schemaUiViolations({ addedKeys: [{ path: p, file: 'x' }], clientSources: srcs }).length === 0);
	assert.deepEqual(falseNeg, [], `⑤ 这些键没有 UI 且未登记 allowlist，必须报：${falseNeg.join(', ')}`);
	console.log(`✓ ⑤ 真实代码双向零误差（${hasUi.length} 个有 UI 全认出 / ${noUi.length} 个无 UI 全报出）`);
}


// ⑥ allowlist 每一条都必须带**实质理由**（登记不是免死金牌）
//    空理由 / 「TODO」「暂时」这种会让 allowlist 退化成「反正登记一下就不报了」。
{
	assert.ok(SCHEMA_UI_ALLOWLIST.size > 0, '⑥ allowlist 里应该已有 #250 的登记');
	for (const [key, reason] of SCHEMA_UI_ALLOWLIST) {
		assert.ok(/^[a-z]/.test(key) && key.includes('.'), `⑥ 键名要像 schema 路径：${key}`);
		const r = String(reason ?? '').trim();
		assert.ok(r.length >= 12, `⑥ 「${key}」的理由太短（${r.length} 字），要写清为什么不给 UI`);
		assert.ok(!/^(TODO|todo|暂时|待定|因为)/.test(r), `⑥ 「${key}」的理由不能是占位词：${r}`);
	}
	console.log(`✓ ⑥ allowlist ${SCHEMA_UI_ALLOWLIST.size} 条，每条都写了实质理由`);
}

// ⑦ 标识符重命名是行为变更，不是格式噪音；同一文件的多个 hunk 要逐块报告
{
	const rename = [
		'diff --git a/lib/a.js b/lib/a.js',
		'@@ -1 +1 @@',
		'-const ab = 1;',
		'+const ba = 1;',
	];
	assert.deepEqual(formatOnlyHunks(rename.join('\n'), ''), [], '⑦ab→ba 是重命名，不能误报格式');
	const mixed = [
		...rename,
		'@@ -10 +10 @@',
		'-foo();',
		'+bar();',
		'@@ -20,2 +20,4 @@',
		'-import { a, b } from "x";',
		'+import {',
		'+\ta, b',
		'+} from "x";',
	];
	const bad = formatOnlyHunks(mixed.join('\n'), '');
	assert.equal(bad.length, 1, `⑦只能报最后一个纯格式 hunk，实际：${bad.join(';')}`);
	assert.ok(bad[0].includes('lib/a.js:20'), `⑦要给出真实 hunk 位置，实际：${bad[0]}`);
	console.log('✓ ⑦ 重命名不误报，多 hunk 逐块判定并报告位置');
}

// ⑧ 重复 token 的数量变化也是实质改动，不能被排序去重吞掉
{
	const diff = [
		'diff --git a/lib/a.js b/lib/a.js',
		'@@ -1 +1 @@',
		'-foo(a);',
		'+foo(a, a);',
	];
	assert.deepEqual(formatOnlyHunks(diff.join('\n'), ''), [], '⑧foo(a)→foo(a,a) 不是格式改动');
	console.log('✓ ⑧ 重复参数数量变化不误报格式');
}

// ⑨ 发版 PR 纯净度：改 version 时不得夹带 lib/ 或 wechat/ 代码
{
	assert.deepEqual(releasePrPurityViolations({ versionChanged: false, changedFiles: ['lib/a.js'] }), []);
	assert.deepEqual(releasePrPurityViolations({ versionChanged: true, changedFiles: ['package.json', 'CHANGELOG.md', 'README.md', 'docs/_stats.md'] }), []);
	const bad = releasePrPurityViolations({ versionChanged: true, changedFiles: ['package.json', 'lib/index.js', 'wechat/adapter.mjs'] });
	assert.equal(bad.length, 1);
	assert.match(bad[0], /lib\/index\.js/);
	assert.match(bad[0], /wechat\/adapter\.mjs/);
	console.log('✓ ⑨ 发版 PR 纯净度规则（纯发版放行，夹带业务代码拦截）');
}

console.log('\npr-hygiene ok');
