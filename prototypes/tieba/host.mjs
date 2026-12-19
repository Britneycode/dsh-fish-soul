// Offline-only experiment. This is not connected to the gateway or to Tieba.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAX_LINE = 64 * 1024;
const MAX_ID = 256;
const MAX_TEXT = 16000;
const validId = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID && v.trim() === v && !/[\x00-\x1f\x7f]/.test(v);
const targetKey = (e) => JSON.stringify([e.accountId, e.userId, e.conversationId]);
const messageKey = (e) => JSON.stringify([e.accountId, e.conversationId, e.messageId]);

export async function startFixture({ accountId, allowList, onMessage, timeoutMs = 1500 }) {
	if (!validId(accountId) || !Array.isArray(allowList) || !allowList.every(validId) || typeof onMessage !== 'function') throw new Error('invalid configuration');
	const allowed = new Set(allowList);
	const targets = new Set();
	const seen = new Set();
	const pending = new Map();
	const child = spawn('python3', ['-u', fileURLToPath(new URL('./mock-sidecar.py', import.meta.url))], { stdio: ['pipe', 'pipe', 'ignore'] });
	let closed = false;
	let buffer = '';
	let seq = 0;
	let events = Promise.resolve();

	function failAll() {
		if (closed) return;
		closed = true;
		for (const item of pending.values()) {
			clearTimeout(item.timer);
			item.reject(new Error(item.isSend ? 'delivery unknown' : 'sidecar unavailable'));
		}
		pending.clear();
		child.kill();
	}
	child.on('error', failAll);
	child.on('exit', failAll);
	child.stdin.on('error', failAll);
	child.stdout.setEncoding('utf8');
	child.stdout.on('data', (chunk) => {
		buffer += chunk;
		let end;
		while ((end = buffer.indexOf('\n')) !== -1) {
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 1);
			if (Buffer.byteLength(line) > MAX_LINE) return failAll();
			let msg;
			try { msg = JSON.parse(line); } catch { return failAll(); }
			if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return failAll();
			if (msg.type === 'event') {
				events = events.then(async () => {
					const e = msg.event;
					if (closed || !e || e.kind !== 'private-text' || e.live !== true || e.accountId !== accountId || e.userId === accountId || !validId(e.userId) || !allowed.has(e.userId) || !validId(e.conversationId) || !validId(e.messageId) || typeof e.text !== 'string' || !e.text.trim() || e.text.length > MAX_TEXT) return;
					const key = messageKey(e);
					if (seen.has(key)) return;
					const event = { accountId, userId: e.userId, conversationId: e.conversationId, messageId: e.messageId, text: e.text };
					try { await onMessage(event); } catch { return; }
					if (closed) return;
					seen.add(key);
					if (seen.size > 2048) seen.delete(seen.values().next().value);
					targets.add(targetKey(event));
					if (targets.size > 2048) targets.delete(targets.values().next().value);
				});
				continue;
			}
			const item = pending.get(msg.id);
			if (!item || msg.type !== 'result' || typeof msg.ok !== 'boolean') return failAll();
			pending.delete(msg.id);
			clearTimeout(item.timer);
			if (msg.ok) item.resolve(msg.data);
			else item.reject(new Error('sidecar rejected request'));
		}
		if (Buffer.byteLength(buffer) > MAX_LINE) failAll();
	});
	function request(type, data = {}) {
		if (closed) return Promise.reject(new Error('sidecar unavailable'));
		const id = ++seq;
		const encoded = JSON.stringify({ id, type, ...data }) + '\n';
		if (Buffer.byteLength(encoded) > MAX_LINE) return Promise.reject(new Error('request too large'));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(failAll, timeoutMs);
			pending.set(id, { resolve, reject, timer, isSend: type === 'send' });
			child.stdin.write(encoded);
		});
	}
	try { await request('ping'); } catch (error) { failAll(); throw error; }
	return {
		async injectFixture(event) { await request('inject', { event }); await events; },
		async failNextFixtureSend(mode) { return request('fail-next-send', { mode }); },
		async sendText(target, text) {
			if (!target || target.accountId !== accountId || !validId(target.userId) || !allowed.has(target.userId) || !validId(target.conversationId) || !targets.has(targetKey(target))) throw new Error('unauthorized target');
			if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw new Error('invalid text');
			return request('send', { target: { accountId, userId: target.userId, conversationId: target.conversationId }, text });
		},
		async stop() { failAll(); await events; }
	};
}
