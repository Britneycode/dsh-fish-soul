/**
 * 设置页「模型 / 用量与价格」可视化行为测试（直接执行真实 lib/client.models.js）。
 *
 * 在 VM 里用最小 hooks 运行时（Fragment / useState / useCallback / useEffect）与
 * 语义化 ui 原语挂载 ModelsPane(section="usage")，验证真实组件树的用户可见行为：
 *   1. 7 天 / 30 天柱状图切换、调用堆叠段（失败/成功比例）、Token/花费指标与失败标记
 *   2. 点击柱条查看单日明细（再点清除）、#239 单日集中警告、未设单价隐藏「花费」选项
 *   3. 按功能分布默认按 Token 排序、切换按调用/花费重排、占比条与失败拆分及「（失败 N · M%）」
 *   4. 每日后台上限进度条：双 0 隐藏、>=80% warn、>=100% danger、交互输入实时更新
 *   5. 模型占比堆叠条：>=2 个模型且有 token 时显示，单模型或零 token 时省略，冷却/连败标签保留
 *   6. 零调用与空数组兜底：展示「这段时间还没调用过模型」，文本/属性/内联样式零 NaN/Infinity
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const MODEL_SOURCE = readFileSync(new URL('../lib/client.models.js', import.meta.url), 'utf8');

function depsEqual(a, b) {
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
	return a.every((v, i) => Object.is(v, b[i]));
}

/**
 * 在隔离 VM 中加载真实的 client.models.js，并提供可交互的 VDOM 挂载器。
 */
function mountUsageHarness(initialState, { onConfigSave } = {}) {
	let state = structuredClone(initialState);
	let chunkExports = null;
	const hookStore = new Map();
	const effectStore = new Map();
	let activeCtx = null;
	let pendingEffects = [];
	let dirty = false;

	const react = {
		Fragment: 'Fragment',
		useState(init) {
			const ctx = activeCtx;
			const slot = ctx.cursor++;
			if (!ctx.slots.has(slot)) {
				ctx.slots.set(slot, typeof init === 'function' ? init() : init);
			}
			const setState = (updater) => {
				const cur = ctx.slots.get(slot);
				const next = typeof updater === 'function' ? updater(cur) : updater;
				if (!Object.is(cur, next)) {
					ctx.slots.set(slot, next);
					dirty = true;
				}
			};
			return [ctx.slots.get(slot), setState];
		},
		useCallback(fn, deps) {
			const ctx = activeCtx;
			const slot = ctx.cursor++;
			const prev = ctx.slots.get(slot);
			if (!prev || !depsEqual(prev.deps, deps)) {
				ctx.slots.set(slot, { fn, deps });
			}
			return ctx.slots.get(slot).fn;
		},
		useEffect(fn, deps) {
			const ctx = activeCtx;
			const slot = ctx.cursor++;
			const key = `${ctx.path}#${slot}`;
			const prev = effectStore.get(key);
			if (!prev || !depsEqual(prev.deps, deps)) {
				pendingEffects.push({ key, fn, deps });
			}
		}
	};

	const windowMock = {
		__ModuleLoader__: {
			load: ({ factory }) => {
				chunkExports = factory((name) => {
					assert.equal(name, 'react');
					return react;
				});
			}
		}
	};
	vm.runInNewContext(MODEL_SOURCE, { window: windowMock, console });
	assert.ok(chunkExports?.ModelsPane, 'client.models.js 必须导出 ModelsPane');

	const cx = (...parts) => parts.filter(Boolean).join(' ');
	const h = (tag, props, ...children) => ({
		tag,
		props: props ?? {},
		children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && typeof c !== 'boolean')
	});
	const ui = {
		h,
		Group: (p, ...c) => h('section', { className: cx('fs-group', p?.className) },
			p?.title ? h('h3', { className: 'fs-group-head', title: p?.tip }, h('span', null, p.title), p?.aside ?? null) : null, ...c),
		Row: (p, ...c) => h('div', { key: p?.key, className: cx('fs-row', p?.stack && 'stack') },
			h('div', { className: 'fs-row-title' },
				h('span', { className: 'fs-row-label' }, p?.title),
				p?.meta ? h('span', { className: 'fs-row-meta' }, p.meta) : null),
			h('div', { className: 'fs-ctl' }, ...c)),
		Seg: ({ options, value, onChange, label }) => h('div', { className: 'fs-seg', role: 'radiogroup', 'aria-label': label },
			options.map((o) => h('button', {
				type: 'button',
				key: o.value,
				role: 'radio',
				'aria-checked': o.value === value,
				className: 'fs-seg-btn',
				onClick: () => { if (o.value !== value) onChange(o.value); }
			}, o.label))),
		Muted: (t, extra) => h('span', { className: 'fs-unit', ...extra }, t),
		Num: (p) => h('span', { className: 'fs-number' }, h('input', { type: 'number', ...p })),
		Empty: (t) => h('div', { className: 'fs-empty' }, t),
		Tag: (t, tone, extra, ...kids) => h('span', { className: 'fs-tag', 'data-tone': tone, ...extra }, t, ...kids),
		Dot: (s) => h('span', { className: 'fs-dot', 'data-state': s })
	};

	const api = async (method, path, body) => {
		if (method === 'GET' && path === '/models/state') return structuredClone({ ok: true, ...state });
		if (method === 'POST' && path === '/models/config') {
			if (onConfigSave) state = onConfigSave(state, body) ?? state;
			return { ok: true };
		}
		throw new Error(`未预期的 API 调用: ${method} ${path}`);
	};
	const notify = (msg) => { throw new Error(`不应触发 notify 错误: ${msg}`); };

	function renderNode(node, path) {
		if (node === null || node === undefined || typeof node !== 'object') return node;
		if (typeof node.tag === 'function') {
			const compPath = `${path}/${node.tag.name || 'anon'}${node.props?.key != null ? `@${node.props.key}` : ''}`;
			let slots = hookStore.get(compPath);
			if (!slots) { slots = new Map(); hookStore.set(compPath, slots); }
			const prevCtx = activeCtx;
			activeCtx = { path: compPath, slots, cursor: 0 };
			let rendered;
			try {
				rendered = node.tag(node.props);
			} finally {
				activeCtx = prevCtx;
			}
			return renderNode(rendered, compPath);
		}
		return {
			...node,
			children: (node.children ?? []).map((child, idx) => renderNode(child, `${path}.${idx}`))
		};
	}

	let tree = null;
	const renderPass = () => {
		dirty = false;
		pendingEffects = [];
		tree = renderNode(h(chunkExports.ModelsPane, { api, notify, ui, section: 'usage' }), 'root');
		const effects = pendingEffects;
		pendingEffects = [];
		for (const eff of effects) {
			const prev = effectStore.get(eff.key);
			prev?.cleanup?.();
			const cleanup = eff.fn();
			effectStore.set(eff.key, { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null });
		}
	};

	async function settle() {
		for (let i = 0; i < 8; i++) {
			renderPass();
			await new Promise((r) => setTimeout(r, 0));
			if (!dirty && pendingEffects.length === 0) {
				renderPass();
				if (!dirty) break;
			}
		}
		assertNoInvalidNumbers(tree);
		return tree;
	}

	return {
		get tree() { return tree; },
		get state() { return state; },
		mount: settle,
		settle,
		async act(fn) {
			await fn();
			return settle();
		}
	};
}

