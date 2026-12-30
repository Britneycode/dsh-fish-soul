/**
 * 静态检查：禁止在业务模块散落手写多平台群聊枚举或通道推导，统一复用 lib/gateway-util.js 单一判据（PR #478 教训）。
 *
 * 为什么要有这个检查（2026-12-30）：
 *   新增外置平台（ext-group）后，手写 `session.channel === 'qq-group'` 或 `startsWith('group:') || startsWith('douyin-group:')`
 *   会静默漏掉新平台。盘点实测 lib/behavior.js:1345 的 `const inGroup = session.channel === 'qq-group'`
 *   导致 douyin-group / ext-group 误判为私聊、可能泄漏日记话题；lib/life.js 与 lib/gateway.js 同样存在手写版本。
 *
 * 判据（仅拦高信噪比反模式，不误伤合法的单平台业务分支，如 QQ 专属群设定/定时任务）：
 *   A. 多群前缀/枚举手写拼接：同一语句同时手写 `group:`/`qq-group` 与 `douyin-group`；
 *   B. 泛用布尔变量 `isGroup` / `inGroup` 直接用裸字符串前缀或子集枚举赋值，未走 `isGroupChannelId` / `isGroupSessionChannel`；
 *   C. 手写三元推导内部通道名（`startsWith('douyin:') ? 'douyin-private' : ...`），未走 `sessionChannelOf`。
 *
 * 豁免：`lib/gateway-util.js`（单一定义源）与 `lib/channels/vendor/**`；SQL 字符串字面量自动忽略。
 *
 * 用法：
 *   node test/check-channel-enum.mjs          # 硬闸校验
 *   node test/check-channel-enum.mjs --list   # dry-run 只列命中，永远 exit 0
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripCommentsSinglePass } from './_js-scan.mjs';

const MULTI_QQ_RE = /['"]qq-group['"]|\.startsWith\(\s*['"]group:['"]\s*\)/;
const MULTI_DY_RE = /['"]douyin-group['"]|\.startsWith\(\s*['"]douyin-group:['"]\s*\)/;
const GENERIC_GROUP_VAR_RE = /\b(?:const|let|var)\s+(?:isGroup|inGroup)\s*=/;
const GROUP_HELPER_RE = /\bisGroup(?:ChannelId|SessionChannel)\s*\(/;
const RAW_GROUP_EXPR_RE = /(?:['"](?:qq-group|douyin-group|ext-group)['"]|\.startsWith\(\s*['"](?:group|douyin-group):['"]\s*\))/;
const MANUAL_SESSION_CH_RE = /\.startsWith\(\s*['"](?:douyin|group|bili|private):['"]\s*\)\s*\?\s*['"](?:qq|douyin|bili)-(?:private|group)['"]/;
const SQL_TEMPLATE_RE = /\b(?:SELECT|WHERE|NOT\s+IN|AND\s+channel)\b/i;

/**
 * 扫描单个源码文件中的散落群聊/通道枚举反模式。
 * @param {string} src
 * @param {string} [rel]
 * @returns {Array<{ line: number, rule: string, snippet: string }>}
 */
export function findScatteredChannelEnums(src, rel = '') {
	if (rel === 'lib/gateway-util.js') return [];
	const rawLines = String(src ?? '').split('\n');
	const codeLines = stripCommentsSinglePass(String(src ?? '')).split('\n');
	const out = [];
	for (let i = 0; i < codeLines.length; i += 1) {
		const code = codeLines[i].trim();
		if (code === '') continue;
		// 跳过 SQL 模板片段（如 `channel NOT IN ('qq-group', 'douyin-group', 'ext-group')`）
		if (SQL_TEMPLATE_RE.test(code)) continue;
		const snippet = (rawLines[i] ?? '').trim().slice(0, 110);
		if (MULTI_QQ_RE.test(code) && MULTI_DY_RE.test(code)) {
			out.push({ line: i + 1, rule: 'multi-group-enum', snippet });
			continue;
		}
		if (GENERIC_GROUP_VAR_RE.test(code) && !GROUP_HELPER_RE.test(code) && RAW_GROUP_EXPR_RE.test(code)) {
			out.push({ line: i + 1, rule: 'generic-isGroup-raw', snippet });
			continue;
		}
		if (MANUAL_SESSION_CH_RE.test(code)) {
			out.push({ line: i + 1, rule: 'manual-sessionChannel', snippet });
		}
	}
	return out;
}

