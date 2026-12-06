/**
 * douyin-social-music.js —— 抖音「给作品配乐」的页面交互（从 douyin-social.js 抽出）。
 *
 * 为什么单独成文件（2026-11-30）：
 *   `lib/douyin-social.js` 1760 行超过 1500 行预算（test/file-size-budget.json 里
 *   登记为待拆的存量债）。上一刀抽走了页面注入脚本（douyin-social-dom.js），
 *   这一刀抽走配乐交互 —— 它只跟「打开抽屉 / 读歌卡 / 点使用 / 关抽屉」有关。
 *
 * 拆法照 `douyin-fastpath.js` 的先例：**注入依赖**（工具函数由调用方传进来），
 *   `douyin-social.js` 保留同名薄转发 —— 既有的打桩点一个都不用改。
 *
 * ⚠️ 这些函数里的 JS 字符串是**两层转义**的（模板字符串 → 页面代码），
 *    搬动时不要改动字符串内容；改完必须真机跑一次。
 */

import { sleep } from './time-util.js';
import { MUSIC_ENTRY_JS, MUSIC_OPEN_JS, MUSIC_ROWS_JS, MUSIC_TAB_JS, MUSIC_DOM_JS } from './douyin-social-dom.js';

export async function clickMusicEntry(inject, br, timing) {

	const { waitFor, realClick, findApplyButton, pointBelongsToCard, ensurePageAlive, PAGE_TIMING, VIDEO_LOCK_MARGIN_MS } = inject;
	const sel = await br.eval(MUSIC_ENTRY_JS, { timeoutMs: timing.evalTimeoutMs }).catch(() => null);
	if (!sel) return false;
	await br.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sel.x, y: sel.y }, br.sessionId).catch(() => {});
	await sleep(150);
	await realClick(br, sel.x, sel.y);
	await sleep(1200);
	return true;
}

/** 打开音乐面板，返回面板开了没。 */
export async function openMusicPanel(inject, br, timing) {

	const { waitFor, realClick, findApplyButton, pointBelongsToCard, ensurePageAlive, PAGE_TIMING, VIDEO_LOCK_MARGIN_MS } = inject;
	if (!await clickMusicEntry(inject, br, timing)) return false;
	const opened = await waitFor(() => br.eval(MUSIC_OPEN_JS, { timeoutMs: timing.evalTimeoutMs }).catch(() => false), { tries: 6, gapMs: 800, budgetMs: timing.waitBudgetMs });
	return opened === true;
}

/** 打开推荐列表并保持抽屉打开，模型选完后直接点击同一张卡片。 */
export async function grabRecommendedMusic(inject, br, timing) {

	const { waitFor, realClick, findApplyButton, pointBelongsToCard, ensurePageAlive, PAGE_TIMING, VIDEO_LOCK_MARGIN_MS } = inject;
	// 页面卡死时 eval 永远 pending，waitFor 会空等十几秒再报「没找到面板」（2026-11-15 真机）。
	// 先探活，死了就 reload 一次；还死就直接报原因，不在死页面上盲点。
	if (!await ensurePageAlive(br)) return { ok: false, error: '页面没响应（已尝试刷新一次），没找到或打开音乐面板' };
	if (!await openMusicPanel(inject, br, timing)) return { ok: false, error: '没找到或打开音乐面板' };
	await br.eval(MUSIC_TAB_JS, { timeoutMs: timing.evalTimeoutMs }).catch(() => false);
	const songs = await waitFor(async () => {
		const list = await br.eval(MUSIC_ROWS_JS, { timeoutMs: timing.evalTimeoutMs }).catch(() => []);
		return Array.isArray(list) && list.length ? list : null;
	}, { tries: 12, gapMs: 800, budgetMs: timing.waitBudgetMs });
	if (!songs) return { ok: false, error: '音乐面板没有加载出推荐歌曲' };
	const counts = {};
	for (const name of songs) counts[name] = (counts[name] ?? 0) + 1;
	return { ok: true, songs: [...new Set(songs)].slice(0, 10), counts };
}

