/**
 * 操作链 op id（A）：一轮 dispatch 生成一个 op，decisions 与 diag 都带上它。
 *
 * 走真实入口：
 *   · `ChatGateway.dispatch()` 生成 / 复用 op，并落到本轮的 turnState 上；
 *   · `ChatGateway.onSessionEvent()` 的 turn/end 失败路径把同一个 op 写进 diag 和动态；
 *   · `note()` 是动态的唯一写入点，带 op 才说明这条属于哪一轮。
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('diag-op-');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { newOpId } = await import('../lib/gateway-dispatch.js');
const db = openDatabase();

function makeGateway(diagEntries) {
	const gw = new ChatGateway({
		ctx: { get: () => undefined }, db, clock: { now: () => Date.now() },
		getConfig: () => ({}), log: () => {}, channel: { connected: true },
		diag: { add: (...args) => diagEntries.push(args) },
		soul: { beginTurn: () => undefined, memorizeUnanswered: () => {}, recallInfo: () => ({ memories: [], at: 0, unknown: false }) }
	});
	// 只打桩与「生成 op」无关的重活，dispatchInner 本身走真的。
	gw.applyChatModelFor = () => {};
	gw.typing = () => {};
	gw.judgeTurn = async () => {};
	gw.quoteOf = async () => ({ line: '', images: [] });
	gw.videoNotes = async () => [];
	gw.admitImages = async (text) => text;
	gw.ensureSession = async () => ({ id: 's1', followup: async () => {} });
	gw.sessionOwnerChat = undefined;
	return gw;
}

const item = { m: { chatType: 'private', targetId: '1', nickname: '某人', userId: '1', messageId: 'm1', text: '在吗' }, person: null, interject: false };

{
	// ① dispatch 生成 op，并落到 turnState
	const diag = [];
	const gw = makeGateway(diag);
	await gw.dispatch('private:1', [item]);
	const op = gw.turnState('s1').op;
	assert.match(String(op), /^[0-9a-f]{8}$/, `dispatch 要生成 8 位 op，实际 ${op}`);
	gw.bound.set('s1', { channel_id: 'private:1' });
	gw.turnState('s1').fromUs = true;
	await gw.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'X', message: '炸了' } } } });
	const note = gw.decisions.find((d) => d.kind === 'failed');
	assert.equal(note?.op, op, '同一轮的失败动态要带 dispatch 的 op');
	const entry = diag.find(([key]) => String(key).startsWith('turn-end-failed'));
	assert.equal(entry?.[1]?.op, op, 'diag 条目也要带同一个 op（面板按 op 串操作链）');
	gw.outbox.stop();
}

{
	// ② 收到消息时定的 op：批次沿用它传给 dispatch（「收到」那条动态才有同一个 op）
	const diag = [];
	const gw = makeGateway(diag);
	const calls = [];
	gw.dispatch = async (_channelId, _items, opts) => { calls.push(opts); };
	gw.enqueue({ channelId: 'private:1' }, null, { batchMs: 0 }, { op: 'cafebabe' });
	assert.equal(gw.batches.get('private:1'), undefined, 'batchMs=0 应当立刻 flush');
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(calls[0]?.op, 'cafebabe', '批次里的 op 要原样传给 dispatch');
	gw.outbox.stop();
}

{
	// ③ 重试 / 显式传入的 op 必须复用（一条操作链不能被重试拆成两段）
	const diag = [];
	const gw = makeGateway(diag);
	await gw.dispatch('private:1', [item], { op: 'abc12345' });
	assert.equal(gw.turnState('s1').op, 'abc12345', '显式传入的 op 要复用');
	gw.outbox.stop();
}

{
	// ④ note() 没给 op 时不写这个字段（老调用方行为不变）
	const diag = [];
	const gw = makeGateway(diag);
	gw.note('sent', { channelId: 'private:1', text: 'x' });
	assert.equal('op' in gw.decisions[0], false, '没 op 的动态不能凭空多一个字段');
	gw.note('sent', { channelId: 'private:1', text: 'x', op: 'deadbeef' });
	assert.equal(gw.decisions[0].op, 'deadbeef', '给了 op 就要带上');
	gw.outbox.stop();
}

{
	// ⑤ op id 形状：8 位十六进制，连续两次不能撞
	const a = newOpId();
	const b = newOpId();
	assert.match(a, /^[0-9a-f]{8}$/, `newOpId 要是 8 位十六进制，实际 ${a}`);
	assert.match(b, /^[0-9a-f]{8}$/, `newOpId 要是 8 位十六进制，实际 ${b}`);
	assert.notEqual(a, b, '连续两次生成的 op 不能相同');
}

db.close();
console.log('diag-op-chain ok');