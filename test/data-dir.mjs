// 数据目录可配置（lib/data-dir.js + db.js 的 configuredDataDir / setActiveDataDir）。
//
// 守四件事：
//   ① 没配 → 默认目录，行为与以前一致（老配置不会因为加了这个功能而换地方）
//   ② 配了、目标空着、旧目录有数据 → 真的搬过去（逐文件核对字节数），旧目录改名留档
//   ③ 搬失败 → 回退旧目录继续跑，且新目录不留半份数据（下次启动会被当成「已有内容」）
//   ④ checkDataDir 的拒绝理由（相对路径 / 互相嵌套）
//
// ⚠️ 这里刻意**不 mock 文件系统**：搬家的判据是「文件真的到了新位置」，
//    mock 会把「复制没发生」和「复制了但核对没做」盖成同一个结果（本项目老坑）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { tmpHome } from './_tmp.mjs';

const { ensureDataDir, checkDataDir } = await import('../lib/data-dir.js');
const { fishSoulDir, setActiveDataDir, configuredDataDir, configPath } = await import('../lib/db.js');

/** 在 DSH_HOME 下造一个旧目录（含子目录，模拟 soul.db + backups/ + 一个浏览器 profile）。 */
function seedHome(tag) {
	const home = tmpHome(tag);
	process.env.DSH_HOME = home;
	setActiveDataDir(null);
	const old = join(home, 'fish-soul');
	mkdirSync(join(old, 'backups'), { recursive: true });
	mkdirSync(join(old, 'douyin-browser', 'edge'), { recursive: true });
	writeFileSync(join(old, 'soul.db'), 'x'.repeat(1234));
	writeFileSync(join(old, 'backups', 'soul-20261202-000000.db'), 'y'.repeat(99));
	writeFileSync(join(old, 'douyin-browser', 'edge', 'Cookies'), 'z'.repeat(7));
	return { home, old };
}

/** 写配置文件的 dataDir 键（保留 dataDirActive 等其它键 —— 整份覆盖会把搬家记录一起抹掉）。 */
function setDataDir(value) {
	let cfg = {};
	try { cfg = JSON.parse(readFileSync(configPath(), 'utf8')); } catch { /* 没有配置文件就新建 */ }
	if (value === null) delete cfg.dataDir; else cfg.dataDir = value;
	writeFileSync(configPath(), JSON.stringify(cfg), 'utf8');
}

test('① 没配 → 默认目录，不搬家', async () => {
	const { home, old } = seedHome('dd-a-');
	setDataDir(null);
	const r = await ensureDataDir();
	assert.equal(r.moved, false, '①不该搬');
	assert.equal(r.dir, old, '①指向默认位置');
	assert.equal(fishSoulDir(), old, '①fishSoulDir 跟着走');
	assert.equal(configuredDataDir(), null, '①没配就是 null');
	console.log('✓ ① 没配 → 默认目录');
});

test('② 配了新目录 → 真的搬过去，旧目录改名留档', async () => {
	const { home, old } = seedHome('dd-b-');
	const target = join(home, 'elsewhere', 'data');
	setDataDir(target);
	const r = await ensureDataDir();
	assert.equal(r.moved, true, '②应该搬了');
	assert.equal(resolve(r.dir), resolve(target), '②返回值是新目录');

	// 逐文件确认内容真到了（不是只看目录存在）
	assert.equal(readFileSync(join(target, 'soul.db'), 'utf8').length, 1234, '②库文件字节数一致');
	assert.equal(readFileSync(join(target, 'backups', 'soul-20261202-000000.db'), 'utf8').length, 99, '②子目录里的文件也搬了');
	assert.equal(readFileSync(join(target, 'douyin-browser', 'edge', 'Cookies'), 'utf8').length, 7, '②深层子目录也在');

	// 旧目录不能再原地占着（否则下次启动会有两份能用的库，谁也说不清用哪份）
	assert.ok(!existsSync(old), '②旧目录应已改名');
	const siblings = readdirSync(home);
	// 归档名 = 旧目录名 + '.moved-' + 时间戳（见 lib/data-dir.js）
	const prefix = ['fish-soul', 'moved'].join('.') + '-';
	const archived = siblings.find((n) => n.startsWith(prefix));
	assert.ok(archived, `②旧目录应改名留档，实际同级：${siblings.join(', ')}`);
	assert.equal(readFileSync(join(home, archived, 'soul.db'), 'utf8').length, 1234, '②留档的是完整数据');

	// 钉下来的位置就是新目录
	assert.equal(resolve(fishSoulDir()), resolve(target), '②fishSoulDir 已切到新目录');
	console.log('✓ ② 搬家成功 + 旧目录留档');
});

