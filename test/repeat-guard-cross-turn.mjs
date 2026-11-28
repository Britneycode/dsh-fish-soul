/**
 * 跨条复读守卫：跨话题 / 复述请求 / 队列重发三条边界的回归测试。
 *
 * 背景（2026-11-28 用户反馈「鱼有时候会发重复的话」）：
 * 守卫原来在「收到实质新入站消息」时把该频道的「刚发过的话」整份 delete。
 * 正常多轮对话里用户每轮都会说点新东西 ⇒ 守卫永远只有空历史 ⇒ 跨条复读基本没生效。
 * 改成标记 stale（说在旧话题里），并按话题新旧分档：
 *
 *   | 情况                    | 阈值        | 效果 |
 *   |-------------------------|-------------|------|
 *   | 一字不差                | —           | 始终拦（对方要求「再说一遍」时放行） |
 *   | 近义，同一段对话        | dice ≥ 0.80 | 拦 |
 *   | 近义，换了话题（stale） | dice ≥ 0.95 | 拦（换个说法放行） |
 *   | 短句（< 12 字）         | —           | 放行（防误杀「哈哈」） |
 *
 * ⚠️ stale 不能用「直接跳过近义判定」——群里任何人说一句话都会让记录变 stale，
 *    那等于把近义守卫整体关掉（独立审查 2026-11-28 指出）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const { findRepeatedParagraphs, normSentText } = await import('../lib/behavior.js');
const { ChatGateway } = await import('../lib/gateway.js');

// 长句样本：句子越短，改一个字对 bigram 相似度的影响越大，分档测不出来。
const base = '今天在公司加班到快十点才回来 路上还下着雨 到家整个人都湿透了 现在饿得前胸贴后背 冰箱里啥都没有';
const nearExact = '今天在公司加班到快十点才回来 路上还下着雨 到家整个人都湿透了 现在饿得前胸贴后背 冰箱里啥也没有'; // 改 1 字
const paraphrase = '今天在公司加班到快十点才回来 路上还下着雨 到家整个人都湿透了 现在饿得前胸贴后背 冰箱里什么都没有'; // 改 2 字
const different = '刚才那班加得我快散架了 回来路上雨大得很 现在就想找点吃的 家里一点存货都没';

const gwOf = () => Object.assign(Object.create(ChatGateway.prototype), {
  note: () => {},
  recentSent: new Map(),
  lastInbound: new Map()
});
const row = { channel_id: 'private:10001', title: '测试' };

const histWith = (now, { stale }) => [{ at: now - 60_000, norm: normSentText(base), stale }];
const hit = (hist, text, now, extra = {}) => findRepeatedParagraphs(hist, [text], { now, ...extra }).length > 0;

test('一字不差：换了话题也拦（stale 不影响）', () => {
  const now = Date.now();
  assert.equal(hit(histWith(now, { stale: true }), base, now), true, '旧话题里原样复读也要拦');
});

test('近义分档：几乎原样（≥0.95）换话题也拦；换个说法（0.8~0.95）换话题放行', () => {
  const now = Date.now();
  assert.equal(hit(histWith(now, { stale: true }), nearExact, now), true, 'dice ≥0.95：换话题也算复读');
  assert.equal(hit(histWith(now, { stale: true }), paraphrase, now), false, 'dice <0.95：换话题后换个说法回答不拦');
  assert.equal(hit(histWith(now, { stale: false }), paraphrase, now), true, '同一段对话里 dice ≥0.8 仍拦');
});

test('完全换说法 / 无关新话不误杀', () => {
  const now = Date.now();
  assert.equal(hit(histWith(now, { stale: false }), different, now), false);
});

test('短句允许重复', () => {
  const now = Date.now();
  const h = [{ at: now - 60_000, norm: normSentText('哈哈哈哈'), stale: false }];
  assert.equal(hit(h, '哈哈哈哈', now), false);
});

test('对方要求「再说一遍」时放行原话（否则整轮静默）', () => {
  const now = Date.now();
  const hist = [{ at: now - 60_000, norm: normSentText(base), stale: true }];
  assert.equal(hit(hist, base, now, { allowRestate: true }), false, 'allowRestate 放过一字不差');
  assert.equal(hit(hist, base, now), true, '没有 restate 时照样拦');
});

test('shouldClearRecentSent：标 stale，不再清空整份记录', () => {
  const gw = gwOf();
  const ch = row.channel_id;
  gw.noteSent(row, [base]);
  assert.equal(gw.recentSent.get(ch).length, 1, 'noteSent 记了 1 条');
  assert.equal(gw.recentSent.get(ch)[0].stale, false, '刚发出去的话属于当前对话');

  assert.equal(gw.shouldClearRecentSent(ch, '今天上班累不累啊'), true, '实质新消息算换话题');
  assert.equal(gw.recentSent.get(ch).length, 1, '记录还在（不是清空）');
  assert.equal(gw.recentSent.get(ch)[0].stale, true, '旧记录被标成 stale');
  assert.equal(gw.lastInbound.get(ch).text, '今天上班累不累啊', '入站原文留了一份（复述请求要用）');

  gw.noteSent(row, [different]);
  gw.shouldClearRecentSent(ch, '嗯');
  assert.equal(gw.recentSent.get(ch).filter((h) => h.stale === false).length, 1, '「嗯」不清也不标记');
});

test('端到端：换话题后几乎原样复读被拦，换说法放行', () => {
  const gw = gwOf();
  const ch = row.channel_id;
  assert.deepEqual(gw.dropRepeats(row, [base]), [base], '第一轮放行');
  gw.noteSent(row, [base]);

  gw.shouldClearRecentSent(ch, '你今天吃什么了');

  assert.deepEqual(gw.dropRepeats(row, [base]), [], '换话题后一字不差复读照样拦');
  assert.deepEqual(gw.dropRepeats(row, [nearExact]), [], '换话题后几乎原样（≥0.95）也拦');
  assert.deepEqual(gw.dropRepeats(row, [paraphrase]), [paraphrase], '换说法回答旧问题放行');
});

test('端到端：对方说「再说一遍」时原话能重发', () => {
  const gw = gwOf();
  const ch = row.channel_id;
  gw.noteSent(row, [base]);
  gw.shouldClearRecentSent(ch, '你刚才说什么 我没看到');
  assert.deepEqual(gw.dropRepeats(row, [base]), [base], '明确要求复述时不拦');
});

test('dropRepeats 拦下时留 filtered 记录', () => {
  const noted = [];
  const gw = gwOf();
  gw.note = (kind, ev) => noted.push({ kind, ev });
  gw.noteSent(row, [base]);
  gw.shouldClearRecentSent(row.channel_id, '别的话题来了');
  gw.dropRepeats(row, [base]);
  assert.ok(noted.some((n) => n.kind === 'filtered' && String(n.ev?.reason ?? '').includes('跨条复读')));
});

test('noteOutboxSent：重发成功后真的记进守卫历史（打真方法，不 grep 源码）', () => {
  const gw = gwOf();
  const ch = row.channel_id;

  ChatGateway.prototype.noteOutboxSent.call(gw, { channel_id: ch, text: `[语音] ${base}` });
  const hist = gw.recentSent.get(ch);
  assert.equal(hist.length, 1, '重发成功的内容要进历史');
  assert.equal(hist[0].stale, false, '算当前对话说的话');
  assert.equal(hist[0].norm, normSentText(base), '[语音] 标记被剥掉，和前台路径落到同一个 norm');
  assert.equal(gw.dropRepeats(row, [base]).length, 0, '重发过的内容，下一轮原样复读要拦得住');

  ChatGateway.prototype.noteOutboxSent.call(gw, { channel_id: ch, text: '' });
  assert.equal(gw.recentSent.get(ch).length, 1, '空文本不记');
});

test('四个入站入口都接了「换话题」判定（QQ / B站 / 抖音私信 / 抖音群）', async () => {
  const { readFileSync } = await import('node:fs');
  const media = readFileSync(new URL('../lib/gateway-media.js', import.meta.url), 'utf8');
  const gwSrc = readFileSync(new URL('../lib/gateway.js', import.meta.url), 'utf8');
  const mediaCalls = media.split('this.shouldClearRecentSent?.(m.channelId, m.text)').length - 1;
  assert.equal(mediaCalls, 3, 'B站 / 抖音私信 / 抖音群 三个入口都要接（漏一个那个平台就永远不换话题）');
  assert.ok(gwSrc.includes('this.shouldClearRecentSent(m.channelId, m.text);'), 'QQ 入站也要接');
});
