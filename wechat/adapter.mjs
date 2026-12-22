#!/usr/bin/env node
// @ts-check
/**
 * OneBot v11 aggregator merging QQ (NapCat) and WeChat (MimicWX) into one OneBot stream.
 *
 *   NapCat  (ws://127.0.0.1:3001) ─┐
 *                                  ├─→ adapter (ws://127.0.0.1:3002) ─→ fish-soul
 *   MimicWX (ws://127.0.0.1:8898/ws)┘
 *
 * Security & correctness invariants:
 * - Zero external npm dependencies (uses Node built-in WebSocket + ./ws-server.mjs).
 * - Loopback binding + fail-closed ADAPTER_TOKEN + browser Origin rejection.
 * - Disjoint 12-digit WeChat synthetic ID space [800_000_000_000..899_999_999_999] with collision probing.
 * - WeChat groups ignored by default unless WX_ENABLE_GROUPS=1; @ mentions never forged by default.
 * - Single FIFO send queue serializes all WeChat UI interactions; chat switch errors abort sending;
 *   OneBot callers receive real success/failure rather than early fake-ok replies.
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WS_READY_STATE, createWsServer } from './ws-server.mjs';

const WX_ID_BASE = 800_000_000_000;
const WX_ID_SPAN = 100_000_000_000;
const SEEN_LIMIT = 5000;
const SENT_ID_LIMIT = 2000;
const WX_MAX_ENTRIES = 50_000;

/**
 * Check whether a numeric OneBot ID belongs to the disjoint WeChat synthetic ID band.
 * @param {number | string} id
 * @returns {boolean}
 */
export function isWxSyntheticId(id) {
	const n = Number(id);
	return Number.isFinite(n) && n >= WX_ID_BASE && n < WX_ID_BASE + WX_ID_SPAN;
}

/**
 * Parse runtime configuration from environment variables with safe defaults.
 * @param {Record<string, string | undefined>} [env]
 */
export function parseConfig(env = process.env) {
	return {
		listenHost: env.ADAPTER_HOST || '127.0.0.1',
		listenPort: Number(env.ADAPTER_PORT ?? 3002),
		adapterToken: String(env.ADAPTER_TOKEN || ''),
		napcatUrl: env.NAPCAT_URL || 'ws://127.0.0.1:3001',
		napcatToken: String(env.NAPCAT_TOKEN || ''),
		wxApi: env.WX_API || 'http://127.0.0.1:8898',
		wxWs: env.WX_WS || 'ws://127.0.0.1:8898/ws',
		wxToken: String(env.WX_TOKEN || ''),
		stateDir: env.ADAPTER_STATE || join(homedir(), '.fish-soul', 'wx-adapter'),
		voiceScript: env.WX_VOICE_SCRIPT || join(import.meta.dirname, 'send_voice.py'),
		pythonBin: env.WX_PYTHON || 'python3',
		ignoreWxGroups: env.WX_ENABLE_GROUPS !== '1',
		groupAlwaysReply: env.WX_GROUP_ALWAYS_REPLY === '1',
		maxVoiceBytes: Number(env.WX_MAX_VOICE_BYTES ?? 10 * 1024 * 1024),
		chatSettleMs: Number(env.WX_CHAT_SETTLE_MS ?? 1200)
	};
}

function defaultLog(lvl, msg) {
	const ts = new Date().toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
	console.log(`[${ts}] ${lvl} ${msg}`);
}

/**
 * Deterministic collision-free mapping between WeChat wxid strings and synthetic OneBot numeric IDs.
 * IDs live in [800_000_000_000, 899_999_999_999], disjoint from 5-11 digit QQ user/group IDs.
 */
export class WxIdRegistry {
	/**
	 * @param {string} stateDir
	 * @param {(lvl: string, msg: string) => void} [log]
	 */
	constructor(stateDir, log = defaultLog) {
		this.stateDir = stateDir;
		this.mapFile = join(stateDir, 'wxid-map.json');
		this.log = log;
		/** @type {Record<string, { id: number, name: string }>} */
		this.wxidMap = Object.create(null);
		/** @type {Record<number, string>} */
		this.idMap = Object.create(null);
	}

