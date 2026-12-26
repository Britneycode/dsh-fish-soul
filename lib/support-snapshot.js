/**
 * support-snapshot.js —— 「问客服」看的本机状态（脱敏） + /diagnose 那份自检。
 *
 * 为什么把 /diagnose 抽到这里：自检项和客服快照要的是同一份事实。复制粘贴两份必然漂移
 * （一处加了新项、另一处不知道），所以只有这一份实现，`/diagnose` 路由和快照都调它。
 *
 * 🔴 这里出去的每一个字都会进模型提示词、也会回到设置页面板 ⇒ **一个凭据都不能带**。
 *    只带「有没有填 / 填了几条 / 连没连上」这种布尔和计数：apiKey、accessToken、cookie、
 *    记忆正文、聊天原文、人格卡正文一律不进快照。最后还有一层 redactText 兜底
 *    （宿主错误信息偶尔会带 key 或带签名的 URL）。
 */
import { existsSync } from 'node:fs';
import { pluginVersion } from './update-check.js';
import { douyinSessionHealth } from './douyin-http.js';
import { describeHealth } from './session-health.js';
import { redactText } from './diag-log.js';
import { onboardingSteps } from './routes-v07.js';

/**
 * 一键自检的七项（只读：查不动的那一项标红并带原因，整个结果照常返回）。
 * 顺序和字段就是 /diagnose 的契约，别动。
 * @param {any} deps
 * @returns {{ key: string, label: string, ok: boolean, detail: string, hint?: string }[]}
 */
