// @ts-check
/**
 * 预设文档与「完整提示词」段的判定（宿主 0.2 → 0.3 兼容）。
 *
 * 两个契约在宿主 0.3 里变了：
 *  ① `agentPresets.readDocument(id)` 从「回 YAML 字符串」变成回
 *     `{ agentPreset, content, name?, description? }`
 *     （`dsh-agent-preset-registry/src/index.ts:261-273`，类型 `src/types.ts:53-63`）。
 *     老代码 `typeof doc === 'string'` 直接永远 false ⇒ PTC 预设认不出来。
 *  ② PTC 工具根改名 `dsh-tool-executor-ptc` → `dsh-tool-registry-ptc`
 *     （宿主升级指南 `docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.zh.md`）。
 *  ③ persona 段可以带 `complete: true`，那样装配出的系统提示词会被那一段整体顶掉
 *     （`dsh-system-prompt/src/index.ts:780-815`），我们的人格卡 / 规则段跟着一起没了。
 */

/** PTC 工具根的包名：旧宿主 dsh-tool-executor-ptc，新宿主 dsh-tool-registry-ptc。 */
export const PTC_ROOT_PACKAGE_RE = /dsh-tool-(?:registry|executor)-ptc/;

/** PTC 根给模型留的唯一工具（宿主 `dsh-tools/src/contracts.ts:15`）。 */
export const RUN_CODE_NAME = 'run_code';

/** 预设文档 → 文本。旧宿主回 YAML 串，新宿主回 `{ agentPreset, content, ... }`。 */
export function presetDocumentText(doc) {
	if (typeof doc === 'string') return doc;
	if (doc && typeof doc === 'object' && typeof doc.content === 'string') return doc.content;
	return '';
}

/**
 * 这份预设文档是不是 PTC（模型只能直接调 `run_code` 那种）。
 * 只认工具根的**包名 / 插件行 id**：不能卡裸 `ptc` —— standard 预设里有
 * `dsh-workflow-ptc`（工作流引擎，不是工具根），裸卡会把 standard 误判成 PTC。
 */
export function isPtcPresetDocument(doc) {
	const text = presetDocumentText(doc);
	return text.trim() !== '' && PTC_ROOT_PACKAGE_RE.test(text);
}

/**
 * 这份预设文档里有没有「人格段带 complete: true」。
 *
 * 只在 persona 插件那一行里找 —— 别的插件 config 也可能有 complete 这个键
 * （PTC 预设的提示词正文里就有这个英文单词），无差别扫全文会误报。
 *
 * 文档是宿主 `stringifyEntryYaml(plugins)` 的产物（`dsh-agent-preset-registry/src/index.ts:269`），
 * 形状是一个顶层列表：一行一个插件行（`- id: …`），插件行下面缩进着它的 config。
 * 这里按「顶层列表项」切块，不依赖缩进宽度，块样式与流式样式都认得。
 *
 * @returns {boolean} true = 挂上这个预设后，系统提示词会被那一段整体顶掉
 */
export function hasCompletePersona(doc) {
	const text = presetDocumentText(doc);
	if (!text.includes('dsh-persona')) return false;
	// 顶层列表项切块：`- ` 开头的行是新的一块，其余行归前一块
	const rows = text.split(/\n(?=\s*-\s)/);
	for (const row of rows) {
		if (!row.includes('dsh-persona')) continue;
		if (/complete:\s*true/.test(row)) return true;
	}
	return false;
}

/**
 * 运行时二次确认：这个作用域里模型能直接调的工具是不是**只有** `run_code`。
 *
 * 宿主 `dsh-tools/src/index.ts:378-381` 明写「a PTC root only its program entry」，
 * `dsh-tool-registry-ptc/src/index.ts:108-110` 的 `getAll()` 就是 `return [this.entry]`。
 * 这条比文档更硬：自定义预设（文档里没有任何已知包名）挂上 PTC 根时也抓得住。
 *
 * 读不到（没有 tools 服务 / getAll 抛错）一律当 false，交给文档与 id 两条判据。
 *
 * @param scope 作用域键。省略就读「无作用域」那个根 —— 那不是 agent 的根，判据会失准，
 *   所以调用方拿不到作用域键时应当直接跳过，不该拿这个函数的结果下结论。
 */
export function isPtcToolScope(tools, scope) {
	if (typeof tools?.getAll !== 'function') return false;
	try {
		const rows = tools.getAll(scope);
		if (!Array.isArray(rows) || rows.length === 0) return false;
		const names = rows.map((t) => (typeof t === 'string' ? t : t?.name));
		return names.every((n) => n === RUN_CODE_NAME);
	} catch { /* 读不到 = 证据缺失，不是「不是 PTC」，交给上层别的判据 */ }
	return false;
}
