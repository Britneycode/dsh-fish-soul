/**
 * douyin-social-pure.js —— 从 douyin-social.js 拆出的纯函数与常量（2026-12-03）。
 *
 * 时间预算表 / 心情主题 / 评论键 / 图片边界 / deadline 等不碰页面的部分。
 * 主文件保留 re-export，外部 import 路径不变。
 */
import { createHash } from 'node:crypto';
import { statSync, lstatSync, realpathSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { sleep } from './time-util.js';
import { isInside } from './gateway-util.js';

export const PAGE_TIMING = {
	evalTimeoutMs: 12_000,      // 单次 eval 的上限
	waitBudgetMs: 60_000,       // waitFor 的总预算
	// 🔴 下限不是拍脑袋：单次导航上限（browser.mjs 内写死 15000）
	//    + 导航后等待（最多 2500）+ settle 尾段（最多 5500）= 23000。
	//    给 15000 ⇒ 慢网（导航 >6.5s）时页面明明跳成功了，settle 却挤不进预算、
	//    被误判成「导航超时：settle 没睡完」（2026-11-22 看评论真机报错）。
	gotoTimeoutMs: 24_000,      // 单次导航的上限（含 settle，见上面推导）

	openWorkBudgetMs: 30_000,   // openWork 整操作的总预算
	replyBudgetMs: 30_000,      // reply 整操作的总预算
	// 转码单独给预算：视频传上去后要等抖音转码，实测 180 秒都还没转完。
	// 「上传中」那行字不消**不代表**没好，所以只能等 video 元素真能播。
	// 🔴 预算不能贴着观测到的最坏值：180 秒 == 实测最坏值 ⇒ 慢的日子必然
	//    TRANSCODE_TIMEOUT，而钱那时**已经花出去了**（重试要再生成一条 = 花两次钱）
	//    ⇒ 抬到 5 分钟，留一倍余量。
	transcodeBudgetMs: 300_000,
};

/**
 * 浏览器锁比转码预算多留的余量：从页面环节各自的最坏超时**推导**，不写死常量。
 *
 * 锁里除了转码，还有探活（≈11s）/ 导航 / 填表几次 eval / 发布确认 —— 每一段都有
 * 自己的超时上限，全部加总才是锁真正要扛的最坏耗时。写死一个数 = 改了上面某个
 * 超时忘了改这里 ⇒ 锁提前超时（exclusive 超时只报错**不放锁**，锁要等 fn 真 settle
 * ⇒ 后面所有页面操作排队，主人还以为视频没发出去）。
 */
export const VIDEO_LOCK_MARGIN_MS = PAGE_TIMING.gotoTimeoutMs + PAGE_TIMING.waitBudgetMs + 5 * PAGE_TIMING.evalTimeoutMs + 60_000;

/**
 * 整操作的总预算（终点）。
 *
 * 终点同时管三件事：单次 eval 的超时、轮次之间的等待、还要不要发起下一次 eval。
 * 只在轮次之间查时间是没用的 —— 页面卡死时 eval 自己就挂死（永不回包）。
 *
 * @param {number} totalMs 总预算（毫秒）
 */
export function deadline(totalMs) {
	const end = Date.now() + totalMs;
	const left = () => end - Date.now();
	return {
		left,
		/** 到点了没 */
		expired: () => left() <= 0,
		/** 这次 eval 给多少超时：不超过上限，也不越过终点 */
		timeoutFor: (cap) => Math.max(1, Math.min(cap, left())),
		/** 这次该等多久：不超过原时长，也不越过终点 */
		waitFor: (ms) => Math.max(0, Math.min(ms, left()))
	};
}

export const oneLine = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
export const errText = (e) => String(e instanceof Error ? e.message : e);

export const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * 评论图片只能取工作区 `_stickers/` 里的图。
 *
 * 路径是模型写的 = 不可信：`..` 能拼出工作区外的文件，软链接 / junction 能把
 * `_stickers/` 里的一项指到别处。所以边界收在**真实路径**上 ——
 * 目录、软链接/junction 逃逸、非图片格式、超大图一律不发（关掉，不抛）。
 *
 * 信任根本身也要先验：`_stickers` 必须是普通目录 —— 它自己是 junction / 软链接的话，
 * 真实路径整个落到工作区外，只拿 `realRoot` 去比是拦不住的。
 *
 * @param {string} rel `_stickers/xxx` 形状的相对路径
 * @param {string} root 工作区里的 `_stickers` 目录
 * @param {(level: string, msg: string) => void} log
 * @returns {string|null} 校验过的真实路径；不合格返回 null
 */
export function safeStickerImagePath(rel, root, log) {
	const deny = () => {
		log('warn', `[fish-soul] 抖音评论图片越界，已忽略：${rel}`);
		return null;
	};
	let rootStat;
	try { rootStat = lstatSync(root); } catch { return null; } // 没有 _stickers 目录 = 没有可发的图
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
		log('warn', `[fish-soul] 抖音评论图片根目录不可信（_stickers 不是普通目录），已拒绝：${rel}`);
		return null;
	}
	const abs = resolve(root, rel.slice('_stickers/'.length));
	if (!isInside(root, abs)) return deny();
	if (!IMAGE_EXT.has(extname(abs).toLowerCase())) return null;
	let realRoot, real;
	try {
		realRoot = realpathSync.native(root);
		real = realpathSync.native(abs);
	} catch { return null; }
	if (!isInside(realRoot, real)) return deny();
	try {
		const st = statSync(real);
		if (!st.isFile() || st.size > MAX_IMAGE_BYTES) return null;
	} catch { return null; }
	return real;
}

