// stable 通道选版纯函数 + CLI 写路径。
//
// 纯函数部分不联网、不跑 npm / GitHub；CLI 部分用注入的假 npm / 假 GitHub 覆盖
// 「无 token / 写失败 / 写后回读 / 401-403 与网络抖动分级 / token 不进 argv」。
// 每条断言都用注入的 now，不依赖真实 Date.now。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
	OBSERVE_DAYS,
	URGENT_MARK,
	compareVersions,
	listCandidates,
	pickStableCandidate,
	runStableChannel,
	writeDistTag
} from '../scripts/stable-channel.mjs';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const daysAgo = (n) => new Date(NOW - n * DAY).toISOString();

// 测试用假 token。用拼接而不是单个字面量，避免被当成真实凭据处理。
const TEST_TOKEN = ['dummy', 'token', 'for', 'test'].join('-');
const WRITE_TOKEN = ['write', 'only', 'token'].join('-');

/** `npm view time --json` 的形状：created / modified 必须被排除。 */
function times(entries) {
	return {
		created: '2020-01-01T00:00:00.000Z',
		modified: '2020-01-01T00:00:00.000Z',
		...entries
	};
}

const ok = (extra = {}) => ({
	tagExists: true,
	ciGreen: true,
	release: { draft: false, prerelease: false, body: '', ...extra }
});

const pick = (input) => pickStableCandidate({ now: NOW, ...input });

// ── ① 满观察期的最新版被选中；未满的排除 ──
{
	const t = times({ '0.19.46': daysAgo(10), '0.19.47': daysAgo(4), '0.19.48': daysAgo(1) });
	const evidence = Object.fromEntries(listCandidates(t, '0.19.45').map((c) => [c.version, ok()]));
	assert.deepEqual(
		listCandidates(t, '0.19.45').map((c) => c.version),
		['0.19.48', '0.19.47', '0.19.46'],
		'候选要按版本从新到旧排列，且排除 created / modified'
	);
	assert.equal(pick({ times: t, currentStable: '0.19.45', evidence }), '0.19.47', '0.19.48 未满 3 天，应选 0.19.47');
}

// ── ② 时间边界：恰好满 3 天那一刻可选；差 1ms 不选 ──
{
	const exact = times({ '0.19.48': daysAgo(OBSERVE_DAYS) });
	assert.equal(pick({ times: exact, currentStable: '0.19.47', evidence: { '0.19.48': ok() } }), '0.19.48', '恰好满 3 天必须可选');

	const young = times({ '0.19.48': new Date(NOW - OBSERVE_DAYS * DAY + 1).toISOString() });
	assert.equal(pick({ times: young, currentStable: '0.19.47', evidence: { '0.19.48': ok() } }), null, '差 1ms 未满观察期不能选');
}

// ── ③ urgent 标记：行首标记（可跟说明）、未满观察期也可选；正文提及 / 代码块不算 ──
{
	const t = times({ '0.19.49': daysAgo(0.5) });
	const at = (body) => ({ '0.19.49': ok({ body }) });
	const picked = (body) => pick({ times: t, currentStable: '0.19.48', evidence: at(body) });

	assert.equal(
		picked(`- 修一个线上问题\n\n${URGENT_MARK}\n\n日志里刷屏\n`),
		'0.19.49',
		'独占一行的 urgent 标记要越过观察期'
	);
	assert.equal(picked(`\n  ${URGENT_MARK}  \n`), '0.19.49', '标记前后有空白仍算独占一行');
	assert.equal(picked(`${URGENT_MARK}\r\n`), '0.19.49', 'CRLF 换行也按行判定');

	// 假阴性修复：标记在行首、后面跟说明，仍是紧急版本。
	assert.equal(picked(`${URGENT_MARK} 修复登录崩溃\n`), '0.19.49', '标记在行首、后面跟说明算 urgent');
	assert.equal(picked(`- 修一个线上问题\n${URGENT_MARK} 修复登录崩溃\n`), '0.19.49', '列表之后的下一行标记 + 说明算 urgent');
	assert.equal(picked(`${URGENT_MARK}（线上崩溃）\n`), '0.19.49', '标记后紧跟标点也算 urgent');
	assert.equal(picked(`${URGENT_MARK}修复登录崩溃\n`), null, '标记后既非空白也非标点不算（避免把长词误判成标记）');

	// 回归保护：0.19.49 的 Release 正文原句介绍过这个标记，不能当成紧急版本。
	assert.equal(
		picked('hotfix 可在 Release 正文写 `**Urgent release:**` 越过观察期\n'),
		null,
		'0.19.49 正文那句中提到的标记不算 urgent'
	);
	assert.equal(picked(`本版介绍：${URGENT_MARK} 用于跳过观察期`), null, '正文中间提到标记不算 urgent');
	assert.equal(picked(`> ${URGENT_MARK} 修复登录崩溃\n`), null, '块引用前缀不算行首标记');
	assert.equal(picked(`- ${URGENT_MARK} 修复登录崩溃\n`), null, '列表前缀不算行首标记');
	assert.equal(picked(`说明：\n\`\`\`markdown\n${URGENT_MARK}\n\`\`\`\n`), null, '代码块里的标记不算 urgent');
	assert.equal(picked(`说明：\n~~~\n${URGENT_MARK}\n~~~\n`), null, '~~~ 代码块里的标记也不算 urgent');
	assert.equal(
		picked(`\`\`\`\n${URGENT_MARK}\n\`\`\`\n\n${URGENT_MARK}\n`),
		'0.19.49',
		'代码块结束后独立成行的标记仍然算 urgent'
	);
	assert.equal(picked('普通正文，没有紧急标记'), null, '没有 urgent 标记就必须等满观察期');
}

