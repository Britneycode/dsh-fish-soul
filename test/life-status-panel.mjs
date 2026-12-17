// 当前状态区块的真渲染：vm 跑真 client.js，用最小 hooks 运行时断言真实输出
// （#267：不用 grep 源码断言面板内容）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let factory;
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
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

/** 最小 hooks 运行时（同 life-clock-refresh），额外保留 props 供 flush 重渲染。 */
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

const fetchCalls = [];
vm.runInNewContext(source.replace(
	'exports.apply = apply;',
	'exports.__statusTest = { LifePane, LifeStatus }; exports.apply = apply;',
), {
	window: {
		__ModuleLoader__: { load: ({ factory: loaded }) => { factory = loaded; } },
		localStorage: { getItem: () => null, setItem: () => {} },
		addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {},
	},
	fetch: async (url, init) => { fetchCalls.push({ url, init }); return { ok: true, text: async () => '', json: async () => ({ ok: true }) }; },
	setInterval: () => 1,
	clearInterval: () => {},
	setTimeout: () => 1,
	clearTimeout: () => {},
	console,
});
const controls = factory((name) => {
	if (name === 'react') return react;
	throw new Error(`缺少可选模块 ${name}`);
}).__statusTest;

function textOf(node) {
	if (node === null || node === undefined || node === true || node === false) return '';
	if (Array.isArray(node)) return node.map(textOf).join(' ');
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (typeof node !== 'object') return '';
	return textOf(node.children);
}
function findNode(node, predicate) {
	if (Array.isArray(node)) {
		for (const child of node) { const hit = findNode(child, predicate); if (hit) return hit; }
		return null;
	}
	if (!node || typeof node !== 'object') return null;
	if (predicate(node)) return node;
	return findNode(node.children, predicate);
}

const SNAPSHOT = {
	updatedAt: Date.parse('2030-01-01T02:00:00Z'),
	virtualAt: Date.parse('2030-01-01T02:00:00Z'),
	virtualDate: '2030-01-01',
	virtualTime: '10:00',
	source: 'digest',
	tone: '元气',
	mood: { label: '开心', reason: '被夸了', level: 2 },
	current: { range: '08:30 - 12:00', activity: '写代码', availability: 'busy' },
	next: { range: '14:00 - 17:00', activity: '出去散步', availability: 'idle' }
};
const DATA = {
	ok: true,
	clock: { virtualNowMs: SNAPSHOT.virtualAt, timeScale: 1, isAccelerated: false },
	today: {
		dailyMoodTone: '元气',
		currentSlot: { range: '08:30 - 12:00', activity: '写代码', availability: 'busy' },
		scheduleSummary: [],
		proactiveCount: 0,
		dailyMaxCount: 10
	},
	proactiveConfig: { enabled: true },
	statusSnapshot: SNAPSHOT
};

// ① 数据真的进到面板区块：LifePane 把 statusSnapshot 原样交给 LifeStatus
{
	const runner = hookRunner(controls.LifePane);
	runner.render({ data: DATA, refresh() {}, notify() {}, subscribeClock: () => () => {}, getClockMs: () => SNAPSHOT.virtualAt });
	const view = runner.flush();
	const statusNode = findNode(view, (node) => node.type === controls.LifeStatus);
	assert.ok(statusNode, '主动开口页里要渲染「当前状态」区块');
	assert.equal(statusNode.props.snapshot, SNAPSHOT, '区块必须拿到接口里的 statusSnapshot');
}

// ② 区块真实渲染：心情 / 在干嘛 / 接下来 / 更新时间
{
	const runner = hookRunner(controls.LifeStatus);
	runner.render({ snapshot: SNAPSHOT });
	const text = textOf(runner.flush());
	for (const expected of ['当前状态', '心情', '开心', '被夸了', '在干嘛', '写代码', '08:30 - 12:00', '接下来', '出去散步', '14:00 - 17:00', '更新于']) {
		assert.ok(text.includes(expected), `区块应显示「${expected}」，实际：${text.replace(/\s+/g, ' ')}`);
	}
}

