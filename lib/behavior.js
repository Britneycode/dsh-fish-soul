/**
 * behavior.js —— v0.9「她的习惯」（纯函数 + 小服务；网关那边的接线在 gateway-behavior.js）：
 *  - 心情影响行为：今天的基调 × 她对这个人的情绪 → 回复快慢、插话积极性、表情包 / 语音多少；
 *  - 去 AI 味：发出去之前去掉"作为 AI / 综上所述 / 希望对你有帮助 / 首先其次最后 / 好问题 / 让我们来看看"、括号里的动作描写、
 *    markdown 和自己加的说法，太长的截到句末；一段好几句就拆成几条、去掉句尾的句号；提示里也压一句说话方式；
 *  - 合并转发：get_forward_msg 展开一层（限条数）；
 *  - 每个群一段「群设定」（主人写，只在那个群的上下文里出现）；
 *  - 按聊天选模型：单个聊天 → 私聊 / 群聊默认 → DSH 默认（找不到的提供方跳过）；
 *  - 群里冷热：潜水 → 热闹（窗口内条数 + 人数够）插话概率变高 → 她说完话冷却、慢慢恢复；
 *  - 记忆调试器、每日日记（第二天想聊的话题；可选发 QQ 空间）、每轮判断心情（默认关）。
 */
import { getKv, setKv } from './db.js';
import { parseLlmJson as parseJson } from './llm.js';
import { segmentsToText, sanitizeName } from './channels/onebot.js';
import { insertMemory, getMood, setMood, relTime } from './soul-memory.js';
import { MOOD_STATE_GUARD } from './mood-guard.js';
import { recall, recallSync, vectorRanks, excludedMemories } from './retrieval.js';
import { parseTemporalIntent } from './memory-temporal.js';
import { renderPrompt } from './prompts.js';
import { CHANNEL_ID_RE, isGroupChannelId, isGroupSessionChannel } from './gateway-util.js';

const num = (x, d, lo, hi) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const bool = (x, d) => (x === undefined || x === null ? d : x === true);
const r2 = (x) => Math.round(x * 100) / 100;
/** 「额外要删的说法」：数组或多行文字 → 去空、去重，最多 50 条、每条 ≤100 字。 */
const extraList = (x) => [...new Set((Array.isArray(x) ? x : typeof x === 'string' ? x.split('\n') : [])
	.map((l) => String(l ?? '').trim()).filter((l) => l !== '' && l.length <= 100))].slice(0, 50);
const DAY = 86_400_000;

/** 设置里的 behavior → 规整后的参数。 */
export function behaviorConfig(raw) {
	const v = raw ?? {};
	const o = v.outFilter ?? {}; const f = v.forward ?? {}; const ht = v.heat ?? {}; const ia = v.interactions ?? {}; const tm = v.turnMood ?? {}; const d = v.diary ?? {};
	return {
		moodAffects: bool(v.moodAffects, true),
		outFilter: { enabled: bool(o.enabled, true), maxChars: Math.floor(num(o.maxChars, 300, 60, 2000)), split: bool(o.split, true), completeQq: bool(o.completeQq, false), rewrite: bool(o.rewrite, true), softPunct: bool(o.softPunct, true), extra: extraList(o.extra) },
		forward: { enabled: bool(f.enabled, true), maxLines: Math.floor(num(f.maxLines, 15, 3, 50)) },
		heat: {
			enabled: bool(ht.enabled, true), windowSec: num(ht.windowSec, 120, 30, 900), hotCount: Math.floor(num(ht.hotCount, 6, 3, 50)),
			hotSpeakers: Math.floor(num(ht.hotSpeakers, 3, 1, 20)), boost: num(ht.boost, 1.8, 1, 5), coolMinutes: num(ht.coolMinutes, 20, 0, 240)
		},
		interactions: {
			pokeBack: bool(ia.pokeBack, true), pokeBackChance: num(ia.pokeBackChance, 0.5, 0, 1),
			react: bool(ia.react, false), reactChance: num(ia.reactChance, 0.3, 0, 1), typing: bool(ia.typing, true)
		},
		turnMood: { enabled: bool(tm.enabled, false), minConfidence: num(tm.minConfidence, 0.7, 0, 1) },
		diary: { enabled: bool(d.enabled, true), hour: Math.floor(num(d.hour, 23, 18, 23)), qzone: bool(d.qzone, false) }
	};
}

// ───────────────────────── 心情 → 行为 ─────────────────────────

/** [回复慢多少, 插话积极性, 表情包, 语音, 给她的提示] */
const TONE_FX = { 元气: [0.8, 1.3, 1.3, 1.2, '今天挺有精神'], 慵懒: [1.35, 0.6, 0.8, 0.7, '今天懒洋洋的'] };
const MOOD_FX = {
	开心: [0.85, 1.3, 1.4, 1.2, '心情不错，话可以多一点，表情包可以多发'],
	感动: [1, 1.1, 1.2, 1.1, '心里暖暖的'],
	想念: [0.7, 1.2, 1.1, 1.3, '有点想对方，回得快一点'],
	担心: [0.9, 1, 0.7, 1, '有点担心对方，少开玩笑'],
	委屈: [1.4, 0.5, 0.5, 0.6, '有点委屈，回得慢一点、话少一点，不太想发表情包'],
	生气: [1.7, 0.3, 0.3, 0.4, '在生气，回得慢、简短，不发表情包和语音'],
	失落: [1.4, 0.6, 0.6, 0.7, '有点失落，话少一点']
};
export const NEUTRAL_MOOD = Object.freeze({ delay: 1, interject: 1, sticker: 1, voice: 1, tone: '', mood: '', hint: '' });

/** 单一来源优先：live mood > 持续生效的 activeTone > 兼容兜底 tone，避免叠加矛盾的基调与情绪提示。 */
export function moodProfile({ tone = '', activeTone = '', mood = null } = {}) {
	const fx = mood ? MOOD_FX[mood.label] : undefined;
	if (fx) {
		const k = Math.min(1, Math.max(0.3, Number(mood.level ?? 2) / 2));
		return {
			delay: r2(1 + (fx[0] - 1) * k),
			interject: r2(1 + (fx[1] - 1) * k),
			sticker: r2(1 + (fx[2] - 1) * k),
			voice: r2(1 + (fx[3] - 1) * k),
			tone: '',
			mood: mood.label,
			hint: fx[4]
		};
	}
	const applyTone = (label) => {
		const mfx = MOOD_FX[label];
		if (mfx) {
			const k = 0.6;
			return {
				delay: r2(1 + (mfx[0] - 1) * k),
				interject: r2(1 + (mfx[1] - 1) * k),
				sticker: r2(1 + (mfx[2] - 1) * k),
				voice: r2(1 + (mfx[3] - 1) * k),
				tone: label,
				mood: '',
				hint: mfx[4]
			};
		}
		const tfx = TONE_FX[label];
		if (tfx) {
			return {
				delay: r2(tfx[0]),
				interject: r2(tfx[1]),
				sticker: r2(tfx[2]),
				voice: r2(tfx[3]),
				tone: label,
				mood: '',
				hint: tfx[4]
			};
		}
		return null;
	};
	if (activeTone) {
		const hit = applyTone(activeTone);
		if (hit) return hit;
	}
	if (tone) {
		const hit = applyTone(tone);
		if (hit) return hit;
	}
	return { delay: 1, interject: 1, sticker: 1, voice: 1, tone: '', mood: '', hint: '' };
}

/** 心情不好 / 懒的时候，第一条之前多等一会儿（最多 6 秒）。 */
export function firstDelayMs(profile, random = Math.random) {
	const d = Number(profile?.delay ?? 1);
	if (!(d > 1.05)) return 0;
	return Math.round(Math.min(6000, (d - 1) * 5000 * (0.7 + random() * 0.6)));
}

// ───────────────────────── 去 AI 味 ─────────────────────────

const AI_PHRASES = [
	[/(?:作为|身为)(?:一个|一名|一款)?\s*(?:AI|ai|人工智能|语言模型|大模型|AI\s*助手|智能助手|虚拟助手|聊天机器人)[^，。,.!！?？\n]*[，,]?\s*/g, 'AI 自称'],
	// 「你怀疑我是AI」「谁说我是AI」「我是AI吗」是在吐槽 / 反问，不是自称
	[/(?<!(?:怀疑|以为|觉得|当|说|问|猜|认为|觉着|嫌)[^，。,.!！?？\n]{0,3})我(?:只)?是(?:一个|一名|一款|个)?\s*(?:AI|ai|人工智能|语言模型|大模型|AI\s*助手|智能助手|聊天机器人)(?!\s*(?:吗|嘛|么|？|\?|的话))[^，。,.!！?？\n]*[，,。.!！]?\s*/g, 'AI 自称'],
	[/(?:希望|但愿)(?:以上|这些|我的)?(?:回答|内容|建议|信息|解释)?(?:能|可以)?(?:对你|对您)?有(?:所)?帮助[^。！!\n]*[。！!～~]?/g, '客套收尾'],
	[/(?:如果|若)(?:你|您)(?:还)?有(?:任何|其他|别的)?(?:问题|疑问|需要)[^。！!\n]*[。！!～~]?/g, '客套收尾'],
	[/(?:综上所述|总而言之|总的来说|总结一下|简而言之)[，,：:]?\s*/g, '总结腔'],
	[/(?:请注意|需要注意的是|值得注意的是)[，,：:]\s*/g, '说明书腔'],
	// 下面几条参考 Humanizer-zh（github.com/op7418/Humanizer-zh）里聊天场景用得上的
	[/^[ \t]*(?:好问题|问得好|这是(?:一个|个)(?:很|非常)?好(?:的)?问题)[！!，,。.～~]*[ \t]*/gm, '客服腔'],
	[/我(?:完全|非常|很)?(?:能够|能|可以)?理解你(?:现在)?的(?:感受|心情)[，,。！!]?\s*/g, '客服腔'],
	[/(?:接下来|下面)?让我们(?:一起)?(?:来)?(?:看看|看一下|聊聊|分析一下|深入(?:探讨|了解)?)[^，。！？!?：:\n]{0,15}[：:，,。！!]\s*/g, '起手铺垫'],
	[/^[ \t]*(?:以下是|下面是)[^，。！？!?\n]{0,20}[：:][ \t]*/gm, '起手铺垫'],
	[/(?:有(?:任何|什么|其他|别的)?(?:问题|疑问|需要)(?:的话)?[，,]?\s*)?欢迎随时[^。！!\n]*[。！!～~]?/g, '客套收尾'],
	[/有(?:任何|什么|其他|别的)?(?:问题|疑问|需要)(?:的话)?[，,]?\s*(?:随时|尽管)(?:找我|告诉我|问我|联系我|跟我说)[^。！!\n]*[。！!～~]?/g, '客套收尾']
];

// 括号 / 星号里的动作神态描写（"（揉了揉眼睛）""*歪头*"）：AI 角色扮演味最重的一种（MaiBot 发出去前也会删括号）。
// 只删像动作描写的：≥4 个汉字、汉字占大头、以动作词开头，或者带"了 / 着"又不是在说"我 / 你"的事。
// "（笑）（小声）（bushi）（逃）"这种网上常见的短括号、颜文字、带数字英文的补充说明都不动。
const ACTION_HEAD = /^(?:她|鱼|小鱼)?(?:轻轻|微微|默默|悄悄|偷偷|慢慢|缓缓|小声地?|低声|歪|眨|揉|摸|拍|笑|叹|挠|托|抱|蹭|戳|探|翻|撇|嘟|鼓|眯|伸|扭|撅|捂|捏|晃|摇|点了点|点点|低下|抬起|抬头|低头|转身|转过|凑|靠|躺|趴|打了个|打个|吐了吐|吐吐|咬|舔|皱|瞪|红着|脸红|脸一红|耳朵|尾巴|双手|一边|眼睛|眼神|声音|嘴角|嘟囔|嘀咕|扶额|捂脸|叉腰|耸肩|摊手|托腮)/;
function looksLikeAction(inner) {
	const s = String(inner ?? '').trim();
	const han = (s.match(/[\u4e00-\u9fff]/g) ?? []).length;
	if (han < 4 || han < [...s].length * 0.7) return false;
	return ACTION_HEAD.test(s) || (/[了着]/.test(s) && !/[我你]/.test(s));
}
const PAREN_RE = /[（(]([^（）()\n]{1,40})[）)]/g;
const STAR_RE = /(?<![*\w])\*([^*\n]{1,40})\*(?![*\w])/g;

