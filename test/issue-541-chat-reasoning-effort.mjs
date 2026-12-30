// #541 Requirement 2：私聊/群聊默认模型支持思考强度档位（沿用 PR #542 的动态模型声明模式）
// 覆盖：
//   1. lib/behavior.js: cleanSel / chatModelsConfig / resolveChatModel（含跨模型不继承）
//   2. lib/routes-v09.js: /behavior/state 回显 reasoningEfforts/reasoningStatus、去重查询、校验、deepMerge 清除、互不覆盖
//   3. lib/gateway-behavior.js + lib/gateway-session.js: chatModelFor / desiredModelFor / applyChatModel / create / resume
//   4. lib/client.behavior.js: 仅默认行有下拉（跟随 DSH 默认 + 模型声明档位）、单聊覆盖仅选模型、切模型清档、失败回滚
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { tmpHome } from './_tmp.mjs';
import { chatModelsConfig, resolveChatModel } from '../lib/behavior.js';
import { LlmRouter } from '../lib/llm.js';

const ok = (msg) => console.log(`  ✓ ${msg}`);

// ───────────────────────── 1. behavior.js 纯函数 ─────────────────────────
{
	assert.deepEqual(
		chatModelsConfig({
			private: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: ' high ' },
			group: { provider: 'openai', model: 'gpt-4o', reasoningEffort: '   ' },
			overrides: [
				{ channelId: 'private:10001', provider: 'glm', model: 'glm-5.3-flash' },
				{ channelId: 'group:20002', reasoningEffort: 'high' },
				{ channelId: 'group:30003', provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'max' },
				{ channelId: 'bogus', provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'low' },
			],
		}),
		{
			private: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' },
			group: { provider: 'openai', model: 'gpt-4o' },
			overrides: [
				{ channelId: 'private:10001', provider: 'glm', model: 'glm-5.3-flash' },
				{ channelId: 'group:30003', provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'max' },
			],
		},
		'cleanSel 应保留非空思考强度、省略空白档位、拒绝仅含档位的单聊覆盖'
	);
	assert.deepEqual(
		chatModelsConfig({ private: { reasoningEffort: 'max' }, group: { provider: '', model: '' }, overrides: [] }),
		{ private: { reasoningEffort: 'max' }, group: null, overrides: [] },
		'私聊/群聊默认允许跟随 DSH 默认时仅存 reasoningEffort；空 provider/model 且无档位仍归一为 null'
	);
	const legacy = chatModelsConfig({ private: { provider: 'p', model: 'm' }, group: null, overrides: [] });
	assert.equal('reasoningEffort' in legacy.private, false, '老配置不得多出空 reasoningEffort 键');

	// resolveChatModel：继承与跨模型隔离
	const rawExplicit = {
		private: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' },
		group: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'low' },
		overrides: [
			{ channelId: 'private:same', provider: 'glm', model: 'glm-5.3-flash' },
			{ channelId: 'private:diff-model', provider: 'glm', model: 'glm-other' },
			{ channelId: 'private:diff-prov', provider: 'openai', model: 'glm-5.3-flash' },
			{ channelId: 'private:own', provider: 'openai', model: 'gpt-4o', reasoningEffort: 'medium' },
			{ channelId: 'group:gone', provider: 'gone', model: 'old' },
		],
	};
	assert.deepEqual(
		resolveChatModel(rawExplicit, 'private:plain'),
		{ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high', from: 'private' }
	);
	assert.deepEqual(
		resolveChatModel(rawExplicit, 'private:same'),
		{ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high', from: 'chat' },
		'单聊覆盖与默认同提供方同模型时继承默认思考强度'
	);
	const diffModel = resolveChatModel(rawExplicit, 'private:diff-model');
	assert.deepEqual(diffModel, { provider: 'glm', model: 'glm-other', from: 'chat' });
	assert.equal('reasoningEffort' in diffModel, false, '单聊覆盖切到不同模型时不得盲目继承默认档位');
	const diffProv = resolveChatModel(rawExplicit, 'private:diff-prov');
	assert.deepEqual(diffProv, { provider: 'openai', model: 'glm-5.3-flash', from: 'chat' });
	assert.equal('reasoningEffort' in diffProv, false, '单聊覆盖切到不同提供方时不得盲目继承默认档位');
	assert.deepEqual(
		resolveChatModel(rawExplicit, 'private:own'),
		{ provider: 'openai', model: 'gpt-4o', reasoningEffort: 'medium', from: 'chat' },
		'单聊覆盖显式配置档位时保留自身档位'
	);
	assert.deepEqual(
		resolveChatModel(rawExplicit, 'group:gone', { known: (p) => p !== 'gone' }),
		{ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'low', from: 'group' },
		'覆盖提供方不可用时回退群聊默认并携带其档位'
	);

	// 跟随 DSH 默认仅存档位
	const rawDefaultEffort = {
		private: { reasoningEffort: 'high' },
		overrides: [
			{ channelId: 'private:same', provider: 'glm', model: 'glm-5.3-flash' },
			{ channelId: 'private:other', provider: 'openai', model: 'gpt-4o' },
		],
	};
	assert.equal(resolveChatModel(rawDefaultEffort, 'private:plain'), null, '未传 hostDefault 时不产生 model: undefined');
	assert.deepEqual(
		resolveChatModel(rawDefaultEffort, 'private:plain', { hostDefault: { provider: 'glm', model: 'glm-5.3-flash' } }),
		{ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high', from: 'private' }
	);
	assert.deepEqual(
		resolveChatModel(rawDefaultEffort, 'private:same', { hostDefault: { provider: 'glm', model: 'glm-5.3-flash' } }),
		{ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high', from: 'chat' }
	);
	assert.deepEqual(
		resolveChatModel(rawDefaultEffort, 'private:other', { hostDefault: { provider: 'glm', model: 'glm-5.3-flash' } }),
		{ provider: 'openai', model: 'gpt-4o', from: 'chat' }
	);
	assert.equal(
		resolveChatModel(rawDefaultEffort, 'private:plain', { hostDefault: { provider: 'gone', model: 'm' }, known: (p) => p !== 'gone' }),
		null
	);
	ok('behavior.js: cleanSel / chatModelsConfig / resolveChatModel（含跨模型隔离与 DSH 默认解析）');
}

// ───────────────────────── 2. routes-v09.js + 真实 deepMerge + client.behavior.js ─────────────────────────
{
	process.env.DSH_HOME = tmpHome('issue-541-chat-reasoning-');
	const { openDatabase, insertChatSession } = await import('../lib/db.js');
	const { handleV09Route } = await import('../lib/routes-v09.js');
	const { saveConfigFile, loadConfigFile, deepMerge } = await import('../lib/index-context.js');

	const db = openDatabase();
	insertChatSession(db, { channel: 'qq', channelId: 'private:10001', sessionId: 's-priv-1', workspacePath: '/tmp', title: 'QQ·主人', nowMs: Date.now() });
	insertChatSession(db, { channel: 'qq', channelId: 'group:20002', sessionId: 's-grp-1', workspacePath: '/tmp', title: 'QQ群·测试', nowMs: Date.now() });

	const readCfg = () => deepMerge({}, loadConfigFile());
	const infoQueries = [];
	const infoByKey = {
		'glm/glm-5.3-flash': { reasoning: { efforts: ['low', { id: 'high', name: '高' }, { id: 'max', name: '最大' }] } },
		'openai/gpt-4o': {},
	};
	const throwInfoFor = new Set();
	let hostSelection = { provider: 'glm', model: 'glm-5.3-flash' };
	let rejectNextPost = false;

	const llmRouter = new LlmRouter({
		db,
		ctx: {
			get: (n) => {
				if (n === 'agentDefaultModel') return hostSelection ? { currentSelection: () => hostSelection } : undefined;
				if (n !== 'llm') return undefined;
				return {
					listProviders: () => [{ id: 'glm', name: 'GLM' }, { id: 'openai', name: 'OpenAI' }],
					listModels: async (p) => (p === 'glm'
						? [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }]
						: [{ id: 'gpt-4o', name: 'GPT-4o' }]),
					resolveModelInfo: async (p, m) => {
						const k = `${p}/${m}`;
						infoQueries.push(k);
						if (throwInfoFor.has(k)) throw new Error('info failed');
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
	const deps = { db, getConfig: readCfg, saveConfig: (patch) => saveConfigFile(patch), llmRouter, gateway: null, diary: null, debugRecall: async () => ({}) };
	const api = async (method, path, body) => {
		if (method === 'POST' && path === '/chat-models/config' && rejectNextPost) {
			rejectNextPost = false;
			return { status: 200, ok: false, error: '模拟保存失败' };
		}
		let sent = null;
		await handleV09Route({
			method, path, req: {},
			send: (status, obj) => { sent = { status, ...obj }; },
			readBody: async () => JSON.stringify(body ?? {}),
			sameOrigin: () => true,
			deps,
		});
		return sent;
	};

	// GET /behavior/state 回显 reasoning 且去重查询 resolveModelInfo
	saveConfigFile({
		chatModels: {
			private: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'stale-old' },
			group: { provider: 'glm', model: 'glm-5.3-flash' },
			overrides: [{ channelId: 'private:10001', provider: 'openai', model: 'gpt-4o' }],
		},
	});
	infoQueries.length = 0;
	const st = await api('GET', '/behavior/state');
	assert.deepEqual(infoQueries, ['glm/glm-5.3-flash'], 'private 和 group 共用同一模型时 resolveModelInfo 应去重查询');
	assert.deepEqual(st.chatModels.reasoning.private, {
		reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: '高' }, { id: 'max', name: '最大' }],
		reasoningStatus: 'ok',
	});
	assert.equal(st.chatModels.chats.find((c) => c.channelId === 'private:10001').resolved.reasoningEffort, undefined, '不同模型的覆盖不继承默认档位');

	// 非法档位拒绝；未改动的 private stale-old 不阻塞保存 group
	assert.equal((await api('POST', '/chat-models/config', { group: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'bogus' } })).ok, false);
	assert.equal((await api('POST', '/chat-models/config', { group: { provider: 'openai', model: 'gpt-4o', reasoningEffort: 'low' } })).ok, false);
	const okGroup = await api('POST', '/chat-models/config', { group: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' } });
	assert.equal(okGroup.ok, true);
	assert.equal(readCfg().chatModels.private.reasoningEffort, 'stale-old', '只改 group 不得覆盖或丢失 private');
	assert.equal(readCfg().chatModels.group.reasoningEffort, 'high');

	// 切换模型清除旧档位（经 deepMerge 写 null）；只清档位写 null；切回 DSH 默认仅存档位解锁 provider/model
	const swPriv = await api('POST', '/chat-models/config', { private: { provider: 'openai', model: 'gpt-4o' } });
	assert.equal(swPriv.ok, true);
	assert.equal(readCfg().chatModels.private.reasoningEffort, null, '切换模型必须通过 deepMerge 清掉旧档位');
	assert.equal('reasoningEffort' in swPriv.config.private, false);
	assert.equal(swPriv.reasoning.private.reasoningStatus, 'unsupported');
	assert.equal(readCfg().chatModels.group.reasoningEffort, 'high', '切换 private 不影响 group');

	const clearEffort = await api('POST', '/chat-models/config', { group: { provider: 'glm', model: 'glm-5.3-flash' } });
	assert.equal(clearEffort.ok, true);
	assert.equal(readCfg().chatModels.group.reasoningEffort, null);
	assert.equal('reasoningEffort' in clearEffort.config.group, false);

	const toDefaultWithEffort = await api('POST', '/chat-models/config', { group: { reasoningEffort: 'max' } });
	assert.equal(toDefaultWithEffort.ok, true);
	assert.equal(readCfg().chatModels.group.provider, null);
	assert.equal(readCfg().chatModels.group.model, null);
	assert.equal(readCfg().chatModels.group.reasoningEffort, 'max');
	assert.deepEqual(toDefaultWithEffort.config.group, { reasoningEffort: 'max' });
	assert.deepEqual(
		toDefaultWithEffort.chats.find((c) => c.channelId === 'group:20002').resolved,
		{ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'max', from: 'group' }
	);

	// hostDefault 为 null 时按 first 模型校验；unavailable 不阻塞保存并回显 unavailable
	hostSelection = null;
	assert.equal((await api('POST', '/chat-models/config', { private: { reasoningEffort: 'bogus' } })).ok, false);
	assert.equal((await api('POST', '/chat-models/config', { private: { reasoningEffort: 'low' } })).ok, true);
	throwInfoFor.add('glm/glm-5.3-flash');
	const allowUnavail = await api('POST', '/chat-models/config', { private: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'any' } });
	assert.equal(allowUnavail.ok, true);
	assert.equal(allowUnavail.reasoning.private.reasoningStatus, 'unavailable');
	throwInfoFor.delete('glm/glm-5.3-flash');
	hostSelection = { provider: 'glm', model: 'glm-5.3-flash' };

	// 模型提供方消失 → unavailable
	saveConfigFile({ chatModels: { private: { provider: 'gone', model: 'old' } } });
	assert.equal((await api('GET', '/behavior/state')).chatModels.reasoning.private.reasoningStatus, 'unavailable');

	// client.behavior.js 真实渲染与交互测试
	saveConfigFile({
		chatModels: {
			private: null,
			group: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' },
			overrides: [{ channelId: 'private:10001', provider: 'openai', model: 'gpt-4o' }],
		},
	});
	const source = readFileSync(new URL('../lib/client.behavior.js', import.meta.url), 'utf8');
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
			useRef(init) {
				const i = idx++;
				if (!slots[i] || slots[i].kind !== 'ref') slots[i] = { kind: 'ref', value: { current: init } };
				return slots[i].value;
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
		for (const name of ['Group', 'Row', 'Button', 'Tag', 'Muted', 'Input', 'Num', 'Area', 'Switch', 'Select', 'State', 'Empty', 'Dot']) {
			ui[name] = (props, ...children) => ({ type: name, props: props !== null && typeof props === 'object' ? props : { value: props }, children });
		}
		ui.startVisibleInterval = (fn, _ms, o) => { if (o?.runNow) fn(); return () => {}; };
		return ui;
	};
	let factory;
	vm.runInNewContext(source, { window: { __ModuleLoader__: { load: (m) => { factory = m.factory; } } }, console });
	const r = createReact();
	const ui = createUi();
	const BehaviorPane = factory((name) => { assert.equal(name, 'react'); return r; }).BehaviorPane;
	const notes = [];
	const props = { api, notify: (m) => notes.push(m), relTime: () => '刚刚', ui, section: 'models' };
	const expand = (node) => {
		if (node === null || typeof node !== 'object') return node;
		if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
		return { type: node.type, props: node.props, children: (node.children ?? []).map(expand) };
	};
	const settle = async () => {
		let tree;
		for (let i = 0; i < 20; i++) {
			r.begin();
			tree = expand(BehaviorPane(props));
			for (const fn of r.takeEffects()) fn();
			await new Promise((res) => setImmediate(res));
			if (!r.dirty) return tree;
		}
		throw new Error('BehaviorPane 渲染未稳定');
	};
	const find = (node, pred) => {
		if (node === null || typeof node !== 'object') return null;
		if (pred(node)) return node;
		for (const c of node.children ?? []) { const h = find(c, pred); if (h) return h; }
		return null;
	};
	const findAll = (node, pred, out = []) => {
		if (node === null || typeof node !== 'object') return out;
		if (pred(node)) out.push(node);
		for (const c of node.children ?? []) findAll(c, pred, out);
		return out;
	};

	let tree = await settle();
	const effortSelects = findAll(tree, (n) => n.type === 'Select' && /思考强度$/.test(n.props?.['aria-label'] ?? ''));
	assert.deepEqual(
		effortSelects.map((n) => n.props['aria-label']),
		['私聊默认 思考强度', '群聊默认 思考强度'],
		'思考强度下拉只能出现在私聊默认和群聊默认两行；单聊覆盖保持仅选模型'
	);
	const privEffort = effortSelects[0];
	assert.equal(privEffort.children[0].children[0], '跟随 DSH 默认');
	assert.deepEqual(privEffort.children.map((o) => o.props.value), ['', 'low', 'high', 'max']);
	assert.equal(effortSelects[1].props.value, 'high', '群聊默认应回显已保存思考强度');
	assert.equal(find(tree, (n) => n.type === 'Row' && n.props?.title === 'QQ·主人').children.length, 1, '单聊覆盖行只含模型下拉');

	// 失败回滚
	rejectNextPost = true;
	privEffort.props.onChange({ target: { value: 'max' } });
	tree = await settle();
	assert.equal(notes.at(-1), '模拟保存失败');
	assert.equal(find(tree, (n) => n.type === 'Select' && n.props?.['aria-label'] === '私聊默认 思考强度').props.value, '', '保存失败必须回滚');

	// 跟随 DSH 默认时选档位不锁模型、不显示 undefined（现在找不到）
	find(tree, (n) => n.type === 'Select' && n.props?.['aria-label'] === '私聊默认 思考强度').props.onChange({ target: { value: 'max' } });
	tree = await settle();
	assert.deepEqual(readCfg().chatModels.private, { reasoningEffort: 'max' });
	const privModel = find(tree, (n) => n.type === 'Select' && n.props?.['aria-label'] === '私聊默认');
	assert.equal(privModel.props.value, '');
	assert.equal(find(privModel, (n) => n.props?.key === '__x'), null, '仅存档位不得渲染 undefined（现在找不到）');

	// 切模型清空旧档位且不碰私聊默认
	find(tree, (n) => n.type === 'Select' && n.props?.['aria-label'] === '群聊默认').props.onChange({ target: { value: 'openai\u0001gpt-4o' } });
	tree = await settle();
	assert.equal(readCfg().chatModels.group.reasoningEffort, null);
	assert.deepEqual(readCfg().chatModels.private, { reasoningEffort: 'max' });
	const grpEffort = find(tree, (n) => n.type === 'Select' && n.props?.['aria-label'] === '群聊默认 思考强度');
	assert.equal(grpEffort.props.disabled, true);
	assert.equal(grpEffort.children[0].children[0], '不支持');

	// overrides / channelId+selection 提交思考强度校验：非法档位拒绝，合法档位接受，未改动旧项不阻塞
	const badOverrideBySel = await api('POST', '/chat-models/config', {
		channelId: 'private:10001',
		selection: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'bogus' },
	});
	assert.equal(badOverrideBySel.ok, false, 'channelId+selection 非法思考强度应被拒绝');
	const badOverrideUnsupported = await api('POST', '/chat-models/config', {
		overrides: [{ channelId: 'group:20002', provider: 'openai', model: 'gpt-4o', reasoningEffort: 'low' }],
	});
	assert.equal(badOverrideUnsupported.ok, false, 'overrides 中不支持思考强度的模型应被拒绝');
	const okOverrideBySel = await api('POST', '/chat-models/config', {
		channelId: 'private:10001',
		selection: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' },
	});
	assert.equal(okOverrideBySel.ok, true);
	assert.equal(readCfg().chatModels.overrides.find((o) => o.channelId === 'private:10001')?.reasoningEffort, 'high');
	const okOverridesArr = await api('POST', '/chat-models/config', {
		overrides: [
			{ channelId: 'private:10001', provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' },
			{ channelId: 'group:20002', provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'max' },
		],
	});
	assert.equal(okOverridesArr.ok, true);
	assert.equal(readCfg().chatModels.overrides.find((o) => o.channelId === 'group:20002')?.reasoningEffort, 'max');

	// 未改动的历史脏 override 不阻塞修改其他 override
	saveConfigFile({
		chatModels: {
			overrides: [{ channelId: 'private:10001', provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'stale-old' }],
		},
	});
	const keepStale = await api('POST', '/chat-models/config', {
		channelId: 'group:20002',
		selection: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'low' },
	});
	assert.equal(keepStale.ok, true, '未改动的历史脏 override 不应阻塞保存其他项');

	db.close();
	ok('routes-v09.js + deepMerge + client.behavior.js: 回显 / 去重 / 校验 / 清档 / 互不覆盖 / UI 回滚');
}

// ───────────────────────── 3. gateway-behavior.js + gateway-session.js ─────────────────────────
{
	const { ChatGateway } = await import('../lib/gateway.js');
	const { openDatabase } = await import('../lib/db.js');
	process.env.DSH_HOME = tmpHome('issue-541-gateway-');
	const db = openDatabase();
	const creates = [];
	const resumes = [];
	const selects = [];
	const live = new Map();
	let cfg = { qq: { enabled: true }, masterQqUin: '10001', chatModels: {} };
	let hostDefault = { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'low' };
	let infoByKey = {
		'glm/glm-5.3-flash': { reasoning: { efforts: ['low', 'high', 'max'] } },
		'openai/gpt-4o': {},
	};
	const agents = {
		get: (id) => live.get(id),
		async create(opts) {
			creates.push(opts);
			const a = {
				id: opts.sessionId,
				session: { id: opts.sessionId },
				options: opts.agentOptions,
				model: {
					cur: opts.agentOptions ?? null,
					current() { return this.cur; },
					select(s) { selects.push(s); this.cur = s; },
				},
			};
			live.set(a.id, a);
			return { agent: a };
		},
		async resume(opts) {
			resumes.push(opts);
			const a = {
				id: opts.resumeSessionId,
				session: { id: opts.resumeSessionId },
				options: opts.agentOptions,
				model: {
					cur: opts.agentOptions ?? null,
					current() { return this.cur; },
					select(s) { selects.push(s); this.cur = s; },
				},
			};
			live.set(a.id, a);
			return { agent: a };
		},
	};
	const ctx = {
		get: (n) => {
			if (n === 'agents') return agents;
			if (n === 'agentDefaultModel') return hostDefault ? { currentSelection: () => hostDefault } : undefined;
			if (n === 'llm') return {
				listProviders: () => [{ id: 'glm', name: 'GLM' }, { id: 'openai', name: 'OpenAI' }],
				resolveModelInfo: async (p, m) => infoByKey[`${p}/${m}`] ?? null,
			};
			return undefined;
		},
	};
	const gw = new ChatGateway({
		ctx, db, clock: { now: () => Date.now() }, getConfig: () => cfg, log: () => {},
		channel: { connected: true, selfId: '1000', send: async () => '1', groupName: async () => '测试群', getMessage: async () => null, isFriend: () => true },
		soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [] },
	});

	// 未设 effort：不带 reasoningEffort 键（避免污染 DSH 0.3 / 旧调用）
	cfg.chatModels = { private: { provider: 'glm', model: 'glm-5.3-flash' } };
	assert.deepEqual(gw.chatModelFor('private:10001'), { provider: 'glm', model: 'glm-5.3-flash' });
	assert.equal('reasoningEffort' in gw.chatModelFor('private:10001'), false);
	const a1 = await gw.ensureSession({ channelId: 'private:10001', chatType: 'private', targetId: '10001', title: '主人' });
	assert.deepEqual(creates[0].agentOptions, { provider: 'glm', model: 'glm-5.3-flash' });
	assert.equal('reasoningEffort' in creates[0].agentOptions, false);

	// 仅改 reasoningEffort：desiredModelFor / applyChatModel 识别变化并调用 m.select
	cfg.chatModels = { private: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' } };
	assert.deepEqual(gw.desiredModelFor(a1, 'private:10001'), {
		selection: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' },
		isOverride: true,
	});
	gw.applyChatModel(a1, 'private:10001');
	assert.deepEqual(selects, [{ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' }]);
	gw.applyChatModel(a1, 'private:10001');
	assert.equal(selects.length, 1, '同模型同档位不重复调用 select');

	// 清除 effort：m.select 省略 reasoningEffort 键
	cfg.chatModels = { private: { provider: 'glm', model: 'glm-5.3-flash' } };
	gw.applyChatModel(a1, 'private:10001');
	assert.deepEqual(selects[1], { provider: 'glm', model: 'glm-5.3-flash' });
	assert.equal('reasoningEffort' in selects[1], false);

	// 跟随 DSH 默认仅存档位：恢复会话时覆盖 DSH 默认的 low 为 max
	cfg.chatModels = { private: { reasoningEffort: 'max' } };
	live.clear();
	await gw.ensureSession({ channelId: 'private:10001', chatType: 'private', targetId: '10001', title: '主人' });
	assert.deepEqual(resumes[0].agentOptions, { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'max' });

	// 手改失效档位：resume/create 时剥除并缓存到 _invalidEfforts，避免 applyChatModel 再下发脏档位
	cfg.chatModels = { private: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'stale' } };
	live.clear();
	const a2 = await gw.ensureSession({ channelId: 'private:10001', chatType: 'private', targetId: '10001', title: '主人' });
	assert.deepEqual(resumes[1].agentOptions, { provider: 'glm', model: 'glm-5.3-flash' });
	assert.equal('reasoningEffort' in resumes[1].agentOptions, false);
	assert.equal('reasoningEffort' in gw.chatModelFor('private:10001'), false);
	selects.length = 0;
	gw.applyChatModel(a2, 'private:10001');
	assert.equal(selects.length, 0, '失效档位剥除后 applyChatModel 不应重新下发');

	// 若模型声明随后包含该档位，下一次 validatedChatModel 自动恢复
	infoByKey['glm/glm-5.3-flash'] = { reasoning: { efforts: ['low', 'high', 'max', 'stale'] } };
	live.clear();
	await gw.ensureSession({ channelId: 'private:10001', chatType: 'private', targetId: '10001', title: '主人' });
	assert.deepEqual(resumes[2].agentOptions, { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'stale' });

	// resolveModelInfo 瞬时返回 null 或抛错时不得污染 _invalidEfforts 或降级健康会话
	infoByKey['glm/glm-5.3-flash'] = null;
	cfg.chatModels = { private: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' } };
	live.clear();
	await gw.ensureSession({ channelId: 'private:10001', chatType: 'private', targetId: '10001', title: '主人' });
	assert.deepEqual(resumes[3].agentOptions, { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' });
	assert.deepEqual(gw.chatModelFor('private:10001'), { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' });

	// 已被证明失效的档位在后续 resolveModelInfo 瞬时返回 null 或抛错时，仍继续剥除
	infoByKey['glm/glm-5.3-flash'] = { reasoning: { efforts: ['low', 'high'] } };
	const strippedOnce = await gw.validatedChatModel({ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'dead-effort' });
	assert.deepEqual(strippedOnce, { provider: 'glm', model: 'glm-5.3-flash' });
	infoByKey['glm/glm-5.3-flash'] = null;
	assert.deepEqual(
		await gw.validatedChatModel({ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'dead-effort' }),
		{ provider: 'glm', model: 'glm-5.3-flash' },
		'已失效档位遇 resolveModelInfo 返回 null 仍保持剥除'
	);
	ctx.get = (n) => {
		if (n === 'agents') return agents;
		if (n === 'agentDefaultModel') return hostDefault ? { currentSelection: () => hostDefault } : undefined;
		if (n === 'llm') return {
			listProviders: () => [{ id: 'glm', name: 'GLM' }, { id: 'openai', name: 'OpenAI' }],
			resolveModelInfo: async () => { throw new Error('transient'); },
		};
		return undefined;
	};
	assert.deepEqual(
		await gw.validatedChatModel({ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'dead-effort' }),
		{ provider: 'glm', model: 'glm-5.3-flash' },
		'已失效档位遇 resolveModelInfo 抛错仍保持剥除'
	);
	assert.deepEqual(
		await gw.validatedChatModel({ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'healthy-unknown' }),
		{ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'healthy-unknown' },
		'未知/健康档位遇 resolveModelInfo 抛错时不得被剥除'
	);

	// applyChatModel：未显式应用档位时不与宿主默认 reasoningEffort 对抗；清除显式档位只 select 一次且不循环
	const a3 = {
		id: 'sess-default-effort',
		model: {
			cur: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'low' },
			current() { return this.cur; },
			select(s) {
				selects.push(s);
				// 模拟宿主收到省略 reasoningEffort 的 select 后仍回显默认 'low'
				this.cur = s.reasoningEffort ? s : { ...s, reasoningEffort: 'low' };
			},
		},
	};
	selects.length = 0;
	cfg.chatModels = { private: { provider: 'glm', model: 'glm-5.3-flash' } };
	gw.applyChatModel(a3, 'private:10001');
	gw.applyChatModel(a3, 'private:10001');
	assert.equal(selects.length, 0, '未显式设置档位时不得反复覆盖宿主默认 reasoningEffort');

	cfg.chatModels = { private: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' } };
	gw.applyChatModel(a3, 'private:10001');
	assert.deepEqual(selects, [{ provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' }]);
	assert.equal(gw._appliedEffort.has(a3.id), true);

	cfg.chatModels = { private: { provider: 'glm', model: 'glm-5.3-flash' } };
	gw.applyChatModel(a3, 'private:10001');
	assert.deepEqual(selects[1], { provider: 'glm', model: 'glm-5.3-flash' });
	assert.equal('reasoningEffort' in selects[1], false);
	assert.equal(gw._appliedEffort.has(a3.id), false);

	gw.applyChatModel(a3, 'private:10001');
	assert.equal(selects.length, 2, '清除显式档位后即使宿主继续回显默认 low 也不得循环调用 select');

	// 会话创建时已带显式档位（首次 applyChatModel 命中早退）→ 后续清空档位仍应触发一次 select
	const a4 = {
		id: 'sess-created-with-effort',
		model: {
			cur: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' },
			current() { return this.cur; },
			select(s) {
				selects.push(s);
				this.cur = s.reasoningEffort ? s : { ...s, reasoningEffort: 'low' };
			},
		},
	};
	selects.length = 0;
	cfg.chatModels = { private: { provider: 'glm', model: 'glm-5.3-flash', reasoningEffort: 'high' } };
	gw.applyChatModel(a4, 'private:10001');
	assert.equal(selects.length, 0);
	cfg.chatModels = { private: { provider: 'glm', model: 'glm-5.3-flash' } };
	gw.applyChatModel(a4, 'private:10001');
	assert.deepEqual(selects, [{ provider: 'glm', model: 'glm-5.3-flash' }], '初始带显式档位的会话清空档位后应切回默认一次');

	db.close();
	ok('gateway-behavior.js + gateway-session.js: 省略空键 / 档位切换检测 / create & resume / 失效档位剥除与恢复');
}

console.log('✓ issue-541-chat-reasoning-effort 全部通过');
