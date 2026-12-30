/**
 * CI 工作流三条不变量 —— 都是「改的时候觉得对、跑起来才发现错」的地方。
 *
 * 为什么要有这个检查（2026-12-04）：
 *   上一轮（#303）把 4 个 Chromium 套件挪进独立 job，留下三个洞，
 *   每一个都不会让 CI 变红 —— 只会让 wall-clock 悄悄变长、或者让 PR 卡住：
 *
 *   ① **concurrency 挂在 job 级**：连推 PR 时只有 npm-test 被取消，
 *      chromium / merge-gate 照旧跑完 ⇒ 白跑 4 个 Chromium。
 *   ② **chromium 没有「纯文档跳过」判断**：只改 README 的 PR 也要开 4 个浏览器。
 *   ③ **merge-gate 把 skipped 当失败**：②一加上，纯文档 PR 的 chromium 就是 skipped，
 *      而 merge-gate 只认 success ⇒ 必需 check 永远红，PR 彻底合不进去。
 *
 *   ⇒ 凡「跳过某一步」，都要回头看**下游谁在消费它的 result**。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseUndefDiagnostics } from '../scripts/check-no-undef.mjs';
import { collectSyntaxTargets } from '../scripts/check-syntax.mjs';
import { FAST_GATES } from '../scripts/check-gates.mjs';

const root = join(import.meta.dirname, '..');
const wf = readFileSync(join(root, '.github', 'workflows', 'test.yml'), 'utf8');

// ① concurrency 必须在 workflow 级（顶层缩进），不能挂在 job 下面
assert.ok(
	/^concurrency:$/m.test(wf),
	'concurrency 不在 workflow 顶层 —— 挂 job 级时只取消那一个 job，' +
		'chromium / merge-gate 照旧跑完（连推 PR 时白跑 4 个 Chromium）'
);
assert.ok(
	!/^ {4}concurrency:$/m.test(wf),
	'有 job 级的 concurrency —— 必须挪到 workflow 级，否则其余 job 不会被取消'
);
// main 永不取消：cancel-in-progress 必须依赖事件类型
assert.ok(
	/cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/.test(wf),
	"cancel-in-progress 必须是 `${{ github.event_name == 'pull_request' }}` —— " +
		'main 上每个提交都要完整跑过，不能被后一个成功提交盖掉'
);

// ② chromium job 必须有「纯文档改动」判断，且跑测试那步要认它
const chromium = wf.match(/\n  chromium:\n([\s\S]*?)(?=\n  [a-z][a-z-]*:\n)/);
assert.ok(chromium, '找不到 chromium job');
const chromiumBody = chromium[1];
assert.ok(
	/id: docs/.test(chromiumBody),
	'chromium job 没有「纯文档改动」判断 —— 只改 md 的 PR 也要开 4 个 Chromium'
);
assert.ok(
	/steps\.docs\.outputs\.only != '1'/.test(chromiumBody),
	'chromium 跑测试那一步没有 `if: steps.docs.outputs.only != \'1\'` —— 判断算出来了却没用'
);

// ③ merge-gate 必须接受 skipped（纯文档 PR 的 chromium 就是 skipped）
const gate = wf.match(/\n  merge-gate:\n([\s\S]*)$/);
assert.ok(gate, '找不到 merge-gate job');
const gateBody = gate[1];
// 抓「当成通过」的那个 case 分支：`<状态们>) CH_OK=1`
const okBranch = gateBody.match(/^\s*([a-z|\s]+)\)\s*CH_OK=1\s*;;?/m);
assert.ok(okBranch, 'merge-gate 里找不到「判定通过」的 case 分支（形如 `success|skipped) CH_OK=1 ;;`）');
const okStates = okBranch[1].split('|').map((s) => s.trim()).filter(Boolean);

// ③ skipped 必须在放行名单里 —— 纯文档 PR 的 chromium 就是 skipped
assert.ok(
	okStates.includes('skipped'),
	`merge-gate 的通过分支是「${okStates.join('|')}」，不含 skipped —— ` +
		'纯文档 PR 的 chromium 是 skipped，必需 check 会永远红，PR 合不进去'
);
assert.ok(
	okStates.includes('success'),
	`merge-gate 的通过分支是「${okStates.join('|')}」，不含 success`
);

// ④ 但不能放宽成「除了 failure 都算过」：cancelled 必须拦下
//    （被取消的 run 没有真的验过代码，放过去等于让任意 PR 靠取消混进来）
for (const mustFail of ['cancelled', 'failure']) {
	assert.ok(
		!okStates.includes(mustFail),
		`merge-gate 把 ${mustFail} 也算通过了（通过分支是「${okStates.join('|')}」）—— ` +
			'被取消 / 失败的 run 必须拦下'
	);
}

// ⑤ 新增增量与静态门禁不得退化：pr-diff-hygiene 须覆盖 push、new-export-gate 须带 --strict、check-no-undef 须接入
const npmTest = wf.match(/\n  npm-test:\n([\s\S]*?)(?=\n  chromium:\n)/);
assert.ok(npmTest, '找不到 npm-test job');
const npmTestBody = npmTest[1];

const hygieneStep = npmTestBody.match(/      - name: PR 增量卫生[\s\S]*?(?=\n      - name: |\n  [a-z])/);
assert.ok(hygieneStep, 'npm-test 里找不到 PR 增量卫生步骤');
assert.match(
	hygieneStep[0],
	/github\.event_name == 'push'/,
	'PR 增量卫生必须同时在 push 到 main 时执行（不能只限制在 pull_request）'
);
assert.match(
	hygieneStep[0],
	/github\.event\.before/,
	'push 事件下的 PR 增量卫生必须使用 github.event.before 作为对比基准'
);

assert.match(
	npmTestBody,
	/node scripts\/new-export-gate\.mjs[^\n]*--strict/,
	'CI 中的 new-export-gate 必须启用 --strict 硬闸'
);
assert.match(
	npmTestBody,
	/node scripts\/check-no-undef\.mjs/,
	'CI 的 npm-test 必须运行 scripts/check-no-undef.mjs'
);
assert.match(
	npmTestBody,
	/node scripts\/check-gates\.mjs/,
	'CI 快速闸必须运行 scripts/check-gates.mjs（聚合全部静态与结构门禁）'
);
for (const mustGate of [
	'scripts/check-syntax.mjs',
	'test/client-lint.mjs',
	'test/check-test-chain.mjs',
	'test/check-route-guard.mjs',
	'test/check-client-imports.mjs',
	'test/check-schemastery-contract.mjs',
	'test/check-import-cycles.mjs',
	'test/check-file-size-budget.mjs',
	'test/check-silent-catch.mjs',
	'test/check-unhandled-void.mjs',
	'test/check-dep-methods.mjs',
	'test/check-tsconfig-ts-check.mjs',
	'test/check-channel-enum.mjs'
]) {
	assert.ok(FAST_GATES.includes(mustGate), `scripts/check-gates.mjs 必须包含 ${mustGate}`);
}
{
	const targets = collectSyntaxTargets(root);
	assert.ok(targets.includes('lib/gateway/host-compat.js'), '递归语法检查必须覆盖 lib/gateway/ 子目录');
	assert.ok(targets.includes('wechat/adapter.mjs'), '递归语法检查必须覆盖 wechat/ 目录');
	assert.ok(targets.includes('scripts/check-syntax.mjs'), '递归语法检查必须覆盖受跟踪 scripts/');
}

// check-no-undef 诊断过滤单元测试
{
	const sample = [
		'lib/a.js(10,5): error TS2304: Cannot find name \'FOO\'.',
		'lib/b.js(20,3): error TS2552: Cannot find name \'bar\'. Did you mean \'baz\'?',
		'lib/c.js(30,1): error TS2339: Property \'x\' does not exist on type \'y\'.',
		'lib/d.js(40,1): error TS2554: Expected 1 arguments, but got 2.'
	].join('\n');
	assert.deepEqual(
		parseUndefDiagnostics(sample),
		[
			'lib/a.js(10,5): error TS2304: Cannot find name \'FOO\'.',
			'lib/b.js(20,3): error TS2552: Cannot find name \'bar\'. Did you mean \'baz\'?'
		],
		'parseUndefDiagnostics 应只筛选 TS2304 / TS2552，忽略无关 TS 类型报错'
	);
}

// ⑥ 静态门禁既要进本地链也要进 CI（2026-12-10 接线）：
//    脚本存在 ≠ 防线存在。check-no-undef 曾在 CI 跑却不在 npm test 链，
//    typecheck 曾在 package.json 里却不在任何 workflow。
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
assert.match(
	pkg.scripts.test,
	/node scripts\/check-no-undef\.mjs/,
	'package.json 的 test 链必须含 node scripts/check-no-undef.mjs —— 否则本地跑 npm test 撞不上未定义引用'
);
assert.equal(
	pkg.scripts['check:fast'],
	'node scripts/check-gates.mjs',
	'package.json 必须提供 check:fast 聚合快速闸命令，与 CI 快速闸一致'
);
assert.match(
	npmTestBody,
	/^\s*run: npm run typecheck\s*$/m,
	'CI 的 npm-test 必须运行 npm run typecheck —— 否则类型回退无闸'
);

// ⑦ release.yml 不变量：verify 只读与 publish 写权限分离、publish 不取消进行中任务、RELEASE_VER 走 env
const relWf = readFileSync(join(root, '.github', 'workflows', 'release.yml'), 'utf8');
assert.match(relWf, /\n  verify:\n/, 'release.yml 必须拆分只读 verify job');
assert.match(relWf, /\n  publish:\n[\s\S]*?needs:\s*verify/, 'release.yml 的 publish job 必须依赖 verify');
assert.match(relWf, /\n  publish:\n[\s\S]*?cancel-in-progress:\s*false/, 'release.yml 的 publish job 必须设置 cancel-in-progress: false，防止发版中途取消');
assert.doesNotMatch(relWf, /VER='\$\{\{\s*steps\.v\.outputs\.ver\s*\}\}'/, 'release.yml 不得直接把 workflow output 拼进 bash 引号');

// ⑧ stable-channel.yml 不变量：只读权限、无 pull_request 触发、串行 concurrency、独立 Environment、失败摘要
const stWf = readFileSync(join(root, '.github', 'workflows', 'stable-channel.yml'), 'utf8');
assert.doesNotMatch(stWf, /contents:\s*write/, 'stable-channel.yml 不得持有 contents: write');
assert.doesNotMatch(stWf, /\bpull_request:/, 'stable-channel.yml 不得挂在 pull_request 触发器下');
assert.match(stWf, /^concurrency:/m, 'stable-channel.yml 必须配置 workflow 级 concurrency');
assert.match(stWf, /environment:\s*npm-stable-tag/, 'stable-channel.yml 必须隔离 NPM_TOKEN 至独立 Environment');
assert.match(stWf, /if:\s*failure\(\)/, 'stable-channel.yml 必须有失败摘要告警步骤');
assert.match(stWf, /VERSION_INPUT:\s*\$\{\{\s*github\.event\.inputs\.version\s*\}\}/, 'stable-channel.yml 手动输入必须通过 env 传递');

console.log('✓ CI 工作流不变量（test.yml / release.yml / stable-channel.yml）全部通过');