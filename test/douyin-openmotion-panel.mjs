/**
 * OpenMotion 本地渲染配置面板与探活路由测试：
 *   1. probeOpenMotion：默认探测 4173、拒绝带 /v1 路径或非回环地址、未启动返回 running=false；
 *   2. /douyin/openmotion/status 路由：透传 baseURL 校验并零网络拦截非法路径；
 *   3. DouyinPane 面板：选 openmotion 时隐藏 API Key / 模型 / 分辨率，切服务商自动清 /v1 残留，
 *      已存非法地址时提供「恢复默认地址」按钮。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { probeOpenMotion } from '../lib/video-gen.js';
import { handleDouyinRoute } from '../lib/routes-douyin.js';

const ok = (msg) => console.log('✓', msg);

// 1. probeOpenMotion 单元测试
{
	const badPath = await probeOpenMotion('http://127.0.0.1:3425/v1', {
		fetchImpl: async () => { throw new Error('不该发请求'); }
	});
	assert.equal(badPath.ok, false);
	assert.equal(badPath.running, false);
	assert.equal(badPath.origin, '');

	let probedUrl = '';
	const up = await probeOpenMotion('', {
		fetchImpl: async (url) => {
			probedUrl = url;
			return { status: 200, ok: true, body: { cancel: async () => {} } };
		}
	});
	assert.equal(probedUrl, 'http://127.0.0.1:4173/');
	assert.equal(up.ok, true);
	assert.equal(up.running, true);
	assert.equal(up.origin, 'http://127.0.0.1:4173');

	const down = await probeOpenMotion('http://localhost:4173', {
		fetchImpl: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); }
	});
	assert.equal(down.ok, true);
	assert.equal(down.running, false);
	assert.equal(down.origin, 'http://localhost:4173');
	ok('probeOpenMotion：默认探测 4173、拦截 /v1 路径、识别未启动');
}

// 2. /douyin/openmotion/status 路由测试
{
	let sent = null;
	const handled = await handleDouyinRoute({
		method: 'POST',
		path: '/douyin/openmotion/status',
		req: {},
		send: (code, data) => { sent = { code, data }; },
		readBody: async () => JSON.stringify({ baseURL: 'http://127.0.0.1:3425/v1' }),
		sameOrigin: () => true,
		deps: {
			getConfig: () => ({ douyin: { video: { provider: 'openmotion', baseURL: '' } } }),
			saveConfig: () => {},
			douyin: {},
			douyinHost: {}
		}
	});
	assert.equal(handled, true);
	assert.equal(sent.code, 200);
	assert.equal(sent.data.ok, false);
	assert.equal(sent.data.running, false);
	ok('/douyin/openmotion/status 路由拦截非法 /v1 地址');
}

// 3. DouyinPane 面板条件渲染与自动清理残留地址
{
	const src = readFileSync(new URL('../lib/client.douyin.js', import.meta.url), 'utf8');
	let plugin = null;
	const fakeReact = {
		Fragment: Symbol('Fragment'),
		useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
		useRef: (init) => ({ current: init }),
		useCallback: (fn) => fn,
		useEffect: () => {}
	};
	const sandbox = {
		window: { __ModuleLoader__: { load(def) { plugin = def.factory(() => fakeReact); } } },
		setInterval, clearInterval, setTimeout, clearTimeout, Date, Number, String, Array, Boolean, Object, Math, JSON, URL, RegExp, Promise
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
		useForm: (_data, init) => {
			let cur = init();
			// form 用 getter 代理，让 save 闭包每次读都拿最新值（模拟真实 re-render）。
			const form = new Proxy({}, { get: (_, k) => cur[k] });
			const patch = (delta) => { cur = { ...cur, ...delta }; };
			return [form, () => {}, patch];
		},
		useConfirm: () => [async () => true, null]
	};
	const walkTree = (root) => {
		const out = [];
		const walk = (n) => {
			if (!n || typeof n !== 'object') return;
			if (Array.isArray(n)) { n.forEach(walk); return; }
			out.push(n);
			if (Array.isArray(n.children)) n.children.forEach(walk);
		};
		walk(root);
		return out;
	};
	const sent = [];
	const api = async (method, path, body) => { sent.push({ method, path, body }); return { ok: true }; };
	const baseDouyin = {
		enabled: true,
		host: { state: 'running', loggedIn: true, browsers: [] },
		channel: {}, browse: {}, post: { enabled: true, perDay: 1 },
		video: { enabled: true, provider: 'openmotion', baseURL: '', model: '', durationSec: 5, aspectRatio: '9:16', resolution: '768P', perDay: 1, hasApiKey: false, apiKeyMasked: '' },
		comments: {}, social: {}
	};

	const flatOm = walkTree(plugin.DouyinPane({ data: { douyin: baseDouyin }, refresh: () => {}, notify: () => {}, api, relTime: () => '', ui }));
	assert.equal(flatOm.find((n) => n.type === Secret), undefined, 'OpenMotion 不应渲染 API Key 框');
	assert.equal(flatOm.find((n) => n.type === 'input' && n.props['aria-label'] === '视频模型'), undefined, 'OpenMotion 不应渲染模型框');
	assert.equal(flatOm.find((n) => n.type === 'select' && n.props['aria-label'] === '分辨率'), undefined, 'OpenMotion 不应渲染分辨率');
	assert.equal(flatOm.find((n) => n.type === 'input' && n.props['aria-label'] === '视频接口地址'), undefined, 'OpenMotion 合法地址默认折叠');

	const legacyData = { douyin: { ...baseDouyin, video: { ...baseDouyin.video, provider: 'volc', baseURL: 'https://openai.example.com/v1' } } };
	const flatLegacy = walkTree(plugin.DouyinPane({ data: legacyData, refresh: () => {}, notify: () => {}, api, relTime: () => '', ui }));
	const provSelect = flatLegacy.find((n) => n.type === 'select' && n.props['aria-label'] === '视频服务商');
	sent.length = 0;
	provSelect.props.onChange({ target: { value: 'openmotion' } });
	const switchCall = sent.find((x) => x.path === '/channels/douyin-config');
	assert.equal(switchCall?.body?.video?.provider, 'openmotion');
	assert.equal(switchCall?.body?.video?.baseURL, '', '切到 openmotion 时自动清空残留地址');

	// 再从 openmotion 切回 volc：之前 volc 的 baseURL 要恢复，而不是被留在空串上（回归保护）。
	sent.length = 0;
	provSelect.props.onChange({ target: { value: 'volc' } });
	const backCall = sent.find((x) => x.path === '/channels/douyin-config');
	assert.equal(backCall?.body?.video?.provider, 'volc');
	assert.equal(backCall?.body?.video?.baseURL, 'https://openai.example.com/v1', '切回 volc 时恢复之前保存的 baseURL');

	const badOmData = { douyin: { ...baseDouyin, video: { ...baseDouyin.video, baseURL: 'http://127.0.0.1:3425/v1' } } };
	const flatBad = walkTree(plugin.DouyinPane({ data: badOmData, refresh: () => {}, notify: () => {}, api, relTime: () => '', ui }));
	assert.ok(flatBad.find((n) => n.type === 'button' && n.children.includes('恢复默认地址')), '非法残留地址应展示「恢复默认地址」按钮');
	assert.ok(flatBad.find((n) => n.type === 'input' && n.props['aria-label'] === '视频接口地址'), '非法残留地址应自动展开接口地址框');
	ok('DouyinPane OpenMotion 面板：隐藏无关项、自动清理 /v1 残留、提供恢复默认按钮');
}

// 4. 冷挂载水合与失焦保存同步回归：首帧 data=null 后再加载出 baseURLs，切服务商与失焦改地址都不能丢持久化映射
{
	const src = readFileSync(new URL('../lib/client.douyin.js', import.meta.url), 'utf8');
	const states = [];
	const refs = [];
	let stateCursor = 0;
	let refCursor = 0;
	let plugin = null;
	const statefulReact = {
		Fragment: Symbol('Fragment'),
		useState: (init) => {
			const idx = stateCursor++;
			if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
			return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
		},
		useRef: (init) => {
			const idx = refCursor++;
			if (!(idx in refs)) refs[idx] = { current: init };
			return refs[idx];
		},
		useCallback: (fn) => fn,
		useEffect: () => {}
	};
	const sandbox = {
		window: { __ModuleLoader__: { load(def) { plugin = def.factory(() => statefulReact); } } },
		setInterval, clearInterval, setTimeout, clearTimeout, Date, Number, String, Array, Boolean, Object, Math, JSON, URL, RegExp, Promise
	};
	vm.runInNewContext(src, sandbox);

	const h = (type, props, ...children) => ({
		type, props: props ?? {},
		children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
	});
	const Switch = Symbol('Switch');
	const Secret = Symbol('Secret');
	const Seg = Symbol('Seg');
	let formBacking = null;
	const formProxy = new Proxy({}, { get: (_, k) => formBacking?.[k] });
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
		useForm: (dataArg, initFn) => {
			if (!dataArg || dataArg.ok === false) return [null, () => {}, () => {}];
			if (!formBacking) formBacking = initFn();
			return [formProxy, () => {}, (delta) => { formBacking = { ...formBacking, ...delta }; }];
		},
		useConfirm: () => [async () => true, null]
	};
	const walkTree = (root) => {
		const out = [];
		const walk = (n) => {
			if (!n || typeof n !== 'object') return;
			if (Array.isArray(n)) { n.forEach(walk); return; }
			out.push(n);
			if (Array.isArray(n.children)) n.children.forEach(walk);
		};
		walk(root);
		return out;
	};
	const sent = [];
	const api = async (method, path, body) => { sent.push({ method, path, body }); return { ok: true }; };
	const renderPane = (dataArg) => {
		stateCursor = 0;
		refCursor = 0;
		return walkTree(plugin.DouyinPane({ data: dataArg, refresh: () => {}, notify: () => {}, api, relTime: () => '', ui }));
	};

	// 第 1 拍：data=null 冷挂载（骨架屏早退）
	renderPane(null);

	// 第 2 拍：服务端返回已保存的 baseURLs（当前选中 openmotion，云端 volc 地址保存在 baseURLs 里）
	const hydratedData = {
		ok: true,
		douyin: {
			enabled: true,
			host: { state: 'running', loggedIn: true, browsers: [] },
			channel: {}, browse: {}, post: { enabled: true, perDay: 1 },
			video: {
				enabled: true, provider: 'openmotion', baseURL: '',
				baseURLs: { volc: 'https://ark.custom.example/api/v3', openmotion: '' },
				model: '', durationSec: 5, aspectRatio: '9:16', resolution: '768P', perDay: 1,
				hasApiKey: false, apiKeyMasked: ''
			},
			comments: {}, social: {}
		}
	};
	const tree2 = renderPane(hydratedData);
	const provSelect = tree2.find((n) => n.type === 'select' && n.props['aria-label'] === '视频服务商');
	sent.length = 0;
	provSelect.props.onChange({ target: { value: 'volc' } });
	const switchToVolc = sent.find((x) => x.path === '/channels/douyin-config');
	assert.equal(switchToVolc?.body?.video?.provider, 'volc');
	assert.equal(switchToVolc?.body?.video?.baseURL, 'https://ark.custom.example/api/v3', '冷挂载后切回 volc 必须恢复持久化的 baseURL');
	assert.equal(switchToVolc?.body?.video?.baseURLs?.volc, 'https://ark.custom.example/api/v3', '冷挂载后切服务商不得把 baseURLs.volc 抹成空串');

	// 第 3 拍：改写 volc 接口地址并失焦保存，必须同步进 savedBaseURLs 与 POST body.video.baseURLs
	const tree3 = renderPane(hydratedData);
	const urlInput = tree3.find((n) => n.type === 'input' && n.props['aria-label'] === '视频接口地址');
	assert.ok(urlInput, '切到 volc 后应显示视频接口地址输入框');
	sent.length = 0;
	urlInput.props.onChange({ target: { value: 'https://updated-volc.example/v3' } });
	await urlInput.props.onBlur();
	const blurSave = sent.find((x) => x.path === '/channels/douyin-config');
	assert.equal(blurSave?.body?.video?.baseURL, 'https://updated-volc.example/v3');
	assert.equal(blurSave?.body?.video?.baseURLs?.volc, 'https://updated-volc.example/v3', '失焦保存必须把新地址同步进 video.baseURLs[provider]');

	// 第 4 拍：再切到 openmotion 又切回 volc，必须恢复刚刚失焦保存过的新地址
	const tree4 = renderPane(hydratedData);
	const provSelect4 = tree4.find((n) => n.type === 'select' && n.props['aria-label'] === '视频服务商');
	provSelect4.props.onChange({ target: { value: 'openmotion' } });
	sent.length = 0;
	const tree5 = renderPane(hydratedData);
	tree5.find((n) => n.type === 'select' && n.props['aria-label'] === '视频服务商').props.onChange({ target: { value: 'volc' } });
	const backToVolc = sent.find((x) => x.path === '/channels/douyin-config');
	assert.equal(backToVolc?.body?.video?.baseURL, 'https://updated-volc.example/v3', '再次切回 volc 必须恢复失焦更新后的新地址');
	ok('DouyinPane 冷挂载水合与失焦保存同步：不丢持久化 baseURLs');
}

// 5. 服务端路由 /channels/douyin-config 同步：只传 video.baseURL 不传 baseURLs 时，也必须同步更新 baseURLs[provider]
{
	let saved = null;
	const handled = await handleDouyinRoute({
		method: 'POST',
		path: '/channels/douyin-config',
		req: {},
		send: () => {},
		readBody: async () => JSON.stringify({ video: { provider: 'volc', baseURL: 'https://new-volc.example/v3' } }),
		sameOrigin: () => true,
		deps: {
			getConfig: () => ({
				douyin: {
					video: {
						provider: 'volc',
						baseURL: 'https://old.example',
						baseURLs: { volc: 'https://old.example', minimax: 'https://mm.example' }
					}
				}
			}),
			saveConfig: (patch) => { saved = patch; },
			douyin: { start() {}, stop() {} },
			douyinHost: { running: false }
		}
	});
	assert.equal(handled, true);
	assert.equal(saved?.douyin?.video?.baseURL, 'https://new-volc.example/v3');
	assert.equal(saved?.douyin?.video?.baseURLs?.volc, 'https://new-volc.example/v3', '未带 baseURLs 时也应同步更新当前 provider 记忆');
	assert.equal(saved?.douyin?.video?.baseURLs?.minimax, 'https://mm.example', '其它服务商记忆不得被冲掉');
	ok('/channels/douyin-config 路由：单改 video.baseURL 时同步更新 baseURLs[provider]');
}
