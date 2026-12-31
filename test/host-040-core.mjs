// DSH 0.4.0-rc.1 会话核心回归测试：
//   1. 预设与工具作用域（dsh-tool-registry-native allow 白名单 + 0.3 兼容 + 运行时隔离）
//   2. agents.create / agents.resume 契约、模型选项与会话隔离
//   3. systemPrompt 契约（complete: true 遮蔽、suppressRuntimeContext + required: true、受限装配过滤）
//   4. LlmRouter 契约（listProviders / listModels / resolveModelInfo / reasoningEffort / stream / admitPromptContent）
//
// 契约依据：D:/App/deepseek harness/resources/app.asar (0.4.0-rc.1)
//   - dsh-web-app/presets/chat.patch.yml
//   - dsh-tool-registry-native/src/index.ts
//   - dsh-agent/src/index.ts, dsh-agent/src/model-selection.ts
//   - dsh-agent-loop/src/index.ts, dsh-agent-loop/src/agent.ts
//   - dsh-system-prompt/src/index.ts, dsh-persona/src/index.ts
//   - dsh-llm/src/index.ts, dsh-llm/src/types.ts
//   - dsh-attachment/src/index.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-host-040-core-');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway, MEMORY_TOOLS } = await import('../lib/gateway.js');
const { LlmRouter } = await import('../lib/llm.js');
const { AgentVisibleTools } = await import('../lib/agent-tools.js');
const { registerAgentSections } = await import('../lib/routes.js');
const { protectAgentPersona, PERSONA_PREFIX_SECTION } = await import('../lib/persona-shadow.js');
const {
	restrictedNativeAllowLists,
	isRestrictedNativePresetDocument,
	isRestrictedNativeToolScope,
	installHost040Compat
} = await import('../lib/gateway/host-compat.js');

const SCOPE_SYMBOL = Symbol('dsh.scope');
const ok = (s) => console.log(`  ✓ ${s}`);
const db = openDatabase();
const realDoc = (name) => readFileSync(new URL(`./fixtures/preset-${name}.yml`, import.meta.url), 'utf8');

{
	const proto = { notePtcScope() {} };
	installHost040Compat(proto);
	assert.equal(typeof proto.chatPresetId, 'function', '0.4.0 兼容安装器会接入新版 chat 预设选择');
}

const CHAT_040_YAML = `- id: persona
  name: '@deepseek-ai/dsh-persona'
  config:
    prefix: 该助手为DeepSeek，由深度求索公司创造。
    complete: true
    includeRuntimeContext: false
- id: optional-working-directory-context
  name: '@deepseek-ai/dsh-working-directory-context'
  config:
    required: false
- id: latest-reminder
  name: '@deepseek-ai/dsh-latest-reminder'
- id: tool-registry-native
  name: '@deepseek-ai/dsh-tool-registry-native'
  config:
    allow: [web_search, web_fetch]
- id: tool-web
  name: '@deepseek-ai/dsh-tool-web'
  config:
    fetch: true
    searchTimeoutMs: 60000
`;

// ───────────────────────── 1. dsh-tool-registry-native 判定与预设选择 ─────────────────────────

