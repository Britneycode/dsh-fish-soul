// #405：从侧边栏进设置页时，上次停留的标签与记忆筛选条件要还在。
//
// 🔴 为什么不用 grep 源码：v0.19.19 的 #267 就是「名字在文件里但不在作用域里」——
//    grep 型断言照样全绿，点下去抛 ReferenceError。这里**真渲染**：
//    · lib/client.js 的 FishSoulSection：切标签 → 卸载 → 重挂 → 位置还在
//    · lib/client.soul.js 的 InspectorPane：设筛选 → 卸载 → 重挂 → 筛选还在
//
// 守四件事：
//   ① 位置记忆（分组 + 子页）
//   ② 筛选记忆（类型 / 日期 / 搜索词 / 第几页）
//   ③ **恢复发生在第一次请求之前**（不许「先用默认值发一次再覆盖」）
//   ④ 存储被手工改坏时回落默认值（不白屏），写侧夹范围（超长词 / 脏页码）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const NAV_KEY = ['fish-soul', 'panel-nav'].join(':');
const FILTER_KEY = ['fish-soul', 'memory-filter'].join(':');

function makeStorage(seed = {}) {
	const map = new Map(Object.entries(seed));
	return {
		map,
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => { map.set(k, String(v)); },
		removeItem: (k) => { map.delete(k); },
	};
}

const ticks = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

// ─────────────────────────────────────────────────────────────
// A. 位置记忆（lib/client.js）
// ─────────────────────────────────────────────────────────────
{
	const storage = makeStorage();
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	let factory;
	let activeRunner = null;
	const react = {
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
		Component: class {},
		Fragment: 'Fragment',
		useState(initial) { return activeRunner.useState(initial); },
		useRef(initial) { return activeRunner.useRef(initial); },
		useEffect(effect, deps) { return activeRunner.useEffect(effect, deps); },
		useCallback(callback, deps) { return activeRunner.useCallback(callback, deps); },
	};
	function hookRunner(component, initialStates = []) {
		const slots = initialStates.map((value) => ({ value }));
		let cursor = 0;
		let dirty = false;
		let pending = [];
		let view = null;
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
			render(props = {}) {
				cursor = 0;
				activeRunner = runner;
				try { view = component(props); } finally { activeRunner = null; }
				return view;
			},
			flush() {
				do {
					dirty = false;
					runner.render();
					const effects = pending;
					pending = [];
					for (const effect of effects) effect();
				} while (dirty);
				return view;
			},
			unmount() {
				for (const slot of slots) slot?.cleanup?.();
			},
		};
		return runner;
	}
	vm.runInNewContext(source.replace(
		'exports.apply = apply;',
		'exports.__issue405 = { FishSoulSection, GroupedTabs, Tabs }; exports.apply = apply;',
	), {
		window: {
			__ModuleLoader__: { load: ({ factory: loaded }) => { factory = loaded; } },
			localStorage: storage,
			addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {},
		},
		fetch: async (url) => url.endsWith('/ui/panel.css')
			? { ok: true, text: async () => '' }
			: { status: 200, json: async () => url.endsWith('/onboarding/state')
				? { ok: true, dismissed: true, steps: [] }
				: { ok: true } },
		setInterval: () => 0,
		clearInterval: () => {},
		setTimeout: () => 0,
		clearTimeout: () => {},
		console,
	});
	const controls = factory((name) => {
		if (name === 'react') return react;
		throw new Error(`缺少可选模块 ${name}`);
	}).__issue405;

	const tabs = hookRunner(controls.Tabs);
	function navButtons(runner) {
		const found = [];
		const visit = (node) => {
			if (Array.isArray(node)) { for (const child of node) visit(child); return; }
			if (!node || typeof node !== 'object') return;
			if (node.type === controls.GroupedTabs) { visit(node.type(node.props)); return; }
			if (node.type === controls.Tabs) { visit(tabs.render(node.props)); return; }
			if (node.type === 'button') found.push(node);
			visit(node.children);
		};
		visit(runner.flush());
		return found;
	}
	const findButton = (runner, label) => {
		const button = navButtons(runner).find((node) => node.props['aria-label'] === label);
		assert(button, `应渲染导航按钮「${label}」`);
		return button;
	};

	// 第一次进设置页：默认位置（记忆 → 检索设置）
	const main = hookRunner(controls.FishSoulSection);
	main.flush();
	await ticks();
	main.flush();
	assert.equal(findButton(main, '记忆').props['aria-pressed'], true, '初次进入应停在「记忆」分组');
	assert.equal(findButton(main, '检索设置').props['aria-selected'], true, '初次进入应停在「检索设置」子页');
	assert.equal(storage.getItem(NAV_KEY), null, '还没动过就不该写位置存储');

	// 切到「日常 → 熟人传话」
	findButton(main, '日常').props.onClick();
	main.flush();
	await ticks();
	main.flush();
	findButton(main, '熟人传话').props.onClick();
	main.flush();
	await ticks();
	main.flush();

	const rawNav = storage.getItem(NAV_KEY);
	assert(rawNav, `切过标签后应把位置写进本机存储，实际：${String(rawNav)}`);
	const saved = JSON.parse(String(rawNav));
	assert.equal(saved.tab, 'daily', `位置存储里应记住分组 daily，实际：${JSON.stringify(saved)}`);
	assert.equal(saved.subtab, 'relay', `位置存储里应记住子页 relay，实际：${JSON.stringify(saved)}`);

	// 卸载（离开设置页）→ 重挂（再进来）：位置要还在
	main.unmount();
	const again = hookRunner(controls.FishSoulSection);
	again.flush();
	await ticks();
	again.flush();
	assert.equal(findButton(again, '日常').props['aria-pressed'], true, '重进设置页应回到上次停留的分组「日常」');
	assert.equal(findButton(again, '熟人传话').props['aria-selected'], true, '重进设置页应回到上次停留的子页「熟人传话」');
	again.unmount();
	tabs.unmount();
	console.log('  ✓ 位置记忆：切标签 → 卸载 → 重挂，回到上次的分组与子页');
}

