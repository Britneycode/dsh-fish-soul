import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fishSoulDir, findChatSession, findChatSessionBySessionId, insertChatSession, setChatSessionStatus, archivedChatSessionForChannel, findPersonByQq, findPersonByBili, findPersonByExternal, getKv } from './db.js';
import { sanitizeName } from './channels/onebot.js';
import { platformOf, splitChannelId, normalizeRelayId, service, isGroupChannelId } from './gateway-util.js';
import { parseExtChannelId } from './ext-platform-bridge.js';
import { isPtcPresetDocument, hasCompletePersona, isPtcToolScope } from './preset-doc.js';
import { protectAgentPersona } from './persona-shadow.js';
import { adapterOf } from './douyin-adapter.js';

/**
 * 记忆类工具：与「谁在说话」无关 —— 归属由工具自己按说话人决定，认不出说话人就什么都不做。
 * 名单逐个写死（不做前缀/类别匹配）；#404① 用它给抖音群放行记忆类工具。
 */
export const MEMORY_TOOLS = ['remember', 'recall', 'forget', 'chat_search', 'memory_dossier'];
/** QQ 会话里模型能用的全部工具（宿主 PTC 传输 run_code 不算工具本身，单独放行）。 */
export const QQ_SESSION_TOOLS = [...MEMORY_TOOLS];
/** 跨平台转达：主人在 QQ 私聊里让她去抖音 / B站 私信自己一条。 */
export const RELAY_TOOL = 'send_elsewhere';
/** 熟人传话：白名单里的人托她给白名单里的另一个人带句话（默认关）。 */
export const RELAY_FRIEND_TOOL = 'relay_to_friend';
/** 抖音发视频：主人在私聊里让她做一条视频并发抖音。 */
export const DOUYIN_VIDEO_TOOL = 'make_douyin_video';
/** 抖音发图文：主人在私聊里让她发一条文字卡片。 */
export const DOUYIN_NOTE_TOOL = 'make_douyin_note';
/** 定时任务（#190）：AI 只能看和改已经排好的任务 —— 建与删只走设置页。 */
export const SCHEDULED_TASK_TOOLS = ['scheduled_tasks_list', 'scheduled_tasks_update'];
/** #466：主人在 QQ 私聊里让鱼去白名单群看上下文接一句。 */
export const SAY_IN_GROUP_TOOL = 'say_in_group';
/** #507：主人在 QQ 私聊里让鱼把导出目录里的一个文件作为原生 QQ 文件发给自己。 */
export const QQ_FILE_TOOL = 'send_file_to_qq';
/** 聊天会话里放行的插件工具（记忆 + 跨平台转达 + 熟人传话 + 抖音发视频 + 定时任务 + 去群里接话 + 私聊发文件）。 */
export const CHAT_TOOLS = [...QQ_SESSION_TOOLS, RELAY_TOOL, RELAY_FRIEND_TOOL, SAY_IN_GROUP_TOOL, QQ_FILE_TOOL, DOUYIN_VIDEO_TOOL, DOUYIN_NOTE_TOOL, ...SCHEDULED_TASK_TOOLS];
/** OpenMotion MCP 工具名识别（兼容 mcp__openmotion__* 与 openmotion_*）。 */
export function isOpenMotionTool(name) {
	const s = String(name ?? '');
	return /^(?:mcp__openmotion__|openmotion_)[A-Za-z0-9_.-]+$/.test(s);
}
/** 宿主的联网工具：设置里打开「让她能上网查」才放行（护栏按天限次数）。 */
export const WEB_TOOLS = ['web_search', 'web_fetch'];
/** 自己填 key 的搜索服务（插件注册的工具） */
export const OWN_WEB_TOOL = 'fish_search';

export const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
/** 发图清单最多给模型多少张。 */
const IMAGE_LIST_LIMIT = 64;
// 撞过「上下文超限」的会话 id（这条会话已经灌满了，再接新消息只会撞同一个错）。
// 存内存 + kv 各一份：内存够快，kv 让重启后也记得（重启前的那条会话恢复回来照样是满的）。
export const OVERFLOW_SESSION_KEY = 'session.overflowed';
/** 换模型被宿主挡了（模型切换压缩失败）—— 这条会话也不能再用了。 */
export const SWITCH_BLOCKED_SESSION_KEY = 'session.switchBlocked';
const MAX_CONSECUTIVE_RECYCLES = 2;
const RECYCLE_BREAKER_TTL_MS = 10 * 60_000;

export function dedicatedWorkspacePath() {
	return join(fishSoulDir(), 'workspace');
}

/** 文件修改时间（拿不到就当最旧，排序时沉底）。 */
function fileMtime(p) {
	try { return statSync(p).mtimeMs; } catch { return 0; }
}

/**
 * 扫工作区根目录 + 一级子目录里的图片：隐藏目录不看，_stickers 归表情包管不重复收。
 * 返回 [{ rel, mtimeMs }]，rel 是相对工作区根的路径（模型照着写就能发出去）。
 */
