/**
 * 配置「保存 → 回显」通用契约（issue 讨论项 #9）。
 *
 * 为什么要有这条：这一族 bug 反复出现，形态都是「界面说保存成功，其实没存下 / 存了但读不到 /
 * 读到的不是生效值」——
 *   · #301/#302：人格页白名单两套互不认识 ⇒ 接口 200，`moodsOf` 静默丢掉；
 *   · #267：`saveDesktopAsMaster` 被插进别的函数体 ⇒ 点开关抛错，一个请求都不发；
 *   · #252 ③：面板缺省 1/1/1 vs 引擎默认 1.1/1.2/0.9 ⇒ 面板显示的数不是生效的数。
 * 共同点：写入路径与读取/生效路径之间**没有一处机械保证它们一致**。
 *
 * 这条测试的做法是**按 schema 枚举键**（不手写死清单）：
 *   1. 用记录型 schemastery 假桩把 `fishSoulConfigSchema` 走一遍，拿到键树 + 默认值 + 枚举选项；
 *   2. 每个键用「代表值」POST 到它所在设置页的真实写端点，再 GET 真实读端点，断言读回值 == 写入值；
 *   3. 顺带断言空配置下的回显 == schema 默认值（#252 ③ 的形状：面板显示的数必须是生效的数）。
 * 新增一个 schema 键却没有登记代表值 ⇒ 这里直接红，逼你补一行 —— 这就是「新增键覆盖得到」的机械保证。
 *
 * 走真实路由：`registerRoutes()` 挂真 handler，配置持久化走真 `saveConfigFile`（临时 DSH_HOME），
 * 读端点回显的也是真 handler 的输出。不做纯函数单测。
 *
 * 已知失败清单 `KNOWN_FAILS`：当前确实「写不进去」的键，登记原因后断言它仍然是坏的；
 * 哪天修好了这条会红，提醒把清单删掉 —— 它不会变成一张永远绿的免死金牌。
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-config-echo-');

const { openDatabase } = await import('../lib/db.js');
const { registerRoutes } = await import('../lib/routes.js');
const { fishSoulConfigSchema } = await import('../lib/config-schema.js');
const { deepMerge, readConfigFile, loadConfigFile, saveConfigFile } = await import('../lib/index-context.js');

const ok = (msg) => console.log('✓', msg);

// ─────────────────────────────────────────────────────────────────────────────
// 1. 记录型 schemastery：把 schema 的键树 / 默认值 / 枚举选项原样留下来
// ─────────────────────────────────────────────────────────────────────────────
class SchemaNode {
	constructor(kind, extra = {}) {
		this.kind = kind;
		Object.assign(this, extra);
		this.defaultValue = undefined;
	}
	default(value) {
		this.defaultValue = value;
		return this;
	}
	min(value) {
		this.minValue = value;
		return this;
	}
	max(value) {
		this.maxValue = value;
		return this;
	}
}

const recorder = {
	object: (shape) => new SchemaNode('object', { shape }),
	dict: (value) => new SchemaNode('dict', { value }),
	array: (value) => new SchemaNode('array', { value }),
	string: () => new SchemaNode('string'),
	number: () => new SchemaNode('number'),
	boolean: () => new SchemaNode('boolean'),
	any: () => new SchemaNode('any'),
	const: (value) => new SchemaNode('const', { value }),
	union: (list) => new SchemaNode('union', { list }),
};

/** schema 节点 → 默认值树（宿主 schemastery 的 default 语义）。 */
function defaultsOf(node) {
	// 对象即使写了 .default({})，也要按 shape 补上各字段自己的默认值（宿主 schemastery 就是这个语义）
	if (node.kind === 'object') {
		const out = {};
		for (const [key, child] of Object.entries(node.shape)) out[key] = defaultsOf(child);
		if (node.defaultValue !== undefined && node.defaultValue !== null && typeof node.defaultValue === 'object') {
			Object.assign(out, structuredClone(node.defaultValue));
		}
		return out;
	}
	if (node.defaultValue !== undefined) return structuredClone(node.defaultValue);
	switch (node.kind) {
		case 'array': return [];
		case 'dict': return {};
		case 'string': return '';
		case 'number': return 0;
		case 'boolean': return false;
		case 'union': return defaultsOf(node.list[0]);
		case 'const': return node.value;
		default: return null;
	}
}

