/**
 * douyin-cli.js —— 抖音开放 CLI（douyin-open-cli）底层执行与协议适配层。
 *
 * 设计要点：
 *  1. 只用 execFile（绝不走 shell），防止文案/标题里的特殊字符引发命令注入或 Windows 转义错乱；
 *  2. 复杂 JSON 写无 BOM 的临时 UTF-8 文件，通过 `--data @<file>` 传入并在 finally 清理；
 *  3. 用 Node 22 原生 `JSON.parse(raw, reviver)` 的 `context.source` 保留超过 Number.MAX_SAFE_INTEGER 的
 *     64 位整数（抖音 19 位 item_id / comment_id / uid），避免精度截断；
 *  4. 严格分离 stdout（业务 JSON）与 stderr（自动升级提醒 / 诊断日志），不把升级告警当成业务失败；
 *  5. 统一区分「未发出去」（NOT_ATTEMPTED）与「结果不明」（ATTEMPTED_UNKNOWN），对齐 DouyinPostJobs 与防重发护栏。
 */
import { execFile as execFileCb } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WRITE_NOT_ATTEMPTED, WRITE_ATTEMPTED_UNKNOWN } from './channels/vendor/douyin-bridge/douyin-comment.js';

const execFileAsync = promisify(execFileCb);

const DEFAULT_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 180_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const SAFE_INT_RE = /^-?\d+$/;
const CAP_CACHE_TTL_MS = 10 * 60_000;

const AUTH_ERROR_CODES = new Set([
	'AUTH_REQUIRED',
	'AUTH_REFRESH_FAILED',
	'SCOPE_INSUFFICIENT',
	'TOKEN_MISSING',
	'CREDENTIALS_MISSING',
	'REAUTHORIZATION_REQUIRED'
]);

const UNKNOWN_WRITE_CODES = new Set([
	'WRITE_OUTCOME_UNKNOWN',
	'REQUEST_TIMEOUT',
	'REQUEST_CANCELED'
]);