	load() {
		this.wxidMap = Object.create(null);
		this.idMap = Object.create(null);
		try {
			if (existsSync(this.mapFile)) {
				const raw = JSON.parse(readFileSync(this.mapFile, 'utf8'));
				if (raw && typeof raw === 'object') {
					for (const [wxid, entry] of Object.entries(raw)) {
						if (!entry || typeof entry !== 'object') continue;
						const id = Number(entry.id);
						if (!Number.isSafeInteger(id) || id <= 0) continue;
						this.wxidMap[wxid] = { id, name: String(entry.name || '') };
						this.idMap[id] = wxid;
					}
				}
			}
		} catch (e) {
			this.log('WARN', 'map load failed: ' + (e instanceof Error ? e.message : String(e)));
		}
	}

	save() {
		let tmpFile = '';
		try {
			mkdirSync(dirname(this.mapFile), { recursive: true, mode: 0o700 });
			tmpFile = `${this.mapFile}.tmp.${process.pid}.${Date.now()}`;
			writeFileSync(tmpFile, JSON.stringify(this.wxidMap, null, 2), { mode: 0o600 });
			renameSync(tmpFile, this.mapFile);
			tmpFile = '';
		} catch (e) {
			if (tmpFile !== '') {
				try { rmSync(tmpFile, { force: true }); } catch { /* ignore temp cleanup failure */ }
			}
			this.log('WARN', 'map save failed: ' + (e instanceof Error ? e.message : String(e)));
		}
	}

	/**
	 * Map a wxid to a stable unique synthetic ID, probing forward on hash collision.
	 * @param {string} wxid
	 * @param {string} [name]
	 * @returns {number}
	 */
	wxidToId(wxid, name = '') {
		const key = String(wxid || '');
		const existing = this.wxidMap[key];
		if (existing) {
			if (name && existing.name !== name) {
				existing.name = name;
				this.save();
			}
			return existing.id;
		}
		const h = createHash('sha256').update('wx:' + key).digest();
		const offset = Number(BigInt('0x' + h.subarray(0, 6).toString('hex')) % BigInt(WX_ID_SPAN));
		let candidate = WX_ID_BASE + offset;
		let probes = 0;
		while (this.idMap[candidate] !== undefined && this.idMap[candidate] !== key) {
			probes++;
			if (probes >= WX_ID_SPAN) throw new Error('wxid registry exhausted');
			candidate = WX_ID_BASE + ((candidate - WX_ID_BASE + 1) % WX_ID_SPAN);
		}
		const keys = Object.keys(this.wxidMap);
		if (keys.length >= WX_MAX_ENTRIES) {
			const oldestWxid = keys[0];
			const oldest = this.wxidMap[oldestWxid];
			delete this.wxidMap[oldestWxid];
			if (oldest && this.idMap[oldest.id] === oldestWxid) delete this.idMap[oldest.id];
			this.log('WARN', `wxid map reached cap ${WX_MAX_ENTRIES}, evicted oldest entry`);
		}
		this.wxidMap[key] = { id: candidate, name: name || '' };
		this.idMap[candidate] = key;
		this.save();
		return candidate;
	}

	/** @param {number | string} id */
	idToWxid(id) {
		const num = Number(id);
		if (!Number.isSafeInteger(num)) return null;
		return this.idMap[num] || null;
	}

	/** @param {string} wxid */
	getMeta(wxid) {
		return this.wxidMap[wxid] || null;
	}

	listFriends() {
		return Object.keys(this.wxidMap)
			.filter((wxid) => !wxid.endsWith('@chatroom'))
			.map((wxid) => ({
				user_id: this.wxidMap[wxid].id,
				nickname: this.wxidMap[wxid].name || wxid,
				remark: ''
			}));
	}

	listGroups() {
		return Object.keys(this.wxidMap)
			.filter((wxid) => wxid.endsWith('@chatroom'))
			.map((wxid) => ({
				group_id: this.wxidMap[wxid].id,
				group_name: this.wxidMap[wxid].name || wxid,
				member_count: 0
			}));
	}
}

