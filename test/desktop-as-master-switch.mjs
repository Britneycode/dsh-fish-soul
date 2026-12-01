// #267：「桌面会话继承主人身份」开关点了没反应（关不掉）。
//
// 根因（98d734a 引入）：`saveDesktopAsMaster` 被插进了 `saveSessionAllow` 的函数体里，
// 组件作用域上根本没有这个名字 ⇒ 点开关抛 ReferenceError，一个请求都不发。
// 旧写法里还调了 `setWeb(r.web)`，而这个组件没有 setWeb。
//
// 🔴 为什么不用 grep 源码那种断言：#255 当时的测试就是 grep `desktopAsMaster` 出现在
//    client.models.js 里 —— 名字在文件里、却不在作用域里，照样全绿。
//    这里走**真实的 ModelsPane 渲染**（vm 里跑真 client.models.js + 最小 hooks 运行时），
//    点那个开关，断言真的发出 POST、真的回读、界面上的勾真的跟着变。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../lib/client.models.js', import.meta.url), 'utf8');

// ── 最小 react：useState 真的能改值并触发重渲染（否则测不到「点完界面跟着变」），
//    useCallback / useEffect 按依赖数组判要不要重跑 —— 不判依赖会无限重渲染（useLoad 的
//    useEffect 每次渲染都调 load()）。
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
	};
	return {
		...react,
		begin() { idx = 0; dirty = false; effects = []; },
		takeEffects() { const e = effects; effects = []; return e; },
		get dirty() { return dirty; },
	};
}

// ── 最小 ui：这些是普通函数（子元素从第二个参数起），返回普通对象就够走查 ──
function createUi() {
	const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
	const ui = { h };
	for (const name of ['Group', 'Row', 'Button', 'Tag', 'Muted', 'Input', 'Num', 'Area', 'Switch', 'Select', 'State', 'Secret', 'Seg', 'Empty', 'Dot']) {
		ui[name] = (props, ...children) => ({
			type: name,
			props: props !== null && typeof props === 'object' ? props : { value: props },
			children,
		});
	}
	return ui;
}

function loadModelsPane(react) {
	let factory;
	vm.runInNewContext(source, {
		window: { __ModuleLoader__: { load: (mod) => { factory = mod.factory; } } },
		console,
	});
	assert.equal(typeof factory, 'function', 'client.models.js 没有通过 __ModuleLoader__.load 注册');
	return factory((name) => { assert.equal(name, 'react'); return react; }).ModelsPane;
}

/** 渲染到「数据已到 + 没有待处理的 setState」为止；返回最后一棵树。
 *  嵌套的函数组件要在这里就地展开（假 createElement 不会替你渲染子组件）。 */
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

/** 深度优先找第一个满足条件的节点。 */
function find(node, test) {
	if (node === null || typeof node !== 'object') return null;
	if (test(node)) return node;
	for (const child of node.children ?? []) {
		const hit = find(child, test);
		if (hit) return hit;
	}
	return null;
}

// ── 场景 ──
const SWITCH_LABEL = '桌面会话继承主人身份';

function makeApi(initial) {
	const calls = [];
	const state = { ...initial };
	const api = async (method, path, body) => {
		calls.push({ method, path, body });
		if (path === '/models/state') return { ok: true, models: [], features: [], web: { ...state.web } };
		if (path === '/models/config') {
			const v = body?.tools?.desktopAsMaster;
			if (typeof v === 'boolean') state.web.desktopAsMaster = v; // 服务端真的落盘（routes-v07 就是这形状）
			return { ok: true, web: { ...state.web } };
		}
		return { ok: true };
	};
	return { api, calls, state };
}

const WEB_STATE = {
	enabled: false, perDay: 20, usedToday: 0, available: false,
	provider: 'host', providers: [{ id: 'host', label: 'DSH 自带' }],
	hostAvailable: false, hostState: 'unknown', hasApiKey: false, apiKeyMasked: '', baseURL: '',
	sessionAllow: 'memory', desktopAsMaster: true,
};

async function renderWeb(initial = WEB_STATE, notifyImpl = () => {}) {
	const react = createReact();
	const ui = createUi();
	const ModelsPane = loadModelsPane(react);
	const { api, calls, state } = makeApi({ web: { ...initial } });
	const notified = [];
	const notify = (msg) => { notified.push(msg); notifyImpl(msg); };
	const props = { api, notify, ui, section: 'web' };
	const tree = await settle(react, ModelsPane, props);
	const sw = find(tree, (n) => n.type === 'Switch' && n.props?.label === SWITCH_LABEL);
	assert(sw, `设置页「上网」里找不到「${SWITCH_LABEL}」开关`);
	return { react, ui, ModelsPane, props, api, calls, state, tree, sw, notified, settle: (p) => settle(react, ModelsPane, p) };
}

// ① 开关存在，默认（没配过）是开着的
{
	const r = await renderWeb();
	assert.equal(r.sw.props.checked, true, '未配置时开关必须是开着（#255 语义：默认 true）');
	console.log('  ✓ 设置页能渲染出「桌面会话继承主人身份」，默认开');
}

// ② 点一下关掉：必须真的发出 POST，形状是 { tools: { desktopAsMaster: false } }
{
	const r = await renderWeb();
	assert.equal(typeof r.sw.props.onChange, 'function', '开关没有 onChange');
	r.sw.props.onChange(false); // ← 修之前这里抛 ReferenceError: saveDesktopAsMaster is not defined
	await settleTicks();
	const post = r.calls.find((c) => c.method === 'POST' && c.path === '/models/config');
	assert(post, '点开关没有发出任何保存请求（旧 bug：handler 在作用域外，抛出后一个请求都不发）');
	// 注意：body 来自 vm 里的另一个 realm，原型不同 ⇒ deepEqual 会假红，按 JSON 比
	assert.equal(JSON.stringify(post.body), JSON.stringify({ tools: { desktopAsMaster: false } }), `保存请求的形状必须被 routes-v07 认：${JSON.stringify(post.body)}`);
	console.log('  ✓ 点开关真的发出 POST /models/config，body = { tools: { desktopAsMaster: false } }');
}

// ③ 存完要回读：界面上的勾跟着变成关（否则用户看到旧值，以为没生效）
{
	const r = await renderWeb();
	r.sw.props.onChange(false);
	await settleTicks();
	const reloaded = r.tree && (await r.settle(r.props));
	const gone = r.calls.some((c) => c.method === 'GET' && c.path === '/models/state');
	assert(gone, '保存成功后没有回读 /models/state（开关会一直显示旧值）');
	const sw = find(reloaded, (n) => n.type === 'Switch' && n.props?.label === SWITCH_LABEL);
	assert.equal(sw.props.checked, false, '回读之后开关仍然是开着的 —— 界面没跟着变');
	console.log('  ✓ 保存后回读 state，开关的勾跟着变成关');
}

// ④ 服务端拒绝时要说话（不能静默吞掉）
{
	const r = await renderWeb();
	const orig = r.api;
	r.props.api = async (method, path, body) => {
		if (path === '/models/config') return { ok: false, error: '配置写入失败（示例）' };
		return orig(method, path, body);
	};
	// 重新渲染拿到新的闭包
	const tree = await r.settle(r.props);
	const sw = find(tree, (n) => n.type === 'Switch' && n.props?.label === SWITCH_LABEL);
	sw.props.onChange(false);
	await settleTicks();
	assert(r.notified.includes('配置写入失败（示例）'), `保存失败必须提示，实际：${JSON.stringify(r.notified)}`);
	console.log('  ✓ 保存失败会提示原因（不静默）');
}

async function settleTicks() {
	for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}
