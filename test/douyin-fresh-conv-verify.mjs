/**
 * douyin-fresh-conv-verify.mjs —— 写收件箱之前的「会话归属复核」。
 *
 * 主人的原话（判据）：
 *   「写 inbox 前重新从 DOM 当前会话取一次 convId，不能复用 conversation_list 缓存里的值；
 *     取回来的 convId 和 channel_id 对不上（按 uid 比对）就丢弃并 warn，宁可这轮不进库。」
 *
 * 这一组走**真的** DouyinChannel + **真的** SQLite（内存库）+ 假驱动，
 * 断言打在**下游真实副作用**上：入库行数、游标内容、告警条数、驱动重取次数。
 *
 * ⚠️ 断言不能只打「函数收到了参数」—— 那是本项目第五次「接线零覆盖」的坑：
 *    撤掉接线后测试必须变红（红验证逐组单独撤）。
 *
 * 复审（2026-12-15）要求的几条，在这里都有牙齿：
 *   · 接口路**不再豁免**（游标钉着别人的会话 ⇒ 别人的消息不许入库、必须有告警）；
 *   · 快路径的 claim 来自**会话 ID 字符串**，不是会话列表给的 uid 字段；
 *   · 被拦过的会话下一轮**仍要复核**（不许借「第一次接触」逃掉）；
 *   · 复核不会被某个「每轮预算」永久关掉；
 *   · 平台侧映射（页面列表 ⋈ HTTP 列表）陈旧 / 撞名时不作判据。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DouyinChannel } from '../lib/channels/douyin.js';
import { setKv, getKv } from '../lib/db.js';
import {
	FRESH_CONV_MODE, convPeerUid, targetUidFor, freshConvVerdict, verifyFreshConv,
} from '../lib/channels/douyin-fresh-conv.js';
import { blockByOwnership, guardFreshConv, markBlocked, wasBlocked } from '../lib/channels/douyin-cursor-ownership.js';
import { peerUidByName } from '../lib/channels/douyin-fastpath.js';

const SELF = '900000000000000001';
const PEER = '900000000000000002';
const OTHER = '900000000000000003';
const CONV = `0:1:${SELF}:${PEER}`;
const OTHER_CONV = `0:1:${SELF}:${OTHER}`;
const NAME = '某人';
const KEY = 'douyin.conv.candidate';

const PERSON_DDL = `CREATE TABLE person (
  canonical_id TEXT PRIMARY KEY, qq_uin TEXT UNIQUE, douyin_uid TEXT UNIQUE,
  display_name TEXT NOT NULL DEFAULT '未知用户', display_name_manual INTEGER NOT NULL DEFAULT 0,
  aliases TEXT NOT NULL DEFAULT '[]', relation_stage TEXT NOT NULL DEFAULT 'stranger',
  interaction_count INTEGER NOT NULL DEFAULT 0, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL)`;

/**
 * 一个「已经建立过的会话」：游标里钉着 convId + identity。
 * @param {object} p
 * @param {string} [p.convId] 游标钉的会话 ID（默认正确的那个）
 * @param {string} [p.identity]
 */
function seedCursor(db, { convId = CONV, identity = `douyin:${PEER}` } = {}) {
	setKv(db, KEY, { name: NAME, sig: 's', convId, identity, window: [], readAt: 1 });
}

/** person 表里的一行（独立于游标的映射来源）。 */
function seedPerson(db, { uid = PEER, displayName = NAME } = {}) {
	db.prepare('INSERT OR REPLACE INTO person (canonical_id, douyin_uid, display_name, aliases, first_seen_at, last_seen_at) VALUES (?,?,?,?,?,?)')
		.run(`p-${uid}`, `douyin:${uid}`, displayName, '[]', 1, 1);
}

/** 平台侧映射（页面会话列表 ⋈ HTTP 会话列表）—— 独立于游标的另一份证据。 */
function seedPlatformMap(ch, entries, at = Date.now()) {
	ch._peerUidByName = new Map(entries);
	ch._peerUidByNameAt = at;
}

/**
 * 真通道 + 内存库 + 假驱动。
 * @param {object} p
 * @param {(name: string) => any} [p.read] 假 driver.read 的返回值
 * @param {() => any} [p.fresh] 假 driver.freshConvId（重取当前会话）
 */
