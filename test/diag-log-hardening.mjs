/**
 * 诊断日志收尾（D）：
 *   ① sanitizeDetail 遇到自引用数组不能无限递归；
 *   ② 减少过度脱敏：模型名 / 普通 Bearer 错误文案不该被隐去，真实密钥继续隐；
 *   ③ 不走 DiagLog 的 this.log() 也要脱敏（lib/index.js 的日志桥改用 hostLogger）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('diag-hardening-');
const { DiagLog, redactText } = await import('../lib/diag-log.js');
const { hostLogger } = await import('../lib/index-context.js');
const { openDatabase } = await import('../lib/db.js');

// 拼出来的假密钥：写死像密钥的字面量会被仓库密钥扫描误伤
const REAL_SK = `sk-${'a1b2c3d4'.repeat(4)}`; // 32 位连续字母数字
const REAL_BEARER = `${'Ab1'.repeat(8)}`;      // 24 位、含数字

{
	// ① 自引用数组：以前 Array 分支不进 seen，无限递归爆栈
	const db = openDatabase();
	const d = new DiagLog({ db, log: () => {} });
	const arr = [];
	arr.push(arr);
	assert.doesNotThrow(() => d.add('loop-array', { list: arr }), '自引用数组不能爆栈');
	const entry = d.list()[0];
	assert.equal(entry.detail.list[0], '[循环引用]', '循环处要换成占位符');
	// 嵌套对象里的自引用数组同样要兜住
	const inner = [];
	inner.push({ back: inner });
	assert.doesNotThrow(() => d.add('loop-array-nested', { nested: inner }), '嵌套自引用数组也不能爆栈');
	db.close();
}

{
	// ② 过度脱敏：模型名不是密钥
	assert.equal(redactText('sk-learn-assistant-v2'), 'sk-learn-assistant-v2', '模型别名不能被当成密钥隐去');
	assert.ok(redactText('model: "sk-learn-assistant-v2"').includes('sk-learn-assistant-v2'));
	assert.equal(redactText('Bearer authentication failed'), 'Bearer authentication failed', '普通错误文案不能被当成令牌隐去');
	// 但真实密钥必须继续隐
	assert.ok(!redactText(REAL_SK).includes('a1b2c3d4'), `真实 sk- 密钥必须隐去：${redactText(REAL_SK)}`);
	assert.ok(!redactText(`Bearer ${REAL_BEARER}`).includes('Ab1'), '真实 Bearer 令牌必须隐去');
	// sk- 规则按「sk- 后总长 ≥20」判断：分段短、没有 16 位连续段的 proj key 也要隐去。
	const SK_PROJ = `sk-proj-${'a1B2c3D4'.repeat(4)}`;
	const SK_ANT = `sk-ant-api03-${'e5F6g7H8'.repeat(4)}`;
	const SK_SHORT_SEG = ['sk-proj', 'cE1fC6', 'xC8bH6', 'aB3'].join('-'); // 22 位、最长连续段 6
	for (const key of [SK_PROJ, SK_ANT, SK_SHORT_SEG]) {
		assert.equal(redactText(key), '[已隐去]', `长 sk- 密钥必须整段隐去：${key}`);
	}
	// 边界：sk- 后 19 位保留、20 位隐去（上面注释里的取舍由这条钉住）。
	const SK_TAIL_19 = `${'a1B2c3D4'.repeat(2)}i9J`;
	const SK_TAIL_20 = `${SK_TAIL_19}k`;
	assert.equal(redactText(`sk-${SK_TAIL_19}`), `sk-${SK_TAIL_19}`, '19 位不隐去');
	assert.equal(redactText(`sk-${SK_TAIL_20}`), '[已隐去]', '20 位隐去');
	// 裸 JWT / Bearer JWT：三段 base64url，整段隐去。
	const JWT = `eyJ${'a1B2c3D4'.repeat(3)}.${'e5F6g7H8'.repeat(3)}.${'i9J0k1L2'.repeat(3)}`;
	assert.equal(redactText(JWT), '[已隐去]', '裸 JWT 必须隐去');
	assert.equal(redactText(`Bearer ${JWT}`), 'Bearer [已隐去]', 'Bearer JWT 必须隐去');
	// 不能误伤：模型名 / 版本后缀 / uid / 时间戳 / 版本号 / 已脱敏占位符。
	for (const s of ['sk-learn-assistant-v2', 'sk-gpt-4o-20241022', '7000000000000000001', '1735689600000', 'v0.19.49', '[REDACTED_TOKEN] failed']) {
		assert.equal(redactText(s), s, `普通文本不能被误伤：${s}`);
	}
	// Authorization 头仍然整段隐（占位符也一样）
	assert.equal(redactText('Authorization: Basic {{SECRET_x}}'), 'Authorization: Basic [已隐去]');
}

{
	// ③ 日志桥：this.log() 的整句都过 redactText
	const messages = [];
	const log = hostLogger({ logger: { info: (m) => messages.push(m), warn: (m) => messages.push(m) } });
	log('warn', `请求失败（${REAL_SK}）`);
	assert.ok(!messages[0].includes('a1b2c3d4'), 'this.log() 里的密钥也要隐去');
	log('info', '模型 sk-learn-assistant-v2 已加载');
	assert.ok(messages[1].includes('sk-learn-assistant-v2'), '普通文案不能被误伤');
	// 接线：apply() 必须真的用 hostLogger，而不是原来那句直通
	const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
	assert.match(src, /const log = hostLogger\(ctx\);/, 'index.js 的日志桥没有接上 hostLogger');
}

console.log('diag-log-hardening ok');