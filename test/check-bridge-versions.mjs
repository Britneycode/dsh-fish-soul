/**
 * 静态检查：注入页面的桥源码变了，版本号必须 +1，基线必须同步。
 *
 * 为什么要有这个测试（docs/risks.md、docs/architecture.md 都记着，踩过至少两次）：
 *   页面里跑着的旧桥不会因为源码变了就自动更新 —— `window.__dyIM.version === VERSION`
 *   / `window.__fishComment.version === VERSION` 只比版本号，号不变就认为「已装好」
 *   直接 return。于是改了源码却忘了 +1 时，线上**完全静默**地跑旧代码：
 *   请求 URL 都正常，只有抓包才看得出是旧的。
 *
 * 判据：
 *   对每处「注入页面的源码常量」算 SHA-256（换行统一成 LF，跨平台不误报），
 *   与 test/bridge-versions.json 里记录的 { sha256, version } 比对：
 *     · 哈希没变            ⇒ 绿
 *     · 哈希变了、版本没变  ⇒ 红（改了源码必须 +1）
 *     · 哈希变了、版本变了  ⇒ 红（版本改了，但基线没同步 —— 跑 --write）
 *   基线本身只由 `--write` 写，检查永远不写盘。
 *
 * 反向探针：lib/ 里凡是把 `*_SOURCE` 常量交给 preload 的地方，都必须在下面的
 *   TARGETS 里 —— 防止将来新增桥没进闸（新人不知道还有这回事）。
 *
 * 用法：
 *   node test/check-bridge-versions.mjs          # 检查（CI）
 *   node test/check-bridge-versions.mjs --write  # 改了源码并 +1 后重建基线
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HOOK_SOURCE } from '../lib/channels/vendor/douyin-bridge/douyin-api.mjs';
import { COMMENT_BRIDGE_SOURCE, COMMENT_BRIDGE_VERSION } from '../lib/channels/vendor/douyin-bridge/douyin-comment.js';

const root = join(import.meta.dirname, '..');
const BASELINE_FILE = join(import.meta.dirname, 'bridge-versions.json');
const WRITE = process.argv.includes('--write');

/** 页面里 `const VERSION = N;` 的取值（两边注入源码都这么写）。 */
function versionInSource(source) {
	const m = source.match(/const VERSION = (\d+);/);
	return m ? Number(m[1]) : null;
}

const TARGETS = [
	{
		name: 'HOOK_SOURCE',
		file: 'lib/channels/vendor/douyin-bridge/douyin-api.mjs',
		what: 'fetch/XHR hook（window.__dyIM）',
		source: HOOK_SOURCE,
		version: versionInSource(HOOK_SOURCE),
		bumpHint: 'douyin-api.mjs 里 HOOK_SOURCE 的 `const VERSION = N;`',
	},
	{
		name: 'COMMENT_BRIDGE_SOURCE',
		file: 'lib/channels/vendor/douyin-bridge/douyin-comment.js',
		what: '页面评论桥（window.__fishComment）',
		source: COMMENT_BRIDGE_SOURCE,
		version: COMMENT_BRIDGE_VERSION,
		bumpHint: 'douyin-comment.js 的 `COMMENT_BRIDGE_VERSION`',
	},
];

// 页面侧和 Node 侧必须是同一个号，否则「已装好」判断用的是一个号、写进源码的是另一个。
for (const t of TARGETS) {
	assert.equal(typeof t.version, 'number', `${t.name} 取不到版本号（页内 \`const VERSION = N;\` 缺失或格式变了）`);
	assert.equal(versionInSource(t.source), t.version, `${t.name} 的页内 VERSION 与 Node 侧版本号不一致`);
}

const sha256 = (s) => createHash('sha256').update(s.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
const current = Object.fromEntries(
	TARGETS.map((t) => [t.name, { sha256: sha256(t.source), version: t.version }])
);

// ── 反向探针：lib/ 里交给 preload 的 *_SOURCE 常量必须都在 TARGETS 里 ──
function walk(dir, acc = []) {
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		if (e.isDirectory()) walk(p, acc);
		else if (/\.(js|mjs)$/.test(e.name)) acc.push(p);
	}
	return acc;
}
const PRELOAD_PATTERNS = [
	/preloadScripts:\s*\[([^\]]*)\]/g,
	/addPreloadScript\(\s*([A-Za-z_$][\w$]*)\s*\)/g,
	/addScriptToEvaluateOnNewDocument'[\s\S]{0,80}?source:\s*([A-Za-z_$][\w$]*)/g,
];
const monitored = new Set(TARGETS.map((t) => t.name));
const unmonitored = [];
for (const file of walk(join(root, 'lib'))) {
	const src = readFileSync(file, 'utf8');
	for (const re of PRELOAD_PATTERNS) {
		for (const m of src.matchAll(re)) {
			for (const id of m[1].split(',').map((x) => x.trim())) {
				if (!/^[A-Z][A-Z0-9_]*_SOURCE$/.test(id) || monitored.has(id)) continue;
				unmonitored.push(`${relative(root, file).replace(/\\/g, '/')} 注入 ${id}`);
			}
		}
	}
}
assert.deepEqual(
	[...new Set(unmonitored)], [],
	`有注入页面的源码常量没进哈希闸（改它不会红，忘了 +1 就静默跑旧代码）：\n${[...new Set(unmonitored)].join('\n')}\n请把它加进 test/check-bridge-versions.mjs 的 TARGETS`
);

if (WRITE) {
	writeFileSync(BASELINE_FILE, `${JSON.stringify(current, null, '\t')}\n`);
	console.log(`✓ 已写入基线 test/bridge-versions.json：${TARGETS.map((t) => `${t.name} v${t.version}`).join('、')}`);
	process.exit(0);
}

if (!existsSync(BASELINE_FILE)) {
	console.error('✗ 基线文件 test/bridge-versions.json 不存在。先跑：node test/check-bridge-versions.mjs --write');
	process.exit(1);
}
const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'));

const problems = [];
for (const t of TARGETS) {
	const base = baseline[t.name];
	const cur = current[t.name];
	if (!base) {
		problems.push(`${t.name}：基线里没有这条记录 —— 跑 node test/check-bridge-versions.mjs --write 重建`);
		continue;
	}
	const sameSource = base.sha256 === cur.sha256;
	const sameVersion = base.version === cur.version;
	if (sameSource && sameVersion) continue;
	if (!sameSource && sameVersion) {
		problems.push(
			`${t.name}（${t.what}，${t.file}）的源码改了，但版本号没变（仍是 v${cur.version}）。\n` +
			`  页面里的桥按版本号判断「已装好」，号不变就不会重装 ⇒ 线上一直静默跑旧代码。\n` +
			`  把 ${t.bumpHint} +1，再跑 node test/check-bridge-versions.mjs --write 更新基线。`
		);
	} else {
		problems.push(
			`${t.name}（${t.what}，${t.file}）与基线不一致（基线 v${base.version} → 现在 v${cur.version}）。\n` +
			`  版本已改，但基线还是旧的 —— 跑 node test/check-bridge-versions.mjs --write 更新基线。`
		);
	}
}
if (problems.length > 0) {
	console.error(`✗ 注入源码哈希闸未通过：\n\n${problems.join('\n\n')}`);
	process.exit(1);
}

console.log(`✓ 注入源码哈希闸：${TARGETS.map((t) => `${t.name} v${t.version}`).join('、')} 与基线一致`);