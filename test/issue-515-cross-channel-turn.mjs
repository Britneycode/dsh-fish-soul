/**
 * #515 回归测试：
 *  (a) 共享会话跨通道重叠（QQ 活跃轮 + 抖音 dispatch / B站 triggerProactive）：
 *      不覆盖活跃轮的 st.channelId / op / journalOwnerId / turnMood / sessions，
 *      排队轮次真正开始（user/message）时再激活自己的状态与 beginTurn；
 *  (b) 跨通道 user/message 混入活跃轮（含 replyTarget='qq' 与桌面端活跃轮）：
 *      不覆盖 st.channelId、不吸收异通道 convId / inboxIds、不把抖音收件箱误结为 done、不误丢 QQ 回复；
 *  (c) 工具调用前正文拆入 st.pretext（保留 #494），不污染最终 st.text 的思考泄漏检测；
 *  (d) 最终 st.text 真思考泄漏且改写失败时保持 fail-closed（返回 ''）并写 warn + diag 诊断日志。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('issue-515-');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { DouyinInbox } = await import('../lib/douyin-inbox.js');

const CONV = '0:1:900001:7000000000000000001';
const QQ_CH = 'private:12345678';
const DY_CH = 'douyin:Alice';
const BILI_CH = 'bili:123456789';

const textOf = (segs) => segs.filter((s) => s.type === 'text').map((s) => s.data.text).join('');

function seedInboxProcessing(db, channelId, text) {
	const now = Date.now();
	const messageId = `dy-${Math.random().toString(36).slice(2, 10)}`;
	const payload = JSON.stringify({ channelId, messageId, convId: CONV, text, timeMs: now });
	const res = db.prepare(
		"INSERT INTO douyin_inbox(channel_id, message_id, conv_id, content_key, payload, status, error, created_at, updated_at) VALUES(?, ?, ?, ?, ?, 'processing', '', ?, ?)"
	).run(channelId, messageId, CONV, `t:${text}`, payload, now, now);
	return { id: Number(res.lastInsertRowid) };
}

function makeGateway(db, overCfg = {}) {
	const qqSent = [];
	const dySent = [];
	const biliSent = [];
	const beginCalls = [];
	const diags = [];
	const warns = [];
	const followups = [];
	const inbox = new DouyinInbox(db);

	const sharedAgent = {
		id: 'sess-shared',
		options: {},
		followup: async (msg) => { followups.push(msg); return { id: msg.id }; }
	};

	const cfg = {
		qq: { enabled: true },
		masterQqUin: '12345678',
		bili: { enabled: true, proactive: true, masterUid: '123456789' },
		douyin: { enabled: true, masterUid: 'douyin:7000000000000000001', links: ['douyin:7000000000000000001=12345678'] },
		behavior: { outFilter: { enabled: true, rewrite: true, split: true, softPunct: true, maxChars: 300, completeQq: false } },
		...overCfg
	};

	const gw = new ChatGateway({
		ctx: { get: () => undefined },
		db,
		clock: { now: () => Date.now() },
		getConfig: () => cfg,
		log: (level, msg) => { if (level === 'warn' || level === 'error') warns.push({ level, msg }); },
		channel: {
			connected: true,
			selfId: '1000',
			send: async (channelId, segs) => { qqSent.push([channelId, segs]); return `qq-${qqSent.length}`; },
			isFriend: () => true
		},
		bili: {
			connected: true,
			ack: async () => {},
			send: async (uid, text) => { biliSent.push([`bili:${uid}`, text]); },
			sendImage: async () => {}
		},
		douyin: {
			connected: true,
			send: async (name, parts, convId) => { dySent.push({ name, parts, convId }); return { ok: true, delivered: true, parts }; },
			inbox
		},
		soul: {
			beginTurn: (sid, args) => { beginCalls.push({ sid, ...args }); },
			nowLabel: () => '现在',
			resolvePerson: () => null,
			memorizeUnanswered: () => {},
			availability: () => 'idle',
			personaName: () => '小鱼',
			personaAnchor: () => '',
			recallInfo: () => ({ memories: [], at: 0, unknown: false }),
			journalOut: () => {},
			moodFor: (person) => ({ delay: 1, sticker: 1, voice: 1, mood: person?.canonical_id === 'master' ? '开心' : '平淡', tone: '' })
		}
	});
	gw.sleep = async () => {};
	gw.random = () => 0.99;
	gw.diag = { add: (kind, payload, level) => diags.push({ kind, payload, level }) };
	gw.ensureSession = async () => sharedAgent;
	gw.applyChatModelFor = () => {};
	gw.typing = () => {};
	gw.admitImages = async (text) => [{ type: 'text', text }];
	gw.videoNotes = async () => [];
	gw.bound.set('sess-shared', {
		channel_id: QQ_CH,
		session_id: 'sess-shared',
		workspace_path: process.env.DSH_HOME,
		title: 'QQ·主人',
		paused: 0
	});

	return { gw, inbox, qqSent, dySent, biliSent, beginCalls, diags, warns, followups };
}

async function flushAsync() {
	for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10));
}

test('#515-3(a): 共享会话 QQ 活跃轮重叠抖音 dispatch / B站 proactive 不覆盖活跃轮状态，排队轮启动时再切换', async () => {
	const db = openDatabase();
	const { gw, qqSent, dySent, beginCalls, followups } = makeGateway(db);
	db.exec('DELETE FROM douyin_inbox');
	const { id: dyRowId } = seedInboxProcessing(db, DY_CH, '抖音来了');

	const masterPerson = { canonical_id: 'master', display_name: '主人', relation_stage: 'close' };
	const otherPerson = { canonical_id: 'alice', display_name: 'Alice', relation_stage: 'friend' };

	await gw.dispatch(QQ_CH, [{
		m: { channel: 'qq', chatType: 'private', channelId: QQ_CH, targetId: '12345678', userId: '12345678', nickname: '主人', messageId: 'q1', text: '在吗', timeMs: Date.now() },
		person: masterPerson
	}], { op: 'op-qq' });

	assert.equal(followups.length, 1);
	assert.equal(beginCalls.length, 1);
	assert.equal(beginCalls[0].channelId, QQ_CH);
	assert.equal(beginCalls[0].replyChannel, QQ_CH);
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: followups[0] } });

	// QQ 活跃轮运行中，抖音 dispatch 进来排队
	await gw.dispatch(DY_CH, [{
		m: { channel: 'douyin', chatType: 'private', channelId: DY_CH, targetId: 'Alice', userId: 'douyin:7000000000000000001', nickname: 'Alice', messageId: 'd1', text: '抖音消息', inboxId: dyRowId, convId: CONV, timeMs: Date.now() },
		person: otherPerson
	}], { op: 'op-dy' });

	// 同时再来一条 B站主动开口
	const proactivePromise = gw.triggerProactive(BILI_CH, '想找主人聊聊');
	await flushAsync();

	assert.equal(followups.length, 3);
	// QQ 活跃期间绝不能被覆盖
	const st = gw.turnState('sess-shared');
	assert.equal(st.channelId, QQ_CH, '活跃 QQ 轮次 channelId 不得被抖音/主动开口覆盖');
	assert.equal(st.op, 'op-qq', '活跃 QQ 轮次 op 不得被覆盖');
	assert.equal(st.journalOwnerId, 'user:master', '活跃 QQ 轮次 journalOwnerId 不得被覆盖');
	assert.equal(st.proactiveHint, '', '活跃 QQ 轮次 proactiveHint 不得被主动开口覆盖');
	assert.equal(gw.turnMood.get('sess-shared')?.mood, '开心', '活跃 QQ 轮次心情不得被覆盖');
	assert.equal(beginCalls.length, 1, 'QQ 活跃期间不得提前调用 beginTurn 覆盖 sessions（防抖音表情规则泄漏进 QQ）');

	// QQ 轮次完成：回复发回 QQ，抖音行不能被误结
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '在的呀' }] } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	await flushAsync();

	assert.equal(qqSent.length, 1);
	assert.equal(qqSent[0][0], QQ_CH);
	assert.equal(textOf(qqSent[0][1]), '在的呀');
	assert.equal(dySent.length, 0);
	assert.equal(db.prepare('SELECT status FROM douyin_inbox WHERE id=?').get(dyRowId).status, 'processing', '抖音行尚未轮到处理，不得被 QQ 轮结算');

	// 排队的抖音轮次真正启动：此时才激活抖音的 beginTurn 与状态
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: followups[1] } });
	assert.equal(beginCalls.length, 2, '抖音轮次启动时才应补调 beginTurn');
	assert.equal(beginCalls[1].channelId, DY_CH);
	assert.equal(beginCalls[1].replyChannel, DY_CH);
	assert.equal(gw.turnState('sess-shared').channelId, DY_CH);
	assert.equal(gw.turnState('sess-shared').op, 'op-dy');
	assert.equal(gw.turnState('sess-shared').journalOwnerId, 'user:alice');
	assert.equal(gw.turnState('sess-shared').convId, CONV);
	assert.deepEqual(gw.turnState('sess-shared').inboxIds, [dyRowId]);

	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '收到抖音啦' }] } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	await flushAsync();

	assert.equal(dySent.length, 1);
	assert.equal(dySent[0].convId, CONV);
	assert.equal(db.prepare('SELECT status FROM douyin_inbox WHERE id=?').get(dyRowId).status, 'done', '抖音轮次完成后再结算为 done');

	// 清理 B站 proactive waiter
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: followups[2] } });
	assert.equal(beginCalls.length, 3);
	assert.equal(beginCalls[2].channelId, BILI_CH);
	assert.equal(gw.turnState('sess-shared').proactiveHint, '想找主人聊聊');
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '嘿' }] } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	assert.equal(await proactivePromise, true);
});

test('#515-3(b): 活跃 QQ 轮次（含 replyTarget=qq）混入异通道 user/message 时不覆盖、不混 inboxIds、不误结 done、不丢 QQ 回复', async () => {
	const db = openDatabase();
	const { gw, qqSent, dySent, diags } = makeGateway(db, { sessions: { replyTarget: 'qq' } });
	db.exec('DELETE FROM douyin_inbox');
	const { id: dyRowId } = seedInboxProcessing(db, DY_CH, '混入消息');

	// QQ 轮次先开始
	gw.onSessionEvent({ id: 'sess-shared' }, {
		type: 'user/message',
		data: { message: { id: 'qq-1', source: { kind: 'fish-soul/qq', channelId: QQ_CH } } }
	});
	// 混入一条抖音 user/message（带 convId + inboxIds）
	gw.onSessionEvent({ id: 'sess-shared' }, {
		type: 'user/message',
		data: { message: { id: 'dy-1', source: { kind: 'fish-soul/douyin', channelId: DY_CH, convId: CONV, inboxIds: [dyRowId] } } }
	});

	const st = gw.turnState('sess-shared');
	assert.equal(st.channelId, QQ_CH, '异通道 user/message 不得覆盖 st.channelId');
	assert.equal(st.convId, '', '异通道 user/message 不得写入 st.convId');
	assert.equal(st.inboxIds, undefined, '异通道 user/message 不得混入 st.inboxIds');
	assert.equal(db.prepare('SELECT status FROM douyin_inbox WHERE id=?').get(dyRowId).status, 'unknown', '混入的抖音行应结算为 unknown 而非 done');
	assert.ok(diags.some((d) => d.kind === 'cross-channel-turn-conflict'), '应记录跨通道冲突 diag');

	// QQ 轮次正常结束：replyTarget='qq' 不得静默丢弃 QQ 回复
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'QQ 正常收到' }] } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	await flushAsync();

	assert.equal(qqSent.length, 1, 'replyTarget=qq 下 QQ 回复不得被异通道消息误丢');
	assert.equal(qqSent[0][0], QQ_CH);
	assert.equal(textOf(qqSent[0][1]), 'QQ 正常收到');
	assert.equal(dySent.length, 0);
	assert.equal(db.prepare('SELECT status FROM douyin_inbox WHERE id=?').get(dyRowId).status, 'unknown', 'QQ 发送成功后抖音行仍不得被误改为 done');

	// 桌面端活跃轮也同样受保护
	const { id: dyRow2 } = seedInboxProcessing(db, DY_CH, '混入桌面');
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: { id: 'u-1', content: [{ type: 'text', text: '桌面打字' }], source: { kind: 'user' } } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: { id: 'dy-2', source: { kind: 'fish-soul/douyin', channelId: DY_CH, convId: CONV, inboxIds: [dyRow2] } } } });
	assert.equal(gw.turnState('sess-shared').dshTyped, true);
	assert.equal(gw.turnState('sess-shared').fromUs, false);
	assert.equal(db.prepare('SELECT status FROM douyin_inbox WHERE id=?').get(dyRow2).status, 'unknown');
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
});

test('#515-1(c): 工具调用前正文拆入 st.pretext（保留 #494），不污染最终 st.text 的思考泄漏检测', async () => {
	const db = openDatabase();
	const { gw, qqSent, warns, diags } = makeGateway(db);

	// 1) 正常工具前叙述（我先分析一下上下文）+ tool_use -> 进 st.pretext，两段都发到 QQ
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: { id: 'm1', source: { kind: 'fish-soul/qq', channelId: QQ_CH } } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '我先分析一下上下文。' }, { type: 'tool_use', id: 't1', name: 'recall', input: {} }] } } });
	assert.deepEqual(gw.turnState('sess-shared').pretext, ['我先分析一下上下文。']);
	assert.equal(gw.turnState('sess-shared').text, '');
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '查到了，周四交。' }] } } });
	assert.equal(gw.turnState('sess-shared').text, '查到了，周四交。');
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	await flushAsync();

	assert.equal(qqSent.length, 2, '工具前与最终正文都应到达 QQ（保留 #494）');
	assert.equal(textOf(qqSent[0][1]), '我先分析一下上下文');
	assert.equal(textOf(qqSent[1][1]), '查到了，周四交');

	// 2) 工具前正文命中 hasReasoningLeak + rewriteLlm 为 null -> 仅拦 pretext，不污染最终回复
	qqSent.length = 0;
	warns.length = 0;
	diags.length = 0;
	gw.rewriteLlm = null;
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: { id: 'm2', source: { kind: 'fish-soul/qq', channelId: QQ_CH } } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '我需要分析一下上下文。' }, { type: 'tool-call', id: 't2', name: 'recall', input: {} }] } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '放心，没忘。' }] } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	await flushAsync();

	assert.equal(qqSent.length, 1, '命中泄漏的 pretext 被拦掉，但干净的最终正文仍应发到 QQ');
	assert.equal(textOf(qqSent[0][1]), '放心，没忘');
	assert.ok(diags.some((d) => d.kind === `rewrite-leak-drop:${QQ_CH}`), 'pretext 被拦同样应记录 diag');

	// 3) 仅 toolCalls 形态且最终 st.text 为空时，pretext 兜底发出
	qqSent.length = 0;
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: { id: 'm3', source: { kind: 'fish-soul/qq', channelId: QQ_CH } } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '我先翻翻记录。' }], toolCalls: [{ id: 't3', name: 'chat_search' }] } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	await flushAsync();

	assert.equal(qqSent.length, 1);
	assert.equal(textOf(qqSent[0][1]), '我先翻翻记录');
});

test('#515-2(d): 最终 st.text 真思考泄漏且改写返回 null 时保持 fail-closed 并记录诊断日志', async () => {
	const db = openDatabase();
	const { gw, qqSent, warns, diags } = makeGateway(db);
	const leakText = '我需要理解时间线。他刚才说的是昨天的事。';

	// rewriteLlm 返回空（模拟改写失败/返回空）
	gw.rewriteLlm = async () => '   ';
	const r1 = await gw.maybeRewriteOut(leakText, { channel_id: QQ_CH, title: 'QQ·主人' });
	assert.equal(r1.text, '', '思考泄漏改写失败必须继续 fail-closed 返回空');
	assert.equal(r1.rewritten, false);
	assert.ok(r1.reasons.includes('思考泄漏'));
	assert.ok(warns.some((w) => w.level === 'warn' && /疑似思考泄漏/.test(w.msg) && /len=/.test(w.msg) && !w.msg.includes(leakText)), '应输出 warn 诊断且不泄原文');
	const d1 = diags.find((d) => d.kind === `rewrite-leak-drop:${QQ_CH}`);
	assert.ok(d1, '应写入 rewrite-leak-drop 诊断项');
	assert.equal(d1.payload.textLen, [...leakText].length);
	assert.equal(d1.payload.rewriteConfigured, true);
	assert.match(d1.payload.hint, /超时|抛错|空/);

	// 端到端走 turn/end：一条也不发到 QQ
	gw.rewriteLlm = null;
	warns.length = 0;
	diags.length = 0;
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'user/message', data: { message: { id: 'm-leak', source: { kind: 'fish-soul/qq', channelId: QQ_CH } } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: leakText }] } } });
	gw.onSessionEvent({ id: 'sess-shared' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
	await flushAsync();

	assert.equal(qqSent.length, 0, 'fail-closed 不得把推理泄漏发到 QQ');
	const d2 = diags.find((d) => d.kind === `rewrite-leak-drop:${QQ_CH}`);
	assert.ok(d2);
	assert.equal(d2.payload.rewriteConfigured, false);
});
