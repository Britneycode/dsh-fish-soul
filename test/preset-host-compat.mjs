// 宿主 0.3 兼容：PTC 判定（预设文档形状变了 + 工具根改名）+ 人格段「完整提示词」保护
//
// 三组：
//   A 预设文档判定（新旧两种形状 + 工具根新旧两个包名 + 不能卡裸 ptc）
//   B 人格段保护：注册同名段不带 complete ⇒ 宿主装配时不再整体顶掉系统提示词
//   C 接线：走真实入口（ChatGateway.setupAgent / registerAgentSections），断言结果落到哪
//
// 宿主依据（都核过 asar 源码，并用真宿主包跑过探针）：
//   · dsh-agent-preset-registry/src/index.ts:261-273 —— readDocument 回 {agentPreset, content}
//   · dsh-tool-registry-ptc 包名（升级指南 tool-registry-roots/guide.zh.md）
//   · dsh-system-prompt/src/index.ts:780-815 —— 有 complete 段 ⇒ presentation.sections = [completeSection]
//   · dsh-system-prompt/src/index.ts:543-568 —— section()：最近作用域赢，同作用域最新注册赢
//   · dsh-scope/src/store.ts:185-217 —— chainLayers：最远祖先在前、最近作用域在后
//
// test/fixtures/preset-*.yml 是**真宿主预设文档**：从宿主 app.asar 里的
// dsh-web-app/presets/*.patch.yml 取 plugins，经宿主的 stringifyEntryYaml 生成
// （= readDocument 返回的 content 形状），所以判定器跑的是真数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-preset-compat-');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { registerAgentSections } = await import('../lib/routes.js');
const {
	presetDocumentText, isPtcPresetDocument, hasCompletePersona, isPtcToolScope, PTC_ROOT_PACKAGE_RE
} = await import('../lib/preset-doc.js');
const { protectAgentPersona, PERSONA_PREFIX_SECTION } = await import('../lib/persona-shadow.js');

/** 宿主 dsh-scope 的作用域键 symbol（真宿主：Symbol('dsh.scope')，挂在 ctx 的 own symbols 上） */
const SCOPE_SYMBOL = Symbol('dsh.scope');

const ok = (s) => console.log(`  ✓ ${s}`);
const db = openDatabase();

/** 真宿主预设文档（宿主 readDocument 的 content）。 */
const realDoc = (name) => readFileSync(new URL(`./fixtures/preset-${name}.yml`, import.meta.url), 'utf8');

// ───────────────────────── A 预设文档判定 ─────────────────────────

// A1 真宿主文档：chat / minimal 的人格段带 complete: true，standard / ptc 不带
assert.equal(hasCompletePersona({ content: realDoc('chat') }), true);
assert.equal(hasCompletePersona({ content: realDoc('minimal') }), true);
assert.equal(hasCompletePersona({ content: realDoc('standard') }), false);
assert.equal(hasCompletePersona({ content: realDoc('ptc') }), false);
ok('真宿主文档：chat/minimal 带 complete，standard/ptc 不带');

// A2 真宿主文档：只有 ptc 预设认得出 PTC；standard 里有 dsh-workflow-ptc 但不是工具根
assert.equal(isPtcPresetDocument({ content: realDoc('ptc') }), true);
assert.equal(isPtcPresetDocument({ content: realDoc('standard') }), false);
assert.equal(isPtcPresetDocument({ content: realDoc('chat') }), false);
assert.equal(isPtcPresetDocument({ content: realDoc('minimal') }), false);
ok('真宿主文档：只有 ptc 预设认得出 PTC');

// A3 不能卡裸 ptc：standard 里有 dsh-workflow-ptc（工作流引擎，不是工具根）
assert.equal(PTC_ROOT_PACKAGE_RE.test('dsh-workflow-ptc'), false);
assert.equal(PTC_ROOT_PACKAGE_RE.test('dsh-tool-workflow'), false);
assert.equal(PTC_ROOT_PACKAGE_RE.test('dsh-tool-registry-ptc'), true);
assert.equal(PTC_ROOT_PACKAGE_RE.test('dsh-tool-executor-ptc'), true);
assert.equal(PTC_ROOT_PACKAGE_RE.test('dsh-tool-registry-native'), false);
ok('只认工具根包名，不卡裸 ptc');

