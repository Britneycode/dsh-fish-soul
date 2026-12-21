import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

import { WS_READY_STATE, createWsServer, tokenMatch } from '../wechat/ws-server.mjs';
import {
	WxIdRegistry,
	createAdapter,
	detectAudioExt,
	isWxSyntheticId,
	parseConfig,
	renderWxText,
	segsToText,
	wxMessageId
} from '../wechat/adapter.mjs';
import { normalizeMessageEvent } from '../lib/channels/onebot.js';

function rawUpgrade(port, path, headers = {}) {
	return new Promise((resolve, reject) => {
		const sock = net.connect(port, '127.0.0.1');
		const key = Buffer.from('1234567890abcdef').toString('base64');
		const merged = {
			Host: `127.0.0.1:${port}`,
			Upgrade: 'websocket',
			Connection: 'Upgrade',
			'Sec-WebSocket-Key': key,
			'Sec-WebSocket-Version': '13',
			...headers
		};
		const raw = [`GET ${path} HTTP/1.1`];
		for (const [k, v] of Object.entries(merged)) {
			if (v !== undefined) raw.push(`${k}: ${v}`);
		}
		sock.once('error', reject);
		sock.on('connect', () => {
			sock.write(raw.join('\r\n') + '\r\n\r\n');
		});
		let buf = '';
		sock.on('data', (chunk) => {
			buf += chunk.toString('utf8');
			if (buf.includes('\r\n\r\n')) {
				const statusLine = buf.split('\r\n')[0];
				sock.destroy();
				resolve(statusLine);
			}
		});
	});
}

function createSimpleMockWsServer(onClient, queryParam = 'access_token') {
	const srv = createWsServer({
		host: '127.0.0.1',
		port: 0,
		token: 'upstream-mock-tok',
		queryParam,
		onConnection: (ws, req) => onClient(ws, req)
	});
	return srv;
}

function waitForEvent(emitter, pred, timeoutMs = 4000) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('timeout waiting for event')), timeoutMs);
		const check = (item) => {
			if (!pred(item)) return;
			clearTimeout(timer);
			emitter.off(check);
			resolve(item);
		};
		emitter.on(check);
	});
}

function makeBus() {
	const listeners = new Set();
	return {
		on: (fn) => listeners.add(fn),
		off: (fn) => listeners.delete(fn),
		emit: (v) => { for (const fn of [...listeners]) fn(v); }
	};
}

