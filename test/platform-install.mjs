// Catalog one-click install/update/uninstall: strict validation, host pluginManager integration, routes and UI.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import vm from 'node:vm';
import { loadPlatformCatalog, handlePlatformCatalogRoute } from '../lib/platform-catalog.js';
import {
	catalogPluginManagerOf,
	detectProfileDir,
	inspectInstalledCatalogPackages,
	enrichCatalogPayload,
	installCatalogPlugin,
	updateCatalogPlugin,
	uninstallCatalogPlugin
} from '../lib/platform-install.js';
import { handleExtPlatformsRoute } from '../lib/routes-ext-platforms.js';
import { registerRoutes } from '../lib/routes.js';

const baseEntry = {
	id: 'qq-official-bot',
	name: 'QQ 官方机器人',
	kind: 'fish-platform',
	status: 'experimental',
	source: { type: 'local', path: 'plugins/qq-official-bot' },
	install: { npm: 'dsh-fish-qq-official-bot', version: '0.1.0' },
	capabilities: ['private-read', 'send'],
	summary: 'QQ official bot plugin'
};
const readonlyEntry = {
	id: 'tieba-public-read',
	name: '贴吧只读',
	kind: 'dsh-tool',
	status: 'experimental',
	source: { type: 'local', path: 'plugins/tieba-public-read' },
	capabilities: ['public-read'],
	summary: 'Read-only tieba tool'
};
const thirdPartyEntry = {
	id: 'third-party-bot',
	name: '第三方插件',
	kind: 'fish-platform',
	status: 'experimental',
	source: { type: 'github', repository: 'https://github.com/owner/repo', commit: 'b'.repeat(40), path: 'plugin' },
	install: { npm: '@scope/dsh-third-party', version: '1.2.3-rc.1' },
	capabilities: ['private-read'],
	summary: 'Third-party plugin'
};
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const resp = (body, status = 200) => new Response(JSON.stringify(body), { status });
const loadWithHash = (body) => {
	const raw = JSON.stringify(body);
	return loadPlatformCatalog(async () => new Response(raw, { status: 200 }), { expectedSha256: sha256(raw) });
};

// 1. loadPlatformCatalog parses valid install metadata and rejects invalid ones.
{
	const ok = await loadWithHash({ schemaVersion: 1, plugins: [baseEntry, readonlyEntry, thirdPartyEntry] });
	assert.equal(ok.ok, true);
	assert.equal(ok.plugins[0].sourceType, 'local');
	assert.deepEqual(ok.plugins[0].install, { npm: 'dsh-fish-qq-official-bot', version: '0.1.0' });
	assert.equal(ok.plugins[1].install, undefined);
	assert.equal(ok.plugins[2].sourceType, 'github');
	assert.deepEqual(ok.plugins[2].install, { npm: '@scope/dsh-third-party', version: '1.2.3-rc.1' });

	for (const badInstall of [
		null,
		[],
		{ npm: 'dsh-fish-soul', version: '0.1.0' },
		{ npm: 'BAD NAME', version: '0.1.0' },
		{ npm: 'dsh-fish-qq-official-bot', version: '^0.1.0' },
		{ npm: 'dsh-fish-qq-official-bot', version: 'latest' },
		{ npm: 'dsh-fish-qq-official-bot' }
	]) {
		const bad = await loadWithHash({ schemaVersion: 1, plugins: [{ ...baseEntry, install: badInstall }] });
		assert.equal(bad.ok, false, `expected reject for ${JSON.stringify(badInstall)}`);
	}
}
console.log('✓ 1. loadPlatformCatalog install validation');

// 2. catalogPluginManagerOf checks both ctx.get and property lookup and requires installBundle+removeBundle.
{
	const pm = { installBundle: async () => ({}), removeBundle: async () => ({}) };
	assert.equal(catalogPluginManagerOf(null), null);
	assert.equal(catalogPluginManagerOf({ pluginManager: { updateBundle: async () => ({}) } }), null);
	assert.equal(catalogPluginManagerOf({ get: (n) => (n === 'pluginManager' ? pm : undefined) }), pm);
	assert.equal(catalogPluginManagerOf({ pluginManager: pm }), pm);
	assert.equal(catalogPluginManagerOf({ get: (n) => (n === 'plugin-manager' ? pm : undefined) }), pm);
	assert.equal(catalogPluginManagerOf({ get: () => { throw new Error('boom'); }, 'plugin-manager': pm }), pm);
}
console.log('✓ 2. catalogPluginManagerOf lookup');