/**
 * Derive a deterministic positive message_id scoped by chat + local_id.
 * @param {string} chat
 * @param {number | string | undefined} localId
 * @returns {number}
 */
export function wxMessageId(chat, localId) {
	const key = `${String(chat || '')}#${String(localId ?? '')}`;
	const digest = createHash('sha256').update(key).digest();
	return (digest.readUInt32BE(0) * 0x10000 + digest.readUInt16BE(4)) || 1;
}

/**
 * Inspect magic bytes to pick an accurate audio file extension.
 * @param {Buffer} buf
 * @returns {string}
 */
export function detectAudioExt(buf) {
	if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WAVE') {
		return '.wav';
	}
	if (buf.length >= 3 && buf.subarray(0, 3).toString('latin1') === 'ID3') return '.mp3';
	if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return '.mp3';
	if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'OggS') return '.ogg';
	return '.bin';
}

/**
 * Render an inbound MimicWX message payload to plain text.
 * @param {any} m
 * @returns {string}
 */
export function renderWxText(m) {
	const p = m?.parsed || {};
	const t = p.type || p.Type || '';
	switch (t) {
		case 'Text': return String(p.text != null ? p.text : (p.Text != null ? p.Text : m?.content || ''));
		case 'Image': return '【图片】';
		case 'Voice': {
			const ms = p.duration_ms != null ? p.duration_ms : p.durationMs;
			return ms ? `【语音 ${Math.round(ms / 1000)}s】` : '【语音】';
		}
		case 'Video': return '【视频】';
		case 'Emoji': return '【表情】';
		case 'App': return '【链接】' + (p.title || '');
		case 'File': return '【文件】' + (p.file_name || '');
		default: {
			const raw = String(m?.content || '');
			return raw.length > 500 ? raw.slice(0, 500) : raw;
		}
	}
}

/**
 * Convert OneBot message segments or string to plain text for WeChat sending.
 * @param {string | any[]} segs
 * @returns {string}
 */
export function segsToText(segs) {
	if (typeof segs === 'string') return segs;
	if (!Array.isArray(segs)) return String(segs == null ? '' : segs);
	return segs.map((s) => {
		if (!s || typeof s !== 'object') return '';
		if (s.type === 'text') return (s.data && s.data.text) || '';
		if (s.type === 'at') return '@' + ((s.data && s.data.qq) || '') + ' ';
		if (s.type === 'image') return '【图片】';
		return '';
	}).join('').trim();
}

function wsFrameToString(data) {
	if (typeof data === 'string') return data;
	if (Buffer.isBuffer(data)) return data.toString('utf8');
	if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
	if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
	return String(data ?? '');
}

function attachWsEvents(ws, handlers) {
	if (typeof ws.on === 'function') {
		ws.on('open', handlers.onOpen);
		ws.on('message', (data) => handlers.onMessage(wsFrameToString(data)));
		ws.on('close', handlers.onClose);
		ws.on('error', handlers.onError);
		return;
	}
	ws.addEventListener('open', handlers.onOpen);
	ws.addEventListener('message', (ev) => handlers.onMessage(wsFrameToString(ev.data)));
	ws.addEventListener('close', handlers.onClose);
	ws.addEventListener('error', (ev) => handlers.onError(ev?.error || new Error(ev?.message || 'WebSocket error')));
}

function execFileAsync(bin, args, opts) {
	return new Promise((resolve, reject) => {
		execFile(bin, args, opts, (err, stdout, stderr) => {
			if (err) {
				err.stderr = stderr;
				reject(err);
				return;
			}
			resolve({ stdout, stderr });
		});
	});
}

class NapCatLink {
	constructor(cfg, { log, WebSocketImpl, onEvent }) {
		this.cfg = cfg;
		this.log = log;
		this.WebSocketImpl = WebSocketImpl;
		this.onEvent = onEvent;
		this.ws = null;
		this.selfId = '';
		this.pending = new Map();
		this.seq = 1;
		this.ready = false;
		this.stopped = true;
		this.reconnectTimer = null;
	}

	start() {
		this.stopped = false;
		this.connect();
	}

