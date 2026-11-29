// #239：「从昨天开始一条记忆都没记住」——聊完整理的失败是静默的。
//
// 报告者用量截图：「聊完记一下」1107 次（失败 1005），「整理记忆/写印象」67 次（失败 58）。
//
// 两层问题：
//   ① 失败放回 pending 但不更新 lastAt ⇒ due() 用 now-lastAt>=idleMs 判定，
//      这批只要在 10 分钟前，每 30 秒 tick 都会重新选中（推高调用次数）；
//   ② 连续 5 次失败后**静默丢弃**这批聊天 —— 丢弃本身是对的（不能无限重试烧钱，
//      既有契约 llm-failure-backoff 守着），但没有任何地方留下记录，
//      用户只看到「一条记忆都没记住」，查不到原因。
//
// 修法：① 放回时带退避（retryAt）；② 丢弃前记一条 digest.dropped 供诊断。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ChatJournal, ChatDigester, digestConfig } from '../lib/soul-memory.js';
import { getKv } from '../lib/db.js';

const MIN = 60_000;
const t0 = Date.parse('2030-01-01T06:00:00Z');
// 构造器会读 kv：给一个只含 kv 表的内存库
const memDb = () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
	return db;
};

// ① journal 层：putBack 之后必须退避，不能 30 秒后又被 due() 选中
{
	const j = new ChatJournal({ keepRecent: 10, maxPending: 80 });
	j.add('ch1', { who: '主人', ownerId: 'user:master', self: false, text: '今天写了个插件', at: t0 });
	const cfg = digestConfig({});
	const lines = j.take('ch1');
	assert.equal(lines.length, 1, 'take 拿到这一批');
	const retryNow = t0 + 11 * MIN;
	j.putBack('ch1', lines, 5 * MIN, retryNow);
	assert.equal(j.due(retryNow + 30_000, cfg.idleMinutes * MIN, cfg.maxLines).length, 0,
		'退避期内不能让 due() 又选中同一批（否则每 30 秒重试一次，#239 ①）');
	assert.equal(j.due(retryNow + 6 * MIN, cfg.idleMinutes * MIN, cfg.maxLines).length, 1,
		'退避到点后应该能再试（不能永久卡死）');
	console.log('ok 1 journal.putBack 带退避，不再每 30 秒重新 due');
}

// ② 模型持续失败：调用次数有界（既有「5 次丢弃」契约不变）
{
	const db = memDb();
	const j = new ChatJournal({ keepRecent: 10, maxPending: 80 });
	j.add('ch2', { who: '主人', ownerId: 'user:master', self: false, text: '聊点正经的', at: t0 });
	let calls = 0;
	let now = t0 + 11 * MIN;
	const dg = new ChatDigester({
		db, clock: { now: () => now }, journal: j, worker: null, related: async () => [],
		callLlm: async () => { calls++; return null; },
		getConfig: () => ({ enabled: true, idleMinutes: 10, maxLines: 40 }),
		log: () => {}, note: () => {}, now: () => now,
	});
	for (let i = 0; i < 200; i++) { now += 30_000; await dg.check(); }
	assert.equal(calls, 5, `连续失败只试 5 次就丢弃毒批（实际 ${calls} 次，旧实现每 30 秒无限重试）`);
	assert.equal(j.pendingCount(), 0, '毒批已丢弃，不再占内存');
	console.log(`ok 2 持续失败 100 分钟：只调用 ${calls} 次后丢弃`);
	db.close();
}

// ③ 丢弃必须留痕（这是 #239 的真问题：用户查不到「为什么没记住」）
{
	const db = memDb();
	const j = new ChatJournal({ keepRecent: 10, maxPending: 80 });
	j.add('ch3', { who: '主人', ownerId: 'user:master', self: false, text: '重要的事说一遍', at: t0 });
	let now = t0 + 11 * MIN;
	const dg = new ChatDigester({
		db, clock: { now: () => now }, journal: j, worker: null, related: async () => [],
		callLlm: async () => null,
		getConfig: () => ({ enabled: true, idleMinutes: 10, maxLines: 40 }),
		log: () => {}, note: () => {}, now: () => now,
	});
	for (let i = 0; i < 200; i++) { now += 30_000; await dg.check(); }
	const dropped = getKv(db, 'digest.dropped', null);
	assert.ok(Array.isArray(dropped) && dropped.length >= 1, '丢弃要记进 digest.dropped，否则用户查不到原因');
	const rec = dropped[0];
	assert.equal(rec.channelId, 'ch3');
	assert.equal(rec.streak, 5);
	assert.equal(rec.lines, 1);
	assert.ok(String(rec.lastText).includes('重要的事'), '记录里要有内容概况，方便判断丢了什么');
	console.log('ok 3 丢弃留痕：digest.dropped 有记录');
	db.close();
}

