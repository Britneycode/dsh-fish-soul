/**
 * diag-log.js —— 排查用的结构化日志（系统页「运行日志」）。
 *
 * 和动态页（gateway.decisions）的区别：
 *   - decisions 记的是**对话层面**的事（谁说了什么、想起了几条），给人翻的；
 *   - 这里记的是**装置层面**的事（启动卡在哪、人格段挂不上、会话恢复失败降级新建、
 *     上下文长度趋势），是"她为什么突然不对劲"时第一个要看的地方。
 *
 * 两个视图共用一份数据：
 *   - 中文时间线：给用户看，也方便贴到 issue 里；
 *   - 原始 JSON：给维护者 grep。
 *
 * 设计约束：
 *   - 只在内存里留最近 N 条（默认 200），**不落盘** —— 这是排查快照不是审计日志，
 *     落盘会变成第二个事实来源，也会把日志越攒越大。
 *   - 同样的 key 在短时间窗内重复发生时只累加 count，不刷屏（启动失败那种每秒一次的
 *     情况不会把缓冲冲干净）。
 */
import { getKv, setKv } from './db.js';

/** 内存里最多留多少条。 */
const LIMIT = 200;
/**
 * 同一个 key 在这个窗口内重复出现就合并计数（毫秒）。
 *
 * ⚠️ 这个窗口必须**大于轮询间隔的上界**，否则去重结构上不可能生效：
 *    抖音轮询间隔是 [30s, 60s] 随机，窗口正好 60s 时，间隔落在上界的那几轮
 *    每次都超出窗口 ⇒ 每轮新增一条 ⇒ 同一个问题刷出几十条日志（真机 2026-11-19）。
 *    取 5 分钟：足够把「一个持续的问题」并成一条带计数的记录。
 */
const DEDUPE_MS = 5 * 60_000;

/**
 * 每条日志的中文说法。key 是稳定的机器标识，人话在这里查。
 * 加新 key 时**必须**在这里补一条，否则界面会显示成 key 本身（这是故意的：
 * 宁可露出机器名，也别悄悄显示成空白让人以为没发生）。
 *
 * key 带会话后缀（`基础:会话名`）时回落到基础那条说法（见 labelOf）。
 */
const LABELS = {
	'startup-step': '启动到某一步',
	'startup-failed': '启动失败',
	'mount-failed': '人格卡 / 瞬态块挂不上',
	'mount-no-ctx': '拿不到 agent.ctx',
	'session-create': '新建了会话',
	'session-resume': '恢复了会话',
	'resume-failed': '恢复会话失败，改为新建',
	'session-retired': '会话退役',
	'context-size': '这一轮上下文长度',
	'image-skip': '图片没送进模型',
	'sticker-skip': '表情没收藏成功',
	'sticker-tag-failed': '表情补标签未全部成功',
	'turn-no-recall': '这一轮没组装记忆',
	'config-invalid': '配置文件读不懂',
	// 抖音私信的两类提示：设置页那块已经删了（主人嫌吵），落到这里来查。
	'douyin-inbox-gap': '抖音私信可能有遗漏',
	'douyin-inbox-unknown': '抖音私信待核实',
	'douyin-poll-budget': '抖音这一轮时间预算用完',
	// 这一轮为什么没成：私信变「待核实」时先看这两条。
	'turn-end-failed': '这一轮没正常结束',
	'inbox-settle': '私信结算落待核实',
	'session-event-drop': '会话事件对不上号',
	'dispatch-failed': '转入会话失败',
	'session-overflow': '上下文超限',
	'session-model-switch-blocked': '换模型被压缩闸门挡住',
	'session-overflow-recycle': '上下文满了，已换新会话',
	'session-switch-recycle': '换模型被挡，已换新会话',
	'session-switch-preflight': '换模型前预检超窗，直接换新会话',
	'session-recycle-breaker': '连续换新会话仍超限，已熔断',
	'session-manual-reset': '手动换了新会话',
	'image-describe-failed': '看图描述失败，退回原图',
	'llm-failed': '模型调用失败',
	'llm-empty': '模型回了空内容'
};

/**
 * 人话：key 精确命中就用它；带会话后缀的（`基础:会话名`）回落到基础那条说法。
 * 都没有就显示机器名 —— 宁可露出机器名，也别让人以为没发生。
 */
function labelOf(key) {
	if (LABELS[key]) return LABELS[key];
	const i = key.indexOf(':');
	if (i > 0) {
		const base = key.slice(0, i);
		if (LABELS[base]) return LABELS[base];
	}
	return key;
}

/** 这些事件本身就是「一条一条」的记录，不参与窗口合并。 */
const NO_DEDUPE = new Set(['session-create']);

/** key 的第一段是稳定的事件名（`事件:实体` 里的 `事件`）。 */
function baseEvent(key) {
	const i = key.indexOf(':');
	return i > 0 ? key.slice(0, i) : key;
}

