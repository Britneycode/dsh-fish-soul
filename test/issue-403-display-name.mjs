// #403：人物面板里手动改的名字，被 QQ 昵称自动覆盖回去。
//
// 报告者真机（0.19.46）：在「人物与关系」里把某个人的名字改了，只要那个人再发一条
// QQ 消息，fish-soul 就用 QQ 昵称把库里的名字盖回去 —— 改一次被冲一次。
//
// 根因：person 表只有一个 display_name，没有「这个名字是手动起的还是平台昵称同步来的」
// 的标记，UPSERT 分不清这两者，只能无脑覆盖（lib/db.js 的 resolveOrCreatePerson）。
//
// 修法：person 表加 display_name_manual（1 = 主人手动起的）；
//   · 面板改名 ⇒ 置 1，UPSERT 不再覆盖；
//   · 面板「改回自动」⇒ 置 0，交还给平台昵称；
//   · 认出人之后，手动名压过平台昵称（她开口也用手动名，不然改名的效果只落一半）。
//
// 本测试钉七组。**断言顺序有讲究**：先断「行为」（名字有没有被盖掉），再断「标记列」
// —— 这样红的时候红在行为断言上，而不是「列还不存在」的 SQL 错误上（那种红证明不了行为坏了）。
//   ① 手动改名 → 再来一条 QQ 消息 → 名字仍是手动名（**核心**）
//   ② 没手动改名的 → QQ 昵称照旧覆盖（回归护栏）
//   ③ B站 路径同样不覆盖手动名
//   ④ 「改回自动」→ 平台昵称又能覆盖
//   ⑤ 面板 GET 回报 nameLocked
//   ⑥ 运行时：她开口用的是手动名（走真 gateway.onEvent + 真 db 认人）
//   ⑦ 存量库迁移：老库（没有这一列）升级后不炸，且手动名照样锁得住
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('fs-403-');
process.env.DSH_HOME = home;
const { openDatabase, resolveOrCreatePerson, resolveOrCreateBiliPerson, manualNameOf } = await import('../lib/db.js');
const { handleSoulRoute } = await import('../lib/routes-soul.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { applyManualName } = await import('../lib/gateway-util.js');

const db = openDatabase();
const clock = { now: () => 1000 };

// ── 路由小工具（仿 test/person-delete.mjs）──
const deps = {
	db, clock, worker: null, life: null, gateway: null, backup: null, historyImporter: null,
	getConfig: () => ({}), saveConfig: () => {}, journal: null, digester: null, weekly: null,
	storage: null, chatArchive: null, diag: null
};

async function callSoul(method, path, query = {}, body = null, depOverride = null) {
	let captured = null;
	const send = (code, obj) => { captured = { code, obj }; };
	const qs = new URLSearchParams(query).toString();
	const url = new URL(`http://x${path}${qs ? `?${qs}` : ''}`);
	const readBody = async () => (body === null ? '' : JSON.stringify(body));
	const handled = await handleSoulRoute({
		method, path, url, req: { method, headers: {} }, res: {}, send, readBody,
		sameOrigin: () => true, deps: depOverride ?? deps
	});
	assert.equal(handled, true, `路由应当处理 ${method} ${path}`);
	assert.ok(captured, `路由应当回话：${method} ${path}`);
	return captured;
}

// 行为断言只读 display_name（老库也有这一列）⇒ 红的时候红在行为上
const nameOf = (cid, handle = db) => handle.prepare('SELECT display_name FROM person WHERE canonical_id = ?').get(cid).display_name;
// 标记列断言放在行为断言之后（绿了才有这一列可读）
const flagOf = (cid, handle = db) => handle.prepare('SELECT display_name_manual FROM person WHERE canonical_id = ?').get(cid).display_name_manual;

// ─────────────────────────────────────────────────────────────────
// ① 核心：手动改名 → 再来一条 QQ 消息 → 名字仍是手动名
// ─────────────────────────────────────────────────────────────────
const qqPerson = resolveOrCreatePerson(db, { qqUin: '70001', nickname: '平台昵称A', nowMs: 1, masterQqUin: '99999' });
const qqCid = qqPerson.canonical_id;
assert.equal(qqPerson.display_name, '平台昵称A', '刚认识的人先按平台昵称记');

const renamed = await callSoul('POST', '/inspector/person', {}, { ownerId: `user:${qqCid}`, displayName: '手动名' });
assert.equal(renamed.obj.ok, true);
assert.equal(nameOf(qqCid), '手动名', '改名当场生效');

// 再来一条 QQ 消息（这次昵称还不一样）
resolveOrCreatePerson(db, { qqUin: '70001', nickname: '平台昵称B', nowMs: 2, masterQqUin: '99999' });
assert.equal(nameOf(qqCid), '手动名', '手动改过的名字不该被 QQ 昵称盖掉（#403 的核心）');
assert.equal(flagOf(qqCid), 1, '手动名要有标记');
console.log('✓ ① 手动改名 → QQ 消息来了也不被盖掉');

// ─────────────────────────────────────────────────────────────────
// ② 回归：没手动改名的，平台昵称照旧覆盖（别把自动同步也一起关了）
// ─────────────────────────────────────────────────────────────────
const autoPerson = resolveOrCreatePerson(db, { qqUin: '70002', nickname: '平台昵称A', nowMs: 1, masterQqUin: '99999' });
resolveOrCreatePerson(db, { qqUin: '70002', nickname: '平台昵称B', nowMs: 2, masterQqUin: '99999' });
assert.equal(nameOf(autoPerson.canonical_id), '平台昵称B', '没手动改过的，名字照旧跟平台昵称走');
assert.equal(flagOf(autoPerson.canonical_id), 0, '没手动改过的没有标记');
console.log('✓ ② 没手动改名的照旧跟平台昵称走');

// ─────────────────────────────────────────────────────────────────
// ③ B站 路径：手动名同样不被平台昵称盖掉
// ─────────────────────────────────────────────────────────────────
const biliPerson = resolveOrCreateBiliPerson(db, { biliUid: 'B403', nickname: 'B站名A', nowMs: 1, masterBiliUid: '', linkedQq: '' });
const biliCid = biliPerson.canonical_id;
await callSoul('POST', '/inspector/person', {}, { ownerId: `user:${biliCid}`, displayName: '手动名B' });
resolveOrCreateBiliPerson(db, { biliUid: 'B403', nickname: 'B站名B', nowMs: 2, masterBiliUid: '', linkedQq: '' });
assert.equal(nameOf(biliCid), '手动名B', '手动名也不该被 B站昵称盖掉');
console.log('✓ ③ B站 昵称也不盖手动名');

// ─────────────────────────────────────────────────────────────────
// ⑤ 面板 GET 回报 nameLocked
// ─────────────────────────────────────────────────────────────────
{
	const g = await callSoul('GET', '/inspector/person', { ownerId: `user:${qqCid}` });
	assert.equal(g.obj.ok, true);
	assert.equal(g.obj.person.nameLocked, true, '手动名的人，nameLocked 应为 true');
	assert.equal(g.obj.person.displayName, '手动名');
}
console.log('✓ ⑤ 面板 GET 回报 nameLocked');

// ─────────────────────────────────────────────────────────────────
// ⑥ 运行时：她开口用的是手动名（走真 gateway.onEvent + 真 db 认人）
// ─────────────────────────────────────────────────────────────────
{
	const agents = {
		async create() { return { agent: { id: 's1', session: { id: 's1' }, ctx: {}, async followup() {} }, dispose: async () => {} }; },
		async resume() { return { agent: { id: 's1', session: { id: 's1' }, ctx: {}, async followup() {} }, dispose: async () => {} }; },
		get: () => null
	};
	const gw = new ChatGateway({
		ctx: { get: (n) => (n === 'agents' ? agents : undefined) },
		db, clock: { now: () => Date.now() },
		getConfig: () => ({ qq: { enabled: true, allGroups: true }, masterQqUin: '99999' }),
		log: () => {}, channel: { connected: true, selfId: '1000', send: async () => '1', isFriend: () => true, groupName: async () => '群', getMessage: async () => null },
		// 认人走真的 db 函数（不是假对象）：这样「库里保住手动名」和「运行时用手动名」是一条链
		soul: {
			beginTurn: () => {}, nowLabel: () => '现在', memorizeUnanswered: () => {}, availability: () => 'idle',
			personaName: () => '小鱼', recallInfo: () => [],
			resolvePerson: (m) => resolveOrCreatePerson(db, { qqUin: m.userId, nickname: m.nickname, nowMs: Date.now(), masterQqUin: '99999' })
		}
	});
	gw.sleep = async () => {};
	let seen = null;
	gw.decide = async (m) => { seen = m; };

	await gw.onEvent({
		post_type: 'message', message_type: 'private', sub_type: 'friend', user_id: 70001, message_id: 'm403',
		sender: { nickname: '平台昵称B' }, message: [{ type: 'text', data: { text: '在吗' } }]
	});
	assert.ok(seen, '消息应当走到 decide');
	assert.equal(seen.nickname, '手动名', '手动起过的名字，她开口也该用手动名');

	// 没手动改过的人：照旧用平台昵称
	await gw.onEvent({
		post_type: 'message', message_type: 'private', sub_type: 'friend', user_id: 70002, message_id: 'm404',
		sender: { nickname: '平台昵称B' }, message: [{ type: 'text', data: { text: '在吗' } }]
	});
	assert.equal(seen.nickname, '平台昵称B', '没手动改过的照旧用平台昵称');

	// B站 那条路也一样（认人走真的 db 函数）
	const biliGw = new ChatGateway({
		ctx: { get: () => undefined },
		db, clock: { now: () => Date.now() },
		getConfig: () => ({ bili: { enabled: true, autoReply: false, masterUid: '', allowList: [] } }),
		log: () => {}, channel: { connected: false, selfId: '1000', send: async () => '1', isFriend: () => false },
		bili: { client: { uid: 'B999' } },
		soul: {
			beginTurn: () => {}, nowLabel: () => '现在', memorizeUnanswered: () => {}, availability: () => 'idle',
			personaName: () => '小鱼', recallInfo: () => [],
			resolveBiliPerson: (m) => resolveOrCreateBiliPerson(db, { biliUid: m.userId, nickname: m.nickname, nowMs: Date.now(), masterBiliUid: '', linkedQq: '' })
		}
	});
	const bm = {
		channel: 'bili', chatType: 'private', channelId: 'private:B403', targetId: 'B403', userId: 'B403',
		nickname: 'B站名B', messageId: 'b403', mentioned: true, text: '在吗', images: [], links: [], timeMs: Date.now()
	};
	await biliGw.onBiliMessage(bm);
	assert.equal(bm.nickname, '手动名B', 'B站 那条路：手动起过的名字也压过平台昵称');
}
console.log('✓ ⑥ 运行时用手动名（没手动改的照旧用昵称）');

// ─────────────────────────────────────────────────────────────────
// ④ 「改回自动」→ 平台昵称又能覆盖
// ─────────────────────────────────────────────────────────────────
{
	const rel = await callSoul('POST', '/inspector/person', {}, { ownerId: `user:${qqCid}`, displayNameManual: false });
	assert.equal(rel.obj.ok, true);
	assert.equal(flagOf(qqCid), 0, '「改回自动」要清掉标记');
	const g = await callSoul('GET', '/inspector/person', { ownerId: `user:${qqCid}` });
	assert.equal(g.obj.person.nameLocked, false, '「改回自动」之后 nameLocked 应为 false');
	resolveOrCreatePerson(db, { qqUin: '70001', nickname: '平台昵称C', nowMs: 3, masterQqUin: '99999' });
	assert.equal(nameOf(qqCid), '平台昵称C', '「改回自动」之后平台昵称又能覆盖');
}
console.log('✓ ④ 「改回自动」后平台昵称又能覆盖');

// ─────────────────────────────────────────────────────────────────
// ⑦ 存量库迁移：老库（没有 display_name_manual 列）升级后不炸，且手动名锁得住
// ─────────────────────────────────────────────────────────────────
{
	const oldHome = tmpHome('fs-403-old-');
	const oldDir = join(oldHome, 'fish-soul');
	mkdirSync(oldDir, { recursive: true });
	// 老库：person 表是「加这一列之前」的形状
	const oldDb = new DatabaseSync(join(oldDir, 'soul.db'));
	oldDb.exec(`CREATE TABLE person (
		canonical_id      TEXT PRIMARY KEY,
		qq_uin            TEXT UNIQUE,
		douyin_uid        TEXT UNIQUE,
		display_name      TEXT NOT NULL DEFAULT '未知用户',
		aliases           TEXT NOT NULL DEFAULT '[]',
		relation_stage    TEXT NOT NULL DEFAULT 'stranger',
		interaction_count INTEGER NOT NULL DEFAULT 0,
		first_seen_at     INTEGER NOT NULL,
		last_seen_at      INTEGER NOT NULL,
		bili_uid          TEXT
	)`);
	oldDb.exec(`INSERT INTO person (canonical_id, qq_uin, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at)
		VALUES ('p_oldguy', '70009', '老名字', 'stranger', 1, 1, 1)`);
	oldDb.close();

	// 升级：openDatabase 会跑 MIGRATIONS，把这一列补上
	const savedHome = process.env.DSH_HOME;
	process.env.DSH_HOME = oldHome;
	const migrated = openDatabase();
	process.env.DSH_HOME = savedHome;

	const cols = migrated.prepare('PRAGMA table_info(person)').all().map((c) => c.name);
	assert.ok(cols.includes('display_name_manual'), '老库升级后要补上 display_name_manual 列');
	assert.equal(nameOf('p_oldguy', migrated), '老名字', '老行的名字不能被迁移动到');

	// 迁移后的老库上：改名 → 再来 QQ 消息 → 手动名锁得住
	const oldCid = 'p_oldguy';
	const oldDeps = { ...deps, db: migrated };
	const r = await callSoul('POST', '/inspector/person', {}, { ownerId: `user:${oldCid}`, displayName: '老哥' }, oldDeps);
	assert.equal(r.obj.ok, true);
	resolveOrCreatePerson(migrated, { qqUin: '70009', nickname: '新昵称', nowMs: 5, masterQqUin: '99999' });
	assert.equal(nameOf(oldCid, migrated), '老哥', '迁移后的老库上，手动名也要锁得住');
}
console.log('✓ ⑦ 老库迁移：列补上了，老数据没动，手动名照样锁得住');

// ─────────────────────────────────────────────────────────────────
// ⑧ 两个新导出本身（前面几组走的是「真链路」，这里直接钉住这两个函数）
// ─────────────────────────────────────────────────────────────────
{
	// manualNameOf：没手动改过的返回空串，人为改了名的返回那个名字
	assert.equal(manualNameOf(null), '', '没有 person 行 ⇒ 没有手动名');
	assert.equal(manualNameOf(undefined), '', 'person 是 undefined ⇒ 没有手动名');
	assert.equal(manualNameOf({ display_name: '平台昵称', display_name_manual: 0 }), '', '没手动改过的没有手动名');
	assert.equal(manualNameOf({ display_name: '手动名', display_name_manual: 1 }), '手动名', '手动改过的取手动名');
	assert.equal(manualNameOf({ display_name: '手动名', display_name_manual: '1' }), '手动名', '标记是字符串 "1" 也认');

	// applyManualName：手动名压过平台昵称；没手动改动的原样不动
	const m1 = { nickname: '平台昵称' };
	applyManualName(m1, { display_name: '手动名', display_name_manual: 1 });
	assert.equal(m1.nickname, '手动名', '手动名压过平台昵称');
	const m2 = { nickname: '平台昵称' };
	applyManualName(m2, { display_name: '平台昵称', display_name_manual: 0 });
	assert.equal(m2.nickname, '平台昵称', '没手动改动的照旧用平台昵称');
	const m3 = { nickname: '平台昵称' };
	applyManualName(m3, null);
	assert.equal(m3.nickname, '平台昵称', '认不出人（person=null）时不改昵称');
}
console.log('✓ ⑧ manualNameOf / applyManualName 两个新导出直接断言');

console.log('\n#403 全部通过');
