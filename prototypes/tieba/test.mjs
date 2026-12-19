import assert from 'node:assert/strict';
import { startFixture } from './host.mjs';

const base = { kind: 'private-text', live: true, accountId: 'bot', userId: 'alice', conversationId: 'c1', messageId: '1', text: '你好' };
const target = { accountId: 'bot', userId: 'alice', conversationId: 'c1' };
await assert.rejects(startFixture({ accountId: '', allowList: [], onMessage() {} }), /invalid configuration/);
await assert.rejects(startFixture({ accountId: 'bot', allowList: [' alice'], onMessage() {} }), /invalid configuration/);

const received = [];
const fixture = await startFixture({ accountId: 'bot', allowList: ['alice'], onMessage: async (e) => received.push(e) });
try {
	await assert.rejects(fixture.sendText(target, '不应发送'), /unauthorized/);
	for (const event of [
		{ ...base, userId: 'bob' }, { ...base, userId: 'bot' }, { ...base, accountId: 'other' },
		{ ...base, kind: 'group-text' }, { ...base, live: false }, { ...base, live: undefined },
		{ ...base, messageId: '' }, { ...base, text: ' ' }, { ...base, text: 'x'.repeat(16001) }
	]) await fixture.injectFixture(event);
	assert.equal(received.length, 0, 'unauthorized and invalid events must not pass');
	await Promise.all([fixture.injectFixture(base), fixture.injectFixture(base)]);
	assert.equal(received.length, 1, 'deduplicate within the same account and conversation');
	await fixture.injectFixture({ ...base, conversationId: 'c2' });
	assert.equal(received.length, 2, 'same message id in another conversation is distinct');
	await assert.rejects(fixture.sendText({ ...target, conversationId: 'unknown' }, '不应发送'), /unauthorized/);
	await assert.rejects(fixture.sendText({ ...target, userId: 'bob' }, '不应发送'), /unauthorized/);
	assert.deepEqual(await fixture.sendText(target, '收到'), { simulated: true });
	await fixture.failNextFixtureSend('reject');
	await assert.rejects(fixture.sendText(target, '失败'), /rejected/);
	assert.deepEqual(await fixture.sendText(target, '可以再发'), { simulated: true });
	await fixture.failNextFixtureSend('unknown');
	await assert.rejects(fixture.sendText(target, '状态未知'), /delivery unknown/);
	await assert.rejects(fixture.sendText(target, '不可自动重发'), /unavailable/);
} finally { await fixture.stop(); }

let tries = 0;
const retry = await startFixture({ accountId: 'bot', allowList: ['alice'], onMessage: async () => { if (++tries === 1) throw new Error('consumer failed'); } });
try {
	await retry.injectFixture(base);
	await assert.rejects(retry.sendText(target, 'fail'), /unauthorized/);
	await retry.injectFixture(base);
	assert.equal(tries, 2, 'failed delivery is not marked as seen');
	assert.deepEqual(await retry.sendText(target, 'ok'), { simulated: true });
} finally { await retry.stop(); }

const empty = await startFixture({ accountId: 'bot', allowList: [], onMessage: () => { throw new Error('should never run'); } });
try {
	await empty.injectFixture(base);
	await assert.rejects(empty.sendText(target, 'no'), /unauthorized/);
} finally { await empty.stop(); }
// An explicit restart clears in-memory authorization and deduplication. This is a
// documented limitation, not a claim that offline synchronization is implemented.
const afterRestart = [];
const restarted = await startFixture({ accountId: 'bot', allowList: ['alice'], onMessage: async (e) => afterRestart.push(e) });
try {
	await assert.rejects(restarted.sendText(target, 'no previous target'), /unauthorized/);
	await restarted.injectFixture({ ...base, live: false });
	assert.equal(afterRestart.length, 0, 'history is not delivered');
	await restarted.injectFixture(base);
	assert.equal(afterRestart.length, 1, 'deduplication does not survive process restart');
} finally { await restarted.stop(); }
console.log('tieba offline fixture: passed');
