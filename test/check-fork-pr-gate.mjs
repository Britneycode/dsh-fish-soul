// fork PR 审查门槛（scripts/check-fork-pr-gate.mjs 的 gateDecision 纯函数）。
//
// 为什么单独测（2026-11-30）：#248 / #250 两个 fork PR 零测试零 CI 直闯人工审查，
// #248 的 P0（readViaHttp 里 key 未定义的 ReferenceError）是人工翻出来的——
// 高危 diff 的第一道防线不该是人。这个门槛就是那道防线，防线本身必须被钉住。
//
// 钉住（每条对应 gateDecision 的一个分支）：
//   ① 非 fork PR：直接放行（同仓分支 CI 自动跑，门槛不适用）
//   ② fork PR 但 CI 没结论：拦下，说清「先批准 workflow」
//   ②b fork PR、CI 有红 check：拦下
//   ③ fork PR、CI 绿、但改 lib/ 无测试：拦下，列出代码文件
//   ④ fork PR、CI 绿、带测试但没登记进 test 链：拦下（CI 永不跑 = 等于没写）
//   ⑤ fork PR、CI 绿、带已登记测试：全过
//   ⑥ 纯文档 fork PR（没碰代码）：不要求测试，过
//   ⑦ 改 scripts/ 的也是代码（同 ③ 的判据覆盖面）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateDecision, changedTestSources } from '../scripts/check-fork-pr-gate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
// 用真实的 test 链当基准（⑤ 判「已登记」才可信，别拿自造链自证）
const realChain = String(JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).scripts.test);
const testSources = Object.fromEntries(
	[...realChain.matchAll(/node\s+(test\/[\w.-]+\.mjs)/g)].map((m) => [m[1], readFileSync(join(here, '..', m[1]), 'utf8')])
);