/** 「额外要删的说法」→ 正则（/…/ 当正则写，别的按字面）；写错的正则跳过。 */
function extraRegexps(extra) {
	const out = [];
	for (const line of Array.isArray(extra) ? extra : []) {
		const m = /^\/(.+)\/([imsu]*)$/.exec(line);
		try {
			out.push(m ? new RegExp(m[1], `${m[2]}g`) : new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'));
		} catch { /* 写错的正则：跳过 */ }
	}
	return out;
}
const ORDINAL_RE = /(?:^|[。！？!?\n，,]\s*)(首先|其次|然后|再次|最后|第一|第二|第三)[，,、：:]\s*/g;

/**
 * 群消息给模型看的格式是"昵称：内容"，模型有时照猫画虎，回复里每段前面带上自己的名字（"鱼：…"）。
 * 每行开头的「自己的名字 + 冒号」去掉（名字 ≤12 字；对方的名字不动）。
 */
export function stripSelfName(text, names = []) {
	const list = [...new Set(names.map((n) => String(n ?? '').trim()).filter((n) => n !== '' && [...n].length <= 12))];
	if (list.length === 0) return String(text ?? '');
	const esc = list.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
	return String(text ?? '').replace(new RegExp(`^([ \\t]*)(?:${esc})[ \\t]*[:：][ \\t]*`, 'gm'), '$1');
}

/**
 * 各家模型模板的控制符（<tool_response> / <think> / <|im_end|> …）。
 * 适配层偶尔剥不干净，混进正文就直接发到 QQ 上了（v0.15.1 真实翻车现场：
 * 一条回复里夹着好几个 </tool_response>，正文还整段复读）。发出去之前在这里兜底：
 * 成对的去掉整块；落单的去掉标签本身；未闭合的 <think> 开头到结尾整段丢（全是没写完的思考）。
 */
const MODEL_TAG_NAMES = 'think|thinking|reasoning|analysis|thought|tool_call|tool_response|function_call|function_response|function|parameter|json|round|goal_round';
const TAG_BLOCK_RE = new RegExp(`<(${MODEL_TAG_NAMES})[^>]*>[\\s\\S]*?<\\/\\1[^>]*>`, 'gi');
const TAG_OPEN_THINK_RE = new RegExp(`<(?:think|thinking|reasoning)[^>]*>[\\s\\S]*$`, 'i');
const TAG_STRAY_RE = new RegExp(`<\\/?(?:${MODEL_TAG_NAMES})[^>]*>`, 'gi');
// #575：DeepSeek 偶发把全角竖线 DSML 协议块漏进正文（<｜DSML｜parameter>…</｜DSML｜parameter>），
// 只剥标签会把内部参数文本一起发到 QQ；成对块必须整块删。量词有界，避免灾难回溯。
const DSML_BLOCK_RE = /<[|｜]{1,4}DSML[|｜]{1,4}\s*([a-z_][a-z0-9_-]{0,30})\b[^\n<>]{0,120}>[\s\S]*?<\/[|｜]{1,4}DSML[|｜]{1,4}\s*\1\b[^\n<>]{0,40}>/gi;
// #575：旧正则只认 ASCII `|`，漏掉 </｜｜DSML｜｜ parameter> 这类全角竖线标记；同时覆盖 <|im_start|> / <｜begin▁of▁sentence｜>。
const SPECIAL_TOKEN_RE = /<\/?[|｜](?:[^\n<>|｜]{0,40}[|｜])+[^\n<>|｜]{0,80}>/g;
const HTML_BR_RE = /<\s*\/?\s*br\s*\/?\s*>/gi;

/** 剥掉漏进正文的模型模板标签：返回 { text, changed }。 */
export function stripModelTags(input) {
	const raw = String(input ?? '');
	let t = raw;
	// 成对块整块删；可能连着好几个，循环到稳定（限轮数防呆）
	for (let i = 0; i < 8; i++) {
		const next = t.replace(TAG_BLOCK_RE, '').replace(DSML_BLOCK_RE, '');
		if (next === t) break;
		t = next;
	}
	// 未闭合的思考块：开标签之后全是没写完的思考，整段丢
	t = t.replace(TAG_OPEN_THINK_RE, '');
	// 落单的标签、<|im_start|> / 全角 DSML 这类特殊符：只删标签本身，正文留着
	t = t.replace(TAG_STRAY_RE, '').replace(SPECIAL_TOKEN_RE, '');
	// #570：模型偶发把 HTML 换行标签漏进正文；换成 \n，避免 A</br>B 粘成 AB
	t = t.replace(HTML_BR_RE, '\n');
	// changed 只在真剥到标签 / 特殊符时为 true（空白规整不算，免得动态面板留噪音）
	const hadTags = raw.replace(TAG_BLOCK_RE, '').replace(DSML_BLOCK_RE, '').replace(TAG_OPEN_THINK_RE, '').replace(TAG_STRAY_RE, '').replace(SPECIAL_TOKEN_RE, '').replace(HTML_BR_RE, '\n') !== raw;
	// 删完留下的空行 / 空白残渣
	t = t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^[ \t]+$/gm, '').trim();
	return { text: t, changed: hadTags };
}

const FINAL_LINE_RE = /^[ \t]*(?:\*\*[ \t]*)?Final[ \t]*[:：](?:[ \t]*\*\*)?[ \t]*$/i;

/** 单独成行的 Final: 之前是推演；只保留其后正文，并脱掉正文最外层的一对同种引号。 */
export function extractFinalAnswer(input) {
	const raw = String(input ?? '');
	const lines = raw.replace(/\r\n?/g, '\n').split('\n');
	const first = lines.findIndex((line) => FINAL_LINE_RE.test(line));
	if (first < 0) return { matched: false, body: raw, reasoning: '' };
	const reasoning = lines.slice(0, first).join('\n').trim();
	let body = lines.slice(first + 1).filter((line) => !FINAL_LINE_RE.test(line)).join('\n').trim();
	const pairs = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』']];
	for (const [open, close] of pairs) {
		if (body.length >= 2 && body.startsWith(open) && body.endsWith(close)) {
			body = body.slice(open.length, -close.length).trim();
			break;
		}
	}
	return { matched: true, body, reasoning };
}

/** 规整化（比"是不是同一句换了个说法"用）：去空白和标点、转小写。 */
const normPara = (s) => String(s ?? '').toLowerCase()
	.replace(/[\s。，、！？!?～~…·,.:;:""'“”‘’「」『』()（）【】\[\]*#\-—|]/g, '');

/** 两段规整化文字像不像（0..1）：字符二元组 Dice 系数。 */
function bigramDice(a, b) {
	if (a === b) return 1;
	if (a.length < 2 || b.length < 2) return 0;
	const grams = (s) => {
		const m = new Map();
		for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) ?? 0) + 1); }
		return m;
	};
	const ga = grams(a);
	let inter = 0;
	for (const [g, n] of grams(b)) inter += Math.min(n, ga.get(g) ?? 0);
	return (2 * inter) / ((a.length - 1) + (b.length - 1));
}

/**
 * 段内句级折叠（issue #306）：同一段里「整句复读」折叠成一句。
 *
 * 现状的洞：dedupeParagraphs 只按 \n{2,} 分段后做**跨段**去重，同一段内
 * 「来吧，往里挪了地方　睡吧。来吧，往里挪了地方　睡吧」这种整句复读漏过。
 *
 * 两道折叠（保守，只在真能折时改文本，否则原样返回 —— 避免误杀正常排比）：
 *   ① 相邻两句归一化后相等、或 bigramDice >= 0.9 → 只留一句
 *      （归一化复用本模块的 normPara，大小写/标点差异也算同一句）；
 *   ② 整段「前半 == 后半」→ 折成一半：处理 A A 直接拼接、没有句末标点的情况
 *      （切句切不出两句时这一道兜底）。只在归一化后能正好对半折时才算，
 *      奇数长度 / 对不上的原样返回。
 *
 * @param {string} para 单个段落（dedupeParagraphs 已按空行切好的）
 * @returns {string} 折叠后的段落；没法折就原样返回
 */
export function collapseInnerRepeat(para) {
	const raw = String(para ?? '');
	if (raw === '') return raw;
	// ① 相邻整句复读：按句末标点切（标点留在句尾，fold 掉重复句时连着它的标点一起去）
	const parts = raw.split(/([。！？!?；;])/);
	const sentences = [];
	for (let k = 0; k < parts.length; k += 2) {
		const body = parts[k];
		const end = parts[k + 1] ?? '';
		if (body === '' && end === '') continue;
		sentences.push(body + end);
	}
	if (sentences.length >= 2) {
		const kept = [];
		for (const s of sentences) {
			const prev = kept[kept.length - 1];
			if (prev !== undefined) {
				const a = normPara(prev);
				const b = normPara(s);
				// 相邻两句归一化后相等，或几乎一样（Dice >= 0.9）：复读，跳过
				if (a !== '' && b !== '' && (a === b || bigramDice(a, b) >= 0.9)) continue;
			}
			kept.push(s);
		}
		if (kept.length < sentences.length) return kept.join('');
	}
	// ② 无标点拼接的 A A：归一化后能正好对半折、且半长 ≥ 8 才折（原始段落上按同样比例取前半，
	//    保持原格式不动）。normPara 会把空白/标点剥掉，所以「啦啦 啦啦」也能折。
	const n = normPara(raw);
	const chars = [...n];
	const half = chars.length / 2;
	// 半长 ≥ 8 才折半：比这短的「前半==后半」基本是中文正常叠词/重复强调
	// （好好/嗯嗯/我走我走/知道了知道了，半长 1~3），折了语气全变；
	// issue #306 报的整句复读（来吧…睡吧，半长 10）不受影响。
	if (half >= 8 && chars.length % 2 === 0) {
		const head = chars.slice(0, half).join('');
		if (head === chars.slice(half).join('')) {
			// 在**原文**上找前半的结束位置：从右往左数「非剥除字符」数够后半那么多个，
			// 剩下的就是前半 —— 这样中间被剥掉的空白/标点留在前半（「晚安 晚安」折成
			// 「晚安 」，而不是把中间的空格丢给后半变成「 晚安」开头）。
			let count = 0;
			const rawChars = [...raw];
			for (let k = rawChars.length - 1; k >= 0; k--) {
				if (normPara(rawChars[k]) !== '') count++;
				if (count === half) return rawChars.slice(0, k).join('');
			}
		}
	}
	return raw;
}

/**
 * 模型复读兜底：同一轮里后面出现的段落跟前面某段几乎一样（换个说法也算），只留第一份。
 * 规整化后 ≥12 字才按相似度 ≥0.75 算重复（短句改一个字 Dice 就超 0.75，会误杀
 * 「你今天几点睡的 / 你今天几点睡呀」这种正常表达，所以门槛跟跨条守卫对齐）；
 * 3~11 字的短段只有一字不差才算（"哈哈哈哈"这种故意重复不误杀）。
 * 没有重复时原文原样返回（不动格式）。返回 { text, dropped }。
 */
