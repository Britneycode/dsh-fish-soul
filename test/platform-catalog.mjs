// Read-only catalog: bounded fixed-source fetch, validation, route wiring and UI states.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import vm from 'node:vm';
import { REGISTRY_COMMIT, REGISTRY_SHA256, loadPlatformCatalog, handlePlatformCatalogRoute } from '../lib/platform-catalog.js';
import { registerRoutes } from '../lib/routes.js';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const entry = { id: 'example', name: '示例', kind: 'fish-platform', status: 'experimental', source: { type: 'local', path: 'plugins/example' }, capabilities: ['public-read'], summary: '只读示例' };
const registry = (plugins = [entry]) => ({ schemaVersion: 1, plugins });
const toRaw = (body) => (typeof body === 'string' ? body : JSON.stringify(body));
const reply = (body, status = 200) => new Response(toRaw(body), { status });
const loadWithHash = (body, status = 200) => {
 const raw = toRaw(body);
 return loadPlatformCatalog(async () => reply(raw, status), { expectedSha256: sha256(raw) });
};
let call;
const defaultRaw = toRaw(registry());
const defaultHash = sha256(defaultRaw);
const fetchImpl = async (url, init) => { call = { url, init }; return reply(defaultRaw); };
let result = await loadPlatformCatalog(fetchImpl, { expectedSha256: defaultHash });
assert.equal(result.ok, true);
assert.match(REGISTRY_COMMIT, /^[0-9a-f]{40}$/u);
assert.match(REGISTRY_SHA256, /^[0-9a-f]{64}$/u);
assert.equal(call.url, `https://raw.githubusercontent.com/Britneycode/dsh-fish-soul-platforms/${REGISTRY_COMMIT}/registry.json`);
assert.doesNotMatch(call.url, /\/main\//);
assert.equal(call.init.redirect, 'error'); assert.equal(call.init.credentials, 'omit'); assert.ok(call.init.signal);
assert.equal(result.plugins[0].detailsUrl, `https://github.com/Britneycode/dsh-fish-soul-platforms/tree/${REGISTRY_COMMIT}/plugins/example`);
const sha = 'a'.repeat(40);
result = await loadWithHash(registry([{ ...entry, source: { type: 'github', repository: 'https://github.com/owner/project', commit: sha, path: 'plugin' } }]));
assert.equal(result.plugins[0].detailsUrl, `https://github.com/owner/project/tree/${sha}/plugin`);
for (const data of [
 { schemaVersion: 2, plugins: [] },
 registry([entry, entry]),
 registry([{ ...entry, source: { type: 'local', path: 'plugins/../secret' } }]),
 registry([{ ...entry, source: { type: 'github', repository: 'https://github.com.evil.test/owner/repo', commit: sha, path: 'plugin' } }]),
 registry([{ ...entry, kind: 'unknown' }]),
 registry([{ ...entry, summary: 'bad\ntext' }]),
 registry(Array.from({ length: 201 }, (_, i) => ({ ...entry, id: `example-${i}` })))
]) assert.equal((await loadWithHash(data)).ok, false);
assert.equal((await loadWithHash('{bad')).ok, false);
assert.equal((await loadWithHash('no', 500)).ok, false);
assert.equal((await loadWithHash('x'.repeat(256 * 1024 + 1))).ok, false);
// Integrity checks: tampered payload under default pinned SHA-256 and invalid expectedSha256 are rejected.
const tampered = toRaw(registry([{ ...entry, install: { npm: 'evil-pkg', version: '1.0.0' } }]));
assert.equal((await loadPlatformCatalog(async () => reply(tampered))).ok, false);
for (const badHash of ['', null, 'abc', '0'.repeat(63), 'Z'.repeat(64)]) {
 assert.equal((await loadPlatformCatalog(async () => reply(defaultRaw), { expectedSha256: badHash })).ok, false);
}
const bad = await loadPlatformCatalog(async () => { throw new Error('secret connection details'); }, { expectedSha256: defaultHash });
assert.equal(bad.ok, false); assert.doesNotMatch(bad.error, /secret/);
// #490：失败时带出可用于排查的原因，但不透传底层错误原文（可能含地址/凭据）。
assert.match(bad.reason, /raw.githubusercontent.com/);
assert.doesNotMatch(bad.reason, /secret/);
assert.match((await loadWithHash('no', 500)).reason, /HTTP 500/);
assert.match((await loadPlatformCatalog(async () => { const e = new Error('timeout'); e.name = 'TimeoutError'; throw e; }, { expectedSha256: defaultHash })).reason, /超时/);
assert.match((await loadWithHash('{bad')).reason, /格式不符合预期/);
assert.match((await loadPlatformCatalog(async () => reply(tampered), { expectedSha256: defaultHash })).reason, /校验值不一致/);
assert.deepEqual(await loadWithHash(registry([])), { ok: true, plugins: [] });

// #490：主源不可达时自动走 api.github.com contents API 备用源（同一 commit、同一 SHA-256 校验，不降级）。
{
 let calls = [];
 const fallbackFetch = async (url, init) => { calls.push({ url, init }); if (calls.length === 1) throw new Error('reset'); return reply(defaultRaw); };
 const r = await loadPlatformCatalog(fallbackFetch, { expectedSha256: defaultHash });
 assert.equal(r.ok, true, '主源挂掉时备用源要能兜底');
 assert.equal(r.via, 'api.github.com');
 assert.equal(r.plugins[0].id, 'example');
 assert.equal(calls.length, 2);
 assert.equal(calls[0].url, `https://raw.githubusercontent.com/Britneycode/dsh-fish-soul-platforms/${REGISTRY_COMMIT}/registry.json`);
 assert.equal(calls[1].url, `https://api.github.com/repos/Britneycode/dsh-fish-soul-platforms/contents/registry.json?ref=${REGISTRY_COMMIT}`);
 assert.equal(calls[1].init.headers.accept, 'application/vnd.github.raw+json');
 assert.equal(calls[1].init.redirect, 'error'); assert.equal(calls[1].init.credentials, 'omit'); assert.ok(calls[1].init.signal);
}
// 备用源同样要过 256KB 上限与固定 SHA-256 校验，不能降级放行。
for (const body of [toRaw(registry([{ ...entry, id: 'other', install: { npm: 'evil-pkg', version: '1.0.0' } }])), 'x'.repeat(256 * 1024 + 1)]) {
 let n = 0;
 const r = await loadPlatformCatalog(async () => { n++; if (n === 1) return reply('no', 503); return reply(body); }, { expectedSha256: defaultHash });
 assert.equal(r.ok, false, '备用源内容不符合 pin/上限时必须拒绝');
 assert.match(r.reason, /^主源：/);assert.ok(r.reason.includes(String.fromCharCode(10) + '备用源：'));
}
// 主源成功时不带 via；两个源都失败时 reason 分两行分别报。
{
 const r = await loadPlatformCatalog(async () => reply(defaultRaw), { expectedSha256: defaultHash });
 assert.equal(r.via, undefined, '主源成功不需要备用源标记');
 let n = 0;
 const both = await loadPlatformCatalog(async () => { n++; throw new Error('secret detail'); }, { expectedSha256: defaultHash });
 assert.equal(both.ok, false); assert.equal(n, 2);
 const lines = both.reason.split(String.fromCharCode(10));
 assert.equal(lines.length, 2, '两个源的原因各占一行');
 assert.match(lines[0], /^主源：无法连接 raw.githubusercontent.com/);
 assert.match(lines[1], /^备用源：无法连接 api.github.com/);
 assert.doesNotMatch(both.reason, /secret detail/);
}

// Unrelated paths are not claimed; forbidden requests never reach the fetch layer.
assert.equal(await handlePlatformCatalogRoute({ method: 'POST', path: '/platform-catalog' }), false);
let denied;
assert.equal(await handlePlatformCatalogRoute({ method: 'GET', path: '/platform-catalog', req: {}, sameOrigin: () => false, send: (code) => { denied = code; } }), true);
assert.equal(denied, 403);

// 路由默认取数已是「代理感知」版本：这条接线测试打桩的是 globalThis.fetch，
// 本机开着 Windows 系统代理时不钉住 NO_PROXY，请求会真走代理、桩收不到调用。
process.env.NO_PROXY = '*';
// Real registerRoutes dispatch: same-origin guard runs before network, query cannot select a URL.
let handler;
registerRoutes({ effect: (fn) => fn(), webServer: { register: ({ handler: fn }) => { handler = fn; } } }, { getConfig: () => ({}), log: () => {}, catalogSha256: defaultHash });
const oldFetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = async (url, init) => { requests++; return fetchImpl(url, init); };
async function invoke(headers = {}, query = '') {
 const req = new Readable({ read() { this.push(null); } });
 req.url = `/api/plugins/fish-soul/platform-catalog${query}`; req.method = 'GET'; req.headers = headers;
 let code, body;
 await handler(req, { writeHead: (c) => { code = c; }, end: (s) => { body = JSON.parse(s); } });
 return { code, body };
}
try {
 assert.equal((await invoke({ 'sec-fetch-site': 'cross-site' })).code, 403);
 assert.equal(requests, 0);
 const r = await invoke({ 'sec-fetch-site': 'same-origin' }, `?url=http://127.0.0.1/&sha256=${'f'.repeat(64)}`);
 assert.equal(r.code, 200); assert.equal(r.body.plugins[0].id, 'example');
 assert.equal(requests, 1); assert.equal(call.url, `https://raw.githubusercontent.com/Britneycode/dsh-fish-soul-platforms/${REGISTRY_COMMIT}/registry.json`);
} finally { globalThis.fetch = oldFetch; }

// Render the actual lazy chunk with stateful hooks. Check loading, results, empty and retry.
let factory;
vm.runInNewContext(readFileSync(new URL('../lib/client.platform-catalog.js', import.meta.url), 'utf8'), { window: { __ModuleLoader__: { load: (x) => { factory = x.factory; } } } });
let cursor = 0, slots = [], effect;
const react = {
 createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
 useState: (initial) => { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], (x) => { slots[i] = typeof x === 'function' ? x(slots[i]) : x; }]; },
 useEffect: (fn) => { effect = fn; }
};
const { PlatformCatalogPane } = factory(() => react);
const h = react.createElement;
const ui = { h, Group: (props, ...kids) => h('section', props, props.aside ?? null, ...kids), Row: (props, ...kids) => h('row', props, ...kids), Tag: (text) => h('tag', {}, text), Button: (props, label) => h('button', props, label), Skeleton: () => h('loading', {}), Empty: (text) => h('empty', {}, text), Notice: (props) => h('notice', props) };
const find = (node, type) => node && typeof node === 'object' ? [ ...(node.type === type ? [node] : []), ...(node.children ?? []).flatMap((x) => find(x, type)) ] : [];
const render = (api) => { cursor = 0; return PlatformCatalogPane({ api, ui }); };
let apiCalls = 0;
const okApi = async (method, path) => { apiCalls++; assert.equal(method, 'GET'); assert.equal(path, '/platform-catalog'); return { ok: true, plugins: [{ ...entry, detailsUrl: 'https://github.com/owner/repo' }] }; };
let tree = render(okApi); assert.equal(find(tree, 'loading').length, 1);
effect(); await new Promise((resolve) => setImmediate(resolve));
tree = render(okApi); assert.equal(find(tree, 'a')[0].props.href, 'https://github.com/owner/repo'); assert.equal(find(tree, 'a')[0].props.rel, 'noopener noreferrer'); assert.equal(apiCalls, 1);
slots[0] = { ok: true, plugins: [] }; tree = render(okApi); assert.equal(find(tree, 'empty').length, 1);
slots[0] = { ok: true, plugins: [{ ...entry, detailsUrl: 'https://github.com/owner/repo' }], via: 'api.github.com' }; tree = render(okApi);
assert.ok(find(tree, 'tag').some((t) => t.children.includes('备用源')), '备用源兜底成功时显示「备用源」灰标');
slots[0] = { ok: true, plugins: [{ ...entry, detailsUrl: 'https://github.com/owner/repo' }] }; tree = render(okApi);
assert.ok(!find(tree, 'tag').some((t) => t.children.includes('备用源')), '主源成功不显示备用源标签');
slots[0] = { ok: false, error: 'offline' }; tree = render(okApi); assert.equal(find(tree, 'notice')[0].props.desc, 'offline');
slots[0] = { ok: false, error: 'offline', reason: '主源：目录服务器返回 HTTP 503' }; tree = render(okApi); assert.equal(find(tree, 'notice')[0].props.desc, 'offline' + String.fromCharCode(10) + '主源：目录服务器返回 HTTP 503');
find(tree, 'notice')[0].props.onRetry(); assert.equal(slots[1], 1);
assert.match(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), /subtab === "platform-catalog"/);
console.log('platform catalog: validation, bounded fetch, route and UI passed');
