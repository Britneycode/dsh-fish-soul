// stable 通道选版纯函数：观察期、urgent 越期、不回退、证据不全排除、首次设置、时间边界。
//
// 只打 scripts/stable-channel.mjs 的纯函数（不联网、不跑 npm / GitHub）。
// 每条断言都用注入的 now，不依赖真实 Date.now。
import assert from 'node:assert/strict';
import {
	OBSERVE_DAYS,
	URGENT_MARK,
	compareVersions,
	listCandidates,
	pickStableCandidate
} from '../scripts/stable-channel.mjs';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const daysAgo = (n) => new Date(NOW - n * DAY).toISOString();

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

// ── ③ urgent 标记：未满观察期也可选 ──
{
	const t = times({ '0.19.49': daysAgo(0.5) });
	const evidence = { '0.19.49': ok({ body: `- 修一个线上问题\n${URGENT_MARK} 日志里刷屏\n` }) };
	assert.equal(pick({ times: t, currentStable: '0.19.48', evidence }), '0.19.49', 'Release 标了 urgent 要越过观察期');

	const noMark = { '0.19.49': ok({ body: '普通正文，没有紧急标记' }) };
	assert.equal(pick({ times: t, currentStable: '0.19.48', evidence: noMark }), null, '没有 urgent 标记就必须等满观察期');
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

console.log('✓ stable 通道选版（观察期 / urgent / 不回退 / 证据 / 首次 / 边界）');