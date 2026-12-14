/**
 * #410：已打开的会话读不到新消息。
 *
 * 根因：抖音对**已经打开的会话**不发新的消息请求 ⇒ 接口路（protobuf）注定空等；
 * 而空等的代价是**把整轮读预算吃光** ⇒ readDM 之后没预算跑 DOM 路
 * ⇒ 已打开的会话一条新消息都读不到（read-failed）。
 *
 * 这个文件守三件事：
 *   ① 预算怎么切：接口路最多用一半，DOM 路至少还剩一片（纯函数，快）；
 *   ② DOM 路单独读到消息时，凭什么认它属于哪个会话 —— 证据缺一不可（快）；
 *   ③ 整条链路：接口路空等把预算吃掉之后，DOM 路**仍然跑一次**，
 *      而且它读到的消息能归属到钉住的会话 ID（走真 readDM，慢一点）。
 *
 * ⚠️ 断言打的是「只有坏实现才失败」的量：
 *    · DOM 路**跑了几次**（次数）—— 旧实现预算被吃光后一次都不跑；
 *    · 归属成立 / 不成立时的**结果**（ok + convId）—— 旧实现永远返回「没有会话身份」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { readDM } = await import('../lib/channels/vendor/douyin-bridge/douyin-dm.mjs');
const {
	apiBudgetDeadline,
	domBudgetDeadline,
	domOnlyConvId,
	READ_BUDGET_SAFETY_MS,
	DOM_MIN_BUDGET_MS,
} = await import('../lib/channels/douyin-read-identity.js');
const { normalizeChatName } = await import('../lib/channels/vendor/douyin-bridge/douyin-util.mjs');

// CI 4 vCPU 被真启 Chromium 的套件抢满时，事件循环认为没事可做直接结束，
// 本测试的 await 永不 resolve。挂一个非 unref 的 keep-alive。
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

const UNAME = '测试联系人';
const CONV_ID = '0:1:100001:200002';
const DOM_MESSAGE = { fromMe: false, isShare: false, type: 'text', text: '刚发的新消息', media: {}, time: 1700000000000, y: 0 };

/**
 * 假浏览器。
 *
 * 各条页面脚本的判别靠**特征串**（脚本本身在源码里是唯一的）：
 *   · 'Boolean(window.__dyIM'      → hook 在位
 *   · 'window.__dyIM.drain'        → 接口路取缓冲（永远空 —— 抖音对已打开的会话不发请求）
 *   · 'const want = '              → enterChat 点会话项
 *   · 'StackLayoutStackChatHeaderuser' → 当前打开会话的标题栏
 *   · 'names.filter((n) => n ==='  → 会话列表里同名计数
 *   · 'timeFromMeta'               → DOM 路读消息
 */
function fakeBrowser(opts = {}) {
	const counts = { enterChatClicks: 0, domReads: 0, titleReads: 0 };
	const listNames = opts.listNames ?? [UNAME];
	const titleName = opts.titleName ?? UNAME;
	const browser = {
		events: [],
		counts,
		goto: async () => {},
		send: async () => ({}),
		addPreloadScript: async () => {},
		eval: async (script) => {
			const s = String(script);
			if (s.includes('location.href')) return 'https://www.douyin.com/jingxuan';
			if (s.includes('screen.avail')) return { w: 1400, h: 900, sw: 1920, sh: 1080 };
			if (s.includes('Boolean(window.__dyIM')) return true;                    // hook 在位
			if (s.includes('window.__dyIM.drain')) return [];                        // 接口路：取不到响应
			if (s.includes('window.__dyIM.peek')) return [];
			if (s.includes('localStorage')) return null;                             // selfInfo
			if (s.includes('const want = ')) {                                       // enterChat 点会话项
				counts.enterChatClicks += 1;
				return { ok: true, name: UNAME, total: listNames.length, all: listNames };
			}
			if (s.includes('StackLayoutStackChatHeaderuser')) {                       // 当前打开会话（标题栏）
				counts.titleReads += 1;
				return { inChat: true, name: titleName };
			}
			if (s.includes('return items.map((el) => (el.innerText')) {                // 会话列表里的名字
				return listNames;
			}
			if (s.includes('timeFromMeta')) {                                        // DOM 路读消息
				counts.domReads += 1;
				return [DOM_MESSAGE];
			}
			// 其余（面板状态 / hasInput / textarea 检查）一律给一个真值对象
			return { inChat: false, panelOpen: true, convCount: 1, hasMsgBtn: true, name: '' };
		},
	};
	return browser;
}

