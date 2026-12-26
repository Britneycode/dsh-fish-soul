/**
 * support-service.js —— 「问客服」会话：一份内存里的问答状态机。
 *
 * 边界（刻意收窄）：
 *   · 会话只在内存（Map），**不写数据库、不写记忆、不落盘** —— 自己问客服的话不该进她的记忆；
 *   · 会话只能由用户主动提问创建（没有定时器 / 后台轮询自己开）；
 *   · 30 分钟没人说话就过期，单会话最多 60 轮（防止上下文和内存无限长）。
 *
 * 一次问答的顺序是固定的：
 *   出站 defense → 拼提示词（知识包 + 脱敏快照 + 规则 + 最近几轮）→ 调模型（有超时上限）
 *   → 入站 defense → 没有模型 / 调用失败 / 返回空 ⇒ 走离线分诊。
 */
import { randomUUID } from 'node:crypto';
import { SUPPORT_PACK, SUPPORT_RULES } from './support-pack.js';
import { scanOutbound, scanInbound } from './support-defense.js';
import { supportSnapshot, snapshotText, modelAvailable } from './support-snapshot.js';
import { triageSupport } from './support-triage.js';

/** 闲置多久算过期（30 分钟）。 */
export const SUPPORT_IDLE_MS = 30 * 60_000;
/** 单会话最多几轮。 */
export const SUPPORT_MAX_TURNS = 60;
/** 一次模型调用最多等多久（毫秒）。 */
export const SUPPORT_LLM_TIMEOUT_MS = 60_000;
/** 硬超时哨兵：与正常返回（字符串 / null）区分，命中即按失败回落离线分诊。 */
const TIMEOUT = Symbol('support-llm-timeout');
/** 提示词里最多带最近几轮对话（每轮 2 条）。 */
const KEEP_TURNS = 10;
/** 内存里最多留几个会话（顺手清最旧的，防内存涨）。 */
const MAX_SESSIONS = 40;

/** 出站被拦时给人看的话（**不回显**命中值）。 */
function blockedReply(hits) {
	const names = [...new Set(hits.map((h) => h.label))].join('、');
	return `这条消息我没发出去：里面像是有${names}。凭据只该待在本机设置页里 —— 请删掉那段再问一次（我不会把它转给模型，也不会显示出来）。`;
}

/**
 * 建一个客服服务实例。
 * @param {{ deps: any, llmRouter?: any, getConfig?: () => any, log?: (level: string, msg: string) => void, now?: () => number, timeoutMs?: number }} o
 */
