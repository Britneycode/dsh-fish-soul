#!/usr/bin/env node
/**
 * 推进 npm `stable` dist-tag：满观察期、证据完整的最新版本自动前进。
 *
 * 为什么要有这个脚本（2026-12-10）：
 *   `latest` 由 release.yml 每次发版自动前进；`stable` 原先靠主人手动
 *   `npm dist-tag add`。手动通道的代价是「发了版，稳定版永远停在上一版」。
 *   现在改成每天检查一次：发布满 OBSERVE_DAYS 天、tag / CI / Release 证据齐全才动；
 *   任何查询失败就原地不动，绝不猜着推进。hotfix 在 Release 正文写
 *   `**Urgent release:**`（行首标记，可跟说明）可越过观察期（与 magpie 同款标记）。
 *
 * 用法：
 *   node scripts/stable-channel.mjs                      # 查一遍，有候选就推进
 *   node scripts/stable-channel.mjs --dry-run            # 只打印会推什么，不写
 *   node scripts/stable-channel.mjs --dry-run --now 2026-12-15T00:00:00Z
 *                                                        # 用注入时间演练（只读，仅 dry-run）
 *   node scripts/stable-channel.mjs --version 0.19.48    # 只考虑指定版本（人工介入）
 *
 * 环境：
 *   NPM_TOKEN                写 dist-tag 用（CI 里是 repo secret NPM_TOKEN）；
 *                            通过临时 .npmrc 的 ${NPM_TOKEN} 展开传入，不进命令行
 *   GITHUB_TOKEN / GH_TOKEN  读 GitHub API；本机未设置时回落到 `gh auth token`
 *   GITHUB_REPOSITORY        owner/repo；未设置时从 origin remote 解析
 *
 * 退出码：
 *   0  正常（含「没有候选」与「网络抖动 / 5xx ⇒ 不推进」——定时任务不该因此标红）
 *   1  权限错误（npm / GitHub 401 / 403）、写 dist-tag 失败、写后回读失败
 *   2  用法错误
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 观察期：发布时间满这么多天才推进（除非 Release 标了 urgent）。 */
export const OBSERVE_DAYS = 3;

/** Release 正文行首的紧急标记；与 magpie 的约定一致。 */
export const URGENT_MARK = '**Urgent release:**';

/**
 * 围栏行：至多 3 个空格缩进 + 至少 3 个相同字符（``` 或 ~~~），
 * 其后只能是空白或语言标识。正文里以三反引号开头的行不算围栏。
 */
function isFenceLine(line) {
	const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
	if (m === null) return false;
	const rest = m[2].trim();
	return rest === '' || /^[A-Za-z0-9_+#.-]+$/.test(rest);
}

/**
 * Release 正文是否标了 urgent。
 *
 * 只认行首标记（前面可有空白，后面可为空 / 空白 / 标点，代码块里的不算）。
 * 用 includes 会把提到这个标记的正文也当成紧急版本：0.19.49 的 Release
 * 介绍过该功能，stable 因此被提前推进。
 */
function hasUrgentMark(body) {
	if (typeof body !== 'string') return false;
	let inCode = false;
	for (const raw of body.split(/\r?\n/)) {
		if (isFenceLine(raw)) {
			inCode = !inCode;
			continue;
		}
		if (inCode) continue;
		const line = raw.trim();
		if (!line.startsWith(URGENT_MARK)) continue;
		const rest = line.slice(URGENT_MARK.length);
		if (rest === '' || /^[\s\p{P}]/u.test(rest)) return true;
	}
	return false;
}

const PACKAGE_NAME = 'dsh-fish-soul';
const DAY_MS = 86_400_000;
const NPM_CLI = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');

const log = (...args) => console.log('[stable-channel]', ...args);
const warn = (...args) => console.error('[stable-channel]', ...args);

/**
 * 跑 npm 子命令。
 *
 * Windows 上 `npm` 是 npm.cmd，execFile 直接调会 ENOENT；用 `shell: true` 又会触发
 * Node 24 的 DEP0190（参数不转义）。所以优先用当前 Node 自带的 npm-cli.js，
 * 找不到再退回 shell（Linux / CI 上就是普通 `npm`）。
 */
function npmRun(args, opts = {}) {
	const base = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
	if (process.platform === 'win32' && existsSync(NPM_CLI)) {
		return execFileSync(process.execPath, [NPM_CLI, ...args], { ...base, ...opts });
	}
	try {
		return execFileSync('npm', args, { ...base, ...opts });
	} catch (err) {
		if (process.platform !== 'win32' || err.code !== 'ENOENT') throw err;
		return execFileSync('npm.cmd', args, { ...base, ...opts, shell: true });
	}
}

/** 401 / 403 / ENEEDAUTH 是配置错（必须让人看见），其余当网络抖动（原地不动）。 */
function isAuthError(err) {
	if (err === null || typeof err !== 'object') return false;
	if (err.status === 401 || err.status === 403) return true;
	const text = `${err.message ?? ''}\n${err.stderr ?? ''}`;
	return /(?:^|\s)E40[13](?:\s|$)|ENEEDAUTH|HTTP 40[13](?:\s|$)/.test(text);
}

/** 解析 `1.2.3` / `1.2.3-beta.1`；不合法返回 null。 */
function parseSemver(version) {
	if (typeof version !== 'string') return null;
	const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim());
	if (m === null) return null;
	return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ?? '' };
}

