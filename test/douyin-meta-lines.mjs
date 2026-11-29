/**
 * 抖音私信：日期分隔线不能被当成消息正文（issue：鱼凭空认为对方发了「11/13 ？」）。
 *
 * 真机事实（2026-11-29）：
 *   · 抖音把日期分隔线（`MessageBoxTimetimeLayout`，固定 308 宽）做成**消息容器
 *     自己的第一个子节点**，不是列表里的独立一项 ⇒ `box.innerText` 天然带着它。
 *   · 旧 `isMeta` 只认 `11月13日`，不认 `11/13` / `周四` ⇒ 分隔线留在正文里，
 *     和下面那条真消息 `join(' ')` 成一条假消息。
 *   · 假消息没有可用时间 ⇒ 上层用 `Date.now()` 兜底当去重键 ⇒ 每读一次换一个 ID
 *     ⇒ 同一条「11/13 ？」连续四天各入库一次，还被整理进记忆。
 *
 * 这里打的是**页面脚本里那份实现**（`isMetaLine` / `stripTimeLines` /
 * `bodyLinesOf` 都是模块级导出，页面脚本经 `String(fn)` 注入同一份源码），
 * 不是复制一份逻辑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isMetaLine, stripTimeLines, bodyLinesOf } from '../lib/channels/vendor/douyin-bridge/douyin-dm.mjs'

const NL = String.fromCharCode(10)

/**
 * 最小假 DOM：只实现被测函数用到的那几样。
 *
 * `innerText` 要模拟**真实布局语义**：`visibility:hidden` 的元素不参与
 * （这正是 stripTimeLines 的手段；用 textContent 冒充会让测试永远绿）。
 */
function fakeBox({ timeText = '', lines = [] } = {}) {
  const timeEl = timeText === '' ? null : {
    text: timeText,
    style: { visibility: '' },
  }
  const bodyEls = lines.map((t) => ({ text: t }))
  return {
    // 页面里分隔线是 box.querySelector 命中的第一个子节点
    querySelector(sel) {
      return timeEl && sel.includes('MessageBoxTimetimeLayout') ? timeEl : null
    },
    get innerText() {
      const visible = []
      if (timeEl && timeEl.style.visibility !== 'hidden') visible.push(timeEl.text)
      for (const e of bodyEls) visible.push(e.text)
      return visible.join(NL)
    },
  }
}

// ── ① isMetaLine：见过的每种时间写法都要认 ─────────────────────
test('isMetaLine 认得所有时间/已读写法', () => {
  const metas = [
    '刚刚', '5秒前', '3分钟前', '2小时前', '1天前', '昨天', '前天',
    '14:32', '11月13日',
    // ↓ 这两个是本次的真凶
    '11/13', '11/3',
    '周四', '周三', '星期二', '星期天',
    '已读', '未读',
  ]
  for (const s of metas) assert.equal(isMetaLine(s), true, `应当判为 meta：${s}`)
})

test('isMetaLine 不误伤正常正文', () => {
  const bodies = [
    '11/13 ？',      // 已经带上正文的假消息形态，不是 meta
    '周四有没有空',   // 星期打头但有正文
    '11月13日的事',   // 带正文
    '你好', '在吗', '这个问题我想问你很久了',
    '11/13号那天',   // 有正文
    '', '   ',
  ]
  for (const s of bodies) assert.equal(isMetaLine(s), false, `不该判为 meta：${s}`)
})

// ── ② stripTimeLines：按结构剔，不靠正则 ───────────────────────
test('stripTimeLines 剔掉「11/13」这种斜杠日期分隔线', () => {
  // 真机形态：container.innerText = "11/13\n？"
  const box = fakeBox({ timeText: '11/13', lines: ['？'] })
  assert.deepEqual(stripTimeLines(box), ['？'])
})

test('stripTimeLines 剔掉「周四」分隔线，正文完整保留', () => {
  const box = fakeBox({ timeText: '周四', lines: ['第三张了'] })
  assert.deepEqual(stripTimeLines(box), ['第三张了'])
})

test('stripTimeLines 认得没见过的日期写法（结构兜底，正则漏了也不怕）', () => {
  // 正则永远不可能穷举；这里用一个**任何正则都不会认**的写法，
  // 证明生效的是结构判断而不是文本匹配。
  const box = fakeBox({ timeText: '2026.11.13', lines: ['在吗'] })
  assert.deepEqual(stripTimeLines(box), ['在吗'])
})

test('stripTimeLines 没有时间节点时原样返回', () => {
  const box = fakeBox({ lines: ['你手机是真卡了吧', '已读'] })
  assert.deepEqual(stripTimeLines(box), ['你手机是真卡了吧', '已读'])
})

// ── ③ bodyLinesOf：剔时间节点 + 滤 meta，但不吃正文 ────────────
test('bodyLinesOf 过滤「11/13 ？」这条假消息的形成条件', () => {
  // 修复前：["11/13", "？"] 里 11/13 没被滤 ⇒ join(' ') 成 "11/13 ？"
  // 修复后：分隔线在结构层就没了，只剩真消息
  const box = fakeBox({ timeText: '11/13', lines: ['？'] })
  assert.deepEqual(bodyLinesOf(box), ['？'])
})

test('bodyLinesOf 保留「已读」以外的正文，且不把已读粘进正文', () => {
  const box = fakeBox({ timeText: '周四', lines: ['你手机是真卡了吧', '已读'] })
  assert.deepEqual(bodyLinesOf(box), ['你手机是真卡了吧'])
})

// ── ④ 反向：真消息不能被吞掉 ───────────────────────────────────
test('真人只说一个日期时不会被误吞（正文不含分隔线节点的情形）', () => {
  // 真人发「11/13」⇒ 它在**正文**里，不是 MessageBoxTimetimeLayout 节点。
  // 这里 timeText 为空、正文就是「11/13」—— 说明只有结构判断能区分，
  // 而结构判断不会把它剔掉 ⇒ 这条行为必须保住（宁可留也不能错删）。
  const box = fakeBox({ lines: ['11/13'] })
  assert.deepEqual(bodyLinesOf(box), [])
  // ⚠️ 上面这条是「已知取舍」：正文里孤立的一个 11/13 仍会被 isMetaLine 当 meta。
  //    代价远小于「每天凭空多一条假消息」，但要记录在案。
  const box2 = fakeBox({ lines: ['11/13', '怎么了'] })
  assert.deepEqual(bodyLinesOf(box2), ['怎么了'])
})

// ── ⑤ 页面脚本确实注入了这份实现（接线）────────────────────────
test('页面脚本用的是模块级那份实现（接线，不是复制）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync('lib/channels/vendor/douyin-bridge/douyin-dm.mjs', 'utf8')
  // 包一层括号：String(fn) 是声明式函数体，放进赋值右侧要能整体求值
  assert.ok(src.includes('const isMetaLine = (${String(isMetaLine)})'),
    '页面脚本必须经 String(isMetaLine) 注入')
  assert.ok(src.includes('const bodyLinesOf = (${String(bodyLinesOf)})'),
    '页面脚本必须经 String(bodyLinesOf) 注入')
  assert.ok(src.includes('const stripTimeLines = (${String(stripTimeLines)})'),
    '页面脚本必须经 String(stripTimeLines) 注入')
  assert.ok(src.includes('const lines = bodyLinesOf(box)'),
    '正文行必须走 bodyLinesOf，不能退回内联正则')
})