{
	assert.deepEqual(restrictedNativeAllowLists({ agentPreset: 'chat', content: CHAT_040_YAML }), [['web_search', 'web_fetch']]);
	assert.equal(isRestrictedNativePresetDocument({ agentPreset: 'chat', content: CHAT_040_YAML }), true);
	assert.equal(isRestrictedNativePresetDocument(CHAT_040_YAML), true, '旧字符串文档形状同样认得出');
	assert.equal(isRestrictedNativePresetDocument({ content: realDoc('chat') }), false, '0.3 chat 无 tool-registry-native');
	assert.equal(isRestrictedNativePresetDocument({ content: realDoc('standard') }), false);
	assert.equal(isRestrictedNativePresetDocument({ content: realDoc('ptc') }), false);
	assert.equal(isRestrictedNativePresetDocument({ content: realDoc('minimal') }), false);

	// 块式列表
	const blockYaml = `- id: tool-registry-native
  name: '@deepseek-ai/dsh-tool-registry-native'
  config:
    allow:
      # 只放联网
      - web_search
      - web_fetch
- id: tool-web
  name: '@deepseek-ai/dsh-tool-web'
`;
	assert.deepEqual(restrictedNativeAllowLists(blockYaml), [['web_search', 'web_fetch']]);
	assert.equal(isRestrictedNativePresetDocument(blockYaml), true);

	// 流式 config 对象
	const flowCfgYaml = `- id: root
  name: '@deepseek-ai/dsh-tool-registry-native'
  config: { allow: [remember, recall] }
`;
	assert.equal(isRestrictedNativePresetDocument(flowCfgYaml), true, '少了 forget / chat_search 仍判定受限');

	const personaMentionYaml = `- id: persona
  name: '@deepseek-ai/dsh-persona'
  config:
    prefix: |-
      dsh-tool-registry-native
      allow: [web_search]
`;
	assert.equal(isRestrictedNativePresetDocument(personaMentionYaml), false, '人格正文提及工具名不构成工具根配置');

	const disabledParentYaml = `- id: group
  name: cordis:group
  group: true
  disabled: true
  config:
    - id: root
      name: '@deepseek-ai/dsh-tool-registry-native'
      config:
        allow: []
`;
	assert.equal(isRestrictedNativePresetDocument(disabledParentYaml), false, '禁用父分组中的工具根不生效');
	assert.equal(isRestrictedNativePresetDocument(disabledParentYaml.replace('- id: group', '- disabled: true\n  id: group').replace('  disabled: true\n', '')), false, '父分组的 disabled 可位于首字段');
	const disabledFlowParentYaml = `- { id: group, name: cordis:group, group: true, disabled: true }
  config:
    - id: root
      name: '@deepseek-ai/dsh-tool-registry-native'
      config: { allow: [] }
`;
	assert.equal(isRestrictedNativePresetDocument(disabledFlowParentYaml), false, '流式禁用父分组中的工具根不影响选择');

	const flowEntryYaml = `- { id: root, name: '@deepseek-ai/dsh-tool-registry-native', config: { allow: [] } }
`;
	assert.equal(isRestrictedNativePresetDocument(flowEntryYaml), false, '不根据未解析的流式完整条目切换用户预设');
	assert.equal(isRestrictedNativePresetDocument(flowEntryYaml.replace(' }', ' } # note')), false, '带尾注释的流式条目同样不参与判定');

	const promptExampleYaml = `- id: persona
  name: other
  config:
    prefix: |-
      name: '@deepseek-ai/dsh-tool-registry-native'
      config: { allow: [] }
`;
	assert.equal(isRestrictedNativePresetDocument(promptExampleYaml), false, '提示词中的 YAML 示例不作为插件条目');
	const promptListExampleYaml = `- id: persona
  name: other
  config:
    prefix: |-
      - name: '@deepseek-ai/dsh-tool-registry-native'
        config: { allow: [] }
`;
	assert.equal(isRestrictedNativePresetDocument(promptListExampleYaml), false, '提示词中的 YAML 列表示例不作为插件条目');
	const promptIdFirstExampleYaml = `- id: persona
  name: other
  config:
    prefix: |-
      - id: root
        name: '@deepseek-ai/dsh-tool-registry-native'
        config: { allow: [] }
`;
	assert.equal(isRestrictedNativePresetDocument(promptIdFirstExampleYaml), false, '提示词块标量中的 id-first YAML 不是插件条目');
	const explicitIndentPromptYaml = `- id: persona
  name: other
  config:
    prefix: |2-
      - id: root
        name: '@deepseek-ai/dsh-tool-registry-native'
        config: { allow: [web_search, web_fetch] }
`;
	assert.equal(isRestrictedNativePresetDocument(explicitIndentPromptYaml), false, '显式缩进指示符的块标量示例不是插件条目');

	const deeperAllowYaml = `- id: root
  name: '@deepseek-ai/dsh-tool-registry-native'
  # config may contain comments before its options
  config:
      allow: []
`;
	assert.equal(isRestrictedNativePresetDocument(deeperAllowYaml), true, '允许额外缩进和配置注释');

	const allMemoryToolsYaml = `- id: root
  name: '@deepseek-ai/dsh-tool-registry-native'
  config:
    allow:
    - remember
    - recall
    - forget
    - chat_search
    - memory_dossier
`;
	assert.equal(isRestrictedNativePresetDocument(allMemoryToolsYaml), false, '完整放行记忆工具的块列表不受限');

	// 空 allow: [] 会屏蔽所有工具
	const emptyAllowYaml = `- id: root
  name: '@deepseek-ai/dsh-tool-registry-native'
  config:
    allow: []
`;
	assert.deepEqual(restrictedNativeAllowLists(emptyAllowYaml), [[]]);
	assert.equal(isRestrictedNativePresetDocument(emptyAllowYaml), true);

	// 放齐四个记忆工具 / 无 allow / disabled: true / allow: undefined
	const fullMemYaml = `- id: root
  name: '@deepseek-ai/dsh-tool-registry-native'
  config:
    allow: [remember, recall, forget, chat_search, memory_dossier, web_search]
`;
	assert.equal(isRestrictedNativePresetDocument(fullMemYaml), false);
	assert.equal(isRestrictedNativePresetDocument(`- id: root\n  name: '@deepseek-ai/dsh-tool-registry-native'\n`), false);
	assert.equal(isRestrictedNativePresetDocument(`- id: root\n  name: '@deepseek-ai/dsh-tool-registry-native'\n  disabled: true\n  config:\n    allow: [web_search]\n`), false);
	assert.equal(isRestrictedNativePresetDocument(`- id: root\n  name: '@deepseek-ai/dsh-tool-registry-native'\n  config:\n    allow: undefined\n`), false);

	// 双条目：第一条放行，第二条受限
	const twoRowsYaml = `- id: r1
  name: '@deepseek-ai/dsh-tool-registry-native'
  disabled: true
  config:
    allow: [remember, recall, forget, chat_search]
- id: r2
  name: '@deepseek-ai/dsh-tool-registry-native'
  config:
    allow: [web_search]
`;
	assert.equal(isRestrictedNativePresetDocument(twoRowsYaml), true);
	ok('dsh-tool-registry-native 文档判定覆盖流式/块式/空列表/禁用/双条目/0.3 兼容');
}

