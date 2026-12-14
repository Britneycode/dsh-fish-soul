// 更新渠道（stable / preview）：查哪个 npm dist-tag、换渠道后旧缓存作废、stable 还没推进时的正常态。
//
// 渠道语义：
//   preview —— 跟现在完全一样：查 registry.npmjs.org/dsh-fish-soul/latest（每次发版自动前进）。
//   stable  —— 查 registry.npmjs.org/dsh-fish-soul/stable（定时任务按观察期自动 `npm dist-tag add` 推进）。
//              这个 dist-tag 可能压根不存在 ⇒ 那是「还没有稳定版」，不是检查失败。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handleUpdateRoute } from '../lib/routes-update.js';

// ⚠️ 用命名空间导入：旧版实现没有这些导出，直接具名 import 会在模块求值阶段就炸
//    ⇒ 拿旧版跑时红在「模块没导出」上，而不是红在行为上（那样不算测到东西）。
const mod = await import('../lib/update-check.js');
const UpdateChecker = mod.UpdateChecker;

const NPM_LATEST = 'https://registry.npmjs.org/dsh-fish-soul/latest';
const NPM_STABLE = 'https://registry.npmjs.org/dsh-fish-soul/stable';

const mem = () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	return db;
};
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

/** 假 registry：/stable 给稳定版，/latest 给最新版，GitHub 给 release 说明。 */
function fakeFetch({ stable = '0.12.0', latest = '0.13.0', stableStatus = 200, latestStatus = 200, ghStatus = 200 } = {}) {
	const urls = [];
	const impl = async (url) => {
		const u = String(url);
		urls.push(u);
		if (u.includes('registry.npmjs.org')) {
			if (u.endsWith('/stable')) return json({ version: stable }, stableStatus);
			return json({ version: latest }, latestStatus);
		}
		if (u.includes('api.github.com')) {
			return json({
				tag_name: `v${latest}`,
				body: '## 这一版的说明',
				html_url: `https://github.com/x/releases/tag/v${latest}`,
				published_at: '2026-01-01T00:00:00Z'
			}, ghStatus);
		}
		throw new Error('unexpected ' + u);
	};
	return { impl, urls };
}

// ── ① stable 渠道查 /stable 端点 ──
{
	const db = mem();
	const { impl, urls } = fakeFetch();
	const up = new UpdateChecker({ db, getConfig: () => ({ channel: 'stable' }), fetchImpl: impl, current: '0.11.2', now: () => 42 });
	const s = await up.check();
	assert.ok(urls.includes(NPM_STABLE), `stable 渠道要查 ${NPM_STABLE}，实际查了 ${urls.join(' ')}`);
	assert.ok(!urls.includes(NPM_LATEST), 'stable 渠道不许查 /latest（那是预览版的版本号）');
	assert.equal(s.channel, 'stable');
	assert.equal(s.latest, '0.12.0');
	assert.equal(s.source, 'npm');
}

// ── ② stable 这个 dist-tag 还没有 ⇒ 不是检查失败，是「还没有稳定版」 ──
{
	const db = mem();
	const { impl, urls } = fakeFetch({ stableStatus: 404 });
	const up = new UpdateChecker({ db, getConfig: () => ({ channel: 'stable' }), fetchImpl: impl, current: '0.11.2', now: () => 42 });
	const s = await up.check();
	assert.equal(s.latest, null);
	assert.equal(s.hasUpdate, false);
	assert.equal(s.error, '', 'stable 还没有推进时不该报错');
	assert.equal(s.noStable, true, '要能分辨「还没有稳定版」和「没查成」');
	assert.equal(s.command, '');
	assert.ok(!urls.some((u) => u.includes('api.github.com')), '没有稳定版时不必去问 GitHub（GitHub 的 latest release 是刚发的那版，不是稳定版）');
}