test('③ 搬失败 → 回退旧目录，新目录不留半份', async () => {
	const { home, old } = seedHome('dd-c-');
	// 目标路径的父级是个文件 ⇒ 复制必然失败（不靠 mock 制造失败）
	const blocker = join(home, 'blocker');
	writeFileSync(blocker, 'not a directory');
	setDataDir(join(blocker, 'data'));

	await assert.rejects(() => ensureDataDir({ log: () => {} }), /.*/, '③应抛出（调用方据此打日志）');
	assert.equal(resolve(fishSoulDir()), resolve(old), '③回退到旧目录 —— 绝不空库启动');
	assert.equal(readFileSync(join(old, 'soul.db'), 'utf8').length, 1234, '③旧数据完好');
	assert.ok(!existsSync(`${join(blocker, 'data')}.incoming`), '③半份数据要清掉');
	console.log('✓ ③ 搬家失败 → 回退旧目录，不留半份');
});

test('④ 目标已经有内容 → 直接用，不再搬', async () => {
	const { home, old } = seedHome('dd-d-');
	const target = join(home, 'already');
	mkdirSync(target, { recursive: true });
	writeFileSync(join(target, 'soul.db'), 'existing');
	setDataDir(target);
	const r = await ensureDataDir();
	assert.equal(r.moved, false, '④已有内容不该再搬');
	assert.equal(readFileSync(join(target, 'soul.db'), 'utf8'), 'existing', '④目标内容没被覆盖');
	assert.ok(existsSync(old), '④旧目录原样留着（用户自己决定删不删）');
	console.log('✓ ④ 目标已有内容 → 直接使用');
});

test('⑤ 全新安装（两边都空）→ 在新位置起，不报错', async () => {
	const home = tmpHome('dd-e-');
	process.env.DSH_HOME = home;
	setActiveDataDir(null);
	const target = join(home, 'fresh', 'data');
	setDataDir(target);
	const r = await ensureDataDir();
	assert.equal(r.moved, false, '⑤没东西可搬');
	assert.ok(existsSync(target), '⑤新目录建出来了');
	assert.equal(resolve(fishSoulDir()), resolve(target), '⑤指向新目录');
	console.log('✓ ⑤ 全新安装');
});

