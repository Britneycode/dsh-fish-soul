/**
 * qq-send-file.js —— #507：QQ 主人私聊出站文件（send_file_to_qq）的纯逻辑。
 *
 * 只做三件事，每件都被 test/qq-send-file.mjs 直接钉住：
 *   ① 路径边界：只允许专用导出目录里的普通文件（相对路径、扩展名白名单、
 *      realpath 不逃逸、根目录自身是链接/盘符根也拒、隐藏路径拒、大小上限）；
 *   ② 执行时三重校验：本轮真实 QQ 入站来源 + 当前通道是 QQ 私聊 + 发送者就是配置的主人；
 *   ③ 固定上传内容：用 O_NONBLOCK | O_NOFOLLOW 打开句柄并 fstat 确认普通文件，
 *      以 64KB 分块边拷边算 SHA-256 写入受控临时副本，回读核对哈希后才交给 OneBot。
 *
 * 真正调 OneBot（upload_private_file、恰一次、不自动重试）经 ChatGateway.uploadQqPrivateFile，
 * 这里只负责「配置/路径能不能放行、发哪份字节」，失败原因一律脱敏后再出口。
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, extname, isAbsolute, join, parse, resolve } from 'node:path';
import { isInside, platformOf, splitChannelId } from './gateway-util.js';

/** 允许发送的扩展名：文档 / 图片 / 音视频 / 归档。压缩包的条目深度检查是后置项（不在首版）。 */
export const QQ_SEND_FILE_EXTS = new Set([
	'.md', '.txt', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv', '.odt', '.ods', '.odp', '.rtf',
	'.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.avif',
	'.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.opus',
	'.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v',
	'.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz'
]);

export const QQ_SEND_FILE_DEFAULT_MAX_MB = 50;
const STAGE_CHUNK_BYTES = 64 * 1024;
const OPEN_READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const OPEN_WRITE_EXCL_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
const READONLY_CODES = new Set(['EROFS', 'EACCES', 'EPERM']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PROTOCOL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]{1,}:/;
const WIN_DRIVE_RE = /^[A-Za-z]:/;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]*$/;
const WIN_DEVICE_PATH_RE = /^\\\\[?.]\\/;
const UNC_ROOT_RE = /^\\\\[^\\/]+[\\/][^\\/]+[\\/]*$/;

/** 工具返回文案（单一来源：工具执行、护栏兜底、测试断言共用同一份，别在别处再抄一遍）。 */
export const QQ_FILE_TEXTS = {
	group: '发不了：这个工具只在和我的私聊里可用。',
	turn: '发不了：当前会话不能发文件。'
};
export const qqFileInvalidText = (label = 'exports/') => `发不了：只能发 ${label} 里的文件。`;
export const qqFileMissingText = (label = 'exports/') => `发不了：${label} 里没有这个文件。`;
export const qqFileReadonlyText = (label = 'exports/') => `发不了：${label} 只读或没有写入权限，没法生成上传副本。`;
export const qqFileTooLargeText = (mb) => `发不了：文件超过 ${mb} MB。`;
export const qqFileSuccessText = (name, sizeText) => `已发出：${name}（${sizeText}）`;
export const qqFileFailureText = (reason) => `没发出去：${reason}。我没有自动重试，要发的话你再喊我一次。`;

