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
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { dshHome, configPath, configuredDataDir, setActiveDataDir, getKv, setKv } from './db.js';
import { stampLocal } from './time-util.js';

/** 配置文件里「上次生效的数据目录」的键名（搬完家写回，下次启动据此判断从哪搬）。 */
const ACTIVE_KEY = 'dataDirActive';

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
 * 建目录，容忍「目录本来就存在」的报错（Windows 盘符根 mkdir 会抛 EPERM）。
 *
 * 为什么不能直接 mkdir：真机 2026-12-25 目标 $DSH_DRIVEish-soul 的父级是盘符根，
 * Windows 不允许对它 mkdir（EPERM）。旧实现无条件 mkdir(dirname(want))，于是搬家永远失败
 * 并静默回退旧目录 —— 界面里设置保存成功，重开却一直落回 C 盘（#527 / PR #500）。
 *
 * 判据：mkdir 抛错后用 existsSync 复查 —— 目录已经存在就当成功；真的不存在才把错误抛出去。
 *
 * @param {string} dir 要确保存在的目录
 * @param {(dir: string, opts: object) => Promise<void>} [mkdirFn] 可注入的 mkdir（测试用）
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
 * @returns {Promise<{dir: string, moved: boolean, archived: string}>} archived = 旧目录改成的留档路径（没搬为空）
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
	const incoming = `${want}.incoming`;
	try {
		await rm(incoming, { recursive: true, force: true }); // 上次中断的残留
		await ensureParentDir(dirname(want)); // 父级要存在，不然 cp 的 recursive 只会建 incoming 自己；盘根 EPERM 已被吞掉（见 ensureParentDir）
		await copy(from, incoming, { recursive: true });
		await verifyCopy(from, incoming);
		// ⚠️ 不能先保留空目录：Windows 上 rename 到一个**已存在的目录**会 EPERM，
		//    哪怕它是空的。这里只用 rmdir 删已验证为空的目录，绝不用 rm -rf。
		if (wantStat !== null) await rmdir(want);
		await rename(incoming, want);
	} catch (error) {
		// 半份数据不能留下 —— 下次启动会被当成「已经有内容」直接用
		try { await rm(incoming, { recursive: true, force: true }); } catch { /* 删不掉也不影响回退 */ }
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
	return { dir: want, moved: true, archived };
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
	// 套娃拦截：新目录在当前目录里面（或反过来）会让复制把源也复制进去，无限膨胀。
	// resolve 后的根目录（`D:\`）自带尾分隔符，再拼一个就永远匹配不上。
	if (nCur !== '') {
		const c = nCur.endsWith(sep) ? nCur : nCur + sep;
		const n = nNext.endsWith(sep) ? nNext : nNext + sep;
		if (n.startsWith(c) || c.startsWith(n)) return '不能和当前数据目录互相嵌套，换个平级的路径';
	}
	return '';
}
