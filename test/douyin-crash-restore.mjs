// 抖音专用浏览器的 profile 里残留 `profile.exit_type: "Crashed"` 时（上次被 taskkill 强杀），
// 下次启动 Chromium 会弹「要恢复页面吗」气泡。启动前必须把这个标记清掉（exit_type → Normal）。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpHome } from './_tmp.mjs';
import { cleanLocks, cleanProfileCache } from '../lib/channels/vendor/douyin-bridge/browser.mjs';
import { openDatabase } from '../lib/db.js';
import { DouyinHost } from '../lib/channels/douyin-host.js';

const ok = (name) => console.log('✓', name);

const home = tmpHome('dsh-crash-restore-');
const profile = join(home, 'chrome');

// ── ① 残留「Crashed」标记 + Singleton 锁：清理后标记变 Normal、锁被删 ──
mkdirSync(join(profile, 'Default'), { recursive: true });
writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({
	profile: { exit_type: 'Crashed' },
	safebrowsing: { enabled: true }
}));
writeFileSync(join(profile, 'SingletonLock'), 'host-1234');

cleanLocks(profile);

const p1 = JSON.parse(String((await import('node:fs')).readFileSync(join(profile, 'Default', 'Preferences'))));
assert.equal(p1.profile.exit_type, 'Normal', '残留 Crashed 标记必须改成 Normal，否则下次启动弹「要恢复页面吗」');
assert.equal(p1.safebrowsing.enabled, true, 'Preferences 里的其他字段必须原样保留');
assert.equal(existsSync(join(profile, 'SingletonLock')), false, 'Singleton 锁仍要清理（原有行为）');
ok('残留 Crashed → Normal，其他字段保留，Singleton 锁照删');

// ── ② 正常退出（exit_type 已是 Normal / 没有该字段）：不该被动 ──
writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({ profile: { exit_type: 'Normal' }, x: 1 }));
const before2 = String((await import('node:fs')).readFileSync(join(profile, 'Default', 'Preferences')));
cleanLocks(profile);
const after2 = String((await import('node:fs')).readFileSync(join(profile, 'Default', 'Preferences')));
assert.equal(after2, before2, 'exit_type 不是 Crashed 时 Preferences 一个字节都不该动');
ok('正常退出的 Preferences 原样不动');

// ── ③ 没有 Preferences（全新 profile）/ JSON 坏了：不报错、不造文件 ──
const empty = join(home, 'fresh-profile');
mkdirSync(empty, { recursive: true });
cleanLocks(empty); // 目录存在但没有 Default/Preferences
assert.equal(existsSync(join(empty, 'Default', 'Preferences')), false, '全新 profile 不该被造出 Preferences');

mkdirSync(join(home, 'broken', 'Default'), { recursive: true });
writeFileSync(join(home, 'broken', 'Default', 'Preferences'), '{ not json');
cleanLocks(join(home, 'broken')); // JSON 坏了也只能忽略，不能启动失败
ok('没有 Preferences / JSON 坏了都不报错');

// ── ④ cleanProfileCache：只清可丢弃缓存，保留 Cookies / Local Storage / IndexedDB 等登录态 ──
const cacheTestProfile = join(home, 'cache-clean-profile');
const disposableDirs = [
	join(cacheTestProfile, 'Default', 'Cache'),
	join(cacheTestProfile, 'Default', 'Code Cache'),
	join(cacheTestProfile, 'Default', 'GPUCache'),
	join(cacheTestProfile, 'Default', 'Service Worker', 'CacheStorage'),
	join(cacheTestProfile, 'Default', 'Service Worker', 'ScriptCache'),
	join(cacheTestProfile, 'GrShaderCache'),
	join(cacheTestProfile, 'optimization_guide_model_store'),
];
for (const d of disposableDirs) {
	mkdirSync(d, { recursive: true });
	writeFileSync(join(d, 'blob.bin'), 'cache');
}
writeFileSync(join(cacheTestProfile, 'BrowserMetrics-123.pma'), 'metrics');