function makePresetService({ defaultId = 'standard', rows, docs, onMount } = {}) {
	return {
		async resolve(id) {
			const wanted = id ?? defaultId;
			if (!rows.some((r) => r.id === wanted)) throw new Error(`Unknown preset: ${wanted}`);
			return { id: wanted };
		},
		async list() { return rows; },
		async readDocument(id) {
			if (!(id in docs)) throw new Error(`Unknown preset: ${id}`);
			return { agentPreset: id, content: docs[id] };
		},
		async mount(_ctx, id) {
			onMount?.(id);
			return { id: id ?? defaultId };
		}
	};
}

function makeGateway({ presets, agents, defaultModel, agentTools = null, visibleToolNames = null, tools = null, cfg = {} }) {
	const logs = [];
	const gw = new ChatGateway({
		ctx: {
			get: (n) => {
				if (n === 'agentPresets') return presets;
				if (n === 'agents') return agents;
				if (n === 'agentDefaultModel') return defaultModel;
				return undefined;
			},
			tools: tools ?? undefined
		},
		db,
		clock: { now: () => Date.now() },
		getConfig: () => ({ qq: { enabled: true }, masterQqUin: '10001', ...cfg }),
		log: (level, msg) => logs.push(`${level}:${msg}`),
		channel: { connected: true, selfId: '1000', send: async () => '1', groupName: async () => '测试群', getMessage: async () => null, isFriend: () => true },
		soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [] },
		agentTools,
		visibleToolNames
	});
	gw.logs = logs;
	return gw;
}