/**
 * semver 比较：a < b 返回 -1，相等 0，a > b 返回 1。
 * 预发布版按字典序排在正式版之前（候选本来就排除预发布，这里只保证不回退）。
 */
export function compareVersions(a, b) {
	const x = parseSemver(a);
	const y = parseSemver(b);
	if (x === null || y === null) throw new TypeError(`不是合法 semver：${x === null ? a : b}`);
	for (const k of ['major', 'minor', 'patch']) {
		if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
	}
	if (x.prerelease === y.prerelease) return 0;
	if (x.prerelease === '') return 1;
	if (y.prerelease === '') return -1;
	return x.prerelease < y.prerelease ? -1 : 1;
}

/**
 * 从 `npm view dsh-fish-soul time --json` 的结果里列出候选版本（新的在前）。
 * 排除 created / modified、非 semver、预发布版，以及不高于当前 stable 的版本。
 *
 * @param {Record<string, string>} times
 * @param {string|null} currentStable
 * @returns {Array<{ version: string, publishedAt: string }>}
 */
export function listCandidates(times, currentStable = null) {
	if (times === null || typeof times !== 'object' || Array.isArray(times)) return [];
	if (currentStable !== null && currentStable !== '' && parseSemver(currentStable) === null) return [];
	const out = [];
	for (const [version, publishedAt] of Object.entries(times)) {
		if (version === 'created' || version === 'modified') continue;
		if (typeof publishedAt !== 'string') continue;
		const semver = parseSemver(version);
		if (semver === null || semver.prerelease !== '') continue;
		if (currentStable !== null && currentStable !== '' && compareVersions(version, currentStable) <= 0) continue;
		out.push({ version, publishedAt });
	}
	out.sort((a, b) => compareVersions(b.version, a.version));
	return out;
}

/**
 * 纯函数：选出可以推进 stable 的版本；没有返回 null。
 *
 * @param {object} input
 * @param {Record<string, string>} input.times npm `time` 文档（含 created / modified）
 * @param {string|null} input.currentStable 当前 stable 指向的版本（没有就是 null）
 * @param {Record<string, { tagExists?: boolean, ciGreen?: boolean, release?: { draft?: boolean, prerelease?: boolean, body?: string } }>} input.evidence
 *   每个候选的证据：tag 是否存在、tag 提交的 CI 是否绿、Release 是否 draft / prerelease、正文是否在行首标了 urgent
 * @param {number|Date} input.now 注入当前时间（测试用；不传取 Date.now）
 * @param {number} input.observeDays 观察期（天）
 * @returns {string|null}
 */
export function pickStableCandidate({
	times,
	currentStable = null,
	evidence = {},
	now = Date.now(),
	observeDays = OBSERVE_DAYS
} = {}) {
	const nowMs = now instanceof Date ? now.getTime() : Number(now);
	if (!Number.isFinite(nowMs)) return null;
	for (const { version, publishedAt } of listCandidates(times, currentStable)) {
		const ev = evidence[version];
		if (!ev || ev.tagExists !== true || ev.ciGreen !== true) continue;
		const rel = ev.release;
		if (!rel || rel.draft === true || rel.prerelease === true) continue;
		const publishedMs = Date.parse(publishedAt);
		if (!Number.isFinite(publishedMs)) continue;
		const urgent = hasUrgentMark(rel.body);
		// 恰好满 observeDays 天（差值等于阈值）允许推进：用 < 而不是 <=。
		if (!urgent && nowMs - publishedMs < observeDays * DAY_MS) continue;
		return version;
	}
	return null;
}

/** `npm view ... --json`，失败抛错（保留 npm 原始错误，供 401/403 分级）。 */
function npmJson(args) {
	const raw = npmRun(['view', PACKAGE_NAME, ...args, '--json']);
	return JSON.parse(raw);
}