/** 关掉音乐面板，避免失败后影响下一次操作。 */
export async function shutMusicPanel(inject, br, timing) {

	const { waitFor, realClick, findApplyButton, pointBelongsToCard, ensurePageAlive, PAGE_TIMING, VIDEO_LOCK_MARGIN_MS } = inject;
	if (!await br.eval(MUSIC_OPEN_JS, { timeoutMs: timing.evalTimeoutMs }).catch(() => false)) return;
	for (const type of ['keyDown', 'keyUp']) {
		await br.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, br.sessionId).catch(() => {});
	}
	await sleep(400);
	await br.eval(String.raw`(() => {
  const panel = [...document.querySelectorAll('.semi-sidesheet-content, [class*="music-collection-container"]')].find(x => { const r = x.getBoundingClientRect(); return r.width && r.height; });
  if (!panel) return true;
  const close = panel.closest('.semi-sidesheet')?.querySelector('.semi-sidesheet-close, [aria-label="close"]');
  if (close) close.click();
  return true;
})()`, { timeoutMs: timing.evalTimeoutMs }).catch(() => false);
}

/** 仅点击匹配歌曲卡片内的「使用」，并在编辑区确认歌名后才允许发布。
 *  allowDuplicate：推荐里同名卡不止一张时点第一张。编辑页仍要确认歌名，确认不了就不发布。 */
