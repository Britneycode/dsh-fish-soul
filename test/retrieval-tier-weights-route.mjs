/**
 * 分层权重（#252 ③）的**接线**测试：走真实 registerRoutes，不是只测纯函数。
 *
 * 为什么必须走路由（本项目第四次同族坑）：
 *   test/retrieval-tier-weights.mjs 只测 normalizeTierWeights / memoryTierWeight。
 *   把 lib/routes.js 里保存那一行删掉，它照样全绿 —— 那证明不了「设置页改的数
 *   真的进了 config」。所以这里从 HTTP 入口进：
 *     保存 → config 里真的是那个数 → /retrieval/state 读回来还是那个数
 *   三条一起断言，任何一环断掉都会红。
 *
 * 另外钉住「面板显示=实际生效」的前提：state 返回的必须是完整三层，
 * 缺一层前端就会退到自己的字面值兜底，显示一个和引擎不一样的数。
 */
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { tmpHome } from './_tmp.mjs';

const ok = (msg) => console.log('✓', msg);
process.env.DSH_HOME = tmpHome('dsh-tier-weights-route-');

const { openDatabase } = await import('../lib/db.js');
const { registerRoutes } = await import('../lib/routes.js');
const { memoryTierWeight } = await import('../lib/retrieval.js');

const db = openDatabase();
let cfg = { embedding: { enabled: false }, retrieval: {} };

const deps = {
	db,
	clock: { getRoleDateParts: () => ({ dateStr: '2030-01-01' }), now: () => 1000 },
	embedder: {},
	worker: { coverageSnapshot: () => ({ totalActiveCount: 0, vectorizedCount: 0, isWorkerRunning: false }) },
	life: { browseState: () => ({ count: 0 }), stateSnapshot: () => ({}) },
	getConfig: () => cfg,
	// 关键：模拟真实 saveConfig —— 把 patch 真的合进 cfg，否则后面读不回来
	saveConfig: (patch) => { cfg = { ...cfg, ...patch, retrieval: { ...(cfg.retrieval ?? {}), ...(patch.retrieval ?? {}) } }; },
	log: () => {},
	gateway: { workspacePath: () => '/ws', listWorkspaces: () => [], isPaused: () => false },
	channel: { status: () => ({ connected: true }), restart() {} },
	bili: { status: () => ({ loggedIn: false }), restart() {} },
	biliClient: null,
	browser: null,
	biliSocial: null,
	douyin: { status: () => ({ running: false }) },
	douyinHost: { browsers: [], status: () => ({ state: 'stopped' }) },
	douyinBrowser: null,
	douyinSocial: null
};

function mount() {
	let handler = null;
	registerRoutes({
		effect: (fn) => { fn(); },
		webServer: { register: (o) => { handler = o.handler; } }
	}, deps);
	return handler;
}

async function call(path, method = 'GET', body = null, headers = {}) {
	const handler = mount();
	let out = '';
	const req = new Readable({ read() { this.push(body === null ? null : JSON.stringify(body)); if (body !== null) this.push(null); } });
	req.url = `/api/plugins/fish-soul${path}`;
	req.method = method;
	req.headers = headers;
	const res = { writeHead: () => {}, end: (text) => { out = text; } };
	await handler(req, res);
	return JSON.parse(out);
}

// ① 保存 → 真的进 config → state 读回来一致（三条一起，删掉任何一环都红）
{
	cfg = { embedding: { enabled: false }, retrieval: {} };
	const saved = await call('/retrieval/config', 'POST', { tierWeights: { recent: 1.4, longTerm: 1.0, weekly: 1.2 } });
	assert.equal(saved.ok, true, '①保存应成功');
	assert.deepEqual(
		cfg.retrieval.tierWeights,
		{ recent: 1.4, longTerm: 1.0, weekly: 1.2 },
		'①权重必须真的写进 config（删掉 routes.js 的接线这里就红）'
	);
	const state = await call('/retrieval/state');
	assert.deepEqual(
		state.config.tierWeights,
		{ recent: 1.4, longTerm: 1.0, weekly: 1.2 },
		'①state 必须读回来同一份（否则面板显示旧值）'
	);
	// 引擎实际用的也得是它 —— 面板显示的数 = 生效的数
	assert.equal(memoryTierWeight('weekly', cfg.retrieval), 1.2, '①引擎要按新权重算');
	ok('保存 → config → state → 引擎，四处一致');
}

// ② 没配过时 state 必须给完整三层，且与引擎默认逐字相同
{
	cfg = { embedding: { enabled: false }, retrieval: {} };
	const state = await call('/retrieval/state');
	assert.deepEqual(
		state.config.tierWeights,
		{ recent: 1.1, longTerm: 1.2, weekly: 0.9 },
		'②没配时 state 要给完整默认值（缺一层前端就退到自己的字面值，显示会与引擎不一致）'
	);
	for (const tier of ['recent', 'longTerm', 'weekly']) {
		assert.equal(
			memoryTierWeight(tier, cfg.retrieval),
			state.config.tierWeights[tier],
			`②面板值与引擎值必须相等（${tier}）`
		);
	}
	ok('没配时 state 与引擎默认值一致');
}

// ③ 只改一层，另外两层不能被清掉
{
	cfg = { embedding: { enabled: false }, retrieval: { tierWeights: { recent: 1.3, longTerm: 1.5, weekly: 0.9 } } };
	const saved = await call('/retrieval/config', 'POST', { tierWeights: { weekly: 1.2 } });
	assert.equal(saved.ok, true, '③保存应成功');
	assert.deepEqual(
		cfg.retrieval.tierWeights,
		{ recent: 1.3, longTerm: 1.5, weekly: 1.2 },
		'③只改周记，另外两层必须原样保留'
	);
	ok('单层修改不影响另外两层');
}

// ④ 非法值不能落进 config
{
	cfg = { embedding: { enabled: false }, retrieval: { tierWeights: { recent: 1.3, longTerm: 1.5, weekly: 0.9 } } };
	await call('/retrieval/config', 'POST', { tierWeights: { recent: -9, longTerm: 99, weekly: 'abc' } });
	const w = cfg.retrieval.tierWeights;
	assert.equal(w.recent, 0.1, '④负数要夹到下限，不能原样存进 config');
	assert.equal(w.longTerm, 2, '④超大值要夹到上限');
	assert.equal(w.weekly, 0.9, '④非数字要保持原值');
	assert.ok(Object.values(w).every(Number.isFinite), '④config 里只能是有限数');
	ok('非法值被夹/回退，config 里没有坏数');
}

// ⑤ 跨站 POST 被拒，且不写 config
{
	cfg = { embedding: { enabled: false }, retrieval: { tierWeights: { recent: 1.3, longTerm: 1.5, weekly: 0.9 } } };
	const before = JSON.stringify(cfg.retrieval.tierWeights);
	const res = await call('/retrieval/config', 'POST', { tierWeights: { recent: 2, longTerm: 2, weekly: 2 } }, { 'sec-fetch-site': 'cross-site' });
	assert.equal(res.ok, false, '⑤跨站请求应被拒');
	assert.equal(JSON.stringify(cfg.retrieval.tierWeights), before, '⑤跨站请求不能改配置');
	ok('跨站 POST 被拒且不改配置');
}

console.log('\nretrieval-tier-weights-route ok');
