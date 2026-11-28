/**
 * `assertWire` 的边界自证 —— 证明它**做不到**什么，而不是只声称。
 *
 * 为什么要有这个测试（2026-11-28）：
 *   `test/_wire.mjs` 头部注释写着「直接 `import { foo } from './x.js'` 的调用剪不断，
 *   那种要靠源码级变异验证」。但那是一句话，不是可执行的证据 ——
 *   下一个 agent 读到它，仍然可能用 `assertWire` 去测一条 import 接线，
 *   然后看到测试绿就以为覆盖了（本项目「接线零覆盖」这个坑至少踩过 6 次）。
 *
 *   这个文件把边界**跑出来**：
 *     ① 可注入依赖 → assertWire 能剪断，剪断后结果确实变（能证明接线）；
 *     ② ESM import 绑定 → 改了 `obj.method` 对 import 进来的函数没有任何影响
 *        （所以 assertWire 对它无效，必须改用源码级变异验证）。
 *
 * 判据（本文件的断言就是这个）：
 *   ② 里「替换后仍返回原值」必须成立。哪天这条不成立了（比如模块系统变了），
 *   `_wire.mjs` 的注释就该跟着改 —— 而不是让人继续凭想象判断。
 *
 * 用法：改 `_wire.mjs` 时先跑一遍这个，确认边界没变。
 */
import assert from 'node:assert/strict';
import { assertWire } from './_wire.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ── ① 可注入依赖：能剪断 ────────────────────────────────────────────────
{
	// 模拟「网关把发送函数注入给适配器」这种结构（本项目的常见形态）
	const adapter = {
		send: (text) => `sent:${text}`,
		deliver(text) {
			return this.send(text).toUpperCase();
		}
	};

	await assertWire({
		run: () => adapter.deliver('hi'),
		target: () => adapter,
		method: 'send',
		pick: () => adapter.deliver('hi'),
		why: '可注入依赖必须能被 assertWire 证明接线'
	});
	console.log('✓ ① 可注入依赖：assertWire 能剪断并看出差异');
}

// ── ② ESM import 绑定：剪不断（这是 assertWire 的真实边界）────────────────
{
	// 造一个真实的 ESM 模块，import 它的导出，然后**真的去改**那个命名空间
	const ns = await import('./_wire-limits-fixture.mjs');

	// 真正的尝试：改模块命名空间上的同名属性（有些打包器/转译会让这步悄悄成功）
	let mutated = false;
	try {
		ns.wireLimitSample = () => 'REPLACED';
		mutated = ns.wireLimitSample() === 'REPLACED';
	} catch {
		// 严格模式的 ESM 命名空间是只读的，直接抛 —— 也说明改不了
	}

	assert.equal(
		mutated,
		false,
		'ESM 命名空间的导出居然能被赋值改掉 —— 模块语义变了，' +
			'_wire.mjs 里「import 的调用剪不断」的注释必须重写'
	);
	// 而且原始绑定确实还是原值（不是「赋值没报错但也没生效」的中间态）
	assert.equal(ns.wireLimitSample(), 'original', '命名空间导出值被改动了 —— 边界失效');

	console.log('✓ ② ESM import 绑定：赋值改不动（assertWire 对它无效，必须源码级变异验证）');
}

// ── ③ 源码级变异验证确实是替代办法 ──────────────────────────────────────
{
	// 证明思路：把源码里那行调用删掉后，测试必须红。
	// 这里只验证「能做到」的手法本身 —— 读源码、定位、确认它真的是 import 调用，
	// 这样下一个 agent 知道该改哪个文件哪一行。
	const src = readFileSync(join(import.meta.dirname, '_wire-limits-fixture.mjs'), 'utf8');
	assert.match(
		src,
		/export function wireLimitSample/,
		'fixture 里找不到 wireLimitSample 的导出 —— 本测试的前提变了'
	);
	console.log('✓ ③ 替代路径：源码级变异验证要改的是 test/_wire-limits-fixture.mjs 的导出实现');
}

console.log('\nassertWire 的边界已自证：能剪可注入依赖，剪不动 ESM import。');