// ── VDOM 查询与交互辅助 ─────────────────────────────────────────────────────

const classesOf = (node) => String(node?.props?.className ?? '').split(/\s+/).filter(Boolean);
const hasClass = (node, cls) => classesOf(node).includes(cls);

function findAll(node, pred, out = []) {
	if (!node || typeof node !== 'object') return out;
	if (pred(node)) out.push(node);
	for (const child of node.children ?? []) findAll(child, pred, out);
	return out;
}

function findOne(node, pred, desc = '节点') {
	const hits = findAll(node, pred);
	assert.ok(hits.length > 0, `未找到目标 ${desc}`);
	return hits[0];
}

function textOf(node) {
	if (node === null || node === undefined) return '';
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	return (node.children ?? []).map(textOf).join('');
}

function segOptions(tree, label) {
	const group = findOne(tree, (n) => n.props?.role === 'radiogroup' && n.props?.['aria-label'] === label, `Seg(${label})`);
	return findAll(group, (n) => n.props?.role === 'radio');
}

function clickSeg(harness, label, optionText) {
	return harness.act(() => {
		const opts = segOptions(harness.tree, label);
		const target = opts.find((o) => textOf(o) === optionText);
		assert.ok(target, `Seg(${label}) 中找不到选项 "${optionText}"，现有：${opts.map(textOf).join(', ')}`);
		target.props.onClick();
	});
}

function findNumInput(tree, ariaLabel) {
	return findOne(tree, (n) => n.tag === 'input' && n.props?.['aria-label'] === ariaLabel, `Num(${ariaLabel})`);
}

function assertNoInvalidNumbers(root) {
	const badRe = /\b(NaN|Infinity)\b/i;
	const walk = (node) => {
		if (node === null || node === undefined) return;
		if (typeof node === 'string' || typeof node === 'number') {
			assert.ok(!badRe.test(String(node)), `发现非法数值文本: ${node}`);
			return;
		}
		if (typeof node !== 'object') return;
		for (const [k, v] of Object.entries(node.props ?? {})) {
			if (k === 'style' && v && typeof v === 'object') {
				for (const [sk, sv] of Object.entries(v)) {
					assert.ok(!badRe.test(String(sv)), `发现非法内联样式 ${sk}: ${sv}`);
				}
			} else if (typeof v === 'string' || typeof v === 'number') {
				assert.ok(!badRe.test(String(v)), `发现非法属性 ${k}: ${v}`);
			}
		}
		for (const c of node.children ?? []) walk(c);
	};
	walk(root);
}

/** 构造 7 天 / 30 天 fixture，保证每日、按功能、按模型口径完整一致。 */
function makeDays(count, endDate = '2026-12-02', overrideByDay = {}) {
	const endMs = Date.parse(`${endDate}T00:00:00Z`);
	const out = [];
	for (let i = count - 1; i >= 0; i--) {
		const day = new Date(endMs - i * 86400_000).toISOString().slice(0, 10);
		out.push({ day, calls: 0, failed: 0, tokens: 0, cost: 0, ...(overrideByDay[day] ?? {}) });
	}
	return out;
}

