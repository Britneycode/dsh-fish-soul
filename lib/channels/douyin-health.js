/**
 * douyin-health.js —— 抖音页面自检（canary）、刷新自救、手动自检与只读回读核验（从 douyin.js 拆出）。
 * 依赖全部通过 ctx（DouyinChannel 实例）读取，既有方法名与打桩点保持不变。
 */
import { errText, normForVerify } from './douyin-pure.js';

/** #72：自检没过 → 刷新页面自救的冷却（页面真改版时别一直刷） */
const REFRESH_COOLDOWN_MS = 10 * 60_000;

/** 跑一次页面自检（不含自救）。 */
export async function canaryOnce(ctx) {
	try { await ctx.driver.ensurePanel?.(); } catch { /* 开不开得了都继续自检，自检自己会报 broken */ }
	try { return await ctx.driver.canary(); } catch (error) { return { ok: false, broken: ['canary'], error: errText(error) }; }
}

/**
 * #72：自检没过 ≠ 改版 —— 抖音页面放久了会被浏览器睡掉（白屏），
 * 刷新一下就认得回来了。所以先刷新自救一次，再决定要不要报「改版」。
 * @returns {Promise<{refreshed:boolean, skipped?:string, at:number}>}
 */
export async function recoverByRefresh(ctx) {
	const now = Date.now();
	if (typeof ctx.host?.refresh !== 'function') return { refreshed: false, skipped: 'no-refresh', at: now };
	if (now - ctx.lastRefreshAt < REFRESH_COOLDOWN_MS) return { refreshed: false, skipped: 'cooldown', at: now };
	ctx.lastRefreshAt = now;
	ctx.log('info', '[fish-soul] 抖音页面自检没过，刷新一次试试能不能救回来');
	let refreshed = false;
	try { refreshed = await ctx.host.refresh(); } catch (error) {
		ctx.log('warn', `[fish-soul] 刷新抖音页面失败：${errText(error)}`);
	}
	return { refreshed, at: now };
}

export async function runCanary(ctx) {
	ctx.lastCanaryAt = Date.now();
	let r = await ctx.canaryOnce();
	let recovered = null;
	if (!r?.ok) {
		const rec = await ctx.recoverByRefresh();
		if (rec.refreshed) {
			const again = await ctx.canaryOnce();
			recovered = { ...rec, ok: again?.ok === true };
			r = again;
		} else {
			recovered = { ...rec, ok: false };
		}
	}
	ctx.canaryReport = { ...r, at: Date.now(), recovered };
	if (r?.ok) {
		if (ctx.replyPaused) ctx.log('info', '[fish-soul] 抖音页面自检恢复正常，自动回复继续');
		ctx.replyPaused = false;
		ctx.notify('douyin.page', null);
	} else {
		ctx.replyPaused = true;
		ctx.log('warn', `[fish-soul] 抖音页面自检没过（${(r?.broken ?? []).join('、') || r?.error || '?'}），自动回复先停`);
		ctx.notify('douyin.page', '抖音网页好像改版了，鱼认不出私信页面，抖音自动回复先停了（设置页「抖音」里有自检报告，可以复制给开发者）');
	}
	return ctx.canaryReport;
}

/** 设置页手动自检（会打开私信面板）。 */
export async function selfCheck(ctx) {
	if (!ctx.host.running) return { ok: false, error: '抖音浏览器没在运行' };
	return await ctx.host.exclusive('自检', async () => {
		const loggedIn = await ctx.driver.checkLogin();
		const list = loggedIn ? await ctx.driver.list().catch((e) => ({ ok: false, error: errText(e) })) : { ok: false, error: '没登录' };
		const report = await ctx.runCanary();
		return { ok: report.ok === true && list.ok === true, loggedIn, list: { ok: list.ok, count: list.conversations?.length ?? 0, error: list.error ?? '' }, canary: report };
	}, { maxMs: 90_000 });
}

/**
 * 只读回读核验：发出后到会话里找「自己刚发的那条」。
 * @returns {Promise<{state:'found'|'absent'|'unknown', messageId?: string, reason?: string}>}
 */
export async function verifySent(ctx, name, convId = '', text = '', sinceMs = 0) {
	if (!ctx.host.running) return { state: 'unknown', reason: '抖音浏览器没在运行' };
	const target = normForVerify(text);
	if (target === '') return { state: 'unknown', reason: '正文归一化后为空，没法比对' };
	const expectConvId = String(convId ?? '').trim();
	const since = Number(sinceMs) || 0;
	try {
		const res = await ctx.host.exclusive('回读核验', () =>
			ctx.driver.read(String(name ?? ''), { expectConvId, ...(since > 0 ? { minCacheAt: since } : {}) }), { maxMs: 60_000 });
		if (!res?.ok) return { state: 'unknown', reason: '读会话失败：' + (res?.error || '未知') };
		const gotConvId = String(res.convId ?? '').trim();
		if (expectConvId !== '' && gotConvId !== expectConvId) {
			return { state: 'unknown', reason: '会话身份对不上，读到的是 ' + (gotConvId || '空') };
		}
		const mine = (res.messages ?? []).filter((m) => m.fromMe === true
			&& (since <= 0 || !(Number(m.time) > 0) || Number(m.time) >= since));
		const hit = mine.find((m) => {
			const t = normForVerify(m.text);
			return t !== '' && (t === target || t.includes(target) || target.includes(t));
		});
		if (hit) {
			const messageId = String(hit.seq ?? hit.messageId ?? hit.id ?? '').trim();
			return messageId !== '' ? { state: 'found', messageId } : { state: 'found' };
		}
		if ((res.messages ?? []).length === 0) {
			return { state: 'unknown', reason: '会话里一条消息都没读到（可能还没渲染），无法确认这条发没发出去' };
		}
		return { state: 'absent', reason: mine.length === 0 ? '会话里一条自己发的都没读到' : '自己发的消息里没有这条正文' };
	} catch (error) {
		return { state: 'unknown', reason: errText(error) };
	}
}
