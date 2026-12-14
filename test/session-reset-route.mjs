/**
 * POST /sessions/reset + 会话归档 / 恢复路由契约：
 *   ① 跨站 POST 必须被 sameOrigin 拦截（403）
 *   ② 非法 channelId 拒绝（ok: false）
 *   ③ 合法 channelId 退役旧会话并在同一工作区下新建活会话
 *   ④ 归档按 session_id 操作：列表消失、记忆/文本保留、来消息不重建不回话、恢复后可回话
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import vm from 'node:vm';
import { tmpHome } from './_tmp.mjs';

const ok = (msg) => console.log('✓', msg);
const home = tmpHome('dsh-session-reset-route-');
process.env.DSH_HOME = home;

const { openDatabase, findChatSession, findChatSessionBySessionId, insertChatSession, setChatSessionStatus, archivedChatSessionForChannel } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { registerRoutes } = await import('../lib/routes.js');

const db = openDatabase();
const created = [];
const agents = {
	async create(opts) {
		created.push(opts);
		return { agent: { id: opts.sessionId, session: { id: opts.sessionId }, options: { model: 'm0' }, followup: async () => {} }, dispose: async () => {} };
	},
	async resume(opts) {
		return { agent: { id: opts.resumeSessionId, session: { id: opts.resumeSessionId }, options: { model: 'm0' }, followup: async () => {} }, dispose: async () => {} };
	},
	get: () => undefined
};

const gw = new ChatGateway({
	ctx: { get: (name) => (name === 'agents' ? agents : undefined), tools: { restrict: () => () => {} } },
	db,
	clock: { now: () => Date.now() },
	getConfig: () => ({ qq: { enabled: true }, masterQqUin: '10001' }),
	log: () => {},
	channel: { connected: true, selfId: '1000', send: async () => '1', isFriend: () => true },
	bili: null,
	douyin: null,
	soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [], journalOut: () => {} },
	note: () => {}
});

const deps = {
	db,
	clock: { getRoleDateParts: () => ({ dateStr: '2030-01-01' }) },
	embedder: {},
	worker: {},
	life: { browseState: () => ({ count: 0 }), stateSnapshot: () => ({ today: {} }) },
	getConfig: () => ({ qq: { enabled: true }, bili: {}, douyin: {}, masterQqUin: '10001' }),
	saveConfig: () => {},
	log: () => {},
	gateway: gw,
	channel: { status: () => ({ connected: true }), restart() {} },
	bili: { status: () => ({ loggedIn: false }), restart() {} },
	biliClient: null,
	browser: null,
	biliSocial: null,
	douyin: { status: () => ({ running: false }) },
	douyinHost: { browsers: [], status: () => ({ state: 'stopped' }) },
	douyinBrowser: null,
	douyinSocial: null
};

let handler = null;
registerRoutes({
	effect: (fn) => { fn(); },
	webServer: { register: (o) => { handler = o.handler; } }
}, deps);

async function call(path, method = 'POST', body = {}, headers = {}) {
	let status = 0;
	let out = '';
	const req = new Readable({
		read() { this.push(JSON.stringify(body)); this.push(null); }
	});
	req.url = `/api/plugins/fish-soul${path}`;
	req.method = method;
	req.headers = headers;
	const res = {
		writeHead: (code) => { status = code; },
		end: (text) => { out = text; }
	};
	await handler(req, res);
	return { status, json: JSON.parse(out) };
}

// 1. 跨站 POST 必须被 sameOrigin 挡下
const blocked = await call('/sessions/reset', 'POST', { channelId: 'private:30001' }, { 'sec-fetch-site': 'cross-site' });
assert.equal(blocked.status, 403, '跨站请求必须回 403');
assert.equal(blocked.json.ok, false);
ok('跨站 POST 返回 403');

// 2. 非法 channelId 拒绝
const badId = await call('/sessions/reset', 'POST', { channelId: 'invalid-channel' }, { 'sec-fetch-site': 'same-origin' });
assert.equal(badId.status, 200);
assert.equal(badId.json.ok, false, '非法 channelId 要返回 ok:false');
ok('非法 channelId 拒绝');

// 3. 合法 channelId 退役旧会话并沿用原工作区新建会话
const customWs = join(home, 'ws-reset-custom');
await gw.createSession({ channelId: 'private:30001', chatType: 'private', targetId: '30001', title: '测试人' }, customWs);
const beforeRow = findChatSession(db, 'qq', 'private:30001');
assert.ok(beforeRow, '重置前应存在活会话');

const okRes = await call('/sessions/reset', 'POST', { channelId: 'private:30001' }, { 'sec-fetch-site': 'same-origin' });
assert.equal(okRes.status, 200);
assert.equal(okRes.json.ok, true, `重置失败：${JSON.stringify(okRes.json)}`);
assert.equal(okRes.json.prevSessionId, beforeRow.session_id);
assert.notEqual(okRes.json.sessionId, beforeRow.session_id, '应该生成新的 sessionId');

const oldDbRow = db.prepare('SELECT status FROM chat_session WHERE session_id = ?').get(beforeRow.session_id);
assert.equal(oldDbRow?.status, 'retired', '旧会话应标成 retired');
const newDbRow = findChatSession(db, 'qq', 'private:30001');
assert.equal(newDbRow?.session_id, okRes.json.sessionId, '新会话应成为 active');
assert.equal(newDbRow?.workspace_path, customWs, '重置后的新会话应沿用原工作区');
// 2026-11-23 用户反馈：换新会话后题头变了。resetSession 必须沿用旧标题，不让 chatTitle 重算。
assert.equal(newDbRow?.title, beforeRow.title, '换新会话应沿用旧标题');
ok('合法 channelId 退役旧会话并新建同工作区会话');

// ── 会话归档：按 session_id 操作，状态 / 列表 / 重建 / 回话 / 恢复 ──
const listChatSessions = (await import('../lib/db.js')).listChatSessions;
const archivedSessionId = okRes.json.sessionId;
const chatArchive = await import('../lib/chat-archive.js');
const archive = new chatArchive.ChatArchive({ getConfig: () => ({ chatArchive: { enabled: true, channels: [], days: 30 } }), log: () => {} });
archive.add('private:30001', { who: '30001', text: '归档前留一句' });
db.prepare("INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, source_session, created_at, updated_at, status) VALUES ('feiyu', 'user:30001', 'qq', 'private:30001', 'fact', '归档前的一段记忆', '', 2, 0, ?, ?, ?, 'active')")
	.run(archivedSessionId, Date.now(), Date.now());
const memoryBefore = db.prepare('SELECT COUNT(*) AS n FROM memory WHERE source_session = ? AND status = ?').get(archivedSessionId, 'active').n;

// 1. 跨站归档 / 恢复都挡下，非法 sessionId 拒绝
for (const action of ['archive', 'restore']) {
	const cross = await call(`/sessions/${action}`, 'POST', { sessionId: archivedSessionId }, { 'sec-fetch-site': 'cross-site' });
	assert.equal(cross.status, 403, `跨站 ${action} 必须回 403`);
}
const badSession = await call('/sessions/archive', 'POST', { sessionId: 'no-such-session' }, { 'sec-fetch-site': 'same-origin' });
assert.equal(badSession.json.ok, false, '不存在的 sessionId 要拒绝');
ok('归档 / 恢复的跨站与非法 id 拦截');

// 2. 按 session_id 归档：列表不再出现、行仍在库里、记忆与文本没删
assert.equal(archivedChatSessionForChannel(db, 'qq', 'private:30001'), null, '归档前不该查到 archived 行');
// 归档前已排进 outbox 的回复：归档后不能再补发。标成取消态、行保留，不 DELETE 用户数据。
const segJson = JSON.stringify([{ type: 'text', data: { text: '归档后别发' } }]);
db.prepare("INSERT INTO outbox (channel_id, title, segs, text, next_at, created_at, status) VALUES ('private:30001', '', ?, '归档后别发', 0, ?, 'queued')").run(segJson, Date.now() - 1000);
db.prepare("INSERT INTO outbox (channel_id, title, segs, text, next_at, created_at, status) VALUES ('private:30001', '', ?, '归档时正在发送', 0, ?, 'sending')").run(segJson, Date.now() - 1000);
db.prepare("INSERT INTO outbox (channel_id, title, segs, text, next_at, created_at, status) VALUES ('private:39999', '', ?, '别的通道照发', 0, ?, 'queued')").run(segJson, Date.now() - 1000);
const sent = [];
gw.channel.send = async (...args) => { sent.push(args); return '1'; };
const archived = await call('/sessions/archive', 'POST', { sessionId: archivedSessionId, title: '改过的显示名', channelId: 'group:another' }, { 'sec-fetch-site': 'same-origin' });
assert.equal(archived.json.ok, true, `归档失败：${JSON.stringify(archived.json)}`);
assert.equal(archived.json.sessionId, archivedSessionId);
assert.equal(archivedChatSessionForChannel(db, 'qq', 'private:30001')?.session_id, archivedSessionId, '归档后要能按 channel 查到 archived 行');
assert.equal(findChatSession(db, 'qq', 'private:30001'), null, '归档后不能再查到 active 行');
assert(!listChatSessions(db, 'qq').some((r) => r.session_id === archivedSessionId), '归档后列表不能再出现这一行');
assert.equal(db.prepare('SELECT status FROM chat_session WHERE session_id = ?').get(archivedSessionId).status, 'archived');
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory WHERE source_session = ? AND status = ?').get(archivedSessionId, 'active').n, memoryBefore, '归档不能删记忆');
assert.equal(archive.search('归档前留一句', { channel: 'private:30001' }).rows.length, 1, '归档不能删聊天文本');
assert.equal(db.prepare('SELECT status FROM chat_session WHERE session_id = ?').get('no-such-session'), undefined, '乱填的 sessionId 不能影响别的行');
assert.equal(gw.isOurSession(archivedSessionId), false, '归档后残留的 session 事件不能再被认成我们的会话');
assert.equal(gw.chatForSession(archivedSessionId), null, '归档后 stale 事件拿不到聊天信息，也就不会回话');
const retiredArchive = await call('/sessions/archive', 'POST', { sessionId: beforeRow.session_id }, { 'sec-fetch-site': 'same-origin' });
assert.equal(retiredArchive.json.ok, false, '只能归档 active 会话，不能把已退役的旧行改成 archived');
// outbox：该通道的排队行标成取消态（行还在），别的通道不受影响，flush 也不会再补发
const canceled = db.prepare("SELECT status, last_error FROM outbox WHERE channel_id = 'private:30001'").get();
assert.equal(canceled?.status, 'canceled', '归档后该通道排队中的回复要标成取消态');
assert.match(canceled?.last_error ?? '', /归档/, '取消原因要写明归档');
assert.equal(db.prepare("SELECT status FROM outbox WHERE channel_id = 'private:30001' AND text = '归档时正在发送'").get()?.status, 'canceled', '归档时正在发送中的行也要标成取消态，失败重排不能把它复活');
assert.equal(db.prepare("SELECT status FROM outbox WHERE channel_id = 'private:39999'").get()?.status, 'queued', '别的通道的队列不能被误伤');
await gw.outbox.flush({ force: true });
assert.equal(sent.filter((a) => a[0] === 'private:30001').length, 0, '归档后 flush 不许补发该通道');
assert.equal(sent.filter((a) => a[0] === 'private:39999').length, 1, '没归档的通道照常补发');
ok('归档按 session_id：列表消失，记忆与聊天文本保留，排队回复取消不再补发');

// 3. 归档后通道再来消息：不重建会话、不回话（打真 dispatch，回复口一次都不许调）
created.length = 0;
sent.length = 0;
const mm = { channel: 'qq', channelId: 'private:30001', chatType: 'private', targetId: '30001', nickname: '改过的显示名', userId: '30001', messageId: 'archive-probe-1', text: '归档后还会回吗', images: [] };
mm.source = mm;
await assert.rejects(() => gw.dispatch('private:30001', [{ m: mm }]), /已归档/, '归档后的入站必须明确报「已归档」，不能静默吞掉');
assert.equal(findChatSession(db, 'qq', 'private:30001'), null, '归档后 ensureSession 不许把会话加回列表');
assert.equal(created.length, 0, '归档后不许再建新会话');
assert.equal(sent.length, 0, '归档后不许回话');
ok('归档后来消息：不重建、不回话');

// 4. 恢复：按 session_id 回到列表，能恢复会话并正常回话
const restored = await call('/sessions/restore', 'POST', { sessionId: archivedSessionId }, { 'sec-fetch-site': 'same-origin' });
assert.equal(restored.json.ok, true, `恢复失败：${JSON.stringify(restored.json)}`);
assert.equal(db.prepare('SELECT status FROM chat_session WHERE session_id = ?').get(archivedSessionId).status, 'active');
setChatSessionStatus(db, archivedSessionId, 'active');
assert.equal(db.prepare('SELECT status FROM chat_session WHERE session_id = ?').get(archivedSessionId).status, 'active', '重复恢复保持 active');
assert(listChatSessions(db, 'qq').some((r) => r.session_id === archivedSessionId), '恢复后要重新出现在列表');
assert.equal(gw.isOurSession(archivedSessionId), true, '恢复后同一 session 的入站事件要重新被认成我们的会话');
assert.equal(gw.chatForSession(archivedSessionId)?.channel_id, 'private:30001', '恢复后 stale 事件要能解析回聊天');
const agent = await gw.ensureSession({ channelId: 'private:30001', chatType: 'private', targetId: '30001', title: '' });
assert.equal(agent.id, archivedSessionId, '恢复后要复用原会话，不是新建');
assert.equal(created.length, 0, '恢复后不能再多建一条');
ok('恢复后列表可见、能复用原会话回话');

// 5. 归档后又从旧面板「换新会话」：显式新建的 active 不能被遗留的 archived 行挡住
{
	const again = await call('/sessions/archive', 'POST', { sessionId: archivedSessionId }, { 'sec-fetch-site': 'same-origin' });
	assert.equal(again.json.ok, true, '再次归档失败');
	created.length = 0;
	const resetAfterArchive = await call('/sessions/reset', 'POST', { channelId: 'private:30001' }, { 'sec-fetch-site': 'same-origin' });
	assert.equal(resetAfterArchive.json.ok, true, `归档后换新会话失败：${JSON.stringify(resetAfterArchive.json)}`);
	assert.equal(created.length, 1, '换新会话应显式建一条');
	assert.equal(findChatSession(db, 'qq', 'private:30001')?.session_id, resetAfterArchive.json.sessionId, '新会话应是 active');
	assert.equal(archivedChatSessionForChannel(db, 'qq', 'private:30001')?.session_id, archivedSessionId, '归档行应仍留在库里');
	const conflict = await call('/sessions/restore', 'POST', { sessionId: archivedSessionId }, { 'sec-fetch-site': 'same-origin' });
	assert.equal(conflict.json.ok, false, '同一聊天已有 active 新会话时恢复要被拒');
	assert.match(conflict.json.error, /已有新会话/, '恢复被拒要说明原因，不能只说「没有这条会话」');
	assert.equal(findChatSessionBySessionId(db, archivedSessionId)?.status, 'archived', '被拒的恢复不能改归档行状态');
	const resumedAfterReset = await gw.ensureSession({ channelId: 'private:30001', chatType: 'private', targetId: '30001', title: '' });
	assert.equal(resumedAfterReset.id, resetAfterArchive.json.sessionId, '已有 active 会话时，遗留 archived 行不能挡住回复');
	assert.equal(created.length, 1, 'ensureSession 应复用 reset 建的会话');
}
ok('归档后显式换新会话：active 优先，不被遗留 archived 行挡住');

// #78：B站 私聊并进 QQ 主会话后，归档主会话也要从 B站 那边拦住，不能另开一个。
{
	const created78 = [];
	const agents78 = {
		async create(opts) {
			created78.push(opts);
			return { agent: { id: opts.sessionId, session: { id: opts.sessionId }, options: { model: 'm0' }, followup: async () => {} }, dispose: async () => {} };
		},
		async resume(opts) {
			return { agent: { id: opts.resumeSessionId, session: { id: opts.resumeSessionId }, options: { model: 'm0' }, followup: async () => {} }, dispose: async () => {} };
		},
		get: () => undefined
	};
	const gw78 = new ChatGateway({
		ctx: { get: (name) => (name === 'agents' ? agents78 : undefined), tools: { restrict: () => () => {} } },
		db,
		clock: { now: () => Date.now() },
		getConfig: () => ({ qq: { enabled: true }, masterQqUin: '50001', bili: { enabled: true, masterUid: '', links: ['777=50001'] } }),
		log: () => {},
		channel: { connected: true, selfId: '1000', send: async () => '1', isFriend: () => true },
		soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [], journalOut: () => {} },
		note: () => {}
	});
	const qqMain = await gw78.ensureSession({ channelId: 'private:50001', chatType: 'private', targetId: '50001', title: '' });
	// #78 遗留：B站 行因 QQ 主会话已存在而没被 retired，两条 active 并存。
	const legacyBili = insertChatSession(db, { channel: 'bili', channelId: 'bili:777', sessionId: 'fish-soul-legacy-bili', workspacePath: '/ws', title: 'B站旧行', nowMs: Date.now() });
	assert.equal(findChatSession(db, 'bili', 'bili:777')?.session_id, legacyBili.session_id, '前置：B站 遗留 active 行存在');
	assert.equal(findChatSession(db, 'qq', 'private:50001')?.session_id, qqMain.id, '前置：QQ 主会话 active');

	// 面板上归档的是 B站 那行：该通道必须真的不再回话，而不是继续走 active 的 QQ 主会话。
	const archivedLegacy = await gw78.archiveSession(legacyBili.session_id);
	assert.equal(archivedLegacy?.sessionId, legacyBili.session_id, '归档 B站 遗留行');
	assert.equal(findChatSession(db, 'qq', 'private:50001')?.session_id, qqMain.id, '归档 B站 遗留行不能动 QQ 主会话');
	created78.length = 0;
	const sent78 = [];
	gw78.channel.send = async (...args) => { sent78.push(args); return '1'; };
	const mmLegacy = { channel: 'bili', channelId: 'bili:777', chatType: 'private', targetId: '777', nickname: '某人', userId: '777', messageId: 'bili-legacy-archive-1', text: '归档 B站 行后还会回吗', images: [] };
	mmLegacy.source = mmLegacy;
	await assert.rejects(() => gw78.dispatch('bili:777', [{ m: mmLegacy }]), /已归档/, '归档 B站 遗留行后，B站 通道必须真的不回话');
	assert.equal(created78.length, 0, '归档 B站 遗留行后不许另开会话');
	assert.equal(sent78.length, 0, '归档 B站 遗留行后 B站 通道不许回话');

	// 恢复 B站 遗留行后回到可用（仍复用 QQ 主会话），证明没有把数据改死。
	const restoredLegacy = await gw78.restoreSession(legacyBili.session_id);
	assert.equal(restoredLegacy?.sessionId, legacyBili.session_id, 'B站 遗留行可以恢复');
	const afterRestore = await gw78.ensureSession({ channelId: 'bili:777', chatType: 'private', targetId: '777', title: '' });
	assert.equal(afterRestore.id, qqMain.id, '恢复后 B站 仍复用 QQ 主会话');

	// 归档 QQ 主会话：从 B站 那边也要拦住。
	await gw78.archiveSession(qqMain.id);
	created78.length = 0;
	const mm = { channel: 'bili', channelId: 'bili:777', chatType: 'private', targetId: '777', nickname: '某人', userId: '777', messageId: 'bili-archive-1', text: 'B站这边还会回吗', images: [] };
	mm.source = mm;
	await assert.rejects(() => gw78.dispatch('bili:777', [{ m: mm }]), /已归档/, '归档 QQ 主会话后，并入的 B站 私聊也不能重建');
	assert.equal(created78.length, 0, '#78 合并通道不许绕过归档另开会话');
	assert.equal(findChatSession(db, 'qq', 'private:50001'), null, '归档后主会话仍不在列表');
}
ok('#78：归档 B站 遗留行或 QQ 主会话后，B站 私聊都不再回话');

// routes 真的把共享关系下发到面板（不是只在面板 fixture 里假设）。
{
	const nowMs = Date.now();
	db.prepare("INSERT INTO person (canonical_id, qq_uin, bili_uid, display_name, first_seen_at, last_seen_at) VALUES ('p_route_share', '19991', '77791', '路由测试', ?, ?)").run(nowMs, nowMs);
	insertChatSession(db, { channel: 'qq', channelId: 'private:19991', sessionId: 'fish-soul-route-qq', workspacePath: '/ws', title: 'QQ 主会话', nowMs });
	insertChatSession(db, { channel: 'bili', channelId: 'bili:77791', sessionId: 'fish-soul-route-bili', workspacePath: '/ws', title: 'B站 遗留行', nowMs });
	const state = await call('/channels/state', 'GET', {}, { 'sec-fetch-site': 'same-origin' });
	assert.equal(state.json.ok, true, `读取会话状态失败：${JSON.stringify(state.json)}`);
	const qqRow = state.json.sessions.chats.find((c) => c.sessionId === 'fish-soul-route-qq');
	assert.deepEqual(qqRow?.sharedChannels, ['bili:77791'], 'routes 要把共享通道下发给面板');
	const biliRow = state.json.sessions.chats.find((c) => c.sessionId === 'fish-soul-route-bili');
	assert.deepEqual(biliRow?.sharedChannels, [], '被并进主会话的来源行不该反向声称共享');
}
ok('routes 下发共享通道，面板确认框才能说明 B站 / 抖音 一起停');

// 归档与取消队列在同一事务：取消失败时必须整体回滚，不能留下「已归档但队列还在」的半状态。
{
	const txnAgent = await gw.createSession({ channelId: 'private:30002', chatType: 'private', targetId: '30002', title: '事务测试' }, join(home, 'ws-txn'));
	const txnSessionId = findChatSession(db, 'qq', 'private:30002')?.session_id;
	assert.equal(txnSessionId, txnAgent.id, '前置：事务测试会话已建好');
	const realCancel = gw.outbox.cancelQueued;
	gw.outbox.cancelQueued = () => { throw new Error('取消队列失败'); };
	try {
		await assert.rejects(() => gw.archiveSession(txnSessionId), /取消队列失败/, '取消队列失败必须让归档失败');
	} finally {
		gw.outbox.cancelQueued = realCancel;
	}
	assert.equal(findChatSessionBySessionId(db, txnSessionId)?.status, 'active', '事务回滚后会话必须仍是 active');
	assert.equal(archivedChatSessionForChannel(db, 'qq', 'private:30002'), null, '回滚后不能留下 archived 行');
	assert.equal((await gw.archiveSession(txnSessionId))?.sessionId, txnSessionId, '恢复取消能力后归档应成功');
	assert.equal(findChatSessionBySessionId(db, txnSessionId)?.status, 'archived');
}
ok('归档与取消队列在同一事务：取消失败整体回滚');

// 归档事务提交之后，在途 sendReply 才以可重试错误失败：不许再新入队 queued 行，
// 下一轮 flush 也不许把它补发出去。用可控 Promise 把时序钉死，不靠真实并发。
{
	const raceSession = await gw.ensureSession({ channelId: 'private:30003', chatType: 'private', targetId: '30003', title: '' });
	const raceSessionId = raceSession.id;
	let release; const gate = new Promise((resolve) => { release = resolve; });
	let entered; const started = new Promise((resolve) => { entered = resolve; });
	const tried = [];
	const realSend = gw.channel.send;
	const realSleep = gw.sleep;
	gw.sleep = async () => {}; // 去掉发送前的随机停顿，让时序只停在 send 上
	gw.channel.send = async (cid) => { tried.push(cid); entered(); await gate; throw new Error('QQ 未连接'); };
	try {
		const pending = gw.sendReply(raceSessionId, { text: '归档后别再发', op: 'archive-race' });
		await started;
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE channel_id = 'private:30003'").get().n, 0, '前置：回复还在通道里，队列应为空');
		const archivedRace = await gw.archiveSession(raceSessionId);
		assert.equal(archivedRace?.sessionId, raceSessionId, '前置：会话已归档');
		release();
		await pending;
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE channel_id = 'private:30003' AND status IN ('queued', 'sending')").get().n, 0, '归档提交后才失败的在途回复不能再入队');
		tried.length = 0;
		await gw.outbox.flush({ force: true });
		assert.equal(tried.filter((cid) => cid === 'private:30003').length, 0, '下一轮 flush 不许把归档后的回复补发出去');
	} finally {
		gw.channel.send = realSend;
		gw.sleep = realSleep;
	}
}
ok('归档后才失败的在途回复不再入队，flush 也不补发');

// ── #415 ③：restoreSession 必须走会话独占锁 ─────────────────────────────
// 恢复与「换新会话」抢同一条会话行。没有锁时，恢复的「查重 → 改状态」会插进
// 换新会话的临界区中间：面板上显示「恢复成功」，那条会话却马上被退役掉（恢复等于没生效）。
// 量的是「交错次数」与「结果是否虚报」，不是「有没有调过锁函数」。
{
	const LOCK_CHANNEL = 'private:41001';
	const LOCK_ARCHIVED = 'fish-soul-415c-archived';
	let createEntered;
	const createStarted = new Promise((resolve) => { createEntered = resolve; });
	let statusInsideCreate = '';
	const agentsLock = {
		async create(opts) {
			createEntered();
			// 换新会话的临界区还没结束（agents.create 还没返回）——
			// 这时候恢复不许把归档行改回 active，否则两条路径就在交错。
			await new Promise((r) => setTimeout(r, 60));
			statusInsideCreate = findChatSessionBySessionId(db, LOCK_ARCHIVED)?.status ?? '';
			return { agent: { id: opts.sessionId, session: { id: opts.sessionId }, options: { model: 'm0' }, followup: async () => {} }, dispose: async () => {} };
		},
		async resume(opts) {
			return { agent: { id: opts.resumeSessionId, session: { id: opts.resumeSessionId }, options: { model: 'm0' }, followup: async () => {} }, dispose: async () => {} };
		},
		get: () => undefined
	};
	const gwLock = new ChatGateway({
		ctx: { get: (name) => (name === 'agents' ? agentsLock : undefined), tools: { restrict: () => () => {} } },
		db,
		clock: { now: () => Date.now() },
		getConfig: () => ({ qq: { enabled: true }, masterQqUin: '10001' }),
		log: () => {},
		channel: { connected: true, selfId: '1000', send: async () => '1', isFriend: () => true },
		bili: null,
		douyin: null,
		soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [], journalOut: () => {} },
		note: () => {}
	});
	insertChatSession(db, { channel: 'qq', channelId: LOCK_CHANNEL, sessionId: LOCK_ARCHIVED, workspacePath: join(home, 'ws-415c'), title: '恢复锁测试', nowMs: Date.now() });
	setChatSessionStatus(db, LOCK_ARCHIVED, 'archived');

	const resetP = gwLock.resetSession(LOCK_CHANNEL, '并发测试');
	await createStarted;
	const restoreR = await gwLock.restoreSession(LOCK_ARCHIVED);
	await resetP;

	assert.equal(statusInsideCreate, 'archived', `恢复不许插进换新会话的临界区（实测临界区里归档行是 ${statusInsideCreate}）`);
	assert.ok(restoreR?.error, `已有新会话时恢复必须报「已有新会话」，不许报成功（实际：${JSON.stringify(restoreR)}）`);
	const activeRows = db.prepare("SELECT session_id FROM chat_session WHERE channel = 'qq' AND channel_id = ? AND status = 'active'").all(LOCK_CHANNEL);
	assert.equal(activeRows.length, 1, `同一聊天只能有一条 active（实测 ${activeRows.length} 条）`);
	assert.notEqual(activeRows[0].session_id, LOCK_ARCHIVED, '恢复被拒时那条归档行不许变成 active');
	assert.equal(findChatSessionBySessionId(db, LOCK_ARCHIVED)?.status, 'archived', '恢复被拒不能改动归档行');
	ok('#415③：恢复与换新会话并发时不交错，且不虚报成功');

	// 直接量：恢复的写入不许插进另一个同会话独占临界区中间（交错次数 = 0）。
	{
		const LOCK_CHANNEL2 = 'private:41002';
		const LOCK_ARCHIVED2 = 'fish-soul-415c-archived-2';
		insertChatSession(db, { channel: 'qq', channelId: LOCK_CHANNEL2, sessionId: LOCK_ARCHIVED2, workspacePath: join(home, 'ws-415c-2'), title: '恢复锁测试2', nowMs: Date.now() });
		setChatSessionStatus(db, LOCK_ARCHIVED2, 'archived');
		const ownerKey = gwLock.sessionOwnerChat({ channelId: LOCK_CHANNEL2, chatType: 'private', targetId: '41002', title: '' }).channelId;
		let statusInsideOther = '';
		let otherEntered;
		const otherStarted = new Promise((resolve) => { otherEntered = resolve; });
		const other = gwLock.runExclusiveForSession(ownerKey, async () => {
			otherEntered();
			await new Promise((r) => setTimeout(r, 40));
			statusInsideOther = findChatSessionBySessionId(db, LOCK_ARCHIVED2)?.status ?? '';
		});
		await otherStarted;
		const restoreR2 = await gwLock.restoreSession(LOCK_ARCHIVED2);
		await other;
		assert.equal(statusInsideOther, 'archived', `恢复不许插进同会话的独占临界区（实测临界区里归档行是 ${statusInsideOther}）`);
		assert.equal(restoreR2?.sessionId, LOCK_ARCHIVED2, '恢复要真的生效（不能被锁吞掉）');
		assert.equal(findChatSessionBySessionId(db, LOCK_ARCHIVED2)?.status, 'active', '恢复后归档行应变 active');
	}
	ok('#415③：恢复排在同会话独占操作之后执行');
}

// ── 面板：真渲染 ChannelPane，点「归档 / 恢复」，断言请求只带 session_id ──
{
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
		.replace('exports.apply = apply;', 'exports.__sessionTest = { ChannelPane, ui }; exports.apply = apply;');
	let factory;
	const calls = [];
	const sandbox = {
		window: {
			__ModuleLoader__: { load: ({ factory: f }) => { factory = f; } },
			localStorage: { getItem: () => null, setItem: () => {} },
			addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {}
		},
		document: { hidden: true, addEventListener: () => {}, removeEventListener: () => {} },
		console, URLSearchParams, Date, JSON, Math, Number, String, Object, Array, Promise,
		setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
		fetch: async (url, opts) => {
			calls.push({ url, method: opts?.method, body: opts?.body });
			return { status: 200, ok: true, json: async () => ({ ok: true }) };
		}
	};
	vm.createContext(sandbox);
	vm.runInContext(source, sandbox);
	assert.equal(typeof factory, 'function', 'client.js 没有通过 __ModuleLoader__.load 注册');

	// 最小 hooks：useState 真能改值触发重渲染；useEffect 按依赖数组判重跑（useForm 靠它初始化）。
	function createReact() {
		let idx = 0; let dirty = false; const slots = []; let effects = [];
		const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
		return {
			createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
			Fragment: 'Fragment',
			Component: class {},
			useState(init) {
				const i = idx++;
				if (slots[i] === undefined) slots[i] = typeof init === 'function' ? init() : init;
				return [slots[i], (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; dirty = true; }];
			},
			useCallback(fn, deps) { const i = idx++; if (!slots[i] || !sameDeps(slots[i].deps, deps)) slots[i] = { fn, deps }; return slots[i].fn; },
			useEffect(fn, deps) {
				const i = idx++;
				if (slots[i] && sameDeps(slots[i].deps, deps)) return;
				slots[i] = { deps };
				effects.push(fn);
			},
			useRef(v) { const i = idx++; if (!slots[i]) slots[i] = { current: v }; return slots[i]; },
			useMemo(fn) { return fn(); },
			begin() { idx = 0; dirty = false; effects = []; },
			takeEffects() { const e = effects; effects = []; return e; },
			get dirty() { return dirty; }
		};
	}

	const react = createReact();

	const panes = factory((name) => { assert.equal(name, 'react'); return react; });
	const { ChannelPane } = panes.__sessionTest ?? {};
	assert.equal(typeof ChannelPane, 'function', '面板导出缺失');
	const data = {
		ok: true, masterQqUin: '10001',
		qq: { enabled: true, connected: true, nickname: '小鱼', friendCount: 1 },
		sessions: {
			workspacePath: '/ws', dedicatedPath: '/ws', isDedicated: true, replyTarget: 'source', workspaces: [],
			chats: [{ channelId: 'private:30001', title: '显示名和通道 id 不一样', sessionId: 'fish-soul-fixture-1', workspacePath: '/ws', paused: false, sharedChannels: ['bili:777'] }],
			archived: [{ channelId: 'private:30002', title: '旧会话', sessionId: 'fish-soul-fixture-2' }]
		}
	};
	const walk = (node, out = []) => {
		if (node === null || node === undefined || typeof node !== 'object') return out;
		if (Array.isArray(node)) { for (const n of node) walk(n, out); return out; }
		out.push(node);
		walk(node.children, out);
		return out;
	};
	const textOf = (node) => walk(node).flatMap((n) => n.children).filter((c) => typeof c === 'string').join('');
	const buttonByText = (tree, text) => walk(tree).find((n) => n.type === 'button' && textOf(n).includes(text));
	const settle = async () => {
		let tree;
		for (let i = 0; i < 20; i++) {
			react.begin();
			tree = ChannelPane({ data, refresh: () => {}, notify: () => {} });
			for (const fn of react.takeEffects()) fn();
			await new Promise((r) => setImmediate(r));
			if (!react.dirty) return tree;
		}
		throw new Error('ChannelPane 渲染一直没稳定');
	};
	const ticks = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
	const confirmDialog = (tree) => walk(tree).find((n) => n.props?.role === 'alertdialog');
	const clickInDialog = async (tree, label) => {
		const dialog = confirmDialog(tree);
		assert(dialog, '确认弹窗没有渲染出来（点击归档/恢复后必须出现可用的确认框）');
		const button = walk(dialog).find((n) => n.type === 'button' && textOf(n).includes(label));
		assert(button, `确认弹窗里找不到「${label}」按钮`);
		await button.props.onClick();
		await ticks();
	};

	let tree = await settle();
	const archiveButton = buttonByText(tree, '归档');
	assert(archiveButton, '会话行里找不到「归档」按钮');
	archiveButton.props.onClick();
	await ticks();
	const text = textOf(confirmDialog(await settle()));
	assert.match(text, /归档这条会话？/);
	assert.match(text, /不会自动新建会话、也不会回话/, '确认文案要写清归档后不再回话');
	assert.match(text, /共用这条会话的 B站 也一起停/, '共享会话要说明 B站 / 抖音 也一起被拦住');
	assert.match(text, /记忆和聊天文本都保留/, '确认文案要写清数据没删');
	assert.match(text, /恢复/, '确认文案要写清可恢复');
	assert.match(text, /正在发送中的那条回复可能仍会发出/, '确认文案要如实说明物理上收不回的那一条');
	await clickInDialog(await settle(), '归档');
	const archiveCall = calls.find((c) => c.url.endsWith('/sessions/archive'));
	assert(archiveCall, '点「归档」要发 /sessions/archive');
	assert.equal(JSON.parse(archiveCall.body).sessionId, 'fish-soul-fixture-1', '归档必须按行 key（sessionId）操作');
	assert.deepEqual(Object.keys(JSON.parse(archiveCall.body)), ['sessionId'], '不能带 title / channelId 拼字符串');
	ok('面板「归档」按 session_id 发请求，确认文案说明不删数据且可恢复');

	calls.length = 0;
	tree = await settle();
	buttonByText(tree, '归档').props.onClick();
	await ticks();
	await clickInDialog(await settle(), '取消');
	assert.equal(calls.filter((c) => c.url.endsWith('/sessions/archive')).length, 0, '取消确认后不许归档');
	ok('取消确认不发归档请求');

	tree = await settle();
	assert.match(textOf(tree), /已归档/, '归档列表要有「已归档」标识');
	const restoreButton = buttonByText(tree, '恢复');
	assert(restoreButton, '归档列表里找不到「恢复」按钮');
	await restoreButton.props.onClick();
	await ticks();
	const restoreCall = calls.find((c) => c.url.endsWith('/sessions/restore'));
	assert(restoreCall, '点「恢复」要发 /sessions/restore');
	assert.equal(JSON.parse(restoreCall.body).sessionId, 'fish-soul-fixture-2', '恢复也必须按 session_id 操作');
	ok('归档列表可见，恢复按 session_id 发请求');
}

archive.stop();
db.close();
console.log('session-reset-route ok');
