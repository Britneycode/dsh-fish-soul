/**
 * data-dir-remap.mjs —— 搬家之后，库里记着的旧绝对路径要跟着改（lib/data-dir.js）。
 *
 * 守这些事：
 *   ① 旧根下的会话工作区与表情包清单改到新根，相对位置不变；不在旧根下的一个字都不动，
 *      前缀相同的兄弟目录（`…\fish-soul-2`）也不许误伤
 *   ② 同根 / 空参数 / 没有库时整体不动，返回 0
 *   ③ 盘符根与 UNC 根**双向**都能改，Windows 大小写不同也算同一个目录
 *   ④ 会话 / 抖音任务 / 表情包三处写入在同一个事务里：中途失败全部回滚并把错误抛出去；
 *      表情包清单读不出来时先把会话与抖音任务提交掉，再抛错（坏清单不许拖死它们）
 *   ⑤ 启动接线：待迁移标记优先（崩溃后续跑）、只有提交成功才清标记、失败打 warn 并保留标记、
 *      过期标记丢弃（Windows 上大小写不同不算过期）、链式来源（A→B 没改完又搬 C）都跟着改
 *   ⑥ 真实 `openDatabase()` 的表结构下也成立（不拿自造的简化表自证）；
 *      `douyin_post_job` 必须走生产 DDL（`new DouyinPostJobs(db)`），不能手写简化表
 *   ⑦ 搬家流程真的写下标记（含链式继承），搬失败时退回搬家之前的样子
 *   ⑧ `douyin_post_job.card_path` 跟着改：不改会让续传把已付费 MP4 当不存在，重复扣费
 *   ⑨ `lib/index.js` 的启动接线真的接上了（openDatabase 之后、importArchives 之前）
 *   ⑫ 畸形待迁移标记（非字符串 / 相对路径）一律忽略，不许改库内路径
 *
 * ⚠️ 用真的 sqlite（node:sqlite 临时库）而不是假对象：改的是 SQL 与 kv JSON，
 *    假对象只能证明「我调了我自己」，证明不了行真的被写回去了。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpHome } from './_tmp.mjs';

const { remapMovedPaths, remapAfterMove, ensureDataDir, sameDir, mergeRemapSources } = await import('../lib/data-dir.js');
const { getKv, setKv, configPath, setActiveDataDir, openDatabase } = await import('../lib/db.js');
const { DouyinPostJobs } = await import('../lib/douyin-post-jobs.js');

/** 一个只含 chat_session + kv 两表的临时库（remap 只碰这两处）。 */
function freshDb() {
	const dir = mkdtempSync(join(tmpdir(), 'fish-remap-'));
	const db = new DatabaseSync(join(dir, 'soul.db'));
	db.exec(`
		CREATE TABLE chat_session (id TEXT PRIMARY KEY, workspace_path TEXT NOT NULL);
		CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	`);
	return { db, dir };
}

/** 单行会话的临时库：路径前缀类用例各用各的库，避免上一次改写污染下一次的输入。 */
function seedOne(workspacePath) {
	const { db, dir } = freshDb();
	db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('s', workspacePath);
	return {
		db,
		path: () => db.prepare('SELECT workspace_path FROM chat_session WHERE id = ?').get('s').workspace_path,
		close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); }
	};
}

const pathOf = (db, id) => db.prepare('SELECT workspace_path FROM chat_session WHERE id = ?').get(id).workspace_path;

/** 换一个干净的 DSH_HOME，并按需写好配置文件（dataDir / dataDirPendingRemap）。 */
function useHome(tag, { active = null, pending = null, dataDir = null } = {}) {
	const home = tmpHome(tag);
	process.env.DSH_HOME = home;
	setActiveDataDir(active);
	const cfg = {};
	if (dataDir !== null) cfg.dataDir = dataDir;
	if (pending !== null) cfg.dataDirPendingRemap = pending;
	writeFileSync(configPath(), JSON.stringify(cfg), 'utf8');
	return home;
}

const readCfg = () => JSON.parse(readFileSync(configPath(), 'utf8'));

