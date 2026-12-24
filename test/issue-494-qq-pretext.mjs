// #494：一轮里调用工具时，工具前的助手正文也要发到 QQ，不能只发最后一段。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('issue-494-');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');

const db = openDatabase();
const sent = [];
const cfg = { qq: { enabled: true }, masterQqUin: '12345678' };
const gw = new ChatGateway({
	ctx: { get: () => undefined }, db, clock: { now: () => Date.now() },
	getConfig: () => cfg, log: () => {},
	channel: { connected: true, selfId: '1000', send: async (channelId, segs) => { sent.push([channelId, segs]); return `mid-${sent.length}`; }, isFriend: () => true },
	soul: { beginTurn: () => {}, nowLabel: () => '现在', resolvePerson: () => null, memorizeUnanswered: () => {}, availability: () => 'idle', personaName: () => '小鱼', recallInfo: () => [], journalOut: () => {} }
});
gw.sleep = async () => {};
gw.bound.set('sess-1', { channel_id: 'private:12345678', session_id: 'sess-1', workspace_path: process.env.DSH_HOME, title: 'QQ·主人', paused: 0 });

const textOf = (segs) => segs.filter((s) => s.type === 'text').map((s) => s.data.text).join('');

gw.onSessionEvent({ id: 'sess-1' }, { type: 'user/message', data: { message: { id: 'm1', content: [{ type: 'text', text: '在吗' }], source: { kind: 'fish-soul/qq', channelId: 'private:12345678' } } } });
// 工具调用前的一段正文（带 tool_use 的同一条 assistant/message）
gw.onSessionEvent({ id: 'sess-1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '我先去查一下。' }, { type: 'tool_use', id: 't1', name: 'web_search', input: {} }] } } });
// 工具返回后的最终正文
gw.onSessionEvent({ id: 'sess-1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '查到了，是这样的。' }] } } });
gw.onSessionEvent({ id: 'sess-1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
await new Promise((r) => setTimeout(r, 100));

assert.equal(sent.length, 2, '工具前、工具后两段正文都要发到 QQ（以前只发最后一段）');
assert.equal(sent[0][0], 'private:12345678');
assert.equal(textOf(sent[0][1]), '我先去查一下');
assert.equal(textOf(sent[1][1]), '查到了，是这样的');

// 被打断的轮次：累积的正文全部作废，一条都不发。
sent.length = 0;
gw.onSessionEvent({ id: 'sess-1' }, { type: 'user/message', data: { message: { id: 'm2', content: [{ type: 'text', text: '在吗' }], source: { kind: 'fish-soul/qq', channelId: 'private:12345678' } } } });
gw.onSessionEvent({ id: 'sess-1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '找到一半' }] } } });
gw.onSessionEvent({ id: 'sess-1' }, { type: 'assistant/message', data: { interrupted: true, message: { content: [{ type: 'text', text: '被打断' }] } } });
gw.onSessionEvent({ id: 'sess-1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
await new Promise((r) => setTimeout(r, 100));
assert.equal(sent.length, 0, '被打断时累积正文要清掉，不能把半截话发出去');

console.log('issue-494: 工具调用前的助手正文也会发到 QQ');
