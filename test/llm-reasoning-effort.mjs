// #318：GLM-5.3-Flash 每个请求都被 400/1210 拒 —— llm.stream 没传 reasoningEffort。
//
// 报告者实测（直打 bigmodel 端点）：不传 effort → HTTP 200；low → 200；medium → 400 code 1210
// 「该模型始终思考，不支持关闭思考；请使用 low、high 或 max」。
// 宿主语义（asar 核实）：调用方省略 reasoningEffort ⇒ adapter 按默认档下发 ⇒ GLM 默认 medium ⇒ 必 400。
// 插件以前不传 ⇒ 配了 GLM 做后台任务的，每一次调用都稳定失败、回退到别的模型。
//
// 本测试钉三条：
//   ① 模型声明了 effort 档位 → stream 请求里必须带 reasoningEffort，且取声明里最低的一档
//   ② 声明取不到 / 没有 efforts → 不传（老行为，不能影响没声明档位的模型）
//   ③ 带的档位要真能过 GLM 的校验：拿报告者给的规则（只认 low/high/max、medium 拒）做一次模拟
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { tmpHome } from './_tmp.mjs';
import { LlmRouter, normalizeReasoningEfforts } from '../lib/llm.js';

const mkDb = () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
	return db;
};

/** 一个「只认 low/high/max」的假 GLM：收到 medium 就抛 400/1210。 */
const makeRouter = ({ efforts = ['low', 'high', 'max'], rejectMedium = true } = {}) => {
	const calls = [];
	const router = new LlmRouter({
		db: mkDb(),
		ctx: {
			get: (n) => (n === 'llm' ? {
				listProviders: () => [{ id: 'glm', name: 'GLM' }],
				listModels: async () => [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }],
				resolveModelInfo: async () => (efforts ? { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } } : {}),
				async *stream(o) {
					calls.push(o);
					if (rejectMedium && o.reasoningEffort === 'medium') {
						throw new Error('该模型始终思考，不支持关闭思考；请使用 low、high 或 max。 [1210]（HTTP 400）');
					}
					yield { type: 'text-delta', text: 'ok' };
					yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
					yield { type: 'finish', reason: { kind: 'stop' } };
				},
			} : undefined),
		},
		getConfig: () => ({ models: { dream: { provider: 'glm', model: 'glm-5.3-flash' } } }),
	});
	return { router, calls };
};

// ① 声明了档位 → 带 reasoningEffort，且是最低档
{
	const { router, calls } = makeRouter();
	const out = await router.call('写日记', { feature: 'dream' });
	assert.equal(out, 'ok', 'GLM 调用应该成功');
	assert.equal(calls.length, 1);
	assert.equal(calls[0].reasoningEffort, 'low', '必须显式带声明里最低的一档（GLM 默认 medium 会被 400/1210 拒）');
}

// ② 没声明档位 → 不传，老行为
{
	const { router, calls } = makeRouter({ efforts: null, rejectMedium: false });
	const out = await router.call('写日记', { feature: 'dream' });
	assert.equal(out, 'ok');
	assert.equal(calls.length, 1);
	assert.equal('reasoningEffort' in calls[0], false, '没声明档位的模型不能凭空带 effort（会改变老用户的行为）');
}

// ③ 声明为空数组 → 也当没声明
{
	const { router, calls } = makeRouter({ efforts: [], rejectMedium:false });
	const out = await router.call('写日记', { feature: 'dream' });
	assert.equal(out, 'ok');
	assert.equal('reasoningEffort' in calls[0], false, '空数组 = 没声明');
}

// ④ 带对 effort 后 GLM 不再稳败（报告者的症状是 extract 10 次 GLM 失败 8 次，每次都回退到别的模型）
{
	const { router, calls } = makeRouter({ rejectMedium: true });
	const out = await router.call('提取', { feature: 'extract' });
	assert.equal(out, 'ok', '带 low 后 GLM 不再稳败，不会每次都回退到 deepseek');
	assert.equal(calls.length, 1, '一次成功，不需要 fallback 再打一次');
}
console.log('✓ llm-reasoning-effort: 声明档位取最低 / 未声明不传 / 空数组当未声明 / GLM 不再稳败');