	stop() {
		this.stopped = true;
		if (this.reconnectTimer !== null) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		this.rejectAllPending('napcat stopped');
		if (this.ws) {
			try { this.ws.close(); } catch { /* ignore socket close error on shutdown */ }
			this.ws = null;
		}
		this.ready = false;
	}

	rejectAllPending(reason) {
		for (const [echo, p] of this.pending) {
			clearTimeout(p.timer);
			p.reject(new Error(reason));
			this.pending.delete(echo);
		}
	}

	connect() {
		if (this.stopped) return;
		const url = new URL(this.cfg.napcatUrl);
		if (this.cfg.napcatToken) url.searchParams.set('access_token', this.cfg.napcatToken);
		// Never log query parameters containing access_token.
		this.log('INFO', `NapCat connecting ${this.cfg.napcatUrl}`);
		const ws = new this.WebSocketImpl(url.toString());
		this.ws = ws;
		attachWsEvents(ws, {
			onOpen: async () => {
				if (this.ws !== ws || this.stopped) return;
				this.ready = true;
				this.log('INFO', 'NapCat connected');
				try {
					const info = await this.call('get_login_info', {});
					this.selfId = String(info?.user_id ?? '');
					this.log('INFO', `NapCat login: ${info?.nickname} / ${this.selfId}`);
				} catch (e) {
					this.log('WARN', 'get_login_info failed: ' + (e instanceof Error ? e.message : String(e)));
				}
			},
			onMessage: (text) => {
				if (this.ws !== ws) return;
				this.onMessage(text);
			},
			onClose: () => {
				if (this.ws !== ws) return;
				this.ready = false;
				this.ws = null;
				this.rejectAllPending('napcat disconnected');
				if (this.stopped) return;
				this.log('WARN', 'NapCat closed, retry in 3s');
				if (this.reconnectTimer === null) {
					this.reconnectTimer = setTimeout(() => {
						this.reconnectTimer = null;
						this.connect();
					}, 3000);
					this.reconnectTimer.unref?.();
				}
			},
			onError: (e) => {
				this.log('WARN', 'NapCat error: ' + (e instanceof Error ? e.message : String(e)));
			}
		});
	}

	onMessage(text) {
		let d;
		try { d = JSON.parse(text); } catch { return; }
		if (d && d.echo && this.pending.has(d.echo)) {
			const p = this.pending.get(d.echo);
			this.pending.delete(d.echo);
			clearTimeout(p.timer);
			if (d.status === 'ok' || d.retcode === 0) p.resolve(d.data);
			else p.reject(new Error(d.wording || d.message || 'napcat error'));
			return;
		}
		if (d && d.post_type) this.onEvent(d);
	}