// ④ 成功一次后恢复正常，不因退避永久卡住
{
	const db = memDb();
	const j = new ChatJournal({ keepRecent: 10, maxPending: 80 });
	j.add('ch4', { who: '主人', ownerId: 'user:master', self: false, text: '又聊了一句', at: t0 });
	let fail = true;
	let calls = 0;
	let now = t0 + 11 * MIN;
	const dg = new ChatDigester({
		db, clock: { now: () => now }, journal: j, worker: null, related: async () => [],
		callLlm: async () => { calls++; return fail ? null : JSON.stringify({ added: [], summary: '', people: [] }); },
		getConfig: () => ({ enabled: true, idleMinutes: 10, maxLines: 40 }),
		log: () => {}, note: () => {}, now: () => now,
	});
	for (let i = 0; i < 10; i++) { now += 30_000; await dg.check(); }
	const failedCalls = calls;
	fail = false;
	for (let i = 0; i < 60; i++) { now += 30_000; await dg.check(); }
	assert.ok(calls > failedCalls, '退避结束后模型恢复，应该重新尝试（不能永久卡死）');
	console.log(`ok 4 退避后能恢复：失败阶段 ${failedCalls} 次，恢复后共 ${calls} 次`);
	db.close();
}

// ⑤ 审查抓到的回归 A：退避只约束 idle 那一支，攒够 maxLines 必须照样整理（既有契约 smoke-v08:52）
{
	const j = new ChatJournal({ keepRecent: 10, maxPending: 80 });
	j.add('ch5', { who: '主人', ownerId: 'user:master', self: false, text: '开头', at: t0 });
	const cfg = digestConfig({});
	const first = j.take('ch5');
	j.putBack('ch5', first, 60 * MIN, t0 + 11 * MIN); // 退避 60 分钟
	for (let i = 0; i < cfg.maxLines; i++) j.add('ch5', { who: '主人', ownerId: 'user:master', self: false, text: `攒${i}`, at: t0 + 12 * MIN + i });
	assert.deepEqual(j.due(t0 + 13 * MIN, cfg.idleMinutes * MIN, cfg.maxLines), ['ch5'],
		'退避期内攒够 maxLines 也要整理（不能把「攒够 40 句就整理」压掉）');
	console.log('ok 5 退避不压 maxLines 契约');
}

// ⑥ 审查抓到的回归 B：丢弃毒批后 stale retryAt 不能压住新来的消息
//    场景：模型挂了，用户在退避期内反复点「现在整理」（/memory/digest-now 直接调 digest()，绕过 due 的退避），
//    前 4 次失败各设一个更长的 retryAt，第 5 次丢弃 —— 此时 retryAt 必须清掉，否则新消息被压最多 40 分钟。
{
	const db = memDb();
	const j = new ChatJournal({ keepRecent: 10, maxPending: 80 });
	j.add('ch6', { who: '主人', ownerId: 'user:master', self: false, text: '我明天要去杭州面试，有点紧张', at: t0 });
	let now = t0 + 11 * MIN;
	const dg = new ChatDigester({
		db, clock: { now: () => now }, journal: j, worker: null, related: async () => [],
		callLlm: async () => null,
		getConfig: () => ({ enabled: true, idleMinutes: 10, maxLines: 40 }),
		log: () => {}, note: () => {}, now: () => now,
	});
	// 第 1 次失败 → putBack 带 5 分钟退避
	await dg.digest('ch6');
	assert.equal(j.pendingCount(), 1, '第 1 次失败放回');
	// 退避期内用户每次点「现在整理」都直接 digest（不看 retryAt），每次失败退避翻倍
	for (let i = 0; i < 4; i++) { now += 30_000; await dg.digest('ch6'); }
	assert.equal(j.pendingCount(), 0, '第 5 次失败丢弃毒批');
	// 丢弃后立刻来新消息，11 分钟后必须能被整理
	j.add('ch6', { who: '主人', ownerId: 'user:master', self: false, text: '新来的', at: now });
	const cfg = digestConfig({});
	assert.deepEqual(j.due(now + 11 * MIN, cfg.idleMinutes * MIN, cfg.maxLines), ['ch6'],
		'丢弃后的新消息不能被 stale retryAt 压住（审查回归 B：以前最多压 40 分钟）');
	console.log('ok 6 丢弃后 stale retryAt 不压新消息');
	db.close();
}

console.log('\nmemory-digest-retry-239 ok');