/** 文字卡片（1080×1440 PNG，base64）。 */
export function cardJs(text, foot, theme) {
	return `(async () => {
  const text = ${JSON.stringify(text)};
  const foot = ${JSON.stringify(foot)};
  const themes = [['#FFF6E5', '#5B4636'], ['#EAF4FF', '#2F4A66'], ['#F3EEFF', '#4A3A6B'], ['#EAF7EE', '#2F5A3E'], ['#FFEFF1', '#6B3A44']];
  const [bg, fg] = themes[${Number(theme) || 0} % themes.length];
  const W = 1080, H = 1440;
  const c = new OffscreenCanvas(W, H);
  const g = c.getContext('2d');
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  g.fillStyle = fg; g.textBaseline = 'top';
  const size = text.length > 80 ? 52 : text.length > 40 ? 62 : 76;
  const font = (px) => px + 'px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", sans-serif';
  g.font = font(size);
  const maxW = W - 200;
  const lines = [];
  for (const para of text.split('\\n')) {
    let cur = '';
    for (const ch of para) {
      if (g.measureText(cur + ch).width > maxW && cur !== '') { lines.push(cur); cur = ch; } else cur += ch;
    }
    lines.push(cur);
  }
  const lh = Math.round(size * 1.6);
  let y = Math.max(120, Math.round((H - lines.length * lh) / 2) - 40);
  for (const l of lines) { g.fillText(l, 100, y); y += lh; }
  g.globalAlpha = 0.55; g.font = font(34);
  g.fillText(foot, 100, H - 150);
  const blob = await c.convertToBlob({ type: 'image/png' });
  const u = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
})()`;
}

/** 心情 → cardJs themes 的下标（顺序：米黄暖 / 浅蓝丧 / 淡紫梦 / 浅绿清 / 粉甜）。 */
/** 构造视频视觉分镜扩写指令：把口语化抖音文案转为适合视频生成模型的画面描述。 */
export function videoVisualPromptInstruction(caption, { durationSec = 5, aspectRatio = '9:16' } = {}) {
	const clean = oneLine(caption, 200);
	return [
		'请把下面这条抖音短视频配文改写成一条用于 AI 视频生成模型的视觉画面提示词（中文，40～140 字）。',
		`参数参考：时长约 ${Number(durationSec) || 5} 秒，画幅 ${aspectRatio || '9:16'}。`,
		'要求：',
		'1. 具体描写画面主体、动作细节、环境场景、光线氛围、镜头景别与缓慢运镜，真实自然像随手拍的电影感短片；',
		'2. 忠实于原配文表达的情绪与内容，不要编造无关剧情；',
		'3. 明确避免字幕、文字叠加、水印、多格拼图；',
		'4. 只输出画面提示词正文，不要标题、不要引号、不要解释。',
		'',
		`原配文：${clean}`
	].join('\n');
}

/** 清洗模型返回的视觉分镜提示词；过短或无效时安全退回原配文。 */
export function parseVideoVisualPrompt(raw, fallbackText) {
	const fb = oneLine(fallbackText, 300);
	let s = String(raw ?? '').trim();
	s = s.replace(/^```[a-zA-Z]*\s*|\s*```$/g, '').trim();
	s = s.replace(/^(?:画面提示词|视频提示词|分镜提示词|提示词)[：:]\s*/i, '').trim();
	s = s.replace(/^["“「『]+|["”」』]+$/g, '').trim();
	s = oneLine(s, 300);
	if (s.length < 10 || /\[不发\]/.test(s)) return fb;
	return s;
}

