/**
 * routes-ext-platforms.js —— 外置平台插件的状态读取、配置保存与动作执行路由。
 * 所有写操作均校验 sameOrigin，非法 JSON 返回 400。
 */
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

async function readJsonBody(req, readBody, send) {
	try {
		const raw = await readBody(req);
		const parsed = JSON.parse(raw || '{}');
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			send(400, { ok: false, error: '请求体必须是 JSON 对象' });
			return null;
		}
		return parsed;
	} catch {
		send(400, { ok: false, error: '请求体 JSON 格式不正确' });
		return null;
	}
}

export async function handleExtPlatformsRoute({ method, path, req, send, readBody, sameOrigin, deps }) {
	if (method === 'GET' && path === '/ext-platforms/state') {
		send(200, { ok: true, platforms: deps?.extPlatforms?.stateList() ?? [] });
		return true;
	}
	const cfgMatch = /^\/ext-platforms\/([^/]+)\/config$/.exec(path);
	if (method === 'POST' && cfgMatch) {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		const id = cfgMatch[1];
		if (!ID_RE.test(id)) { send(200, { ok: false, error: '平台 id 无效' }); return true; }
		const body = await readJsonBody(req, readBody, send);
		if (body === null) return true;
		const bridge = deps?.extPlatforms;
		if (!bridge) { send(200, { ok: false, error: '外置平台桥接未启动' }); return true; }
		const result = await bridge.saveConfig(id, body);
		send(200, result ?? { ok: false, error: '保存失败' });
		return true;
	}
	const actMatch = /^\/ext-platforms\/([^/]+)\/action$/.exec(path);
	if (method === 'POST' && actMatch) {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		const id = actMatch[1];
		if (!ID_RE.test(id)) { send(200, { ok: false, error: '平台 id 无效' }); return true; }
		const body = await readJsonBody(req, readBody, send);
		if (body === null) return true;
		const action = String(body.action ?? '').trim();
		if (!action) { send(200, { ok: false, error: '缺少 action' }); return true; }
		const bridge = deps?.extPlatforms;
		if (!bridge) { send(200, { ok: false, error: '外置平台桥接未启动' }); return true; }
		const result = await bridge.runAction(id, action, body);
		send(200, result ?? { ok: false, error: '操作失败' });
		return true;
	}
	return false;
}
