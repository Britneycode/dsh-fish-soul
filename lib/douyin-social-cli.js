/**
 * douyin-social-cli.js —— 基于 douyin-open-cli 的社交驱动与混合路由适配器。
 *
 * 混合架构分工：
 *  - 发短视频（upload + publish）与作品评论轮询/回复 → 走官方 douyin-open-cli（免浏览器锁、免创作者中心登录、免 DOM 改版/短信风控）；
 *  - 发图文（文字卡片 + 自动挑推荐 BGM）→ 继续走专用浏览器驱动 douyinSocialDriver；
 *  - 带图片的评论回复（_stickers 表情包）：若浏览器驱动可用且在线，自动委托给浏览器接口发图，否则降级纯文字走 CLI。
 */
import { existsSync, statSync } from 'node:fs';
import { DouyinCli } from './douyin-cli.js';
import { WRITE_NOT_ATTEMPTED } from './channels/vendor/douyin-bridge/douyin-comment.js';

/**
 * 构建纯 CLI 社交驱动（只负责发短视频与评论轮询/回复）。
 * @param {DouyinCli} cli
 * @param {object} [opts]
 * @param {(level: string, msg: string) => void} [opts.log]
 */
export function douyinSocialCliDriver(cli, { log } = {}) {
	const logger = typeof log === 'function' ? log : () => {};
	let stagedVideo = null;

	return {
		kind: 'cli',
		videoNeedsBrowserLock: false,
		commentsNeedBrowserLock: false,
		supports: (cap) => (typeof cli.supports === 'function' ? cli.supports(cap) : true),

		/** 在调付费视频生成之前检查 CLI 登录态和 video.create 权限，避免白花钱。 */
		async checkVideoAuth() {
			let st = await cli.authStatus();
			// auth status 只读本地凭证、不触发 refresh_token 续期；若仅 access_token 过期且无需重授权，先用轻量只读命令触发自动续期再复查。
			if (st.ok && !st.loggedIn && st.tokenExpired && !st.reauthRequired) {
				await cli.videoList({ count: 1 });
				st = await cli.authStatus();
			}
			if (!st.ok) {
				return { ok: false, code: st.code === 'CLI_NOT_FOUND' ? 'CLI_NOT_FOUND' : 'NOT_LOGGED_IN', error: st.error || '抖音 CLI 未就绪' };
			}
			if (!st.loggedIn) {
				return { ok: false, code: 'NOT_LOGGED_IN', error: '抖音开放 CLI 还没扫码登录，请先在设置页「抖音 → 抖音开放 CLI」里扫码授权' };
			}
			if (!DouyinCli.hasScope(st, 'video.create')) {
				return { ok: false, code: 'NOT_LOGGED_IN', error: '抖音开放 CLI 缺少 video.create 投稿权限，请重新扫码授权' };
			}
			return { ok: true };
		},

		async prepareVideo({ title, text, file }) {
			const filePath = String(file ?? '').trim();
			let validFile = false;
			try { validFile = filePath !== '' && existsSync(filePath) && statSync(filePath).isFile(); } catch { validFile = false; }
			if (!validFile) {
				stagedVideo = null;
				return { ok: false, code: 'FILE_MISSING', error: '找不到刚生成的视频文件' };
			}
			const caption = String(text || title || '').trim();
			stagedVideo = { file: filePath, title: caption };
			return { ok: true };
		},

		async publishVideo({ beforeSubmit } = {}) {
			if (!stagedVideo) return { ok: false, code: 'NOT_PREPARED', error: '没有待发布的视频' };
			const { file, title } = stagedVideo;
			stagedVideo = null;

			// 第一步：上传视频拿加密 video_id（失败尚未触发投稿，不调用 beforeSubmit，不落 unknown）
			const up = await cli.videoUpload(file);
			if (!up.ok) {
				const code = up.code === 'AUTH_REQUIRED' ? 'NOT_LOGGED_IN' : (up.code || 'UPLOAD_FAILED');
				return { ok: false, code, error: `CLI 上传视频失败：${up.error}` };
			}

			// 第二步：真正提交投稿前进入 submitting 状态，对齐 DouyinPostJobs 防重发状态机
			beforeSubmit?.();
			const pub = await cli.videoPublish({ videoId: up.videoId, title, privateStatus: 0 });
			if (!pub.ok) {
				logger('warn', `[fish-soul] douyin-open-cli 视频投稿失败（${pub.code}）：${pub.error}`);
				const code = pub.code === 'AUTH_REQUIRED' ? 'NOT_LOGGED_IN' : pub.code;
				return { ok: false, code, writeState: pub.writeState, error: pub.error };
			}
			return { ok: true, workId: pub.workId || '' };
		},

		async listWorks(limit = 3) {
			const res = await cli.videoList({ count: limit });
			if (!res.ok) {
				logger('warn', `[fish-soul] douyin-open-cli 拉作品列表失败（${res.code}）：${res.error}`);
				return [];
			}
			return res.works.slice(0, limit);
		},

		async openWork() {
			return { ok: true };
		},

		async listCommentsApi(videoId) {
			const res = await cli.commentList(videoId, { pageSize: 20 });
			if (!res.ok) {
				logger('warn', `[fish-soul] douyin-open-cli 拉评论失败（${res.code}）：${res.error}`);
				return [];
			}
			return res.comments;
		},

		async listComments() {
			return [];
		},

		async listCommentReplies(videoId, cid) {
			const res = await cli.commentReplyList(videoId, cid, { pageSize: 20 });
			if (!res.ok) return [];
			return res.comments;
		},

		async emojiCodes() {
			return [];
		},

		async replyApi({ awemeId, cid, replyToReplyId, text }, { onBeforeWrite } = {}) {
			const cleanText = String(text ?? '').trim();
			if (!cleanText) {
				return { ok: false, code: 'EMPTY_TEXT', writeState: WRITE_NOT_ATTEMPTED, error: 'CLI 评论不支持纯图片或空正文' };
			}
			onBeforeWrite?.();
			const res = await cli.commentReply({
				itemId: awemeId,
				replyId: cid,
				replyToReplyId,
				text: cleanText
			});
			if (!res.ok) {
				return { ok: false, code: res.code, writeState: res.writeState, error: res.error };
			}
			return { ok: true, cid: res.cid };
		},

		async reply() {
			return { ok: false, code: 'NO_DOM_IN_CLI', error: 'CLI 模式不走页面点击回复' };
		}
	};
}