// A4 旧形状（老宿主）：YAML 串；新形状（宿主 0.3）：{agentPreset, content}
const PTC_DOC_OLD = `- id: tool-executor-ptc
  name: '@deepseek-ai/dsh-tool-executor-ptc'
`;
assert.equal(presetDocumentText(PTC_DOC_OLD), PTC_DOC_OLD);
assert.equal(isPtcPresetDocument(PTC_DOC_OLD), true, '旧形状 + 旧包名也认得出');
assert.equal(presetDocumentText({ agentPreset: 'ptc', content: PTC_DOC_OLD }), PTC_DOC_OLD);
assert.equal(isPtcPresetDocument({ agentPreset: 'ptc', content: PTC_DOC_OLD }), true);
ok('新旧两种文档形状都认得出');

// A5 别的形状 / 空文档 ⇒ 不是 PTC（读不到内容 ≠ 「不是 PTC」，上层会走 id 兜底）
assert.equal(presetDocumentText(null), '');
assert.equal(presetDocumentText(undefined), '');
assert.equal(presetDocumentText({}), '');
assert.equal(presetDocumentText({ agentPreset: 'x' }), '');
assert.equal(isPtcPresetDocument(null), false);
assert.equal(isPtcPresetDocument({ agentPreset: 'x' }), false);
assert.equal(isPtcPresetDocument({ content: '   ' }), false);
ok('读不到内容：不判成 PTC');

// A6 运行时判据：这个作用域里只剩 run_code ⇒ PTC 根
assert.equal(isPtcToolScope({ getAll: () => [{ name: 'run_code' }] }, 'scope-1'), true);
assert.equal(isPtcToolScope({ getAll: () => [{ name: 'run_code' }, { name: 'remember' }] }, 'scope-1'), false);
assert.equal(isPtcToolScope({ getAll: () => [] }, 'scope-1'), false);
assert.equal(isPtcToolScope({}, 'scope-1'), false);
assert.equal(isPtcToolScope({ getAll: () => { throw new Error('boom'); } }, 'scope-1'), false);
ok('运行时判据：只剩 run_code 才是 PTC');

// ───────────────────────── B 人格段保护 ─────────────────────────

/**
 * 仿宿主 SystemPrompt 的段注册与装配语义（只保留本题要验的两条）：
 *   · section()：**注册在哪个 ctx 上就落在哪个作用域**（宿主 `scopeOf(ctx)`），
 *     同名时最近作用域赢，同作用域里最新注册赢；
 *   · 装配时若有 complete 段 ⇒ 只留那一段。
 * （真宿主的行为另有用真宿主包跑过的探针核对：同名段遮蔽确实能把 complete 段压掉。）
 */
function fakeSystemPrompt() {
	const global = new Map();
	const layers = new Map();
	const scopes = new Map(); // scope → parent scope
	const chain = (scope) => {
		const out = [];
		let cur = scope;
		while (cur !== undefined) { out.unshift(cur); cur = scopes.get(cur); }
		return out;
	};
	const layerOf = (scope) => {
		if (scope === undefined) return global;
		let map = layers.get(scope);
		if (map === undefined) { map = new Map(); layers.set(scope, map); }
		return map;
	};
	const registry = {
		/** 在指定作用域上注册一个段 */
		section(def, scope = undefined) {
			const map = layerOf(scope);
			map.set(def.name, def);
			return () => { map.delete(def.name); };
		},
		/** 瞬态上下文（宿主 section/context 同族：插件用它挂此刻状态） */
		context(def, scope = undefined) {
			const map = layerOf(scope);
			map.set(`ctx:${def.name}`, { ...def, __context: true });
			return () => { map.delete(`ctx:${def.name}`); };
		},
		getSectionOrder() { return 0; },
		/** 装配：同名按作用域次序覆盖，有 complete 段就只留它 */
		assemble(scope) {
			const byName = new Map();
			for (const layer of [global, ...chain(scope)]) {
				const map = layer === global ? global : layers.get(layer);
				if (map === undefined) continue;
				for (const [name, def] of map) byName.set(name, def);
			}
			const defs = [...byName.values()];
			const complete = defs.find((d) => d.complete === true);
			const picked = complete !== undefined ? [complete] : defs;
			return picked.map((d) => ({
				name: d.name,
				text: typeof d.text === 'function' ? d.text({}) : d.text,
				complete: d.complete === true
			}));
		},
		/** 造一个「在某个作用域上」的 ctx：它的 systemPrompt.section 落在该作用域 */
		scopeCtx(scope) {
			return {
				systemPrompt: {
					section: (def) => registry.section(def, scope),
					context: (def) => registry.context(def, scope),
					getSectionOrder: () => registry.getSectionOrder()
				},
				effect: (fn) => fn(),
				/** 让这个作用域有父作用域（宿主：预设作用域是 agent 作用域的父） */
				_setParent: (parent) => { scopes.set(scope, parent); }
			};
		},
		_setParent: (scope, parent) => { scopes.set(scope, parent); }
	};
	return registry;
}