// 同一条红线：**stable 渠道下 npm 真挂了（非 404）也不许拿 GitHub 兜底** ——
// GitHub 的 latest release 是刚发的那版，兜底等于把预览版当稳定版报给主人。
{
	const db = mem();
	const { impl, urls } = fakeFetch({ stableStatus: 503 });
	const up = new UpdateChecker({ db, getConfig: () => ({ channel: 'stable' }), fetchImpl: impl, current: '0.11.2', now: () => 42 });
	const s = await up.check();
	assert.equal(s.latest, null, 'stable 渠道不许拿 GitHub 的 latest release 兜底');
	assert.equal(s.hasUpdate, false);
	assert.match(s.error, /npm/, '没查成要报出来（别静默）');
	assert.equal(s.noStable, false, '这是「没查成」，不是「还没有稳定版」');
	assert.ok(!urls.some((u) => u.includes('api.github.com')), 'stable 渠道下 npm 失败不必问 GitHub');
}

// ── ③ 换渠道后旧缓存作废 ──
{
	const db = mem();
	let channel = 'preview';
	const { impl } = fakeFetch();
	const up = new UpdateChecker({ db, getConfig: () => ({ channel }), fetchImpl: impl, current: '0.11.2', now: () => 42 });
	const s = await up.check();
	assert.equal(s.channel, 'preview');
	assert.equal(s.latest, '0.13.0');
	assert.equal(s.hasUpdate, true);

	// 还没重新查就切了渠道 ⇒ 旧结果（预览版的新版提示）必须作废
	channel = 'stable';
	const stale = up.state();
	assert.equal(stale.latest, null, '换渠道后不能还挂着上一个渠道的版本号');
	assert.equal(stale.hasUpdate, false);
	assert.equal(stale.checkedAt, null, '换渠道后旧检查时间也要作废（否则会当成刚查过，几个小时不重查）');
	assert.equal(stale.channel, 'stable');

	// 按新渠道重查 ⇒ 换成稳定版的版本号
	const again = await up.check();
	assert.equal(again.latest, '0.12.0');
	assert.equal(again.channel, 'stable');
}

// 换渠道后**排程**也要重排：旧渠道的 checkedAt 一起作废 ⇒ 30 秒后就重查，
// 不能让新渠道干等 12 小时（那 12 小时里面板一直空着）。
{
	const db = mem();
	let channel = 'preview';
	const { impl } = fakeFetch();
	const up = new UpdateChecker({ db, getConfig: () => ({ channel }), fetchImpl: impl, current: '0.11.2', now: () => 42, random: () => 1 });
	assert.equal(up.nextDelay(), 30_000, '没查过 ⇒ 30 秒');
	await up.check();
	assert.equal(up.nextDelay(), 12 * 3600_000 * 1.1, '刚查过 ⇒ 约 12 小时');
	channel = 'stable';
	assert.equal(up.nextDelay(), 30_000, '换了渠道 ⇒ 旧结果不算数 ⇒ 30 秒后重查（不能等 12 小时）');
	assert.equal(up.staleResult(), true, '换了渠道 ⇒ 上次结果算旧 ⇒ 进程启动会补查');
}

// ── ④ preview 渠道行为与现状一致；配置里没写 channel 时默认 stable ──
{
	const db = mem();
	const { impl, urls } = fakeFetch();
	const up = new UpdateChecker({ db, getConfig: () => ({ channel: 'preview' }), fetchImpl: impl, current: '0.11.2', now: () => 42 });
	const s = await up.check();
	assert.ok(urls.includes(NPM_LATEST), 'preview 渠道查 /latest（和以前一样）');
	assert.equal(s.latest, '0.13.0');
	assert.equal(s.source, 'npm');
	assert.match(s.notes, /这一版的说明/);
}
{
	// npm 挂了 → GitHub 兜底（preview 的老行为，不能因为加了渠道就没了）
	const db = mem();
	const { impl } = fakeFetch({ latestStatus: 503 });
	const up = new UpdateChecker({ db, getConfig: () => ({ channel: 'preview' }), fetchImpl: impl, current: '0.11.2', now: () => 42 });
	const s = await up.check();
	assert.equal(s.latest, '0.13.0');
	assert.equal(s.source, 'github');
	assert.equal(s.error, '');
}
{
	// 配置里没有 update.channel ⇒ 默认 stable（问 /stable，不问 /latest）
	const db = mem();
	const { impl, urls } = fakeFetch();
	const up = new UpdateChecker({ db, getConfig: () => ({}), fetchImpl: impl, current: '0.11.2', now: () => 42 });
	await up.check();
	assert.ok(urls.includes(NPM_STABLE), '没配 channel 时默认走 stable');
	assert.ok(!urls.includes(NPM_LATEST));
}