export const MOOD_THEME = { warm: 0, blue: 1, dream: 2, fresh: 3, pink: 4 };
export const MOOD_LIST = 'warm 暖/治愈、blue 丧/低落、dream 梦幻/恍惚、fresh 清新/日常、pink 甜/开心';

/** 让模型给文案配心情，返回 {theme, reason}；解析不出来就随机一个主题，不耽误发布。 */
export function pickMoodTheme(raw, random = Math.random) {
	const fallback = { theme: Math.floor(random() * 5), reason: '' };
	const m = String(raw ?? '').match(/\{[^{}]*\}/s);
	if (!m) return fallback;
	let j;
	try { j = JSON.parse(m[0]); } catch { return fallback; }
	const mood = String(j?.mood ?? '').toLowerCase().trim();
	const theme = Object.hasOwn(MOOD_THEME, mood) ? MOOD_THEME[mood] : fallback.theme;
	return { theme, reason: String(j?.reason ?? '').trim().slice(0, 40) };
}

/** 从抖音推荐的歌里挑一首（只能挑列表里的，模型编的名字不算）；挑不出来返回 ''。 */
export function pickRecommendedSong(raw, songs) {
	const list = (Array.isArray(songs) ? songs : []).map((s) => String(s ?? '').trim()).filter(Boolean);
	if (!list.length) return '';
	const out = String(raw ?? '').trim().replace(/^["'「『\s]+|["'」』\s]+$/g, '');
	if (!out) return '';
	if (list.includes(out)) return out;
	// 兜底按歌单原顺序取第一个被包含的。原先按长度倒序会让带【】的长版本
	// 永远压过同名短版本，是「同一歌族反复命中」的一半原因（2026-12-09）。
	return list.find((s) => out.includes(s)) ?? '';
}

/**
 * 歌名 → 歌族键：把同一首歌的版本变体归到一族。
 *
 * 抖音推荐列表里同一首歌常同时挂多个变体（`【歌名】的原声`、`歌名（剪辑版）`、
 * `歌名慢慢来`）。不按家族去重的话，近期用过的歌会换个壳反复命中。
 *
 * `【】` 是装饰壳（保留里面的歌名）；`（）`/`()` 是版本后缀（连内容一起剥掉）。
 * 剥完为空（歌名本身就叫「原声」）或没有可剥的部分时，原样返回。
 *
 * @param {string} name 推荐列表里的原始歌名
 * @returns {string} 歌族键
 */
export function musicFamilyOf(name) {
	const original = String(name ?? '').trim();
	if (!original) return '';
	let s = original
		.replace(/[【】]/g, '')
		.replace(/\s*[（(][^（）()]*[）)]\s*/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	let prev;
	do {
		prev = s;
		s = s
			.replace(/[\s·:：\-—_/]+$/, '')
			.replace(/\s*(?:的\s*)?(?:合集热歌版|DJ混音版|剪辑版|氛围beat|原声|全曲|主歌|慢慢来)$/i, '')
			.replace(/[\s·:：\-—_/]+$/, '')
			.trim();
	} while (s !== prev);
	return s || original;
}

/**
 * 按近期用过的歌族过滤候选，避免同一首歌的变体反复中标。
 *
 * 过滤后为空必须回退完整列表：宁可重复，也不能让发布因为「全被过滤」失败。
 *
 * @param {string[]} songs 推荐歌单
 * @param {Set<string>|string[]} usedFamilies 近期用过的歌族键
 * @returns {string[]} 过滤后的歌单；全空时回退原歌单
 */
export function filterRecentMusicFamilies(songs, usedFamilies) {
	const list = (Array.isArray(songs) ? songs : []).map((s) => String(s ?? '').trim()).filter(Boolean);
	const used = usedFamilies instanceof Set ? usedFamilies : new Set(Array.isArray(usedFamilies) ? usedFamilies : []);
	if (!used.size) return list;
	const kept = list.filter((s) => !used.has(musicFamilyOf(s)));
	return kept.length ? kept : list;
}

/** 评论去重用的 id：作品 + 谁 + 说了什么。 */
export function commentKey(workId, author, content) {
	return `${workId}:${createHash('sha1').update(`${author}\n${content}`).digest('hex').slice(0, 16)}`;
}

/**
 * 评论去重 id：优先用评论自己的 cid（`作品:cid:xxx`），没有 cid 才落回文本哈希。
 *
 * 文本 key 的毛病：作者改了评论，正文变了 → key 变了 → 同一条评论被当成新的又回一遍
 * （在真实账号上回两遍）。cid 是抖音给的评论 id，不随正文变。
 *
 * @param {string} workId 作品 id
 * @param {string} cid 评论 id（没有就空串）
 * @param {string} author 作者昵称
 * @param {string} content 评论正文
 * @returns {string} 去重 id
 */
export function commentId(workId, cid, author, content) {
	const c = String(cid ?? '').trim();
	if (c !== '') return `${workId}:cid:${c}`;
	return commentKey(workId, author, content);
}

// ───────────── 页面脚本 ─────────────


export async function realClick(br, x, y, timeoutMs) {
	for (const type of ['mousePressed', 'mouseReleased']) {
		await br.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 }, br.sessionId, timeoutMs);
	}
}

/**
 * 找「使用」按钮，并用**引用**取它的几何。
 *
 * 为什么不继续用 `[class*="apply-btn"]`：那是抖音的构建哈希类名，改版就断。
 * 无障碍树里它叫 `button` / name=`使用`，是页面**语义**的一部分，稳得多。
 *
 * 两道保险：
 *  ① 元素可能已被页面换掉 —— `DOM.getBoxModel` 对失效引用**报错**，
 *     而 `getBoundingClientRect()` 会静默返回 0×0（以前就点过 (0,0)）。
 *  ② 拿不到语义节点 / 几何 ⇒ 明确返回「没找到」，由调用方报「没有出现使用按钮」。
 *
 * 真机依据（2026-11-20，创作者中心发布图文页）：hover 之后
 * `Accessibility.queryAXTree(root, {accessibleName:'使用', role:'button'})` 精确命中 1 个，
 * backendNodeId → getBoxModel 的几何与 getBoundingClientRect 一致。
 *
 * @returns {Promise<{ok:boolean, x?:number, y?:number}>}
 */
export async function findApplyButton(br, timing, hoverAt) {
	const sid = br.sessionId;
	// 每一轮都重新 hover：按钮靠 CSS :hover 才从 visibility:hidden 变可见，
	// 而 getBoxModel 对 hidden 元素照样返回几何 ⇒ 不 hover 就会「找到坐标但点空」。
	if (hoverAt) await br.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverAt.x, y: hoverAt.y }, sid).catch(() => {});
	// depth:0 —— 只要 root 的 nodeId；拉整棵 DOM 在 40 万节点的页面上要 5 秒 / 100MB。
	const doc = await br.send('DOM.getDocument', { depth: 0 }, sid, timing.evalTimeoutMs).catch(() => null);
	const rootId = doc?.root?.nodeId;
	if (!rootId) return { ok: false, reason: 'read-failed', error: '读不到页面根节点（CDP 无响应？）' };
	const q = await br.send('Accessibility.queryAXTree', { nodeId: rootId, accessibleName: '使用', role: 'button' }, sid, timing.evalTimeoutMs).catch(() => null);
	if (!q) return { ok: false, reason: 'read-failed', error: '无障碍树查询失败（CDP 无响应？）' };
	// ⚠️ 可能命中多个：页面别处也可能有可见的「使用」。全都要，交给调用方按归属筛。
	const nodes = (q.nodes || []).filter((n) => n.backendDOMNodeId);
	if (!nodes.length) return { ok: false, reason: 'not-found' };
	const candidates = [];
	for (const n of nodes) {
		const box = await br.send('DOM.getBoxModel', { backendNodeId: n.backendDOMNodeId }, sid, timing.evalTimeoutMs).catch(() => null);
		const quad = box?.model?.content;
		if (!quad || quad.length < 8) continue;
		const x = Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4);
		const y = Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4);
		if (x > 0 && y > 0) candidates.push({ x, y, backendNodeId: n.backendDOMNodeId });
	}
	return candidates.length ? { ok: true, candidates } : { ok: false, reason: 'not-found' };
}

