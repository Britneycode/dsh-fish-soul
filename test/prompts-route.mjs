// 提示词路由（lib/routes-prompts.js）—— 安全面全在这里，之前零测试。
//
// 钉住：
//   ① 非法 key 一律 400，且**不产生任何文件**（路径穿越的唯一入口是写路径）
//   ② 保存后立刻生效，并回读确认（不是只信 writeFileSync 没抛）
//   ③ 清空 / 纯零宽 = 恢复默认（判空口径与读侧一致，不能只 trim）
//   ④ reset 删文件；文件是目录 / 被占用时不吐原始 fs 错误串
//   ⑤ sameOrigin：跨站 POST 一律 403，且不落盘
//   ⑥ 超大内容被拒，不写进文件
//   ⑦ 写入是原子的：不留 .tmp 残骸
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handlePromptsRoute } from '../lib/routes-prompts.js';

const dir = mkdtempSync(join(tmpdir(), 'fish-prompts-route-'));
const promptsDir = join(dir, 'prompts');
const fileOf = (key) => join(promptsDir, `${key}.md`);

/** 最小 host：把 send / readBody / sameOrigin 变成可断言的形状。 */
async function call(path, { method = 'GET', body = null, crossSite = false } = {}) {
	const out = { status: 0, data: null };
	const req = { headers: crossSite ? { 'sec-fetch-site': 'cross-site' } : {} };
	const handled = await handlePromptsRoute({
		method, path, req,
		send: (status, data) => { out.status = status; out.data = data; },
		readBody: async () => (body === null ? '' : JSON.stringify(body)),
		sameOrigin: (r) => (r.headers['sec-fetch-site'] ?? 'none') !== 'cross-site',
		deps: { promptsDir: dir },
	});
	return { handled, ...out };
}

