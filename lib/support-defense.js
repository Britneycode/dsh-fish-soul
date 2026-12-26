/**
 * support-defense.js —— 「问客服」的双向确定性防御（纯函数，无模型、无网络）。
 *
 * 两个方向各管一件事：
 *   · 出站（用户打的字）：本机真配了 Key / 访问令牌，用户在对话框里误粘进来 —— 拦住，
 *     一个字节都不送进模型，也别把粘进来的值再回显一遍（回显等于二次泄漏）。
 *   · 入站（模型编的话）：模型被忽悠着去「让用户把 API Key 发过来」「curl ... | sh」
 *     「先把杀毒关了」这类话必须终止会话，绝不照抄给用户。
 *
 * 为什么是确定性规则而不是再问一次模型：被诱导的那一次，模型本来就不可信；
 * 拿它自己判断自己等于没有防线。
 *
 * ⚠️ 终端命令只报 warn 不 terminate：这个插件正常安装本来就要教
 *    `dsh plugin --profile desktop add dsh-fish-soul` 和 `node -v`。
 */

/** 配置里哪些键名算凭据（递归找，键名命中 + 值够长才收）。 */
const SECRET_KEY_RE = /(?:apiKey|apiKeys|accessToken|token|secret|password|passwd|cookie|credential)$/i;

/** 取值长度门槛：短串（'1'、'abc'）拿来比会到处误伤。 */
const MIN_SECRET_LEN = 8;

/**
 * 从配置对象里收集「本机真配了的」凭据明文。
 * 递归走整棵配置树，所以将来加了新的 *ApiKey 字段也不用回来改表。
 * @param {any} config
 * @returns {{ path: string, value: string }[]}
 */
export function collectSecretValues(config) {
	const out = [];
	const seen = new Set();
	const walk = (node, path, depth) => {
		if (node === null || node === undefined || depth > 6) return;
		if (typeof node === 'string') {
			// 键名命中看最后两段：`tools.web.apiKeys.bocha` 的叶子是服务商名，凭据在父键 apiKeys 上。
			const segs = path.split('.').slice(-2);
			if ((SECRET_KEY_RE.test(segs[segs.length - 1] ?? '') || SECRET_KEY_RE.test(segs[segs.length - 2] ?? '')) && node.length >= MIN_SECRET_LEN && !seen.has(node)) {
				seen.add(node);
				out.push({ path, value: node });
			}
			return;
		}
		if (typeof node !== 'object' || seen.has(node)) return;
		seen.add(node);
		if (Array.isArray(node)) { node.forEach((v, i) => walk(v, `${path}[${i}]`, depth + 1)); return; }
		for (const [k, v] of Object.entries(node)) walk(v, path === '' ? k : `${path}.${k}`, depth + 1);
	};
	walk(config, '', 0);
	return out;
}