/** npm 发布时间表；网络 / 5xx 失败返回 null，401/403 继续抛给调用方。 */
function readTimes() {
	try {
		const data = npmJson(['time']);
		if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('返回不是对象');
		return data;
	} catch (err) {
		if (isAuthError(err)) throw err;
		warn(`读取 npm 发布时间表失败：${err.message}`);
		return null;
	}
}

/**
 * npm dist-tags。网络 / 5xx 失败返回 { ok: false }；没有 stable 标签返回 { ok: true, stable: null }。
 * 两种情况必须分开：前者不推进，后者是「首次设置 stable」。401/403 继续抛。
 */
function readDistTags({ quiet = false } = {}) {
	try {
		const data = npmJson(['dist-tags']);
		if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('返回不是对象');
		return { ok: true, stable: typeof data.stable === 'string' ? data.stable : null };
	} catch (err) {
		if (isAuthError(err)) throw err;
		if (!quiet) warn(`读取 npm dist-tags 失败：${err.message}`);
		return { ok: false, stable: null };
	}
}

function resolveRepo() {
	if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
	try {
		const url = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim().replace(/\.git$/, '');
		const m = /github\.com[:/]([^/:]+\/[^/]+)$/.exec(url);
		if (m !== null) return m[1];
	} catch {
		// 没有 origin（例如从 npm 包解出来的副本）—— 调用方会报「无法确定仓库」
	}
	return null;
}

function resolveGithubToken() {
	if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
	if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
	try {
		const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
		return token || null;
	} catch {
		return null;
	}
}

/** GitHub REST GET；404 返回 body=null，其他非 2xx 带 status 抛错（401/403 会被分级）。 */
async function githubGet(path, token) {
	const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-fish-soul-stable-channel' };
	if (token) headers.Authorization = `Bearer ${token}`;
	let res;
	try {
		res = await fetch(`https://api.github.com${path}`, { headers });
	} catch (err) {
		throw new Error(`GitHub API 请求失败（${path}）：${err.message}`);
	}
	if (res.status === 404) return { status: 404, body: null };
	if (!res.ok) {
		const err = new Error(`GitHub API ${path} 返回 HTTP ${res.status}`);
		err.status = res.status;
		throw err;
	}
	try {
		return { status: res.status, body: await res.json() };
	} catch (err) {
		throw new Error(`GitHub API ${path} 返回的不是 JSON：${err.message}`);
	}
}

/**
 * 按版本从新到旧收集证据，遇到第一个「全部满足」的版本就停。
 * 只有 GitHub 查询失败才抛错；不满足条件的版本记日志后继续看下一个。
 */
