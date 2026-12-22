// @ts-check
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

export const WS_READY_STATE = Object.freeze({
	CONNECTING: 0,
	OPEN: 1,
	CLOSING: 2,
	CLOSED: 3
});

/**
 * Compare two token strings in constant time when byte lengths match.
 * @param {string} actual
 * @param {string} expected
 * @returns {boolean}
 */
export function tokenMatch(actual, expected) {
	const exp = String(expected ?? '');
	if (exp === '') return false;
	const a = Buffer.from(String(actual ?? ''), 'utf8');
	const b = Buffer.from(exp, 'utf8');
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

/**
 * Extract bearer or query access_token from an HTTP upgrade request.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string}
 */
function extractToken(req, queryParam = 'access_token') {
	const auth = String(req.headers.authorization ?? '');
	if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
	try {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		return url.searchParams.get(queryParam) ?? '';
	} catch {
		return '';
	}
}

/**
 * Encode one server-to-client RFC 6455 frame (unmasked).
 * @param {number} opcode
 * @param {Buffer} payload
 * @returns {Buffer}
 */
function encodeFrame(opcode, payload) {
	const len = payload.length;
	let header;
	if (len < 126) {
		header = Buffer.allocUnsafe(2);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = len;
	} else if (len <= 0xffff) {
		header = Buffer.allocUnsafe(4);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.allocUnsafe(10);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	return len === 0 ? header : Buffer.concat([header, payload]);
}

function rejectUpgrade(socket, statusLine) {
	try {
		socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
	} catch {
		/* socket already closed before rejecting upgrade */
	}
	socket.destroy();
}

/**
 * Minimal client connection wrapper exposing readyState, send, close, and EventEmitter events.
 */
class WsClient extends EventEmitter {
	/**
	 * @param {import('node:net').Socket} socket
	 * @param {string} remoteAddress
	 * @param {number} maxPayloadBytes
	 * @param {Buffer} initialData
	 */
	constructor(socket, remoteAddress, maxPayloadBytes, initialData) {
		super();
		this.socket = socket;
		this.remoteAddress = remoteAddress;
		this.maxPayloadBytes = maxPayloadBytes;
		/** @type {number} */
		this.readyState = WS_READY_STATE.OPEN;
		this.chunks = [];
		this.headOffset = 0;
		this.bufferedBytes = 0;
		if (initialData && initialData.length > 0) this.appendChunk(Buffer.from(initialData));
		this.fragChunks = [];
		this.fragOpcode = null;
		this.fragBytes = 0;

		socket.on('data', (chunk) => this.onData(chunk));
		socket.on('close', () => {
			if (this.readyState === WS_READY_STATE.CLOSED) return;
			this.readyState = WS_READY_STATE.CLOSED;
			this.emit('close');
		});
		socket.on('error', (err) => {
			if (this.listenerCount('error') > 0) this.emit('error', err);
			if (this.readyState !== WS_READY_STATE.CLOSED) {
				this.readyState = WS_READY_STATE.CLOSED;
				this.emit('close');
			}
		});

		if (this.bufferedBytes > 0) queueMicrotask(() => this.drainFrames());
	}

	/** @param {string | Buffer} data */
	send(data) {
		if (this.readyState !== WS_READY_STATE.OPEN) throw new Error('WebSocket is not open');
		const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
		this.socket.write(encodeFrame(0x01, payload));
	}

	/**
	 * @param {number} [code]
	 * @param {string} [reason]
	 */
	close(code = 1000, reason = '') {
		if (this.readyState === WS_READY_STATE.CLOSED || this.readyState === WS_READY_STATE.CLOSING) return;
		this.readyState = WS_READY_STATE.CLOSING;
		const reasonBuf = Buffer.from(String(reason), 'utf8').subarray(0, 123);
		const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
		payload.writeUInt16BE(code, 0);
		reasonBuf.copy(payload, 2);
		try {
			this.socket.write(encodeFrame(0x08, payload));
		} catch {
			/* ignore write failures while closing socket */
		}
		this.socket.end();
	}

	failAndClose(code, reason) {
		this.close(code, reason);
		this.socket.destroy();
	}

	/** @param {Buffer} chunk */
	appendChunk(chunk) {
		if (!chunk || chunk.length === 0) return;
		this.chunks.push(chunk);
		this.bufferedBytes += chunk.length;
	}

	/** Read `count` bytes starting from current queue head without consuming (O(count)). */
	peekBytes(count) {
		const out = Buffer.allocUnsafe(count);
		let copied = 0;
		let idx = 0;
		let off = this.headOffset;
		while (copied < count && idx < this.chunks.length) {
			const c = this.chunks[idx];
			const avail = c.length - off;
			const take = Math.min(avail, count - copied);
			c.copy(out, copied, off, off + take);
			copied += take;
			idx++;
			off = 0;
		}
		return out;
	}

	/** Drop `count` bytes from queue head in amortized O(1). */
	consumeBytes(count) {
		let left = count;
		while (left > 0 && this.chunks.length > 0) {
			const head = this.chunks[0];
			const avail = head.length - this.headOffset;
			if (avail > left) {
				this.headOffset += left;
				this.bufferedBytes -= left;
				return;
			}
			this.chunks.shift();
			this.headOffset = 0;
			this.bufferedBytes -= avail;
			left -= avail;
		}
	}

	/** @param {Buffer} chunk */
	onData(chunk) {
		if (this.readyState === WS_READY_STATE.CLOSED) return;
		this.appendChunk(chunk);
		this.drainFrames();
	}

	drainFrames() {
		while (this.readyState === WS_READY_STATE.OPEN || this.readyState === WS_READY_STATE.CLOSING) {
			if (this.bufferedBytes < 2) return;
			const hdr2 = this.peekBytes(2);
			const b0 = hdr2[0];
			const b1 = hdr2[1];
			const fin = (b0 & 0x80) !== 0;
			const rsv = b0 & 0x70;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let len = b1 & 0x7f;
			let offset = 2;

			if (rsv !== 0) {
				this.failAndClose(1002, 'Reserved bits not supported');
				return;
			}
			if (!masked) {
				this.failAndClose(1002, 'Client frames must be masked');
				return;
			}
			if (len === 126) {
				if (this.bufferedBytes < 4) return;
				len = this.peekBytes(4).readUInt16BE(2);
				offset = 4;
			} else if (len === 127) {
				if (this.bufferedBytes < 10) return;
				const bigLen = this.peekBytes(10).readBigUInt64BE(2);
				if (bigLen > BigInt(this.maxPayloadBytes)) {
					this.failAndClose(1009, 'Payload too large');
					return;
				}
				len = Number(bigLen);
				offset = 10;
			}

			if (len > this.maxPayloadBytes) {
				this.failAndClose(1009, 'Payload too large');
				return;
			}

			const frameLen = offset + 4 + len;
			if (this.bufferedBytes < frameLen) return;

			const frame = this.peekBytes(frameLen);
			this.consumeBytes(frameLen);
			const maskKey = frame.subarray(offset, offset + 4);
			const payload = Buffer.from(frame.subarray(offset + 4, frameLen));

			for (let i = 0; i < payload.length; i++) {
				payload[i] ^= maskKey[i & 3];
			}

			if (opcode >= 0x08) {
				if (!fin || payload.length > 125) {
					this.failAndClose(1002, 'Invalid control frame');
					return;
				}
				if (opcode === 0x08) {
					if (this.readyState === WS_READY_STATE.OPEN) {
						this.readyState = WS_READY_STATE.CLOSING;
						try {
							this.socket.write(encodeFrame(0x08, payload.subarray(0, 2)));
						} catch {
							/* socket closed before echoing close frame */
						}
					}
					this.socket.end();
					return;
				}
				if (opcode === 0x09) {
					if (this.readyState === WS_READY_STATE.OPEN) {
						try {
							this.socket.write(encodeFrame(0x0a, payload));
						} catch {
							/* socket closed before pong write */
						}
					}
					continue;
				}
				if (opcode === 0x0a) continue;
				this.failAndClose(1002, 'Unsupported control opcode');
				return;
			}

			if (opcode === 0x00) {
				if (this.fragOpcode === null) {
					this.failAndClose(1002, 'Unexpected continuation frame');
					return;
				}
				this.fragBytes += payload.length;
				if (this.fragBytes > this.maxPayloadBytes) {
					this.failAndClose(1009, 'Payload too large');
					return;
				}
				this.fragChunks.push(payload);
				if (fin) {
					const full = Buffer.concat(this.fragChunks, this.fragBytes);
					const op = this.fragOpcode;
					this.fragChunks = [];
					this.fragOpcode = null;
					this.fragBytes = 0;
					if (op === 0x01) this.emit('message', full);
				}
				continue;
			}

			if (opcode !== 0x01 && opcode !== 0x02) {
				this.failAndClose(1003, 'Unsupported data opcode');
				return;
			}
			if (this.fragOpcode !== null) {
				this.failAndClose(1002, 'Expected continuation frame');
				return;
			}
			if (!fin) {
				this.fragOpcode = opcode;
				this.fragChunks = [payload];
				this.fragBytes = payload.length;
				continue;
			}
			if (opcode === 0x01) this.emit('message', payload);
		}
	}
}

/**
 * Create a loopback-friendly authenticated RFC 6455 WebSocket server with zero dependencies.
 * Rejects any request carrying an Origin header (blocks browser CSWSH) and requires valid token auth.
 *
 * @param {object} options
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {string} options.token
 * @param {string} [options.queryParam]
 * @param {number} [options.maxPayloadBytes]
 * @param {(client: WsClient, req: import('node:http').IncomingMessage) => void} [options.onConnection]
 * @param {(level: string, msg: string) => void} [options.log]
 */
export function createWsServer({
	host = '127.0.0.1',
	port = 0,
	token,
	queryParam = 'access_token',
	maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
	onConnection,
	log = () => {}
}) {
	if (!String(token ?? '')) {
		throw new Error('ADAPTER_TOKEN is required (fail-closed WebSocket auth)');
	}

	const clients = new Set();
	const server = createServer((_req, res) => {
		res.writeHead(404, { 'Content-Type': 'text/plain' });
		res.end('Not Found');
	});

	server.on('upgrade', (req, socket, head) => {
		// Reject any browser Origin header to prevent cross-site WebSocket hijacking (CSWSH).
		if (req.headers.origin !== undefined && String(req.headers.origin).trim() !== '') {
			log('WARN', `rejected ws upgrade with Origin header from ${req.socket.remoteAddress}`);
			rejectUpgrade(socket, '403 Forbidden');
			return;
		}

		const provided = extractToken(req, queryParam);
		if (!tokenMatch(provided, token)) {
			log('WARN', `rejected unauthorized ws upgrade from ${req.socket.remoteAddress}`);
			rejectUpgrade(socket, '401 Unauthorized');
			return;
		}

		const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
		const wsKey = String(req.headers['sec-websocket-key'] ?? '').trim();
		if (upgrade !== 'websocket' || wsKey === '') {
			rejectUpgrade(socket, '400 Bad Request');
			return;
		}

		const accept = createHash('sha1').update(wsKey + WS_GUID).digest('base64');
		const headers = [
			'HTTP/1.1 101 Switching Protocols',
			'Upgrade: websocket',
			'Connection: Upgrade',
			`Sec-WebSocket-Accept: ${accept}`,
			'\r\n'
		].join('\r\n');
		socket.write(headers);
		socket.setNoDelay(true);

		const client = new WsClient(socket, req.socket.remoteAddress || '', maxPayloadBytes, head);
		clients.add(client);
		client.on('close', () => clients.delete(client));
		if (typeof onConnection === 'function') onConnection(client, req);
	});

	return {
		clients,
		address: () => server.address(),
		listen: () => new Promise((resolve, reject) => {
			const onError = (err) => {
				server.off('listening', onListening);
				reject(err);
			};
			const onListening = () => {
				server.off('error', onError);
				resolve(server.address());
			};
			server.once('error', onError);
			server.once('listening', onListening);
			server.listen(port, host);
		}),
		close: () => /** @type {Promise<void>} */ (new Promise((resolve) => {
			for (const c of [...clients]) {
				c.close(1001, 'Server shutting down');
				c.socket.destroy();
			}
			clients.clear();
			if (!server.listening) {
				resolve();
				return;
			}
			server.close(() => resolve());
		}))
	};
}