function collectLibFiles(root) {
	const out = [];
	const walk = (d) => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const full = join(d, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
				walk(full);
				continue;
			}
			if (/\.(?:js|mjs)$/.test(entry.name)) out.push(relative(root, full).split('\\').join('/'));
		}
	};
	walk(join(root, 'lib'));
	return out.sort();
}

function selfCheck() {
	assert.equal(findScatteredChannelEnums("const inGroup = session.channel === 'qq-group';", 'lib/x.js').length, 1, '泛用 inGroup 手写单平台枚举必须命中');
	assert.equal(findScatteredChannelEnums("const isGroup = row.channel_id.startsWith('group:');", 'lib/x.js').length, 1, '泛用 isGroup 手写前缀必须命中');
	assert.equal(findScatteredChannelEnums("if (c.startsWith('group:') || c.startsWith('douyin-group:')) return;", 'lib/x.js').length, 1, '手写双群前缀拼接必须命中');
	assert.equal(findScatteredChannelEnums("const ch = target.startsWith('douyin:') ? 'douyin-private' : 'qq-private';", 'lib/x.js').length, 1, '手写三元推导通道名必须命中');
	assert.equal(findScatteredChannelEnums("const inQqGroup = session.channel === 'qq-group';", 'lib/x.js').length, 0, '明确按单平台命名的 inQqGroup 合法');
	assert.equal(findScatteredChannelEnums("const isGroup = isGroupChannelId(row.channel_id);", 'lib/x.js').length, 0, '复用 isGroupChannelId 合法');
	assert.equal(findScatteredChannelEnums("const isGroup = isGroupSessionChannel(session.channel);", 'lib/x.js').length, 0, '复用 isGroupSessionChannel 合法');
	assert.equal(findScatteredChannelEnums("const SQL = `channel NOT IN ('qq-group', 'douyin-group', 'ext-group')`;", 'lib/x.js').length, 0, 'SQL 模板字面量不误报');
	assert.equal(findScatteredChannelEnums("const inGroup = session.channel === 'qq-group';", 'lib/gateway-util.js').length, 0, '单一定义源 gateway-util.js 豁免');
}

function main() {
	selfCheck();
	const root = join(import.meta.dirname, '..');
	const listOnly = process.argv.includes('--list');
	const files = collectLibFiles(root);
	assert.ok(files.length > 0, '受检文件数为 0 —— 检查器失效');
	const violations = [];
	for (const rel of files) {
		for (const hit of findScatteredChannelEnums(readFileSync(join(root, rel), 'utf8'), rel)) {
			violations.push({ file: rel, ...hit });
		}
	}
	if (listOnly) {
		console.log(`dry-run（扫描 ${files.length} 个 lib 文件）：命中 ${violations.length} 处`);
		for (const v of violations) console.log(`  [${v.rule}] ${v.file}:${v.line}  ${v.snippet}`);
		process.exit(0);
	}
	assert.deepEqual(
		violations.map((v) => `${v.file}:${v.line} [${v.rule}]`),
		[],
		'发现散落手写的群聊/通道枚举（新增平台如 ext-group 时必然漏掉，PR #478 教训）：\n'
		+ violations.map((v) => `  ${v.file}:${v.line} [${v.rule}]  ${v.snippet}`).join('\n')
		+ '\n怎么改：统一复用 lib/gateway-util.js 的 isGroupChannelId / isGroupSessionChannel / sessionChannelOf；'
		+ '若确属单平台专属逻辑，请使用明确单平台命名（如 inQqGroup）。'
	);
	console.log(`✓ 通道/群聊枚举统一闸：${files.length} 个 lib 文件，0 处散落手写枚举`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main();
}