	call(action, params = {}, timeoutMs = 15000) {
		if (!this.ws || this.ws.readyState !== 1) {
			return Promise.reject(new Error('napcat not connected'));
		}
		const echo = `ad_${this.seq++}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(echo);
				reject(new Error(action + ' timeout'));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(echo, { resolve, reject, timer });
			try {
				this.ws.send(JSON.stringify({ action, params, echo }));
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(echo);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}
}

class WxLink {
	constructor(cfg, { log, registry, napcat, WebSocketImpl, fetchImpl, execFileImpl, fanout }) {
		this.cfg = cfg;
		this.log = log;
		this.registry = registry;
		this.napcat = napcat;
		this.WebSocketImpl = WebSocketImpl;
		this.fetchImpl = fetchImpl;
		this.execFileImpl = execFileImpl;
		this.fanout = fanout;
		this.ws = null;
		this.seen = new Set();
		this.sentIds = new Set();
		this.connected = false;
		this.stopped = true;
		this.reconnectTimer = null;
		this.sendChain = Promise.resolve();
	}

	async start() {
		this.stopped = false;
		try {
			const st = await this.api('/status');
			if (st && st.status === '已登录') this.log('INFO', `MimicWX ready, contacts=${st.contacts}`);
			else this.log('WARN', 'MimicWX not logged in: ' + JSON.stringify(st));
		} catch (e) {
			this.log('WARN', 'MimicWX status: ' + (e instanceof Error ? e.message : String(e)));
		}
		this.connect();
	}

	stop() {
		this.stopped = true;
		if (this.reconnectTimer !== null) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.ws) {
			try { this.ws.close(); } catch { /* ignore socket close error on shutdown */ }
			this.ws = null;
		}
		this.connected = false;
	}

	connect() {
		if (this.stopped) return;
		const url = new URL(this.cfg.wxWs);
		if (this.cfg.wxToken) url.searchParams.set('token', this.cfg.wxToken);
		this.log('INFO', `MimicWX WS connecting ${this.cfg.wxWs}`);
		const ws = new this.WebSocketImpl(url.toString());
		this.ws = ws;
		attachWsEvents(ws, {
			onOpen: () => {
				if (this.ws !== ws || this.stopped) return;
				this.connected = true;
				this.log('INFO', 'MimicWX WS connected');
			},
			onMessage: (text) => {
				if (this.ws !== ws) return;
				let d;
				try { d = JSON.parse(text); } catch { return; }
				if (d && d.type === 'db_message') this.handle(d);
			},
			onClose: () => {
				if (this.ws !== ws) return;
				this.connected = false;
				this.ws = null;
				if (this.stopped) return;
				this.log('WARN', 'MimicWX WS closed, retry 5s');
				if (this.reconnectTimer === null) {
					this.reconnectTimer = setTimeout(() => {
						this.reconnectTimer = null;
						this.connect();
					}, 5000);
					this.reconnectTimer.unref?.();
				}
			},
			onError: (e) => {
				this.log('WARN', 'MimicWX WS error: ' + (e instanceof Error ? e.message : String(e)));
			}
		});
	}

	async api(path, opts = {}) {
		const headers = { 'Content-Type': 'application/json' };
		if (this.cfg.wxToken) headers.Authorization = 'Bearer ' + this.cfg.wxToken;
		const r = await this.fetchImpl(this.cfg.wxApi + path, {
			method: opts.method || 'GET',
			body: opts.body,
			headers,
			signal: AbortSignal.timeout(45000)
		});
		if (!r.ok) throw new Error(`${path} HTTP ${r.status}`);
		return r.json();
	}

	enqueueSend(fn) {
		const run = this.sendChain.then(fn, fn);
		this.sendChain = run.catch(() => { /* keep serial queue moving after an error */ });
		return run;
	}

	recordSentId(id) {
		this.sentIds.add(id);
		if (this.sentIds.size > SENT_ID_LIMIT) {
			this.sentIds.delete(this.sentIds.values().next().value);
		}
	}

	hasSentMessageId(id) {
		return this.sentIds.has(Number(id));
	}

	handle(m) {
		const chat = String(m?.chat || '');
		if (!chat || m?.is_self) return;

		const isGroup = chat.endsWith('@chatroom');
		if (this.cfg.ignoreWxGroups && isGroup) return;

		const wxid = String(m.talker || chat || '');
		if (!wxid) return;
		const name = m.talker_display || m.chat_display || wxid;
		const seenKey = `${chat}#${m.local_id}`;
		if (this.seen.has(seenKey)) return;
		this.seen.add(seenKey);
		if (this.seen.size > SEEN_LIMIT) {
			const it = this.seen.values();
			for (let i = 0; i < 1000; i++) this.seen.delete(it.next().value);
		}

		const text = renderWxText(m);
		if (!text) return;

		const botSelfId = String(this.napcat.selfId || '');
		const numericSelfId = Number(botSelfId) || 0;
		const msgId = wxMessageId(chat, m.local_id);
		const timeSec = Math.floor(Number(m.create_time) || Date.now() / 1000);

		if (isGroup) {
			const gid = this.registry.wxidToId(chat, m.chat_display || chat);
			const uid = this.registry.wxidToId(wxid, name);
			this.log('INFO', `WX群 入站 [${m.chat_display || chat}] ${name}: ${text.slice(0, 30)}`);
			const isAtMe = m.is_at_me === true || this.cfg.groupAlwaysReply;
			const segs = isAtMe && botSelfId !== ''
				? [{ type: 'at', data: { qq: botSelfId } }, { type: 'text', data: { text } }]
				: [{ type: 'text', data: { text } }];
			this.fanout({
				post_type: 'message',
				message_type: 'group',
				sub_type: 'normal',
				time: timeSec,
				self_id: numericSelfId,
				message_id: msgId,
				group_id: gid,
				user_id: uid,
				raw_message: text,
				message: segs,
				sender: { user_id: uid, nickname: name, card: name },
				_wx: { wxid, chat, local_id: m.local_id, group: true }
			});
			return;
		}

		const uid = this.registry.wxidToId(wxid, name);
		this.log('INFO', `WX 入站 ${name}: ${text.slice(0, 40)}`);
		this.fanout({
			post_type: 'message',
			message_type: 'private',
			sub_type: 'friend',
			time: timeSec,
			self_id: numericSelfId,
			message_id: msgId,
			user_id: uid,
			raw_message: text,
			message: [{ type: 'text', data: { text } }],
			sender: { user_id: uid, nickname: name, card: '' },
			_wx: { wxid, chat, local_id: m.local_id }
		});
	}

