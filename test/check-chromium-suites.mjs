/**
 * Chromium 套件名单三处一致 —— `test/chromium-suites.json` 是唯一来源。
 *
 * 为什么要有这个检查（2026-11-28）：
 *   这批套件不能进并行批（会抢 4 vCPU ⇒ Chromium 冷启动超时 ⇒ 报「CDP 端口没响应」，
 *   不是断言失败）。名单原来散在三处：CI 的 `--skip` 正则、CI 的四个单独 run 步骤、文档。
 *   加一个新套件只改一处 → 它悄悄进了并行批 → 偶发超时。这个检查把漂移变成红灯。
 *
 * 检查三件事：
 *   ① 每个套件在磁盘上真的存在；
 *   ② CI 的 `--skip` 正则包含全部名单成员；
 *   ③ CI 为每个成员都有单独的 run 步骤（`node test/<name>.mjs`）。
 * 另外顺带确认 parallel.mjs 真的用了这份名单（不然名单只是摆设）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromiumSuites, chromiumSkipPattern } from './chromium-suites.mjs';

const root = join(import.meta.dirname, '..');
const suites = chromiumSuites();

// ① 磁盘上真的存在
const missing = suites.filter((s) => !existsSync(join(root, 'test', `${s}.mjs`)));
assert.deepEqual(missing, [], `chromium-suites.json 里这些套件在 test/ 下不存在：\n${missing.join('\n')}`);

// ② 真的登记在 test 链里（不登记等于 CI 永不跑它）
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const chain = String(pkg.scripts.test);
for (const s of suites) {
	assert.ok(
		chain.includes(`test/${s}.mjs`),
		`${s} 在 chromium-suites.json 里，但没登记在 package.json 的 test 链 —— CI 不会跑它`
	);
}

// ③ parallel.mjs 真的用了这份名单
const parallelSrc = readFileSync(join(root, 'test', 'parallel.mjs'), 'utf8');
assert.ok(
	parallelSrc.includes('chromiumSkipPattern'),
	'parallel.mjs 没有用 chromium-suites.mjs 的 chromiumSkipPattern() —— 名单只是摆设，并行批照样会吃进 Chromium 套件'
);

// ④ CI 工作流：跳过正则 + 每个成员都真的在跑。
//    以前是「每个成员一个单独 run 步骤」；现在挪到独立 chromium job，
//    改成「--only 里包含全部成员，且每个成员在 test 链里」（test 链那一条在 ② 已断言）。
const wf = readFileSync(join(root, '.github', 'workflows', 'test.yml'), 'utf8');

const parsePatternList = (raw) => {
	const m = raw.match(/^(?:test\/|\(\?:\^\|\/\))\(\?:([^)]+)\)\\\.mjs\$$/);
	const body = m ? m[1] : raw;
	return new Set(body.split('|').map((s) => s.trim()).filter(Boolean));
};

const skipMatch = wf.match(/node test\/parallel\.mjs[^\n]*--skip "([^"]+)"/);
assert.ok(skipMatch, 'CI 里找不到 `node test/parallel.mjs ... --skip "..."` 这一步');
const ciSkip = skipMatch[1];
const ciExcluded = parsePatternList(ciSkip);
for (const s of suites) {
	assert.ok(ciExcluded.has(s), `CI 的 --skip 正则漏了 ${s}（正则是：${ciSkip}）`);
}
for (const s of ciExcluded) {
	assert.ok(
		suites.includes(s),
		`CI 的 --skip 排除了 ${s}，但它不在 chromium-suites.json 里 —— 排除了却没人单独跑它，等于不测`
	);
}

// 每个成员都在 chromium job 的 --only 里（那一行是：node test/parallel.mjs 4 --all --only "..."）
const onlyMatch = wf.match(/--all --only "([^"]+)"/);
assert.ok(onlyMatch, 'CI 里找不到 chromium job 的 --all --only "..." 那一行');
const ciOnly = parsePatternList(onlyMatch[1]);
for (const s of suites) {
	assert.ok(ciOnly.has(s), `chromium job 的 --only 漏了 ${s}（正则是：${onlyMatch[1]}）`);
}
assert.equal(ciOnly.size, suites.length, 'chromium job 的 --only 与名单长度不一致（多了或少了）');

// 正则必须锚定完整文件名：不能误伤同名缀的非 Chromium 套件（例如 douyin-music-family-dedupe）
const skipRe = new RegExp(chromiumSkipPattern());
assert.equal(skipRe.test('test/douyin-music.mjs'), true, 'chromiumSkipPattern 必须命中 test/douyin-music.mjs');
assert.equal(skipRe.test('test/douyin-ax-button.mjs'), true, 'chromiumSkipPattern 必须命中 test/douyin-ax-button.mjs');
assert.equal(skipRe.test('test/douyin-music-family-dedupe.mjs'), false, 'chromiumSkipPattern 不得误伤 test/douyin-music-family-dedupe.mjs');
assert.equal(new RegExp(ciSkip).test('test/douyin-music-family-dedupe.mjs'), false, 'CI --skip 不得误伤 test/douyin-music-family-dedupe.mjs');
// ⑤ 排除必须与 --only 叠加，不能二选一。
//    真实故障：`npm run test:douyin` 是 `--only douyin`，会把 4 个 Chromium 套件
//    全选进并行批 —— 那正是名单要避免的。判据是源码里那句 skipRe 赋值同时用到
//    `skip` 与 `chromiumSkipPattern()`（求并集），而不是三选一的分支。
// 抓「从 `skipRe =` 到下一个空行/收尾括号」的整段：赋值是多行的三元表达式，
// 用 `;\n` 收尾会只抓到 `? null;` 那一小段（我第一版就这么写的，于是正确的代码报红）。
//
// ⚠️ **必须锚定行首**（`^\t*skipRe`，multiline）。原来的 `\bskipRe\s*=` 会命中
//    `let onlyRe = null, skipRe = null;` 里那个**声明**，然后懒惰地一路吃到后面某个 `}` ——
//    2026-12-02 在它前面插了个 `--changed` 代码块，抓到的就是那一整块（16 行），
//    于是正确代码被报「默认排除失效」。锚定行首后，只可能是真正那句赋值。
const assignMatch =
	parallelSrc.match(/^\t*skipRe\s*=[\s\S]*?\n\t*\}/m) ?? parallelSrc.match(/^\t*skipRe\s*=[\s\S]*?;\n/m);
assert.ok(assignMatch, 'parallel.mjs 里找不到 skipRe 的赋值');
const assignSrc = assignMatch[0];
assert.ok(
	assignSrc.includes('chromiumSkipPattern()'),
	'parallel.mjs 的 skipRe 赋值里没用到 chromiumSkipPattern() —— 默认排除失效'
);
assert.ok(
	assignSrc.includes('skip !== null ?') && assignSrc.includes('|'),
	'parallel.mjs 的 skipRe 赋值没有把「显式 --skip」与「Chromium 名单」求并集 —— ' +
		'二选一的话 `--only douyin` 或任何显式 --skip 都会把这批放回并行批'
);

console.log(
	`✓ Chromium 套件名单三处一致：${suites.length} 个（${suites.join(' / ')}），` +
		`CI 跳过正则与单独步骤都对得上；排除与 --only 叠加`
);
