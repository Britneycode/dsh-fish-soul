/**
 * `package.json` 的格式必须逐字节等于「JSON 解析后再序列化」的结果。
 *
 * 为什么要有这个检查（2026-11-28）：
 *   这个仓库的约定是 **用字符串替换改 package.json**，不要 `JSON.stringify` 往返。
 *   原因：文件用 tab 缩进，而 agent 最顺手的写法是
 *     `pkg.scripts.test = x; writeFileSync(f, JSON.stringify(pkg, null, 2))`
 *   一旦缩进参数写成 2（或漏掉），**整份文件 diff 炸开**（73 行全变），
 *   review 时看不出真正改了什么。2026-11-28 我就在改 test 链时犯过一次。
 *
 *   现在的判据：文件内容 == `JSON.stringify(JSON.parse(内容), null, '\t') + '\n'`。
 *   按这个格式写出来的文件，往返一次**逐字节不变**；用了别的缩进或丢了结尾换行，
 *   往返结果就对不上 —— 这正是「被工具改写坏了」的机械特征。
 *
 * 边界：
 *   · 只检查格式，不检查内容（键序、字段值都不管）。
 *   · 全新手写文件也按同一判据 —— 反正结论一样：写成 tab + 结尾换行就过。
 *   · 报错会直接给出「怎么修」：字符串替换 or 用 tab 参数的往返。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const file = join(import.meta.dirname, '..', 'package.json');
const raw = readFileSync(file, 'utf8');

let parsed;
try {
	parsed = JSON.parse(raw);
} catch (e) {
	assert.fail(`package.json 不是合法 JSON：${e.message}`);
}

const canonical = `${JSON.stringify(parsed, null, '\t')}\n`;

if (raw !== canonical) {
	const a = raw.split('\n');
	const b = canonical.split('\n');
	let firstDiff = -1;
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] !== b[i]) {
			firstDiff = i;
			break;
		}
	}
	const show = (s) => (s === undefined ? '（没有这一行）' : JSON.stringify(s.slice(0, 90)));
	assert.fail(
		'package.json 的格式被改写了（应为 tab 缩进 + 结尾换行，且往返一次逐字节不变）。\n' +
			`第一个差异在第 ${firstDiff + 1} 行：\n` +
			`  现在：${show(a[firstDiff])}\n` +
			`  应该：${show(b[firstDiff])}\n` +
			'修法：别用 `JSON.stringify(pkg, null, 2)` 往返写回；\n' +
			"  要么字符串替换（`src.replace('\"a\": 1', '\"a\": 2')`），\n" +
			"  要么显式用 tab：`JSON.stringify(pkg, null, '\\t') + '\\n'`。"
	);
}

console.log('✓ package.json 格式合规（tab 缩进 + 结尾换行，往返逐字节一致）');