// ── ③b 围栏判定：只认标准围栏行，正文里的三反引号不翻转代码块状态 ──
{
	const t = times({ '0.19.49': daysAgo(0.5) });
	const at = (body) => ({ '0.19.49': ok({ body }) });
	const picked = (body) => pick({ times: t, currentStable: '0.19.48', evidence: at(body) });

	assert.equal(
		picked(`\`\`\`js\nconst x = 1;\n\n${URGENT_MARK}\n`),
		null,
		'未闭合围栏一直延伸到文末，里面的标记不算 urgent'
	);
	assert.equal(picked(`  \`\`\`markdown\n${URGENT_MARK}\n  \`\`\`\n`), null, '可缩进（≤3 空格）的标准围栏仍按代码块处理');
	assert.equal(
		picked(`\`\`\` 这段是正文，不是围栏\n\n${URGENT_MARK}\n`),
		'0.19.49',
		'行首三反引号但后面是正文的行不是围栏，后面的独立标记仍算 urgent'
	);
	assert.equal(
		picked(`    \`\`\`\n\n${URGENT_MARK}\n`),
		'0.19.49',
		'缩进 4 格的三反引号不是围栏，不吞掉后面的标记'
	);
	assert.equal(picked(`正文里用 \`\`\` 表示代码\n\n${URGENT_MARK}\n`), '0.19.49', '正文中间的三个反引号不开代码块');
}

// ── ④ 不比当前 stable 新就不选（不回退 / 相等不选）──
{
	const t = times({ '0.19.44': daysAgo(10), '0.19.45': daysAgo(9), '0.19.46': daysAgo(8) });
	const evidence = Object.fromEntries(Object.keys(t).filter((v) => /^\d/.test(v)).map((v) => [v, ok()]));
	assert.equal(pick({ times: t, currentStable: '0.19.46', evidence }), null, '等于或低于 stable 的版本不能推进（不回退）');
	assert.equal(pick({ times: t, currentStable: '0.19.44', evidence }), '0.19.46', '只比较严格大于 stable 的版本');

	// semver 按数字段比较：0.19.10 > 0.19.9（不能按字符串比）
	const numeric = times({ '0.19.9': daysAgo(10), '0.19.10': daysAgo(10) });
	const numericEvidence = { '0.19.9': ok(), '0.19.10': ok() };
	assert.equal(pick({ times: numeric, currentStable: '0.19.9', evidence: numericEvidence }), '0.19.10');
}

