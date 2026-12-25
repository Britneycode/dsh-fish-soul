/**
 * routes-support.js —— 设置页「系统 → 问客服」的两条路由。
 *
 *   GET  /support/state   脱敏快照 + 能不能用模型 + 几个示例问题（只读，和 /diagnose 一样不校验 sameOrigin）
 *   POST /support/ask     { sessionId?, text } → { ok, sessionId, mode, reply, flags?, terminated? }
 *
 * 为什么要单独一个路由文件：routes-v07 已经装着模型 / 语音 / 表情包 / 首次引导那一摊，
 * 客服是独立关注点，放一起只会让两边都难读。挂载点在 routes.js（和其他 handleXxxRoute 并列）。
 *
 * 会话只存在内存（见 support-service.js），路由这边不碰数据库、不碰记忆。
 */
import { createSupportService } from './support-service.js';
import { supportSnapshot, modelAvailable } from './support-snapshot.js';
import { SUPPORT_QUESTIONS } from './support-triage.js';

/** 每个 deps 一份服务实例（WeakMap：deps 没了会话自然回收，也不去改调用方的 deps）。 */
const services = new WeakMap();

/** 提问的长度上限（字）：够长一段现象描述，又不至于把提示词撑爆。 */
const TEXT_MAX = 2000;

export function supportServiceOf(deps) {
	let svc = services.get(deps);
	if (svc === undefined) {
		svc = createSupportService({ deps, llmRouter: deps.llmRouter, getConfig: deps.getConfig, log: deps.log });
		services.set(deps, svc);
	}
	return svc;
}

/**
 * @returns {Promise<boolean>} 处理了就返回 true
 */
export async function handleSupportRoute({ method, path, req, send, readBody, sameOrigin, deps }) {
	if (!path.startsWith('/support/')) return false;
	const svc = supportServiceOf(deps);

	if (method === 'GET' && path === '/support/state') {
		send(200, {
			ok: true,
			modelAvailable: svc.modelReady(),
			snapshot: supportSnapshot(deps),
			questions: [...SUPPORT_QUESTIONS]
		});
		return true;
	}
	if (method === 'POST' && path === '/support/ask') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		let body = null;
		try {
			const raw = await readBody(req, null, 64 * 1024);
			body = JSON.parse(raw || '{}');
		} catch (error) {
			send(400, { ok: false, error: `请求格式不对：${String(error instanceof Error ? error.message : error).slice(0, 80)}` });
			return true;
		}
		const text = String(body?.text ?? '').trim();
		if (text === '') { send(200, { ok: false, error: '问点什么吧' }); return true; }
		if (text.length > TEXT_MAX) { send(200, { ok: false, error: `问题太长了（上限 ${TEXT_MAX} 字）` }); return true; }
		const result = await svc.ask(typeof body?.sessionId === 'string' ? body.sessionId : undefined, text);
		send(200, result);
		return true;
	}
	// 其它 /support/* 路径或方法：不认
	return false;
}

/** 模型是否可用（和 /support/state 同一判据；测试里直接调）。 */
export function supportModelAvailable(deps) {
	return modelAvailable(deps);
}
