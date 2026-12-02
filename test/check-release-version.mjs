/**
 * 静态检查：发版三处版本号必须一致 —— package.json / CHANGELOG.md / README.md。
 *
 * 为什么要有这个测试：
 *   2026-11-21 v0.18.21 发版时踩到：release.yml 里有一行
 *   `grep -q "版本 \*\*$VER\*\*" README.md || exit 1`，bump 了 package.json + CHANGELOG
 *   但漏了 README ⇒ run 13 秒失败。这个检查让「三处版本不一致」在本地 / CI 快速闸就被拦，
 *   不用等 release workflow 跑到那一步才发现。
 *
 * 三处各自的位置：
 *   - package.json:  "version": "x.y.z"
 *   - CHANGELOG.md:  第一段 `- vx.y.z：...`（最新一条）
 *   - README.md:     第 5 行附近 `版本 **x.y.z**`
 *
 * 任何一处不一致就 fail —— 谁不一致，错误信息就指谁。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const pkgVer = pkg.version;
assert.ok(!/\bv\d+\.\d+\.\d+\b/.test(pkg.description ?? ''), 'package.json 的 description 不许再硬编码版本号，避免 npm 展示过期版本');

const cl = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
const clMatch = cl.match(/^- v(\d+\.\d+\.\d+)：/m);
const clVer = clMatch ? clMatch[1] : '';

const readme = readFileSync(join(root, 'README.md'), 'utf8');
const rmMatch = readme.match(/版本 \*\*(\d+\.\d+\.\d+)\*\*/);
const rmVer = rmMatch ? rmMatch[1] : '';

const bad = [];
if (clVer !== pkgVer) bad.push(`CHANGELOG.md 最新段是 v${clVer || '(没找到)'}，package.json 是 ${pkgVer}`);
if (rmVer !== pkgVer) bad.push(`README.md 是 ${rmVer || '(没找到)'}，package.json 是 ${pkgVer}`);

assert.deepEqual(bad, [], `发版三处版本号不一致：\n${bad.join('\n')}\n\n修法：把 package.json / CHANGELOG.md / README.md 三处版本号改成同一个值。`);

// ── 最新一段不许写内部验收状态（2026-12-02 定，主人指出）────────────────────
// release.yml 直接把「- vX.Y.Z」这一段当 GitHub Release 正文 —— 那是**对外文本**，
// 而 `[未验证]` / 「没在真机跑过」是我们自己的欠账，属于本机 handoff，不该给用户看。
// 想发版就先验完；验不完就先别发，或者发了也不提。不能既发又声明没验。
//
// 只查最新一段：历史段已经发布出去了，动它等于改历史。
// 规则生效前发出的版本（Release 正文早生成、改不回）列入基线跳过。基线只减不增。
const LEGACY_SECTIONS = new Set([
	'0.19.21',
	'0.19.22',
	'0.19.23' // 本规则确立时这三版已经写过内部验收状态
]);
{
	const latestStart = cl.search(/^- v\d+\.\d+\.\d+：/m);
	const afterLatest = cl.slice(latestStart + 1).search(/^- v\d+\.\d+\.\d+：/m);
	const latest = afterLatest < 0 ? cl.slice(latestStart) : cl.slice(latestStart, latestStart + 1 + afterLatest);
	if (!LEGACY_SECTIONS.has(pkgVer)) {
		const leaks = [...latest.matchAll(/^.*(?:\[未验证\]|\[已验证\]|没在真机|未在真机|真机没跑|没有真机验证).*$/gm)].map((m) => m[0].trim());
		assert.deepEqual(
			leaks,
			[],
			`CHANGELOG 最新段（v${pkgVer}）里出现了内部验收状态 —— 这段会被当成 GitHub Release 正文给用户看：\n${leaks.map((l) => `  ${l.slice(0, 100)}`).join('\n')}\n\n修法：删掉这些句子，只写「这一版改了什么」。验证状态记在本机 docs/handoff.md（gitignore）。\n如果这件事确实没验完 —— 那就先别发，或者别在发版说明里提。`
		);
		console.log(`✓ 发版说明（v${pkgVer}）只有改动内容，没有内部验收状态`);
	}
}
console.log(`✓ 发版三处版本号一致：${pkgVer}`);
