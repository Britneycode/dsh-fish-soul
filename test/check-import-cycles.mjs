/**
 * 循环依赖检查 —— lib 内部模块的 import 图不能有环。
 *
 * 为什么要有这条（2026-11-30 盘点发现）：
 *   项目有 100+ 个 lib 模块，互相 import 的分层（gateway-* / douyin-* / channels/*）
 *   全靠人肉维护。一旦引入环，症状是**运行时的 `Cannot access 'X' before initialization`
 *   （TDZ）**，而不是 import 时报错 —— 报错点离真正的环很远，排查成本极高。
 *   2026-11-18 那轮抖音模块化就专门防过「循环依赖」和「注入时机 TDZ」，
 *   但那是靠人也靠运气，没有机器守着。
 *
 * 判据：把 lib 下所有非 client 模块的相对 import 建成有向图，用 Tarjan 求强连通分量。
 *   任何一个分量 > 1 个模块 = 有环 ⇒ 红，并打出环上的路径。
 *
 * 为什么排除 client*.js：它们是浏览器侧分块（React external），由宿主按需加载，
 *   与宿主模块不在同一个模块图里；`check-client-imports` 已单独守它们的边界。
 *
 * 排除 vendor/：第三方原样搬进来的桥（`lib/channels/vendor/douyin-bridge/`），
 *   它的内部结构不该由我们重构。
 *
 * 新增模块时不需要改这个文件 —— 它扫全目录。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const libDir = join(root, 'lib');

/** 收集要检查的模块（相对仓库根的 posix 路径）。 */
function collectModules(dir, out = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			// vendor 是第三方原样搬进来的，不参与重构约束
			if (entry.name === 'vendor') continue;
			collectModules(full, out);
			continue;
		}
		if (!/\.(js|mjs)$/.test(entry.name)) continue;
		// client 分块是浏览器侧，和宿主不在同一个模块图
		if (/^client(\..+)?\.js$/.test(entry.name)) continue;
		out.push(full);
	}
	return out;
}

/** 从源码里抽相对 import 的绝对路径。 */
function importsOf(file, moduleSet) {
	const src = readFileSync(file, 'utf8');
	const deps = new Set();
	// 静态 import（含多行 import { ... } from '...'）
	for (const m of src.matchAll(/^\s*import\s[\s\S]*?from\s+['"](\.[^'"]+)['"]/gm)) {
		const target = resolve(dirname(file), m[1]);
		if (moduleSet.has(target)) deps.add(target);
	}
	// 动态 import('...')
	for (const m of src.matchAll(/\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
		const target = resolve(dirname(file), m[1]);
		if (moduleSet.has(target)) deps.add(target);
	}
	return deps;
}

/** Tarjan 强连通分量。返回所有 size > 1 的分量（= 环）。 */
function findCycles(nodes, graph) {
	let counter = 0;
	const index = new Map();
	const low = new Map();
	const stack = [];
	const onStack = new Set();
	const cycles = [];

	const visit = (v) => {
		index.set(v, counter);
		low.set(v, counter);
		counter += 1;
		stack.push(v);
		onStack.add(v);

		for (const w of graph.get(v) ?? []) {
			if (!index.has(w)) {
				visit(w);
				low.set(v, Math.min(low.get(v), low.get(w)));
			} else if (onStack.has(w)) {
				low.set(v, Math.min(low.get(v), index.get(w)));
			}
		}

		if (low.get(v) === index.get(v)) {
			const component = [];
			let w;
			do {
				w = stack.pop();
				onStack.delete(w);
				component.push(w);
			} while (w !== v);
			if (component.length > 1) cycles.push(component);
		}
	};

	for (const node of nodes) if (!index.has(node)) visit(node);
	return cycles;
}

/** 把环里的模块排成一条可读的路径（A → B → A）。 */
function describeCycle(component, graph) {
	const files = component.map((f) => relative(root, f).split('\\').join('/')).sort();
	const start = files[0];
	const order = [start];
	const seen = new Set(order);
	let cur = start;
	for (let guard = 0; guard < component.length; guard += 1) {
		const nexts = [...(graph.get(join(root, cur)) ?? [])]
			.map((f) => relative(root, f).split('\\').join('/'))
			.filter((f) => component.map((c) => relative(root, c).split('\\').join('/')).includes(f));
		const next = nexts.find((n) => !seen.has(n)) ?? nexts[0];
		if (!next) break;
		order.push(next);
		if (next === start) break;
		seen.add(next);
		cur = next;
	}
	if (order[order.length - 1] !== start) order.push(start);
	return order.join(' → ');
}

const modules = [...collectModules(libDir), ...collectModules(join(root, 'wechat'))];
const moduleSet = new Set(modules);
const graph = new Map(modules.map((f) => [f, importsOf(f, moduleSet)]));
const cycles = findCycles(modules, graph);

assert.deepEqual(
	cycles.map((c) => describeCycle(c, graph)),
	[],
	`lib 内部出现循环依赖（运行时会以 TDZ 报错，报错点离环很远）：\n${cycles.map((c) => `  ${describeCycle(c, graph)}`).join('\n')}\n`
	+ '修法：把环两侧共用的部分抽到一个更底层的模块（如 gateway-util.js / douyin-pure.js），让依赖变成单向。',
);

const edgeCount = [...graph.values()].reduce((n, s) => n + s.size, 0);
console.log(`✓ 循环依赖检查：${modules.length} 个模块 / ${edgeCount} 条内部 import，无环`);