// 1b. ptc + 0.4.0-rc.1 chat（无 standard）不得退回受限 chat；ptc + 0.4.0-rc.1 chat + standard 选 standard
{
	const ptcAndChat = makePresetService({
		defaultId: 'ptc',
		rows: [{ id: 'ptc', order: 1 }, { id: 'chat', order: 2 }],
		docs: { ptc: realDoc('ptc'), chat: CHAT_040_YAML }
	});
	const gw1 = makeGateway({ presets: ptcAndChat });
	assert.equal(await gw1.chatPresetId(), 'ptc', '没有未限制的非 PTC 预设时不退回受限 chat');
	assert.ok(gw1.logs.some((l) => l.startsWith('warn:') && l.includes('PTC')));

	const onlyChat040 = makePresetService({
		defaultId: 'chat',
		rows: [{ id: 'chat', order: 1 }],
		docs: { chat: CHAT_040_YAML }
	});
	const gw2 = makeGateway({ presets: onlyChat040 });
	assert.equal(await gw2.chatPresetId(), 'chat');
	assert.ok(gw2.logs.some((l) => l.startsWith('warn:') && l.includes('dsh-tool-registry-native')));

	const allThree = makePresetService({
		defaultId: 'chat',
		rows: [{ id: 'chat', order: 1 }, { id: 'ptc', order: 2 }, { id: 'standard', order: 3 }],
		docs: { chat: CHAT_040_YAML, ptc: realDoc('ptc'), standard: realDoc('standard') }
	});
	const gw3 = makeGateway({ presets: allThree });
	assert.equal(await gw3.chatPresetId(), 'standard');
	assert.ok(gw3.logs.some((l) => l.startsWith('info:') && l.includes('dsh-tool-registry-native') && l.includes('standard')));

	const userEditedChat = makePresetService({
		defaultId: 'chat',
		rows: [{ id: 'chat', order: 1 }, { id: 'standard', order: 2 }],
		docs: { chat: `- id: tool-registry-native
  name: '@deepseek-ai/dsh-tool-registry-native'
  config: { allow: [] }
`, standard: realDoc('standard') }
	});
	assert.equal(await makeGateway({ presets: userEditedChat }).chatPresetId(), 'chat', '用户编辑的 chat 工具限制不自动替换');

	const customRestricted = makePresetService({
		defaultId: 'custom-safe-tools',
		rows: [{ id: 'custom-safe-tools', order: 1 }, { id: 'standard', order: 2 }],
		docs: { 'custom-safe-tools': `- id: root
  name: '@deepseek-ai/dsh-tool-registry-native'
  config: { allow: [remember, recall] }
`, standard: realDoc('standard') }
	});
	assert.equal(await makeGateway({ presets: customRestricted }).chatPresetId(), 'custom-safe-tools', '自定义工具白名单预设保留用户选择');

	// 仿真 0.4.0-rc.1 dsh-tool-registry-native 运行时被强行挂载
	const agentTools = new AgentVisibleTools();
	for (const name of MEMORY_TOOLS) agentTools.register({ name });
	const chatAgent = { id: 'agent-chat-040' };
	const desktopAgent = { id: 'agent-desktop' };
	agentTools.set(chatAgent, [...MEMORY_TOOLS]);
	agentTools.set(desktopAgent, []);
	const filteredTools = {
		getAll(scope) {
			const base = [...agentTools.getAll(scope), { name: 'web_search' }, { name: 'web_fetch' }];
			if (scope === chatAgent) return base.filter((t) => t.name === 'web_search' || t.name === 'web_fetch');
			return base;
		}
	};
	assert.equal(isRestrictedNativeToolScope(filteredTools, chatAgent, { agentTools }), true);
	assert.equal(isRestrictedNativeToolScope(filteredTools, desktopAgent, { agentTools }), false, '桌面会话本就不放行记忆工具，不得误报');

	const gw4 = makeGateway({ presets: onlyChat040, agentTools, visibleToolNames: () => [...MEMORY_TOOLS] });
	gw4.notePtcScope({ tools: filteredTools, [SCOPE_SYMBOL]: chatAgent });
	assert.ok(gw4.logs.some((l) => l.startsWith('error:') && l.includes('dsh-tool-registry-native')));

	const gw5 = makeGateway({ presets: onlyChat040, agentTools, visibleToolNames: () => [] });
	gw5.notePtcScope({ tools: filteredTools, [SCOPE_SYMBOL]: desktopAgent });
	assert.equal(gw5.logs.some((l) => l.includes('dsh-tool-registry-native')), false);
	ok('预设回退链与运行时受限原生工具根检测（无桌面会话误报）');
}