// ⑤ normalizeReasoningEfforts 兼容字符串、对象、label、去空去重
assert.deepEqual(
	normalizeReasoningEfforts(['low', { id: 'high', name: '高' }, { id: 'low', name: '重复' }, { id: 'max', label: '最大' }, { id: '' }, '', null]),
	[{ id: 'low', name: 'low' }, { id: 'high', name: '高' }, { id: 'max', name: '最大' }],
	'字符串或对象档位都应规整且去空去重'
);

// ⑥ 手动档位：显式模型 / 跟随 DSH 默认 / 失效回退 / 故障回退不串用 / 提供方缺失不串用 / resolveModelInfo 异常不传
{
	const mkFullRouter = ({ config, host = { provider: 'ds', model: 'ds-chat' }, providers = [{ id: 'glm', name: 'GLM' }, { id: 'ds', name: 'DS' }], modelInfo, failModels = [] }) => {
		const calls = [];
		const infoCalls = [];
		const router = new LlmRouter({
			db: mkDb(),
			ctx: {
				get: (n) => {
					if (n === 'agentDefaultModel') return host ? { currentSelection: () => host } : undefined;
					if (n !== 'llm') return undefined;
					return {
						listProviders: () => providers,
						listModels: async (p) => (p === 'glm' ? [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }] : [{ id: 'ds-chat', name: 'DS Chat' }]),
						resolveModelInfo: async (p, m) => {
							infoCalls.push(`${p}/${m}`);
							return modelInfo(p, m);
						},
						async *stream(o) {
							calls.push(o);
							if (failModels.includes(`${o.provider}/${o.model}`)) throw new Error('boom');
							yield { type: 'text-delta', text: 'ok' };
							yield { type: 'finish', reason: { kind: 'stop' } };
						},
					};
				},
			},
			getConfig: () => config,
		});
		return { router, calls, infoCalls };
	};

	// 显式模型 + 有效档位
	{
		const { router, calls } = mkFullRouter({
			config: { models: { dream: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' } } },
			modelInfo: () => ({ reasoning: { efforts: ['low', 'high', 'max'] } }),
		});
		assert.equal(await router.call('hi', { feature: 'dream' }), 'ok');
		assert.equal(calls[0].reasoningEffort, 'high');
	}
	// 跟随 DSH 默认 + 仅存档位（不锁模型）
	for (const host of [{ provider: 'glm', model: 'glm-5.3-flash' }, null]) {
		const { router, calls } = mkFullRouter({
			config: { models: { dream: { reasoningEffort: 'max' } } },
			host,
			modelInfo: () => ({ reasoning: { efforts: ['low', 'high', 'max'] } }),
		});
		assert.equal(await router.call('hi', { feature: 'dream' }), 'ok');
		assert.equal(calls[0].provider, 'glm');
		assert.equal(calls[0].reasoningEffort, 'max');
	}
	// 失效档位（模型声明列表已不包含）：回退首档，绝不下发失效档
	{
		const { router, calls } = mkFullRouter({
			config: { models: { dream: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'ultra' } } },
			modelInfo: () => ({ reasoning: { efforts: ['low', 'high'] } }),
		});
		assert.equal(await router.call('hi', { feature: 'dream' }), 'ok');
		assert.equal(calls[0].reasoningEffort, 'low');
	}
	// 失效档位 + 模型已不支持思考档位：省略
	{
		const { router, calls } = mkFullRouter({
			config: { models: { dream: { reasoningEffort: 'high' } } },
			modelInfo: () => ({}),
		});
		assert.equal(await router.call('hi', { feature: 'dream' }), 'ok');
		assert.equal('reasoningEffort' in calls[0], false);
	}
	// 故障回退：glm 失败回退到 ds-chat，绝不把 glm 的 max 串给 ds-chat（即便 ds-chat 也声明了 max）
	{
		const { router, calls } = mkFullRouter({
			config: { models: { dream: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'max' } } },
			host: { provider: 'ds', model: 'ds-chat' },
			failModels: ['glm/glm-5.3-flash'],
			modelInfo: (p) => (p === 'glm'
				? { reasoning: { efforts: ['low', 'max'] } }
				: { reasoning: { efforts: ['low', 'max'] } }),
		});
		assert.equal(await router.call('hi', { feature: 'dream' }), 'ok');
		assert.equal(calls.length, 2);
		assert.equal(calls[0].reasoningEffort, 'max');
		assert.equal(calls[1].provider, 'ds');
		assert.equal(calls[1].reasoningEffort, 'low', '故障回退模型应使用自身自动首档，不得串用原模型手动档');
	}
	// 提供方已消失：回落到 DSH 默认时不得串用旧显式模型的档位
	{
		const { router, calls } = mkFullRouter({
			config: { models: { dream: { provider: 'gone', model: 'old', reasoningEffort: 'max' } } },
			host: { provider: 'ds', model: 'ds-chat' },
			providers: [{ id: 'ds', name: 'DS' }],
			modelInfo: () => ({ reasoning: { efforts: ['low', 'max'] } }),
		});
		assert.equal(await router.call('hi', { feature: 'dream' }), 'ok');
		assert.equal(calls[0].provider, 'ds');
		assert.equal(calls[0].reasoningEffort, 'low');
	}
	// resolveModelInfo 抛错：不传未校验的手动档
	{
		const { router, calls } = mkFullRouter({
			config: { models: { dream: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'max' } } },
			modelInfo: () => { throw new Error('info fail'); },
		});
		assert.equal(await router.call('hi', { feature: 'dream' }), 'ok');
		assert.equal('reasoningEffort' in calls[0], false);
	}
}
console.log('✓ llm-reasoning-effort: 手动档位 / DSH默认 / 失效回退 / 故障回退隔离 / 异常省略');