function recomputePrices(state, patchPrices) {
	const nextPrices = { ...(state.prices ?? {}) };
	for (const [m, p] of Object.entries(patchPrices ?? {})) {
		if (p === null) delete nextPrices[m];
		else nextPrices[m] = p;
	}
	const priceFor = (m, inTok, outTok) => {
		const p = nextPrices[m];
		return p ? (inTok * (Number(p.in) || 0) + outTok * (Number(p.out) || 0)) / 1e6 : 0;
	};
	const updateBucket = (u) => {
		if (!u) return u;
		const nextModels = {};
		let totalCost = 0;
		for (const [m, x] of Object.entries(u.byModel ?? {})) {
			const c = nextPrices[m] ? priceFor(m, x.in, x.out) : null;
			if (c !== null) totalCost += c;
			nextModels[m] = { ...x, cost: c };
		}
		const anyPriced = Object.keys(nextPrices).length > 0;
		const totalTok = Math.max(1, (u.total?.in || 0) + (u.total?.out || 0));
		const nextFeatures = Object.fromEntries(Object.entries(u.byFeature ?? {}).map(([k, f]) => {
			const fTok = (f.in || 0) + (f.out || 0);
			return [k, { ...f, cost: anyPriced ? (totalCost * fTok) / totalTok : 0 }];
		}));
		const nextDaily = (u.daily ?? []).map((d) => ({
			...d,
			cost: anyPriced ? (totalCost * (d.tokens || 0)) / totalTok : 0
		}));
		return { ...u, byModel: nextModels, byFeature: nextFeatures, daily: nextDaily, total: { ...u.total, cost: totalCost } };
	};
	return { ...state, prices: nextPrices, usage7: updateBucket(state.usage7), usage30: updateBucket(state.usage30) };
}

const FEATURE_LABELS = [
	{ id: 'chat', label: '聊完记一下' },
	{ id: 'social', label: '发动态 / 回评论' },
	{ id: 'diary', label: '写日记' },
	{ id: 'plan', label: '排日程' }
];

