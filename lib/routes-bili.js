/**
 * routes-bili.js —— B站渠道设置、扫码/Cookie 登录、手动触发与分页记录路由（从 routes.js 拆出）。
 */
import { qrSvg } from './channels/qrcode.js';
import { clampReplyWindow } from './gateway-util.js';
import { readJsonBody } from './routes-body.js';

const QR_TTL_MS = 170_000;
const qrByDeps = new WeakMap();

/** 处理 `/channels/bili-config` 与 `/bili/*` 路由；未命中返回 false。 */
export async function handleBiliRoute({ method, path, url, req, send, readBody, sameOrigin, deps }) {
	const { db, getConfig, saveConfig, log, bili, biliClient, browser, biliSocial } = deps;
	const logger = log ?? (() => {});

	// ── 契约 14：B站设置（私信 / 刷视频；总开关变了就重启轮询）──
	if (method === 'POST' && path === '/channels/bili-config') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		const body = await readJsonBody(req, send, { readBodyImpl: readBody, log: logger });
		if (!body) return true;
		const cur = getConfig().bili ?? {};
		const digits = (list, label) => {
			const out = (Array.isArray(list) ? list : []).map((x) => String(x).trim()).filter(Boolean);
			if (!out.every((x) => /^\d{1,20}$/.test(x))) throw new Error(`${label}只能填数字 UID`);
			return out;
		};
		const masterUid = body.masterUid === undefined ? String(cur.masterUid ?? '') : String(body.masterUid).trim();
		if (masterUid !== '' && !/^\d{1,20}$/.test(masterUid)) { send(200, { ok: false, error: '主人 B站 UID 只能是数字' }); return true; }
		const links = body.links === undefined ? (cur.links ?? []) : (Array.isArray(body.links) ? body.links : [])
			.map((x) => String(x).trim()).filter(Boolean);
		if (!links.every((x) => /^\d{1,20}\s*[=:：]\s*\d{5,12}$/.test(x))) { send(200, { ok: false, error: '对应关系每行写成「B站UID=QQ号」' }); return true; }
		const clamp = (v, d, lo, hi) => Math.min(hi, Math.max(lo, Math.floor(Number(v ?? d)) || 0));
		const br = body.browse ?? {};
		const cb = cur.browse ?? {};
		let next;
		try {
			next = {
				enabled: body.enabled === undefined ? cur.enabled === true : body.enabled === true,
				autoReply: body.autoReply === undefined ? cur.autoReply === true : body.autoReply === true,
				masterUid,
				allowList: body.allowList === undefined ? (cur.allowList ?? []) : digits(body.allowList, '白名单'),
				replyMutual: body.replyMutual === undefined ? cur.replyMutual !== false : body.replyMutual === true,
				links,
				proactive: body.proactive === undefined ? cur.proactive === true : body.proactive === true,
				pollSeconds: clamp(body.pollSeconds, cur.pollSeconds ?? 20, 10, 300),
				replyWindowMinutes: clampReplyWindow(body.replyWindowMinutes ?? cur.replyWindowMinutes),
				browse: {
					enabled: br.enabled === undefined ? cb.enabled !== false : br.enabled === true,
					perDay: clamp(br.perDay, cb.perDay ?? 3, 0, 12),
					videosPerSession: clamp(br.videosPerSession, cb.videosPerSession ?? 3, 1, 6),
					like: br.like === undefined ? cb.like === true : br.like === true,
					share: br.share === undefined ? cb.share !== false : br.share === true,
					favorite: br.favorite === undefined ? cb.favorite === true : br.favorite === true,
					favoritePerDay: clamp(br.favoritePerDay, cb.favoritePerDay ?? 2, 0, 30),
					commentReply: br.commentReply === undefined ? cb.commentReply === true : br.commentReply === true,
					commentReplyPerDay: clamp(br.commentReplyPerDay, cb.commentReplyPerDay ?? 1, 0, 20),
					hotComments: clamp(br.hotComments, cb.hotComments ?? 6, 0, 30),
					danmaku: br.danmaku === undefined ? cb.danmaku !== false : br.danmaku === true,
					comment: br.comment === undefined ? cb.comment === true : br.comment === true,
					commentPerDay: clamp(br.commentPerDay, cb.commentPerDay ?? 1, 0, 20),
					frames: br.frames === undefined ? cb.frames === true : br.frames === true,
					framesPerDay: clamp(br.framesPerDay, cb.framesPerDay ?? 1, 0, 15),
					framesPerDayChat: clamp(br.framesPerDayChat, cb.framesPerDayChat ?? 10, 0, 30),
					search: br.search === undefined ? cb.search === true : br.search === true,
					searchKeywords: (Array.isArray(br.searchKeywords) ? br.searchKeywords : (cb.searchKeywords ?? []))
						.map((w) => String(w ?? '').trim().slice(0, 30)).filter((w) => w !== '').slice(0, 20),
					searchPerDay: clamp(br.searchPerDay, cb.searchPerDay ?? 2, 0, 12),
					maxLinks: clamp(br.maxLinks, cb.maxLinks ?? 3, 1, 5),
					subtitleChars: clamp(br.subtitleChars, cb.subtitleChars ?? 1200, 0, 3000),
					descChars: clamp(br.descChars, cb.descChars ?? 300, 0, 1000),
					hotCommentChars: clamp(br.hotCommentChars, cb.hotCommentChars ?? 80, 0, 500),
					playback: { ...(cb.playback && typeof cb.playback === 'object' ? cb.playback : {}), ...(br.playback && typeof br.playback === 'object' ? br.playback : {}), enabled: br.playback?.enabled === undefined ? cb.playback?.enabled === true : br.playback.enabled === true, rate: clamp(br.playback?.rate, cb.playback?.rate ?? 2, 1, 8), maxMinutes: clamp(br.playback?.maxMinutes, cb.playback?.maxMinutes ?? 60, 1, 180) }
				},
				post: {
					enabled: body.post?.enabled === undefined ? cur.post?.enabled === true : body.post.enabled === true,
					perDay: clamp(body.post?.perDay, cur.post?.perDay ?? 1, 0, 5)
				},
				comments: {
					enabled: body.comments?.enabled === undefined ? cur.comments?.enabled === true : body.comments.enabled === true,
					perHour: clamp(body.comments?.perHour, cur.comments?.perHour ?? 6, 0, 30),
					atMe: body.comments?.atMe === undefined ? cur.comments?.atMe === true : body.comments.atMe === true,
					atReadVideo: body.comments?.atReadVideo === undefined ? cur.comments?.atReadVideo === true : body.comments.atReadVideo === true,
					replyChars: clamp(body.comments?.replyChars, cur.comments?.replyChars ?? 40, 10, 300)
				}
			};
		} catch (error) {
			send(200, { ok: false, error: String(error instanceof Error ? error.message : error) });
			return true;
		}
		const restart = next.enabled !== (cur.enabled === true);
		saveConfig({ bili: next });
		if (restart) bili?.restart();
		send(200, { ok: true });
		return true;
	}

	// ── 契约 15：B站扫码登录（生成二维码 / 轮询状态）──
	if (method === 'POST' && path === '/bili/qr/start') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		if (!biliClient) { send(200, { ok: false, error: 'B站模块没加载' }); return true; }
		const { url: qrUrl, key } = await biliClient.qrStart();
		if (!qrUrl || !key) { send(200, { ok: false, error: 'B站没给二维码' }); return true; }
		qrByDeps.set(deps, { key, at: Date.now() });
		send(200, { ok: true, svg: qrSvg(qrUrl, { scale: 5 }), expiresInSec: Math.floor(QR_TTL_MS / 1000) });
		return true;
	}
	if (method === 'POST' && path === '/bili/qr/poll') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		const qr = qrByDeps.get(deps) ?? null;
		if (qr === null || Date.now() - qr.at > QR_TTL_MS) {
			qrByDeps.delete(deps);
			send(200, { ok: true, status: 'expired' });
			return true;
		}
		const r = await biliClient.qrPoll(qr.key);
		if (r.status === 'expired' || r.status === 'ok') qrByDeps.delete(deps);
		if (r.status === 'ok') bili?.restart();
		send(200, { ok: true, ...r });
		return true;
	}

	// ── 契约 16：B站 Cookie 登录 / 退出 ──
	if (method === 'POST' && path === '/bili/cookie') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		const body = await readJsonBody(req, send, { readBodyImpl: readBody, log: logger });
		if (!body) return true;
		let r;
		try { r = await biliClient.loginWithCookie(String(body.cookie ?? ''), String(body.acTimeValue ?? '')); } catch (error) {
			send(200, { ok: false, error: String(error instanceof Error ? error.message : error) });
			return true;
		}
		bili?.restart();
		send(200, { ok: true, ...r });
		return true;
	}
	if (method === 'POST' && path === '/bili/logout') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		biliClient?.logout();
		bili?.restart();
		send(200, { ok: true });
		return true;
	}

	// ── 契约 17：现在刷一轮（后台跑，设置页刷新"最近看过"）──
	if (method === 'POST' && path === '/bili/browse-now') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		if ((getConfig().bili ?? {}).enabled !== true) { send(200, { ok: false, error: '先打开 B站总开关' }); return true; }
		if (!browser || browser.running) { send(200, { ok: false, error: '正在刷，稍等' }); return true; }
		void browser.run({}).catch((error) => logger('warn', `[fish-soul] 手动刷 B站失败：${String(error instanceof Error ? error.message : error)}`));
		send(200, { ok: true, started: true });
		return true;
	}

	// ── #132：设置页「最近看过 / 动态和评论」分页（只读，时间戳游标）──
	if (method === 'GET' && path === '/bili/seen') {
		const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
		const limit = Math.min(50, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 20)));
		const rows = db.prepare(`SELECT bvid, title, owner_name AS owner, impression, skipped, liked, favorited, source, seen_real_at AS seenAt
			FROM bili_seen WHERE seen_real_at < ? ORDER BY seen_real_at DESC LIMIT ?`).all(before, limit + 1)
			.map((r) => ({ ...r, skipped: r.skipped === 1, liked: r.liked === 1, favorited: r.favorited === 1 }));
		const items = rows.slice(0, limit);
		send(200, { ok: true, items, next: rows.length > limit ? items[items.length - 1].seenAt : null });
		return true;
	}
	if (method === 'GET' && path === '/bili/social-log') {
		const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
		const limit = Math.min(50, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 20)));
		const posts = db.prepare(`SELECT id, post_id, content, created_real_at FROM social_post
			WHERE platform = 'bili' AND created_real_at < ? ORDER BY created_real_at DESC LIMIT ?`).all(before, limit + 1)
			.map((r) => ({ key: `mp${r.id}`, kind: 'post', pid: r.post_id, text: r.content, at: r.created_real_at }));
		const replies = db.prepare(`SELECT rowid, from_name, subject, content, reply, status, created_real_at FROM social_reply
			WHERE platform = 'bili' AND status != 'backlog' AND created_real_at < ? ORDER BY created_real_at DESC LIMIT ?`).all(before, limit + 1)
			.map((r) => ({ key: `mc${r.rowid}`, kind: 'reply', status: r.status, text: `${r.from_name}：${r.content}${r.reply ? ` → ${r.reply}` : ''}`, at: r.created_real_at }));
		const merged = [...posts, ...replies].sort((a, b) => b.at - a.at).slice(0, limit + 1);
		const items = merged.slice(0, limit);
		send(200, { ok: true, items, next: merged.length > limit ? items[items.length - 1].at : null });
		return true;
	}

	// ── v0.10：现在发一条动态 / 现在看一眼评论 ──
	if (method === 'POST' && (path === '/bili/post-now' || path === '/bili/comments-now')) {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		if ((getConfig().bili ?? {}).enabled !== true) { send(200, { ok: false, error: '先打开 B站总开关' }); return true; }
		if (!biliSocial) { send(200, { ok: false, error: 'B站模块没加载' }); return true; }
		if (path === '/bili/post-now') {
			if (!biliSocial.cfg().post.enabled) { send(200, { ok: false, error: '先打开「自己发动态」' }); return true; }
			const r = await biliSocial.post({ force: true });
			send(200, r.ok ? { ok: true, text: r.text } : { ok: false, error: r.error ?? '没发成' });
			return true;
		}
		if (!biliSocial.cfg().comments.enabled) { send(200, { ok: false, error: '先打开「回评论」' }); return true; }
		const r = await biliSocial.pollComments();
		send(200, r.ok ? { ok: true, replied: r.replied, skipped: r.skipped } : { ok: false, error: r.error ?? '没看成' });
		return true;
	}

	return false;
}
