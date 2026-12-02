// 数据目录面板：三个按钮真的能点、真的发请求。
//
// 🔴 为什么不用 grep：v0.19.19 的 #267 就是「名字在文件里但不在作用域里」——
//    grep 型断言照样全绿，点下去抛 ReferenceError。这里**真渲染** StoragePanel
//    （vm 里跑真 client.soul.js + 最小 hooks 运行时），点按钮、看请求、看回读。
//
// 守四件事：
//   ① 「选文件夹」调系统选择器，把拿到的路径回填输入框（不是自己猜路径）
//   ② 没有选择器时给一句人话，不抛错、不静默
//   ③ 「用默认目录」发空字符串（不是发当前路径）
//   ④ 留档的删除按钮发的是那一份的路径
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../lib/client.soul.js', import.meta.url), 'utf8');

/** 最小 react：useState 真能改值并触发重渲染；useEffect 按依赖数组判重跑。 */
function createReact() {
	let idx = 0;
	let dirty = false;
	let slots = [];
	let effects = [];
	const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
	const react = {
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
		Fragment: 'Fragment',
		useState(init) {
			const i = idx++;
			if (slots[i] === undefined || slots[i].kind !== 'state') slots[i] = { kind: 'state', value: typeof init === 'function' ? init() : init };
			const slot = slots[i];
			return [slot.value, (v) => { slot.value = typeof v === 'function' ? v(slot.value) : v; dirty = true; }];
		},
		useCallback(fn, deps) {
			const i = idx++;
			const prev = slots[i];
			if (prev !== undefined && prev.kind === 'memo' && sameDeps(prev.deps, deps)) return prev.value;
			slots[i] = { kind: 'memo', deps, value: fn };
			return fn;
		},
		useEffect(fn, deps) {
			const i = idx++;
			const prev = slots[i];
			if (prev !== undefined && prev.kind === 'effect' && sameDeps(prev.deps, deps)) return;
			slots[i] = { kind: 'effect', deps };
			effects.push(fn);
		},
		useRef(v) {
			const i = idx++;
			if (slots[i] === undefined || slots[i].kind !== 'ref') slots[i] = { kind: 'ref', value: { current: v } };
			return slots[i].value;
		},
		useMemo(fn) { return fn(); },
	};
	return {
		...react,
		begin() { idx = 0; dirty = false; effects = []; },
		takeEffects() { const e = effects; effects = []; return e; },
		get dirty() { return dirty; },
	};
}

/** 最小 ui：都是普通函数，返回普通对象就够走查。确认框直接模拟「点了确定」。 */
function createUi(confirmAnswer = true) {
	const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
	const ui = { h };
	for (const name of ['Group', 'Row', 'Button', 'Tag', 'Muted', 'Input', 'Num', 'Area', 'Switch', 'Select', 'State', 'Secret', 'Seg', 'Empty', 'Dot', 'Icon']) {
		ui[name] = (props, ...children) => ({
			type: name,
			props: props !== null && typeof props === 'object' ? props : { value: props },
			children,
		});
	}
	// useConfirm 返回 [confirm, node]；confirm 直接给答案
	ui.useConfirm = () => [async () => confirmAnswer, null];
	return ui;
}

/** usePoll 是 client.soul.js 里自带的轮询 hook，这里用一个同步版替身：每次渲染都返回当前 state。 */
function loadPane(react) {
	let factory;
	const sandbox = {
		window: { __ModuleLoader__: { load: (mod) => { factory = mod.factory; } } },
		console, URLSearchParams, Date, JSON, Math, Number, String, Object, Array, Promise,
		setInterval: () => 0,
		clearInterval: () => {},
	};
	vm.createContext(sandbox);
	vm.runInContext(source, sandbox);
	assert.equal(typeof factory, 'function', 'client.soul.js 没有通过 __ModuleLoader__.load 注册');
	const mod = factory((name) => {
		if (name === 'react') return react;
		throw new Error(`意外的 require：${name}`);
	});
	return { mod, sandbox };
}

async function settle(react, Component, props) {
	const expand = (node) => {
		if (node === null || typeof node !== 'object') return node;
		if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
		const kids = (node.children ?? []).map(expand);
		if (node.type === 'Fragment') return { type: 'Fragment', props: {}, children: kids };
		return { type: node.type, props: node.props, children: kids };
	};
	let tree;
	for (let i = 0; i < 20; i++) {
		react.begin();
		tree = expand(Component(props));
		for (const fn of react.takeEffects()) fn();
		await new Promise((r) => setImmediate(r));
		if (!react.dirty) return tree;
	}
	throw new Error('渲染一直没稳定（setState 循环）');
}

function findAll(node, test, out = []) {
	if (node === null || typeof node !== 'object') return out;
	if (test(node)) out.push(node);
	for (const child of node.children ?? []) findAll(child, test, out);
	return out;
}

const find = (node, test) => findAll(node, test)[0] ?? null;
const textOf = (node) => {
	if (node === null || typeof node !== 'object') return String(node ?? '');
	return (node.children ?? []).map(textOf).join('');
};
const byText = (label) => (n) => n.type === 'Button' && textOf(n).includes(label);