function world({ read, fresh } = {}) {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	db.exec(PERSON_DDL);
	const logs = [];
	const calls = { read: 0, fresh: 0 };
	const ch = new DouyinChannel({
		db,
		host: {},
		getConfig: () => ({ groups: [] }),
		log: (_l, m) => logs.push(String(m)),
		driver: {
			read: async (name) => {
				calls.read += 1;
				return read ? await read(name) : { ok: true, via: 'dom', convId: CONV, messages: [] };
			},
			freshConvId: async () => {
				calls.fresh += 1;
				return fresh ? await fresh() : { convId: CONV, name: NAME };
			},
		},
		onMessage: async () => ({ queued: true }),
	});
	setKv(db, 'douyin.selfUid', SELF);
	ch.pushStats = { stored: 0 };
	return { db, ch, logs, calls };
}

/** 每个会话一个自己的对端 uid（互不干扰）。⚠️ 用**字符串**拼：19 位 uid 过了 Number 就截断（仓库老坑）。 */
const peerOf = (i) => '9000000000000010' + String(i).padStart(2, '0');

const dm = (over = {}) => ({
	fromMe: false, seq: '1', text: '在吗', time: 1700000000000,
	senderId: PEER, convId: CONV, ...over,
});

const inboxCount = (db, name = NAME) =>
	db.prepare('SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=?').get(`douyin:${name}`).n;
const warnCount = (logs) => logs.filter((l) => l.includes('归属对不上')).length;
const readOnce = (ch, db, extra = {}) => ch.readConversation({
	c: {}, name: NAME, key: KEY, st: getKv(db, KEY, null), sig: 'sig', unread: true, ...extra,
});

// ────────────────────────────────────────────────────────────────────────────
// ① DOM 路：重取到的当前会话与目标一致 ⇒ 照常入库 + 照常写游标
// ────────────────────────────────────────────────────────────────────────────

