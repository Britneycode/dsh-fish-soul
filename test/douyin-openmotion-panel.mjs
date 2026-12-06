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