// ── 1. 7 天 & 30 天趋势柱状图、调用堆叠段、Token / 花费指标切换 ──────────────
{
	const daily7 = makeDays(7, '2026-12-02', {
		'2026-11-26': { calls: 100, failed: 25, tokens: 10000, cost: 0.2 },
		'2026-11-27': { calls: 50, failed: 0, tokens: 80000, cost: 0.4 },
		'2026-11-28': { calls: 20, failed: 10, tokens: 20000, cost: 2.0 },
		'2026-11-29': { calls: 0, failed: 0, tokens: 0, cost: 0 },
		'2026-11-30': { calls: 5, failed: 5, tokens: 5000, cost: 0.05 },
		'2026-12-01': { calls: 1, failed: 0, tokens: 100, cost: 0.001 },
		'2026-12-02': { calls: 40, failed: 0, tokens: 40000, cost: 0.8 }
	});
	const daily30 = makeDays(30, '2026-12-02', {
		'2026-11-03': { calls: 12, failed: 1, tokens: 6000, cost: 0.1 },
		'2026-12-02': { calls: 40, failed: 0, tokens: 40000, cost: 0.8 }
	});
	const h = mountUsageHarness({
		features: FEATURE_LABELS,
		prices: { 'gemini-3.8-flash': { in: 1, out: 4 } },
		budget: { dailyCalls: 0, dailyTokens: 0 },
		todayUsage: { calls: 40, tokens: 40000 },
		modelStatus: {},
		usage7: {
			days: 7,
			total: { calls: 216, in: 105100, out: 50000, cost: 3.451 },
			byFeature: { chat: { calls: 216, failed: 40, in: 105100, out: 50000, cost: 3.451 } },
			byModel: { 'gemini-3.8-flash': { calls: 216, failed: 40, in: 105100, out: 50000, cost: 3.451 } },
			daily: daily7
		},
		usage30: {
			days: 30,
			total: { calls: 268, in: 135100, out: 66000, cost: 4.351 },
			byFeature: { chat: { calls: 268, failed: 41, in: 135100, out: 66000, cost: 4.351 } },
			byModel: { 'gemini-3.8-flash': { calls: 268, failed: 41, in: 135100, out: 66000, cost: 4.351 } },
			daily: daily30
		}
	});
	await h.mount();

	// 初始 7 天：7 个柱条按钮、每天有短日期标签、无 30 天轴标签
	let bars = findOne(h.tree, (n) => hasClass(n, 'fs-usage-bars'), 'bars');
	assert.equal(bars.props['data-days'], 7);
	let cols = findAll(bars, (n) => hasClass(n, 'fs-usage-col'));
	assert.equal(cols.length, 7, '7 天视图应渲染 7 个柱条按钮');
	assert.equal(findAll(h.tree, (n) => hasClass(n, 'fs-usage-col-lbl')).length, 7);
	assert.equal(findAll(h.tree, (n) => hasClass(n, 'fs-usage-axis')).length, 0);

	// 调用指标：堆叠柱条与失败/成功比例
	const col0Stack = findOne(cols[0], (n) => hasClass(n, 'fs-usage-bar-stack'), 'day0 stack');
	assert.equal(col0Stack.props.style.height, '100.00%');
	assert.equal(findOne(col0Stack, (n) => hasClass(n, 'fail')).props.style.height, '25.00%');
	assert.equal(findOne(col0Stack, (n) => hasClass(n, 'ok')).props.style.height, '75.00%');

	const col1Stack = findOne(cols[1], (n) => hasClass(n, 'fs-usage-bar-stack'), 'day1 stack');
	assert.equal(col1Stack.props.style.height, '50.00%');
	assert.equal(findAll(col1Stack, (n) => hasClass(n, 'fail')).length, 0);
	assert.equal(findOne(col1Stack, (n) => hasClass(n, 'ok')).props.style.height, '100.00%');

	// 0 调用日使用 2px 零基线，全失败日只有 fail 段，极小非零值保底 4%
	assert.ok(findOne(cols[3], (n) => hasClass(n, 'fs-usage-bar-zero')), '0 调用日应渲染 zero 基线');
	const col4Stack = findOne(cols[4], (n) => hasClass(n, 'fs-usage-bar-stack'));
	assert.equal(findAll(col4Stack, (n) => hasClass(n, 'ok')).length, 0);
	assert.equal(findOne(col4Stack, (n) => hasClass(n, 'fail')).props.style.height, '100.00%');
	assert.equal(findOne(cols[5], (n) => hasClass(n, 'fs-usage-bar-stack')).props.style.height, '4.00%');

	// 切换到 Token：不再是堆叠柱，最高点变为第 2 天（80k），有失败的柱条保留 data-has-fail="true"
	await clickSeg(h, '每日趋势指标', 'Token');
	assert.equal(findAll(h.tree, (n) => hasClass(n, 'fs-usage-bar-stack')).length, 0);
	cols = findAll(h.tree, (n) => hasClass(n, 'fs-usage-col'));
	const tokBar0 = findOne(cols[0], (n) => hasClass(n, 'fs-usage-bar'));
	const tokBar1 = findOne(cols[1], (n) => hasClass(n, 'fs-usage-bar'));
	assert.equal(tokBar0.props.style.height, '12.50%');
	assert.equal(tokBar0.props['data-has-fail'], 'true');
	assert.equal(tokBar1.props.style.height, '100.00%');
	assert.equal(tokBar1.props['data-has-fail'], undefined);
	assert.equal(findOne(cols[4], (n) => hasClass(n, 'fs-usage-bar')).props['data-has-fail'], 'true');

	// 切换到 花费：最高点变为第 3 天（2.0 元），第 2 天高度按花费重算，失败顶部标记仍在
	await clickSeg(h, '每日趋势指标', '花费');
	cols = findAll(h.tree, (n) => hasClass(n, 'fs-usage-col'));
	assert.equal(findOne(cols[2], (n) => hasClass(n, 'fs-usage-bar')).props.style.height, '100.00%');
	assert.equal(findOne(cols[2], (n) => hasClass(n, 'fs-usage-bar')).props['data-has-fail'], 'true');
	assert.equal(findOne(cols[1], (n) => hasClass(n, 'fs-usage-bar')).props.style.height, '20.00%');
	assert.equal(findOne(cols[0], (n) => hasClass(n, 'fs-usage-bar')).props['data-has-fail'], 'true');

	// 先点选 7 天里的一根柱条，再切到 30 天：应变成 30 根柱条 + 轴标签，并自动清除选中态
	await h.act(() => cols[0].props.onClick());
	assert.equal(findAll(h.tree, (n) => hasClass(n, 'fs-usage-col'))[0].props['aria-pressed'], true);
	await clickSeg(h, '时间范围', '30 天');
	bars = findOne(h.tree, (n) => hasClass(n, 'fs-usage-bars'));
	assert.equal(bars.props['data-days'], 30);
	cols = findAll(bars, (n) => hasClass(n, 'fs-usage-col'));
	assert.equal(cols.length, 30, '30 天视图应渲染 30 个柱条按钮');
	assert.ok(cols.every((c) => c.props['aria-pressed'] === false), '切换时间范围后应清除已选日期');
	assert.equal(findAll(h.tree, (n) => hasClass(n, 'fs-usage-col-lbl')).length, 0);
	const axis = findOne(h.tree, (n) => hasClass(n, 'fs-usage-axis'));
	assert.deepEqual(axis.children.map(textOf), ['11-03', '11-17', '12-02']);

	console.log('✓ 1. 7/30 天柱状图、堆叠比例与指标切换正常');
}

