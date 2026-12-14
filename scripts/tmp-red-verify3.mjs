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

const disableIdempotent = (s) => s.replace(
  "\tif (key !== '') {\n\t\tconst hit = db.prepare(\"SELECT id FROM memory WHERE character_id = 'feiyu' AND source_message_id = ? AND status = 'active' LIMIT 1\").get(key);\n\t\tif (hit) { touch(hit.id); return { inserted: false, reason: 'idempotent', id: hit.id, key }; }\n\t}",
  '\tif (false) {\n\t\t// 关掉幂等查重（红验证用）\n\t}'
);
const disableContent = (s) => s.replace(
  "\tconst prev = db.prepare(\"SELECT id, content FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND channel_id = ? AND status = 'active'\")\n\t\t.all(ownerId, String(msg?.channelId ?? ''));\n\tconst dup = prev.find((r) => {",
  "\tif (false) {\n\t\tconst prev = [];\n\t\tconst dup = prev.find((r) => {"
).replace(
  "\tif (dup) { touch(dup.id); return { inserted: false, reason: 'same-content', id: dup.id, key }; }\n\n\tconst result = db.prepare(`",
  "\t\tif (dup) { touch(dup.id); return { inserted: false, reason: 'same-content', id: dup.id, key }; }\n\t}\n\n\tconst result = db.prepare(`"
);

const scenarios = [
  {
    name: 'E 抖音键不含 uid（回到 douyin:<id>）⇒ 跨人吞记忆',
    file: SM,
    apply: (s) => s.replace(
      "\t\tconst uid = String(m?.userId ?? '').trim().replace(/^douyin:/, '');\n\t\treturn /^\\d+$/.test(uid) ? `douyin:${uid}:${id}` : '';",
      "\t\treturn `douyin:${id}`;"
    ),
    expect: ['⑩'],
  },
  {
    name: 'F 正文兜底整段砍掉（回到「有 id 就不判重」）⇒ occ 递增落多行',
    file: SM,
    apply: disableContent,
    expect: ['⑪'],
  },
  {
    name: 'G QQ 日期退回处理时刻 ⇒ 隔天重放落两行',
    file: IX,
    apply: (s) => s.replace('realDay: unansweredDayOf(m, Date.now()),', 'realDay: unansweredDayOf({}, Date.now()),'),
    expect: ['⑫'],
  },
  {
    name: 'H 无 id 时写空串而不是 NULL',
    file: SM,
    apply: (s) => s.replace("key === '' ? null : key", "key"),
    expect: ['⑬'],
  },
  {
    name: 'A 两层都拆（幂等键 + 正文兜底都关）＝ 旧实现',
    file: SM,
    apply: (s) => disableContent(disableIdempotent(s)),
    expect: ['①', '②', '③ 之二'],
  },
  {
    name: 'D 正文兜底退回「最近 50 条」窗口',
    file: SM,
    apply: (s) => s.replace(
      "AND status = 'active'\")\n\t\t.all(ownerId,",
      "AND status = 'active' ORDER BY updated_at DESC LIMIT 50\")\n\t\t.all(ownerId,"
    ),
    expect: ['③'],
  },
  {
    name: 'C 把委托拆回内联（插入 SQL 回到 lib/index.js）',
    file: IX,
    apply: (s) => s.replace(
      [
        '\t\t\t\trememberUnanswered(db, worker, {',
        '\t\t\t\t\tperson, msg: m, where, ownerId: ownerOf(person),',
        '\t\t\t\t\tnow: clock.now(), realDay: unansweredDayOf(m, Date.now()),',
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
    expect: ['⑧'],
  },
  {
    name: 'A2 只拆幂等键一层（保留正文兜底）—— 纵深防御，**应当仍然绿**',
    file: SM,
    apply: disableIdempotent,
    expectGreen: true,
    expect: [],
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
    console.log(chk.stderr.split('\n').slice(0, 5).join('\n'));
    allOk = false; restore(sc.file); continue;
  }
  const r = run();
  restore(sc.file);
  if (sc.expectGreen) {
    const ok = r.exit === 0;
    if (!ok) allOk = false;
    console.log(`${ok ? '✅ 如预期仍绿' : '❌ 应当仍绿却红了'} | ${sc.name}`);
    console.log(`   exit=${r.exit} 通过=${r.passed.length} 失败=${r.failed.length}`);
    continue;
  }
  const hit = sc.expect.filter((e) => r.failed.some((f) => f.startsWith(e)));
  const ok = r.exit !== 0 && r.failed.length > 0 && hit.length === sc.expect.length;
  if (!ok) allOk = false;
  console.log(`${ok ? '✅ 真红' : '❌ 没红'} | ${sc.name}`);
  console.log(`   exit=${r.exit} 期望红组=${JSON.stringify(sc.expect)} 实际红组=${JSON.stringify([...new Set(r.failed)].map((x) => x.slice(0, 3)))}`);
}
const final = run();
console.log(`\n还原后：exit=${final.exit} 通过=${final.passed.length} 失败=${final.failed.length}`);
if (final.exit !== 0) { allOk = false; console.log(final.out.split('\n').slice(-25).join('\n')); }
console.log(allOk ? '\n✅ 红验证全部有效' : '\n❌ 红验证有无效项');
process.exit(allOk ? 0 : 1);