const CI_GREEN = [{ name: 'npm-test', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const fork = (files) => ({
	isCrossRepository: true,
	headRefOid: 'c'.repeat(40),
	headRepositoryOwner: { login: 'somefork' },
	files,
});

// ① 非 fork PR：放行
{
	const r = gateDecision({ isCrossRepository: false, files: [] }, [], realChain);
	assert.equal(r.code, 0, `非 fork PR 应放行：${r.report}`);
	assert.ok(r.report.includes('不是 fork PR'), '①文案要点明「不是 fork PR」');
	console.log('✓ ① 非 fork PR 放行');
}

// ② fork PR 但 CI 没结论：拦下
{
	const r = gateDecision(fork([]), [], realChain);
	assert.equal(r.code, 1, '②CI 无结论应拦');
	assert.ok(r.report.includes('没有任何 check 出结论'), `②文案：${r.report}`);
	console.log('✓ ② fork PR 无 CI 结论 → 拦');
}

// ②b CI 有红：拦下
{
	const r = gateDecision(fork([]), [{ name: 'npm-test', status: 'COMPLETED', conclusion: 'FAILURE' }], realChain);
	assert.equal(r.code, 1, '②b CI 红应拦');
	assert.ok(r.report.includes('npm-test=FAILURE'), '②b要点名红的 check');
	console.log('✓ ②b CI 有红 → 拦');
}

// ③ fork PR、CI 绿、改 lib 无测试：拦下并列出代码文件（#248 的真实形状）
{
	const r = gateDecision(fork([
		{ path: 'lib/channels/douyin.js', additions: 374, deletions: 16 },
		{ path: 'lib/douyin-http-fast.js', additions: 330, deletions: 0 },
	]), CI_GREEN, realChain, testSources);
	assert.equal(r.code, 1, '③改 lib 无测试应拦');
	assert.ok(r.report.includes('lib/channels/douyin.js'), '③要列出代码文件');
	assert.ok(r.report.includes('必须带测试'), '③要说清规则');
	console.log('✓ ③ CI 绿但改 lib 无测试 → 拦并点名文件');
}

// ④ 带测试但没登记进链：拦下
{
	const r = gateDecision(fork([
		{ path: 'lib/llm.js', additions: 30, deletions: 8 },
		{ path: 'test/fresh-new-suite.mjs', additions: 50, deletions: 0 },
	]), CI_GREEN, realChain, testSources);
	assert.equal(r.code, 1, '④没登记应拦');
	assert.ok(r.report.includes('fresh-new-suite'), '④要点名没登记的测试');
	console.log('✓ ④ 新测试未登记 test 链 → 拦');
}

// ⑤ CI 绿 + 带已登记测试：全过
{
	const r = gateDecision(fork([
		{ path: 'lib/douyin-http-fast.js', additions: 330, deletions: 0 },
		{ path: 'test/issue-244-paragraph-split.mjs', additions: 87, deletions: 0 },
	]), CI_GREEN, realChain, testSources);
	assert.equal(r.code, 0, `⑤带已登记测试应全过：${r.report}`);
	console.log('✓ ⑤ CI 绿 + 带已登记测试 → 全过');
}

// ⑥ 纯文档 fork PR：不要求测试，过
{
	const r = gateDecision(fork([{ path: 'README.md', additions: 10, deletions: 2 }]), CI_GREEN, realChain, testSources);
	assert.equal(r.code, 0, `⑥纯文档应过：${r.report}`);
	console.log('✓ ⑥ 纯文档 fork PR → 过');
}

// ⑦ 改 scripts/ 无测试：同样拦（脚本也是代码）
{
	const r = gateDecision(fork([{ path: 'scripts/probe-foo.mjs', additions: 80, deletions: 0 }]), CI_GREEN, realChain, testSources);
	assert.equal(r.code, 1, '⑦改 scripts 无测试应拦');
	assert.ok(r.report.includes('scripts/probe-foo.mjs'), '⑦要点名脚本文件');
	console.log('✓ ⑦ 只改 scripts/ 无测试 → 拦');
}

// ⑧ 无关测试文件不能冒充业务覆盖（#262 的真实反例）
{
	const r = gateDecision(fork([
		{ path: 'lib/soul-memory.js', additions: 20, deletions: 2 },
		{ path: 'test/check-fork-pr-gate.mjs', additions: 10, deletions: 1 },
	]), CI_GREEN, realChain, {
		'test/check-fork-pr-gate.mjs': "import { gateDecision } from '../scripts/check-fork-pr-gate.mjs';"
	});
	assert.equal(r.code, 1, '⑧改核心记忆模块但只动门控测试，必须拦下');
	assert.ok(r.report.includes('没有引用'), `⑧要说清测试与被改代码无关：${r.report}`);
	console.log('✓ ⑧ 无关测试文件不能冒充业务覆盖');
}

// ⑨ 测试源码必须取自 PR head（fork 新增的文件本地不存在，改过的测试本地是旧版）
{
	const add = [
		'diff --git a/test/new-suite.mjs b/test/new-suite.mjs',
		'new file mode 100644',
		'--- /dev/null',
		'+++ b/test/new-suite.mjs',
		'@@ -0,0 +1,2 @@',
		"+import { foo } from '../lib/a.js';",
		'+foo();',
	].join('\n');
	const mod = [
		'diff --git a/test/check-fork-pr-gate.mjs b/test/check-fork-pr-gate.mjs',
		'--- a/test/check-fork-pr-gate.mjs',
		'+++ b/test/check-fork-pr-gate.mjs',
		'@@ -1,2 +1,3 @@',
		' keep();',
		"+import { bar } from '../lib/b.js';",
		' tail();',
	].join('\n');
	const sources = changedTestSources(`${add}\n${mod}`);
	assert.ok(sources['test/new-suite.mjs']?.includes('../lib/a.js'), '⑨fork 新增的测试要能从 diff 还原');
	assert.ok(sources['test/check-fork-pr-gate.mjs']?.includes('../lib/b.js'), '⑨改动测试的新增引用要能看到');
	const r = gateDecision(fork([
		{ path: 'lib/a.js' }, { path: 'lib/b.js' }, { path: 'test/new-suite.mjs' },
	]), CI_GREEN, realChain, sources);
	assert.equal(r.code, 1, '⑨test/new-suite 未登记，仍要拦');
	assert.ok(!r.report.includes('没有引用'), `⑨不能误报「没有引用」：${r.report}`);
	console.log('✓ ⑨ 测试源码取自 PR head，新增文件与新增引用都能认');
}

console.log('\nfork-pr-gate ok');