const loginFiles = [
	join(cacheTestProfile, 'Default', 'Cookies'),
	join(cacheTestProfile, 'Default', 'Local Storage', 'CURRENT'),
	join(cacheTestProfile, 'Default', 'IndexedDB', 'db.log'),
	join(cacheTestProfile, 'Default', 'Preferences'),
	join(cacheTestProfile, 'Local State'),
];
for (const f of loginFiles) {
	mkdirSync(join(f, '..'), { recursive: true });
	writeFileSync(f, 'keep-me');
}

cleanProfileCache(cacheTestProfile);

for (const d of disposableDirs) {
	assert.equal(existsSync(d), false, `可重建缓存目录应被清理：${d}`);
}
assert.equal(existsSync(join(cacheTestProfile, 'BrowserMetrics-123.pma')), false, 'BrowserMetrics*.pma 应被清理');
for (const f of loginFiles) {
	assert.equal(existsSync(f), true, `登录态/站点存储必须保留：${f}`);
}
ok('cleanProfileCache 只删可丢弃缓存，保留 Cookies / Local Storage / IndexedDB / Preferences / Local State');

// ── ⑤ DouyinHost dispose() 竞态、排队 waiter 拒绝与生命周期定时器清理（纯 JS，不依赖 openssl/Chromium）──
{
	const prevDshHome = process.env.DSH_HOME;
	process.env.DSH_HOME = join(home, 'host-race-home');
	const hostDb = openDatabase();
	try {
		const pref = { browser: { kind: 'edge', customPath: '' }, window: 'background' };
		let releaseDetect;
		let launched = 0;
		const hRace = new DouyinHost({
			db: hostDb,
			port: 48991,
			getConfig: () => pref,
			detect: () => new Promise((r) => { releaseDetect = r; }),
			launch: async () => { launched++; throw new Error('不该被调用'); },
		});
		const startP = hRace.start({ resume: true });
		await new Promise((r) => setTimeout(r, 10));
		hRace.dispose();
		releaseDetect([{ kind: 'edge', name: 'Edge', path: 'C:\\fake\\msedge.exe' }]);
		assert.equal(await startP, false, 'dispose 后 start() 必须返回 false');
		assert.equal(launched, 0, 'detect() 期间 dispose() 后不能再调用 launch()');

		const hQueue = new DouyinHost({ db: hostDb, port: 48992, getConfig: () => pref });
		hQueue.tidyWindow = async () => false;
		let releaseFirst;
		const first = hQueue.exclusive('占位', () => new Promise((r) => { releaseFirst = r; }), { maxMs: 5000 });
		const waiter = hQueue.exclusive('排队', async () => 'ok', { maxMs: 5000 });
		const fakeBrowser = { sessionId: 's1', targetId: 't1', ready: true, isAlive: () => true, detach: () => {} };
		hQueue.browser = fakeBrowser;
		hQueue.state = 'running';
		hQueue.onEvent(fakeBrowser, { method: 'Target.targetDestroyed', params: { targetId: 't1' } });
		hQueue.onDead(fakeBrowser, 1);
		assert.ok(hQueue._eventTimer !== null && hQueue._deadTimer !== null, 'onEvent 与 onDead 应记录定时器');
		hQueue.dispose();
		assert.equal(hQueue.retryTimer, null);
		assert.equal(hQueue._eventTimer, null);
		assert.equal(hQueue._probeTimer, null);
		assert.equal(hQueue._deadTimer, null);
		await assert.rejects(waiter, /已停止/, 'dispose() 必须拒绝排队中的 exclusive() waiter');
		await assert.rejects(hQueue.exclusive('新任务', async () => 1), /已停止/, 'dispose() 后的 exclusive() 必须立即拒绝');
		releaseFirst();
		await first.catch(() => {});
	} finally {
		hostDb.close();
		if (prevDshHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prevDshHome;
	}
	ok('DouyinHost dispose() 竞态：中断 launch、拒绝排队 waiter、清理全部生命周期定时器');
}

console.log('douyin-crash-restore: 5 组全部通过');
