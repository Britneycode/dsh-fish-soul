// 「原图也交给会话模型」开关能开不能关（#331 的回归）。
//
// 根因：关掉时设置页只提交 { provider, model }（不带 passImage），
// 而 routes-v07 的 cleanModels 也只保留显式 true；
// saveConfigFile 是 deepMerge 合并写回 —— patch 里没有这个键，旧配置里的
// passImage:true 就原样留下，回读后又变回开。开→关的路径永远走不通。
//
// 🔴 不用 grep 源码（#267 教训：名字在文件里 ≠ 拨得动）。
//    这里 vm 里跑真 client.models.js、点真开关，请求打到真 handleV07Route，
//    真的写 fish-soul-config.json，再回读渲染；断言 payload、落盘值、界面三方一致。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('awvtcz-pass-image-toggle-');
const { openDatabase } = await import('../lib/db.js');
const { handleV07Route } = await import('../lib/routes-v07.js');
const { LlmRouter } = await import('../lib/llm.js');
const { saveConfigFile, loadConfigFile, deepMerge } = await import('../lib/index-context.js');

const db = openDatabase();
const readCfg = () => deepMerge({}, loadConfigFile());
// 生产同款：saveConfigFile 里就是 deepMerge 合并写回（旧 true 之所以关不掉的地方）
const deps = {
	db,
	getConfig: readCfg,
	saveConfig: (patch) => saveConfigFile(patch),
	llmRouter: new LlmRouter({
		db,
		ctx: { get: (n) => (n === 'llm' ? { listProviders: () => [], listModels: async () => [] } : undefined) },
		getConfig: readCfg,
	}),
};

const calls = [];
async function api(method, path, body) {
	calls.push({ method, path, body });
	let sent = null;
	await handleV07Route({
		method,
		path,
		url: new URL(`http://localhost${path}`),
		req: {},
		res: {},
		send: (status, obj) => { sent = { status, ...obj }; },
		readBody: async () => JSON.stringify(body ?? {}),
		sameOrigin: () => true,
		deps,
	});
	return sent;
}

const source = readFileSync(new URL('../lib/client.models.js', import.meta.url), 'utf8');

// ── 最小 react：useState 真的能改值并触发重渲染；useEffect 按依赖数组判重跑 ──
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

/** 渲染到「数据已到 + 没有待处理的 setState」为止；嵌套的函数组件就地展开。 */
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

function find(node, test) {
	if (node === null || typeof node !== 'object') return null;
	if (test(node)) return node;
	for (const child of node.children ?? []) {
		const hit = find(child, test);
		if (hit) return hit;
	}
	return null;
}

const SWITCH_LABEL = '原图也交给会话模型';
const switchOf = (tree) => find(tree, (n) => n.type === 'Switch' && n.props?.label === SWITCH_LABEL);
async function settleTicks() {
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

const react = createReact();
const ui = createUi();
const ModelsPane = loadModelsPane(react);
const props = { api, notify: (msg) => { throw new Error(`保存失败提示：${msg}`); }, ui, section: 'models' };

// 起点：配了识图模型、开关默认关（不写 passImage）。生产配置（#331 的默认语义）
saveConfigFile({ models: { vision: { provider: 'p', model: 'vl', maxTokens: 900 } } });
calls.length = 0;
let tree = await settle(react, ModelsPane, props);
let sw = switchOf(tree);
assert(sw, `设置页里找不到「${SWITCH_LABEL}」开关`);
assert.equal(sw.props.checked, false, '默认（未打开）时开关必须是关的');

// ① 点开：请求里必须有 passImage:true，落盘 true，回读后界面是开
sw.props.onChange(true);
await settleTicks();
{
	const post = calls.find((c) => c.method === 'POST' && c.path === '/models/config');
	assert(post, '点开没有发出保存请求');
	assert.equal(post.body?.models?.vision?.passImage, true, `点开时 payload 必须带 passImage:true：${JSON.stringify(post.body)}`);
	assert.equal(post.body?.models?.vision?.provider, 'p', '点开不能把已选模型弄丢');
	assert.equal(post.body?.models?.vision?.model, 'vl', '点开不能把已选模型弄丢');
	assert.equal(post.body?.models?.vision?.maxTokens, 900, '点开不能把输出额度弄丢');
	assert.equal(readCfg().models?.vision?.passImage, true, '点开必须真的落盘为 true');
	tree = await settle(react, ModelsPane, props);
	sw = switchOf(tree);
	assert.equal(sw.props.checked, true, '保存回读后开关应该显示为开');
	console.log('  ✓ 点开：payload passImage:true → 落盘 true → 回读显示开');
}

// ② 再点关：请求里必须有 passImage:false（不带这个键会被 deepMerge 里的旧 true 吃掉），
//    落盘 false，回读后界面是关 —— 旧实现就红在这里。
calls.length = 0;
sw.props.onChange(false);
await settleTicks();
{
	const post = calls.find((c) => c.method === 'POST' && c.path === '/models/config');
	assert(post, '点关没有发出保存请求');
	assert.equal(post.body?.models?.vision?.passImage, false, `点关时 payload 必须带 passImage:false（不带键 = 关不掉）：${JSON.stringify(post.body)}`);
	assert.equal(post.body?.models?.vision?.provider, 'p', '点关不能把已选模型弄丢');
	assert.equal(readCfg().models?.vision?.passImage, false, '点关必须真的落盘为 false（deepMerge 不能保留旧 true）');
	tree = await settle(react, ModelsPane, props);
	sw = switchOf(tree);
	assert.equal(sw.props.checked, false, '保存回读后开关应该显示为关 —— 旧实现这里还是开');
	const got = calls.some((c) => c.method === 'GET' && c.path === '/models/state');
	assert(got, '保存成功后没有回读 /models/state（开关会一直显示旧值）');
	console.log('  ✓ 点关：payload passImage:false → 落盘 false → 回读显示关');
}

// ③ 再点开一次：来回拨动都成立，且不依赖上一次的残留配置
calls.length = 0;
sw.props.onChange(true);
await settleTicks();
{
	const post = calls.find((c) => c.method === 'POST' && c.path === '/models/config');
	assert.equal(post?.body?.models?.vision?.passImage, true, '再次点开必须重新提交 passImage:true');
	assert.equal(readCfg().models?.vision?.passImage, true, '再次点开必须落盘 true');
	tree = await settle(react, ModelsPane, props);
	assert.equal(switchOf(tree).props.checked, true, '再次点开后回读应该显示开');
	console.log('  ✓ 再点开：来回拨动都成立');
}

console.log('\nvision-pass-image-toggle ok');
db.close();