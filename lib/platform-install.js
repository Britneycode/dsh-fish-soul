/**
 * platform-install.js —— 插件目录的一键安装 / 升级 / 卸载（经宿主 pluginManager 执行）。
 *
 * 安全边界：
 *  - 永远只从固定 `registry.json` 查表解析 `{ npm, version }`，绝不接受前端传入任意包名或版本；
 *  - 拒绝以 `dsh-fish-soul` 本身为操作目标；
 *  - 模块级 `inFlight` 互斥锁避免并发写 profile；
 *  - 宿主没有 `pluginManager` 服务时返回可复制的 CLI 兜底命令。
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { dshHome } from './db.js';
import { loadPlatformCatalog } from './platform-catalog.js';
import { installInfo } from './update-check.js';

const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const NPM_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u;
const EXACT_VER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const REFUSAL_TEXT = {
	'already-installed': '宿主认为该插件已安装',
	'not-removable': '该插件由宿主托管，不能移除',
	'bundle-in-use': '该插件正在使用中，暂时不能移除',
	'stop-profile': '请先停止当前 profile 后再移除',
	'management-required': '该 profile 由宿主桌面端管理，不能直接改动',
	'incompatible-version': '该版本与当前 DSH 不兼容，宿主已拒绝'
};

const CATALOG_OP_TIMEOUT_MS = 120_000;
let inFlight = false;

function withOpTimeout(promise, ms) {
	let timer;
	return Promise.race([
		Promise.resolve(promise).finally(() => clearTimeout(timer)),
		new Promise((_, reject) => {
			timer = setTimeout(() => reject(Object.assign(new Error('操作超时，结果未知，请重启或核实状态后再决定，不要盲目重试'), { code: 'OUTCOME_UNKNOWN' })), ms);
			timer.unref?.();
		})
	]);
}

/**
 * 查找支持 installBundle + removeBundle 的宿主插件管理服务。
 * @param {object} ctx
 * @returns {object | null}
 */
export function catalogPluginManagerOf(ctx) {
	const has = (v) => v && typeof v.installBundle === 'function' && typeof v.removeBundle === 'function' ? v : null;
	const names = ['pluginManager', 'plugin-manager'];
	if (typeof ctx?.get === 'function') {
		for (const name of names) {
			try {
				const v = has(ctx.get(name));
				if (v !== null) return v;
			} catch { /* 继续试下一个候选名 */ }
		}
	}
	for (const name of names) {
		try {
			const v = has(ctx?.[name]);
			if (v !== null) return v;
		} catch { /* 继续试下一个候选名 */ }
	}
	return null;
}

/**
 * 推导当前运行中的 DSH profile 目录。
 * @param {{ dshHomeDir?: string, selfPath?: string, profileName?: string }} [opts]
 * @returns {string | null}
 */
export function detectProfileDir({ dshHomeDir, selfPath, profileName } = {}) {
	try {
		const home = resolve(dshHomeDir ?? dshHome());
		const profilesRoot = resolve(home, 'profiles');
		const self = selfPath ?? installInfo().path;
		if (self) {
			const rel = relative(profilesRoot, resolve(self));
			if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) {
				const seg = rel.split(sep)[0];
				if (seg && seg !== '.' && seg !== '..') return join(profilesRoot, seg);
			}
		}
		const name = String(profileName || process.env.DSH_PROFILE || 'desktop').trim();
		if (name && !/[/\\]/.test(name) && name !== '.' && name !== '..') {
			const candidate = join(profilesRoot, name);
			if (existsSync(join(candidate, 'package.json'))) return candidate;
		}
	} catch { /* 目录不可读时退回空 */ }
	return null;
}

function readJsonSafe(filePath) {
	try {
		return JSON.parse(readFileSync(filePath, 'utf8'));
	} catch {
		return null;
	}
}

/**
 * 检测目录里声明了 npm 包的条目在当前 profile 中的安装状态。
 * @param {Array<{ id?: string, install?: { npm?: string, version?: string } }>} plugins
 * @param {{ profileDir?: string | null }} [opts]
 * @returns {Record<string, { installed: boolean, version: string, isLink: boolean }>}
 */
