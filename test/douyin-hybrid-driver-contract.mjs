/**
 * 抖音混合社交驱动的**能力契约**（hybrid 驱动是生产上 DouyinSocial 唯一的 driver）。
 *
 * 真事故（v0.19.31 ~ v0.19.42）：`lib/index.js` 构造 DouyinSocial 时永远传
 * `hybridDouyinSocialDriver(...)`，而这个对象逐条转发浏览器驱动的方法时**漏了 renderCard**。
 * `DouyinSocial.publish()` 第一步就是 `this.driver.renderCard(...)` ⇒ 发图文 100% 抛
 * `this.driver.renderCard is not a function`，画卡片一步都没开始。
 *
 * 既有测试全绿的原因：`test/douyin-social-cli.mjs` 只验证它自己列出的那几个方法，
 * 其余 DouyinSocial 测试都塞自定义 driver（自带 renderCard）⇒ 没有一条拿**真** hybrid 跑图文。
 *
 * 三组：
 *  ① 能力集 —— 用真的浏览器驱动枚举方法，hybrid 一个都不能少（不手抄名单，加方法自动覆盖）；
 *  ② 转发 —— 参数与返回值真的到达浏览器驱动；
 *  ③ 端到端 —— 真 DouyinSocial + 真 hybrid 调 publish()，失败原因必须是「抖音浏览器没在运行」，
 *     而不是「某某 is not a function」。
 */
import assert from 'node:assert/strict';
import { DouyinSocial, douyinSocialDriver } from '../lib/douyin-social.js';
import { hybridDouyinSocialDriver } from '../lib/douyin-social-cli.js';

const ok = (msg) => console.log('✓', msg);

/** CLI 侧最小桩：hybrid 只在 hybrid 模式下碰它，能力集/转发都不该依赖它。 */
const fakeCliDriver = () => ({
	supports: () => true,
	emojiCodes: () => [],
	reply: async () => ({ ok: false }),
	replyApi: async () => ({ ok: false }),
	listWorks: async () => ({ ok: false }),
	openWork: async () => ({ ok: false }),
	listComments: async () => ({ ok: false }),
	listCommentsApi: async () => ({ ok: false }),
	listCommentReplies: async () => ({ ok: false }),
	checkVideoAuth: async () => ({ ok: false }),
	prepareVideo: async () => ({ ok: false }),
	publishVideo: async () => ({ ok: false })
});

const makeHybrid = (browserDriver, mode = 'browser') => hybridDouyinSocialDriver({
	browserDriver,
	cliDriver: fakeCliDriver(),
	getMode: () => mode,
	browserReady: () => false
});

// ── ① 能力集：浏览器驱动有的每个方法，hybrid 都必须转发 ──
{
	const browserDriver = douyinSocialDriver({ running: false, loggedIn: false, browser: null });
	for (const mode of ['browser', 'hybrid']) {
		const hybrid = makeHybrid(browserDriver, mode);
		const missing = Object.keys(browserDriver).filter((k) => typeof hybrid[k] !== 'function');
		assert.deepEqual(missing, [], `${mode} 模式：hybrid 驱动漏转发 ${missing.join(', ') || '(无)'}`);
	}
	ok('hybrid 驱动覆盖浏览器驱动的全部方法（browser / hybrid 两种模式）');
}

// ── ② 转发：参数与返回值真的到浏览器驱动 ──
{
	const calls = [];
	const browserDriver = { renderCard: async (text, foot, theme) => { calls.push([text, foot, theme]); return Buffer.from('card-png'); } };
	const png = await makeHybrid(browserDriver).renderCard('今天风有点大', '2026.12.08', 3);
	assert.deepEqual(calls, [['今天风有点大', '2026.12.08', 3]], 'renderCard 的参数要原样转给浏览器驱动');
	assert.equal(png.toString(), 'card-png', 'renderCard 的返回值要原样透传');
	ok('renderCard 参数与返回值原样转发');
}

// ── ③ 端到端：真 DouyinSocial + 真 hybrid 走 publish() ──
{
	let err = null;
	const host = { running: false, loggedIn: false, browser: null, exclusive: async (name, fn) => fn() };
	const clock = { getRoleDateParts: () => ({ dateStr: '2026-12-08' }), now: () => 1 };
	const social = new DouyinSocial({
		host,
		clock,
		getConfig: () => ({}),
		log: () => {},
		callLlm: async () => '',
		driver: makeHybrid(douyinSocialDriver(host))
	});
	try {
		await social.publish('今天风有点大，出来走走', 1);
	} catch (error) {
		err = error;
	}
	assert.ok(err, '浏览器没跑时发图文必须失败（不能假成功）');
	assert.doesNotMatch(String(err.message), /is not a function/, `驱动方法缺失：${err.message}`);
	assert.match(String(err.message), /抖音浏览器没在运行/, '画卡片应当真的走到浏览器驱动，由它报「浏览器没在运行」');
	ok('发图文第一步真的走到浏览器驱动（失败原因是浏览器没跑，不是方法缺失）');
}