// ── ⑤ 换渠道的响应不许等联网：check() 挂住（慢网络）时也要秒回 ──
//    真机反馈：切换更新渠道「要等一会才真正改动」—— 路由干等 getJson 的 8 秒超时。
{
	const cfg = { channel: 'preview' };
	let checkCalls = 0;
	const updater = {
		running: null,
		state: () => ({
			ok: true, current: '0.11.2', latest: null, hasUpdate: false, checkedAt: null,
			checking: updater.running !== null, autoCheck: true, channel: cfg.channel,
			source: '', notes: '', notesUrl: '', publishedAt: null, error: '', noStable: false,
			command: '', installMode: 'npm', installPath: ''
		}),
		check: () => {
			checkCalls += 1;
			updater.running = true;
			// 挂 3 秒（模拟慢网络）
			return new Promise((resolve) => { timer = setTimeout(() => { updater.running = false; resolve(); }, 3000); });
		}
	};
	const saved = [];
	let out = null;
	let timer = null;
	const t0 = Date.now();
	await handleUpdateRoute({
		method: 'POST', path: '/update/config', req: {},
		readBody: async () => JSON.stringify({ channel: 'stable' }),
		sameOrigin: () => true,
		send: (code, payload) => { out = { code, payload }; },
		deps: {
			updater, ctx: {},
			saveConfig: async (patch) => { saved.push(patch); if (patch.update?.channel !== undefined) cfg.channel = patch.update.channel; }
		}
	});
	const elapsed = Date.now() - t0;
	assert.equal(out.code, 200);
	assert.deepEqual(saved, [{ update: { channel: 'stable' } }], '配置要先存下来');
	assert.ok(elapsed < 1000, `换渠道的响应不该等联网查完（实际 ${elapsed}ms；模拟的是 3000ms 的慢网络）`);
	assert.equal(out.payload.channel, 'stable', '新渠道已经生效');
	assert.equal(out.payload.checking, true, '响应要带 checking=true（面板据此显示「检查中」）');
	assert.equal(checkCalls, 1, '后台要按新渠道重查一次');
	if (timer) clearTimeout(timer); // 别让这个挂着的假网络吊住测试进程
}