async function collectEvidence({ candidates, repo, token, nowMs, log: logLine = log, getJson = githubGet }) {
	const evidence = {};
	for (const { version, publishedAt } of candidates) {
		const tag = `v${version}`;
		const relRes = await getJson(`/repos/${repo}/releases/tags/${tag}`, token);
		if (relRes.status === 404) {
			logLine(`${version}：没有 GitHub Release ${tag}，跳过`);
			continue;
		}
		const release = relRes.body ?? {};
		if (release.draft || release.prerelease) {
			logLine(`${version}：Release ${tag} 是 draft / prerelease，跳过`);
			continue;
		}
		const urgent = hasUrgentMark(release.body);
		const publishedMs = Date.parse(publishedAt);
		const ageDays = Number.isFinite(publishedMs) ? (nowMs - publishedMs) / DAY_MS : NaN;
		if (!urgent && !(ageDays >= OBSERVE_DAYS)) {
			const age = Number.isFinite(ageDays) ? `${ageDays.toFixed(2)} 天` : '时间未知';
			logLine(`${version}：发布 ${age}，未满 ${OBSERVE_DAYS} 天观察期（Release 无 urgent 标记），跳过`);
			continue;
		}

		const refRes = await getJson(`/repos/${repo}/git/ref/tags/${tag}`, token);
		if (refRes.status === 404) {
			logLine(`${version}：tag ${tag} 不存在，跳过`);
			continue;
		}
		let sha = refRes.body?.object?.sha;
		if (refRes.body?.object?.type === 'tag') {
			const tagRes = await getJson(`/repos/${repo}/git/tags/${sha}`, token);
			if (tagRes.status === 404) {
				logLine(`${version}：tag ${tag} 的对象读不到，跳过`);
				continue;
			}
			sha = tagRes.body?.object?.sha;
		}
		if (!sha) throw new Error(`读不到 tag ${tag} 指向的提交`);

		const checksRes = await getJson(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`, token);
		const gateRuns = (checksRes.body?.check_runs ?? []).filter((c) => c.name === 'merge-gate');
		gateRuns.sort((a, b) => {
			const ta = Date.parse(a.completed_at ?? a.started_at ?? '') || 0;
			const tb = Date.parse(b.completed_at ?? b.started_at ?? '') || 0;
			if (tb !== ta) return tb - ta;
			return (Number(b.id) || 0) - (Number(a.id) || 0);
		});
		const gate = gateRuns[0];
		const ciGreen = gate?.conclusion === 'success';

		evidence[version] = {
			tagExists: true,
			ciGreen,
			release: { draft: false, prerelease: false, body: typeof release.body === 'string' ? release.body : '' }
		};
		logLine(
			`${version}：证据（CI ${ciGreen ? '绿' : '未绿'}，urgent=${urgent ? '是' : '否'}，` +
				`${Number.isFinite(ageDays) ? `${ageDays.toFixed(2)} 天` : '时间未知'}）`
		);
		if (ciGreen) break;
	}
	return evidence;
}

/**
 * 写 stable dist-tag。token 不放进命令行：写一个临时 .npmrc（只含 ${NPM_TOKEN} 占位），
 * 通过 npm_config_userconfig 指给 npm，token 只经环境变量传递；用完即删。
 *
 * @param {string} version
 * @param {string} token
 * @param {{ runNpm?: (args: string[], opts?: object) => unknown }} [deps]
 */
export function writeDistTag(version, token, { runNpm = npmRun } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh-stable-'));
	const npmrc = join(dir, '.npmrc');
	try {
		writeFileSync(npmrc, '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n');
		runNpm(['dist-tag', 'add', `${PACKAGE_NAME}@${version}`, 'stable'], {
			env: { ...process.env, NPM_TOKEN: token, npm_config_userconfig: npmrc }
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * CLI 主流程。依赖可注入（测试用假 npm / 假 GitHub）：
 * overrides = { env, now, log, warn, readTimes, readDistTags, collectEvidence,
 *               resolveRepo, resolveGithubToken, writeDistTag, sleep, pickStableCandidate }
 *
 * @param {string[]} argv
 * @param {object} [overrides]
 * @returns {Promise<number>} 退出码
 */
export async function runStableChannel(argv = [], overrides = {}) {
	const emit = overrides.log ?? log;
	const emitWarn = overrides.warn ?? warn;
	const env = overrides.env ?? process.env;
	const readTimesFn = overrides.readTimes ?? readTimes;
	const readDistTagsFn = overrides.readDistTags ?? readDistTags;
	const collect = overrides.collectEvidence ?? collectEvidence;
	const repoFn = overrides.resolveRepo ?? resolveRepo;
	const tokenFn = overrides.resolveGithubToken ?? resolveGithubToken;
	const writeFn = overrides.writeDistTag ?? writeDistTag;
	const sleepFn = overrides.sleep ?? sleep;
	const pick = overrides.pickStableCandidate ?? pickStableCandidate;
	const clock = overrides.now ?? Date.now;

	const dryRun = argv.includes('--dry-run');
	const versionIdx = argv.indexOf('--version');
	if (versionIdx >= 0 && (argv[versionIdx + 1] === undefined || argv[versionIdx + 1].startsWith('--'))) {
		emitWarn('--version 需要版本号');
		return 2;
	}
	const onlyVersion = versionIdx >= 0 ? argv[versionIdx + 1] : '';
	if (onlyVersion && parseSemver(onlyVersion) === null) {
		emitWarn(`--version 不是合法 semver：${onlyVersion}`);
		return 2;
	}
	let nowMs = typeof clock === 'function' ? clock() : Number(clock);
	const nowIdx = argv.indexOf('--now');
	if (nowIdx >= 0) {
		if (!dryRun) {
			emitWarn('--now 只能和 --dry-run 一起用');
			return 2;
		}
		const raw = argv[nowIdx + 1];
		const parsed = raw === undefined ? Number.NaN : Date.parse(raw);
		if (!Number.isFinite(parsed)) {
			emitWarn('--now 需要可解析的时间（例如 2026-12-15T00:00:00Z）');
			return 2;
		}
		nowMs = parsed;
	}

	let times;
	try {
		times = readTimesFn();
	} catch (err) {
		if (isAuthError(err)) {
			emitWarn(`npm 权限错误（${err.message}）⇒ 检查 NPM_TOKEN，本轮失败`);
			return 1;
		}
		emitWarn(`读取 npm 发布时间表失败：${err.message} ⇒ 本轮不推进`);
		return 0;
	}
	if (times === null) {
		emit('npm 发布时间表查询失败 ⇒ 本轮不推进');
		return 0;
	}

	let tags;
	try {
		tags = readDistTagsFn();
	} catch (err) {
		if (isAuthError(err)) {
			emitWarn(`npm 权限错误（${err.message}）⇒ 检查 NPM_TOKEN，本轮失败`);
			return 1;
		}
		emitWarn(`读取 npm dist-tags 失败：${err.message} ⇒ 本轮不推进`);
		return 0;
	}
	if (!tags || tags.ok !== true) {
		emit('npm dist-tags 查询失败 ⇒ 本轮不推进');
		return 0;
	}
	const stable = tags.stable ?? null;
	emit(`当前 stable = ${stable ?? '（没有）'}`);

	let candidates = listCandidates(times, stable);
	if (onlyVersion) candidates = candidates.filter((c) => c.version === onlyVersion);
	if (candidates.length === 0) {
		emit('没有可考虑的版本（不存在 / 预发布 / 不高于 stable）⇒ 不推进');
		return 0;
	}

	const repo = repoFn();
	if (repo === null) {
		emitWarn('无法确定 GitHub 仓库（GITHUB_REPOSITORY / origin remote）⇒ 不推进');
		return 0;
	}
	const token = tokenFn();

	let evidence;
	try {
		evidence = await collect({ candidates, repo, token, nowMs, log: emit });
	} catch (err) {
		if (isAuthError(err)) {
			emitWarn(`GitHub 权限错误（${err.message}）⇒ 检查 workflow 的 checks: read 与 token，本轮失败`);
			return 1;
		}
		emitWarn(`GitHub 查询失败 ⇒ 本轮不推进：${err.message}`);
		return 0;
	}

	const pickTimes = onlyVersion ? { [onlyVersion]: times[onlyVersion] } : times;
	const picked = pick({ times: pickTimes, currentStable: stable, evidence, now: nowMs });
	if (picked === null) {
		emit('没有满足条件的候选 ⇒ 不推进');
		return 0;
	}
	emit(`候选：${picked}${stable === null ? '（首次设置 stable）' : `（当前 stable ${stable}）`}`);

	if (dryRun) {
		emit(`--dry-run：会执行 npm dist-tag add ${PACKAGE_NAME}@${picked} stable`);
		return 0;
	}

	const npmToken = env.NPM_TOKEN;
	if (!npmToken) {
		emitWarn('缺少 NPM_TOKEN（repo secret），无法写 dist-tag ⇒ 本轮失败');
		return 1;
	}
	// 单调性护栏：读到写之间隔着多次 GitHub HTTP 往返；写前重读一次 dist-tags，若已被别人推进到 >= picked 就放弃写。
	try {
		const latestTags = readDistTagsFn({ quiet: true });
		if (latestTags && latestTags.ok === true && latestTags.stable !== null && compareVersions(latestTags.stable, picked) >= 0) {
			emit(`写前重读发现 stable 已前进到 ${latestTags.stable}（>= ${picked}），跳过写入`);
			return 0;
		}
	} catch (err) {
		if (isAuthError(err)) {
			emitWarn(`写前重读 npm dist-tags 权限错误（${err.message}）⇒ 检查 NPM_TOKEN，本轮失败`);
			return 1;
		}
		emitWarn(`写前重读 npm dist-tags 失败（${err.message}），继续按保守策略中止写入`);
		return 0;
	}
	try {
		writeFn(picked, npmToken);
	} catch (err) {
		emitWarn(`npm dist-tag add 失败：${err.message}`);
		return 1;
	}

	// 写后回读：registry 有传播延迟，轮询确认 stable 真的指到了新版本（或已被并发执行者推进到更高版本）。
	for (let i = 0; i < 15; i += 1) {
		let after;
		try {
			after = readDistTagsFn({ quiet: true });
		} catch (err) {
			if (isAuthError(err)) {
				emitWarn(`回读 npm dist-tags 权限错误（${err.message}）⇒ 本轮失败`);
				return 1;
			}
			after = { ok: false };
		}
		if (after && after.ok === true && after.stable !== null) {
			let cmp = -1;
			try { cmp = compareVersions(after.stable, picked); } catch { cmp = after.stable === picked ? 0 : -1; }
			if (cmp >= 0) {
				emit(`回读确认 stable = ${after.stable}`);
				return 0;
			}
		}
		await sleepFn(2000);
	}
	emitWarn(`写后回读未确认 stable = ${picked}（可能仍在传播，下一轮会重新核对）`);
	return 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	runStableChannel(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(err) => {
			warn(err?.stack ?? String(err));
			process.exitCode = 1;
		}
	);
}