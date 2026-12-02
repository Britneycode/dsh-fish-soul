/**
 * 静态检查：文档里「当前版本 / 回滚点」这类**指向最新版**的版本号必须与 package.json 一致。
 *
 * 为什么要有这个检查（2026-12-02 盘点）：
 *   `docs/_stats.md` 已经是「规模与版本的权威来源」并且被 `gen-docs-stats --check` 守着，
 *   但**引用它的文档照样在漂**。盘点实测（package.json = 0.19.23）：
 *     · `docs/risks.md:165`   「最近一个发版点 `v0.18.15`」      ← 差 8 个小版本
 *     · `docs/runbook.md:455` 「回滚点，当前最新 v0.18.22」      ← 差 1 个
 *   回滚点写错不是排版问题：真出事时照着文档 `git checkout` 一个旧 tag，
 *   等于把功能一起回退了，而且现场没人会怀疑文档。
 *
 * 判据（**只认带「指向最新」语义的句子**，不做全文版本号扫描）：
 *   · 同一行里既有触发词（当前最新 / 当前版本 / 回滚点 / 最近一个发版点 / 已发版到 / 当前状态：v）
 *     又有版本号 ⇒ 那个版本号必须等于 package.json；
 *   · `history/` 与 `CHANGELOG.md` 整段排除（它们本来就是按日期记的历史叙述，
 *     「v0.18.9 发版」是**事实**，不该跟着 package.json 变）；
 *   · 行尾 `<!-- version-refs:ignore -->` 可显式豁免（用于必须固定某个历史版本的说明）。
 *
 * 为什么不做成「全仓版本号一致」：那会把 CHANGELOG、history 全打红，
 *   误报率 100%，规则立不住 —— 与 `check-silent-catch` 只盯「空 catch」是同一个取舍。
 *
 * ⚠️ 覆盖边界（必须知道）：`AGENTS.md` / `PROJECT_INDEX.md` / `docs/{handoff,runbook,architecture,risks}.md`
 *   / `docs/decisions/` / `history/` 都在 `.gitignore` 里 ⇒ **CI 看不到它们**。
 *   这条闸门因此主要在本机生效；CI 里只有 README.md 与 docs/QUICKSTART.md 这类受跟踪文件会被查。
 *
 * 用法：
 *   node test/check-docs-version-refs.mjs            # 检查
 *   node test/check-docs-version-refs.mjs --list     # 只列出命中的行（dry-run，永远 exit 0）
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 同一行里出现这些词，说明那个版本号指的是「当前」，不是历史。 */
export const TRIGGERS = [
	'当前最新',
	'当前版本',
	'回滚点',
	'最近一个发版点',
	'已发版到',
	'当前状态：v',
	'当前状态: v'
];

export const VER_RE = /\bv?(\d+\.\d+\.\d+)\b/;

/** 显式豁免标记（写在同一行末尾）。 */
export const IGNORE_MARK = 'version-refs:ignore';

/**
 * 扫一段文本，找出「指向最新版本」的版本号。
 * 抽成纯函数：测试直接喂字符串，不用造文件。
 *
 * @param {string} text 文件内容
 * @returns {Array<{ line: number, version: string, text: string }>}
 */
export function findVersionRefs(text) {
	const out = [];
	const lines = String(text ?? '').split('\n');
	lines.forEach((raw, i) => {
		const line = raw.trim();
		if (line === '') return;
		if (line.includes(IGNORE_MARK)) return;
		if (!TRIGGERS.some((t) => line.includes(t))) return;
		const m = VER_RE.exec(line);
		if (m === null) return;
		out.push({ line: i + 1, version: m[1], text: line });
	});
	return out;
}

/**
 * 从一组「文件 → 内容」里找出所有不一致的引用。
 * @param {Record<string, string>} files
 * @param {string} current package.json 的 version
 * @returns {Array<{ file: string, line: number, version: string, text: string }>}
 */
export function collectStaleRefs(files, current) {
	const stale = [];
	for (const [file, text] of Object.entries(files)) {
		for (const ref of findVersionRefs(text)) {
			if (ref.version !== current) stale.push({ file, ...ref });
		}
	}
	return stale;
}

/** 哪些文件参与检查（只查文档；history/ 与 CHANGELOG 整段排除）。 */
function candidateFiles(root) {
	const out = [];
	for (const f of ['README.md', 'AGENTS.md', 'PROJECT_INDEX.md']) {
		if (existsSync(join(root, f))) out.push(f);
	}
	for (const dir of ['docs']) {
		const abs = join(root, dir);
		if (!existsSync(abs)) continue;
		for (const f of readdirSync(abs)) {
			if (!f.endsWith('.md')) continue;
			if (statSync(join(abs, f)).isDirectory()) continue;
			out.push(`${dir}/${f}`);
		}
	}
	return out;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const root = join(import.meta.dirname, '..');
	const LIST_ONLY = process.argv.includes('--list');
	const current = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

	const files = Object.fromEntries(candidateFiles(root).map((f) => [f, readFileSync(join(root, f), 'utf8')]));
	const all = [];
	for (const [file, text] of Object.entries(files)) {
		for (const ref of findVersionRefs(text)) all.push({ file, ...ref });
	}
	const stale = collectStaleRefs(files, current);

	if (LIST_ONLY) {
		console.log(`dry-run（package.json = ${current}）`);
		for (const r of all) console.log(`  ${r.version === current ? 'OK   ' : 'STALE'} ${r.file}:${r.line}  v${r.version}`);
		console.log(`命中 ${all.length} 处，其中陈旧 ${stale.length} 处`);
		process.exit(0);
	}

	assert.deepEqual(
		stale.map((s) => `${s.file}:${s.line} 写的是 v${s.version}（当前是 ${current}）—— ${s.text.slice(0, 70)}`),
		[],
		[
			`有 ${stale.length} 处「当前版本 / 回滚点」与 package.json（${current}）不一致：`,
			...stale.map((s) => `  ${s.file}:${s.line}  v${s.version}  「${s.text.slice(0, 70)}」`),
			'',
			'为什么错：回滚点写错不是排版问题 —— 真出事时照文档 checkout 一个旧 tag，会把功能一起回退掉。',
			'应该怎么改：把版本号改成 package.json 的当前值；',
			'            如果这句必须固定某个历史版本（例如记录某次事故），在该行末尾加 <!-- version-refs:ignore -->。'
		].join('\n')
	);
	console.log(`✓ 文档里的「当前版本 / 回滚点」引用一致（${current}，扫 ${Object.keys(files).length} 个文档，命中 ${all.length} 处）`);
}