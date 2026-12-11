/**
 * douyin-util.mjs —— 解析工具（数量 / 时长 / 相对时间）
 * 拆自 dsh-douyin-bridge lib/douyin.mjs（MIT，commit 6e4bb7f），改动见同目录 README.md。
 */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 外层给了截止时间（deadlineMs，绝对毫秒）时，预算是否已用掉 —— 留 safetyMs 收尾。
 * deadlineMs <= 0 表示调用方没给预算，永不判耗尽（老调用方行为不变）。
 */
export function budgetSpent(deadlineMs, safetyMs = 6000, now = Date.now) {
  const d = Number(deadlineMs)
  if (!(d > 0)) return false
  return now() >= d - Math.max(0, Number(safetyMs) || 0)
}

/**
 * 会话名规范化（#379）。
 *
 * 抖音会话项的标题 innerText 里可能夹带零宽字符、换行后的时间尾巴或未读数。
 * 只 `trim()` 的话，零宽字符在报错文本里看不见，却会让 `===` 和 `includes`
 * 双双失配 —— 症状是「报找不到 X，现有列表第一个就是 X」。
 *
 * 只用于匹配与展示，不改写原值；名字本体里的普通空格保留，连续空白压成一个。
 * 不可见字符用 fromCharCode 拼，避免源码里出现看不见的字面量。
 */
export function normalizeChatName(raw) {
  const cc = String.fromCharCode
  const invis = new RegExp(
    '[' + cc(0x00) + '-' + cc(0x1f) + cc(0x7f) + '-' + cc(0x9f)
    + cc(0xad) + cc(0x200b) + '-' + cc(0x200f) + cc(0x2060) + cc(0xfeff) + ']',
    'g',
  )
  const first = String(raw == null ? '' : raw)
    .normalize('NFKC')
    .split(/\r\n|\r|\n/)
    .map((s) => s.replace(invis, '').replace(/\s+/g, ' ').trim())
    .find(Boolean) || ''
  return first
    .replace(/\s*(?:刚刚|昨天\s*\d{1,2}:\d{2}|\d{1,2}:\d{2}|\d+\s*(?:分钟|小时)前|\d+月\d+日)\s*$/, '')
    .replace(/\s+\d+\s*$/, '')
    .trim()
}

/**
 * 从会话行里挑出要点的目标（#379 审查修正，两处页面脚本共用）。
 *
 * 优先级：调用方传空名 → 第一项（旧行为）；原始名精确相等；规范化名相等；
 * 规范化包含。规范化只做兜底：
 *   · 非空原始名规范化后为空（如「刚刚」）⇒ 诚实失败，绝不回退第一项；
 *   · 规范化命中多个不同原始候选 ⇒ ambiguous，不按列表顺序猜。
 */
export function pickChatRow(rows, rawWant) {
  const wantRaw = String(rawWant == null ? '' : rawWant).trim()
  if (!wantRaw) return { row: rows[0] || null, how: 'first' }
  const exact = rows.filter((r) => String(r.name == null ? '' : r.name).trim() === wantRaw)
  if (exact.length) return { row: exact[0], how: 'exact' }
  const wantNorm = normalizeChatName(wantRaw)
  const normalized = rows.map((r) => normalizeChatName(r.name))
  if (!wantNorm) return { err: 'not found', available: normalized }
  const normed = rows.filter((r, i) => normalized[i] === wantNorm)
  if (normed.length === 1) return { row: normed[0], how: 'normalized' }
  if (normed.length > 1) return { err: 'ambiguous', available: normed.map((r) => String(r.name).trim()) }
  const loose = rows.filter((r, i) => normalized[i].includes(wantNorm))
  if (loose.length === 1) return { row: loose[0], how: 'includes' }
  if (loose.length > 1) return { err: 'ambiguous', available: loose.map((r) => String(r.name).trim()) }
  return { err: 'not found', available: normalized }
}

// ── 解析工具 ────────────────────────────────────────────────────

/** "11.7万" → 117000 */
export function parseCount(s) {
  const t = String(s || '').trim()
  const m = /^([\d.]+)\s*([万亿wkm]?)$/i.exec(t)
  if (!m) return 0
  const n = parseFloat(m[1])
  if (!Number.isFinite(n)) return 0
  const u = (m[2] || '').toLowerCase()
  const mul = u === '万' || u === 'w' ? 1e4
    : u === '亿' ? 1e8
      : u === 'k' ? 1e3
        : u === 'm' ? 1e6 : 1
  return Math.round(n * mul)
}

/** "08:28" → 508 */
export function parseDuration(s) {
  const parts = String(s || '').trim().split(':').map(Number)
  if (parts.some((x) => !Number.isFinite(x))) return 0
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

/** "5小时前" / "10月16日" → ISO */
export function parseTime(s, now = new Date()) {
  const t = String(s || '').trim()
  if (!t) return ''
  let d = null
  let m = /^(\d+)\s*(秒|分钟|小时|天)前$/.exec(t)
  if (m) {
    const n = Number(m[1])
    const u = m[2]
    const ms = u === '秒' ? n * 1000
      : u === '分钟' ? n * 60000
        : u === '小时' ? n * 3600000
          : n * 86400000
    d = new Date(now.getTime() - ms)
  } else if (t === '刚刚') d = now
  else if (t === '昨天') d = new Date(now.getTime() - 86400000)
  else if (t === '前天') d = new Date(now.getTime() - 2 * 86400000)
  else {
    m = /^(\d{1,2})月(\d{1,2})日$/.exec(t)
    if (m) {
      d = new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2]))
      if (d > now) d.setFullYear(d.getFullYear() - 1)
    }
  }
  return d ? d.toISOString() : ''
}