export function diagnoseItems(deps) {
	const cfg = deps.getConfig?.() ?? {};
	const items = [];
	const item = (key, label, ok, detail, hint) => items.push({ key, label, ok: ok === true, detail: String(detail ?? ''), ...(hint ? { hint } : {}) });
	// 插件版本
	const version = pluginVersion();
	item('version', '插件版本', version !== '0.0.0', version === '0.0.0' ? '读不到 package.json' : `v${version}`);
	// 通道连接（跟 /channels/state 同一份数据）
	const qqSt = deps.channel?.status?.() ?? null;
	const biliSt = deps.bili?.status?.() ?? null;
	const douyinSt = deps.douyin?.status?.() ?? null;
	const qqOn = cfg.qq?.enabled === true;
	const biliOn = cfg.bili?.enabled === true;
	const douyinOn = cfg.douyin?.enabled === true;
	// 🔴 抖音能不能用判 `connected`，**不是** `state`，也**不是** `running`。
	//    · `state` 是 **DouyinHost**.status() 的字段 ⇒ 在 Channel 上恒 undefined
	//      （以前判它 ⇒ 一直假红「抖音 没跑」）。
	//    · `running` 是**轮询循环**存活标志 ⇒ 浏览器崩了/被暂停它也还是 true
	//      （只改判 running ⇒ 变成一直假绿，问题从「看不出红」变「看不出坏」）。
	//    · `connected` = running && host.running && host.loggedIn ⇒ 语义和
	//      QQ 的 connected、B站的 loggedIn 对齐，是「真的能用」。
	//    · 暂停时 host.running 仍是 true（只是停了轮询）⇒ `connected` 看不出来，
	//      所以还要排掉 paused，否则「暂停」会被报成「在跑」。
	const douyinOk = douyinSt?.connected === true && douyinSt?.paused !== true;
	const chanOk = (!qqOn || qqSt?.connected === true) && (!biliOn || biliSt?.loggedIn === true) && (!douyinOn || douyinOk);
	// 没连上时把「卡在哪一步」说清楚 —— 只说「没跑」，人还得自己去翻日志。
	const douyinWhy = (() => {
		if (douyinOk) return '';
		const hostSt = deps.douyinHost?.status?.() ?? null;
		if (douyinSt?.running !== true) return '（轮询没启动）';
		if (douyinSt?.paused === true || hostSt?.paused === true) {
			const why = hostSt?.pausedWhy ?? '';
			return `（浏览器暂停了${why ? '：' + why : ''}）`;
		}
		if (hostSt?.state !== undefined && hostSt.state !== 'running') return `（浏览器没在跑：${hostSt.state}${hostSt.lastError ? '，' + hostSt.lastError : ''}）`;
		if (hostSt?.loggedIn !== true) return '（抖音没登录）';
		const why = String(douyinSt?.lastError ?? hostSt?.lastError ?? '');
		return why ? `（${why}）` : '';
	})();
	item('channels', '通道连接', chanOk, [
		qqOn ? (qqSt?.connected === true ? 'QQ 已连' : 'QQ 没连上') : 'QQ 没开',
		biliOn ? (biliSt?.loggedIn === true ? 'B站 已登录' : 'B站 没登录') : 'B站 没开',
		douyinOn ? (douyinOk ? '抖音 在跑' : `抖音 没跑${douyinWhy}`) : '抖音 没开'
	].join(' · '));
	// QQ 登录态（SnowLuma 连上没有、登的是哪个号）
	item('qq', 'QQ 登录态', qqSt?.connected === true, qqSt?.connected === true
		? `已登录 ${qqSt.nickname || qqSt.selfId || ''}${qqSt.friendCount != null ? ` · ${qqSt.friendCount} 位好友` : ''}`.trim()
		: (qqOn ? `没连上${qqSt?.lastError ? '：' + qqSt.lastError : ''}` : 'QQ 没开'));
	// 抖音登录态还剩多久（只读本地 cookie 文件里的 sid_guard，不联网不抓浏览器）
	//
	// 为什么值得单独一项：抖音掉登录的表现和「签名错了」「被风控」一模一样
	// （都是 status_code 8 / 空 body），查的时候分不清。sid_guard 自带签发时间，
	// 一眼就能看出是「登录快没了」还是「别的问题」。
	const dyHealth = douyinSessionHealth();
	const dyDesc = describeHealth(dyHealth, { warnHours: 24 });
	item('douyin-session', '抖音登录', dyDesc.ok, dyDesc.detail,
		dyHealth === null ? '没抓过 cookie，或者抖音还没登录过' : undefined);
	// 记忆条数
	try {
		const n = deps.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE status = 'active' AND valid_to IS NULL").get().n;
		item('memory', '记忆条数', true, `${n} 条`);
	} catch (error) {
		item('memory', '记忆条数', false, `查不到：${String(error instanceof Error ? error.message : error).slice(0, 80)}`);
	}
	// 今日次数（插嘴 / 主动开口）
	try {
		const today = new Date().toDateString();
		const interject = (deps.gateway?.decisions ?? []).filter((d) => d.kind === 'interject' && new Date(d.at).toDateString() === today).length;
		let proactive = 0;
		try { proactive = Number(deps.life?.stateSnapshot?.()?.today?.proactiveCount ?? 0); } catch { /* 无 */ }
		item('today', '今日次数', true, `插嘴 ${interject} 次 · 主动开口 ${proactive} 次`, '插嘴次数只统计本次启动后（动态缓冲最多 300 条）');
	} catch (error) {
		item('today', '今日次数', false, `查不到：${String(error instanceof Error ? error.message : error).slice(0, 80)}`);
	}
	// 补丁状态（插件包里的 cordis.patch.yml 在不在）
	const patchOk = existsSync(new URL('../cordis.patch.yml', import.meta.url));
	item('patch', '补丁状态', patchOk, patchOk ? 'cordis.patch.yml 在' : '没找到 cordis.patch.yml（插件可能没装全）');
	return items;
}

/** 模型能不能用（和首次引导里的 hasModel 同一判据）。 */
export function modelAvailable(deps) {
	const router = deps.llmRouter;
	if (!router) return false;
	try {
		if (typeof router.hostDefault === 'function' && router.hostDefault() !== null) return true;
		if (typeof router.providers === 'function' && router.providers().length > 0) return true;
	} catch { /* 服务没起来 = 不可用 */ }
	return false;
}

/**
 * 脱敏的当前状态摘要（给面板和模型看）。
 * 只有布尔 / 计数 / 已公开的版本号，没有任何凭据、记忆正文、聊天内容、人格正文。
 * @param {any} deps
 */
