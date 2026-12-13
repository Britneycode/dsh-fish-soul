/**
 * #363：goto() 里的 eval 不许吃光剩余预算。
 *
 * 现象：设置页长期显示「看评论：导航超时（24000ms）」，但页面其实早就跳成功了。
 * 根因：成功路径读 location.href 时 `timeoutMs: left()` —— eval 可以拿走**全部**剩余
 *   预算；页面慢一点，eval 真花掉这些时间，收尾的 settle 就没预算了，
 *   于是 `ok === true` 之后照样抛「settle 没睡完」，上层当导航失败丢掉这一轮。
 *
 * 修法：eval 只拿「剩余 − settle 尾段 − 500ms 收尾余量」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Browser } from '../lib/channels/vendor/douyin-bridge/browser.mjs'

/**
 * 真的 Browser，CDP 正常回包；导航和 eval 的回包可以各自延迟。
 *
 * @param {object} o
 * @param {number} o.navDelayMs Page.navigate 多久才回包
 * @param {number} o.evalDelayMs Runtime.evaluate 多久才回包
 */
function liveBrowser({ href = 'https://www.douyin.com/user/self?showTab=post', navDelayMs = 0, evalDelayMs = 0 } = {}) {
  const br = new Browser({ exe: 'x', userDataDir: 'y', port: 1 })
  br.ready = true
  br.sessionId = 'S1'
  br.ws = {
    readyState: 1,
    send(raw) {
      const msg = JSON.parse(raw)
      const result = msg.method === 'Page.navigate'
        ? { frameId: 'F1' }
        : { result: { value: href } }
      const delay = msg.method === 'Page.navigate' ? navDelayMs : evalDelayMs
      setTimeout(() => br.handleMessage({ data: JSON.stringify({ id: msg.id, result }) }), delay)
    },
  }
  return br
}

/** 记录 goto 里每次 eval 拿到的 timeoutMs。 */
function spyEval(br) {
  const caps = []
  const orig = br.eval.bind(br)
  br.eval = (expr, opts = {}) => {
    caps.push(opts.timeoutMs)
    return orig(expr, opts)
  }
  return caps
}

test('大 settleMs + 慢 eval：不必抛「settle 没睡完」，eval 预算要给 settle 留份额', async () => {
  const br = liveBrowser({ evalDelayMs: 2000 })
  const caps = spyEval(br)
  const timeoutMs = 8000
  const settleMs = 7000

  // 修之前：导航后剩 ≈5667ms，eval 拿 left() 全部并真花掉 2000ms
  // ⇒ settle 尾段 4500ms 没预算 ⇒ 页面明明到了却抛「导航超时：settle 没睡完」。
  await assert.rejects(
    () => br.goto('https://www.douyin.com/user/self?showTab=post', { settleMs, timeoutMs, retries: 0 }),
    (e) => {
      assert.doesNotMatch(String(e.message), /settle 没睡完/, '不该把「收尾来不及」报成导航超时')
      return /导航失败|导航超时/.test(String(e.message))
    },
  )

  assert.ok(caps.length >= 1, 'goto 成功判定前要读 location.href')
  // settle 尾段 = settleMs - 2500 = 4500ms，再留 500ms 收尾余量：
  // eval 最多拿 8000 - 4500 - 500 = 3000ms，而不是 left() 的 ≈5667ms。
  for (const cap of caps) {
    assert.ok(cap <= timeoutMs - (settleMs - 2500) - 500, `eval 预算 ${cap}ms 吃掉了 settle 的份额`)
  }
})

test('预算充足时：eval 扣掉 settle 尾段后仍够用，导航正常返回成功', async () => {
  const br = liveBrowser({ navDelayMs: 600, evalDelayMs: 800 })
  const caps = spyEval(br)
  const timeoutMs = 24000
  const settleMs = 7000

  const r = await br.goto('https://www.douyin.com/user/self?showTab=post', { settleMs, timeoutMs })
  assert.equal(r.url, 'https://www.douyin.com/user/self?showTab=post')
  assert.ok(caps.length >= 1, '成功路径要读 location.href')
  for (const cap of caps) {
    assert.ok(cap > 0 && cap < timeoutMs, `eval 预算 ${cap}ms 不该等于整段导航预算`)
  }
})