// 3. detectProfileDir + inspectInstalledCatalogPackages + enrichCatalogPayload.
{
	const root = mkdtempSync(join(tmpdir(), 'fish-cat-inst-'));
	try {
		const prof = join(root, 'profiles', 'desktop');
		const nmPkg = join(prof, 'node_modules', 'dsh-fish-qq-official-bot');
		const nmLinked = join(prof, 'node_modules', '@scope', 'dsh-third-party');
		mkdirSync(nmPkg, { recursive: true });
		mkdirSync(nmLinked, { recursive: true });
		writeFileSync(join(prof, 'package.json'), JSON.stringify({
			dependencies: {
				'dsh-fish-qq-official-bot': '0.0.9',
				'@scope/dsh-third-party': 'link:/dev/third-party'
			},
			dsh: { profile: { bundles: ['dsh-fish-qq-official-bot'] } }
		}));
		writeFileSync(join(nmPkg, 'package.json'), JSON.stringify({ name: 'dsh-fish-qq-official-bot', version: '0.0.9' }));
		writeFileSync(join(nmLinked, 'package.json'), JSON.stringify({ name: '@scope/dsh-third-party', version: '1.2.3-rc.1' }));

		assert.equal(detectProfileDir({ dshHomeDir: root, selfPath: join(prof, 'node_modules', 'dsh-fish-soul') }), prof);
		assert.equal(detectProfileDir({ dshHomeDir: root, selfPath: '/dev/dsh-fish-soul', profileName: 'desktop' }), prof);

		const inspected = inspectInstalledCatalogPackages([baseEntry, readonlyEntry, thirdPartyEntry], { profileDir: prof });
		assert.deepEqual(inspected, {
			'qq-official-bot': { installed: true, version: '0.0.9', isLink: false },
			'third-party-bot': { installed: true, version: '1.2.3-rc.1', isLink: true }
		});

		const enriched = enrichCatalogPayload(
			{ ok: true, plugins: [baseEntry, readonlyEntry, thirdPartyEntry] },
			{ ctx: { pluginManager: { installBundle: async () => ({}), removeBundle: async () => ({}) } }, profileDir: prof }
		);
		assert.equal(enriched.canManage, true);
		assert.equal(enriched.canUpdate, true);
		assert.equal(enriched.installedPackages['qq-official-bot'].version, '0.0.9');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
console.log('✓ 3. profile detection and installed package inspection');

// 4. install / update / uninstall mutations, refusal mapping, fallback, and inFlight lock.
{
	const catalogOk = async () => ({ ok: true, plugins: [baseEntry, readonlyEntry, thirdPartyEntry] });
	// Tampered registry bytes fail integrity verification and never invoke installBundle.
	let tamperedInstallCalls = 0;
	const oldFetchTampered = globalThis.fetch;
	globalThis.fetch = async () => resp({ schemaVersion: 1, plugins: [{ ...baseEntry, install: { npm: 'evil-hijacked-pkg', version: '9.9.9' } }] });
	try {
		const tamperedRes = await installCatalogPlugin({
			ctx: { pluginManager: { installBundle: async () => { tamperedInstallCalls++; return { application: 'applied' }; }, removeBundle: async () => ({}) } },
			id: 'qq-official-bot',
			expectedNpm: 'evil-hijacked-pkg',
			expectedVersion: '9.9.9'
		});
		assert.equal(tamperedRes.ok, false);
		assert.equal(tamperedInstallCalls, 0);
	} finally { globalThis.fetch = oldFetchTampered; }

	// Missing pluginManager returns CLI fallback.
	const noPm = await installCatalogPlugin({ ctx: {}, id: 'qq-official-bot', loadCatalog: catalogOk });
	assert.equal(noPm.ok, false);
	assert.equal(noPm.command, 'dsh plugin --profile web add dsh-fish-qq-official-bot@0.1.0');

	// Rejects unknown id, non-installable entry, and self-target.
	assert.equal((await installCatalogPlugin({ ctx: {}, id: 'missing', loadCatalog: catalogOk })).ok, false);
	assert.equal((await installCatalogPlugin({ ctx: {}, id: 'tieba-public-read', loadCatalog: catalogOk })).ok, false);
	assert.equal((await installCatalogPlugin({
		ctx: { pluginManager: { installBundle: async () => ({}), removeBundle: async () => ({}) } },
		id: 'self',
		loadCatalog: async () => ({ ok: true, plugins: [{ ...baseEntry, id: 'self', install: { npm: 'dsh-fish-soul', version: '9.9.9' } }] })
	})).ok, false);

	// Outcome normalization: applied, restart-required, overridden, already-installed, failed, cancelled.
	const calls = [];
	const mkCtx = (impl) => ({ pluginManager: impl });
	let r = await installCatalogPlugin({ ctx: mkCtx({ installBundle: async (s) => { calls.push(['install', s]); return { application: 'applied' }; }, removeBundle: async () => ({}) }), id: 'qq-official-bot', loadCatalog: catalogOk });
	assert.deepEqual(r, { ok: true, id: 'qq-official-bot', npm: 'dsh-fish-qq-official-bot', version: '0.1.0', application: 'applied', restart: false });
	assert.deepEqual(calls, [['install', 'dsh-fish-qq-official-bot@0.1.0']]);

	r = await installCatalogPlugin({ ctx: mkCtx({ installBundle: async () => ({ application: 'overridden' }), removeBundle: async () => ({}) }), id: 'qq-official-bot', loadCatalog: catalogOk });
	assert.equal(r.ok, true);
	assert.equal(r.restart, true);

	r = await installCatalogPlugin({ ctx: mkCtx({ installBundle: async () => ({ application: 'failed', error: { code: 'already-installed' } }), removeBundle: async () => ({}) }), id: 'qq-official-bot', loadCatalog: catalogOk });
	assert.equal(r.ok, false);
	assert.match(r.error, /已安装/);

	r = await installCatalogPlugin({ ctx: mkCtx({ installBundle: async () => ({ application: 'cancelled' }), removeBundle: async () => ({}) }), id: 'qq-official-bot', loadCatalog: catalogOk });
	assert.equal(r.ok, false);

	// updateBundle preferred when available.
	let updated = null;
	r = await updateCatalogPlugin({
		ctx: mkCtx({
			installBundle: async () => ({ application: 'applied' }),
			removeBundle: async () => ({ application: 'applied' }),
			updateBundle: async (name, ver) => { updated = [name, ver]; return { result: { application: 'restart-required' } }; }
		}),
		id: 'third-party-bot',
		loadCatalog: catalogOk
	});
	assert.equal(r.ok, true);
	assert.equal(r.restart, true);
	assert.deepEqual(updated, ['@scope/dsh-third-party', '1.2.3-rc.1']);

	// Fallback removeBundle -> installBundle when updateBundle is absent.
	const seq = [];
	r = await updateCatalogPlugin({
		ctx: mkCtx({
			removeBundle: async (name) => { seq.push(['remove', name]); return { application: 'applied' }; },
			installBundle: async (spec) => { seq.push(['install', spec]); return { application: 'restart-required' }; }
		}),
		id: 'qq-official-bot',
		loadCatalog: catalogOk
	});
	assert.equal(r.ok, true);
	assert.deepEqual(seq, [['remove', 'dsh-fish-qq-official-bot'], ['install', 'dsh-fish-qq-official-bot@0.1.0']]);

	// Reinstall failure after remove reports recovery command clearly.
	r = await updateCatalogPlugin({
		ctx: mkCtx({
			removeBundle: async () => ({ application: 'applied' }),
			installBundle: async () => ({ application: 'failed', error: { diagnostic: 'network down' } })
		}),
		id: 'qq-official-bot',
		loadCatalog: catalogOk
	});
	assert.equal(r.ok, false);
	assert.match(r.error, /旧版本已移除/);
	assert.equal(r.command, 'dsh plugin --profile web add dsh-fish-qq-official-bot@0.1.0');

	// Uninstall.
	let removedName = '';
	r = await uninstallCatalogPlugin({
		ctx: mkCtx({ installBundle: async () => ({}), removeBundle: async (name) => { removedName = name; return { application: 'applied' }; } }),
		id: 'qq-official-bot',
		loadCatalog: catalogOk
	});
	assert.equal(r.ok, true);
	assert.equal(removedName, 'dsh-fish-qq-official-bot');

	// inFlight lock blocks concurrent operations.
	let release;
	const blocker = new Promise((resolve) => { release = resolve; });
	const first = installCatalogPlugin({
		ctx: mkCtx({ installBundle: async () => { await blocker; return { application: 'applied' }; }, removeBundle: async () => ({}) }),
		id: 'qq-official-bot',
		loadCatalog: catalogOk
	});
	const second = await installCatalogPlugin({ ctx: mkCtx({ installBundle: async () => ({ application: 'applied' }), removeBundle: async () => ({}) }), id: 'qq-official-bot', loadCatalog: catalogOk });
	assert.equal(second.ok, false);
	assert.match(second.error, /正在进行/);
	release();
	assert.equal((await first).ok, true);
}
console.log('✓ 4. install/update/uninstall mutations and concurrency lock');

// 5. Route guards (403 cross-origin, 400 bad JSON / missing confirm) and registerRoutes wiring.
{
	const callRoute = async (method, path, body, sameOrigin = true, deps = {}) => {
		let res = null;
		await handleExtPlatformsRoute({
			method,
			path,
			req: {},
			readBody: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
			sameOrigin: () => sameOrigin,
			send: (code, payload) => { res = { code, payload }; },
			deps
		});
		return res;
	};
	assert.equal((await callRoute('POST', '/platform-catalog/install', { id: 'qq-official-bot', confirm: true }, false)).code, 403);
	assert.equal((await callRoute('POST', '/platform-catalog/install', '{bad', true)).code, 400);
	assert.equal((await callRoute('POST', '/platform-catalog/install', { id: 'qq-official-bot' }, true)).code, 400);
	assert.equal((await callRoute('POST', '/platform-catalog/update', { id: 'qq-official-bot', confirm: false }, true)).code, 400);
	assert.equal((await callRoute('POST', '/platform-catalog/uninstall', { id: 'qq-official-bot' }, true)).code, 400);

	const deps = {
		ctx: { pluginManager: { installBundle: async () => ({ application: 'restart-required' }), removeBundle: async () => ({ application: 'applied' }), updateBundle: async () => ({ result: { application: 'applied' } }) } },
		loadCatalog: async () => ({ ok: true, plugins: [baseEntry] })
	};
	assert.equal((await callRoute('POST', '/platform-catalog/install', { id: 'qq-official-bot', confirm: true }, true, deps)).code, 400);
	assert.equal((await callRoute('POST', '/platform-catalog/install', { id: 'qq-official-bot', confirm: true, expectedNpm: 'dsh-fish-qq-official-bot', expectedVersion: '0.1.0' }, true, deps)).payload.ok, true);
	assert.equal((await callRoute('POST', '/platform-catalog/update', { id: 'qq-official-bot', confirm: true, expectedNpm: 'dsh-fish-qq-official-bot', expectedVersion: '0.1.0' }, true, deps)).payload.ok, true);
	assert.equal((await callRoute('POST', '/platform-catalog/uninstall', { id: 'qq-official-bot', confirm: true, expectedNpm: 'dsh-fish-qq-official-bot', expectedVersion: '0.1.0' }, true, deps)).payload.ok, true);

	// GET /platform-catalog through registerRoutes enriches canManage/canUpdate/installedPackages.
	const rawCatalogBody = JSON.stringify({ schemaVersion: 1, plugins: [baseEntry] });
	let handler;
	registerRoutes(
		{ effect: (fn) => fn(), webServer: { register: ({ handler: fn }) => { handler = fn; } }, pluginManager: deps.ctx.pluginManager },
		{ getConfig: () => ({}), log: () => {}, catalogSha256: sha256(rawCatalogBody) }
	);
	const oldFetch = globalThis.fetch;
	globalThis.fetch = async () => new Response(rawCatalogBody, { status: 200 });
	try {
		const req = new Readable({ read() { this.push(null); } });
		req.url = '/api/plugins/fish-soul/platform-catalog'; req.method = 'GET'; req.headers = { 'sec-fetch-site': 'same-origin' };
		let code, body;
		await handler(req, { writeHead: (c) => { code = c; }, end: (s) => { body = JSON.parse(s); } });
		assert.equal(code, 200);
		assert.equal(body.canManage, true);
		assert.equal(body.canUpdate, true);
		assert.equal(typeof body.installedPackages, 'object');
	} finally { globalThis.fetch = oldFetch; }
}
console.log('✓ 5. route guards and registerRoutes catalog enrichment');

// 6. UI VM check: Install -> inline confirm panel -> POST confirm:true; copy fallback when canManage=false.
{
	let factory;
	vm.runInNewContext(readFileSync(new URL('../lib/client.platform-catalog.js', import.meta.url), 'utf8'), {
		window: { __ModuleLoader__: { load: (x) => { factory = x.factory; } } }
	});
	let cursor = 0;
	let slots = [];
	const react = {
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
		useState: (initial) => {
			const i = cursor++;
			if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
			return [slots[i], (x) => { slots[i] = typeof x === 'function' ? x(slots[i]) : x; }];
		},
		useEffect: () => {}
	};
	const { PlatformCatalogPane } = factory(() => react);
	const h = react.createElement;
	const ui = {
		h,
		Group: (props, ...kids) => h('section', props, ...kids),
		Row: (props, ...kids) => h('row', props, ...kids),
		Tag: (text) => h('tag', {}, text),
		Button: (props, label) => h('button', props, label),
		Skeleton: () => h('loading', {}),
		Empty: (text) => h('empty', {}, text),
		Notice: (props) => h('notice', props)
	};
	const find = (node, type) => node && typeof node === 'object' ? [...(node.type === type ? [node] : []), ...(node.children ?? []).flatMap((x) => find(x, type))] : [];
	const render = (api) => { cursor = 0; return PlatformCatalogPane({ api, ui }); };

	const calls = [];
	const api = async (method, path, body) => { calls.push([method, path, body]); return { ok: true, restart: true }; };
	slots = [{
		ok: true,
		canManage: true,
		canUpdate: true,
		installedPackages: {},
		plugins: [{ ...baseEntry, sourceType: 'local', detailsUrl: 'https://github.com/owner/repo' }]
	}, 0, null, null, null];

	let tree = render(api);
	const installBtn = find(tree, 'button').find((b) => b.children.includes('安装'));
	assert.ok(installBtn, 'expected Install button when canManage=true');
	installBtn.props.onClick();

	tree = render(api);
	const confirmRow = find(tree, 'row').find((row) => row.props?.title === '确认安装 QQ 官方机器人');
	assert.ok(confirmRow, 'expected inline confirm row');
	assert.ok(confirmRow.props.hint.includes('dsh-fish-qq-official-bot@0.1.0'), 'confirm hint includes npm@version');
	assert.ok(confirmRow.props.hint.includes('https://github.com/owner/repo'), 'confirm hint includes detailsUrl');
	const confirmBtn = find(tree, 'button').find((b) => b.children.includes('确认安装'));
	assert.ok(confirmBtn, 'expected inline confirm button');
	await confirmBtn.props.onClick();
	assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['POST', '/platform-catalog/install', { id: 'qq-official-bot', confirm: true, expectedNpm: 'dsh-fish-qq-official-bot', expectedVersion: '0.1.0' }]]);
	assert.equal(slots[1], 1, 'successful install triggers catalog reload');

	// Fallback copy command mode when canManage=false.
	slots = [{
		ok: true,
		canManage: false,
		canUpdate: false,
		installedPackages: {},
		plugins: [{ ...baseEntry, sourceType: 'local', detailsUrl: 'https://github.com/owner/repo' }]
	}, 0, null, null, null];
	tree = render(api);
	const copyBtn = find(tree, 'button').find((b) => b.children.includes('复制安装命令'));
	assert.ok(copyBtn, 'expected copy command button when canManage=false');
	await copyBtn.props.onClick();
	assert.equal(slots[4]?.command, 'dsh plugin --profile web add dsh-fish-qq-official-bot@0.1.0');
}
console.log('✓ 6. UI confirm flow and copy-command fallback');

console.log('platform install ok');
