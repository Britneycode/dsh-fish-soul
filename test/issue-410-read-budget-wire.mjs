/**
 * #410 的**生产接线**测试：接口路的预算上限真的是「最多一半」吗？
 *
 * 为什么单独一个套件（而不是加在 test/issue-410-read-budget.mjs 里）：
 *   那个套件的 ① 只打**纯函数** `apiBudgetDeadline(deadlineMs)` —— 它证明
 *   「这个函数算得对」，证明不了「生产调用点真的用了它」。
 *   🔴 接缝就在 `lib/channels/vendor/douyin-bridge/douyin-dm.mjs` 的 readDM 里：
 *      `readDMViaApi({ ..., deadlineMs: apiBudgetDeadline(deadlineMs) })`
 *   那一行一旦被改回 `deadlineMs`（整轮预算），接口路就重新吃光整轮预算 ⇒
 *   DOM 路没预算跑 ⇒ 已打开的会话读不到新消息 —— 而**纯函数测试照样全绿**。
 *
 * 所以这里走**真的 `readDM`**，并且断言的是**接口路的真实行为**。
 *
 * ── 判据：接口路「刷新兜底」有没有发生 ────────────────────────────────────
 * readDMViaApi 的 ⑤ 步是「仍无新数据时刷新页面兜底」：
 *     if (budgetSpent(deadlineMs)) return { ok:false, error:'读会话预算用完（接口路没读到消息，刷新兜底未开始）' }
 *     await apiTriggerFetch(browser)   ← 这一步会 browser.goto('https://www.douyin.com/jingxuan')
 * ⇒ **接口路拿到的截止时间，直接决定它做不做这次刷新。**
 *
 *   · 接线正确（拿一半有效预算）：预算先见底 ⇒ 不刷新 ⇒ **不 goto**；
 *   · 接线被撤（拿整轮预算）：预算还没见底 ⇒ 刷新 ⇒ **goto 一次**、还多进一次会话。
 *
 * ── 怎么让这个判据确定（不贴墙钟边界）────────────────────────────────────
 * ① 接管 `Date.now`（仓库里 test/relay-to-friend.mjs、test/scheduled-tasks.mjs 同款），
 *    让「预算还剩多少」完全由我们说了算；
 * ② 假时钟**只在接口路第二次取缓冲（drain）时**跳到「半预算阈值 + 100ms」。
 *    那一刻正好是 ⑤ 步预算判定的前一刻：
 *      · 拿半预算 ⇒ 判定为「预算用完」⇒ 收手，不刷新；
 *      · 拿整轮预算 ⇒ 判定为「还有预算」⇒ 刷新兜底。
 *    跳跃点固定 ⇒ 与机器快慢无关（接口路内部那些 sleep 是真等待，但预算只看 Date.now）。
 *
 * 断言打的是**只有坏实现才失败的量**：接口路刷新兜底的次数（goto 次数）、
 * 以及接口路进会话的次数（坏实现会多进一次）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { readDM } = await import('../lib/channels/vendor/douyin-bridge/douyin-dm.mjs');
const { READ_BUDGET_SAFETY_MS } = await import('../lib/channels/douyin-read-identity.js');

// CI 4 vCPU 被真启 Chromium 的套件抢满时，事件循环认为没事可做直接结束，
// 本测试的 await 永不 resolve。挂一个非 unref 的 keep-alive。
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

const UNAME = '测试联系人';
const CONV_ID = '0:1:100001:200002';
const DOM_MESSAGE = { fromMe: false, isShare: false, type: 'text', text: '刚发的新消息', media: {}, time: 1700000000000, y: 0 };

/**
 * 假浏览器：接口路永远抓不到响应（抖音对已打开的会话不发请求），
 * 于是接口路必然一路空等到「仍无新数据」那一步 —— 也就是 ⑤ 步刷新兜底的判定点。
 *
 * 计数口径（只有坏实现才不同的量）：
 *   · gotos        —— 浏览器被 goto 的次数（= 接口路做了几次刷新兜底）
 *   · enterChatClicks —— 点会话项的次数
 *   · domReads     —— DOM 路读消息的次数
 */
