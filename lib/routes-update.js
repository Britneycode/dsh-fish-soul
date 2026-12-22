/**
 * routes-update.js —— 版本与更新：
 *   GET  /update/state   当前版本、上次检查结果（不联网）
 *   POST /update/check   现在检查一次（npm → GitHub）
 *   POST /update/config  { autoCheck, channel } 自动检查开关 + 更新渠道
 *   POST /update/apply   一键更新到上次检查到的最新版（走宿主 plugin-manager，失败它自己回滚）
 */
import { CHANNELS, pluginVersion, installInfo } from './update-check.js';
import { applyUpdate, pluginManagerOf } from './self-update.js';

const BODY_MAX = 4 * 1024;

export async function handleUpdateRoute({ method, path, req, send, readBody, sameOrigin, deps }) {
	if (!path.startsWith('/update/')) return false;
	const { updater, saveConfig } = deps;
	const guard = () => { if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return false; } return true; };
	/** 当前渠道（updater 没起来时从配置读；读不到就是默认的 stable）。 */
	const channelOf = () => (deps.getConfig?.()?.update?.channel === 'preview' ? 'preview' : 'stable');
	// ⚠️ fallback 的字段集要和正常路径**完全一致**（少一个字段，面板就少一块东西）。
	//    这次修的就是「漏字段导致按钮消失」，同一个坑不能留半个。
	const fallback = () => ({
		ok: true, current: pluginVersion(), latest: null, hasUpdate: false, checkedAt: null,
		checking: false, autoCheck: true, channel: channelOf(), source: '', notes: '', notesUrl: '', publishedAt: null, error: '', command: '',
		noStable: false,
		canApply: pluginManagerOf(deps.ctx) !== null,
		installMode: installInfo().mode, installPath: installInfo().path
	});

	if (method === 'GET' && path === '/update/state') {
		if (!guard()) return true;
		send(200, updater ? { ...updater.state(), canApply: pluginManagerOf(deps.ctx) !== null } : fallback());
		return true;
	}
	if (method === 'POST' && path === '/update/apply') {
		if (!guard()) return true;
		if (!updater) { send(200, { ok: false, error: '更新检查没起来' }); return true; }
		const r = await applyUpdate({ ctx: deps.ctx, state: updater.state() });
		send(200, r.ok ? { ...updater.state(), ...r, canApply: true } : r);
		return true;
	}
	if (method === 'POST' && path === '/update/check') {
		if (!guard()) return true;
		if (!updater) { send(200, { ...fallback(), ok: false, error: '更新检查没起来' }); return true; }
		await updater.check();
		// ⚠️ 别漏 canApply：面板把整个响应换进 data，漏了它「一键更新」按钮就没了
		//    （点一下「检查更新」，按钮凭空消失 —— 主人会以为功能坏了）。
		send(200, { ...updater.state(), canApply: pluginManagerOf(deps.ctx) !== null });
		return true;
	}
	if (method === 'POST' && path === '/update/config') {
		if (!guard()) return true;
		let raw = '';
		try {
			raw = await readBody(req, null, BODY_MAX);
		} catch {
			send(413, { ok: false, error: '请求太大' });
			return true;
		}
		if (raw.length > BODY_MAX) { send(413, { ok: false, error: '请求太大' }); return true; }
		// 🔴 裸 JSON.parse 会把畸形请求体变成异常 ⇒ 宿主那边是 500，主人只看到「保存失败」，
		//    面板也不知道是自己点错了。仓库里 /prompts/save 早就是这个范式（routes-prompts.js）：
		//    解析失败回 400，把用户的错手变成「看得懂的提示」，别变成服务端的错。
		let b;
		try { b = JSON.parse(raw || '{}'); }
		catch (error) {
			const why = String(error instanceof Error ? error.message : error).slice(0, 120);
			send(400, { ok: false, error: `请求体不是合法 JSON：${why}` });
			return true;
		}
		// 合法 JSON 但不是对象（null / 数字 / 字符串）⇒ 下面的 'autoCheck' in b 会抛 TypeError
		//    ⇒ 同样在这里挡成 400，别让它变成 500。
		if (b === null || typeof b !== 'object') {
			send(400, { ok: false, error: '请求体要是一个 JSON 对象' });
			return true;
		}
		const hasAuto = 'autoCheck' in b;
		const hasChannel = 'channel' in b;
		if (hasAuto && typeof b.autoCheck !== 'boolean') { send(400, { ok: false, error: 'autoCheck 要是 true / false' }); return true; }
		if (hasChannel && !CHANNELS.includes(b.channel)) { send(400, { ok: false, error: `channel 要是 ${CHANNELS.join(' / ')}` }); return true; }
		if (!hasAuto && !hasChannel) { send(400, { ok: false, error: `autoCheck 要是 true / false；channel 要是 ${CHANNELS.join(' / ')}` }); return true; }
		const patch = {};
		if (hasAuto) patch.autoCheck = b.autoCheck;
		if (hasChannel) patch.channel = b.channel;
		await saveConfig({ update: patch });
		// ⚠️ 换渠道要立刻重查：不然面板还挂着**上一个渠道**的结果
		//    （preview 的新版提示挂在 stable 下 = 骗人）。
		if (updater && hasChannel) {
			// ⚠️ 后台重查、**不 await**：干等联网（8 秒超时）会把响应一起拖住，
			//    面板点了「切渠道」半天不动（真机反馈：切换渠道「要等一会才真正改动」）。
			//    ⇒ 存完立刻回包（checking=true ⇒ 面板显示「检查中」），
			//    查完的结果由面板现有的 60 秒轮询自己取，不用额外推送。
			updater.check().catch(() => { /* 后台重查失败不影响保存 */ });
		}
		else if (updater && hasAuto && b.autoCheck) {
			// ⚠️ 刚打开自动检查就查一次：否则那 30 秒的启动机会早就被 autoCheck=false 时烧掉了，
			//    打开开关后要等十几个小时才有下一次 —— 面板继续显示旧结果（正是要消灭的那种陈旧）。
			//    同一个毛病：干等联网（8 秒超时）会把响应一起拖住 ⇒ 一样放后台，响应立刻回。
			// ⚠️ 关掉自动检查不查（查了也没意义）。
			updater.check().catch(() => { /* 后台重查失败不影响保存 */ });
		}
		send(200, updater
			? { ...updater.state(), canApply: pluginManagerOf(deps.ctx) !== null }
			: { ...fallback(), ...patch });
		return true;
	}
	return false;
}
