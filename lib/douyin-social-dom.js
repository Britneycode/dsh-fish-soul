/**
 * douyin-social-dom.js —— 抖音网页的**页面注入脚本**与选择器（纯常量，零业务依赖）。
 *
 * 为什么单独成文件（2026-11-30）：
 *   `lib/douyin-social.js` 有 1760 行，超过 `test/file-size-budget.json` 的 1500 行预算
 *   （已登记为待拆的存量债）。这个文件里前半部分全是「注入到页面里跑的 JS 字符串」，
 *   与业务逻辑零耦合 —— 抽出来是这次拆分里风险最小的一刀。
 *
 * 拆法照 `douyin-fastpath.js` 的先例：`douyin-social.js` 保留同名 re-export，
 * 既有 import 方（含测试）一行都不用改。
 *
 * ⚠️ 改这些字符串里的转义要格外小心：它们是**两层**转义的（模板字符串 → 页面 JS），
 *    比如 `\\d` 在页面里是 `\d`。改完必须真机跑一次，纯单测抓不到。
 */

export const SEL = {
	input: '.comment-input-inner-container',
	item: '[data-e2e="comment-item"]',
	stats: '.comment-item-stats-container',
	right: '.commentInput-right-ct',
	editor: '.public-DraftEditor-content[contenteditable="true"]',
	commentBtn: '[data-e2e="feed-comment-icon"]'
};

export const VERIFY_JS = String.raw`(() => {
  const t = document.body ? document.body.innerText : '';
  const sms = /接收短信验证码|获取验证码|请输入验证码/.test(t);
  const captcha = /滑块验证|安全验证|请完成验证|拖动滑块/.test(t);
  // 滑块常挂在独立 iframe（rc-verifycenter）里，body 文本一个字都不露（2026-11-15 真机踩过）
  const frame = [...document.querySelectorAll('iframe')].some((f) => /rc-verifycenter|verifycenter|captcha/i.test(String(f.src || '')));
  return sms || captcha || frame ? (sms ? 'sms' : 'captcha') : '';
})()`;

/**
 * 视频转码好没 —— 判据是 video 元素能播（有时长）且源在抖音自己的 CDN 上。
 *
 * ⚠️ 不能拿「上传中」文字消失当判据：实测那行字 180 秒都不消，可视频早转好了（2026-11-20 真机）。
 */
export const VIDEO_READY_JS = `(() => {
  const videos = [...document.querySelectorAll('video')];
  if (!videos.length) return { ok: false, duration: 0, src: '' };
  const cdnRe = /(?:video-cn\\.douyin\\.com|douyinvod\\.com|douyinpic\\.com|bytevcloudcdn\\.com|ixigua\\.com)/i;
  for (const v of videos) {
    const raw = Number(v.duration);
    const duration = Number.isFinite(raw) ? raw : 0;
    const src = String(v.currentSrc || v.src || '');
    if (duration > 0 && cdnRe.test(src)) return { ok: true, duration, src };
  }
  const v0 = videos[0];
  const raw = Number(v0.duration);
  return { ok: false, duration: Number.isFinite(raw) ? raw : 0, src: String(v0.currentSrc || v0.src || '') };
})()`;