test('⑥ checkDataDir：拒绝相对路径与互相嵌套，放行正常路径', () => {
	// ⚠️ 这里**不能写死盘符**：`resolve('D:/x')` 在 Linux（CI）上会变成 `<cwd>/D:/x`，
	//    而那已经等价于「相对路径」了 —— 断言会以奇怪的方式挂。用真实临时目录当基准。
	const cur = resolve(tmpHome('dd-cd-cur-'));
	assert.equal(checkDataDir('', cur), '', '⑥空 = 用默认，合法');
	assert.equal(checkDataDir('   ', cur), '', '⑥只有空格也算空');
	assert.notEqual(checkDataDir('relative/path', cur), '', '⑥相对路径要拒');
	assert.notEqual(checkDataDir(`${cur}${sep}inner`, cur), '', '⑥新目录在旧的里面要拒（复制会无限套娃）');
	assert.notEqual(checkDataDir(resolve(`${cur}/..`), cur), '', '⑥旧目录在新的里面也要拒');
	// 平级路径必须用**当前平台**的绝对路径写法：'E:/x' 在 Linux 上是相对路径（CI 就是 Linux）。
	const sibling = resolve(cur, '..', 'other-drive', 'data');
	assert.equal(checkDataDir(sibling, cur), '', '⑥平级路径放行（' + sibling + '）');
	assert.equal(checkDataDir(cur, cur), '', '⑥没变也算合法');
	// #288 回归锁：文案里的 Windows 路径必须写双反斜杠 —— 单反斜杠的 \f 是换页符（0x0c），
	// 面板上会显示成「D:<FF>ish-soul-data」。
	const msg = checkDataDir('relative/path', cur);
	assert.ok(!/[\x00-\x1f]/.test(msg), `⑥错误文案不能含控制字符，实际：${JSON.stringify(msg)}`);
	assert.ok(msg.includes('D:\\fish-soul-data'), '⑥文案要给出正确示例路径');
	console.log('✓ ⑥ 路径校验');
});


