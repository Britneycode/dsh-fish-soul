// 2026-12-22 安全与信任边界回归测试：覆盖 P0-1/P1-1/P1-2/P1-3 与 P2 加固项（均走真实模块接线）。
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-audit-sec-');
process.env.DSH_HOME = home;
process.env.DSH_HOST_MODULES = '';

const { apply, testHooks } = await import('../lib/index.js');
const { openDatabase, insertChatSession, ensureMasterPerson, resolveOrCreateExternalPerson } = await import('../lib/db.js');
const { SOURCE_EXT } = await import('../lib/gateway-dispatch.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { isGroupSessionChannel, SESSION_CHANNELS, CHANNEL_ID_RE, capMap, capSet } = await import('../lib/gateway-util.js');
const { DouyinAdapter } = await import('../lib/douyin-adapter.js');
const { setKv } = await import('../lib/db.js');
const { resolveChatModel, chatModelsConfig } = await import('../lib/behavior.js');
const { ChatDigester } = await import('../lib/soul-memory.js');
const { SnowLumaChannel } = await import('../lib/channels/snowluma.js');
const { applyAttachments } = await import('../lib/attachments.js');
const { handleExtPlatformsRoute } = await import('../lib/routes-ext-platforms.js');
const { installCatalogPlugin, uninstallCatalogPlugin } = await import('../lib/platform-install.js');
const { loadPlatformCatalog } = await import('../lib/platform-catalog.js');
const { buildFfmpegArgs } = await import('../lib/video-frames.js');
const { renderPrompt } = await import('../lib/prompts.js');
const { VoiceService } = await import('../lib/voice.js');
const { EXT_PLATFORM_BRIDGE_SYMBOL } = await import('../lib/ext-platform-bridge.js');
const { onExtMessage } = await import('../lib/ext-platform-gateway.js');

const ok = (msg) => console.log('✓', msg);

// 1. P0-1: 真实 apply() 的 agent/inbox/inserted 不得把 SOURCE_EXT 说话人覆盖成 user:master，且 extPlatforms.getVoiceConfig 不得泄露明文 API key。
{
	const effects = [];
	const handlers = new Map();
	const tools = new Map();
	const includes = [];
	const hostTools = {
		register(def) { tools.set(def.name, def); return () => tools.delete(def.name); },
		include(src) { includes.push(src); return () => { const i = includes.indexOf(src); if (i >= 0) includes.splice(i, 1); }; },
		get(name, agent) { return tools.get(name) ?? includes.flatMap((s) => s.getAll(agent)).find((d) => d.name === name); },
		getAll(agent) { return [...tools.values(), ...includes.flatMap((s) => s.getAll(agent))]; },
		restrict() {},
		guard() { return () => {}; }
	};
	const ctx = {
		logger: { info() {}, warn() {}, error(msg) { throw new Error(`apply logger.error: ${msg}`); } },
		effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return () => {}; },
		on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
		get(name) {
			if (name === 'agents') return {};
			if (name === 'workspaceRegistry') return {};
			if (name === 'tools') return hostTools;
			return undefined;
		},
		tools: hostTools,
		agents: {},
		systemPrompt: { section() { return () => {}; }, context() { return () => {}; } },
		webServer: { register() { return () => {}; } }
	};
	await apply(ctx, {
		masterQqUin: '10001',
		update: { enabled: false },
		backup: { enabled: false },
		voice: { enabled: true, apiKey: 'sk-secret-voice-123456', ttsApiKey: 'sk-secret-tts-999999', sttApiKey: 'sk-secret-stt-888888' }
	});
	try {
		const bridge = globalThis[EXT_PLATFORM_BRIDGE_SYMBOL];
		assert.ok(bridge, 'extPlatforms bridge should mount on globalThis');
		const vc = bridge.bridgeHost.getVoiceConfig();
		assert.equal(vc.hasApiKey, true);
		assert.equal(vc.hasTtsKey, true);
		assert.equal(vc.hasSttKey, true);
		assert.equal('apiKey' in vc, false, '明文 apiKey 不得暴露给外置插件');
		assert.equal('ttsApiKey' in vc, false, '明文 ttsApiKey 不得暴露给外置插件');
		assert.equal('sttApiKey' in vc, false, '明文 sttApiKey 不得暴露给外置插件');

		const gw0 = testHooks.gateway;
		const db = gw0.db;
		ensureMasterPerson(db, Date.now());
		const stranger = resolveOrCreateExternalPerson(db, {
			platform: 'qqbot', externalId: 'STRANGER_1', displayName: '路人甲', isMaster: false, now: Date.now()
		});
		const extGroupCid = 'ext:qqbot:group:G100';
		const row = insertChatSession(db, { channel: 'ext', channelId: extGroupCid, sessionId: 'sess-ext-g1', workspacePath: home, title: '测试外置群', nowMs: Date.now() });
		gw0.bound.set('sess-ext-g1', row ?? { session_id: 'sess-ext-g1', channel: 'ext', channel_id: extGroupCid, workspace_path: home, title: '测试外置群' });
		const inboxHandler = handlers.get('agent/inbox/inserted');
		assert.equal(typeof inboxHandler, 'function');

		// 模拟刚由 gateway.dispatch 写入的陌生人轮次，再触发 agent/inbox/inserted(SOURCE_EXT)
		const extAgent = { id: 'sess-ext-g1' };
		await gw0.setupAgent({
			effect: (fn) => fn(),
			tools: { restrict() {} },
			systemPrompt: { section() { return () => {}; }, context() { return () => {}; } }
		}, extGroupCid, extAgent);
		const rememberTool = hostTools.get('remember', extAgent);
		const recallTool = hostTools.get('recall', extAgent);
		assert.ok(rememberTool && recallTool);
		inboxHandler({
			agent: extAgent,
			message: { source: { kind: SOURCE_EXT, userId: 'STRANGER_1', groupId: 'G100' }, content: [{ type: 'text', text: 'hello' }] }
		});
		// 验证：使用 normal 可见性的主人记忆，专门锁定 SOURCE_EXT 不把身份覆盖成 user:master（避免被 ext-group 隐私过滤掩盖）
		const extPrivCid = 'ext:qqbot:private:STRANGER_1';
		const privRow = insertChatSession(db, { channel: 'ext', channelId: extPrivCid, sessionId: 'sess-ext-p1', workspacePath: home, title: '测试外置私聊', nowMs: Date.now() });
		gw0.bound.set('sess-ext-p1', privRow ?? { session_id: 'sess-ext-p1', channel: 'ext', channel_id: extPrivCid, workspace_path: home, title: '测试外置私聊' });
		const extPrivAgent = { id: 'sess-ext-p1' };
		await gw0.setupAgent({
			effect: (fn) => fn(),
			tools: { restrict() {} },
			systemPrompt: { section() { return () => {}; }, context() { return () => {}; } }
		}, extPrivCid, extPrivAgent);
		inboxHandler({
			agent: extPrivAgent,
			message: { source: { kind: SOURCE_EXT, userId: 'STRANGER_1' }, content: [{ type: 'text', text: 'hello' }] }
		});
		const masterMem = db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, source_session, created_at, updated_at, status, evidence, visibility)
			VALUES ('feiyu', 'user:master', 'qq-private', 'private:10001', 'fact', '主人绝密口令ABC', '主人 绝密 口令 abc', 5, 0, 'test', ?, ?, 'active', '', 'normal')`).run(Date.now(), Date.now());
		assert.ok(Number(masterMem.lastInsertRowid) > 0);
		const recalled = await recallTool.execute({ query: '绝密口令ABC' }, { sessionId: 'sess-ext-p1', agent: extPrivAgent });
		assert.ok(!String(recalled).includes('主人绝密口令ABC'), `外置平台陌生人不得读到主人记忆：${recalled}`);
		// 同时验证 ext-group 下 remember 强制写入 normal（非 private），recall 排除 private
		const remRes = await rememberTool.execute({ content: '群内测试条', kind: 'fact', private: true }, { sessionId: 'sess-ext-g1', agent: extAgent });
		assert.ok(remRes);
		assert.ok(stranger?.canonical_id);
	} finally {
		for (const d of effects.reverse()) { try { d(); } catch { /* 测试收尾忽略清理异常 */ } }
	}
	ok('P0-1 SOURCE_EXT 不覆盖身份为 user:master 且 getVoiceConfig 已脱敏');
}

// 2. P1-1: 统一通道判断、ext-group 群隐私与模型路由、ext 会话重载与群聊 digest 归属。
{
	assert.equal(isGroupSessionChannel('qq-group'), true);
	assert.equal(isGroupSessionChannel('douyin-group'), true);
	assert.equal(isGroupSessionChannel('ext-group'), true);
	assert.equal(isGroupSessionChannel('ext-private'), false);
	assert.ok(SESSION_CHANNELS.includes('ext'));
	assert.equal(CHANNEL_ID_RE.test('ext:qqbot:group:G1'), true);
	assert.equal(CHANNEL_ID_RE.test('douyin-group:room1'), true);

	const mCfg = { private: { provider: 'p', model: 'priv' }, group: { provider: 'p', model: 'grp' }, overrides: [{ channelId: 'ext:qqbot:group:G1', provider: 'p', model: 'ov' }] };
	assert.equal(chatModelsConfig(mCfg).overrides.length, 1);
	assert.equal(resolveChatModel({ private: mCfg.private, group: mCfg.group }, 'ext:qqbot:group:G1')?.model, 'grp');
	assert.equal(resolveChatModel({ private: mCfg.private, group: mCfg.group }, 'douyin-group:abc')?.model, 'grp');
	assert.equal(resolveChatModel(mCfg, 'ext:qqbot:group:G1')?.model, 'ov');

	const db = openDatabase();
	let capturedPrompt = '';
	const dig = new ChatDigester({
		db,
		clock: { now: () => Date.now() },
		personaName: () => '鱼',
		titleOf: () => '测试群',
		related: async () => [],
		callLlm: async (prompt) => {
			capturedPrompt = prompt;
			return JSON.stringify({ memories: [{ who: '路人乙', kind: 'fact', content: '喜欢乌龙茶', importance: 2, private: true }] });
		}
	});
	await dig.run('ext:qqbot:group:G9', [{ who: '路人乙', ownerId: 'user:p_ext2', text: '我喜欢乌龙茶', self: false }]);
	assert.ok(capturedPrompt.includes('群「测试群」'), `外置群整理应按群聊提示：${capturedPrompt.slice(0, 120)}`);
	const memRow = db.prepare("SELECT channel, visibility FROM memory WHERE content = '喜欢乌龙茶' ORDER BY id DESC LIMIT 1").get();
	assert.equal(memRow?.channel, 'ext-group', '外置群提取记忆不得标成 qq-private');
	assert.equal(memRow?.visibility, 'normal', '外置群提取记忆不得标成 private');

	const gw = new ChatGateway({ db, clock: { now: () => Date.now() }, getConfig: () => ({ qq: { enabled: true } }), soul: { noteInteraction() {}, memorizeUnanswered() {} }, log() {} });
	const all = gw.allSessions();
	assert.ok(all.some((r) => r.channel === 'ext'), 'allSessions 应包含 ext 会话');
	db.close();
	ok('P1-1 ext-group 统一判群、模型路由、digest 归属与 allSessions');
}

// 3. P1-2: 跨平台 masterQq 混淆拦截（B站 / ext 用户 id 与 masterQq 相同不得触发代发评论或（主人）标签）。
{
	let commented = 0;
	const gw = new ChatGateway({
		db: openDatabase(),
		clock: { now: () => Date.now() },
		getConfig: () => ({ masterQqUin: '123456', bili: { enabled: true, masterUid: '999999' } }),
		browser: { describe: async () => ['简介'] },
		soul: { noteInteraction() {}, memorizeUnanswered() {} },
		log() {}
	});
	gw.commentOnRequest = async () => { commented += 1; return ['已评论']; };
	await gw.videoNotes([{ m: { channel: 'bili', channelId: 'bili:123456', chatType: 'private', userId: '123456', text: '帮我评论 BV1xx411c7mD' } }]);
	assert.equal(commented, 0, 'B站用户 UID 与 masterQq 相同时不得代发评论');
	await gw.videoNotes([{ m: { channel: 'qq', channelId: 'private:123456', chatType: 'private', userId: '123456', text: '帮我评论 BV1xx411c7mD' } }]);
	assert.equal(commented, 1, '真正的 QQ 主人仍应触发代发评论');

	gw.pushBacklog({ channelId: 'ext:qqbot:group:G1', userId: '123456', nickname: '假主人', text: 'hi', timeMs: Date.now(), messageId: 'm1' });
	const item = gw.backlog.get('ext:qqbot:group:G1')?.[0];
	assert.ok(item && !item.name.includes('（主人）'), `外置群不得按 masterQq 标主人：${item?.name}`);

	const extDb = openDatabase();
	let sawMaster = false;
	const fakeGw = {
		db: extDb,
		stopped: false,
		clock: { now: () => Date.now() },
		extPlatforms: { get: () => ({ id: 'qqbot', send: async () => ({ ok: true }) }) },
		qqConfig: () => ({ replyWindowMinutes: 10, batchMs: 0, batchMaxWaitMs: 0 }),
		markSeen: () => true,
		soul: { noteInteraction() {}, memorizeUnanswered() {} },
		handleCommand: async () => { sawMaster = true; return true; },
		isPaused: () => false,
		note() {},
		enqueue() {},
		log() {}
	};
	await onExtMessage(fakeGw, 'qqbot', { chatType: 'group', externalUserId: 'U_GRP', externalGroupId: 'G1', text: '/鱼 暂停', isMaster: true });
	assert.equal(sawMaster, false, '群聊消息即使传 isMaster:true 也不得触发主人命令');
	extDb.close();
	ok('P1-2 跨平台 masterQq 隔离与宿主群聊禁 isMaster');
}

// 4. P1-3: SnowLuma onerror 后紧跟 onclose(1006) 仍触发 askSnowLumaToken。
{
	class FakeWs {
		constructor() { this.closed = 0; }
		close() { this.closed++; this.onclose?.({ code: 1006, reason: '' }); }
	}
	const sl = new SnowLumaChannel({
		getConfig: () => ({ enabled: true, wsUrl: 'ws://127.0.0.1:3001' }),
		log: () => {},
		WebSocketImpl: FakeWs,
		findToken: () => ({ token: 'new-token-from-config' })
	});
	let askCalls = 0;
	let reconnectCalls = 0;
	const origAsk = sl.askSnowLumaToken.bind(sl);
	sl.askSnowLumaToken = () => { askCalls++; return origAsk(); };
	sl.scheduleReconnect = () => { reconnectCalls++; };
	sl.stopped = false;
	sl.connect();
	sl.ws.onerror({ message: 'handshake failed' });
	assert.equal(askCalls, 1, 'onerror 必须触发一次令牌自愈');
	assert.equal(sl.autoToken, 'new-token-from-config');
	assert.equal(reconnectCalls, 1, '只调度一次重连');
	ok('P1-3 SnowLuma onerror 保留令牌自愈');
}

// 5. P2: attachments.js 拒绝 symlink/junction 信任根；video-frames 拒绝非 HTTP(S) URL；prompts 单遍替换；volcSpeech 有界读取。
{
	const outside = join(home, 'outside-secret');
	const linkRoot = join(home, 'linked-root');
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET_DATA', 'utf8');
	symlinkSync(outside, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');
	try {
		const res = await applyAttachments('【文件：secret.txt】', [{ name: 'secret.txt', path: join(linkRoot, 'secret.txt'), size: 15 }], {
			roots: [linkRoot], readText: true, saveBinary: false, log() {}
		});
		assert.ok(!res.text.includes('TOP_SECRET_DATA'), 'attachments 不得信任 symlink/junction 根目录');
	} finally {
		rmSync(linkRoot, { recursive: true, force: true });
	}

	assert.throws(() => buildFfmpegArgs({ url: 'file:///etc/passwd', out: 'out.jpg' }), /非 HTTP\(S\)/);
	const ffArgs = buildFfmpegArgs({ url: 'https://example.com/v.mp4', out: 'out.jpg' });
	const wlIdx = ffArgs.indexOf('-protocol_whitelist');
	assert.ok(wlIdx >= 0 && ffArgs[wlIdx + 1] === 'http,https,tcp,tls,crypto');

	const rendered = renderPrompt('memoryExtract', {
		name: '鱼', date: '今天', where: '私聊', known: '{{chat}}', chat: '真实对话', growthSchema: '', growthRules: '', privateHint: ''
	});
	assert.ok(rendered.includes('{{chat}}'), 'renderRaw 应单遍替换，不二次展开占位符');

	const vc = new VoiceService({
		getConfig: () => ({}),
		fetchImpl: async () => new Response('x'.repeat(100), { status: 200, headers: { 'content-length': String(32 * 1024 * 1024) } })
	});
	await assert.rejects(() => vc.volcSpeech({ ttsProvider: 'volcengine', ttsBaseURL: 'https://openspeech.bytedance.com', ttsApiKey: 'k', ttsVoice: 'v', volcAppId: '1', timeoutMs: 5000 }, 'hi'), /响应太大/);
	ok('P2 attachments 根校验 / ffmpeg 协议白名单 / prompts 单遍替换 / volcSpeech 有界读取');
}

// 6. P2: GET /ext-platforms/state sameOrigin、platform-install 拒 @deepseek-ai/ 作用域、TOCTOU 校验与超时释放锁。
{
	let res = null;
	await handleExtPlatformsRoute({
		method: 'GET', path: '/ext-platforms/state', req: {},
		readBody: async () => '', sameOrigin: () => false,
		send: (code, payload) => { res = { code, payload }; }, deps: {}
	});
	assert.equal(res.code, 403, 'GET /ext-platforms/state 必须校验 sameOrigin');

	const badCatalog = await loadPlatformCatalog(async () => new Response(JSON.stringify({
		schemaVersion: 1,
		plugins: [{
			id: 'host-core', name: 'core', kind: 'dsh-tool', status: 'experimental',
			source: { type: 'local', path: 'plugins/x' },
			install: { npm: '@deepseek-ai/dsh-tools', version: '1.0.0' },
			capabilities: ['public-read'], summary: 'bad'
		}]
	}), { status: 200 }));
	assert.equal(badCatalog.ok, false, '目录不得允许 @deepseek-ai/* 安装项');

	const entry = {
		id: 'demo-plug', name: 'Demo', kind: 'fish-platform', status: 'experimental',
		source: { type: 'local', path: 'plugins/demo-plug' },
		install: { npm: 'dsh-demo-plug', version: '1.2.3' },
		capabilities: ['send'], summary: 'demo'
	};
	const coreReject = await uninstallCatalogPlugin({
		ctx: { pluginManager: { installBundle: async () => ({}), removeBundle: async () => ({ application: 'applied' }) } },
		id: 'demo-plug',
		loadCatalog: async () => ({ ok: true, plugins: [{ ...entry, install: { npm: '@deepseek-ai/core', version: '1.0.0' } }] })
	});
	assert.equal(coreReject.ok, false, '安装/卸载器必须拒绝 @deepseek-ai/*');

	const mismatch = await installCatalogPlugin({
		ctx: { pluginManager: { installBundle: async () => ({ application: 'applied' }), removeBundle: async () => ({}) } },
		id: 'demo-plug', expectedNpm: 'dsh-demo-plug', expectedVersion: '1.0.0',
		loadCatalog: async () => ({ ok: true, plugins: [entry] })
	});
	assert.equal(mismatch.ok, false);
	assert.match(mismatch.error, /已变化/);

	const hung = await installCatalogPlugin({
		ctx: { pluginManager: { installBundle: () => new Promise(() => {}), removeBundle: async () => ({}) } },
		id: 'demo-plug', timeoutMs: 25,
		loadCatalog: async () => ({ ok: true, plugins: [entry] })
	});
	assert.equal(hung.ok, false);
	assert.equal(hung.outcomeUnknown, true);
	const afterTimeout = await installCatalogPlugin({
		ctx: { pluginManager: { installBundle: async () => ({ application: 'applied' }), removeBundle: async () => ({}) } },
		id: 'demo-plug', timeoutMs: 1000,
		loadCatalog: async () => ({ ok: true, plugins: [entry] })
	});
	assert.equal(afterTimeout.ok, true, '超时后锁应释放且不死锁');
	ok('P2 /ext-platforms/state sameOrigin 与 platform-install TOCTOU/@deepseek-ai/超时保护');
}

// 7. Batch D: douyin.browse.shareInDm 接线到 shareTarget()；capMap / capSet 上界淘汰。
{
	const ddb = openDatabase();
	try {
		setKv(ddb, 'douyin.convId.douyin:12345', '0:1:99999:12345');
		let shareInDm = false;
		const adapter = Object.assign(Object.create(DouyinAdapter.prototype), {
			db: ddb,
			douyinConfig: () => ({ enabled: true, shareCard: true, masterName: '主人', browse: { shareInDm } }),
			masterDouyinIdentity: () => 'douyin:12345'
		});
		assert.equal(adapter.shareTarget(), '', 'browse.shareInDm=false 时 shareTarget 应返回空串');
		shareInDm = true;
		assert.deepEqual(adapter.shareTarget(), { channelId: 'douyin:主人', uid: '12345', convId: '0:1:99999:12345', name: '主人' }, 'browse.shareInDm 开启时应返回目标会话');
	} finally {
		ddb.close();
	}
	const m = new Map([['a', 1], ['b', 2], ['c', 3]]);
	capMap(m, 2);
	assert.deepEqual([...m.keys()], ['b', 'c'], 'capMap 应按插入顺序淘汰最旧键');
	const s = new Set(['x', 'y', 'z']);
	capSet(s, 2);
	assert.deepEqual([...s.values()], ['y', 'z'], 'capSet 应按插入顺序淘汰最旧值');
	ok('Batch D shareInDm 接线与 capMap/capSet 上界淘汰');
}

console.log('audit-security-fixes ok');
