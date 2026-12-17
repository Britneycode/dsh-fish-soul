// 当前状态快照：写入时点（聊完自动记 / 睡前整理）+ 只读接口 + 不重复造平行结构。
//
// 需求：设置面板展示「她现在什么样子（心情 / 在干嘛）、一会想做什么」，
// 快照只在自动记 / Dream 完成时刷新一次，接口直接读快照，不在请求路径上现算。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-status-');
process.env.DSH_HOME = home;
const { openDatabase, getKv, setKv } = await import('../lib/db.js');
const { LifeEngine } = await import('../lib/life.js');
const { ChatDigester, ChatJournal } = await import('../lib/soul-memory.js');
const { registerRoutes } = await import('../lib/routes.js');

const NOW = Date.parse('2030-01-01T02:00:00Z'); // 东八区 10:00
const DATE = '2030-01-01';
const PLAN = {
	date: DATE,
	dailyMoodTone: '元气',
	schedule: [
		{ range: '08:30 - 12:00', activity: '写代码', availability: 'busy' },
		{ range: '14:00 - 17:00', activity: '出去散步', availability: 'idle' }
	]
};

let parts = { dateStr: DATE, hour: 10, minute: 0 };
const clock = { now: () => NOW, getRoleDateParts: () => ({ ...parts }) };

const db = openDatabase();
db.prepare('INSERT INTO day (date, character_id, plan_json, proactive_count, generated_at) VALUES (?, ?, ?, 0, ?)')
	.run(DATE, 'feiyu', JSON.stringify(PLAN), NOW);
setKv(db, 'mood.user:master', { label: '开心', reason: '被夸了', intensity: 2, at: NOW });

let scheduleEnabled = true;
let masterQqUin = '123456789';
let explicitMasterChannel = '';
const life = new LifeEngine({
	db, clock,
	getConfig: () => ({ masterQqUin, proactive: { scheduleEnabled, targets: { masterPrivateChannelId: explicitMasterChannel } } }),
	callLlm: async () => '{}', deliver: async () => true, log: () => {}
});

// ① captureStatus：心情 / 在干嘛 / 接下来 / 基调都来自此刻的日程与情绪
{
	const snap = life.captureStatus('digest');
	assert.equal(snap.source, 'digest');
	assert.equal(snap.tone, '元气');
	assert.equal(snap.mood.label, '开心');
	assert.equal(snap.mood.reason, '被夸了');
	assert.equal(snap.current.activity, '写代码');
	assert.equal(snap.next.activity, '出去散步');
	assert.equal(snap.virtualTime, '10:00');
	assert.equal(typeof snap.updatedAt, 'number');
	assert.deepEqual(getKv(db, 'status.snapshot', null), snap, '快照要写进 kv，接口才能直接读');
}

// ② 不在任何时段时，「接下来」是今天还没开始的第一段（不是已过去的第一条）
{
	parts = { dateStr: DATE, hour: 7, minute: 30 };
	const early = life.captureStatus('digest');
	assert.equal(early.current, null, '07:30 不在第一段日程里');
	assert.equal(early.next.activity, '写代码', '接下来应该是 08:30 开始的那段');
	parts = { dateStr: DATE, hour: 10, minute: 0 };
	life.captureStatus('digest'); // 恢复成 10:00 的快照给下面接口用
}

// ②' 日程开关关掉：current 和 next 都必须为空（不能出现「未排期 + 接下来」自相矛盾）
{
	scheduleEnabled = false;
	const off = life.captureStatus('digest');
	assert.equal(off.current, null, '开关关掉时没有当前时段');
	assert.equal(off.next, null, '开关关掉时也不能从 plan 里取下一段');
	scheduleEnabled = true;
	life.captureStatus('digest');
}

// ③ 只读接口：/life/state 直接回快照，不在路由里重算
{
	let handler = null;
	registerRoutes({}, {
		db, clock, worker: null, life, persona: { name: 'feiyu' },
		getConfig: () => ({ proactive: {} }), saveConfig: () => {}, log: () => {},
		gate: { ready: (h) => { handler = h; } }
	});
	assert.ok(handler, 'gate 应捕获到真实 handler');
	const req = Readable.from([]);
	req.method = 'GET';
	req.url = '/api/plugins/fish-soul/life/state';
	req.headers = {};
	let payload = null;
	const res = { writeHead() {}, end(s) { try { payload = JSON.parse(String(s)); } catch { payload = null; } } };
	await handler(req, res);
	assert.equal(payload.ok, true);
	assert.equal(payload.statusSnapshot.source, 'digest');
	assert.equal(payload.statusSnapshot.mood.label, '开心');
	assert.equal(payload.statusSnapshot.next.activity, '出去散步');
	assert.equal(payload.masterChannelId, 'private:123456789', '接口要给面板后端已经解析的主人 QQ 兜底目标');
	explicitMasterChannel = 'private:20002';
	const overridden = life.stateSnapshot();
	assert.equal(overridden.masterChannelId, 'private:20002', '显式主人私聊必须继续优先于主人 QQ');
	explicitMasterChannel = '';
	masterQqUin = '';
	assert.equal(life.stateSnapshot().masterChannelId, '', '没有主人 QQ 与显式目标时必须仍为空');
	masterQqUin = '123456789';
}