export function dedupeParagraphs(input, { threshold = 0.75, minLen = 12, exactLen = 3 } = {}) {
	const raw = String(input ?? '');
	// 🔴 先做段内句级折叠（issue #306）：同一段里的整句复读在跨段去重之前就折掉，
	//    否则「来吧…睡吧。来吧…睡吧。」整段只有一份，跨段判据永远够不着它。
	let folded = 0;
	const paras = raw.split(/\n{2,}/).map((p) => {
		const c = collapseInnerRepeat(p);
		if (c !== p) folded++;
		return c;
	});
	const out = [];
	const seen = [];
	let dropped = 0;
	for (const p of paras) {
		const n = normPara(p);
		const len = [...n].length;
		const dup = len >= minLen ? seen.some((k) => bigramDice(k, n) >= threshold)
			: len >= exactLen && seen.includes(n);
		if (dup) { dropped++; continue; }
		seen.push(n);
		out.push(p);
	}
	// 段内折叠也算改动：dropped 是跨段去重的计数，folded 是段内折叠的计数，
	// 两者都为 0 才能原文返回（否则「只有段内折叠」时改动会被静默丢掉）。
	if (dropped === 0 && folded === 0) return { text: raw, dropped: 0 };
	return { text: out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim(), dropped, folded };
}

/**
 * 超长单段兜底：模型偶尔把整条回复挤成一段，到 QQ 上就成了「一堵长消息」。
 * 超过 maxLen 字的段落拆成几截（最多 maxParts 截），截之间空一行（发送端按空行拆条）。
 *
 * 🔴 #244：以前只按**空格**拆，并且跳过含单换行的段 —— 中文没有空格、模型又常用单换行
 *   分行，于是中文长段整段发出去，用户看到的就是「分段没拆」。现在：
 *   · 单换行先归一成多段（发送端只认空行）；
 *   · 有空格按空格拆；没空格（纯中文）按句末标点拆，一句都超长就按字数硬切。
 *   · `[语音]` 段不动（它有自己的分段语义）。
 *
 * 返回 { text, changed, parts }，parts 是多拆出来的条数。
 */
export function splitLongParagraphs(input, { maxLen = 60, maxParts = 3, splitLength = true } = {}) {
	const raw = String(input ?? '');
	// 🔴 #244：发送端只按**空行**（\n\n）拆条，单换行在 QQ 上不产生分条。
	//   模型偶尔在长段里用单换行分行 ⇒ 整段发出去，看着像「没拆」。
	//   超长段落里的单换行先归一成空行，再走下面的长度兜底。
	// Windows 宿主可能带 CRLF：先归一，否则 `a\r\n\r\nb` 会多切出空段（审查发现）
	const normalized = raw.replace(/\r\n/g, '\n');
	const blocks = normalized.split(/\n{2,}/);
	// 单换行在发送端**不产生分条**（只认空行）—— 不管长短，不归一就等于没分段。
	// 🔴 但 [语音] 段豁免：它有自己的分段语义，拆成「语音 + 文字」会让后半句突然变打字。
	const hadSingleNewline = blocks.some((b) => b.includes('\n') && !/^\[语音\]/m.test(b));
	const paras = hadSingleNewline ? blocks.flatMap((p) => (/^\[语音\]/.test(p.trim()) ? [p] : p.split(/\n/))) : blocks;

	const out = [];
	let changed = hadSingleNewline;
	let parts = hadSingleNewline ? paras.length - blocks.length : 0;
	// 🔴 长度拆分的门槛：单段时按 maxLen；多段时只拆「极端长」的（> maxLen*2）。
	//    多段回复是模型自己的排版，稍微超标就拆会让段数膨胀、撞上下游 MAX_PARAGRAPHS（QQ 现在是 8），
	//    把两段无关的话焊进同一条（审查实测：4 段 67/62/51/46 → 最后一条 99 字，
	//    正是 #244 要消灭的现象）。但真正一堵墙的长段（如 1 短 + 1 个 300 字）仍要拆。
	const singleBlock = blocks.length === 1;
	const limitFor = (t) => (singleBlock ? maxLen : maxLen * 2);
	for (const p of paras) {
		const t = p.trim();
		if (t === '' || /^\[语音\]/.test(t) || !splitLength || [...t].length <= limitFor(t)) { out.push(t); continue; }
		// ① 中文有句末标点时优先按句拆（#476：中英混排里「D 级」这类空格不是分词点，按空格匀切会把单字单独甩成一条）
		// ② 其余有空格（英文/中英混排）：按空格匀着拆；没空格（纯中文）：按句末标点拆，标点也不够就按字数硬切
		const chunks = /[。！？；…;!?]/.test(t) ? splitByPunctuation(t, maxLen, maxParts) : /\s/.test(t) ? splitByWords(t, maxLen, maxParts) : splitByPunctuation(t, maxLen, maxParts);
		if (chunks.length > 1) {
			changed = true;
			parts += chunks.length - 1;
			out.push(...chunks);
		} else out.push(t);
	}
	if (!changed) return { text: raw, changed: false, parts: 0 };
	return { text: out.join('\n\n'), changed: true, parts };
}

/** 按空格把一段匀着拆成最多 maxParts 截。 */
function splitByWords(t, maxLen, maxParts) {
	const words = t.split(/ +/).filter((w) => w !== '');
	if (words.length < 2) return [t];
	const total = [...t].length;
	const n = Math.min(maxParts, Math.max(2, Math.ceil(total / maxLen)));
	const target = Math.ceil(total / n) + 2; // 留点余量，别让最后一个词溢出成多余的一截
	const chunks = [];
	let cur = words[0];
	for (const w of words.slice(1)) {
		const joined = cur + ' ' + w;
		if ([...joined].length <= target) cur = joined;
		else { chunks.push(cur); cur = w; }
	}
	chunks.push(cur);
	return mergeToN(chunks, n, ' ');
}

/**
 * 中文没有空格：按句末标点（。！？；…）切成句子，再把相邻的句子合成不超过 maxLen 的段。
 * 一句就超长（没标点）时按字数硬切，避免整段落一堵墙发出去。
 */
function splitByPunctuation(t, maxLen, maxParts) {
	// 保留标点：在标点后面切开。
	// 🔴 `!` 后面紧跟 `[` 是 Markdown 图片（`![图](url)`），不能当句末（审查发现会被切成 `!` + `[图](url)`）。
	const sentences = t.split(/(?<=[。！？；…;])|(?<=[!?])(?!\[)/).map((s) => s.trim()).filter((s) => s !== '');
	const source = sentences.length > 1 ? sentences : splitByLength(t, maxLen);
	const chunks = [];
	let cur = '';
	for (const s of source) {
		if (cur === '') { cur = s; continue; }
		if ([...cur].length + [...s].length <= maxLen) cur += s;
		else { chunks.push(cur); cur = s; }
	}
	if (cur !== '') chunks.push(cur);
	// 🔴 段数超过 maxParts 时**不能靠合并来凑数** —— 合并只会造出比 maxLen 更大的块，
	//    把「每段 ≤ maxLen」的承诺落空（审查实测 179 / 479 字）。
	//    段数上限是调用方的期望，这里只保证长度；超出的部分让上层按 MAX_PARAGRAPHS 处理。
	return chunks;
}

/**
 * 完全没有标点的长中文：按字数硬切。
 * 🔴 切点必须避开 `[表情码]`、`![图](url)`、`[文字](url)` —— 这些是原子片段，
 *    切断了下游的整段匹配就失效（表情变方括号、图片变裸链接）。做法是先把它们
 *    换成占位符，按字数切完再换回来。
 */
function splitByLength(t, maxLen) {
	/** @type {string[]} */
	const atoms = [];
	const masked = t.replace(/!?\[[^\]]*\]\([^)]*\)|\[[^\]\n]{1,16}\]/g, (m) => {
		atoms.push(m);
		// 用私用区字符当占位，天然不会和正文冲突；长度按原片段算（保持切分比例）
		const token = `\uE000${atoms.length - 1}\uE001`;
		return token + '\uE002'.repeat(Math.max(0, [...m].length - token.length));
	});
	// 按「token」切：占位符是不可分割的原子，不能从中间切开
	const parts = masked.match(/\uE000\d+\uE001\uE002*|[\s\S]/gu) ?? [];
	const out = [];
	let cur = '';
	for (const p of parts) {
		if (cur !== '' && cur.length + p.length > maxLen) { out.push(cur); cur = ''; }
		cur += p;
	}
	if (cur !== '') out.push(cur);
	return out.map((s) => s.replace(/\uE000(\d+)\uE001\uE002*/g, (_, i) => atoms[Number(i)] ?? '').trim()).filter((s) => s !== '');
}

/** 贪心拆出来太多截时，相邻的均匀并回去，并到 n 截。 */
function mergeToN(chunks, n, sep) {
	if (chunks.length <= n) return chunks;
	const groups = [];
	let i = 0;
	for (let g = 0; g < n; g++) {
		const size = Math.ceil((chunks.length - i) / (n - g));
		groups.push(chunks.slice(i, i + size).join(sep));
		i += size;
	}
	return groups;
}

/**
 * #210：模型有时把 [语音] 段跟前文用单换行隔开，而发送端按空行（\n\n）拆段，
 * 拆不开 ⇒ [语音] 被并进上一条文字一起发，永远转不成语音。
 * 把「行首是 [语音]（可带缩进）的行」前提纯成独立段：该行前若不是空行就补一个。
 * 只补不改；没有 [语音] 的文本原样返回（一个字节不动，连换行都保留原样）；
 * 含 [语音] 时先归一换行（\r\n → \n）：CRLF 文本里 \r 夹在中间，
 * 下游 split(/\n{2,}/) 本来就拆不开，不归一等于没做；
 * 🔴 **只认行首，不切行内**（v0.19.22 加过「标记在句子中间就切一刀」，v0.19.23 撤掉了）：
 *    `[语音]` 是聊天正文里的正常词（设置页与提示词都在教它），用户完全可能让她复述
 *    「写的时候要加 [语音] 标记」—— 行内切分会把这句话的后半截当成语音念出来。
 *    而「真语音」的全部写法（紧跟正文单换行 / 已有空行 / 缩进行首 / 多行念稿）行首这一条就盖住了，
 *    实测七种写法逐个对比：行内切分只在「句中提及」和「词在句尾」两处产生差异，两处都是误报。
 * 缩进认所有非换行空白（半角空格 / tab / 全角空格 U+3000）：下游 VOICE_RE 用的是 \s，
 * 提纯这一侧若只认半角，就会出现「下游认得出、却在拆段时拆不开」。
 */
export function normalizeVoiceParagraphs(input) {
	const raw = String(input ?? '');
	if (!raw.includes('[语音]')) return raw;
	const t = raw.replace(/\r\n?/g, '\n');
	// 「行首（可带空白缩进）是 [语音]」且「前面不是空行/不在文首」⇒ 前面补一个换行。
	// 行内的 [语音] 一律不动：那多半是正文在提这个词，不是要念的段。
	return t.replace(/(?<=[^\n])\n([^\S\n]*\[语音\])/g, "\n\n$1");
}

/** "最近发过的话"的规整化：去掉 [语音] 标记再规整，跨条复读的判定和记录共用。 */
export function normSentText(s) {
	return normPara(String(s ?? '').replace(/\[语音\]/g, ''));
}