/**
 * 这个按钮节点（或坐标上的元素），是不是落在「某个含该歌名的歌卡」里面？
 *
 * 为什么要这一步：AX 查询的范围是**整棵树**，命中的是 DOM 顺序第一个可见的「使用」。
 * 页面别处只要有一个可见的「使用」按钮，就会点到它 —— 而且后续歌名确认会失败，
 * 报出来的却是「已点击使用，但编辑页未确认显示歌名」，把错误指向了别处。
 * 旧代码用「在目标卡的子树里找按钮」天然避开了这件事，换成语义定位后必须显式补回来。
 *
 * 🔴 优先直接用 AX 节点的 `backendNodeId` 往上查祖先链：
 *    不用 `DOM.getNodeForLocation(x, y)` 去反查 —— 真机上音乐抽屉是 fixed 浮层，
 *    鼠标移开或 hover 抖动的一帧里按钮可能短暂变成 `visibility: hidden` / `pointer-events: none`，
 *    或者被子层盖住，`getNodeForLocation` 就会打穿到抽屉底板或背景层，误报「不在选中的那首歌上」。
 *
 * @returns {Promise<boolean>} 读失败也返回 false（宁可这次不发，也不点错）
 */
export async function pointBelongsToCard(br, cand, music, timing) {
	let backendNodeId = cand?.backendNodeId;
	if (!backendNodeId && Number.isFinite(cand?.x) && Number.isFinite(cand?.y)) {
		const hit = await br.send('DOM.getNodeForLocation', { x: cand.x, y: cand.y, includeUserAgentShadowDOM: false }, br.sessionId, timing.evalTimeoutMs).catch(() => null);
		backendNodeId = hit?.backendNodeId;
	}
	if (!backendNodeId) return false;
	// describeNode 拿不到父链，改用 Runtime 从该节点往上走。
	const resolved = await br.send('DOM.resolveNode', { backendNodeId }, br.sessionId, timing.evalTimeoutMs).catch(() => null);
	const objectId = resolved?.object?.objectId;
	if (!objectId) return false;
	try {
		const r = await br.send('Runtime.callFunctionOn', {
			objectId,
			functionDeclaration: `function (want) {
  const norm = (s) => String(s || '').replace(/\\s+/g, '');
  const target = norm(want);
  const songSel = '[class*="song-name"]';
  for (let p = this; p && p !== document.body; p = p.parentElement) {
    if (!p.querySelectorAll) continue;
    const names = p.querySelectorAll(songSel);
    if (names.length === 1) {
      const sn = names[0];
      const text = norm(sn.innerText || sn.textContent || '');
      if (text === target || (target.length >= 2 && text.includes(target))) return true;
    }
  }
  return false;
}`,
			arguments: [{ value: music }],
			returnByValue: true,
		}, br.sessionId, timing.evalTimeoutMs);
		return r?.result?.value === true;
	} catch {
		return false;
	} finally {
		await br.send('Runtime.releaseObject', { objectId }, br.sessionId, timing.evalTimeoutMs).catch(() => {});
	}
}
/** 预算到期的哨兵：区分「没等到」和「等到的是假值」。 */
const BUDGET_OUT = Symbol('budget-out');

