// @ts-check
/**
 * 按 Agent 决定工具可见性的注册表（宿主 0.3.0 起 `register(tool, { when })` 被移除后的等价实现）。
 *
 * 宿主自己的升级指南（`dsh/docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.zh.md`）
 * 写明：`register(tool, { when })`、`definitions()`、`schemas()` 等旧 API 均已移除，
 * 条件可见性改由 `AgentToolRegistry` 引入到 `ctx.tools`、再对每个 Agent 调 `set(agent, names)` 表达。
 *
 * 语义照搬宿主的 `AgentToolRegistry`（`dsh-tools/src/agent-tools.ts`）：
 *   · **无 scope 的视图列出全部工具** —— 宿主的 `restrict({allow})` 只能点名「继承来的」工具，
 *     它的白名单来自全局层的注册名，所以这些名字必须能被列出来；
 *   · **带 scope（Agent）的视图只列出该 Agent 被放行的工具**；没配过的 Agent 一个都看不到。
 *
 * 为什么插件要自己维护这张表：插件的工具是在 setup 期注册的（全局作用域），
 * 而「这个会话能不能看到某个工具」是按会话 / Agent 决定的 —— 宿主把 `when` 拿掉之后，
 * 插件只能自己记住「哪个 Agent 能看到哪些工具」，再通过 `ctx.tools.include()` 交给宿主解析。
 */

/** 宿主 `ctx.tools.include()` 需要的读接口（`Pick<ToolRegistry, 'get' | 'getAll'>`）。 */
export class AgentVisibleTools {
	/**
	 * @param {{ fallbackNames?: ((agent: object) => string[] | undefined | null) | null }} [opts]
	 *   `visible` 未显式 `set` 过时的惰性回退解析器（不写入 `visible`，避免启动期负缓存 [] 或锁死动态配置）
	 */
	constructor({ fallbackNames = null } = {}) {
		/** @type {Map<string, any>} 工具名 → 工具定义 */
		this.defs = new Map();
		/** @type {WeakMap<object, Set<string>>} Agent → 该 Agent 可见的工具名 */
		this.visible = new WeakMap();
		/** @type {((agent: object) => string[] | undefined | null) | null} */
		this.fallbackNames = fallbackNames;
	}

	/**
	 * 注册一个「按会话条件可见」的工具定义（只进本表，不进宿主的全局层）。
	 * @param {{name: string}} def 工具定义
	 * @returns {() => void} 注销函数
	 */
	register(def) {
		const name = String(def?.name ?? '');
		if (name === '') throw new Error('工具定义必须有名字');
		if (this.defs.has(name)) throw new Error(`工具 "${name}" 重复注册`);
		this.defs.set(name, def);
		return () => { this.defs.delete(name); };
	}

	/**
	 * 决定某个 Agent 能看到哪些工具（同一个 Agent 重复设置 = 覆盖）。
	 * @param {object} agent 宿主给的 Agent 对象（它的作用域键）
	 * @param {string[]} names 放行的工具名
	 */
	set(agent, names) {
		if (agent === null || typeof agent !== 'object') throw new Error('设置可见工具需要宿主给的 Agent 对象');
		const unknown = names.filter((n) => !this.defs.has(n));
		if (unknown.length > 0) throw new Error(`不能放行没注册的工具：${unknown.join('、')}`);
		this.visible.set(agent, new Set(names));
	}

	/**
	 * 解析某 Agent 当前可见工具名集合：显式 `set()` 优先（含空集），未设时惰性走 `fallbackNames`。
	 * fallback 结果不回写 `this.visible`，确保配置开关实时生效且不在启动期负缓存空集。
	 * @param {object} agent 宿主给的 Agent 对象
	 * @returns {Set<string>}
	 */
	_resolve(agent) {
		if (agent === null || typeof agent !== 'object') return new Set();
		const explicit = this.visible.get(agent);
		if (explicit !== undefined) return explicit;
		if (typeof this.fallbackNames !== 'function') return new Set();
		const raw = this.fallbackNames(agent);
		if (!Array.isArray(raw) || raw.length === 0) return new Set();
		return new Set(raw.filter((n) => this.defs.has(n)));
	}

	/**
	 * 某个 Agent 当前可见的工具名（没设置过且无回退结果就是空 —— 跟宿主 AgentToolRegistry 一致）。
	 * @param {object} agent 宿主给的 Agent 对象
	 * @returns {string[]}
	 */
	namesFor(agent) {
		return [...this._resolve(agent)];
	}

	/**
	 * 按查看作用域解析一个工具名（宿主 `include()` 的读接口）。
	 * @param {string} name 工具名
	 * @param {object} [scope] 查看作用域（Agent）；省略 = 无 scope 的全局视图
	 * @returns {any} 工具定义，或 undefined
	 */
	get(name, scope) {
		if (scope !== undefined && !this._resolve(scope).has(name)) return undefined;
		return this.defs.get(name);
	}

	/**
	 * 按查看作用域列出工具（宿主 `include()` 的读接口）。
	 * @param {object} [scope] 查看作用域（Agent）；省略 = 无 scope 的全局视图（列出全部）
	 * @returns {any[]} 工具定义
	 */
	getAll(scope) {
		const all = [...this.defs.values()];
		if (scope === undefined) return all;
		const names = this._resolve(scope);
		return names.size === 0 ? [] : all.filter((def) => names.has(def.name));
	}
}

/**
 * 构造宿主重启恢复旧会话时按 `agent.id` 惰性解析条件工具名的回退函数（#525）。
 * 顺序：非桌面打字的活跃轮（含 #534 空槽 `''` / `null` fail-closed）→ 未过期 `sessions` → `status === 'active'` 的 `chat_session` 行。
 * 桌面打字轮（`dshTyped === true`）的 `channelId` 仍为 `null`，回退到会话绑定通道，避免重启后条件工具被清空。
 * @param {object} deps
 * @param {() => any} deps.getGateway
 * @param {Map<string, any>} deps.sessions
 * @param {any} deps.db
 * @param {(db: any, sessionId: string) => any} deps.findSessionById
 * @param {() => ((channelId?: string) => string[]) | undefined} deps.getVisibleToolNames
 * @returns {(agent: object) => string[]}
 */
export function createAgentToolFallback({ getGateway, sessions, db, findSessionById, getVisibleToolNames }) {
	return (agent) => {
		const sid = String(/** @type {any} */ (agent)?.id ?? '');
		if (sid === '') return [];
		const gw = getGateway();
		if (!gw) return [];
		const liveTurn = gw.turns?.get(sid);
		let channelId = '';
		if (liveTurn !== undefined && liveTurn.dshTyped !== true) {
			// #534 fail-closed：非桌面打字的活跃空槽（channelId 为 null / ''）必须返回空，绝不回退残留 sessions 或绑定 QQ 行。
			channelId = liveTurn.channelId ?? '';
		} else {
			const hit = sessions.get(sid);
			if (hit !== undefined && hit.expiredAtTurnEnd === undefined) {
				channelId = hit.channelId ?? '';
			} else {
				const row = findSessionById(db, sid);
				channelId = row?.status === 'active' ? (row.channel_id ?? '') : '';
			}
		}
		if (!channelId) return [];
		const resolveNames = getVisibleToolNames();
		return typeof resolveNames === 'function' ? (resolveNames(channelId) ?? []) : [];
	};
}