// 生产拓扑（宿主真跑过）：预设作用域是 agent 作用域的**父**
//   预设的 persona 段注册在预设作用域，我们的段注册在 agent 作用域。
//   宿主的作用域规则：chainLayers 最远祖先在前、自己最后 ⇒ 最近的作用域赢（与注册先后无关）。
{
	const sp = fakeSystemPrompt();
	sp._setParent('agent-a', 'preset');
	sp._setParent('agent-b', 'preset');
	// 预设挂的 persona 段（complete: true）在**预设作用域**
	sp.section({ name: PERSONA_PREFIX_SECTION, order: 0, text: '该助手为DeepSeek', complete: true }, 'preset');
	// 我们的插件在**自己的 agent 作用域**注册人格卡 + 规则段
	sp.section({ name: 'fish-soul-persona', order: 89000, text: '你是小鱼，住在杭州。' }, 'agent-a');
	sp.section({ name: 'fish-soul-rules', order: 89100, text: '说话简短。' }, 'agent-a');

	const before = sp.assemble('agent-a');
	assert.equal(before.length, 1, '宿主语义：complete 段把别的段全顶掉');
	assert.equal(before[0].name, PERSONA_PREFIX_SECTION);
	ok('不做保护时：人格卡被 complete 段顶掉');

	// 保护：在 agent 自己的作用域注册同名段（不带 complete）
	const registered = protectAgentPersona(sp.scopeCtx('agent-a'));
	assert.equal(registered, true, '保护应该注册成功');
	const after = sp.assemble('agent-a');
	assert.equal(after.some((s) => s.complete === true), false, '不该再有 complete 段');
	assert.ok(after.some((s) => String(s.text).includes('你是小鱼')), '人格卡必须还在');
	assert.ok(after.some((s) => String(s.text).includes('说话简短')), '规则段必须还在');
	ok('保护后：人格卡与规则段都还在');
}

// B3 保护只影响自己的作用域：同一个预设下的别的 agent 不受影响
{
	const sp = fakeSystemPrompt();
	sp._setParent('agent-a', 'preset');
	sp._setParent('agent-b', 'preset');
	sp.section({ name: PERSONA_PREFIX_SECTION, order: 0, text: '该助手为DeepSeek', complete: true }, 'preset');
	protectAgentPersona(sp.scopeCtx('agent-a'));
	const other = sp.assemble('agent-b');
	assert.equal(other.some((s) => s.complete === true), true, '别的 agent 的 complete 段不受影响');
	ok('保护只压自己的作用域');
}

// B4 宿主没有 section API / 注册抛错 ⇒ 不抛给调用方
{
	assert.equal(protectAgentPersona({}), false);
	// effect 要真的跑回调（真宿主 ctx.effect 会立刻执行），注册抛错才传得出来
	assert.equal(protectAgentPersona({ systemPrompt: { section: () => { throw new Error('nope'); } }, effect: (fn) => fn() }), false);
	ok('宿主没有该 API 时：安静返回 false');
}

// ───────────────────────── C 接线 ─────────────────────────

/** 假宿主预设服务：文档按宿主 0.3 的形状返回（{agentPreset, content}）。 */
function fakePresets({ defaultId = 'standard', rows, docs, onMount } = {}) {
	const list = rows ?? [
		{ id: 'standard', name: 'Standard', order: 1 },
		{ id: 'ptc', name: 'PTC', order: 2 },
		{ id: 'chat', name: 'Chat', order: 3 },
	];
	const documents = docs ?? {
		ptc: realDoc('ptc'), standard: realDoc('standard'), chat: realDoc('chat'), minimal: realDoc('minimal')
	};
	return {
		async resolve(id) {
			const wanted = id ?? defaultId;
			if (!list.some((r) => r.id === wanted)) throw new Error(`Unknown agent preset: ${wanted}`);
			return { id: wanted };
		},
		async list() { return list; },
		async readDocument(id) {
			if (!(id in documents)) throw new Error(`Unknown agent preset: ${id}`);
			return { agentPreset: id, content: documents[id] }; // ← 宿主 0.3 的形状
		},
		async mount(_ctx, id) { onMount?.(id); return { id: id ?? defaultId }; }
	};
}

