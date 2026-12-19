import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
import { isPlatformChannel, platformChannelId, parsePlatformChannelId } from '../lib/platform-contract.js';

process.env.DSH_HOME = tmpHome('platform-contract-');
const { openDatabase } = await import('../lib/db.js');
const { ChatGateway } = await import('../lib/gateway.js');

const id = { platform: 'tieba', account: 'account:1', peer: '用户:1', conversation: 'dm:1' };
const channel = platformChannelId(id);
assert.deepEqual(parsePlatformChannelId(channel), id);
for (const key of Object.keys(id)) {
	assert.notEqual(platformChannelId({ ...id, [key]: `${id[key]}2` }), channel, `${key} 不能串身份`);
}
assert.notEqual(platformChannelId({ platform: 'tieba', account: 'a:b', peer: 'c', conversation: 'd' }),
	platformChannelId({ platform: 'tieba', account: 'a', peer: 'b:c', conversation: 'd' }));
assert.equal(isPlatformChannel('platform:bad'), true);
for (const bad of ['platform:', 'platform:%%%', 'platform:e30', 'private:123', channel + '=']) assert.equal(parsePlatformChannelId(bad), null);
for (const bad of [{ ...id, peer: '' }, { ...id, platform: 'QQ!' }, { ...id, peer: ' x' }, { ...id, peer: 'a\u0000b' }, { ...id, extra: 1 }]) {
	assert.throws(() => platformChannelId(bad), TypeError);
}

const db = openDatabase();
const sent = [];
let begin = 0;
const gw = new ChatGateway({
	ctx: { get: () => undefined }, db, clock: { now: () => Date.now() },
	getConfig: () => ({ qq: { enabled: true }, sessions: { replyTarget: 'qq' } }), log: () => {},
	channel: { connected: true, send: async (...args) => sent.push(args) },
	soul: { beginTurn: () => { begin++; } }
});
const chat = { channelId: channel, chatType: 'private', targetId: id.peer };
await assert.rejects(() => gw.ensureSession(chat), /尚未启用/);
await assert.rejects(() => gw.createSession(chat), /尚未启用/);
await assert.rejects(() => gw.dispatch(channel, [{ m: chat, person: null }]), /尚未启用/);
gw.bound.set('qq-session', { channel_id: 'private:12345678', session_id: 'qq-session' });
assert.equal(await gw.sendReply('qq-session', { channelId: channel, text: 'private message' }), false);
gw.bound.set('plugin-session', { channel_id: channel, session_id: 'plugin-session' });
assert.equal(await gw.sendReply('plugin-session', { channelId: 'private:12345678', text: 'private message' }), false);
assert.equal(await gw.sendReply('plugin-session', { text: 'private message' }), false);
assert.equal(sent.length, 0);
assert.equal(begin, 0);
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_session').get().n, 0);
gw.stop();
db.close();
console.log('platform contract draft: identity and gateway fail-closed checks passed');
