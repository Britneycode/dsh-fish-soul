/**
 * douyin-read-identity.js —— 抖音私信「读」的**预算切分**与**身份归属**（#410）。
 *
 * 背景（issue #410）：
 *   抖音对**已经打开的会话**不发新的消息请求（见 vendor 桥 douyin-dm.mjs 里
 *   drainPushFrames 上方的注释）⇒ 接口路（protobuf）在这种会话上**注定空等**。
 *   而空等的代价是**把整轮读预算吃光** ⇒ readDM 之后没预算跑 DOM 路
 *   ⇒ 已打开的会话读不到任何新消息 ⇒ read-failed。
 *
 * 这个模块只提供两件事：
 *   ① 预算怎么切：接口路最多用一半，剩下的留给 DOM 路（DOM 路必须每次都跑）。
 *   ② DOM 路单独读到消息时，凭什么认它属于哪个会话 ——
 *      证据只有两条，**缺一不可**（与发送路径 sendDM 的同一套标准）：
 *        · 聊天区**标题栏**显示的名字 == 目标会话名（不是按列表位置猜的）；
 *        · 这个名字在会话列表里**只出现一次**（撞名可能认错人 ⇒ 不认）。
 *      认不出就返回空串 —— 调用方必须按「拿不到身份」处理，绝不猜。
 */

/** budgetSpent 预留的收尾余量（毫秒）。与 douyin-util.mjs 里 budgetSpent 的默认值一致。 */
export const READ_BUDGET_SAFETY_MS = 6000;

/** DOM 路至少分到这么久（毫秒）——「DOM 路必须每次都跑」的下限。 */
export const DOM_MIN_BUDGET_MS = 8000;

/**
 * 接口路的预算截止时间：最多用掉**一半**有效预算。
 *
 * 🔴 为什么（#410）：接口路在「会话已经打开」时注定空等，而空等的代价是吃光预算。
 *    以前预算被它吃光之后 readDM 直接 return，DOM 路一次都没跑。
 *    ⇒ 接口路只能拿一半，剩下的留给 DOM 路。
 *
 * @param {number} deadlineMs 整轮读的截止时间（绝对毫秒）；<=0 = 调用方没给预算
 * @param {() => number} [now] 当前时间（测试可注入假时钟）
 * @returns {number} 给接口路的截止时间；<=0 = 不限（老调用方行为不变）
 */
export function apiBudgetDeadline(deadlineMs, now = Date.now) {
	const d = Number(deadlineMs);
	if (!(d > 0)) return 0;                 // 没给预算 = 不限（老行为）
	const t = now();
	// 有效预算 = 截止时间 - 收尾余量（budgetSpent 里就是这么算的）
	const total = d - READ_BUDGET_SAFETY_MS - t;
	if (!(total > 0)) return t;             // 本来就没预算 ⇒ 立刻判耗尽（老行为）
	return t + READ_BUDGET_SAFETY_MS + Math.floor(total / 2);
}

/**
 * DOM 路的预算截止时间：至少分到 DOM_MIN_BUDGET_MS。
 *
 * 🔴 「DOM 路必须每次都跑」（vendor 桥 readDM 里的注释）。接口路拿一半，
 *    剩下的正常情况够 DOM 路用；这里再兜一个下限 —— 接口路超时/卡住时，
 *    DOM 路仍然能跑一次（哪怕只剩 8 秒），而不是被预算判定整个跳过。
 *
 * @param {number} deadlineMs 整轮读的截止时间（绝对毫秒）；<=0 = 调用方没给预算
 * @param {() => number} [now] 当前时间（测试可注入假时钟）
 * @returns {number} 给 DOM 路的截止时间；<=0 = 不限（老调用方行为不变）
 */
export function domBudgetDeadline(deadlineMs, now = Date.now) {
	const d = Number(deadlineMs);
	if (!(d > 0)) return 0;                 // 没给预算 = 不限（老行为）
	const t = now();
	return Math.max(d, t + READ_BUDGET_SAFETY_MS + DOM_MIN_BUDGET_MS);
}

/**
 * 聊天区标题栏 —— 当前打开的会话名。
 *
 * 🔴 只认标题栏（#398 的结论）：抖音当前版本不给会话列表的选中项加类名，
 *    列表位置也不是当前会话；聊天区标题栏才是当前打开的会话。
 *    侧边栏那个「消息」标题不算。
 *
 * ⚠️ 页面脚本里**刻意不用正则**：反斜杠在这条链路上很容易被转义吃掉，
 *    宁可多写两行判断，也别让一个「永远不匹配」的正则静默失效。
 */