// ③ 还没有快照：给出明确的空态，不显示假数据
{
	const runner = hookRunner(controls.LifeStatus);
	runner.render({ snapshot: null });
	const text = textOf(runner.flush());
	assert.ok(text.includes('当前状态'));
	assert.ok(text.includes('还没有快照'));
	assert.ok(text.includes('聊完自动记或睡前整理后会更新'));
	assert.ok(!text.includes('写代码'), '没有快照时不能显示旧数据');
}

// ④ #380 面板读入归一：state 回显坏旧值时，保存无关字段不能把 bogus 原样提交回去
{
	fetchCalls.length = 0;
	const data = { ...DATA, proactiveConfig: { enabled: true, timeDisplay: "bogus", suppressHostContext: false } };
	const runner = hookRunner(controls.LifePane);
	runner.render({
		data,
		refresh() {}, notify() {},
		subscribeClock: () => () => {},
		getClockMs: () => SNAPSHOT.virtualAt,
	});
	const view = runner.flush();
	const seg = findNode(view, (n) => n.props?.["role"] === "radiogroup" && n.props?.["aria-label"] === "时间显示");
	assert.ok(seg, '主动开口页应渲染「时间显示」三段控件');
	const firstRadio = findNode(seg.children, (n) => n.props?.["role"] === "radio");
	assert.ok(firstRadio, '时间显示应有三段选项');
	assert.equal(firstRadio.props["aria-checked"], true, '坏旧值回显时面板应选中「自动」');
	assert.ok(textOf(firstRadio).includes("自动"), '第一段应是「自动」');
	// Switch 是组件 vnode（本 harness 不自动展开），先取组件再取它渲染出的 button
	const sw = findNode(view, (n) => typeof n.type === 'function' && n.type.name === 'Switch' && n.props?.label === '主动开口');
	assert.ok(sw, '主动开口开关应渲染');
	// 保存的是无关字段（enabled）；body 里的 timeDisplay 必须来自面板归一后的 auto
	sw.type(sw.props).props.onClick();
	assert.equal(fetchCalls.length, 1, '点开关应发一次保存');
	assert.ok(String(fetchCalls[0].url).endsWith('/life/proactive-config'), `保存应打到 /life/proactive-config，实际 ${fetchCalls[0].url}`);
	assert.equal(JSON.parse(fetchCalls[0].init.body).timeDisplay, "auto", '坏旧值不能原样提交，否则路由会拒绝这次无关字段的保存');
	console.log('✓ #380 面板读入：bogus 回显归一为 auto，保存无关字段的 body.timeDisplay === auto');
}

// ⑤ #447：主人 QQ 的兜底目标由后端解析；真实面板不得再误报缺少发送目标
function renderLifeText(data) {
	const runner = hookRunner(controls.LifePane);
	runner.render({
		data, refresh() {}, notify() {},
		subscribeClock: () => () => {}, getClockMs: () => SNAPSHOT.virtualAt,
	});
	return textOf(runner.flush());
}
{
	const emptyTargets = { enabled: true, targets: { masterPrivateChannelId: '', selfGroupChannelIds: [] } };
	assert.ok(!renderLifeText({ ...DATA, proactiveConfig: emptyTargets, masterChannelId: 'private:123456789' }).includes('还没设置发给谁'),
		'只配置主人 QQ 时，后端解析出的私聊目标应消除警告');
	assert.ok(renderLifeText({ ...DATA, proactiveConfig: emptyTargets, masterChannelId: '' }).includes('还没设置发给谁'),
		'确实没有任何目标时，警告仍应显示');
	assert.ok(!renderLifeText({ ...DATA, proactiveConfig: { enabled: true, targets: { masterPrivateChannelId: 'private:20002', selfGroupChannelIds: [] } }, masterChannelId: '' }).includes('还没设置发给谁'),
		'显式主人私聊仍应消除警告');
	assert.ok(!renderLifeText({ ...DATA, proactiveConfig: { ...emptyTargets, enabled: false }, masterChannelId: '' }).includes('还没设置发给谁'),
		'主动开口关闭时不应提示目标缺失');
	console.log('✓ #447 面板：主人 QQ 兜底不误报、无目标仍警告、显式目标与关闭状态不变');
}

console.log('✓ 当前状态面板：快照数据进入区块、心情/日程/更新时间真实渲染、空态明确');
