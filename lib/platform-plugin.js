/** Local platform-plugin prototype. Loading code is intentionally separate from inspection.
 * A plugin is trusted code, not a sandbox. This module is not wired into the gateway yet.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ID = /^[a-z][a-z0-9-]{0,63}$/;
const VALUE_LIMIT = 256;

function identifier(value) {
	return typeof value === 'string' && value.length > 0 && value.length <= VALUE_LIMIT && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

function contained(root, path) {
	const rel = relative(root, path);
	return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`);
}

/** Inspect a manifest without executing plugin code. */
export async function inspectPlatformPlugin(directory) {
	const root = await realpath(directory);
	const manifestPath = await realpath(resolve(root, 'platform-plugin.json'));
	if (!contained(root, manifestPath)) throw new Error('manifest outside plugin directory');
	const metadata = await stat(manifestPath);
	if (!metadata.isFile() || metadata.size > 64 * 1024) throw new Error('invalid manifest file');
	const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
	if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('invalid manifest');
	if (!ID.test(manifest.id ?? '')) throw new Error('invalid plugin id');
	if (!identifier(manifest.name) || !identifier(manifest.version)) throw new Error('invalid plugin name or version');
	if (manifest.platformApiVersion !== 1) throw new Error('unsupported platform API version');
	if (typeof manifest.entry !== 'string' || !manifest.entry || isAbsolute(manifest.entry)) throw new Error('invalid entry');
	const entry = await realpath(resolve(root, manifest.entry));
	if (!contained(root, entry) || !(await stat(entry)).isFile()) throw new Error('entry outside plugin directory or not a file');
	if (!manifest.capabilities || manifest.capabilities.privateTextReceive !== true || manifest.capabilities.privateTextSend !== true) {
		throw new Error('private text capabilities required');
	}
	return { id: manifest.id, name: manifest.name, version: manifest.version, root, entry };
}

/** Normalize only private text events. Account is bound to the configured instance. */
export function normalizePlatformEvent(pluginId, accountId, event) {
	if (!ID.test(pluginId ?? '') || !identifier(accountId) || !event || typeof event !== 'object') return null;
	if (event.accountId !== accountId || event.kind !== 'private-text') return null;
	if (!identifier(event.userId) || !identifier(event.conversationId) || !identifier(event.messageId)) return null;
	if (typeof event.text !== 'string' || !event.text.trim() || event.text.length > 16000) return null;
	return {
		pluginId, accountId, userId: event.userId, conversationId: event.conversationId,
		messageId: event.messageId, text: event.text,
		displayName: typeof event.displayName === 'string' ? event.displayName.slice(0, 256) : ''
	};
}

/** Unambiguous across platform, account, conversation, and message. */
export function platformMessageKey(event) {
	return JSON.stringify([event.pluginId, event.accountId, event.conversationId, event.messageId]);
}

/** Starts only after explicit approval. Plugin code runs with this process's permissions. */
export async function startPlatformPlugin({ inspected, approved, accountId, allowList, config, onMessage }) {
	if (approved !== true) throw new Error('explicit approval required');
	if (!inspected || !ID.test(inspected.id ?? '') || !identifier(accountId)) throw new Error('invalid plugin or account');
	if (!Array.isArray(allowList) || !allowList.every(identifier) || typeof onMessage !== 'function') throw new Error('invalid authorization');
	// Reinspect immediately before execution. This guards accidental changes, not malicious code or filesystem races.
	const checked = await inspectPlatformPlugin(inspected.root);
	if (checked.id !== inspected.id || checked.entry !== inspected.entry || checked.version !== inspected.version) throw new Error('plugin changed after inspection');
	const allowed = new Set(allowList);
	const observedTargets = new Set();
	let active = false;
	const mod = await import(pathToFileURL(checked.entry).href);
	if (typeof mod.createPlugin !== 'function') throw new Error('missing createPlugin');
	const plugin = await mod.createPlugin({ config, accountId, onMessage: async (raw) => {
		if (!active) return false;
		const event = normalizePlatformEvent(checked.id, accountId, raw);
		if (!event || !allowed.has(event.userId)) return false;
		observedTargets.add(JSON.stringify([event.userId, event.conversationId]));
		if (observedTargets.size > 2048) observedTargets.delete(observedTargets.values().next().value);
		await onMessage(event);
		return true;
	} });
	if (!plugin || typeof plugin.start !== 'function' || typeof plugin.stop !== 'function' || typeof plugin.sendText !== 'function') throw new Error('incomplete plugin interface');
	try {
		await plugin.start();
		active = true;
	} catch (error) {
		active = false;
		try { await plugin.stop(); } catch { /* preserve the startup error */ }
		throw error;
	}
	return {
		async stop() { active = false; await plugin.stop(); },
		async sendText(target, text) {
			if (!active || !target || target.accountId !== accountId || !identifier(target.userId) || !identifier(target.conversationId) || !allowed.has(target.userId) || !observedTargets.has(JSON.stringify([target.userId, target.conversationId]))) throw new Error('unauthorized target');
			if (typeof text !== 'string' || !text.trim() || text.length > 16000) throw new Error('invalid text');
			return await plugin.sendText({ accountId, userId: target.userId, conversationId: target.conversationId }, text);
		}
	};
}