/**
 * 等 fn 出结果，最长等 budgetMs。
 *
 * 🔴 预算必须**包住 fn 这一次调用** —— 页面 renderer 卡死时 fn 自己就挂死
 *    （Runtime.evaluate 永不回包），只在轮次之间查时间没用：
 *    配乐 6 轮 × 60 秒 = 锁被占 6 分钟（2026-11-15 巡检 P2）。
 *
 * @param {Function} fn 每轮调用一次；返回假值 / 抛错 = 还没等到
 * @param {object} opts
 * @param {number} opts.tries 最多试几轮
 * @param {number} opts.gapMs 两轮之间隔多久
 * @param {number} opts.budgetMs 总预算（毫秒）；到点直接返回 null（非正数 = 不等，直接返回 null）
 * @returns {Promise<any>} 等到的值；没等到返回 null
 */
export async function waitFor(fn, { tries = 10, gapMs = 1000, budgetMs = PAGE_TIMING.waitBudgetMs } = {}) {
	const end = Date.now() + budgetMs;
	for (let i = 0; i < tries; i++) {
		const left = end - Date.now();
		if (left <= 0) return null;
		let timer;
		const v = await Promise.race([
			fn().catch(() => null),
			new Promise((resolve) => { timer = setTimeout(() => resolve(BUDGET_OUT), left); timer.unref?.(); }),
		]).finally(() => clearTimeout(timer));
		if (v === BUDGET_OUT) return null;
		if (v) return v;
		const rest = end - Date.now();
		if (rest <= 0) return null;
		await sleep(Math.min(gapMs, rest));
	}
	return null;
}

/** 点编辑页上的「选择音乐」入口（真点，不是 JS click），返回点了没。 */
/** 页面活性检测（导出供测试）。renderer 卡死时 eval 会永远 pending，必须带超时竞速。
 *  不通就 reload 一次再试；还不通返回 false，调用方别再往死页面上发操作。
 *  （2026-11-15 真机实录：创作者中心页挂着验证码 iframe 后整页 hung 死，
 *  Runtime.evaluate / Page.navigate 全部无响应，配乐两次报错的根因。） */
