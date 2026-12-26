// 已装平台插件的正式通道页（lib/client.platform-plugin.js）与「平台」组动态子页签。
//
// 🔴 为什么不用 grep：v0.19.19 的 #267 就是「名字在文件里但不在作用域里」——grep 型断言照样全绿，
//    点下去抛 ReferenceError。这里**真渲染**：
//    · ① 真 client.platform-plugin.js + 最小 hooks 运行时 + 假 ui：boolean 字段必须是 ui.Switch
//      （不是 input[type=checkbox]），拨一下之后保存体里该字段是 true/false，secret 留空不进保存体。
//    · ② 真 lib/client.js 的 FishSoulSection：已装插件名出现在「平台」子页签里、插件目录永远最后；
//      一个插件都没装时子页签栏跟改动前逐项一致。
//    · ③ 红验证：把 boolean 渲染临时改回 input[type=checkbox]，第 ① 组断言必须红。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const pluginChunkUrl = new URL('../lib/client.platform-plugin.js', import.meta.url);
const mainUrl = new URL('../lib/client.js', import.meta.url);

/** 最小 react：useState 真能改值并触发重渲染；useEffect 按依赖数组判重跑。 */
function createReact() {
	let idx = 0;
	let dirty = false;
	let slots = [];
	let effects = [];
	const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
	const react = {
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
		Fragment: 'Fragment',
		useState(init) {
			const i = idx++;
			if (slots[i] === undefined || slots[i].kind !== 'state') slots[i] = { kind: 'state', value: typeof init === 'function' ? init() : init };
			const slot = slots[i];
			return [slot.value, (v) => { slot.value = typeof v === 'function' ? v(slot.value) : v; dirty = true; }];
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
		useCallback(fn) { return fn; },
		useMemo(fn) { return fn(); },
	};
	return {
		...react,
		begin() { idx = 0; dirty = false; effects = []; },
		takeEffects() { const e = effects; effects = []; return e; },
		get dirty() { return dirty; },
	};
}

/** 假 ui：Switch / Secret / Input / Area 是**组件**（分块用 h(Switch, …)），其余是普通函数（子元素从第二个参数起）。 */
function createUi(react) {
	const h = react.createElement;
	const ui = { h };
	for (const name of ['Group', 'Row', 'Button', 'Tag', 'State']) {
		ui[name] = (props, ...kids) => ({ type: name, props: props ?? {}, children: kids.flat(Infinity) });
	}
	for (const name of ['Switch', 'Secret', 'Input', 'Area']) {
		ui[name] = { [name]: function (props) { return { type: name, props: props ?? {}, children: [] }; } }[name];
	}
	return ui;
}

// ui.Switch / ui.Secret 是**组件**（分块写 h(Switch, …)），所以树上 type 是函数引用；
// 用假 ui 时把它的标记名带上，断言时就能按「这是 Switch 组件」认出来。
const mark = (node) => typeof node?.type === 'function' && node.type.name !== '' ? { ...node, type: node.type.name } : node;
const findAll = (node, test, out = []) => {
	if (Array.isArray(node)) { for (const child of node) findAll(child, test, out); return out; }
	if (!node || typeof node !== 'object') return out;
	const marked = mark(node);
	if (test(marked)) out.push(marked);
	for (const child of marked.children ?? []) findAll(child, test, out);
	return out;
};
const find = (node, test) => findAll(node, test)[0] ?? null;
// 组件节点（h(Tabs, …)、h(Switch, …)）的 type 是函数引用，mark 会换成名字字符串；
// 需要按「是不是这个组件」找节点时用原 type 判，不能用 mark 后的 findAll。
const findByType = (node, type) => {
	if (Array.isArray(node)) { for (const child of node) { const hit = findByType(child, type); if (hit) return hit; } return null; }
	if (!node || typeof node !== 'object') return null;
	if (node.type === type) return node;
	for (const child of node.children ?? []) { const hit = findByType(child, type); if (hit) return hit; }
	return null;
};
const textOf = (node) => {
	if (node === null || node === undefined) return '';
	if (typeof node !== 'object') return String(node);
	return (node.children ?? []).map(textOf).join('');
};

function loadPluginChunk(react, source) {
	let factory;
	vm.runInNewContext(source, { window: { __ModuleLoader__: { load: (mod) => { factory = mod.factory; } } } });
	assert.equal(typeof factory, 'function', 'client.platform-plugin.js 没有通过 __ModuleLoader__.load 注册');
	return factory((name) => {
		if (name === 'react') return react;
		throw new Error(`意外的 require：${name}`);
	});
}

const PLUGIN = {
	id: 'qq-group-admin',
	name: 'QQ 群管理',
	status: { connected: false, lastError: 'SnowLuma 没跑' },
	configView: { enabled: true, announce: false, groupId: '1125962189', hasSecret: true },
	configFields: [
		{ key: 'enabled', label: '启用 QQ 群管理', type: 'boolean' },
		{ key: 'announce', label: '发版公告', type: 'boolean', hint: 'npm 有新版本时发到群里' },
		{ key: 'groupId', label: '群号', type: 'text' },
		{ key: 'notes', label: '备注', type: 'lines' },
		{ key: 'accessToken', label: '访问令牌', type: 'secret', hasKey: 'hasSecret' }
	],
	recentPeers: []
};

async function settle(react, Component, props) {
	let tree;
	for (let i = 0; i < 20; i++) {
		react.begin();
		tree = Component(props);
		for (const fn of react.takeEffects()) fn();
		await new Promise((r) => setImmediate(r));
		if (!react.dirty) return tree;
	}
	throw new Error('渲染一直没稳定（setState 循环）');
}

/**
 * 第 ① 组断言。抽成函数：红验证要把同一组断言跑在「boolean 退回原生 checkbox」的变异源码上，
 * 期望它**抛**。
 */
async function assertPluginPane(source, label) {
	const react = createReact();
	const ui = createUi(react);
	const { PlatformPluginPane } = loadPluginChunk(react, source);
	const calls = [];
	const api = async (method, path, body) => { calls.push({ method, path, body }); return { ok: true }; };
	const props = { api, ui, plugin: PLUGIN, refresh: () => {} };

	let tree = await settle(react, PlatformPluginPane, props);

	// 结构：Group 卡片 + 第一行「<名称> 接入」+ 开关
	const accessRow = find(tree, (n) => n.type === 'Row' && textOf(n.props?.title) === 'QQ 群管理 接入');
	assert.ok(accessRow, `${label}：应渲染第一行「QQ 群管理 接入」`);
	assert.ok(find(accessRow, (n) => n.type === 'Switch'), `${label}：接入行应是 ui.Switch`);
	// 「保存配置」「重新连接」在操作行
	const saveBtn = find(tree, (n) => n.type === 'Button' && textOf(n).includes('保存配置'));
	const reconnectBtn = find(tree, (n) => n.type === 'Button' && textOf(n).includes('重新连接'));
	assert.ok(saveBtn, `${label}：应有「保存配置」按钮`);
	assert.ok(reconnectBtn, `${label}：应有「重新连接」按钮`);

	// boolean 字段：必须是 Switch，绝不能是 input[type=checkbox]
	const switches = findAll(tree, (n) => n.type === 'Switch');
	const announceSwitch = switches.find((n) => n.props?.label === '发版公告');
	assert.ok(announceSwitch, `${label}：boolean 字段「发版公告」必须渲染成 ui.Switch`);
	const nativeCheckboxes = findAll(tree, (n) => n.type === 'input' && n.props?.type === 'checkbox');
	assert.deepEqual(nativeCheckboxes, [], `${label}：插件配置里不允许出现原生 input[type=checkbox]`);

	// secret 用 ui.Secret，lines 用 Area，text 用 Input
	assert.ok(find(tree, (n) => n.type === 'Secret'), `${label}：secret 字段应走 ui.Secret`);
	assert.ok(find(tree, (n) => n.type === 'Area'), `${label}：lines 字段应走 ui.Area`);
	assert.ok(find(tree, (n) => n.type === 'Input'), `${label}：text 字段应走 ui.Input`);

	// 拨一下开关 → 保存体里该字段是 true
	assert.equal(announceSwitch.props.checked, false, `${label}：初值来自 configView`);
	announceSwitch.props.onChange(true);
	tree = await settle(react, PlatformPluginPane, props);
	const afterSwitch = findAll(tree, (n) => n.type === 'Switch').find((n) => n.props?.label === '发版公告');
	assert.equal(afterSwitch.props.checked, true, `${label}：拨开关后 checked 应变 true（onChange 收布尔值，不是事件）`);

	find(tree, (n) => n.type === 'Button' && textOf(n).includes('保存配置')).props.onClick();
	await new Promise((r) => setImmediate(r));
	const saveCall = calls.find((c) => c.method === 'POST' && c.path === '/ext-platforms/qq-group-admin/config');
	assert.ok(saveCall, `${label}：点「保存配置」应发 POST /ext-platforms/<id>/config`);
	assert.equal(saveCall.body.announce, true, `${label}：保存体里 boolean 字段必须是 true/false，实际：${JSON.stringify(saveCall.body)}`);
	assert.equal(saveCall.body.enabled, true, `${label}：接入开关的 enabled 也要进保存体`);
	assert.equal(typeof saveCall.body.groupId, 'string', `${label}：text 字段按字符串保存`);
	assert.equal(JSON.stringify(saveCall.body.notes), '[]', `${label}：lines 字段拆成数组`);
	assert.ok(!('accessToken' in saveCall.body), `${label}：secret 留空时绝不能出现在保存体里（会冲掉已存密钥）`);

	// 再拨回去 → false
	afterSwitch.props.onChange(false);
	tree = await settle(react, PlatformPluginPane, props);
	find(tree, (n) => n.type === 'Button' && textOf(n).includes('保存配置')).props.onClick();
	await new Promise((r) => setImmediate(r));
	const saves = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/config'));
	assert.equal(saves.at(-1).body.announce, false, `${label}：拨回去保存体里应是 false`);

	// 接入开关：拨一下立刻存（跟 QQ 页「QQ 接入」一个手感）
	const accessSwitch = find(tree, (n) => n.type === 'Switch' && n.props?.label === 'QQ 群管理 接入');
	assert.ok(accessSwitch, `${label}：接入行开关应在`);
	accessSwitch.props.onChange(false);
	await new Promise((r) => setImmediate(r));
	const afterAccess = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/config')).at(-1);
	assert.equal(afterAccess.body.enabled, false, `${label}：拨接入开关应立刻保存 enabled=false`);

	// 「重新连接」走 action 路由
	find(tree, (n) => n.type === 'Button' && textOf(n).includes('重新连接')).props.onClick();
	await new Promise((r) => setImmediate(r));
	const actionCall = calls.find((c) => c.method === 'POST' && c.path === '/ext-platforms/qq-group-admin/action');
	assert.ok(actionCall, `${label}：「重新连接」应发 POST /ext-platforms/<id>/action`);
	assert.equal(actionCall.body.action, 'reconnect');
}

// ── ① 插件页：boolean 一律 Switch + 保存体形状 ──
const pluginSource = readFileSync(pluginChunkUrl, 'utf8');
await assertPluginPane(pluginSource, '①');
console.log('  ✓ ① 插件页：boolean 走 ui.Switch、接入开关即时保存、secret 留空不进保存体、动作走 action 路由');

// ── ①b 没声明 enabled 的插件：不造假开关、不写 enabled；语音工具链/连接提示有则显示 ──
{
	const react = createReact();
	const ui = createUi(react);
	const { PlatformPluginPane } = loadPluginChunk(react, pluginSource);
	const calls = [];
	const api = async (method, path, body) => { calls.push({ method, path, body }); return { ok: true }; };
	const bare = {
		id: 'no-enabled',
		name: '没有开关的插件',
		status: { connected: false, lastError: '连不上', voiceToolchain: 'silk_v3_encoder 可用' },
		configView: { groupId: '1' },
		configFields: [{ key: 'groupId', label: '群号', type: 'text' }],
		recentPeers: []
	};
	let tree = await settle(react, PlatformPluginPane, { api, ui, plugin: bare, refresh: () => {} });
	assert.equal(find(tree, (n) => n.type === 'Row' && textOf(n.props?.title) === '没有开关的插件 接入'), null,
		'①b：插件没声明 enabled 时不应渲染接入行/接入开关');
	const hintRows = findAll(tree, (n) => n.type === 'Row').map((n) => textOf(n.props?.title));
	assert.ok(hintRows.includes('连接提示'), `①b：status.lastError 应显示「连接提示」行，实际行：${JSON.stringify(hintRows)}`);
	assert.ok(hintRows.includes('语音工具链'), `①b：status.voiceToolchain 应显示「语音工具链」行（改版时曾被删掉），实际行：${JSON.stringify(hintRows)}`);
	const voiceRow = find(tree, (n) => n.type === 'Row' && textOf(n.props?.title) === '语音工具链');
	assert.equal(textOf(voiceRow.props?.hint), 'silk_v3_encoder 可用', '①b：语音工具链行应显示状态原文');
	find(tree, (n) => n.type === 'Button' && textOf(n).includes('保存配置')).props.onClick();
	await new Promise((r) => setImmediate(r));
	const save = calls.find((c) => c.method === 'POST' && c.path === '/ext-platforms/no-enabled/config');
	assert.ok(save, '①b：点「保存配置」应发 POST /ext-platforms/<id>/config');
	assert.ok(!('enabled' in save.body), `①b：没声明 enabled 的插件，保存体里绝不能出现 enabled，实际：${JSON.stringify(save.body)}`);
	assert.equal(save.body.groupId, '1', '①b：其余字段照常保存');
	console.log('  ✓ ①b 没声明 enabled 的插件：不造接入开关、保存体不写 enabled；连接提示与语音工具链行有则显示');
}
// ── ② 主面板：「平台」组子页签动态拼接 ──
{
	const mainSource = readFileSync(mainUrl, 'utf8');
	// client-lint 钉着的两条原文必须还在
	assert.match(mainSource, /\["channels", "平台", \[\["qq", "QQ"\], \["bili", "B站"\], \["douyin", "抖音"\], \["platform-catalog", "插件目录"\]\]\]/);
	assert.match(mainSource, /const tabs = tab === "guide" \? \[\] : SUBTABS\[tab\] \?\? \[\]/);
	assert.match(mainSource, /const subtabs = tab === "channels" \?/);

	function makeStorage() {
		const map = new Map();
		return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); } };
	}
	function loadMain(platforms, storage) {
		let factory;
		let activeRunner = null;
		const react = {
			createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
			Component: class {},
			Fragment: 'Fragment',
			useState(initial) { return activeRunner.useState(initial); },
			useRef(initial) { return activeRunner.useRef(initial); },
			useEffect(effect, deps) { return activeRunner.useEffect(effect, deps); },
			useCallback(callback) { return callback; },
		};
		function hookRunner(component, initialStates = []) {
			const slots = initialStates.map((value) => ({ value }));
			let cursor = 0;
			let dirty = false;
			let pending = [];
			let view = null;
			const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
			const runner = {
				useState(initial) {
					const index = cursor++;
					if (!slots[index]) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
					return [slots[index].value, (next) => {
						const value = typeof next === 'function' ? next(slots[index].value) : next;
						if (Object.is(value, slots[index].value)) return;
						slots[index].value = value;
						dirty = true;
					}];
				},
				useRef(initial) {
					const index = cursor++;
					if (!slots[index]) slots[index] = { current: initial };
					return slots[index];
				},
				useEffect(effect, deps) {
					const index = cursor++;
					const previous = slots[index];
					if (previous && sameDeps(previous.deps, deps)) return;
					pending.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect() ?? null }; });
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
			};
			return runner;
		}
		vm.runInNewContext(mainSource.replace(
			'exports.apply = apply;',
			'exports.__pluginTabs = { FishSoulSection, GroupedTabs, Tabs }; exports.apply = apply;',
		), {
			window: {
				__ModuleLoader__: { load: ({ factory: loaded }) => { factory = loaded; } },
				localStorage: storage ?? makeStorage(),
				addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {},
			},
			fetch: async (url) => {
				if (url.endsWith('/ui/panel.css')) return { ok: true, text: async () => '' };
				if (url.endsWith('/update/state')) return { status: 200, ok: true, json: async () => ({ ok: true, hasUpdate: false }) };
				if (url.endsWith('/onboarding/state')) return { status: 200, ok: true, json: async () => ({ ok: true, dismissed: true, steps: [{ done: true }] }) };
				if (url.endsWith('/ext-platforms/state')) return { status: 200, ok: true, json: async () => ({ ok: true, platforms }) };
				return { status: 200, ok: true, json: async () => ({ ok: true }) };
			},
			setInterval: () => 0,
			clearInterval: () => {},
			setTimeout: () => 0,
			clearTimeout: () => {},
			console,
		});
		const controls = factory((name) => {
			if (name === 'react') return react;
			throw new Error(`缺少可选模块 ${name}`);
		}).__pluginTabs;
		return { controls, hookRunner };
	}

	async function platformSubtabs(platforms, storage) {
		const { controls, hookRunner } = loadMain(platforms, storage);
		// 槽位（跟真 FishSoulSection 的 hooks 顺序一一对应）：
		//   0=css、1=useEffect、2=guideVisible、3=tab、4=subtab；5 起是 ref。
		// 存储里没有位置时，默认种子就是「平台 → QQ」。
		const main = hookRunner(controls.FishSoulSection, ['', undefined, ...(storage === undefined ? [true, 'channels', 'qq'] : [true])]);
		const ticks = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
		main.flush();
		await ticks();
		main.flush();
		await ticks();
		const tabsNode = findByType(main.flush(), controls.Tabs);
		assert.ok(tabsNode, '「平台」组应渲染子页签栏');
		// Tabs 组件的 props.items 就是真正喂给子页签栏的列表（含动态拼进来的插件）
		const items = tabsNode.props.items;
		return { ids: items.map(([id]) => id), names: items.map(([, label]) => label), selected: tabsNode.props.value };
	}

	// 装了插件：QQ | B站 | 抖音 | 群管理 | 插件目录
	const withPlugin = await platformSubtabs([{ id: 'qq-group-admin', name: 'QQ 群管理', status: {}, configView: {}, configFields: [] }]);
	// items 是在 vm 里造的数组（跨 realm 原型不同），比较一律走 JSON
	assert.equal(JSON.stringify(withPlugin.names), JSON.stringify(['QQ', 'B站', '抖音', 'QQ 群管理', '插件目录']),
		`已装插件应各占一格、名字取 adapter 的 name、插件目录永远最后，实际：${JSON.stringify(withPlugin.names)}`);
	assert.equal(withPlugin.ids[3], 'ext-qq-group-admin', '插件子页签 id 用 ext- 前缀，跟静态 id 不撞车');
	assert.equal(withPlugin.ids.at(-1), 'platform-catalog', '插件目录永远排最后');

	// 一个都没装：子页签栏跟改动前逐项一致
	const without = await platformSubtabs([]);
	assert.equal(JSON.stringify(without.ids), JSON.stringify(['qq', 'bili', 'douyin', 'platform-catalog']),
		`没装任何平台插件时子页签栏必须与原来完全一致，实际：${JSON.stringify(without.ids)}`);
	assert.equal(JSON.stringify(without.names), JSON.stringify(['QQ', 'B站', '抖音', '插件目录']));

	// 位置记忆：记住 ext- 子页后重挂要能恢复；插件卸了要回落 qq
	const rememberedStorage = makeStorage();
	rememberedStorage.setItem('fish-soul:panel-nav', JSON.stringify({
		v: 1, tab: 'channels', subtab: 'ext-qq-group-admin', remembered: { channels: 'ext-qq-group-admin' }
	}));
	const restored = await platformSubtabs([{ id: 'qq-group-admin', name: 'QQ 群管理', status: {}, configView: {}, configFields: [] }], rememberedStorage);
	assert.equal(restored.selected, 'ext-qq-group-admin', `记住的插件子页应能恢复，实际：${restored.selected}`);
	const gone = await platformSubtabs([], rememberedStorage);
	assert.equal(gone.selected, 'qq', `插件卸载后应回落 qq，实际：${gone.selected}`);
	assert.equal(JSON.stringify(gone.ids), JSON.stringify(['qq', 'bili', 'douyin', 'platform-catalog']));
	console.log('  ✓ ② 主面板：已装插件各占一格子页签、插件目录最后、没装时与原来一致；client-lint 两条断言仍成立');
}

// ── ③ 红验证：boolean 退回原生 checkbox ⇒ 第 ① 组必须红 ──
{
	const mutated = pluginSource.replace(
		'h(Switch, { label: f.label, checked: draft[f.key] === true, onChange: (v) => setVal(f.key, v === true) })',
		'h("input", { type: "checkbox", checked: draft[f.key] === true, onChange: (e) => setVal(f.key, e.target.checked) })'
	);
	assert.notEqual(mutated, pluginSource, '红验证的变异没生效（源码形状变了？）');
	let threw = null;
	try {
		await assertPluginPane(mutated, '③变异');
	} catch (error) {
		threw = error;
	}
	assert.ok(threw, '把 boolean 渲染改回 input[type=checkbox] 后，第 ① 组断言必须红（否则这组断言是摆设）');
	assert.match(String(threw.message), /ui\.Switch|input\[type=checkbox\]/, `红的原因应是「没有 Switch / 出现原生 checkbox」，实际：${threw.message}`);
	// 还原绿：真实源码仍然全绿
	await assertPluginPane(pluginSource, '③还原');
	console.log('  ✓ ③ 红验证：boolean 退回原生 checkbox ⇒ 断言红；还原 ⇒ 绿');
}

console.log('platform plugin pane ok');
