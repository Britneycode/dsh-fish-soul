import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { PlatformPluginHost } from '../lib/platform-plugin-host.js';
import { platformChannelId } from '../lib/platform-contract.js';

const dir = mkdtempSync(join(tmpdir(), 'fish-plugin-'));
const file = join(dir, 'plugin.mjs');
writeFileSync(file, `globalThis.__fishImported = (globalThis.__fishImported ?? 0) + 1;
export const apiVersion = 1;
export const instances = [];
export function createPlugin() {
 const p = { sent: [], mode: 'sent', stops: 0, start({onMessage}) { this.onMessage = onMessage; },
 stop() { this.stops++; }, async sendText(message) { this.sent.push(message); if(this.mode === 'throw') throw Error('bad send'); return { status: this.mode }; } };
 instances.push(p); return p;
}`);
const id = { platform: 'mock-test', account: 'a', peer: 'b', conversation: 'c' };
const events = [];
const gateway = {
 stopped: false, voiceGuardReady: true, isPaused: () => false,
 db: { prepare: (sql) => sql.startsWith('SELECT') ? { get: () => ({ canonical_id: platformChannelId(id) }) } : { run() {} } },
 async dispatch(cid, items) { assert.ok(this.platformMock.acceptsDispatch(cid, items)); events.push({ cid, item: items[0] }); }
};
const disabled = new PlatformPluginHost(gateway, { path: file, allow: [id] });
assert.equal(await disabled.start(), false);
assert.equal(globalThis.__fishImported, undefined, 'disabled must not import plugin');
const invalid = new PlatformPluginHost(gateway, { enabled: true, path: file, allow: [{ ...id, platform: 'tieba' }] });
await assert.rejects(invalid.start());
assert.equal(globalThis.__fishImported, undefined, 'invalid identities must be rejected before import');
await assert.rejects(new PlatformPluginHost(gateway, { enabled: true, path: 'https://example.com/plugin.mjs', allow: [] }).start());
const host = new PlatformPluginHost(gateway, { enabled: true, path: file, allow: [id] });
assert.equal(await host.start(), true);
const { instances } = await import(pathToFileURL(file));
const plugin = instances.at(-1);
const event = (messageId, patch = {}) => ({ identity: id, messageId, text: 'hello', timeMs: Date.now(), live: true, fromSelf: false, chatType: 'private', ...patch });
assert.equal(await plugin.onMessage(event('unlisted', { identity: { ...id, peer: 'other' } })), false);
assert.equal(await plugin.onMessage(event('group', { chatType: 'group' })), false);
assert.equal(await plugin.onMessage(event('history', { live: false })), false);
assert.equal(await plugin.onMessage(event('first')), true);
let { cid, item } = events.at(-1);
assert.equal(await gateway.platformMock.deliver(cid, 'wrong', 'no'), false);
assert.equal(await gateway.platformMock.deliver(cid, item.m.platformToken, 'reply'), true);
assert.deepEqual(plugin.sent, [{ identity: id, text: 'reply' }]);
assert.equal(await plugin.onMessage(event('first')), false, 'message must be deduplicated');
for (const mode of ['failed', 'unknown', 'throw']) {
 plugin.mode = mode;
 assert.equal(await plugin.onMessage(event(mode)), true);
 ({ cid, item } = events.at(-1));
 const count = plugin.sent.length;
 assert.equal(await gateway.platformMock.deliver(cid, item.m.platformToken, 'reply'), false);
 assert.equal(plugin.sent.length, count + 1, 'failed/unknown sends must not be retried');
}
// Pausing a channel after receipt revokes its pending reply, even if later resumed.
assert.equal(await plugin.onMessage(event('pause-inflight')), true);
({ cid, item } = events.at(-1));
gateway.isPaused = () => true;
assert.equal(await gateway.platformMock.deliver(cid, item.m.platformToken, 'must not send'), false);
gateway.isPaused = () => false;
assert.equal(await gateway.platformMock.deliver(cid, item.m.platformToken, 'must not replay'), false);
assert.equal(await plugin.onMessage(event('pending')), true);
const bridge = gateway.platformMock;
({ cid, item } = events.at(-1));
await host.stop();
assert.equal(plugin.stops, 1);
assert.equal(gateway.platformMock, null);
assert.equal(await plugin.onMessage(event('after-stop')), false);
assert.equal(await bridge.deliver(cid, item.m.platformToken, 'late'), false);
await host.stop(); assert.equal(plugin.stops, 1);