/**
 * 跨条复读守卫（纯逻辑）：模型遇到相近的输入时偶尔把自己上一条消息一字不差或换个近义说法再发一遍
 * （2026-11-06 QQ 真实翻车：同一段内容隔 17 秒 / 43 秒各发了一次）。
 * history: [{ at, norm }]（最近发出去的，norm 已规整化）；paragraphs 里规整化后
 * ≥ minLen 字、且跟窗口 windowMs 内某条完全一致或二元组相似度 ≥ threshold 的，返回它们的下标。
 * 短句允许重复（"哈哈哈哈"这种不该误杀）。
 */
export function findRepeatedParagraphs(history, paragraphs, { now = Date.now(), windowMs = 120000, minLen = 12, threshold = 0.8, allowRestate = false } = {}) {
	const recent = (Array.isArray(history) ? history : []).filter((h) => now - Number(h?.at ?? 0) <= windowMs);
	const dups = [];
	(Array.isArray(paragraphs) ? paragraphs : []).forEach((p, i) => {
		const n = normSentText(p);
		if ([...n].length < minLen) return;
		if (recent.some((h) => isRepeatOf(h, n, minLen, threshold, allowRestate))) dups.push(i);
	});
	return dups;
}

/**
 * 旧话题（stale）里的近义阈值。
 *
 * 不用「stale 就直接跳过近义判定」—— 那等于把近义守卫整体关掉：群里任何人说一句话
 * 都会让上一条记录变 stale，用户看到的「重复」又恰恰多不是逐字节相同。
 * 抬高到 0.95 才是真正的分寸：换个说法（0.87 上下）放行，几乎原样再发一遍（0.95+）仍拦。
 */
const STALE_THRESHOLD = 0.95;

/**
 * 单条历史是否算这一段话的复读（分寸见 findRepeatedParagraphs 的注释）。
 *
 * - **一字不差**：不管中间有没有人说话、有没有换话题，都算重复。人不会把 5 分钟前
 *   说过的一整段话原样再说一遍；真出现了那就是模型在复读，也正是用户说的「发重复的话」。
 *   `allowRestate`（对方明确要求「再说一遍」）时放行 —— 那时原样重发是对的。
 * - **换个近义说法**：同一段对话里按 `threshold`（0.8）判；换了话题（`stale`）后阈值抬到
 *   `STALE_THRESHOLD`（0.95）—— 换个说法回答旧问题是自然的，几乎原样再发仍拦。
 */
function isRepeatOf(h, n, minLen, threshold, allowRestate = false) {
	const hn = String(h?.norm ?? '');
	if (hn === n) return !allowRestate;
	if ([...hn].length < minLen) return false;
	return bigramDice(hn, n) >= (h?.stale === true ? STALE_THRESHOLD : threshold);
}

/**
 * 去 AI 味（只改写 / 删 / 截短，不撤回）：返回 { text, changes }。
 * 改完变成空的（整段都是套话 / AI 自称）返回空字符串，调用方这轮就不发。
 */
