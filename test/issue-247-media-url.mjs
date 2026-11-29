/**
 * #247：抖音私信纯表情/图片消息被静默丢弃。
 *
 * 根因：`decodeMessageNode` 对 aweType 501（表情）/ 2702（图片）的 content JSON
 * 只读 text / content_title，不解 url.url_list / resource_url.large_url_list ⇒
 * text 和 images 都空 ⇒ `normalizeDouyinMessage` 的 `text==='' && images.length===0`
 * 命中 ⇒ 整条消息在入库前被 return null。
 *
 * 修法：decodeMessageNode 对 aweType 501 提取 url.url_list[0] 挂 mediaHint；
 *       aweType 2702 提取 resource_url.large_url_list[0] 挂 mediaHint；
 *       formatDouyinMedia 见到 mediaHint 是 URL 时转 images（sticker / image）。
 *
 * 断言对象：真 parseMessages 解 protobuf → formatDouyinMedia → normalizeDouyinMessage
 * 全链路，不是 mock 某一层。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseMessages } from '../lib/channels/vendor/douyin-bridge/douyin-api.mjs'
import { formatDouyinMedia } from '../lib/channels/douyin-pure.js'
import { normalizeDouyinMessage } from '../lib/channels/douyin.js'

const v = (n) => { n = BigInt(n); const b = []; while (n >= 128n) { b.push(Number(n & 127n) | 128); n >>= 7n } b.push(Number(n)); return Buffer.from(b) }
const field = (id, n) => Buffer.concat([v(id * 8), v(n)])
const bytes = (id, b) => Buffer.concat([v(id * 8 + 2), v(b.length), b])

const CONV_ID = '0:1:100001:200002'
const PEER = '200002'
const IDENTITY = 'douyin:200002'

/** 造一条接口响应（旧结构 #6.#301.#1[]） */
function capture(contentJson, { kind = 7, seq = '1', time = 1700000000000 } = {}) {
  const node = Buffer.concat([
    bytes(1, Buffer.from(CONV_ID)),
    field(2, 1),
    field(6, kind),
    field(7, PEER),
    bytes(8, Buffer.from(JSON.stringify(contentJson))),
    field(10, time),
    field(17, seq),
  ])
  return bytes(6, bytes(301, bytes(1, node)))
}

// 真机抓包形状（2026-11-29，douyin-im-cache.json 里的 aweType 501）
const EMOJI_URL = 'https://p26-sign.douyinpic.com/obj/tos-cn-i-3jr8j4ixpe/abc123?lk3s=9698d6d2&x-expires=9999999999&x-signature=xxx'
const IMAGE_URL = 'https://p9-sign.douyinpic.com/tos-cn-o-00061/xyz789~tplv-x-get:large.image?lk3s=9698d6d2'

test('#247 aweType 501 表情消息的 URL 被提取，不再整条丢失', () => {
  const content = {
    aweType: 501,
    display_name: '',
    emoji_from: 'favorite',
    image_type: 'webp',
    sticker_type: 2,
    url: { uri: 'tos-cn-i-3jr8j4ixpe/abc123', url_list: [EMOJI_URL] },
    width: 360, height: 360,
  }
  const r = parseMessages(capture(content))
  assert.equal(r.ok, true)
  const m = r.messages[0]
  assert.equal(m.mediaType, 'emoji')
  assert.ok(m.mediaHint.startsWith('https://'), `mediaHint should be URL, got: ${m.mediaHint}`)

  // formatDouyinMedia：URL → images（sticker）
  const fmt = formatDouyinMedia(m)
  assert.equal(fmt.images.length, 1)
  assert.equal(fmt.images[0].sticker, true)
  assert.equal(fmt.text, '【表情】')

  // normalizeDouyinMessage：不再 return null
  const norm = normalizeDouyinMessage(m, { name: '测试', timeMs: 1700000000000, messageId: 'id1', identity: IDENTITY, convId: CONV_ID })
  assert.notEqual(norm, null, 'normalizeDouyinMessage should not return null')
  assert.equal(norm.images.length, 1)
})

test('#247 aweType 2702 图片消息的 URL 被提取，不再整条丢失', () => {
  const content = {
    aweType: 2702,
    resource_url: { large_url_list: [IMAGE_URL], md5: 'abc' },
    cover_width: 1080, cover_height: 1080,
  }
  const r = parseMessages(capture(content))
  assert.equal(r.ok, true)
  const m = r.messages[0]
  assert.equal(m.mediaType, 'image')
  assert.ok(m.mediaHint.startsWith('https://'), `mediaHint should be URL, got: ${m.mediaHint}`)

  const fmt = formatDouyinMedia(m)
  assert.equal(fmt.images.length, 1)
  assert.equal(fmt.text, '【图片】')

  const norm = normalizeDouyinMessage(m, { name: '测试', timeMs: 1700000000000, messageId: 'id2', identity: IDENTITY, convId: CONV_ID })
  assert.notEqual(norm, null)
  assert.equal(norm.images.length, 1)
})

test('#247 aweType 501 无 URL 时用 display_name 兜底（文字表情）', () => {
  const content = { aweType: 501, display_name: '发呆', sticker_type: 2 }
  const r = parseMessages(capture(content))
  const m = r.messages[0]
  assert.equal(m.mediaType, 'emoji')
  assert.equal(m.mediaHint, '发呆')

  const fmt = formatDouyinMedia(m)
  assert.equal(fmt.text, '[发呆]')
  assert.equal(fmt.images.length, 0)

  const norm = normalizeDouyinMessage(m, { name: '测试', timeMs: 1700000000000, messageId: 'id3', identity: IDENTITY, convId: CONV_ID })
  assert.notEqual(norm, null)
  assert.equal(norm.text, '[发呆]')
})

test('#247 纯空消息（无文本无媒体）仍然被丢弃', () => {
  const content = { aweType: 0, text: '' }
  const r = parseMessages(capture(content))
  const m = r.messages[0]
  const norm = normalizeDouyinMessage(m, { name: '测试', timeMs: 1700000000000, messageId: 'id4', identity: IDENTITY, convId: CONV_ID })
  assert.equal(norm, null, 'empty message should still be dropped')
})

test('#247 文本消息不受影响', () => {
  const content = { text: '你好' }
  const r = parseMessages(capture(content))
  const m = r.messages[0]
  const fmt = formatDouyinMedia(m)
  assert.equal(fmt.text, '你好')
  assert.equal(fmt.images.length, 0)
})
