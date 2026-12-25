/**
 * data-dir-drive-root.mjs —— 搬家目标在盘根时，父目录创建不能再抛 EPERM。
 *
 * 背景（真机 2026-12-25）：目标 `D:\fish-soul` 的父级是盘符根 `D:\`，
 * Windows 不允许对它 `mkdir`，抛 `EPERM`；旧实现无条件 `mkdir(dirname(want))`，
 * 于是搬家永远失败并静默回退旧目录，界面里设置保存成功、重开却一直落回 C 盘。
 *
 * 钉住的行为：
 *  - 父级已存在时，mkdir 抛不抛错都不影响结果（吞掉）；
 *  - 父级真的不存在时，错误照原样抛出去（不能假装成功）；
 *  - 真机盘根可以直接调用，不抛错。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { ensureParentDir } from '../lib/data-dir.js';

const eperm = () => {
	const error = new Error("EPERM: operation not permitted, mkdir");
	error.code = 'EPERM';
	return error;
};

test('父级已存在时，mkdir 抛 EPERM 也不报错（盘根场景）', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fish-parent-'));
	try {
		await ensureParentDir(dir, async () => { throw eperm(); });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('父级不存在时，mkdir 的错误照原样抛出去', async () => {
	const missing = join(tmpdir(), 'fish-parent-definitely-missing', 'nested');
	await assert.rejects(
		() => ensureParentDir(missing, async () => { throw eperm(); }),
		(error) => error.code === 'EPERM'
	);
});

test('真实盘根可以直接调用（Windows 上曾经必 EPERM）', async () => {
	const root = parse(process.cwd()).root;
	await ensureParentDir(root);
});
