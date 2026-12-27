// @ts-check
/**
 * DSH 0.4.0-rc.1 宿主会话核心兼容补丁（混入 ChatGateway.prototype）。
 *
 * 实证依据（D:/App/deepseek harness/resources/app.asar, version 0.4.0-rc.1）：
 *  - `dsh-web-app/presets/chat.patch.yml` 新增了：
 *      - id: tool-registry-native
 *        name: '@deepseek-ai/dsh-tool-registry-native'
 *        config: { allow: [web_search, web_fetch] }
 *  - `dsh-tool-registry-native/src/index.ts:36-41` 对 get/getAll 同时按 allow 过滤，
 *    连插件注册进 ctx.tools 的 remember/recall/forget/chat_search 也会被隐藏并报 UNKNOWN_TOOL；
 *    且 `tools.restrict({ allow })` 只校验 registrations/inclusions，不报任何错误。
 *  - 旧版 0.3 的 chat 预设没有该行，仍照旧兼容。
 */
import { MEMORY_TOOLS } from '../gateway-session.js';
import { presetDocumentText } from '../preset-doc.js';
import { service } from '../gateway-util.js';

/** 读出预设文档中未禁用的 dsh-tool-registry-native allow 白名单（无限制时跳过）。 */
export function restrictedNativeAllowLists(doc) {
	const text = presetDocumentText(doc);
	const lines = text.split(/\r?\n/);
	const scalarLines = new Set();
	let scalarIndent = null;
	for (let i = 0; i < lines.length; i++) {
		const indent = lines[i].match(/^(\s*)/)[1].length;
		if (scalarIndent !== null) {
			if (lines[i].trim() === '' || indent > scalarIndent) {
				scalarLines.add(i);
				continue;
			}
			scalarIndent = null;
		}
		if (/^\s*[^#].*:\s*[|>](?:[1-9][+-]?|[+-]?[1-9]|[+-])?\s*(?:#.*)?$/.test(lines[i])) scalarIndent = indent;
	}
	/** @type {string[][]} */
	const lists = [];
	for (let i = 0; i < lines.length; i++) {
		if (scalarLines.has(i)) continue;
		const name = lines[i].match(/^(\s*)name:\s*['"]?@deepseek-ai\/dsh-tool-registry-native['"]?\s*(?:#.*)?$/);
		if (name === null) continue;
		const nameIndent = name[1].length;
		let start = i - 1;
		while (start >= 0) {
			const item = lines[start].match(/^(\s*)-\s/);
			if (item !== null && item[1].length < nameIndent) break;
			start--;
		}
		if (start < 0) continue;
		const itemIndent = lines[start].match(/^(\s*)/)[1].length;
		if (nameIndent !== itemIndent + 2) continue;
		let end = start + 1;
		while (end < lines.length && (lines[end].trim() === '' || lines[end].match(/^(\s*)/)[1].length > itemIndent)) end++;
		const block = lines.slice(start, end);
		const disabled = (entryStart, entryIndent, entryEnd) => {
			const propertyIndent = entryIndent + 2;
			if (/^\s*-\s*\{.*\bdisabled:\s*true\b.*\}\s*(?:#.*)?$/.test(lines[entryStart])) return true;
			return lines.slice(entryStart, entryEnd).some((line) => new RegExp('^(?:-\\s+disabled| {' + propertyIndent + '}disabled):\\s*true\\b').test(line));
		};
		if (disabled(start, itemIndent, end)) continue;
		let parentDisabled = false;
		for (let j = 0; j < start; j++) {
			const parent = lines[j].match(/^(\s*)-\s/);
			if (parent === null || parent[1].length >= itemIndent) continue;
			let parentEnd = j + 1;
			while (parentEnd < lines.length && (lines[parentEnd].trim() === '' || lines[parentEnd].match(/^(\s*)/)[1].length > parent[1].length)) parentEnd++;
			if (parentEnd > start && disabled(j, parent[1].length, parentEnd)) parentDisabled = true;
		}
		if (parentDisabled) continue;
		const configIndex = block.findIndex((line) => new RegExp('^ {' + (itemIndent + 2) + '}config:\\s*').test(line));
		if (configIndex < 0) continue;
		const configLine = block[configIndex];
		const flowAllow = configLine.match(/\bconfig:\s*\{[^}]*\ballow:\s*(\[[^\]]*\])/);
		if (flowAllow !== null) {
			lists.push(flowAllow[1].slice(1, -1).split(',').map((value) => value.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean));
			continue;
		}
		const configIndent = configLine.match(/^(\s*)/)[1].length;
		const ai = block.findIndex((line, index) => index > configIndex && line.match(/^(\s*)allow:\s*/) !== null && line.match(/^(\s*)/)[1].length > configIndent);
		if (ai < 0) continue;
		const aIndent = block[ai].match(/^(\s*)/)[1].length;
		const rest = block[ai].replace(/^.*?\ballow:\s*/, '').replace(/\s+#.*$/, '').trim();
		if (/^(undefined|null|~)$/.test(rest)) continue;
		let raw = null;
		if (rest.startsWith('[')) {
			const joined = rest.includes(']') ? rest : [rest, ...block.slice(ai + 1)].join(' ');
			const close = joined.indexOf(']');
			raw = (close >= 0 ? joined.slice(1, close) : joined.slice(1)).split(',');
		} else if (rest === '') {
			raw = [];
			for (let j = ai + 1; j < block.length; j++) {
				const l = block[j];
				if (l.trim() === '' || /^\s*#/.test(l)) continue;
				if (l.match(/^(\s*)/)[1].length < aIndent) break;
				if (/^\s*-\s+/.test(l)) raw.push(l.replace(/^\s*-\s+/, ''));
			}
		}
		if (raw === null) continue;
		lists.push(raw.map((x) => x.replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '')).filter(Boolean));
	}
	return lists;
}

/** 预设里的 dsh-tool-registry-native 白名单是否挡掉了任一核心记忆工具。 */
export function isRestrictedNativePresetDocument(doc, requiredTools = MEMORY_TOOLS) {
	const lists = restrictedNativeAllowLists(doc);
	if (lists.length === 0) return false;
	return lists.some((items) => {
		const allow = new Set(items);
		return requiredTools.some((t) => !allow.has(t));
	});
}

/** 运行时二次核查：全局有且已对该 agent 放行的记忆工具，在挂载预设根后是否被滤掉。 */
export function isRestrictedNativeToolScope(tools, scope, { agentTools = null, requiredTools = MEMORY_TOOLS } = {}) {
	if (typeof tools?.getAll !== 'function') return false;
	try {
		const unscoped = tools.getAll();
		const scoped = tools.getAll(scope);
		if (!Array.isArray(unscoped) || !Array.isArray(scoped)) return false;
		const nameOf = (t) => (typeof t === 'string' ? t : t?.name);
		const unscopedNames = new Set(unscoped.map(nameOf).filter(Boolean));
		const scopedNames = new Set(scoped.map(nameOf).filter(Boolean));
		if (scopedNames.size === 1 && scopedNames.has('run_code')) return false;
		const enabled = typeof agentTools?.namesFor === 'function' ? new Set(agentTools.namesFor(scope)) : null;
		const required = requiredTools.filter((n) => unscopedNames.has(n) && (enabled === null || !agentTools?.get?.(n) || enabled.has(n)));
		if (required.length === 0) return false;
		return required.some((n) => !scopedNames.has(n));
	} catch {
		return false;
	}
}

/** 读预设文档并判断是否为会挡掉记忆工具的原生白名单预设（读不到返回 false）。 */
async function isRestrictedNativePreset(presets, id) {
	if (typeof presets?.readDocument !== 'function') return false;
	try {
		return isRestrictedNativePresetDocument(await presets.readDocument(id));
	} catch {
		return false;
	}
}

/** DSH 0.4.0-rc.1 内置 chat 预设的原生白名单。只对这个默认值自动回退。 */
async function hasBundledChatToolAllowList(presets, id) {
	if (typeof presets?.readDocument !== 'function') return false;
	try {
		const lists = restrictedNativeAllowLists(await presets.readDocument(id));
		return lists.length === 1 && lists[0].length === 2 && lists[0].includes('web_search') && lists[0].includes('web_fetch');
	} catch {
		return false;
	}
}

/**
 * 覆写 ChatGateway.prototype 上的预设选择与运行时检查，避免 0.4.0-rc.1 的
 * chat 预设（dsh-tool-registry-native allow: [web_search, web_fetch]）静音聊天工具。
 * @param {any} proto ChatGateway.prototype
 */
export function installHost040Compat(proto) {
	const origNotePtcScope = proto.notePtcScope;

	proto.isRestrictedNativePreset = function (presets, id) {
		return isRestrictedNativePreset(presets, id);
	};

	proto.chatPresetId = async function () {
		const presets = service(this.ctx, 'agentPresets');
		if (!presets || typeof presets.resolve !== 'function') return undefined;
		let cur = null;
		try { cur = await presets.resolve(); } catch { return undefined; }
		const id = typeof cur?.id === 'string' ? cur.id : '';
		if (id === '' || cur?.broken) return undefined;
		const ptc = await this.isPtcPreset(presets, id);
		const restricted = id === 'chat' && !ptc && await hasBundledChatToolAllowList(presets, id);
		if (!ptc && !restricted) return id;
		const alt = await this.nonPtcPreset(presets, id);
		if (alt === undefined) {
			this.log('warn', ptc
				? '[fish-soul] 宿主默认预设在 PTC 模式，又找不到别的预设：QQ 会话可能调不动工具（去 DSH 里换一个预设）'
				: '[fish-soul] 宿主默认预设限制了原生工具白名单（dsh-tool-registry-native），又找不到未限制的预设：QQ 会话可能调不动记忆工具（去 DSH 里换成 standard）');
			return id;
		}
		this.log('info', ptc
			? `[fish-soul] 宿主默认预设在 PTC 模式，QQ 会话改用 ${alt}（PTC 下只能直接调 run_code，护栏不放行）`
			: `[fish-soul] 宿主默认预设限制了原生工具白名单（dsh-tool-registry-native），QQ 会话改用 ${alt}（避免记忆工具被过滤）`);
		return alt;
	};

	proto.nonPtcPreset = async function (presets, current) {
		if (typeof presets.list !== 'function') return undefined;
		let rows = [];
		try { rows = await presets.list(); } catch { return undefined; }
		const cands = (Array.isArray(rows) ? rows : [])
			.filter((r) => r && typeof r.id === 'string' && r.id !== current && !r.broken);
		const std = cands.find((r) => r.id === 'standard');
		if (std !== undefined && !await this.isPtcPreset(presets, std.id) && !await isRestrictedNativePreset(presets, std.id)) {
			return std.id;
		}
		for (const r of cands) {
			if (await this.isPtcPreset(presets, r.id)) continue;
			if (await isRestrictedNativePreset(presets, r.id)) continue;
			return r.id;
		}
		return undefined;
	};

	proto.notePtcScope = function (agentCtx) {
		origNotePtcScope.call(this, agentCtx);
		const scope = this.agentScope(agentCtx);
		if (scope === undefined) return;
		if (!isRestrictedNativeToolScope(agentCtx?.tools, scope, { agentTools: this.agentTools })) return;
		this.log('error', '[fish-soul] 这个会话挂到了限制工具白名单的原生工具根（dsh-tool-registry-native allow）：记忆工具被过滤，会话将无法读写记忆（去 DSH 把默认预设换成 standard）');
	};
}
