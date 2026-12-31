/**
 * data-dir.js —— 数据目录可以让人自己挑。
 *
 * 为什么要有这个：默认所有东西都在 `$DSH_HOME/fish-soul` 下（真机 529MB，其中两个浏览器
 * profile 占 357MB）。系统盘紧张只能改 DSH_HOME，而那会把宿主其它插件一起挪走。
 *
 * 契约（`test/data-dir.mjs` 钉着）：
 *  - 没配 → 默认目录，行为与以前逐字节一致；
 *  - 配了、目标已有内容 → 直接用（上次搬过 / 用户自己搬过）；
 *  - 配了、目标空着、旧目录有数据 → 复制到 `<目标>.incoming`，逐文件核对大小，
 *    通过才改名成目标，旧目录改名 `fish-moved-<时间>` 留档；
 *  - 任何一步失败 → **回退旧目录继续跑，绝不空库启动**（半份数据比没有更糟）。
 */
import { cp, lstat, mkdir, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { dshHome, configPath, configuredDataDir, setActiveDataDir, fishSoulDir, getKv, setKv } from './db.js';
import { isInside, remapPathPrefix } from './path-guard.js';
import { stampLocal } from './time-util.js';

/** 配置文件里「上次生效的数据目录」的键名（搬完家写回，下次启动据此判断从哪搬）。 */
const ACTIVE_KEY = 'dataDirActive';

/**
 * 配置文件里「库里还有旧绝对路径没改完」的键名，值形如 `{ froms: [...], to }`
 * （兼容单源的老写法 `{ from, to }`）。
 *
 * 为什么要有（#545 评审 P1）：搬家成功之后库内路径改写如果失败（或进程在改写前就崩了），
 * 下次启动 `moved` 恒为 `false`，这件事就再也不会被重试 —— 旧路径永久悬空且没人知道。
 * 标记写在配置文件里而不是库里：搬家那一刻库还没打开，只有配置文件能跨过这段崩溃窗口。
 */
const PENDING_KEY = 'dataDirPendingRemap';

/**
 * 读配置文件原文（JSON 对象；读不到 / 不是对象 → `{}`）。
 * 写回时必须保留用户其它键，不能整份覆盖。
 */
function readConfig() {
	try {
		const v = JSON.parse(readFileSync(configPath(), 'utf8').replace(/^\uFEFF/, ''));
		return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
	} catch { return {}; }
}

/** 把配置写回去（保留其它键；写不进去只影响下次启动从哪搬，不影响本次）。 */
async function writeConfig(patch) {
	const next = { ...readConfig(), ...patch };
	try { await writeFile(configPath(), JSON.stringify(next, null, '\t'), 'utf8'); } catch { /* 同上 */ }
}

/** 上次生效的数据目录（配置文件里记的；没记 / 记的目录已不在 → `''`）。 */
function lastActiveDir() {
	const v = String(readConfig()[ACTIVE_KEY] ?? '').trim();
	if (v === '') return '';
	// 目录已不在：当作没记（用户手删了留档、或换了机器），否则会试图从空处搬家
	return existsSync(v) ? resolve(v) : '';
}

/**
 * 两个路径指向同一个目录吗（Windows 上大小写不敏感）。
 *
 * `resolve(a) === resolve(b)` 在 Windows 上会把 `D:\Fish-Soul` 与 `d:\fish-soul` 判成
 * 两个目录，过期标记判定因此可能把有效标记当残留删掉（#545 评审 P1）。统一走
 * `relative` —— 与 `path-guard.isInside` 同一判据。
 *
 * @param {string} a
 * @param {string} b
 * @param {typeof nodePath} [pathApi] 可注入 `path.win32` / `path.posix` 便于跨平台单测
 * @returns {boolean}
 */
export function sameDir(a, b, pathApi = nodePath) {
	const x = String(a ?? '').trim();
	const y = String(b ?? '').trim();
	if (x === '' || y === '') return false;
	return pathApi.relative(pathApi.resolve(x), pathApi.resolve(y)) === '';
}

/**
 * 算出这次搬家要记的待迁移来源：`{ froms, to }`。
 *
 * A→B 的库内改写还没做完时用户又搬到 C：标记直接覆盖成 `{ from: B, to: C }`，A 下的
 * 旧路径就再也没人改了（#545 评审 P1）。所以旧标记的目标正好等于本次来源时，把它
 * 原来的来源一起继承下来，逐个重映射到新目标。
 *
 * @param {{froms: string[], to: string}|null} prev 配置里已有的标记
 * @param {string} from 这次的来源目录
 * @param {string} to 这次的目标目录
 * @param {typeof nodePath} [pathApi]
 * @returns {{froms: string[], to: string}}
 */
export function mergeRemapSources(prev, from, to, pathApi = nodePath) {
	const target = String(to ?? '').trim();
	const sources = [];
	if (prev !== null && sameDir(prev.to, from, pathApi)) sources.push(...prev.froms);
	sources.push(String(from ?? '').trim());
	const froms = [];
	for (const src of sources) {
		if (src === '' || sameDir(src, target, pathApi)) continue; // 搬到自己是空操作
		if (froms.some((x) => sameDir(x, src, pathApi))) continue;
		froms.push(src);
	}
	return { froms, to: target };
}

/**
 * 还没做完的库内路径改写 `{ froms, to }`；没记 / 形状不对 → `null`。
 * 兼容只有单个来源的老标记 `{ from, to }`。
 * `to` / `froms` 必须是绝对路径字符串：数字、相对路径一旦被 `String()` 吃进去，
 * 改写会把库内路径指到进程 cwd 下的相对位置。
 */
function readPendingRemap() {
	const v = readConfig()[PENDING_KEY];
	if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
	if (typeof v.to !== 'string') return null;
	const to = v.to.trim();
	if (to === '' || !isAbsolute(to)) return null;
	const listed = Array.isArray(v.froms) ? v.froms : [v.from];
	const froms = [];
	for (const raw of listed) {
		if (typeof raw !== 'string') continue;
		const src = raw.trim();
		if (src !== '' && isAbsolute(src) && !sameDir(src, to)) froms.push(src);
	}
	return froms.length === 0 ? null : { froms, to };
}

/** 目录里有东西吗（跳过点开头的残留文件）。 */
async function hasContent(dir) {
	try {
		return (await readdir(dir)).some((n) => !n.startsWith('.'));
	} catch { return false; }
}

/** 相对路径 → 字节数（只收普通文件，软链跳过：复制它没意义）。 */
async function walk(root, prefix = '', out = new Map()) {
	let entries;
	try { entries = await readdir(root, { withFileTypes: true }); } catch { return out; }
	for (const e of entries) {
		const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
		if (e.isDirectory()) { await walk(join(root, e.name), rel, out); continue; }
		if (!e.isFile()) continue;
		try { out.set(rel, (await stat(join(root, e.name))).size); } catch { /* 读不到就不算，校验会报缺 */ }
	}
	return out;
}

/**
 * 逐文件核对字节数。只看「源里的每个文件目标都有、且一样大」——
 * 多出来的文件不管（.incoming 是新目录，多出来的只可能是并发写入）。
 */
export async function verifyCopy(from, to) {
	const a = await walk(from);
	const b = await walk(to);
	const missing = [];
	const wrong = [];
	for (const [rel, size] of a) {
		if (!b.has(rel)) missing.push(rel);
		else if (b.get(rel) !== size) wrong.push(`${rel}（${size} ≠ ${b.get(rel)}）`);
	}
	if (missing.length > 0 || wrong.length > 0) {
		const sample = [...missing, ...wrong].slice(0, 5).join('、');
		throw new Error(`复制后核对不符（${missing.length} 个缺失 / ${wrong.length} 个大小不同）：${sample}`);
	}
}

/**
 * 保证搬家目标的父目录存在。
 *
 * 盘根（`D:\`）不允许「创建」，`mkdir` 会抛 `EPERM` —— 这种错误没有信息量，由本函数吞掉；
 * `cp` 一般会自己补中间父目录，这里只是跨版本兜底，不依赖 `cp` 的实现细节。
 * 真机 2026-12-25：目标 `D:\fish-soul` 的父级正是盘根，旧实现无条件 `mkdir` → 搬家永远失败、
 * 静默回退旧目录：界面里保存成功、重开却一直落回 C 盘。
 *
 * @param {string} dir 父目录
 * @param {(path: string, opts: {recursive: boolean}) => Promise<unknown>} [mkdirFn] 便于测试模拟 EPERM
 */
export async function ensureParentDir(dir, mkdirFn = mkdir) {
	try { await mkdirFn(dir, { recursive: true }); } catch (error) { if (!existsSync(dir)) throw error; }
}

/**
 * 启动时决定数据放哪，必要时把数据搬到新目录。
 *
 * 必须在 `openDatabase()` 之前调用 —— 库路径就是这里钉下去的。
 *
 * 「从哪搬」不再只看默认目录：配置文件里记着上次生效的目录（`dataDirActive`），
 * 所以 自定义→默认、自定义A→自定义B 都能搬。没记（老安装）就按默认目录算。
 * 搬成功时额外带出 `from`（旧根），供 `remapAfterMove()` 把库内旧绝对路径改到新目录。
 * @returns {Promise<{dir: string, moved: boolean, archived: string, from?: string}>} archived = 旧目录改成的留档路径（没搬为空）；from 只有真的搬了才有
 */
export async function ensureDataDir({ log = () => {}, copy = cp } = {}) {
	const last = lastActiveDir();
	const from = last || join(dshHome(), 'fish-soul');
	const want = configuredDataDir();
	if (want === null && last !== '' && resolve(last) !== resolve(join(dshHome(), 'fish-soul'))) {
		// 用户清空了配置 = 「搬回默认目录」。默认目录就是目标，走下面同一条搬家流程。
		return moveTo(join(dshHome(), 'fish-soul'), { from, log, copy, back: true });
	}
	if (want === null || resolve(want) === resolve(from)) {
		// 没配（或配成上次在用的目录）时**不缓存**：让 fishSoulDir() 每次现拼 dshHome()，
		// 否则测试里换 DSH_HOME 会全部串到第一个 home 上（smoke 第 20 组就是这么挂的）。
		// ⚠️ 只有「回到默认」才清缓存；配的正好是上次在用的自定义目录时要钉住它。
		if (want === null) setActiveDataDir(null);
		else setActiveDataDir(want);
		return { dir: want ?? from, moved: false, archived: '' };
	}
	return moveTo(want, { from, log, copy });
}

/**
 * 把数据从 `from` 搬到 `want`（目标已确认是空的或不存在）。
 * `back: true` 表示搬回默认目录 —— 成功后不写 dataDirActive（默认目录不需要记）。
 */
async function moveTo(want, { from, log, copy, back = false }) {
	const failMove = (error) => {
		setActiveDataDir(lastActiveDir() === '' ? null : from);
		const msg = error instanceof Error ? error.message : String(error);
		log('error', `[fish-soul] 数据目录搬家失败，继续用 ${from}：${msg}`);
		throw error;
	};
	let wantStat = null;
	try { wantStat = await lstat(want); } catch (e) {
		if (e?.code !== 'ENOENT') failMove(e);
	}
	if (wantStat !== null) {
		if (!wantStat.isDirectory()) failMove(new Error(`目标路径已存在且不是目录：${want}`));
		const entries = await readdir(want);
		if (entries.some((n) => !n.startsWith('.'))) {
			// 目标已经有东西（上次搬过 / 用户自己搬过）→ 直接用。顺手把「上次生效」钉过去，
			// 这样下次再改目录才知道从这搬。
			if (!back) await writeConfig({ [ACTIVE_KEY]: resolve(want) });
			setActiveDataDir(back ? null : want);
			return { dir: want, moved: false, archived: '' };
		}
		if (entries.length > 0) {
			failMove(new Error(`目标目录包含隐藏文件（非空），请先清空或换一个目录：${want}`));
		}
	}
	if (!(await hasContent(from))) {
		// 全新安装：直接在新位置起，没有可搬的东西
		await mkdir(want, { recursive: true });
		if (!back) await writeConfig({ [ACTIVE_KEY]: resolve(want) });
		setActiveDataDir(back ? null : want);
		return { dir: want, moved: false, archived: '' };
	}

	log('info', `[fish-soul] 数据目录搬家：${from} → ${want}`);
	// 先把「库内路径待改写」记进配置：从这一刻起任何时刻崩掉（复制中 / 改名后 / 改写前），
	// 下次启动都能据此把库内旧绝对路径补改完，不依赖「这次启动刚好搬了家」这个一次性条件。
	// 上一次还没改完的来源会被继承下来（A→B 没做完又搬 C，A 也要一起改到 C）。
	// 写不进去（writeConfig 吞错）只退回「靠本次返回值」这条路，不影响搬家本身。
	const prevPending = readPendingRemap();
	await writeConfig({ [PENDING_KEY]: mergeRemapSources(prevPending, from, want) });
	const incoming = `${want}.incoming`;
	try {
		await rm(incoming, { recursive: true, force: true }); // 上次中断的残留
		await ensureParentDir(dirname(want)); // 跨版本兜底，盘根 EPERM 已被吞掉（见 ensureParentDir）
		await copy(from, incoming, { recursive: true });
		await verifyCopy(from, incoming);
		// ⚠️ 不能先保留空目录：Windows 上 rename 到一个**已存在的目录**会 EPERM，
		//    哪怕它是空的。这里只用 rmdir 删已验证为空的目录，绝不用 rm -rf。
		if (wantStat !== null) await rmdir(want);
		await rename(incoming, want);
	} catch (error) {
		// 半份数据不能留下 —— 下次启动会被当成「已经有内容」直接用
		try { await rm(incoming, { recursive: true, force: true }); } catch { /* 删不掉也不影响回退 */ }
		// 搬家没成：标记必须退回搬家之前的样子 —— 否则下次启动会去改一份根本没搬过的库，
		// 而上次没改完的来源（A→B 那次）也不该被这次失败连坐丢掉。
		await writeConfig({ [PENDING_KEY]: prevPending });
		// 回退到「上次在用的目录」：可能是默认目录（老安装），也可能是上一个自定义目录（A→B 失败）
		setActiveDataDir(lastActiveDir() === '' ? null : from);
		const msg = error instanceof Error ? error.message : String(error);
		log('error', `[fish-soul] 数据目录搬家失败，继续用 ${from}：${msg}`);
		throw error;
	}

	const archive = `${from}.moved-${stampLocal(Date.now())}`;
	let archived = '';
	try {
		await rename(from, archive);
		archived = archive;
		log('info', `[fish-soul] 旧数据目录已改名留档：${archive}（确认新目录没问题后可在设置页删掉）`);
	} catch (error) {
		// 改名失败不影响使用：数据已经在新位置了，旧目录当成多余的副本
		log('warn', `[fish-soul] 旧数据目录改名失败（不影响使用）：${error instanceof Error ? error.message : String(error)}`);
	}
	if (!back) await writeConfig({ [ACTIVE_KEY]: resolve(want) });
	else await writeConfig({ [ACTIVE_KEY]: '' });
	setActiveDataDir(back ? null : want);
	// 留档路径同时记进新库（openDatabase 之后才调 importArchives），这样面板能列出来删
	// from 一起带出去：库里记着的旧绝对路径（会话工作区、表情包清单）要靠它改到新目录
	return { dir: want, moved: true, archived, from };
}

/**
 * 把库里仍指向旧根的绝对路径改到新根（相对位置不变）。
 *
 * 为什么需要：`chat_session.workspace_path`、kv 里的表情包清单、`douyin_post_job.card_path`
 * 都是**绝对路径**，目录一改名它们就指向不存在的位置：旧会话的工作区悬空、表情包显示为不存在、
 * 已付费生成的 MP4 被判为不存在而重新生成（重复扣费）。
 * 真机 2026-12-25：`C:\Users\<user>\.dsh\fish-soul` 搬到 `D:\fish-soul` 之后，
 * 1 条会话工作区与 6 条表情包清单还指着 C 盘。
 *
 * 边界判断统一交给 `path-guard.remapPathPrefix`（`relative` + `join` + `isAbsolute`）：
 * 盘符根（`D:\`）与 UNC 根自带尾分隔符，手写 `oldRoot + sep` 会漏匹配或拼出双反斜杠；
 * 它同时处理兄弟前缀（`…\fish-soul` vs `…\fish-soul-2`）与 Windows 大小写 / 分隔符归一。
 *
 * 读与写包在**同一个 `BEGIN IMMEDIATE` 事务**里：先锁再读，避免读完到写入之间被并发改掉；
 * 要么全改要么全不改。中途失败会抛出去（由调用方打 warn 并保留待迁移标记），
 * 不会留下「会话改了、表情包没改」这种半吊子状态。
 *
 * 表情包清单存在但读不出来（不是合法 JSON、或不是数组）时：会话与抖音任务这批**照常提交**，
 * 之后再把错误抛出去（调用方保留标记、下次重试表情包那批，错误上带 `changed` 表示已改几处）。
 * 坏 JSON 不会自愈，一律不提交就等于让工作区迁移跟着它一起永久卡死。
 * `stickers.collected` 存 JSON `null` 时按空清单跳过 —— 与 `StickerBox.collected()` 的读取语义一致。
 *
 * @param {import('node:sqlite').DatabaseSync} db 已经打开的库
 * @param {string|string[]} from 搬走之前的根目录（链式搬家时是多个来源）
 * @param {string} to 搬到的根目录
 * @param {{ pathApi?: typeof nodePath }} [opts] `pathApi` 可注入 `path.win32` / `path.posix`（跨平台钉盘符根行为）
 * @returns {number} 改了多少处（会话 + 抖音任务 + 表情包清单条目）
 */
export function remapMovedPaths(db, from, to, { pathApi = nodePath } = {}) {
	if (!db || !to) return 0;
	const newRoot = pathApi.resolve(String(to));
	// 来源可以是单个目录，也可以是链式来源（A→B 没改完又搬到 C 时，A 与 B 一起改到 C）
	const roots = [];
	for (const raw of Array.isArray(from) ? from : [from]) {
		const src = String(raw ?? '').trim();
		if (src === '') continue;
		const root = pathApi.resolve(src);
		if (pathApi.relative(root, newRoot) === '') continue; // 同一个目录，没什么可改
		if (!roots.some((x) => pathApi.relative(x, root) === '')) roots.push(root);
	}
	if (roots.length === 0) return 0;
	const mapPath = (value) => {
		for (const root of roots) {
			const next = remapPathPrefix(value, root, newRoot, pathApi);
			if (next !== null) return next;
		}
		return null;
	};
	const hasTable = (name) =>
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

	// 读与写同一把 IMMEDIATE 锁：先占写锁再扫表，避免读完到 UPDATE 之间被并发改掉。
	// 表还没建好就当没有。表情包清单坏了不阻断其它表：能改的提交掉，COMMIT 之后再抛。
	let stickerError = null;
	let total = 0;
	db.exec('BEGIN IMMEDIATE');
	try {
		const sessionUpdates = [];
		if (hasTable('chat_session')) {
			for (const row of db.prepare('SELECT id, workspace_path FROM chat_session').all()) {
				const next = mapPath(row.workspace_path);
				if (next !== null) sessionUpdates.push({ id: row.id, path: next });
			}
		}
		// 抖音发布任务把 `douyin-cards/` `douyin-videos/` 下的绝对路径记在 card_path：
		// 不改的话续传会因为「文件不存在」把已付费的 MP4 标记消费掉，随后重复生成、重复付费。
		const jobUpdates = [];
		if (hasTable('douyin_post_job')) {
			for (const row of db.prepare("SELECT id, card_path FROM douyin_post_job WHERE card_path <> ''").all()) {
				const next = mapPath(row.card_path);
				if (next !== null) jobUpdates.push({ id: row.id, path: next });
			}
		}
		// 坏 JSON 不会自愈 —— 死等它只会让会话工作区、抖音任务一起永久悬空。
		let stickerList = null;
		let stickerTouched = 0;
		if (hasTable('kv')) {
			const raw = db.prepare('SELECT value FROM kv WHERE key = ?').get('stickers.collected');
			if (raw !== undefined) {
				let parsed;
				try { parsed = JSON.parse(String(raw.value)); } catch (error) {
					stickerError = new Error(`表情包清单读不出来（stickers.collected 不是合法 JSON）：${error instanceof Error ? error.message : String(error)}`);
				}
				if (stickerError === null) {
					// `StickerBox.collected()` 把 JSON `null` 当空清单，这里跟着它走
					if (parsed === null) { /* 空清单，没什么可改 */ }
					else if (!Array.isArray(parsed)) stickerError = new Error('表情包清单读不出来（stickers.collected 不是数组）');
					else {
						for (const item of parsed) {
							const next = mapPath(item?.workspacePath);
							if (next === null) continue;
							item.workspacePath = next;
							stickerTouched += 1;
						}
						if (stickerTouched > 0) stickerList = parsed;
					}
				}
			}
		}
		total = sessionUpdates.length + jobUpdates.length + stickerTouched;

		if (sessionUpdates.length > 0) {
			const upd = db.prepare('UPDATE chat_session SET workspace_path = ? WHERE id = ?');
			for (const u of sessionUpdates) upd.run(u.path, u.id);
		}
		if (jobUpdates.length > 0) {
			const upd = db.prepare('UPDATE douyin_post_job SET card_path = ? WHERE id = ?');
			for (const u of jobUpdates) upd.run(u.path, u.id);
		}
		if (stickerList !== null) setKv(db, 'stickers.collected', stickerList);
		db.exec('COMMIT');
	} catch (error) {
		try { db.exec('ROLLBACK'); } catch { /* 事务已被 SQLite 自动回滚 */ }
		throw error; // 交给调用方打 warn 并保留待迁移标记，下次启动重试
	}
	if (stickerError !== null) {
		// 已提交的那部分不回滚：改写是幂等的，下次启动只会再补表情包这一批
		stickerError.changed = total;
		throw stickerError;
	}
	return total;
}

/**
 * 启动时把「库内旧绝对路径」补改到新目录（搬家当次与崩溃后续跑走同一条路）。
 *
 * 判断放在这里而不是 `lib/index.js` 的启动段：启动段每行都写得很挤，这里可以写完整、也便于单独钉测试。
 *
 * 待迁移标记优先于本次返回值：标记是搬家**开始前**写进配置文件的，能覆盖「配置已切换、
 * 库内改写没跑完就崩了」这段窗口；本次返回值只是标记写不进去时的兜底。
 *
 * @param {import('node:sqlite').DatabaseSync} db 已经打开的库
 * @param {{moved?: boolean, dir?: string, from?: string}|null} moved `ensureDataDir()` 的返回值
 * @param {(level: string, message: string) => void} [log]
 * @returns {Promise<number>} 改了多少处（没搬家 / 没标记 / 没改到 → 0）
 */
export async function remapAfterMove(db, moved, log) {
	const fromMove = moved?.moved && moved.from && moved.dir
		? { froms: [String(moved.from)], to: String(moved.dir) }
		: null;
	const pair = readPendingRemap() ?? fromMove;
	if (!db || pair === null) return 0;
	// 标记是「上一次没搬成」的残留（目标不是当前在用的目录）：照它改会把路径指到没数据的地方。
	// Windows 上要比大小写不敏感 —— 否则 `D:\Fish-Soul` 的有效标记会被当成残留直接删掉。
	if (!sameDir(pair.to, fishSoulDir())) {
		log?.('warn', `[fish-soul] 丢弃过期的路径改写标记（${pair.froms.join('、')} → ${pair.to}，当前数据目录是 ${fishSoulDir()}）`);
		await writeConfig({ [PENDING_KEY]: null });
		return 0;
	}
	let changed = 0;
	try {
		changed = remapMovedPaths(db, pair.froms, pair.to);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		const done = Number(error?.changed ?? 0);
		log?.('warn', done > 0
			? `[fish-soul] 库内旧路径改完 ${done} 处，剩下的一批没改成，下次启动会重试：${msg}`
			: `[fish-soul] 库内旧路径改写失败，下次启动会重试：${msg}`);
		return 0; // 标记留着 ⇒ 下次启动还会再跑一遍
	}
	// 只有事务提交成功才清标记；清不掉也只是下次再跑一遍（改写是幂等的）
	await writeConfig({ [PENDING_KEY]: null });
	if (changed > 0) log?.('info', `[fish-soul] 已把 ${changed} 处旧路径改到新数据目录：${pair.froms.join('、')} → ${pair.to}`);
	return changed;
}

/** 留档目录记在哪（kv）。 */
const ARCHIVES_KEY = 'dataDir.archived';

/**
 * 把留档路径记进库 —— 要在 `openDatabase()` **之后**调（搬家时库还没开）。
 * 顺手把「路径早就不在」的旧记录清掉（用户可能自己删了）。
 */
export function importArchives(db, dirs = []) {
	if (!db) return;
	const list = listArchived(db);
	const seen = new Set(list.map((x) => resolve(x.dir)));
	for (const dir of dirs) {
		const d = String(dir ?? '').trim();
		if (d === '' || seen.has(resolve(d))) continue;
		// at 用来排「哪份更新」；同一毫秒里加进多份会让顺序不确定 ⇒ 取比现有最大值更大的
		list.push({ dir: d, at: Math.max(Date.now(), ...list.map((x) => Number(x.at ?? 0) + 1)) });
		seen.add(resolve(d));
	}
	try { setKv(db, ARCHIVES_KEY, list); } catch { /* 记不上只影响「面板里能删」，不影响使用 */ }
}

/** 搬过家留下的旧目录（只列**确实还在磁盘上**的；用户自己删掉的不再显示）。 */
export function listArchived(db) {
	if (!db) return [];
	let rows = [];
	try { rows = getKv(db, ARCHIVES_KEY, []) ?? []; } catch { return []; }
	if (!Array.isArray(rows)) return [];
	return rows
		.filter((x) => x && typeof x.dir === 'string' && existsSync(x.dir))
		.sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0));
}

