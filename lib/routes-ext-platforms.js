/**
 * routes-ext-platforms.js —— 外置平台插件的状态读取、配置保存、动作执行及目录一键装卸更新路由。
 * 所有写操作均校验 sameOrigin，非法 JSON 返回 400。
 */
import { installCatalogPlugin, updateCatalogPlugin, uninstallCatalogPlugin } from './platform-install.js';
import { PLATFORM_ID_RE as ID_RE } from './ext-platform-bridge.js';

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
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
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
		try {
			const result = await bridge.saveConfig(id, body);
			send(200, result ?? { ok: false, error: '保存失败' });
		} catch (error) {
			send(200, { ok: false, error: `保存失败：${String(error instanceof Error ? error.message : error).slice(0, 120)}` });
		}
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
		try {
			const result = await bridge.runAction(id, action, body);
			send(200, result ?? { ok: false, error: '操作失败' });
		} catch (error) {
			send(200, { ok: false, error: `操作失败：${String(error instanceof Error ? error.message : error).slice(0, 120)}` });
		}
		return true;
	}
	const runCatalogOp = async (op) => {
		const body = await readJsonBody(req, readBody, send);
		if (body === null) return true;
		if (body.confirm !== true) { send(400, { ok: false, error: '请先确认插件权限与风险' }); return true; }
		const expectedNpm = typeof body.expectedNpm === 'string' ? body.expectedNpm.trim() : '';
		const expectedVersion = typeof body.expectedVersion === 'string' ? body.expectedVersion.trim() : '';
		if (!expectedNpm || !expectedVersion) { send(400, { ok: false, error: '缺少已确认的目标包名或版本，请刷新目录后重试' }); return true; }
		send(200, await op({ ctx: deps?.ctx, id: body.id, expectedNpm, expectedVersion, loadCatalog: deps?.loadCatalog }));
		return true;
	};
	if (method === 'POST' && path === '/platform-catalog/install') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		return await runCatalogOp(installCatalogPlugin);
	}
	if (method === 'POST' && path === '/platform-catalog/update') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		return await runCatalogOp(updateCatalogPlugin);
	}
	if (method === 'POST' && path === '/platform-catalog/uninstall') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		return await runCatalogOp(uninstallCatalogPlugin);
	}
	return false;
}
