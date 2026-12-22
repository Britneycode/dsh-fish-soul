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
	constructor() {
		/** @type {Map<string, any>} 工具名 → 工具定义 */
		this.defs = new Map();
		/** @type {WeakMap<object, Set<string>>} Agent → 该 Agent 可见的工具名 */
		this.visible = new WeakMap();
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
	 * 某个 Agent 当前可见的工具名（没设置过就是空 —— 跟宿主 AgentToolRegistry 一致：默认一个都看不见）。
	 * @param {object} agent 宿主给的 Agent 对象
	 * @returns {string[]}
	 */
	namesFor(agent) {
		const names = this.visible.get(agent);
		return names === undefined ? [] : [...names];
	}

	/**
	 * 按查看作用域解析一个工具名（宿主 `include()` 的读接口）。
	 * @param {string} name 工具名
	 * @param {object} [scope] 查看作用域（Agent）；省略 = 无 scope 的全局视图
	 * @returns {any} 工具定义，或 undefined
	 */
	get(name, scope) {
		if (scope !== undefined && !this.visible.get(scope)?.has(name)) return undefined;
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
		const names = this.visible.get(scope);
		return names === undefined ? [] : all.filter((def) => names.has(def.name));
	}
}