// ④ 接线：聊完自动记成功 → 快照刷新；模型失败 → 不动
{
	const journal = new ChatJournal({ keepRecent: 10, maxPending: 80 });
	journal.add('private:4100', { who: '主人', ownerId: 'user:master', self: false, text: '我明天要去杭州面试，有点紧张', at: NOW });
	let digested = 0;
	const digester = new ChatDigester({
		db, clock, journal, worker: null, related: async () => [],
		callLlm: async () => JSON.stringify({ memories: [], outdated: [], self: [], summary: '', people: [] }),
		getConfig: () => ({ enabled: true, idleMinutes: 10, maxLines: 40 }),
		log: () => {}, note: () => {}, now: () => NOW,
		// 与 index.js 的接线一致：整理成功 → 刷新快照
		onDigested: () => { digested++; life.captureStatus('digest'); }
	});
	setKv(db, 'status.snapshot', { source: 'sentinel', updatedAt: 1 });
	const r = await digester.digest('private:4100');
	assert.equal(digested, 1, '整理成功后必须调一次快照刷新');
	assert.ok(r !== null, '这批应整理成功');
	const after = getKv(db, 'status.snapshot', null);
	assert.equal(after.source, 'digest');
	assert.notEqual(after.updatedAt, 1, '快照必须真的被重写');
	assert.equal(after.current.activity, '写代码');

	// 模型失败：整理返回 null，快照保持原样
	journal.add('private:4101', { who: '主人', ownerId: 'user:master', self: false, text: '再说一句正经的', at: NOW });
	let failCalls = 0;
	const failing = new ChatDigester({
		db, clock, journal, worker: null, related: async () => [],
		callLlm: async () => null,
		getConfig: () => ({ enabled: true, idleMinutes: 10, maxLines: 40 }),
		log: () => {}, note: () => {}, now: () => NOW,
		onDigested: () => { failCalls++; }
	});
	setKv(db, 'status.snapshot', { source: 'sentinel', updatedAt: 1 });
	const failed = await failing.digest('private:4101');
	assert.equal(failed, null);
	assert.equal(failCalls, 0, '整理失败不应刷新快照');
	assert.equal(getKv(db, 'status.snapshot', null).source, 'sentinel');
}

// ⑤ 接线：Dream 完成 → 快照刷新（source=dream）
{
	db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, importance, created_at, updated_at, status, evidence)
		VALUES ('feiyu', 'user:master', 'qq-private', 'private:4100', 'fact', '主人明天要去杭州面试', 2, ?, ?, 'active', '主人说的')`)
		.run(NOW, NOW);
	setKv(db, 'status.snapshot', { source: 'sentinel', updatedAt: 1 });
	await life.runDream('user:master');
	const dreamSnap = getKv(db, 'status.snapshot', null);
	assert.equal(dreamSnap.source, 'dream', 'Dream 完成后要刷新快照');
	assert.equal(dreamSnap.current.activity, '写代码');
}

// ⑤' Dream 失败：模型返回 null 时快照保持原样
{
	setKv(db, 'status.snapshot', { source: 'sentinel-dream', updatedAt: 1 });
	const orig = life.callLlm;
	life.callLlm = async () => null;
	await life.runDream('user:master');
	life.callLlm = orig;
	assert.equal(getKv(db, 'status.snapshot', null).source, 'sentinel-dream', 'Dream 失败不应刷新快照');
}

// ⑥ index.js 的接线存在（防止「模块写好了但没接上」）
{
	const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
	assert.match(src, /onDigested:\s*\(\)\s*=>\s*life\.captureStatus\('digest'\)/, 'index.js 要把整理成功接到快照刷新');
}

db.close();
console.log('✓ 当前状态快照：自动记 / Dream 写入、只读接口回显、失败不误刷新');
