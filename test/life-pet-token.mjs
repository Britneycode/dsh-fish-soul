// 桌面宠物互通令牌（tools.desktopPetToken）：/life/context、/life/interaction 的共享密钥闸。
//
// token 为空（默认）= 互通端点关闭，一律 401；
// token 非空 = 必须带 `Authorization: Bearer <token>`，不符 401。
// 为什么要有这个闸：sameOrigin 只认浏览器头（sec-fetch-site），桌宠端 / curl 这类
// 同机进程不带那个头一律放行 —— 没这道闸时同机任意进程可白嫖人格 / 画像 / 记忆，
// 还能伪造主人互动写记忆。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { registerRoutes, mountApiGate } from '../lib/routes.js';
import { LifeEngine } from '../lib/life.js';

const NOW = 1700000000000;
const TOKEN = 'pet-token-test-123';

/** 与 life-context-interaction.mjs 同款 harness，唯一差别：config 可变 + saveConfig 真落（内存版）。 */
function makeHarness(initialConfig = {}) {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE person (
			canonical_id TEXT PRIMARY KEY,
			display_name TEXT,
			relation_stage TEXT,
			interaction_count INTEGER DEFAULT 0,
			first_seen_at INTEGER,
			last_seen_at INTEGER
		);
		CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
		CREATE TABLE memory (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			character_id TEXT, owner_id TEXT, channel TEXT, channel_id TEXT,
			kind TEXT, content TEXT, keywords TEXT,
			importance INTEGER DEFAULT 1, emotion INTEGER DEFAULT 0,
			source_session TEXT, created_at INTEGER, updated_at INTEGER,
			status TEXT DEFAULT 'active', valid_to INTEGER, expires_at INTEGER,
			evidence TEXT, visibility TEXT, about TEXT
		);
	`);

	const life = Object.create(LifeEngine.prototype);
	life.clock = { now: () => NOW };
	life.lastInteractionVirtualMs = new Map();
	life.lastAnyInteractionVirtualMs = 111;
	life.lastAnyInteractionRealMs = 222;
	life.dreamControllers = new Map();
	life.log = () => {};
	life.stateSnapshot = () => ({ today: { dailyMoodTone: '慵懒' }, clock: {}, proactiveConfig: {} });

	// 可变 config：saveConfig 做深合并（与宿主真行为一致的最小子集 —— tools 要按键合并，不能整棵替换）
	let config = structuredClone(initialConfig);
	const merge = (cur, patch) => {
		for (const [k, v] of Object.entries(patch ?? {})) {
			if (v !== null && typeof v === 'object' && !Array.isArray(v)) cur[k] = merge(cur[k] ?? {}, v);
			else cur[k] = v;
		}
		return cur;
	};
	const saveConfig = (patch) => { config = merge(config, patch); };

	let handler = null;
	registerRoutes({}, {
		db, clock: { now: () => NOW }, worker: null, life,
		persona: { name: 'feiyu', anchor: '锚', routine: '日常', staticText: '鱼鱼。' },
		getConfig: () => config, saveConfig, log: () => {},
		gate: { ready: (h) => { handler = h; } },
	});
	assert.ok(handler, 'gate 应捕获到真实 handler');

	const call = async (method, path, body, headers = {}) => {
		let code = 0, payload = null;
		const req = body === undefined ? Readable.from([]) : Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
		req.method = method;
		req.url = `/api/plugins/fish-soul${path}`;
		req.headers = headers;
		const res = { writeHead(c) { code = c; }, end(s) { try { payload = JSON.parse(String(s)); } catch { payload = null; } } };
		await handler(req, res);
		return { code, payload };
	};

	const bearer = (t) => ({ authorization: `Bearer ${t}` });
	return { call, bearer, getConfig: () => config };
}

// ── ① 空 token（默认）= 互通关闭：两个端点一律 401，且不写任何状态 ──
{
	const { call, bearer } = makeHarness(); // 没配 tools —— getConfig() 返回没有 tools 的对象也不能炸
	const ctx = await call('GET', '/life/context');
	assert.equal(ctx.code, 401, '空 token 时 /life/context 必须拒绝');
	assert.equal(ctx.payload.ok, false);
	assert.equal(ctx.payload.memories, undefined, '拒绝时不得返回记忆');
	const empty = await call('GET', '/life/context', undefined, bearer(''));
	assert.equal(empty.code, 401, '空 token 时空 Bearer 也必须拒绝');
	const act = await call('POST', '/life/interaction', { type: 'chat', petId: 'main', text: '伪造互动' });
	assert.equal(act.code, 401, '空 token 时 /life/interaction 必须拒绝');
	assert.equal(act.payload.ok, false);
	console.log('  ✓ 空 token：两个端点默认关闭');
}

// ── ② 配置非空 token 后：无头 401 / 错 token 401 / 对 token 200 ──
{
	const { call, bearer } = makeHarness({ tools: { desktopPetToken: TOKEN } });

	const noHeadCtx = await call('GET', '/life/context');
	assert.equal(noHeadCtx.code, 401, '无 Authorization 头必须 401');
	assert.deepEqual(noHeadCtx.payload, { ok: false, error: 'unauthorized' });
	const noHeadAct = await call('POST', '/life/interaction', { type: 'click' });
	assert.equal(noHeadAct.code, 401, 'POST 无头也必须 401（sameOrigin 之外追加，不是替换）');
	assert.deepEqual(noHeadAct.payload, { ok: false, error: 'unauthorized' });

	const wrongCtx = await call('GET', '/life/context', undefined, bearer('wrong-token'));
	assert.equal(wrongCtx.code, 401, '错 token 必须 401');
	const sameLenWrong = 'pet-token-test-124';
	assert.equal(sameLenWrong.length, TOKEN.length);
	const sameLenCtx = await call('GET', '/life/context', undefined, bearer(sameLenWrong));
	assert.equal(sameLenCtx.code, 401, '等长错 token 必须 401（timingSafeEqual 等长路径）');
	const wrongAct = await call('POST', '/life/interaction', { type: 'click' }, bearer('wrong-token'));
	assert.equal(wrongAct.code, 401, 'POST 错 token 也必须 401');
	const sameLenAct = await call('POST', '/life/interaction', { type: 'click' }, bearer(sameLenWrong));
	assert.equal(sameLenAct.code, 401, 'POST 等长错 token 也必须 401');

	const okCtx = await call('GET', '/life/context', undefined, bearer(TOKEN));
	assert.equal(okCtx.code, 200, 'Bearer 正确 token 必须 200');
	assert.equal(okCtx.payload.ok, true);
	const okAct = await call('POST', '/life/interaction', { type: 'click', petId: 'main' }, bearer(TOKEN));
	assert.equal(okAct.code, 200, 'POST Bearer 正确 token 必须 200');
	assert.equal(okAct.payload.ok, true);
	console.log('  ✓ 非空 token：无头 401 / 错 token 401 / Bearer 正确 200');
}

// ── ③ POST /desktop/pet-token：generate 当次返回一次明文并落配置，revoke 后回到无需鉴权 ──
{
	const { call, bearer, getConfig } = makeHarness();

	const gen = await call('POST', '/desktop/pet-token', { action: 'generate' });
	assert.equal(gen.code, 200);
	assert.equal(gen.payload.ok, true);
	assert.equal(gen.payload.hasToken, true);
	assert.equal(typeof gen.payload.token, 'string', 'generate 当次必须返回一次明文（用户要复制给桌宠端）');
	assert.ok(gen.payload.token.length >= 32, '明文 token 太短不像 randomBytes(24)');
	assert.ok(gen.payload.tokenMasked.includes('•'), 'masked 必须打码');
	assert.ok(!gen.payload.tokenMasked.includes(gen.payload.token), 'masked 不得含明文');
	assert.equal(getConfig().tools.desktopPetToken, gen.payload.token, '生成的 token 必须真落进配置');

	// 落配置后闸立即生效：无头 401，带新 token 200
	const locked = await call('GET', '/life/context');
	assert.equal(locked.code, 401, 'generate 之后无头必须立刻 401');
	const opened = await call('GET', '/life/context', undefined, bearer(gen.payload.token));
	assert.equal(opened.code, 200, 'generate 的明文 token 必须能直接打通');

	// 再 generate 一次 = 换 token：旧 token 失效
	const regen = await call('POST', '/desktop/pet-token', { action: 'generate' });
	assert.equal(regen.code, 200);
	assert.notEqual(regen.payload.token, gen.payload.token, '重新生成必须换 token');
	const stale = await call('GET', '/life/context', undefined, bearer(gen.payload.token));
	assert.equal(stale.code, 401, '旧 token 重新生成后必须失效');

	// revoke：置空 → 互通关闭
	const rev = await call('POST', '/desktop/pet-token', { action: 'revoke' });
	assert.equal(rev.code, 200);
	assert.equal(rev.payload.hasToken, false);
	assert.equal(rev.payload.token, undefined, 'revoke 不得返回明文');
	assert.equal(getConfig().tools.desktopPetToken, '', 'revoke 必须把配置置空');
	const closed = await call('GET', '/life/context', undefined, bearer(regen.payload.token));
	assert.equal(closed.code, 401, 'revoke 之后旧令牌失效且端点关闭');
	const anon = await call('GET', '/life/context');
	assert.equal(anon.code, 401, 'revoke 之后不得回到匿名访问');

	// 管理端点自己的护栏：sameOrigin + 未知 action
	const cross = await call('POST', '/desktop/pet-token', { action: 'generate' }, { 'sec-fetch-site': 'cross-site' });
	assert.equal(cross.code, 403, '跨源必须 403（CSRF 防线）');
	const bad = await call('POST', '/desktop/pet-token', { action: 'peek' });
	assert.equal(bad.code, 400, '未知 action 必须 400');
	console.log('  ✓ /desktop/pet-token：generate 一次明文 + 落配置即生效 + 重作换 token + revoke 关闭');
}

// ── ④ /models/state 暴露 desktopPet { hasToken, tokenMasked }（面板渲染依据；不含明文）──
{
	// routes-v07 的 /models/state 要 llmRouter 才走得到；这里直接调 handleV07Route 的最小桩
	const { handleV07Route } = await import('../lib/routes-v07.js');
	const v07 = async (config) => {
		let code = 0, payload = null;
		const send = (c, p) => { code = c; payload = p; };
		const llmRouter = {
			providers: () => [], models: async () => [], resolve: async () => null,
			hostDefault: () => null, usage: () => ({}), lastError: '',
			modelStatus: () => ({}), budgetConfig: () => ({}), todayUsage: () => ({}),
		};
		const handled = await handleV07Route({
			method: 'GET', path: '/models/state', url: new URL('http://x/models/state'),
			req: { headers: {} }, res: null, send,
			readBody: async () => '', sameOrigin: () => true,
			deps: { getConfig: () => config, llmRouter },
		});
		assert.equal(handled, true, '/models/state 应被 v07 处理');
		assert.equal(code, 200);
		return payload;
	};

	const empty = await v07({});
	assert.deepEqual(empty.desktopPet, { hasToken: false, tokenMasked: '' }, '未配置时 hasToken=false');
	assert.ok(!('token' in empty.desktopPet), 'state 不得泄露明文 token');

	const conf = await v07({ tools: { desktopPetToken: TOKEN } });
	assert.equal(conf.desktopPet.hasToken, true);
	assert.ok(conf.desktopPet.tokenMasked.includes('•'), 'masked 必须打码');
	assert.ok(!conf.desktopPet.tokenMasked.includes(TOKEN), 'state 不得泄露明文 token');
	console.log('  ✓ /models/state：desktopPet 只给 hasToken + masked，不明文');
}

// ── ⑤ DSH 0.3.0+ webServer 路由鉴权策略：/life/context 与 /life/interaction 放行匿名进入 lifeAuthed，其余路由 required ──
{
	const routes = [];
	const fakeCtx = { effect: (fn) => fn(), webServer: { register: (r) => { routes.push(r); return () => {}; } } };
	mountApiGate(fakeCtx, () => {});
	registerRoutes(fakeCtx, { getConfig: () => ({}), saveConfig: () => {}, log: () => {} });
	assert.equal(routes.length, 2, 'mountApiGate 与无 gate 的 registerRoutes 都必须注册 prefix 路由');
	for (const route of routes) {
		assert.equal(typeof route.auth, 'function', '必须传 auth 选择器覆盖 DSH 0.3.0 默认 required');
		assert.equal(route.auth({ method: 'GET', url: new URL('http://127.0.0.1/api/plugins/fish-soul/life/context') }), 'anonymous');
		assert.equal(route.auth({ method: 'GET', url: new URL('http://127.0.0.1/api/plugins/fish-soul/life/context?x=1') }), 'anonymous');
		assert.equal(route.auth({ method: 'POST', url: new URL('http://127.0.0.1/api/plugins/fish-soul/life/interaction') }), 'anonymous');
		assert.equal(route.auth({ method: 'POST', url: new URL('http://127.0.0.1/api/plugins/fish-soul/life/context') }), 'required');
		assert.equal(route.auth({ method: 'GET', url: new URL('http://127.0.0.1/api/plugins/fish-soul/life/interaction') }), 'required');
		assert.equal(route.auth({ method: 'POST', url: new URL('http://127.0.0.1/api/plugins/fish-soul/desktop/pet-token') }), 'required');
		assert.equal(route.auth({ method: 'GET', url: new URL('http://127.0.0.1/api/plugins/fish-soul/models/state') }), 'required');
		assert.equal(route.auth({ method: 'POST', url: new URL('http://127.0.0.1/api/plugins/fish-soul/update/apply') }), 'required');
		assert.equal(route.auth({ method: 'GET', url: new URL('http://127.0.0.1/api/plugins/fish-soul/life/context/extra') }), 'required');
	}
	console.log('  ✓ webServer auth：仅 /life/context 与 /life/interaction 放行匿名，管理路由保持 required');
}

console.log('✓ 桌面宠物互通令牌：空 token 关闭 / 非空 Bearer 闸 / generate-revoke 管理 / state 暴露');