/** 从某个根往下收集所有叶子键（对象递归；union[const...] 当枚举；其余当叶子）。 */
function collectLeaves(node, path, out) {
	if (node.kind === 'object') {
		for (const [key, child] of Object.entries(node.shape)) collectLeaves(child, [...path, key], out);
		return;
	}
	const defaultValue = defaultsOf(node);
	if (node.kind === 'union' && node.list.length > 0 && node.list.every((x) => x.kind === 'const')) {
		out.push({ path, kind: 'enum', options: node.list.map((x) => x.value), defaultValue });
		return;
	}
	out.push({ path, kind: node.kind, defaultValue, minValue: node.minValue, maxValue: node.maxValue });
}

const schema = fishSoulConfigSchema(recorder);
const schemaDefaults = defaultsOf(schema);

const schemaLeaves = [];
collectLeaves(schema, [], schemaLeaves);

const getPath = (obj, path) => path.reduce((cur, key) => (cur == null ? undefined : cur[key]), obj);

function schemaNodeAt(path) {
	let node = schema;
	for (const key of path) {
		if (node.kind !== 'object' || !node.shape[key]) return null;
		node = node.shape[key];
	}
	return node;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. 每个键的「代表值」与例外登记
// ─────────────────────────────────────────────────────────────────────────────

/** 字符串 / 数组 / 特殊数字键的代表值。不登记 ⇒ 测试直接报错（新增键必须补一行）。 */
const SAMPLES = {
	// qq
	'qq.wsUrl': 'ws://127.0.0.1:3999',
	'qq.accessToken': 'contract-token-1',
	'qq.groupAllowList': ['123456789'],
	'qq.privateAllowList': ['10001'],
	'qq.callNames': ['小鱼'],
	'qq.fileExportDir': 'my-exports',
	'qq.sendFileMaxMb': 10,
	'qq.interject.keywords': ['摸鱼'],
	'qq.interject.watchUins': ['123456'],
	'masterQqUin': '10001',
	// relay
	'relay.allowList': ['qq:10001', 'bili:555'],
	// behavior
	'behavior.outFilter.extra': ['作为 AI', '综上所述'],
	// 23 是引擎上限，用默认值 +1 会被夹回 23（代表值必须和默认值不同）
	'behavior.diary.hour': 22,
	// chatModels（选择值是提供方 / 模型 ID）
	'chatModels.private': { provider: 'contract-p', model: 'contract-m' },
	'chatModels.group': { provider: 'contract-p2', model: 'contract-m2' },
	'chatModels.overrides': [{ channelId: 'group:123456789', provider: 'contract-p', model: 'contract-m' }],
	// proactive
	'proactive.activeHours': [9, 22],
	// #380 时间显示：enum 默认 auto，用 minute 走「精确到分钟」那条路径
	'proactive.timeDisplay': 'minute',
	'proactive.targets.masterCanonicalId': 'user:master2',
	'proactive.targets.masterPrivateChannelId': 'private:10001',
	'proactive.targets.selfGroupChannelIds': ['group:123456789'],
	// retrieval / embedding
	'embedding.baseURL': 'http://127.0.0.1:11434/v1',
	'embedding.apiKey': 'sk-contract-key',
	'embedding.model': 'text-embedding-contract',
	'retrieval.fusionMethod': 'linear',
	// rerank
	'rerank.baseURL': 'http://127.0.0.1:11435/v1',
	'rerank.apiKey': 'sk-rerank-contract-key',
	'rerank.model': 'bge-reranker-v2-m3',
};

/** 面板上只读、没有写端点的键：跳过写回环，但仍校验空配置回显 == schema 默认值。 */
const READ_ONLY = new Map([
	['embedding.timeoutMs', '设置页只读（/retrieval/config 不收这个键），没有写入路径'],
]);

/** 由别的专用端点管理、在另一个面里覆盖：本面跳过，避免把「另一个入口」误判成静默丢弃。 */
const COVERED_ELSEWHERE = new Map([
	['memory.weeklyAuto', '由 /memory/weekly/config 写、/memory/weekly/state 读（本文件「周记」面覆盖）'],
]);

/** 已知失败：当前确实写不进去的键。修好后这里会红，提醒删除。 */
const KNOWN_FAILS = new Map([]);

/**
 * 尚未接入本契约的顶层配置段 → 原因。**每一种都要有理由**，
 * 这样 schema 新增一个顶层段时这里会红，逼人决定「接入契约」还是「登记不覆盖」。
 * 已验证接进来的段：qq / masterQqUin / relay / proactive / embedding / retrieval / memory / memory.weeklyAuto / behavior / chatModels。
 */
const UNCOVERED_ROOTS = new Map([
	['dataDir', '建库之前就要读，不经 schema 生效；读回显见 /storage/state（服务态）'],
	['attachments', '设置页读回显走附件服务，尚未接入'],
	['lore', '世界书配置由 routes-worldinfo 管理，读回显是 worldBooks 服务态，尚未接入'],
	['update', '更新渠道由 /update/* 管理，读回显是 updater 服务态，尚未接入'],
	['backup', '备份设置读回显走 backup 服务态（如已备份时间），尚未接入'],
	['models', 'dict（按功能选模型），读回显是 llmRouter.resolve 结果，尚未接入'],
	['modelPrices', 'dict，只用于估价，设置页无独立保存链'],
	['llmBudget', '预算读数走 llmRouter.budgetConfig()，尚未接入'],
	['voice', '读回显走 voice 服务（voiceConfig / voice.state），尚未接入'],
	['stickers', '读回显走 stickers 服务态，尚未接入'],
	['images', '只在提示词里读，无独立设置页'],
	['slang', '读回显走 slang 服务态，尚未接入'],
	['tools', 'web 配置读回显走 webState()（含宿主可用性探测），尚未接入'],
	['onboarding', '一次性引导标记，无独立回显页'],
	['storage', '读回显走 storage 服务态（容量 / 留档），尚未接入'],
	['chatArchive', '读回显走 chatArchive 服务态，尚未接入'],
	['growth', '人格成长引擎读，无独立设置页'],
	['relationship', 'dict（关系阶段说法），无独立设置页'],
	['bili', '读回显走 biliState()（混入当日计数 / 浏览器状态），尚未接入'],
	['douyin', '读回显走 douyinState()（混入浏览器 / 登录态），尚未接入'],
	['sessions', 'workspacePath 经 /sessions/workspace 单独写，replyTarget 有独立校验；尚未接入'],
]);

/** 秘密：写进去不该明文回显，回显只给 has* 布尔；另断言原值真的落盘。 */
const SECRET_PATHS = new Set(['qq.accessToken', 'embedding.apiKey', 'rerank.apiKey']);

/** 建议用固定值（不要用默认值本身），否则「读不到 ⇒ 兜底默认」也会绿。 */
function representative(leaf) {
	const key = leaf.path.join('.');
	if (Object.hasOwn(SAMPLES, key)) return structuredClone(SAMPLES[key]);
	if (leaf.kind === 'boolean') return !leaf.defaultValue;
	if (leaf.kind === 'number') {
		const base = Number(leaf.defaultValue ?? 0);
		const step = Number.isInteger(base) ? 1 : 0.1;
		let value = Math.round((base + step) * 1000) / 1000;
		if (leaf.maxValue !== undefined && value > leaf.maxValue) value = Math.round((base - step) * 1000) / 1000;
		if (leaf.minValue !== undefined && value < leaf.minValue) value = Math.round((base + step) * 1000) / 1000;
		return value;
	}
	if (leaf.kind === 'enum') return leaf.options.find((x) => x !== leaf.defaultValue) ?? leaf.defaultValue;
	throw new Error(`schema 新增了键 "${key}"（kind=${leaf.kind}）但没有登记代表值：请在 SAMPLES 里补一行，或登记进 READ_ONLY / KNOWN_FAILS 并写原因`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. 面（surface）：一个设置页的「写端点 → 读端点」配对
// ─────────────────────────────────────────────────────────────────────────────
const nest = (parts, value) => (parts.length === 0 ? value : { [parts[0]]: nest(parts.slice(1), value) });

const SURFACES = [
	{
		name: 'QQ 接入（/channels/qq-config → /channels/state.qq）',
		roots: [['qq']],
		write: '/channels/qq-config',
		read: '/channels/state',
		body: (relPath, value) => nest(relPath, value),
		readValue: (state, relPath) => (relPath[0] === 'accessToken' ? state.qq.hasToken : getPath(state.qq, relPath)),
	},
	{
		name: '主人 QQ（/channels/qq-config → /channels/state.masterQqUin）',
		roots: [['masterQqUin']],
		write: '/channels/qq-config',
		read: '/channels/state',
		body: (_relPath, value) => ({ masterQqUin: value }),
		readValue: (state) => state.masterQqUin,
	},
	{
		name: '熟人传话（/relay/config → /life/state.relayConfig）',
		roots: [['relay']],
		write: '/relay/config',
		read: '/life/state',
		body: (relPath, value) => nest(relPath, value),
		readValue: (state, relPath) => getPath(state.relayConfig, relPath),
	},
	{
		name: '主动开口（/life/proactive-config → /life/state.proactiveConfig）',
		roots: [['proactive']],
		write: '/life/proactive-config',
		read: '/life/state',
		body: (relPath, value) => nest(relPath, value),
		readValue: (state, relPath) => getPath(state.proactiveConfig, relPath),
	},
	{
		name: '检索/嵌入（/retrieval/config → /retrieval/state.config）',
		roots: [['embedding'], ['retrieval']],
		write: '/retrieval/config',
		read: '/retrieval/state',
		body: (relPath, value) => {
			if (relPath[0] === 'tierWeights') return { tierWeights: { [relPath[1]]: value } };
			return { [relPath[0]]: value };
		},
		readValue: (state, relPath, fullPath) => {
			const key = fullPath.join('.');
			const map = {
				'embedding.enabled': () => state.config.enabled,
				'embedding.baseURL': () => state.config.baseURL,
				'embedding.model': () => state.config.model,
				'embedding.apiKey': () => state.config.hasApiKey,
				'embedding.timeoutMs': () => state.config.timeoutMs,
			};
			if (map[key]) return map[key]();
			if (fullPath[0] === 'retrieval') return getPath(state.config, relPath);
			throw new Error(`读端点没有登记映射：${key}`);
		},
	},
	{
		name: '重排（/retrieval/config → /retrieval/state.rerank）',
		roots: [['rerank']],
		write: '/retrieval/config',
		read: '/retrieval/state',
		body: (relPath, value) => ({ rerank: { [relPath[0]]: value } }),
		readValue: (state, relPath) => (relPath[0] === 'apiKey' ? state.rerank.hasApiKey : getPath(state.rerank, relPath)),
	},
	{
		name: '记忆整理（/memory/config → /memory/state）',
		roots: [['memory']],
		write: '/memory/config',
		read: '/memory/state',
		body: (relPath, value) => nest(relPath, value),
		readValue: (state, relPath) => getPath(state, relPath),
	},
	{
		name: '周记（/memory/weekly/config → /memory/weekly/state.enabled）',
		roots: [['memory', 'weeklyAuto']],
		write: '/memory/weekly/config',
		read: '/memory/weekly/state',
		body: (_relPath, value) => ({ enabled: value }),
		readValue: (state) => state.enabled,
	},
	{
		name: '习惯（/behavior/config → /behavior/state.config）',
		roots: [['behavior']],
		write: '/behavior/config',
		read: '/behavior/state',
		body: (relPath, value) => nest(relPath, value),
		readValue: (state, relPath) => getPath(state.config, relPath),
	},
	{
		name: '按聊天选模型（/chat-models/config → /behavior/state.chatModels.config）',
		roots: [['chatModels']],
		write: '/chat-models/config',
		read: '/behavior/state',
		body: (relPath, value) => nest(relPath, value),
		readValue: (state, relPath) => getPath(state.chatModels.config, relPath),
	},
];

/** 面里的每个叶子：附带相对路径（去掉面自己的根前缀）。 */
function leavesOfSurface(surface) {
	const out = [];
	for (const root of surface.roots) {
		const node = schemaNodeAt(root);
		assert(node, `schema 里没有面根：${root.join('.')}`);
		const collected = [];
		collectLeaves(node, root, collected);
		for (const leaf of collected) out.push({ ...leaf, fullPath: leaf.path, root, relPath: leaf.path.slice(root.length) });
	}
	return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. 真路由 + 真配置文件
// ─────────────────────────────────────────────────────────────────────────────
const db = openDatabase();

let currentConfig = deepMerge(schemaDefaults, loadConfigFile());
const getConfig = () => currentConfig;
const saveConfig = (patch) => {
	saveConfigFile(patch);
	currentConfig = deepMerge(schemaDefaults, loadConfigFile());
};
const storedConfig = () => {
	const r = readConfigFile();
	assert.equal(r.ok, true, `配置文件读不回来：${r.error}`);
	return r.value;
};

const deps = {
	db,
	clock: { getRoleDateParts: () => ({ dateStr: '2030-01-01' }), now: () => 1000 },
	embedder: {},
	worker: { coverageSnapshot: () => ({}) },
	life: {
		browseState: () => ({ count: 0 }),
		stateSnapshot: () => ({ proactiveConfig: getConfig().proactive ?? {}, relayConfig: getConfig().relay ?? {} }),
	},
	getConfig,
	saveConfig,
	log: () => {},
	gateway: { workspacePath: () => '/ws', listWorkspaces: () => [], isPaused: () => false },
	channel: { status: () => ({ connected: true }), restart() {} },
	bili: { status: () => ({ loggedIn: false }), restart() {} },
	biliClient: null,
	browser: null,
	biliSocial: null,
	douyin: { status: () => ({ running: false }) },
	douyinHost: { browsers: [], status: () => ({ state: 'stopped' }) },
	douyinBrowser: null,
	douyinSocial: null,
	weekly: { state: () => ({ ok: true, enabled: getConfig().memory?.weeklyAuto === true }) },
};

let handler = null;
registerRoutes({ effect: (fn) => { fn(); }, webServer: { register: (o) => { handler = o.handler; } } }, deps);
assert.equal(typeof handler, 'function', 'registerRoutes 没挂上 handler');

const { Readable } = await import('node:stream');

async function call(path, method = 'GET', body = null) {
	let out = '';
	const req = new Readable({
		read() {
			this.push(body === null ? null : JSON.stringify(body));
			if (body !== null) this.push(null);
		},
	});
	req.url = `/api/plugins/fish-soul${path}`;
	req.method = method;
	req.headers = {};
	const res = { writeHead: () => {}, end: (text) => { out = text; } };
	await handler(req, res);
	return JSON.parse(out);
}

const get = (path) => call(path, 'GET');
const post = (path, body) => call(path, 'POST', body);

// ─────────────────────────────────────────────────────────────────────────────
// 5. ① 空配置回显 == schema 默认值（#252 ③：面板显示的数必须是生效的数）
// ─────────────────────────────────────────────────────────────────────────────
{
	let checked = 0;
	for (const surface of SURFACES) {
		const state = await get(surface.read);
		for (const leaf of leavesOfSurface(surface)) {
			const key = leaf.fullPath.join('.');
			if (COVERED_ELSEWHERE.has(key)) continue;
			const got = surface.readValue(state, leaf.relPath, leaf.fullPath);
			if (SECRET_PATHS.has(key)) {
				assert.equal(got, false, `${key}：空配置时回显应表示「没有值」，实际 ${JSON.stringify(got)}`);
			} else {
				assert.deepEqual(got, leaf.defaultValue, `${key}：空配置回显 ${JSON.stringify(got)} ≠ schema 默认 ${JSON.stringify(leaf.defaultValue)}（面板显示的数不是生效的数）`);
			}
			checked += 1;
		}
	}
	// #252 ③ 的精确形状：三层权重默认必须是引擎默认，不是 1/1/1
	const state = await get('/retrieval/state');
	assert.deepEqual(state.config.tierWeights, { recent: 1.1, longTerm: 1.2, weekly: 0.9 }, `分层权重默认值必须是引擎默认 1.1/1.2/0.9，实际 ${JSON.stringify(state.config.tierWeights)}`);
	ok(`空配置回显 == schema 默认值（${checked} 个键；tierWeights 默认 1.1/1.2/0.9）`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. ② 逐键：合法代表值 → 写入 → 读回 == 写入（秘密只认 has* + 落盘）
// ─────────────────────────────────────────────────────────────────────────────
let roundTrips = 0;
let readOnly = 0;
let knownFails = 0;
const knownFailKeys = new Set();
for (const surface of SURFACES) {
	for (const leaf of leavesOfSurface(surface)) {
		const fullPath = leaf.fullPath;
		const key = fullPath.join('.');
		if (COVERED_ELSEWHERE.has(key)) continue;

		const value = representative(leaf);

		if (READ_ONLY.has(key)) { readOnly += 1; continue; }

		// 前提：代表值必须和默认值不同，否则「读不到 ⇒ 兜底默认」也会绿（config-shape-contract 踩过）
		if (!SECRET_PATHS.has(key)) {
			assert.notDeepEqual(value, leaf.defaultValue, `${key}：代表值不能等于默认值，否则这条断言是空的`);
		}

		const res = await post(surface.write, surface.body(leaf.relPath, value));
		const state = await get(surface.read);
		const echoed = surface.readValue(state, leaf.relPath, leaf.fullPath);

		if (KNOWN_FAILS.has(key)) {
			knownFailKeys.add(key);
			assert.equal(res.ok, true, `${key}：已知失败项仍应保存成功，实际 ${JSON.stringify(res)}`);
			if (JSON.stringify(echoed) !== JSON.stringify(value)) {
				knownFails += 1;
				continue; // 如登记所述：写进去读不回来，保持现状
			}
			assert.fail(`${key} 现在能正确回显了（${JSON.stringify(echoed)}）—— 请从 KNOWN_FAILS 移除这条登记`);
		}

		assert.equal(res.ok, true, `${key}：保存应成功，实际 ${JSON.stringify(res)}`);
		const stored = getPath(storedConfig(), fullPath);
		if (SECRET_PATHS.has(key)) {
			assert.equal(echoed, true, `${key}：写非空值后读端点应表示「有值」，实际 ${JSON.stringify(echoed)}`);
			assert.equal(stored, value, `${key}：原值应落盘但不明文回显`);
			const maskedKey = fullPath[0] === 'qq' ? state.qq.tokenMasked : state.config.apiKeyMasked;
			assert.notEqual(maskedKey, value, `${key}：读端点不能把秘密明文回显`);
		} else {
			assert.deepEqual(echoed, value, `${key}：写入 ${JSON.stringify(value)}，读回 ${JSON.stringify(echoed)}（写进去读不回来 / 读到不是生效值）`);
			assert.deepEqual(stored, value, `${key}：配置文件里存的不是写入值（存了 ${JSON.stringify(stored)}）`);
		}
		roundTrips += 1;
	}
}
ok(`逐键保存 → 回显一致（${roundTrips} 个键；只读跳过 ${readOnly} 个；已知失败 ${knownFails} 个：${[...knownFailKeys].join(', ') || '无'}）`);

{
	// chatModels 的 schema 用 any 声明（选择值是运行时提供方 / 模型 ID），但落盘前必须归一：
	// 非对象 / 空 ID 的选择归一成 null，非法 channelId 的逐聊天覆盖整条丢掉，不能原样存进去。
	const res = await post('/chat-models/config', {
		private: 'junk',
		group: { provider: '', model: '' },
		overrides: [
			{ channelId: 'bogus', provider: 'p', model: 'm' },
			{ channelId: 'group:123456789', provider: 'p', model: 'm' },
		],
	});
	assert.equal(res.ok, true, `非法形状的 chatModels 应被归一而不是报错，实际 ${JSON.stringify(res)}`);
	const state = await get('/behavior/state');
	assert.equal(state.chatModels.config.private, null, `非对象选择必须归一为 null，实际 ${JSON.stringify(state.chatModels.config.private)}`);
	assert.equal(state.chatModels.config.group, null, `空提供方 / 模型必须归一为 null，实际 ${JSON.stringify(state.chatModels.config.group)}`);
	assert.deepEqual(state.chatModels.config.overrides, [{ channelId: 'group:123456789', provider: 'p', model: 'm' }], `非法 channelId 的覆盖必须丢掉，实际 ${JSON.stringify(state.chatModels.config.overrides)}`);
	// 读端点本身也会走 chatModelsConfig()，所以必须再断言落盘值 —— 否则「写原样、读归一」也能骗过上面三条
	assert.deepEqual(getPath(storedConfig(), ['chatModels']), {
		private: null,
		group: null,
		overrides: [{ channelId: 'group:123456789', provider: 'p', model: 'm' }],
	}, `非法形状必须归一后再落盘，实际 ${JSON.stringify(getPath(storedConfig(), ['chatModels']))}`);
	ok('chatModels 非法形状：明确归一，不原样落盘');
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. ③ 枚举 / 白名单：非法值必须拒绝或明确归一，不许 200 + 静默丢弃
// ─────────────────────────────────────────────────────────────────────────────
{
	// 枚举：先设成 steer，再写非法值。归一（→ followup）可接受；静默保留旧值 steer 就是 #301 的原病。
	await post('/channels/qq-config', { deliveryMode: 'steer' });
	const bad = await post('/channels/qq-config', { deliveryMode: 'bogus-mode' });
	const state = await get('/channels/state');
	if (bad.ok === false) {
		assert.match(String(bad.error), /deliveryMode|投递/, '拒绝时要说明是哪个字段');
	} else {
		assert.equal(state.qq.deliveryMode, 'followup', `非法枚举必须明确归一为 followup（静默保留旧值 steer 就是静默丢弃），实际 ${JSON.stringify(state.qq.deliveryMode)}`);
	}
	ok('枚举非法值：拒绝或明确归一，不静默丢弃');
}
{
	// #380 时间显示三档：先存 date，再写非法值。拒绝（说明字段）或归一到 auto 都可接受；
	// 静默保留旧值 date 就是 #301 那种「200 但没生效」。
	await post('/life/proactive-config', { timeDisplay: 'date' });
	const bad = await post('/life/proactive-config', { timeDisplay: 'bogus' });
	const state = await get('/life/state');
	if (bad.ok === false) {
		assert.match(String(bad.error), /timeDisplay|时间/, '拒绝时要说明是哪个字段');
		assert.equal(state.proactiveConfig.timeDisplay, 'date', '被拒时不能改动已存值');
	} else {
		assert.equal(state.proactiveConfig.timeDisplay, 'auto', `非法枚举必须明确归一为 auto，实际 ${JSON.stringify(state.proactiveConfig.timeDisplay)}`);
	}
	ok('#380 时间显示非法枚举：拒绝或明确归一，不静默丢弃');
}
{
	// #380 回归：旧配置里 timeDisplay 被手改成非法值时，保存无关字段不能跟着失败。
	// 读取现值时非法旧值归一为 auto；body 明确提交非法值仍然拒绝且不写盘。
	saveConfig({ proactive: { timeDisplay: 'bogus' } });
	const unrelated = await post('/life/proactive-config', { dailyMaxCount: 12 });
	assert.equal(unrelated.ok, true, `旧值非法时保存无关字段也应成功，实际 ${JSON.stringify(unrelated)}`);
	assert.equal((await get('/life/state')).proactiveConfig.timeDisplay, 'auto', '非法旧值读取时应归一为 auto');
	assert.equal(getPath(storedConfig(), ['proactive', 'timeDisplay']), 'auto', '归一后的 auto 应落盘，不能把 bogus 留着');
	const before = JSON.stringify(storedConfig().proactive ?? {});
	const rejected = await post('/life/proactive-config', { timeDisplay: 'bogus' });
	assert.equal(rejected.ok, false, 'body 明确提交非法 timeDisplay 必须拒绝');
	assert.equal(JSON.stringify(storedConfig().proactive ?? {}), before, '被拒时不能改动已存配置');
	assert.equal((await get('/life/state')).proactiveConfig.timeDisplay, 'auto', '被拒时不能改动已存值');
	ok('#380 旧配置非法值：无关字段照常保存；body 非法值仍拒绝且不写盘');
}
{
	// 白名单：混入非法项必须整批拒，且不改动已存配置（不做「能用的留下」的部分成功）
	await post('/channels/qq-config', { groupAllowList: ['123456789'] });
	const before = JSON.stringify(storedConfig().qq?.groupAllowList ?? []);
	const bad = await post('/channels/qq-config', { groupAllowList: ['123456789', '不是群号'] });
	assert.equal(bad.ok, false, `群白名单混入非法项必须整批拒绝，实际 ${JSON.stringify(bad)}`);
	assert.equal(JSON.stringify(storedConfig().qq?.groupAllowList ?? []), before, '被拒时不能改动已存白名单');

	await post('/relay/config', { enabled: true, allowList: ['qq:10001'], perDay: 5 });
	const beforeRelay = JSON.stringify(storedConfig().relay?.allowList ?? []);
	const badRelay = await post('/relay/config', { enabled: true, allowList: ['qq:10001', '乱写'], perDay: 5 });
	assert.equal(badRelay.ok, false, `传话白名单混入非法项必须整批拒绝，实际 ${JSON.stringify(badRelay)}`);
	assert.equal(JSON.stringify(storedConfig().relay?.allowList ?? []), beforeRelay, '被拒时不能改动已存白名单');
	ok('白名单非法项：整批拒绝且不改动配置（无静默部分成功）');
}
{
	// 合法白名单必须一条不少地回显（#301 形状：传 5 条只落 2 条）
	const list = ['qq:10001', 'bili:555', 'douyin:770'];
	const res = await post('/relay/config', { enabled: true, allowList: list, perDay: 5 });
	assert.equal(res.ok, true, `合法白名单应保存成功，实际 ${JSON.stringify(res)}`);
	const state = await get('/life/state');
	assert.deepEqual(state.relayConfig.allowList, list, `写 ${list.length} 条必须原样读回，实际 ${JSON.stringify(state.relayConfig.allowList)}`);
	ok('合法白名单：全部保留并回显');
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. ④ 数值夹范围：越界写入后，读回 / 落盘都必须是夹过的值
// ─────────────────────────────────────────────────────────────────────────────
async function expectClamp({ name, path, write, read, body, getValue, expected }) {
	const res = await post(write, body);
	assert.equal(res.ok, true, `${name}：保存应成功，实际 ${JSON.stringify(res)}`);
	const state = await get(read);
	const got = getValue(state);
	assert.deepEqual(got, expected, `${name}：越界写入后回显应为 ${JSON.stringify(expected)}，实际 ${JSON.stringify(got)}（存的是不是生效值？）`);
	const stored = getPath(storedConfig(), path);
	assert.deepEqual(stored, expected, `${name}：越界写入后落盘也应为 ${JSON.stringify(expected)}，实际 ${JSON.stringify(stored)}`);
}

await expectClamp({ name: 'qq.followUpCount 上限', path: ['qq', 'followUpCount'], write: '/channels/qq-config', read: '/channels/state', body: { followUpCount: 999 }, getValue: (s) => s.qq.followUpCount, expected: 20 });
await expectClamp({ name: 'qq.followUpCount 下限', path: ['qq', 'followUpCount'], write: '/channels/qq-config', read: '/channels/state', body: { followUpCount: -5 }, getValue: (s) => s.qq.followUpCount, expected: 0 });
await expectClamp({ name: 'qq.followUpCount 取整', path: ['qq', 'followUpCount'], write: '/channels/qq-config', read: '/channels/state', body: { followUpCount: 4.9 }, getValue: (s) => s.qq.followUpCount, expected: 4 });
await expectClamp({ name: 'qq.replyWindowMinutes 下限（0 不能当无限）', path: ['qq', 'replyWindowMinutes'], write: '/channels/qq-config', read: '/channels/state', body: { replyWindowMinutes: 0 }, getValue: (s) => s.qq.replyWindowMinutes, expected: 1 });
await expectClamp({ name: 'qq.replyWindowMinutes 上限', path: ['qq', 'replyWindowMinutes'], write: '/channels/qq-config', read: '/channels/state', body: { replyWindowMinutes: 99999 }, getValue: (s) => s.qq.replyWindowMinutes, expected: 1440 });
await expectClamp({ name: 'qq.batchMs 下限', path: ['qq', 'batchMs'], write: '/channels/qq-config', read: '/channels/state', body: { batchMs: -1 }, getValue: (s) => s.qq.batchMs, expected: 0 });
await expectClamp({ name: 'retrieval.tierWeights 夹 0.1~2', path: ['retrieval', 'tierWeights'], write: '/retrieval/config', read: '/retrieval/state', body: { tierWeights: { recent: 99, longTerm: -5, weekly: 7 } }, getValue: (s) => s.config.tierWeights, expected: { recent: 2, longTerm: 0.1, weekly: 2 } });
await expectClamp({ name: 'memory.idleMinutes 上限', path: ['memory', 'idleMinutes'], write: '/memory/config', read: '/memory/state', body: { idleMinutes: 9999 }, getValue: (s) => s.idleMinutes, expected: 240 });
await expectClamp({ name: 'memory.maxLines 上限', path: ['memory', 'maxLines'], write: '/memory/config', read: '/memory/state', body: { maxLines: 999 }, getValue: (s) => s.maxLines, expected: 80 });
await expectClamp({ name: 'proactive.shareMaxPerDay 上限', path: ['proactive', 'shareMaxPerDay'], write: '/life/proactive-config', read: '/life/state', body: { shareMaxPerDay: 99 }, getValue: (s) => s.proactiveConfig.shareMaxPerDay, expected: 20 });
await expectClamp({ name: 'proactive.dailyMaxCount 上限', path: ['proactive', 'dailyMaxCount'], write: '/life/proactive-config', read: '/life/state', body: { dailyMaxCount: 999 }, getValue: (s) => s.proactiveConfig.dailyMaxCount, expected: 50 });
ok('越界写入：回显与落盘都是夹过后的生效值');

// ─────────────────────────────────────────────────────────────────────────────
// 9. 覆盖边界：schema 里每个键要么被某个面覆盖，要么登记了「为什么没覆盖」
// ─────────────────────────────────────────────────────────────────────────────
{
	const covered = new Set();
	for (const surface of SURFACES) for (const leaf of leavesOfSurface(surface)) covered.add(leaf.fullPath.join('.'));
	const missing = schemaLeaves.filter((leaf) => !covered.has(leaf.path.join('.')));
	for (const leaf of missing) {
		const key = leaf.path.join('.');
		const top = leaf.path[0];
		assert(UNCOVERED_ROOTS.has(top) || UNCOVERED_ROOTS.has(key),
			`schema 键 ${key} 既没有被任何一个契约面覆盖，也没有在 UNCOVERED_ROOTS 里登记原因。\n` +
			`  接入：在 SURFACES 里加一个「写端点 → 读端点」面，并给键补代表值；\n` +
			`  不接入：在 UNCOVERED_ROOTS 里补一行原因。`);
	}
	ok(`覆盖边界有据：${covered.size} 个键已接入契约；${missing.length} 个键登记了未覆盖原因（${UNCOVERED_ROOTS.size} 个顶层段）`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. 已知失败清单必须仍然「真失败」—— 修好了要提醒删登记
// ─────────────────────────────────────────────────────────────────────────────
for (const [key, reason] of KNOWN_FAILS) {
	assert(knownFailKeys.has(key), `KNOWN_FAILS 里的 ${key} 没有被通用回环跑到（面/键名写错了？）`);
	console.warn(`⚠️ 已知失败：${key} —— ${reason}`);
}

console.log(`\nconfig-echo-contract ok（${schemaLeaves.length} 个 schema 键；${SURFACES.length} 个设置面）`);