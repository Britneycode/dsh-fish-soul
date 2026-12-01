import { readFileSync, writeFileSync } from 'node:fs';
const P = 'lib/soul-memory.js';
let src = readFileSync(P, 'utf8');

const BS = String.fromCharCode(92); // 反斜杠，避免被任何一层吃掉

// ① 新增判据函数（放在 digitSignature 后面）
const digitAnchor = '/** 句子里的数字序列。600 集和 698 集、2323 秒和 3038 秒是不同的东西。 */\nconst digitSignature = (s) => (String(s ?? \'\').match(/' + BS + 'd+/g) ?? []).join(\',\');';
const digitReplacement = digitAnchor + `

/**
 * 是不是「同一句话重复了不同的次数」。
 *
 * 判重比的是**剥掉包装后的正文**（见 stripUnansweredPrefix），于是长度护栏
 * 天然会把重复次数不同的短消息判成两条：发 1 个【表情】和连发 3 个，正文长度 4 vs 12，
 * 比值 3 越界。而在抖音私信里刷表情 / 连打「哈哈哈」正是最常见的行为 ——
 * 那会重新长出用户抱怨的那类重复记忆。
 *
 * 判据要精确：整串恰好是较短串的整数倍重复，才算同一条。这样
 * 「喜欢猫」/「喜欢猫和狗」、「2323 秒」/「3038 秒」都不会被误伤。
 */
function isRepeatedPhrase(a, b) {
	const x = norm(a);
	const y = norm(b);
	if (x === '' || y === '') return false;
	const [short, long] = x.length <= y.length ? [x, y] : [y, x];
	if (long.length < short.length * 2) return false;
	return long.length % short.length === 0 && long === short.repeat(long.length / short.length);
}`;

if (!src.includes(digitAnchor)) { console.error('NO MATCH digitAnchor'); process.exit(1); }
src = src.replace(digitAnchor, digitReplacement);

// ② 在 sameMeaning 里用它：重复倍率差异要先于长度护栏判掉
const o2 = "\tif (x === y) return true;\n\tconst ratio = y.length / x.length;";
const n2 = "\tif (x === y) return true;\n\t// 「1 个表情」vs「3 个表情」：长度护栏会判两条，但那是同一条消息。\n\t// 必须放在长度护栏**之前**判（护栏先返回 false 就轮不到它了）。\n\tif (isRepeatedPhrase(a, b)) return true;\n\tconst ratio = y.length / x.length;";
if (!src.includes(o2)) { console.error('NO MATCH sameMeaning'); process.exit(1); }
src = src.replace(o2, n2);

// ③ 文档补一条
const o3 = " * 「600 集」vs「698 集」）。";
const n3 = " * 「600 集」vs「698 集」）。同一句话重复不同次数（1 个表情 vs 3 个）算同一句。";
if (!src.includes(o3)) { console.error('NO MATCH doc'); process.exit(1); }
src = src.replace(o3, n3);

writeFileSync(P, src);
console.log('patched repeat rule');
