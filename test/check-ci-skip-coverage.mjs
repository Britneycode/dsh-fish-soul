/**
 * CI 的 `--skip` 只能跳过「别处已经跑过」的套件 —— 而且不能误伤。
 *
 * 为什么要有这个检查（2026-12-04）：
 *   为了省掉重复执行，CI 里并行批的 `--skip` 列了 13 个套件 —— 它们都已经在
 *   「安全与版本必跑闸」或「快速闸」那两步里跑过。
 *
 *   🔴 这里踩过真坑：`--skip` 是**正则**，早先写成 `check-secrets|...`，
 *      于是 `check-secrets-nickname.mjs` 也被一起跳掉了 —— 而它没有任何闸门在跑，
 *      **从那次合并起就没在 CI 上执行过**（本地全绿、CI 也全绿，谁都没发现）。
 *      ⇒ 判据不能是「名字在列表里」，必须是「拿真正则去匹配套件路径」。
 *
 * 检查四件事：
 *   ① 每一项 Chromium 套件都被 --skip 命中（它们在 matrix 里单独跑）；
 *   ② --skip 命中的每一个套件，都必须在 CI 的某个**闸门步骤**里被明确跑过；
 *   ③ 闸门步骤在并行批**之前**（之后的步骤会被 skip 影响，不算数）；
 *   ④ 不许有「因为名字是别人的前缀而被顺带跳过」的套件。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromiumSuites } from './chromium-suites.mjs';

const root = join(import.meta.dirname, '..');
const wf = readFileSync(join(root, '.github', 'workflows', 'test.yml'), 'utf8');
const chain = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.test;
const allSuites = [...chain.matchAll(/node\s+(test\/[\w.-]+\.mjs)/g)].map((m) => m[1]);

const skipMatch = wf.match(/node test\/parallel\.mjs[^\n]*--skip "([^"]+)"/);
assert.ok(skipMatch, 'CI 里找不到 `node test/parallel.mjs ... --skip "..."`');
const skipRe = new RegExp(skipMatch[1]);

// 并行批之前的所有步骤：只有这里的执行算「别处已经跑过」
const parallelIdx = wf.indexOf('node test/parallel.mjs');
assert.ok(parallelIdx > 0, '找不到并行批那一步');
const gatePart = wf.slice(0, parallelIdx);
// ⚠️ 这里存的是**纯套件名**（`check-secrets`），比较时 allSuites 是 `test/xxx.mjs`，
//    两边要对齐到同一种形状，否则「闸门跑过了」永远判成没跑（第一版就这么错）。
const gatedRuns = new Set(
	[...gatePart.matchAll(/node\s+test\/([\w.-]+)\.mjs/g)].map((m) => m[1])
);
const baseName = (f) => f.replace(/^test\//, '').replace(/\.mjs$/, '');

const skipped = allSuites.filter((f) => skipRe.test(f));
const chromium = new Set(chromiumSuites().map((s) => `test/${s}.mjs`));

// ① Chromium 套件必须在 --skip 里（它们不进并行批）
for (const s of chromium) {
	assert.ok(skipped.includes(s), `${s} 不在 CI 的 --skip 里 —— 它会挤进并行批抢 CPU`);
}

// ②③ 被 skip 掉的每一个，都必须在闸门步骤里真跑过
const orphan = skipped.filter((f) => !chromium.has(f) && !gatedRuns.has(baseName(f)));
assert.deepEqual(
	orphan,
	[],
	`这些套件被 CI 的 --skip 跳过了，但没有任何闸门步骤在跑它们 —— CI 上没人执行：\n` +
		`  ${orphan.map((f) => f.replace('test/', '')).join('\n  ')}\n` +
		`（要么从 --skip 里去掉，要么在并行批之前的某个步骤里加 \`node ${orphan[0] ?? 'test/x.mjs'}\`）`
);

// ④ 前缀误伤的唯一根治办法：每一项都必须是**完整文件名锚点**。
//    `check-secrets` 裸写成正则会把 `check-secrets-nickname.mjs` 一起跳掉 ——
//    2026-12-04 就是这么把那个套件从 CI 上静默抹掉的（本地绿、CI 绿，谁都没发现）。
//    所以这里不猜「有没有撞车」，直接禁掉一切非锚定写法。
//
// ⚠️ 不能按 `|` 切分：锚点写法本身含 `|`（`(?:^|/)`）。正确做法是逐个 `(?:^|/)` 片段检查 ——
//    每一项都必须以它开头、以 `\.mjs$` 结尾，且中间不含未转义的 `|`。
const ANCHORED = /^\(\?:\^\|\/\)[^|]+\\\.mjs\$$/;
const unanchored = skipMatch[1]
	.split(/(?<=\.mjs\$)\|/) // 只在「上一项已经以 \.mjs$ 收尾」的位置切
	.map((s) => s.trim())
	.filter(Boolean)
	.filter((s) => !ANCHORED.test(s));
assert.deepEqual(
	unanchored,
	[],
	`CI 的 --skip 里这些项不是「完整文件名锚点」写法，会误伤名字以它为前缀的其它套件：\n` +
		`  ${unanchored.join('\n  ')}\n` +
		`⇒ 改成 \`(?:^|/)名称\\.mjs$\`。真踩过：裸写 \`check-secrets\` 把 ` +
		`\`check-secrets-nickname.mjs\` 一起跳掉了，而它没有任何闸门在跑。`
);

// ⑤ 反向兜底：拿这个正则扫一遍，命中集合必须**恰好**等于「Chromium 套件 + 闸门跑过的那些」，
//    多出来的就是被误伤。这条能抓住「锚点写对了但名字抄错」之类。
const expected = new Set([...chromium, ...allSuites.filter((f) => gatedRuns.has(baseName(f)))]);
const actual = new Set(skipped);
const extra = [...actual].filter((f) => !expected.has(f));
assert.deepEqual(
	extra,
	[],
	`这些套件被 --skip 命中，但既不是 Chromium 套件、也不是闸门跑过的 —— 纯属被误伤：\n  ` +
		extra.map((f) => baseName(f)).join('\n  ')
);

console.log(
	`✓ CI --skip 命中 ${skipped.length} 个套件且都有归属：` +
		`${chromium.size} 个 Chromium（matrix 单独跑）+ ${skipped.length - chromium.size} 个已由闸门步骤跑过；` +
		`全部为完整文件名锚点，无前缀误伤`
);