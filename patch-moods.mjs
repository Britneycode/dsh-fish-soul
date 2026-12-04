import { readFileSync, writeFileSync } from 'node:fs';

// ── 1) lib/persona.js：MOOD_KEYS 扩到情绪引擎真实产出的标签 ──
{
  const p = 'lib/persona.js';
  const lines = readFileSync(p, 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('export const MOOD_KEYS'));
  if (i < 0) throw new Error('MOOD_KEYS not found');
  lines[i] = "export const MOOD_KEYS = ['开心', '感动', '想念', '担心', '委屈', '生气', '失落', '低落', '犯懒', '好久不见'];";
  // 注释也改一下，写清「为什么是这些」
  lines[i - 1] = '/** 不同心情下她怎么说话（借鉴 Mirrai 的 imperfectionProfile：每个人不完美的样子随心情变）。\n *\n * 🔴 这里的键必须覆盖**情绪引擎真实会产出的标签**（behavior.js 的 MOODS：开心/感动/想念/担心/委屈/生气/失落）\n * 再加上今日基调的两个档（亢奋的「元气」走的是别的词）、犯懒、好久不见。\n * 以前只写了 5 个（开心/低落/生气/犯懒/好久不见），模型心情写在「委屈：…」时\n * `moodsOf` 直接把它丢掉 —— 保存接口还返回 200，用户那边就是「怎么写都存不下来」。\n */';
  writeFileSync(p, lines.join('\n'));
}

// ── 2) lib/behavior.js：moodStyle 先精确匹配标签，再回落到档位 ──
{
  const p = 'lib/behavior.js';
  const lines = readFileSync(p, 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('const MOOD_BUCKET'));
  const end = lines.findIndex((l, idx) => idx > start && l === '}' && lines[idx - 1].startsWith('\treturn k && moods[k]'));
  if (start < 0 || end < 0) throw new Error('moodStyle block not found');
  const block = [
    'const MOOD_BUCKET = { 开心: \'开心\', 感动: \'开心\', 想念: \'开心\', 委屈: \'低落\', 失落: \'低落\', 担心: \'低落\', 生气: \'生气\' };',
    '/**',
    ' * 心情 / 今天的基调 → 人格卡里「不同心情下怎么说话」的哪一条。',
    ' *',
    ' * 🔴 先看有没有**同名那条**（用户在人格里写了「委屈：…」就用委屈那条），',
    ' * 再回落到档位（委屈 → 低落）。以前只按档位查，写了「委屈：」的经验上等于没写。',
    ' */',
    'export function moodStyle(moods, p) {',
    '\tif (!moods) return \'\';',
    '\tconst label = String(p?.mood ?? \'\').trim();',
    '\tconst k = (label && Object.hasOwn(moods, label) ? label : \'\') || MOOD_BUCKET[label] || (p?.tone === \'慵懒\' ? \'犯懒\' : \'\');',
    '\treturn k && moods[k] ? `你${k === \'犯懒\' ? \'懒洋洋\' : k}的时候一般：${moods[k]}` : \'\';',
    '}',
  ];
  lines.splice(start, end - start + 1, ...block);
  writeFileSync(p, lines.join('\n'));
}

console.log('patched');