test('① 旧根下的会话与表情包改到新根，其它工作区与兄弟目录不动', () => {
	const { db, dir } = freshDb();
	const base = join(dir, 'roots');
	const from = join(base, 'fish-soul');
	const to = join(base, 'D-drive', 'fish-soul');
	const other = join(base, 'other-project');
	const insert = db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)');
	insert.run('moved', join(from, 'workspace'));
	insert.run('untouched', join(other, 'workspace'));
	insert.run('sibling', join(`${from}-2`, 'workspace'));
	setKv(db, 'stickers.collected', [
		{ name: 'a.png', workspacePath: join(from, 'workspace', '_stickers', 'a.png'), tags: ['笑'] },
		{ name: 'b.png', workspacePath: join(other, 'workspace', '_stickers', 'b.png') }
	]);

	const changed = remapMovedPaths(db, from, to);

	assert.equal(pathOf(db, 'moved'), join(to, 'workspace'), '①旧根下的会话应搬到新根');
	assert.equal(pathOf(db, 'untouched'), join(other, 'workspace'), '①其它工作区不许动');
	assert.equal(pathOf(db, 'sibling'), join(`${from}-2`, 'workspace'), '①前缀相同的兄弟目录不许动');
	const stickers = getKv(db, 'stickers.collected', []);
	assert.equal(stickers[0].workspacePath, join(to, 'workspace', '_stickers', 'a.png'), '①表情包路径应跟着改');
	assert.deepEqual(stickers[0].tags, ['笑'], '①表情包其它字段不许丢');
	assert.equal(stickers[1].workspacePath, join(other, 'workspace', '_stickers', 'b.png'), '①不在旧根下的表情包不许动');
	assert.equal(changed, 2, '①返回值 = 1 条会话 + 1 条表情包');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('② 同根 / 空参数 / 没有库时整体不动，返回 0', () => {
	const { db, dir } = freshDb();
	const root = join(dir, 'root');
	db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('s1', join(root, 'workspace'));
	assert.equal(remapMovedPaths(db, root, root), 0, '②同根应为 0');
	assert.equal(remapMovedPaths(db, '', root), 0, '②空 from 应为 0');
	assert.equal(remapMovedPaths(db, root, ''), 0, '②空 to 应为 0');
	assert.equal(remapMovedPaths(null, root, join(dir, 'x')), 0, '②没有库应为 0');
	assert.equal(pathOf(db, 's1'), join(root, 'workspace'), '②路径不该被改');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('③ 盘符根 / UNC 根双向、大小写与兄弟前缀（注入 path.win32）', () => {
	// 搬入盘符根：旧实现会拼出 `D:\\workspace`（双反斜杠）
	const intoRoot = seedOne('C:\\Users\\u\\.dsh\\fish-soul\\workspace\\a');
	assert.equal(remapMovedPaths(intoRoot.db, 'C:\\Users\\u\\.dsh\\fish-soul', 'D:\\', { pathApi: win32 }), 1, '③搬入盘符根应改 1 条');
	assert.equal(intoRoot.path(), 'D:\\workspace\\a', '③搬入盘符根不得拼出双反斜杠');
	intoRoot.close();

	// 从盘符根搬出：旧实现的 `oldRoot + sep` 变成 `D:\\`，一条都匹配不上
	const outOfRoot = seedOne('D:\\workspace\\b');
	assert.equal(remapMovedPaths(outOfRoot.db, 'D:\\', 'C:\\Users\\u\\.dsh\\fish-soul', { pathApi: win32 }), 1, '③从盘符根搬出应改 1 条');
	assert.equal(outOfRoot.path(), 'C:\\Users\\u\\.dsh\\fish-soul\\workspace\\b', '③从盘符根搬出不得漏改');
	outOfRoot.close();

	const unc = seedOne('\\\\srv\\share\\workspace\\c');
	assert.equal(remapMovedPaths(unc.db, '\\\\srv\\share', 'D:\\fish-soul', { pathApi: win32 }), 1, '③从 UNC 根搬出应改 1 条');
	assert.equal(unc.path(), 'D:\\fish-soul\\workspace\\c', '③UNC 根应正确重映射');
	unc.close();

	const mixedCase = seedOne('d:\\fish-soul\\workspace\\d');
	assert.equal(remapMovedPaths(mixedCase.db, 'D:\\Fish-Soul', 'E:\\New', { pathApi: win32 }), 1, '③大小写不同也算旧根之下');
	assert.equal(mixedCase.path(), 'E:\\New\\workspace\\d', '③大小写不同也要改到新根');
	mixedCase.close();

	const sibling = seedOne('D:\\fish-2\\workspace\\e');
	assert.equal(remapMovedPaths(sibling.db, 'D:\\fish', 'E:\\new', { pathApi: win32 }), 0, '③兄弟前缀一条都不许改');
	assert.equal(sibling.path(), 'D:\\fish-2\\workspace\\e', '③兄弟前缀路径保持原样');
	sibling.close();
});

test('④ 两处写入在同一事务里：中途失败全部回滚并抛错', () => {
	const { db, dir } = freshDb();
	const from = 'C:\\old\\fish-soul';
	const to = 'D:\\new';
	const insert = db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)');
	insert.run('a', `${from}\\workspace`);
	insert.run('b', `${from}\\workspace-2`);
	setKv(db, 'stickers.collected', [{ name: 'a.png', workspacePath: `${from}\\workspace\\_stickers\\a.png` }]);
	// 第二条会话改写时直接 abort ⇒ 事务必须把第一条也退回去
	db.exec("CREATE TRIGGER boom BEFORE UPDATE ON chat_session WHEN NEW.id = 'b' BEGIN SELECT RAISE(ABORT, 'boom'); END;");

	assert.throws(() => remapMovedPaths(db, from, to, { pathApi: win32 }), /boom/, '④失败必须抛出去（调用方据此打 warn 并保留标记）');
	assert.equal(pathOf(db, 'a'), `${from}\\workspace`, '④第一条不许留下半改');
	assert.equal(pathOf(db, 'b'), `${from}\\workspace-2`, '④第二条保持原样');
	assert.equal(getKv(db, 'stickers.collected', [])[0].workspacePath, `${from}\\workspace\\_stickers\\a.png`, '④表情包不许留下半改');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('④b 表情包清单读不出来 → 会话先提交掉，再抛错（坏清单不许拖死工作区）', () => {
	const { db, dir } = freshDb();
	const from = 'C:\\old\\fish-soul';
	const to = 'D:\\new';
	db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('a', `${from}\\workspace`);
	db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('stickers.collected', '{not json');

	assert.throws(() => remapMovedPaths(db, from, to, { pathApi: win32 }), /表情包清单读不出来/, '④b 清单坏了必须抛出去');
	assert.equal(pathOf(db, 'a'), `${to}\\workspace`, '④b 会话这批要照常提交（坏 JSON 不会自愈，不许连坐）');
	assert.equal(
		db.prepare('SELECT value FROM kv WHERE key = ?').get('stickers.collected').value,
		'{not json',
		'④b 坏清单原文不许被动过'
	);
	const error = (() => { try { remapMovedPaths(db, from, to, { pathApi: win32 }); return null; } catch (e) { return e; } })();
	assert.equal(error?.changed, 0, '④b 第二次已经没有可改的，报告 0 处');

	// 不是数组同样算读不出来
	db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('{"a":1}', 'stickers.collected');
	assert.throws(() => remapMovedPaths(db, from, to, { pathApi: win32 }), /不是数组/, '④b 不是数组也要抛');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑤a 没搬家也没有待迁移标记 → 什么都不做，也不打日志', async () => {
	useHome('fish-remap-a-');
	const { db, dir } = freshDb();
	const logs = [];
	const changed = await remapAfterMove(db, null, (level, message) => logs.push(`${level}:${message}`));
	assert.equal(changed, 0, '⑤a 没搬家应为 0');
	assert.equal(logs.length, 0, '⑤a 不该打日志');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑤b 只有本次返回值（标记没写进去时的兜底）→ 照常改写', async () => {
	const home = useHome('fish-remap-b-');
	const from = join(home, 'old', 'fish-soul');
	const to = join(home, 'new', 'fish-soul');
	setActiveDataDir(to);
	const { db, dir } = freshDb();
	db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('s1', join(from, 'workspace'));
	const logs = [];

	const changed = await remapAfterMove(db, { moved: true, dir: to, from }, (level, message) => logs.push(`${level}:${message}`));

	assert.equal(changed, 1, '⑤b 搬家应改 1 条');
	assert.equal(pathOf(db, 's1'), join(to, 'workspace'), '⑤b 库内路径应落到新根');
	assert.equal(logs.length, 1, '⑤b 命中才打日志，且只打一条');
	assert.match(logs[0], /^info:.*1 处旧路径/, '⑤b 日志要说改了几处');
	assert.equal(readCfg().dataDirPendingRemap, null, '⑤b 走兜底时也一样：只有提交成功才清标记');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑤c 崩溃后续跑：只有待迁移标记（moved 为 null）也要改，改完清标记', async () => {
	const home = useHome('fish-remap-c-');
	const from = join(home, 'old', 'fish-soul');
	const to = join(home, 'new', 'fish-soul');
	setActiveDataDir(to);
	writeFileSync(configPath(), JSON.stringify({ dataDirPendingRemap: { from, to } }), 'utf8');
	const { db, dir } = freshDb();
	db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('s1', join(from, 'workspace'));
	const logs = [];
	const log = (level, message) => logs.push(`${level}:${message}`);

	const changed = await remapAfterMove(db, null, log);

	assert.equal(changed, 1, '⑤c 上次崩在改写之前，这次必须补上');
	assert.equal(pathOf(db, 's1'), join(to, 'workspace'), '⑤c 库内路径应落到新根');
	assert.equal(readCfg().dataDirPendingRemap, null, '⑤c 提交成功后标记要清掉');
	// 幂等：再跑一遍不该再改、也不该再报警
	assert.equal(await remapAfterMove(db, null, log), 0, '⑤c 第二次应为 0');
	assert.equal(logs.length, 1, '⑤c 第二次不该再打日志');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑤d 改写失败 → 打 warn、返回 0、标记留着下次重试', async () => {
	const home = useHome('fish-remap-d-');
	const from = join(home, 'old', 'fish-soul');
	const to = join(home, 'new', 'fish-soul');
	setActiveDataDir(to);
	writeFileSync(configPath(), JSON.stringify({ dataDirPendingRemap: { from, to } }), 'utf8');
	const { db, dir } = freshDb();
	db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('s1', join(from, 'workspace'));
	db.exec('CREATE TRIGGER boom BEFORE UPDATE ON chat_session BEGIN SELECT RAISE(ABORT, \'boom\'); END;');
	const logs = [];

	const changed = await remapAfterMove(db, null, (level, message) => logs.push(`${level}:${message}`));

	assert.equal(changed, 0, '⑤d 失败应返回 0');
	assert.equal(logs.length, 1, '⑤d 失败必须留一行日志（不许静默）');
	assert.match(logs[0], /^warn:.*下次启动会重试/, '⑤d 必须是 warn 且说清会重试');
	assert.equal(pathOf(db, 's1'), join(from, 'workspace'), '⑤d 失败后路径保持原样');
	assert.deepEqual(readCfg().dataDirPendingRemap, { from, to }, '⑤d 标记必须保留，否则永远不会再试');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑤e 过期标记（目标不是当前数据目录）→ 丢弃并打 warn，库一个字不动', async () => {
	const home = useHome('fish-remap-e-');
	const from = join(home, 'old', 'fish-soul');
	const stale = join(home, 'never-moved-to');
	const active = join(home, 'actual');
	setActiveDataDir(active);
	writeFileSync(configPath(), JSON.stringify({ dataDirPendingRemap: { from, to: stale } }), 'utf8');
	const { db, dir } = freshDb();
	db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('s1', join(from, 'workspace'));
	const logs = [];

	const changed = await remapAfterMove(db, null, (level, message) => logs.push(`${level}:${message}`));

	assert.equal(changed, 0, '⑤e 过期标记不该改任何东西');
	assert.equal(pathOf(db, 's1'), join(from, 'workspace'), '⑤e 库内路径保持原样');
	assert.match(logs[0] ?? '', /^warn:.*过期/, '⑤e 要说清为什么丢掉');
	assert.equal(readCfg().dataDirPendingRemap, null, '⑤e 过期标记要清掉');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑤f 清单读不出来 → 会话照改、打 warn 说改了几处、标记留着下次重试', async () => {
	const home = useHome('fish-remap-f-');
	const from = join(home, 'old', 'fish-soul');
	const to = join(home, 'new', 'fish-soul');
	setActiveDataDir(to);
	writeFileSync(configPath(), JSON.stringify({ dataDirPendingRemap: { from, to } }), 'utf8');
	const { db, dir } = freshDb();
	db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('s1', join(from, 'workspace'));
	db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('stickers.collected', '{not json');
	const logs = [];

	const changed = await remapAfterMove(db, null, (level, message) => logs.push(`${level}:${message}`));

	assert.equal(changed, 0, '⑤f 整体算没改完，返回 0');
	assert.equal(logs.length, 1, '⑤f 必须留一行日志（不许静默）');
	assert.match(logs[0], /^warn:.*改完 1 处.*下次启动会重试/, '⑤f warn 要说清已改几处、还会重试');
	assert.equal(pathOf(db, 's1'), join(to, 'workspace'), '⑤f 会话工作区必须已经改好');
	assert.deepEqual(readCfg().dataDirPendingRemap, { from, to }, '⑤f 标记必须保留，否则表情包路径永远不会再试');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑥ 真实 openDatabase() 的表结构下也能改写', () => {
	const home = tmpHome('fish-remap-real-');
	process.env.DSH_HOME = home;
	setActiveDataDir(null);
	const db = openDatabase(); // 建在 <home>/fish-soul/soul.db，用的是线上那份 DDL
	const from = join(home, 'old', 'fish-soul');
	const to = join(home, 'new', 'fish-soul');
	db.prepare(`
		INSERT INTO chat_session (channel, channel_id, session_id, workspace_path, title, created_at)
		VALUES (?, ?, ?, ?, ?, ?)
	`).run('qq', '10001', 'sess-real-1', join(from, 'workspace'), '', Date.now());
	setKv(db, 'stickers.collected', [
		{ name: 'a.png', workspacePath: join(from, 'workspace', '_stickers', 'a.png'), tags: ['笑'] }
	]);
	// 生产 DDL 由 DouyinPostJobs 自己 CREATE；手写简化表证明不了 card_path 列真的在。
	const jobs = new DouyinPostJobs(db);
	const jobId = jobs.begin('续传视频', '2026-12-31', 'video');
	const oldCard = join(from, 'douyin-videos', 'paid.mp4');
	jobs.prepared(jobId, oldCard, '');

	const changed = remapMovedPaths(db, from, to);

	assert.equal(changed, 3, '⑥真实表结构下应改 1 条会话 + 1 条表情包 + 1 条抖音任务');
	const row = db.prepare('SELECT workspace_path FROM chat_session WHERE session_id = ?').get('sess-real-1');
	assert.equal(row.workspace_path, join(to, 'workspace'), '⑥真实会话行应落到新根');
	const stickers = getKv(db, 'stickers.collected', []);
	assert.equal(stickers[0].workspacePath, join(to, 'workspace', '_stickers', 'a.png'), '⑥真实 kv 里的表情包应落到新根');
	assert.deepEqual(stickers[0].tags, ['笑'], '⑥表情包其它字段不许丢');
	const jobRow = db.prepare('SELECT card_path FROM douyin_post_job WHERE id = ?').get(jobId);
	assert.equal(jobRow.card_path, join(to, 'douyin-videos', 'paid.mp4'), '⑥生产 douyin_post_job.card_path 应落到新根');

	db.close();
});

test('⑦ 搬家开始前写下待迁移标记（含链式继承）；搬失败时退回搬家之前的样子', async () => {
	// 成功：标记留着，等 openDatabase() 之后由 remapAfterMove 消费
	const home = tmpHome('fish-remap-move-');
	process.env.DSH_HOME = home;
	setActiveDataDir(null);
	const old = join(home, 'fish-soul');
	mkdirSync(join(old, 'backups'), { recursive: true });
	writeFileSync(join(old, 'soul.db'), 'x'.repeat(64));
	const target = join(home, 'elsewhere', 'data');
	writeFileSync(configPath(), JSON.stringify({ dataDir: target }), 'utf8');

	const moved = await ensureDataDir({ log: () => {} });
	assert.equal(moved.moved, true, '⑦前置：真的搬了家');
	assert.equal(resolve(moved.from), resolve(old), '⑦返回值要带出旧根');
	const pending = readCfg().dataDirPendingRemap;
	assert.deepEqual(pending.froms.map((x) => resolve(x)), [resolve(old)], '⑦标记里的 froms 应是旧根');
	assert.equal(resolve(pending.to ?? ''), resolve(target), '⑦标记里的 to 应是目标');

	// 链式：上一次 A→B 还没改完，这次再从 B 搬到 C，A 必须被继承下来
	const chainHome = tmpHome('fish-remap-move-chain-');
	process.env.DSH_HOME = chainHome;
	setActiveDataDir(null);
	const prevFrom = join(chainHome, 'prev-old');
	const mid = join(chainHome, 'fish-soul');
	mkdirSync(join(mid, 'backups'), { recursive: true });
	writeFileSync(join(mid, 'soul.db'), 'z'.repeat(64));
	const target2 = join(chainHome, 'next', 'data');
	writeFileSync(configPath(), JSON.stringify({
		dataDir: target2,
		dataDirPendingRemap: { froms: [prevFrom], to: mid }
	}), 'utf8');

	await ensureDataDir({ log: () => {} });
	const chained = readCfg().dataDirPendingRemap;
	assert.deepEqual(
		chained.froms.map((x) => resolve(x)),
		[resolve(prevFrom), resolve(mid)],
		'⑦链式：A→B 没改完又搬 C，A 与 B 都要留在标记里'
	);

	// 失败：标记必须退回搬家之前的样子（上一次没改完的来源不许被连坐清掉）
	const home2 = tmpHome('fish-remap-move-fail-');
	process.env.DSH_HOME = home2;
	setActiveDataDir(null);
	const old2 = join(home2, 'fish-soul');
	mkdirSync(old2, { recursive: true });
	writeFileSync(join(old2, 'soul.db'), 'y'.repeat(64));
	const target3 = join(home2, 'elsewhere', 'data');
	const earlier = join(home2, 'earlier');
	writeFileSync(configPath(), JSON.stringify({
		dataDir: target3,
		dataDirPendingRemap: { froms: [earlier], to: old2 }
	}), 'utf8');
	const boom = async () => { throw new Error('disk full'); };

	await assert.rejects(() => ensureDataDir({ log: () => {}, copy: boom }), /disk full/, '⑦搬失败应抛出');
	assert.deepEqual(
		readCfg().dataDirPendingRemap,
		{ froms: [earlier], to: old2 },
		'⑦搬失败后标记要退回搬家之前那条（不是清空）'
	);
});

test('⑧ douyin_post_job.card_path 跟着改：不改会让续传把已付费 MP4 当不存在', () => {
	const { db, dir } = freshDb();
	const from = join(dir, 'old', 'fish-soul');
	const to = join(dir, 'new', 'fish-soul');
	db.exec(`CREATE TABLE douyin_post_job (
		id INTEGER PRIMARY KEY AUTOINCREMENT, card_path TEXT NOT NULL DEFAULT ''
	)`);
	const insert = db.prepare('INSERT INTO douyin_post_job (card_path) VALUES (?)');
	insert.run(join(from, 'douyin-videos', 'a.mp4'));
	insert.run('');
	insert.run(join(dir, 'other', 'b.mp4'));

	const changed = remapMovedPaths(db, from, to);

	assert.equal(changed, 1, '⑧只该改 1 条抖音任务');
	const rows = db.prepare('SELECT id, card_path FROM douyin_post_job ORDER BY id').all();
	assert.equal(rows[0].card_path, join(to, 'douyin-videos', 'a.mp4'), '⑧已付费 MP4 的路径必须落到新根');
	assert.equal(rows[1].card_path, '', '⑧空 card_path 不许被写成空目录');
	assert.equal(rows[2].card_path, join(dir, 'other', 'b.mp4'), '⑧不在旧根下的任务不许动');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑨ 链式来源：A→B 没改完又搬 C，A 与 B 下的旧路径都要改到 C', () => {
	// 纯函数：标记合并
	assert.deepEqual(
		mergeRemapSources({ froms: ['D:\\A'], to: 'D:\\B' }, 'D:\\B', 'D:\\C', win32),
		{ froms: ['D:\\A', 'D:\\B'], to: 'D:\\C' },
		'⑨旧标记的目标正是本次来源时，它原来的来源要继承下来'
	);
	assert.deepEqual(
		mergeRemapSources({ froms: ['D:\\A'], to: 'E:\\Elsewhere' }, 'D:\\B', 'D:\\C', win32),
		{ froms: ['D:\\B'], to: 'D:\\C' },
		'⑨旧标记跟自己无关时不继承（那批路径已改到别处）'
	);
	assert.deepEqual(
		mergeRemapSources({ froms: ['D:\\A'], to: 'D:\\A' }, 'D:\\A', 'D:\\C', win32),
		{ froms: ['D:\\A'], to: 'D:\\C' },
		'⑨重复来源只留一次'
	);

	// 真库：两个来源同时生效
	const { db, dir } = freshDb();
	const a = join(dir, 'A');
	const b = join(dir, 'B');
	const c = join(dir, 'C');
	const insert = db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)');
	insert.run('from-a', join(a, 'workspace'));
	insert.run('from-b', join(b, 'workspace'));
	insert.run('unrelated', join(dir, 'Z', 'workspace'));

	assert.equal(remapMovedPaths(db, [a, b], c), 2, '⑨两个来源各命中 1 条');
	assert.equal(pathOf(db, 'from-a'), join(c, 'workspace'), '⑨A 下的会话要改到 C');
	assert.equal(pathOf(db, 'from-b'), join(c, 'workspace'), '⑨B 下的会话也要改到 C');
	assert.equal(pathOf(db, 'unrelated'), join(dir, 'Z', 'workspace'), '⑨无关路径不许动');

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑨b 过期标记判定大小写不敏感（Windows），别的目录仍算过期', async () => {
	assert.equal(sameDir('D:\\Fish-Soul', 'd:\\fish-soul', win32), true, '⑨b Windows 上大小写不同是同一个目录');
	assert.equal(sameDir('/a/Fish', '/a/fish'), process.platform !== 'win32' ? false : true, '⑨b 平台语义要与 relative 一致');
	assert.equal(sameDir('D:\\Fish-Soul', 'D:\\fish-soul-2', win32), false, '⑨b 兄弟目录不是同一个目录');
	assert.equal(sameDir('', 'D:\\x', win32), false, '⑨b 空路径不算同一个目录');

	// 端到端：标记里的目标与当前数据目录只差大小写，不许被当成过期扔掉
	const home = useHome('fish-remap-case-');
	const from = join(home, 'old', 'fish-soul');
	const to = join(home, 'new', 'fish-soul');
	setActiveDataDir(to);
	writeFileSync(configPath(), JSON.stringify({
		dataDirPendingRemap: { froms: [from], to: to.toUpperCase() }
	}), 'utf8');
	const { db, dir } = freshDb();
	db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('s1', join(from, 'workspace'));
	const logs = [];

	const changed = await remapAfterMove(db, null, (level, message) => logs.push(`${level}:${message}`));

	if (process.platform === 'win32') {
		assert.equal(changed, 1, '⑨b Windows 上大小写不同的目标不算过期，标记里的改写要照做');
		assert.equal(logs.filter((x) => x.startsWith('warn:')).length, 0, '⑨b 不许打「过期」warn');
	} else {
		assert.equal(changed, 0, '⑨b posix 上大小写不同就是两个目录，标记算过期');
		assert.match(logs[0] ?? '', /^warn:.*过期/, '⑨b posix 上要打「过期」warn');
	}

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑩ 表情包清单是 JSON null → 当空清单跳过，不算读不出来', () => {
	const { db, dir } = freshDb();
	const from = join(dir, 'old', 'fish-soul');
	const to = join(dir, 'new', 'fish-soul');
	db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('a', join(from, 'workspace'));
	db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('stickers.collected', 'null');

	const changed = remapMovedPaths(db, from, to);

	assert.equal(changed, 1, '⑩只有会话那 1 处');
	assert.equal(pathOf(db, 'a'), join(to, 'workspace'), '⑩会话照改');
	assert.equal(
		db.prepare('SELECT value FROM kv WHERE key = ?').get('stickers.collected').value,
		'null',
		'⑩kv 里的 null 保持原样（没被改写成 []）'
	);

	db.close();
	rmSync(dir, { recursive: true, force: true });
});

test('⑪ lib/index.js 的启动接线真的接上了（openDatabase 之后、importArchives 之前）', () => {
	// 源码断言：`lib/index.js` 是插件入口，起它会把整套服务连上网关，不是单测能起的
	// （新导出导闸也只认引用形状，import 进本文件的源码读取可以覆盖它）
	const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
	const at = (needle) => src.indexOf(needle);

	const ensure = at('move = await ensureDataDir({ log })');
	const open = at('const db = openDatabase();');
	const remap = at('await remapAfterMove(db, move, log)');
	const importArchived = at('importArchives(db, [archivedDir])');
	assert.ok(ensure >= 0, '⑪启动段要调 ensureDataDir，返回值留在 move 里（不能是 bare await）');
	assert.ok(open >= 0, '⑪启动段要开库');
	assert.ok(remap >= 0, '⑪开库之后要用搬家结果补改库内旧路径');
	assert.ok(ensure < open, '⑪先搬家再开库（库文件位置就是搬家结果）');
	assert.ok(open < remap, '⑪remap 必须在库打开之后');
	assert.ok(remap < importArchived, '⑪remap 要在 importArchives 之前');
	assert.ok(importArchived >= 0, '⑪importArchives 的调用形状变了要重新对一下');
});

test('⑫ 畸形待迁移标记（非字符串 / 相对路径）一律忽略，库内路径不动', async () => {
	const cases = [
		{ tag: 'num-from', pending: (absOld, absTo) => ({ from: 123, to: absTo }), label: 'from 不是字符串' },
		{ tag: 'rel-from', pending: (absOld, absTo) => ({ from: '.', to: absTo }), label: 'from 是相对路径' },
		{ tag: 'rel-to', pending: (absOld, absTo) => ({ from: absOld, to: 'relative/path' }), label: 'to 是相对路径' }
	];
	for (const c of cases) {
		const home = useHome(`fish-remap-bad-${c.tag}-`);
		const from = join(home, 'old', 'fish-soul');
		const to = join(home, 'new', 'fish-soul');
		setActiveDataDir(to);
		writeFileSync(configPath(), JSON.stringify({ dataDirPendingRemap: c.pending(from, to) }), 'utf8');
		const { db, dir } = freshDb();
		db.prepare('INSERT INTO chat_session (id, workspace_path) VALUES (?, ?)').run('s1', join(from, 'workspace'));
		const logs = [];

		const changed = await remapAfterMove(db, null, (level, message) => logs.push(`${level}:${message}`));

		assert.equal(changed, 0, `⑫${c.label} 应忽略，返回 0`);
		assert.equal(pathOf(db, 's1'), join(from, 'workspace'), `⑫${c.label} 不许改库内路径`);
		assert.equal(logs.filter((x) => x.startsWith('info:')).length, 0, `⑫${c.label} 不许当成改写成功`);

		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
