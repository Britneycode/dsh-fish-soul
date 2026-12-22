/**
 * ext-platform-bridge.js —— 外部平台插件的进程内通用桥接注册表（无特定平台逻辑）。
 *
 * 设计要点：
 * - 通过 Symbol.for('dsh-fish-soul.platform-bridge.v1') 暴露单例，加载顺序无关：
 *   插件先于 dsh-fish-soul 启动时先挂入注册表，host attach 后自动补接。
 * - 默认没有任何内置外部平台；用户显式安装平台插件后才出现在目录页「已安装的平台插件」。
 */
export const EXT_PLATFORM_BRIDGE_SYMBOL = Symbol.for('dsh-fish-soul.platform-bridge.v1');
export const EXT_PLATFORM_PENDING_SYMBOL = Symbol.for('dsh-fish-soul.platform-bridge.pending.v1');

export const PLATFORM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SAFE_TARGET_RE = /^[^\x00-\x1f\x7f\s]{1,128}$/;

/** 构造外部平台统一 channel_id：`ext:<platform>:<private|group>:<targetId>`。 */
export function extChannelId(platform, chatType, targetId) {
	const p = String(platform ?? '').trim().toLowerCase();
	const t = chatType === 'group' ? 'group' : 'private';
	const id = String(targetId ?? '').trim();
	if (!PLATFORM_ID_RE.test(p)) throw new Error(`外部平台 id 无效：${p}`);
	if (!SAFE_TARGET_RE.test(id)) throw new Error(`外部平台目标 id 无效：${id}`);
	return `ext:${p}:${t}:${id}`;
}

/** 解析 `ext:<platform>:<private|group>:<targetId>`；不合法返回 null。 */
export function parseExtChannelId(channelId) {
	const raw = String(channelId ?? '');
	if (!raw.startsWith('ext:')) return null;
	const first = raw.indexOf(':', 4);
	if (first < 0) return null;
	const platform = raw.slice(4, first);
	if (!PLATFORM_ID_RE.test(platform)) return null;
	const second = raw.indexOf(':', first + 1);
	if (second < 0) return null;
	const chatType = raw.slice(first + 1, second);
	if (chatType !== 'private' && chatType !== 'group') return null;
	const targetId = raw.slice(second + 1);
	if (!SAFE_TARGET_RE.test(targetId)) return null;
	return { platform, chatType, targetId };
}

function buildBridgeApiFor(bridge, platformId) {
	return {
		platformId,
		onMessage: (msg) => {
			if (!bridge.bridgeHost || typeof bridge.bridgeHost.onInbound !== 'function') return Promise.resolve(false);
			return Promise.resolve(bridge.bridgeHost.onInbound(platformId, msg));
		},
		log: (level, message) => bridge.bridgeHost?.log?.(level, message),
		dataDir: () => bridge.bridgeHost?.dataDir?.() ?? '',
		transcribeVoice: (input) => bridge.bridgeHost?.transcribeVoice?.(input) ?? Promise.resolve(null),
		synthesizeVoice: (text) => bridge.bridgeHost?.synthesizeVoice?.(text) ?? Promise.resolve(null),
		getVoiceConfig: () => bridge.bridgeHost?.getVoiceConfig?.() ?? null
	};
}

export class ExtPlatformBridge {
	constructor() {
		/** @type {Map<string, any>} */
		this.channels = new Map();
		/** @type {any|null} */
		this.bridgeHost = null;
	}

	/** 由 dsh-fish-soul 启动时挂载宿主回调；返回卸载函数。 */
	attachHost(host, ctx = null) {
		this.bridgeHost = host ?? null;
		for (const [id, adapter] of this.channels) {
			try { adapter.attachBridge?.(buildBridgeApiFor(this, id)); } catch (error) {
				this.bridgeHost?.log?.('warn', `[fish-soul] 外部平台 ${id} 绑定宿主失败：${String(error instanceof Error ? error.message : error)}`);
			}
		}
		if (typeof ctx?.provide === 'function') {
			try { ctx.provide('fishSoulPlatforms', this); } catch { /* 宿主不支持 provide 或已注册时忽略，仍走 Symbol.for */ }
		}
		return () => {
			if (this.bridgeHost !== host) return;
			this.bridgeHost = null;
			for (const [, adapter] of this.channels) {
				try { adapter.detachBridge?.(); } catch { /* 忽略插件卸载时异常 */ }
			}
		};
	}