/** 从 Cobra `-h` 帮助文本的 Available Commands 段提取子命令集合。 */
export function parseHelpCommands(helpText) {
	const cmds = new Set();
	let inSection = false;
	for (const raw of String(helpText ?? '').split(/\r?\n/)) {
		if (/^Available Commands:/i.test(raw.trim())) { inSection = true; continue; }
		if (!inSection) continue;
		if (raw.trim() === '' || /^(Flags|Global Flags|Use\s+"):/i.test(raw.trim()) || !/^\s{2,}[a-z0-9-]+/i.test(raw)) {
			if (raw.trim() !== '') inSection = false;
			continue;
		}
		const m = raw.trim().match(/^([a-z0-9-]+)\b/i);
		if (m) cmds.add(m[1].toLowerCase());
	}
	return cmds;
}

/** 保留超过安全整数范围的 64 位整数（抖音 19 位作品/评论/用户 ID）为原始字符串。 */
export function parseCliJson(raw) {
	const text = String(raw ?? '').trim();
	if (text === '') return null;
	return JSON.parse(text, (_key, value, context) => {
		if (typeof value === 'number' && context && typeof context.source === 'string') {
			const src = context.source.trim();
			if (SAFE_INT_RE.test(src) && !Number.isSafeInteger(value)) return src;
		}
		return value;
	});
}

/** 提取 CLI 返回体里的业务数据（兼容直出对象与 { err_no, data } 网关包装）。 */
function unwrapData(parsed) {
	if (!parsed || typeof parsed !== 'object') return null;
	const d = parsed.data;
	if (d && typeof d === 'object' && d.data && typeof d.data === 'object' && ('err_no' in d || 'error_code' in d)) {
		return d.data;
	}
	return d ?? parsed;
}

/** 从 CLI 失败对象或异常中提取标准化错误码与原因。 */
function extractCliError(parsed, err) {
	const eObj = parsed?.error && typeof parsed.error === 'object' ? parsed.error : null;
	const rawCode = String(eObj?.code ?? parsed?.code ?? parsed?.error_code ?? err?.code ?? '').trim();
	const msg = String(
		eObj?.message ?? eObj?.description ?? parsed?.message ?? parsed?.err_msg ?? err?.message ?? 'CLI 执行失败'
	).trim();
	return { rawCode, msg };
}

/** 把字符串或数字安全转为非空 ID 字符串（兼容 19 位大整数）。 */
function idStr(v) {
	if (v === null || v === undefined) return '';
	const s = String(v).trim();
	return s === '0' ? '' : s;
}

/** 构造仅包含正整数文本的 JSON（供 `--data @FILE` 传 64 位整数，避免 JS Number 精度丢失）。 */
export function buildCommentReplyJson({ itemId, replyId, replyToReplyId, text }) {
	const parts = [`"ItemId":${String(itemId).trim()}`];
	if (replyId) parts.push(`"ReplyId":${String(replyId).trim()}`);
	if (replyToReplyId) parts.push(`"ReplyToReplyId":${String(replyToReplyId).trim()}`);
	parts.push(`"Text":${JSON.stringify(String(text ?? ''))}`);
	return `{${parts.join(',')}}`;
}

/** 构造评论对象（对齐 DouyinSocial 的 listCommentsApi 形状）。 */
function normalizeCommentItem(raw) {
	if (!raw || typeof raw !== 'object') return null;
	const cid = idStr(raw.cid ?? raw.comment_id ?? raw.CommentId ?? raw.id);
	const user = raw.user && typeof raw.user === 'object' ? raw.user : {};
	const uid = idStr(raw.uid ?? raw.user_id ?? user.uid ?? user.user_id);
	const author = String(raw.author ?? raw.nickname ?? user.nickname ?? user.name ?? '').trim();
	const content = String(raw.text ?? raw.content ?? raw.Text ?? '').trim();
	const createTime = Number(raw.create_time ?? raw.createTime ?? raw.CreateTime ?? 0) || 0;
	const replyTotal = Number(raw.reply_comment_total ?? raw.replyTotal ?? raw.ReplyCount ?? 0) || 0;
	const labelType = Number(raw.label_type ?? raw.labelType ?? 0) || 0;
	const hasImage = Boolean(raw.image_list?.length || raw.sticker || raw.has_image || raw.hasImage);
	const replyComment = Array.isArray(raw.reply_comment ?? raw.replyComment)
		? (raw.reply_comment ?? raw.replyComment).map(normalizeCommentItem).filter(Boolean)
		: [];
	return {
		cid,
		uid,
		author,
		content,
		createTime,
		replyTotal,
		labelType,
		hasImage,
		isAuthor: labelType === 1 || raw.is_author === true || raw.isAuthor === true,
		canReply: cid !== '',
		replyComment
	};
}

/** 构造作品列表项（对齐 DouyinSocial 的 listWorks 形状）。 */
function normalizeWorkItem(raw) {
	if (!raw || typeof raw !== 'object') return null;
	const id = idStr(raw.item_id ?? raw.aweme_id ?? raw.video_id ?? raw.ItemId ?? raw.id);
	if (!id) return null;
	const title = String(raw.title ?? raw.desc ?? raw.Desc ?? '').trim();
	const mediaType = Number(raw.aweme_type ?? raw.media_type ?? 0);
	const kind = mediaType === 68 || raw.kind === 'note' ? 'note' : 'video';
	return { id, kind, title, href: `https://www.douyin.com/video/${id}` };
}

export class DouyinCli {
	/**
	 * @param {object} [opts]
	 * @param {() => object} [opts.getConfig] 返回 config.douyin.cli
	 * @param {(level: string, msg: string) => void} [opts.log]
	 * @param {(file: string, args: string[], options: object) => Promise<{stdout: string, stderr: string}>} [opts.execFileImpl]
	 */
	constructor({ getConfig, log, execFileImpl } = {}) {
		this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
		this.log = typeof log === 'function' ? log : () => {};
		this.execFileImpl = execFileImpl ?? execFileAsync;
		this._capCache = null;
	}

	/** 同步查询已探测到的能力；尚未探测时默认返回 true，避免阻塞或破坏未探测场景。 */
	supports(cap) {
		const { binaryPath } = this.cfg();
		if (!this._capCache || this._capCache.binaryPath !== binaryPath || !this._capCache.ok) return true;
		return this._capCache.capabilities?.[cap] === true;
	}

	/** 运行不带 `--output json` 的纯文本帮助/版本命令。 */
	async execRaw(args, { timeoutMs = 10_000 } = {}) {
		const { binaryPath, authDir } = this.cfg();
		const env = { ...process.env };
		if (authDir !== '') env.DOUYIN_OPEN_CLI_AUTH_DIR = authDir;
		try {
			const { stdout, stderr } = await this.execFileImpl(binaryPath, args, {
				timeout: timeoutMs,
				maxBuffer: MAX_BUFFER_BYTES,
				windowsHide: true,
				env
			});
			return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
		} catch (err) {
			return { ok: false, code: err?.code === 'ENOENT' ? 'CLI_NOT_FOUND' : (err?.code || 'CLI_ERROR'), stdout: String(err?.stdout ?? ''), stderr: String(err?.stderr ?? '') };
		}
	}

	/** 探测当前安装的 douyin-open-cli 版本与实际可用子命令（兼容 v1.0.12 只读精简版）。 */
	async probeCapabilities({ force = false } = {}) {
		const { binaryPath } = this.cfg();
		if (!force && this._capCache && this._capCache.binaryPath === binaryPath && (Date.now() - this._capCache.probedAt) < CAP_CACHE_TTL_MS) {
			return this._capCache;
		}
		const [verRes, rootHelp, videoHelp] = await Promise.all([
			this.execRaw(['--version']),
			this.execRaw(['-h']),
			this.execRaw(['video', '-h'])
		]);
		if (!verRes.ok && verRes.code === 'CLI_NOT_FOUND') {
			const miss = { ok: false, code: 'CLI_NOT_FOUND', binaryPath, version: '', capabilities: null, probedAt: Date.now() };
			this._capCache = miss;
			return miss;
		}
		const verMatch = `${verRes.stdout}\n${verRes.stderr}`.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
		const version = verMatch ? verMatch[1] : '';
		const rootCmds = parseHelpCommands(rootHelp.stdout || rootHelp.stderr);
		const videoCmds = parseHelpCommands(videoHelp.stdout || videoHelp.stderr);
		const parsedAny = rootCmds.size > 0 || videoCmds.size > 0;
		const result = {
			ok: parsedAny,
			binaryPath,
			version,
			commands: [...rootCmds],
			videoCommands: [...videoCmds],
			capabilities: parsedAny ? {
				videoList: videoCmds.has('list'),
				videoText: videoCmds.has('text') || videoCmds.has('parse'),
				videoPublish: videoCmds.has('upload') && videoCmds.has('publish'),
				comments: rootCmds.has('comment'),
				favorites: rootCmds.has('user')
			} : null,
			probedAt: Date.now()
		};
		this._capCache = result;
		return result;
	}

	cfg() {
		const raw = this.getConfig() ?? {};
		return {
			socialBackend: raw.socialBackend === 'hybrid' ? 'hybrid' : 'browser',
			binaryPath: String(raw.binaryPath ?? '').trim() || 'douyin-open-cli',
			authDir: String(raw.authDir ?? '').trim(),
			browseText: raw.browseText === true
		};
	}

	/**
	 * 执行一条 douyin-open-cli 子命令。
	 * @param {string[]} args
	 * @param {object} [opts]
	 * @param {number} [opts.timeoutMs]
	 * @param {boolean} [opts.isWrite]
	 * @param {string|object|null} [opts.dataPayload] 传给 `--data @FILE` 的无 BOM UTF-8 内容
	 */
	async exec(args, { timeoutMs = DEFAULT_TIMEOUT_MS, isWrite = false, dataPayload = null } = {}) {
		const { binaryPath, authDir } = this.cfg();
		const finalArgs = [...args];
		let tempDir = '';
		if (dataPayload !== null && dataPayload !== undefined) {
			tempDir = mkdtempSync(join(tmpdir(), 'fish-soul-dycli-'));
			const reqPath = join(tempDir, 'request.json');
			const body = typeof dataPayload === 'string' ? dataPayload : JSON.stringify(dataPayload);
			writeFileSync(reqPath, body, { encoding: 'utf8' });
			finalArgs.push('--data', `@${reqPath}`);
		}
		if (!finalArgs.includes('--output')) finalArgs.push('--output', 'json');

		const env = { ...process.env };
		if (authDir !== '') env.DOUYIN_OPEN_CLI_AUTH_DIR = authDir;

		try {
			const { stdout, stderr } = await this.execFileImpl(binaryPath, finalArgs, {
				timeout: timeoutMs,
				maxBuffer: MAX_BUFFER_BYTES,
				windowsHide: true,
				env
			});
			const errLine = String(stderr ?? '').trim();
			if (errLine !== '') this.log('info', `[fish-soul] douyin-open-cli stderr: ${errLine.slice(0, 200)}`);

			let parsed;
			try {
				parsed = parseCliJson(stdout);
			} catch (parseErr) {
				const msg = `CLI 返回非 JSON：${parseErr instanceof Error ? parseErr.message : String(parseErr)}`;
				return {
					ok: false,
					code: isWrite ? 'WRITE_UNKNOWN' : 'INVALID_RESPONSE',
					writeState: isWrite ? WRITE_ATTEMPTED_UNKNOWN : WRITE_NOT_ATTEMPTED,
					error: msg
				};
			}

			if (!parsed || typeof parsed !== 'object') {
				return {
					ok: false,
					code: isWrite ? 'WRITE_UNKNOWN' : 'INVALID_RESPONSE',
					writeState: isWrite ? WRITE_ATTEMPTED_UNKNOWN : WRITE_NOT_ATTEMPTED,
					error: 'CLI 返回空内容'
				};
			}

			if (parsed.ok === false) {
				const { rawCode, msg } = extractCliError(parsed, null);
				if (rawCode === 'AUTH_DEVICE_UNAVAILABLE') {
					return { ok: false, code: 'AUTH_DEVICE_UNAVAILABLE', rawCode, writeState: WRITE_NOT_ATTEMPTED, error: `设备身份采集失败（${msg || 'AUTH_DEVICE_UNAVAILABLE'}），请检查网络或重试（Linux ARM64 暂不支持设备 SDK）`, parsed };
				}
				if (AUTH_ERROR_CODES.has(rawCode)) {
					return { ok: false, code: 'AUTH_REQUIRED', rawCode, writeState: WRITE_NOT_ATTEMPTED, error: msg, parsed };
				}
				if (isWrite && UNKNOWN_WRITE_CODES.has(rawCode)) {
					return { ok: false, code: 'WRITE_UNKNOWN', rawCode, writeState: WRITE_ATTEMPTED_UNKNOWN, error: msg, parsed };
				}
				return {
					ok: false,
					code: rawCode || 'CLI_ERROR',
					rawCode,
					writeState: WRITE_NOT_ATTEMPTED,
					error: msg,
					parsed
				};
			}

			return { ok: true, parsed, data: unwrapData(parsed) };
		} catch (err) {
			if (err?.code === 'ENOENT') {
				return {
					ok: false,
					code: 'CLI_NOT_FOUND',
					writeState: WRITE_NOT_ATTEMPTED,
					error: `找不到 ${binaryPath}，请先安装 douyin-open-cli`
				};
			}
			if (err?.code === 'EACCES' || err?.code === 'EFTYPE') {
				return {
					ok: false,
					code: 'CLI_NOT_EXECUTABLE',
					writeState: WRITE_NOT_ATTEMPTED,
					error: `无法启动 ${binaryPath}（权限不足或文件类型不可执行）`
				};
			}
			let parsed = null;
			if (err?.stdout) {
				try { parsed = parseCliJson(err.stdout); } catch { /* stdout 不是有效 JSON，按进程错误分类 */ }
			}
			const { rawCode, msg } = extractCliError(parsed, err);
			if (rawCode === 'AUTH_DEVICE_UNAVAILABLE') {
				return { ok: false, code: 'AUTH_DEVICE_UNAVAILABLE', rawCode, writeState: WRITE_NOT_ATTEMPTED, error: `设备身份采集失败（${msg || 'AUTH_DEVICE_UNAVAILABLE'}），请检查网络或重试（Linux ARM64 暂不支持设备 SDK）`, parsed };
			}
			if (AUTH_ERROR_CODES.has(rawCode)) {
				return { ok: false, code: 'AUTH_REQUIRED', rawCode, writeState: WRITE_NOT_ATTEMPTED, error: msg, parsed };
			}
			const isTimeoutOrKilled = Boolean(err?.killed || err?.signal || err?.code === 'ETIMEDOUT' || UNKNOWN_WRITE_CODES.has(rawCode));
			const hasStructuredPreWriteFail = parsed !== null && typeof parsed === 'object' && parsed.ok === false && !UNKNOWN_WRITE_CODES.has(rawCode);
			if (isWrite && (isTimeoutOrKilled || !hasStructuredPreWriteFail)) {
				return {
					ok: false,
					code: 'WRITE_UNKNOWN',
					rawCode: rawCode || (isTimeoutOrKilled ? 'REQUEST_TIMEOUT' : 'CLI_CRASH'),
					writeState: WRITE_ATTEMPTED_UNKNOWN,
					error: `写操作异常中断或结果不明：${msg}`,
					parsed
				};
			}
			return {
				ok: false,
				code: rawCode || (isTimeoutOrKilled ? 'TIMEOUT' : 'CLI_ERROR'),
				rawCode,
				writeState: WRITE_NOT_ATTEMPTED,
				error: msg,
				parsed
			};
		} finally {
			if (tempDir !== '') {
				try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响主结果 */ }
			}
		}
	}

	/** 检查本地登录态与 scope 覆盖情况（不触发网络续期或扫码）。 */
	async authStatus() {
		const res = await this.exec(['auth', 'status']);
		if (!res.ok) return { ok: false, loggedIn: false, code: res.code, error: res.error };
		const d = res.data ?? {};
		const loggedIn = d.logged_in === true || d.credential_status === 'valid';
		const missingScopes = Array.isArray(d.missing_scopes) ? d.missing_scopes.map(String) : [];
		return {
			ok: true,
			loggedIn,
			credentialStatus: String(d.credential_status ?? ''),
			openId: String(d.open_id ?? ''),
			expiresAt: d.expires_at ?? null,
			tokenExpired: d.token_expired === true,
			missingScopes,
			reauthRequired: d.reauthorization_required === true
		};
	}

	/** 判断给定 authStatus 是否覆盖目标 scope。 */
	static hasScope(status, scope) {
		if (!status?.ok || !status.loggedIn) return false;
		if (!scope) return true;
		return !Array.isArray(status.missingScopes) || !status.missingScopes.includes(scope);
	}

	/** 发起非阻塞扫码登录，返回二维码图片 DataURL（如存在）与轮询建议。 */
	async authLoginBegin({ force = false } = {}) {
		const args = ['auth', 'login', '--begin'];
		if (force) args.push('--force');
		const res = await this.exec(args, { timeoutMs: 45_000 });
		if (!res.ok) return { ok: false, code: res.code, error: res.error };
		const d = res.data ?? {};
		const qrImagePath = String(d.qr_image_path ?? '').trim();
		let qrDataUrl = '';
		if (qrImagePath !== '' && /\.png$/i.test(qrImagePath)) {
			try {
				const st = statSync(qrImagePath);
				if (st.isFile() && st.size > 0 && st.size <= 2 * 1024 * 1024) {
					const buf = readFileSync(qrImagePath);
					qrDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
				}
			} catch { /* 读取二维码文件失败时回退 verification_url */ }
		}
		return {
			ok: true,
			alreadyLoggedIn: d.logged_in === true || d.status === 'logged_in' || d.status === 'success',
			status: String(d.status ?? (qrImagePath ? 'pending' : 'logged_in')),
			qrImagePath,
			qrDataUrl,
			verificationUrl: String(d.verification_url ?? ''),
			retryAfterSeconds: Number(d.retry_after_seconds ?? 3) || 3,
			expiresAt: d.expires_at ?? null
		};
	}

	/** 轮询一次待确认的扫码登录状态。 */
	async authLoginComplete() {
		const res = await this.exec(['auth', 'login', '--complete'], { timeoutMs: 30_000 });
		if (!res.ok) return { ok: false, status: 'failed', code: res.code, error: res.error };
		const d = res.data ?? {};
		const status = d.logged_in === true || d.status === 'logged_in' || d.status === 'completed' || d.status === 'success'
			? 'logged_in'
			: (d.status === 'pending' ? 'pending' : 'failed');
		return {
			ok: true,
			status,
			loggedIn: status === 'logged_in',
			retryAfterSeconds: Number(d.retry_after_seconds ?? 3) || 3,
			openId: String(d.open_id ?? '')
		};
	}

	/** 查询自己的作品列表。 */
	async videoList({ count = 3 } = {}) {
		const n = Math.min(30, Math.max(1, Math.floor(Number(count) || 3)));
		const res = await this.exec(['video', 'list', '--count', String(n)]);
		if (!res.ok) return { ok: false, works: [], code: res.code, error: res.error };
		const d = res.data ?? {};
		const rawList = Array.isArray(d.list) ? d.list
			: Array.isArray(d.videos) ? d.videos
			: Array.isArray(d.item_list) ? d.item_list
			: Array.isArray(d.aweme_list) ? d.aweme_list
			: [];
		return { ok: true, works: rawList.map(normalizeWorkItem).filter(Boolean) };
	}

	/** 获取作品高质量文本（口播 / 字幕 / 摘要），用于补强刷视频内容理解。 */
	async videoText(videoId) {
		const id = idStr(videoId);
		if (!id) return { ok: false, text: '', code: 'INVALID_ID', error: '缺少作品 ID' };
		const res = await this.exec(['video', 'text', '--video-id', id], { timeoutMs: 15_000 });
		if (!res.ok) return { ok: false, text: '', code: res.code, error: res.error };
		const d = res.data ?? {};
		const text = String(d.high_quality_text ?? d.text ?? '').trim();
		return { ok: text !== '', text };
	}

	/** 上传本地视频，返回加密 video_id（非作品 ID）。 */
	async videoUpload(filePath) {
		const res = await this.exec(['video', 'upload', '--file', String(filePath), '--yes'], {
			timeoutMs: UPLOAD_TIMEOUT_MS,
			isWrite: false
		});
		if (!res.ok) return { ok: false, code: res.code, error: res.error };
		const d = res.data ?? {};
		const videoId = String(d.video?.video_id ?? d.video_id ?? '').trim();
		if (!videoId) return { ok: false, code: 'UPLOAD_NO_ID', error: '上传返回缺少 video_id' };
		return { ok: true, videoId };
	}

	/** 用已上传的加密 video_id 正式投稿发布视频。 */
	async videoPublish({ videoId, title, privateStatus = 0 }) {
		const payload = {
			video_id: String(videoId),
			text: String(title ?? '').slice(0, 1000),
			private_status: Number(privateStatus) || 0,
			publish_way: 0
		};
		const res = await this.exec(['video', 'publish', '--yes'], {
			timeoutMs: 60_000,
			isWrite: true,
			dataPayload: payload
		});
		if (!res.ok) {
			return { ok: false, code: res.code, writeState: res.writeState, error: res.error };
		}
		const d = res.data ?? {};
		const workId = idStr(d.item_id ?? d.video_id ?? d.aweme_id);
		return { ok: true, workId };
	}

	/** 查询作品一级评论列表。 */
	async commentList(videoId, { pageSize = 20, pageToken = '0' } = {}) {
		const id = idStr(videoId);
		if (!id) return { ok: false, comments: [], code: 'INVALID_ID', error: '缺少作品 ID' };
		const size = Math.min(50, Math.max(1, Math.floor(Number(pageSize) || 20)));
		const res = await this.exec([
			'comment', 'list',
			'--video-id', id,
			'--page-size', String(size),
			'--page-token', String(pageToken ?? '0')
		]);
		if (!res.ok) return { ok: false, comments: [], code: res.code, error: res.error };
		const d = res.data ?? {};
		const rawList = Array.isArray(d.comments) ? d.comments
			: Array.isArray(d.list) ? d.list
			: Array.isArray(d.comment_list) ? d.comment_list
			: [];
		return { ok: true, comments: rawList.map(normalizeCommentItem).filter(Boolean) };
	}

	/** 查询某条评论的回复列表。 */
	async commentReplyList(videoId, commentId, { pageSize = 20, pageToken = '0' } = {}) {
		const vid = idStr(videoId);
		const cid = idStr(commentId);
		if (!vid || !cid) return { ok: false, comments: [], code: 'INVALID_ID', error: '缺少作品或评论 ID' };
		const size = Math.min(50, Math.max(1, Math.floor(Number(pageSize) || 20)));
		const res = await this.exec([
			'comment', 'reply-list',
			'--video-id', vid,
			'--comment-id', cid,
			'--page-size', String(size),
			'--page-token', String(pageToken ?? '0')
		]);
		if (!res.ok) return { ok: false, comments: [], code: res.code, error: res.error };
		const d = res.data ?? {};
		const rawList = Array.isArray(d.comments) ? d.comments
			: Array.isArray(d.list) ? d.list
			: Array.isArray(d.reply_list) ? d.reply_list
			: [];
		return { ok: true, comments: rawList.map(normalizeCommentItem).filter(Boolean) };
	}

	/** 回复评论（支持一级评论和二级楼中楼）。 */
	async commentReply({ itemId, replyId, replyToReplyId, text }) {
		const iid = idStr(itemId);
		const rid = idStr(replyId);
		const rtrid = idStr(replyToReplyId);
		if (!iid || !rid || !/^\d+$/.test(iid) || !/^\d+$/.test(rid)) {
			return { ok: false, code: 'INVALID_ID', writeState: WRITE_NOT_ATTEMPTED, error: '无效的作品或评论 ID' };
		}
		if (rtrid && !/^\d+$/.test(rtrid)) {
			return { ok: false, code: 'INVALID_ID', writeState: WRITE_NOT_ATTEMPTED, error: '无效的二级评论 ID' };
		}
		const cleanText = String(text ?? '').trim();
		if (!cleanText) {
			return { ok: false, code: 'EMPTY_TEXT', writeState: WRITE_NOT_ATTEMPTED, error: '评论正文为空' };
		}
		const jsonBody = buildCommentReplyJson({ itemId: iid, replyId: rid, replyToReplyId: rtrid, text: cleanText });
		const res = await this.exec(['comment', 'reply', '--yes'], {
			timeoutMs: 30_000,
			isWrite: true,
			dataPayload: jsonBody
		});
		if (!res.ok) {
			return { ok: false, code: res.code, writeState: res.writeState, error: res.error };
		}
		const d = res.data ?? {};
		const cid = idStr(d.comment_id ?? d.cid ?? d.CommentId);
		return { ok: true, cid };
	}
}
