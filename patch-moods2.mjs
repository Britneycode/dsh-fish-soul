import { readFileSync, writeFileSync } from 'node:fs';

// ── persona.js：MOOD_KEYS 补上「元气」（life.js 的今日基调就会产出这个词） ──
{
  const p = 'lib/persona.js';
  const lines = readFileSync(p, 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('export const MOOD_KEYS'));
  if (i < 0) throw new Error('MOOD_KEYS not found');
  lines[i] = "export const MOOD_KEYS = ['开心', '感动', '想念', '担心', '委屈', '生气', '失落', '低落', '元气', '犯懒', '好久不见'];";
  writeFileSync(p, lines.join('\n'));
}

// ── behavior.js：今日基调的「元气」也要能对上人格卡里那条 ──
{
  const p = 'lib/behavior.js';
  const lines = readFileSync(p, 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('const MOOD_BUCKET'));
  if (i < 0) throw new Error('MOOD_BUCKET not found');
  lines[i] = "const MOOD_BUCKET = { 开心: '开心', 感动: '开心', 想念: '开心', 委屈: '低落', 失落: '低落', 担心: '低落', 生气: '生气' };";
  // 基调（tone）单独一条路：元气 / 慵懒 —— 以前只处理了慵懒，元气写了也白写
  const j = lines.findIndex((l, idx) => idx > i && l.startsWith('\tconst k = (label'));
  if (j < 0) throw new Error('moodStyle body not found');
  lines[j] = "\tconst k = (label && Object.hasOwn(moods, label) ? label : '') || MOOD_BUCKET[label] || (p?.tone && Object.hasOwn(moods, p.tone) ? p.tone : p?.tone === '慵懒' ? '犯懒' : '');";
  writeFileSync(p, lines.join('\n'));
}

// ── 面板文案：把可用标签写全，别再让用户猜 ──
{
  const p = 'lib/client.persona.js';
  const src = readFileSync(p, 'utf8');
  const oldDesc = '一行一条，比如「生气：只回几个字，句号结尾，不解释」；可写 开心 / 低落 / 生气 / 犯懒 / 好久不见，她正好是这个心情时才用上';
  const newDesc = '一行一条，比如「生气：只回几个字，句号结尾，不解释」；可写 开心 / 感动 / 想念 / 担心 / 委屈 / 生气 / 失落 / 低落 / 元气 / 犯懒 / 好久不见，她正好是这个心情时才用上';
  if (!src.includes(oldDesc)) throw new Error('panel desc not found');
  writeFileSync(p, src.replace(oldDesc, newDesc));
}

console.log('patched 2');