// ── ⑤b /update/config：渠道要校验枚举；合法值要存下并按新渠道重查 ──
{
	const db = mem();
	let channel = 'preview';
	const { impl, urls } = fakeFetch();
	const up = new UpdateChecker({ db, getConfig: () => ({ channel }), fetchImpl: impl, current: '0.11.2', now: () => 42 });
	const saved = [];
	const deps = {
		updater: up,
		ctx: {},
		saveConfig: async (patch) => { saved.push(patch); if (patch.update.channel !== undefined) channel = patch.update.channel; }
	};
	const run = async (method, path, body) => {
		let out = null;
		await handleUpdateRoute({
			method, path, req: {}, readBody: async () => body ?? '', sameOrigin: () => true,
			send: (code, payload) => { out = { code, payload }; }, deps
		});
		return out;
	};

	let r = await run('POST', '/update/config', JSON.stringify({ channel: 'nightly' }));
	assert.equal(r.code, 400, '非法渠道要 400');
	assert.deepEqual(saved, [], '非法渠道不许存下去');

	// 先在 preview 下查一次 ⇒ kv 里存着 preview 的结果（换渠道后它必须作废）
	await up.check();

	r = await run('POST', '/update/config', JSON.stringify({ channel: 'stable' }));
	assert.equal(r.code, 200);
	assert.deepEqual(saved, [{ update: { channel: 'stable' } }], '只存这次改的字段');
	assert.equal(r.payload.channel, 'stable', '响应要带上新渠道');
	assert.notEqual(r.payload.latest, '0.13.0', '响应里不能还挂着上一个渠道的版本号（换了渠道旧结果就作废）');
	assert.equal(r.payload.latest, null, '后台重查还没回来 ⇒ 响应里不该有版本号（查完由面板的轮询补上）');
	assert.equal(r.payload.checking, true, '响应要带 checking=true（面板据此显示「检查中」）');
	// 重查在后台跑 ⇒ 等它真的发生（查到 stable 端点，且结果写回了 kv）
	for (let i = 0; i < 100 && (!urls.includes(NPM_STABLE) || up.state().latest !== '0.12.0'); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.ok(urls.includes(NPM_STABLE), `换渠道后要按新渠道重查，实际查了 ${urls.join(' ')}`);
	assert.equal(up.state().latest, '0.12.0', '后台重查完要拿到新渠道的版本号');

	// autoCheck 仍然是原来的字段与校验
	r = await run('POST', '/update/config', JSON.stringify({ autoCheck: 'yes' }));
	assert.equal(r.code, 400);
	r = await run('POST', '/update/config', JSON.stringify({ autoCheck: false }));
	assert.equal(r.code, 200);
	assert.deepEqual(saved[1], { update: { autoCheck: false } });
}

// ── ⑤c autoCheck 开关：关→开也要秒回（后台重查）；开→关不查 ──
{
	const cfg = { channel: 'stable', autoCheck: false };
	let checkCalls = 0;
	let timer = null;
	const updater = {
		running: null,
		state: () => ({
			ok: true, current: '0.11.2', latest: null, hasUpdate: false, checkedAt: null,
			checking: updater.running !== null, autoCheck: cfg.autoCheck, channel: cfg.channel,
			source: '', notes: '', notesUrl: '', publishedAt: null, error: '', noStable: false,
			command: '', installMode: 'npm', installPath: ''
		}),
		check: () => {
			checkCalls += 1;
			updater.running = true;
			// 挂 3 秒（模拟慢网络）
			return new Promise((resolve) => { timer = setTimeout(() => { updater.running = false; resolve(); }, 3000); });
		}
	};
	const post = async (body) => {
		let out = null;
		const t0 = Date.now();
		await handleUpdateRoute({
			method: 'POST', path: '/update/config', req: {},
			readBody: async () => JSON.stringify(body),
			sameOrigin: () => true,
			send: (code, payload) => { out = { code, payload }; },
			deps: {
				updater, ctx: {},
				saveConfig: async (patch) => {
					if (patch.update?.autoCheck !== undefined) cfg.autoCheck = patch.update.autoCheck;
					if (patch.update?.channel !== undefined) cfg.channel = patch.update.channel;
				}
			}
		});
		return { out, elapsed: Date.now() - t0 };
	};

	// 关 → 开：要重查，但不能干等联网
	let { out, elapsed } = await post({ autoCheck: true });
	assert.equal(out.code, 200);
	assert.ok(elapsed < 1000, `打开自动检查的响应不该等联网（实际 ${elapsed}ms；模拟的是 3000ms 的慢网络）`);
	assert.equal(out.payload.autoCheck, true, '开关状态已经生效');
	assert.equal(out.payload.checking, true, '响应要带 checking=true（面板据此显示「检查中」）');
	assert.equal(checkCalls, 1, '关→开要触发一次重查');
	if (timer) clearTimeout(timer); // 别让这个挂着的假网络吊住测试进程

	// 开 → 关：不用查（查了也没意义）
	const callsBefore = checkCalls;
	({ out, elapsed } = await post({ autoCheck: false }));
	assert.equal(out.code, 200);
	assert.equal(out.payload.autoCheck, false, '开关状态已经生效');
	assert.equal(checkCalls, callsBefore, '开→关不该再查一次');
}

// ── ⑥ updater 没起来时的 fallback：字段集要和正常路径一致（少一个字段面板就少一块） ──
{
	let out = null;
	await handleUpdateRoute({
		method: 'GET', path: '/update/state', req: {}, readBody: async () => '', sameOrigin: () => true,
		send: (code, payload) => { out = { code, payload }; },
		deps: { ctx: {}, saveConfig: async () => {} }
	});
	assert.equal(out.code, 200);
	for (const k of ['channel', 'noStable', 'current', 'latest', 'hasUpdate', 'autoCheck', 'canApply', 'installMode', 'installPath', 'command', 'notes', 'notesUrl', 'error']) {
		assert.ok(k in out.payload, `fallback 的响应也要有 ${k}（面板按这些字段渲染，少一个就少一块）`);
	}
	assert.equal(out.payload.channel, 'stable');
}

// ── ⑦ 配置 schema：update.channel 默认 stable ──
{
	const { fishSoulConfigSchema } = await import('../lib/config-schema.js');
	const { createStrictSchemastery } = await import('./check-schemastery-contract.mjs');
	const schema = fishSoulConfigSchema(createStrictSchemastery());
	assert.equal(schema.__shape.update.__shape.channel.__def, 'stable', 'update.channel 默认必须是 stable');
}

// ── ⑧ 更新命令与一键更新都跟着渠道走 ──
//    stable 渠道查到的版本是 0.12.0（稳定版），不是 preview 的 0.13.0。
{
	const db = mem();
	const { impl } = fakeFetch();
	const up = new UpdateChecker({ db, getConfig: () => ({ channel: 'stable' }), fetchImpl: impl, current: '0.11.2', now: () => 42 });
	const s = await up.check();
	assert.match(s.command, /0\.12\.0/, '更新命令要带稳定版那个版本号');
	assert.ok(!s.command.includes('0.13.0'), '不能把预览版的版本号写进命令');
	const { applyUpdate } = await import('../lib/self-update.js');
	const calls = [];
	const pm = { updateBundle: async (name, version) => { calls.push([name, version]); return { result: { application: 'applied' } }; } };
	const applied = await applyUpdate({ ctx: { get: () => pm }, state: s });
	assert.equal(applied.ok, true);
	assert.deepEqual(calls, [[mod.PACKAGE_NAME, '0.12.0']], '一键更新要装当前渠道查到的那个版本');
}

// ── ⑨ 面板：换渠道要乐观更新（先切选中态，再 POST；存不上再回滚） ──
//    面板跑在宿主的 React 里，测试里点不动它 ⇒ 源码级守这条契约（顺序改了即红）。
{
	const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	const start = src.indexOf('async function setChannel(next)');
	assert.ok(start > 0, 'client.js 里要有 setChannel（换渠道的处理函数）');
	const end = src.indexOf('\n\t\t\t}', start);
	const body = src.slice(start, end > 0 ? end : undefined);
	const flip = body.indexOf('channel: next');
	const post = body.indexOf('await api(');
	assert.ok(flip > 0, '换渠道要先把选中态切过去（乐观更新）');
	assert.ok(post > 0, '换渠道要发 POST');
	assert.ok(flip < post, '选中态必须在 POST **之前**切过去 —— 等 POST 回来才切 = 卡住不动（真机反馈）');
	assert.ok(body.includes('channel: prev'), 'POST 失败要把选中态回滚回去');

	// 自动检查开关：同一手感（先切、再 POST、失败回滚）
	const tStart = src.indexOf('async function toggle(v)');
	assert.ok(tStart > 0, 'client.js 里要有 toggle（自动检查开关的处理函数）');
	const tEnd = src.indexOf('\n\t\t\t}', tStart);
	const tbody = src.slice(tStart, tEnd > 0 ? tEnd : undefined);
	const tflip = tbody.indexOf('autoCheck: v');
	const tpost = tbody.indexOf('await api(');
	assert.ok(tflip > 0, '开关也要先把状态切过去（乐观更新）');
	assert.ok(tflip < tpost, '开关状态必须在 POST **之前**切过去 —— 等 POST 回来才切 = 卡住不动');
	assert.ok(tbody.includes('autoCheck: prev'), 'POST 失败要把开关回滚回去');
}

// ── ⑩ 渠道 → npm 端点的映射 ──
//    （放最后：前面几条断言不依赖新导出 ⇒ 拿旧版实现跑时，红在**行为**上，不是「模块没导出」）
assert.deepEqual(mod.CHANNELS, ['stable', 'preview'], '可选渠道就这两个');
assert.equal(mod.npmUrlFor('preview'), NPM_LATEST);
assert.equal(mod.npmUrlFor('stable'), NPM_STABLE);

// ── ⑪ /update/config：畸形请求体要回 400，不能变成 500（#414 ⑤）──
//    裸 JSON.parse 遇到畸形请求体会抛异常 ⇒ 宿主那边是 500，主人只看到「保存失败」，
//    面板也不知道是自己点错了。同仓库 /prompts/save 早就是这个范式（routes-prompts.js）。
{
	const savedBodies = [];
	const post = async (body) => {
		let out = null;
		let threw = null;
		try {
			await handleUpdateRoute({
				method: 'POST', path: '/update/config', req: {},
				readBody: async () => body,
				sameOrigin: () => true,
				send: (code, payload) => { out = { code, payload }; },
				deps: { ctx: {}, saveConfig: async (patch) => { savedBodies.push(patch); } }
			});
		} catch (error) { threw = error; }
		return { out, threw };
	};

	// ① 畸形 JSON：解析失败 ⇒ 400 + 能看懂的文案，**不许抛出去**（抛出去就是 500）
	for (const bad of ['{', 'not json', '{"autoCheck": tru}', '{"autoCheck":true,}', '[1,2']) {
		const { out, threw } = await post(bad);
		assert.equal(threw, null, `畸形请求体不该抛异常（${bad}）：${threw && threw.message}`);
		assert.ok(out, `畸形请求体也要回一个响应（${bad}）`);
		assert.equal(out.code, 400, `畸形请求体要 400，不是 500（${bad}）`);
		assert.equal(out.payload.ok, false, `错误响应要带 ok=false（${bad}）`);
		assert.match(String(out.payload.error), /JSON/, `错误文案要说清是 JSON 的问题（${bad}）`);
	}

	// ② 合法 JSON 但不是对象（null / 数字 / 字符串）：后面的 'autoCheck' in b 会抛 TypeError
	//    ⇒ 同样要在这里挡成 400，不能让它变成 500
	for (const bad of ['null', '123', '"abc"']) {
		const { out, threw } = await post(bad);
		assert.equal(threw, null, `非对象的 JSON 不该抛异常（${bad}）：${threw && threw.message}`);
		assert.ok(out, `非对象的 JSON 也要回一个响应（${bad}）`);
		assert.equal(out.code, 400, `非对象的 JSON 要 400（${bad}）`);
	}

	assert.deepEqual(savedBodies, [], '坏请求不许把配置存下去');

	// ③ 正常请求照旧能通（修异常不能顺手把好路也堵了）
	const ok = await post(JSON.stringify({ channel: 'stable' }));
	assert.equal(ok.threw, null);
	assert.equal(ok.out.code, 200, '合法请求仍然要 200');
	assert.deepEqual(savedBodies, [{ update: { channel: 'stable' } }], '合法请求照旧存配置');
}

console.log('update-channel ok');
