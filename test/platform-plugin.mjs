import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectPlatformPlugin, normalizePlatformEvent, platformMessageKey, startPlatformPlugin } from '../lib/platform-plugin.js';

const tmp = await mkdtemp(join(tmpdir(), 'fish-platform-'));
const root = join(tmp, 'plugin');
const manifest = { id: 'demo', name: '演示', version: '0.1.0', platformApiVersion: 1, entry: 'index.mjs', capabilities: { privateTextReceive: true, privateTextSend: true } };
const event = { accountId: 'wx-self', kind: 'private-text', userId: 'wxid_a', conversationId: 'wxid_a', messageId: '1', text: 'hello' };
await mkdir(root);
await writeFile(join(root, 'platform-plugin.json'), JSON.stringify(manifest));
await writeFile(join(root, 'index.mjs'), `
globalThis.__platformExecuted = true;
export function createPlugin({onMessage}) {
  globalThis.__platformReceive = onMessage;
  return { start: async () => {}, stop: async () => {}, sendText: async (to,text) => ({to,text}) };
}`);
try {
	const inspected = await inspectPlatformPlugin(root);
	assert.equal(inspected.id, 'demo');
	assert.equal(globalThis.__platformExecuted, undefined, 'inspection must not execute code');
	assert.equal(normalizePlatformEvent('demo', 'wx-self', { ...event, accountId: 'other' }), null);
	assert.equal(normalizePlatformEvent('demo', 'wx-self', { ...event, kind: 'group' }), null);
	assert.equal(normalizePlatformEvent('demo', 'wx-self', { ...event, userId: '' }), null);
	assert.equal(normalizePlatformEvent('demo', 'wx-self', { ...event, messageId: 1 }), null, 'IDs must remain strings');
	const e = normalizePlatformEvent('demo', 'wx-self', event);
	assert.notEqual(platformMessageKey(e), platformMessageKey({ ...e, conversationId: 'wxid_b' }));
	assert.notEqual(platformMessageKey(e), platformMessageKey({ ...e, accountId: 'other' }));
	assert.notEqual(platformMessageKey(e), platformMessageKey({ ...e, pluginId: 'other' }));
	const received = [];
	const args = { inspected, accountId: 'wx-self', allowList: ['wxid_a'], config: {}, onMessage: async (m) => received.push(m) };
	await assert.rejects(startPlatformPlugin({ ...args, approved: false }), /approval/);
	assert.equal(globalThis.__platformExecuted, undefined, 'unapproved code must not run');
	const instance = await startPlatformPlugin({ ...args, approved: true });
	assert.equal(globalThis.__platformExecuted, true);
	assert.equal(await globalThis.__platformReceive({ ...event, userId: 'wxid_b' }), false);
	assert.equal(await globalThis.__platformReceive({ ...event, accountId: 'other' }), false);
	assert.equal(received.length, 0);
	await assert.rejects(instance.sendText({ accountId: 'wx-self', userId: 'wxid_a', conversationId: 'wxid_a' }, 'reply'), /unauthorized/);
	assert.equal(await globalThis.__platformReceive(event), true);
	assert.equal(received.length, 1);
	const target = { accountId: 'wx-self', userId: 'wxid_a', conversationId: 'wxid_a' };
	assert.deepEqual(await instance.sendText(target, 'reply'), { to: target, text: 'reply' });
	await assert.rejects(instance.sendText({ ...target, conversationId: 'wrong' }, 'reply'), /unauthorized/);
	await assert.rejects(instance.sendText({ ...target, userId: 'wxid_b' }, 'reply'), /unauthorized/);
	await instance.stop();
	assert.equal(await globalThis.__platformReceive(event), false);
	await assert.rejects(instance.sendText(target, 'reply'), /unauthorized/);
	await writeFile(join(root, 'platform-plugin.json'), JSON.stringify({ ...manifest, platformApiVersion: 2 }));
	await assert.rejects(inspectPlatformPlugin(root), /unsupported/);
	await writeFile(join(tmp, 'outside.mjs'), 'export {}');
	await symlink(join(tmp, 'outside.mjs'), join(root, 'escape.mjs'));
	await writeFile(join(root, 'platform-plugin.json'), JSON.stringify({ ...manifest, entry: 'escape.mjs' }));
	await assert.rejects(inspectPlatformPlugin(root), /outside/);
	await writeFile(join(root, 'platform-plugin.json'), JSON.stringify({ ...manifest, version: '0.2.0' }));
	await assert.rejects(startPlatformPlugin({ ...args, approved: true }), /changed/);
	assert.ok((await readFile(join(root, 'platform-plugin.json'), 'utf8')).includes('0.2.0'));

	await writeFile(join(root, 'failing.mjs'), `
export function createPlugin({onMessage}) {
  globalThis.__failedReceive = onMessage;
  return { start: async () => { globalThis.__duringStart = await onMessage(${JSON.stringify(event)}); throw new Error('start failed'); },
    stop: async () => { globalThis.__failedStopped = true; }, sendText: async () => {} };
}`);
	await writeFile(join(root, 'platform-plugin.json'), JSON.stringify({ ...manifest, entry: 'failing.mjs' }));
	const failing = await inspectPlatformPlugin(root);
	await assert.rejects(startPlatformPlugin({ ...args, inspected: failing, approved: true }), /start failed/);
	assert.equal(globalThis.__duringStart, false, 'events during startup must not reach the host');
	assert.equal(globalThis.__failedStopped, true, 'failed startup must be cleaned up');
	assert.equal(await globalThis.__failedReceive(event), false, 'failed plugin stays inactive');
	console.log('✓ 平台插件原型：显式授权、事件隔离、出站目标与路径校验');
} finally {
	delete globalThis.__platformExecuted;
	delete globalThis.__platformReceive;
	delete globalThis.__duringStart;
	delete globalThis.__failedReceive;
	delete globalThis.__failedStopped;
	await rm(tmp, { recursive: true, force: true });
}