// 1. ws-server.mjs security & RFC 6455 transport checks
{
	assert.throws(() => createWsServer({ token: '' }), /ADAPTER_TOKEN/, 'empty token must fail closed');
	assert.equal(tokenMatch('abc', 'abc'), true);
	assert.equal(tokenMatch('abc', 'abd'), false);
	assert.equal(tokenMatch('abc', 'abcd'), false);
	assert.equal(tokenMatch('', ''), false);
	assert.equal(WS_READY_STATE.OPEN, 1);

	const srv = createWsServer({
		host: '127.0.0.1',
		port: 0,
		token: 'good-secret-token',
		onConnection: (ws) => {
			ws.on('message', (buf) => ws.send(`echo:${buf.toString('utf8')}`));
		}
	});
	const addr = await srv.listen();
	try {
		const evilStatus = await rawUpgrade(addr.port, '/?access_token=good-secret-token', {
			Origin: 'https://evil.example'
		});
		assert.match(evilStatus, /403 Forbidden/, 'browser Origin must be rejected with 403');

		const noAuthStatus = await rawUpgrade(addr.port, '/');
		assert.match(noAuthStatus, /401 Unauthorized/, 'missing token must be rejected with 401');

		const badAuthStatus = await rawUpgrade(addr.port, '/?access_token=wrong-token');
		assert.match(badAuthStatus, /401 Unauthorized/, 'wrong token must be rejected with 401');

		const echoed = await new Promise((resolve, reject) => {
			const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/?access_token=good-secret-token`);
			const t = setTimeout(() => reject(new Error('ws echo timeout')), 3000);
			ws.onopen = () => ws.send('hello-onebot');
			ws.onmessage = (ev) => {
				clearTimeout(t);
				ws.close();
				resolve(ev.data);
			};
			ws.onerror = () => reject(new Error('ws failed'));
		});
		assert.equal(echoed, 'echo:hello-onebot', 'authenticated node WebSocket client echoes cleanly');
	} finally {
		await srv.close();
	}
	console.log('✓ 1. ws-server fail-closed auth, Origin rejection, and RFC 6455 echo');
}

// 2. Config defaults, disjoint ID space, collision probing, and audio/message helpers
{
	const cfg = parseConfig({});
	assert.equal(cfg.wxToken, '', 'must not ship hardcoded default wxToken');
	assert.equal(cfg.adapterToken, '', 'must not ship hardcoded default adapterToken');
	assert.equal(cfg.ignoreWxGroups, true, 'WeChat groups must be ignored by default');
	assert.equal(cfg.groupAlwaysReply, false, 'group @ forgery must be off by default');
	assert.ok(!cfg.stateDir.includes('/home/AIQQ'), 'must not hardcode author home directory');
	assert.ok(!cfg.voiceScript.includes('/home/AIQQ'), 'must not hardcode author script directory');

	const dir = mkdtempSync(join(tmpdir(), 'wx-reg-test-'));
	try {
		const reg = new WxIdRegistry(dir, () => {});
		reg.load();
		const aId = reg.wxidToId('wxid_alice', 'Alice');
		assert.ok(aId >= 800_000_000_000 && aId < 900_000_000_000, `ID ${aId} must live in 12-digit WeChat band`);

		// Force collision for wxid_bob's primary hash slot
		const h = createHash('sha256').update('wx:wxid_bob').digest();
		const bobSlot = 800_000_000_000 + Number(BigInt('0x' + h.subarray(0, 6).toString('hex')) % 100_000_000_000n);
		reg.wxidMap['wxid_occupant'] = { id: bobSlot, name: 'Occupant' };
		reg.idMap[bobSlot] = 'wxid_occupant';
		const bobId = reg.wxidToId('wxid_bob', 'Bob');
		assert.notEqual(bobId, bobSlot, 'linear probing must avoid colliding slot');
		assert.equal(reg.idToWxid(bobSlot), 'wxid_occupant', 'existing occupant must not be overwritten');
		assert.equal(reg.idToWxid(bobId), 'wxid_bob');

		reg.wxidToId('12345@chatroom', 'TestGroup');
		assert.deepEqual(reg.listFriends().map((x) => x.user_id).sort(), [aId, bobId, bobSlot].sort(), 'friends exclude @chatroom');
		assert.equal(reg.listGroups().length, 1, 'groups include only @chatroom');
		assert.equal(reg.getMeta('12345@chatroom')?.name, 'TestGroup');

		const reg2 = new WxIdRegistry(dir, () => {});
		reg2.load();
		assert.equal(reg2.idToWxid(bobId), 'wxid_bob', 'persisted map reloads cleanly');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	assert.notEqual(wxMessageId('chat_a', 1), wxMessageId('chat_b', 1), 'local_id scoped by chat');
	assert.equal(detectAudioExt(Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ')), '.wav');
	assert.equal(detectAudioExt(Buffer.from('ID3\x04\x00\x00')), '.mp3');
	assert.equal(detectAudioExt(Buffer.from([0xff, 0xfb, 0x90, 0x00])), '.mp3');
	assert.equal(detectAudioExt(Buffer.from('OggS\x00')), '.ogg');
	assert.equal(renderWxText({ parsed: { type: 'Voice', duration_ms: 4200 } }), '【语音 4s】');
	assert.equal(segsToText([{ type: 'text', data: { text: 'hello' } }, { type: 'image', data: {} }]), 'hello【图片】');
	console.log('✓ 2. Safe defaults, 12-digit disjoint ID space, collision probe, helpers');
}

// 3. Full adapter E2E: token secrecy, serial send queue, honest errors, group gating + onebot wiring, QQ pass-through
{
	const stateDir = mkdtempSync(join(tmpdir(), 'wx-e2e-'));
	const logs = [];
	const napcatCalls = [];
	let napcatClient = null;
	const napcatSrv = createSimpleMockWsServer((ws) => {
		napcatClient = ws;
		ws.on('message', (buf) => {
			const msg = JSON.parse(buf.toString('utf8'));
			napcatCalls.push(msg);
			if (msg.action === 'slow_action') return;
			let data = null;
			if (msg.action === 'get_login_info') data = { user_id: 246801357, nickname: 'FishBot' };
			else if (msg.action === 'get_friend_list') data = [{ user_id: 10001, nickname: 'QQFriend' }];
			else if (msg.action === 'get_group_list') data = [{ group_id: 20002, group_name: 'QQGroup' }];
			else if (msg.action === 'get_group_info') data = { group_id: msg.params.group_id, group_name: 'RealQQGroup' };
			else if (msg.action === 'send_private_msg' || msg.action === 'send_group_msg') data = { message_id: 555 };
			ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: msg.echo }));
		});
	});

	let wxClient = null;
	const wxSrv = createSimpleMockWsServer((ws) => {
		wxClient = ws;
	}, 'token');

	const trace = [];
	let chatShouldFail = false;
	const httpSrv = createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
		if (req.url === '/status') {
			res.end(JSON.stringify({ status: '已登录', contacts: 2 }));
			return;
		}
		if (req.url === '/chat') {
			trace.push(`chat:start:${body.who}`);
			await new Promise((r) => setTimeout(r, 35));
			trace.push(`chat:end:${body.who}`);
			res.end(JSON.stringify({ success: !chatShouldFail }));
			return;
		}
		if (req.url === '/send') {
			trace.push(`send:start:${body.to}:${body.text}`);
			await new Promise((r) => setTimeout(r, 35));
			trace.push(`send:end:${body.to}:${body.text}`);
			res.end(JSON.stringify({ sent: true }));
			return;
		}
		res.statusCode = 404;
		res.end('{}');
	});

	const napAddr = await napcatSrv.listen();
	const wxAddr = await wxSrv.listen();
	const httpAddr = await new Promise((r) => httpSrv.listen(0, '127.0.0.1', () => r(httpSrv.address())));

	const seenVoicePaths = [];
	let voiceShouldFail = false;
	const adapter = createAdapter({
		log: (lvl, msg) => logs.push(`${lvl} ${msg}`),
		execFileImpl: async (_bin, args) => {
			seenVoicePaths.push(args[1]);
			assert.equal(existsSync(args[1]), true, 'temp voice file exists during invocation');
			if (voiceShouldFail) throw new Error('paplay failed');
			return { stdout: 'DONE', stderr: '' };
		},
		config: {
			listenHost: '127.0.0.1',
			listenPort: 0,
			adapterToken: 'adapter-secret-tok',
			napcatUrl: `ws://127.0.0.1:${napAddr.port}`,
			napcatToken: 'upstream-mock-tok',
			wxApi: `http://127.0.0.1:${httpAddr.port}`,
			wxWs: `ws://127.0.0.1:${wxAddr.port}`,
			wxToken: 'upstream-mock-tok',
			stateDir,
			ignoreWxGroups: false,
			groupAlwaysReply: false,
			maxVoiceBytes: 1024,
			chatSettleMs: 10
		}
	});

	const adAddr = await adapter.start();
	const dsBus = makeBus();
	const dsWs = new WebSocket(`ws://127.0.0.1:${adAddr.port}/?access_token=adapter-secret-tok`);
	await new Promise((resolve, reject) => {
		dsWs.onopen = resolve;
		dsWs.onerror = reject;
	});
	dsWs.onmessage = (ev) => dsBus.emit(JSON.parse(ev.data));

	const dsCall = (action, params) => new Promise((resolve) => {
		const echo = `c-${Math.random()}`;
		const handler = (m) => {
			if (m.echo !== echo) return;
			dsBus.off(handler);
			resolve(m);
		};
		dsBus.on(handler);
		dsWs.send(JSON.stringify({ action, params, echo }));
	});

	try {
		// Wait until NapCat login finishes so napcat.selfId is populated
		for (let i = 0; i < 40 && adapter.napcat.selfId === ''; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.equal(adapter.napcat.selfId, '246801357');
		for (let i = 0; i < 80 && !wxClient; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		if (!wxClient) throw new Error('wxClient did not connect');

		// Check no token leaked into logs
		const allLogs = logs.join('\n');
		assert.ok(!allLogs.includes('upstream-mock-tok'), 'upstream tokens must never appear in logs');

		// Group message with is_at_me=false must NOT contain forged @; is_at_me=true must use real NapCat selfId (never '9')
		const pNoAt = waitForEvent(dsBus, (m) => m.post_type === 'message' && m.message_type === 'group' && m.raw_message === 'plain group msg');
		wxClient.send(JSON.stringify({
			type: 'db_message',
			chat: 'room1@chatroom',
			chat_display: 'DevGroup',
			talker: 'wxid_member',
			talker_display: 'Bob',
			parsed: { type: 'Text', text: 'plain group msg' },
			local_id: 1,
			is_at_me: false
		}));
		const evNoAt = await pNoAt;
		const normNoAt = normalizeMessageEvent(evNoAt, { selfId: '246801357' });
		assert.equal(normNoAt.mentioned, false, 'non-@ group message must not be treated as mentioned');
		assert.ok(!normNoAt.text.includes('@9'), 'must never leak fake @9 text');

		const pAt = waitForEvent(dsBus, (m) => m.post_type === 'message' && m.message_type === 'group' && m.raw_message === 'ping bot');
		wxClient.send(JSON.stringify({
			type: 'db_message',
			chat: 'room1@chatroom',
			chat_display: 'DevGroup',
			talker: 'wxid_member',
			talker_display: 'Bob',
			parsed: { type: 'Text', text: 'ping bot' },
			local_id: 2,
			is_at_me: true
		}));
		const evAt = await pAt;
		const normAt = normalizeMessageEvent(evAt, { selfId: '246801357' });
		assert.equal(normAt.mentioned, true, 'real @me must trigger mentioned=true via real normalizeMessageEvent');
		assert.equal(normAt.text, 'ping bot');

		// Default-off group check on a second adapter instance with default parseConfig()
		{
			const defaultAdapter = createAdapter({
				log: () => {},
				config: {
					listenPort: 0,
					adapterToken: 'tok2',
					stateDir: join(stateDir, 'default-grp')
				}
			});
			const received = [];
			defaultAdapter.handleAction; // keep reference
			const origFan = defaultAdapter.wx.fanout;
			defaultAdapter.wx.fanout = (ev) => { received.push(ev); origFan(ev); };
			defaultAdapter.wx.handle({
				chat: 'room1@chatroom',
				talker: 'wxid_u',
				parsed: { type: 'Text', text: 'should drop' },
				local_id: 99
			});
			assert.equal(received.length, 0, 'default parseConfig() ignores @chatroom messages');
			await defaultAdapter.stop();
		}

		// Serialized outbound queue: concurrent sends to wxid_alice and wxid_bob cannot interleave!
		const aliceId = adapter.registry.wxidToId('wxid_alice', 'Alice');
		const bobId = adapter.registry.wxidToId('wxid_bob', 'Bob');
		const [resA, resB] = await Promise.all([
			dsCall('send_private_msg', { user_id: aliceId, message: [{ type: 'text', data: { text: 'one' } }] }),
			dsCall('send_msg', { message_type: 'private', user_id: bobId, message: [{ type: 'text', data: { text: 'two' } }] })
		]);
		assert.equal(resA.status, 'ok');
		assert.equal(resB.status, 'ok');
		assert.deepEqual(trace, [
			'chat:start:wxid_alice', 'chat:end:wxid_alice', 'send:start:wxid_alice:one', 'send:end:wxid_alice:one',
			'chat:start:wxid_bob', 'chat:end:wxid_bob', 'send:start:wxid_bob:two', 'send:end:wxid_bob:two'
		], 'concurrent WeChat sends must serialize strictly without cross-chat interleaving');

		// Chat switch failure must abort /send and return real OneBot failure
		trace.length = 0;
		chatShouldFail = true;
		const failRes = await dsCall('send_private_msg', { user_id: aliceId, message: [{ type: 'text', data: { text: 'never' } }] });
		assert.equal(failRes.status, 'failed', 'failed chat switch must return failed instead of fake ok');
		assert.deepEqual(trace, ['chat:start:wxid_alice', 'chat:end:wxid_alice'], '/send must not run after /chat failure');
		chatShouldFail = false;

		// Voice send writes accurate extension (.mp3 for ID3, .wav for RIFF) and cleans temp dir on success & failure
		const mp3B64 = 'base64://' + Buffer.from('ID3\x03\x00hello').toString('base64');
		const vOk = await dsCall('send_group_msg', {
			group_id: adapter.registry.wxidToId('room1@chatroom', 'DevGroup'),
			message: [{ type: 'record', data: { file: mp3B64 } }]
		});
		assert.equal(vOk.status, 'ok');
		assert.ok(seenVoicePaths[0].endsWith('.mp3'), 'MP3 payload written with .mp3 extension');
		assert.equal(existsSync(seenVoicePaths[0]), false, 'temp audio file must be cleaned up after success');

		voiceShouldFail = true;
		const wavB64 = 'base64://' + Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ').toString('base64');
		const vErr = await dsCall('send_private_msg', { user_id: aliceId, message: [{ type: 'record', data: { file: wavB64 } }] });
		assert.equal(vErr.status, 'failed');
		assert.ok(seenVoicePaths[1].endsWith('.wav'));
		assert.equal(existsSync(seenVoicePaths[1]), false, 'temp audio file must be cleaned up after failure');
		voiceShouldFail = false;

		// Reject oversized voice payload before invoking helper
		const bigRes = await dsCall('send_private_msg', {
			user_id: aliceId,
			message: [{ type: 'record', data: { file: Buffer.alloc(2048).toString('base64') } }]
		});
		assert.equal(bigRes.status, 'failed');

		// QQ actions pass through to NapCat; WeChat group info answered locally
		napcatCalls.length = 0;
		const qqDel = await dsCall('delete_msg', { message_id: 987654321 });
		const qqLike = await dsCall('send_like', { user_id: 10001, times: 1 });
		const qqRead = await dsCall('mark_msg_as_read', { user_id: 10001 });
		const qqProfile = await dsCall('set_qq_profile', { nickname: 'test' });
		const qqGrp = await dsCall('get_group_info', { group_id: 20002 });
		const wxGrpId = adapter.registry.wxidToId('room1@chatroom', 'DevGroup');
		const wxGrp = await dsCall('get_group_info', { group_id: wxGrpId });
		const wxLike = await dsCall('send_like', { user_id: aliceId, times: 1 });

		assert.equal(qqDel.status, 'ok');
		assert.equal(qqLike.status, 'ok');
		assert.equal(qqRead.status, 'ok');
		assert.equal(qqProfile.status, 'ok');
		assert.equal(qqGrp.data.group_name, 'RealQQGroup');
		assert.equal(wxGrp.data.group_name, 'DevGroup');
		assert.equal(wxLike.status, 'ok');
		assert.deepEqual(
			napcatCalls.map((c) => c.action),
			['delete_msg', 'send_like', 'mark_msg_as_read', 'set_qq_profile', 'get_group_info'],
			'QQ actions must pass through to NapCat while WeChat targets stay local'
		);

		// NapCat disconnect immediately rejects pending calls
		const inFlight = adapter.napcat.call('slow_action', {}, 10000);
		napcatClient.close();
		await assert.rejects(inFlight, /napcat disconnected/, 'disconnect must reject pending NapCat calls immediately');
	} finally {
		dsWs.close();
		await adapter.stop();
		await napcatSrv.close();
		await wxSrv.close();
		httpSrv.closeAllConnections?.();
		await new Promise((r) => httpSrv.close(r));
		rmSync(stateDir, { recursive: true, force: true });
	}
	console.log('✓ 3. E2E serial queue, fail-closed errors, group gate, onebot wiring, voice cleanup, QQ pass-through');
}

// Verify package.json and README have zero leftover personal tokens/paths
{
	const adapterSrc = readFileSync(new URL('../wechat/adapter.mjs', import.meta.url), 'utf8');
	assert.ok(!adapterSrc.includes('62811901aaAA'), 'leaked token must be absent');
	assert.ok(!adapterSrc.includes('/home/AIQQ'), 'author host path must be absent');
	assert.ok(!adapterSrc.includes('@小九'), 'hardcoded personal persona name must be absent');
	console.log('✓ 4. Static secret/hardcode regression check');
}

// 5. #474 regressions: fail-closed synthetic ID, ignoreWxGroups outbound guard, atomic save, chunked WS, guarded error, close reason <=123B, voice timeout >=190s
{
	assert.equal(isWxSyntheticId(800_000_000_001), true);
	assert.equal(isWxSyntheticId(899_999_999_999), true);
	assert.equal(isWxSyntheticId(799_999_999_999), false);
	assert.equal(isWxSyntheticId(900_000_000_000), false);
	assert.equal(isWxSyntheticId(10001), false);

	const regDir = mkdtempSync(join(tmpdir(), 'wx-atomic-'));
	try {
		const reg = new WxIdRegistry(regDir, () => {});
		reg.wxidToId('wxid_atomic', 'Atomic');
		const files = readdirSync(regDir);
		assert.deepEqual(files, ['wxid-map.json'], 'atomic save must not leave temp files behind');
		assert.ok(readFileSync(join(regDir, 'wxid-map.json'), 'utf8').includes('wxid_atomic'));
	} finally {
		rmSync(regDir, { recursive: true, force: true });
	}

	// Synthetic ID fail-closed + ignoreWxGroups outbound guard + voice timeout >= 190000
	const stateDir = mkdtempSync(join(tmpdir(), 'wx-474-'));
	const napcatSeen = [];
	const execOpts = [];
	const napcatSrv = createSimpleMockWsServer((ws) => {
		ws.on('message', (buf) => {
			const msg = JSON.parse(buf.toString('utf8'));
			napcatSeen.push(msg.action);
			ws.send(JSON.stringify({ status: 'ok', retcode: 0, echo: msg.echo, data: { ok: true } }));
		});
	});
	const nAddr = await napcatSrv.listen();
	const adapter = createAdapter({
		config: {
			listenHost: '127.0.0.1',
			listenPort: 0,
			adapterToken: 'tok-474',
			napcatUrl: `ws://127.0.0.1:${nAddr.port}/?access_token=upstream-mock-tok`,
			wxWs: 'ws://127.0.0.1:1/ws',
			wxApi: 'http://127.0.0.1:1',
			wxToken: 'wx-tok',
			stateDir,
			ignoreWxGroups: true
		},
		log: () => {},
		execFileImpl: async (_bin, _args, opts) => { execOpts.push(opts); return { stdout: 'DONE', stderr: '' }; }
	});
	const dsAddr = await adapter.start();
	const dsWs = new WebSocket(`ws://127.0.0.1:${dsAddr.port}/?access_token=tok-474`);
	await new Promise((res, rej) => { dsWs.onopen = res; dsWs.onerror = rej; });
	const call = (action, params) => new Promise((res) => {
		const echo = `${action}-${Math.random()}`;
		const onMsg = (ev) => {
			const msg = JSON.parse(String(ev.data));
			if (msg.echo === echo) { dsWs.removeEventListener('message', onMsg); res(msg); }
		};
		dsWs.addEventListener('message', onMsg);
		dsWs.send(JSON.stringify({ action, params, echo }));
	});
	try {
		napcatSeen.length = 0;
		const unknownId = 800_000_000_123;
		const privErr = await call('send_private_msg', { user_id: unknownId, message: [{ type: 'text', data: { text: 'hi' } }] });
		assert.equal(privErr.status, 'failed');
		const grpErr = await call('send_group_msg', { group_id: unknownId, message: [{ type: 'text', data: { text: 'hi' } }] });
		assert.equal(grpErr.status, 'failed');
		const gInfo = await call('get_group_info', { group_id: unknownId });
		assert.equal(gInfo.data, null);
		const sInfo = await call('get_stranger_info', { user_id: unknownId });
		assert.equal(sInfo.data, null);
		const hist = await call('get_friend_msg_history', { user_id: unknownId });
		assert.deepEqual(hist.data, { messages: [] });
		const like = await call('send_like', { user_id: unknownId, times: 1 });
		assert.equal(like.data, null);
		assert.deepEqual(napcatSeen.filter((a) => a !== 'get_login_info'), [], 'unmapped synthetic WeChat IDs must never reach NapCat');

		// Persisted @chatroom blocked when ignoreWxGroups=true
		const persistedRoomId = adapter.registry.wxidToId('persisted@chatroom', 'OldGroup');
		const blockedGrp = await call('send_group_msg', { group_id: persistedRoomId, message: [{ type: 'text', data: { text: 'hi' } }] });
		assert.equal(blockedGrp.status, 'failed');
		assert.match(String(blockedGrp.wording || ''), /wx groups disabled/);

		// Voice timeout >= 190000ms
		const aliceId = adapter.registry.wxidToId('wxid_voice_474', 'VoiceAlice');
		adapter.wx.ensureChat = async () => {};
		await adapter.wx.sendVoice(aliceId, Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ').toString('base64'));
		assert.ok(execOpts[0]?.timeout >= 190000, `expected timeout >= 190000, got ${execOpts[0]?.timeout}`);
	} finally {
		dsWs.close();
		await adapter.stop();
		await napcatSrv.close();
		rmSync(stateDir, { recursive: true, force: true });
	}

	// ws-server: fragmented large frame, unattached error listener does not crash, close reason truncated <= 123B
	let gotLen = 0;
	let serverClient = null;
	const chunkSrv = createWsServer({
		host: '127.0.0.1',
		port: 0,
		token: 'chunk-tok',
		onConnection: (ws) => {
			serverClient = ws;
			ws.on('message', (buf) => {
				gotLen = buf.length;
				ws.close(1000, 'x'.repeat(200));
			});
		}
	});
	const cAddr = await chunkSrv.listen();
	try {
		const big = Buffer.alloc(300 * 1024, 0x41);
		const closeLen = await new Promise((resolve, reject) => {
			const sock = net.connect(cAddr.port, '127.0.0.1');
			const key = Buffer.from('1234567890abcdef').toString('base64');
			sock.once('error', reject);
			sock.on('connect', () => {
				sock.write(
					`GET /?access_token=chunk-tok HTTP/1.1\r\nHost: 127.0.0.1:${cAddr.port}\r\n` +
					`Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
				);
			});
			let handshakeDone = false;
			let rx = Buffer.alloc(0);
			sock.on('data', (chunk) => {
				if (!handshakeDone) {
					rx = Buffer.concat([rx, chunk]);
					if (!rx.includes('\r\n\r\n')) return;
					handshakeDone = true;
					rx = Buffer.alloc(0);
					// Build masked frame and drip in 16KB TCP chunks
					const hdr = Buffer.alloc(10);
					hdr[0] = 0x81;
					hdr[1] = 0x80 | 127;
					hdr.writeBigUInt64BE(BigInt(big.length), 2);
					const mask = Buffer.from([1, 2, 3, 4]);
					const masked = Buffer.from(big);
					for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
					const frame = Buffer.concat([hdr, mask, masked]);
					for (let i = 0; i < frame.length; i += 16384) sock.write(frame.subarray(i, i + 16384));
					return;
				}
				rx = Buffer.concat([rx, chunk]);
				if (rx.length >= 4 && (rx[0] & 0x0f) === 0x08) {
					const rlen = rx[1] & 0x7f;
					const payloadLen = rlen === 126 ? rx.readUInt16BE(2) : rlen;
					resolve(payloadLen);
					sock.destroy();
				}
			});
		});
		assert.equal(gotLen, big.length);
		assert.ok(closeLen <= 125, `close frame payload must be <= 125 bytes, got ${closeLen}`);
		// Emitting socket error with no 'error' listener on WsClient must not throw ERR_UNHANDLED_ERROR
		assert.ok(serverClient);
		serverClient.socket.emit('error', new Error('simulated ECONNRESET'));
	} finally {
		await chunkSrv.close();
	}
	console.log('✓ 5. #474 synthetic ID fail-closed, ignoreWxGroups outbound guard, atomic save, chunked WS, error guard, close reason clamp, voice timeout');
}