// ⑦ verifyCopy：少文件 / 大小不同都要报错，一致才放行。
//    这条直接打真函数 —— 只测 ensureDataDir 的成功路径时，把核对那行删掉也照样绿（实测过）。
{
	const { verifyCopy } = await import('../lib/data-dir.js');
	const { mkdtempSync, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');

	const run = async (name, mutate) => {
		const root = mkdtempSync(join(tmpdir(), 'dd-verify-'));
		try {
			mkdirSync(join(root, 'a', 'sub'), { recursive: true });
			mkdirSync(join(root, 'b', 'sub'), { recursive: true });
			writeFileSync(join(root, 'a', 'one.db'), 'aaaa');
			writeFileSync(join(root, 'a', 'sub', 'two.db'), 'bbbbbb');
			writeFileSync(join(root, 'b', 'one.db'), 'aaaa');
			writeFileSync(join(root, 'b', 'sub', 'two.db'), 'bbbbbb');
			mutate(root);
			await verifyCopy(join(root, 'a'), join(root, 'b'));
			return true;
		} finally { rmSync(root, { recursive: true, force: true }); }
	};

	test('⑦ verifyCopy：一致时放行', async () => {
		assert.equal(await run('ok', () => {}), true);
		console.log('✓ ⑦ verifyCopy 一致放行');
	});

	test('⑦ verifyCopy：少一个文件要报错', async () => {
		await assert.rejects(
			() => run('miss', (r) => rmSync(join(r, 'b', 'sub', 'two.db'))),
			/缺失/,
			'⑦少文件必须报错（否则半份数据会被当成搬好了）'
		);
		console.log('✓ ⑦ verifyCopy 少文件报错');
	});

	test('⑦ verifyCopy：大小不同要报错', async () => {
		await assert.rejects(
			() => run('size', (r) => writeFileSync(join(r, 'b', 'one.db'), 'aa')),
			/大小不同/,
			'⑦截断的文件必须报错'
		);
		console.log('✓ ⑦ verifyCopy 大小不同报错');
	});
}

// ⑧ 接线：ensureDataDir 真的调了 verifyCopy。
//    ⚠️ 只测 verifyCopy 本身（⑦）时，把 `await verifyCopy(...)` 那行删掉测试照样全绿 —— 实测过。
//    这里注入一个「少拷一个文件」的假复制实现：只有核对真的跑了才会 reject。
test('⑧ 复制漏了文件 → ensureDataDir 拒绝（证明核对接在搬家流程里）', async () => {
	const { home, old } = seedHome('dd-g-');
	const target = join(home, 'wired', 'data');
	setDataDir(target);

	const { cp } = await import('node:fs/promises');
	const lossy = async (from, to, opts) => {
		await cp(from, to, opts);
		const { rmSync } = await import('node:fs');
		rmSync(join(to, 'backups', 'soul-20261202-000000.db')); // 冒充「复制中途丢了」
	};

	await assert.rejects(
		() => ensureDataDir({ log: () => {}, copy: lossy }),
		/缺失/,
		'⑧漏文件必须被拦 —— 测试红说明核对没接进搬家流程'
	);
	assert.equal(resolve(fishSoulDir()), resolve(old), '⑧失败后回退旧目录');
	assert.ok(!existsSync(`${target}.incoming`), '⑧半份数据要清掉');
	console.log('✓ ⑧ 接线：复制漏文件 → 拒绝并回退');
});

// ⑨ 回归锁：没配 dataDir 时 fishSoulDir() 必须每次现拼 dshHome()，不能缓存绝对路径。
//    2026-12-02 事故：第一版 ensureDataDir 把 join(dshHome(),'fish-soul') 钉进模块变量，
//    而 smoke.mjs 在同一个进程里反复换 DSH_HOME（每组一个 tmpHome）⇒ 第二组之后全串到
//    第一个 home 上，表现为「用户提醒不计入自发配额 0 !== 2」。单跑新测试全绿，只有全量才红。
test('⑨ 没配 dataDir 时不缓存绝对路径（换 DSH_HOME 必须跟着走）', async () => {
	process.env.DSH_HOME = tmpHome('dd-h0-');
	setDataDir(null);
	setActiveDataDir(null);
	assert.equal(configuredDataDir(), null, '⑨前置：确实没配 dataDir');

	const a = tmpHome('dd-h1-');
	process.env.DSH_HOME = a;
	await ensureDataDir({ log: () => {} });
	assert.equal(resolve(fishSoulDir()), resolve(join(a, 'fish-soul')), '⑨第一个 home 生效');

	// 换 home 后**不再调 ensureDataDir** —— 只换环境变量，路径就必须跟过去。
	// （缓存了绝对路径的实现会留在这里，这条正是抓它的。）
	const b = tmpHome('dd-h2-');
	process.env.DSH_HOME = b;
	assert.equal(resolve(fishSoulDir()), resolve(join(b, 'fish-soul')), '⑨换 home 必须立刻跟过去');
	console.log('✓ ⑨ 未配置时不缓存绝对路径');
});

// ⑩ 留档能被面板发现并删掉 —— 「自己删找不到位置」就是没有入口。
{
	const { DatabaseSync } = await import('node:sqlite');
	const { importArchives, listArchived, removeArchived } = await import('../lib/data-dir.js');
	const mk = () => {
		const db = new DatabaseSync(':memory:');
		db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		return db;
	};
	const mkdir = (p) => { mkdirSync(p, { recursive: true }); writeFileSync(join(p, 'soul.db'), 'x'); };

	test('⑩ 搬家留下的旧目录：记进库 → 面板能列出来 → 能删掉', async () => {
		const root = tmpHome('dd-arch-');
		const old1 = join(root, 'fish-soul.moved-20261202-211228');
		const old2 = join(root, 'fish-soul.moved-20261202-220000');
		mkdir(old1); mkdir(old2);
		const db = mk();

		importArchives(db, [old1, old2]);
		const listed = listArchived(db);
		assert.equal(listed.length, 2, '⑩两份留档都要能列出来');
		assert.equal(resolve(listed[0].dir), resolve(old2), '⑩新的排前面');
		console.log('✓ ⑩ 留档记录与列出');
		db.close();
	});

	test('⑩ 目录已经不在的留档不显示（用户自己删了）', () => {
		const root = tmpHome('dd-arch2-');
		const gone = join(root, 'fish-soul.moved-x');
		mkdir(gone);
		const db = mk();
		importArchives(db, [gone]);
		assert.equal(listArchived(db).length, 1);
		rmSync(gone, { recursive: true, force: true });
		assert.equal(listArchived(db).length, 0, '⑩磁盘上没了就不该再列出来');
		console.log('✓ ⑩ 磁盘校验');
		db.close();
	});

	test('⑩ 删除只认记录里的路径，不接受任意目录', async () => {
		const root = tmpHome('dd-arch3-');
		const archived = join(root, 'fish-soul.moved-y');
		const stranger = join(root, 'not-archived');
		mkdir(archived); mkdir(stranger);
		const db = mk();
		importArchives(db, [archived]);

		const bad = await removeArchived(db, stranger);
		assert.equal(bad.ok, false, '⑩没登记过的路径必须拒绝');
		assert.ok(existsSync(join(stranger, 'soul.db')), '⑩别人的目录不能被删');

		const good = await removeArchived(db, archived);
		assert.equal(good.ok, true, '⑩登记过的能删');
		assert.ok(!existsSync(archived), '⑩真的删掉了');
		assert.equal(listArchived(db).length, 0, '⑩记录也清掉');
		console.log('✓ ⑩ 删除边界');
		db.close();
	});
}

// ⑪ 双向搬家（#287 / #288）：记录上次生效目录，支持 自定义→默认、A→B。
//    之前只认「默认→自定义」单向：改回默认会直接用空库启动，换目录会把数据丢在旧目录。
//    ⚠️ 不能用 KV 记上次目录 —— 搬家时库还没开。所以记在配置文件 `dataDirActive` 里。
{
	/** 先把数据搬到 A，再改配置到 B，检查数据是否跟着走。 */
	const { readFileSync: rf } = await import('node:fs');

	test('⑪ 自定义 A → 自定义 B：数据跟着搬', async () => {
		const { home } = seedHome('dd-i-a-');
		const a = join(home, 'a', 'data');
		const b = join(home, 'b', 'data');
		setDataDir(a);
		await ensureDataDir({ log: () => {} });
		assert.equal(resolve(fishSoulDir()), resolve(a), '⑪前置：数据在 A');

		setDataDir(b);
		const r = await ensureDataDir({ log: () => {} });
		assert.equal(r.moved, true, '⑪A→B 应该搬');
		assert.equal(resolve(r.dir), resolve(b), '⑪指向 B');
		assert.equal(rf(join(b, 'soul.db'), 'utf8').length, 1234, '⑪数据真的在 B');
		assert.ok(!existsSync(a), '⑪A 不能再原地占着');
		const siblings = readdirSync(join(home, 'a'));
		const prefix = ['data', 'moved'].join('.') + '-';
		assert.ok(siblings.some((n) => n.startsWith(prefix)), `⑪A 应改名留档，实际：${siblings.join(', ')}`);
		console.log('✓ ⑪ A → B');
	});

	test('⑪ 自定义 → 默认：清空配置就把数据搬回来', async () => {
		const { home, old } = seedHome('dd-i-b-');
		const a = join(home, 'custom');
		setDataDir(a);
		await ensureDataDir({ log: () => {} });
		assert.equal(resolve(fishSoulDir()), resolve(a), '⑪前置：数据在自定义目录');

		setDataDir(null);
		const r = await ensureDataDir({ log: () => {} });
		assert.equal(r.moved, true, '⑪回默认应该搬');
		assert.equal(resolve(r.dir), resolve(old), '⑪指向默认目录');
		assert.equal(rf(join(old, 'soul.db'), 'utf8').length, 1234, '⑪数据真的回到了默认目录');
		assert.equal(configuredDataDir(), null, '⑪配置确实是空的');
		assert.equal(resolve(fishSoulDir()), resolve(old), '⑪fishSoulDir 回到默认');
		console.log('✓ ⑪ 自定义 → 默认');
	});

	test('⑪ 回默认失败 → 回退到自定义目录，绝不空库启动', async () => {
		const { home } = seedHome('dd-i-c-');
		const a = join(home, 'custom');
		setDataDir(a);
		await ensureDataDir({ log: () => {} });
		assert.equal(resolve(fishSoulDir()), resolve(a), '⑪前置：数据在自定义目录');

		// 注入一个「复制后立刻报错」的 copy ⇒ 搬家流程在 copy 这步就失败。
		// （Windows 上 chmod 挡不住 rm/mkdir，文件占位又会被 moveTo 先 rm 掉，只能走注入。）
		const boom = async () => { throw new Error('disk full'); };
		setDataDir(null);
		await assert.rejects(
			() => ensureDataDir({ log: () => {}, copy: boom }),
			/disk full/,
			'⑪应抛出'
		);
		// 回退到自定义目录 —— 配置已清空但数据还在那，启动时必须还能用
		assert.equal(resolve(fishSoulDir()), resolve(a), '⑪回退到自定义目录');
		assert.equal(rf(join(a, 'soul.db'), 'utf8').length, 1234, '⑪数据完好');
		assert.ok(!existsSync(join(home, 'fish-soul.incoming')), '⑪半份数据要清掉');
		console.log('✓ ⑪ 回默认失败 → 回退');
	});
}

// ⑫ 防误删与 Windows 大小写嵌套拦截
{
	test('⑫a 目标路径是已有普通文件 → 拒绝迁移且文件完好保留', async () => {
		const { home, old } = seedHome('dd-file-');
		const existingFile = join(home, 'keep-me.txt');
		writeFileSync(existingFile, 'precious');
		setDataDir(existingFile);

		await assert.rejects(() => ensureDataDir({ log: () => {} }), /不是目录/);
		assert.equal(readFileSync(existingFile, 'utf8'), 'precious', '⑫a 已有文件绝对不能被删除');
		assert.equal(resolve(fishSoulDir()), resolve(old), '⑫a 回退到旧目录');
	});

	test('⑫b 目标目录只含点文件（.env / .git）→ 拒绝迁移且隐藏文件完好保留', async () => {
		const { home, old } = seedHome('dd-dot-');
		const dotOnly = join(home, 'dot-only');
		mkdirSync(join(dotOnly, '.git'), { recursive: true });
		writeFileSync(join(dotOnly, '.env'), 'SECRET=1');
		writeFileSync(join(dotOnly, '.git', 'HEAD'), 'ref: refs/heads/main');
		setDataDir(dotOnly);

		await assert.rejects(() => ensureDataDir({ log: () => {} }), /隐藏文件/);
		assert.equal(readFileSync(join(dotOnly, '.env'), 'utf8'), 'SECRET=1', '⑫b .env 绝对不能被删除');
		assert.equal(readFileSync(join(dotOnly, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main', '⑫b .git 绝对不能被删除');
		assert.equal(resolve(fishSoulDir()), resolve(old), '⑫b 回退到旧目录');
	});

	test('⑫c 目标是真实空目录 → 正常搬过去', async () => {
		const { home } = seedHome('dd-empty-');
		const emptyDir = join(home, 'empty-target');
		mkdirSync(emptyDir, { recursive: true });
		setDataDir(emptyDir);

		const r = await ensureDataDir({ log: () => {} });
		assert.equal(r.moved, true);
		assert.equal(readFileSync(join(emptyDir, 'soul.db'), 'utf8').length, 1234);
	});

	if (process.platform === 'win32') {
		test('⑫d Windows 下驱动器盘符大小写不同时仍能拦住嵌套目录', () => {
			const cur = resolve(tmpHome('dd-case-'));
			const flipped = /^[A-Za-z]:/.test(cur)
				? (cur[0] === cur[0].toLowerCase() ? cur[0].toUpperCase() : cur[0].toLowerCase()) + cur.slice(1)
				: cur;
			assert.equal(checkDataDir(flipped, cur), '', '⑫d 同目录仅盘符大小写不同应放行');
			assert.notEqual(checkDataDir(`${flipped}${sep}inner`, cur), '', '⑫d 盘符大小写不同的子目录必须被拦');
			assert.notEqual(checkDataDir(resolve(flipped, '..'), cur), '', '⑫d 盘符大小写不同的父目录必须被拦');
		});
	}
}
