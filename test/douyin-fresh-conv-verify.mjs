/**
 * douyin-fresh-conv-verify.mjs —— 写收件箱之前的「会话归属复核」。
 *
 * 主人的原话（判据）：
 *   「写 inbox 前重新从 DOM 当前会话取一次 convId，不能复用 conversation_list 缓存里的值；
 *     取回来的 convId 和 channel_id 对不上（按 uid 比对）就丢弃并 warn，宁可这轮不进库。」
 *
 * 这一组走**真的** DouyinChannel + **真的** SQLite（内存库）+ 假驱动，
 * 断言打在**下游真实副作用**上：入库行数、游标内容、告警条数、驱动读调用次数。
 *
 * ⚠️ 断言不能只打「函数收到了参数」—— 那是本项目第五次「接线零覆盖」的坑：
 *    撤掉接线后测试必须变红（红验证 R1~R5 逐组单独撤）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DouyinChannel } from '../lib/channels/douyin.js';
import { setKv, getKv } from '../lib/db.js';
import {
	FRESH_CONV_MAX_PER_ROUND, convIdSourceOf, convPeerUid, targetUidFor, freshConvVerdict, verifyFreshConv,
} from '../lib/channels/douyin-fresh-conv.js';
import { blockByOwnership } from '../lib/channels/douyin-cursor-ownership.js';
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

/** 每个会话一个自己的对端 uid（互不干扰）。 */
/** 每个会话一个自己的对端 uid。⚠️ 用**字符串**拼：19 位 uid 过了 Number 就截断（仓库老坑）。 */
const peerOf = (i) => '9000000000000010' + String(i).padStart(2, '0');

const dm = (over = {}) => ({
	fromMe: false, seq: '1', text: '在吗', time: 1700000000000,
	senderId: PEER, convId: CONV, ...over,
});

const inboxCount = (db, name = NAME) =>
	db.prepare('SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=?').get(`douyin:${name}`).n;
const warnCount = (logs) => logs.filter((l) => l.includes('归属对不上')).length;

// ────────────────────────────────────────────────────────────────────────────
// ① 重取到的 convId 与目标会话一致 ⇒ 照常入库 + 照常写游标
// ────────────────────────────────────────────────────────────────────────────

