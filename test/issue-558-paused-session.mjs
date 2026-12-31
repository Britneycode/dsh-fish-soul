import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, getKv } from '../lib/db.js'
import { DouyinHost } from '../lib/channels/douyin-host.js'
import { DouyinChannel } from '../lib/channels/douyin.js'
import { DouyinInbox } from '../lib/douyin-inbox.js'

const home = mkdtempSync(join(tmpdir(), 'fish-558-'))
process.env.DSH_HOME = home
const db = openDatabase()

test('#558 pauseByUser 仅在当前进程内存暂停，不写入 kv；重启后不保持暂停', async () => {
  const host = new DouyinHost({ db, port: 48951, getConfig: () => ({}) })
  host.pauseByUser('你把抖音浏览器关了')
  assert.equal(host.paused, true)
  assert.equal(host.status().state, 'paused')
  assert.equal(host.status().pausedWhy, '你把抖音浏览器关了')
  assert.equal(getKv(db, 'douyin.browser.paused', false), false, 'pauseByUser 不应持久化到 kv')
  assert.equal(await host.start(), false, '同实例内自动 start 不应拉起')

  // 模拟 DSH 重启（新建 DouyinHost 复用同一个 db）
  const restarted = new DouyinHost({ db, port: 48951, getConfig: () => ({}) })
  assert.equal(restarted.paused, false, '重启后用户关窗口暂停态应自动清零')
  assert.equal(restarted.status().state, 'stopped')
  assert.equal(restarted.status().pausedWhy, '')

  // resume=true 应清掉当前实例的内存暂停态
  host.start = DouyinHost.prototype.start
  host.doStart = async () => { host.state = 'running'; return true }
  assert.equal(await host.start({ resume: true }), true)
  assert.equal(host.paused, false)
  assert.equal(host.status().pausedWhy, '')
})

test('#558 closeBrowser 仍持久化暂停到 kv，重启后保持暂停直到 resume', async () => {
  const host = new DouyinHost({ db, port: 48952, getConfig: () => ({}) })
  await host.closeBrowser()
  assert.equal(host.paused, true)
  assert.equal(getKv(db, 'douyin.browser.paused', false), true)
  assert.equal(getKv(db, 'douyin.browser.pausedWhy', ''), '你在设置页关掉了抖音浏览器')

  const restarted = new DouyinHost({ db, port: 48952, getConfig: () => ({}) })
  assert.equal(restarted.paused, true)
  assert.equal(restarted.status().state, 'paused')
  assert.equal(restarted.status().pausedWhy, '你在设置页关掉了抖音浏览器')

  restarted.doStart = async () => { restarted.state = 'running'; return true }
  assert.equal(await restarted.start({ resume: true }), true)
  assert.equal(restarted.paused, false)
  assert.equal(getKv(db, 'douyin.browser.paused', false), false)
})

test('#558 DouyinChannel 在暂停态返回明确暂停提示，非暂停态返回没在运行', async () => {
  const pausedHost = {
    running: false,
    paused: true,
    status: () => ({ pausedWhy: '你把抖音浏览器关了' }),
  }
  const chPaused = new DouyinChannel({ db, host: pausedHost, getConfig: () => ({ enabled: true }), onMessage: async () => ({ done: true }) })
  await assert.rejects(() => chPaused.send('小明', [{ type: 'text', text: 'hi' }], '0:1:1:2'), /抖音浏览器已暂停（你把抖音浏览器关了），请到设置页点「启动」恢复/)
  const sharePaused = await chPaused.shareCard({ videoId: '1', peerUid: '2', convId: '0:1:1:2', friendName: '小明' })
  assert.equal(sharePaused.ok, false)
  assert.match(sharePaused.error, /抖音浏览器已暂停（你把抖音浏览器关了），请到设置页点「启动」恢复/)
  assert.throws(() => chPaused.driver.list(), /抖音浏览器已暂停（你把抖音浏览器关了），请到设置页点「启动」恢复/)

  const stoppedHost = { running: false, paused: false, status: () => ({ pausedWhy: '' }) }
  const chStopped = new DouyinChannel({ db, host: stoppedHost, getConfig: () => ({ enabled: true }), onMessage: async () => ({ done: true }) })
  await assert.rejects(() => chStopped.send('小明', [{ type: 'text', text: 'hi' }], '0:1:1:2'), /^Error: 抖音浏览器没在运行$/)
  const shareStopped = await chStopped.shareCard({ videoId: '1', peerUid: '2', convId: '0:1:1:2', friendName: '小明' })
  assert.equal(shareStopped.error, '抖音浏览器没在运行')
  assert.throws(() => chStopped.driver.list(), /^Error: 抖音浏览器没在运行$/)
})

test('#557 resolve(id, "retry") 写入 payload._inboxRetry = true 并透传给 onMessage', async () => {
  const box = new DouyinInbox(db)
  box.record('retry-flag-cursor', {}, [{ channelId: 'douyin:retry', messageId: 'm1', text: 'hi', timeMs: Date.now() }])
  const item = box.next()
  assert.equal(box.start(item.id), true)
  box.settle([item.id], false, '模拟中断')
  assert.equal(box.resolve(item.id, 'retry'), true)

  const updated = db.prepare('SELECT status, payload FROM douyin_inbox WHERE id=?').get(item.id)
  assert.equal(updated.status, 'pending')
  assert.equal(JSON.parse(updated.payload)._inboxRetry, true)

  // dismiss 行为不变
  box.record('dismiss-flag-cursor', {}, [{ channelId: 'douyin:dismiss', messageId: 'm2', text: 'yo', timeMs: Date.now() }])
  const item2 = db.prepare("SELECT id FROM douyin_inbox WHERE message_id='m2'").get()
  assert.equal(box.start(item2.id), true)
  box.settle([item2.id], false, '模拟中断')
  assert.equal(box.resolve(item2.id, 'dismiss'), true)
  const dismissed = db.prepare('SELECT status, payload FROM douyin_inbox WHERE id=?').get(item2.id)
  assert.equal(dismissed.status, 'dismissed')
  assert.equal(JSON.parse(dismissed.payload)._inboxRetry, undefined)

  // drainInbox 将 _inboxRetry 原样传给 onMessage
  const seen = []
  const ch = new DouyinChannel({
    db,
    host: { running: false, paused: false },
    getConfig: () => ({}),
    onMessage: async (m) => { seen.push(m); return { done: true, review: '重复消息' } },
  })
  await ch.drainInbox()
  const hit = seen.find((m) => m.messageId === 'm1')
  assert.ok(hit, '应回调重试消息')
  assert.equal(hit._inboxRetry, true)
  assert.equal(db.prepare('SELECT status FROM douyin_inbox WHERE id=?').get(item.id).status, 'done')
})

test.after(() => {
  db.close()
  rmSync(home, { recursive: true, force: true })
})
