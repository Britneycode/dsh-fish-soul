import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Browser } from '../lib/channels/vendor/douyin-bridge/browser.mjs'
import { requestConvIdsSince, readDMViaApi, currentPeer } from '../lib/channels/vendor/douyin-bridge/douyin-dm.mjs'

const CONV_A = '0:1:100001:200002'
const CONV_B = '0:1:100001:300003'
const GROUP_CONV = '7512345678901234567:987654321098765432:0'
const SELF_UID = '100001'
const PEER_A = '200002'
const PEER_B = '300003'

const v = (n) => {
  n = BigInt(n)
  const b = []
  while (n >= 128n) { b.push(Number(n & 127n) | 128); n >>= 7n }
  b.push(Number(n))
  return Buffer.from(b)
}
const field = (id, n) => Buffer.concat([v(id * 8), v(n)])
const bytes = (id, b) => Buffer.concat([v(id * 8 + 2), v(b.length), b])

function msgNode({ convId, senderId, seq, text, time = 1700000000000 }) {
  return Buffer.concat([
    bytes(1, Buffer.from(convId)),
    field(2, 1),
    field(6, 7),
    field(7, senderId),
    bytes(8, Buffer.from(JSON.stringify({ text }))),
    field(10, time),
    field(17, seq),
  ])
}

function pbBody(nodes) {
  return bytes(6, bytes(301, Buffer.concat(nodes.map((n) => bytes(1, n)))))
}

function sendCdp(br, method, params) {
  br.handleMessage({ data: JSON.stringify({ method, params }) })
}

test('Browser 记录 imapi 请求 postData（上限 80、按 seq 筛选、goto 清空、兼容无 imRequests 假对象）', async () => {
  const br = new Browser({ exe: 'x', userDataDir: 'y', port: 1 })
  // 非 imapi URL 和空 postData 不应入缓冲
  sendCdp(br, 'Network.requestWillBeSent', {
    requestId: 'r0',
    request: { url: 'https://www.douyin.com/aweme/v1/web/foo', postData: CONV_A },
  })
  sendCdp(br, 'Network.requestWillBeSent', {
    requestId: 'r0b',
    request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: '' },
  })
  assert.equal(br.imRequests.length, 0)

  const cursorBefore = br.eventCursor()
  for (let i = 1; i <= 85; i++) {
    sendCdp(br, 'Network.requestWillBeSent', {
      requestId: `r${i}`,
      request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: `req=${i}:${CONV_A}` },
    })
  }
  assert.equal(br.imRequests.length, 80, 'imRequests 应限制在 80 条')
  assert.equal(br.imRequests[0].requestId, 'r6', '应丢弃最早的 5 条')
  assert.equal(br.imRequestEntries(/get_by_conversation/, cursorBefore).length, 80)

  const midCursor = br.eventCursor()
  sendCdp(br, 'Network.requestWillBeSent', {
    requestId: 'r86',
    request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: CONV_B },
  })
  const afterMid = br.imRequestEntries(/get_by_conversation/, midCursor)
  assert.equal(afterMid.length, 1)
  assert.equal(afterMid[0].requestId, 'r86')

  // goto 应清空 imRequests
  br.ready = true
  br.sessionId = 'S1'
  br.ws = {
    readyState: 1,
    send(raw) {
      const msg = JSON.parse(raw)
      const result = msg.method === 'Page.navigate'
        ? { frameId: 'F1' }
        : { result: { value: 'https://www.douyin.com/' } }
      setImmediate(() => br.handleMessage({ data: JSON.stringify({ id: msg.id, result }) }))
    },
  }
  await br.goto('https://www.douyin.com/', { settleMs: 100 })
  assert.equal(br.imRequests.length, 0, 'goto 应清空 imRequests')

  // 无 imRequests 字段的假对象应退回扫描 eventsSince(events, since)
  const stub = {
    events: [
      { __seq: 1, method: 'Network.requestWillBeSent', params: { requestId: 'e1', request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: CONV_A } } },
      { __seq: 5, method: 'Network.requestWillBeSent', params: { requestId: 'e2', request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: CONV_B } } },
    ],
  }
  const got = Browser.prototype.imRequestEntries.call(stub, /get_by_conversation/, 2)
  assert.equal(got.length, 1)
  assert.equal(got[0].requestId, 'e2')
})

test('requestConvIdsSince 提取单聊/合法群 convId，过滤非法 0:2，按 since 去重', () => {
  const br = new Browser({ exe: 'x', userDataDir: 'y', port: 1 })
  sendCdp(br, 'Network.requestWillBeSent', {
    requestId: 'old',
    request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: CONV_B },
  })
  const since = br.eventCursor()
  sendCdp(br, 'Network.requestWillBeSent', {
    requestId: 'a1',
    request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: `pad${CONV_A}pad ${CONV_A} 0:2:1:2` },
  })
  sendCdp(br, 'Network.requestWillBeSent', {
    requestId: 'g1',
    request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: `group=${GROUP_CONV}` },
  })
  const ids = requestConvIdsSince(br, /get_by_conversation/i, since)
  assert.deepEqual([...ids].sort(), [CONV_A, GROUP_CONV].sort())

  // 退回 events（没有 imRequestEntries 方法的假 browser）
  const stub = {
    events: [
      { __seq: 10, method: 'Network.requestWillBeSent', params: { request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: CONV_A } } },
    ],
  }
  assert.deepEqual([...requestConvIdsSince(stub, /get_by_conversation/i, 5)], [CONV_A])
  assert.deepEqual([...requestConvIdsSince(stub, /get_by_conversation/i, 10)], [])
})