export function deAi(input, { maxChars = 300, extra = [] } = {}) {
	const changes = new Set();
	let t = String(input ?? '');
	const before = t;
	// markdown
	t = t.replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
		.replace(/^\s{0,3}#{1,6}\s+/gm, '')
		.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1')
		.replace(/^\s*>\s?/gm, '')
		.replace(/^\s*[-*•]\s+/gm, '').replace(/^\s*\d{1,2}[.、)]\s+/gm, '')
		// 链接留着（分享视频要靠它），只去掉 markdown 壳
		.replace(/(?<!!)\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, txt, url) => (txt.trim() === url ? url : `${txt} ${url}`))
		.replace(/^\s*\|?\s*:?-{3,}.*$/gm, '')
		.replace(/^\s*\|(.+)\|\s*$/gm, (_, row) => row.split('|').map((c) => c.trim()).filter(Boolean).join('，'))
		.replace(/`([^`\n]+)`/g, '$1');
	if (t !== before) changes.add('markdown');
	// 动作描写：括号里的整个删；星号里的像动作就删，不像就只去掉星号
	{
		const next = t.replace(PAREN_RE, (m, inner) => (looksLikeAction(inner) ? '' : m))
			.replace(STAR_RE, (m, inner) => (looksLikeAction(inner) ? '' : inner));
		if (next !== t) {
			if (next.replace(STAR_RE, '$1') !== t.replace(STAR_RE, '$1')) changes.add('动作描写');
			else changes.add('markdown');
			t = next;
		}
	}
	for (const [re, label] of AI_PHRASES) {
		const next = t.replace(re, '');
		if (next !== t) { changes.add(label); t = next; }
	}
	for (const re of extraRegexps(extra)) {
		const next = t.replace(re, '');
		if (next !== t) { changes.add('自定义'); t = next; }
	}
	// 破折号当万能连接（一条里 ≥2 个）：换成逗号；只有一个的不动
	if ((t.match(/——/g) ?? []).length >= 2) {
		t = t.replace(/\s*——+\s*/g, '，');
		changes.add('破折号');
	}
	// 删完留下的标点残渣：开头的逗号、连着的逗号、逗号后面紧跟句末标点
	t = t.replace(/[，,]\s*(?=[，,。！？!?～~…])/g, '').replace(/[ \t]{2,}/g, ' ');
	const ordinals = t.match(ORDINAL_RE) ?? [];
	if (ordinals.length >= 2) {
		t = t.replace(ORDINAL_RE, (m, w) => m.slice(0, m.indexOf(w)));
		changes.add('首先其次');
	}
	t = t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^[，,、 \t]+/gm, '').trim();
	// 整段都是套话 / AI 自称：这条不发（调用方当成 [不回]）
	if (t.replace(/\s/g, '') === '') return { text: '', changes: [...changes, '整段都是套话'] };
	// 太长：按段累计，超了就截到最后一个句末
	const plain = (s) => [...s.replace(/^\s*\[语音\]\s*/gm, '')].length;
	if (plain(t) > maxChars) {
		const paras = t.split(/\n{2,}/);
		const out = [];
		let used = 0;
		for (const p of paras) {
			const n = plain(p);
			if (used + n <= maxChars) { out.push(p); used += n; continue; }
			const room = maxChars - used;
			if (room >= 20) {
				const cut = [...p].slice(0, room).join('');
				const m = cut.match(/^[\s\S]*[。！？!?～~…]/);
				const piece = m ? m[0] : '';
				if (piece.length >= 10) out.push(piece);
			}
			break;
		}
		if (out.length === 0) out.push([...paras[0]].slice(0, maxChars).join('').replace(/[，,、；;：:]?$/, '…'));
		t = out.join('\n\n');
		changes.add('太长截短');
	}
	return { text: t, changes: [...changes] };
}

// ───────────────────────── 拆成几条 ─────────────────────────

const OPENERS = { '「': '」', '『': '』', '“': '”', '‘': '’', '（': '）', '(': ')', '《': '》', '【': '】' };
const CLOSERS = new Set(Object.values(OPENERS));
const END_PUNCT = /[。！？!?～~…]/;

const DEEPSEEK_THEATRICAL_RE = /睡吧[，,\s]*我守着|我守着(?:呢|你)?|(?:你)?这话(?:是在|说得不轻|有点重|[，,]?\s*(?:我记下了|我认|你自己信吗))|行[，,\s]*这话我认|这事[，,\s]*我心里有数|这笔账[，,\s]*我记着|我听着(?:呢)?(?=[。！!～~\s]|$|[，,\s]*(?:你)?(?:往下|慢慢)?(?:讲|说))|这个问题[，,\s]*我先不接|(?:^|[，,。\s])(?:嗯[，,\s]*)?我认(?=[，,。！!\s]|$)/;
const WRITTEN_STYLE_RE = /不是[^，。！？!?\n]{1,18}[，,]?\s*而是|与其说是?[^，。！？!?\n]{1,16}[，,]?\s*不如说是?|某种程度上|从某种意义上|归根结底|不可否认|换句话说|值得一提的是|本质上来说|总而言之/;
const MD_LIST_LINE_RE = /^\s*(?:[-*•]|\d{1,2}[.、)])\s+/gm;
const MD_HEADING_RE = /^\s{0,3}#{1,6}\s+/m;

// ───────────────────────── 思考泄漏（推理过程混进正文） ─────────────────────────
// 群聊模型偶尔把没标签包裹的推理直接写进正文（真机：一次回复拆成三个气泡，
// 内容全是「他是在辩解 / 我需要理解时间线 / 我上一轮说…是在质疑」这类分析）。
// 只认三种高置信度形态，宁漏勿滥：正常聊天里的「我需要想想 / 我想理解你 / 他说得对」
// 都不许命中——误杀会把正常回复改没。
// 对话分析对象：分析/理清/确认只有指向「对话本身」时才算推理泄漏；
// 「分析这个报价」「理清这个思路」「确认他是不是到家了」都是日常话，不拦。
const META_OBJECT = '(?:(?:这|那)(?:段|条|个)?(?:对话|消息|聊天记录|记录|话|句)|时间线|上下文|语境|逻辑|来龙去脉|前因后果|局面|上一轮|(?:他|她|对方)(?:刚才)?(?:说的|的话|的意思|的意图|的立场|的动机|的?逻辑))';
const META_ANNOUNCE_RE = new RegExp(
	'(?:我(?:需要|得|要)(?:先)?(?:理解|理清|搞清|搞清楚|梳理|分析|确认)(?:一下)?' + META_OBJECT +
	'|我来(?:先)?(?:分析|梳理|理清|搞清|理解)(?:一下|下)?' + META_OBJECT +
	'|(?:让我|我来)(?:先)?(?:确认|核对)(?:一下)?' + META_OBJECT +
	')'
);
// 推理腔动词：只在这些词上才可能是「解释对方的话」；开玩笑 / 解释日常事 不算。
const INFERENCE_VERBS = '质疑|辩解|反驳|试探|暗示|施压|回避|装傻|狡辩|找补|圆场|揣测|推测';
// 强技术词：真泄漏里「模型 / 系统 / 空值」经常单独出现，保持单词命中。
// 日常高频词：引述人话时太常见（你这条消息 / 明天的对话 / 你这要求），
// 必须与「分析性标记」同现（这段对话 / 消息内容 / 前文逻辑…）才可疑。
const LEAK_CONTEXT_STRONG = '模型|系统|参数|配置|空值|字段|接口|训练|推理|生成';
const LEAK_CONTEXT_DAILY = '提示|回复|上下文|对话|消息|聊天记录|时间线|规则|要求|设定|指令';
const LEAK_ANALYTIC = '这段|那段|前文|上文|上面|前面|语境|逻辑|意图|动机|立场|表述|措辞|说法|原文|对话结构|消息内容|聊天内容|对话内容|上下文';
const COLON_LEAK = '[：:]\\s*(?=' +
	'[^。！？!?\\n]*?(?:' + LEAK_CONTEXT_STRONG + ')' +
	'|[^。！？!?\\n]*?(?:' + LEAK_CONTEXT_DAILY + ')[^。！？!?\\n]*?(?:' + LEAK_ANALYTIC + ')' +
	'|[^。！？!?\\n]*?(?:' + LEAK_ANALYTIC + ')[^。！？!?\\n]*?(?:' + LEAK_CONTEXT_DAILY + ')' +
	')';
const OTHER_EXPLAIN_RE = new RegExp(
	'(?:他|她|对方|用户)(?:这|那)?(?:话|说的)?[^。！？!?\\n]{0,6}?' +
	'(?:(?<![不没])是在(?:' + INFERENCE_VERBS + ')|(?<!不是在)在(?:' + INFERENCE_VERBS + '))' + COLON_LEAK +
	'|想表达(?:的)?是(?!什么|啥|哪|谁)[^。！？!?\\n]{2,}' +
	'|(?:现在|刚才|随后|于是|但|而)*\\s*(?:他|她|对方|用户)(?:现在|刚才|这|那|又|也|还|其实|就是)*(?:澄清|辩解|质疑|反驳|试探|暗示)道?' + COLON_LEAK
);
// 「用户的意思是…」是典型的模型分析腔（真人不会把对面叫「用户」）；
// 疑问（意思是什么）与评价性说法（用户的逻辑有点绕）不是复述诉求，不算。
const USER_EXPLAIN_RE = /用户(?:的)?(?:意思|意图)(?:是|就是)(?!什么|啥|哪|谁)/;
const QUOTE_EXPLAIN_RE = /(?:["“][^"”\n]{6,}["”]|[「『][^」』\n]{6,}[」』])[，,、]?\s*意思是(?!什么|啥|哪|\?|？)/;
const SELF_QUOTE_RE = /我(?:上|前)一?轮(?:说|讲|提到|问)[^。！？!?\n]{0,40}?(?:是指|意思是|意思就是|是在(?:质疑|解释|澄清|辩解|反驳|试探|暗示|抱怨))|我(?:刚才|刚刚|刚)(?:才)?(?:说|讲)[^。！？!?\n]{0,40}?(?:是指|意思是|意思就是|指的是)/;

/**
 * 判断一条正文是不是「分析腔 / 推理泄漏」元话语。
 * 纯函数、保守：命中任一高置信度形态即 true；拿不准时返回 false（漏掉的泄漏还有模型侧提示兜底）。
 * @param {string} input
 * @returns {boolean}
 */
export function hasReasoningLeak(input) {
	const s = String(input ?? '');
	if (s.trim() === '') return false;
	// 「用户的意思是…」只拦陈述语气；反问/追问（句尾 ？/吗/呢）是正常聊天。
	const questionEnd = /[？?]\s*$/.test(s) || /[吗呢]\s*[。！!]?\s*$/.test(s);
	return META_ANNOUNCE_RE.test(s) || OTHER_EXPLAIN_RE.test(s) || (!questionEnd && USER_EXPLAIN_RE.test(s)) || QUOTE_EXPLAIN_RE.test(s) || SELF_QUOTE_RE.test(s);
}

/** 高置信度检测：只在命中剧场腔、书面腔或结构化分点/破折号时触发二次口语改写（纯 AI 客套空包不触发，保留 [不回] 拦截）。 */
export function detectRewriteReasons(raw, deAiResult = null) {
	const s = String(raw ?? '').trim();
	if (s === '' || /^\s*\[(不回|沉默|skip)\]/i.test(s) || /^\[语音\]/.test(s)) return [];
	const reasons = [];
	if (DEEPSEEK_THEATRICAL_RE.test(s)) reasons.push('剧场腔');
	if (WRITTEN_STYLE_RE.test(s)) reasons.push('书面腔');
	if (MD_HEADING_RE.test(s) || (s.match(MD_LIST_LINE_RE) ?? []).length >= 2 ||
		deAiResult?.changes?.includes('首先其次') || deAiResult?.changes?.includes('破折号')) {
		reasons.push('结构化列表');
	}
	if (hasReasoningLeak(s)) reasons.push('思考泄漏');
	if (deAiResult?.text === '' && reasons.length === 0) return [];
	return reasons;
}

export function buildRewritePrompt({ raw, reasons = [], personaName = '鱼', anchor = '', maxChars = 300 }) {
	const who = String(personaName ?? '').trim() || '鱼';
	const hint = String(anchor ?? '').trim();
	const cap = Math.min(Math.max(40, Number(maxChars) || 300), 220);
	const leak = Array.isArray(reasons) && reasons.includes('思考泄漏');
	const lines = [
		`你是「${who}」${hint ? `（${hint}）` : ''}，正在 QQ 上跟熟人打字聊天。`,
		`下面这条草稿带了${reasons.length > 0 ? reasons.join('、') : 'AI 味'}，请把它改写成更像真人随口打字的话。`,
		'要求：',
		'- 保留原意、立场、事实，以及链接、![说明](路径) 图片和 [语音] 标记；',
		'- 去掉剧场腔和拿腔拿调（别说「睡吧，我守着」「这话我记下了」「这事我心里有数」「我听着」这类端着的话），能直说就直说；',
		'- 去掉「不是…而是…」「某种程度上」等书面连接词、markdown 分点列表、标题、加粗和括号动作描写；',
	];
	if (leak) lines.push('- 这条草稿是分析过程，不是要发出去的话：只提炼出真正要回对方的结论或反应，分析、复述、解释一律丢掉；提炼不出来就只输出空，什么都别写；');
	lines.push(`- 长度控制在 ${cap} 字以内，只输出改写后的回复正文，不要解释也不要加引号。`, '', `原草稿：\n${String(raw ?? '').trim()}`);
	return lines.join('\n');
}

/** 命中触发式二次口语改写：超时或失败时 fail-open 返回 null，由调用方退回原 deAi 结果。 */
export async function rewriteAiText(raw, { callLlm, reasons = [], personaName = '鱼', anchor = '', maxChars = 300, timeoutMs = 12000, extra = [] } = {}) {
	if (typeof callLlm !== 'function' || !Array.isArray(reasons) || reasons.length === 0) return null;
	const prompt = buildRewritePrompt({ raw, reasons, personaName, anchor, maxChars });
	const ac = new AbortController();
	let timer = null;
	try {
		const reply = await Promise.race([
			Promise.resolve(callLlm(prompt, { maxTokens: 1500, signal: ac.signal })),
			new Promise((_, reject) => {
				timer = setTimeout(() => { ac.abort(); reject(new Error('rewrite timeout')); }, timeoutMs);
				timer.unref?.();
			})
		]);
		if (reply == null) return null;
		const cleaned = String(reply).trim()
			.replace(/^(?:改写|重写|回复)[:：]\s*/, '')
			.replace(/^["“「](.*)["”」]$/s, '$1')
			.trim();
		if (cleaned === '' || /^\s*\[(不回|沉默|skip)\]/i.test(cleaned)) return null;
		const checked = deAi(cleaned, { maxChars, extra });
		if (checked.text.trim() === '' || [...checked.text].length > Math.max(maxChars, [...String(raw)].length * 2 + 40)) return null;
		return { text: checked.text, changes: checked.changes };
	} catch {
		return null;
	} finally {
		if (timer !== null) clearTimeout(timer);
	}
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const WORD_OR_CJK_RE = /[\u4e00-\u9fffA-Za-z0-9_]/;

function softenParagraph(p, random) {
	const chars = [...p];
	const parts = [];
	const commaSpots = [];
	let depth = 0; let ascii = false; let prevRun = 0;
	const nextNonSpace = (idx) => {
		for (let k = idx; k < chars.length; k++) if (chars[k] !== ' ' && chars[k] !== '\t') return chars[k];
		return '';
	};
	const prevNonSpace = () => {
		for (let k = parts.length - 1; k >= 0; k--) if (parts[k] !== ' ' && parts[k] !== '\t') return parts[k].slice(-1);
		return '';
	};
	for (let i = 0; i < chars.length; i++) {
		const c = chars[i];
		if (depth === 0 && !ascii) {
			const rest = chars.slice(i).join('');
			const keep = rest.match(/^(?:https?:\/\/\S+|!\[[^\]]*\]\([^)]*\))/);
			if (keep) {
				parts.push(keep[0]);
				i += [...keep[0]].length - 1;
				prevRun = 0;
				continue;
			}
		}
		if (c === '"') { ascii = !ascii; parts.push(c); prevRun = 0; continue; }
		if (OPENERS[c]) { depth++; parts.push(c); prevRun = 0; continue; }
		if (CLOSERS.has(c)) { depth = Math.max(0, depth - 1); parts.push(c); prevRun = 0; continue; }
		if (depth > 0 || ascii) { parts.push(c); continue; }
		if (c === '—' && chars[i + 1] === '—') {
			let j = i + 1;
			while (j + 1 < chars.length && chars[j + 1] === '—') j++;
			parts.push(random() < 0.5 ? ' ' : '，');
			i = j; prevRun = 0;
			continue;
		}
		if (c === '；') {
			parts.push(random() < 0.6 ? ' ' : '，');
			prevRun = 0;
			continue;
		}
		if (c === '，' && prevRun >= 3 && CJK_CHAR_RE.test(prevNonSpace()) && CJK_CHAR_RE.test(nextNonSpace(i + 1))) {
			commaSpots.push(parts.length);
			parts.push(c);
			prevRun = 0;
			continue;
		}
		parts.push(c);
		if (WORD_OR_CJK_RE.test(c)) prevRun++;
		else if (c !== ' ' && c !== '\t') prevRun = 0;
	}
	if (commaSpots.length >= 2) {
		for (const idx of commaSpots) if (random() < 0.4) parts[idx] = ' ';
	}
	return parts.join('').replace(/[ \t]{2,}/g, ' ').trim();
}

/** 书面标点柔化：单破折号、分号和部分句内逗号按概率转空格；引号/括号/链接/图片/[语音]/多行段不动。 */
export function softenPunctuation(input, { random = Math.random } = {}) {
	const raw = String(input ?? '');
	if (raw.trim() === '') return { text: raw, changed: false };
	const paras = raw.split(/\n{2,}/);
	const out = paras.map((p) => (/^\s*\[语音\]/.test(p) || p.includes('\n') ? p : softenParagraph(p, random))).join('\n\n');
	return { text: out, changed: out !== raw };
}

/** 一段话 → 句子的 [起, 止) 位置；引号 / 括号里不断。 */
function sentenceRanges(p) {
	const chars = [...p];
	const out = [];
	let start = 0; let depth = 0; let ascii = false;
	for (let i = 0; i < chars.length; i++) {
		const c = chars[i];
		if (c === '"') { ascii = !ascii; continue; }
		if (OPENERS[c]) { depth++; continue; }
		if (CLOSERS.has(c)) { depth = Math.max(0, depth - 1); continue; }
		if (depth > 0 || ascii || !END_PUNCT.test(c)) continue;
		let j = i;
		while (j + 1 < chars.length && END_PUNCT.test(chars[j + 1])) j++;
		out.push([start, j + 1]);
		start = j + 1; i = j;
	}
	if (chars.slice(start).join('').trim() !== '') out.push([start, chars.length]);
	return out.map(([a, b]) => chars.slice(a, b).join('').trim()).filter((x) => x !== '');
}

/** 去掉句尾单独的一个"。"（"。。。"、"…"、问号感叹号都留着）。 */
const dropDot = (s) => s.replace(/(?<![。.])。$/, '');

/**
 * QQ 单聊一条回复最多拆几条（#269）。发送端的段落上限也读它（`lib/gateway.js` 的 MAX_PARAGRAPHS）。
 *
 * 🔴 以前这个数是三处各写一个 5，其中两处咬死在一起：
 *      splitChat 的 `budget = maxTotal - paras.length` ⇒ 模型自己写满 5 段时 budget = 0
 *      ⇒ 段里的多句**一句都不拆**（#269 的截图就是 5 段 × 每段 2~3 句，一条没拆）；
 *      而发送端 `MAX_PARAGRAPHS = 5` 又会把拆出来的第 6 条 join 回去 ⇒ 就算拆了也白拆。
 *    QQ 上真人连发 6~8 条短句是常态，私聊 8 条不算刷屏。
 */
export const QQ_MAX_PARAGRAPHS = 8;

/**
 * QQ 群聊同一条回复最多拆几条。群里是多人语境，一次甩 8 条会把别人的话淹掉 ⇒ 沿用老的 5。
 * （`splitChat` 用它；发送端仍用 {@link QQ_MAX_PARAGRAPHS} 兜底，那是「模型自己写超了」的最后一闸。）
 */
export const QQ_GROUP_MAX_PARAGRAPHS = 5;

/**
 * 段数超过上限时的兜底：把**最靠后的一对相邻非语音段**用空格并成一条，直到不超上限。不丢内容。
 *
 * 🔴 #269 复查两条（这条兜底原来都带伤）：
 *   ① 以前用 `\n\n` 拼尾巴 —— 那等于**自己造出一个「多段黏在一条」的气泡**，正是用户抱怨的形状。
 *   ② `[语音]` 段只有在自己那段开头才认得出（`isVoice` 判的就是这个），
 *      被并进长段中间就变成字面上的「[语音]」文字、也不会合成语音 ⇒ 它永远单独成条。
 * 找不到可合并的一对（剩下的全是语音段）就不硬并 —— 宁可多发一条，也别造假「[语音]」。
 *
 * @param {string[]} paragraphs
 * @param {number} max 最多几条
 * @param {(p: string) => boolean} isVoice 这段是不是语音段
 * @returns {string[]} 合并后的副本（不改入参）
 */
export function collapseOverflowParagraphs(paragraphs, max, isVoice) {
	const out = [...paragraphs];
	while (out.length > max) {
		let at = -1;
		for (let i = out.length - 2; i >= 0; i--) {
			if (!isVoice(out[i]) && !isVoice(out[i + 1])) { at = i; break; }
		}
		if (at < 0) break;
		out.splice(at, 2, `${out[at]} ${out[at + 1]}`);
	}
	return out;
}

/**
 * 像打字的人那样一句一发（参考 MaiBot / AstrBot 的分段回复）：一段里好几句就按句末标点拆成几条，
 * 句尾的"。"去掉。引号 / 括号里不拆；[语音] 段、多行的段不拆；一段最多 maxPer 条、整条回复最多 maxTotal 条；
 * 相邻的句子随机并回去（越短越容易并），每次拆法不一样。返回 { text, changes }（段之间空一行）。
 *
 * ⚠️ `maxTotal` 是**总条数**上限（含模型自己排的段）：`budget = maxTotal - paras.length`。
 *    所以段数越多预算越少，模型自己写满上限时预算为 0、一条都拆不出来 —— 这是这个函数的硬约束
 *    （要拆更多就得抬上限，见 {@link QQ_MAX_PARAGRAPHS}），不是能靠分配算法绕过的。
 *
 * 🔴 但**预算怎么分**要讲究（#269 的复查）：以前是按文档顺序先到先得，于是
 *    「5 段里有 2 段是 3 句」这种形状会把预算全给前面几段，后面最长的那个反而一句不拆。
 *    现在按「一段里有几句」从多到少分配（最像一堵墙的先拆），**输出顺序仍按原文**。
 */
export function splitChat(input, { maxPer = 3, maxTotal = 5, random = Math.random } = {}) {
	const paras = String(input ?? '').split(/\n{2,}/).map((p) => p.trim()).filter((p) => p !== '');
	let budget = Math.max(0, maxTotal - paras.length); // 还能多出来几条
	/** 每段切出来的句子（`null` = 这段不拆：[语音] 段 / 多行的段有自己的分段语义）。 */
	const pieces = paras.map((p) => (/^\[语音\]/.test(p) || p.includes('\n') ? null : sentenceRanges(p)));
	// 先分配预算：句子越多的段越优先（它最像一堵墙），平手时保持原文顺序
	const order = pieces
		.map((parts, i) => ({ i, need: parts === null ? 0 : parts.length - 1 }))
		.filter((x) => x.need > 0)
		.sort((a, b) => (b.need - a.need) || (a.i - b.i));
	/** @type {Map<number, number>} 段下标 → 最多几条 */
	const limits = new Map();
	for (const { i, need } of order) {
		const give = Math.min(Math.min(need, maxPer - 1), budget);
		budget -= give;
		limits.set(i, 1 + give);
	}
	let splitCount = 0;
	const out = [];
	for (const [i, p] of paras.entries()) {
		const parts0 = pieces[i];
		// 🔴 [语音] 段 / 多行的段原样留着 —— **连句尾的「。」也不能去**（原来就是直接 push、
		//    不走 dropDot）。它们有自己的分段语义，改一个字符都可能让它不再被认成语音段。
		if (parts0 === null) { out.push(p); continue; }
		const limit = limits.get(i);
		let parts;
		if (limit === undefined) parts = [p];
		else {
			const len = [...p].length;
			const mergeChance = len < 12 ? 0.8 : len < 32 ? 0.4 : 0.3;
			const merged = [parts0[0]];
			for (const s of parts0.slice(1)) {
				if (random() < mergeChance) merged[merged.length - 1] += s;
				else merged.push(s);
			}
			// 太多：均匀并成 limit 组
			if (merged.length > limit) {
				const groups = [];
				let k = 0;
				for (let g = 0; g < limit; g++) {
					const size = Math.ceil((merged.length - k) / (limit - g));
					groups.push(merged.slice(k, k + size).join(''));
					k += size;
				}
				parts = groups;
			} else parts = merged;
		}
		if (parts.length > 1) splitCount += parts.length - 1;
		out.push(...parts.map(dropDot).filter((x) => x.trim() !== ''));
	}
	return { text: out.join('\n\n'), changes: splitCount > 0 ? [`拆成 ${out.length} 条`] : [] };
}

// ───────────────────────── 合并转发 ─────────────────────────

export const FORWARD_MARK = '【合并转发（暂时看不了）】';

/**
 * get_forward_msg 的返回（各家实现字段不一样）→ { lines, images }：
 *   lines 是 "昵称：内容" 几行（正文里的图段标成【图N】，N 对应 images 的 1 起始序号）；
 *   images 是展开一层内 image/mface 图段的 url/file（视频、语音仍只是占位符）。#540
 *   imgBase：调用方已有图片数（同一消息里多段转发共用编号）；maxImages 与入站图合计上限一致。
 */
export function forwardLines(data, { maxLines = 15, maxImages = 4, imgBase = 0 } = {}) {
	const list = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : Array.isArray(data?.message) ? data.message
		: Array.isArray(data?.content) ? data.content : [];
	const out = [];
	const images = [];
	let total = 0;
	for (const node of list) {
		const d = node?.type === 'node' ? node.data ?? {} : node ?? {};
		const raw = d.content ?? d.message;
		const segs = Array.isArray(raw) ? raw : typeof raw === 'string' ? [{ type: 'text', data: { text: raw } }] : [];
		const name = sanitizeName(String(d.sender?.card || d.sender?.nickname || d.nickname || d.name || d.sender?.user_id || d.user_id || ''), '某人');
		const parsed = segmentsToText(segs);
		let text = '';
		let ii = 0;
		for (const seg of segs) {
			// 图段单独编号，其余段照旧走 segmentsToText（保证图 N 与 images 的下标一一对应）
			const img = seg && (seg.type === 'image' || seg.type === 'mface') ? parsed.images[ii++] : null;
			if (img && (img.url || img.file) && out.length < maxLines && images.length < maxImages) {
				images.push(img);
				text += `【图${imgBase + images.length}】`;
			} else text += segmentsToText([seg]).text;
		}
		text = text.split(FORWARD_MARK).join('【合并转发】').replace(/\s+/g, ' ').trim().slice(0, 80);
		if (text !== '') {
			total += 1;
			if (out.length < maxLines) out.push(`${name}：${text}`);
		}
	}
	if (total > maxLines) out.push(`……（后面还有 ${total - maxLines} 条）`);
	return { lines: out, images };
}

// ───────────────────────── 群设定 / 冷热 ─────────────────────────

const NOTES_KEY = 'group.notes';
export function groupNotes(db) { return getKv(db, NOTES_KEY, {}) ?? {}; }
function groupNote(db, groupId) { return String(groupNotes(db)[String(groupId)]?.text ?? ''); }
export function setGroupNote(db, groupId, text, now = Date.now()) {
	const all = groupNotes(db);
	const t = String(text ?? '').trim().slice(0, 500);
	if (t === '') delete all[String(groupId)]; else all[String(groupId)] = { text: t, updatedAt: now };
	setKv(db, NOTES_KEY, all);
	return t;
}

/** 群里的冷热：最近一段时间的条数 / 人数 + 她上次说话的时间。 */
export class GroupHeat {
	constructor() { this.msgs = new Map(); }
	observe(channelId, userId, now = Date.now()) {
		const list = (this.msgs.get(channelId) ?? []).filter((x) => now - x.t < 15 * 60_000);
		list.push({ t: now, u: String(userId) });
		this.msgs.set(channelId, list.slice(-200));
	}
	state(channelId, cfg, lastSpoke = 0, now = Date.now()) {
		const list = (this.msgs.get(channelId) ?? []).filter((x) => now - x.t < cfg.windowSec * 1000);
		const speakers = new Set(list.map((x) => x.u)).size;
		const base = { count: list.length, speakers };
		const since = lastSpoke > 0 ? now - lastSpoke : Infinity;
		if (cfg.coolMinutes > 0 && since < cfg.coolMinutes * 60_000) {
			return { ...base, state: 'cooling', label: '刚说过话，冷却中', factor: r2(0.2 + 0.8 * since / (cfg.coolMinutes * 60_000)) };
		}
		if (list.length >= cfg.hotCount && speakers >= cfg.hotSpeakers) return { ...base, state: 'hot', label: '群里正热闹', factor: cfg.boost };
		return { ...base, state: 'diving', label: list.length === 0 ? '群里没人说话' : '潜水中', factor: 1 };
	}
}

// ───────────────────────── 按聊天选模型 ─────────────────────────

function cleanSel(v, { allowEffortOnly = false } = {}) {
	if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
	const provider = String(v.provider ?? '').trim().slice(0, 100);
	const model = String(v.model ?? '').trim().slice(0, 200);
	const reasoningEffort = typeof v.reasoningEffort === 'string' ? v.reasoningEffort.trim().slice(0, 100) : '';
	const hasModel = provider !== '' && model !== '';
	if (hasModel) {
		return reasoningEffort !== '' ? { provider, model, reasoningEffort } : { provider, model };
	}
	return allowEffortOnly && reasoningEffort !== '' ? { reasoningEffort } : null;
}

export function chatModelsConfig(raw) {
	const seen = new Set();
	const overrides = [];
	for (const o of Array.isArray(raw?.overrides) ? raw.overrides : []) {
		const channelId = String(o?.channelId ?? '').trim().slice(0, 120);
		const sel = cleanSel(o);
		if (!CHANNEL_ID_RE.test(channelId) || sel === null || seen.has(channelId)) continue;
		seen.add(channelId);
		overrides.push({ channelId, ...sel });
	}
	return {
		private: cleanSel(raw?.private, { allowEffortOnly: true }),
		group: cleanSel(raw?.group, { allowEffortOnly: true }),
		overrides: overrides.slice(0, 200)
	};
}

/**
 * 这个聊天用哪个模型：单独指定的 → 私聊 / 群聊默认 → null（= 跟 DSH 默认）；提供方已经没了的跳过。
 * 单个聊天覆盖未显式指定思考强度时，仅在与有效默认模型完全相同时继承默认思考强度，避免跨模型误传不兼容档位。
 *
 * @param {object} raw 配置
 * @param {string} channelId
 * @param {object} [opts]
 * @param {(provider: string) => boolean} [opts.known] 这个提供方还在不在。
 *   ⚠️ 别只写 `= () => true` —— 零参默认值会让 TS 推断成「不接受参数」，
 *   下面 `known(s.provider)` 就报 TS2554（2026-11-28 实测）。
 * @param {{ provider?: string, model?: string, reasoningEffort?: string } | null} [opts.hostDefault] 宿主默认模型（仅用于解析「跟随 DSH 默认 + 思考强度」）。
 */
export function resolveChatModel(raw, channelId, { known = () => true, hostDefault = null } = {}) {
	const c = chatModelsConfig(raw);
	const isGroup = isGroupChannelId(channelId);
	const def = isGroup ? c.group : c.private;
	const defFrom = isGroup ? 'group' : 'private';
	const host = hostDefault && typeof hostDefault.provider === 'string' && hostDefault.provider !== '' && typeof hostDefault.model === 'string' && hostDefault.model !== ''
		? hostDefault
		: null;
	const defTarget = def
		? (def.provider && def.model
			? (known(def.provider) ? { provider: def.provider, model: def.model, ...(def.reasoningEffort ? { reasoningEffort: def.reasoningEffort } : {}), from: defFrom } : null)
			: (def.reasoningEffort && host && known(host.provider)
				? { provider: host.provider, model: host.model, reasoningEffort: def.reasoningEffort, from: defFrom }
				: null))
		: null;
	const o = c.overrides.find((x) => x.channelId === channelId);
	if (o && known(o.provider)) {
		const sameAsDef = Boolean(defTarget?.reasoningEffort && defTarget.provider === o.provider && defTarget.model === o.model);
		const effort = o.reasoningEffort || (sameAsDef ? defTarget.reasoningEffort : '');
		return {
			provider: o.provider,
			model: o.model,
			...(effort !== '' ? { reasoningEffort: effort } : {}),
			from: 'chat'
		};
	}
	return defTarget;
}

// ───────────────────────── 每轮判断心情（默认关）─────────────────────────

const MOODS = ['开心', '感动', '想念', '担心', '委屈', '生气', '失落'];

/** 日记兜底：JSON 坏得修不好 / 被截断时，把 diary 字段的正文直接抠出来；完全没 JSON 就当整段是日记。 */
function looseDiary(text) {
	const raw = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').replace(/```(?:json)?/gi, '').trim();
	const m = raw.match(/"diary"\s*:\s*"([\s\S]*?)(?:"\s*,\s*"topics"|"\s*\}|$)/);
	if (m) return m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim();
	if (!/[{}]/.test(raw) && [...raw].length >= 20) return raw;
	return '';
}