	/** 由外部平台插件调用注册自己；返回卸载函数。 */
	registerChannel(adapter) {
		const id = String(adapter?.id ?? '').trim().toLowerCase();
		if (!PLATFORM_ID_RE.test(id)) throw new TypeError(`外部平台 id 无效：${id}`);
		if (!adapter || typeof adapter.name !== 'string' || adapter.name.trim() === '') throw new TypeError(`外部平台 ${id} 缺少 name`);
		if (typeof adapter.send !== 'function') throw new TypeError(`外部平台 ${id} 缺少 send()`);
		if (typeof adapter.status !== 'function') throw new TypeError(`外部平台 ${id} 缺少 status()`);
		const prev = this.channels.get(id);
		if (prev && prev !== adapter) {
			try { prev.detachBridge?.(); } catch { /* 替换旧实例时忽略 */ }
		}
		this.channels.set(id, adapter);
		if (this.bridgeHost !== null) {
			try { adapter.attachBridge?.(buildBridgeApiFor(this, id)); } catch (error) {
				this.bridgeHost?.log?.('warn', `[fish-soul] 外部平台 ${id} 绑定宿主失败：${String(error instanceof Error ? error.message : error)}`);
			}
		}
		return () => {
			if (this.channels.get(id) !== adapter) return;
			this.channels.delete(id);
			try { adapter.detachBridge?.(); } catch { /* 忽略插件卸载异常 */ }
		};
	}

	get(platformId) {
		return this.channels.get(String(platformId ?? '').trim().toLowerCase()) ?? null;
	}

	list() {
		return [...this.channels.values()];
	}

	/** 给设置页展示的安全状态视图。 */
	stateList() {
		const out = [];
		for (const adapter of this.channels.values()) {
			const st = safeCall(() => adapter.status(), { connected: false });
			out.push({
				id: adapter.id,
				name: adapter.name,
				status: st,
				capabilities: Array.isArray(adapter.capabilities) ? adapter.capabilities : [],
				configView: safeCall(() => adapter.getConfigView?.(), {}),
				configFields: Array.isArray(adapter.configFields) ? adapter.configFields : [],
				recentPeers: safeCall(() => adapter.getRecentPeers?.(), []),
				quickActions: Array.isArray(adapter.quickActions) ? adapter.quickActions : []
			});
		}
		return out;
	}

	/** 当前已连接且显式开启主动开口的外部平台主人通道列表。 */
	proactiveTargets() {
		const out = [];
		for (const adapter of this.channels.values()) {
			const st = safeCall(() => adapter.status(), null);
			if (st?.connected !== true) continue;
			const ch = String(safeCall(() => adapter.masterChannelId?.(), '') ?? '').trim();
			if (ch !== '' && safeCall(() => adapter.proactiveAllowed?.(ch), false) === true) out.push(ch);
		}
		return out;
	}

	isMasterChannel(channelId) {
		const parsed = parseExtChannelId(channelId);
		if (!parsed || parsed.chatType !== 'private') return false;
		const adapter = this.get(parsed.platform);
		if (!adapter || typeof adapter.isMasterChannel !== 'function') return false;
		return adapter.isMasterChannel(channelId) === true;
	}

	async saveConfig(platformId, patch) {
		const adapter = this.get(platformId);
		if (!adapter) return { ok: false, error: '平台插件未安装或未加载' };
		if (typeof adapter.saveConfig !== 'function') return { ok: false, error: '该插件不支持在线保存配置' };
		return await adapter.saveConfig(patch);
	}

	async runAction(platformId, action, payload = {}) {
		const adapter = this.get(platformId);
		if (!adapter) return { ok: false, error: '平台插件未安装或未加载' };
		if (typeof adapter.runAction !== 'function') return { ok: false, error: '该插件不支持此操作' };
		return await adapter.runAction(String(action ?? ''), payload);
	}
}

function safeCall(fn, fallback) {
	try {
		const value = fn();
		return value === undefined ? fallback : value;
	} catch {
		return fallback;
	}
}

/** 取得或创建进程内唯一的外置平台桥接实例，并接管早于主插件注册的适配器队列。 */
export function getGlobalExtPlatformBridge() {
	if (!(globalThis[EXT_PLATFORM_BRIDGE_SYMBOL] instanceof ExtPlatformBridge)) {
		const bridge = new ExtPlatformBridge();
		globalThis[EXT_PLATFORM_BRIDGE_SYMBOL] = bridge;
		const pending = globalThis[EXT_PLATFORM_PENDING_SYMBOL];
		if (Array.isArray(pending) && pending.length > 0) {
			const queued = pending.splice(0, pending.length);
			for (const entry of queued) {
				try {
					const dispose = bridge.registerChannel(entry.adapter);
					if (typeof entry.onRegistered === 'function') entry.onRegistered(dispose);
				} catch { /* 跳过格式不合法的早注册项 */ }
			}
		}
	}
	return globalThis[EXT_PLATFORM_BRIDGE_SYMBOL];
}