// ───────────────────────── 2. agents.create / agents.resume 与作用域隔离 ─────────────────────────

{
	const creates = [];
	const resumes = [];
	const renames = [];
	const mounted = [];
	const agentTools = new AgentVisibleTools();
	for (const name of MEMORY_TOOLS) agentTools.register({ name });
	const liveAgents = new Map();

	const mkScopeCtx = (agent, restrictCalls) => ({
		[SCOPE_SYMBOL]: agent,
		effect: (fn) => fn(),
		on: () => () => {},
		tools: {
			get: (n, s) => (n === 'web_search' ? { name: n } : agentTools.get(n, s)),
			getAll: (s) => [...agentTools.getAll(s), { name: 'web_search' }, { name: 'shell_exec' }],
			restrict: (f) => { restrictCalls.push(f); }
		}
	});

	const presets = makePresetService({
		defaultId: 'chat',
		rows: [{ id: 'chat', order: 1 }, { id: 'standard', order: 2 }],
		docs: { chat: CHAT_040_YAML, standard: realDoc('standard') },
		onMount: (id) => mounted.push(id)
	});

	const agents = {
		get: (id) => liveAgents.get(id),
		async create(opts) {
			creates.push(opts);
			const restrictCalls = [];
			const session = { id: opts.sessionId, requestHeader: () => undefined };
			const agent = {
				id: opts.sessionId,
				options: opts.agentOptions,
				session,
				model: { current: () => opts.agentOptions, select: () => {} },
				restrictCalls,
				followup: async () => {}
			};
			await opts.setup?.(mkScopeCtx(agent, restrictCalls), agent);
			liveAgents.set(agent.id, agent);
			return { agent, dispose: async () => { liveAgents.delete(agent.id); } };
		},
		async resume(opts) {
			resumes.push(opts);
			const restrictCalls = [];
			const session = { id: opts.resumeSessionId, requestHeader: () => undefined };
			const agent = {
				id: opts.resumeSessionId,
				options: opts.agentOptions,
				session,
				model: { current: () => opts.agentOptions, select: () => {} },
				restrictCalls,
				followup: async () => {}
			};
			await opts.setup?.(mkScopeCtx(agent, restrictCalls), agent);
			liveAgents.set(agent.id, agent);
			return { agent, dispose: async () => { liveAgents.delete(agent.id); } };
		}
	};

	const ctx = {
		get: (n) => {
			if (n === 'agents') return agents;
			if (n === 'agentPresets') return presets;
			if (n === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }) };
			if (n === 'sessionTitle') return { rename: (sess, title) => { renames.push({ sess, title }); } };
			return undefined;
		},
		tools: {
			get: (n, s) => agentTools.get(n, s),
			getAll: (s) => [...agentTools.getAll(s), { name: 'shell_exec' }]
		}
	};

	const gw = new ChatGateway({
		ctx,
		db,
		clock: { now: () => Date.now() },
		getConfig: () => ({ qq: { enabled: true }, masterQqUin: '10001' }),
		log: () => {},
		channel: { connected: true, selfId: '1000', send: async () => '1', groupName: async () => '群A', getMessage: async () => null, isFriend: () => true },
		soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [] },
		agentTools,
		visibleToolNames: () => [...MEMORY_TOOLS]
	});

	const a1 = await gw.ensureSession({ channelId: 'private:10001', chatType: 'private', targetId: '10001', title: '主人' });
	assert.equal(creates.length, 1);
	assert.equal(creates[0].meta.agentPreset, 'standard', '0.4.0-rc.1 chat 被换成 standard 写入 meta');
	assert.deepEqual(creates[0].agentOptions, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' });
	assert.equal(renames.length, 1);
	assert.equal(renames[0].sess, a1.session, 'sessionTitle.rename 传的是 session 对象');
	assert.deepEqual(mounted, ['standard']);
	assert.deepEqual(a1.restrictCalls, [{ allow: [...MEMORY_TOOLS] }]);

	// 模拟宿主重启后恢复会话（liveAgents 清空，chat_session 保留）
	liveAgents.clear();
	const a1r = await gw.ensureSession({ channelId: 'private:10001', chatType: 'private', targetId: '10001', title: '主人' });
	assert.equal(resumes.length, 1);
	assert.equal(resumes[0].resumeSessionId, a1.id);
	assert.deepEqual(resumes[0].agentOptions, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' });
	assert.equal(a1r.id, a1.id);
	assert.deepEqual(a1r.restrictCalls, [{ allow: [...MEMORY_TOOLS] }]);

	// 隔离：另一个未设可见工具的桌面 agent 看不到任何条件记忆工具
	const desktopAgent = { id: 'desktop-only' };
	assert.deepEqual(agentTools.namesFor(desktopAgent), []);
	assert.equal(agentTools.get('remember', desktopAgent), undefined);
	assert.deepEqual(agentTools.namesFor(a1r), [...MEMORY_TOOLS]);
	ok('agents.create / resume 携带 meta.agentPreset + agentOptions（含 reasoningEffort）并保持作用域隔离');
}

// ───────────────────────── 3. systemPrompt 0.4.0-rc.1 契约 ─────────────────────────

{
	const global = new Map();
	const layers = new Map();
	const parents = new Map();
	const suppressed = new Set();
	const layerOf = (s) => {
		if (s === undefined) return global;
		if (!layers.has(s)) layers.set(s, new Map());
		return layers.get(s);
	};
	const chain = (s) => {
		const out = [];
		for (let cur = s; cur !== undefined; cur = parents.get(cur)) out.unshift(cur);
		return out;
	};
	const sp = {
		section: (def, s) => { const m = layerOf(s); m.set(def.name, def); return () => m.delete(def.name); },
		context: (def, s) => { const m = layerOf(s); m.set(`ctx:${def.name}`, { ...def, __ctx: true }); return () => m.delete(`ctx:${def.name}`); },
		suppressRuntimeContext: (s) => { suppressed.add(s); return () => suppressed.delete(s); },
		getSectionOrder: () => 0,
		assemble: (s) => {
			const c = chain(s);
			const isSuppressed = [undefined, ...c].some((k) => suppressed.has(k));
			const secs = new Map();
			const ctxs = new Map();
			for (const k of [undefined, ...c]) {
				const m = k === undefined ? global : layers.get(k);
				if (!m) continue;
				for (const [name, def] of m) {
					if (def.__ctx) ctxs.set(name, def);
					else secs.set(name, def);
				}
			}
			const allSecs = [...secs.values()];
			const complete = allSecs.find((d) => d.complete === true);
			return {
				sections: (complete ? [complete] : allSecs).map((d) => ({ name: d.name, text: typeof d.text === 'function' ? d.text({}) : d.text, complete: d.complete === true })),
				contexts: [...ctxs.values()].filter((d) => !isSuppressed || d.required === true).map((d) => ({ name: d.name, text: typeof d.text === 'function' ? d.text({}) : d.text }))
			};
		},
		ctxFor: (s) => ({
			effect: (fn) => fn(),
			systemPrompt: {
				section: (d) => sp.section(d, s),
				context: (d) => sp.context(d, s),
				suppressRuntimeContext: () => sp.suppressRuntimeContext(s),
				getSectionOrder: () => 0
			}
		})
	};

	parents.set('fish', 'preset-chat');
	parents.set('other', 'preset-chat');
	sp.section({ name: PERSONA_PREFIX_SECTION, order: 0, text: '该助手为DeepSeek', complete: true }, 'preset-chat');
	sp.suppressRuntimeContext('preset-chat');
	sp.context({ name: 'working-directory', order: 100, text: '/tmp/ws', required: false }, 'preset-chat');

	const fishCtx = sp.ctxFor('fish');
	registerAgentSections(fishCtx, {
		personaText: '你是小鱼。',
		rulesText: '简短说话。',
		buildContextBlock: () => '此刻心情：平静',
		suppressHostContext: { configured: true, restricted: true },
		log: () => {}
	});
	assert.equal(protectAgentPersona(fishCtx), true);

	const fishOut = sp.assemble('fish');
	assert.equal(fishOut.sections.some((s) => s.complete), false);
	assert.ok(fishOut.sections.some((s) => s.name === 'fish-soul-persona' && s.text.includes('你是小鱼')));
	assert.ok(fishOut.contexts.some((c) => c.name === 'fish-soul' && c.text.includes('平静')), 'required: true 必须穿透 suppressRuntimeContext');
	assert.equal(fishOut.contexts.some((c) => c.name === 'working-directory'), false, '可选宿主上下文仍被抑制');

	const otherOut = sp.assemble('other');
	assert.equal(otherOut.sections.length, 1);
	assert.equal(otherOut.sections[0].complete, true, '同预设下其他会话不受影响');
	ok('systemPrompt 0.4.0-rc.1：complete 遮蔽、required: true 穿透 suppressRuntimeContext、同预设隔离');
}

// ───────────────────────── 4. LlmRouter ↔ dsh-llm 0.4.0-rc.1 契约 ─────────────────────────

{
	const calls = [];
	const admitted = [];
	const fakeLlm = {
		listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
		listConfigurableProviders: () => [{ provider: 'deepseek', displayName: 'DeepSeek', defaultBaseURL: 'https://api.deepseek.com' }],
		listModels: async () => [{ provider: 'deepseek', id: 'deepseek-reasoner', name: 'Reasoner', inputModalities: ['text', 'image'] }],
		resolveModelInfo: async (provider, model) => ({
			provider, id: model, name: 'Reasoner',
			context: { contextWindow: 128000 },
			defaultMaxTokens: 8192,
			reasoning: {
				efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
				defaultEffort: 'high'
			}
		}),
		async *stream(opts) {
			calls.push(opts);
			yield { type: 'block-start', index: 0, blockType: 'reasoning' };
			yield { type: 'reasoning-delta', index: 0, text: '先想一下' };
			yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先想一下' } };
			yield { type: 'block-start', index: 1, blockType: 'text' };
			yield { type: 'text-delta', index: 1, text: '你好呀' };
			yield { type: 'block-end', index: 1, block: { type: 'text', text: '你好呀' } };
			yield { type: 'usage', usage: { inputTokens: 10, cacheReadTokens: 20, outputTokens: 5, totalTokens: 35 } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	const fakeAttachments = {
		async admitPromptContent(parts) {
			admitted.push(parts);
			return parts.map((p) => (p.type === 'image' ? { type: 'image', attachment: { id: 'att-1' } } : p));
		}
	};
	const router = new LlmRouter({
		ctx: {
			get: (n) => {
				if (n === 'llm') return fakeLlm;
				if (n === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' }) };
				if (n === 'attachments') return fakeAttachments;
				return undefined;
			}
		},
		db,
		getConfig: () => ({})
	});

	const out = await router.call('看这张图', {
		feature: 'other',
		images: [{ data: Buffer.from('x').toString('base64'), mediaType: 'image/png' }]
	});
	assert.equal(out, '你好呀');
	assert.equal(admitted.length, 1);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].provider, 'deepseek');
	assert.equal(calls[0].model, 'deepseek-reasoner');
	assert.equal(calls[0].reasoningEffort, 'low', '声明档位取最低有效档位');
	assert.deepEqual(calls[0].messages[0].content[1], { type: 'image', attachment: { id: 'att-1' } });
	ok('LlmRouter 与 dsh-llm / dsh-attachment 0.4.0-rc.1 契约完全对齐');
}

console.log('host-040-core ok');