export async function pickNoteMusic(inject, br, music, { allowDuplicate = false, timing = inject.PAGE_TIMING } = {}) {

	const { waitFor, realClick, findApplyButton, pointBelongsToCard, ensurePageAlive, PAGE_TIMING, VIDEO_LOCK_MARGIN_MS } = inject;
	if (!music) return { ok: false, error: '模型没有选出推荐歌曲' };
	try {
		const card = await br.eval(`(() => { ${MUSIC_DOM_JS}
  const matches = rows.filter(row => nameOf(row) === ${JSON.stringify(music)});
  if (!matches.length) return { count: 0 };
  const target = matches.length === 1 || ${allowDuplicate ? 'true' : 'false'} ? matches[0] : null;
  if (!target) return { count: matches.length };
  target.scrollIntoView({ block: 'center' });
  const r = target.getBoundingClientRect();
  return { count: matches.length, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`, { timeoutMs: timing.evalTimeoutMs });
		if (!card?.count) return { ok: false, error: '选中的歌曲已不在推荐列表' };
		// 同名（剪辑版 / 合集版）不整单作废。点第一张，后面仍要编辑页确认歌名。
		if (card.count !== 1 && !allowDuplicate) return { ok: false, error: '推荐列表里有同名歌曲，无法确定选哪首' };
		await br.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: card.x, y: card.y }, br.sessionId);
		// 「使用」按钮按**语义**定位（role=button + name=使用），不靠抖音的构建哈希类名。
		// 按钮平时 visibility:hidden、不进无障碍树 —— 上面 hover 之后才出现，所以放在这里找。
		// ⚠️ findApplyButton 找不到时**必须返回 null**：waitFor 用 `if (v) return v` 判，
		//    返回 {ok:false} 是 truthy ⇒ 第一轮就返回、重试形同虚设 ⇒ hover 后按钮
		//    异步出现的那个竞态完全没被吸收（2026-11-20 独立审查实测：700ms 才出现时必挂）。
		const found = await waitFor(async () => {
			const r = await findApplyButton(br, timing, card);
			if (r.reason === 'read-failed') throw new Error(r.error); // 读失败要透出来，不能当「没找到」
			return r.ok ? r : null;
		}, { tries: 8, gapMs: 500, budgetMs: timing.waitBudgetMs });
		let btn = null;
		if (found?.ok) {
			// 逐个候选做归属校验：AX 命中的是整棵树，页面别处也可能有可见的「使用」。
			for (const c of found.candidates) {
				if (await pointBelongsToCard(br, c, music, timing)) { btn = c; break; }
			}
		}
		if (!btn) {
			// 兜底：直接在该歌卡 DOM 子树里找文本为「使用」的按钮或行内节点（防 AX 树漏掉或虚拟列表重排）
			const domBtn = await br.eval(`(() => { ${MUSIC_DOM_JS}
  const matches = rows.filter(row => nameOf(row) === ${JSON.stringify(music)});
  const target = matches.length === 1 || ${allowDuplicate ? 'true' : 'false'} ? matches[0] : null;
  if (!target) return null;
  const el = [...target.querySelectorAll('button, [role="button"], span, div')]
    .find(x => (x.innerText || x.textContent || '').trim() === '使用' && x.children.length <= 1);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : { x: card.x, y: card.y };
})()`, { timeoutMs: timing.evalTimeoutMs }).catch(() => null);
			if (domBtn) btn = domBtn;
		}
		if (!btn) return { ok: false, error: found?.ok ? '找到的「使用」按钮不在选中的那首歌上（页面结构变了？）' : '歌曲卡片悬停后没有出现使用按钮' };
		// 点击前再 hover 到按钮上：查询与点击之间可能已过几轮重试，按钮可能重新 hidden。
		// ⚠️ hover 与按下之间必须隔一帧：按钮靠 CSS :hover 从 visibility:hidden 变可见，
		//    紧接着按下会落在「刚变可见」的瞬间、事件不派发（实测：点了没反应且不报错）。
		await br.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: btn.x, y: btn.y }, br.sessionId).catch(() => {});
		await sleep(250);
		await realClick(br, btn.x, btn.y);
		if (btn.backendNodeId) {
			// 真机容错：getBoxModel 偶尔返回的是内层 span 偏移坐标（甚至超出了 400px 卡片右边界），
			// 或者窗口在后台时 mousePressed 没触发 React 合成 onClick —— 仅在抽屉仍开着时用该节点的 DOM click 补一道。
			await sleep(250);
			const stillOpen = await br.eval(MUSIC_OPEN_JS, { timeoutMs: timing.evalTimeoutMs }).catch(() => false);
			if (stillOpen) {
				const resolved = await br.send('DOM.resolveNode', { backendNodeId: btn.backendNodeId }, br.sessionId, timing.evalTimeoutMs).catch(() => null);
				const objectId = resolved?.object?.objectId;
				if (objectId) {
					await br.send('Runtime.callFunctionOn', {
						objectId,
						functionDeclaration: `function () { if (typeof this.click === 'function') this.click(); }`,
						returnByValue: true
					}, br.sessionId, timing.evalTimeoutMs).catch(() => {});
					await br.send('Runtime.releaseObject', { objectId }, br.sessionId, timing.evalTimeoutMs).catch(() => {});
				}
			}
		}
		const verified = await waitFor(() => br.eval(`(() => {
  const want = ${JSON.stringify(music)}.replace(/\\s+/g, '');
  const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const anchors = [...document.querySelectorAll('[class*="container-right"]')].filter(visible);
  for (const anchor of anchors) {
    if (anchor.closest('.semi-sidesheet, [class*="music-collection-container"]')) continue;
    let row = anchor;
    for (let i = 0; i < 4 && row; i++, row = row.parentElement) {
      if (row === document.body) break;
      // 这一层内部装着音乐面板 ⇒ 它的 innerText 含面板里的歌名，不能当证据，跳过。
      if (row.querySelector('.semi-sidesheet, [class*="music-collection-container"]')) continue;
      if (row.querySelector('[class*="preview"], [contenteditable="true"], input[placeholder*="标题"]')) break;
      const text = (row.innerText || '').trim();
      if (text.length <= 250 && text.replace(/\\s+/g, '').includes(want)) return true;
    }
  }
  const binders = [...document.querySelectorAll('[class*="music-binder"], [class*="music-text"]')].filter(visible);
  for (const b of binders) {
    if (b.closest('.semi-sidesheet, [class*="music-collection-container"]')) continue;
    const text = (b.innerText || '').trim();
    if (text.length <= 250 && text.replace(/\\s+/g, '').includes(want)) return true;
  }
  return false;
})()`, { timeoutMs: timing.evalTimeoutMs }).catch(() => false), { tries: 10, gapMs: 500, budgetMs: timing.waitBudgetMs });
		return verified ? { ok: true } : { ok: false, error: '已点击使用，但编辑页未确认显示歌名' };
	} catch (error) {
		return { ok: false, error: `配乐操作出错：${String(error?.message ?? error).slice(0, 80)}` };
	}
}

/** 真正的页面驱动（测试里换成假的）。全部都得在 host.exclusive 里调。
 *  timing：页面操作的时间上限（eval 单次超时 / waitFor 总预算），测试可以调小。 */
