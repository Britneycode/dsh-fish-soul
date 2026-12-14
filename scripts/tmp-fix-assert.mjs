import fs from 'node:fs';
const p = 'test/memory-unanswered-idempotent.mjs';
let s = fs.readFileSync(p, 'utf8');
const once = (from, to, label) => {
  const i = s.indexOf(from);
  if (i < 0) throw new Error('missing: ' + label);
  s = s.replace(from, to);
};
const BT = String.fromCharCode(96);

once(
  [
    "test('⑫ QQ 日期取源消息发送时刻，而不是处理时刻', () => {",
    '  const yesterday = Date.UTC(2026, 11, 13, 15, 30);',
    '  const tomorrow = Date.UTC(2026, 11, 14, 15, 30);',
    "  assert.equal(unansweredDayOf({ timeMs: yesterday }, tomorrow), '2026-12-13');",
    "  assert.equal(unansweredDayOf({}, tomorrow), '2026-12-14', '缺时间戳才退回处理时刻');",
  ].join('\n'),
  [
    "test('⑫ QQ 日期取源消息发送时刻，而不是处理时刻', () => {",
    '  const yesterday = Date.UTC(2026, 11, 13, 15, 30);',
    '  const tomorrow = Date.UTC(2026, 11, 14, 15, 30);',
    "  assert.equal(unansweredDayOf({ timeMs: yesterday }, tomorrow), '2026-12-13');",
    "  assert.equal(unansweredDayOf({}, tomorrow), '2026-12-14', '缺时间戳才退回处理时刻');",
    "  // 接线：调用方必须把**源消息**传进去（只用纯函数测不出「调用方传的是处理时刻」）",
    "  const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');",
    "  const body = src.slice(src.indexOf('memorizeUnanswered(person, m) {'));",
    "  const fn = body.slice(0, body.indexOf('\\n\\t\\t\\t}'));",
    '  assert.match(fn, /unansweredDayOf\\(m[,)]/, 'realDay 必须由源消息时刻推，不能用处理时刻');',
    '  assert.doesNotMatch(fn, /realDayOf\\(Date\\.now\\(\\)\\)/, '不能用处理时刻当日历日');',
  ].join('\n'),
  'wire assertion',
);
fs.writeFileSync(p, s, 'utf8');
console.log('wire assertion added');
