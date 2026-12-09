// 「社交后端」= 专用浏览器时，CLI 区块只剩「社交后端」开关：「CLI 授权」「CLI 能力」
// 「刷视频补强口播文本」「高级路径」（含展开后的路径输入）都必须消失；切到 CLI 混合模式再出现。
//
// 🔴 不 grep 源码：名字在文件里 ≠ 条件渲染生效。这里用 vm 跑**真的 client.douyin.js**
//    + 最小 hooks 运行时（照 test/desktop-as-master-switch.mjs 的先例），按数据渲染，
//    找 Row 节点的 title，并真的点 Seg 的 onChange 看保存请求与刷新后界面。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../lib/client.douyin.js', import.meta.url), 'utf8');

function createReact() {
	let idx = 0;
	let dirty = false;
	const slots = [];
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

function createUi(react) {
	const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
	const ui = { h };
	for (const name of ['Group', 'Row', 'Button', 'Tag', 'Muted', 'Input', 'Num', 'Area', 'Switch', 'Select', 'State', 'Secret', 'Seg', 'Empty', 'Dot', 'Item', 'IconButton', 'Icon', 'Skeleton', 'Secret']) {
		ui[name] = (props, ...children) => ({
			type: name,
			props: props !== null && typeof props === 'object' ? props : { value: props },
			children,
		});
	}
	// 和 lib/client.js 的 useForm 同形：数据到了才初始化一次，之后本地编辑。
	ui.useForm = (data, init) => {
		const [form, setForm] = react.useState(null);
		react.useEffect(() => { if (data && data.ok !== false && form === null) setForm(init()); }, [data, form]);
		return [form, setForm, (p) => setForm((f) => ({ ...f, ...p }))];
	};
	ui.useConfirm = () => [async () => true, null];
	return ui;
}

function loadPane(react) {
	let factory;
	vm.runInNewContext(source, {
		window: { __ModuleLoader__: { load: (mod) => { factory = mod.factory; } } },
		console,
	});
	assert.equal(typeof factory, 'function', 'client.douyin.js 没有通过 __ModuleLoader__.load 注册');
	return factory((name) => { assert.equal(name, 'react'); return react; }).DouyinPane;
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
	for (let i = 0; i < 30; i++) {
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
const row = (title) => (n) => n.type === 'Row' && n.props?.title === title;

const CLI_STATUS = { ok: true, loggedIn: false, capabilities: { videoPublish: true, comments: true }, version: 'v1.0.6', missingScopes: [] };

function makeState(backend) {
	return {
		ok: true,
		douyin: {
			enabled: false,
			autoReply: false,
			masterName: '', masterUid: '',
			shareCard: false, allowList: [], replyAll: false, replyWindowMinutes: 120,
			links: [], groups: [], groupReply: false, callNames: [],
			browserPref: { kind: 'edge', customPath: '' },
			window: 'background', windowShown: false,
			browse: {
				enabled: false, perDay: 3, videosPerSession: 3, like: false, likeApi: false,
				collect: false, frames: false, framesPerDay: 6, share: true, shareInDm: true,
				mode: 'http', todayCount: 0, running: false,
			},
			host: { state: 'stopped', browsers: [] },
			channel: { running: false },
			recent: [],
			post: { enabled: false, perDay: 1 },
			video: { enabled: false, perDay: 1, provider: 'volc', baseURL: '', baseURLs: {}, model: '', durationSec: 5, aspectRatio: '9:16', resolution: '768P' },
			cli: { socialBackend: backend, binaryPath: 'douyin-open-cli', authDir: '', browseText: false },
			comments: { enabled: false, perHour: 4, emoji: false },
			social: {},
			sharp: true,
		},
	};
}

async function render(backend) {
	const react = createReact();
	const ui = createUi(react);
	const DouyinPane = loadPane(react);
	const calls = [];
	let serverBackend = backend;
	let refreshes = 0;
	const api = async (method, path, body) => {
		calls.push({ method, path, body });
		if (path === '/douyin/uin-candidates') return { ok: true, candidates: [] };
		if (path === '/douyin/cli/status') return CLI_STATUS;
		if (path === '/channels/douyin-config') {
			const next = body?.cli?.socialBackend;
			if (next === 'hybrid' || next === 'browser') serverBackend = next;
			return { ok: true };
		}
		return { ok: true };
	};
	const notify = () => {};
	const props = { data: makeState(backend), refresh: async () => { refreshes++; }, notify, api, relTime: () => '', ui };
	const tree = await settle(react, DouyinPane, props);
	const seg = find(tree, (n) => n.type === 'Seg' && n.props?.label === '社交后端');
	assert(seg, '设置页「抖音开放 CLI」里找不到「社交后端」开关');
	const rerender = () => settle(react, DouyinPane, { ...props, data: makeState(serverBackend) });
	return { tree, seg, calls, rerender, get refreshes() { return refreshes; }, get backend() { return serverBackend; } };
}

const ticks = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const hasCliRows = (tree) => Boolean(find(tree, row('CLI 授权'))) || Boolean(find(tree, row('CLI 能力')));
const hasExtraCliRows = (tree) => Boolean(find(tree, row('刷视频补强口播文本'))) || Boolean(find(tree, row('高级路径')));

// ① 专用浏览器：CLI 区块除「社交后端」开关外一律不显示
{
	const r = await render('browser');
	assert(find(r.tree, row('社交后端')), '「社交后端」行必须保留');
	assert.equal(find(r.tree, row('CLI 授权')), null, '专用浏览器模式下「CLI 授权」行必须隐藏');
	assert.equal(find(r.tree, row('CLI 能力')), null, '专用浏览器模式下「CLI 能力」行必须隐藏');
	assert.equal(find(r.tree, byText('扫码登录')), null, '专用浏览器模式下不应出现「扫码登录」按钮');
	assert.equal(find(r.tree, (n) => n.type === 'State' && textOf(n).includes('未扫码登录')), null, '专用浏览器模式下不应出现「未扫码登录」状态');
	assert.equal(find(r.tree, row('刷视频补强口播文本')), null, '专用浏览器模式下「刷视频补强口播文本」行必须隐藏');
	assert.equal(find(r.tree, row('高级路径')), null, '专用浏览器模式下「高级路径」行必须隐藏');
	console.log('  ✓ 专用浏览器：CLI 授权 / CLI 能力 / 刷视频补强口播文本 / 高级路径 四行隐藏，社交后端开关保留');
}

// ② CLI 混合模式：四行正常显示
{
	const r = await render('hybrid');
	assert(find(r.tree, row('CLI 授权')), 'CLI 混合模式必须显示「CLI 授权」行');
	assert(find(r.tree, row('CLI 能力')), 'CLI 混合模式必须显示「CLI 能力」行');
	assert(find(r.tree, byText('扫码登录')), 'CLI 混合模式必须有「扫码登录」按钮');
	assert(find(r.tree, (n) => n.type === 'State' && textOf(n).includes('未扫码登录')), 'CLI 混合模式必须显示「未扫码登录」状态');
	assert(find(r.tree, row('刷视频补强口播文本')), 'CLI 混合模式必须显示「刷视频补强口播文本」行');
	assert(find(r.tree, row('高级路径')), 'CLI 混合模式必须显示「高级路径」行');
	console.log('  ✓ CLI 混合模式：四行正常显示');
}

// ③ 切到混合模式：真的保存 socialBackend，刷新后两行出现
{
	const r = await render('browser');
	await r.seg.props.onChange('hybrid');
	await ticks();
	const post = r.calls.find((c) => c.method === 'POST' && c.path === '/channels/douyin-config');
	assert(post, '切换社交后端没有发出保存请求');
	assert.equal(post.body?.cli?.socialBackend, 'hybrid', `保存的 socialBackend 不对：${JSON.stringify(post.body?.cli)}`);
	assert(r.refreshes > 0, '保存后没有触发刷新（界面不会跟着变）');
	const tree = await r.rerender();
	assert(find(tree, row('CLI 授权')), '切到 CLI 混合模式后「CLI 授权」行没有出现');
	assert(find(tree, row('CLI 能力')), '切到 CLI 混合模式后「CLI 能力」行没有出现');
	assert(find(tree, row('刷视频补强口播文本')), '切到 CLI 混合模式后「刷视频补强口播文本」行没有出现');
	assert(find(tree, row('高级路径')), '切到 CLI 混合模式后「高级路径」行没有出现');
	console.log('  ✓ 切到 CLI 混合模式：保存 socialBackend=hybrid，刷新后四行出现');
}

// ④ 切回专用浏览器：刷新后四行消失；已展开的「高级路径」输入也不残留
{
	const r = await render('hybrid');
	const expand = find(r.tree, byText('展开'));
	assert(expand, 'CLI 混合模式「高级路径」行缺少「展开」按钮');
	expand.props.onClick();
	let tree = await r.rerender();
	assert(find(tree, row('CLI 可执行路径')), '点「展开」后没有出现「CLI 可执行路径」输入行');
	await r.seg.props.onChange('browser');
	await ticks();
	const post = r.calls.find((c) => c.method === 'POST' && c.path === '/channels/douyin-config');
	assert.equal(post?.body?.cli?.socialBackend, 'browser', `保存的 socialBackend 不对：${JSON.stringify(post?.body?.cli)}`);
	tree = await r.rerender();
	assert.equal(hasCliRows(tree), false, '切回专用浏览器后 CLI 授权 / CLI 能力两行必须消失');
	assert.equal(hasExtraCliRows(tree), false, '切回专用浏览器后刷视频补强口播文本 / 高级路径两行必须消失');
	assert.equal(find(tree, row('CLI 可执行路径')), null, '切回专用浏览器后已展开的高级路径输入行必须消失');
	const seg = find(tree, (n) => n.type === 'Seg' && n.props?.label === '社交后端');
	assert.equal(seg.props.value, 'browser', '刷新后「社交后端」开关没跟着变回专用浏览器');
	console.log('  ✓ 切回专用浏览器：保存 socialBackend=browser，刷新后四行（含已展开输入）消失');
}

console.log('douyin-cli-rows-backend ok');