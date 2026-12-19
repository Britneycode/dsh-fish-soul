// #456：「有聊天没记成」这条告警没有任何办法关掉（v0.19.60）。
//
// 现象：聊完整理连续失败 5 次会丢弃那一批，并留一条 digest.dropped 记录（#239），
// 面板据此显示告警。用户反馈「没有任何办法关掉这个提示」—— 面板只有「查看运行日志」，
// 接口也没有任何确认入口，关掉自动整理也不会让历史告警消失。
//
// 修法：加一个确认入口。确认只停止**展示**，不动诊断记录（运行日志仍查得到），
// 之后新发生的失败照常再提醒。
//
// 两条都要真跑：① 真路由 + 真 kv（确认前后记录还在不在、新的失败会不会重新提醒）；
// ② 真 client.js 渲染（#267 的教训：grep 源码证明不了「点得动」）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

const { handleSoulRoute } = await import('../lib/routes-soul.js');
const { getKv, setKv } = await import('../lib/db.js');

const kvOnlyDb = () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
	return db;
};

const RECORD = { at: 1_700_000_000_000, channelId: 'private:10001', streak: 5, lines: 5, lastText: '乖乖回来趁热吃' };

const call = async (db, method, path, { same = true, body = null } = {}) => {
	let sent = null;
	const handled = await handleSoulRoute({
		method,
		path,
		url: new URL(`http://localhost${path}`),
		req: {},
		res: {},
		send: (status, payload) => { sent = { status, ...payload }; },
		readBody: async () => JSON.stringify(body ?? {}),
		sameOrigin: () => same,
		deps: { db, clock: { now: () => RECORD.at }, worker: { enqueueRealtime() {} }, getConfig: () => ({}) },
	});
	return { handled, sent };
};

// ── ① 真路由：确认前显示 → 确认后不显示但记录还在 → 新失败重新提醒 ──
{
	const db = kvOnlyDb();
	setKv(db, 'digest.dropped', [{ ...RECORD }]);

	const before = await call(db, 'GET', '/memory/state');
	assert.equal(before.handled, true, '/memory/state 要被处理');
	assert.equal(before.sent.dropped?.channelId, 'private:10001', '有丢弃记录时面板必须拿到它（既有契约不变）');

	// 跨站请求不能确认（写操作必须过 sameOrigin）
	const csrf = await call(db, 'POST', '/memory/dropped/ack', { same: false });
	assert.equal(csrf.sent?.status, 403, '非 sameOrigin 的确认请求必须 403');

	const ack = await call(db, 'POST', '/memory/dropped/ack');
	assert.equal(ack.handled, true, '确认入口必须存在（#456：以前根本没有）');
	assert.equal(ack.sent?.ok, true);
	assert.equal(ack.sent?.dropped, null, '确认后这次响应里就不能再带这条告警');

	const after = await call(db, 'GET', '/memory/state');
	assert.equal(after.sent.dropped, null, '确认后重新读状态，告警必须消失（否则刷新又弹出来）');

	// 诊断记录必须原样留着 —— 确认只是「知道了」，不是删证据
	const logs = getKv(db, 'digest.dropped', null);
	assert.ok(Array.isArray(logs) && logs.length === 1, '确认不能删掉诊断记录');
	assert.equal(logs[0].channelId, 'private:10001');
	assert.equal(logs[0].lastText, '乖乖回来趁热吃');
	assert.equal(logs[0].lines, 5);

	// 之后新发生的失败要重新提醒（否则「关掉」会变成永久静音）
	setKv(db, 'digest.dropped', [{ at: RECORD.at + 60_000, channelId: 'group:20002', streak: 5, lines: 3, lastText: '新的失败' }, ...logs]);
	const later = await call(db, 'GET', '/memory/state');
	assert.equal(later.sent.dropped?.channelId, 'group:20002', '确认之后新发生的失败必须重新提醒');
	console.log('ok ① 路由：确认后不再展示、诊断记录保留、新失败重新提醒');
	db.close();
}

// ── ② 真面板渲染：点「知道了」真的发确认请求，界面上的告警真的消失 ──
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

