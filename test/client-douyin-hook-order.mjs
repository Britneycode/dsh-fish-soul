/**
 * DouyinPane 的 hook 顺序守卫（React error #310）。
 *
 * 症状：打开「平台 → 抖音」整页显示「这一页显示出错了 / Minified React error #310」。
 * 根因：OpenMotion 那段 react.useEffect 被写在 if (!data) / if (!form) 早退之后，
 *   而 useForm 第一次一定返回 null（数据到了才 setForm），所以「首屏 → 就绪」两次渲染的
 *   hook 数量不同 ⇒ React 抛 #310（Rendered more hooks than during the previous render）。
 * 守则：组件里任何 hook 都必须排在所有早退 return 之前。
 *
 * 本测试按真 useForm 的三拍渲染（data 先到、form 后到）比对 hook 序列，
 * 并额外断言 OpenMotion 探活仍接在表单就绪之后（防止「删掉 effect 让测试变绿」）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../lib/client.douyin.js', import.meta.url), 'utf8');
const ok = (m) => console.log('✓', m);
const tick = () => new Promise((r) => setTimeout(r, 10));

const VIDEO = {
	enabled: true, provider: 'openmotion', baseURL: '', model: '',
	durationSec: 5, aspectRatio: '9:16', resolution: '768P', perDay: 1,
	hasApiKey: false, apiKeyMasked: ''
};
const DOUYIN = {
	enabled: true,
	host: { state: 'running', loggedIn: true, browsers: [] },
	channel: {}, browse: {}, post: { enabled: true, perDay: 1 },
	video: VIDEO, comments: {}, social: {}
};
const FORM = {
	masterName: '', masterUid: '', allowList: '', groups: '', callNames: '',
	customPath: '', perDay: 3, videosPerSession: 3, custom: false,
	postPerDay: 1, commentsPerHour: 4, replyWindowMinutes: 120,
	videoProvider: 'openmotion', videoBaseURL: '', videoApiKey: '', videoModel: '',
	videoDurationSec: 5, videoAspect: '9:16', videoResolution: '768P', videoPerDay: 1,
	cliBinaryPath: 'douyin-open-cli', cliAuthDir: ''
};

function render({ data, form }) {
	const hooks = [];
	const calls = [];
	let plugin = null;
	const react = {
		Fragment: Symbol('Fragment'),
		useState: (init) => { hooks.push('useState'); return [typeof init === 'function' ? init() : init, () => {}]; },
		useRef: (init) => { hooks.push('useRef'); return { current: init }; },
		useCallback: (fn) => { hooks.push('useCallback'); return fn; },
		useMemo: (fn) => { hooks.push('useMemo'); return fn(); },
		useEffect: (fn) => { hooks.push('useEffect'); fn(); }
	};
	const sandbox = {
		window: { __ModuleLoader__: { load(def) { plugin = def.factory(() => react); } } },
		setInterval, clearInterval, setTimeout, clearTimeout,
		Date, Number, String, Array, Boolean, Object, Math, JSON, URL, RegExp, Promise
	};
	vm.runInNewContext(src, sandbox);
	assert.ok(plugin?.DouyinPane, 'DouyinPane 应正常加载');

	const h = (type, props, ...children) => ({
		type, props: props ?? {},
		children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
	});
	const Switch = Symbol('Switch');
	const Secret = Symbol('Secret');
	const Seg = Symbol('Seg');
	const ui = {
		h, Switch, Secret, Seg,
		Skeleton: () => h('div', { class: 'skeleton' }),
		Button: (p, ...c) => h('button', p, ...c),
		IconButton: (icon, label, onClick, p) => h('button', { ...p, 'aria-label': label, onClick }, icon),
		State: (kind, text) => h('span', { kind }, text),
		Tag: (text) => h('span', {}, text),
		Muted: (text) => h('span', {}, text),
		Row: (p, ...c) => h('div', p, ...c),
		Group: (p, ...c) => h('section', p, ...c),
		Input: (p) => h('input', p),
		Num: (p) => h('input', { ...p, type: 'number' }),
		Area: (p) => h('textarea', p),
		Select: (p, ...c) => h('select', p, ...c),
		Item: (p, ...c) => h('div', p, ...c),
		useForm: () => [form, () => {}, () => {}],
		useConfirm: () => [async () => true, null]
	};
	const api = async (method, path) => { calls.push(path); return { ok: true }; };
	const tree = plugin.DouyinPane({ data, refresh: () => {}, notify: () => {}, api, relTime: () => '', ui });
	return { tree, hooks, calls };
}

{
	const ready = { ok: true, douyin: DOUYIN };
	// 真 useForm 的三拍：数据先到、表单后到（form 一定比 data 晚一次渲染）。
	const r1 = render({ data: null, form: null });
	await tick();
	const r2 = render({ data: ready, form: null });
	await tick();
	const r3 = render({ data: ready, form: FORM });
	await tick();

	const s1 = JSON.stringify(r1.hooks);
	assert.equal(JSON.stringify(r2.hooks), s1, 'data 就绪前后 hook 数量必须一致（否则 React error #310）');
	assert.equal(JSON.stringify(r3.hooks), s1, 'form 就绪前后 hook 数量必须一致（否则 React error #310）');
	assert.ok(s1.length > 0, 'hook 序列不该是空的（脚手架没跑起来）');
	ok('DouyinPane 三拍渲染 hook 序列一致：无 React error #310');

	assert.ok(!r1.calls.includes('/douyin/openmotion/status'), '首屏未就绪时不该探活 OpenMotion');
	assert.ok(!r2.calls.includes('/douyin/openmotion/status'), 'form 未就绪时不该探活 OpenMotion');
	assert.ok(r3.calls.includes('/douyin/openmotion/status'), '选了 openmotion 且表单就绪后必须探活（防删掉 effect）');
	ok('OpenMotion 探活仍接在表单就绪之后');
}