const STORAGE = {
	ok: true, auto: true, keep: 10, warnMB: 1024, freeMB: 512,
	dataDir: 'D:/fish-data', defaultDataDir: 'C:/Users/x/.dsh/fish-soul',
	archived: [{ dir: 'D:/old-1', at: 2 }, { dir: 'D:/old-2', at: 1 }],
	databaseBytes: 100, archivesBytes: 10, backupsBytes: 10, chatBytes: 0, freeBytes: 1e9,
	usedBytes: 120, warning: false, files: [], last: null, error: '', running: false,
	tiers: { recent: 1, longTerm: 2, weekly: 0 }, budget: { samples: 0, consecutive: 0, lastRatio: 0 },
	chat: { ok: true, enabled: true, channels: [], days: 30 },
};

function makeApi(overrides = {}) {
	const calls = [];
	const state = { dataDir: STORAGE.dataDir };
	const api = async (method, path, body) => {
		calls.push({ method, path, body });
		if (path === '/storage/state') return { ...STORAGE, dataDir: state.dataDir, ...overrides.state };
		if (path === '/chat-archive/state') return STORAGE.chat;
		if (path === '/storage/datadir') {
			state.dataDir = body?.dir === '' ? STORAGE.defaultDataDir : String(body?.dir ?? '');
			return { ok: true, dataDir: body?.dir ?? '', restart: true };
		}
		if (path === '/storage/archived/delete') return { ok: true };
		return { ok: true };
	};
	return { api, calls, state };
}

async function render({ picker = null, confirmAnswer = true } = {}) {
	const react = createReact();
	const ui = createUi(confirmAnswer);
	const { api, calls, state } = makeApi();
	const { mod: panes, sandbox } = loadPane(react);
	const notified = [];
	const notify = (msg) => notified.push(String(msg));
	// 选择器要在**沙箱自己的 realm** 里挂（client.soul.js 读的是那里的 globalThis）
	sandbox.__DSH_DIRECTORY_PICKER__ = picker === null ? undefined : picker;
	const props = { api, notify, ui, section: 'archives' };
	const tree = await settle(react, panes.InspectorPane, props);
	const restore = () => { delete sandbox.__DSH_DIRECTORY_PICKER__; };
	return { panes, props, react, tree, calls, notified, state, restore,
		rerender: () => settle(react, panes.InspectorPane, props) };
}

const ticks = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

// ① 「选文件夹」把系统对话框的结果回填进输入框
{
	const r = await render({ picker: { pick: async () => 'E:/picked-dir' } });
	try {
		const btn = find(r.tree, byText('选文件夹'));
		assert(btn, '设置页里找不到「选文件夹」按钮');
		assert.equal(typeof btn.props.onClick, 'function', '「选文件夹」没有 onClick');
		await btn.props.onClick(); // 选择器是异步的，要等它回来
		await ticks();
		const tree = await r.rerender();
		const input = find(tree, (n) => n.type === 'Input' && n.props?.['aria-label'] === '数据目录');
		assert.equal(input.props.value, 'E:/picked-dir', `选完路径没回填，实际：${input.props.value}`);
		console.log('  ✓ 「选文件夹」调系统选择器并回填路径');
	} finally { r.restore(); }
}

// ② 没有选择器时说话，不抛错
{
	const r = await render({ picker: null });
	try {
		const btn = find(r.tree, byText('选文件夹'));
		await btn.props.onClick();
		await ticks();
		assert(r.notified.some((m) => m.includes('填路径')), `没有选择器时要给提示，实际：${JSON.stringify(r.notified)}`);
		console.log('  ✓ 没有系统选择器时给提示，不抛错');
	} finally { r.restore(); }
}

// ③ 「用默认目录」发空字符串（不是发当前路径）
{
	const r = await render();
	const btn = find(r.tree, byText('用默认目录'));
	assert(btn, '设置页里找不到「用默认目录」按钮');
	await btn.props.onClick();
	await ticks();
	const post = r.calls.find((c) => c.method === 'POST' && c.path === '/storage/datadir');
	assert(post, '点「用默认目录」没有发出保存请求');
	assert.equal(post.body.dir, '', `「回默认」必须发空字符串（发当前路径等于什么都没做），实际：${JSON.stringify(post.body)}`);
	console.log('  ✓ 「用默认目录」发空字符串');
}

// ④ 留档列表：每条都能列出来，删除发的是那一份的路径
{
	const r = await render();
	const dirs = (STORAGE.archived ?? []).map((a) => a.dir);
	for (const dir of dirs) {
		const found = findAll(r.tree, (n) => n.props?.meta === dir);
		assert(found.length > 0, `留档 ${dir} 没有在面板里出现（用户就找不到位置删）`);
	}
	const del = find(r.tree, byText('删除'));
	assert(del, '留档没有删除按钮');
	await del.props.onClick();
	await ticks();
	const post = r.calls.find((c) => c.method === 'POST' && c.path === '/storage/archived/delete');
	assert(post, '点删除没有发请求');
	assert.equal(post.body.dir, 'D:/old-1', `删的必须是那一份，实际：${JSON.stringify(post.body)}`);
	console.log('  ✓ 留档列在面板里，删除按钮带正确路径');
}

// ⑤ 确认框点取消时什么都不发（危险操作不能绕过确认）
{
	const r = await render({ confirmAnswer: false });
	const del = find(r.tree, byText('删除'));
	await del.props.onClick();
	await ticks();
	assert.equal(r.calls.filter((c) => c.path === '/storage/archived/delete').length, 0, '取消确认后不许发删除请求');
	console.log('  ✓ 取消确认不发请求');
}

console.log('data-dir-panel ok');