// ⑦ 路由 + 真实 saveConfigFile(deepMerge) + 真实 client.models.js（vm）端到端
{
	process.env.DSH_HOME = tmpHome('reasoning-effort-route-');
	const { openDatabase } = await import('../lib/db.js');
	const { handleV07Route } = await import('../lib/routes-v07.js');
	const { saveConfigFile, loadConfigFile, deepMerge } = await import('../lib/index-context.js');

	const db = openDatabase();
	const readCfg = () => deepMerge({}, loadConfigFile());
	const infoQueries = [];
	const infoByKey = {
		'glm/glm-5.3-flash': { reasoning: { efforts: ['low', { id: 'high', name: '高' }, { id: 'max', name: '最大' }] } },
		'openai/gpt-4o': {},
		'p/vl': { reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'medium', name: '中' }] } },
	};
	let hostSelection = { provider: 'glm', model: 'glm-5.3-flash' };
	let rejectNextPost = false;
	let failNextGet = null;
	let deferNextPost = null;
	const throwInfoFor = new Set();
	const llmRouter = new LlmRouter({
		db,
		ctx: {
			get: (n) => {
				if (n === 'agentDefaultModel') return hostSelection ? { currentSelection: () => hostSelection } : undefined;
				if (n !== 'llm') return undefined;
				return {
					listProviders: () => [{ id: 'glm', name: 'GLM' }, { id: 'openai', name: 'OpenAI' }, { id: 'p', name: 'Vision' }],
					listModels: async (p) => (p === 'glm'
						? [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }]
						: p === 'openai'
							? [{ id: 'gpt-4o', name: 'GPT-4o' }]
							: [{ id: 'vl', name: 'VL' }]),
					resolveModelInfo: async (p, m) => {
						const k = `${p}/${m}`;
						infoQueries.push(k);
						if (throwInfoFor.has(k)) throw new Error('resolveModelInfo failed');
						return infoByKey[k] ?? null;
					},
					async *stream() {
						yield { type: 'text-delta', text: 'ok' };
						yield { type: 'finish', reason: { kind: 'stop' } };
					},
				};
			},
		},
		getConfig: readCfg,
	});
	const deps = { db, getConfig: readCfg, saveConfig: (patch) => saveConfigFile(patch), llmRouter };
	const routeCalls = [];
	async function api(method, path, body) {
		routeCalls.push({ method, path, body });
		if (method === 'GET' && path === '/models/state' && failNextGet) {
			const mode = failNextGet;
			failNextGet = null;
			if (mode === 'throw') throw new Error('network error');
			return { status: 500, ok: false, error: 'HTTP 500' };
		}
		if (method === 'POST' && path === '/models/config' && deferNextPost) {
			const wait = deferNextPost;
			deferNextPost = null;
			await wait;
		}
		if (method === 'POST' && path === '/models/config' && rejectNextPost) {
			rejectNextPost = false;
			return { status: 200, ok: false, error: '模拟保存失败' };
		}
		let sent = null;
		await handleV07Route({
			method, path, url: new URL(`http://localhost${path}`), req: {}, res: {},
			send: (status, obj) => { sent = { status, ...obj }; },
			readBody: async () => JSON.stringify(body ?? {}),
			sameOrigin: () => true,
			deps,
		});
		return sent;
	}

	// 去重查询 + vision 未设置禁用 + 保留已有 maxTokens / passImage
	saveConfigFile({
		models: {
			extract: { provider: 'openai', model: 'gpt-4o', maxTokens: 6000 },
			vision: null,
			diary: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'stale-old' },
		},
	});
	infoQueries.length = 0;
	const st = await api('GET', '/models/state');
	assert.deepEqual(
		infoQueries.sort(),
		['glm/glm-5.3-flash', 'openai/gpt-4o'],
		'resolveModelInfo 必须按实际模型去重查询（13 个功能只查 2 次）'
	);
	const featOf = (s, id) => (s.features ?? []).find((f) => f.id === id);
	assert.deepEqual(featOf(st, 'dream').reasoningEfforts, [{ id: 'low', name: 'low' }, { id: 'high', name: '高' }, { id: 'max', name: '最大' }]);
	assert.equal(featOf(st, 'extract').reasoningStatus, 'unsupported');
	assert.equal(featOf(st, 'vision').resolved, null);
	assert.equal(featOf(st, 'vision').reasoningStatus, 'disabled');

	// 非法新档位被拒；未改动的 stale-old 不阻塞保存其他功能
	const bad = await api('POST', '/models/config', { models: { dream: { reasoningEffort: 'bogus' }, diary: featOf(st, 'diary').selection } });
	assert.equal(bad.ok, false);
	const okDefault = await api('POST', '/models/config', { models: { dream: { reasoningEffort: 'high' }, extract: { reasoningEffort: 'high' }, diary: featOf(st, 'diary').selection } });
	assert.equal(okDefault.ok, true);
	assert.equal(readCfg().models.extract.provider, null, '切回默认并同时选档时按新模型校验');
	assert.equal(readCfg().models.extract.model, null, '切回默认时清除 model');
	assert.equal(readCfg().models.extract.maxTokens, null, '切回默认时清除 maxTokens');
	assert.deepEqual(readCfg().models.dream, { reasoningEffort: 'high' }, '跟随 DSH 默认时仅存档位、不锁模型');

	// 清除 reasoningEffort：显式模型写 null 并回落到首档；跟随 DSH 默认写 null
	const clearEffortExplicit = await api('POST', '/models/config', {
		models: {
			dream: null,
			diary: { provider: 'glm', model: 'glm-5.3-flash' },
		},
	});
	assert.equal(clearEffortExplicit.ok, true);
	assert.equal(readCfg().models.dream, null, '跟随 DSH 默认清除档位写 null');
	assert.equal(readCfg().models.diary.reasoningEffort, null, '显式模型切回自动写 reasoningEffort: null');
	assert.equal(
		await llmRouter.reasoningEffortFor(readCfg().models.diary, readCfg().models.diary.reasoningEffort),
		'low',
		'清除档位后回退到模型声明首档'
	);

	// 清除 maxTokens（保留 reasoningEffort）：deepMerge 置 null 且 /models/state 不回显 maxTokens
	saveConfigFile({ models: { diary: { provider: 'glm', model: 'glm-5.3-flash', maxTokens: 7000, reasoningEffort: 'high' } } });
	const clearMt = await api('POST', '/models/config', {
		models: { diary: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' } },
	});
	assert.equal(clearMt.ok, true);
	assert.equal(readCfg().models.diary.maxTokens, null, '显式模型清空 maxTokens 必须写 null');
	assert.equal(readCfg().models.diary.reasoningEffort, 'high', '清空 maxTokens 不得丢掉 reasoningEffort');
	const stAfterClearMt = await api('GET', '/models/state');
	assert.equal('maxTokens' in featOf(stAfterClearMt, 'diary').selection, false, '/models/state 应省略已清除的 maxTokens');

	// validateModelEfforts：切回默认时拒绝不支持的档位（含 hostDefault 有值与 hostDefault === null 回落到 from: 'first'）
	hostSelection = { provider: 'openai', model: 'gpt-4o' };
	const badDefaultHost = await api('POST', '/models/config', { models: { diary: { reasoningEffort: 'high' } } });
	assert.equal(badDefaultHost.ok, false, 'hostDefault 不支持该档位时应拒绝');
	hostSelection = null;
	const badDefaultFirst = await api('POST', '/models/config', { models: { diary: { reasoningEffort: 'bogus' } } });
	assert.equal(badDefaultFirst.ok, false, 'hostDefault 为 null 时应按 from: first 校验并拒绝非法档位');
	const okDefaultFirst = await api('POST', '/models/config', { models: { diary: { reasoningEffort: 'max' } } });
	assert.equal(okDefaultFirst.ok, true, 'hostDefault 为 null 且 first 模型支持 max 时允许保存');
	// reasoningEffortsFor 返回 null（不可用）时允许保存
	throwInfoFor.add('glm/glm-5.3-flash');
	const allowWhenUnavailable = await api('POST', '/models/config', { models: { dream: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'any-effort' } } });
	assert.equal(allowWhenUnavailable.ok, true, '档位声明不可用时不得阻塞保存');
	// /models/state：模型缺失 / resolveModelInfo 返回 null / 抛错均返回 unavailable；手改 vision 仍 disabled
	saveConfigFile({
		models: {
			dream: { provider: 'glm', model: 'glm-5.3-flash' },
			extract: { provider: 'gone', model: 'missing-model' },
			diary: { provider: 'p', model: 'vl' },
			vision: { reasoningEffort: 'high' },
		},
	});
	const origVlInfo = infoByKey['p/vl'];
	delete infoByKey['p/vl'];
	const stUnavail = await api('GET', '/models/state');
	infoByKey['p/vl'] = origVlInfo;
	throwInfoFor.delete('glm/glm-5.3-flash');
	assert.equal(featOf(stUnavail, 'dream').reasoningStatus, 'unavailable', 'resolveModelInfo 抛错应返回 unavailable');
	assert.equal(featOf(stUnavail, 'extract').reasoningStatus, 'unavailable', '配置的模型不存在应返回 unavailable');
	assert.equal(featOf(stUnavail, 'diary').reasoningStatus, 'unavailable', 'resolveModelInfo 返回 null 应返回 unavailable');
	assert.equal(featOf(stUnavail, 'vision').selection, null, '手改 vision 仅设档位时 selection 仍为 null');
	assert.equal(featOf(stUnavail, 'vision').resolved, null, '手改 vision 仅设档位时 resolved 仍为 null');
	assert.equal(featOf(stUnavail, 'vision').reasoningStatus, 'disabled', '手改 vision 仅设档位时 reasoningStatus 仍为 disabled');
	hostSelection = { provider: 'glm', model: 'glm-5.3-flash' };
	saveConfigFile({ models: { diary: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'stale-old' } } });

	// 切换模型清除旧档并保留额度 / 拒绝 vision 未设模型存档位
	await api('POST', '/models/config', {
		models: {
			vision: { reasoningEffort: 'low' },
			diary: { provider: 'openai', model: 'gpt-4o', maxTokens: 5000 },
		},
	});
	assert.equal(readCfg().models.vision, null, 'vision 未设模型仍禁用');
	assert.equal(readCfg().models.diary.reasoningEffort, null, '切换模型必须通过 deepMerge 清除旧档位');
	assert.equal(readCfg().models.diary.maxTokens, 5000);

	// 真实 client.models.js 交互：控件顺序 / 回显 / 跟随默认保存 / 失败回滚 / 切换清除 / 保留额度与原图
	saveConfigFile({
		models: {
			dream: null,
			extract: { provider: 'openai', model: 'gpt-4o', maxTokens: 6000 },
			diary: { provider: 'glm', model: 'glm-5.3-flash', maxTokens: 7000, reasoningEffort: 'high' },
			vision: { provider: 'p', model: 'vl', maxTokens: 900, passImage: true, reasoningEffort: 'medium' },
		},
	});
	const source = readFileSync(new URL('../lib/client.models.js', import.meta.url), 'utf8');
	const createReact = () => {
		let idx = 0; let dirty = false; const slots = []; let effects = [];
		const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
		return {
			createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
			Fragment: 'Fragment',
			useState(init) {
				const i = idx++;
				if (!slots[i] || slots[i].kind !== 'state') slots[i] = { kind: 'state', value: typeof init === 'function' ? init() : init };
				const slot = slots[i];
				return [slot.value, (v) => { slot.value = typeof v === 'function' ? v(slot.value) : v; dirty = true; }];
			},
			useCallback(fn, depsArr) {
				const i = idx++;
				const prev = slots[i];
				if (prev && prev.kind === 'memo' && sameDeps(prev.deps, depsArr)) return prev.value;
				slots[i] = { kind: 'memo', deps: depsArr, value: fn };
				return fn;
			},
			useEffect(fn, depsArr) {
				const i = idx++;
				const prev = slots[i];
				if (prev && prev.kind === 'effect' && sameDeps(prev.deps, depsArr)) return;
				slots[i] = { kind: 'effect', deps: depsArr };
				effects.push(fn);
			},
			begin() { idx = 0; dirty = false; effects = []; },
			takeEffects() { const e = effects; effects = []; return e; },
			get dirty() { return dirty; },
		};
	};
	const createUi = () => {
		const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
		const ui = { h };
		for (const name of ['Group', 'Row', 'Button', 'Tag', 'Muted', 'Input', 'Num', 'Area', 'Switch', 'Select', 'State', 'Secret', 'Seg', 'Empty', 'Dot']) {
			ui[name] = (props, ...children) => ({ type: name, props: props !== null && typeof props === 'object' ? props : { value: props }, children });
		}
		return ui;
	};
	let factory;
	vm.runInNewContext(source, { window: { __ModuleLoader__: { load: (m) => { factory = m.factory; } } }, console });
	let r = createReact();
	const ui = createUi();
	let ModelsPane = factory((name) => { assert.equal(name, 'react'); return r; }).ModelsPane;
	const notes = [];
	const props = { api, notify: (m) => notes.push(m), ui, section: 'models' };
	const expand = (node) => {
		if (node === null || typeof node !== 'object') return node;
		if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
		return { type: node.type, props: node.props, children: (node.children ?? []).map(expand) };
	};
	const settle = async () => {
		let tree;
		for (let i = 0; i < 20; i++) {
			r.begin();
			tree = expand(ModelsPane(props));
			for (const fn of r.takeEffects()) fn();
			await new Promise((res) => setImmediate(res));
			if (!r.dirty) return tree;
		}
		throw new Error('ModelsPane 渲染未稳定');
	};
	const reopen = async () => {
		r = createReact();
		ModelsPane = factory((name) => { assert.equal(name, 'react'); return r; }).ModelsPane;
		return settle();
	};
	const find = (node, pred) => {
		if (node === null || typeof node !== 'object') return null;
		if (pred(node)) return node;
		for (const c of node.children ?? []) { const h = find(c, pred); if (h) return h; }
		return null;
	};
	const findEffort = (tree, label) => find(tree, (n) => n.type === 'Select' && n.props?.['aria-label'] === `${label} 思考强度`);
	const findModel = (tree, label) => find(tree, (n) => n.type === 'Select' && n.props?.['aria-label'] === label);
	const findRow = (tree, title) => find(tree, (n) => n.type === 'Row' && n.props?.title === title);

	let tree = await settle();
	// 位置：模型 → 思考强度 → 额度
	const dreamRow = findRow(tree, '整理记忆 / 写印象');
	assert.equal(dreamRow.children[0].type, 'Select');
	assert.equal(dreamRow.children[1].props?.className, 'fs-model-effort-slot');
	assert.equal(dreamRow.children[2].props?.className, 'fs-model-mt-slot');
	assert.equal(findEffort(tree, '整理记忆 / 写印象').props.disabled, false);
	assert.equal(findEffort(tree, '聊完记一下').props.disabled, true, '无声明档位模型不可选');
	assert.equal(findEffort(tree, '聊完记一下').children[0].children[0], '不支持');
	assert.equal(findEffort(tree, '写日记').props.value, 'high', '回显已保存档位');

	// 跟随 DSH 默认时选档位：失败会回滚；成功则不锁模型、不显示额度输入框
	rejectNextPost = true;
	findEffort(tree, '整理记忆 / 写印象').props.onChange({ target: { value: 'max' } });
	tree = await settle();
	assert.equal(notes.at(-1), '模拟保存失败');
	assert.equal(findEffort(tree, '整理记忆 / 写印象').props.value, '', '失败必须回滚');

	findEffort(tree, '整理记忆 / 写印象').props.onChange({ target: { value: 'max' } });
	tree = await settle();
	assert.deepEqual(readCfg().models.dream, { reasoningEffort: 'max' });
	assert.equal(findEffort(tree, '整理记忆 / 写印象').props.value, 'max');
	assert.equal(findModel(tree, '整理记忆 / 写印象').props.value, '', '不锁定模型');
	assert.equal(findRow(tree, '整理记忆 / 写印象').props.meta, '现在用 glm-5.3-flash');
	assert.equal(findRow(tree, '整理记忆 / 写印象').children[2].children[0], null, '跟随默认时不显示额度输入');

	// 切换模型：清除旧档位，保留额度与原图开关
	findModel(tree, '写日记').props.onChange({ target: { value: 'openai\u0001gpt-4o' } });
	tree = await settle();
	assert.equal(readCfg().models.diary.reasoningEffort, null);
	assert.equal(readCfg().models.diary.maxTokens, 7000);
	assert.equal(findEffort(tree, '写日记').props.disabled, true);

	// 识图切换 passImage 保留 reasoningEffort
	const passSw = find(tree, (n) => n.type === 'Switch' && n.props?.label === '原图也交给会话模型');
	passSw.props.onChange(false);
	tree = await settle();
	assert.equal(readCfg().models.vision.passImage, false);
	assert.equal(readCfg().models.vision.reasoningEffort, 'medium');
	assert.equal(readCfg().models.vision.maxTokens, 900);

	// 刷新失败（fail-open { ok: false } 与 rejected Promise）：提示并从「查询档位…」切到「不可选」
	for (const mode of ['error', 'throw']) {
		failNextGet = mode;
		notes.length = 0;
		findModel(tree, '整理记忆 / 写印象').props.onChange({ target: { value: 'glm\u0001glm-5.3-flash' } });
		tree = await settle();
		assert.equal(notes.at(-1), '已保存，刷新模型信息失败，请重新打开模型页', `刷新失败 (${mode}) 应提示用户`);
		const eff = findEffort(tree, '整理记忆 / 写印象');
		assert.equal(eff.children[0].children[0], '不可选', `刷新失败 (${mode}) 不得卡在查询档位…`);
		assert.equal(eff.props.disabled, true, `刷新失败 (${mode}) 应禁用档位选择`);
		// 重新拉取一次干净状态，为下一轮重置
		findModel(tree, '整理记忆 / 写印象').props.onChange({ target: { value: '' } });
		tree = await settle();
	}

	// hostDefault 为 null 时切回默认：乐观渲染保留 f.resolved，不闪烁「没有可用的模型」
	hostSelection = null;
	saveConfigFile({ models: { diary: { provider: 'glm', model: 'glm-5.3-flash', maxTokens: 7000, reasoningEffort: 'high' } } });
	tree = await reopen();
	let releasePost;
	deferNextPost = new Promise((res) => { releasePost = res; });
	findModel(tree, '写日记').props.onChange({ target: { value: '' } });
	r.begin();
	const optimisticTree = expand(ModelsPane(props));
	r.takeEffects();
	assert.equal(findRow(optimisticTree, '写日记').props.meta, '现在用 glm-5.3-flash', 'hostDefault 为 null 切回默认时乐观保留原 resolved');
	releasePost();
	tree = await settle();

	// saveMaxTokens 修改与清空（""）都保留 reasoningEffort，并经真实 cleanModels + deepMerge 持久化
	const findMt = (t, label) => find(t, (n) => n.type === 'Num' && n.props?.['aria-label'] === `${label} 输出额度`);
	saveConfigFile({ models: { diary: { provider: 'glm', model: 'glm-5.3-flash', maxTokens: 7000, reasoningEffort: 'high' } } });
	tree = await reopen();
	findMt(tree, '写日记').props.onBlur({ target: { value: '8000' } });
	tree = await settle();
	assert.equal(readCfg().models.diary.maxTokens, 8000);
	assert.equal(readCfg().models.diary.reasoningEffort, 'high');
	findMt(tree, '写日记').props.onBlur({ target: { value: '' } });
	tree = await settle();
	assert.equal(readCfg().models.diary.maxTokens, null, '清空输出额度必须落盘为 null');
	assert.equal(readCfg().models.diary.reasoningEffort, 'high', '清空输出额度不得丢失 reasoningEffort');

	// unsupported 模型带有旧 reasoningEffort：通过 UI 清除会下发 null 并清理干净
	saveConfigFile({ models: { extract: { provider: 'openai', model: 'gpt-4o', maxTokens: 6000, reasoningEffort: 'stale-old' } } });
	tree = await reopen();
	const staleEff = findEffort(tree, '聊完记一下');
	assert.equal(staleEff.props.disabled, false, 'unsupported 模型有失效档位时应允许清除');
	assert.equal(staleEff.children[0].children[0], '不支持（清除）');
	staleEff.props.onChange({ target: { value: '' } });
	tree = await settle();
	assert.equal(readCfg().models.extract.reasoningEffort, null, 'UI 清除失效档位必须写入 reasoningEffort: null');
	assert.equal(findEffort(tree, '聊完记一下').props.disabled, true);
	assert.equal(findEffort(tree, '聊完记一下').children[0].children[0], '不支持');

	db.close();
}
console.log('✓ llm-reasoning-effort: /models/state 去重 / 校验 / deepMerge 清除 / 前端交互与回滚');
