import { test } from 'node:test'
import assert from 'node:assert/strict'
import { douyinSocialDriver } from '../lib/douyin-social.js'

const isPauseExpr = (s) => s.includes("querySelectorAll('video')") && s.includes('v.pause()')
const isWorkUrlExpr = (s) => s.includes('location.pathname') && s.includes('modal_id')
const isOnWorkOnlyExpr = (s) => s.includes('location.pathname') && !s.includes('modal_id')

test('#548-2 openWork 导航后暂停视频自动播放，并校验仍在目标作品页', async () => {
  const gotoUrls = []
  let pauseCalls = 0
  let currentUrl = ''

  // 场景 1：第一个 URL 自动跳转到了别的作品，第二个 modal_id URL 停在目标作品
  const br1 = {
    async goto(url) {
      gotoUrls.push(url)
      currentUrl = url.includes('modal_id=') ? url : 'https://www.douyin.com/video/9999999'
      return { url: currentUrl }
    },
    async eval(expr) {
      const s = String(expr)
      if (isPauseExpr(s)) { pauseCalls++; return true }
      if (isWorkUrlExpr(s)) return currentUrl.includes('1234567')
      return { box: true, inDom: true, btn: true, items: 3 }
    },
    async send() { return {} },
  }
  const d1 = douyinSocialDriver({ running: true, browser: br1 }, { evalTimeoutMs: 500, gotoTimeoutMs: 1000, openWorkBudgetMs: 5000 })
  const r1 = await d1.openWork({ id: '1234567', kind: 'video' })
  assert.equal(r1.ok, true)
  assert.equal(gotoUrls.length, 2, '首个 URL 跳转离开目标作品后应继续试 modal_id URL')
  assert.equal(pauseCalls, 2, '每次 goto 后都应尝试暂停 video 自动播放')

  // 场景 2：两个 URL 都跳转离开目标作品 => 返回失败并说明已跳转离开
  const br2 = {
    async goto(url) { currentUrl = 'https://www.douyin.com/video/8888888'; return { url: currentUrl } },
    async eval(expr) {
      const s = String(expr)
      if (isPauseExpr(s)) return true
      if (isWorkUrlExpr(s)) return false
      return { box: true, inDom: true, btn: true, items: 2 }
    },
    async send() { return {} },
  }
  const d2 = douyinSocialDriver({ running: true, browser: br2 }, { evalTimeoutMs: 500, gotoTimeoutMs: 1000, openWorkBudgetMs: 5000 })
  const r2 = await d2.openWork({ id: '1234567', kind: 'video' })
  assert.equal(r2.ok, false)
  assert.match(r2.error, /跳转离开目标作品/)

  // 场景 3：最小 stub（URL 检查返回非布尔/null）保持兼容，不误判失败
  const br3 = {
    async goto() { return {} },
    async eval(expr) {
      const s = String(expr)
      if (isPauseExpr(s)) return true
      if (isWorkUrlExpr(s)) return null
      return { box: true, inDom: true, btn: true, items: 1 }
    },
    async send() { return {} },
  }
  const d3 = douyinSocialDriver({ running: true, browser: br3 }, { evalTimeoutMs: 500, gotoTimeoutMs: 1000, openWorkBudgetMs: 5000 })
  const r3 = await d3.openWork({ id: '1234567', kind: 'note' })
  assert.equal(r3.ok, true)
})

test('#548-2 listCommentsApi 在已在目标页及 goto 后都暂停视频，且不把 modal_id 误判为 onWork', async () => {
  // 场景 1：已在 /note/<id> 上，不 goto，但仍暂停 video
  let pauses = 0
  let gotos = 0
  const br1 = {
    async goto() { gotos++; return {} },
    async eval(expr) {
      const s = String(expr)
      if (isOnWorkOnlyExpr(s)) return true
      if (isPauseExpr(s)) { pauses++; return true }
      if (s.includes('__fishComment')) return { ok: true, list: [] }
      return 0
    },
    async send() { return {} },
  }
  const d1 = douyinSocialDriver({ running: true, browser: br1 }, { evalTimeoutMs: 500, gotoTimeoutMs: 1000 })
  await d1.listCommentsApi('7654321')
  assert.equal(gotos, 0)
  assert.equal(pauses, 1)

  // 场景 2：不在 /note/<id>（包括停在 ?modal_id=）时仍 goto 并暂停 video
  pauses = 0
  gotos = 0
  const br2 = {
    async goto(url) { gotos++; assert.match(url, /\/note\/7654321$/); return {} },
    async eval(expr) {
      const s = String(expr)
      if (isOnWorkOnlyExpr(s)) return false
      if (isPauseExpr(s)) { pauses++; return true }
      if (s.includes('__fishComment')) return { ok: true, list: [] }
      return 0
    },
    async send() { return {} },
  }
  const d2 = douyinSocialDriver({ running: true, browser: br2 }, { evalTimeoutMs: 500, gotoTimeoutMs: 1000 })
  await d2.listCommentsApi('7654321')
  assert.equal(gotos, 1)
  assert.equal(pauses, 1)
})
