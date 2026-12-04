import { readFileSync, writeFileSync } from 'node:fs';
{
  const p = 'lib/persona.js';
  const lines = readFileSync(p, 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('export const MOOD_KEYS'));
  lines[i] = "export const MOOD_KEYS = ['开心', '感动', '想念', '担心', '委屈', '生气', '失落', '低落', '元气', '慵懒', '犯懒', '好久不见'];";
  writeFileSync(p, lines.join('\n'));
}
{
  const p = 'lib/client.persona.js';
  const src = readFileSync(p, 'utf8');
  const oldDesc = '可写 开心 / 感动 / 想念 / 担心 / 委屈 / 生气 / 失落 / 低落 / 元气 / 犯懒 / 好久不见';
  const newDesc = '可写 开心 / 感动 / 想念 / 担心 / 委屈 / 生气 / 失落 / 低落 / 元气 / 慵懒 / 犯懒 / 好久不见';
  if (!src.includes(oldDesc)) throw new Error('desc not found');
  writeFileSync(p, src.replace(oldDesc, newDesc));
}
console.log('patched 3');