// ── 2. 单日点击检查、#239 单日集中/多日分散提示、未设单价隐藏花费 ────────────
{
	const dailySingleFail = makeDays(7, '2026-12-02', {
		'2026-11-29': { calls: 120, failed: 95, tokens: 45000, cost: 0 },
		'2026-12-02': { calls: 30, failed: 0, tokens: 12000, cost: 0 }
	});
	const h = mountUsageHarness({
		features: FEATURE_LABELS,
		prices: {},
		budget: { dailyCalls: 0, dailyTokens: 0 },
		todayUsage: { calls: 30, tokens: 12000 },
		modelStatus: {},
		usage7: {
			days: 7,
			total: { calls: 150, in: 40000, out: 17000, cost: 0 },
			byFeature: { chat: { calls: 150, failed: 95, in: 40000, out: 17000, cost: 0 } },
			byModel: { 'gemini-3.8-flash': { calls: 150, failed: 95, in: 40000, out: 17000, cost: 0 } },
			daily: dailySingleFail
		},
		usage30: { days: 30, total: { calls: 150, in: 40000, out: 17000, cost: 0 }, byFeature: {}, byModel: {}, daily: [] }
	}, {
		onConfigSave: (s, body) => (body.prices ? recomputePrices(s, body.prices) : s)
	});
	await h.mount();

	// 未设单价时，「花费」不得出现在趋势指标 Seg 和排序 Seg 中
	assert.deepEqual(segOptions(h.tree, '每日趋势指标').map(textOf), ['调用', 'Token']);
	assert.deepEqual(segOptions(h.tree, '排序方式').map(textOf), ['Token', '调用']);

	// 默认底栏展示 #239 单日集中警告
	const expectedWarn = '2026-11-29 一天就占满 95 次失败（当天 120 次调用）—— 别按这个数字判断现在的代码';
	let foot = findOne(h.tree, (n) => hasClass(n, 'fs-usage-daily-foot'));
	assert.equal(foot.props['data-tone'], 'warn');
	assert.equal(textOf(foot), expectedWarn);

	// 悬停柱条应临时预览该日明细，移出后恢复默认警告
	let cols = findAll(h.tree, (n) => hasClass(n, 'fs-usage-col'));
	await h.act(() => cols[6].props.onMouseEnter());
	cols = findAll(h.tree, (n) => hasClass(n, 'fs-usage-col'));
	assert.equal(cols[6].props['aria-pressed'], false, '悬停预览不应改变 aria-pressed');
	assert.match(textOf(findOne(h.tree, (n) => hasClass(n, 'fs-usage-daily-foot'))), /2026-12-0230 次 · 12k token$/);
	await h.act(() => findOne(h.tree, (n) => hasClass(n, 'fs-usage-bars')).props.onMouseLeave());
	assert.equal(textOf(findOne(h.tree, (n) => hasClass(n, 'fs-usage-daily-foot'))), expectedWarn);

	// 点击 2026-11-29 柱条：底栏切换到单日详细（调用 / 失败 / token，无单价不带花费）
	cols = findAll(h.tree, (n) => hasClass(n, 'fs-usage-col'));
	await h.act(() => cols[3].props.onClick());
	cols = findAll(h.tree, (n) => hasClass(n, 'fs-usage-col'));
	assert.equal(cols[3].props['aria-pressed'], true);
	assert.equal(cols[3].props['data-active'], 'true');
	foot = findOne(h.tree, (n) => hasClass(n, 'fs-usage-daily-foot'));
	assert.match(textOf(foot), /2026-11-29120 次（失败 95 · 79%） · 45k token$/);

	// 再次点击同一柱条：取消选中，恢复 #239 单日集中警告
	await h.act(() => cols[3].props.onClick());
	cols = findAll(h.tree, (n) => hasClass(n, 'fs-usage-col'));
	assert.equal(cols[3].props['aria-pressed'], false);
	assert.equal(textOf(findOne(h.tree, (n) => hasClass(n, 'fs-usage-daily-foot'))), expectedWarn);

	// 填入模型单价后，「花费」立刻同时出现在趋势指标 Seg 和排序 Seg 中，保存后单日详情也带花费
	await h.act(() => findNumInput(h.tree, 'gemini-3.8-flash 输入单价').props.onChange({ target: { value: '2' } }));
	assert.deepEqual(segOptions(h.tree, '每日趋势指标').map(textOf), ['调用', 'Token', '花费']);
	assert.deepEqual(segOptions(h.tree, '排序方式').map(textOf), ['Token', '调用', '花费']);
	await h.act(() => findNumInput(h.tree, 'gemini-3.8-flash 输入单价').props.onBlur());

	cols = findAll(h.tree, (n) => hasClass(n, 'fs-usage-col'));
	await h.act(() => cols[3].props.onClick());
	foot = findOne(h.tree, (n) => hasClass(n, 'fs-usage-daily-foot'));
	assert.match(textOf(foot), /2026-11-29120 次（失败 95 · 79%） · 45k token · ¥0\.06$/);

	// 多天都有失败时，不再触发「一天就占满」，而展示多天分布提示
	const hMulti = mountUsageHarness({
		features: FEATURE_LABELS,
		prices: {},
		budget: { dailyCalls: 0, dailyTokens: 0 },
		todayUsage: { calls: 10, tokens: 1000 },
		modelStatus: {},
		usage7: {
			days: 7,
			total: { calls: 70, in: 10000, out: 5000, cost: 0 },
			byFeature: { chat: { calls: 70, failed: 50, in: 10000, out: 5000, cost: 0 } },
			byModel: { m1: { calls: 70, failed: 50, in: 10000, out: 5000, cost: 0 } },
			daily: makeDays(7, '2026-12-02', {
				'2026-11-28': { calls: 20, failed: 10, tokens: 5000, cost: 0 },
				'2026-11-29': { calls: 50, failed: 40, tokens: 10000, cost: 0 }
			})
		},
		usage30: { days: 30, total: { calls: 0, in: 0, out: 0, cost: 0 }, byFeature: {}, byModel: {}, daily: [] }
	});
	await hMulti.mount();
	const multiFootText = textOf(findOne(hMulti.tree, (n) => hasClass(n, 'fs-usage-daily-foot')));
	assert.ok(!multiFootText.includes('一天就占满'), '多天失败不应误报单日集中');
	assert.equal(multiFootText, '近 7 天累计失败 50 次（分布在 2 天），最多的一天是 2026-11-29：40 次（当天 50 次）');

	console.log('✓ 2. 单日点击详情、#239 集中/分散警告、单价控制花费选项正常');
}