const CHAT_TITLE_JS = `(() => {
  const isDigits = (s) => s.length > 0 && s.length <= 3 && [...s].every((c) => c >= '0' && c <= '9')
  const isClock = (s) => s.length === 5 && s[2] === ':' && isDigits(s.slice(0, 2)) && isDigits(s.slice(3, 5))
  const isNoise = (s) => {
    if (isDigits(s) || isClock(s)) return true
    if (s === '昨天' || s === '刚刚') return true
    if (s.endsWith('分钟前') || s.endsWith('小时前')) return isDigits(s.slice(0, s.length - 3))
    if (s.indexOf('月') > 0 && s.endsWith('日')) return true
    return false
  }
  const isSidebarTitle = (t) => {
    const s = String(t || '').trim()
    if (s === '消息') return true
    if (s.startsWith('消息(') && s.endsWith(')')) return true
    if (s.startsWith('消息（') && s.endsWith('）')) return true
    return false
  }
  const stripCount = (s) => {
    const t = String(s || '').trim()
    const cut = t.lastIndexOf('(')
    if (cut > 0 && t.endsWith(')')) {
      const inner = t.slice(cut + 1, -1).trim()
      if (inner.length > 0 && [...inner].every((c) => c >= '0' && c <= '9')) return t.slice(0, cut).trim()
    }
    return t
  }
  const ta = document.querySelector('textarea')
  const ce = [...document.querySelectorAll('[contenteditable="true"]')].filter((x) => x.getBoundingClientRect().width > 100)
  const inChat = Boolean((ta && ta.getBoundingClientRect().width > 100) || ce.length)
  if (!inChat) return { inChat: false, name: '' }
  const headerRoot = document.querySelector('.componentsEntrywrapper')
  const headerEls = headerRoot ? [...headerRoot.querySelectorAll(
    '[class*="StackLayoutStackChatHeaderuser"], [class*="StackLayoutStackChatHeadertitle"]',
  )] : []
  for (const el of headerEls) {
    const parts = String(el.innerText || '').split(String.fromCharCode(10)).map((s) => s.trim())
    const name = parts.find((s) => s && !isNoise(s) && !isSidebarTitle(s))
    if (name) return { inChat: true, name: stripCount(name) }
  }
  return { inChat: true, name: '' }
})()`;

/**
 * 当前打开的会话名（只看聊天区标题栏）。
 *
 * @param {object} browser
 * @returns {Promise<{inChat: boolean, name: string}>} 认不出名字时 name 为空串
 */
export async function chatTitleName(browser) {
	const r = await browser.eval(CHAT_TITLE_JS).catch(() => null);
	return { inChat: Boolean(r?.inChat), name: String(r?.name ?? '') };
}

/**
 * 会话列表里每个会话的**名字**（第一行）。
 *
 * 🔴 只取名字，不在页面里做比较 —— 规范化在 Node 侧做，
 *    与「标题栏 vs 目标名」用的是**同一套**规范化，两边才对得上。
 *
 * @param {object} browser
 * @returns {Promise<string[]>} 读不到就返回空数组
 */
export async function chatNameList(browser) {
	const script = `(() => {
	  const items = [...document.querySelectorAll('[data-e2e="conversation-item"]')]
	  return items.map((el) => (el.innerText || '').trim().split(String.fromCharCode(10))[0].trim())
	})()`;
	const list = await browser.eval(script).catch(() => null);
	return Array.isArray(list) ? list.map((x) => String(x ?? '')) : [];
}

/**
 * DOM 路单独读到消息时，认回它属于哪个会话。
 *
 * 证据（缺一不可）：
 *   ① 聊天区标题栏显示的名字 == 目标会话名（规范化后相等；不是按列表位置猜的）；
 *   ② 这个名字在会话列表里**只出现一次**（撞名不认）。
 *   另外调用方必须给出**已经验过的**会话 ID（expectConvId）——
 *   没有它就什么都证明不了，直接返回空串。
 *
 * @param {object} p
 * @param {object} p.browser
 * @param {string} p.uname 目标会话名
 * @param {string} p.expectConvId 调用方钉住的、已经验过的会话 ID
 * @param {(s: string) => string} [p.normalize] 名字规范化（默认用 vendor 的 normalizeChatName）
 * @returns {Promise<string>} 认得出返回会话 ID；认不出返回空串
 */
export async function domOnlyConvId({ browser, uname = '', expectConvId = '', normalize } = {}) {
	const want = String(expectConvId || '').trim();
	if (want === '') return '';
	const norm = typeof normalize === 'function' ? normalize : (s) => String(s == null ? '' : s).trim();
	const a = norm(await chatTitleName(browser).then((x) => x.name));
	const b = norm(uname);
	if (!a || !b || a !== b) return '';   // 标题栏不是这个会话（或认不出）⇒ 不认
	const list = await chatNameList(browser);
	let count = 0;
	for (const raw of list) if (norm(raw) === b) count += 1;
	return count === 1 ? want : '';      // 撞名 ⇒ 不认
}