/** agent 作用域的 ctx（宿主里 agentCtx 带自己的 scope） */
const agentCtxOf = (sp) => sp.scopeCtx('agent-a');

const newGateway = (presets, cfg = {}) => {
	const logs = [];
	const gw = new ChatGateway({
		ctx: { get: (n) => (n === 'agentPresets' ? presets : undefined) },
		db, clock: { now: () => Date.now() },
		getConfig: () => ({ masterQqUin: '10001', ...cfg }),
		log: (level, msg) => logs.push(`${level}:${msg}`),
		channel: { connected: true, selfId: '1000', send: async () => '1', groupName: async () => '群', getMessage: async () => null, isFriend: () => true },
		soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [] },
	});
	gw.logs = logs;
	return gw;
};

// C1 接线：默认预设在 PTC 模式（宿主 0.3 形状 + 真宿主 ptc 文档）⇒ QQ 会话换用 standard，且绝不挂 PTC
{
	const mounted = [];
	const presets = fakePresets({ defaultId: 'ptc', onMount: (id) => mounted.push(id) });
	const gw = newGateway(presets);
	assert.equal(await gw.isPtcPreset(presets, 'ptc'), true, 'PTC 认得出来（宿主 0.3 文档形状）');
	assert.equal(await gw.chatPresetId(), 'standard');
	await gw.setupAgent({ tools: { restrict: () => {} } }, 'private:10001');
	assert.deepEqual(mounted, ['standard'], 'PTC 默认 → 挂 standard，绝不挂 PTC');
	ok('接线：宿主 0.3 的 PTC 预设被认出并避开');
}

// C1b 接线：**id 看不出来**的 PTC 预设 —— 靠文档才认得出
// （这条是「文档形状变了就漏判」那条 bug 的照妖镜：id 不含 ptc，
//  老写法 typeof doc === 'string' 直接判成「不是 PTC」⇒ 漏判 ⇒ 会话挂上 PTC 根）
{
	const presets = fakePresets({
		defaultId: 'workbench',
		rows: [{ id: 'workbench', name: '工作台', order: 1 }, { id: 'standard', name: 'Standard', order: 2 }],
		docs: { workbench: realDoc('ptc'), standard: realDoc('standard') }
	});
	const gw = newGateway(presets);
	assert.equal(await gw.isPtcPreset(presets, 'workbench'), true, 'id 不含 ptc 也要靠文档认出 PTC');
	assert.equal(await gw.chatPresetId(), 'standard', '认出来 ⇒ 换成 standard');
	ok('接线：id 看不出来的 PTC 预设靠文档认出来');
}

// C2 接线：standard 预设里也有 dsh-workflow-ptc，但不能被误判成 PTC
{
	const presets = fakePresets({ defaultId: 'standard' });
	const gw = newGateway(presets);
	assert.equal(await gw.isPtcPreset(presets, 'standard'), false, 'standard 不是 PTC');
	assert.equal(await gw.chatPresetId(), 'standard');
	ok('接线：standard 不被 workflow-ptc 误判');
}

// C3 接线：只有 PTC 一个预设 ⇒ 保持默认并喊一嗓子（别悄悄换成别的）
{
	const presets = fakePresets({ defaultId: 'ptc', rows: [{ id: 'ptc', order: 1 }], docs: { ptc: realDoc('ptc') } });
	const gw = newGateway(presets);
	assert.equal(await gw.chatPresetId(), 'ptc');
	ok('接线：没有替代预设时保持默认');
}

