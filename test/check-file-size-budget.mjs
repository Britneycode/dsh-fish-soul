/**
 * 文件行数预算 —— 「一个文件不要长到没人能一眼看懂」的机械版本。
 *
 * 为什么要有这条（2026-11-30 盘点发现）：
 *   行数上限原来只写在 `test/llm-budget-and-social-backoff.mjs` 里，硬编码三个文件名：
 *   `['lib/channels/douyin.js', 'lib/gateway.js', 'lib/index.js']`。
 *   结果：`lib/douyin-social.js` **1760 行** 早就超了 1500，但因为「守卫没提它的名字」
 *   而完全没被发现。⇒ **约束写死在测试里，只保护它恰好提到的那几个文件。**
 *
 * 判据：
 *   · 预算是一张表（`test/file-size-budget.json`），不在代码里硬编码文件名；
 *   · `applyTo` 里的所有文件默认受 `limit` 约束 —— **新文件自动纳入，不用改代码**；
 *   · 确实需要更高上限、或正在拆分中的存量文件，在 `overrides` 里登记（必须写 reason）；
 *   · `debt` 字段标记「已知超标、待拆」，这类文件**不允许继续增长**（上限卡在当前行数）。
 *
 * 🔴 这个文件分成「纯函数 + CLI」两半：导出 `globToRegExp` / `matches` /
 *   `checkBudget` 供测试直接 import，**只有被 `node` 直接跑时才执行检查**
 *   （否则 import 一次就 assert 一次，测试没法用）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 极简 glob。支持 `**`（任意层级）与 `*`（单层、不含 /）。
 *
 * ⚠️ 第一版只处理「pattern 以 `/**` 结尾」的情况，于是 `lib/**\/*.js` 一条都不匹配
 *    ⇒ 打印「0 个文件受检」却退出码 0 —— **一个静默失效的闸门**。
 *    `test/check-file-size-budget.mjs` 里有「受检集合非空」的断言钉住这一点。
 */
export function globToRegExp(pattern) {
	const META = /[.+^${}()|[\]\\]/g;
	let out = '';
	let i = 0;
	while (i < pattern.length) {
		const ch = pattern[i];
		if (ch === '*') {
			if (pattern[i + 1] === '*') {
				// `**` 后面紧跟 `/` ⇒ 「零层或多层目录」
				if (pattern[i + 2] === '/') {
					out += '(?:.*/)?';
					i += 3;
				} else {
					out += '.*';
					i += 2;
				}
			} else {
				out += '[^/]*';
				i += 1;
			}
			continue;
		}
		out += ch.replace(META, '\\$&');
		i += 1;
	}
	return new RegExp(`^${out}$`);
}

export function matches(relPath, pattern) {
	return globToRegExp(pattern).test(relPath);
}

/** 收集 lib 下所有候选文件（相对仓库根、posix 分隔）。 */
function collectModules(root, dir) {
	const out = [];
	const walk = (d) => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const full = join(d, entry.name);
			if (entry.isDirectory()) { walk(full); continue; }
			if (/\.(js|mjs)$/.test(entry.name)) out.push(relative(root, full).split('\\').join('/'));
		}
	};
	walk(join(root, dir));
	return out;
}

/**
 * 执行预算检查（纯函数，不 assert、不退出）。
 * @param {string} root 仓库根
 * @returns {{ inspected: number, violations: string[], debts: string[], maxFile: string, maxSeen: number, limit: number }}
 */
export function checkBudget(root) {
	const budget = JSON.parse(readFileSync(join(root, 'test', 'file-size-budget.json'), 'utf8'));
	const limit = Number(budget.limit);
	const overrides = budget.overrides ?? {};

	const dirs = [...new Set(
		(budget.applyTo ?? [])
			.map((p) => String(p).split('/')[0])
			.filter((d) => d && !d.includes('*') && existsSync(join(root, d)))
	)];
	const all = dirs.flatMap((d) => collectModules(root, d));
	const inScope = all
		.filter((rel) => (budget.applyTo ?? []).some((p) => matches(rel, p)))
		.filter((rel) => !(budget.exclude ?? []).some((p) => matches(rel, p)));

	const violations = [];
	const debts = [];
	let maxSeen = 0;
	let maxFile = '';

	for (const rel of [...inScope].sort()) {
		const lines = readFileSync(join(root, rel), 'utf8').split(/\r?\n/).length;
		const cap = Number(overrides[rel]?.limit ?? limit);
		if (lines > maxSeen) { maxSeen = lines; maxFile = rel; }
		if (lines > cap) {
			const isDebt = Boolean(overrides[rel]?.debt);
			violations.push(
				`${rel}：${lines} 行，超过上限 ${cap}`
				+ (isDebt ? `\n      ↑ 已登记为待拆（${overrides[rel].debt}）—— 但**又涨了**` : '')
				+ '\n      怎么改：拆成更小的模块（参照 lib/channels/douyin-fastpath.js：注入 ctx + 同名薄转发，'
				+ '既有打桩点不变），或在 test/file-size-budget.json 的 overrides 里登记并写清 reason（存量债）',
			);
		}
		if (overrides[rel]?.debt) debts.push(`${rel}：${lines}/${cap} 行（${overrides[rel].debt}）`);
	}

	return { inspected: inScope.length, violations, debts, maxFile, maxSeen, limit };
}

/** CLI 入口：只在被 `node` 直接跑时执行。 */
function main() {
	const root = join(import.meta.dirname, '..');
	const r = checkBudget(root);
	assert.deepEqual(r.violations, [], `有文件超过行数预算：\n  ${r.violations.join('\n  ')}`);
	// 受检集合为空 = 闸门静默失效，必须红
	assert.ok(r.inspected > 0, '受检文件数为 0 —— glob 或 applyTo 配错了，闸门形同虚设');
	if (r.debts.length > 0) {
		console.log(`⚠️ 已登记的存量债（不算失败，但别再加长）：\n  ${r.debts.join('\n  ')}`);
	}
	console.log(`✓ 行数预算：${r.inspected} 个文件受检（通用上限 ${r.limit}），最大 ${r.maxFile} ${r.maxSeen} 行`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main();
}