/** 一句话之后她对这个人的情绪有没有明显变化（模型给把握，低于门槛不改）。 */
export function makeMoodJudge({ db, clock, callLlm, getConfig, personaName, recentLines, note }) {
	return async function judge(ownerId, who, text, channelId) {
		const cfg = behaviorConfig(getConfig().behavior).turnMood;
		const t = String(text ?? '').trim();
		if (!cfg.enabled || !ownerId || t === '' || [...t].length < 2) return null;
		const now = clock.now();
		const cur = getMood(db, ownerId, now);
		const prompt = `你是${personaName()}。判断你读完${who}这句话之后，你对${who}的情绪有没有明显变化。\n` +
			`你之前对${who}的情绪：${cur?.label ?? '平静'}\n` +
			`最近的聊天：\n${(recentLines?.(channelId) ?? []).join('\n') || '（没有）'}\n这句：${who}：${t.slice(0, 300)}\n` +
			`只输出 JSON：{"mood":"${MOODS.join('/')}/平静","intensity":1到3,"confidence":0到1,"reason":"十个字以内"}。` +
			'普通闲聊、没有明显变化就填平静、confidence 给低。';
		const parsed = parseJson(await callLlm(prompt, { feature: 'mood' }));
		if (!parsed) return null;
		const label = String(parsed.mood ?? '').trim();
		const confidence = Number(parsed.confidence) || 0;
		const out = { label, confidence, reason: String(parsed.reason ?? '').slice(0, 30), changed: false };
		if (!MOODS.includes(label) || confidence < cfg.minConfidence || label === cur?.label) return out;
		setMood(db, ownerId, { label, reason: out.reason, intensity: Number(parsed.intensity) || 2 }, now);
		out.changed = true;
		note?.('mood', { channelId, who, text: t, reason: `情绪变成「${label}」（把握 ${Math.round(confidence * 100)}%）${out.reason ? `：${out.reason}` : ''}` });
		return out;
	};
}