/**
 * 删掉一份留档。只删**记录里登记过**的路径 —— 不接任意路径进来，
 * 免得这个接口变成「删本机任何目录」。
 */
export async function removeArchived(db, dir) {
	const target = resolve(String(dir ?? ''));
	const hit = listArchived(db).find((x) => resolve(x.dir) === target);
	if (!hit) return { ok: false, error: '没有这份留档（可能已经删掉了）' };
	try {
		await rm(hit.dir, { recursive: true, force: true });
	} catch (error) {
		return { ok: false, error: `删不掉：${error instanceof Error ? error.message : String(error)}` };
	}
	try { setKv(db, ARCHIVES_KEY, listArchived(db).filter((x) => resolve(x.dir) !== target)); }
	catch { /* 记录没清掉也不影响：下次 list 会因为目录不存在而不显示 */ }
	return { ok: true };
}

/**
 * 校验用户填的目录。返回 `''` = 可接受，否则是给人看的错误文案。
 *
 * 纯函数，路由与测试共用 —— 不然改完规则测不到接线。
 */
export function checkDataDir(value, current) {
	const raw = String(value ?? '').trim();
	if (raw === '') return ''; // 空 = 用默认，永远合法
	if (!isAbsolute(raw)) return '请填完整路径，比如 D:\\fish-soul-data';
	const next = resolve(raw);
	const curRaw = String(current ?? '').trim();
	const cur = curRaw === '' ? '' : resolve(curRaw);
	const normCase = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
	const nNext = normCase(next);
	const nCur = normCase(cur);
	if (nNext === nCur) return ''; // 没变，允许（保存等于什么都没做）
	// 套娃拦截：统一复用 path-guard.isInside，自动兼容盘符根（D:\）、UNC 根与兄弟前缀。
	if (cur !== '' && (isInside(cur, next) || isInside(next, cur))) {
		return '不能和当前数据目录互相嵌套，换个平级的路径';
	}
	return '';
}