// ── 3. 按功能分布排序（Token -> 调用 -> 花费）、份额条拆分与失败文本 ─────────
{
	const h = mountUsageHarness({
		features: FEATURE_LABELS,
		prices: { m1: { in: 1, out: 2 } },
		budget: { dailyCalls: 0, dailyTokens: 0 },
		todayUsage: { calls: 0, tokens: 0 },
		modelStatus: {},
		usage7: {
			days: 7,
			total: { calls: 430, in: 160000, out: 140000, cost: 2.7 },
			byFeature: {
				chat: { calls: 100, failed: 20, in: 100000, out: 50000, cost: 0.5 },
				social: { calls: 300, failed: 0, in: 40000, out: 10000, cost: 0.2 },
				diary: { calls: 20, failed: 5, in: 20000, out: 80000, cost: 2.0 },
				plan: { calls: 10, failed: 10, in: 0, out: 0, cost: 0 }
			},
			byModel: { m1: { calls: 430, failed: 35, in: 160000, out: 140000, cost: 2.7 } },
			daily: makeDays(7, '2026-12-02', { '2026-12-02': { calls: 430, failed: 35, tokens: 300000, cost: 2.7 } })
		},
		usage30: { days: 30, total: { calls: 0, in: 0, out: 0, cost: 0 }, byFeature: {}, byModel: {}, daily: [] }
	});
	await h.mount();

	const featRows = () => findAll(h.tree, (n) => hasClass(n, 'fs-usage-feat'));
	const featNames = () => featRows().map((r) => textOf(findOne(r, (n) => hasClass(n, 'fs-usage-ellipsis'))));

	// 默认按 Token 降序：chat(150k) > diary(100k) > social(50k) > plan(0)
	assert.deepEqual(featNames(), ['聊完记一下', '写日记', '发动态 / 回评论', '排日程']);
	let rows = featRows();
	assert.equal(textOf(findOne(rows[0], (n) => hasClass(n, 'fs-usage-share'))), '50%');
	assert.equal(findOne(rows[0], (n) => hasClass(n, 'fs-usage-bar-fill')).props.style.width, '50.00%');
	assert.equal(findOne(rows[0], (n) => hasClass(n, 'fs-usage-bar-ok')).props.style.width, '80.00%');
	assert.equal(findOne(rows[0], (n) => hasClass(n, 'fs-usage-bar-fail')).props.style.width, '20.00%');
	assert.ok(textOf(rows[0]).includes('100 次（失败 20 · 20%）'));
	assert.ok(!textOf(rows[2]).includes('（失败'), '0 失败功能不应显示失败括号');
	assert.equal(findAll(rows[3], (n) => hasClass(n, 'fs-usage-bar-fill')).length, 0, '0 token 功能在 Token 排序下无填充条');

	// 切换到按调用排序：social(300) > chat(100) > diary(20) > plan(10)
	await clickSeg(h, '排序方式', '调用');
	assert.deepEqual(featNames(), ['发动态 / 回评论', '聊完记一下', '写日记', '排日程']);
	rows = featRows();
	assert.equal(findOne(rows[0], (n) => hasClass(n, 'fs-usage-bar-ok')).props.style.width, '100.00%');
	assert.equal(findAll(rows[0], (n) => hasClass(n, 'fs-usage-bar-fail')).length, 0);
	assert.ok(textOf(rows[3]).includes('10 次（失败 10 · 100%）'));
	assert.equal(findAll(rows[3], (n) => hasClass(n, 'fs-usage-bar-ok')).length, 0);
	assert.equal(findOne(rows[3], (n) => hasClass(n, 'fs-usage-bar-fail')).props.style.width, '100.00%');

	// 切换到按花费排序：diary(2.0) > chat(0.5) > social(0.2) > plan(0)
	await clickSeg(h, '排序方式', '花费');
	assert.deepEqual(featNames(), ['写日记', '聊完记一下', '发动态 / 回评论', '排日程']);
	rows = featRows();
	assert.equal(textOf(findOne(rows[0], (n) => hasClass(n, 'fs-usage-share'))), '74%');
	assert.ok(textOf(rows[0]).includes('20 次（失败 5 · 25%）'));

	console.log('✓ 3. 功能分布排序（Token/调用/花费）、份额条与失败文本精确匹配');
}