export function inspectInstalledCatalogPackages(plugins, { profileDir } = {}) {
	const out = {};
	const dir = profileDir === undefined ? detectProfileDir() : profileDir;
	if (!dir || !Array.isArray(plugins)) return out;
	const pkgJson = readJsonSafe(join(dir, 'package.json'));
	const deps = pkgJson && typeof pkgJson.dependencies === 'object' && pkgJson.dependencies ? pkgJson.dependencies : {};
	const bundles = Array.isArray(pkgJson?.dsh?.profile?.bundles) ? pkgJson.dsh.profile.bundles : [];
	const nmRoot = resolve(dir, 'node_modules');
	for (const p of plugins) {
		const npm = p?.install?.npm;
		if (typeof p?.id !== 'string' || typeof npm !== 'string' || !NPM_NAME_RE.test(npm) || npm === 'dsh-fish-soul' || npm.startsWith('@deepseek-ai/')) continue;
		const depSpec = typeof deps[npm] === 'string' ? deps[npm] : '';
		const isLink = depSpec.startsWith('link:') || depSpec.startsWith('file:');
		const inBundles = bundles.includes(npm);
		let nmVersion = '';
		const nmPkg = resolve(nmRoot, ...npm.split('/'), 'package.json');
		const rel = relative(nmRoot, nmPkg);
		if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && existsSync(nmPkg)) {
			const parsed = readJsonSafe(nmPkg);
			if (typeof parsed?.version === 'string') nmVersion = parsed.version;
		}
		if (depSpec || inBundles || nmVersion) {
			const cleanSpec = depSpec && !isLink ? depSpec.replace(/^[~^]/, '') : '';
			out[p.id] = { installed: true, version: nmVersion || cleanSpec, isLink };
		}
	}
	return out;
}

/**
 * 给 GET /platform-catalog 的响应附加宿主能力与安装状态。
 * @param {object} result
 * @param {{ ctx?: object, profileDir?: string | null }} [opts]
 */
export function enrichCatalogPayload(result, { ctx, profileDir } = {}) {
	const pm = catalogPluginManagerOf(ctx);
	const canManage = pm !== null;
	const canUpdate = pm !== null && (typeof pm.updateBundle === 'function' || (typeof pm.removeBundle === 'function' && typeof pm.installBundle === 'function'));
	const installedPackages = result?.ok && Array.isArray(result.plugins)
		? inspectInstalledCatalogPackages(result.plugins, { profileDir })
		: {};
	return { canManage, canUpdate, installedPackages };
}

function formatManagerError(outcome, actionLabel) {
	const res = outcome?.result ?? outcome ?? {};
	const err = res?.error ?? outcome?.error;
	const code = typeof err?.code === 'string' ? err.code : '';
	const mapped = code ? (REFUSAL_TEXT[code] ?? '') : '';
	const raw = typeof err?.diagnostic === 'string' && err.diagnostic
		? err.diagnostic
		: typeof err?.message === 'string' && err.message
			? err.message
			: typeof outcome === 'string'
				? outcome
				: code;
	const restored = outcome?.restore?.application === 'applied' ? '（已回滚到原版本）' : '';
	const detail = mapped && raw && raw !== code ? `${mapped}：${raw}` : (mapped || raw || '宿主拒绝了这次操作');
	return `${actionLabel}未完成：${detail}${restored}`;
}

function interpretOutcome(outcome, { actionLabel, id, npm, version }) {
	const res = outcome?.result ?? outcome ?? {};
	const app = res?.application;
	if (app === 'applied' || app === 'restart-required' || app === 'overridden') {
		return { ok: true, id, npm, version, application: app, restart: app !== 'applied' };
	}
	if (app === 'failed' || app === 'cancelled' || typeof outcome === 'string' || res?.error) {
		return { ok: false, error: formatManagerError(outcome, actionLabel) };
	}
	return { ok: true, id, npm, version, application: 'restart-required', restart: true };
}

function cliCommand(action, npm, version) {
	return action === 'uninstall'
		? `dsh plugin --profile web remove ${npm}`
		: `dsh plugin --profile web add ${npm}@${version}`;
}