test('readDMViaApi：混合 init 响应 + 空壳 get_by_conversation 响应，postData 唯一 convId 可解出目标会话；多 convId 不猜', async () => {
  const mixedInit = pbBody([
    msgNode({ convId: CONV_A, senderId: PEER_A, seq: '10', text: 'A的话' }),
    msgNode({ convId: CONV_B, senderId: PEER_B, seq: '20', text: 'B的话' }),
  ])
  const emptyShell = bytes(6, bytes(301, Buffer.alloc(0)))

  const makeMockBrowser = (postDatas) => {
    const br = new Browser({ exe: 'x', userDataDir: 'y', port: 1 })
    br.ready = true
    br.sessionId = 'S1'
    let triggered = false
    const inject = () => {
      if (triggered) return
      triggered = true
      sendCdp(br, 'Network.responseReceived', {
        requestId: 'init1',
        response: { url: 'https://imapi.douyin.com/v1/message/get_message_by_init', status: 200, mimeType: 'application/x-protobuf' },
      })
      sendCdp(br, 'Network.loadingFinished', { requestId: 'init1' })
      sendCdp(br, 'Network.responseReceived', {
        requestId: 'conv1',
        response: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', status: 200, mimeType: 'application/x-protobuf' },
      })
      sendCdp(br, 'Network.loadingFinished', { requestId: 'conv1' })
      postDatas.forEach((pd, i) => {
        sendCdp(br, 'Network.requestWillBeSent', {
          requestId: `req${i}`,
          request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: pd },
        })
      })
    }
    br.goto = async () => ({ url: 'https://www.douyin.com/' })
    br.responseBody = async (id) => (id === 'init1' ? mixedInit : emptyShell)
    br.eval = async (script) => {
      const s = String(script)
      if (s.includes('Boolean(window.__dyIM && window.__dyIM.peek)')) return true
      if (s.includes('__dyIM.drain')) return []
      if (s.includes('__dyIM.peek')) return []
      if (s.includes('localStorage')) return { secUid: '', nickname: '' }
      if (s.includes('textarea') && s.includes('contenteditable')) {
        inject()
        return true
      }
      if (s.includes('location.reload')) return true
      return true
    }
    return br
  }

  // 唯一 convId => 成功挑出 CONV_A 的消息，绝不混入 CONV_B
  const okBr = makeMockBrowser([`conv=${CONV_A}`])
  const okRes = await readDMViaApi({ browser: okBr, uname: '小明', limit: 20, expectConvId: '' })
  assert.equal(okRes.ok, true, JSON.stringify(okRes))
  assert.equal(okRes.convId, CONV_A)
  assert.deepEqual(okRes.messages.map((m) => m.text), ['A的话'])

  // 多个不同 convId => 绝不猜测，必须失败
  const ambBr = makeMockBrowser([`conv=${CONV_A}`, `conv=${CONV_B}`])
  const ambRes = await readDMViaApi({ browser: ambBr, uname: '小明', limit: 20, expectConvId: '' })
  assert.equal(ambRes.ok, false)
})

test('currentPeer：响应体为空壳时，仅从 since 之后唯一的 get_by_conversation postData 补全 convId', async () => {
  const br = new Browser({ exe: 'x', userDataDir: 'y', port: 1 })
  br.eval = async (script) => {
    const s = String(script)
    if (s.includes('chat-header')) return { inChat: true, name: '小明', via: 'chat-header' }
    if (s.includes('localStorage')) return { secUid: '', nickname: '' }
    return null
  }
  sendCdp(br, 'Network.requestWillBeSent', {
    requestId: 'prior',
    request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: `conv=${CONV_B}` },
  })
  const since = br.eventCursor()
  assert.ok(since > 0)
  sendCdp(br, 'Network.requestWillBeSent', {
    requestId: 'r1',
    request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: `conv=${CONV_A}` },
  })
  const p1 = await currentPeer({ browser: br, since })
  assert.equal(p1.convId, CONV_A)

  // 加入第二个不同 convId 后必须返回空（不猜）
  sendCdp(br, 'Network.requestWillBeSent', {
    requestId: 'r2',
    request: { url: 'https://imapi.douyin.com/v1/message/get_by_conversation', postData: `conv=${CONV_B}` },
  })
  const p2 = await currentPeer({ browser: br, since })
  assert.equal(p2.convId, '')

  // since=0 不启用兜底
  const p3 = await currentPeer({ browser: br, since: 0 })
  assert.equal(p3.convId, '')
})