// ── 4. 每日后台上限进度条（0 隐藏、>=80% warn、>=100% danger） ──────────────
{
	const h = mountUsageHarness({
		features: FEATURE_LABELS,
		prices: {},
		budget: { dailyCalls: 0, dailyTokens: 0 },
		todayUsage: { calls: 70, tokens: 160000 },
		modelStatus: {},
		usage7: { days: 7, total: { calls: 70, in: 100000, out: 60000, cost: 0 }, byFeature: {}, byModel: {}, daily: [] },
		usage30: { days: 30, total: { calls: 0, in: 0, out: 0, cost: 0 }, byFeature: {}, byModel: {}, daily: [] }
	});
	await h.mount();

	assert.equal(findAll(h.tree, (n) => hasClass(n, 'fs-usage-budget')).length, 0, '双 0 时应隐藏预算进度容器');
	assert.equal(findAll(h.tree, (n) => n.props?.role === 'progressbar').length, 0, '双 0 时应无 progressbar');

	// 设调用上限 88（70/88 = 79.5% < 80%）：出现进度条但无告警 tone
	await h.act(() => findNumInput(h.tree, '每日调用上限').props.onChange({ target: { value: '88' } }));
	assert.equal(findAll(h.tree, (n) => hasClass(n, 'fs-usage-budget')).length, 1);
	let bars = findAll(h.tree, (n) => n.props?.role === 'progressbar');
	assert.equal(bars.length, 1);
	assert.equal(bars[0].props['aria-label'], '今日调用预算');
	assert.equal(findOne(bars[0], (n) => hasClass(n, 'fs-fill')).props['data-tone'], undefined);
	assert.equal(findOne(bars[0], (n) => hasClass(n, 'fs-fill')).props.style.width, '79.55%');

	// 设调用上限 80（87.5% >= 80%）与 token 上限 160000（100% >= 100%）
	await h.act(() => findNumInput(h.tree, '每日调用上限').props.onChange({ target: { value: '80' } }));
	await h.act(() => findNumInput(h.tree, '每日 token 上限').props.onChange({ target: { value: '160000' } }));
	bars = findAll(h.tree, (n) => n.props?.role === 'progressbar');
	assert.equal(bars.length, 2);
	const fillCalls = findOne(bars[0], (n) => hasClass(n, 'fs-fill'));
	const fillTok = findOne(bars[1], (n) => hasClass(n, 'fs-fill'));
	assert.equal(fillCalls.props['data-tone'], 'warn');
	assert.equal(fillCalls.props.style.width, '87.50%');
	assert.equal(fillTok.props['data-tone'], 'danger');
	assert.equal(fillTok.props.style.width, '100.00%');

	// 超出上限（50 次上限，已用 70 次 = 140%）：宽度封顶 100.00%，保留 danger 与真实百分比文本
	await h.act(() => findNumInput(h.tree, '每日调用上限').props.onChange({ target: { value: '50' } }));
	const budgetItems = findAll(h.tree, (n) => hasClass(n, 'fs-usage-budget-item'));
	assert.equal(findOne(budgetItems[0], (n) => hasClass(n, 'fs-fill')).props.style.width, '100.00%');
	assert.equal(findOne(budgetItems[0], (n) => hasClass(n, 'fs-usage-budget-val')).props['data-tone'], 'danger');
	assert.equal(textOf(findOne(budgetItems[0], (n) => hasClass(n, 'fs-usage-budget-val'))), '70 / 50 (140%)');

	// 80% 精确阈值边界测试
	const hExact = mountUsageHarness({
		features: FEATURE_LABELS,
		prices: {},
		budget: { dailyCalls: 100, dailyTokens: 0 },
		todayUsage: { calls: 80, tokens: 0 },
		modelStatus: {},
		usage7: { days: 7, total: { calls: 80, in: 0, out: 0, cost: 0 }, byFeature: {}, byModel: {}, daily: [] },
		usage30: { days: 30, total: { calls: 0, in: 0, out: 0, cost: 0 }, byFeature: {}, byModel: {}, daily: [] }
	});
	await hExact.mount();
	const exactFill = findOne(hExact.tree, (n) => hasClass(n, 'fs-fill'));
	assert.equal(exactFill.props['data-tone'], 'warn', '正好 80% 必须触发 warn');
	assert.equal(exactFill.props.style.width, '80.00%');

	console.log('✓ 4. 预算进度条显隐、>=80% warn 与 >=100% danger 正常');
}