function fakeBrowser(opts = {}) {
	const counts = { gotos: 0, enterChatClicks: 0, domReads: 0 };
	const listNames = opts.listNames ?? [UNAME];
	const titleName = opts.titleName ?? UNAME;
	const browser = {
		events: [],
		counts,
		goto: async () => { counts.gotos += 1; },
		send: async () => ({}),
		addPreloadScript: async () => {},
		eval: async (script) => {
			const s = String(script);
			if (s.includes('location.href')) return 'https://www.douyin.com/jingxuan';
			if (s.includes('screen.avail')) return { w: 1400, h: 900, sw: 1920, sh: 1080 };
			if (s.includes('Boolean(window.__dyIM')) return true;                    // hook 在位
			if (s.includes('window.__dyIM.drain')) {                                  // 接口路取缓冲：永远空
				opts.onDrain?.();
				return [];
			}
			if (s.includes('window.__dyIM.peek')) return [];
			if (s.includes('localStorage')) return null;                             // selfInfo
			if (s.includes('const want = ')) {                                       // enterChat 点会话项
				counts.enterChatClicks += 1;
				return { ok: true, name: UNAME, total: listNames.length, all: listNames };
			}
			if (s.includes('StackLayoutStackChatHeaderuser')) return { inChat: true, name: titleName };
			if (s.includes('return items.map((el) => (el.innerText')) return listNames;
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

test('接口路的预算上限 = 整轮有效预算的一半：预算先见底 ⇒ 它不许再刷新兜底（#410）', async () => {
	const start = 1_700_000_000_000;
	const ROUND_MS = 60_000;
	const deadlineMs = start + ROUND_MS;

	// 有效预算 = 整轮截止 - 收尾余量（budgetSpent 判的是 now >= deadline - 6000）。
	const effective = deadlineMs - READ_BUDGET_SAFETY_MS - start;
	const halfThreshold = start + Math.floor(effective / 2);

	const realNow = Date.now;
	let virtual = start;
	Date.now = () => virtual;
	try {
		let drains = 0;
		const b = fakeBrowser({
			// 接口路第二次取缓冲 = ⑤ 步「刷新兜底」判定的前一刻 ⇒ 此刻把假时钟
			// 跳到「半预算阈值 + 100ms」：
			//   · 拿半预算的接线 ⇒ 判定「预算用完」⇒ 收手（不刷新）；
			//   · 拿整轮预算的接线 ⇒ 判定「还有预算」⇒ 刷新兜底（goto）。
			onDrain: () => {
				drains += 1;
				if (drains === 2) virtual = halfThreshold + 100;
			},
		});

		const r = await readDM({ browser: b, uname: UNAME, expectConvId: CONV_ID, deadlineMs });

		assert.equal(drains >= 2, true, `接口路必须取过缓冲（本套件没测到东西）：实际 ${drains} 次`);

		// 🔴 核心断言：接口路**不许**在自己的预算见底后还去刷新兜底。
		//    坏实现（整轮预算）在这里会 goto 一次，并且多进一次会话。
		assert.equal(b.counts.gotos, 0, '接口路的预算先见底 ⇒ 它不许再刷新页面兜底（那会把整轮预算吃光）');
		assert.equal(b.counts.enterChatClicks, 2, '接口路与 DOM 路各进一次会话（接口路不许多进一次）');

		// DOM 路必须仍然跑过 —— 这才是 #410 的正文症状（已打开的会话读不到新消息）。
		assert.equal(b.counts.domReads, 1, 'DOM 路必须真的读过消息');

		assert.equal(r.ok, true, `读失败：${r.error}`);
		assert.equal(r.via, 'dom');
		assert.equal(r.convId, CONV_ID, '归属必须是钉住的那个会话 ID');
		assert.equal(r.messages.length, 1);
		assert.equal(r.messages[0].text, DOM_MESSAGE.text);

		console.log(`接口路在半预算（${Math.floor(effective / 2)}ms / 整轮 ${effective}ms）处收手，没做刷新兜底`);
	} finally {
		Date.now = realNow;
	}
});

console.log('issue-410-read-budget-wire: all assertions passed');