// C4 接线：挂上 PTC 工具根后，运行时判据要抓得到（只剩 run_code）
// 宿主的 agent 作用域键挂在 ctx 的 own symbols 上（Symbol('dsh.scope')），真宿主跑过。
{
	const presets = fakePresets({ defaultId: 'standard' });
	const gw = newGateway(presets);
	const scope = {};
	const agentCtx = { tools: { getAll: () => [{ name: 'run_code' }] }, effect: (fn) => fn(), [SCOPE_SYMBOL]: scope };
	gw.notePtcScope(agentCtx);
	assert.ok(gw.logs.some((l) => l.startsWith('error:') && l.includes('PTC 工具根')), '要报错：PTC 根下会话会哑');
	// 工具不止 run_code ⇒ 不是 PTC 根 ⇒ 不报
	const gw2 = newGateway(presets);
	gw2.notePtcScope({ tools: { getAll: () => [{ name: 'run_code' }, { name: 'remember' }] }, effect: (fn) => fn(), [SCOPE_SYMBOL]: {} });
	assert.equal(gw2.logs.some((l) => l.includes('PTC 工具根')), false, '不是 PTC 根就别报');
	// ★ 取不到作用域键 ⇒ 不判（不传 scope 读的是「无作用域」那个根，跟这个 agent 无关）
	const gw3 = newGateway(presets);
	gw3.notePtcScope({ tools: { getAll: () => [{ name: 'run_code' }] }, effect: (fn) => fn() });
	assert.equal(gw3.logs.some((l) => l.includes('PTC 工具根')), false, '取不到作用域键就别判');
	ok('接线：运行时判据抓到 PTC 根并报错');
}

// C5 接线：挂上带 complete 的 persona 预设 ⇒ 有 warn，且人格段保护已注册
{
	const presets = fakePresets({ defaultId: 'chat', rows: [{ id: 'chat', order: 1 }], docs: { chat: realDoc('chat') } });
	const gw = newGateway(presets);
	const sp = fakeSystemPrompt();
	// 生产拓扑：预设作用域是 agent 作用域的父，预设的 persona 段（complete: true）挂在预设作用域
	sp._setParent('agent-a', 'preset');
	sp.section({ name: PERSONA_PREFIX_SECTION, order: 0, text: '该助手为DeepSeek', complete: true }, 'preset');
	// 我们插件的人格卡 + 规则段挂在自己的 agent 作用域
	sp.section({ name: 'fish-soul-persona', order: 89000, text: '你是小鱼，住在杭州。' }, 'agent-a');
	sp.section({ name: 'fish-soul-rules', order: 89100, text: '说话简短。' }, 'agent-a');
	await gw.setupAgent(agentCtxOf(sp), 'private:10001');
	assert.ok(gw.logs.some((l) => l.startsWith('warn:') && l.includes('complete: true')), '要 warn：预设的人格段带 complete');
	const after = sp.assemble('agent-a');
	assert.equal(after.some((s) => s.complete === true), false, '不该再有 complete 段');
	// 真正要保的东西：人格卡与规则段还在提示词里
	assert.ok(after.some((s) => String(s.text).includes('你是小鱼')), '人格卡必须在');
	assert.ok(after.some((s) => String(s.text).includes('说话简短')), '规则段必须在');
	ok('接线：complete 人格预设被提示且已被压掉，人格卡与规则段都在');
}

// C5b 接线：预设**不带** complete（standard）⇒ 不注册保护段，宿主的人格段照旧
{
	const presets = fakePresets({ defaultId: 'standard', rows: [{ id: 'standard', order: 1 }], docs: { standard: realDoc('standard') } });
	const gw = newGateway(presets);
	const sp = fakeSystemPrompt();
	const agentCtx = sp.scopeCtx('agent-a');
	await gw.setupAgent(agentCtx, 'private:10001');
	assert.equal(gw.logs.some((l) => l.includes('complete: true')), false, 'standard 不该有 complete 的警告');
	const after = sp.assemble('agent-a');
	assert.equal(after.some((s) => s.name === PERSONA_PREFIX_SECTION), false, '没注册保护段 ⇒ 宿主自己的 persona 段不该出现在 agent 作用域里');
	ok('接线：不带 complete 的预设不乱动');
}