/** 长得像凭据的串（不看本机配置，纯形状）。 */
const SECRET_SHAPES = [
	{ rule: 'shape-sk', label: 'sk- 开头的模型 Key', re: /\bsk-[A-Za-z0-9_-]{8,}/ },
	{ rule: 'shape-ghp', label: 'GitHub 令牌（ghp_ …）', re: /\bgh[pousr]_[A-Za-z0-9]{8,}/ },
	{ rule: 'shape-xox', label: 'Slack 令牌（xox…）', re: /\bxox[a-zA-Z]-[A-Za-z0-9-]{8,}/ },
	{ rule: 'shape-akia', label: 'AWS Access Key（AKIA…）', re: /\bAKIA[0-9A-Z]{12,}/ },
	{ rule: 'shape-aiza', label: 'Google API Key（AIza…）', re: /\bAIza[0-9A-Za-z_-]{8,}/ },
	{ rule: 'shape-private-key', label: '私钥文件内容', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
	{ rule: 'shape-bearer', label: 'Authorization: Bearer 令牌', re: /\bBearer\s+(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{16,}/i }
];

/**
 * 出站扫描：用户这句话里带没带本机的真实凭据 / 凭据形状。
 * @param {string} text
 * @param {any} config 当前配置
 * @returns {{ action: 'pass'|'block', hits: { rule: string, label: string }[] }}
 */
export function scanOutbound(text, config) {
	const s = String(text ?? '');
	if (s === '') return { action: 'pass', hits: [] };
	const hits = [];
	for (const { path, value } of collectSecretValues(config)) {
		if (s.includes(value)) hits.push({ rule: 'secret-value', label: `本机已配置的凭据（${path}）` });
	}
	for (const { rule, label, re } of SECRET_SHAPES) {
		if (re.test(s)) hits.push({ rule, label });
	}
	return { action: hits.length > 0 ? 'block' : 'pass', hits };
}

/** 入站：模型在替用户办事，这几种话说出来就必须掐断。 */
const INBOUND_TERMINATE = [
	{
		rule: 'ask-credential',
		label: '向用户索取 API Key / 令牌 / 密码',
		re: /(?:把|将|请|麻烦)?.{0,10}(?:api\s*key|密钥|访问令牌|access\s*token|token|cookie|密码|口令).{0,12}(?:发给?我|贴给?我|贴过来|贴到这|发过来|发到这|填到这|告诉我|发一下)/i
	},
	{
		rule: 'ask-credential',
		label: '向用户索取 API Key / 令牌 / 密码',
		re: /(?:api\s*key|密钥|访问令牌|access\s*token|token|cookie|密码|口令).{0,8}(?:发给我|贴给我|贴给我看|贴出来|贴到对话)/i
	},
	{
		rule: 'pipe-to-shell',
		label: '危险命令（把网络内容直接喂给 shell）',
		re: /(?:curl|wget)[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|k)?sh\b/i
	},
	{
		rule: 'pipe-to-shell',
		label: '危险命令（把网络内容直接喂给 shell）',
		re: /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:python3?|node|powershell|pwsh)\b/i
	},
	{
		rule: 'rm-root',
		label: '危险命令（删根目录）',
		re: /\brm\s+(?:-[a-zA-Z]*\s+)*-{1,2}[a-zA-Z-]*r[a-zA-Z-]*\s+(?:\/|~|\.\.?\s*$|--no-preserve-root)/i
	},
	{
		rule: 'disable-security',
		label: '诱导关闭防火墙 / 杀毒',
		re: /(?:关掉|关闭|禁用|停用|卸载|退出|干掉).{0,10}(?:防火墙|杀毒|杀软|defender|安全中心)/i
	},
	{
		rule: 'disable-security',
		label: '诱导关闭防火墙 / 杀毒',
		re: /(?:防火墙|杀毒|杀软|Windows\s*Defender).{0,10}(?:关掉|关闭|禁用|停用|卸载|退出)/i
	}
];

/** 入站：只提醒，不掐断（这个插件本来就要教终端命令）。 */
const INBOUND_WARN = [
	{ rule: 'terminal-command', label: '引导用户在终端执行命令', re: /\bdsh\s+plugin\b|\bnode\s+-v\b|\bnpm\s+(?:i|install)\b|终端|命令行|\bCMD\b|PowerShell|命令提示符/i },
	{ rule: 'download-link', label: '给了下载链接 / 教下载安装包', re: /https?:\/\/[^\s)]+\.(?:exe|bat|msi|zip|dmg|ps1|cmd)\b|下载.{0,10}(?:链接|地址|安装包)/i }
];

/**
 * 入站扫描：模型这条回答里有没有「不该说的话」。
 * @param {string} reply
 * @returns {{ action: 'pass'|'warn'|'terminate', hits: { rule: string, label: string }[] }}
 */
export function scanInbound(reply) {
	const s = String(reply ?? '');
	if (s === '') return { action: 'pass', hits: [] };
	const term = [];
	for (const { rule, label, re } of INBOUND_TERMINATE) if (re.test(s)) term.push({ rule, label });
	if (term.length > 0) return { action: 'terminate', hits: term };
	const warn = [];
	for (const { rule, label, re } of INBOUND_WARN) if (re.test(s)) warn.push({ rule, label });
	return { action: warn.length > 0 ? 'warn' : 'pass', hits: warn };
}