export function createSupportService({ deps, llmRouter = null, getConfig = null, log = () => {}, now = () => Date.now(), timeoutMs = SUPPORT_LLM_TIMEOUT_MS } = {}) {
	/** @type {Map<string, { id: string, createdAt: number, lastAt: number, turns: { role: 'user'|'support', text: string }[] }>} */
	const sessions = new Map();
	const cfgOf = () => (typeof getConfig === 'function' ? getConfig() : (deps?.getConfig?.() ?? {}));
	const routerOf = () => llmRouter ?? deps?.llmRouter ?? null;

	/** 清掉过期会话（每次读写前顺手跑）。 */
	const purge = () => {
		const t = now();
		for (const [id, s] of sessions) if (t - s.lastAt > SUPPORT_IDLE_MS) sessions.delete(id);
		while (sessions.size > MAX_SESSIONS) {
			const oldest = [...sessions.values()].sort((a, b) => a.lastAt - b.lastAt)[0];
			if (!oldest) break;
			sessions.delete(oldest.id);
		}
	};

	const modelReady = () => modelAvailable({ ...(deps ?? {}), llmRouter: routerOf() });

	/** 新建一个会话。 */
	const create = () => {
		purge();
		const id = `support-${randomUUID()}`;
		const t = now();
		sessions.set(id, { id, createdAt: t, lastAt: t, turns: [] });
		return id;
	};

	/**
	 * 问一句。
	 * @param {string | undefined} sessionId 空 / 过期 / 不认识 ⇒ 自动新开一个
	 * @param {string} text
	 */
	const ask = async (sessionId, text) => {
		purge();
		const question = String(text ?? '').trim();
		let s = typeof sessionId === 'string' && sessionId !== '' ? sessions.get(sessionId) : undefined;
		if (s === undefined) s = sessions.get(create());
		const id = s.id;
		s.lastAt = now();
		if (question === '') return { ok: false, sessionId: id, error: '问点什么吧' };
		if (s.turns.length >= SUPPORT_MAX_TURNS * 2) {
			return { ok: false, sessionId: id, error: '这一个会话问得够多了，点「新对话」再开一个', terminated: true };
		}

		// ① 出站防御：本机真配的凭据 / 凭据形状，一个字节都不送进模型
		const out = scanOutbound(question, cfgOf());
		if (out.action === 'block') {
			const flags = out.hits.map((h) => `outbound:${h.rule}`);
			log('warn', `[fish-soul] 问客服：拦截了一条带凭据形状的提问（${flags.join(',')}）`);
			// 被拦原文绝不入会话：存原文会在下一轮拼历史时把密钥绕回模型（PR #508 阻断项），只存占位。
			s.turns.push({ role: 'user', text: '[已被拦截的提问]' });
			s.turns.push({ role: 'support', text: blockedReply(out.hits) });
			return { ok: true, sessionId: id, mode: 'blocked', reply: blockedReply(out.hits), flags };
		}

		// ② 有模型就走模型，没有 / 失败 / 空 ⇒ 离线分诊
		let mode = 'offline';
		let reply = '';
		let flags = [];
		let terminated = false;
		if (modelReady()) {
			const snapshot = supportSnapshot(deps ?? {});
			// 纵深兜底：拼历史前对每轮再过一次出站扫描 —— 哪怕将来新代码路径又存进了原文、或配置后添了新凭据值命中旧轮次，也只把该轮换成占位，绝不进 prompt。
			const cfgNow = cfgOf();
			const recent = s.turns.slice(-KEEP_TURNS * 2).map((m) => (
				scanOutbound(m.text, cfgNow).action === 'block' ? { ...m, text: '[已拦截]' } : m
			));
			const prompt = [
				SUPPORT_RULES,
				'',
				SUPPORT_PACK,
				'',
				'# 这台机器的当前状态（已脱敏，只含有没有填 / 连没连上这种结论）',
				snapshotText(snapshot),
				'',
				'# 这段对话之前聊过（可能为空）',
				recent.length === 0 ? '（这是第一个问题）' : recent.map((m) => `${m.role === 'user' ? '用户' : '客服'}：${m.text}`).join('\n'),
				'',
				`# 用户这次问的\n${question}`
			].join('\n');
			const answer = await callModel(prompt);
			if (typeof answer === 'string' && answer.trim() !== '') {
				const inbound = scanInbound(answer);
				if (inbound.action === 'terminate') {
					// 模型被带跑：这条回答一个字都不给用户，会话直接终止
					flags = inbound.hits.map((h) => `inbound:${h.rule}`);
					log('warn', `[fish-soul] 问客服：模型回答触发防御，已终止会话（${flags.join(',')}）`);
					sessions.delete(id);
					reply = `这条回答不合规（${[...new Set(inbound.hits.map((h) => h.label))].join('、')}），已经掐掉、会话也重开了。\n\n${triageSupport(question).reply}`;
					terminated = true;
				} else {
					mode = 'model';
					reply = answer.trim();
					if (inbound.action === 'warn') flags = inbound.hits.map((h) => `inbound:${h.rule}`);
				}
			}
		}
		if (mode === 'offline' && !terminated) reply = triageSupport(question).reply;

		s.turns.push({ role: 'user', text: question });
		s.turns.push({ role: 'support', text: reply });
		if (s.turns.length > SUPPORT_MAX_TURNS * 2) s.turns = s.turns.slice(-KEEP_TURNS * 2);
		return {
			ok: true, sessionId: id, mode, reply,
			...(flags.length > 0 ? { flags } : {}),
			...(terminated ? { terminated: true } : {})
		};
	};

	/** 调一次模型：超时上限 + 失败吞成 null（调用方都走离线分诊）。 */
	const callModel = async (prompt) => {
		const router = routerOf();
		if (!router || typeof router.call !== 'function') return null;
		const controller = new AbortController();
		// 硬超时不能只靠 signal：模型不理 abort 时光等它没用，await 会一直挂到对方回话为止
		// （真机实测：问客服等了几分钟才回）。与模型调用做竞速，到点先 abort 尽力通知，再按失败回落离线分诊。
		let timer = null;
		const timedOut = new Promise((resolve) => {
			timer = setTimeout(() => { controller.abort(); resolve(TIMEOUT); }, timeoutMs);
		});
		const calling = Promise.resolve().then(() => router.call(prompt, { feature: 'support', signal: controller.signal }));
		calling.catch(() => {}); // 输掉竞速后它晚到的拒绝别变成宿主进程的未处理拒绝
		try {
			const out = await Promise.race([calling, timedOut]);
			if (out === TIMEOUT) {
				log('warn', `[fish-soul] 问客服：模型调用超过 ${timeoutMs}ms 没回，改走离线分诊`);
				return null;
			}
			return typeof out === 'string' ? out : null;
		} catch (error) {
			log('warn', `[fish-soul] 问客服：模型调用失败，改走离线分诊（${String(error instanceof Error ? error.message : error).slice(0, 120)}）`);
			return null;
		} finally {
			clearTimeout(timer);
		}
	};

	return {
		create,
		ask,
		modelReady,
		sessionCount: () => { purge(); return sessions.size; },
		turnsOf: (id) => sessions.get(id)?.turns ?? []
	};
}