export function supportSnapshot(deps) {
	const cfg = deps.getConfig?.() ?? {};
	const qqCfg = cfg.qq ?? {};
	const qqSt = (() => { try { return deps.channel?.status?.() ?? null; } catch { return null; } })();
	const safe = (text, max = 180) => redactText(String(text ?? '')).replace(/\s+/g, ' ').trim().slice(0, max);
	const steps = (() => { try { return onboardingSteps(deps); } catch { return []; } })();
	const items = (() => { try { return diagnoseItems(deps); } catch { return []; } })();
	return {
		pluginVersion: pluginVersion(),
		nodeVersion: process.versions.node,
		platform: process.platform,
		model: {
			available: modelAvailable(deps),
			hostDefault: (() => { try { const d = deps.llmRouter?.hostDefault?.(); return d ? `${d.provider}/${d.model}` : ''; } catch { return ''; } })(),
			providerCount: (() => { try { return deps.llmRouter?.providers?.().length ?? 0; } catch { return 0; } })()
		},
		onboarding: {
			done: steps.filter((s) => s.done === true).length,
			total: steps.length,
			steps: steps.map((s) => ({ id: String(s.id), title: safe(s.title, 80), done: s.done === true, optional: s.optional === true }))
		},
		qq: {
			enabled: qqCfg.enabled === true,
			wsUrl: safe(qqCfg.wsUrl ?? '', 120),
			hasAccessToken: String(qqCfg.accessToken ?? '') !== '',
			masterQqFilled: String(cfg.masterQqUin ?? '') !== '',
			groupAllowCount: Array.isArray(qqCfg.groupAllowList) ? qqCfg.groupAllowList.length : 0,
			allGroups: qqCfg.allGroups === true,
			mentionOnly: qqCfg.mentionOnly === true,
			privateAllowCount: Array.isArray(qqCfg.privateAllowList) ? qqCfg.privateAllowList.length : 0,
			allFriends: qqCfg.allFriends === true,
			connected: qqSt?.connected === true,
			nickname: safe(qqSt?.nickname ?? '', 40),
			friendCount: Number.isFinite(Number(qqSt?.friendCount)) ? Number(qqSt.friendCount) : null,
			lastError: safe(qqSt?.lastError ?? '', 120)
		},
		bili: { enabled: cfg.bili?.enabled === true, loggedIn: (() => { try { return deps.bili?.status?.()?.loggedIn === true; } catch { return false; } })() },
		douyin: (() => {
			const st = deps.douyin?.status?.() ?? null;
			return { enabled: cfg.douyin?.enabled === true, connected: st?.connected === true, paused: st?.paused === true, running: st?.running === true };
		})(),
		diagnose: items.map((it) => ({ key: it.key, label: it.label, ok: it.ok, detail: safe(it.detail, 160) }))
	};
}

/** 把快照压成一段中文（进模型提示词用，人也能读）。 */
export function snapshotText(snapshot) {
	const s = snapshot ?? {};
	const lines = [];
	lines.push(`- 插件版本：v${s.pluginVersion ?? '未知'}；Node ${s.nodeVersion ?? '未知'}；平台 ${s.platform ?? '未知'}`);
	lines.push(`- 模型：${s.model?.available ? `可用${s.model.hostDefault ? `（DSH 默认 ${s.model.hostDefault}）` : ''}` : '不可用（DSH 里没配模型）'}`);
	const on = s.onboarding ?? {};
	lines.push(`- 首次引导：${on.done ?? 0}/${on.total ?? 0} 步完成${(on.steps ?? []).length > 0 ? ` —— ${(on.steps ?? []).map((x) => `${x.done ? '✓' : '✗'}${x.title}${x.optional ? '（可选）' : ''}`).join('；')}` : ''}`);
	const q = s.qq ?? {};
	lines.push(`- QQ 接入：${q.enabled ? '已打开' : '没打开'}；SnowLuma 地址 ${q.wsUrl || '（空）'}；访问令牌 ${q.hasAccessToken ? '已填' : '没填'}；` +
		`主人 QQ ${q.masterQqFilled ? '已填' : '没填'}；群白名单 ${q.groupAllowCount ?? 0} 个${q.allGroups ? '（或「所有群」已开）' : ''}；` +
		`私聊白名单 ${q.privateAllowCount ?? 0} 个${q.allFriends ? '（或「所有好友」已开）' : ''}；只回点名 ${q.mentionOnly ? '开' : '关'}`);
	lines.push(`- QQ 连接：${q.connected ? `已连上${q.nickname ? `（${q.nickname}）` : ''}${q.friendCount != null ? `，${q.friendCount} 位好友` : ''}` : `没连上${q.lastError ? `（${q.lastError}）` : ''}`}`);
	lines.push(`- B站：${s.bili?.enabled ? (s.bili.loggedIn ? '已登录' : '没登录') : '没开'}；抖音：${s.douyin?.enabled ? (s.douyin.connected ? '在跑' : `没跑${s.douyin.paused ? '（暂停了）' : ''}`) : '没开'}`);
	for (const it of s.diagnose ?? []) lines.push(`- 自检·${it.label}：${it.ok ? '正常' : '有问题'} —— ${it.detail}`);
	return lines.join('\n');
}
