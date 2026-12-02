/**
 * 「改了这些文件 ⇒ 该跑哪些套件」的纯映射器。
 *
 * 为什么要有（2026-12-02 盘点）：改 1 个文件要跑 288 个 .mjs（真套件 270 个，
 * 并行 4 约 120~160 秒）。没有"按改动挑套件"的能力，Agent 每轮只能二选一：
 * 要么全量（慢到不想跑），要么手写 --only（容易漏）。这才是「能自行验证」的真缺口。
 *
 * 映射规则（**宁可多跑，绝不漏跑**）：
 *   ① 改动文件是 `test/x.mjs` ⇒ 直接跑它自己；
 *   ② 改动文件在 `lib/` 或 `scripts/` ⇒ 跑**源码里出现过它名字**的任何 `test/*.mjs`
 *      （import 路径 / 字符串引用 / 注释里提到都算 —— 宽匹配是刻意的，见下）；
 *   ③ 改动文件在其它位置（README / package.json / CI 配置…）⇒ **退回全量**；
 *   ④ 一条映射都算不出来 ⇒ **退回全量**，并明说原因（不静默跑 0 个）。
 *
 * 为什么用「文件名出现在文本里」而不是精确解析 import：
 *   本项目大量测试是通过 `handleV07Route({...})` / 手搓 `this` / 假对象间接打到
 *   某个模块的（AGENTS.md 记了 6 次「接线零覆盖」），精确 import 图会漏掉这些。
 *   误报代价 = 多跑几个套件；漏报代价 = 假绿。方向必须偏向多跑。
 *
 * ⚠️ 边界：`test/parallel.mjs` 用 `--changed` 时会跳过 chromium 批（默认行为不变），
 *   所以**真启浏览器的套件不会因为 --changed 被带进来**。要跑它们仍用 `--all`。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** 这些目录里的改动，才可能算出精确映射；其余一律退回全量。 */
export const MAPPABLE_PREFIXES = ['lib/', 'scripts/', 'test/'];

/**
 * 从「改动文件列表」算出该跑的套件。
 *
 * @param {string[]} changed   改动文件（仓库相对路径，正斜杠）
 * @param {object} ctx
 * @param {string[]} ctx.suites  全部候选套件（`test/x.mjs` 形式）
 * @param {(file: string) => string} ctx.read  读文件内容（测试注入，避免真读盘）
 * @returns {{ suites: string[], reason: string, full: boolean }}
 */
export function suitesForChanges(changed, { suites, read }) {
	const files = (Array.isArray(changed) ? changed : []).map((f) => String(f).replace(/\\/g, '/')).filter(Boolean);
	if (files.length === 0) return { suites: [], reason: '没有改动文件', full: true };

	// ③ 有任何一个改动不在可映射范围 ⇒ 全量（配置/文档改动可能影响所有套件的运行条件）
	const unmappable = files.filter((f) => !MAPPABLE_PREFIXES.some((p) => f.startsWith(p)));
	if (unmappable.length > 0) {
		return { suites: [], reason: `有 ${unmappable.length} 个文件不在 lib/scripts/test，无法精确映射：${unmappable.slice(0, 3).join(', ')}`, full: true };
	}

	const picked = new Set();
	const notes = [];
	const missed = [];

	for (const f of files) {
		// ① 改的就是套件本身
		if (suites.includes(f)) {
			picked.add(f);
			continue;
		}
		// ② lib/ 或 scripts/ 里的模块：找提到它名字的套件
		const base = f.split('/').pop() ?? '';
		if (base === '') continue;
		const stem = base.replace(/\.(mjs|js)$/, '');
		let hit = 0;
		for (const s of suites) {
			if (picked.has(s)) continue;
			let src = '';
			// 读不到就跳过这个套件 —— 这会让它被算成「没引用」⇒ 少跑一个套件（假阴性的方向，
			// 与文件头「宁可多跑绝不漏跑」相反）。但这里没有安全的替代动作：
			// 报错会让整次 --changed 挂掉，而读不到通常是文件刚被删/改名。
			// 折中：记进 notes，由 suitesForChanges 在 reason 里透出，人能看到「有几个没读到」。
			try { src = read(s); } catch { missed.push(s); continue; }
			// 宽匹配：文件名或去扩展名的词干出现在测试源码里就算（见文件头「为什么」）
			if (src.includes(base) || src.includes(stem)) {
				picked.add(s);
				hit += 1;
			}
		}
		if (hit === 0) notes.push(`${f} 没有任何套件引用`);
	}

	// ④ 算不出来 ⇒ 全量
	if (picked.size === 0) {
		return { suites: [], reason: `改动文件都没被任何套件引用（${notes.join('；') || '未知'}），退回全量`, full: true };
	}

	const reason = [`改了 ${files.length} 个文件，命中 ${picked.size}/${suites.length} 个套件`];
	if (notes.length > 0) reason.push(`未命中：${notes.join('；')}`);
	// 有套件读不到时必须显式说出来：那是假阴性的唯一来源，静默掉就等于悄悄少跑。
	if (missed.length > 0) reason.push(`⚠️ ${missed.length} 个套件读不到源码（可能少跑）：${missed.slice(0, 3).join(', ')}`);
	return { suites: [...picked].sort(), reason: reason.join('；'), full: false, missed };
}

/**
 * 解析 `git status --porcelain -uall` 的输出，得到「改动到的文件」。
 *
 * 抽成导出函数是为了**能被测试直接打**：之前的写法把这个逻辑内联在
 * `parallel.mjs` 的 `--changed` 分支里，测试只能复制一份 —— 复制版逻辑
 * 正是本项目反复踩的坑（改实现后测试照样绿）。现在只有这一份。
 *
 * 四个必须处理的情形（2026-12-02 独立审查逐个实跑）：
 *   · 重命名 `RM a -> b` ⇒ 箭头两侧都要，不能整条当路径；
 *   · 路径含空格/中文 ⇒ git 会加引号，必须去掉否则 `startsWith('lib/')` 失败；
 *   · 删除 ` D x` ⇒ 2 字符状态 + 1 空格 = `slice(3)` 恰好对；
 *   · 未跟踪目录 ⇒ 调用方必须传 `-uall` 才展开成文件（否则只拿到目录名，被静默丢弃）。
 *
 * @param {string} out
 * @returns {string[]}
 */
export function parsePorcelainPaths(out) {
	const unquote = (s) => {
		const t = s.trim();
		if (!(t.startsWith('"') && t.endsWith('"'))) return t;
		try { return JSON.parse(t); } catch { return t.slice(1, -1); }
	};
	const paths = [];
	for (const line of String(out ?? '').split('\n')) {
		if (line.trim() === '') continue;
		const raw = line.slice(3).trim();
		if (raw === '') continue;
		for (const one of raw.split(' -> ')) {
			const clean = unquote(one);
			if (clean !== '') paths.push(clean);
		}
	}
	return paths;
}

/** 从 package.json 的 test 脚本解析套件清单（与 parallel.mjs 同一规则）。 */
export function suitesFromPackageJson(root, readFile = (p) => readFileSync(p, 'utf8')) {
	const script = JSON.parse(readFile(join(root, 'package.json'))).scripts.test;
	return [...script.matchAll(/node\s+(test\/[\w.-]+\.mjs)/g)].map((m) => m[1]);
}

/** 列出 test/ 下磁盘上的全部 .mjs（用于校验映射器没漏掉新文件）。 */
export function suitesOnDisk(root) {
	return readdirSync(join(root, 'test')).filter((f) => f.endsWith('.mjs')).map((f) => `test/${f}`).sort();
}