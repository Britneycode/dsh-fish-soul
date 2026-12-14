// 已归档会话列表：显示总数 + 能翻到第 30 条以后（#415 ④）。
//
// 🔴 为什么不用 grep 源码断言面板内容：#267 的教训 —— 名字在文件里 ≠ 在作用域里，
//    grep「已归档」全绿的时候那一行可能正被 slice(0, 30) 砍掉，用户照样看不到第 31 条。
//    这里在 vm 里跑**真 client.js**，用最小 hooks 运行时真渲染 ChannelPane，
//    点「下一页」看第 31 条以后真的出现、第 1 页的条目真的让位。
//
// 守五件事：
//   ① 归档总数看得见（哪怕只有 12 条也要说「共 12 个」）
//   ② 首页最多列 30 条，第 31 条不出现
//   ③ 点「下一页」→ 第 31 条出现、第 1 条让位
//   ④ 末页「下一页」禁用、点「上一页」能回第 1 页
//   ⑤ 归档变少时页码自动夹回有效范围（不会翻到空白页）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

let factory;
let activeRunner = null;
const react = {
	createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
	Fragment: Symbol('Fragment'),
	Component: class {},
	useState(initial) { return activeRunner.useState(initial); },
	useRef(initial) { return activeRunner.useRef(initial); },
	useEffect(effect, deps) { return activeRunner.useEffect(effect, deps); },
	useCallback(callback, deps) { return activeRunner.useCallback(callback, deps); },
};