// ── 5. 多模型占比堆叠条（>=2 模型显示，1 模型或 0 token 省略） ───────────────
{
	const hMultiModel = mountUsageHarness({
		features: FEATURE_LABELS,
		prices: { 'gemini-3.8-flash': { in: 1, out: 2 } },
		budget: { dailyCalls: 0, dailyTokens: 0 },
		todayUsage: { calls: 0, tokens: 0 },
		modelStatus: {
			'deepseek-reasoner': { cooling: true, cooldownMs: 1800000, streak: 3 },
			'gpt-5-mini': { cooling: false, cooldownMs: 0, streak: 2 }
		},
		usage7: {
			days: 7,
			total: { calls: 30, in: 300000, out: 200000, cost: 0.9 },
			byFeature: { chat: { calls: 30, failed: 5, in: 300000, out: 200000, cost: 0.9 } },
			byModel: {
				'gemini-3.8-flash': { calls: 15, failed: 0, in: 200000, out: 100000, cost: 0.4 },
				'deepseek-reasoner': { calls: 10, failed: 3, in: 70000, out: 80000, cost: null },
				'gpt-5-mini': { calls: 5, failed: 2, in: 30000, out: 20000, cost: null }
			},
			daily: []
		},
		usage30: { days: 30, total: { calls: 0, in: 0, out: 0, cost: 0 }, byFeature: {}, byModel: {}, daily: [] }
	});
	await hMultiModel.mount();

	const share = findOne(hMultiModel.tree, (n) => hasClass(n, 'fs-usage-model-share'), '多模型占比条');
	const segs = findAll(share, (n) => hasClass(n, 'fs-usage-model-seg'));
	assert.deepEqual(segs.map((s) => s.props.style.width), ['60.00%', '30.00%', '10.00%']);
	const legends = findAll(share, (n) => hasClass(n, 'fs-usage-model-legend-item'));
	assert.deepEqual(legends.map(textOf), ['gemini-3.8-flash60%', 'deepseek-reasoner30%', 'gpt-5-mini10%']);
	const treeText = textOf(hMultiModel.tree);
	assert.ok(treeText.includes('冷却 30m'), '应保留冷却标签');
	assert.ok(treeText.includes('连败 2'), '应保留连败标签');

	// 单模型时不渲染 .fs-usage-model-share，行内也不多画圆点与占比
	const hSingleModel = mountUsageHarness({
		features: FEATURE_LABELS,
		prices: {},
		budget: { dailyCalls: 0, dailyTokens: 0 },
		todayUsage: { calls: 0, tokens: 0 },
		modelStatus: {},
		usage7: {
			days: 7,
			total: { calls: 5, in: 10000, out: 5000, cost: 0 },
			byFeature: { chat: { calls: 5, failed: 0, in: 10000, out: 5000, cost: 0 } },
			byModel: { 'gemini-3.8-flash': { calls: 5, failed: 0, in: 10000, out: 5000, cost: 0 } },
			daily: []
		},
		usage30: { days: 30, total: { calls: 0, in: 0, out: 0, cost: 0 }, byFeature: {}, byModel: {}, daily: [] }
	});
	await hSingleModel.mount();
	assert.equal(findAll(hSingleModel.tree, (n) => hasClass(n, 'fs-usage-model-share')).length, 0, '单模型应省略模型占比条');
	const singleItem = findOne(hSingleModel.tree, (n) => hasClass(n, 'fs-usage-model-item'));
	assert.equal(findAll(singleItem, (n) => hasClass(n, 'fs-usage-dot')).length, 0);
	assert.equal(findAll(singleItem, (n) => hasClass(n, 'fs-usage-share')).length, 0);

	// 多模型但总 token 为 0 时也省略 .fs-usage-model-share
	const hZeroTokModels = mountUsageHarness({
		features: FEATURE_LABELS,
		prices: {},
		budget: { dailyCalls: 0, dailyTokens: 0 },
		todayUsage: { calls: 0, tokens: 0 },
		modelStatus: {},
		usage7: {
			days: 7,
			total: { calls: 2, in: 0, out: 0, cost: 0 },
			byFeature: {},
			byModel: {
				m1: { calls: 1, failed: 1, in: 0, out: 0, cost: null },
				m2: { calls: 1, failed: 1, in: 0, out: 0, cost: null }
			},
			daily: []
		},
		usage30: { days: 30, total: { calls: 0, in: 0, out: 0, cost: 0 }, byFeature: {}, byModel: {}, daily: [] }
	});
	await hZeroTokModels.mount();
	assert.equal(findAll(hZeroTokModels.tree, (n) => hasClass(n, 'fs-usage-model-share')).length, 0, '模型总 token 为 0 时应省略占比条');

	console.log('✓ 5. 模型占比堆叠条显隐规则与状态标签正常');
}

// ── 6. 空数据 / 全零兜底：空提示且全树无 NaN / Infinity ──────────────────────
{
	const hEmpty = mountUsageHarness({
		features: FEATURE_LABELS,
		prices: {},
		budget: { dailyCalls: 0, dailyTokens: 0 },
		todayUsage: { calls: 0, tokens: 0 },
		modelStatus: {},
		usage7: { days: 7, total: { calls: 0, in: 0, out: 0, cost: 0 }, byFeature: {}, byModel: {}, daily: [] },
		usage30: { days: 30, total: { calls: 0, in: 0, out: 0, cost: 0 }, byFeature: {}, byModel: {}, daily: makeDays(30) }
	});
	await hEmpty.mount();

	const emptyEl = findOne(hEmpty.tree, (n) => hasClass(n, 'fs-empty'), '空状态提示');
	assert.equal(textOf(emptyEl), '这段时间还没调用过模型');
	assert.equal(findAll(hEmpty.tree, (n) => hasClass(n, 'fs-usage-daily')).length, 0);
	assert.equal(findAll(hEmpty.tree, (n) => hasClass(n, 'fs-usage-model-item')).length, 0);
	assert.equal(findAll(hEmpty.tree, (n) => n.props?.role === 'radiogroup' && n.props?.['aria-label'] === '排序方式').length, 0);
	assert.ok(textOf(hEmpty.tree).includes('暂无调用'));

	// 切换到 30 天（30 个全 0 日），依然无 NaN / Infinity 且渲染 zero 基线
	await clickSeg(hEmpty, '时间范围', '30 天');
	assert.equal(findAll(hEmpty.tree, (n) => hasClass(n, 'fs-usage-bar-zero')).length, 30);
	assert.equal(textOf(findOne(hEmpty.tree, (n) => hasClass(n, 'fs-usage-daily-foot'))), '近 30 天暂无调用');
	await clickSeg(hEmpty, '每日趋势指标', 'Token');
	assert.equal(findAll(hEmpty.tree, (n) => hasClass(n, 'fs-usage-bar-zero')).length, 30);

	console.log('✓ 6. 空数据与全零日兜底正常，无任何 NaN / Infinity');
}

console.log('\nusage-visualization ok');