// ── ⑤ 证据不全的版本被排除 ──
{
	const redCi = times({ '0.19.48': daysAgo(4), '0.19.47': daysAgo(5) });
	const redEvidence = { '0.19.48': { ...ok(), ciGreen: false }, '0.19.47': ok() };
	assert.equal(pick({ times: redCi, currentStable: '0.19.46', evidence: redEvidence }), '0.19.47', 'CI 红的版本排除，继续看下一个');

	const noTag = times({ '0.19.48': daysAgo(4) });
	assert.equal(pick({ times: noTag, currentStable: '0.19.46', evidence: { '0.19.48': { ...ok(), tagExists: false } } }), null, 'tag 不存在不能选');

	const draft = times({ '0.19.48': daysAgo(4) });
	assert.equal(pick({ times: draft, currentStable: '0.19.46', evidence: { '0.19.48': ok({ draft: true }) } }), null, 'draft Release 不能选');

	const prerelease = times({ '0.19.48': daysAgo(4) });
	assert.equal(pick({ times: prerelease, currentStable: '0.19.46', evidence: { '0.19.48': ok({ prerelease: true }) } }), null, 'prerelease Release 不能选');

	const preVersion = times({ '0.19.48-beta.1': daysAgo(10) });
	assert.deepEqual(listCandidates(preVersion, '0.19.46'), [], 'npm 版本本身是预发布时直接不进候选');

	const noEvidence = times({ '0.19.48': daysAgo(4) });
	assert.equal(pick({ times: noEvidence, currentStable: '0.19.46', evidence: {} }), null, '拿不到证据的版本不能选');
}

// ── ⑥ 首次设置 stable（当前没有 stable）──
{
	const t = times({ '0.19.47': daysAgo(4), '0.19.48': daysAgo(1), '0.19.46': daysAgo(9) });
	const evidence = { '0.19.47': ok(), '0.19.48': ok(), '0.19.46': ok() };
	assert.equal(pick({ times: t, currentStable: null, evidence }), '0.19.47', '没有 stable 时把满观察期的最新版设为 stable');

	const noneObserved = times({ '0.19.48': daysAgo(1) });
	assert.equal(pick({ times: noneObserved, currentStable: null, evidence: { '0.19.48': ok() } }), null, '首次设置也要等观察期');
}

// ── ⑦ 没有候选 / 输入异常返回 null ──
{
	assert.equal(pick({ times: times({}), currentStable: '0.19.46', evidence: {} }), null, '只有 created / modified 时没有候选');
	assert.equal(pickStableCandidate({ times: null, currentStable: '0.19.46', now: NOW }), null, 'time 文档缺失返回 null');
	assert.equal(pick({ times: times({ '0.19.48': daysAgo(10) }), currentStable: 'abc', evidence: { '0.19.48': ok() } }), null, '当前 stable 不是合法 semver 时不猜');
	assert.equal(
		pickStableCandidate({ times: times({ '0.19.48': daysAgo(10) }), currentStable: '0.19.46', evidence: { '0.19.48': ok() }, now: Number.NaN }),
		null,
		'now 不合法时返回 null'
	);
}

// ── ⑧ 版本比较本身 ──
{
	assert.equal(compareVersions('0.19.9', '0.19.10'), -1);
	assert.equal(compareVersions('0.19.10', '0.19.9'), 1);
	assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
	assert.equal(compareVersions('0.20.0', '0.19.99'), 1);
	assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1, '正式版高于同号预发布版');
	assert.throws(() => compareVersions('nope', '1.0.0'), /semver/);
}

