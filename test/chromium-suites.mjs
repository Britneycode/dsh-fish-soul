/**
 * 真启 Chromium 的套件名单 —— 单一事实来源。
 *
 * 为什么要有这个文件（2026-11-28）：
 *   这批套件不能进并行批，否则和长任务抢 4 vCPU ⇒ Chromium 冷启动超时 ⇒
 *   报「CDP 端口没响应」（不是断言失败，很难一眼认出来）。
 *   名单原来散在三处：CI 的 `--skip` 正则、CI 的四个单独 run 步骤、文档。
 *   加一个新套件时只改一处就会漂移，而漂移的症状又是「偶发超时」——最难查的那种。
 *
 * 判据：本地串行绿 + 本地并行绿 + diff 里没动那个模块 ⇒ 先怀疑调度，不是套件坏了。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE = join(import.meta.dirname, 'chromium-suites.json');

/** 返回套件短名数组（不带 `test/` 前缀、不带 `.mjs`）。读不到就抛 —— 静默返回空会让并行批偷偷把 Chromium 套件吃进去。 */
export function chromiumSuites() {
	const raw = JSON.parse(readFileSync(FILE, 'utf8'));
	if (!Array.isArray(raw?.suites) || raw.suites.length === 0) {
		throw new Error(`${FILE}: suites 必须是非空数组`);
	}
	return raw.suites.map((s) => String(s).trim()).filter((s) => s !== '');
}

/** 拼成 parallel.mjs 的 `--skip` 正则（锚定完整文件名，避免误伤同名缀套件）。 */
export function chromiumSkipPattern() {
	return `(?:^|/)(?:${chromiumSuites().join('|')})\\.mjs$`;
}