const broken = join(dir, 'broken.mjs');
writeFileSync(broken, `export const apiVersion=1; export function createPlugin(){return {start(){throw Error('failure')},stop(){globalThis.__brokenStopped=true},sendText(){}}}`);
const failing = new PlatformPluginHost(gateway, { enabled: true, path: broken, allow: [id] });
await assert.rejects(failing.start());
assert.equal(globalThis.__brokenStopped, true);
assert.equal(gateway.platformMock, null, 'startup failure must detach bridge');
const late = join(dir, 'late.mjs');
writeFileSync(late, `export const apiVersion=1; export function createPlugin(){return {start({onMessage}){globalThis.__lateOnMessage=onMessage;return new Promise(r=>globalThis.__finishStart=r)},stop(){globalThis.__lateStopped=(globalThis.__lateStopped??0)+1},sendText(){}}}`);
const racing = new PlatformPluginHost(gateway, { enabled: true, path: late, allow: [id] });
const starting = racing.start();
for (let i=0; i<100 && !globalThis.__finishStart; i++) await new Promise(r=>setTimeout(r,5));
assert.equal(typeof globalThis.__finishStart, 'function');
assert.equal(await globalThis.__lateOnMessage(event('during-start')), false, 'ingress must stay disabled until startup finishes');
await racing.stop(); globalThis.__finishStart();
assert.equal(await starting, false);
assert.equal(gateway.platformMock, null);
assert.ok(globalThis.__lateStopped >= 1);
// 真实 apply() 的配置接线：不是只测试独立 loader。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'fish-plugin-home-'));
globalThis.fetch = async () => { throw new Error('offline test forbids fetch'); };
const { apply, testHooks, readConfigFile, saveConfigFile } = await import('../lib/index.js');
const configPath = join(process.env.DSH_HOME, 'fish-soul-config.json');
const configuredPlugin = {enabled:true, path:file, allow:[id]};
writeFileSync(configPath, JSON.stringify({platformPlugin:configuredPlugin}));
saveConfigFile({backup:{auto:false}}, configPath);
assert.deepEqual(readConfigFile(configPath).value.platformPlugin, configuredPlugin, 'unrelated config saves must preserve plugin configuration');
const cleanup = [], noop = () => {};
const tools = new Map();
const ctx = {
 logger: { info: noop, warn: noop, error: noop, debug: noop },
 agents: { get: () => null }, workspaceRegistry: {},
 get(name) { return ({ agents: this.agents, workspaceRegistry: this.workspaceRegistry, tools: this.tools, webServer: this.webServer })[name] ?? null; },
 tools: { register(t) { tools.set(t.name, t); return noop; }, get: (name) => tools.get(name), definitions: () => [...tools.values()], guard: () => noop },
 webServer: { register: () => noop }, systemPrompt: { section: () => noop, context: () => noop },
 effect(fn) { const off = fn(); if (typeof off === 'function') cleanup.push(off); return off ?? noop; }, on: () => noop
};
await apply(ctx, { qq: {enabled:false}, bili: {enabled:false}, douyin: {enabled:false}, embedding: {enabled:false}, update: {autoCheck:false}, backup: {auto:false} });
for (let i=0; i<100 && !testHooks.gateway?.platformMock; i++) await new Promise(r=>setTimeout(r,5));
assert.ok(testHooks.gateway?.platformMock, 'apply must start the configured plugin');
assert.ok(testHooks.gateway.voiceGuardReady, 'guard must be registered before plugin startup');
const livePlugin = instances.at(-1);
for (const off of cleanup.reverse()) { try { off(); } catch {} }
assert.equal(livePlugin.stops, 1, 'plugin must stop with host disposal');
assert.equal(testHooks.gateway.platformMock, null);
console.log('平台插件加载：默认关闭、白名单、路由、失败和停止通过');
