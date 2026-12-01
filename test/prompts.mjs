// 提示词外置（#263）：纯静态那几段允许用户整段覆盖。
//
// 钉住（每条对应一个会真出事的形态）：
//   ① 没有文件 ⇒ 用内置默认（不能返回空串，否则她连行为约束都没了）
//   ② 有文件 ⇒ 整段生效，逐字（不能悄悄加前缀/裁剪）
//   ③ 空文件 / 只有空白 ⇒ 回退默认（手滑清空 ≠ 关掉规则）
//   ④ 非法 key ⇒ 拒绝，绝不拼进文件路径（路径穿越）
//   ⑤ reset ⇒ 删掉文件、回到默认；不存在的文件返回 false 而不是报错
//   ⑥ 接线：persona 静态段真的用 promptOf('lived')（改了文件，人格段就变）
//   ⑦ 接线：LIVED 再导出的值与默认逐字一致（老引用方语义不变）
//   ⑧ 升级不覆盖：插件从不写用户文件（只有 reset 删）
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROMPT_KEYS, isPromptKey, isCustomized, promptOf, promptState, resetPrompt } from '../lib/prompts.js';

const dir = mkdtempSync(join(tmpdir(), 'fish-prompts-'));
const promptsDir = join(dir, 'prompts');
const write = (key, text) => { mkdirSync(promptsDir, { recursive: true }); writeFileSync(join(promptsDir, `${key}.md`), text, 'utf8'); };
const fileOf = (key) => join(promptsDir, `${key}.md`);

