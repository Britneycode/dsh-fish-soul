/**
 * 套件数漂移闸 —— `docs/runbook.md` 里写的「跑多少个套件」必须与 `package.json` test 链一致。
 *
 * 为什么要有这个检查（2026-12-10）：
 *   runbook 上写着「并行 4 跑其余 226 个」「链上 230 个串跑」，而当天真值是 327 / 331 ——
 *   两个数字都停在 v0.19.0 之前。数字写错不会让谁报错，只会让人以为漏跑了 100 个套件，
 *   或者反过来把「全量」估成几分钟的活。`docs/_stats.md` 早就是数字的权威来源，
 *   但引用它的正文照样在漂 —— 手写数字必然漂移，改成机械校验。
 *
 * 判据（**只认两句「当前数量」句式**，不做全文扫数字）：
 *   · 「并行 4 跑其余 N 个」 ⇒ N = 链上条数 − 真启 Chromium 的套件数（日常命令实际跑的）
 *   · 「链上 N 个串跑」       ⇒ N = `package.json` test 行里 `node test/*.mjs` 的条数
 *   历史叙述里的数字（例如「2026-11-27，226 套件全绿」）**不查** —— 那是当时的事实记录，
 *   不是当前值；把它也算进来，闸门就只能永远红。
 *
 * 边界：`docs/runbook.md` 在 .gitignore 里（只留本机）⇒ **CI 上不存在**。
 *   文件缺失时跳过并明确说明，不是失败（同 `check-docs-freshness.mjs` 的做法）。
 *   跳过不等于闸门失效：`test/check-suite-count-rule.mjs` 在 CI 上跑纯函数用例，
 *   句型被改坏 / 判据写错都会在那里变红。
 *
 * 用法：
 *   node test/check-suite-count.mjs
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromiumSkipPattern } from './chromium-suites.mjs';

/**
 * 需要与真实套件数对齐的句式。
 *
 * 🔴 每条都必须**恰好在 runbook 里命中**：命中不到时闸门会报「找不到这句」而不是静默放过 ——
 *    否则有人把句子改写一下，校验就永远绿，而 runbook 继续漂。
 */
export const COUNT_CLAIMS = [
	{
		key: 'daily',
		label: '「并行 4 跑其余 N 个」',
		re: /并行 4 跑其余 (\d+) 个/g,
		hint: '这条说的是日常并行命令实际跑的套件数（= 链上总数 − `--skip` 正则命中的套件）'
	},
	{
		key: 'chain',
		label: '「链上 N 个串跑」',
		re: /链上 (\d+) 个串跑/g,
		hint: '这条说的是 package.json test 行里 `node test/*.mjs` 的条数'
	}
];

/**
 * 扫 runbook 文本，找出与实际套件数不一致的「当前数量」表述。
 * 抽成纯函数：用例直接喂字符串，不用造 runbook 文件。
 *
 * @param {string} text runbook.md 内容
 * @param {{ chain: number, daily: number }} expected 真实条数
 * @returns {string[]} 人话问题清单（空数组 = 一致）
 */
export function findSuiteCountDrift(text, expected) {
	const out = [];
	const src = String(text ?? '');
	for (const claim of COUNT_CLAIMS) {
		const hits = [...src.matchAll(claim.re)];
		if (hits.length === 0) {
			out.push(
				`runbook 里找不到 ${claim.label} 这句 —— 句型被改了，闸门就再也校不到它（假绿）。\n` +
					'  为什么错：校验不到的数字等于没校验，runbook 会继续漂。\n' +
					'  怎么改：把句子改回这个句式，或同步修改 test/check-suite-count.mjs 的 COUNT_CLAIMS。'
			);
			continue;
		}
		for (const hit of hits) {
			const seen = Number(hit[1]);
			const want = expected[claim.key];
			if (seen === want) continue;
			out.push(
				`runbook 的 ${claim.label} 写的是 ${seen}，真实值是 ${want}（${claim.hint}）。\n` +
					`  为什么错：数字停在旧版本后，读文档的人要么以为漏跑了 ${want - seen > 0 ? want - seen : seen - want} 个套件，` +
					'要么据此错误估计全量耗时 —— 文档一旦不可信，下一次就没人看它了。\n' +
					`  怎么改：把 ${seen} 改成 ${want}。权威值见 docs/_stats.md（node scripts/gen-docs-stats.mjs 生成）。`
			);
		}
	}
	return out;
}

/** 从 package.json test 链与 chromium 名单算出真实条数。 */
export function expectedCounts(root) {
	const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	const chain = [...String(pkg.scripts.test).matchAll(/node\s+(test\/[\w.-]+\.mjs)/g)].map((m) => m[1]);
	// 日常命令（parallel.mjs --skip ...）实际跑多少：直接用同一个 skip 正则过一遍，别按「真套件 − 4」硬减
	// （正则未锚定，名字里带 douyin-music 的套件也会被排除，硬减会差 1）
	const skipRe = new RegExp(chromiumSkipPattern());
	const daily = chain.filter((f) => !skipRe.test(f)).length;
	return { chain: chain.length, daily };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const root = join(import.meta.dirname, '..');
	const runbook = join(root, 'docs', 'runbook.md');
	if (!existsSync(runbook)) {
		// CI / 新克隆的仓库里没有这个文件（.gitignore）。这不是失败。
		console.log('跳过：docs/runbook.md 不存在（只留本机，CI 上没有）');
		process.exit(0);
	}

	const expected = expectedCounts(root);
	const problems = findSuiteCountDrift(readFileSync(runbook, 'utf8'), expected);
	if (problems.length > 0) {
		console.error('✗ 套件数口径漂移：\n' + problems.map((p) => '  · ' + p).join('\n\n'));
		process.exit(1);
	}
	console.log(`✓ 套件数口径一致：链上 ${expected.chain} 个，日常并行批 ${expected.daily} 个`);
}