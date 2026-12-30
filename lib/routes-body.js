// @ts-check
/**
 * routes-body.js —— 路由请求体读取与统一 JSON 400 解析边界（零循环依赖叶模块）。
 *
 * 为什么单独抽出来（2026-12-30，PR #423 教训）：
 *   此前 17+ 处写路由直接裸调 `JSON.parse(await readBody(req) || '{}')`，
 *   畸形 JSON 抛出的 SyntaxError 落进顶层 catch，返回 HTTP 200 并泄漏 V8 原始解析文本。
 *   统一经 `readJsonBody` 读取与解析：畸形 JSON 或非对象载荷一律返回 HTTP 400 + 可读文案。
 */

export const BODY_MAX = 256 * 1024;

/**
 * 读请求体。`maxBytes` 可选：大导入或图片上传路径可显式放大上限。
 *
 * @param {any} req
 * @param {((level: string, msg: string) => void) | null} [log]
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
export function readBody(req, log = null, maxBytes = BODY_MAX) {
	return new Promise((resolveBody, reject) => {
		/** @type {Buffer[]} */
		const chunks = [];
		let size = 0;
		let done = false;
		const fail = (/** @type {any} */ error) => {
			if (done) return;
			done = true;
			// 超限时留个痕：连接是直接 destroy 的（不是 4xx），没有日志就无从查起。
			if (log !== null && size > maxBytes) log('warn', `[fish-soul] ${req.method ?? '?'} ${req.url ?? '?'} 请求体超过 ${Math.round(maxBytes / 1024)}KB，已断开`);
			req.destroy?.();
			reject(error);
		};
		req.on('data', (/** @type {Buffer | string} */ c) => {
			if (done) return;
			const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
			size += buf.length;
			if (size > maxBytes) { fail(new Error(`请求太大（超过 ${Math.round(maxBytes / 1024)}KB）`)); return; }
			chunks.push(buf);
		});
		req.on('end', () => { if (!done) { done = true; resolveBody(Buffer.concat(chunks).toString('utf8')); } });
		req.on('error', fail);
	});
}

/**
 * 读并解析 JSON 请求体：畸形 JSON 或非对象载荷统一回 HTTP 400 并返回 null。
 *
 * @param {any} req
 * @param {(code: number, obj: any) => any} send
 * @param {{ readBodyImpl?: typeof readBody, log?: ((level: string, msg: string) => void) | null, maxBytes?: number, requireObject?: boolean }} [opts]
 * @returns {Promise<Record<string, any> | null>}
 */
export async function readJsonBody(req, send, { readBodyImpl = readBody, log = null, maxBytes = BODY_MAX, requireObject = true } = {}) {
	const raw = await readBodyImpl(req, log, maxBytes);
	let parsed;
	try {
		parsed = JSON.parse(raw || '{}');
	} catch {
		send(400, { ok: false, error: '请求体 JSON 格式不正确' });
		return null;
	}
	if (requireObject && (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) {
		send(400, { ok: false, error: '请求体必须是 JSON 对象' });
		return null;
	}
	return parsed;
}