const SOURCE = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const BASE_STATE = {
	ok: true, autoExtract: true, idleMinutes: 10, maxLines: 40,
	transcriptReview: false, transcriptMaxLines: 40, transcriptMasterOnly: false,
	pending: 0, running: false, last: null,
};

/** 在 vm 里跑真 client.js，把 DigestGroup 暴露出来；fetch 行为由 handler 决定。 */
function loadDigestGroup(handler) {
	let factory;
	const calls = [];
	vm.runInNewContext(SOURCE.replace(
		'exports.apply = apply;',
		'exports.__digestTest = { DigestGroup }; exports.apply = apply;',
	), {
		window: {
			__ModuleLoader__: { load: ({ factory: loaded }) => { factory = loaded; } },
			localStorage: { getItem: () => null, setItem: () => {} },
			addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {},
		},
		fetch: async (url, init) => {
			calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ?? null });
			return handler(String(url), init?.method ?? 'GET');
		},
		setInterval: () => 1,
		clearInterval: () => {},
		setTimeout: () => 1,
		clearTimeout: () => {},
		console,
	});
	const plugin = factory((name) => {
		if (name === 'react') return react;
		throw new Error(`缺少可选模块 ${name}`);
	});
	return { DigestGroup: plugin.__digestTest.DigestGroup, calls };
}

const respond = (payload) => async () => ({ ok: true, status: 200, text: async () => '', json: async () => payload });

async function settle(runner) {
	let view = null;
	for (let i = 0; i < 12; i++) {
		view = runner.flush();
		await new Promise((resolve) => setImmediate(resolve));
		if (!runner.dirty) {
			const again = runner.flush();
			if (textOf(again) === textOf(view)) return view;
			view = again;
		}
	}
	return view;
}

const findAckButton = (view) => findNode(view, (node) => node.type === 'button' && textOf(node).includes('知道了'));

// ② 正常路径：点一下 → 真发 POST → 告警消失
{
	const { DigestGroup, calls } = loadDigestGroup((url, method) => {
		if (method === 'GET') return respond({ ...BASE_STATE, dropped: { ...RECORD } })();
		return respond({ ...BASE_STATE, dropped: null })();
	});
	const runner = hookRunner(DigestGroup);
	runner.render({ notify() {}, goSetting() {} });
	const view = await settle(runner);
	const text = textOf(view);
	assert.ok(text.includes('有聊天没记成'), `有丢弃记录时面板要显示告警，实际：${text.replace(/\s+/g, ' ')}`);
	const button = findAckButton(view);
	assert.ok(button, '告警里必须有「知道了」可以点（#456：以前只有「查看运行日志」）');
	assert.equal(typeof button.props.onClick, 'function', '按钮必须真的挂上点击处理');

	await button.props.onClick();
	const after = await settle(runner);
	assert.ok(!textOf(after).includes('有聊天没记成'), '点完告警必须从界面上消失');

	const ackCalls = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/memory/dropped/ack'));
	assert.equal(ackCalls.length, 1, `必须真的发出一次确认请求，实际：${JSON.stringify(calls)}`);
	console.log('ok ② 面板：点「知道了」发出确认请求，告警消失');
}

// ③ 失败路径：确认请求失败时告警必须留着（不能假装关掉了）
{
	const notified = [];
	const { DigestGroup, calls } = loadDigestGroup((url, method) => {
		if (method === 'GET') return respond({ ...BASE_STATE, dropped: { ...RECORD } })();
		return respond({ ok: false, error: '保存失败' })();
	});
	const runner = hookRunner(DigestGroup);
	runner.render({ notify: (message) => notified.push(message), goSetting() {} });
	const view = await settle(runner);
	const button = findAckButton(view);
	assert.ok(button, '失败场景里也要有按钮');
	await button.props.onClick();
	const after = await settle(runner);
	assert.ok(textOf(after).includes('有聊天没记成'), '确认失败时告警必须留着，否则用户以为关掉了其实没关');
	assert.ok(notified.length > 0, '确认失败要告诉用户为什么');
	assert.equal(calls.filter((c) => c.method === 'POST').length, 1, '失败时不能重发确认请求');
	console.log('ok ③ 面板：确认失败时告警保留并提示原因');
}

console.log('\nissue-456-digest-alert-ack ok');