// C5c 接线：宿主实际挂上的预设**可能不是**我们请求的那个 ⇒ 按实际挂上的那个判
// （宿主 mount 回的是真实挂上的 id；请求的预设坏了/被换掉时两者会不同）
{
	const presets = fakePresets({
		defaultId: 'standard',
		rows: [{ id: 'standard', order: 1 }, { id: 'chat', order: 2 }],
		docs: { standard: realDoc('standard'), chat: realDoc('chat') }
	});
	// 我们请求 standard，宿主实际挂上了 chat（chat 的人格段带 complete）
	presets.mount = async () => ({ id: 'chat' });
	const gw = newGateway(presets);
	const sp = fakeSystemPrompt();
	const agentCtx = sp.scopeCtx('agent-a');
	await gw.setupAgent(agentCtx, 'private:10001');
	assert.ok(gw.logs.some((l) => l.startsWith('warn:') && l.includes('complete: true')), '要按实际挂上的那个预设判 complete');
	const after = sp.assemble('agent-a');
	assert.equal(after.some((s) => s.complete === true), false, '不该再有 complete 段');
	ok('接线：按实际挂上的预设判（不是我们请求的那个）');
}

// C6 接线：走真实的 registerAgentSections ⇒ 保护注册后，人格段仍在装配结果里
{
	const sp = fakeSystemPrompt();
	sp._setParent('agent-a', 'preset');
	// 先模拟宿主预设挂了一个带 complete 的 persona 段
	sp.section({ name: PERSONA_PREFIX_SECTION, order: 0, text: '该助手为DeepSeek', complete: true }, 'preset');
	const agentCtx = sp.scopeCtx('agent-a');
	const logs = [];
	registerAgentSections(agentCtx, {
		personaText: '你是小鱼，住在杭州。',
		rulesText: '说话简短，不要每句都加语气词。',
		buildContextBlock: () => '此刻状态：正在复习高数。',
		log: (level, msg) => logs.push(`${level}:${msg}`)
	});
	protectAgentPersona(agentCtx, (level, msg) => logs.push(`${level}:${msg}`));
	const after = sp.assemble('agent-a');
	assert.equal(after.some((s) => s.complete === true), false, '不该再有 complete 段');
	assert.ok(after.some((s) => String(s.text).includes('你是小鱼')), '人格卡必须在');
	assert.ok(after.some((s) => String(s.text).includes('说话简短')), '规则段必须在');
	ok('接线：真实人格段注册链走通，人格卡与规则段都保住');
}

// C7 接线：宿主 0.4.0-rc.1 的 chat 预设带 dsh-tool-registry-native allow: [web_search, web_fetch]
//   ⇒ 会滤掉记忆工具，必须自动改用 standard（0.3 的 chat 预设无此行，保持原行为）
{
	const CHAT_040_DOC = `- id: persona
  name: '@deepseek-ai/dsh-persona'
  config:
    prefix: 该助手为DeepSeek，由深度求索公司创造。
    complete: true
    includeRuntimeContext: false
- id: tool-registry-native
  name: '@deepseek-ai/dsh-tool-registry-native'
  config:
    allow: [web_search, web_fetch]
`;
	const mounted = [];
	const presets = fakePresets({
		defaultId: 'chat',
		rows: [{ id: 'chat', name: 'Chat', order: 1 }, { id: 'standard', name: 'Standard', order: 2 }],
		docs: { chat: CHAT_040_DOC, standard: realDoc('standard') },
		onMount: (id) => mounted.push(id)
	});
	const gw = newGateway(presets);
	assert.equal(await gw.isPtcPreset(presets, 'chat'), false, '0.4.0-rc.1 chat 不是 PTC');
	assert.equal(await gw.chatPresetId(), 'standard', '0.4.0-rc.1 chat 限制了原生工具白名单，必须切到 standard');
	await gw.setupAgent({ tools: { restrict: () => {} } }, 'private:10001');
	assert.deepEqual(mounted, ['standard']);
	// 旧版 0.3 chat 预设不含 dsh-tool-registry-native：继续允许使用 chat
	const presets03 = fakePresets({
		defaultId: 'chat',
		rows: [{ id: 'chat', name: 'Chat', order: 1 }, { id: 'standard', name: 'Standard', order: 2 }],
		docs: { chat: realDoc('chat'), standard: realDoc('standard') }
	});
	assert.equal(await newGateway(presets03).chatPresetId(), 'chat', '旧版 0.3 chat 预设仍兼容');
	ok('接线：宿主 0.4.0-rc.1 受限原生白名单 chat 预设自动避开，旧版 0.3 chat 仍兼容');
}

console.log('preset-host-compat ok');