// ───────────────────────── 每日日记 ─────────────────────────

function dayOf(ms) {
	const d = new Date(ms + 8 * 3600_000);
	return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}

/** 每晚（虚拟时间过了设定的点）写一篇她自己的日记：记成"她自己"的私密记忆，顺便列出明天想跟谁聊什么。 */
export class DiaryWriter {
	constructor({ db, clock, worker, callLlm, getConfig, personaName, life, findOwnerByName, note, log, qzone, llmError }) {
		Object.assign(this, { db, clock, worker, callLlm, getConfig, personaName, life, findOwnerByName, note, qzone, llmError });
		this.lastFail = '';
		this.log = log ?? (() => {});
		this.timer = null;
		this.running = false;
		this.stopped = false;
		this.shownTopics = new Set();
	}

	start(everyMs = 5 * 60_000) {
		this.stopped = false;
		if (this.timer !== null) return;
		this.timer = setInterval(() => {
			void this.tick().catch((e) => {
				const msg = e instanceof Error ? e.message : String(e);
				if (msg !== this.lastTickError || Date.now() - (this.lastTickErrorAt ?? 0) > 3600_000) {
					this.lastTickError = msg; this.lastTickErrorAt = Date.now();
					this.log('warn', `[fish-soul] 日记任务失败：${msg}`);
				}
			});
		}, everyMs);
		this.timer.unref?.();
	}

	stop() { this.stopped = true; if (this.timer !== null) clearInterval(this.timer); this.timer = null; }

	cfg() { return behaviorConfig(this.getConfig().behavior).diary; }

	/** 今天的材料：日程、聊过的（小结）、她自己说过的、最近几篇日记（用于换角度）。 */
	material(date) {
		const start = Date.parse(`${date}T00:00:00+08:00`);
		const end = start + DAY;
		const db = this.db;
		const eps = db.prepare(`SELECT m.content, m.owner_id, m.channel, m.channel_id, p.display_name AS name,
			(SELECT cs.title FROM chat_session cs WHERE cs.channel_id = m.channel_id AND cs.title <> '' ORDER BY CASE WHEN cs.status = 'active' THEN 0 ELSE 1 END, cs.created_at DESC LIMIT 1) AS chat_title
			FROM memory m LEFT JOIN person p ON ('user:' || p.canonical_id) = m.owner_id
			WHERE m.character_id = 'feiyu' AND m.kind = 'episode' AND m.status = 'active' AND m.created_at >= ? AND m.created_at < ? AND (m.expires_at IS NULL OR m.expires_at > ?) ORDER BY m.created_at DESC LIMIT 20`).all(start, end, this.clock.now()).reverse();
		const self = db.prepare(`SELECT content FROM memory WHERE character_id = 'feiyu' AND owner_id = 'self' AND kind <> 'diary' AND status = 'active'
			AND created_at >= ? AND created_at < ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at LIMIT 10`).all(start, end, this.clock.now());
		const recent = db.prepare(`SELECT content FROM memory WHERE character_id = 'feiyu' AND owner_id = 'self' AND kind = 'diary' AND status = 'active'
			AND created_at < ? ORDER BY created_at DESC LIMIT 3`).all(start).map((x) => x.content.replace(/^[\d-]+ 的日记：/, '').replace(/\s+/g, ' ').slice(0, 120));
		const formatEpisode = (e) => {
			const oid = String(e.owner_id ?? '');
			const isGroup = oid.startsWith('group:') || isGroupSessionChannel(e.channel) || isGroupChannelId(e.channel_id);
			if (isGroup) return `[群聊${e.chat_title ? `·${e.chat_title}` : ''}] ${e.content}`;
			if (oid.startsWith('user:') && e.name) return `和${e.name}：${e.content}`;
			return `[对话] ${e.content}`;
		};
		// 日记只写真实发生的事：自走排程是虚拟计划不是经历，不进日记材料（2026-11-06 主人反馈）。
		return {
			episodes: eps.map(formatEpisode), self: self.map((s) => s.content), recent,
			// #217：今天真的跟她说过话的人（私聊小结的 owner 是人；群的 owner 是群，排除）。
			// 日记要让模型挑「想跟谁聊」，以前压根没给名单，模型只能编称呼（「主人」「某UP主」），
			// 和 display_name 永远对不上 ⇒ ownerId 恒为 null ⇒ 那一行永远注入不出来。
			people: [...new Map(eps
				.filter((e) => typeof e.owner_id === 'string' && e.owner_id.startsWith('user:') && e.name)
				.map((e) => [e.owner_id, { ownerId: e.owner_id, name: e.name }])).values()]
		};
	}

