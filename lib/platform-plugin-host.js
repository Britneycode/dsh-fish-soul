// Experimental local, explicitly trusted, mock-only platform loader. Not a sandbox.
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MockPlatform } from './platform-mock.js';

export class PlatformPluginHost {
 constructor(gateway, config = {}) {
  this.gateway = gateway;
  this.config = config ?? {};
  this.closed = false;
  this.plugin = null;
  this.bridge = null;
 }

 async start() {
  if (this.config.enabled !== true || this.closed) return false;
  const { path, allow } = this.config;
  if (typeof path !== 'string' || !isAbsolute(path) || !/\.(?:mjs|js)$/.test(path) || !Array.isArray(allow)) throw new TypeError('invalid local plugin configuration');
  // Validate the allowlist before executing even explicitly enabled plugin code.
  const bridge = new MockPlatform(this.gateway, allow, async (message) => this.plugin.sendText(message));
  const module = await import(pathToFileURL(path).href);
  if (this.closed) return false;
  if (module.apiVersion !== 1 || typeof module.createPlugin !== 'function') throw new TypeError('unsupported plugin contract');
  const plugin = await module.createPlugin();
  if (!plugin || ['start', 'stop', 'sendText'].some((name) => typeof plugin[name] !== 'function')) throw new TypeError('invalid plugin');
  if (this.closed) { await plugin.stop(); return false; }
  this.plugin = plugin;
  this.bridge = bridge;
  try {
   let ready = false;
   bridge.start();
   await plugin.start({ onMessage: (event) => ready && !this.closed ? bridge.receive(event) : false });
   if (this.closed) { await plugin.stop(); return false; }
   ready = true;
   return true;
  } catch (error) {
   bridge.stop();
   this.plugin = null;
   this.bridge = null;
   try { await plugin.stop(); } catch { /* keep original error */ }
   throw error;
  }
 }

 async stop() {
  if (this.closed) return;
  this.closed = true;
  this.bridge?.stop();
  const plugin = this.plugin;
  this.bridge = null;
  this.plugin = null;
  try { await plugin?.stop(); } catch { /* already disabled; no retry */ }
 }
}
