import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const SM = 'lib/soul-memory.js';
const IX = 'lib/index.js';
const TEST = 'test/memory-unanswered-idempotent.mjs';

const run = () => {
  const r = spawnSync(process.execPath, [TEST], { encoding: 'utf8' });
  const out = (r.stdout || '') + (r.stderr || '');
  return {
    exit: r.status,
    failed: [...out.matchAll(/^✖ (.+?) \(/gm)].map((m) => m[1].trim()),
    passed: [...out.matchAll(/^✔ (.+?) \(/gm)].map((m) => m[1].trim()),
    out,
  };
};
const restore = (f) => execFileSync('git', ['checkout', 'HEAD', '--', f], { stdio: 'pipe' });

const scenarios = [
  {
    name: 'A 撤掉幂等键查重（① 整段关掉，语法仍正确）',
    file: SM,
    apply: (s) => s.replace(
      "\tif (key !== '') {\n\t\tconst hit = db.prepare(\"SELECT id FROM memory WHERE character_id = 'feiyu' AND source_message_id = ? AND status = 'active' LIMIT 1\").get(key);\n\t\tif (hit) { touch(hit.id); return { inserted: false, reason: 'idempotent', id: hit.id, key }; }\n\t}",
      '\tif (false) {\n\t\t// 关掉幂等查重（红验证用）\n\t}'
    ),
  },
  {
    name: 'B 幂等键里塞进 channelId（模拟"键含昵称 ⇒ 改名即失效"）',
    file: SM,
    apply: (s) => s.replace(
      "if (channel === 'douyin') return `douyin:${id}`;",
      "if (channel === 'douyin') return `douyin:${id}:${String(m?.channelId ?? '')}`;"
    ),
  },
  {
    name: 'C 把委托拆回内联（记忆插入 SQL 回到 lib/index.js）',
    file: IX,
    apply: (s) => s.replace(
      [
        '\t\t\t\trememberUnanswered(db, worker, {',
        '\t\t\t\t\tperson, msg: m, where, ownerId: ownerOf(person),',
        '\t\t\t\t\tnow: clock.now(), realDay: realDayOf(Date.now()),',
        '\t\t\t\t});',
      ].join('\n'),
      [
        "\t\t\t\tconst content = `${person.display_name || m.nickname || m.userId}在${where}说（当时没回）：${text.slice(0, 200)}`;",
        '\t\t\t\tconst nowVirtual = clock.now();',
        '\t\t\t\tconst oid = ownerOf(person);',
        "\t\t\t\tconst prev = db.prepare(\"SELECT id, content FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND channel_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 50\").all(oid, m.channelId);",
        "\t\t\t\tconst dup = prev.find((r) => { const tail = String(r.content).split('说（当时没回）：')[1]; return tail && (tail === text.slice(0, 200) || sameMeaning(tail, text.slice(0, 200))); });",
        "\t\t\t\tif (dup) { db.prepare('UPDATE memory SET updated_at = ? WHERE id = ?').run(nowVirtual, dup.id); return; }",
        '\t\t\t\tconst result = db.prepare(`',
        '\t\t\t\t\tINSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords,',
        "\t\t\t\t\t                    importance, emotion, source_session, created_at, updated_at, status)",
        "\t\t\t\t\tVALUES ('feiyu', ?, ?, ?, 'event', ?, ?, 1, 0, '', ?, ?, 'active')",
        '\t\t\t\t`).run(oid, sessionChannelOf(m.channelId), m.channelId, content,',
        '\t\t\t\t\ttokenizeForBm25(content), nowVirtual, nowVirtual);',
        '\t\t\t\tworker.enqueueRealtime(Number(result.lastInsertRowid), content);',
      ].join('\n')
    ),
  },
  {
    name: 'D 把正文判重退回「最近 50 条」窗口（旧实现的样子）',
    file: SM,
    apply: (s) => s.replace(
      "AND status = 'active'\")\n\t\t\t.all(ownerId,",
      "AND status = 'active' ORDER BY updated_at DESC LIMIT 50\")\n\t\t\t.all(ownerId,"
    ),
  },
];

let allOk = true;
for (const sc of scenarios) {
  const orig = fs.readFileSync(sc.file, 'utf8');
  const bad = sc.apply(orig);
  if (bad === orig) { console.log(`✖ ${sc.name} —— 补丁没命中`); allOk = false; restore(sc.file); continue; }
  fs.writeFileSync(sc.file, bad, 'utf8');
  const chk = spawnSync(process.execPath, ['--check', sc.file], { encoding: 'utf8' });
  if (chk.status !== 0) {
    console.log(`✖ ${sc.name} —— 坏版本语法就不对（不能当红验证）`);
    allOk = false; restore(sc.file); continue;
  }
  const r = run();
  restore(sc.file);
  const ok = r.exit !== 0 && r.failed.length > 0;
  if (!ok) allOk = false;
  console.log(`${ok ? '✅ 真红' : '❌ 没红'} | ${sc.name}`);
  console.log(`   exit=${r.exit}  红的组=${r.failed.length} ${JSON.stringify([...new Set(r.failed)].slice(0, 6))}`);
}
const final = run();
console.log(`\n还原后：exit=${final.exit} 通过=${final.passed.length} 失败=${final.failed.length}`);
if (final.exit !== 0) { allOk = false; console.log(final.out.split('\n').slice(-25).join('\n')); }
console.log(allOk ? '\n✅ 红验证全部有效' : '\n❌ 红验证有无效项');
process.exit(allOk ? 0 : 1);