test('① 重取到的当前会话与目标会话一致：照常入库、照常写游标（复核不误伤）', async () => {
	const { db, ch, logs, calls } = world({
		read: async () => ({ ok: true, via: 'dom', convId: CONV, messages: [dm()] }),
		fresh: async () => ({ convId: CONV, name: NAME }),
	});
	try {
		seedCursor(db);
		seedPerson(db);
		await readOnce(ch, db);

		assert.equal(inboxCount(db), 1, '一致就该照常入库');
		assert.equal(warnCount(logs), 0, '不该有归属告警');
		assert.equal(calls.fresh, 1, 'DOM 路要真的重取一次当前会话');
		const cursor = getKv(db, KEY, null);
		assert.ok(cursor?.convId, '游标要照常写');
		assert.equal(cursor.convId, CONV);
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ② DOM 路：重取到的是别人 ⇒ 丢弃 + 告警（游标的会话 ID 被摘，身份保留）
// ────────────────────────────────────────────────────────────────────────────

test('② 重取到的当前会话是另一个人：0 行、不写会话 ID、留一条「归属对不上」告警', async () => {
	const { db, ch, logs } = world({
		read: async () => ({ ok: true, via: 'dom', convId: CONV, messages: [dm()] }),
		fresh: async () => ({ convId: OTHER_CONV, name: '别人' }),
	});
	try {
		seedCursor(db);
		seedPerson(db);   // 目标会话的 uid = PEER
		await readOnce(ch, db);

		assert.equal(inboxCount(db), 0, '对不上就不许入库');
		assert.equal(warnCount(logs), 1, '要留一条「无法确定归属」的告警');
		const cursor = getKv(db, KEY, null);
		assert.equal(cursor?.convId, undefined, '可疑的会话 ID 要从游标上摘掉（否则下一轮还钉着它）');
		assert.equal(cursor?.identity, `douyin:${PEER}`, '身份是 uid 级证据，**保留**（摘掉就退化成「第一次接触」）');
		assert.equal(cursor?.name, NAME, '别的字段不动（游标是缓存，不是用户数据）');
		assert.equal(ch.readFailCount(KEY), 0, '归属不明不是读失败，不该进熔断计数');
		assert.ok(Number(getKv(db, `douyin.readAt.${KEY}`, 0)) > 0, '要记轮转时间（不然它每轮排最前，把别的会话饿死）');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ③ 快路径：claim 来自**会话 ID 字符串**，不是会话列表给的 uid 字段
// ────────────────────────────────────────────────────────────────────────────

test('③ 快路径：会话列表没给 uid 字段时，仍按会话 ID 里的 uid 对账（不误丢这一批）', async () => {
	const { db, ch, logs } = world({
		// 快路径：会话列表项没给 peerUid（peerUid 为空）—— 旧写法会拿它当 claim ⇒ 取不到 ⇒ 误丢
		read: async () => ({ ok: true, via: 'http', convId: CONV, peerUid: '', messages: [dm()] }),
	});
	try {
		seedCursor(db);
		seedPerson(db);
		await readOnce(ch, db);

		assert.equal(inboxCount(db), 1, '会话 ID 里解得出对端 uid ⇒ 一致 ⇒ 照常入库');
		assert.equal(warnCount(logs), 0, '不该有归属告警');
	} finally { db.close(); }
});

test('③b 快路径：会话 ID 里的对端 uid 与目标对不上 ⇒ 丢弃 + 告警', async () => {
	const { db, ch, logs } = world({
		read: async () => ({ ok: true, via: 'http', convId: OTHER_CONV, peerUid: OTHER, messages: [dm({ convId: OTHER_CONV, senderId: OTHER })] }),
	});
	try {
		seedCursor(db, { convId: OTHER_CONV, identity: `douyin:${OTHER}` });
		seedPerson(db);   // 目标会话的 uid = PEER，但会话 ID 里的是 OTHER
		await readOnce(ch, db);

		assert.equal(inboxCount(db), 0, '对不上就不许入库');
		assert.equal(warnCount(logs), 1, '要留一条告警');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ④ 接口路：**不再豁免**（复审 P3：游标钉着别人的会话 ⇒ 别人的消息不许入库）
// ────────────────────────────────────────────────────────────────────────────

test('④ 接口路不再豁免：游标钉着别人的会话 ⇒ 0 行 + 1 条告警（别人的消息不许入库）', async () => {
	const { db, ch, logs } = world({
		read: async () => ({ ok: true, via: 'api', convId: OTHER_CONV, messages: [dm({ convId: OTHER_CONV, senderId: OTHER })] }),
	});
	try {
		seedCursor(db, { convId: OTHER_CONV, identity: `douyin:${OTHER}` });
		seedPerson(db);   // 目标会话的 uid = PEER
		await readOnce(ch, db);

		assert.equal(inboxCount(db), 0, '接口路也要对账：别人的消息不许入库');
		assert.equal(warnCount(logs), 1, '必须有一条告警（旧实现是零告警）');
		assert.equal(ch.readFailCount(KEY), 0, '归属不明不是读失败，不进熔断计数');
	} finally { db.close(); }
});

test('④b 接口路：会话 ID 与目标一致 ⇒ 照常入库，且**不**额外开浏览器（不重取）', async () => {
	const { db, ch, calls, logs } = world({
		read: async () => ({ ok: true, via: 'api', convId: CONV, messages: [dm()] }),
	});
	try {
		seedCursor(db);
		seedPerson(db);
		await readOnce(ch, db);

		assert.equal(calls.fresh, 0, '接口路不重取 DOM（重取要开浏览器），但要对账');
		assert.equal(calls.read, 1, '只读了一次');
		assert.equal(inboxCount(db), 1, '一致 ⇒ 照常入库');
		assert.equal(warnCount(logs), 0);
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑤ 取不到目标 uid ⇒ 丢弃 + 告警（宁可这轮不进库，也不猜）
// ────────────────────────────────────────────────────────────────────────────

test('⑤ 独立映射里没有这个会话的 uid：退化成跟游标钉着的身份比，DOM 路的真重取仍抓得住不一致', async () => {
	const { db, ch, logs, calls } = world({
		read: async () => ({ ok: true, via: 'dom', convId: CONV, messages: [dm()] }),
		fresh: async () => ({ convId: OTHER_CONV, name: '别人' }),
	});
	try {
		seedCursor(db);
		// **不**写 person 行 ⇒ 独立映射里查不到这个会话的 uid ⇒ 只能用游标钉着的身份兜底
		await readOnce(ch, db);

		assert.equal(calls.fresh, 1, 'DOM 路仍然要重取一次');
		assert.equal(inboxCount(db), 0, '重取到的会话跟钉着的不是一个 ⇒ 不许入库');
		assert.equal(warnCount(logs), 1, '要留一条告警');
	} finally { db.close(); }
});

test('⑤b 连钉着的身份都没有（又确实被拦过）⇒ 确定不了 ⇒ 丢弃 + 告警', async () => {
	const { db, ch, logs } = world({
		read: async () => ({ ok: true, via: 'dom', convId: OTHER_CONV, messages: [dm({ convId: OTHER_CONV, senderId: OTHER })] }),
		fresh: async () => ({ convId: OTHER_CONV, name: '别人' }),
	});
	try {
		// 没有游标（⇒ 没有钉着的身份）也没有独立映射 ⇒ 确定不了
		seedPerson(db);
		markBlocked(ch, KEY);
		await readOnce(ch, db);

		assert.equal(inboxCount(db), 0, '确定不了就不许入库（宁可这轮不进库，也不猜）');
		assert.equal(warnCount(logs), 1, '要留一条告警');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑥ 收敛路径：被拦过的会话下一轮**仍要复核**（不许借「第一次接触」逃掉）
// ────────────────────────────────────────────────────────────────────────────

test('⑥ 被拦过的会话即使游标空了，下一轮也要复核（不是「第一次接触」就放过）', async () => {
	// 对照组：同样的一批消息，**没有**被拦过的标记 ⇒ 第一次接触 ⇒ 跳过复核 ⇒ 照常入库
	const before = world({
		read: async () => ({ ok: true, via: 'dom', convId: OTHER_CONV, messages: [dm({ convId: OTHER_CONV, senderId: OTHER })] }),
		fresh: async () => ({ convId: OTHER_CONV, name: '别人' }),
	});
	try {
		seedPerson(before.db);
		await readOnce(before.ch, before.db);
		assert.equal(inboxCount(before.db), 1, '没被拦过 ⇒ 第一次接触 ⇒ 不复核（对照组）');
	} finally { before.db.close(); }

	// 实验组：同一个会话**被拦过** ⇒ 下一轮必须复核 ⇒ 对不上 ⇒ 丢弃
	const after = world({
		read: async () => ({ ok: true, via: 'dom', convId: OTHER_CONV, messages: [dm({ convId: OTHER_CONV, senderId: OTHER })] }),
		fresh: async () => ({ convId: OTHER_CONV, name: '别人' }),
	});
	try {
		seedPerson(after.db);
		markBlocked(after.ch, KEY);
		assert.equal(wasBlocked(after.ch, KEY), true, '标记要能被读到');
		await readOnce(after.ch, after.db);

		assert.equal(after.calls.fresh, 1, '被拦过 ⇒ 这一轮**确实复核了**（重取过一次）');
		assert.equal(inboxCount(after.db), 0, '复核没过 ⇒ 丢弃（不许未经复核就入库）');
		assert.equal(warnCount(after.logs), 1, '要留一条告警');
	} finally { after.db.close(); }
});

test('⑥b 收敛路径（生产式第二轮）：被拦后第二轮仍要复核，且能恢复入库', async () => {
	let round = 0;
	const { db, ch, logs, calls } = world({
		read: async () => ({ ok: true, via: 'dom', convId: CONV, messages: [dm()] }),
		fresh: async () => ({ convId: round === 0 ? OTHER_CONV : CONV, name: NAME }),
	});
	try {
		seedCursor(db);
		seedPerson(db);

		round = 0;
		await readOnce(ch, db);
		assert.equal(inboxCount(db), 0, '第一轮：对不上 ⇒ 不入库');
		assert.equal(warnCount(logs), 1, '第一轮要告警');
		assert.equal(calls.fresh, 1, '第一轮复核过一次');
		const afterFirst = getKv(db, KEY, null);
		assert.equal(afterFirst?.convId, undefined, '可疑的会话 ID 已从游标上摘掉 ⇒ 下一轮按名字重新捕获');
		assert.equal(afterFirst?.identity, `douyin:${PEER}`, '身份保留 ⇒ 下一轮仍然算「已建立」⇒ 仍然复核');

		// 第二轮：**不手工补游标**（生产上就是这样：游标被摘了就是被摘了）
		round = 1;
		await readOnce(ch, db);

		assert.equal(calls.fresh, 2, '第二轮**又复核了一次**（不能借「第一次接触」跳过）');
		assert.equal(inboxCount(db), 1, '第二轮一致 ⇒ 照常入库（不能把会话永久隔离）');
		const cursor = getKv(db, KEY, null);
		assert.equal(cursor?.convId, CONV, '游标照常写');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑦ 复核不会被某个「每轮预算」永久关掉
// ────────────────────────────────────────────────────────────────────────────

test('⑦ 连续多轮不走会话列表解析：第 6 轮仍然复核（复核不会「静默永久关闭」）', async () => {
	const { db, ch, calls } = world({
		read: async (name) => ({ ok: true, via: 'dom', convId: CONV, messages: [dm({ text: `消息${calls.read}`, seq: String(calls.read) })] }),
		fresh: async () => ({ convId: CONV, name: NAME }),
	});
	try {
		seedCursor(db);
		seedPerson(db);
		for (let i = 0; i < 6; i++) await readOnce(ch, db);
		assert.equal(calls.fresh, 6, '每一轮都要复核（不能因为计数只增不减就永久关掉）');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑧ 群会话不适用（群没有「对端 uid」可比）
// ────────────────────────────────────────────────────────────────────────────

test('⑧ 群会话：uid 比不了 ⇒ 不复核（不能把群消息全丢掉）', async () => {
	const GROUP_CONV = '7512345678901234567';
	const { db, ch, calls, logs } = world({
		read: async () => ({ ok: true, via: 'dom', convId: GROUP_CONV, messages: [{ fromMe: false, seq: '1', text: '群里的话', time: 1700000000000, senderId: PEER, convId: GROUP_CONV, convType: 2 }] }),
	});
	try {
		setKv(db, KEY, { name: NAME, sig: 's', convId: GROUP_CONV, identity: `group:${GROUP_CONV}`, group: true, window: [], readAt: 1 });
		await readOnce(ch, db);

		assert.equal(calls.fresh, 0, '群会话不重取');
		assert.equal(warnCount(logs), 0, '群会话不该被判归属不明');
		assert.equal(db.prepare('SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=?').get(`douyin-group:${NAME}`).n, 1, '群消息照常入库');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑨ 观测档：翻成 true ⇒ 照常入库 + 只告警（不是死常量）
// ────────────────────────────────────────────────────────────────────────────

test('⑨ 观测档 observeOnly=true：批次照常入库，只留一条告警', async () => {
	const { db, ch, logs } = world({
		read: async () => ({ ok: true, via: 'dom', convId: CONV, messages: [dm()] }),
		fresh: async () => ({ convId: OTHER_CONV, name: '别人' }),
	});
	try {
		seedCursor(db);
		seedPerson(db);
		FRESH_CONV_MODE.observeOnly = true;
		try {
			await readOnce(ch, db);
		} finally {
			FRESH_CONV_MODE.observeOnly = false;
		}
		assert.equal(inboxCount(db), 1, '观测档只告警，不丢弃');
		assert.equal(logs.some((l) => l.includes('观测档')), true, '要有一条观测档告警');
		assert.equal(FRESH_CONV_MODE.observeOnly, false, '观测档要能翻回去（默认仍是丢弃）');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑩ 判据本身（纯函数直调）：每条判据都要有自己的牙齿
// ────────────────────────────────────────────────────────────────────────────

test('⑩ 会话标识里解对端 uid：单聊能解出，群会话解不出', () => {
	assert.equal(convPeerUid(CONV, [SELF]), PEER);
	assert.equal(convPeerUid(`0:1:${PEER}:${SELF}`, [SELF]), PEER, '两侧顺序反了也要认得出');
	assert.equal(convPeerUid('7512345678901234567', [SELF]), '', '群会话没有对端 uid');
	assert.equal(convPeerUid('', [SELF]), '');
});

test('⑩ 独立映射：平台侧优先，其次 person 表，都没有就是确定不了', () => {
	const { db, ch } = world();
	try {
		assert.deepEqual(targetUidFor(ch, NAME), { uid: '', source: '' }, '什么都没有 ⇒ 确定不了（不猜）');
		seedPerson(db);
		assert.deepEqual(targetUidFor(ch, NAME), { uid: PEER, source: 'person' }, 'person 表能查到');
		seedPlatformMap(ch, [[NAME, OTHER]]);
		assert.deepEqual(targetUidFor(ch, NAME), { uid: OTHER, source: 'platform' }, '平台侧映射优先');
	} finally { db.close(); }
});

test('⑩b 平台侧映射陈旧 ⇒ 不作判据（改用 person 表）', () => {
	const { db, ch } = world();
	try {
		seedPerson(db);
		// 一小时前的映射：平台换号了，映射还停在旧值上
		seedPlatformMap(ch, [[NAME, OTHER]], Date.now() - 2 * 3600_000);
		assert.deepEqual(targetUidFor(ch, NAME), { uid: PEER, source: 'person' }, '陈旧的映射不该当判据（否则 legit 批次被误判丢弃）');
		// 新鲜的映射照旧优先
		seedPlatformMap(ch, [[NAME, OTHER]], Date.now());
		assert.deepEqual(targetUidFor(ch, NAME), { uid: OTHER, source: 'platform' }, '新鲜的平台侧映射优先');
	} finally { db.close(); }
});

test('⑩c 判定：uid 对不上 / 取不到 uid / 要写的会话不是目标会话 ⇒ 三种都不放行', () => {
	assert.equal(freshConvVerdict({ claimUid: PEER, targetUid: PEER, writeUid: PEER }).ok, true);
	const noTarget = freshConvVerdict({ claimUid: PEER, targetUid: '', writeUid: PEER });
	assert.equal(noTarget.ok, false);
	assert.equal(noTarget.code, 'no-target-uid');
	const mismatch = freshConvVerdict({ claimUid: OTHER, targetUid: PEER, writeUid: PEER });
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.code, 'uid-mismatch');
	const noClaim = freshConvVerdict({ claimUid: '', targetUid: PEER, writeUid: PEER });
	assert.equal(noClaim.ok, false);
	assert.equal(noClaim.code, 'no-claim-uid');
	const wrongWrite = freshConvVerdict({ claimUid: PEER, targetUid: PEER, writeUid: OTHER });
	assert.equal(wrongWrite.ok, false);
	assert.equal(wrongWrite.code, 'write-mismatch');
});

test('⑩d 平台侧映射：页面会话列表 ⋈ HTTP 会话列表（按最后一条正文对上），撞名不猜', () => {
	const dom = [{ name: '甲', preview: '你好' }, { name: '乙', preview: '在吗' }];
	const http = [{ preview: '你好', peerUid: PEER }, { preview: '在吗', peerUid: OTHER }];
	const map = peerUidByName(dom, http);
	assert.equal(map.get('甲'), PEER);
	assert.equal(map.get('乙'), OTHER);
	// 撞名：两条 HTTP 项的正文一样 ⇒ 不猜
	assert.equal(peerUidByName([{ name: '丙', preview: '一样' }], [{ preview: '一样', peerUid: PEER }, { preview: '一样', peerUid: OTHER }]).size, 0);
	// 没有正文可比 ⇒ 不猜
	assert.equal(peerUidByName([{ name: '丁', preview: '' }], http).size, 0);
	// ⚠️ 页面列表里**同名出现两次**（正文不同）⇒ 确定不了 ⇒ 不写（旧写法会留下后出现的那条）
	const dup = peerUidByName(
		[{ name: '戊', preview: '你好' }, { name: '戊', preview: '在吗' }],
		[{ preview: '你好', peerUid: PEER }, { preview: '在吗', peerUid: OTHER }],
	);
	assert.equal(dup.has('戊'), false, '同名出现多次 ⇒ 不写（宁可确定不了也不猜）');
});

test('⑩e verifyFreshConv 直调：没待写消息就跳过；取不到目标 uid 就不放行', async () => {
	const { db, ch } = world();
	try {
		const pending = await verifyFreshConv(ch, { name: NAME, via: 'dom', convId: CONV, selfIds: [SELF], established: true, hasPending: false });
		assert.equal(pending.skipped, true, '没有待写的消息 ⇒ 不必复核');
		assert.equal(pending.code, 'no-pending');
		// ⚠️ 契约变更（2026-12-15 复审 MAJOR 修复）：DOM 路多了一份独立证据 ——
		//    页面标题说「这个会话叫什么」，它跟会话 ID 的映射来自页面，不来自游标。
		//    所以「没有独立映射 ⇒ 不放行」只对**拿不到页面名字**的路成立（接口路 / 快路径）。
		const weak = await verifyFreshConv(ch, { name: NAME, via: 'api', convId: CONV, selfIds: [SELF], established: true });
		assert.equal(weak.ok, false, '没有独立映射、也没有页面名字 ⇒ 不放行');
		assert.equal(weak.code, 'no-target-uid');
		// DOM 路：标题对得上 ⇒ 目标 uid 有了（这是本轮修的「永久失联」）
		const dom = await verifyFreshConv(ch, { name: NAME, via: 'dom', convId: CONV, selfIds: [SELF], established: true });
		assert.equal(dom.ok, true, 'DOM 路：页面标题对得上 ⇒ 会话名就是独立证据');
		assert.equal(dom.targetSource, 'dom-name', '目标 uid 的来源要能看出来（会话名 ≠ 游标身份）');
	} finally { db.close(); }
});

test('⑩f guardFreshConv 直调：过了放行、没过就拦（并记账）', async () => {
	const { db, ch, logs } = world();
	try {
		seedPerson(db);
		const ok = await guardFreshConv(ch, { name: NAME, res: { via: 'api' }, convId: CONV, selfIds: [SELF], st: { convId: CONV, identity: `douyin:${PEER}` }, pending: 1, key: KEY });
		assert.equal(ok, true, '一致 ⇒ 放行');
		const bad = await guardFreshConv(ch, { name: NAME, res: { via: 'api' }, convId: OTHER_CONV, selfIds: [SELF], st: { convId: OTHER_CONV, identity: `douyin:${OTHER}` }, pending: 1, key: KEY });
		assert.equal(bad, false, '对不上 ⇒ 拦');
		assert.equal(warnCount(logs), 1, '拦下来要有一条告警');
		assert.equal(wasBlocked(ch, KEY), true, '拦过要留下标记（下一轮仍要复核）');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑪ 归属不明的统一记账：清读取意图（不插缺口）、记轮转时间（不进熔断）、留一条告警
// ────────────────────────────────────────────────────────────────────────────

test('⑪ 归属不明的统一记账：清读取意图（不插缺口）、记轮转时间（不进熔断）、留一条告警', () => {
	const { db, ch, logs } = world();
	try {
		seedCursor(db);
		ch.inbox.beginRead(KEY, `douyin:${NAME}`);
		blockByOwnership(ch, { key: KEY, name: NAME, reason: '测试原因', convId: CONV, rotation: true });

		assert.equal(db.prepare('SELECT COUNT(*) n FROM douyin_inbox_read_intent WHERE cursor_key=?').get(KEY).n, 0, '读取意图要清掉');
		assert.equal(db.prepare('SELECT COUNT(*) n FROM douyin_inbox_gap').get().n, 0, '归属不明不是「可能漏收」，不插缺口');
		assert.equal(ch.readFailCount(KEY), 0, '归属不明不是读失败，不进熔断计数');
		assert.ok(Number(getKv(db, `douyin.readAt.${KEY}`, 0)) > 0, '要记轮转时间');
		assert.equal(getKv(db, KEY, null)?.convId, undefined, '可疑的会话 ID 要从游标上摘掉');
		assert.equal(logs.filter((l) => l.includes('归属对不上')).length, 1, '要留一条告警');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑫ 污染游标 + 没有独立映射 ⇒ 必须能恢复（不许永久失联）
// ────────────────────────────────────────────────────────────────────────────

test('⑫a 污染游标 + 没有独立映射：连跑 6 轮，入库行数必须一路涨（旧实现恒 0 ⇒ 永久失联）', async () => {
	let round = 0;
	const { db, ch, logs } = world({
		read: async () => {
			round += 1;
			// 第 1 轮：游标钉着**别人**的会话（污染）⇒ 驱动按钉着的会话读
			// 第 2 轮起：可疑的会话 ID 已被摘掉 ⇒ 驱动按名字重新解析 ⇒ 读到「真正的人 A」
			const polluted = round === 1;
			const convId = polluted ? OTHER_CONV : CONV;
			return {
				ok: true, via: 'dom', convId,
				messages: [dm({ convId, senderId: polluted ? OTHER : PEER, seq: String(round), text: `第${round}条` })],
			};
		},
		// 页面此刻打开的会话：标题写着 NAME，会话 ID 是「真正的人 A」那个
		fresh: async () => ({ convId: CONV, name: NAME }),
	});
	try {
		// 游标：钉着**别人**的会话 + 别人的身份（污染）
		seedCursor(db, { convId: OTHER_CONV, identity: `douyin:${OTHER}` });
		// **不**写 person 行 ⇒ 独立映射里没有这个会话（生产常态：真机库几乎没有独立映射）

		await readOnce(ch, db);
		assert.equal(inboxCount(db), 0, '第 1 轮：要写的会话跟当前打开的不是一个 ⇒ 不入库');
		assert.equal(warnCount(logs), 1, '第 1 轮要有一条告警');
		const afterFirst = getKv(db, KEY, null);
		assert.equal(afterFirst?.convId, undefined, '可疑的会话 ID 已从游标上摘掉');
		assert.equal(afterFirst?.identity, `douyin:${OTHER}`, '身份保留（复审确认的契约：摘掉就退化成「第一次接触」）');

		// 第 2~6 轮：每轮一条新消息 ⇒ 行数必须一路涨（旧实现：恒 0 ⇒ 消息永远进不来）
		for (let i = 2; i <= 6; i++) {
			await readOnce(ch, db);
			assert.equal(inboxCount(db), i - 1, `第 ${i} 轮：消息必须能进来（累计 ${i - 1} 行）`);
		}
		const healed = getKv(db, KEY, null);
		assert.equal(healed?.convId, CONV, '游标要重新钉到真正的会话（收敛路径生效）');
		assert.equal(healed?.identity, `douyin:${PEER}`, '身份也要修正成真正的那个人');
	} finally { db.close(); }
});

test('⑫b 名字对不上 ⇒ 仍然丢弃 + 告警（这道闸不许被放松）', async () => {
	const { db, ch, logs } = world({
		// 驱动读到的是「别人」的会话，页面当前打开的也是「别人」，但我们要写的是「某人」
		read: async () => ({ ok: true, via: 'dom', convId: OTHER_CONV, messages: [dm({ convId: OTHER_CONV, senderId: OTHER })] }),
		fresh: async () => ({ convId: OTHER_CONV, name: '别人' }),
	});
	try {
		seedCursor(db, { convId: OTHER_CONV, identity: `douyin:${OTHER}` });
		await readOnce(ch, db);

		assert.equal(inboxCount(db), 0, '标题对不上 ⇒ 当前打开的不是要写的那个会话 ⇒ 不许入库');
		assert.equal(warnCount(logs), 1, '要留一条告警');
	} finally { db.close(); }
});

test('⑫c 抖音默认「用户+数字」或编号小号不得靠剥末尾数字被误判同名', async () => {
	let currentFresh = { convId: OTHER_CONV, name: '用户8123456789' };
	const { db, ch } = world({ fresh: async () => currentFresh });
	try {
		const r1 = await verifyFreshConv(ch, { name: '用户3944399403', via: 'dom', convId: OTHER_CONV, selfIds: [SELF], established: true, pinnedUid: PEER });
		assert.equal(r1.ok, false);
		assert.equal(r1.code, 'dom-name-mismatch');

		currentFresh = { convId: OTHER_CONV, name: '小号2' };
		const r2 = await verifyFreshConv(ch, { name: '小号1', via: 'dom', convId: OTHER_CONV, selfIds: [SELF], established: true, pinnedUid: PEER });
		assert.equal(r2.ok, false);
		assert.equal(r2.code, 'dom-name-mismatch');

		currentFresh = { convId: OTHER_CONV, name: '用户123' };
		const r3 = await verifyFreshConv(ch, { name: '用户', via: 'dom', convId: OTHER_CONV, selfIds: [SELF], established: true, pinnedUid: PEER });
		assert.equal(r3.ok, false);
		assert.equal(r3.code, 'dom-name-mismatch');
	} finally { db.close(); }
});

test('⑫d 列表解析剥掉 1~3 位未读尾数时仍视为同一会话', async () => {
	let currentFresh = { convId: CONV, name: '用户3944399403' };
	const { db, ch } = world({ fresh: async () => currentFresh });
	try {
		const r1 = await verifyFreshConv(ch, { name: '用户394439940', via: 'dom', convId: CONV, selfIds: [SELF], established: true });
		assert.equal(r1.ok, true);
		assert.equal(r1.targetSource, 'dom-name');

		const r2 = await verifyFreshConv(ch, { name: '用户3944399', via: 'dom', convId: CONV, selfIds: [SELF], established: true });
		assert.equal(r2.ok, true);
		assert.equal(r2.targetSource, 'dom-name');
	} finally { db.close(); }
});
