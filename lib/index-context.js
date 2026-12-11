/**
 * index.js 拆出的纯函数与常量（2026-12-03）。
 * 配置读写 / schema / 解析 / 常量表 —— 不依赖宿主 ctx，可以独立测试。
 * index.js 只留宿主入口（apply / inject / Config / testHooks）与装配（startup）。
 */
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { configPath } from './db.js';
import { redactText } from './diag-log.js';

/**
 * 宿主终端日志桥：所有 this.log() 都从这里走一遍脱敏。
 * 以前只有 DiagLog 里的 detail 脱敏，直接 this.log() 的密钥会原样进终端。
 */
export function hostLogger(ctx) {
	const logger = ctx?.logger ?? {};
	return (level, msg) => logger[level]?.(redactText(msg));
}

export function deepMerge(base, over) {
	const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
	if (!isObj(base)) return isObj(over) ? { ...over } : (over === undefined ? base : over);
	const out = { ...base };
	if (!isObj(over)) return out;
	for (const [k, v] of Object.entries(over)) {
		if (v === undefined) continue;
		out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : v;
	}
	return out;
}

/**
 * 读 fish-soul-config.json。去掉 BOM（Windows 记事本 / PowerShell 存的 UTF-8 常带），
 * 读不懂时返回 { ok: false }——以前当成 {} 处理，设置页一保存就只剩这次改的那几项，别的（accessToken、key…）全丢（#26）。
 */
export function readConfigFile(path = configPath()) {
	if (!existsSync(path)) return { ok: true, value: {} };
	let text;
	try { text = readFileSync(path, 'utf8'); } catch (error) { return { ok: false, error: String(error instanceof Error ? error.message : error) }; }
	text = text.replace(/^\uFEFF/, '');
	if (text.trim() === '') return { ok: true, value: {} };
	try {
		const value = JSON.parse(text);
		if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: '最外层不是 { }' };
		return { ok: true, value };
	} catch (error) {
		return { ok: false, error: String(error instanceof Error ? error.message : error) };
	}
}

export function loadConfigFile() {
	const r = readConfigFile();
	return r.ok ? r.value : {};
}

/** 合并写回。文件读不懂就拒绝写（抛错，设置页会提示），免得把整份设置覆盖成只剩这次的改动；写入先写临时文件再改名。 */
export function saveConfigFile(patch, path = configPath()) {
	const cur = readConfigFile(path);
	if (!cur.ok) throw new Error(`fish-soul-config.json 格式不对，没保存（${cur.error}）。先把文件改对（或删掉重新设置），再保存`);
	const next = deepMerge(cur.value, patch);
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
	renameSync(tmp, path);
}

/** 把扁平参数描述转成标准 JSON Schema（宿主 defineTool 校验 additionalProperties）。 */
export function objectSchema(props) {
	const properties = {};
	const required = [];
	for (const [k, v] of Object.entries(props)) {
		const { required: req, ...rest } = v;
		properties[k] = rest;
		if (req === true) required.push(k);
	}
	return { type: 'object', properties, required, additionalProperties: false };
}

/** 把"YYYY-MM-DDTHH:mm"这类无时区 ISO 视为角色时区（UTC+8），而不是宿主机本地时区。 */
export function parseRoleIso(iso) {
	const s = String(iso).trim();
	const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s);
	const parsed = Date.parse(hasZone ? s : `${s.length === 10 ? `${s}T09:00:00` : s}+08:00`);
	return Number.isFinite(parsed) ? parsed : null;
}

export const UNKNOWN_OWNER = 'user:unknown';

/**
 * 抖音自带表情里**确认存在**的兜底名字。
 *
 * 🔴 以前这里写的是 `[比心] [捂脸]` —— 而 `[捂脸]` **不在抖音表情面板里**（2026-11-09 实测）。
 *    后果不是报错：`sendEmoji` 找不到就退回 `sendText`，把 `[捂脸]` 当**纯文字**发出去，
 *    对方看到一串方括号。模型被提示词引到一个不存在的名字上，锅在提示词这边。
 *
 * 下面这几个都来自 2026-11-09 真机抓的面板（`emojiNames` 为空时的兜底）：
 *   续火花 比心 在干嘛 笑死 麻了 躺平 摇骰子 猜拳 开心 嗨 吹泡泡 黑人问号
 *   早上好 晚上好 早点睡 爱心 便便 戳一戳 绝了 已阅 生日祝福
 * 挑的是**语义通用、不挑场合**的几个；`[摇骰子]` 那种只在特定场景才合适，不放进来。
 * ⚠️ 这份清单要跟面板对得上 —— `test/douyin-emoji-fallback.mjs` 会核对。
 */
export const DOUYIN_EMOJI_FALLBACK = ['比心', '笑死', '绝了', '爱心'];

/** 启动步骤（顺序即 apply 里的顺序），日志和 503 里的"第 N 步"按这个数。 */
export const STARTUP_STEPS = [
	'底座（soul.db / 虚拟钟）', '检索', 'QQ 渠道', '人格', 'B站', '给主人的提醒', '抖音', '自走层', '上网查',
	'会话上下文', '语音 / 表情包 / 群里的说法', '聊完自动记', '心情 / 日记', '备份 / 聊天记录导入', '挂路由',
	'会话事件 / 工具护栏', '工具'
];
