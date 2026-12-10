/**
 * #346：表情名映射落 kv（进程重启不丢），新学到的名字增量写。
 *
 * 为什么需要：#346 的根因之一是映射表只在进程内（Map），宿主每次重启都冷启动，
 * 于是「总有不认识的表情」→ 总去重建面板。落盘后重启仍认得上一次学到的名字。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  EMOJI_NAMES_KV, readEmojiNames, mergeEmojiNames, bindDouyinEmojiStore
} from '../lib/channels/douyin-emoji-store.js';
import { rememberEmojiNames, lookupEmojiName, emojiNameCount, bindEmojiNameStore } from '../lib/channels/vendor/douyin-bridge/media.mjs';

const ok = (m) => console.log(`✓ ${m}`);
const dir = mkdtempSync(join(tmpdir(), 'emoji-store-'));
const dbPath = join(dir, 'soul.db');
let db1;
let db2;
try {
  db1 = new DatabaseSync(dbPath);
  db1.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');

  // 启动：空库读回空表，不报错
  bindDouyinEmojiStore(db1);
  assert.equal(emojiNameCount(), 0, '空库启动应为空表');
  ok('② 空库启动不报错');

  // 学到新名字 → 增量落盘
  rememberEmojiNames([{ src: 'https://p3-sign.douyinpic.com/obj/im-resource/a.png?x=1', name: '比心' }]);
  assert.deepEqual(readEmojiNames(db1), [{ key: '/obj/im-resource/a.png', name: '比心' }], '新学到的名字要按路径落 kv');
  ok('② 新学到的名字增量写进 kv');

  // 同一 key 不同 CDN 子域名 / query 仍查得到
  assert.equal(lookupEmojiName('https://p26-sign.douyinpic.com/obj/im-resource/a.png?y=2'), '比心');
  ok('② 查询按路径匹配，不受 CDN 子域名与签名影响');

  // 重复学习同一条不重复落盘
  rememberEmojiNames([{ src: 'https://p9-sign.douyinpic.com/obj/im-resource/a.png', name: '比心' }]);
  assert.equal(readEmojiNames(db1).length, 1, '同一路径不该写两条');
  mergeEmojiNames(db1, [{ key: '/obj/im-resource/a.png', name: '比心' }]);
  assert.equal(readEmojiNames(db1).length, 1, 'merge 也要按 key 去重');
  assert.equal(EMOJI_NAMES_KV, 'douyin.emojiNames');
  ok('② 去重生效');

  db1.close();
  db1 = undefined;

  // 新实例（模拟进程重启）从同一个库读回
  db2 = new DatabaseSync(dbPath);
  assert.deepEqual(readEmojiNames(db2), [{ key: '/obj/im-resource/a.png', name: '比心' }], '新实例要读得回');
  bindDouyinEmojiStore(db2); // 清空内存表后重新载入
  assert.equal(emojiNameCount(), 1, '重新绑定后进程内表应恢复');
  assert.equal(lookupEmojiName('https://p11-sign.douyinpic.com/obj/im-resource/a.png'), '比心');
  ok('② 新实例读得回，绑定后可直接查名');

  // 重启后继续增量写，旧名字保留
  rememberEmojiNames([{ src: 'https://p3-sign.douyinpic.com/obj/im-resource/b.png', name: '笑死' }]);
  assert.equal(readEmojiNames(db2).length, 2, '重启后学到的新名字继续增量落盘');
  assert.equal(readEmojiNames(db2).find((e) => e.key === '/obj/im-resource/a.png')?.name, '比心', '旧名字不能被覆盖');
  ok('② 重启后增量写、旧名字保留');
  db2.close();
  db2 = undefined;
} finally {
  // 断言失败时也要先关库再删目录：Windows 上被占用的文件 rmSync 会 EPERM，
  // 那样真正的断言错误会被清理异常盖掉（红验证时踩过）。
  try { db1?.close(); } catch { /* 已关或没打开 */ }
  try { db2?.close(); } catch { /* 已关或没打开 */ }
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 删不掉不影响测试结论 */ }
}

// vendor 层的绑定接口本身：load 会被采用，新增条目交给 save
{
  let saved = [];
  bindEmojiNameStore({
    load: () => [{ key: '/obj/im-resource/c.png', name: '开心' }],
    save: (added) => { saved = saved.concat(added); }
  });
  assert.equal(lookupEmojiName('https://p3-sign.douyinpic.com/obj/im-resource/c.png'), '开心');
  rememberEmojiNames([{ src: 'https://p3-sign.douyinpic.com/obj/im-resource/d.png', name: '绝了' }]);
  assert.deepEqual(saved, [{ key: '/obj/im-resource/d.png', name: '绝了' }]);
  bindEmojiNameStore(null);
  ok('② bindEmojiNameStore 直接可用：load 生效、save 收到增量');
}

// 宿主启动时真的绑定了存储（直接 import 剪不断，用源码级接线检查）
{
  const src = readFileSync(new URL('../lib/channels/douyin.js', import.meta.url), 'utf8');
  assert.match(src, /bindDouyinEmojiStore\(db\)/, 'DouyinChannel 构造时必须绑定表情名存储');
  assert.match(src, /setBridgeWarn\(/, '桥内 warn 要接到宿主日志');
  ok('② 宿主构造路径已接线');
}

console.log('\ndouyin-emoji-persist ok');