test('① 重取到的当前会话与目标会话一致：照常入库、照常写游标（复核不误伤）', async () => {
	const { db, ch, logs, calls } = world({
		read: async () => ({ ok: true, via: 'dom', convId: CONV, messages: [dm()] }),
		fresh: async () => ({ convId: CONV, name: NAME }),
	});
	try {
		seedCursor(db);
		seedPerson(db);
		await ch.readConversation({ c: {}, name: NAME, key: KEY, st: getKv(db, KEY, null), sig: 'sig', unread: true });

		assert.equal(inboxCount(db), 1, '一致就该照常入库');
		assert.equal(warnCount(logs), 0, '不该有归属告警');
		assert.equal(calls.fresh, 1, 'DOM 路要真的重取一次当前会话');
		const cursor = getKv(db, KEY, null);
		assert.ok(cursor?.convId, '游标要照常写');
		assert.equal(cursor.convId, CONV);
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ② 重取到的 convId 与目标会话的对方 uid 对不上 ⇒ 丢弃 + 告警
// ────────────────────────────────────────────────────────────────────────────

test('② 重取到的当前会话是另一个人：0 行、不写游标、留一条「归属对不上」告警', async () => {
	const { db, ch, logs } = world({
		read: async () => ({ ok: true, via: 'dom', convId: CONV, messages: [dm()] }),
		fresh: async () => ({ convId: OTHER_CONV, name: '别人' }),
	});
	try {
		seedCursor(db);
		seedPerson(db);   // 目标会话的 uid = PEER
		await ch.readConversation({ c: {}, name: NAME, key: KEY, st: getKv(db, KEY, null), sig: 'sig', unread: true });

		assert.equal(inboxCount(db), 0, '对不上就不许入库');
		assert.equal(warnCount(logs), 1, '要留一条「无法确定归属」的告警');
		const cursor = getKv(db, KEY, null);
		assert.equal(cursor?.convId, undefined, '可疑的会话 ID 要从游标上摘掉（否则下一轮还钉着它）');
		assert.equal(cursor?.name, NAME, '别的字段不动（游标是缓存，不是用户数据）');
		assert.equal(ch.readFailCount(KEY), 0, '归属不明不是读失败，不该进熔断计数');
		assert.ok(Number(getKv(db, `douyin.readAt.${KEY}`, 0)) > 0, '要记轮转时间（不然它每轮排最前，把别的会话饿死）');
	} finally { db.close(); }
});

test('②b 快路径：平台会话列表给的 uid 与目标会话对不上 ⇒ 同样丢弃 + 告警', async () => {
	const { db, ch, logs } = world({
		// 快路径：convId 来自 HTTP 会话列表（快照），peerUid 也是平台给的
		read: async () => ({ ok: true, via: 'http', convId: OTHER_CONV, peerUid: OTHER, messages: [dm({ convId: OTHER_CONV, senderId: OTHER })] }),
	});
	try {
		seedCursor(db, { convId: OTHER_CONV, identity: `douyin:${OTHER}` });
		seedPerson(db);   // 目标会话的 uid = PEER，但会话列表给的是 OTHER
		await ch.readConversation({ c: {}, name: NAME, key: KEY, st: getKv(db, KEY, null), sig: 'sig', unread: true });

		assert.equal(inboxCount(db), 0, '对不上就不许入库');
		assert.equal(warnCount(logs), 1, '要留一条告警');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ③ 取不到 uid（映射没有）⇒ 同样丢弃 + 告警（宁可这轮不进库）
// ────────────────────────────────────────────────────────────────────────────

test('③ 独立映射里没有这个会话的 uid：0 行 + 告警（宁可这轮不进库，也不猜）', async () => {
	const { db, ch, logs } = world({
		read: async () => ({ ok: true, via: 'dom', convId: CONV, messages: [dm()] }),
		fresh: async () => ({ convId: CONV, name: NAME }),
	});
	try {
		seedCursor(db);
		// **不**写 person 行 ⇒ 独立映射里查不到这个会话的 uid
		await ch.readConversation({ c: {}, name: NAME, key: KEY, st: getKv(db, KEY, null), sig: 'sig', unread: true });

		assert.equal(inboxCount(db), 0, '取不到 uid 就不许入库');
		assert.equal(warnCount(logs), 1, '要留一条告警');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ④ 接口路豁免：不额外开浏览器
// ────────────────────────────────────────────────────────────────────────────

test('④ 接口路（消息自带 convId）：豁免复核，不多读一次浏览器', async () => {
	const { db, ch, calls } = world({
		read: async () => ({ ok: true, via: 'api', convId: CONV, messages: [dm()] }),
	});
	try {
		seedCursor(db);
		// **不**写 person 行：接口路的消息自带会话 ID，本来就是新鲜的 ⇒ 不需要独立映射。
		// （撤掉豁免 ⇒ 复核会跑 ⇒ 映射缺失 ⇒ 这一批被丢弃 ⇒ 下面的行数断言变红。）
		await ch.readConversation({ c: {}, name: NAME, key: KEY, st: getKv(db, KEY, null), sig: 'sig', unread: true });

		assert.equal(calls.fresh, 0, '接口路本来就是新鲜的，不该再重取一次');
		assert.equal(calls.read, 1, '只读了一次');
		assert.equal(inboxCount(db), 1, '接口路照常入库（豁免：不查独立映射）');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑤ 收敛路径：被拦的会话下一轮能恢复
// ────────────────────────────────────────────────────────────────────────────

test('⑤ 被拦的会话下一轮能恢复：第二轮拿到新鲜会话 ID ⇒ 照常入库 1 行', async () => {
	let round = 0;
	const { db, ch, logs } = world({
		read: async () => ({ ok: true, via: 'dom', convId: CONV, messages: [dm()] }),
		fresh: async () => ({ convId: round === 0 ? OTHER_CONV : CONV, name: NAME }),
	});
	try {
		seedCursor(db);
		seedPerson(db);

		round = 0;
		await ch.readConversation({ c: {}, name: NAME, key: KEY, st: getKv(db, KEY, null), sig: 'sig', unread: true });
		assert.equal(inboxCount(db), 0, '第一轮：对不上 ⇒ 不入库');
		assert.equal(warnCount(logs), 1, '第一轮要告警');
		const afterFirst = getKv(db, KEY, null);
		assert.equal(afterFirst?.convId, undefined, '可疑的会话 ID 已从游标上摘掉 ⇒ 下一轮按名字重新捕获');

		// 第二轮：按名字重新捕获到了（游标重新钉上）新的会话 ID，重取到的也是同一个 ⇒ 放行
		round = 1;
		seedCursor(db);
		await ch.readConversation({ c: {}, name: NAME, key: KEY, st: getKv(db, KEY, null), sig: 'sig', unread: true });

		assert.equal(inboxCount(db), 1, '第二轮：一致 ⇒ 照常入库（不能把会话永久隔离）');
		const cursor = getKv(db, KEY, null);
		assert.equal(cursor?.convId, CONV, '游标照常写');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑥ 预算有界：一轮里的复核次数有上限
// ────────────────────────────────────────────────────────────────────────────

test('⑥ 复核次数有界：N 个会话时重取次数 ≤ 上限（不能把浏览器预算吃穿）', async () => {
	// N 个**不同的**会话（各有自己的会话 ID ⇒ 互不触发归属闸的「占用」判定；
	// 同一个会话第二轮就没有待写的新消息了 ⇒ 也不会触发复核）。
	const peers = new Map();
	let last = '';
	const { db, ch, calls } = world({
		read: async (name) => {
			last = name;
			const conv = peers.get(name);
			return { ok: true, via: 'dom', convId: conv, messages: [dm({ convId: conv, senderId: String(conv).split(String.fromCharCode(58))[3] })] };
		},
		// 真驱动里浏览器就停在刚读完的那个会话上 ⇒ 重取到的就是它
		fresh: async () => ({ convId: peers.get(last), name: last }),
	});
	try {
		for (let i = 0; i < FRESH_CONV_MAX_PER_ROUND + 3; i++) {
			const name = `会话${i}`;
			const key = `douyin.conv.k${i}`;
			const peer = peerOf(i);
			const conv = `0:1:${SELF}:${peer}`;
			peers.set(name, conv);
			setKv(db, key, { name, sig: 's', convId: conv, identity: `douyin:${peer}`, window: [], readAt: 1 });
			seedPerson(db, { uid: peer, displayName: name });
			await ch.readConversation({ c: {}, name, key, st: getKv(db, key, null), sig: 'sig', unread: true });
		}
		assert.equal(calls.fresh, FRESH_CONV_MAX_PER_ROUND, '复核次数必须有上限');
	} finally { db.close(); }
});

// ────────────────────────────────────────────────────────────────────────────
// ⑦ 群会话不适用（群没有「对端 uid」可比）
// ────────────────────────────────────────────────────────────────────────────

test('⑦ 群会话：uid 比不了 ⇒ 不复核（不能把群消息全丢掉）', async () => {
	const GROUP_CONV = '7512345678901234567';
	const { db, ch, calls, logs } = world({
		read: async () => ({ ok: true, via: 'dom', convId: GROUP_CONV, messages: [{ fromMe: false, seq: '1', text: '群里的话', time: 1700000000000, senderId: PEER, convId: GROUP_CONV, convType: 2 }] }),
	});
	try {
		setKv(db, KEY, { name: NAME, sig: 's', convId: GROUP_CONV, identity: `group:${GROUP_CONV}`, group: true, window: [], readAt: 1 });
		await ch.readConversation({ c: {}, name: NAME, key: KEY, st: getKv(db, KEY, null), sig: 'sig', unread: true });

		assert.equal(calls.fresh, 0, '群会话不重取');
		assert.equal(warnCount(logs), 0, '群会话不该被判归属不明');
		assert.equal(db.prepare('SELECT COUNT(*) n FROM douyin_inbox WHERE channel_id=?').get(`douyin-group:${NAME}`).n, 1, '群消息照常入库');
	} finally { db.close(); }
});


// ────────────────────────────────────────────────────────────────────────────
// ⑧ 判据本身（纯函数直调）：每条判据都要有自己的牙齿
// ────────────────────────────────────────────────────────────────────────────

test('⑧ 来源分类：接口路（自带会话 ID）豁免，其余三条路都要复核', () => {
	assert.equal(convIdSourceOf('api'), 'fresh');
	assert.equal(convIdSourceOf('api+dom'), 'fresh');
	assert.equal(convIdSourceOf('cache'), 'weak', '接口缓存回的是游标钉的旧值 ⇒ 要复核');
	assert.equal(convIdSourceOf('cache+dom'), 'weak');
	assert.equal(convIdSourceOf('dom'), 'weak', 'DOM 路原样返回 expectConvId ⇒ 要复核');
	assert.equal(convIdSourceOf('http'), 'weak', '快路径来自会话列表快照 ⇒ 要复核');
	assert.equal(convIdSourceOf(''), 'weak', '认不出来 ⇒ 保守当弱来源');
});

test('⑧ 会话标识里解对端 uid：单聊能解出，群会话解不出', () => {
	assert.equal(convPeerUid(CONV, [SELF]), PEER);
	assert.equal(convPeerUid(`0:1:${PEER}:${SELF}`, [SELF]), PEER, '两侧顺序反了也要认得出');
	assert.equal(convPeerUid('7512345678901234567', [SELF]), '', '群会话没有对端 uid');
	assert.equal(convPeerUid('', [SELF]), '');
});

test('⑧ 独立映射：平台侧优先，其次 person 表，都没有就是确定不了', () => {
	const { db, ch } = world();
	try {
		assert.deepEqual(targetUidFor(ch, NAME), { uid: '', source: '' }, '什么都没有 ⇒ 确定不了（不猜）');
		seedPerson(db);
		assert.deepEqual(targetUidFor(ch, NAME), { uid: PEER, source: 'person' }, 'person 表能查到');
		ch._peerUidByName = new Map([[NAME, OTHER]]);
		assert.deepEqual(targetUidFor(ch, NAME), { uid: OTHER, source: 'platform' }, '平台侧映射优先');
	} finally { db.close(); }
});

test('⑧ 判定：uid 对不上 / 取不到 uid / 要写的会话不是目标会话 ⇒ 三种都不放行', () => {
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

test('⑧ 平台侧映射：页面会话列表 ⋈ HTTP 会话列表（按最后一条正文对上），撞名不猜', () => {
	const dom = [{ name: '甲', preview: '你好' }, { name: '乙', preview: '在吗' }];
	const http = [{ preview: '你好', peerUid: PEER }, { preview: '在吗', peerUid: OTHER }];
	const map = peerUidByName(dom, http);
	assert.equal(map.get('甲'), PEER);
	assert.equal(map.get('乙'), OTHER);
	// 撞名：两条 HTTP 项的正文一样 ⇒ 不猜
	assert.equal(peerUidByName([{ name: '丙', preview: '一样' }], [{ preview: '一样', peerUid: PEER }, { preview: '一样', peerUid: OTHER }]).size, 0);
	// 没有正文可比 ⇒ 不猜
	assert.equal(peerUidByName([{ name: '丁', preview: '' }], http).size, 0);
});

test('⑧ verifyFreshConv 直调：接口路跳过，弱来源对不上就不放行', async () => {
	const { db, ch } = world();
	try {
		const fresh = await verifyFreshConv(ch, { name: NAME, via: 'api', convId: CONV, selfIds: [SELF], established: true });
		assert.equal(fresh.ok, true);
		assert.equal(fresh.skipped, true, '接口路豁免');
		const weak = await verifyFreshConv(ch, { name: NAME, via: 'dom', convId: CONV, selfIds: [SELF], established: true });
		assert.equal(weak.ok, false, '没有独立映射 ⇒ 不放行');
		assert.equal(weak.code, 'no-target-uid');
	} finally { db.close(); }
});

test('⑧ 归属不明的统一记账：清读取意图（不插缺口）、记轮转时间（不进熔断）、留一条告警', () => {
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
