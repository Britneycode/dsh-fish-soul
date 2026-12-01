import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpHome } from './_tmp.mjs';

// 面板「N 个会话上次读取失败」的误报回归测试。
//
// 真机症状（2026-11-27）：抖音私信列表里有一个读不出来的会话（昵称是一串
// 数字短号，页面拿不到接口消息），从没读成功过 ⇒ 永远没有游标，
// 面板一直显示「1 个会话上次读取失败，等待重试」。
//
// 判定标准在 2026-12-02 被复核推翻过一次，这里记下来免得再走回去：
//
//   ❌ 按「fails 顶到 FAIL_HARD_AFTER」判死会话 —— 站不住。
//      那个上限只挡 `needsVerify` 一条路；会话**后来真来了新消息**（unread）时
//      `bypass` 分支照样再读它、照样可能再失败。拿它当「我们不再试了」的判据，
//      会把**真在重试**的会话从面板上藏掉（用户以为没事，其实一直读失败）。
//
//   ✅ 按时间判 —— 唯一的真判据。一小时没被碰过（retry / readAt 都没动）=
//      我们确实不再碰它了，清掉 kv 且不计入面板。
//      一小时内有动静 = 还在重试，照常计入。

process.env.DSH_HOME = tmpHome('douyin-live-fails-');
const { openDatabase, getKv, setKv } = await import('../lib/db.js');
const { DouyinChannel } = await import('../lib/channels/douyin.js');

const db = openDatabase();
const FAIL_HARD_AFTER = 3;

function makeChannel() {
	return new DouyinChannel({
		db,
		host: { running: true, loggedIn: true, exclusive: async (_l, fn) => await fn() },
		getConfig: () => ({ enabled: true }),
		log: () => {},
		onMessage: async () => ({ done: true }),
		driver: { read: async () => ({ ok: false, error: 'x' }) },
	});
}

/** 每个测试前清掉上一个留下的失败/重试/游标 kv（共享 db，不隔离会串）。 */
function reset() {
	for (const r of db.prepare("SELECT key FROM kv WHERE key LIKE 'douyin.fails.%' OR key LIKE 'douyin.retry.%' OR key LIKE 'douyin.readAt.%' OR key LIKE 'douyin.conv.%'").all()) {
		db.prepare('DELETE FROM kv WHERE key = ?').run(r.key);
	}
}

test('🔴 fails 顶到上限但一小时内有动静 ⇒ 仍计入（它可能还被 unread 绕过熔断重试）', () => {
	reset();
	const ch = makeChannel();
	const now = Date.now();
	// 失败 3 次（已到 needsVerify 的上限）、仍无游标、但**刚刚**还被碰过
	setKv(db, 'douyin.fails.douyin.conv.hardfailstillalive', FAIL_HARD_AFTER);
	setKv(db, 'douyin.retry.douyin.conv.hardfailstillalive', now - 60_000);
	setKv(db, 'douyin.readAt.douyin.conv.hardfailstillalive', now - 60_000);
	assert.equal(getKv(db, 'douyin.conv.hardfailstillalive', null), null, '夹具前提：从没读成功过');

	// 判断依据：`FAIL_HARD_AFTER` 只挡 needsVerify，unread 的 bypass 分支照样会再读它。
	// 把它藏起来 = 用户以为没事，实际一直在失败。
	assert.equal(ch.liveReadFailures(), 1, '失败次数到上限不等于「我们不再试了」，不能藏');
});

test('孤儿（无游标 + 超过一小时没动静）不计入，并且 kv 被清掉', () => {
	reset();
	const ch = makeChannel();
	const now = Date.now();
	const stale = now - 2 * 60 * 60_000; // 两小时前最后一次碰
	setKv(db, 'douyin.fails.douyin.conv.orphanorphanorph', 1);
	setKv(db, 'douyin.retry.douyin.conv.orphanorphanorph', stale);
	setKv(db, 'douyin.readAt.douyin.conv.orphanorphanorph', stale);

	assert.equal(ch.liveReadFailures(), 0, '一小时没动静的孤儿不该显示在面板上');

	// 清掉，别让它一直占着扫描；retry / readAt 一起清（留着还会被当 touched）
	assert.equal(getKv(db, 'douyin.fails.douyin.conv.orphanorphanorph', null), null, '孤儿计数要清掉');
	assert.equal(getKv(db, 'douyin.retry.douyin.conv.orphanorphanorph', null), null, 'retry 也要清');
	assert.equal(getKv(db, 'douyin.readAt.douyin.conv.orphanorphanorph', null), null, 'readAt 也要清');
});

test('还在重试窗口内的失败会话仍计入面板', () => {
	reset();
	const ch = makeChannel();
	const now = Date.now();
	// 失败 1 次（还没到上限）、无游标、刚失败 —— 这是还会被重试的，要显示
	setKv(db, 'douyin.fails.douyin.conv.livelivelivelive', 1);
	setKv(db, 'douyin.retry.douyin.conv.livelivelivelive', now - 60_000);
	setKv(db, 'douyin.readAt.douyin.conv.livelivelivelive', now - 60_000);

	assert.equal(ch.liveReadFailures(), 1, '还会被重试的失败会话要照常显示');
});

test('有游标的失败会话不受影响（它读成功过，失败只是临时的）', () => {
	reset();
	const ch = makeChannel();
	const now = Date.now();
	setKv(db, 'douyin.fails.douyin.conv.hascursor1234567', FAIL_HARD_AFTER);
	setKv(db, 'douyin.retry.douyin.conv.hascursor1234567', now - 60_000);
	setKv(db, 'douyin.readAt.douyin.conv.hascursor1234567', now - 60_000);
	// 有游标 ⇒ 读成功过 ⇒ 即使 fails 顶到上限，也可能被 unread 绕过熔断再读
	setKv(db, 'douyin.conv.hascursor1234567', { name: '某人', sig: 'x', identity: 'douyin:1', window: [] });

	assert.equal(ch.liveReadFailures(), 1, '有游标的会话仍要计入（unread 会绕过熔断再读它）');
});