try {
	// ① 没有文件 ⇒ 内置默认
	{
		const got = promptOf('lived', { dir });
		assert.ok(got.length > 50, `①没文件时要给内置默认，实际长度 ${got.length}`);
		assert.equal(isCustomized('lived', { dir }), false, '①没文件时不算自定义');
		console.log('✓ ① 没有文件 → 内置默认');
	}

	// ② 有文件 ⇒ 整段生效，逐字
	{
		const mine = '这是我自己写的活人规则：别套模板。';
		write('lived', mine);
		assert.equal(promptOf('lived', { dir }), mine, '②文件内容要逐字生效');
		assert.equal(isCustomized('lived', { dir }), true, '②有文件时算自定义');
		console.log('✓ ② 有文件 → 逐字覆盖');
	}

	// ③ 空文件 / 只有空白 ⇒ 回退默认（不能变成「没有规则」）
	//    🔴 输入必须带非空白字符才算测到：第一版写纯空白，.trim() 之后本来就是空串，
	//       把 trim 去掉测试照样绿（假测试）。这里用「空白 + 一个零宽字符」，
	//       只有真的 trim 过才会变空。
	{
		const builtin = promptOf('antiDrift', { dir });
		for (const blank of ['   \n\t\n  ', ' \n\u200B\n ', '\uFEFF\n\n']) {
			write('antiDrift', blank);
			const got = promptOf('antiDrift', { dir });
			assert.equal(got, builtin, `③只有空白要回退默认，实际拿到 ${JSON.stringify(got.slice(0, 20))}`);
			assert.ok(got.length > 20, '③回退后仍然非空');
		}
		// 反向：真的写了内容就不能被回退（防止「一律回退」也能过）
		write('antiDrift', '我自己的防注入规则');
		assert.equal(promptOf('antiDrift', { dir }), '我自己的防注入规则', '③有实质内容时必须生效');
		console.log('✓ ③ 只有空白 → 回退默认；有内容 → 生效');
	}

	// ④ 非法 key ⇒ 拒绝
	//    ⚠️ 这里只测「读函数不认非法 key」。路径穿越的真实风险在**写路径**
	//    （routes-prompts.js），由 test/prompts-route.mjs ① 覆盖 ——
	//    别再写「不能写到目录外」这种断言：promptOf 本来就不写文件，永远不会红。
	{
		for (const bad of ['../evil', 'nope', '', 'LIVED', 'a/b', 'constructor', '__proto__']) {
			assert.equal(isPromptKey(bad), false, `④${JSON.stringify(bad)} 不该被认作合法 key`);
			assert.equal(promptOf(bad, { dir }), '', `④非法 key 要返回空串：${bad}`);
		}
		assert.equal(resetPrompt('../evil', { dir }), false, '④reset 非法 key 不能删到别处');
		console.log('✓ ④ 非法 key（含原型链键）一律拒绝');
	}

	// ⑤ reset ⇒ 删文件回默认；不存在时返回 false
	{
		write('stickerCollect', '我的收藏规则');
		assert.equal(isCustomized('stickerCollect', { dir }), true, '⑤先确认已自定义');
		assert.equal(resetPrompt('stickerCollect', { dir }), true, '⑤reset 要报告删掉了');
		assert.equal(existsSync(fileOf('stickerCollect')), false, '⑤文件要真的删掉');
		assert.equal(isCustomized('stickerCollect', { dir }), false, '⑤reset 后回到默认');
		assert.equal(resetPrompt('stickerCollect', { dir }), false, '⑤再 reset 一次返回 false，不抛错');
		console.log('✓ ⑤ reset 删文件回默认；重复 reset 不抛错');
	}

	// ⑥ 接线：人格静态段真的走 promptOf('lived')
	{
		const { loadPersona } = await import('../lib/persona.js');
		const mine = '接线验证：这一句应该出现在人格静态段里。';
		write('lived', mine);
		// loadPersona 读的是 dir 下的人格卡；用临时目录放一张最小卡
		writeFileSync(join(dir, 'persona.json'), JSON.stringify({ data: { name: '测试', description: '测试人设', extensions: { fish_soul: {} } } }), 'utf8');
		const p = loadPersona(dir, () => {});
		assert.ok(String(p.staticText).includes(mine), '⑥改了 prompts/lived.md 之后人格静态段要跟着变（接线没断）');
		console.log('✓ ⑥ 接线：人格静态段真的读 promptOf(lived)');
	}

	// ⑦ 编码损坏 / 超大文件不能静默生效
	//    🔴 这两格第一版没测：readFileSync 对坏字节**从不抛错**，只会变成 U+FFFD
	//    乱码然后静默进提示词；8MB 文件也会原样进提示词。
	{
		// 必须从 PROMPT_DEFAULTS 取内置值：此时 lived.md 可能还是 ⑥ 写的用户内容，
		// 用 promptOf() 拿到的是它，不是默认（第一版就错在这，红在 ⑥ 而不是 ⑦）。
		const { PROMPT_DEFAULTS } = await import('../lib/prompts.js');
		const builtin = PROMPT_DEFAULTS.lived;
		mkdirSync(promptsDir, { recursive: true });
		// 无效 UTF-8 字节（UTF-16LE 记事本另存的典型形态）
		writeFileSync(fileOf('lived'), Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x80, 0x81]));
		assert.equal(promptOf('lived', { dir }), builtin, '⑦坏字节要回退默认，不能拿乱码当规则');

		// 超过上限
		writeFileSync(fileOf('lived'), 'x'.repeat(300 * 1024), 'utf8');
		assert.equal(promptOf('lived', { dir }), builtin, '⑦超大文件要回退默认');
		console.log('✓ ⑦ 编码损坏 / 超大文件 → 回退默认（不静默生效）');
	}

	// ⑧ 插件从不写用户文件：读完不产生文件
	{
		const before = PROMPT_KEYS.filter((k) => existsSync(fileOf(k))).length;
		for (const k of PROMPT_KEYS) promptOf(k, { dir });
		promptState({ dir });
		const after = PROMPT_KEYS.filter((k) => existsSync(fileOf(k))).length;
		assert.equal(after, before, '⑧只是读取不能凭空造出文件（升级不覆盖用户配置）');
		console.log('✓ ⑧ 读取不写文件（升级不会覆盖用户配置）');
	}

	// ⑩ 占位符渲染（第二步）
	{
		const { renderPrompt, PLACEHOLDERS, REQUIRED_PLACEHOLDERS } = await import('../lib/prompts.js');
		// 默认文本：tool 被替换成实际值
		const out = renderPrompt('webAvailable', { tool: 'web_search' }, { dir });
		assert.ok(out.includes('web_search'), '⑩占位符要替换成实际值');
		assert.ok(!out.includes('{{tool}}'), '⑩替换后不该残留占位符');

		// 必填占位符被删 → 回退默认
		write('webAvailable', '随便写一句，不带占位符');
		const back = renderPrompt('webAvailable', { tool: 'x' }, { dir });
		assert.ok(back.includes('可以先用'), '⑩删掉必填占位符要回退默认');
		assert.ok(back.includes('x'), '⑩回退默认后占位符仍要填值');

		// 写错名字 → 回退默认（必填还在时也要能抓到）
		write('webAvailable', '可以先用 {{tool}} 查，或者 {{toolz}}');
		const bad = renderPrompt('webAvailable', { tool: 'x' }, { dir });
		assert.ok(bad.includes('可以先用'), '⑩未登记占位符要回退默认');
		assert.ok(!bad.includes('toolz'), '⑩不能静默残留未知占位符');

		// 不带占位符的段落，占位符是空的（不崩）
		assert.equal(renderPrompt('lived', {}, { dir }).length > 50, true, '⑩无占位符段落照常返回');
		console.log('✓ ⑩ 占位符替换 / 必填缺失回退 / 写错名字回退');
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log('\nprompts ok');