try {
	// ① 非法 key ⇒ 400，且不落盘
	{
		for (const bad of ['../evil', 'nope', 'constructor', '__proto__', 'a/b']) {
			const r = await call('/prompts/save', { method: 'POST', body: { key: bad, text: 'X' } });
			assert.equal(r.status, 400, `①非法 key ${bad} 要 400，实际 ${r.status}`);
			assert.ok(!existsSync(join(dir, 'evil.md')), '①不能写到目录外');
		}
		assert.ok(!existsSync(promptsDir) || readdirSync(promptsDir).length === 0, '①非法 key 不能产生任何文件');
		console.log('✓ ① 非法 key → 400 且不落盘');
	}

	// ② 保存后立刻生效并回读
	{
		const r = await call('/prompts/save', { method: 'POST', body: { key: 'lived', text: '我的活人规则' } });
		assert.equal(r.status, 200, '②保存应 200');
		assert.equal(r.data.saved.effective, '我的活人规则', '②回读的生效文本要与写入一致');
		assert.equal(readFileSync(fileOf('lived'), 'utf8'), '我的活人规则', '②文件内容要真的落盘');
		const st = await call('/prompts/state');
		assert.equal(st.data.items.find((x) => x.key === 'lived').customized, true, '②状态要标已自定义');
		console.log('✓ ② 保存 → 生效 + 回读确认');
	}

	// ③ 清空 / 纯零宽 ⇒ 恢复默认（不能只 trim）
	{
		writeFileSync(fileOf('lived'), '临时内容', 'utf8');
		for (const blank of ['', '   \n ', '\u200B', ' \uFEFF \u200B ']) {
			writeFileSync(fileOf('lived'), '临时内容', 'utf8');
			const r = await call('/prompts/save', { method: 'POST', body: { key: 'lived', text: blank } });
			assert.equal(r.status, 200, `③${JSON.stringify(blank)} 保存应 200`);
			assert.ok(!existsSync(fileOf('lived')), `③${JSON.stringify(blank)} 应删掉文件（=恢复默认）`);
			assert.equal(r.data.items.find((x) => x.key === 'lived').customized, false, '③不能留下「已自定义」的假状态');
		}
		console.log('✓ ③ 清空 / 纯零宽 → 恢复默认（口径与读侧一致）');
	}

	// ④ reset：正常删；异常不吐原始 fs 错误
	{
		writeFileSync(fileOf('stickerCollect'), '我的规则', 'utf8');
		const ok = await call('/prompts/reset', { method: 'POST', body: { key: 'stickerCollect' } });
		assert.equal(ok.status, 200, '④reset 应 200');
		assert.equal(ok.data.reset.removed, true, '④reset 要报告删掉了');
		assert.ok(!existsSync(fileOf('stickerCollect')), '④文件要真的删掉');

		// 把文件位置换成同名目录：rmSync 会抛 EISDIR
		mkdirSync(fileOf('stickerCollect'));
		const bad = await call('/prompts/reset', { method: 'POST', body: { key: 'stickerCollect' } });
		assert.equal(bad.data.ok, false, '④目录导致的失败要报 ok:false');
		assert.ok(!/EISDIR|EPERM|EBUSY/.test(String(bad.data.error)), `④不能把原始 fs 错误串吐给面板：${bad.data.error}`);
		rmSync(fileOf('stickerCollect'), { recursive: true, force: true });
		console.log('✓ ④ reset 正常删；异常不吐原始 fs 错误');
	}

	// ⑤ 跨站 POST ⇒ 403，且不落盘
	{
		const r = await call('/prompts/save', { method: 'POST', crossSite: true, body: { key: 'lived', text: '被注入的规则' } });
		assert.equal(r.status, 403, `⑤跨站应 403，实际 ${r.status}`);
		assert.ok(!existsSync(fileOf('lived')), '⑤跨站请求不能写文件');
		console.log('✓ ⑤ 跨站 POST → 403 且不落盘');
	}

	// ⑥ 超大内容被拒
	{
		const huge = 'x'.repeat(300 * 1024);
		const r = await call('/prompts/save', { method: 'POST', body: { key: 'lived', text: huge } });
		assert.ok(r.data.ok === false || r.status === 400, '⑥超大内容要拒绝');
		assert.ok(!existsSync(fileOf('lived')), '⑥超大内容不能落盘');
		console.log('✓ ⑥ 超大内容 → 拒绝且不落盘');
	}

	// ⑦ 原子写：不留 .tmp 残骸
	{
		await call('/prompts/save', { method: 'POST', body: { key: 'lived', text: '正常内容' } });
		const leftovers = readdirSync(promptsDir).filter((f) => f.includes('.tmp-'));
		assert.deepEqual(leftovers, [], `⑦不能留下临时文件：${leftovers.join(',')}`);
		console.log('✓ ⑦ 原子写不留 .tmp 残骸');
	}

	// ⑧ 非 POST 的非 state 路径不处理（交回给上层）
	{
		const r = await call('/prompts/save', { method: 'GET' });
		assert.equal(r.handled, false, '⑧GET 非 state 路径应交回上层');
		console.log('✓ ⑧ 非 POST 的非 state 路径交回上层');
	}

	// ⑨ 占位符说明要真的透传到面板（第二步）—— 面板照着它渲染「能用哪些 {{xxx}}」
	{
		const st = await call('/prompts/state');
		const web = st.data.items.find((x) => x.key === 'webAvailable');
		assert.ok(Array.isArray(web.placeholders), '⑨每段都要有 placeholders 字段');
		const tool = web.placeholders.find((p) => p.name === 'tool');
		assert.ok(tool, '⑨webAvailable 必须列出 {{tool}}');
		assert.equal(tool.required, true, '⑨{{tool}} 要标成必填（删了会回退默认）');
		assert.ok(tool.desc, '⑨占位符要有说明，否则用户不知道填什么');
		const lived = st.data.items.find((x) => x.key === 'lived');
		assert.deepEqual(lived.placeholders, [], '⑨不含变量的段落给空数组，别塞 undefined');
		console.log('✓ ⑨ 占位符说明透传到面板');
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log('\nprompts-route ok');
