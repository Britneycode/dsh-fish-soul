// 通用外置平台桥接（#461）：身份表、顺序无关注册、网关收发隔离、路由守卫与目录页 UI。
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import vm from 'node:vm';
import { tmpHome } from './_tmp.mjs';
import {
	EXT_PLATFORM_BRIDGE_SYMBOL, EXT_PLATFORM_PENDING_SYMBOL, ExtPlatformBridge, extChannelId, parseExtChannelId, getGlobalExtPlatformBridge
} from '../lib/ext-platform-bridge.js';
import { openDatabase, findPersonByExternal, resolveOrCreateExternalPerson, resolveOrCreatePerson } from '../lib/db.js';
import { onExtMessage, sendExtReply, sendExtCommandReply } from '../lib/ext-platform-gateway.js';
import { handleExtPlatformsRoute } from '../lib/routes-ext-platforms.js';
import { handlePlatformCatalogRoute } from '../lib/platform-catalog.js';
import { platformOf, sessionChannelOf, platformLabelOf, isGroupChannelId } from '../lib/gateway-util.js';
import { registerRoutes } from '../lib/routes.js';
import { SOURCE_EXT } from '../lib/gateway-dispatch.js';

const home = tmpHome('ext-bridge-');
process.env.DSH_HOME = home;
const wsDir = join(home, 'ws');
mkdirSync(join(wsDir, '_stickers'), { recursive: true });
writeFileSync(join(wsDir, '_stickers', 'hi.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

// ① channel_id 编码与平台工具函数
{
	const cidP = extChannelId('qqbot', 'private', 'OPENID_ABC');
	const cidG = extChannelId('qqbot', 'group', 'GROUP_XYZ');
	assert.equal(cidP, 'ext:qqbot:private:OPENID_ABC');
	assert.equal(cidG, 'ext:qqbot:group:GROUP_XYZ');
	assert.deepEqual(parseExtChannelId(cidP), { platform: 'qqbot', chatType: 'private', targetId: 'OPENID_ABC' });
	assert.deepEqual(parseExtChannelId(cidG), { platform: 'qqbot', chatType: 'group', targetId: 'GROUP_XYZ' });
	assert.equal(parseExtChannelId('ext:BAD!:private:x'), null);
	assert.equal(parseExtChannelId('private:10001'), null);
	assert.throws(() => extChannelId('qqbot', 'private', 'has space'));
	assert.equal(platformOf(cidP), 'ext');
	assert.equal(platformOf(cidG), 'ext');
	assert.equal(sessionChannelOf(cidP), 'ext-private');
	assert.equal(sessionChannelOf(cidG), 'ext-group');
	assert.equal(platformLabelOf(cidP), '外部平台私聊');
	assert.equal(platformLabelOf(cidG), '外部平台群聊');
	assert.equal(isGroupChannelId(cidG), true);
	assert.equal(isGroupChannelId(cidP), false);
	assert.equal(SOURCE_EXT, 'fish-soul/ext');
	console.log('✓ ① ext channel_id 编码、解析与平台映射');
}

// ② 顺序无关注册 / 卸载 + 全局 Symbol 单例
{
	const bridge = new ExtPlatformBridge();
	const events = [];
	const adapterEarly = {
		id: 'early',
		name: '早加载平台',
		capabilities: ['private-read', 'send'],
		status: () => ({ connected: true }),
		attachBridge: (api) => { events.push(['attach', api.platformId]); },
		detachBridge: () => { events.push(['detach', 'early']); },
		isMasterChannel: (ch) => ch === 'ext:early:private:m1',
		masterChannelId: () => 'ext:early:private:m1',
		proactiveAllowed: () => true,
		send: async () => ({ ok: true })
	};
	const disposePlugin = bridge.registerChannel(adapterEarly);
	assert.deepEqual(events, [], 'host 未挂载前不触发 attachBridge');
	const detachHost = bridge.attachHost({ onInbound: async () => true, log: () => {}, dataDir: () => home });
	assert.deepEqual(events, [['attach', 'early']], 'host 挂载后自动补接先注册的插件');
	assert.equal(bridge.isMasterChannel('ext:early:private:m1'), true);
	assert.equal(bridge.isMasterChannel('ext:early:private:other'), false);
	assert.deepEqual(bridge.proactiveTargets(), ['ext:early:private:m1']);

	const disposeLate = bridge.registerChannel({
		id: 'late',
		name: '晚加载平台',
		status: () => ({ connected: false }),
		attachBridge: (api) => { events.push(['attach', api.platformId]); },
		detachBridge: () => { events.push(['detach', 'late']); },
		send: async () => ({ ok: true })
	});
	assert.deepEqual(events.at(-1), ['attach', 'late'], 'host 已挂载时晚注册插件立即接入');
	assert.equal(bridge.stateList().length, 2);
	disposePlugin();
	assert.equal(bridge.get('early'), null);
	assert.deepEqual(events.at(-1), ['detach', 'early']);
	disposeLate();
	detachHost();

	const prev = globalThis[EXT_PLATFORM_BRIDGE_SYMBOL];
	const prevPending = globalThis[EXT_PLATFORM_PENDING_SYMBOL];
	delete globalThis[EXT_PLATFORM_BRIDGE_SYMBOL];
	let adoptedDispose = null;
	const queuedEvents = [];
	globalThis[EXT_PLATFORM_PENDING_SYMBOL] = [{
		adapter: {
			id: 'queued',
			name: '先加载队列插件',
			status: () => ({ connected: false }),
			attachBridge: () => { queuedEvents.push('attached'); },
			send: async () => ({ ok: true })
		},
		onRegistered: (fn) => { adoptedDispose = fn; }
	}];
	try {
		const g1 = getGlobalExtPlatformBridge();
		const g2 = getGlobalExtPlatformBridge();
		assert.equal(g1, g2, 'getGlobalExtPlatformBridge 返回单例');
		assert.equal(globalThis[EXT_PLATFORM_BRIDGE_SYMBOL], g1);
		assert.ok(g1.get('queued'), '接管早于主插件挂载的 pending 适配器');
		assert.equal(typeof adoptedDispose, 'function', '回传 dispose 句柄');
		adoptedDispose();
		assert.equal(g1.get('queued'), null);
		assert.deepEqual(queuedEvents, []);
	} finally {
		if (prev === undefined) delete globalThis[EXT_PLATFORM_BRIDGE_SYMBOL];
		else globalThis[EXT_PLATFORM_BRIDGE_SYMBOL] = prev;
		if (prevPending === undefined) delete globalThis[EXT_PLATFORM_PENDING_SYMBOL];
		else globalThis[EXT_PLATFORM_PENDING_SYMBOL] = prevPending;
	}
	console.log('✓ ② 顺序无关注册、卸载清理与全局 Symbol 单例');
}

// ③ person_identity：主人绑定、QQ 关联并档、隔离建档与手动改名锁定
const db = openDatabase();
try {
	const t0 = 1_700_000_000_000;
	const master = resolveOrCreateExternalPerson(db, { platform: 'qqbot', externalId: 'OPEN_M', displayName: '小号名', isMaster: true, now: t0 });
	assert.equal(master.canonical_id, 'master');
	assert.equal(findPersonByExternal(db, 'qqbot', 'OPEN_M').canonical_id, 'master');

	// 先以隔离外部身份建档并记一条记忆，再关联到已有 QQ 号 ⇒ 记忆合并到 QQ 那一行
	const iso = resolveOrCreateExternalPerson(db, { platform: 'qqbot', externalId: 'OPEN_F', displayName: '阿蓝旧名', now: t0 });
	assert.equal(iso.canonical_id, 'ext:qqbot:OPEN_F');
	db.prepare("INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, created_at, updated_at, status) VALUES ('feiyu', ?, 'ext-private', 'ext:qqbot:private:OPEN_F', 'fact', '喜欢乌龙茶', ?, ?, 'active')")
		.run(`user:${iso.canonical_id}`, t0, t0);
	const qqFriend = resolveOrCreatePerson(db, { qqUin: '20002', nickname: '阿蓝QQ', nowMs: t0, masterQqUin: '10001' });
	const merged = resolveOrCreateExternalPerson(db, { platform: 'qqbot', externalId: 'OPEN_F', displayName: '新昵称', linkQqUin: '20002', now: t0 + 1000 });
	assert.equal(merged.canonical_id, qqFriend.canonical_id);
	assert.equal(db.prepare("SELECT owner_id FROM memory WHERE content = '喜欢乌龙茶'").get().owner_id, `user:${qqFriend.canonical_id}`);

	// 独立外部身份手动改名锁定后不被平台昵称覆盖
	const solo = resolveOrCreateExternalPerson(db, { platform: 'qqbot', externalId: 'OPEN_S', displayName: '原始名', now: t0 });
	db.prepare('UPDATE person SET display_name = ?, display_name_manual = 1 WHERE canonical_id = ?').run('主人起的名', solo.canonical_id);
	const after = resolveOrCreateExternalPerson(db, { platform: 'qqbot', externalId: 'OPEN_S', displayName: '乱改的昵称', now: t0 + 500 });
	assert.equal(after.display_name, '主人起的名');
	assert.equal(resolveOrCreateExternalPerson(db, { platform: 'BAD!', externalId: 'x', now: t0 }), null);
	console.log('✓ ③ person_identity 主人绑定、QQ 关联并档、隔离建档与手动改名锁定');

	// ④ onExtMessage / sendExtReply / sendExtCommandReply（绝不回落 SnowLuma）
	const bridge = new ExtPlatformBridge();
	const qqFallbackCalls = [];
	const extSent = [];
	const notes = [];
	const enqueued = [];
	let paused = false;
	let avConsumed = 0;
	let connected = true;
	bridge.registerChannel({
		id: 'qqbot',
		name: 'QQ 官方机器人',
		maxReplySegments: 4,
		status: () => ({ connected }),
		send: async (payload) => {
			extSent.push(payload);
			if (payload.items.some((x) => x.voiceBytes)) {
				return { ok: true, degradedText: true, degradeReason: '缺少 SILK 编码器，已降级为文字' };
			}
			return { ok: true };
		}
	});
	const gw = {
		stopped: false,
		db,
		clock: { now: () => t0 + 2000 },
		extPlatforms: bridge,
		extReplyContext: new Map(),
		seen: new Set(),
		channel: { send: async (...a) => { qqFallbackCalls.push(a); return 'qq-1'; } },
		voice: {
			transcribe: async () => '你好啊',
			synthesize: async () => Buffer.from('fake-tts-audio')
		},
		qqConfig: () => ({ replyWindowMinutes: 120, batchMs: 0, batchMaxWaitMs: 0 }),
		markSeen(key) { if (this.seen.has(key)) return false; this.seen.add(key); return true; },
		isPaused: () => paused,
		setPaused: (ch, min) => { paused = min !== 0; },
		resetSession: async () => {},
		handleCommand: async (m) => {
			if (m.text.trim() === '/鱼 暂停') { paused = true; await sendExtCommandReply(gw, m.channelId, '好，已暂停'); return true; }
			return false;
		},
		note: (kind, payload) => notes.push({ kind, ...payload }),
		soul: { noteInteraction: () => {}, memorizeUnanswered: () => {}, journalOut: () => {} },
		enqueue: (m, person, cfg) => enqueued.push({ m, person, cfg }),
		dropRepeats: (_row, paras) => paras,
		autoVoiceCfg: () => ({ enabled: true, group: true, private: true }),
		autoVoiceQuota: () => ({ ok: true }),
		autoVoiceConsume: () => { avConsumed++; },
		voiceFailReason: () => '失败',
		noteSent: () => {},
		resolveImageFile: () => ({ type: 'image', data: { file: `base64://${Buffer.from('img').toString('base64')}` } }),
		log: () => {}
	};

	// 入站私聊 + 去重 + 语音转写 + 主人暂停命令
	const okIn = await onExtMessage(gw, 'qqbot', {
		chatType: 'private', externalUserId: 'OPEN_M', displayName: '小号', messageId: 'm1',
		text: '', records: [{ audioBytes: Buffer.from('wav') }], timeMs: Date.now(), isMaster: true,
		replyContext: { msgId: 'MSG_1' }
	});
	assert.equal(okIn, true);
	assert.equal(enqueued.length, 1);
	assert.equal(enqueued[0].m.channelId, 'ext:qqbot:private:OPEN_M');
	assert.match(enqueued[0].m.text, /【语音】你好啊/);
	assert.equal(await onExtMessage(gw, 'qqbot', {
		chatType: 'private', externalUserId: 'OPEN_M', messageId: 'm1', text: '重复', timeMs: Date.now()
	}), false, '同 messageId 去重');

	// 主人命令走 ext 发送确认，不走 SnowLuma
	assert.equal(await onExtMessage(gw, 'qqbot', {
		chatType: 'private', externalUserId: 'OPEN_M', messageId: 'm2', text: '/鱼 暂停', timeMs: Date.now(), isMaster: true
	}), true);
	assert.equal(paused, true);
	assert.equal(qqFallbackCalls.length, 0);
	assert.equal(extSent.at(-1).items[0].text, '好，已暂停');
	paused = false;

	// 出站：SILK 降级记 filtered 且不消耗 autoVoice 额度；带图片不超过 4 段；断连绝不回落 SnowLuma
	const row = { channel_id: 'ext:qqbot:private:OPEN_M', title: 'QQ 官方机器人·主人', workspace_path: wsDir };
	const okOut = await sendExtReply(gw, row, { autoVoiceExplicit: false, proactiveHint: '' }, {
		netText: '[语音] 早上好\n\n第一段\n\n第二段\n\n第三段\n\n第四段',
		imageRefs: [{ value: '_stickers/hi.png' }],
		memories: [], recallNote: {}, op: 'op1'
	});
	assert.equal(okOut, true);
	assert.equal(qqFallbackCalls.length, 0);
	assert.equal(extSent.at(-1).items.length, 4, '遵守 maxReplySegments=4');
	assert.equal(extSent.at(-1).replyContext.msgId, 'MSG_1');
	assert.equal(avConsumed, 0, '降级为文字时不扣自动语音额度');
	assert.ok(notes.some((n) => n.kind === 'filtered' && /SILK/.test(n.reason)), '记录 SILK 降级提示');

	connected = false;
	const okOff = await sendExtReply(gw, row, {}, { netText: '离线测试', imageRefs: [], memories: [], recallNote: {}, op: 'op2' });
	assert.equal(okOff, false, '断连失败且绝不回落 SnowLuma');
	assert.equal(qqFallbackCalls.length, 0);
	console.log('✓ ④ 网关收发、去重、语音降级、上限折叠与断连不回落 SnowLuma');

	// ⑤ 路由：/ext-platforms/* sameOrigin 403、坏 JSON 400、与 /platform-catalog 透出 installed
	const saved = [];
	const actions = [];
	bridge.registerChannel({
		id: 'demo',
		name: '演示平台',
		status: () => ({ connected: true }),
		configFields: [{ key: 'enabled', label: '启用', type: 'boolean' }, { key: 'secret', label: '密钥', type: 'secret', hasKey: 'hasSecret' }],
		getConfigView: () => ({ enabled: true, hasSecret: true }),
		getRecentPeers: () => [{ chatType: 'private', id: 'U1', preview: 'hi' }],
		saveConfig: async (patch) => { saved.push(patch); return { ok: true }; },
		runAction: async (act, body) => { actions.push({ act, id: body.id }); return { ok: true, message: 'done' }; },
		send: async () => ({ ok: true })
	});
	const sendCap = () => { const out = {}; return { out, send: (code, body) => { out.code = code; out.body = body; } }; };
	const stCap = sendCap();
	assert.equal(await handleExtPlatformsRoute({ method: 'GET', path: '/ext-platforms/state', req: {}, send: stCap.send, readBody: async () => '', sameOrigin: () => true, deps: { extPlatforms: bridge } }), true);
	assert.equal(stCap.out.code, 200);
	assert.equal(stCap.out.body.platforms.length, 2);

	const csrfCap = sendCap();
	assert.equal(await handleExtPlatformsRoute({ method: 'POST', path: '/ext-platforms/demo/config', req: {}, send: csrfCap.send, readBody: async () => '{}', sameOrigin: () => false, deps: { extPlatforms: bridge } }), true);
	assert.equal(csrfCap.out.code, 403);

	const badJson = sendCap();
	assert.equal(await handleExtPlatformsRoute({ method: 'POST', path: '/ext-platforms/demo/config', req: {}, send: badJson.send, readBody: async () => '{bad', sameOrigin: () => true, deps: { extPlatforms: bridge } }), true);
	assert.equal(badJson.out.code, 400);

	const saveCap = sendCap();
	await handleExtPlatformsRoute({ method: 'POST', path: '/ext-platforms/demo/config', req: {}, send: saveCap.send, readBody: async () => JSON.stringify({ enabled: true }), sameOrigin: () => true, deps: { extPlatforms: bridge } });
	assert.deepEqual(saved, [{ enabled: true }]);
	const actCap = sendCap();
	await handleExtPlatformsRoute({ method: 'POST', path: '/ext-platforms/demo/action', req: {}, send: actCap.send, readBody: async () => JSON.stringify({ action: 'set_master', id: 'U1' }), sameOrigin: () => true, deps: { extPlatforms: bridge } });
	assert.deepEqual(actions, [{ act: 'set_master', id: 'U1' }]);

	// 目录默认取数已是「代理感知」版本：这条用例靠打桩 globalThis.fetch 模拟离线，
	// 开着系统代理的机器上必须钉住 NO_PROXY，否则请求会真走代理、桩收不到调用。
	process.env.NO_PROXY = '*';
	const oldFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error('offline'); };
	try {
		const catCap = sendCap();
		await handlePlatformCatalogRoute({ method: 'GET', path: '/platform-catalog', req: {}, send: catCap.send, sameOrigin: () => true, deps: { extPlatforms: bridge } });
		assert.equal(catCap.out.body.ok, false, '目录离线照常报错');
		assert.equal(catCap.out.body.installed.length, 2, '离线时已安装插件仍可管理');
	} finally { globalThis.fetch = oldFetch; }

	// registerRoutes 真实接线
	let handler;
	registerRoutes({ effect: (fn) => fn(), webServer: { register: ({ handler: fn }) => { handler = fn; } } }, { getConfig: () => ({}), log: () => {}, extPlatforms: bridge });
	const req = new Readable({ read() { this.push(null); } });
	req.url = '/api/plugins/fish-soul/ext-platforms/state'; req.method = 'GET'; req.headers = { 'sec-fetch-site': 'same-origin' };
	let code, body;
	await handler(req, { writeHead: (c) => { code = c; }, end: (s) => { body = JSON.parse(s); } });
	assert.equal(code, 200);
	assert.equal(body.platforms.length, 2);
	console.log('✓ ⑤ 路由鉴权、坏 JSON 400、目录透出 installed 与 registerRoutes 接线');

	// ⑥ client.platform-catalog.js 渲染已安装插件卡片与空目录场景
	let factory;
	vm.runInNewContext(readFileSync(new URL('../lib/client.platform-catalog.js', import.meta.url), 'utf8'), {
		window: { __ModuleLoader__: { load: (x) => { factory = x.factory; } } }
	});
	let cursor = 0, slots = [], effect;
	const react = {
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
		useState: (init) => { const i = cursor++; if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init; return [slots[i], (x) => { slots[i] = typeof x === 'function' ? x(slots[i]) : x; }]; },
		useEffect: (fn) => { effect = fn; }
	};
	const { PlatformCatalogPane } = factory(() => react);
	const h = react.createElement;
	const ui = {
		h,
		Group: (props, ...kids) => h('section', props, ...kids),
		Row: (props, ...kids) => h('row', props, ...kids),
		Tag: (text) => h('tag', {}, text),
		Button: (props, label) => h('button', props, label),
		Skeleton: () => h('loading', {}),
		Empty: (text) => h('empty', {}, text),
		Notice: (props) => h('notice', props)
	};
	const find = (node, fn) => {
		if (!node || typeof node !== 'object') return [];
		if (typeof node.type === 'function') return find(node.type(node.props ?? {}), fn);
		return [...(fn(node) ? [node] : []), ...(node.children ?? []).flatMap((x) => find(x, fn))];
	};
	slots[0] = { ok: false, error: 'offline', installed: bridge.stateList().slice(1) };
	cursor = 0;
	const tree = PlatformCatalogPane({ api: async () => ({ ok: true }), ui });
	assert.ok(find(tree, (n) => n.type === 'section' && n.props.title === '已安装的平台插件').length === 1);
	assert.ok(find(tree, (n) => n.type === 'button' && n.children.includes('设为主人')).length === 1);
	assert.ok(find(tree, (n) => n.type === 'button' && n.children.includes('加入白名单')).length === 1);
	assert.equal(typeof effect, 'function');
	console.log('✓ ⑥ client.platform-catalog.js 已安装插件管理卡片与快捷按钮渲染');
} finally {
	db.close();
}

console.log('\next-platform-bridge ok');