// ── ⑨ CLI 写路径（注入假 npm / 假 GitHub）──
{
	const TIMES = times({ '0.19.47': daysAgo(10), '0.19.48': daysAgo(10) });
	const EVIDENCE = { '0.19.48': ok() };
	const base = (extra = {}) => ({
		env: { NPM_TOKEN: TEST_TOKEN },
		now: () => NOW,
		log: () => {},
		warn: () => {},
		readTimes: () => TIMES,
		readDistTags: () => ({ ok: true, stable: '0.19.47' }),
		resolveRepo: () => 'owner/repo',
		resolveGithubToken: () => 'gh-token',
		collectEvidence: async () => EVIDENCE,
		sleep: async () => {},
		...extra
	});

	// 无 NPM_TOKEN ⇒ 不调用写、exit 1
	{
		let writes = 0;
		const code = await runStableChannel([], base({ env: {}, writeDistTag: () => { writes += 1; } }));
		assert.equal(code, 1, '缺少 NPM_TOKEN 必须非零退出');
		assert.equal(writes, 0, '缺少 NPM_TOKEN 时不许调用写');
	}

	// npm dist-tag add 失败 ⇒ exit 1
	{
		const code = await runStableChannel([], base({ writeDistTag: () => { throw new Error('E403 Forbidden'); } }));
		assert.equal(code, 1, '写失败必须非零退出');
	}

	// 写成功 + 回读确认 ⇒ exit 0，且写入的是选中的版本
	{
		const writes = [];
		let reads = 0;
		const code = await runStableChannel([], base({
			writeDistTag: (v, t) => { writes.push([v, t]); },
			readDistTags: () => { reads += 1; return { ok: true, stable: reads <= 2 ? '0.19.47' : '0.19.48' }; }
		}));
		assert.equal(code, 0);
		assert.deepEqual(writes, [['0.19.48', TEST_TOKEN]], '写入选中的版本并带 token');
	}

	// 写后回读一直不对 ⇒ 非零退出（不能假装成功）
	{
		let reads = 0;
		let sleeps = 0;
		const code = await runStableChannel([], base({
			writeDistTag: () => {},
			readDistTags: () => { reads += 1; return { ok: true, stable: '0.19.47' }; },
			sleep: async () => { sleeps += 1; }
		}));
		assert.equal(code, 1, '回读没确认必须非零退出');
		assert.equal(reads, 17, '初始 1 次 + 写前重读 1 次 + 回读 15 次');
		assert.equal(sleeps, 15);
	}

	// 单调性护栏：写前重读发现 stable 已被别人推进到 >= picked ⇒ 不写入、exit 0
	{
		let reads = 0;
		let writes = 0;
		const code = await runStableChannel([], base({
			writeDistTag: () => { writes += 1; },
			readDistTags: () => { reads += 1; return { ok: true, stable: reads === 1 ? '0.19.47' : '0.19.50' }; }
		}));
		assert.equal(code, 0, '并发已推进到更高版时应成功跳过');
		assert.equal(writes, 0, '不得把 stable 推回旧版本');
	}

	// 回读发现 stable 已前进到 > picked ⇒ 同样视为成功
	{
		let reads = 0;
		const code = await runStableChannel([], base({
			writeDistTag: () => {},
			readDistTags: () => { reads += 1; return { ok: true, stable: reads <= 2 ? '0.19.47' : '0.19.49' }; }
		}));
		assert.equal(code, 0, '写后被推进到更高版本也应视为成功');
	}

	// 401 / 403 是配置错（非零）；网络抖动 / 5xx 不推进但 exit 0
	{
		const auth = Object.assign(new Error('GitHub API /check-runs 返回 HTTP 403'), { status: 403 });
		assert.equal(await runStableChannel([], base({ collectEvidence: async () => { throw auth; } })), 1, 'GitHub 403 必须非零退出');

		const net = new Error('fetch failed: ETIMEDOUT');
		assert.equal(await runStableChannel([], base({ collectEvidence: async () => { throw net; } })), 0, '网络抖动不推进但 exit 0');

		const npmAuth = new Error('npm error code E401');
		assert.equal(await runStableChannel([], base({ readTimes: () => { throw npmAuth; } })), 1, 'npm E401 必须非零退出');
	}

	// --dry-run 不写
	{
		let writes = 0;
		const code = await runStableChannel(['--dry-run'], base({ writeDistTag: () => { writes += 1; } }));
		assert.equal(code, 0);
		assert.equal(writes, 0, 'dry-run 不许写');
	}
}

// ── ⑩ writeDistTag：token 不进 argv，走临时 userconfig ──
{
	let captured = null;
	let npmrc = '';
	writeDistTag('0.19.48', WRITE_TOKEN, {
		runNpm: (args, opts) => {
			captured = { args, opts };
			npmrc = readFileSync(opts.env.npm_config_userconfig, 'utf8');
		}
	});
	assert.ok(!captured.args.join(' ').includes(WRITE_TOKEN), 'token 不许出现在命令行参数里');
	assert.equal(captured.opts.env.NPM_TOKEN, WRITE_TOKEN, 'token 走环境变量');
	assert.match(npmrc, /_authToken=\$\{NPM_TOKEN\}/, '临时 .npmrc 用环境变量展开，不落明文 token');
}

console.log('✓ stable 通道选版 + CLI 写路径（观察期 / urgent / 不回退 / 证据 / 首次 / 边界 / 写后回读）');