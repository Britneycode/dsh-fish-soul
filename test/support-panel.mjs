// 「问客服」面板（client.support.js）真渲染：vm 里跑真文件 + 最小 hooks 运行时。
//
// 为什么不用 grep：这个仓库栽过「名字在文件里但不在作用域里」——
//   只有真渲染一遍、真点按钮、看发出去的请求，才算证明这一页能用。
// 守四件事：
//   ① 打开就发 GET /support/state，状态卡把快照说成人话（QQ 昵称 / 主人 QQ / 模型不可用）；
//   ② 示例问题点一下就发 POST /support/ask，带的是那句问题原文；
//   ③ 离线分诊的气泡上有「离线分诊」标注，被拦的气泡上有「已拦截」；
//   ④ 自己打的字按回车也发请求。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../lib/client.support.js', import.meta.url), 'utf8');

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
		}
	};
	return {
		...react,
		begin() { idx = 0; dirty = false; effects = []; },
		takeEffects() { const e = effects; effects = []; return e; },
		get dirty() { return dirty; }
	};
}

/** 最小 ui：都是普通函数（和 client.js 的 ui 一样，不是组件），返回普通对象就够走查。 */
function createUi(react) {
	const h = react.createElement;
	const ui = { h };
	const plain = ['Group', 'Row', 'Button', 'Muted', 'Tag', 'Notice', 'Empty', 'Skeleton', 'Input'];
	for (const name of plain) {
		ui[name] = (props, ...children) => ({
			type: name,
			props: props !== null && typeof props === 'object' ? props : { value: props },
			children: children.flat()
		});
	}
	// 真实的 Group / Row 把 title / hint 画进子节点（client.js 里就是这么渲染的）；
	// 假 ui 里也得放进 children，否则「状态卡说了什么」取不到文本。
	ui.Group = (props, ...children) => ({ type: 'Group', props, children: [props?.title ?? '', ...(props?.aside ? [props.aside] : []), ...children.flat()] });
	ui.Row = (props, ...children) => ({ type: 'Row', props, children: [props?.title ?? '', props?.hint ?? '', ...children.flat()] });
	ui.Tag = (text, tone) => ({ type: 'Tag', props: { tone }, children: [text] });
	ui.Muted = (text) => ({ type: 'Muted', props: {}, children: [text] });
	ui.Notice = (props) => ({ type: 'Notice', props, children: [] });
	ui.Empty = (props) => ({ type: 'Empty', props, children: [] });
	ui.Skeleton = (props) => ({ type: 'Skeleton', props, children: [] });
	return ui;
}

const STATE = {
	ok: true,
	modelAvailable: false,
	questions: ['她不理我，一条都不回', '群里 @ 她也不说话', '端口 3001 连不上'],
	snapshot: {
		pluginVersion: '0.20.7', nodeVersion: '22.12.0', platform: 'win32',
		model: { available: false, hostDefault: '', providerCount: 0 },
		onboarding: { done: 3, total: 7, steps: [] },
		qq: { enabled: true, connected: true, nickname: '小鱼', friendCount: 12, masterQqFilled: true, groupAllowCount: 2, allGroups: false, lastError: '' },
		bili: { enabled: false, loggedIn: false },
		douyin: { enabled: false, connected: false, paused: false, running: false },
		diagnose: []
	}
};

function makeApi() {
	const calls = [];
	const api = async (method, path, body) => {
		calls.push({ method, path, body });
		if (path === '/support/state') return STATE;
		if (path === '/support/ask') {
			const text = String(body?.text ?? '');
			if (text.includes('令牌')) return { ok: true, sessionId: 'support-1', mode: 'blocked', reply: '这条消息我没发出去：里面像是有本机已配置的凭据。', flags: ['outbound:secret-value'] };
			return { ok: true, sessionId: 'support-1', mode: 'offline', reply: '可能是「群里 @ 她也不说话」：\n1) 把群号填进「只在这些群」。', flags: [] };
		}
		return { ok: false, error: `意外请求 ${path}` };
	};
	return { api, calls };
}

const textOf = (node) => {
	if (node === null || node === undefined) return '';
	if (typeof node !== 'object') return String(node);
	return [node.children ?? []].flat(Infinity).map(textOf).join('');
};
function walk(node, out = []) {
	if (node === null || typeof node !== 'object') return out;
	out.push(node);
	for (const c of [node.children ?? []].flat(Infinity)) walk(c, out);
	return out;
}
const allNodes = (tree) => walk(tree).filter((n) => typeof n.type === 'string');
const texts = (tree) => allNodes(tree).map(textOf).join('\n');

const ticks = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