/** 文字卡片（1080×1440 PNG，base64）。 */
function cardJs(text, foot, theme) {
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

/** 「我的」页的作品列表（新的在前）。 */
export const WORKS_JS = String.raw`(() => {
  const out = [];
  const scope = document.querySelector('[data-e2e="user-post-list"]') || document;
  for (const a of scope.querySelectorAll('a[href*="/video/"], a[href*="/note/"]')) {
    const m = String(a.getAttribute('href')).match(/\/(video|note)\/(\d{8,})/);
    if (!m || out.some((x) => x.id === m[2])) continue;
    const li = a.closest('li') || a;
    if (/置顶/.test(li.innerText || '') && out.length > 0) continue;
    out.push({ id: m[2], kind: m[1], title: (a.innerText || li.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60) });
  }
  return out;
})()`;

/** 评论区状态。box 必须是「可见」的（有布局尺寸）——note 页评论区默认折叠，
 *  容器在 DOM 里但 display:none，只判存在会把折叠态误判成「已打开」，
 *  于是 openWork 不点图标就返回 ok，后面 reply() 必然 NO_BOX（2026-11-06 实测）。 */
export const COMMENT_STATE_JS = `(() => {
  const box = document.querySelector('${SEL.input}');
  const r = box ? box.getBoundingClientRect() : null;
  return {
    box: Boolean(r && r.width > 0 && r.height > 0),
    inDom: Boolean(box),
    items: document.querySelectorAll('${SEL.item}').length,
    btn: Boolean(document.querySelector('${SEL.commentBtn}')),
    url: location.href
  };
})()`;

/** 编辑页上的「选择音乐 / 添加音乐」入口（页面有多个同名节点，取最后一个——真正可点的那颗；优先取其按钮容器并避免在视口内时不必要的滚动）。 */
export const MUSIC_ENTRY_JS = String.raw`(() => {
  const els = [...document.querySelectorAll('div, span, button')].filter((x) => x.children.length === 0 && /^(选择音乐|添加音乐)$/.test((x.innerText || '').trim()));
  const el = els[els.length - 1];
  if (!el) return null;
  const target = el.closest('[class*="preview-button"], button') || el;
  let r = target.getBoundingClientRect();
  if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) {
    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    r = target.getBoundingClientRect();
  }
  return r.width && r.height ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
})()`;

/** 只在可见音乐抽屉中读取歌卡；避免抓到预览区或其他面板里的文字。 */
export const MUSIC_DOM_JS = String.raw`
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const panel = [...document.querySelectorAll('.semi-sidesheet-content, [class*="music-collection-container"]')].find(el => visible(el) && (el.matches('[class*="music-collection-container"]') || el.querySelector('input[placeholder*="搜索"], [class*="music-collection-container"]')));
  // 一行 = 一个**外层歌卡**（不是内层左半，也不是右半的计数行）。
  // 真机结构：外层卡 → {内层左半(歌名), 右半(N万人使用 + 使用按钮)}。
  // 旧选择器把三层都当一行 ⇒ 20 首歌读成 60 行，两个后果：
  // ① 同一首歌被读两次（外层卡 + 内层左半都有 song-name）⇒ counts 恒为 2；
  // ② 右半没有 song-name ⇒ 回退读 innerText 首行 ⇒ 读出「N万人使用」，不是歌名。
  // 60 行还会被 MUSIC_ROWS_JS 的 slice(0,20) 截断 ⇒ 模型只看到 7 首歌 + 1 个计数行
  // （20 首里 13 首根本不可见）。
  const cardOf = (el) => {
    // 找**最外层**歌卡：真机结构是 外层卡 → {内层左半(歌名), 右半(计数 + 使用按钮)}，
    // 歌名和按钮分居两半，只有外层卡同时装着两者。
    // （从 song-name 往上第一个命中的是内层左半 —— 那里没有按钮。）
    // 只认「恰好含一个歌名」的层：抖音若在歌卡之上再加一层列表包裹层，
    // 那一层也带 card-container 类名，会把所有歌塌成一行。
    const songSel = '[class*="song-name"]';
    let found = null;
    for (let p = el; p && p !== panel; p = p.parentElement) {
      if (p.matches('[class*="card-container"], [class*="music-item"], [class*="song-item"], [class*="MusicItem"]')
        && p.querySelectorAll(songSel).length === 1) found = p;
    }
    return found || el;
  };
  const songNameEls = panel ? [...panel.querySelectorAll('[class*="song-name"]')].filter(visible) : [];
  const rows = [...new Set(songNameEls.map(cardOf))].filter(visible);
  const nameOf = (row) => ((row.querySelector('[class*="song-name"]')?.innerText || (row.innerText || '').split('\n')[0]) || '').trim();
`;
export const MUSIC_OPEN_JS = `(() => { ${MUSIC_DOM_JS} return Boolean(panel); })()`;
export const MUSIC_ROWS_JS = `(() => { ${MUSIC_DOM_JS}
  return rows.map(nameOf).map(s => String(s || '').trim()).filter(Boolean).slice(0, 20);
})()`;
export const MUSIC_TAB_JS = `(() => { ${MUSIC_DOM_JS}
  if (!panel) return false;
  const tab = [...panel.querySelectorAll('div, span, button')].find(x => x.children.length === 0 && (x.innerText || '').trim() === '推荐' && visible(x));
  if (tab) tab.click();
  return Boolean(tab);
})()`;

/** 评论区里的一级评论：作者 / 内容 / 是不是作者本人 / 能不能回。
 *  真实结构（2026-11-06 连真浏览器 dump 出来的）：
 *    div[data-e2e=comment-item]
 *      a[href*="/user/"]                        ← 昵称
 *      .comment-item-info-wrap                  ← 作者信息块（里面有 [data-e2e=video-comment-more] 的「...」按钮）
 *      .comment-item-info-wrap + 1（兄弟节点）   ← 评论正文
 *      .VAQA49VP                                ← 「3天前·浙江」
 *      .comment-item-stats-container            ← 「0 分享 回复」
 *  两条教训：① 整个 item 的 innerText 常常是**单行无换行**的，拆行取 rest[1] 取不到正文；
 *  ② [data-e2e=video-comment-more] 的文本就是「...」，换行布局时它会独占一行被当成正文 →
 *  19/20 条评论被读成「...」。所以正文改取「作者信息块的下一个兄弟节点」，拆行只做兜底。 */
export const LIST_COMMENTS_JS = `(() => [...document.querySelectorAll('${SEL.item}')].map((el, i) => {
  const lines = (el.innerText || '').split('\\n').map((s) => s.trim()).filter(Boolean);
  const stats = el.querySelector('${SEL.stats}');
  const canReply = Boolean(stats && [...stats.querySelectorAll('*')].some((x) => (x.innerText || '').trim() === '回复'));
  const infoWrap = el.querySelector('.comment-item-info-wrap')
    || (el.querySelector('[data-e2e="video-comment-more"]') || {}).parentElement
    || null;
  const nameLink = el.querySelector('a[href*="/user/"]');
  let author = nameLink ? (nameLink.innerText || '').trim() : '';
  // 正文 = 作者信息块的下一个兄弟节点（独立节点，不含「更多」按钮，也不含「展开」按钮）
  let content = infoWrap && infoWrap.nextElementSibling ? (infoWrap.nextElementSibling.innerText || '').trim() : '';
  const NOISE = (s) => s === '' || s === '...' || s === '···' || s === '…' || s === '作者' || s === '置顶' || s === '作者赞过';
  if (NOISE(content)) content = '';
  if (!content) {
    // 兜底：叶子节点里挑一段既不是作者名、也不是时间 / 按钮 / 纯数字的文本
    const cand = [...el.querySelectorAll('span, div, p')].filter((x) => x.children.length === 0)
      .map((x) => (x.innerText || '').trim())
      .filter((s) => !NOISE(s) && s !== author
        && !/^展开/.test(s) && !/^收起/.test(s)
        && !/^\\d+$/.test(s)
        && !/^(分享|回复|点赞|收藏|举报|关注)$/.test(s)
        && !/\\d+\\s*(天|小时|分钟|秒|周|月|年)前/.test(s)
        && !/·\\S+$/.test(s));
    content = cand[0] || '';
  }
  if (!author) author = (lines[0] || '').slice(0, 40);
  // 「作者」标记是 0 层叶子节点里文本恰为「作者」的那颗（不靠行号、不靠位置）
  const isAuthor = [...el.querySelectorAll('span, div, p')].some((x) => x.children.length === 0 && (x.innerText || '').trim() === '作者');
  return { i, author: author.slice(0, 40), content: content.slice(0, 300), isAuthor, canReply };
}))()`;