/** 最小 hooks 运行时（同 life-status-panel）：useState 真能改值并触发重渲染。 */
function hookRunner(component) {
	const slots = [];
	let cursor = 0;
	let dirty = false;
	let pending = [];
	let lastProps = {};
	const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
	const runner = {
		useState(initial) {
			const index = cursor++;
			if (!slots[index]) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
			const set = (next) => {
				const value = typeof next === 'function' ? next(slots[index].value) : next;
				if (Object.is(value, slots[index].value)) return;
				slots[index].value = value;
				dirty = true;
			};
			return [slots[index].value, set];
		},
		useRef(initial) {
			const index = cursor++;
			if (!slots[index]) slots[index] = { current: initial };
			return slots[index];
		},
		useCallback(callback, deps) {
			const index = cursor++;
			if (!slots[index] || !sameDeps(slots[index].deps, deps)) slots[index] = { callback, deps };
			return slots[index].callback;
		},
		useEffect(effect, deps) {
			const index = cursor++;
			const previous = slots[index];
			if (previous && sameDeps(previous.deps, deps)) return;
			pending.push(() => {
				previous?.cleanup?.();
				const cleanup = effect();
				slots[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
			});
		},
		render(props = lastProps) {
			lastProps = props;
			cursor = 0;
			activeRunner = runner;
			try { return component(props); } finally { activeRunner = null; }
		},
		flush() {
			let view = null;
			do {
				dirty = false;
				view = runner.render();
				const effects = pending;
				pending = [];
				for (const effect of effects) effect();
			} while (dirty);
			return view;
		},
	};
	return runner;
}

vm.runInNewContext(source.replace(
	'exports.apply = apply;',
	'exports.__archivedTest = { ChannelPane }; exports.apply = apply;',
), {
	window: {
		__ModuleLoader__: { load: ({ factory: loaded }) => { factory = loaded; } },
	},
	localStorage: { getItem: () => null, setItem: () => {} },
	addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {},
	fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
	setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
	console,
});
const controls = factory((name) => {
	if (name === 'react') return react;
	throw new Error(`缺少可选模块 ${name}`);
}).__archivedTest;
assert.equal(typeof controls.ChannelPane, 'function', 'client.js 里没有 ChannelPane');

function textOf(node) {
	if (node === null || node === undefined || node === true || node === false) return '';
	if (Array.isArray(node)) return node.map(textOf).join(' ');
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (typeof node !== 'object') return '';
	return textOf(node.children);
}
function findAll(node, test, out = []) {
	if (Array.isArray(node)) { for (const child of node) findAll(child, test, out); return out; }
	if (node === null || typeof node !== 'object') return out;
	if (test(node)) out.push(node);
	for (const child of node.children ?? []) findAll(child, test, out);
	return out;
}
const find = (node, test) => findAll(node, test)[0] ?? null;

/** 已归档条目：Item 渲染成 div.fs-item，key 是 archived:<sessionId>。 */
const archivedItems = (view) => findAll(view, (n) => n.props?.className === 'fs-item' && String(n.props?.key ?? '').startsWith('archived:'));
const buttonByText = (view, label) => find(view, (n) => n.type === 'button' && textOf(n) === label);

const archivedFixture = (n) => Array.from({ length: n }, (_, i) => ({
	channelId: `qq:${1000 + i}`, title: `会话 ${i + 1}`, sessionId: `sess-${i + 1}`,
}));

function makeData(archivedCount) {
	return {
		ok: true,
		qq: { enabled: true, wsUrl: 'ws://127.0.0.1:3001', connected: true, friendCount: 1 },
		sessions: {
			workspacePath: 'D:/work', dedicatedPath: 'D:/dedicated', isDedicated: false,
			replyTarget: 'source', workspaces: [], archived: archivedFixture(archivedCount), chats: [],
		},
	};
}

function render(data) {
	const runner = hookRunner(controls.ChannelPane);
	runner.render({ data, refresh() {}, notify() {} });
	return { runner, view: runner.flush() };
}

// ① 归档总数看得见（42 条）
{
	const { view } = render(makeData(42));
	const text = textOf(view);
	assert.ok(text.includes('共 42 个已归档会话'), `面板要显示已归档总数，实际：${text.replace(/\s+/g, ' ').slice(0, 400)}`);
	console.log('  ✓ 已归档总数显示出来（共 42 个已归档会话）');
}

// ② 首页最多 30 条：第 31 条看不到（这就是要修的现象）
{
	const { view } = render(makeData(42));
	assert.equal(archivedItems(view).length, 30, '首页应只列 30 条');
	assert.ok(!archivedItems(view).some((n) => n.props.key === 'archived:sess-31'), '第 31 条不该在首页出现');
	console.log('  ✓ 首页只列 30 条，第 31 条不出现');
}

// ③ 点「下一页」→ 第 31 条出现、第 1 条让位
{
	const { runner, view } = render(makeData(42));
	const next = buttonByText(view, '下一页');
	assert(next, '归档超过 30 条时要有「下一页」按钮');
	assert.equal(next.props.disabled, false, '第 1 页时「下一页」不该是禁用的');
	next.props.onClick();
	const view2 = runner.flush();
	assert.equal(archivedItems(view2).length, 12, `第 2 页应列剩下的 12 条，实际 ${archivedItems(view2).length}`);
	assert.ok(archivedItems(view2).some((n) => n.props.key === 'archived:sess-31'), '第 31 条在第 2 页上');
	assert.ok(!archivedItems(view2).some((n) => n.props.key === 'archived:sess-1'), '第 1 页的条目要让位');
	console.log('  ✓ 点「下一页」看到第 31 条以后');
}

// ④ 末页「下一页」禁用；点「上一页」回第 1 页
{
	const { runner, view } = render(makeData(42));
	buttonByText(view, '下一页').props.onClick();
	const view2 = runner.flush();
	const next2 = buttonByText(view2, '下一页');
	assert.equal(next2.props.disabled, true, '末页的「下一页」必须是禁用的');
	const prev2 = buttonByText(view2, '上一页');
	assert(prev2, '第 2 页要有「上一页」按钮');
	assert.equal(prev2.props.disabled, false, '第 2 页的「上一页」不该是禁用的');
	prev2.props.onClick();
	const view3 = runner.flush();
	assert.equal(archivedItems(view3).length, 30, '回到第 1 页应列 30 条');
	assert.ok(archivedItems(view3).some((n) => n.props.key === 'archived:sess-1'), '回到第 1 页应看到第 1 条');
	assert.equal(buttonByText(view3, '上一页').props.disabled, true, '第 1 页的「上一页」必须是禁用的');
	console.log('  ✓ 末页禁用「下一页」，「上一页」能回第 1 页');
}

// ⑤ 不足 30 条时不显示翻页条，但总数照样显示
{
	const { view } = render(makeData(12));
	assert.equal(archivedItems(view).length, 12, '12 条要全列出来');
	assert.ok(textOf(view).includes('共 12 个已归档会话'), '总数照样要显示');
	assert.equal(buttonByText(view, '下一页'), null, '不足 30 条不该有「下一页」按钮');
	console.log('  ✓ 不足 30 条：全列出来 + 显示总数 + 不给翻页条');
}

// ⑥ 归档变少时页码夹回有效范围（不会翻到空白页）
{
	const runner = hookRunner(controls.ChannelPane);
	const data = makeData(42);
	runner.render({ data, refresh() {}, notify() {} });
	let view = runner.flush();
	buttonByText(view, '下一页').props.onClick();
	view = runner.flush();
	assert.ok(archivedItems(view).some((n) => n.props.key === 'archived:sess-31'), '第 2 页应看到第 31 条');
	// 归档被恢复掉一大半：只剩 5 条
	const smaller = makeData(5);
	runner.render({ data: smaller, refresh() {}, notify() {} });
	const view2 = runner.flush();
	assert.equal(archivedItems(view2).length, 5, '归档变少后要夹回有效范围，不能翻成空白页');
	assert.ok(archivedItems(view2).some((n) => n.props.key === 'archived:sess-1'), '夹回后应看到第 1 条');
	console.log('  ✓ 归档变少时页码自动夹回，不会翻到空白页');
}

console.log('archived-sessions-pagination ok');
