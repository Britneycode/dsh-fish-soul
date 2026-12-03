// 面板「桌面宠物互通令牌」行的接线测试 —— 走真实的 ModelsPane 渲染
// （vm 里跑真 client.models.js + 最小 hooks 运行时），点按钮，断言真的发出
// POST /desktop/pet-token、真的回读 /models/state、界面的展示真的跟着变。
//
// 🔴 为什么不用 grep 源码那种断言：#267 的教训 —— 名字在文件里 ≠ 在作用域里，
//    grep `desktopAsMaster` 全绿的时候那个开关其实抛 ReferenceError 一个请求都不发。
//    这里跟 desktop-as-master-switch.mjs 同款手法，把「点按钮 ⇒ 发请求 ⇒ 回读 ⇒ 界面变」走全。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../lib/client.models.js', import.meta.url), 'utf8');

// ── 最小 react：useState 真的能改值并触发重渲染（与 desktop-as-master-switch 同款）──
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

// ── 最小 ui ──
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

/** 渲染到「数据已到 + 没有待处理的 setState」为止；返回最后一棵树。 */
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

const settleTicks = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// ── 假 api：/desktop/pet-token 真的改服务端状态（与 routes.js 的行为对齐）──
function makeApi(initial) {
	const calls = [];
	const state = { ...initial };
	const api = async (method, path, body) => {
		calls.push({ method, path, body });
		if (path === '/models/state') return { ok: true, models: [], features: [], web: { ...state.web }, desktopPet: { ...state.desktopPet } };
		if (path === '/desktop/pet-token') {
			if (body?.action === 'generate') {
				state.desktopPet = { hasToken: true, tokenMasked: 'sk-••••••••••••••••wxyz' };
				return { ok: true, hasToken: true, tokenMasked: state.desktopPet.tokenMasked, token: 'PLAIN-TEXT-TOKEN-wxyz' };
			}
			if (body?.action === 'revoke') {
				state.desktopPet = { hasToken: false, tokenMasked: '' };
				return { ok: true, hasToken: false, tokenMasked: '' };
			}
			return { ok: false, error: 'bad-request' };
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

async function renderWeb(desktopPet) {
	const react = createReact();
	const ui = createUi();
	const ModelsPane = loadModelsPane(react);
	const { api, calls, state } = makeApi({ web: { ...WEB_STATE }, desktopPet });
	const notified = [];
	const notify = (msg) => { notified.push(msg); };
	const props = { api, notify, ui, section: 'web' };
	const tree = await settle(react, ModelsPane, props);
	return { react, props, api, calls, state, tree, notified, settle: (p) => settle(react, ModelsPane, p) };
}

// ① 未配置：显示「未启用鉴权（同机进程可调用）」+「生成令牌」按钮
{
	const r = await renderWeb({ hasToken: false, tokenMasked: '' });
	const row = find(r.tree, (n) => n.type === 'Row' && n.props?.title === '桌面宠物互通令牌');
	assert(row, '设置页「上网」里找不到「桌面宠物互通令牌」行');
	assert.match(String(row.props.desc ?? ''), /未启用鉴权（同机进程可调用）/, '未配置时必须明说没鉴权');
	const gen = find(row, (n) => n.type === 'Button' && n.children?.includes('生成令牌'));
	assert(gen, '未配置时必须有「生成令牌」按钮');
	assert.equal(find(row, (n) => n.type === 'Button' && n.children?.includes('撤销')), null, '未配置时不该有「撤销」');
	console.log('  ✓ 未配置：未启用提示 + 生成令牌按钮');
}

// ② 点「生成令牌」：真的发出 POST {action:'generate'}，回读 state，明文当次展示一次
{
	const r = await renderWeb({ hasToken: false, tokenMasked: '' });
	let row = find(r.tree, (n) => n.type === 'Row' && n.props?.title === '桌面宠物互通令牌');
	const gen = find(row, (n) => n.type === 'Button' && n.children?.includes('生成令牌'));
	await gen.props.onClick();
	await settleTicks();
	const post = r.calls.find((c) => c.method === 'POST' && c.path === '/desktop/pet-token');
	assert(post, '点「生成令牌」没有发出任何请求（接线断了）');
	assert.equal(JSON.stringify(post.body), JSON.stringify({ action: 'generate' }), `请求形状必须是 {action:'generate'}：${JSON.stringify(post.body)}`);
	assert(r.calls.some((c) => c.path === '/models/state' && r.calls.indexOf(c) > r.calls.indexOf(post)), 'generate 成功后必须回读 /models/state');
	const tree2 = await r.settle(r.props);
	row = find(tree2, (n) => n.type === 'Row' && n.props?.title === '桌面宠物互通令牌');
	const state = find(row, (n) => n.type === 'State');
	assert(state, '生成后必须有状态展示');
	assert(state.children?.includes('PLAIN-TEXT-TOKEN-wxyz'), `生成当次必须展示明文（用户要复制给桌宠端），实际：${JSON.stringify(state.children)}`);
	assert.match(String(row.props.desc ?? ''), /请复制到桌宠端配置/, '展示明文时必须提示复制');
	assert(find(row, (n) => n.type === 'Button' && n.children?.includes('重新生成')), '已配置时按钮要变成「重新生成」');
	assert(find(row, (n) => n.type === 'Button' && n.children?.includes('撤销')), '已配置时必须有「撤销」');
	console.log('  ✓ 生成：POST {action:generate} + 回读 + 明文当次展示一次');
}

// ③ 已配置（回读态）：展示 masked，不展示明文
{
	const r = await renderWeb({ hasToken: true, tokenMasked: 'sk-••••••••••••••••wxyz' });
	const row = find(r.tree, (n) => n.type === 'Row' && n.props?.title === '桌面宠物互通令牌');
	const state = find(row, (n) => n.type === 'State');
	assert(state.children?.includes('sk-••••••••••••••••wxyz'), '回读态必须展示 masked');
	assert(!state.children?.includes('PLAIN'), '回读态不得展示明文');
	console.log('  ✓ 已配置回读态：只展示 masked');
}

// ④ 点「撤销」：发出 {action:'revoke'}，回到未配置态
{
	const r = await renderWeb({ hasToken: true, tokenMasked: 'sk-••••••••••••••••wxyz' });
	let row = find(r.tree, (n) => n.type === 'Row' && n.props?.title === '桌面宠物互通令牌');
	const rev = find(row, (n) => n.type === 'Button' && n.children?.includes('撤销'));
	await rev.props.onClick();
	await settleTicks();
	const post = r.calls.find((c) => c.method === 'POST' && c.path === '/desktop/pet-token');
	assert.equal(JSON.stringify(post.body), JSON.stringify({ action: 'revoke' }), `请求形状必须是 {action:'revoke'}：${JSON.stringify(post.body)}`);
	const tree2 = await r.settle(r.props);
	row = find(tree2, (n) => n.type === 'Row' && n.props?.title === '桌面宠物互通令牌');
	assert.match(String(row.props.desc ?? ''), /未启用鉴权（同机进程可调用）/, '撤销后必须回到未配置提示');
	assert(find(row, (n) => n.type === 'Button' && n.children?.includes('生成令牌')), '撤销后按钮要变回「生成令牌」');
	console.log('  ✓ 撤销：POST {action:revoke} + 回到未配置态');
}

// ⑤ 服务端拒绝时要说话（不能静默吞掉）
{
	const r = await renderWeb({ hasToken: false, tokenMasked: '' });
	const orig = r.api;
	r.props.api = async (method, path, body) => {
		if (path === '/desktop/pet-token') return { ok: false, error: '配置写入失败（示例）' };
		return orig(method, path, body);
	};
	const tree = await r.settle(r.props);
	const row = find(tree, (n) => n.type === 'Row' && n.props?.title === '桌面宠物互通令牌');
	const gen = find(row, (n) => n.type === 'Button' && n.children?.includes('生成令牌'));
	await gen.props.onClick();
	await settleTicks();
	assert(r.notified.includes('配置写入失败（示例）'), '失败时必须 notify，不能静默');
	console.log('  ✓ 服务端拒绝时 notify 错误');
}

console.log('✓ 面板「桌面宠物互通令牌」行：生成 / 重作 / 撤销全走真请求，明文只在生成当次展示');