async function resolveCatalogEntry(id, loadCatalog, { expectedNpm, expectedVersion } = {}) {
	const cleanId = String(id ?? '').trim();
	if (!cleanId || cleanId.length > 60 || !ID_RE.test(cleanId)) {
		return { ok: false, error: '插件 id 无效' };
	}
	const catalog = await loadCatalog();
	if (!catalog?.ok || !Array.isArray(catalog.plugins)) {
		return { ok: false, error: catalog?.error || '目录暂时不可用，请稍后重试。' };
	}
	const entry = catalog.plugins.find((p) => p.id === cleanId);
	if (!entry) return { ok: false, error: '目录中未找到该插件' };
	const install = entry.install;
	if (!install || typeof install.npm !== 'string' || typeof install.version !== 'string') {
		return { ok: false, error: '该插件暂不支持从目录一键安装' };
	}
	if (install.npm === 'dsh-fish-soul' || install.npm.startsWith('@deepseek-ai/') || !NPM_NAME_RE.test(install.npm) || !EXACT_VER_RE.test(install.version)) {
		return { ok: false, error: '插件包信息无效，已拒绝执行' };
	}
	if ((expectedNpm !== undefined && install.npm !== expectedNpm) || (expectedVersion !== undefined && install.version !== expectedVersion)) {
		return { ok: false, error: '远端目录中的包名或版本已变化，已拒绝执行，请刷新目录重新确认' };
	}
	return { ok: true, id: entry.id, npm: install.npm, version: install.version };
}

async function runCatalogMutation({ ctx, id, action, actionLabel, expectedNpm, expectedVersion, timeoutMs = CATALOG_OP_TIMEOUT_MS, loadCatalog = loadPlatformCatalog }) {
	if (inFlight) return { ok: false, error: '另一个插件操作正在进行，请稍后再试' };
	inFlight = true;
	let command = '';
	try {
		const target = await resolveCatalogEntry(id, loadCatalog, { expectedNpm, expectedVersion });
		if (!target.ok) return target;
		const { npm, version } = target;
		command = cliCommand(action, npm, version);
		const pm = catalogPluginManagerOf(ctx);
		if (pm === null) {
			return { ok: false, error: '当前宿主没有插件管理服务，请复制下方命令在命令行操作', command };
		}
		const spec = `${npm}@${version}`;
		if (action === 'install') {
			const outcome = await withOpTimeout(pm.installBundle(spec), timeoutMs);
			const parsed = interpretOutcome(outcome, { actionLabel, id: target.id, npm, version });
			return parsed.ok ? parsed : { ...parsed, command };
		}
		if (action === 'uninstall') {
			const outcome = await withOpTimeout(pm.removeBundle(npm), timeoutMs);
			const parsed = interpretOutcome(outcome, { actionLabel, id: target.id, npm, version });
			return parsed.ok ? parsed : { ...parsed, command };
		}
		if (typeof pm.updateBundle === 'function') {
			const outcome = await withOpTimeout(pm.updateBundle(npm, version), timeoutMs);
			const parsed = interpretOutcome(outcome, { actionLabel, id: target.id, npm, version });
			return parsed.ok ? parsed : { ...parsed, command };
		}
		const removed = interpretOutcome(await withOpTimeout(pm.removeBundle(npm), timeoutMs), { actionLabel: '移除旧版本', id: target.id, npm, version });
		if (!removed.ok) return { ...removed, command };
		const installed = interpretOutcome(await withOpTimeout(pm.installBundle(spec), timeoutMs), { actionLabel: '安装新版本', id: target.id, npm, version });
		if (!installed.ok) {
			return { ok: false, error: `旧版本已移除，但新版本安装失败：${installed.error}；可重试安装或用下方命令补装`, command };
		}
		return installed;
	} catch (error) {
		const outcomeUnknown = error?.code === 'OUTCOME_UNKNOWN';
		return { ok: false, ...(outcomeUnknown ? { outcomeUnknown: true, command } : {}), error: `${actionLabel}失败：${error instanceof Error ? error.message : String(error)}` };
	} finally {
		inFlight = false;
	}
}

export function installCatalogPlugin({ ctx, id, expectedNpm, expectedVersion, timeoutMs, loadCatalog = loadPlatformCatalog }) {
	return runCatalogMutation({ ctx, id, action: 'install', actionLabel: '安装', expectedNpm, expectedVersion, timeoutMs, loadCatalog });
}

export function updateCatalogPlugin({ ctx, id, expectedNpm, expectedVersion, timeoutMs, loadCatalog = loadPlatformCatalog }) {
	return runCatalogMutation({ ctx, id, action: 'update', actionLabel: '更新', expectedNpm, expectedVersion, timeoutMs, loadCatalog });
}

export function uninstallCatalogPlugin({ ctx, id, expectedNpm, expectedVersion, timeoutMs, loadCatalog = loadPlatformCatalog }) {
	return runCatalogMutation({ ctx, id, action: 'uninstall', actionLabel: '卸载', expectedNpm, expectedVersion, timeoutMs, loadCatalog });
}