test('预算切分：接口路最多用一半有效预算，DOM 路至少还剩一片（#410）', () => {
	// 没给预算 = 不限（老调用方行为不变）
	assert.equal(apiBudgetDeadline(0), 0);
	assert.equal(domBudgetDeadline(0), 0);

	const start = 1_000_000;
	const now = () => start;
	// 整轮 60 秒预算 ⇒ 有效预算 54 秒（扣掉 6 秒收尾余量）
	const deadline = start + 60_000;
	const api = apiBudgetDeadline(deadline, now);
	// 接口路的有效预算 = api - 收尾余量 - 现在 ⇒ 正好是一半
	assert.equal(api - READ_BUDGET_SAFETY_MS - start, (deadline - READ_BUDGET_SAFETY_MS - start) / 2);
	// DOM 路拿到的截止时间不早于整轮截止时间
	assert.ok(domBudgetDeadline(deadline, now) >= deadline);
	// DOM 路至少还有 DOM_MIN_BUDGET_MS 的有效预算
	assert.ok(domBudgetDeadline(deadline, now) - READ_BUDGET_SAFETY_MS - start >= DOM_MIN_BUDGET_MS);

	// 预算本来就是空的（老行为：立刻判耗尽）
	const expired = start - 1;
	assert.ok(apiBudgetDeadline(expired, now) - READ_BUDGET_SAFETY_MS <= start, '预算已过期时接口路必须立刻判耗尽');
});

test('DOM 路单独读到消息时：证据缺一不可，认不出就返回空串（#410）', async () => {
	// ① 标题栏就是目标会话、名字在列表里唯一 ⇒ 认得回钉住的会话 ID
	const ok = fakeBrowser({ listNames: [UNAME] });
	assert.equal(
		await domOnlyConvId({ browser: ok, uname: UNAME, expectConvId: CONV_ID, normalize: normalizeChatName }),
		CONV_ID,
	);

	// ② 标题栏是**别的**会话（进会话那一下被抖音吞了，页面还停在上一家）⇒ 不认
	const wrong = fakeBrowser({ titleName: '另一个人', listNames: [UNAME, '另一个人'] });
	assert.equal(
		await domOnlyConvId({ browser: wrong, uname: UNAME, expectConvId: CONV_ID, normalize: normalizeChatName }),
		'',
	);

	// ③ 会话列表里有两个同名（撞名 = 可能认错人）⇒ 不认
	const dup = fakeBrowser({ listNames: [UNAME, UNAME] });
	assert.equal(
		await domOnlyConvId({ browser: dup, uname: UNAME, expectConvId: CONV_ID, normalize: normalizeChatName }),
		'',
	);

	// ④ 没有钉住的会话 ID ⇒ 什么都证明不了 ⇒ 不认
	const noPin = fakeBrowser({ listNames: [UNAME] });
	assert.equal(
		await domOnlyConvId({ browser: noPin, uname: UNAME, expectConvId: '', normalize: normalizeChatName }),
		'',
	);
});

test('接口路空等把预算吃掉之后，DOM 路仍然跑一次，读到的新消息能归属到钉住的会话（#410）', async () => {
	const b = fakeBrowser({ listNames: [UNAME] });
	// 整轮预算 9 秒（有效 3 秒）。接口路会空等 5 秒（enterChat 3 秒 + 等待 2 秒），
	// 旧实现在它返回后一看「预算用完」就把 DOM 路整个跳过 ⇒ 读不到任何消息。
	const r = await readDM({
		browser: b,
		uname: UNAME,
		expectConvId: CONV_ID,
		deadlineMs: Date.now() + 9_000,
	});

	assert.equal(b.counts.domReads, 1, 'DOM 路必须跑（读消息那一步恰好一次）');
	assert.equal(b.counts.enterChatClicks, 2, '接口路与 DOM 路各进一次会话（DOM 路不能被跳过）');
	assert.equal(r.ok, true, `读失败：${r.error}`);
	assert.equal(r.convId, CONV_ID, '归属必须是钉住的那个会话 ID');
	assert.equal(r.via, 'dom');
	assert.equal(r.messages.length, 1);
	assert.equal(r.messages[0].text, DOM_MESSAGE.text);
});

console.log('issue-410-read-budget: all assertions passed');
