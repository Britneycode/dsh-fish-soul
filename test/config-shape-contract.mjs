/**
 * 配置形状契约：每个服务收到的 `getConfig()` 必须是**它自己那一层**。
 *
 * 为什么要有这条（2026-12-02 复盘 #258 的 P0）：
 *   `BiliPlayback` 收的是切片 `{ browse: {...} }`，但它曾经读 `(root.bili ?? root).browse`
 *   —— 两种形状都吃。于是「传错层级」这个错**永远不会报**，只会静默回退默认值：
 *   用户配的 `rate` / `maxMinutes` / `port` 全变成默认，界面显示正常，行为悄悄变了。
 *   #258 就是这么来的（`cfg()` 返回 `{}` ⇒ 全部兜底）。
 *
 * 判据：给每个服务**喂它该收的那一层**，断言 `cfg()` 不是空对象。
 *   · 传对了 ⇒ 读得出东西；
 *   · 传错了（多裹一层 `{ bili: ... }` 或少裹一层）⇒ 读到 `{}` ⇒ 这里红。
 *
 * ⚠️ 这条测的是**契约**，不是行为：它不能替代各服务自己的逻辑测试。
 *   它的价值只在「形状变了立刻发现」，所以每个类只需要一组最小配置。
 */
import assert from 'node:assert/strict';

const clock = { getRoleDateParts: () => ({ dateStr: '2026-12-02' }), now: () => Date.now() };

/** 各服务的形状契约表。新增服务时在这里登记一行。 */
const CONTRACTS = [
	{
		name: 'BiliBrowser',
		rootKey: 'bili',
		load: async () => (await import('../lib/browse.js')).BiliBrowser,
		// BiliBrowser 读 .browse 与 .enabled ⇒ 收的是切片 bili 配置
		slice: { enabled: true, browse: { perDay: 5, videosPerSession: 2 } },
		expect: (cfg) => cfg.perDay === 5 && cfg.videosPerSession === 2,
		hint: '收的是切片 bili 配置 { enabled, browse }，不是全量 { bili: ... }'
	},
	{
		name: 'BiliPlayback',
		rootKey: 'bili',
		load: async () => (await import('../lib/bili-playback.js')).BiliPlayback,
		slice: { browse: { playback: { enabled: true, rate: 3, maxMinutes: 7 } } },
		expect: (cfg) => cfg.rate === 3 && cfg.maxMinutes === 7,
		hint: '收的是切片 bili 配置 { browse: { playback } }'
	},
	{
		name: 'DouyinSocial',
		rootKey: 'douyin',
		load: async () => (await import('../lib/douyin-social.js')).DouyinSocial,
		// cfg() 走 socialCfg()，读的是 .enabled / .post / .video / .comments
		slice: { enabled: true, post: { enabled: true, perDay: 3 }, video: { enabled: true, perDay: 2 } },
		expect: (cfg) => cfg.post?.perDay === 3 && cfg.video?.perDay === 2,
		hint: '收的是切片 douyin 配置 { enabled, post, video, comments }'
	},
	{
		name: 'DouyinBrowser',
		rootKey: 'douyin',
		load: async () => (await import('../lib/douyin-browse.js')).DouyinBrowser,
		// cfg() 读 .enabled 与 .browse.perDay；注意 enabled 要求两者都为 true。
		// ⚠️ perDay 必须取一个**不等于默认值**的数：默认就是 3，用 3 的话
		//    「读不到 ⇒ 走默认」也会得到 3 ⇒ 这条契约永远绿（第一版就这么写，红验证没红）。
		slice: { enabled: true, browse: { enabled: true, perDay: 9 } },
		expect: (cfg) => cfg.perDay === 9,
		hint: '收的是切片 douyin 配置 { enabled, browse }'
	},
	// BiliEmotes 刻意不列入：它的 `cfg(raw)` 自己剥层（`raw?.stickers ?? raw`），
	// 是**明确设计成吃两种形状**的（生产传全量 currentConfig，测试可直接传 stickers 切片）。
	// 这类「有意兼容」不该被这条契约判红 —— 本测试针对的是「传错层级会静默兜底」那一类。
];

/**
 * 最小假 db：有些类在构造函数里就建表（`DouyinSocial` → `DouyinPostJobs` 会 exec CREATE TABLE）。
 * 只实现 `exec` / `prepare` 的空壳，让构造函数能跑完 —— 本测试只关心 cfg() 的形状。
 */
function fakeDb() {
	const stmt = { run: () => ({ changes: 0 }), get: () => undefined, all: () => [] };
	return { exec: () => {}, prepare: () => stmt, transaction: (fn) => fn };
}

/** 构造一个最小实例：只给 getConfig 与几个必然会被读到的空依赖。 */
function build(Ctor, getConfig) {
	const base = { db: fakeDb(), clock, log: () => {}, getConfig, client: {}, callLlm: async () => '', worker: {}, host: { running: false } };
	// BiliEmotes 的 cfg(raw) 是方法内剥层，构造参数形状与其它一致
	return new Ctor(base);
}

for (const c of CONTRACTS) {
	const Ctor = await c.load();

	// ① 传**正确的切片** ⇒ cfg() 必须读得出配置
	const ok = build(Ctor, () => c.slice);
	assert.equal(typeof ok.cfg, 'function', `${c.name} 必须有 cfg() 才能验契约`);
	const got = ok.cfg();
	assert.ok(
		c.expect(got),
		`${c.name}：传对形状时 cfg() 应读得出配置，实际 ${JSON.stringify(got)}\n` +
			`  契约：${c.hint}\n` +
			'  这条红了说明该类改了读法（比如从 .browse 改成 .bili.browse），或 cfg() 被改坏了。'
	);

	// ② 传**全量**（多裹一层该服务自己的根键）⇒ 必须读不到。这是本条的核心：
	//    如果读到了，说明它两种形状都吃 —— 那「传错层级」就永远不会被发现。
	//    ⚠️ 根键必须逐个指定：早先我图省事写成 `{ bili: s, douyin: s }`，
	//    结果 douyin 系服务收 `{ douyin: s }` 时，`d.browse` 恰好还能读到 s 里的键 ——
	//    那不是「兼容两种形状」，是我的夹具没真的包住它。
	const wrapped = build(Ctor, () => ({ [c.rootKey]: c.slice }));
	let warn = '';
	const prevWarn = console.warn;
	console.warn = (...args) => { warn += args.join(' '); };
	let wrappedGot;
	try {
		wrappedGot = wrapped.cfg();
	} finally {
		console.warn = prevWarn;
	}
	// 少数类可能在读到空配置时打警告，那也是可接受的「显式失败」；这里只看它有没有读到值
	const leaked = c.expect(wrappedGot ?? {});
	assert.ok(
		!leaked,
		`${c.name}：传**全量**形状时 cfg() 竟然也读到了值（${JSON.stringify(wrappedGot)}）——\n` +
			`  说明它写着「两种形状都吃」的兼容逻辑，那「传错层级」就永远不会被发现，只会静默回退默认值。\n` +
			`  契约：${c.hint}\n` +
			'  修法：去掉 `(root.bili ?? root)` 这类兼容，让它只认自己那一层。'
	);

	console.log(`✓ ${c.name}：只要切片、不吃全量（${c.hint}）`);
}

console.log(`\nconfig-shape-contract ok（${CONTRACTS.length} 个服务）`);