/**
 * 混合驱动工厂：按实时配置在 browser 与 hybrid（CLI 视频+评论 + 浏览器图文）之间路由。
 * @param {object} opts
 * @param {object} opts.browserDriver 原 douyinSocialDriver(host)
 * @param {object} opts.cliDriver douyinSocialCliDriver(cli)
 * @param {() => string} opts.getMode 返回 'browser' | 'hybrid'
 * @param {() => boolean} [opts.browserReady] 浏览器是否已运行且登录（用于带图评论降级）
 */
export function hybridDouyinSocialDriver({ browserDriver, cliDriver, getMode, browserReady }) {
	const useCli = () => getMode?.() === 'hybrid';
	const useCliVideo = () => useCli() && (cliDriver.supports?.('videoPublish') !== false);
	const useCliComments = () => useCli() && (cliDriver.supports?.('comments') !== false);
	const canBrowser = () => typeof browserReady === 'function' && browserReady() === true;

	return {
		get videoNeedsBrowserLock() { return !useCliVideo(); },
		get commentsNeedBrowserLock() { return !useCliComments(); },
		get cliActive() { return useCliVideo() || useCliComments(); },
		get cliVideoActive() { return useCliVideo(); },
		get cliCommentsActive() { return useCliComments(); },
		replyNeedsBrowserLock: (images) => useCliComments() && Array.isArray(images) && images.length > 0 && canBrowser() && typeof browserDriver.replyApi === 'function',

		// ── 图文与配乐：始终走专用浏览器驱动 ──
		renderCard: (...a) => browserDriver.renderCard(...a),
		prepareNote: (...a) => browserDriver.prepareNote(...a),
		listRecommendedMusic: (...a) => browserDriver.listRecommendedMusic?.(...a),
		publishNote: (...a) => browserDriver.publishNote(...a),
		closeMusicPanel: (...a) => browserDriver.closeMusicPanel?.(...a),
		readTopWorkId: (...a) => browserDriver.readTopWorkId?.(...a),
		emojiCodes: (...a) => (useCliComments() ? cliDriver.emojiCodes(...a) : browserDriver.emojiCodes(...a)),

		// ── 发短视频：hybrid 且当前 CLI 支持投稿命令时走 CLI，否则自动回落原浏览器驱动 ──
		checkVideoAuth: () => (useCliVideo() ? cliDriver.checkVideoAuth() : Promise.resolve({ ok: true, fallbackCookieCheck: true })),
		prepareVideo: (...a) => (useCliVideo() ? cliDriver.prepareVideo(...a) : browserDriver.prepareVideo(...a)),
		publishVideo: (...a) => (useCliVideo() ? cliDriver.publishVideo(...a) : browserDriver.publishVideo(...a)),

		// ── 作品评论轮询与回复：hybrid 且当前 CLI 支持评论命令时走 CLI，否则自动回落原浏览器驱动 ──
		listWorks: (...a) => (useCliComments() ? cliDriver.listWorks(...a) : browserDriver.listWorks(...a)),
		openWork: (...a) => (useCliComments() ? cliDriver.openWork(...a) : browserDriver.openWork(...a)),
		listCommentsApi: (...a) => (useCliComments() ? cliDriver.listCommentsApi(...a) : browserDriver.listCommentsApi?.(...a)),
		listComments: (...a) => (useCliComments() ? cliDriver.listComments(...a) : browserDriver.listComments(...a)),
		listCommentReplies: (...a) => (useCliComments() ? cliDriver.listCommentReplies(...a) : browserDriver.listCommentReplies?.(...a)),
		replyApi: (payload, opts) => {
			if (!useCliComments()) return browserDriver.replyApi(payload, opts);
			// 带图评论：CLI 不支持传图，若浏览器在线则走浏览器接口，否则退回纯文字走 CLI
			if (Array.isArray(payload?.images) && payload.images.length > 0 && canBrowser() && typeof browserDriver.replyApi === 'function') {
				return browserDriver.replyApi(payload, opts);
			}
			return cliDriver.replyApi(payload, opts);
		},
		reply: (...a) => (useCliComments() ? cliDriver.reply(...a) : browserDriver.reply(...a))
	};
}