/** 大小给主人看的样子：字节原样，KB/MB 保留一位小数。 */
export function formatQqFileSize(bytes) {
	const n = Number(bytes);
	if (!Number.isFinite(n) || n < 0) return '0 B';
	if (n < 1024) return `${Math.floor(n)} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 导出目录：配置 `qq.fileExportDir`（绝对路径直接用，相对路径按工作区根解析），
 * 没配就是 `<workspace>/exports`。工作区为空时返回 ''（拒绝退回进程 CWD）。
 */
export function qqExportDirOf(qqCfg, workspacePath) {
	const configured = String(qqCfg?.fileExportDir ?? '').trim();
	const ws = String(workspacePath ?? '').trim();
	if (configured !== '') {
		if (isAbsLikePath(configured)) return resolve(configured);
		return ws === '' ? '' : resolve(ws, configured);
	}
	return ws === '' ? '' : join(ws, 'exports');
}

/** 给聊天错误文案用的目录显示名：绝不回显宿主机绝对路径，自定义目录也不误报 exports/。 */
export function qqExportLabelOf(qqCfg) {
	const configured = String(qqCfg?.fileExportDir ?? '').trim();
	if (configured === '') return 'exports/';
	if (isAbsLikePath(configured)) {
		const trimmed = configured.replace(/[\\/]+$/, '');
		const name = basename(trimmed);
		return name === '' ? '导出目录' : `${name}/`;
	}
	const clean = configured.replace(/\\/g, '/').replace(/\/+$/, '');
	return clean === '' ? 'exports/' : `${clean}/`;
}

/** 单文件上限：`qq.sendFileMaxMb`，默认 50MB；配出不合法的值退回默认，别让 0/NaN 把功能静默关掉或无限放行。 */
export function qqSendFileLimitOf(qqCfg) {
	const n = Number(qqCfg?.sendFileMaxMb ?? QQ_SEND_FILE_DEFAULT_MAX_MB);
	const mb = Number.isFinite(n) && n > 0 ? Math.min(n, 1024) : QQ_SEND_FILE_DEFAULT_MAX_MB;
	return { mb, bytes: Math.floor(mb * 1024 * 1024) };
}

function isAbsLikePath(raw) {
	return raw.startsWith('/') || raw.startsWith('\\') || isAbsolute(raw) || WIN_DRIVE_ABS_RE.test(raw);
}

function isFilesystemRootPath(raw, resolved = '') {
	if (/^[\\/]+$/.test(raw) || WIN_DRIVE_ROOT_RE.test(raw) || UNC_ROOT_RE.test(raw)) return true;
	if (resolved !== '' && parse(resolved).root === resolved) return true;
	return false;
}

/**
 * 保存配置时校验 `qq.fileExportDir`：
 *   · 空字符串 '' 表示恢复默认 `<workspace>/exports`；
 *   · 拒绝非字符串、纯空白、超长、控制字符、协议路径、设备路径、盘符根/POSIX 根/UNC 根；
 *   · 相对路径拒绝 `..` 与隐藏段；
 *   · 若目标路径已存在，必须不是符号链接/junction、必须是普通目录且 realpath 也不是根目录。
 * @returns {{ok:true, value:string} | {ok:false, error:string}}
 */
export function validateQqExportDir(rawDir, workspacePath = '') {
	if (typeof rawDir !== 'string') return { ok: false, error: '导出目录必须是路径字符串' };
	if (rawDir === '') return { ok: true, value: '' };
	const s = rawDir.trim();
	if (s === '') return { ok: false, error: '导出目录不能为空白字符' };
	if (s.length > 500) return { ok: false, error: '导出目录路径过长（最多 500 个字符）' };
	if (CONTROL_CHAR_RE.test(s)) return { ok: false, error: '导出目录不能包含控制字符' };
	if (PROTOCOL_SCHEME_RE.test(s)) return { ok: false, error: '导出目录不能是协议路径' };
	if (WIN_DEVICE_PATH_RE.test(s)) return { ok: false, error: '导出目录不能是系统设备路径' };
	if (WIN_DRIVE_RE.test(s) && !WIN_DRIVE_ABS_RE.test(s)) return { ok: false, error: '导出目录不能是相对盘符路径' };
	if (isFilesystemRootPath(s)) return { ok: false, error: '导出目录不能是磁盘根目录' };

	const absLike = isAbsLikePath(s);
	if (!absLike) {
		const segments = s.split(/[\\/]+/).filter((seg) => seg !== '');
		if (segments.length === 0 || segments.some((seg) => seg === '..' || seg.startsWith('.'))) {
			return { ok: false, error: '导出目录相对路径不能包含 .. 或隐藏目录' };
		}
	}

	const ws = String(workspacePath ?? '').trim();
	const candidate = absLike ? resolve(s) : (ws !== '' ? resolve(ws, s) : '');
	if (candidate !== '' && isFilesystemRootPath(s, candidate)) {
		return { ok: false, error: '导出目录不能是磁盘根目录' };
	}
	if (candidate !== '') {
		let st;
		try {
			st = lstatSync(candidate);
		} catch (error) {
			if (error?.code === 'ENOENT') return { ok: true, value: s };
			return { ok: false, error: '导出目录不可访问或不是有效目录' };
		}
		if (st.isSymbolicLink()) return { ok: false, error: '导出目录不能是符号链接或 junction' };
		if (!st.isDirectory()) return { ok: false, error: '导出目录必须是一个目录' };
		try {
			const real = realpathSync.native(candidate);
			if (isFilesystemRootPath(real, real)) return { ok: false, error: '导出目录不能指向磁盘根目录' };
			if (!statSync(real).isDirectory()) return { ok: false, error: '导出目录必须是一个目录' };
		} catch {
			return { ok: false, error: '导出目录不可访问或不是有效目录' };
		}
	}
	return { ok: true, value: s };
}

/** 导出目录自身的根校验：根不存在 = 缺文件；根是链接 / 盘符根 / 不是目录 = 不可信。 */
function trustedExportRoot(exportDir) {
	if (!exportDir || isFilesystemRootPath(exportDir, resolve(exportDir))) return { ok: false, code: 'invalid' };
	let st;
	try { st = lstatSync(exportDir); } catch { return { ok: false, code: 'missing' }; }
	if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false, code: 'invalid' };
	try {
		const realRoot = realpathSync.native(exportDir);
		if (isFilesystemRootPath(realRoot, realRoot)) return { ok: false, code: 'invalid' };
		return statSync(realRoot).isDirectory() ? { ok: true, realRoot } : { ok: false, code: 'invalid' };
	} catch { return { ok: false, code: 'invalid' }; }
}

/**
 * 解析模型给的相对路径 → 导出目录里的真实普通文件。
 * @returns {{ok:true, realPath:string, realRoot:string, name:string, size:number, ext:string}
 *          | {ok:false, code:'invalid'|'missing'|'too-large', maxMb:number}}
 */
export function resolveQqExportFile(rawPath, exportDir, maxBytes) {
	const invalid = { ok: false, code: 'invalid', maxMb: 0 };
	const raw = String(rawPath ?? '').trim();
	if (raw === '' || CONTROL_CHAR_RE.test(raw)) return invalid;
	// 只认相对路径：绝对路径（POSIX / Windows 盘符 / UNC）、file: 这类协议路径一律拒，不替模型“猜”它想发哪个。
	if (isAbsLikePath(raw) || PROTOCOL_SCHEME_RE.test(raw) || WIN_DRIVE_RE.test(raw)) return invalid;
	const segments = raw.split(/[\\/]+/).filter((s) => s !== '');
	if (segments.length === 0) return invalid;
	// `..` 越界、`.` 和任何以点开头的隐藏段（.env、.git 之类）都不放行。
	if (segments.some((s) => s === '..' || s.startsWith('.'))) return invalid;
	const ext = extname(segments[segments.length - 1]).toLowerCase();
	if (!QQ_SEND_FILE_EXTS.has(ext)) return invalid;

	const root = trustedExportRoot(exportDir);
	if (!root.ok) return { ok: false, code: root.code, maxMb: 0 };
	const candidate = resolve(exportDir, ...segments);
	if (!isInside(exportDir, candidate)) return invalid;
	let realPath;
	try { realPath = realpathSync.native(candidate); } catch { return { ok: false, code: 'missing', maxMb: 0 }; }
	// symlink / junction 逃逸：真实路径必须还落在导出根里面。
	if (!isInside(root.realRoot, realPath)) return invalid;
	let st;
	try { st = lstatSync(realPath); } catch { return { ok: false, code: 'missing', maxMb: 0 }; }
	if (!st.isFile() || st.isSymbolicLink()) return invalid;
	const realExt = extname(realPath).toLowerCase();
	if (!QQ_SEND_FILE_EXTS.has(realExt)) return invalid;
	const limit = Number(maxBytes);
	if (Number.isFinite(limit) && limit > 0 && st.size > limit) {
		return { ok: false, code: 'too-large', maxMb: Math.round((limit / (1024 * 1024)) * 10) / 10 };
	}
	return { ok: true, realPath, realRoot: root.realRoot, name: basename(realPath), size: st.size, ext: realExt };
}

function writeAll(fd, buf, len) {
	let off = 0;
	while (off < len) {
		const n = writeSync(fd, buf, off, len - off);
		if (n <= 0) throw new Error('short write');
		off += n;
	}
}

function safeClose(fd) {
	if (fd === undefined) return;
	try { closeSync(fd); } catch { /* 句柄可能已经关闭 */ }
}

function safeUnlink(path) {
	if (path === '') return;
	try { unlinkSync(path); } catch { /* 临时副本删不掉不掩盖原始结果 */ }
}

/**
 * 经 O_NONBLOCK | O_NOFOLLOW 句柄打开源文件（防 Linux FIFO 阻塞 open 与 symlink 竞态），
 * 仅用 64KB 缓冲流式拷贝到受控临时副本并边拷边算 SHA-256，最后同样流式回读校验哈希。
 * 任何失败都在 finally/catch 里关句柄并删临时副本；导出目录只读时返回 code:'readonly'。
 * @returns {{ok:true, stagePath:string, size:number, cleanup:()=>void} | {ok:false, code:'invalid'|'readonly'}}
 */
export function stageQqExportFile(resolved) {
	if (!resolved || resolved.ok !== true) return { ok: false, code: 'invalid' };
	let inFd;
	let outFd;
	let verifyFd;
	let stagePath = '';
	let created = false;
	let stagingWrite = false;
	let ok = false;
	try {
		inFd = openSync(resolved.realPath, OPEN_READ_FLAGS);
		const st = fstatSync(inFd);
		if (!st.isFile() || st.size !== resolved.size) return { ok: false, code: 'invalid' };

		stagePath = join(resolved.realRoot, `.qq-send-${randomUUID().replace(/-/g, '').slice(0, 12)}${resolved.ext}`);
		stagingWrite = true;
		outFd = openSync(stagePath, OPEN_WRITE_EXCL_FLAGS, 0o600);
		created = true;
		stagingWrite = false;

		const buf = Buffer.allocUnsafe(STAGE_CHUNK_BYTES);
		const srcHash = createHash('sha256');
		let total = 0;
		while (total < st.size) {
			const want = Math.min(STAGE_CHUNK_BYTES, st.size - total);
			const n = readSync(inFd, buf, 0, want, total);
			if (n <= 0) break;
			const slice = buf.subarray(0, n);
			stagingWrite = true;
			writeAll(outFd, slice, n);
			stagingWrite = false;
			srcHash.update(slice);
			total += n;
		}
		if (total !== st.size) return { ok: false, code: 'invalid' };
		// 再探 1 字节：若源文件在拷贝期间变大，整单作废。
		if (readSync(inFd, buf, 0, 1, total) !== 0) return { ok: false, code: 'invalid' };
		safeClose(inFd); inFd = undefined;
		safeClose(outFd); outFd = undefined;

		verifyFd = openSync(stagePath, OPEN_READ_FLAGS);
		const verifySt = fstatSync(verifyFd);
		if (!verifySt.isFile() || verifySt.size !== st.size) return { ok: false, code: 'invalid' };
		const verifyHash = createHash('sha256');
		let verifyTotal = 0;
		while (verifyTotal < st.size) {
			const want = Math.min(STAGE_CHUNK_BYTES, st.size - verifyTotal);
			const n = readSync(verifyFd, buf, 0, want, verifyTotal);
			if (n <= 0) break;
			verifyHash.update(buf.subarray(0, n));
			verifyTotal += n;
		}
		safeClose(verifyFd); verifyFd = undefined;
		if (verifyTotal !== st.size || verifyHash.digest('hex') !== srcHash.digest('hex')) {
			return { ok: false, code: 'invalid' };
		}
		ok = true;
		const staged = stagePath;
		let cleaned = false;
		return {
			ok: true,
			stagePath: staged,
			size: st.size,
			cleanup: () => {
				if (cleaned) return;
				cleaned = true;
				safeUnlink(staged);
			}
		};
	} catch (error) {
		if (stagingWrite && READONLY_CODES.has(String(error?.code ?? ''))) {
			return { ok: false, code: 'readonly' };
		}
		return { ok: false, code: 'invalid' };
	} finally {
		safeClose(inFd);
		safeClose(outFd);
		safeClose(verifyFd);
		if (!ok && created) safeUnlink(stagePath);
	}
}

/** OneBot 这次调用是不是超时（SnowLuma 的 call 超时文案是「<action> 超时」）。 */
export function isQqFileTimeoutError(error) {
	const msg = String(error instanceof Error ? error.message : error ?? '');
	return /超时|timed?\s*out/i.test(msg) || String(error?.code ?? '') === 'ETIMEDOUT';
}

/**
 * 给主人看的失败原因：保留错误码那类可诊断信息，剥掉绝对路径、凭据和过长尾巴。
 * 绝不把绝对路径 / token 原样回显到聊天里。
 */
export function sanitizeQqFileFailureReason(error) {
	let msg = String(error instanceof Error ? error.message : error ?? '').trim();
	if (msg === '') return '发送时报错了';
	msg = msg
		.replace(/[A-Za-z]:\\[^\s'"，。；]*/g, '[路径]')
		.replace(/(?:\/[^\s'"，。；]+){2,}/g, '[路径]')
		.replace(/\b(?:access[_-]?token|token|password|passwd|secret|authorization)\s*[:=]\s*[^\s'"，。；]*/gi, '[凭据]')
		.replace(/\s+/g, ' ')
		.trim();
	if (msg === '') return '发送时报错了';
	return msg.length > 80 ? `${msg.slice(0, 80)}…` : msg;
}

/** 本轮发送者 QQ uid 列表（只认入站消息里跟着 source 走的真身，不认会话历史/昵称）。 */
function senderUidsOf(turn) {
	if (!turn) return [];
	if (Array.isArray(turn.speakers)) {
		return turn.speakers.map((s) => (typeof s === 'string' ? s : String(s?.userId ?? ''))).filter((x) => x !== '');
	}
	if (Array.isArray(turn.senderUids)) return turn.senderUids.map((x) => String(x ?? '')).filter((x) => x !== '');
	const one = String(turn.userId ?? '').trim();
	return one === '' ? [] : [one];
}

/**
 * 执行时三重校验（不缓存于会话开始，工具执行与护栏兜底共用）：
 *   ① 本轮真实入站来源是 QQ（sourceKind、fromUs、非 proactive、本轮 channelId 就是当前通道）；
 *   ② 当前目标通道是 QQ 主人私聊；
 *   ③ 本轮发送者有且只有一个，且 QQ uid 等于配置的主人 UIN、也等于私聊通道的对端。
 * 群聊单独标 group=true，调用方回群聊文案；其余不匹配统一回 turn 文案（不给探测者区分是哪条没过）。
 * @returns {{ok:boolean, group:boolean, channelId:string}}
 */
export function checkQqFileTurn({ turn, sessionChannelId, boundChannelId, masterUin, isMasterPrivateChat, sourceQq = 'fish-soul/qq' } = {}) {
	const channels = [turn?.channelId, sessionChannelId, boundChannelId].map((x) => String(x ?? '').trim()).filter((x) => x !== '');
	const channelId = channels[0] ?? '';
	const group = platformOf(channelId) === 'qq' && splitChannelId(channelId)[0] === 'group';
	const deny = { ok: false, group, channelId };
	const master = String(masterUin ?? '').trim();
	if (master === '' || channelId === '') return deny;
	// 当前通道的几个来源必须指向同一个聊天（共享会话里本轮从别的通道进来就别借 QQ 私聊发文件）。
	if (new Set(channels).size > 1) return deny;
	const [kind, id] = splitChannelId(channelId);
	if (platformOf(channelId) !== 'qq' || kind !== 'private' || id !== master) return deny;
	if (typeof isMasterPrivateChat !== 'function' || isMasterPrivateChat(channelId) !== true) return deny;
	if (!turn || turn.sourceKind !== sourceQq || turn.fromUs !== true || turn.proactive === true) return deny;
	const senders = senderUidsOf(turn);
	if (senders.length !== 1 || senders[0] !== master) return deny;
	return { ok: true, group: false, channelId };
}
