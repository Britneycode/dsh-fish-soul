/**
 * #364：读私信外层有 60 秒硬超时，enterChat 并不知道自己还剩多少预算。
 * 修复前：重试到外层到点，外层只拿到「读「X」超时（60 秒）」，前几轮的真实
 * 失败原因（找不到会话 / 点了没输入框 / 面板打不开）全丢。
 *
 * 覆盖：
 *   ① 预算见底时重试循环提前 break，error 带上之前的失败原因；
 *   ② 不传 deadlineMs 时行为不变（3 轮照样试完）；
 *   ③ douyin.js 读路径真的把截止时间传给驱动（接线断言，不是只看函数签名）；
 *   ④ enterChat / readDM 收到过期预算时不再开新等待，原因可见。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const { __test, readDM } = await import('../lib/channels/vendor/douyin-bridge/douyin-dm.mjs');
const { enterChat } = await import('../lib/channels/vendor/douyin-bridge/douyin-panel.mjs');
const { budgetSpent } = await import('../lib/channels/vendor/douyin-bridge/douyin-util.mjs');
const { DouyinChannel } = await import('../lib/channels/douyin.js');

// CI 4 vCPU 被真启 Chromium 的套件抢满时，事件循环认为没事可做直接结束，
// 本测试的 await 永不 resolve。挂一个非 unref 的 keep-alive（同 douyin-send-failfast.mjs）。
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

/**
 * 够用的假 browser：
 *   · ensurePanel 读到「没开面板、没消息按钮」→ 快速返回；
 *   · enterChat 的会话项扫描返回 `{err:'not found'}` → 抛「找不到会话」；
 *   · currentPeer / hasInput 一律读成「不在会话里」。
 * 次数按「带 const want = 的脚本」计 —— 那是 enterChat 真正点会话的那次 eval。
 */
function fakeBrowser() {
  const counts = { enterChatClicks: 0 };
  return {
    events: [],
    counts,
    goto: async () => {},
    eval: async (script) => {
      const s = String(script);
      if (s.includes('location.href')) return 'https://www.douyin.com/jingxuan';
      if (s.includes('screen.avail')) return { w: 1400, h: 900, sw: 1920, sh: 1080 };
      if (s.includes('const want = ')) {
        counts.enterChatClicks += 1;
        return { err: 'not found', available: ['别人'] };
      }
      return { inChat: false, panelOpen: true, convCount: 1, hasMsgBtn: true, name: '' };
    },
  };
}

test('budgetSpent：只有给了截止时间才可能判耗尽', () => {
  assert.equal(budgetSpent(0), false);
  assert.equal(budgetSpent(Date.now() + 60_000), false);
  assert.equal(budgetSpent(Date.now() - 1), true);
});

test('预算见底时重试循环提前 break，error 带上前面几轮的真实原因（#364）', async () => {
  const b = fakeBrowser();
  // 假时钟：每次查预算推进 1 秒。第 1 轮 4 次检查都在 3.5 秒阈值内，
  // 第 2 轮开头（第 4 次检查）越过阈值 ⇒ 停在 2/3，并带出第 1 轮的 lastErr。
  let t = 0;
  const now = () => (t += 1000);
  const r = await __test.ensureTargetChat({ browser: b, uname: '测试联系人', deadlineMs: 9500, now });
  assert.equal(r.ok, false);
  assert.match(r.error, /预算用完/, r.error);
  assert.match(r.error, /重试 2\/3/, r.error);
  assert.match(r.error, /找不到会话「测试联系人」/, r.error);
  assert.equal(b.counts.enterChatClicks, 1, '预算用完就不该再点第 2 轮');
});

test('不传 deadlineMs 时行为不变：3 轮照样试完（#364）', async () => {
  const b = fakeBrowser();
  const r = await __test.ensureTargetChat({ browser: b, uname: '测试联系人' });
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.error, /预算用完/, r.error);
  assert.equal(b.counts.enterChatClicks, 3, '没有预算时旧的 3 次重试必须保留');
});

test('douyin.js 读路径把截止时间传给驱动（接线，不是只看函数签名）', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  try {
    const reads = [];
    const ch = new DouyinChannel({
      db, host: {}, getConfig: () => ({}), log: () => {},
      driver: {
        read: async (_name, opts) => {
          reads.push({ opts, at: Date.now() });
          return { ok: true, convId: '0:1:100001:200002', messages: [] };
        },
      },
    });
    const before = Date.now();
    await ch.readConversation({ c: {}, name: '测试联系人', key: 'test-cursor', st: null, sig: 'new', unread: true });
    assert.equal(reads.length, 1, '读路径必须调用驱动一次');
    const { opts, at } = reads[0];
    // 外层硬超时 60 秒，驱动拿到的截止时间应比它早 5 秒左右
    assert.ok(opts.deadlineMs >= before + 54_000, `deadlineMs 太早：${opts.deadlineMs - before}ms`);
    assert.ok(opts.deadlineMs <= at + 56_000, `deadlineMs 太晚：${opts.deadlineMs - at}ms`);
  } finally {
    db.close();
  }
});

test('enterChat 预算已过期时不再点会话（#364）', async () => {
  const b = fakeBrowser();
  const ok = await enterChat(b, '测试联系人', { deadlineMs: Date.now() - 1 });
  assert.equal(ok, false);
  assert.equal(b.counts.enterChatClicks, 0);
});

test('readDM 预算已过期时不再开新等待，接口路的真实原因可见（#364）', async () => {
  const b = fakeBrowser();
  const r = await readDM({ browser: b, uname: '测试联系人', deadlineMs: Date.now() - 1 });
  assert.equal(r.ok, false);
  assert.match(r.error, /预算用完/, r.error);
  assert.match(r.error, /接口路：读会话预算用完/, r.error);
  assert.equal(b.counts.enterChatClicks, 0);
});

console.log('douyin-enterchat-deadline: all assertions passed');