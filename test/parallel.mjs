// CI 并行测试 runner：把 package.json 里串行 `node test/x && node test/y` 的全部套件
// 拆成 N 个并行进程跑。所有测试都用 listen(0) 随机端口 + mkdtemp 临时目录，互不干扰（已核实）。
// 用法：node test/parallel.mjs [并发数] [--only <regex>] [--skip <regex>] [--all]
//   并发数取位置参数，默认 4（GitHub ubuntu-latest 是 4 vCPU）
//   --only 只跑文件名匹配的；--skip 跳过文件名匹配的（两个都传 = 先 only 再 skip）
//
// 🔴 默认排除 test/chromium-suites.json 里那批「真启 Chromium」的套件：
//    它们和长任务挤在同一并行批会抢满 4 vCPU ⇒ Chromium 冷启动超时 ⇒
//    报「CDP 端口没响应」（不是断言失败，最难一眼认出来）。
//    要连它们一起并行跑（不推荐）加 --all；自己传了 --skip 就以你的为准。
// 失败任何一个立刻退出非 0，并打出失败套件名。
//   --changed [<base>] 只跑受改动影响的套件（默认比 origin/main，其次 main）。
//     🔴 这是**本地加速**用的，不进 CI：映射算不出来时它会退回全量并明说。
//     映射规则见 test/affected-suites.mjs（宁可多跑，绝不漏跑）。
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chromiumSkipPattern } from './chromium-suites.mjs';
import { parsePorcelainPaths, suitesForChanges } from './affected-suites.mjs';

// 从 package.json 的 test 脚本解析出测试文件列表，保证「不减少必要测试项」
const script = JSON.parse(readFileSync('package.json', 'utf8')).scripts.test;
let files = [...script.matchAll(/node\s+(test\/[\w.-]+\.mjs)/g)].map((m) => m[1]);
if (files.length === 0) { console.error('没从 package.json 解析出测试文件'); process.exit(1); }

const argv = process.argv.slice(2);
// 位置参数不该把 --changed / --only / --skip / --env 的**值**当成并发数（那是路径或正则）
const VALUE_FLAGS = new Set(['--changed', '--only', '--skip', '--env']);
const positional = [];
for (let i = 0; i < argv.length; i += 1) {
	if (VALUE_FLAGS.has(argv[i])) { i += 1; continue; }
	if (argv[i].startsWith('--')) continue;
	positional.push(argv[i]);
}
const CONC = Math.max(1, Number(positional[0]) || 4);
const optVal = (name) => {
	const i = argv.indexOf(name);
	return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};
let onlyRe = null, skipRe = null;
const runAll = argv.includes('--all');

// --changed：按 git 改动挑套件。取值规则：`--changed` 后面跟的不是 --xxx 就当 base。
const changedIdx = argv.indexOf('--changed');
const CHANGED = changedIdx >= 0;
const changedBase = CHANGED && argv[changedIdx + 1] && !argv[changedIdx + 1].startsWith('--') ? argv[changedIdx + 1] : null;

if (CHANGED) {
	const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
	/** 取 base：显式 > origin/main > main > HEAD（浅克隆兜底）。 */
	const resolveBase = () => {
		if (changedBase) return changedBase;
		for (const c of ['origin/main', 'main']) {
			try { git('rev-parse', '--verify', '--quiet', c); return c; } catch { /* 试下一个 */ }
		}
		return 'HEAD';
	};
	let base = resolveBase();
	let changed = [];
	try {
		// 工作区 + 已暂存 + 相对 base 的提交，三类都算「改动」
		const committed = git('diff', '--name-only', `${base}...HEAD`);
		// porcelain 的四种坑（重命名 / 引号 / 未跟踪目录 / 删除）全在 parsePorcelainPaths 里处理，
		// 那个函数是导出的、有自己的一套测试（test/affected-suites-test.mjs）——
		// 不在这里内联，免得测试只能复制一份逻辑（本项目的老坑）。
		const working = parsePorcelainPaths(git('status', '--porcelain', '-uall'));
		changed = [...new Set([...committed.split('\n'), ...working].map((s) => s.trim()).filter(Boolean))];
	} catch {
		console.log(`⚠️ --changed 取不到改动（base=${base}），退回全量`);
		changed = [];
	}
	const map = suitesForChanges(changed, { suites: files, read: (f) => readFileSync(f, 'utf8') });
	console.log(`--changed（base=${base}）：${map.reason}`);
	if (map.full) {
		console.log('  ⇒ 退回全量（不走--only，跑 package.json 里全部套件）');
	} else {
		if (map.suites.length === 0) { console.error('映射结果为空，退回全量'); }
		else files = map.suites;
	}
}
try {
	const only = optVal('--only');
	if (only !== null) onlyRe = new RegExp(only);
	const skip = optVal('--skip');
	// 真启 Chromium 的套件默认排除（名单在 chromium-suites.json）。
	// ⚠️ 排除必须与 --only **叠加**，不能二选一：`npm run test:douyin` 传的是
	//    `--only douyin`，会把 douyin-browser / music / video-driver / wave12-fixes
	//    全选进并行批 —— 那正是这批套件要避开的情形。
	// 显式 --skip 与名单求并集（CI 就是这么传的，行为不变）；--all 整个关掉排除。
	skipRe = runAll
		? null
		: new RegExp(skip !== null ? `(?:${skip})|(?:${chromiumSkipPattern()})` : chromiumSkipPattern());
} catch (e) { console.error(`正则不合法：${e.message}`); process.exit(1); }
if (onlyRe !== null) files = files.filter((f) => onlyRe.test(f));
if (skipRe !== null) files = files.filter((f) => !skipRe.test(f));
if (files.length === 0) { console.error('过滤后没有要跑的套件'); process.exit(1); }
console.log(`并行跑 ${files.length} 个套件，并发 ${CONC}`);

let failed = null;
let idx = 0;
async function worker(id) {
	while (idx < files.length && !failed) {
		const f = files[idx++];
		const t = Date.now();
		const code = await new Promise((res) => {
			const p = spawn('node', [f], { stdio: ['ignore', 'pipe', 'pipe'] });
			let out = '';
			p.stdout.on('data', (d) => (out += d));
			p.stderr.on('data', (d) => (out += d));
			p.on('close', (c) => { if (c !== 0) process.stdout.write(out); res(c); });
		});
		const s = ((Date.now() - t) / 1000).toFixed(1);
		if (code !== 0) { failed = f; console.error(`✗ ${f} (${s}s) exit=${code}`); break; }
		console.log(`✓ ${f} (${s}s)`);
	}
}
await Promise.all(Array.from({ length: CONC }, (_, i) => worker(i)));
if (failed) { console.error(`\n失败：${failed}`); process.exit(1); }
console.log(`\n全部 ${files.length} 个套件通过`);