	async ensureChat(wxid) {
		const r = await this.api('/chat', { method: 'POST', body: JSON.stringify({ who: wxid }) });
		if (!r || r.success === false) {
			throw new Error(`switch chat failed for ${wxid}: ${JSON.stringify(r)}`);
		}
		if (this.cfg.chatSettleMs > 0) {
			await new Promise((res) => setTimeout(res, this.cfg.chatSettleMs));
		}
	}

	async send(userId, text) {
		const wxid = this.registry.idToWxid(userId);
		if (!wxid) throw new Error('unknown wx target ' + userId);
		const content = String(text ?? '');
		if (!content) throw new Error('empty wx text');
		return this.enqueueSend(async () => {
			await this.ensureChat(wxid);
			const r = await this.api('/send', { method: 'POST', body: JSON.stringify({ to: wxid, text: content }) });
			if (!r || !r.sent) throw new Error('wx send failed: ' + JSON.stringify(r));
			this.log('INFO', `WX 出站 → ${wxid}: ${content.slice(0, 30)}`);
			const messageId = wxMessageId(wxid, `${Date.now()}-${Math.random()}`);
			this.recordSentId(messageId);
			return { message_id: messageId };
		});
	}

	async sendVoice(userId, fileData) {
		const wxid = this.registry.idToWxid(userId);
		if (!wxid) throw new Error('unknown wx target ' + userId);
		let b64 = String(fileData || '').trim();
		if (b64.startsWith('base64://')) b64 = b64.slice(9);
		else {
			const dataPrefix = /^data:[^;,]*;base64,/i.exec(b64);
			if (dataPrefix) b64 = b64.slice(dataPrefix[0].length);
		}
		const maxB64Len = Math.ceil(this.cfg.maxVoiceBytes / 3) * 4 + 4;
		if (b64.length > maxB64Len) throw new Error('voice payload too large');
		const buf = Buffer.from(b64, 'base64');
		if (!buf.length) throw new Error('empty voice data');
		if (buf.length > this.cfg.maxVoiceBytes) throw new Error('voice payload too large');

		return this.enqueueSend(async () => {
			await this.ensureChat(wxid);
			const dir = mkdtempSync(join(tmpdir(), 'wxvoice-'));
			const tmpAudio = join(dir, `voice${detectAudioExt(buf)}`);
			try {
				writeFileSync(tmpAudio, buf, { mode: 0o600 });
				this.log('INFO', `WX 语音出站 → ${wxid} (${buf.length} bytes)`);
				const { stdout } = await this.execFileImpl(this.cfg.pythonBin, [this.cfg.voiceScript, tmpAudio], {
					env: process.env,
					timeout: 190000
				});
				this.log('INFO', 'send_voice.py ok: ' + String(stdout || '').trim().slice(0, 100));
				const messageId = wxMessageId(wxid, `voice-${Date.now()}-${Math.random()}`);
				this.recordSentId(messageId);
				return { message_id: messageId };
			} catch (err) {
				const detail = err?.stderr ? ` / ${String(err.stderr).slice(0, 200)}` : '';
				this.log('WARN', 'send_voice.py failed: ' + (err instanceof Error ? err.message : String(err)) + detail);
				throw err;
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
}

/**
 * Create an isolated OneBot v11 aggregator instance.
 * @param {any} [options]
 */
export function createAdapter(options = {}) {
	const cfg = { ...parseConfig(options.env), ...(options.config || {}) };
	const log = options.log || defaultLog;
	const WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
	const fetchImpl = options.fetchImpl || globalThis.fetch;
	const execFileImpl = options.execFileImpl || execFileAsync;

	const registry = new WxIdRegistry(cfg.stateDir, log);
	const downstream = new Set();

	function fanout(obj) {
		if (obj && obj.post_type === 'message') {
			const kind = obj.message_type === 'group' ? (obj._wx ? 'WX群' : 'QQ群') : (obj._wx ? 'WX' : 'QQ私聊');
			const who = (obj.sender && obj.sender.nickname) || obj.user_id;
			const txt = String(obj.raw_message || '').slice(0, 30);
			log('INFO', `转发 ${kind} [${obj.group_id || obj.user_id}] ${who}: ${txt}`);
		}
		const payload = JSON.stringify(obj);
		for (const client of downstream) {
			if (client.readyState === WS_READY_STATE.OPEN) {
				try { client.send(payload); } catch { /* skip broken downstream client */ }
			}
		}
	}

	const napcat = new NapCatLink(cfg, { log, WebSocketImpl, onEvent: fanout });
	const wx = new WxLink(cfg, { log, registry, napcat, WebSocketImpl, fetchImpl, execFileImpl, fanout });

	async function sendToWeChat(targetId, segs) {
		const wxid = registry.idToWxid(targetId);
		if (!wxid) throw new Error(`unknown wechat synthetic id: ${targetId}`);
		if (cfg.ignoreWxGroups && wxid.endsWith('@chatroom')) throw new Error('wx groups disabled');
		const recSeg = Array.isArray(segs) ? segs.find((x) => x && x.type === 'record') : null;
		if (recSeg) {
			/** @type {any} */
			const r = await wx.sendVoice(targetId, recSeg.data && recSeg.data.file);
			return { message_id: r.message_id };
		}
		const text = segsToText(segs);
		/** @type {any} */
		const r = await wx.send(targetId, text);
		return { message_id: r.message_id };
	}

	async function handleAction(action, p = {}) {
		switch (action) {
			case 'get_login_info': {
				const qq = await napcat.call('get_login_info', {}).catch(() => null);
				return qq ? { user_id: Number(qq.user_id), nickname: qq.nickname } : { user_id: 0, nickname: 'adapter' };
			}
			case 'get_status':
				return { online: napcat.ready, wx_connected: wx.connected, good: true };
			case 'get_version_info':
				return { app_name: 'wx-adapter', app_version: '1.1.0', protocol_version: 'v11' };

			case 'get_friend_list': {
				const qqList = await napcat.call('get_friend_list', {}).catch(() => []);
				const wxList = registry.listFriends();
				return (Array.isArray(qqList) ? qqList : []).concat(wxList);
			}
			case 'get_group_list': {
				const qqList = await napcat.call('get_group_list', {}).catch(() => []);
				return (Array.isArray(qqList) ? qqList : []).concat(registry.listGroups());
			}
			case 'get_group_info': {
				const gid = Number(p.group_id);
				const wxid = registry.idToWxid(gid);
				if (wxid) {
					return {
						group_id: gid,
						group_name: registry.getMeta(wxid)?.name || wxid,
						member_count: 0
					};
				}
				if (isWxSyntheticId(gid)) return null;
				return await napcat.call('get_group_info', { group_id: gid });
			}
			case 'get_stranger_info': {
				const id = Number(p.user_id);
				const wxid = registry.idToWxid(id);
				if (wxid) return { user_id: id, nickname: registry.getMeta(wxid)?.name || wxid };
				if (isWxSyntheticId(id)) return null;
				return await napcat.call('get_stranger_info', { user_id: id });
			}

			case 'send_private_msg': {
				const uid = Number(p.user_id);
				if (registry.idToWxid(uid)) return await sendToWeChat(uid, p.message);
				if (isWxSyntheticId(uid)) throw new Error(`unknown wechat synthetic id: ${uid}`);
				return await napcat.call('send_private_msg', { user_id: uid, message: p.message }, 30000);
			}
			case 'send_group_msg': {
				const gid = Number(p.group_id);
				if (registry.idToWxid(gid)) return await sendToWeChat(gid, p.message);
				if (isWxSyntheticId(gid)) throw new Error(`unknown wechat synthetic id: ${gid}`);
				return await napcat.call('send_group_msg', { group_id: gid, message: p.message }, 30000);
			}
			case 'send_msg': {
				if (p.message_type === 'private' || (p.user_id !== undefined && p.group_id === undefined)) {
					return await handleAction('send_private_msg', p);
				}
				return await handleAction('send_group_msg', p);
			}

			case 'get_msg':
				return await napcat.call('get_msg', { message_id: Number(p.message_id) }).catch(() => null);
			case 'get_friend_msg_history':
			case 'get_group_msg_history': {
				const id = Number(p.user_id || p.group_id);
				if (registry.idToWxid(id) || isWxSyntheticId(id)) return { messages: [] };
				return await napcat.call(action, p);
			}

			case 'set_input_status':
			case 'mark_msg_as_read':
			case 'send_like': {
				const target = Number(p.user_id || p.group_id);
				if (registry.idToWxid(target) || isWxSyntheticId(target)) return null;
				return await napcat.call(action, p);
			}
			case 'delete_msg': {
				if (wx.hasSentMessageId(p.message_id)) return null;
				return await napcat.call(action, p);
			}

			default:
				return await napcat.call(action, p);
		}
	}

	const wss = createWsServer({
		host: cfg.listenHost,
		port: cfg.listenPort,
		token: cfg.adapterToken,
		log,
		onConnection: (ws, req) => {
			log('INFO', `downstream connected from ${req.socket.remoteAddress}`);
			downstream.add(ws);
			ws.on('close', () => {
				downstream.delete(ws);
				log('INFO', 'downstream closed');
			});
			ws.on('error', () => {
				downstream.delete(ws);
			});
			ws.on('message', async (buf) => {
				let req2;
				try { req2 = JSON.parse(buf.toString()); } catch { return; }
				const action = req2?.action;
				const params = req2?.params || {};
				const echo = req2?.echo;
				const reply = (data, ok, err) => {
					if (echo === undefined) return;
					const body = ok
						? { status: 'ok', retcode: 0, data, echo }
						: { status: 'failed', retcode: 1400, wording: err, data: null, echo };
					try { ws.send(JSON.stringify(body)); } catch { /* ignore send error after disconnect */ }
				};
				try {
					const data = await handleAction(action, params);
					reply(data, true);
				} catch (e) {
					const msg = e instanceof Error ? e.message : String(e);
					log('WARN', `action ${action} failed: ${msg}`);
					reply(null, false, msg);
				}
			});
		}
	});

	return {
		registry,
		napcat,
		wx,
		handleAction,
		address: () => wss.address(),
		async start({ connectUpstreams = true } = {}) {
			registry.load();
			mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
			const addr = await wss.listen();
			log('INFO', `adapter listening ws://${cfg.listenHost}:${addr.port}`);
			if (connectUpstreams) {
				napcat.start();
				wx.start().catch((e) => log('WARN', 'wx start: ' + (e instanceof Error ? e.message : String(e))));
			}
			return addr;
		},
		async stop() {
			napcat.stop();
			wx.stop();
			downstream.clear();
			await wss.close();
		}
	};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const cfg = parseConfig(process.env);
	if (!cfg.adapterToken) {
		console.error('ERROR: ADAPTER_TOKEN is required before starting wechat/adapter.mjs');
		process.exit(1);
	}
	const adapter = createAdapter({ config: cfg });
	await adapter.start();
	const shutdown = (sig) => {
		defaultLog('INFO', sig);
		void adapter.stop().finally(() => process.exit(0));
	};
	process.on('SIGTERM', () => shutdown('SIGTERM'));
	process.on('SIGINT', () => shutdown('SIGINT'));
}
