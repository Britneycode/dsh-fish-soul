// 静默吞异常检查器（test/check-silent-catch.mjs）的测试。
//
// 为什么必须有（2026-11-30 亲自踩到）：
//   第一版把「理由」判成「注释字符数 ≥ 4」，于是现有代码里的 `/* 无 */`、
//   `/* 已删 */`、`/* 忽略 */`（都是 1~3 字的好理由）全部误报 —— **51 处**。
//   一条误报率 96% 的规则没人会留着，最后就是被 disable 掉。
//   ⇒ 规则的第一原则是零误报，所以「什么算写了理由」必须有测试钉住。
//
// 钉住：
//   ① 完全空的 catch {} / catch (e) {} ⇒ 报
//   ② 写了短注释（/* 无 */、/* 已删 */）⇒ 过（不能因为短就报）
//   ③ 有代码体的 catch ⇒ 过（不是静默吞掉）
//   ④ 占位词（TODO / 待补）⇒ 报（承认没想清楚不算理由）
//   ⑤ 字符串 / 注释里的花括号不能干扰配对（`'}'`、`// }`）
//   ⑥ 受检文件数必须 > 0（防闸门静默失效）
import assert from 'node:assert/strict';
import { findSilentCatches, checkSilentCatch } from './check-silent-catch.mjs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

// ① 空体 ⇒ 报
{
	assert.equal(findSilentCatches('try { a(); } catch {}').length, 1, '① catch {} 要报');
	assert.equal(findSilentCatches('try { a(); } catch (e) {}').length, 1, '① catch (e) {} 要报');
	assert.equal(findSilentCatches('try { a(); } catch (e) { }').length, 1, '① 带空格也要报');
	console.log('✓ ① 空体 catch ⇒ 报');
}

// ② 短注释 ⇒ 过（这是第一版误报 51 处的根因）
{
	for (const reason of ['/* 无 */', '/* 已删 */', '/* 忽略 */', '// x', '/* 没字幕 */']) {
		const src = `try { a(); } catch { ${reason} }`;
		assert.equal(findSilentCatches(src).length, 0, `② ${reason} 是理由，不能报`);
	}
	console.log('✓ ② 短注释也算理由（不因长度误报）');
}

// ③ 有代码体 ⇒ 过
{
	assert.equal(findSilentCatches('try { a(); } catch { return null; }').length, 0, '③ return 不是静默');
	assert.equal(findSilentCatches('try { a(); } catch (e) { log(e); }').length, 0, '③ 有副作用不是静默');
	assert.equal(findSilentCatches('try { a(); } catch { failures++; }').length, 0, '③ 计数不是静默');
	console.log('✓ ③ 有代码体 ⇒ 过');
}

// ④ 占位词 ⇒ 报
{
	for (const bad of ['/* TODO */', '/* 待补 */', '/* 待定 */', '/* XXX */']) {
		assert.equal(findSilentCatches(`try { a(); } catch { ${bad} }`).length, 1, `④ ${bad} 是占位，要报`);
	}
	console.log('✓ ④ 占位词不算理由');
}

// ⑤ 字符串 / 注释里的花括号不能干扰配对
{
	// 字符串里的 `}` 若被当配对，catch 体会被算成「有代码」而漏报
	assert.equal(findSilentCatches("try { a('}'); } catch {}").length, 1, '⑤ 字符串里的 } 不能被当配对');
	// 行注释里的 `}` 若被当闭合，catch 体会被截断成空 ⇒ 误报
	// （这里 catch 体有真代码 `doIt()`，所以应该**不报**）
	assert.equal(
		findSilentCatches('try { a(); } catch { // 说明里有 }\n doIt(); }').length,
		0,
		'⑤ 行注释里的 } 不能提前闭合（否则有代码体也被当成空）',
	);
	assert.equal(findSilentCatches("const s = 'catch {}';").length, 0, '⑤ 字符串里的 catch 不是真 catch');
	console.log('✓ ⑤ 字符串/注释里的花括号不干扰配对');
}

// ⑥ 真实仓库：受检数 > 0 且零违规
{
	const r = checkSilentCatch(root);
	assert.ok(r.inspected > 100, `⑥ 受检文件数应 > 100（实际 ${r.inspected}）—— 少了说明扫描根目录错了`);
	assert.deepEqual(
		r.violations.map((v) => `${v.file}:${v.line}`),
		[],
		`⑥ 仓库里还有空 catch：${r.violations.map((v) => `${v.file}:${v.line}`).join(', ')}`,
	);
	console.log(`✓ ⑥ 真实仓库 ${r.inspected} 个文件，0 处空 catch`);
}

console.log('\nsilent-catch ok');
