// 前端可见性轮询门控、虚拟时钟补时、setInterval 静态守卫与 panel.css 对比度/卫生契约。
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const root = join(import.meta.dirname, '..');
const libDir = join(root, 'lib');

function createHarness(initialHidden = false, initialNow = 1_000_000) {
	let clockNow = initialNow;
	let nextId = 1;
	const intervals = new Map();
	const clearedIntervals = new Set();
	const timeouts = new Map();
	const clearedTimeouts = new Set();
	const listeners = new Map();

	class FakeDate extends Date {
		static now() { return clockNow; }
	}

	const doc = {
		hidden: initialHidden,
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type).add(fn);
		},
		removeEventListener(type, fn) {
			listeners.get(type)?.delete(fn);
		},
		setHidden(nextHidden) {
			doc.hidden = nextHidden;
			for (const fn of [...(listeners.get('visibilitychange') ?? [])]) {
				fn({ type: 'visibilitychange' });
			}
		},
		listenerCount(type = 'visibilitychange') {
			return listeners.get(type)?.size ?? 0;
		},
	};

	let activeRunner = null;
	const react = {
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
		Fragment: Symbol.for('react.fragment'),
		Component: class {},
		isValidElement: (v) => Boolean(v && typeof v === 'object' && 'type' in v && 'props' in v),
		Children: {
			forEach(children, fn) {
				for (const child of [children].flat(Infinity)) {
					if (child !== null && child !== undefined && typeof child !== 'boolean') fn(child);
				}
			},
		},
		useState(initial) { return activeRunner.useState(initial); },
		useRef(initial) { return activeRunner.useRef(initial); },
		useEffect(effect, deps) { return activeRunner.useEffect(effect, deps); },
		useCallback(callback, deps) { return activeRunner.useCallback(callback, deps); },
	};

	function hookRunner(component, initialStates = [], initialProps = {}) {
		const slots = initialStates.map((value) => ({ value }));
		let cursor = 0;
		let dirty = false;
		let pending = [];
		let view = null;
		let lastProps = initialProps;
		const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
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
				try { view = component(props); } finally { activeRunner = null; }
				return view;
			},
			flush(props = lastProps) {
				do {
					dirty = false;
					runner.render(props);
					const effects = pending;
					pending = [];
					for (const effect of effects) effect();
				} while (dirty);
				return view;
			},
			unmount() {
				for (const slot of slots) slot?.cleanup?.();
			},
		};
		return runner;
	}

	const sandboxBase = (onLoad) => ({
		window: {
			__ModuleLoader__: { load: ({ factory }) => onLoad(factory) },
			localStorage: { getItem: () => null, setItem: () => {} },
			addEventListener: () => {},
			removeEventListener: () => {},
			dispatchEvent: () => {},
		},
		document: doc,
		Date: FakeDate,
		setInterval(fn, ms) {
			const id = nextId++;
			intervals.set(id, { id, fn, ms });
			return id;
		},
		clearInterval(id) {
			clearedIntervals.add(id);
			intervals.delete(id);
		},
		setTimeout(fn, ms) {
			const id = nextId++;
			timeouts.set(id, { id, fn, ms });
			return id;
		},
		clearTimeout(id) {
			clearedTimeouts.add(id);
			timeouts.delete(id);
		},
		console,
	});

	function loadChunk(file, transform, fetchMock) {
		let factory;
		const raw = readFileSync(join(libDir, file), 'utf8');
		const code = transform ? transform(raw) : raw;
		const context = { ...sandboxBase((f) => { factory = f; }), ...(fetchMock ? { fetch: fetchMock } : {}) };
		vm.runInNewContext(code, context);
		const requireFn = (name) => {
			if (name === 'react') return react;
			throw new Error(`缺少可选模块 ${name}`);
		};
		requireFn.async = async (rel) => loadChunk(rel.replace(/^\.\//, ''));
		return factory(requireFn);
	}

	return {
		doc,
		intervals,
		clearedIntervals,
		timeouts,
		clearedTimeouts,
		react,
		hookRunner,
		loadChunk,
		getNow: () => clockNow,
		advanceNow: (ms) => { clockNow += ms; },
	};
}

function findVNode(rootNode, predicate) {
	if (Array.isArray(rootNode)) {
		for (const child of rootNode) {
			const hit = findVNode(child, predicate);
			if (hit) return hit;
		}
		return null;
	}
	if (!rootNode || typeof rootNode !== 'object') return null;
	if (predicate(rootNode)) return rootNode;
	return findVNode(rootNode.children, predicate);
}

const flushMicrotasks = async (rounds = 8) => {
	for (let i = 0; i < rounds; i++) await Promise.resolve();
};

// ── Test 1：运行时可见性门控（startVisibleInterval、FishSoulSection 虚拟时钟、ChunkTab/usePoll、CliQrView） ──
{
	// 1a：可见时挂载 startVisibleInterval(fn, 2000, { runNow: true }) → 隐藏清定时器 → 恢复补跑 1 次并重启 → cleanup 移除监听
	const h = createHarness(false);
	const mod = h.loadChunk('client.js', (src) => src.replace(
		'exports.apply = apply;',
		'exports.__visTest = { FishSoulSection, LifePane, LifeClock, ChunkTab, startVisibleInterval, ui }; exports.apply = apply;',
	));
	const { startVisibleInterval } = mod.__visTest;

	let calls = 0;
	const stop = startVisibleInterval(() => { calls += 1; }, 2000, { runNow: true });
	assert.equal(calls, 1, '1a: 可见时 runNow 应立即执行 1 次');
	assert.equal(h.intervals.size, 1, '1a: 应启动 1 个 interval');
	const firstTimer = [...h.intervals.values()][0];
	assert.equal(firstTimer.ms, 2000, '1a: interval 周期应为 2000ms');
	assert.equal(h.doc.listenerCount(), 1, '1a: 应注册 visibilitychange 监听');

	firstTimer.fn();
	assert.equal(calls, 2, '1a: 周期触发应递增执行次数');

	h.doc.setHidden(true);
	assert(h.clearedIntervals.has(firstTimer.id), '1a: 隐藏后应 clearInterval 原定时器');
	assert.equal(h.intervals.size, 0, '1a: 隐藏后活跃定时器数应归零');
	assert.equal(calls, 2, '1a: 隐藏瞬间不应额外触发回调');

	h.doc.setHidden(false);
	assert.equal(calls, 3, '1a: 恢复可见应立即补跑 1 次');
	assert.equal(h.intervals.size, 1, '1a: 恢复可见应重启 2000ms interval');
	const resumedTimer = [...h.intervals.values()][0];
	assert.equal(resumedTimer.ms, 2000, '1a: 重启 interval 周期应仍为 2000ms');
	resumedTimer.fn();
	assert.equal(calls, 4, '1a: 重启后定时器应正常触发');

	stop();
	assert(h.clearedIntervals.has(resumedTimer.id), '1a: cleanup 应清理当前定时器');
	assert.equal(h.intervals.size, 0, '1a: cleanup 后不应残留定时器');
	assert.equal(h.doc.listenerCount(), 0, '1a: cleanup 应移除 visibilitychange 监听');
	h.doc.setHidden(true);
	h.doc.setHidden(false);
	assert.equal(calls, 4, '1a: cleanup 后再切 visibilitychange 不得再触发');
	console.log('✓ Test 1a: startVisibleInterval 可见挂载、隐藏暂停、恢复补跑与清理');
}

{
	// 1b：隐藏时挂载 startVisibleInterval(fn, 2000, { runNow: true }) → 保持静默直至变为可见
	const h = createHarness(true);
	const mod = h.loadChunk('client.js', (src) => src.replace(
		'exports.apply = apply;',
		'exports.__visTest = { startVisibleInterval }; exports.apply = apply;',
	));
	let calls = 0;
	const stop = mod.__visTest.startVisibleInterval(() => { calls += 1; }, 2000, { runNow: true });
	assert.equal(calls, 0, '1b: 初始 hidden=true 时不得立即执行 runNow');
	assert.equal(h.intervals.size, 0, '1b: 初始 hidden=true 时不得启动 interval');
	assert.equal(h.doc.listenerCount(), 1, '1b: 仍需挂载 visibilitychange 以等待可见');

	h.doc.setHidden(false);
	assert.equal(calls, 1, '1b: 变为可见后应立即执行 1 次');
	assert.equal(h.intervals.size, 1, '1b: 变为可见后应启动 2000ms interval');
	assert.equal([...h.intervals.values()][0].ms, 2000);

	stop();
	assert.equal(h.intervals.size, 0);
	assert.equal(h.doc.listenerCount(), 0);
	console.log('✓ Test 1b: startVisibleInterval 在页面隐藏时延后到可见再启动');
}

{
	// 1c-1：FishSoulSection 虚拟时钟（tab=daily, subtab=life, timeScale=2）隐藏暂停、恢复按 Date.now 增量 * timeScale 补时、卸载无泄漏
	const h = createHarness(false, 50_000);
	const mod = h.loadChunk(
		'client.js',
		(src) => src.replace(
			'exports.apply = apply;',
			'exports.__visTest = { FishSoulSection, LifePane, LifeClock, ChunkTab, startVisibleInterval, ui }; exports.apply = apply;',
		),
		async (url) => {
			if (url.endsWith('/ui/panel.css')) return { ok: true, text: async () => '' };
			if (url.endsWith('/onboarding/state')) return { ok: true, json: async () => ({ ok: true, dismissed: true, steps: [] }) };
			if (url.endsWith('/life/state')) {
				return {
					ok: true,
					json: async () => ({
						ok: true,
						clock: { timeScale: 2, virtualNowMs: 1_000_000 },
						today: { currentSlot: { activity: '发呆' } },
						proactiveConfig: { enabled: true },
					}),
				};
			}
			return { status: 200, ok: true, json: async () => ({ ok: true }) };
		},
	);
	const controls = mod.__visTest;
	const fmtClock = (ms) => {
		const d = new Date(ms);
		const pad = (n) => String(n).padStart(2, '0');
		return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
	};

	const main = h.hookRunner(controls.FishSoulSection, [null, undefined, true, 'daily', 'life']);
	main.flush();
	await flushMicrotasks();
	const view = main.flush();

	const lifePaneNode = findVNode(view, (n) => n.type === controls.LifePane);
	assert(lifePaneNode, '1c: daily/life 页应渲染 LifePane');
	const lifePane = h.hookRunner(controls.LifePane, [], lifePaneNode.props);
	const lifeView = lifePane.flush();
	const lifeClockNode = findVNode(lifeView, (n) => n.type === controls.LifeClock);
	assert(lifeClockNode, '1c: LifePane 应渲染 LifeClock');
	const lifeClock = h.hookRunner(controls.LifeClock, [], lifeClockNode.props);
	assert.equal(lifeClock.flush().children[0], fmtClock(1_000_000), '1c: 初始显示应匹配 virtualNowMs');
	assert.equal(lifePaneNode.props.getClockMs(), 1_000_000);

	const clockTimers = () => [...h.intervals.values()].filter((t) => t.ms === 1000);
	assert.equal(clockTimers().length, 1, '1c: 可见时应挂载 1 个 1000ms 虚拟时钟 interval');

	clockTimers()[0].fn();
	assert.equal(lifePaneNode.props.getClockMs(), 1_002_000, '1c: 走一秒应按 timeScale=2 前进 2000ms');
	assert.equal(lifeClock.flush().children[0], fmtClock(1_002_000), '1c: LifeClock 订阅应同步更新显示');

	h.doc.setHidden(true);
	assert.equal(clockTimers().length, 0, '1c: 页面隐藏后虚拟时钟 1000ms interval 应暂停');
	assert.equal(h.intervals.size, 0, '1c: 页面隐藏后 FishSoulSection 的所有轮询 interval 都应暂停');

	h.advanceNow(5000);
	h.doc.setHidden(false);
	assert.equal(lifePaneNode.props.getClockMs(), 1_012_000, '1c: 恢复可见应按 Date.now 增量 5000 * timeScale(2) 补时到 1_012_000（且不重复叠加单秒 tick）');
	assert.equal(lifeClock.flush().children[0], fmtClock(1_012_000), '1c: LifeClock 应反映补时后的显示时间');
	assert.equal(clockTimers().length, 1, '1c: 恢复可见后应重启 1000ms interval');

	clockTimers()[0].fn();
	assert.equal(lifePaneNode.props.getClockMs(), 1_014_000, '1c: 恢复后的 1000ms tick 应继续按 timeScale=2 走秒');
	assert.equal(lifeClock.flush().children[0], fmtClock(1_014_000));

	lifeClock.unmount();
	lifePane.unmount();
	main.unmount();
	assert.equal(h.intervals.size, 0, '1c: 卸载后不应残留任何 interval');
	assert.equal(h.doc.listenerCount(), 0, '1c: 卸载后不应泄漏 visibilitychange 监听');
	console.log('✓ Test 1c-1: FishSoulSection 虚拟时钟暂停、Date.now×timeScale 补时与卸载清理');

	// 1c-2：ChunkTab 把 ui.startVisibleInterval 传给 client.diag.js (DiagPane/usePoll) 与 client.soul.js (ActivityPane/usePoll)
	const apiCalls = [];
	const chunkApi = async (method, path) => {
		apiCalls.push(`${method} ${path}`);
		if (path === '/diag-log') return { ok: true, entries: [] };
		if (path === '/activity') return { ok: true, decisions: [], paused: [], dreamLog: [] };
		return { ok: true };
	};
	const loadViaChunkTab = async (file, pick, extraProps = {}) => {
		const tabRunner = h.hookRunner(controls.ChunkTab, [], { file, pick, failText: '加载失败', ...extraProps });
		tabRunner.flush();
		await flushMicrotasks();
		const el = tabRunner.flush();
		assert.equal(el.props.ui, controls.ui, `ChunkTab 应透传 ui（${file}）`);
		assert.equal(el.props.ui.startVisibleInterval, controls.startVisibleInterval);
		tabRunner.unmount();
		return el;
	};

	const diagEl = await loadViaChunkTab('client.diag.js', (m) => m.DiagPane);
	const diagRunner = h.hookRunner(diagEl.type, [], { ...diagEl.props, api: chunkApi, notify: () => {} });
	diagRunner.flush();
	await flushMicrotasks();
	assert.equal(apiCalls.filter((x) => x === 'GET /diag-log').length, 1, '1c-2: DiagPane 挂载后应立即拉取 /diag-log');
	assert.equal(h.intervals.size, 1, '1c-2: DiagPane 应注册 1 个 15000ms interval');
	assert.equal([...h.intervals.values()][0].ms, 15000);
	h.doc.setHidden(true);
	assert.equal(h.intervals.size, 0, '1c-2: 隐藏后 DiagPane 轮询应暂停');
	h.doc.setHidden(false);
	await flushMicrotasks();
	assert.equal(apiCalls.filter((x) => x === 'GET /diag-log').length, 2, '1c-2: 恢复可见后 DiagPane 应补拉 1 次并重启轮询');
	assert.equal(h.intervals.size, 1);
	diagRunner.unmount();
	assert.equal(h.intervals.size, 0);
	assert.equal(h.doc.listenerCount(), 0, '1c-2: DiagPane 卸载不应泄漏监听');

	const actEl = await loadViaChunkTab('client.soul.js', (m) => m.ActivityPane, { section: 'activity' });
	const actRunner = h.hookRunner(actEl.type, [], { ...actEl.props, api: chunkApi, notify: () => {} });
	actRunner.flush();
	await flushMicrotasks();
	assert.equal(apiCalls.filter((x) => x === 'GET /activity').length, 1, '1c-2: ActivityPane 挂载后应立即拉取 /activity');
	assert.equal(h.intervals.size, 1, '1c-2: ActivityPane 应注册 1 个 3000ms interval');
	assert.equal([...h.intervals.values()][0].ms, 3000);
	h.doc.setHidden(true);
	assert.equal(h.intervals.size, 0, '1c-2: 隐藏后 ActivityPane 轮询应暂停');
	h.doc.setHidden(false);
	await flushMicrotasks();
	assert.equal(apiCalls.filter((x) => x === 'GET /activity').length, 2, '1c-2: 恢复可见后 ActivityPane 应补拉 1 次并重启轮询');
	assert.equal(h.intervals.size, 1);
	actRunner.unmount();
	assert.equal(h.intervals.size, 0);
	assert.equal(h.doc.listenerCount(), 0, '1c-2: ActivityPane 卸载不应泄漏监听');
	console.log('✓ Test 1c-2: ChunkTab → ui.startVisibleInterval 透传至 client.diag.js 与 client.soul.js');

	// 1c-2b：MemoryItem 到期日期按 UTC+8 展示且重要度 >= 3 不显示「不会淡忘」；ActivityPane 整理记录展示 corrected 与 transcriptLines
	{
		const soulMod = h.loadChunk('client.soul.js', (src) => src.replace('return { InspectorPane, ActivityPane };', 'return { InspectorPane, ActivityPane, MemoryItem };'));
		const textOfNode = (node) => {
			if (node === null || node === undefined || typeof node === 'boolean') return '';
			if (typeof node === 'string' || typeof node === 'number') return String(node);
			if (Array.isArray(node)) return node.map(textOfNode).join('');
			return textOfNode(node.children);
		};
		// 2026-01-02T17:00:00Z - 1ms = 2026-01-02T16:59:59.999Z (UTC 为 01-02，UTC+8 为 01-03)
		const expiringAt = Date.UTC(2026, 0, 2, 17, 0, 0);
		const expRunner = h.hookRunner(soulMod.MemoryItem, [], {
			m: { id: 1, kind: 'fact', content: '这两天别催', importance: 3, expiresAt: expiringAt, source: '自动', vecGenerationId: 1 },
			ui: controls.ui, api: chunkApi, notify: () => {}, refresh: () => {}, curGen: 1,
		});
		const expTree = expRunner.flush();
		assert.ok(textOfNode(expTree).includes('到期 2026-01-03'), '到期日期必须按 UTC+8 格式化');
		const expStar = findVNode(expTree, (n) => n.type === 'span' && n.props?.role === 'img' && String(n.props?.['aria-label'] ?? '').includes('重要度 3/5'));
		assert.ok(expStar, '应渲染重要度星标');
		assert.equal(expStar.props.title, '重要度 3/5', '有到期时间的 3 星记忆不得提示「不会淡忘」');
		expRunner.unmount();

		const permRunner = h.hookRunner(soulMod.MemoryItem, [], {
			m: { id: 2, kind: 'fact', content: '永久偏好', importance: 3, expiresAt: null, source: '自动', vecGenerationId: 1 },
			ui: controls.ui, api: chunkApi, notify: () => {}, refresh: () => {}, curGen: 1,
		});
		const permTree = permRunner.flush();
		const permStar = findVNode(permTree, (n) => n.type === 'span' && n.props?.role === 'img' && String(n.props?.['aria-label'] ?? '').includes('重要度 3/5'));
		assert.equal(permStar?.props?.title, '重要度 3/5 · 不会淡忘', '无到期时间的 3 星记忆保留「不会淡忘」提示');
		permRunner.unmount();

		const dreamNow = h.getNow();
		const dreamApi = async (method, path) => {
			if (path === '/activity') return {
				ok: true, decisions: [], paused: [],
				dreamLog: [
					{ at: dreamNow, ownerId: 'user:master', name: '主人', profile: false, outdated: [], corrected: [{ id: 42, content: '住在成都', reason: '原文说已搬去杭州' }], merged: [], transcriptLines: 12 },
					{ at: dreamNow - 1000, ownerId: 'user:a', name: '甲', profile: true, outdated: [], corrected: [], merged: [], transcriptLines: 0 },
					{ at: dreamNow - 2000, ownerId: 'user:b', name: '乙', profile: true, outdated: [], corrected: [], merged: [] },
				],
			};
			return { ok: true };
		};
		const dreamRunner = h.hookRunner(soulMod.ActivityPane, [], { section: 'activity', ui: controls.ui, api: dreamApi, notify: () => {}, relTime: () => '刚刚' });
		dreamRunner.flush();
		await flushMicrotasks();
		const dreamTree = dreamRunner.flush();
		const detailsNode = findVNode(dreamTree, (n) => n.type === 'details' && n.props?.className === 'fs-step');
		assert.ok(detailsNode, '有 corrected 条目的整理记录应渲染为可展开 details');
		const detailsText = textOfNode(detailsNode);
		assert.ok(detailsText.includes('1 条记忆判为记错'), '整理记录摘要应显示记错数量');
		assert.ok(detailsText.includes('核对了 12 行原文'), '整理记录摘要应显示核对原文行数');
		assert.ok(detailsText.includes('#42「住在成都」记错：原文说已搬去杭州'), '整理记录详情应显示记错内容与原因');
		const allDreamText = textOfNode(dreamTree);
		assert.ok(allDreamText.includes('甲：更新了印象，未核对原文'), 'transcriptLines 为 0 时应显示未核对原文');
		assert.ok(allDreamText.includes('乙：更新了印象') && !allDreamText.includes('乙：更新了印象，'), '历史记录无 transcriptLines 字段时不强行拼原文提示');
		dreamRunner.unmount();
		console.log('✓ Test 1c-2b: MemoryItem UTC+8 到期与星标提示、ActivityPane 整理记录记错详情与原文行数');
	}

	// 1c-3：client.douyin.js 的 CliQrView 可见性门控（暂停 setTimeout、恢复即轮询、隐藏挂载延后、卸载无泄漏）
	const douyinMod = h.loadChunk('client.douyin.js', (src) => src.replace('return { DouyinPane };', 'return { DouyinPane, CliQrView };'));
	let qrPolls = 0;
	const qrApi = async (method, path) => {
		if (method === 'POST' && path === '/douyin/cli/login/complete') {
			qrPolls += 1;
			return { ok: true, status: 'pending', retryAfterSeconds: 4 };
		}
		return { ok: true };
	};
	const qrProps = {
		login: { retryAfterSeconds: 2, qrDataUrl: 'data:image/png;base64,xx' },
		api: qrApi,
		notify: () => {},
		onDone: () => {},
		onRetry: () => {},
		onCancel: () => {},
		ui: controls.ui,
	};
	const qrRunner = h.hookRunner(douyinMod.CliQrView, [], qrProps);
	qrRunner.flush();
	assert.equal(h.timeouts.size, 1, '1c-3: 可见挂载 CliQrView 应调度 2000ms setTimeout');
	assert.equal([...h.timeouts.values()][0].ms, 2000);
	assert.equal(qrPolls, 0);

	h.doc.setHidden(true);
	assert.equal(h.timeouts.size, 0, '1c-3: 隐藏后应取消待执行的 CliQrView 轮询 timeout');

	h.doc.setHidden(false);
	assert.equal(qrPolls, 1, '1c-3: 恢复可见后应立即补调 1 次扫码状态检查');
	await flushMicrotasks();
	assert.equal(h.timeouts.size, 1, '1c-3: pending 响应后应按 retryAfterSeconds=4 调度下次轮询');
	assert.equal([...h.timeouts.values()][0].ms, 4000);

	qrRunner.unmount();
	assert.equal(h.timeouts.size, 0, '1c-3: CliQrView 卸载后应清空 timeout');
	assert.equal(h.doc.listenerCount(), 0, '1c-3: CliQrView 卸载后应移除 visibilitychange 监听');

	h.doc.setHidden(true);
	const qrHiddenRunner = h.hookRunner(douyinMod.CliQrView, [], qrProps);
	qrHiddenRunner.flush();
	assert.equal(h.timeouts.size, 0, '1c-3: 隐藏状态挂载 CliQrView 不得调度 timeout');
	h.doc.setHidden(false);
	assert.equal(qrPolls, 2, '1c-3: 从隐藏切回可见后应立即触发一次扫码状态检查');
	await flushMicrotasks();
	qrHiddenRunner.unmount();
	assert.equal(h.timeouts.size, 0);
	assert.equal(h.doc.listenerCount(), 0);
	console.log('✓ Test 1c-3: CliQrView 可见性门控、立即补查与清理');
}

// ── Test 2：静态守卫 —— lib/client*.js 除允许包装外不得新增裸 setInterval( ──
{
	// 用同一套词法扫描去掉注释并保留字符偏移，再按括号配对圈出允许的包装块。
	function stripCommentsKeepOffsets(src) {
		const chars = src.split('');
		let quote = null;
		let inLineComment = false;
		let inBlockComment = false;
		for (let i = 0; i < src.length; i++) {
			const ch = src[i];
			const next = src[i + 1];
			if (inLineComment) {
				if (ch === '\n') inLineComment = false;
				else chars[i] = ' ';
				continue;
			}
			if (inBlockComment) {
				if (ch === '*' && next === '/') {
					chars[i] = ' ';
					chars[i + 1] = ' ';
					inBlockComment = false;
					i++;
				} else if (ch !== '\n') {
					chars[i] = ' ';
				}
				continue;
			}
			if (quote) {
				if (ch === '\\') { i++; continue; }
				if (ch === quote) quote = null;
				continue;
			}
			if (ch === '/' && next === '/') {
				inLineComment = true;
				chars[i] = ' ';
				chars[i + 1] = ' ';
				i++;
				continue;
			}
			if (ch === '/' && next === '*') {
				inBlockComment = true;
				chars[i] = ' ';
				chars[i + 1] = ' ';
				i++;
				continue;
			}
			if (ch === '\'' || ch === '"' || ch === '`') quote = ch;
		}
		return chars.join('');
	}

	function extractBalancedSpan(code, startIdx, openChar, closeChar) {
		const openIdx = code.indexOf(openChar, startIdx);
		assert(openIdx !== -1, `找不到 ${openChar}`);
		let depth = 0;
		let quote = null;
		for (let i = openIdx; i < code.length; i++) {
			const ch = code[i];
			if (quote) {
				if (ch === '\\') { i++; continue; }
				if (ch === quote) quote = null;
				continue;
			}
			if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
			if (ch === openChar) depth++;
			else if (ch === closeChar && --depth === 0) return [openIdx, i + 1];
		}
		throw new Error(`括号未闭合: ${openChar}`);
	}

	const chunkFallbacks = new Set(['client.soul.js', 'client.douyin.js', 'client.behavior.js', 'client.diag.js']);
	const clientFiles = readdirSync(libDir).filter((f) => /^client(\..+)?\.js$/.test(f)).sort();
	assert(clientFiles.length >= 8, `client*.js 文件数量异常: ${clientFiles.length}`);

	const rogue = [];
	for (const file of clientFiles) {
		const raw = readFileSync(join(libDir, file), 'utf8');
		const codeOnly = stripCommentsKeepOffsets(raw);
		const allowedSpans = [];
		if (file === 'client.js') {
			const fnStart = codeOnly.indexOf('function startVisibleInterval(');
			assert(fnStart !== -1, 'client.js 中未找到 function startVisibleInterval');
			const [, paramEnd] = extractBalancedSpan(codeOnly, fnStart, '(', ')');
			allowedSpans.push(extractBalancedSpan(codeOnly, paramEnd, '{', '}'));
		} else if (chunkFallbacks.has(file)) {
			const marker = 'startVisibleInterval ?? (';
			let idx = codeOnly.indexOf(marker);
			assert(idx !== -1, `${file} 中未找到 ${marker} 兜底实现`);
			while (idx !== -1) {
				allowedSpans.push(extractBalancedSpan(codeOnly, idx + marker.length - 1, '(', ')'));
				idx = codeOnly.indexOf(marker, idx + marker.length);
			}
		}

		for (const m of codeOnly.matchAll(/\bsetInterval\s*\(/g)) {
			const pos = m.index;
			const allowed = allowedSpans.some(([s, e]) => pos >= s && pos < e);
			if (!allowed) {
				const line = raw.slice(0, pos).split('\n').length;
				rogue.push(`${file}:${line}`);
			}
		}
	}
	assert.deepEqual(rogue, [], `发现未受可见性门控包装的裸 setInterval 调用：\n${rogue.join('\n')}`);
	console.log(`✓ Test 2: 静态守卫通过（${clientFiles.length} 个 client*.js 文件无裸 setInterval）`);
}

// ── Test 3：panel.css 冷色清理、--fs-backdrop-bg 令牌化与 WCAG 2.1 AA 对比度计算 ──
{
	const css = readFileSync(join(libDir, 'panel.css'), 'utf8');

	// 3a：禁止冷灰/冷蓝 rgba 残留
	const coldMatches = [...css.matchAll(/rgba\(\s*(?:15\s*,\s*23\s*,\s*42|24\s*,\s*24\s*,\s*27)\b/gi)];
	assert.equal(coldMatches.length, 0, `panel.css 不应保留 rgba(15,23,42 或 rgba(24,24,27，命中 ${coldMatches.length} 处`);

	// 3b：提取深浅主题令牌块并校验 --fs-backdrop-bg
	const darkMatch = /:is\(\.fs,\.fs-page-shell\)\{([^}]*)\}/.exec(css);
	const lightMatch = /html\[data-ds-theme-source\]\s*body:not\(\[data-ds-dark-theme\]\)\s*:is\(\.fs,\.fs-page-shell\)\{([^}]*)\}/.exec(css);
	assert(darkMatch, 'panel.css 应包含深色主题块 :is(.fs,.fs-page-shell)');
	assert(lightMatch, 'panel.css 应包含浅色主题覆盖块');

	const parseVars = (block) => {
		const map = new Map();
		for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/g)) {
			map.set(m[1], m[2].trim());
		}
		return map;
	};
	const darkVars = parseVars(darkMatch[1]);
	const lightVars = parseVars(lightMatch[1]);

	assert(darkVars.has('--fs-backdrop-bg'), '深色主题应定义 --fs-backdrop-bg');
	assert(lightVars.has('--fs-backdrop-bg'), '浅色主题应定义 --fs-backdrop-bg');
	assert.match(css, /\.fs-qj-backdrop\{[^}]*background:var\(--fs-backdrop-bg\)/, '.fs-qj-backdrop 应使用 var(--fs-backdrop-bg)');
	assert.match(css, /\.fs-confirm-backdrop\{[^}]*background:var\(--fs-backdrop-bg\)/, '.fs-confirm-backdrop 应使用 var(--fs-backdrop-bg)');

	const parseHex = (hex) => {
		const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
		assert(m, `非法十六进制颜色: ${hex}`);
		const body = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1];
		return [0, 2, 4].map((i) => parseInt(body.slice(i, i + 2), 16));
	};

	const resolveToken = (themeVars, name, seen = new Set()) => {
		assert(!seen.has(name), `CSS 变量循环引用: ${name}`);
		const raw = themeVars.get(name) ?? darkVars.get(name);
		assert(raw !== undefined, `缺少 CSS 变量: ${name}`);
		const ref = /^var\((--[\w-]+)\)$/.exec(raw);
		if (ref) return resolveToken(themeVars, ref[1], new Set([...seen, name]));
		return parseHex(raw);
	};

	const REQUIRED_TOKENS = [
		'--bg-surface', '--bg-control', '--bg-sidebar', '--fg-primary',
		'--status-success', '--status-warn', '--status-error',
		'--fs-danger-fill', '--fs-micro-accent',
	];
	const dark = Object.fromEntries(REQUIRED_TOKENS.map((t) => [t, resolveToken(darkVars, t)]));
	const light = Object.fromEntries(REQUIRED_TOKENS.map((t) => [t, resolveToken(lightVars, t)]));
	const WHITE = parseHex('#ffffff');

	const mixSrgb = (c1, c2, pct1) => {
		const w1 = pct1 / 100;
		return c1.map((v, i) => v * w1 + c2[i] * (1 - w1));
	};
	const relLuminance = ([r, g, b]) => {
		const lin = (c) => {
			const s = c / 255;
			return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
		};
		return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
	};
	const contrastRatio = (fg, bg) => {
		const [l1, l2] = [relLuminance(fg), relLuminance(bg)].sort((a, b) => b - a);
		return (l1 + 0.05) / (l2 + 0.05);
	};
	const assertAA = (label, fg, bg) => {
		const cr = contrastRatio(fg, bg);
		assert(cr >= 4.5, `${label} 对比度 ${cr.toFixed(3)} < 4.5（未达 WCAG AA）`);
		return cr;
	};

	// 验证关键 CSS 规则存在并与下列混色参数一致
	assert.match(css, /\.fs-tag\[data-tone=success\]\{[^}]*color-mix\(in srgb,var\(--status-success\) 10%,transparent\)/);
	assert.match(css, /\.fs-tag\[data-tone=warning\]\{[^}]*color-mix\(in srgb,var\(--status-warn\) 12%,transparent\)/);
	assert.match(css, /\.fs-diag-row\[data-level=warn\]\{[^}]*color-mix\(in srgb,var\(--status-warn\) 5%,transparent\)/);
	assert.match(css, /\.fs-tag\[data-tone=danger\]\{[^}]*color-mix\(in srgb,var\(--status-error\) 10%,transparent\);color:color-mix\(in srgb,var\(--status-error\) 82%,var\(--fg-primary\)\)/);
	assert.match(css, /html\[data-ds-theme-source\] body:not\(\[data-ds-dark-theme\]\) \.fs-tag\[data-tone=danger\]\{color:var\(--status-error\)\}/);
	assert.match(css, /\.fs-btn-danger-fill:hover:not\(:disabled\)[^{]*\{background:color-mix\(in srgb,var\(--fs-danger-fill,#b3382e\) 92%,#fff\)/);

	// 浅色语义色与微强调色
	assertAA('light --status-success on --bg-surface', light['--status-success'], light['--bg-surface']);
	assertAA('light --status-success on 10% tag wash', light['--status-success'], mixSrgb(light['--status-success'], light['--bg-surface'], 10));
	assertAA('light --status-warn on --bg-surface', light['--status-warn'], light['--bg-surface']);
	assertAA('light --status-warn on 12% tag wash', light['--status-warn'], mixSrgb(light['--status-warn'], light['--bg-surface'], 12));
	assertAA('light --status-warn on 5% diag wash', light['--status-warn'], mixSrgb(light['--status-warn'], light['--bg-surface'], 5));
	assertAA('light --status-error on --bg-surface', light['--status-error'], light['--bg-surface']);
	assertAA('light --status-error on 10% tag wash', light['--status-error'], mixSrgb(light['--status-error'], light['--bg-surface'], 10));
	assertAA('light --fs-micro-accent on --bg-surface', light['--fs-micro-accent'], light['--bg-surface']);
	assertAA('light --fs-micro-accent on --bg-control', light['--fs-micro-accent'], light['--bg-control']);
	assertAA('light --fs-micro-accent on --bg-sidebar', light['--fs-micro-accent'], light['--bg-sidebar']);

	// 深色 danger tag 混色文字
	assertAA(
		'dark .fs-tag[data-tone=danger]',
		mixSrgb(dark['--status-error'], dark['--fg-primary'], 82),
		mixSrgb(dark['--status-error'], dark['--bg-surface'], 10),
	);

	// 深浅色实心危险按钮（默认 & 92% 白混色 hover）
	assertAA('dark .fs-btn-danger-fill default', WHITE, dark['--fs-danger-fill']);
	assertAA('dark .fs-btn-danger-fill hover', WHITE, mixSrgb(dark['--fs-danger-fill'], WHITE, 92));
	assertAA('light .fs-btn-danger-fill default', WHITE, light['--fs-danger-fill']);
	assertAA('light .fs-btn-danger-fill hover', WHITE, mixSrgb(light['--fs-danger-fill'], WHITE, 92));

	// 3c：宿主 portal 场景。confirm 弹窗由宿主 Modal createPortal 到 body，落在 .fs 外，
	// 插件 --fs-danger-fill 取不到；没有兜底时 background/border 变成透明/currentColor，只剩白字。
	const PORTAL_HOST_VARS = new Map([
		['--dsw-alias-state-error-primary', '#ec1313'],
	]);
	// 宿主两种主题的 error-primary（#ec1313 / #f25a5a）对白字只有 4.50 / 3.29，AA 不达标；
	// 兜底直接给插件红 #b3382e（5.96），不依赖宿主 token 是否存在。
	const PORTAL_DANGER_FALLBACK = '#b3382e';
	const resolveInPortal = (decl) => {
		let out = decl.trim();
		for (let guard = 0; guard < 8; guard += 1) {
			const token = /var\((--[\w-]+)(?:,([^()]+))?\)/.exec(out);
			if (!token) break;
			const [, name, fallback] = token;
			const value = PORTAL_HOST_VARS.get(name) ?? fallback?.trim();
			assert(value !== undefined, `.fs 外引用未定义变量且无兜底: ${name}`);
			out = out.replace(token[0], value);
		}
		assert(!/var\(/.test(out), `.fs 外仍有未解析变量: ${out}`);
		return out;
	};
	const portalBg = (ruleText, label) => {
		const m = /background:([^;}]+)/.exec(ruleText);
		assert(m, `${label} 应声明 background`);
		const resolved = resolveInPortal(m[1]);
		const mix = /^color-mix\(in srgb,(#[0-9a-f]{6}) 92%,#fff\)$/i.exec(resolved);
		return mix ? mixSrgb(parseHex(mix[1]), WHITE, 92) : parseHex(resolved);
	};
	const PORTAL_RULES = [
		[/\.fs-native-btn\.fs-native-danger\.fs-btn-danger-fill\{[^}]*\}/, 'default'],
		[/\.fs-native-btn\.fs-native-danger\.fs-btn-danger-fill:hover:not\(:disabled\)[^{]*\{[^}]*\}/, 'hover'],
		[/\.fs-native-btn\.fs-native-danger\.fs-btn-danger-fill:active:not\(:disabled\)[^{]*\{[^}]*\}/, 'active'],
	];
	for (const [re, state] of PORTAL_RULES) {
		const m = re.exec(css);
		assert(m, `.fs 外危险按钮缺 ${state} 规则`);
		assert.match(m[0], /color:#fff/, `.fs 外危险按钮 ${state} 规则应保持白字`);
		assertAA(`portal .fs-native-btn danger ${state}`, WHITE, portalBg(m[0], `.fs 外危险按钮 ${state}`));
	}
	assert.match(css, /\.fs-native-btn\.fs-native-danger\.fs-btn-danger-fill\{[^}]*border-color:var\(--fs-danger-fill,#b3382e\)/, '.fs 外危险按钮默认态 border-color 应兜底');

	console.log('✓ Test 3: panel.css 无冷色残留、backdrop 令牌化、深浅色 WCAG 2.1 AA 对比度全过');
}
