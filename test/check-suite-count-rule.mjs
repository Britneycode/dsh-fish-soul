// 套件数漂移闸（test/check-suite-count.mjs）的测试。
//
// 为什么必须有：这条闸门最容易以两种方式失效，方向相反，必须都钉住：
//   ① 太松 —— 只判「有没有数字」，历史叙述里的 226 也会被打红，规则立不住；
//   ② 太紧/空转 —— 只认一个句式且句型被改写时不报错，闸门静默变绿。
// 所以下面既有「必须报」也有「必须不报」的用例。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COUNT_CLAIMS, expectedCounts, findSuiteCountDrift } from './check-suite-count.mjs';
import { chromiumSkipPattern } from './chromium-suites.mjs';

const root = join(import.meta.dirname, '..');

// ① 数字过期 ⇒ 必须报，且两条都报
{
	const text = [
		'node test/parallel.mjs 4 --skip "…"',
		'                             # 日常首选：并行 4 跑其余 226 个（本机实测 2m11s）',
		'npm test                     # 链上 230 个串跑（全量约 10 分钟）'
	].join('\n');
	const got = findSuiteCountDrift(text, { chain: 335, daily: 330 });
	assert.equal(got.length, 2, `①两条过期数字都该报，实际 ${got.length}`);
	assert.match(got[0], /226/, '①要报出 runbook 里写的旧值 226');
	assert.match(got[0], /330/, '①要报出真实值 330');
	assert.match(got[1], /230/, '①要报出 runbook 里写的旧值 230');
	assert.match(got[1], /335/, '①要报出真实值 335');
	assert.match(got[0], /怎么改/, '①错误信息必须说清怎么改');
	console.log('✓ ① 过期的套件数被两条都报出，并给出真实值与改法');
}

// ② 数字正确 ⇒ 零报告（这是「不误伤」的核心断言）
{
	const text = '并行 4 跑其余 330 个\n链上 335 个串跑';
	assert.deepEqual(findSuiteCountDrift(text, { chain: 335, daily: 330 }), [], '②一致时必须零报告');
	console.log('✓ ② 数字正确时零报告');
}

// ③ 历史叙述 ⇒ 不查（「226 套件全绿」是当时的记录，不是当前值）
{
	const text = [
		'**`verify-pr.mjs` 抓的是「删掉了但没人用」的回归**（2026-11-27：误删 `bindDouyinUin`，226 套件全绿）。',
		'并行 4 跑其余 330 个',
		'链上 335 个串跑'
	].join('\n');
	assert.deepEqual(findSuiteCountDrift(text, { chain: 335, daily: 330 }), [], '③历史数字不该被当成当前值');
	console.log('✓ ③ 历史叙述里的旧数字不受影响');
}

// ④ 句型被改写 ⇒ 必须报「找不到这句」，不能静默变绿
{
	const text = '并行 4 跑剩下的套件\n链上 335 个串跑';
	const got = findSuiteCountDrift(text, { chain: 335, daily: 330 });
	assert.equal(got.length, 1, `④缺一句应该只报一条，实际 ${got.length}`);
	assert.match(got[0], /找不到/, '④必须明确说「找不到这句」而不是默默通过');
	assert.match(got[0], /COUNT_CLAIMS/, '④要指出去哪里同步修改');
	console.log('✓ ④ 句型被改写时闸门报错，不会静默变绿');
}

// ⑤ 同一句出现多次且其中一处过期 ⇒ 每一处都校验
{
	const text = ['并行 4 跑其余 330 个', '并行 4 跑其余 226 个', '链上 335 个串跑'].join('\n');
	const got = findSuiteCountDrift(text, { chain: 335, daily: 330 });
	assert.equal(got.length, 1, `⑤只该报过期的那一处，实际 ${got.length}`);
	assert.match(got[0], /226/, '⑤报的必须是有问题的那一处');
	console.log('✓ ⑤ 同一句式多处出现时逐处校验');
}

// ⑥ 空输入不崩
{
	assert.equal(findSuiteCountDrift('', { chain: 335, daily: 330 }).length, COUNT_CLAIMS.length, '⑥空串时每个句式各报一条缺失');
	assert.equal(findSuiteCountDrift(undefined, { chain: 335, daily: 330 }).length, COUNT_CLAIMS.length, '⑥undefined 同样不抛');
	console.log('✓ ⑥ 空输入不崩');
}

// ⑦ 接线：真实条数从 package.json test 链 + parallel.mjs 的 skip 正则算出
{
	const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	const { chain, daily } = expectedCounts(root);
	assert.ok(chain > 0, '⑦链上条数不该为 0 —— 解析 package.json 失败');
	const names = [...String(pkg.scripts.test).matchAll(/node\s+(test\/[\w.-]+\.mjs)/g)].map((m) => m[1]);
	const skipRe = new RegExp(chromiumSkipPattern());
	assert.equal(daily, names.filter((f) => !skipRe.test(f)).length, '⑦日常批必须与 parallel.mjs 的 --skip 正则口径一致');
	assert.ok(chain - daily >= 4, '⑦日常批至少排除 4 个真启 Chromium 套件');
	assert.match(pkg.scripts.test, /node test\/check-suite-count\.mjs/, '⑦闸门必须登记在 package.json test 链里，否则本地/CI 都不会跑它');
	console.log(`✓ ⑦ 真实条数可解析（链上 ${chain} / 日常 ${daily}），且闸门在 test 链里`);
}

console.log('\ncheck-suite-count ok');