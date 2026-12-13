/**
 * #346：表情名学习冷却 + 关面板失败降级。
 *
 * 背景：以前每次读消息发现看不懂的表情都会重建一次表情面板；面板弹出来后
 * 合成 Esc / 点空白并不可靠，于是面板反复自动弹出、挡着输入区。
 * 现在 10 分钟内最多学一次；关面板失败只 warn、不重试、不抛。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  learnMissingEmojiNames,
  buildEmojiNameMap,
  closeEmojiPanel,
  setBridgeWarn
} from '../lib/channels/vendor/douyin-bridge/douyin-dm.mjs';
import { describeMedia } from '../lib/channels/vendor/douyin-bridge/media.mjs';

const ok = (m) => console.log(`✓ ${m}`);

/** 假 browser：只满足 buildEmojiNameMap / closeEmojiPanel 的真实调用形状。 */
function makeBrowser({ escThrows = false } = {}) {
  const calls = { send: 0, builds: 0 };
  const panelItems = [];
  const browser = {
    sessionId: 'S',
    async send() {
      calls.send += 1;
      if (escThrows) throw new Error('esc boom');
      return {};
    },
    async eval(expr) {
      const e = String(expr);
      if (e.includes('messageMsgInputiconAction')) return true;
      if (e.includes('emojiEmojiItememojiItem')) { calls.builds += 1; return panelItems; }
      if (e.includes('emojiPanel') && e.includes('Boolean(')) return true;
      return null;
    }
  };
  return { browser, calls, panelItems };
}

// ── ① 冷却：10 分钟内多次 miss 只建一次表；冷却过后允许再学 ──
{
  setBridgeWarn(() => {});
  const T0 = 1_000_000;
  const { browser, calls, panelItems } = makeBrowser();
  panelItems.push({ src: 'https://p3-sign.douyinpic.com/obj/im-resource/aaa.png?x=1', name: '比心' });

  const a = { type: 'emoji', media: { src: 'https://p26-sign.douyinpic.com/obj/im-resource/aaa.png?y=9' } };
  await learnMissingEmojiNames({ browser, msgs: [a], now: T0 });
  assert.equal(calls.builds, 1, '第一次 miss 要建一次表');
  assert.equal(a.media.name, '比心', '建表后按路径（忽略 CDN 子域名/查询串）查到名字');
  ok('① 第一次 miss 建表并补上名字');

  const b = { type: 'emoji', media: { src: 'https://p9-sign.douyinpic.com/obj/im-resource/bbb.png?z=3' } };
  const miss = await learnMissingEmojiNames({ browser, msgs: [b], now: T0 + 5 * 60_000 });
  assert.equal(calls.builds, 1, '冷却期内不再建表');
  assert.equal(miss, 1, '冷却期内仍缺名字');
  assert.equal(b.media.name, undefined, '冷却期内不重建，名字留空');
  assert.equal(describeMedia(b), '[表情]', '缺名字时回落 [表情] 占位（现状行为）');
  ok('① 冷却期内（5 分钟）不再建表，回落 [表情]');

  panelItems.push({ src: 'https://p3-sign.douyinpic.com/obj/im-resource/bbb.png', name: '笑死' });
  await learnMissingEmojiNames({ browser, msgs: [b], now: T0 + 10 * 60_000 });
  assert.equal(calls.builds, 2, '冷却过后允许再学一次');
  assert.equal(b.media.name, '笑死', '冷却过后的重建要能补上新表情');
  ok('① 冷却过后（10 分钟）允许再学');
}

// ── ③ 关面板失败：Esc / 点击关闭都抛错 → 不重试、不抛出、只 warn 一次 ──
{
  const warns = [];
  setBridgeWarn((m) => warns.push(m));

  const esc = makeBrowser({ escThrows: true });
  const items = await buildEmojiNameMap(esc.browser); // 不抛 = 通过
  assert.deepEqual(items, []);
  assert.equal(esc.calls.send, 1, 'Esc 只尝试一次，不重试');
  assert.equal(warns.length, 1, 'Esc 关闭失败要 warn 一次');
  assert.match(warns[0], /Esc/, 'warn 要说清是 Esc 关闭失败');
  ok('③ Esc 关闭失败：不抛出、不重试、只 warn');

  let evalCalls = 0;
  const bad = { async eval() { evalCalls += 1; throw new Error('close boom'); } };
  await closeEmojiPanel(bad); // 不抛 = 通过
  assert.equal(evalCalls, 1, '点击关闭只尝试一次，不重试');
  assert.equal(warns.length, 2, '点击关闭失败要 warn 一次');
  assert.match(warns[1], /点击关闭/, 'warn 要说清是点击关闭失败');
  ok('③ 点击关闭失败：不抛出、不重试、只 warn');
}

// ── ④ 接线：readDMDom 的读消息路径真的走冷却判断，而不是直接建表 ──
{
  const src = readFileSync(new URL('../lib/channels/vendor/douyin-bridge/douyin-dm.mjs', import.meta.url), 'utf8');
  const at = src.indexOf('async function readDMDom');
  assert.ok(at >= 0, '找不到 readDMDom');
  const end = src.indexOf('\nexport async function sendDM', at);
  assert.ok(end > at, '找不到 readDMDom 的结尾');
  const body = src.slice(at, end);
  assert.match(body, /learnMissingEmojiNames\(\{\s*browser,\s*msgs\s*\}\)/, 'readDMDom 必须调用 learnMissingEmojiNames');
  assert.equal((body.match(/learnMissingEmojiNames\(/g) || []).length, 1, '读消息路径只该有一处冷却入口');
  assert.ok(!/buildEmojiNameMap\s*\(/.test(body), 'readDMDom 不能绕过冷却直接建表');
  ok('④ 读消息路径确实经过冷却判断');
}

console.log('\ndouyin-emoji-cooldown ok');