	/** 到点了就写（force = 设置页"现在写一篇"）。返回 { date, diary, topics } 或 null。 */
	async tick({ force = false, date: forcedDate = null } = {}) {
		if (this.stopped && !force) return null;
		const cfg = this.cfg();
		if (!force && !cfg.enabled) return null;
		const now = this.clock.now();
		// date：指定补写哪一天（YYYY-MM-DD），用来补写漏掉的日记；不给就是今天。
		const { date, hour } = forcedDate !== null && forcedDate !== ''
			? { date: String(forcedDate), hour: 24 }
			: dayOf(now);
		if (!force && (hour < cfg.hour || getKv(this.db, 'diary.last', '') === date)) return null;
		if (this.running) return null;
		const tries = Number(getKv(this.db, `diary.tries.${date}`, 0)) || 0;
		if (!force && tries >= 3) return null;
		this.running = true;
		try {
			const mat = this.material(date);
			if (!force && mat.episodes.length === 0 && mat.self.length === 0) { setKv(this.db, 'diary.last', date); return null; }
			setKv(this.db, `diary.tries.${date}`, tries + 1);
			const name = this.personaName();
			// 材料整块走 {{materials}}：条件分支（有就加、没有就不加）留在这里，
			// 提示词那段归用户（#263）。顺序与拼出来的文本和以前逐字一致 —— 见 prompts-diary 测试。
			const materials =
				(mat.recent.length ? `最近几篇旧日记（仅用于换角度和写法参考，不是今天发生的事，绝不能把里面的人名或事件当成今天的聊天）：\n${mat.recent.map((e) => `- ${e}`).join('\n')}\n` : '') +
				`今天聊过的：\n${mat.episodes.map((e) => `- ${e}`).join('\n') || '（没怎么聊天）'}\n` +
				(mat.self.length ? `今天自己的经历与动态（含刷到的视频等，属于她自己，不是别人分享的）：\n${mat.self.map((e) => `- ${e}`).join('\n')}\n` : '') +
				'今天实在平淡，日记就写一两句平淡本身也行，不要硬凑。\n' +
				(mat.people.length
					? `再想想明天想主动跟谁聊点什么（最多 3 条，没有就空）。只能挑今天真的跟你说过话的这些人：\n` +
						`${mat.people.map((p) => `- ${p.name}`).join('\n')}\n` +
						(mat.people.some((p) => p.ownerId === 'user:master') ? '上面第一个是你的主人。' : '') +
						'who 必须原样照抄上面的名字（连括号都不要加），不要自己编称呼。刷到的视频作者、群里没跟你说过话的路人都不算。\n'
					: '');
			const prompt = renderPrompt('diary', { name, date, materials }, { log: (lvl, msg) => this.log(lvl, msg) });
			const reply = await this.callLlm(prompt, { feature: 'diary', thinkFallback: true });
			if (this.stopped) return null;
			const parsed = parseJson(reply) ?? {};
			const diary = (String(parsed.diary ?? '').trim() || looseDiary(reply)).slice(0, 600);
			if (diary === '') {
				const why = reply == null || String(reply).trim() === ''
					? `模型没回${this.llmError?.() ? `：${this.llmError()}` : '（调用失败或回了空的，看看「写日记」用的模型）'}`
					: `模型回了，但不是要的格式：${String(reply).replace(/\s+/g, ' ').slice(0, 60)}`;
				this.lastFail = why;
				this.note?.('failed', { title: '日记', reason: `日记没写成（${why}）` });
				return null;
			}
			this.lastFail = '';
			insertMemory(this.db, this.worker, { ownerId: 'self', channel: 'self', channelId: '', kind: 'diary', content: `${date} 的日记：${diary}`, importance: 2, private: true }, now);
			const whoOwner = (who) => {
				// 引号 / 书名号 / 括号注解都剥掉：模型常写成「主人」「主人（我的主人）」。
				// S1：全角弯引号 “ ” ‘ ’ 和 【】 中文模型很爱用，不剥就认不出。
				const n = String(who ?? '')
					.replace(/^[「『"'“”‘’《【]+|[」』"'“”‘’》】]+$/g, '')
					.replace(/[（(][^（()）]*[)）]$/, '')
					.trim();
				if (n === '') return null;
				const hit = mat.people.find((p) => p.name === n);
				if (hit) return hit.ownerId;
				// #462：严格只认今天真的出现在私聊小结里的名单（mat.people）。
				// 此前「主人」特判和 findOwnerByName 全局回查会把没出现过的人（尤其是纯群聊日）认成 user:master。
				if (/^(主人|master)$/i.test(n)) {
					return mat.people.find((p) => p.ownerId === 'user:master')?.ownerId ?? null;
				}
				return null;
			};
			const parsedTopics = (Array.isArray(parsed.topics) ? parsed.topics : []).map((x) => ({
				who: String(x?.who ?? '').trim().slice(0, 24), topic: String(x?.topic ?? '').trim().slice(0, 80)
			})).filter((x) => x.topic !== '').map((x) => ({ ...x, ownerId: whoOwner(x.who) }));
			// 认不出人的不存：topicsFor 是按 ownerId 精确匹配的（`x.ownerId === ownerId`），
			// null 永远匹配不上任何人 ⇒ 存下来一次都注入不出来，只是面板里一条用不上的装饰
			// （#217 里 3 条有 2 条是刷到的视频作者）。
			// 配额在过滤之后再截：先截会把「认不出的」和「认得出的」一起砍，
			// 3 条垃圾就能把合法的那条挤掉，而这条已经丢掉就彻底没了。
			const topics = parsedTopics.filter((x) => x.ownerId !== null).slice(0, 3);
			const dropped = parsedTopics.length - topics.length;
			if (dropped > 0) this.log('info', `[fish-soul] 日记有 ${dropped} 条想聊的对象认不出是谁，没存`);
			setKv(this.db, 'diary.topics', { date, at: now, items: topics });
			this.shownTopics.clear();
			setKv(this.db, 'diary.last', date);
			this.note?.('diary', { title: '日记', reason: '写了今天的日记', text: diary });
			if (cfg.qzone && typeof this.qzone === 'function') {
				try { await this.qzone(diary); this.note?.('diary', { title: '日记', reason: '日记发到了 QQ 空间' }); } catch (error) {
					this.note?.('failed', { title: '日记', reason: `日记没发到 QQ 空间：${String(error instanceof Error ? error.message : error).slice(0, 60)}` });
				}
			}
			return { date, diary, topics };
		} finally {
			this.running = false;
		}
	}

	/** 昨晚（36 小时内）日记里想跟这个人聊的。 */
	topicsFor(ownerId, now = this.clock.now(), { skipShown = false } = {}) {
		const t = getKv(this.db, 'diary.topics', null);
		if (!t || !Array.isArray(t.items) || now - Number(t.at ?? 0) > 36 * 3600_000) return [];
		const dateKey = String(t.date ?? t.at ?? '');
		return t.items
			.filter((x) => x.ownerId === ownerId)
			.filter((x) => !skipShown || !this.shownTopics.has(`${dateKey}:${ownerId}:${x.topic}`))
			.map((x) => x.topic);
	}

	/** 标记这个人今日想聊的日记话题已在对话开场带过，避免同一话题每轮重复占位。 */
	markTopicsShown(ownerId, now = this.clock.now()) {
		const t = getKv(this.db, 'diary.topics', null);
		if (!t || !Array.isArray(t.items) || now - Number(t.at ?? 0) > 36 * 3600_000) return;
		const dateKey = String(t.date ?? t.at ?? '');
		for (const x of t.items) {
			if (x.ownerId === ownerId) this.shownTopics.add(`${dateKey}:${ownerId}:${x.topic}`);
		}
	}

	entries(n = 7) {
		return this.db.prepare(`SELECT id, content, created_at FROM memory WHERE character_id = 'feiyu' AND owner_id = 'self' AND kind = 'diary' AND status = 'active'
			ORDER BY created_at DESC LIMIT ?`).all(n).map((m) => ({ id: m.id, content: m.content, at: m.created_at }));
	}

	state() {
		return { config: this.cfg(), last: getKv(this.db, 'diary.last', '') || null, topics: getKv(this.db, 'diary.topics', null), entries: this.entries() };
	}
}

// ───────────────────────── 记忆调试器 / 上下文 ─────────────────────────

/** 输入一句话 + 一个人：会想起哪些（分数、排名），没想起来的为什么。 */
export async function debugRecall({ db, clock, embedder, embeddingCfg, config, ownerId, text, inGroup = false, channelId, includeHistory = false, timeRange = null, entity = null, allowDiary, rerankClient = null, rerankCfg = null }) {
	const query = String(text ?? '').trim().slice(0, 500);
	const now = clock.now();
	const trHist = typeof timeRange === 'string' && parseTemporalIntent(timeRange, now).historicalIntent;
	const effectiveIncludeHistory = Boolean(
		includeHistory || (config?.temporalEnabled !== false && parseTemporalIntent(query, now).historicalIntent) || trHist
	);
	let vec = null;
	let timeoutId = null;
	try {
		vec = await Promise.race([
			vectorRanks({ db, embedder, characterId: 'feiyu', ownerId, query, embeddingCfg, excludePrivate: inGroup, channelId, channelScope: config?.channelScope, now, includeHistory: effectiveIncludeHistory, allowDiary }).catch(() => null),
			new Promise((r) => { timeoutId = setTimeout(() => r(null), 6000); timeoutId.unref?.(); })
		]);
	} catch { vec = null; }
	finally { if (timeoutId !== null) clearTimeout(timeoutId); }
	const useRerank = Boolean((rerankCfg ?? config?.rerank)?.enabled);
	const res = useRerank
		? await recall({ db, embedder, clock, config, characterId: 'feiyu', ownerId, query, embeddingCfg, excludePrivate: inGroup, explain: true, channelId, includeHistory, timeRange, entity, allowDiary, rerankClient, rerankCfg, vec })
		: recallSync({ db, clock, config, characterId: 'feiyu', ownerId, query, vec, excludePrivate: inGroup, explain: true, channelId, includeHistory, timeRange, entity, allowDiary });
	const when = (list) => list.map((m) => ({ ...m, when: relTime(m.createdAt, now) }));
	return {
		query, inGroup, topK: res.topK, vector: res.vector,
		matchedEntities: res.matchedEntities ?? [],
		temporalIntent: res.temporalIntent ?? null,
		ftsUsed: Boolean(res.ftsUsed),
		rerankStatus: res.rerankStatus ?? 'disabled',
		recalled: when(res.recalled),
		others: when(res.others),
		excluded: excludedMemories(db, 'feiyu', ownerId, { inGroup, channelId, channelScope: config?.channelScope, allowDiary })
	};
}

/** 瞬态块里 v0.9 的几行：群设定、她现在的状态（心情 → 行为）、昨晚日记里想聊的。 */
/** 心情 / 今天的基调 → 人格卡里「不同心情下怎么说话」的哪一条 */
const MOOD_BUCKET = { 开心: '开心', 感动: '开心', 想念: '开心', 委屈: '低落', 失落: '低落', 担心: '低落', 生气: '生气' };
/**
 * 心情 / 今天的基调 → 人格卡里「不同心情下怎么说话」的哪一条。
 *
 * 🔴 先看有没有**同名那条**（用户在人格里写了「委屈：…」就用委屈那条），
 * 再回落到档位（委屈 → 低落）。以前只按档位查，写了「委屈：」的经验上等于没写。
 */
export function moodStyle(moods, p) {
	if (!moods) return '';
	const label = String(p?.mood ?? '').trim();
	const tone = String(p?.tone ?? '').trim();
	const k = (label && Object.hasOwn(moods, label) ? label : '')
		|| MOOD_BUCKET[label]
		|| (tone && Object.hasOwn(moods, tone) ? tone : '')
		|| MOOD_BUCKET[tone]
		|| (tone === '慵懒' ? '犯懒' : '');
	return k && moods[k] ? `你${k === '犯懒' ? '懒洋洋' : k}的时候一般：${moods[k]}` : '';
}

export const SPEECH_STYLE_LINE = '[说话方式] 像平时打字聊天：简短、口语，可以省略主语、可以倒装，一次说一两件事；能直说就直说（晚安、好、知道、不想聊、行），' +
	'别端着、别拿腔拿调或故意说得有分量，少用「这话/这事/这笔账/这个问题」起头或绕弯反问（如「睡吧，我守着」「这话我记下了」「这事我心里有数」「我听着，你往下讲」「你这话是在问自己吗」这类剧场腔）；' +
	'不滥用比喻、不讲大道理、不客套；别用括号或星号写动作神态（比如“（揉了揉眼睛）”），别用破折号、冒号、列点。';

export const REWRITE_NUDGE_LINE = '[上轮提醒] 上一条草稿语气偏端着或偏书面，这轮直接用大白话短句聊，别延续上一条的腔调。';

export function behaviorLines({ db, getConfig, session, known, tone, activeTone = '', now, diary, moods, includeStatic = true, diaryTopics = null }) {
	const out = [];
	const cfg = behaviorConfig(getConfig().behavior);
	const inQqGroup = session.channel === 'qq-group';
	const inGroup = isGroupSessionChannel(session.channel);
	if (inQqGroup && session.channelId) {
		const note = groupNote(db, session.channelId.slice(6));
		if (note) out.push(`[你在这个群（主人写的，只在这个群适用：你在群里是什么身份、站在什么位置说话，群里的气氛和忌讳）] ${note}`);
	}
	if (cfg.moodAffects && session.channel !== 'dsh') {
		const last = known[known.length - 1];
		const p = moodProfile({ tone, activeTone, mood: last ? getMood(db, last.ownerId, now) : null });
		const own = moodStyle(moods, p);
		if (p.hint) out.push(`[你现在的状态] ${p.hint}——体现在回复的快慢、长短和语气上，别直接说出来。${own ? `${own}。` : ''}${MOOD_STATE_GUARD}`);
	}
	// 去 AI 味：发出去以后再删只能删漏网的，先在提示里压一压（纯静态规则，外层可拆到 section 避免每轮通胀）
	if (includeStatic && cfg.outFilter.enabled && session.channel !== 'dsh') {
		out.push(SPEECH_STYLE_LINE);
	}
	if (session?.rewriteNudge) out.push(REWRITE_NUDGE_LINE);
	if (!inGroup && known.length === 1 && (Array.isArray(diaryTopics) || diary)) {
		const topics = Array.isArray(diaryTopics) ? diaryTopics : diary.topicsFor(known[0].ownerId, now);
		if (topics.length > 0) out.push(`[昨晚日记里想跟 ${known[0].displayName} 聊的] ${topics.join('；')}（合适就自然地提，不合适就算了）`);
	}
	return out;
}
