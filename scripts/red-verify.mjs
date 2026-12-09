#!/usr/bin/env node
/**
 * 红验证一条命令：打补丁 → 跑测试（必须红）→ 一定还原并校验 SHA。
 *
 * 为什么要有这个：
 *   手工红验证是「safe-patch 改文件 → 跑测试 → 人眼看红 → 还原」。
 *   最容易出的事故是**忘了还原**：修复还留在工作区，人却以为已经撤回。
 *   这个脚本把「还原」放进 finally + 信号处理 + exit 兜底，并在写回后
 *   用 SHA-256 校验「还原后的文件 == 备份」，不一致就大声报错。
 *
 * 用法：
 *   node scripts/red-verify.mjs --file lib/foo.js \
 *     --replace "OLD=>NEW" [--replace "OLD2=>NEW2" ...] \
 *     --run "node test/foo.mjs"
 *
 *   node scripts/red-verify.mjs --file lib/foo.js --replace-file pair.json --run "..."
 *      pair.json = [{ "old": "...", "new": "..." }, ...]
 *      OLD/NEW 含特殊字符（引号、反斜杠、=>）时用这个，避开 shell 转义坑。
 *
 * 语义：
 *   · 每个 old 必须在「当前内容」里恰好命中 1 次（0 次或多次都报错）；
 *   · 替换后允许语法错误（这本身就是红的一种）；
 *   · 测试命令必须退出非 0，退出 0 = 红验证失败（守卫没抓住）；
 *   · 测试命令若在运行期间改动目标文件，同样报错（还原后内容被污染）。
 *
 * 零依赖，只用 Node 内置模块。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const USAGE = `用法：
  node scripts/red-verify.mjs --file <文件> --replace "OLD=>NEW" [--replace ...] --run "<测试命令>"
  node scripts/red-verify.mjs --file <文件> --replace-file <pair.json> --run "<测试命令>"

  --replace      精确字符串替换，可重复；OLD 与 NEW 以第一个 "=>" 分隔
  --replace-file JSON 数组 [{old,new}]，避免 shell 转义坑（与 --replace 可混用）
  --run          要跑的测试命令，必须退出非 0 才算红验证成功`;

class CliError extends Error {}

function bad(msg) {
	throw new CliError(msg);
}

function sha256(text) {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

function brief(text, max = 60) {
	const oneLine = String(text).replace(/\s+/g, ' ');
	return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function parseReplace(value) {
	if (value === undefined) bad('--replace 缺少值');
	const at = value.indexOf('=>');
	if (at === -1) bad(`--replace 需要 "OLD=>NEW" 形式，收到：${brief(value)}`);
	const old = value.slice(0, at);
	const next = value.slice(at + 2);
	if (old === '') bad('--replace 的 OLD 不能为空');
	return { old, new: next };
}

function loadReplaceFile(path) {
	let raw;
	try {
		raw = readFileSync(path, 'utf8');
	} catch (err) {
		bad(`读不到 --replace-file ${path}：${err.message}`);
	}
	let pairs;
	try {
		pairs = JSON.parse(raw);
	} catch (err) {
		bad(`--replace-file ${path} 不是合法 JSON：${err.message}`);
	}
	if (!Array.isArray(pairs)) bad(`--replace-file ${path} 必须是数组`);
	return pairs.map((pair, i) => {
		if (pair === null || typeof pair !== 'object') bad(`--replace-file 第 ${i + 1} 项不是对象`);
		if (typeof pair.old !== 'string' || pair.old === '') bad(`--replace-file 第 ${i + 1} 项缺少非空 old`);
		if (typeof pair.new !== 'string') bad(`--replace-file 第 ${i + 1} 项缺少 new`);
		return { old: pair.old, new: pair.new };
	});
}

function parseArgs(argv) {
	const opts = { file: null, run: null, replacements: [] };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--help' || arg === '-h') {
			console.log(USAGE);
			process.exit(0);
		} else if (arg === '--file') {
			opts.file = argv[i + 1];
			i += 1;
			if (opts.file === undefined) bad('--file 缺少值');
		} else if (arg === '--run') {
			opts.run = argv[i + 1];
			i += 1;
			if (opts.run === undefined) bad('--run 缺少值');
		} else if (arg === '--replace') {
			opts.replacements.push(parseReplace(argv[i + 1]));
			i += 1;
		} else if (arg === '--replace-file') {
			const path = argv[i + 1];
			i += 1;
			if (path === undefined) bad('--replace-file 缺少值');
			opts.replacements.push(...loadReplaceFile(path));
		} else {
			bad(`未知参数：${arg}`);
		}
	}
	if (!opts.file) bad('缺少 --file');
	if (!opts.run) bad('缺少 --run');
	if (opts.replacements.length === 0) bad('至少要有一处替换（--replace / --replace-file）');
	return opts;
}

// 还原状态：写在模块级，好让 SIGINT / exit 兜底也能拿到。
let state = null;

function restoreNow() {
	if (!state || !state.wrote || state.restored) return;
	writeFileSync(state.file, state.original, 'utf8');
	const back = readFileSync(state.file, 'utf8');
	if (sha256(back) !== state.originalSha) {
		throw new Error(`还原后内容与备份不一致：${state.file}`);
	}
	state.restored = true;
}

function main() {
	const opts = parseArgs(process.argv.slice(2));

	let original;
	try {
		original = readFileSync(opts.file, 'utf8');
	} catch (err) {
		bad(`读不到 ${opts.file}：${err.message}`);
	}

	// 先算好补丁内容，任何一处命中数不对都在写盘前报错。
	let patched = original;
	for (const { old, new: next } of opts.replacements) {
		const count = patched.split(old).length - 1;
		if (count === 0) bad(`${opts.file} 里找不到替换目标（0 次命中）：${brief(old)}`);
		if (count > 1) bad(`${opts.file} 里替换目标命中 ${count} 次（需要恰好 1 次）：${brief(old)}`);
		patched = patched.replace(old, next);
	}

	state = {
		file: opts.file,
		original,
		originalSha: sha256(original),
		patchedSha: sha256(patched),
		wrote: false,
		restored: false
	};

	let outcome = null; // 'red' | 'green' | 'polluted'
	try {
		writeFileSync(opts.file, patched, 'utf8');
		state.wrote = true;

		const result = spawnSync(opts.run, { shell: true, stdio: 'inherit' });
		if (result.error) throw new Error(`测试命令无法执行：${result.error.message}`);

		// 测试命令可能偷偷改文件：先比对「跑完后的内容」与「我们写进去的内容」。
		const after = readFileSync(opts.file, 'utf8');
		if (sha256(after) !== state.patchedSha) {
			outcome = 'polluted';
		} else if (result.status === 0) {
			outcome = 'green';
		} else {
			outcome = 'red';
		}
	} finally {
		try {
			restoreNow();
			if (state.wrote) console.log(`↩ 已还原 ${opts.file}（SHA-256 与备份一致）`);
		} catch (err) {
			console.error(`✗ 还原失败：${err.message}`);
			console.error(`  请立即检查 ${opts.file} —— 修复可能还留在工作区！`);
			process.exitCode = 1;
		}
	}

	if (process.exitCode === 1) return;
	if (outcome === 'red') {
		console.log(`✓ 红验证通过：回退后测试红在 ${opts.run}`);
	} else if (outcome === 'green') {
		console.error(`✗ 红验证失败：守卫没抓住 —— 替换后测试仍然通过（退出码 0）：${opts.run}`);
		process.exitCode = 1;
	} else if (outcome === 'polluted') {
		console.error(`✗ 还原后内容被污染：测试命令运行期间修改了 ${opts.file}`);
		process.exitCode = 1;
	}
}

// 信号与进程退出兜底：即使 finally 没跑到（Ctrl+C / 内部 process.exit），也尽力还原。
for (const signal of ['SIGINT', 'SIGTERM']) {
	process.on(signal, () => {
		try {
			restoreNow();
		} catch (err) {
			console.error(`✗ 还原失败：${err.message}`);
		}
		console.error(`✗ 收到 ${signal}，已尝试还原 ${state ? state.file : '(无改动)'}`);
		process.exit(130);
	});
}
process.on('exit', () => {
	try {
		restoreNow();
	} catch {
		/* 退出阶段无法再补救；正常路径的还原失败已在 finally 里报过 */
	}
});

try {
	main();
} catch (err) {
	console.error(`✗ ${err.message}`);
	process.exitCode = 1;
}