async function boot() {
	const react = createReact();
	const ui = createUi(react);
	const { api, calls } = makeApi();
	let factory = null;
	const sandbox = {
		window: { __ModuleLoader__: { load: (mod) => { factory = mod.factory; } } },
		console, Date, JSON, Math, Number, String, Object, Array, Promise, setInterval, clearInterval, setTimeout, clearTimeout
	};
	vm.createContext(sandbox);
	vm.runInContext(source, sandbox);
	assert.equal(typeof factory, 'function', 'client.support.js 没有通过 __ModuleLoader__.load 注册');
	const mod = factory((name) => {
		if (name === 'react') return react;
		throw new Error(`意外的 require：${name}`);
	});
	const Pane = mod.SupportPane;
	assert.equal(typeof Pane, 'function', '要导出 SupportPane');
	const render = async () => {
		let tree = null;
		for (let i = 0; i < 12; i++) {
			react.begin();
			tree = Pane({ api, notify: () => {}, ui });
			for (const fn of react.takeEffects()) fn();
			await ticks();
			if (!react.dirty) return tree;
		}
		throw new Error('渲染一直没稳定（setState 循环）');
	};
	const tree = await render();
	return { tree, render, calls, ui };
}

// ① 状态卡
{
	const r = await boot();
	assert.ok(r.calls.some((c) => c.method === 'GET' && c.path === '/support/state'), '打开这一页要发 GET /support/state');
	const t = texts(r.tree);
	assert.match(t, /现在的情况/, '要有状态卡');
	assert.match(t, /已连上（小鱼）/, `状态卡要说人话（QQ 连上没），实际：${t.slice(0, 200)}`);
	assert.match(t, /3\/7 步完成/, '状态卡要显示首次引导进度');
	assert.match(t, /离线分诊/, '没模型时标出离线分诊');
	assert.match(t, /v0\.20\.7/, '状态卡要显示版本');
	assert.match(t, /DSH 里还没配模型/, '没模型时状态卡要说清楚这几条是离线排查步骤');
	console.log('  ✓ ① 打开就拉状态，状态卡把快照说成人话');
}

// ② 示例问题：点一下就发 POST，带那句原文
{
	const r = await boot();
	const btn = allNodes(r.tree).find((n) => n.type === 'Button' && textOf(n).includes('群里 @ 她也不说话'));
	assert.ok(btn, '示例问题按钮没渲染出来');
	await btn.props.onClick();
	await ticks();
	const post = r.calls.find((c) => c.method === 'POST' && c.path === '/support/ask');
	assert.ok(post, '点示例问题要发 POST /support/ask');
	assert.equal(post.body.text, '群里 @ 她也不说话', `发出去的要是那句原文，实际：${JSON.stringify(post.body)}`);
	console.log('  ✓ ② 示例问题点一下就发 POST /support/ask');
}

// ③ 气泡：离线标注 + 拦截标注
{
	const r = await boot();
	const say = async (text) => {
		let tree = await r.render();
		allNodes(tree).find((n) => n.type === 'input').props.onChange({ target: { value: text } });
		tree = await r.render();
		allNodes(tree).find((n) => n.type === 'input').props.onKeyDown({ key: 'Enter', preventDefault() {} });
		await ticks();
		return r.render();
	};
	let tree = await say('群里 @ 她也不说话');
	assert.match(texts(tree), /可能是「群里 @ 她也不说话」/, '回复要渲染成气泡');
	assert.match(texts(tree), /离线分诊/, '离线回答要有「离线分诊」标注');
	tree = await say('我的令牌是多少');
	assert.match(texts(tree), /已拦截/, '被 defense 拦的提问要有提示');
	assert.match(texts(tree), /没发出去/, '拦截要显示后端给的那句人话');
	console.log('  ✓ ③ 气泡渲染：离线分诊 / 已拦截都有标注');
}

// ④ 输入框 + 回车也能问
{
	const r = await boot();
	const input = allNodes(r.tree).find((n) => n.type === 'input');
	assert.ok(input, '要有输入框');
	input.props.onChange({ target: { value: '群里 @ 她也不说话' } });
	await r.render();
	const after = await r.render();
	const input2 = allNodes(after).find((n) => n.type === 'input');
	input2.props.onKeyDown({ key: 'Enter', preventDefault() {} });
	await ticks();
	const post = r.calls.find((c) => c.method === 'POST' && c.path === '/support/ask');
	assert.ok(post, '回车要发请求');
	assert.equal(post.body.text, '群里 @ 她也不说话', '发的是输入框里的字');
	console.log('  ✓ ④ 自己打字回车也能问');
}

console.log('support-panel ok');