// ─────────────────────────────────────────────────────────────
// B. 筛选条件记忆（lib/client.soul.js）
// ─────────────────────────────────────────────────────────────
{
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
	function createUi() {
		const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
		const ui = { h };
		for (const name of ['Group', 'Row', 'Button', 'Tag', 'Muted', 'Input', 'Num', 'Area', 'Switch', 'Select', 'State', 'Secret', 'Seg', 'Empty', 'Dot', 'Icon', 'Pill', 'Item', 'Card', 'Chip', 'Tabs']) {
			ui[name] = (props, ...children) => ({
				type: name,
				props: props !== null && typeof props === 'object' ? props : { value: props },
				children,
			});
		}
		ui.useConfirm = () => [async () => true, null];
		return ui;
	}
	const soulSource = readFileSync(new URL('../lib/client.soul.js', import.meta.url), 'utf8');
	function loadPane(react, storage) {
		let factory;
		const sandbox = {
			window: { __ModuleLoader__: { load: (mod) => { factory = mod.factory; } }, localStorage: storage },
			console, URLSearchParams, Date, JSON, Math, Number, String, Object, Array, Promise,
			setInterval: () => 0,
			clearInterval: () => {},
		};
		vm.createContext(sandbox);
		vm.runInContext(soulSource, sandbox);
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

	function makeApi(calls) {
		return async (method, path, body) => {
			calls.push({ method, path, body });
			if (path.startsWith('/inspector/overview')) {
				return { ok: true, persons: [], memories: [], pendings: [], matchedTotal: 250, currentGenerationId: 1 };
			}
			return { ok: true };
		};
	}

	// ① 交互设筛选 → 写进本机存储
	const storage = makeStorage();
	const calls = [];
	const api = makeApi(calls);
	const react = createReact();
	const ui = createUi();
	const { mod: panes } = loadPane(react, storage);
	const props = { api, notify: () => {}, ui, section: 'memories', memoryFilterKey: FILTER_KEY };
	let tree = await settle(react, panes.InspectorPane, props);

	const kindSelect = find(tree, (n) => n.type === 'Select' && n.props?.['aria-label'] === '类型');
	assert(kindSelect, '记忆列表里找不到「类型」筛选');
	kindSelect.props.onChange({ target: { value: 'event' } });
	tree = await settle(react, panes.InspectorPane, props);
	const fromInput = find(tree, (n) => n.type === 'Input' && n.props?.['aria-label'] === '日期从');
	assert(fromInput, '记忆列表里找不到「日期从」筛选');
	fromInput.props.onChange({ target: { value: '2026-01-01' } });
	tree = await settle(react, panes.InspectorPane, props);
	const searchInput = find(tree, (n) => n.type === 'Input' && n.props?.['aria-label'] === '搜记忆内容');
	assert(searchInput, '记忆列表里找不到「搜记忆内容」输入框');
	const longWord = 'x'.repeat(300);
	searchInput.props.onChange({ target: { value: longWord } });
	tree = await settle(react, panes.InspectorPane, props);
	find(tree, (n) => n.type === 'Input' && n.props?.['aria-label'] === '搜记忆内容')
		.props.onKeyDown({ key: 'Enter', isComposing: false });
	tree = await settle(react, panes.InspectorPane, props);
	const nextPage = find(tree, byText('下一页'));
	assert(nextPage, '记忆列表里找不到「下一页」按钮（翻页也要记住）');
	nextPage.props.onClick();
	tree = await settle(react, panes.InspectorPane, props);

	const written = JSON.parse(String(storage.getItem(FILTER_KEY)));
	assert.equal(written.kind, 'event', `筛选条件应写进本机存储，实际：${JSON.stringify(written)}`);
	assert.equal(written.from, '2026-01-01', '日期筛选应写进本机存储');
	assert.equal(written.page, 1, '页码应写进本机存储');
	assert.equal(written.q.length, 200, `超长搜索词应被截断到 200，实际长度 ${written.q.length}`);

	// ② 卸载 → 重挂：筛选条件与页码都恢复，且**第一次请求就带着恢复值**
	const callsBefore = calls.length;
	const react2 = createReact();
	const { mod: panes2 } = loadPane(react2, storage);
	const props2 = { api, notify: () => {}, ui, section: 'memories', memoryFilterKey: FILTER_KEY };
	const tree2 = await settle(react2, panes2.InspectorPane, props2);
	const restored = calls.slice(callsBefore);
	const first = restored.find((c) => c.path.startsWith('/inspector/overview'));
	assert(first, '重挂后没有发出记忆列表请求');
	assert(first.path.includes('kind=event'), `恢复后第一次请求就应带上类型筛选，实际：${first.path}`);
	assert(first.path.includes('from=2026-01-01'), `恢复后第一次请求就应带上日期筛选，实际：${first.path}`);
	assert(first.path.includes('offset=100'), `恢复后第一次请求就应带上页码（offset=100），实际：${first.path}`);
	const kindAfter = find(tree2, (n) => n.type === 'Select' && n.props?.['aria-label'] === '类型');
	assert.equal(kindAfter.props.value, 'event', '重挂后「类型」筛选应恢复');
	const fromAfter = find(tree2, (n) => n.type === 'Input' && n.props?.['aria-label'] === '日期从');
	assert.equal(fromAfter.props.value, '2026-01-01', '重挂后「日期从」应恢复');
	console.log('  ✓ 筛选记忆：设筛选 + 翻页 → 卸载 → 重挂，筛选与页码都恢复，且第一次请求就带着恢复值');

	// ③ 存储被手工改坏：非法 JSON / 未知版本 / 脏页码 / 非法取值 → 回落默认值，不白屏
	for (const [label, raw] of [
		['非法 JSON', '{ 这不是 JSON'],
		['未知版本', JSON.stringify({ v: 99, kind: 'event', page: 3 })],
		['脏页码', JSON.stringify({ v: 1, page: -5, kind: 'bogus', from: '不是日期' })],
	]) {
		storage.setItem(FILTER_KEY, raw);
		const badCalls = [];
		const badApi = makeApi(badCalls);
		const react3 = createReact();
		const { mod: panes3 } = loadPane(react3, storage);
		const tree3 = await settle(react3, panes3.InspectorPane, { api: badApi, notify: () => {}, ui, section: 'memories', memoryFilterKey: FILTER_KEY });
		const req = badCalls.find((c) => c.path.startsWith('/inspector/overview'));
		assert(req, `${label}：应该照常发请求，不能白屏`);
		assert(!req.path.includes('kind='), `${label}：认不出的取值应回落默认，实际：${req.path}`);
		assert(!req.path.includes('from='), `${label}：认不出的日期应回落默认，实际：${req.path}`);
		assert(req.path.includes('offset=0'), `${label}：脏页码应夹到 0，实际：${req.path}`);
		const kindBad = find(tree3, (n) => n.type === 'Select' && n.props?.['aria-label'] === '类型');
		assert.equal(kindBad.props.value, '', `${label}：类型应回落默认`);
	}
	console.log('  ✓ 坏存储容错：非法 JSON / 未知版本 / 脏页码都回落默认值，不白屏');
}

console.log('issue-405-panel-tab-persist ok');