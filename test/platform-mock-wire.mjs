// 离线完整往返：真 apply / 真网关 / 真工具护栏 / 临时 soul.db；宿主与模型为确定性测试替身。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
process.env.DSH_HOME = tmpHome('dsh-platform-mock-');
let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('offline test forbids fetch'); };
const { apply, testHooks } = await import('../lib/index.js');
const { MockPlatform } = await import('../lib/platform-mock.js');
const { platformChannelId } = await import('../lib/platform-contract.js');
const { tokenizeForBm25 } = await import('../lib/segment.js');
const noop = () => {};
const tools = new Map(), handlers = new Map(), handles = new Map(), contexts = new Map(), cleanup = [];
let guard, runTurn = async () => {};
const agentSvc = {
 get: (id) => handles.get(id),
 async create(opts) {
  const agent = { id: opts.sessionId, session: { id: opts.sessionId }, options: opts.agentOptions,
   async followup(msg) {
    for (const handler of handlers.get('agent/inbox/inserted') ?? []) handler({ agent, message: msg });
    await runTurn(agent, msg);
   } };
  const agentCtx = { effect: (fn) => fn(), on: () => noop, tools: { restrict: noop },
   systemPrompt: { section: () => noop, context: (spec) => { contexts.set(agent.id, spec.text); return noop; } } };
  await opts.setup(agentCtx, agent); handles.set(agent.id, agent); return { agent };
 },
 async resume() { throw new Error('unexpected resume'); }
};
const ws = { create: async (path) => ({ path, attachSession: async () => {} }), list: () => [] };
const ctx = {
 logger: { info: noop, warn: noop, error: noop, debug: noop }, agents: agentSvc, workspaceRegistry: ws,
 get(name) { return ({ agents: agentSvc, workspaceRegistry: ws, tools: ctx.tools, webServer: ctx.webServer })[name] ?? null; },
 tools: { register(t) { tools.set(t.name, t); return noop; }, get: (name) => tools.get(name), definitions: () => [...tools.values()], guard(fn) { guard = fn; return noop; } },
 webServer: { register: () => noop }, systemPrompt: { section: () => noop, context: () => noop },
 effect(fn) { const off = fn(); if (typeof off === 'function') cleanup.push(off); return off ?? noop; },
 on(name, fn) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); return noop; }
};
await apply(ctx, { masterQqUin: '10001', qq: { enabled: false }, bili: { enabled: false }, douyin: { enabled: false }, embedding: { enabled: false }, update: { enabled: false }, backup: { enabled: false }, sessions: { replyTarget: 'qq' }, tools: { sessionAllow: 'all' } });
const gw = testHooks.gateway;
let qqSends = 0;
gw.channel.send = async () => { qqSends++; throw new Error('unexpected QQ send'); };
assert.ok(gw && gw.voiceGuardReady && typeof guard === 'function');
assert.ok(tools.has('remember') && tools.has('recall'));
const emit = (agent, type, data) => { for (const fn of handlers.get('session/event') ?? []) fn(agent, { type, data }); };
assert.ok((handlers.get('session/event') ?? []).length);
const seed = gw.db.prepare("INSERT INTO memory (owner_id,channel,channel_id,kind,content,keywords,created_at,updated_at,visibility) VALUES (?,?,?,?,?,?,?,?,?)");
const seedMemory = (owner, channel, content) => seed.run(owner, channel, channel, 'fact', content, tokenizeForBm25(content), Date.now(), Date.now(), 'private');
seedMemory('user:master', 'private:10001', '共同标记 主人绝密');
seedMemory('user:bili-fixture', 'bili:999', '共同标记 B站绝密');
const base = { platform: 'mock-tieba', account: 'acct-a', peer: 'peer-a', conversation: 'conv-a' };
const ids = [base, { ...base, account: 'acct-b' }, { ...base, peer: 'peer-b' }, { ...base, conversation: 'conv-b' }, { ...base, platform: 'mock-other' }];
assert.throws(() => new MockPlatform(gw, [{ ...base, platform: 'tieba' }]));
const mock = new MockPlatform(gw, ids);
const event = (identity, id, extra = {}) => ({ identity, messageId: id, text: '共同标记', timeMs: Date.now(), live: true, fromSelf: false, chatType: 'private', ...extra });
assert.equal(await mock.receive(event(base, 'disabled')), false);
mock.start();
gw.voiceGuardReady = false;
assert.equal(await mock.receive(event(base, 'guard-unavailable')), false);
gw.voiceGuardReady = true;
const call = async (agent, name, args) => {
 assert.equal(guard({ agent, name, arguments: args }), undefined, `${name} should be allowed`);
 return await tools.get(name).execute(args, { agent });
};
let sequence = 0, revisit = false;
const seen = [];
let oldToken, oldSession;
runTurn = async (agent, msg) => {
 const cid = msg.source.channelId;
 emit(agent, 'user/message', { message: msg });
 assert.notEqual(guard({ agent, name: 'run_code' }), undefined);
 assert.notEqual(guard({ agent, name: 'send_elsewhere' }), undefined);
 const token = msg.source.platformToken;
 assert.equal(mock.authorized(cid, undefined), false);
 const st = gw.turns.get(agent.id);
 const savedToken = st.platformToken; st.platformToken = undefined;
 assert.notEqual(guard({ agent, name: 'recall' }), undefined); st.platformToken = savedToken;
 await assert.rejects(gw.dispatch(cid, [{ m: { channelId: cid, platformToken: token }, person: { canonical_id: 'master' } }]));
 assert.equal(await gw.sendReply(agent.id, { channelId: cid, platformToken: 'incorrect', text: '错轮次' }), false);
 assert.equal(await gw.sendReply(agent.id, { channelId: cid, text: '无 token', fromUs: true }), false);
 assert.equal(await gw.sendReply(agent.id, { channelId: platformChannelId(cid === platformChannelId(ids[0]) ? ids[1] : ids[0]), platformToken: token, text: '错目标', fromUs: true }), false);
 const context = contexts.get(agent.id)?.({ agent });
 assert.equal(typeof context, 'string', '真实上下文生成器必须已挂载');
 assert.match(context, /当前说话人/);
 assert.match(context, /插件平台私信/);
 assert.doesNotMatch(context, /主人绝密|B站绝密/);
 for (const prior of seen) if (!(revisit && prior === seen[0])) assert.ok(!context.includes(prior), '上下文不能注入其他身份记忆');
 if (revisit) {
  assert.ok(context.includes(seen[0]), '再次进入同一身份时动态上下文应召回本人的记忆');
  const recalled = await call(agent, 'recall', { query: '共同标记' });
  assert.ok(recalled.includes(seen[0]));
  for (const prior of seen.slice(1)) assert.ok(!recalled.includes(prior));
  assert.doesNotMatch(recalled, /主人绝密|B站绝密/);
  const cross = await call(agent, 'chat_search', { query: '共同标记', channel: 'private:10001' });
  assert.match(cross, /不能翻别人的私聊/);
  const other = gw.db.prepare('SELECT id FROM memory WHERE owner_id = ?').get(`user:${platformChannelId(ids[1])}`);
  const refusal = await call(agent, 'forget', { id: other.id });
  assert.match(refusal, /不属于当前说话人/);
  assert.equal(gw.db.prepare('SELECT status FROM memory WHERE id = ?').get(other.id).status, 'active');
  assert.notEqual(guard({ agent, name: 'scheduled_tasks_list' }), undefined);
  emit(agent, 'assistant/message', { message: { content: [{ type: 'text', text: '再次回复' }] } });
  emit(agent, 'turn/end', { reason: { kind: 'completed' } });
  return;
 }
 const content = `共同标记 独有记忆${sequence}`;
 const remembered = await call(agent, 'remember', { content, kind: 'fact', private: true });
 assert.match(remembered, /已记住|已经记过/);
 const recalled = await call(agent, 'recall', { query: '共同标记' });
 assert.doesNotMatch(recalled, /主人绝密|B站绝密/);
 assert.ok(recalled.includes(content), `own memory absent: ${recalled}`);
 for (const previous of seen) assert.ok(!recalled.includes(previous), `other owner's memory leaked: ${recalled}`);
 seen.push(content); sequence++;
 if (sequence === 1) { oldToken = token; oldSession = agent.id; }
 emit(agent, 'assistant/message', { message: { content: [{ type: 'text', text: `模拟回复${sequence}` }] } });
 emit(agent, 'turn/end', { reason: { kind: 'completed' } });
};
for (let i = 0; i < ids.length; i++) {
 assert.equal(await mock.receive(event(ids[i], `msg-${i}`)), true);
 for (let n = 0; n < 100 && mock.sent.length <= i; n++) await new Promise((r) => setTimeout(r, 5));
 assert.deepEqual(mock.sent[i], { channelId: platformChannelId(ids[i]), text: `模拟回复${i + 1}` });
}
assert.equal(new Set([...handles.keys()]).size, ids.length);
const rows = gw.db.prepare("SELECT owner_id, content FROM memory WHERE owner_id LIKE 'user:platform:%' ORDER BY id").all();
assert.equal(rows.length, ids.length);
for (let i = 0; i < ids.length; i++) assert.equal(rows[i].owner_id, `user:${platformChannelId(ids[i])}`);
revisit = true;
assert.equal(await mock.receive(event(base, 'revisit')), true);
for (let n = 0; n < 100 && mock.sent.length < 6; n++) await new Promise((r) => setTimeout(r, 5));
assert.deepEqual(mock.sent[5], { channelId: platformChannelId(base), text: '再次回复' });
assert.equal(await gw.sendReply(oldSession, { channelId: platformChannelId(base), platformToken: oldToken, text: '重放' }), false);
assert.notEqual(guard({ agent: { id: oldSession }, name: 'recall' }), undefined);
// 两个独立会话同时处理，逆序完成；旧轮 token 不能冒充当前轮。
const gates = new Map();
runTurn = async (agent, msg) => {
 const cid = msg.source.channelId;
 emit(agent, 'user/message', { message: msg });
 if (cid === platformChannelId(base)) assert.equal(await gw.sendReply(agent.id, { channelId: cid, platformToken: oldToken, text: '旧轮重放' }), false);
 await new Promise((resolve) => gates.set(cid, resolve));
 const recalled = await call(agent, 'recall', { query: '共同标记' });
 const own = cid === platformChannelId(base) ? seen[0] : seen[1];
 const other = cid === platformChannelId(base) ? seen[1] : seen[0];
 assert.ok(recalled.includes(own) && !recalled.includes(other));
 emit(agent, 'assistant/message', { message: { content: [{ type: 'text', text: `并发回复-${cid === platformChannelId(base) ? 'A' : 'B'}` }] } });
 emit(agent, 'turn/end', { reason: { kind: 'completed' } });
};
const a = mock.receive(event(base, 'concurrent-a'));
const b = mock.receive(event(ids[1], 'concurrent-b'));
for (let n = 0; n < 100 && gates.size < 2; n++) await new Promise((r) => setTimeout(r, 5));
assert.equal(gates.size, 2, '两个不同会话应可同时运行');
assert.equal(await mock.receive(event(base, 'same-channel-inflight')), false);
gates.get(platformChannelId(ids[1]))(); await b;
gates.get(platformChannelId(base))(); await a;
for (let n = 0; n < 100 && mock.sent.length < 8; n++) await new Promise((r) => setTimeout(r, 5));
assert.deepEqual(mock.sent.slice(6), [
 { channelId: platformChannelId(ids[1]), text: '并发回复-B' },
 { channelId: platformChannelId(base), text: '并发回复-A' }
]);
assert.equal(qqSends, 0, '不能回落到 QQ');
assert.equal(networkAttempts, 0, '离线测试不能尝试 fetch');
assert.equal(await mock.receive(event(base, 'msg-0')), false);
for (const patch of [{ live: false }, { fromSelf: true }, { chatType: 'group' }, { timeMs: Date.now() - 301000 }, { timeMs: Date.now() + 31000 }, { text: '' }]) assert.equal(await mock.receive(event(base, 'reject-' + JSON.stringify(patch), patch)), false);
assert.equal(await mock.receive(event({ ...base, peer: 'unlisted' }, 'unauthorized')), false);
const countBefore = gw.db.prepare('SELECT COUNT(*) AS n FROM person').get().n;
assert.equal(await mock.receive(event({ ...base, peer: 'unknown' }, 'not-listed')), false);
assert.equal(gw.db.prepare('SELECT COUNT(*) AS n FROM person').get().n, countBefore);
gw.setPaused(platformChannelId(base), -1);
assert.equal(await mock.receive(event(base, 'paused')), false);
gw.setPaused(platformChannelId(base), 0);
runTurn = async (agent, msg) => { emit(agent, 'user/message', { message: msg }); emit(agent, 'turn/end', { reason: { kind: 'error' } }); };
assert.equal(await mock.receive(event(base, 'failed-turn')), true);
assert.equal(mock.hasPending(platformChannelId(base)), false);
assert.equal(mock.sent.length, 8);
mock.stop();
assert.equal(await mock.receive(event(base, 'stopped')), false);
for (const off of cleanup.reverse()) { try { off(); } catch {} }
console.log('通过：离线模拟消息经真实网关往返；真实记忆按五个不同身份隔离，拒绝非白名单/回放/群聊/旧消息。');
process.exit(0);