/**
 * 去重实体：同一个事件作用在同一个会话 / 群 / 模型上，才算同一条。
 * 以前只按 key 去重：两个会话的 `session-overflow` 会并成一条，
 * 「是谁出问题」被抹掉；模型类事件则会把不同功能的失败并成一条。
 */
function entityOf(key, detail) {
	const direct = detail?.channelId ?? detail?.sessionId ?? detail?.host;
	if (direct !== undefined && direct !== '') return String(direct);
	if (detail?.feature !== undefined || detail?.model !== undefined) {
		return `${detail?.feature ?? ''}|${detail?.provider ?? ''}|${detail?.model ?? ''}`;
	}
	const i = key.indexOf(':');
	return i > 0 ? key.slice(i + 1) : '';
}

function dedupeKey(key, detail) {
	return `${baseEvent(key)}|${entityOf(key, detail)}`;
}

/**
 * 密钥 / token 脱敏：detail 会原样回给面板，也会打到宿主终端。
 * 厂商报错里偶尔带 key 或带签名的 URL，在这里统一抹掉，调用方不用各自处理。
 */
const REDACTIONS = [
	// `sk-` 开头的真实密钥（OpenAI / DeepSeek / Anthropic 等）按长度判断：`sk-` 后跟
	// ≥20 位 [A-Za-z0-9_-] 就隐去。
	// 取舍：16–19 位的 sk- 串不再隐去 —— 主流厂商的真实 key 都远长于 20 位；
	// 这样才不误伤 sk-learn-assistant-v2、sk-gpt-4o-20241022 这类模型名。
	[/\bsk-[A-Za-z0-9_-]{20,}/gi, '[已隐去]'],
	// 裸 JWT：eyJ 开头、三段 base64url 用两个点分隔，厂商报错 / 带签名的 URL 里常整段带出来。
	[/(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]+(?![\w-])/g, '[已隐去]'],
	// Authorization 头：Basic / Bearer 后面的一律当凭据（占位符也照隐）。
	[/(\bAuthorization:\s*(?:Basic|Bearer)\s+)[^\s,;"']+/gi, '$1[已隐去]'],
	// 裸 Bearer 令牌必须像令牌（含数字），不能把「Bearer authentication failed」
	// 这种普通错误文案整句隐掉。
	[/\bBearer\s+(?=[A-Za-z0-9._~+\/-]*\d)[A-Za-z0-9._~+\/-]{8,}=*/gi, 'Bearer [已隐去]'],
	[/([?&](?:key|api_key|api-key|token|access_token|secret)=)[^&\s]*/gi, '$1[已隐去]']
];
export function redactText(value) {
	let s = String(value ?? '');
	for (const [re, to] of REDACTIONS) s = s.replace(re, to);
	return s;
}
/** 递归处理 detail 里的所有字符串（数组 / 嵌套对象也要过一遍）。 */
function sanitizeDetail(value, seen = new Set()) {
	if (typeof value === 'string') return redactText(value);
	// 数组也要进 seen：自引用数组（arr.push(arr)）以前会无限递归爆栈。
	if (Array.isArray(value)) {
		if (seen.has(value)) return '[循环引用]';
		seen.add(value);
		const out = value.map((v) => sanitizeDetail(v, seen));
		seen.delete(value);
		return out;
	}
	if (value !== null && typeof value === 'object') {
		if (seen.has(value)) return '[循环引用]';
		seen.add(value);
		const out = {};
		for (const [k, v] of Object.entries(value)) out[k] = sanitizeDetail(v, seen);
		seen.delete(value);
		return out;
	}
	return value;
}

export class DiagLog {
	/**
	 * @param {{ db: object, log?: Function, now?: () => number }} deps
	 */
	constructor({ db, log, now = () => Date.now() }) {
		this.db = db;
		this.log = log ?? (() => {});
		this.now = now;
		/** @type {Array<{at:number,key:string,level:string,detail:object,count:number}>} */
		this.entries = [];
		this.lastKeyAt = new Map();
	}

	/**
	 * 记一条。
	 * @param {string} key LABELS 里的机器标识
	 * @param {object} [detail] 结构化细节（别塞大对象：这里只留 200 条）
	 * @param {'info'|'warn'|'error'} [level]
	 */
	add(key, detail = {}, level = 'info') {
		const at = this.now();
		const k = String(key);
		detail = sanitizeDetail(detail);
		// 预期内的降级（退回原图 / 恢复会话失败改新建）不是故障：调用方标 expected，
		// 界面按 info 显示，不占警告 / 错误计数。
		if (detail?.expected === true) level = 'info';
		const sig = dedupeKey(k, detail);
		const lastAt = this.lastKeyAt.get(sig) ?? 0;
		// 同一个「事件 + 实体」在窗口内重复：合并成一条，保留首次时间、刷新最近时间。
		// 不能只看队尾。两个会话交替打日志时，队尾一直是另一个事件，窗口会被拆开。
		// session-create 是例外：新建会话本身就要一条一条看，不能并。
		if (!NO_DEDUPE.has(baseEvent(k)) && at - lastAt < DEDUPE_MS) {
			for (let i = this.entries.length - 1; i >= 0; i--) {
				const e = this.entries[i];
				if (e.sig !== sig) continue;
				e.at = at;
				this.lastKeyAt.set(sig, at);
				// 同 detail：只是同一状态又被看到一次 —— 刷新时间戳就够了。
				// 累加会把「每轮轮询都会命中的已知误报」放大成「重复 N 次」，看着像真漏了 N 条。
				if (JSON.stringify(e.detail) === JSON.stringify(detail)) return;
				e.count += 1;
				e.detail = detail;
				return;
			}
		}
		this.lastKeyAt.set(sig, at);
		this.entries.push({ at, firstAt: at, key: k, sig, level, detail, count: 1 });
		if (this.entries.length > LIMIT) {
			const dropped = this.entries.splice(0, this.entries.length - LIMIT);
			// lastKeyAt 只服务窗口内去重：条目淘汰后对应 key 也必须跟着删，否则 Map 只增不减。
			for (const e of dropped) this.lastKeyAt.delete(e.sig);
		}
		// 同时打一行到宿主日志：设置页没开着的时候也能在终端看到
		if (level !== 'info') this.log(level, `[fish-soul] ${labelOf(k)}：${JSON.stringify(detail).slice(0, 200)}`);
	}

	/** 这一轮上下文长度（字符数粗估）。只在明显变化时记，避免每轮刷一条。 */
	noteContextSize(sessionId, chars, budget) {
		const key = `ctx:${String(sessionId)}`;
		const prev = getKv(this.db, key, null);
		const n = Number(chars) || 0;
		// 变化不到 20% 且没跨过 80% 预算线就不记
		const crossed = budget > 0 && n >= budget * 0.8 && !(prev !== null && Number(prev) >= budget * 0.8);
		if (prev !== null && !crossed && Math.abs(n - Number(prev)) < Math.max(200, Number(prev) * 0.2)) return;
		setKv(this.db, key, n);
		this.add('context-size', { sessionId: String(sessionId).slice(0, 24), chars: n, budget: Number(budget) || 0, over80: budget > 0 ? n >= budget * 0.8 : false });
	}

	/** 给界面用：最近的日志，新的在前。 */
	list(limit = LIMIT) {
		return [...this.entries]
			.sort((a, b) => b.at - a.at)
			.slice(0, limit)
			.map((e) => ({
				at: e.at,
				firstAt: e.firstAt,
				key: e.key,
				label: labelOf(e.key),
				level: e.level,
				detail: e.detail,
				count: e.count
			}));
	}

	/** 清空（设置页「清空日志」按钮）。 */
	clear() {
		this.entries.length = 0;
		this.lastKeyAt.clear();
	}
}

/** 一行中文（时间线视图用）。放在这里而不是前端：格式化逻辑要能测。 */
export function describeEntry(entry) {
	const d = entry.detail ?? {};
	const bits = [];
	if (d.op) bits.push(`操作 ${String(d.op).slice(0, 12)}`);
	if (d.step !== undefined) bits.push(`第 ${d.step} 步${d.name ? `「${d.name}」` : ''}`);
	if (d.sessionId) bits.push(`会话 ${String(d.sessionId).slice(0, 12)}…`);
	if (d.channelId) bits.push(`聊天 ${d.channelId}`);
	if (d.count !== undefined) bits.push(`${d.count} 条`);
	if (d.chars !== undefined) bits.push(`${d.chars} 字${d.budget ? ` / 预算 ${d.budget}` : ''}${d.over80 ? '（超 80%）' : ''}`);
	if (d.code) bits.push(`错误码 ${String(d.code).slice(0, 48)}`);
	if (d.model) bits.push(`模型 ${String(d.model).slice(0, 40)}`);
	if (d.status) bits.push(`HTTP ${d.status}`);
	if (d.reason) bits.push(String(d.reason).slice(0, 120));
	if (d.error) bits.push(String(d.error).slice(0, 120));
	if (d.reasonKind) bits.push(`结束原因 ${String(d.reasonKind).slice(0, 40)}`);
	if (d.fromUs === false) bits.push('这轮不是我们发的');
	if (Array.isArray(d.ids) && d.ids.length) bits.push(`${d.ids.length} 条私信`);
	if (entry.count > 1) bits.push(`重复 ${entry.count} 次`);
	return bits.join('，') || '（没有细节）';
}