function scanWorkspaceImages(workspacePath) {
	const out = [];
	const walk = (dir, prefix, depth) => {
		let entries = [];
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			const name = e.name;
			if (name.startsWith('.')) continue;
			const full = join(dir, name);
			if (e.isDirectory()) {
				if (depth <= 0) continue;
				if (prefix === '' && name === '_stickers') continue;
				walk(full, `${prefix}${name}/`, depth - 1);
				continue;
			}
			if (!e.isFile()) continue;
			if (!IMAGE_EXT.has(extname(name).toLowerCase())) continue;
			// 文件名带空格/括号发不出去（markdown ![](...) 解析不了），不进清单
			if (/[\s()#]/.test(name)) continue;
			out.push({ rel: `${prefix}${name}`, mtimeMs: fileMtime(full) });
		}
	};
	walk(workspacePath, '', 1);
	return out;
}

/**
 * 混入 ChatGateway.prototype 的工作区与会话生命周期方法。
 * 通过 Object.assign 挂到原型上，保持所有对外方法签名不变。
 */
/** 预设文档能读出文本 = 判据可用；读不到内容（null / 空对象）就走 id 兜底，别当成「不是 PTC」。 */
const presetDocUsable = (doc) => (typeof doc === 'string' ? doc.trim() !== '' : typeof doc?.content === 'string');

export const sessionMethods = {
	// ───────────────────────── 工作区 ─────────────────────────

	workspacePath() {
		const configured = String(this.getConfig().sessions?.workspacePath ?? '').trim();
		return configured !== '' ? resolve(configured) : dedicatedWorkspacePath();
	},

	registry() {
		return service(this.ctx, 'workspaceRegistry');
	},

	listWorkspaces() {
		try {
			const reg = this.registry();
			const rows = typeof reg?.list === 'function' ? reg.list() : [];
			return (rows ?? []).map((w) => ({ path: w.path, title: w.title ?? '', sessionCount: w.sessionIds?.length ?? 0 }));
		} catch {
			return [];
		}
	},

	async ensureWorkspace(path = this.workspacePath()) {
		mkdirSync(path, { recursive: true });
		mkdirSync(join(path, '_stickers'), { recursive: true });
		const reg = this.registry();
		if (reg === null || typeof reg.create !== 'function') return { path, attachSession: async () => {} };
		const title = resolve(path) === resolve(dedicatedWorkspacePath()) ? '鱼' : undefined;
		return await reg.create(path, title);
	},

	/** 工作区 _stickers/ 下的表情包文件名（给模型看的清单）。 */
	listStickers(workspacePath) {
		try {
			const dir = join(workspacePath, '_stickers');
			if (!existsSync(dir)) return [];
			const all = readdirSync(dir).filter((f) => IMAGE_EXT.has(extname(f).toLowerCase()));
			// 超过 40 张就随机抽 40：固定取前 40 个会让后面加的表情永远进不了提示词
			if (all.length <= 40) return all;
			for (let i = 0; i < 40; i++) {
				const j = i + Math.floor(Math.random() * (all.length - i));
				const t = all[i]; all[i] = all[j]; all[j] = t;
			}
			return all.slice(0, 40);
		} catch {
			return [];
		}
	},

	/** 按文件名排序的稳定表情包清单（用于放进上下文提示词，避免 >40 张每轮随机重排破坏前缀缓存）。 */
	stableStickers(workspacePath, limit = 24) {
		try {
			const dir = join(workspacePath, '_stickers');
			if (!existsSync(dir)) return [];
			return readdirSync(dir)
				.filter((f) => IMAGE_EXT.has(extname(f).toLowerCase()))
				.sort()
				.slice(0, limit);
		} catch {
			return [];
		}
	},

	/** 当前嵌入模型 id（换模型后老的向量就不算数了，得重打）。 */
	embeddingModel() {
		try {
			const cfg = typeof this.embeddingCfg === 'function' ? this.embeddingCfg() : this.embeddingCfg;
			return String(cfg?.model ?? '');
		} catch { return ''; }
	},

	/**
	 * 给模型看的表情清单：文件名带上标签，`兔子OK.gif（可以可以、认同）`。
	 * 没标签的照旧只给文件名 —— 老记录 / 主人手放的图都走这条降级路，不报错。
	 * @returns {Array<{file: string, tags: string[]}>}
	 */
	stickerManifest(workspacePath, { deterministic = false, limit = 40 } = {}) {
		const raw = deterministic ? this.stableStickers(workspacePath, limit) : this.listStickers(workspacePath);
		const files = new Set(raw);
		if (files.size === 0) return [];
		const tagged = new Map();
		try {
			for (const x of this.stickers?.list(workspacePath) ?? []) {
				if (x.tags.length > 0 && files.has(x.file)) tagged.set(x.file, x.tags);
			}
		} catch { /* 拿不到标签就当全没标签 */ }
		return [...files].map((file) => ({ file, tags: tagged.get(file) ?? [] }));
	},

	/**
	 * 发图清单（给模型看的）：_stickers/ 里的表情包 + （images.sendAny 打开时）工作区里任意图片。
	 * 都是相对工作区根的路径，模型照着写 ![说明](相对路径) 就能发出去。
	 */
	listImages(workspacePath, { deterministic = false, stickerLimit = 24 } = {}) {
		const ws = String(workspacePath ?? '').trim();
		const stickerFiles = deterministic ? this.stableStickers(ws, stickerLimit) : this.listStickers(ws);
		const stickers = stickerFiles.map((f) => ({ rel: `_stickers/${f}`, mtimeMs: fileMtime(join(ws, '_stickers', f)) }));
		const sendAny = this.getConfig?.()?.images?.sendAny === true;
		if (!sendAny || ws === '') return stickers.map((x) => x.rel);
		let extra = [];
		try { extra = scanWorkspaceImages(ws); } catch { return stickers.map((x) => x.rel); }
		// 表情包保底收录：它们和新图赛 mtime 会被挤出去（老逻辑保证表情包一直在清单里）
		const keep = Math.min(stickers.length, IMAGE_LIST_LIMIT);
		const rest = [...extra].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, IMAGE_LIST_LIMIT - keep);
		return [...stickers.slice(0, keep), ...rest].map((x) => x.rel);
	},

	// ───────────────────────── 会话 ─────────────────────────

	agentsService() {
		return service(this.ctx, 'agents');
	},

	modelSelection() {
		try {
			const dm = service(this.ctx, 'agentDefaultModel');
			const sel = dm?.currentSelection?.();
			if (sel && sel.provider && sel.model) return { ...sel };
		} catch { /* 往下兜底 */ }
		try {
			const llm = service(this.ctx, 'llm');
			const first = (llm?.listProviders?.() ?? [])[0];
			const model = first?.models?.[0]?.id ?? first?.models?.[0];
			if (first !== undefined && typeof model === 'string') return { provider: first.id ?? first.name, model };
		} catch { /* 让宿主用默认 */ }
		return undefined;
	},

	/**
	 * 会话里放行哪些工具。插件自己的工具按全局表筛；DSH 的联网工具（web_search / web_fetch）是按会话挂的，
	 * 全局表里经常查不到（#26），不筛——真没有时模型调不到而已。agentCtx 有自己的工具表时也认它。
	 * 主人私聊会话额外放行已挂载的 OpenMotion MCP 工具（由 tools.guard 再兜底校验主人身份）。
	 * #37：tools.sessionAllow = 'master' / 'all' 时放开宿主全部工具（restrict 都不调，让会话拿到默认组合）。
	 */
	allowedTools(agentCtx, channelId, agent) {
		const has = (reg, n) => { try { return typeof reg?.get === 'function' && reg.get(n, agent) !== undefined; } catch { return false; } };
		const tools = this.ctx?.tools;
		// 宿主 0.3.0：ctx.tools.definitions() / .list() 已移除，只剩 getAll(scope)（返回工具定义数组，名字在 .name 上）。
		// 不传 scope = 只看全局层 —— 那正是 restrict({allow}) 能点名的那些工具。
		const listNames = (reg) => {
			try {
				if (typeof reg?.getAll === 'function') return (reg.getAll() ?? []).map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
				if (typeof reg?.definitions === 'function') return (reg.definitions() ?? []).map((t) => t?.name).filter(Boolean);
				if (typeof reg?.list === 'function') return (reg.list() ?? []).map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
			} catch { /* 忽略 */ }
			return [];
		};
		// 🔴 抖音私聊不能用 isMasterChannel（它对 douyin: 恒 false）—— 那会让主人自己的抖音私聊
		//    拿不到 make_douyin_video / make_douyin_note（#220 就是这么坏的）。统一走按平台拆的判定。
		const isMaster = channelId !== undefined && typeof this.isMasterPrivateChat === 'function' && this.isMasterPrivateChat(channelId);
		const cfg = typeof this.getConfig === 'function' ? (this.getConfig() ?? {}) : null;
		const allowMasterTools = channelId === undefined || isMaster;
		// #340：extraAllow 只在主人私聊会话并入候选（与 isMaster 同档：含抖音主人私聊，按平台认身份）。
		const allowExtra = isMaster;
		const extraTools = allowExtra && cfg !== null && Array.isArray(cfg.tools?.extraAllow) ? cfg.tools.extraAllow : [];
		// 图文/视频是两个开关（post.enabled / video.enabled），工具各按各的开关放行
		const allowDouyinVideo = allowMasterTools && (cfg === null || (cfg.douyin?.enabled === true && cfg.douyin?.video?.enabled === true));
		const allowDouyinNote = allowMasterTools && (cfg === null || (cfg.douyin?.enabled === true && cfg.douyin?.post?.enabled === true));
		const allowRelayFriend = cfg === null || cfg.relay?.enabled === true;
		let webTools = [];
		if (cfg === null) {
			webTools = [...WEB_TOOLS, OWN_WEB_TOOL];
		} else if (cfg.tools?.web?.enabled === true) {
			const provider = String(cfg.tools?.web?.provider ?? 'host') || 'host';
			webTools = provider === 'host' ? [...WEB_TOOLS] : [OWN_WEB_TOOL];
		}
		const allowOpenMotion = isMaster && (cfg === null || (cfg.douyin?.enabled === true && cfg.douyin?.video?.enabled === true && (!cfg.douyin?.video?.provider || cfg.douyin.video.provider === 'openmotion')));
		const omTools = allowOpenMotion
			? [...new Set([...listNames(tools), ...listNames(agentCtx?.tools)].filter(isOpenMotionTool))]
			: [];
		const allowSoundRead = this.voiceGuardReady && cfg?.voice?.enabled === true && cfg?.voice?.saveIncoming === true && (channelId === undefined || platformOf(channelId) === 'qq');
		const candidates = [
			...QQ_SESSION_TOOLS,
			...(allowMasterTools ? [RELAY_TOOL, ...SCHEDULED_TASK_TOOLS] : []),
			...(isMaster && platformOf(channelId) === 'qq' ? [SAY_IN_GROUP_TOOL, QQ_FILE_TOOL] : []),
			...(allowDouyinVideo ? [DOUYIN_VIDEO_TOOL] : []),
			...(allowDouyinNote ? [DOUYIN_NOTE_TOOL] : []),
			...(allowRelayFriend ? [RELAY_FRIEND_TOOL] : []),
			...webTools,
			...extraTools,
			...(allowSoundRead ? ['sound_read'] : [])
		];
		const base = candidates.filter((n) =>
			WEB_TOOLS.includes(n) || typeof tools?.get !== 'function' || has(tools, n) || has(agentCtx?.tools, n));
		return [...new Set([...base, ...omTools])];
	},

	/** 抖音会话要不要让模型「看得见」宿主工具（只影响可见性，授权仍在 guard 里逐轮判）。 */
	douyinHostVisible() {
		// guard 没装上就不能只靠 restrict 一层兜宿主工具，宁可继续只给记忆工具
		return this.voiceGuardReady === true && this.sessionAllowMode() !== 'memory';
	},

	/**
	 * 宿主已注册的工具名（按 agent 作用域看 = 全局层 + 作用域链上各层 = restrict 能点名的那些）。
	 * 宿主 0.3.0 起 ctx.tools.definitions() / .list() 已移除，只剩 getAll(scope)。
	 * ⚠️ 不传 scope 的 getAll() 只读全局层，看不到预设作用域上的宿主工具
	 *    （shell_exec / web_search / web_fetch 挂在 agent 的父作用域），会把主人配的 extraAllow 静默滤掉。
	 *    getAll(agent) 才会连预设层一起返回。agent 自己作用域的 MCP 工具虽然也在这份名单里，
	 *    但 omTools / hostToolNames 都只取全局层，它们从不进 allow，不会被这里放进去。
	 * @returns {Set<string>|null} 名字集合；null = 读不到（老宿主 / 测试替身）⇒ 别按它过滤
	 */
	hostToolNameSet(agentCtx, agent) {
		const names = new Set();
		for (const reg of [this.ctx?.tools, agentCtx?.tools]) {
			if (typeof reg?.getAll !== 'function') continue;
			for (const scope of agent === undefined ? [undefined] : [undefined, agent]) {
				try {
					for (const t of (reg.getAll(scope) ?? [])) {
						const name = typeof t === 'string' ? t : t?.name;
						if (typeof name === 'string' && name !== '') names.add(name);
					}
				} catch { /* 读不到就少信一点，不影响授权 */ }
			}
		}
		return names.size > 0 ? names : null;
	},

	/** 宿主工具名（不含插件自己的聊天工具、联网工具、OpenMotion 和 run_code）。 */
	hostToolNames(agentCtx) {
		const names = [];
		for (const reg of [this.ctx?.tools, agentCtx?.tools]) {
			try {
			if (typeof reg?.getAll === 'function') names.push(...(reg.getAll() ?? []).map((t) => (typeof t === 'string' ? t : t?.name)));
			else if (typeof reg?.definitions === 'function') names.push(...(reg.definitions() ?? []).map((t) => t?.name));
			} catch { /* 读不到就少给几个，不影响授权 */ }
		}
		const mine = new Set([...CHAT_TOOLS, ...WEB_TOOLS, OWN_WEB_TOOL, 'sound_read', 'run_code']);
		return [...new Set(names.filter((n) => typeof n === 'string' && n !== '' && !mine.has(n) && !isOpenMotionTool(n) && !n.startsWith('mcp__')))];
	},

	/** 传话配置：熟人托她给另一个人带句话（默认关，白名单按平台 uid 精确匹配）。 */
	relayConfig() {
		const r = this.getConfig().relay ?? {};
		return {
			enabled: r.enabled === true,
			// 手改配置文件可能写成裸数字（`10001`）—— 归一成 `qq:10001` 再比，
			// 不然形式对不上就静默失效（主人以为配了，实际一条也发不出去）。
			allowList: Array.isArray(r.allowList) ? r.allowList.map((x) => normalizeRelayId(x)).filter((x) => x !== null) : [],
			perDay: Number.isFinite(Number(r.perDay)) ? Math.max(1, Math.min(50, Math.floor(Number(r.perDay)))) : 5
		};
	},

	/** #37 聊天会话的工具放行档位：memory（默认，只放记忆 + 联网）| master（主人私聊全放开）| all（所有会话全放开）。 */
	sessionAllowMode() {
		const v = String(this.getConfig().tools?.sessionAllow ?? 'memory').trim().toLowerCase();
		return v === 'master' || v === 'all' ? v : 'memory';
	},

	/** #37 这个 channel 是不是主人的私聊会话（QQ 主人号 / B站 masterUid；抖音昵称不可授权）。 */
	isMasterChannel(channelId) {
		const [kind, id] = splitChannelId(channelId);
		if (kind === 'bili') {
			const master = String(this.biliConfig().masterUid ?? '').trim();
			return master !== '' && id === master;
		}
		if (kind === 'private') {
			const master = String(this.masterQq() ?? '').trim();
			return master !== '' && id === master;
		}
		if (kind === 'ext') {
			return this.extPlatforms?.isMasterChannel?.(channelId) === true;
		}
		return false;
	},

	/** #37 当前放行档位下，这个聊天建/恢复的会话要不要放开宿主全部工具。 */
	sessionOpenFor(channelId) {
		// 抖音（含抖音群）永远不做「完全放开」的会话：抖音的 channel_id 是昵称拼的，
		// 拿它当身份授权就等于「昵称即身份」（test/douyin-quarantine.mjs 钉着这条）。
		// 档位由护栏的抖音群分支单独兑现（#404①），不动这里。
		if (platformOf(channelId) === 'douyin') return false;
		const mode = this.sessionAllowMode();
		return mode === 'all' || (mode === 'master' && this.isMasterChannel(channelId));
	},

	/** 新建/恢复会话时的 setup：挂人格卡 + 瞬态块（只挂这个 agent），挂默认预设，然后把工具收窄到记忆工具。 */
	async setupAgent(agentCtx, channelId, agent) {
		// 宿主 0.3.0：条件工具的可见性按 Agent 决定（setup 回调第二个参数就是宿主给的 Agent）。
		if (this.agentTools && agent) {
			try {
				this.agentTools.set(agent, this.visibleToolNames?.(channelId) ?? []);
			} catch (error) {
				this.log('warn', `[fish-soul] 设置会话工具可见性失败：${String(error instanceof Error ? error.message : error)}`);
			}
		}
		// 人格卡 + 此刻状态只挂在这个 agent 的 scope 上，不注册全局段 —— 宿主自己的会话根本看不到（#41 架构方案）
		try {
			this.agentSections?.(agentCtx, channelId);
		} catch (error) {
			// 注不上不拦着建会话：宁可她少一张人格卡，也别整个聊天哑掉（人格卡是真身份，但比「不回」轻）
			this.log('error', `[fish-soul] 人格注入挂不上：${String(error instanceof Error ? error.message : error)}`);
		}
		// 宿主 0.3：预设可以把 persona 配成 complete: true，那样整份系统提示词被它顶掉，
		// 我们的人格卡 / 规则段一起没了。只在**真会顶掉**的预设上才动手（见 guardCompletePersona）。
		const presets = service(this.ctx, 'agentPresets');
		if (presets && typeof presets.mount === 'function') {
			const presetId = await this.chatPresetId();
			let mountedId = presetId;
			try {
				// mount 回的是**实际挂上的**那个预设（挂了哪个就是哪个，宿主说了算）
				const mounted = await presets.mount(agentCtx, presetId);
				if (typeof mounted?.id === 'string' && mounted.id !== '') mountedId = mounted.id;
			} catch (error) {
				this.log('warn', `[fish-soul] 挂预设失败（按默认预设重试）：${String(error instanceof Error ? error.message : error)}`);
				try {
					const fallback = await presets.mount(agentCtx);
					if (typeof fallback?.id === 'string' && fallback.id !== '') mountedId = fallback.id;
				} catch (error2) {
					this.log('warn', `[fish-soul] 挂默认预设失败（按无预设继续）：${String(error2 instanceof Error ? error2.message : error2)}`);
				}
			}
			// 按**实际挂上的**那个预设判 —— 兜底路径挂的是宿主默认预设，可能与 presetId 不是同一个
			await this.guardCompletePersona(agentCtx, presets, mountedId);
			this.notePtcScope(agentCtx);
		}
		if (channelId !== undefined && this.sessionOpenFor(channelId)) return; // #37 主人/全部放开：不 restrict，会话用宿主默认工具组合
		const allow = this.allowedTools(agentCtx, channelId, agent);
		// #169 抖音：档位放开的只是「可见性」，真正放不放由 guard 每轮按身份当场判（见 lib/index.js）。
		// 这里不判身份 —— 身份证据会变，restrict 是一次性的，判错就收不回来。guard 没装就不放宽。
		const douyinVisible = platformOf(channelId) === 'douyin' && this.douyinHostVisible();
		if (douyinVisible) {
			for (const name of this.hostToolNames(agentCtx)) if (!allow.includes(name)) allow.push(name);
		}
		let finalAllow = allow;
		// 宿主 0.3.0：restrict({ allow }) 只接受「继承来的」工具名 —— 名字不认识（主人手填了宿主没有的工具，
		// 或者把 agent 自己作用域里的工具名写了进去）会抛错，抛错 = 整个会话建不出来。
		// 所以先按宿主已注册的名字过滤一遍，再收窄。
		const known = this.hostToolNameSet(agentCtx, agent);
		if (known !== null) {
			const own = new Set([...CHAT_TOOLS, OWN_WEB_TOOL]);
			finalAllow = allow.filter((n) => known.has(n) || own.has(n));
		}
		if (finalAllow.length === 0) {
			// 名单算出来是空的（多半是宿主一个工具都没注册，或工具表读不到）。
			// 空 allow 等于把会话工具全灭（宿主只拦 allow/deny 都没给的情况，不拦空数组）——
			// 所以退回基础名单（记忆工具）再收窄：既不空转，也不把宿主工具放开。
			finalAllow = [...QQ_SESSION_TOOLS];
			this.log('warn', '[fish-soul] 工具放行名单是空的：退回基础名单（记忆工具）');
		}
		if (typeof agentCtx?.tools?.restrict === 'function') {
			try {
				agentCtx.tools.restrict({ allow: finalAllow });
			} catch (error) {
				// 收窄失败就退回基础名单（记忆工具）+ 记 warn；不再抛错 —— 抛错等于这个聊天直接哑掉。
				const trimmed = finalAllow.filter((n) => QQ_SESSION_TOOLS.includes(n));
				this.log('warn', `[fish-soul] 收窄工具失败，退回基础名单：${String(error instanceof Error ? error.message : error)}`);
				finalAllow = trimmed;
				if (trimmed.length > 0) {
					try {
						agentCtx.tools.restrict({ allow: trimmed });
					} catch (error2) {
						this.log('warn', `[fish-soul] 退回基础名单还是失败：${String(error2 instanceof Error ? error2.message : error2)}`);
					}
				}
			}
		}
		// 受限聊天会话（QQ / B站 / 抖音 memory 模式）：过滤宿主全局注入的编码工具说明、MCP 提示段、AGENTS.md、time-context 和 skill-catalog
		if (!douyinVisible && typeof agentCtx?.on === 'function') {
			const allowSet = new Set(finalAllow);
			const stripSections = new Set([
				'harness:source', 'app:web-surface', 'plan:policy', 'team:policy',
				'ui:deliverable-file-references', 'context:file-reference',
				'mcp-resource-servers', 'deployment:persona-prefix', 'deployment:persona-suffix', 'tools:sdk'
			]);
			const stripPreStep = new Set(['agent-instructions', 'time-context', 'skill-catalog']);
			try {
				agentCtx.on('system-prompt/assemble', async (assembly, _context, next) => {
					const result = await next();
					if (!result || !Array.isArray(result.sections)) return result;
					return {
						...result,
						sections: result.sections.filter((s) => {
							const name = String(s?.name ?? '');
							if (name === '' || name.startsWith('fish-soul')) return true;
							if (name.startsWith('mcp:') || stripSections.has(name)) return false;
							if (name.startsWith('tool:')) return allowSet.has(name.slice(5));
							return true;
						})
					};
				}, { prepend: true });
			} catch (error) {
				this.log('warn', `[fish-soul] system-prompt/assemble 过滤挂不上：${String(error instanceof Error ? error.message : error)}`);
			}
			try {
				agentCtx.on('agent/pre-step', async (_payload, next) => {
					const decision = await next();
					if (!decision || decision.kind === 'reject' || !Array.isArray(decision.messages)) return decision;
					const filtered = decision.messages.filter((m) => !stripPreStep.has(m?.source?.kind));
					return filtered.length === decision.messages.length ? decision : { ...decision, messages: filtered };
				}, { prepend: true });
			} catch (error) {
				this.log('warn', `[fish-soul] agent/pre-step 过滤挂不上：${String(error instanceof Error ? error.message : error)}`);
			}
		}
	},

	/**
	 * QQ 会话用哪个预设（#73）。
	 *
	 * PTC 预设（Programmatic Tool Calling）里模型**只能直接调 run_code**，
	 * 别的工具全变成 run_code 程序里的 SDK 绑定。而这个插件的护栏不放行 run_code
	 * （它能跑任意程序），于是宿主默认预设在 PTC 模式时，QQ 会话：
	 *   · 记忆工具调不到 —— 模型的唯一出口被堵死，整个会话是哑的；
	 *   · 压缩也落地不了 —— 宿主的压缩是一次独立的模型调用，它会带上这个会话的工具表，
	 *     表里只有 run_code，护栏一拦就失败重试（报错刷屏、上下文继续涨）。
	 *
	 * 所以 QQ 会话改用非 PTC 预设（宿主默认本来就是 standard）：工具直接暴露，
	 * 「只放记忆工具 + 上网查、run_code 始终不放行」这条约定才成立。
	 * 只影响插件自己建的聊天会话 —— 主人在 DSH 里自己开的会话不受影响。
	 *
	 * @returns {Promise<string|undefined>} 预设 id；undefined = 用宿主默认
	 */
	async chatPresetId() {
		const presets = service(this.ctx, 'agentPresets');
		if (!presets || typeof presets.resolve !== 'function') return undefined;
		let cur = null;
		try { cur = await presets.resolve(); } catch { return undefined; }
		const id = typeof cur?.id === 'string' ? cur.id : '';
		if (id === '' || cur?.broken) return undefined; // 读不到 / 坏了 → 照旧（挂载时宿主自己会兜底）
		if (!await this.isPtcPreset(presets, id)) return id;
		const alt = await this.nonPtcPreset(presets, id);
		if (alt === undefined) {
			this.log('warn', '[fish-soul] 宿主默认预设在 PTC 模式，又找不到别的预设：QQ 会话可能调不动工具（去 DSH 里换一个预设）');
			return id;
		}
		this.log('info', `[fish-soul] 宿主默认预设在 PTC 模式，QQ 会话改用 ${alt}（PTC 下只能直接调 run_code，护栏不放行）`);
		return alt;
	},

	/** 这个预设是不是 PTC（模型只能直接调 run_code 的那种）。
	 * 文档形状在宿主 0.3 变成 `{agentPreset, content}`（不再是 YAML 串），工具根也改了名；
	 * 判定交给 preset-doc.js，文档读不到时保留按 id 猜的老兜底。 */
	async isPtcPreset(presets, id) {
		if (typeof presets.readDocument === 'function') {
			try {
				const doc = await presets.readDocument(id);
				if (presetDocUsable(doc)) return isPtcPresetDocument(doc);
			} catch { /* 读不到就按 id 猜 */ }
		}
		return /(^|[-_])ptc($|[-_])/i.test(String(id));
	},

	/**
	 * 宿主 0.3：预设的人格段带 complete: true 时，整份系统提示词会被那一段顶掉，
	 * 我们的人格卡 / 规则段跟着一起没了（症状：她记得所有事，但不知道自己是谁）。
	 *
	 * 这里在**自己的作用域**里注册同名段（不带 complete）把它压掉 —— 宿主的作用域规则是
	 * 「最近的作用域赢」（`chainLayers` 最远祖先在前、自己最后），与注册先后无关；
	 * 只压我们自己的 agent，同一个预设下的别的 agent 不受影响。
	 *
	 * 只在真会顶掉的预设上才注册：别的预设下宿主那句通用人格照旧（不做顺手改动）。
	 *
	 * @returns {Promise<boolean>} 是否注册了保护段
	 */
	async guardCompletePersona(agentCtx, presets, id) {
		if (typeof presets?.readDocument !== 'function') return false;
		// 没指定预设 = 用宿主默认预设（挂载失败后的兜底也是它）
		let target = id;
		if (target === undefined) {
			try {
				const cur = await presets.resolve();
				if (typeof cur?.id === 'string' && cur.id !== '') target = cur.id;
			} catch { /* 读不到默认预设就按「不知道」处理 */ }
		}
		if (target === undefined) return false;
		let complete = false;
		try {
			complete = hasCompletePersona(await presets.readDocument(target));
		} catch { /* 读不到预设文档 ⇒ 不知道会不会顶掉，不动手（宁可不保护，也别乱改） */ }
		if (!complete) return false;
		this.log('warn', `[fish-soul] 预设 ${target} 的人格段带 complete: true（宿主会用它顶掉整份系统提示词）；已在这个会话里压掉，小鱼的人格卡保留`);
		return protectAgentPersona(agentCtx, this.log.bind(this));
	},

	/** 挂上预设之后再核一次：这个作用域里模型能直接调的工具是不是只剩 run_code（PTC 根的硬判据）。
	 * 取不到作用域键就不判 —— 不传 scope 读的是「无作用域」那个根，跟这个 agent 无关，判了会误报。 */
	notePtcScope(agentCtx) {
		const scope = this.agentScope(agentCtx);
		if (scope === undefined) return;
		if (!isPtcToolScope(agentCtx?.tools, scope)) return;
		this.log('error', '[fish-soul] 这个会话挂到了 PTC 工具根：模型只能直接调 run_code，而护栏不放行 run_code —— 记忆工具调不到，会话会哑（去 DSH 把默认预设换成 standard）');
	},

	/** agent 的作用域键（宿主 dsh-scope 的 `Symbol('dsh.scope')`）：`ctx.tools.getAll(scope)` 要它。取不到返回 undefined（调用方据此不判）。 */
	agentScope(agentCtx) {
		try {
			for (const key of Object.getOwnPropertySymbols(agentCtx ?? {})) {
				if (key.description === 'dsh.scope') return agentCtx[key];
			}
		} catch { /* 取不到就当没拿到 */ }
		return undefined;
	},

	/** 找一个不是 PTC 的预设（优先 standard）。 */
	async nonPtcPreset(presets, current) {
		if (typeof presets.list !== 'function') return undefined;
		let rows = [];
		try { rows = await presets.list(); } catch { return undefined; }
		const cands = (Array.isArray(rows) ? rows : [])
			.filter((r) => r && typeof r.id === 'string' && r.id !== current && !r.broken);
		const std = cands.find((r) => r.id === 'standard');
		if (std !== undefined) return std.id;
		for (const r of cands) if (!await this.isPtcPreset(presets, r.id)) return r.id;
		return undefined;
	},

	targetModelKey(channelId) {
		try {
			const own = typeof this.getConfig === 'function' && typeof this.chatModelFor === 'function' ? this.chatModelFor(channelId) : null;
			const m = own ?? this.modelSelection?.() ?? null;
			return m ? `${m.provider}/${m.model}` : '';
		} catch { return ''; }
	},

	recycleBreakerEntry(channelId) {
		this.recycleBreaker ??= new Map();
		const key = String(channelId ?? '');
		const modelKey = this.targetModelKey(key);
		const cur = this.recycleBreaker.get(key);
		if (cur === undefined || Date.now() - cur.lastAt > RECYCLE_BREAKER_TTL_MS || cur.modelKey !== modelKey) {
			if (cur !== undefined) this.recycleBreaker.delete(key);
			return { count: 0, modelKey, lastAt: 0 };
		}
		return cur;
	},

	isRecycleTripped(channelId) {
		if (!channelId) return false;
		return this.recycleBreakerEntry(channelId).count >= MAX_CONSECUTIVE_RECYCLES;
	},

	recordRecycleAttempt(channelId) {
		if (!channelId) return;
		const key = String(channelId);
		const cur = this.recycleBreakerEntry(key);
		this.recycleBreaker.set(key, { count: cur.count + 1, modelKey: cur.modelKey, lastAt: Date.now() });
	},

	resetRecycleBreaker(channelId) {
		if (!channelId) return;
		this.recycleBreaker?.delete(String(channelId));
	},

	/**
	 * 换模型前先拿宿主 tokenMeter 测一下新模型窗口：明确超窗或新模型没配 contextWindow 时，
	 * 直接换新会话而不是等 agent.model.select 撞 MODEL_SWITCH_COMPACTION_FAILED 再白赔一轮。
	 */
	async shouldRotateBeforeModelSwitch(agent, channelId) {
		const desired = typeof this.desiredModelFor === 'function' ? this.desiredModelFor(agent, channelId) : null;
		if (desired === null) return null;
		const want = desired.selection;
		let cur;
		try { cur = agent?.model?.current?.(); } catch { return null; }
		if (!cur || (cur.provider === want.provider && cur.model === want.model)) return null;
		let previous;
		try { previous = agent?.session?.requestHeader?.(); } catch { return null; }
		if (!previous) return null;
		const llm = service(this.ctx, 'llm');
		if (typeof llm?.resolveModelInfo !== 'function') return null;
		let info;
		try { info = await llm.resolveModelInfo(want.provider, want.model); } catch { return null; }
		if (!info) return null;
		const cw = Number(info.context?.contextWindow ?? 0);
		if (!(cw > 0)) return { reason: 'no-context-window', want };
		const reserved = Math.max(0, Number(previous?.config?.maxTokens ?? info.defaultMaxTokens ?? 0) || 0);
		if (cw - reserved <= 0) return { reason: 'no-budget', want, cw, reserved };
		const meter = service(this.ctx, 'tokenMeter');
		if (typeof meter?.measure !== 'function') return null;
		let measured;
		try {
			measured = meter.measure(agent.session, {
				...previous,
				config: { ...(previous.config ?? {}), provider: want.provider, model: want.model }
			});
		} catch { return null; }
		const totalTokens = Number(measured?.totalTokens ?? 0);
		const threshold = Math.floor(Math.min(cw * 0.8, cw - reserved));
		if (totalTokens >= threshold) return { reason: 'over-threshold', want, totalTokens, threshold };
		return null;
	},

	/** 判断会话是否已在宿主 Web 工作区被归档（支持 Set 与 Array）。 */
	isHostArchived(sessionId) {
		const id = String(sessionId ?? '');
		if (id === '') return false;
		try {
			const ids = this.registry()?.archivedSessionIds;
			if (ids instanceof Set) return ids.has(id);
			return Array.isArray(ids) && ids.includes(id);
		} catch {
			return false; /* 读不到宿主归档表时按未归档处理，不误伤活跃会话 */
		}
	},

	/** 拿到某个聊天对应的活会话（没有就恢复或新建）。 */
	async ensureSession(chat) {
		// #78 第 2 步：B站 / 抖音 私聊用的是同一个人的 QQ 私聊会话（见 sessionOwnerChat）
		const owner = this.sessionOwnerChat(chat);
		const key = owner.channelId;
		const mergeFrom = key === chat.channelId ? '' : chat.channelId;
		if (this.inflight.has(key)) return this.inflight.get(key);
		const p = (async () => {
			const agents = this.agentsService();
			if (agents === null) throw new Error('宿主没有 agents 服务');
			const row = findChatSession(this.db, platformOf(key), key);
			const archivedOwner = archivedChatSessionForChannel(this.db, platformOf(key), key);
			// #78：并入主会话的来源通道（B站 / 抖音）自己那条行被归档时也要拦住这个通道。
			// 否则面板上归档的是 B站 行，来消息却仍走 active 的 QQ 主会话 —— 假删。
			const archivedSource = mergeFrom !== '' ? archivedChatSessionForChannel(this.db, platformOf(mergeFrom), mergeFrom) : null;
			if ((row === null && archivedOwner !== null) || archivedSource !== null) {
				// 归档是面板上的人工决定：自动重建会把刚归档的会话又加回列表、又开始回话 = 假删。
				// #78：同一人的 B站 / 抖音 和 QQ 共用一个会话，从任一边来消息都按归档处理。
				throw new Error('会话已归档，不会自动新建或回话，请到设置页「会话」里恢复');
			}
			// #465：宿主工作区把旧会话归档后，pre-step 会一直 reject。不自动解归档，改为退役旧行并新建会话（带熔断）。
			if (row !== null && this.isHostArchived(row.session_id)) {
				if (this.isRecycleTripped(key)) {
					this.log('warn', `[fish-soul] ${row.title || key} 宿主归档后连续换新会话仍失败，已暂停自动重建`);
					this.diag?.add('session-recycle-breaker', { sessionId: row.session_id, channelId: key, reason: '宿主归档后连续换新会话仍被阻断' }, 'warn');
					this.note('failed', { channelId: key, reason: '宿主归档后连续换新会话仍失败，已暂停自动重建' });
					throw new Error('宿主归档后连续换新会话仍失败，已暂停自动重建');
				}
				this.recordRecycleAttempt(key);
				this.log('warn', `[fish-soul] ${row.title || key} 的旧会话已被宿主归档，退役并新建会话`);
				this.diag?.add('session-host-archived-recycle', { sessionId: row.session_id, channelId: key, expected: true }, 'warn');
				this.note('session', { channelId: key, reason: '旧会话已在宿主工作区归档，已自动退役并新建会话' });
				this.db.prepare("UPDATE chat_session SET status = 'retired' WHERE id = ?").run(row.id);
				this.bound.delete(row.session_id);
				this._modelApplied?.delete(row.session_id);
				this._appliedEffort?.delete(row.session_id);
				this.forgetUnusable(row.session_id, OVERFLOW_SESSION_KEY);
				this.forgetUnusable(row.session_id, SWITCH_BLOCKED_SESSION_KEY);
				return await this.createSession(owner, row.workspace_path || undefined, mergeFrom);
			}
			// 设置页换了人格、选了「正在聊的也换」：这之前建的会话不再用，开个新的（旧会话的口吻不带过来，记忆在 soul.db 不受影响）
			const freshAfter = Number(getKv(this.db, 'persona.freshAfter', 0)) || 0;
			if (row !== null && freshAfter > 0 && Number(row.created_at) < freshAfter) {
				this.log('info', `[fish-soul] 换了人格，${row.title || key} 开新会话`);
				// 旧会话 retired 了，bound 里那一份也要摘掉：留着的话旧 sessionId 仍被当成
				// 「我们的会话」，它的 session/event 会走 sendReply 用已 retired 的 channel_id 发消息。
				this.db.prepare("UPDATE chat_session SET status = 'retired' WHERE id = ?").run(row.id);
				this.bound.delete(row.session_id);
				this._modelApplied?.delete(row.session_id);
				this._appliedEffort?.delete(row.session_id);
				return await this.createSession(owner, row.workspace_path || undefined, mergeFrom);
			}
			const unusableKind = row !== null ? this.unusableKindOf(row.session_id) : '';
			if (unusableKind !== '') {
				if (this.isRecycleTripped(key)) {
					this.log('warn', `[fish-soul] ${row.title || key} 连续换新会话仍上下文超限，已停止自动重建`);
					this.diag?.add('session-recycle-breaker', { sessionId: row.session_id, channelId: key, reason: '连续换新会话后仍上下文超限，请换更大上下文模型或调小预算' }, 'warn');
					this.note('failed', { channelId: key, reason: '连续换新会话后仍上下文超限，当前模型窗口可能太小，请换更大窗口模型、调低预算或手动「换新会话」' });
					throw new Error('连续换新会话后仍然上下文超限，已暂停自动重建');
				}
				this.recordRecycleAttempt(key);
				// 这条会话已经不能用了：上下文满了（压缩也没救回来），或者换模型被宿主的压缩闸门挡了。
				// 再接新消息只会撞同一个错 ⇒ 那个聊天会一直不回话。直接换新的 ——
				// 记忆在 soul.db，不受影响，丢的只是这段对话的语境。
				// 新会话直接带目标模型建起来，不会再撞「换模型要压旧历史」那道闸门。
				const why = unusableKind === 'switch' ? '换模型被挡了' : '上下文满了';
				this.log('warn', `[fish-soul] ${row.title || key} 的会话${why}，换一条新会话`);
				this.diag?.add(unusableKind === 'switch' ? 'session-switch-recycle' : 'session-overflow-recycle', { sessionId: row.session_id, channelId: key, expected: true }, 'warn');
				this.note('session', { channelId: key, reason: `${why}，换了一条新会话（旧会话不再用）` });
				this.db.prepare("UPDATE chat_session SET status = 'retired' WHERE id = ?").run(row.id);
				this.bound.delete(row.session_id);
				this._modelApplied?.delete(row.session_id);
				this._appliedEffort?.delete(row.session_id);
				// 两个名单都摘：同一会话可能先踩了「上下文超限」、后又「换模型被挡」，只摘一个会漏。
				this.forgetUnusable(row.session_id, OVERFLOW_SESSION_KEY);
				this.forgetUnusable(row.session_id, SWITCH_BLOCKED_SESSION_KEY);
				return await this.createSession(owner, row.workspace_path || undefined, mergeFrom);
			}
			const rotateForPreflight = async (preflight) => {
				this.log('warn', `[fish-soul] ${row.title || key} 换模型前预检未通过（${preflight.reason}），直接换新会话`);
				this.diag?.add('session-switch-preflight', { sessionId: row.session_id, channelId: key, reason: preflight.reason, expected: true }, 'warn');
				this.note('session', { channelId: key, reason: '换模型前预检目标模型上下文装不下旧历史，直接换了一条新会话' });
				this.db.prepare("UPDATE chat_session SET status = 'retired' WHERE id = ?").run(row.id);
				this.bound.delete(row.session_id);
				this._modelApplied?.delete(row.session_id);
				this._appliedEffort?.delete(row.session_id);
				this.forgetUnusable(row.session_id, OVERFLOW_SESSION_KEY);
				this.forgetUnusable(row.session_id, SWITCH_BLOCKED_SESSION_KEY);
				return await this.createSession(owner, row.workspace_path || undefined, mergeFrom);
			};
			if (row !== null) {
				this.bound.set(row.session_id, row);
				// 🔴 DSH 的系统提示里 {{model}} 取自 agent.options.model（建 / 恢复会话时传的 agentOptions）。
				//    以前恢复会话不传 ⇒ 每轮都报 prompt variable "{{model}}" has no value，回复一条都出不来。
				const own = this.chatModelFor(key, { checkInvalid: false });
				const agentOptions = own !== null
					? (typeof this.validatedChatModel === 'function' ? await this.validatedChatModel(own) : own)
					: this.modelSelection();
				const live = agents.get?.(row.session_id);
				if (live !== undefined && live !== null) {
					// 已经开着、但当初没带模型恢复的会话：救不回来（options 只读），换个新会话
					const broken = live.options !== undefined && !live.options?.model && agentOptions !== undefined;
					if (!broken) {
						const preflight = await this.shouldRotateBeforeModelSwitch(live, key);
						if (preflight !== null) return await rotateForPreflight(preflight);
						// #465：DSH 重启后宿主自行恢复的 live 会话不经过 setupAgent，内存表 agentTools 会缺条件工具可见性。
						try {
							this.agentTools?.set?.(live, this.visibleToolNames?.(key) ?? []);
						} catch (error) {
							this.log('warn', `[fish-soul] 补设条件工具可见性失败：${String(error instanceof Error ? error.message : error)}`);
						}
						return live;
					}
					this.log('warn', `[fish-soul] ${row.title || key} 的会话没有模型（旧版恢复留下的），改为新建`);
					this.db.prepare("UPDATE chat_session SET status = 'retired' WHERE id = ?").run(row.id);
					this.bound.delete(row.session_id);
					this._modelApplied?.delete(row.session_id);
				this._appliedEffort?.delete(row.session_id);
					return await this.createSession(owner, undefined, mergeFrom);
				}
				try {
					const handle = await agents.resume({
						resumeSessionId: row.session_id,
						...(agentOptions !== undefined ? { agentOptions } : {}),
						setup: (agentCtx, agent) => this.setupAgent(agentCtx, key, agent)
					});
					this.onSectionsMounted?.(handle.agent?.id ?? row.session_id, key);
					this.log('info', `[fish-soul] 已恢复会话 ${row.title || key}`);
					this.diag?.add('session-resume', { sessionId: row.session_id, channelId: key });
					const preflight = await this.shouldRotateBeforeModelSwitch(handle.agent, key);
					if (preflight !== null) return await rotateForPreflight(preflight);
					return handle.agent;
				} catch (error) {
					const msg = String(error instanceof Error ? error.message : error);
					this.log('warn', `[fish-soul] 恢复会话 ${row.session_id} 失败，改为新建：${msg}`);
					this.diag?.add('resume-failed', { sessionId: row.session_id, channelId: key, reason: msg, expected: true }, 'warn');
					this.db.prepare("UPDATE chat_session SET status = 'retired' WHERE id = ?").run(row.id);
					this.bound.delete(row.session_id);
					this._modelApplied?.delete(row.session_id);
				this._appliedEffort?.delete(row.session_id);
				}
			}
			return await this.createSession(owner, undefined, mergeFrom);
		})();
		this.inflight.set(key, p);
		try {
			return await p;
		} finally {
			this.inflight.delete(key);
		}
	},

	/** 归档：按 session_id 软删，不改记忆 / 聊天文本 / pending / outbox / 认人；清掉内存绑定，此后不再回话。 */
	async archiveSession(sessionId) {
		const existing = findChatSessionBySessionId(this.db, sessionId);
		if (existing === null || existing.status !== 'active') return null;
		// 和入站共用一个会话锁：归档排在正在处理的那一轮之后，之后的消息才会看到 archived。
		const [kind, id] = splitChannelId(existing.channel_id);
		const owner = this.sessionOwnerChat({ channelId: existing.channel_id, chatType: isGroupChannelId(existing.channel_id) ? 'group' : 'private', targetId: id, title: '' });
		return await this.runExclusiveForSession(owner.channelId, async () => {
			const row = findChatSessionBySessionId(this.db, sessionId);
			if (row === null || row.status !== 'active') return null;
			// 还没发出去的排队回复：归档后不再补发。标成取消态、行保留 —— 取消待发不等于删用户数据。
			// 共享会话里 B站 / 抖音 的队列也一起取消（它们都走这一条会话）。
			const stopping = new Set([row.channel_id]);
			for (const cid of this.outbox?.queuedChannelIds?.() ?? []) {
				const [k, id] = splitChannelId(cid);
				try {
					if (this.sessionOwnerChat({ channelId: cid, chatType: isGroupChannelId(cid) ? 'group' : 'private', targetId: id, title: '' }).channelId === row.channel_id) stopping.add(cid);
				} catch { /* 映射不出来的通道不连带取消 */ }
			}
			// 会话状态与队列取消必须同一事务：两步之间进程被杀会留下「已归档 + 仍有 queued」，
			// 重启后照发。任一步失败整体回滚，不留半状态。
			this.db.exec('BEGIN');
			try {
				setChatSessionStatus(this.db, sessionId, 'archived');
				for (const cid of stopping) this.outbox?.cancelQueued?.(cid, '会话已归档，排队中的回复不再发送', { rethrow: true });
				this.db.exec('COMMIT');
			} catch (error) {
				try { this.db.exec('ROLLBACK'); } catch { /* 事务可能已自行结束或库已关闭，回滚无从做起 */ }
				throw error;
			}
			this.bound.delete(row.session_id);
			this._modelApplied?.delete(row.session_id);
				this._appliedEffort?.delete(row.session_id);
			this.forgetUnusable(row.session_id, OVERFLOW_SESSION_KEY);
			this.forgetUnusable(row.session_id, SWITCH_BLOCKED_SESSION_KEY);
			this.diag?.add('session-archive', { sessionId: row.session_id, channelId: row.channel_id });
			this.note('session', { channelId: row.channel_id, reason: '会话已归档：不再回话，记忆和聊天文本保留，可在设置页恢复' });
			return { sessionId: row.session_id, channelId: row.channel_id };
		});
	},

	/** 恢复：把原来那条会话放回 active，复用同一 session_id / 工作区 / 历史文本。 */
	async restoreSession(sessionId) {
		const row = findChatSessionBySessionId(this.db, sessionId);
		if (row === null || row.status !== 'archived') return null;
		// 和入站 / 归档 / 换新会话共用一个会话锁（锁键 = 会话的主通道）：
		// 恢复必须排在同会话的其它操作之后，「查重 → 改状态 → 落库」整段在锁内完成，
		// 否则恢复会插进别的会话操作中间 —— 面板显示「恢复成功」，那条会话却当场被换新会话退役掉。
		const [kind, id] = splitChannelId(row.channel_id);
		const owner = this.sessionOwnerChat({ channelId: row.channel_id, chatType: isGroupChannelId(row.channel_id) ? 'group' : 'private', targetId: id, title: '' });
		return await this.runExclusiveForSession(owner.channelId, async () => {
			// 等锁期间这条会话可能已经被归档 / 恢复过了 —— 锁内重新读一次。
			const fresh = findChatSessionBySessionId(this.db, sessionId);
			if (fresh === null || fresh.status !== 'archived') return null;
			// 同一聊天只允许一条 active（insertChatSession 保证）；已有 active 时不能再放一条回去。
			if (findChatSession(this.db, fresh.channel, fresh.channel_id) !== null) return { error: '这条聊天已有新会话，先归档它再恢复' };
			// #78：主通道恢复时，被它并进来的旧通道行本来就是 retired，不需要动。
			setChatSessionStatus(this.db, sessionId, 'active');
			this.bound.delete(fresh.session_id);
			this.forgetUnusable(fresh.session_id, OVERFLOW_SESSION_KEY);
			this.forgetUnusable(fresh.session_id, SWITCH_BLOCKED_SESSION_KEY);
			this.diag?.add('session-restore', { sessionId: fresh.session_id, channelId: fresh.channel_id });
			return { sessionId: fresh.session_id, channelId: fresh.channel_id };
		});
	},

	/** 手动为一个聊天换一条新会话（记忆仍在 soul.db，只清空当前对话历史）。 */
	async resetSession(channelId, reason = '手动换新会话') {
		const [kind, id] = splitChannelId(channelId);
		const chat = { channelId, chatType: isGroupChannelId(channelId) ? 'group' : 'private', targetId: id, title: '' };
		const owner = typeof this.getConfig === 'function' && typeof this.sessionOwnerChat === 'function'
			? this.sessionOwnerChat(chat)
			: chat;
		const key = owner.channelId;
		const mergeFrom = key === channelId ? '' : channelId;
		return await this.runExclusiveForSession(key, async () => {
			if (this.agentsService() === null) throw new Error('宿主没有 agents 服务');
			const row = findChatSession(this.db, platformOf(key), key);
			// 先建新会话成功（insertChatSession 会原子退役旧行），再清旧状态 —— 避免失败时丢原会话和 workspace_path。
			const agent = await this.createSession(owner, row?.workspace_path || undefined, mergeFrom, { keepTitle: row?.title ?? '' });
			this.resetRecycleBreaker(key);
			if (row !== null) {
				this.bound.delete(row.session_id);
				this._modelApplied?.delete(row.session_id);
				this._appliedEffort?.delete(row.session_id);
				this.forgetUnusable(row.session_id, OVERFLOW_SESSION_KEY);
				this.forgetUnusable(row.session_id, SWITCH_BLOCKED_SESSION_KEY);
			}
			this.diag?.add('session-manual-reset', { sessionId: agent.id, prevSessionId: row?.session_id ?? '', channelId: key, reason });
			this.note('session', { channelId: key, reason: `${reason}，已新建会话` });
			return { channelId: key, sessionId: agent.id, prevSessionId: row?.session_id ?? '' };
		});
	},

	async chatTitle(chat) {
		if (platformOf(chat.channelId) === 'douyin') return adapterOf(this).title(chat);
		if (platformOf(chat.channelId) === 'bili') {
			const person = findPersonByBili(this.db, chat.targetId);
			const name = chat.title || (person?.bili_uid === chat.targetId && !person?.qq_uin ? person.display_name : '') || chat.targetId;
			return `B站·${sanitizeName(name, chat.targetId)}${chat.targetId === this.biliConfig().masterUid ? '（主人）' : ''}`;
		}
		if (platformOf(chat.channelId) === 'ext') {
			const p = parseExtChannelId(chat.channelId);
			const adapter = p ? this.extPlatforms?.get(p.platform) : null;
			const person = p?.chatType === 'private' ? findPersonByExternal(this.db, p.platform, p.targetId) : null;
			const name = chat.title || person?.display_name || p?.targetId || chat.targetId;
			const isMaster = this.extPlatforms?.isMasterChannel?.(chat.channelId) === true;
			return `${sanitizeName(adapter?.name || p?.platform || '外部平台', '外部平台')}·${sanitizeName(name, chat.targetId)}${isMaster ? '（主人）' : ''}`;
		}
		if (chat.chatType === 'group') {
			const name = chat.title || await this.channel.groupName(chat.targetId).catch(() => '');
			return `QQ群·${sanitizeName(name || chat.targetId, chat.targetId)}`;
		}
		const person = findPersonByQq(this.db, chat.targetId);
		const name = chat.title || person?.display_name || chat.targetId;
		return `QQ·${sanitizeName(name, chat.targetId)}${chat.targetId === this.masterQq() ? '（主人）' : ''}`;
	},

	async createSession(chat, workspacePath = this.workspacePath(), mergeFrom = '', { keepTitle = '' } = {}) {
		const agents = this.agentsService();
		const ws = await this.ensureWorkspace(workspacePath);
		const sessionId = `fish-soul-${randomUUID()}`;
		const presetId = await this.chatPresetId();
		const own = this.chatModelFor(chat.channelId, { checkInvalid: false });
		const agentOptions = own !== null
			? (typeof this.validatedChatModel === 'function' ? await this.validatedChatModel(own) : own)
			: this.modelSelection();
		if (agentOptions === undefined) this.log('warn', '[fish-soul] 找不到可用的模型（DSH 默认模型 / 模型服务都读不到），新会话可能跑不起来');
		const handle = await agents.create({
			sessionId,
			meta: { cwd: ws.path ?? workspacePath, ...(presetId !== undefined ? { agentPreset: presetId } : {}) },
			...(agentOptions !== undefined ? { agentOptions } : {}),
			setup: (agentCtx, agent) => this.setupAgent(agentCtx, chat.channelId, agent)
		});
		this.onSectionsMounted?.(handle.agent?.id ?? sessionId, chat.channelId);
		// 换新会话（resetSession）沿用旧标题：chatTitle 依赖人物库的当前状态，
		// 对方改了昵称 / person 行被合并过，重算出来的题头就变了 —— 用户眼里是
		// 「我只是换了个新会话，题头怎么变了」（2026-11-23 用户反馈）。
		const title = keepTitle !== '' ? keepTitle : await this.chatTitle(chat);
		this.diag?.add('session-create', { sessionId, channelId: chat.channelId, reason: title });
		try { await ws.attachSession?.(sessionId); } catch (error) {
			this.log('warn', `[fish-soul] 会话挂到工作区失败：${String(error instanceof Error ? error.message : error)}`);
		}
		try {
			const titles = service(this.ctx, 'sessionTitle');
			titles?.rename?.(handle.agent.session ?? handle.agent, title);
		} catch { /* 标题不影响功能 */ }
		const row = insertChatSession(this.db, {
			channel: platformOf(chat.channelId), channelId: chat.channelId, sessionId, workspacePath: ws.path ?? workspacePath, title, nowMs: Date.now()
		});
		// #78：这条通道（B站 / 抖音 私聊）并进 QQ 会话了。它自己以前那个会话留着（聊天记录还在），
		// 只是标成 retired + 记下并到了哪儿，之后查会话不会再查到它
		if (mergeFrom !== '' && mergeFrom !== chat.channelId) {
			this.db.prepare("UPDATE chat_session SET status = 'retired', merged_into = ? WHERE channel_id = ? AND status = 'active'")
				.run(sessionId, mergeFrom);
		}
		this.bound.set(sessionId, row);
		this.log('info', `[fish-soul] 已为 ${title} 新建会话 ${sessionId}`);
		return handle.agent;
	},

	/** "全部迁到新工作区"：每个聊天在当前选中的工作区里重建一个空会话（记忆在 soul.db，不受影响）。 */
	async migrateAll() {
		const target = this.workspacePath();
		const rows = this.allSessions().filter((r) => resolve(r.workspace_path) !== resolve(target));
		let migrated = 0;
		const failed = [];
		for (const row of rows) {
			const [kind, id] = splitChannelId(row.channel_id);
			try {
				await this.createSession({ channelId: row.channel_id, chatType: isGroupChannelId(row.channel_id) ? 'group' : 'private', targetId: id, title: '' }, target);
				this.bound.delete(row.session_id);
				migrated++;
			} catch (error) {
				failed.push({ channelId: row.channel_id, error: String(error instanceof Error ? error.message : error) });
			}
		}
		return { migrated, failed, workspacePath: target };
	}
};
