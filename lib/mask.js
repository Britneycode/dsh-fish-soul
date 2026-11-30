/**
 * 敏感串打码 —— 单独一个模块，只为了**打断 routes 的循环依赖**。
 *
 * 为什么单独成文件（2026-11-30，`test/check-import-cycles.mjs` 抓到的真环）：
 *   `routes.js` → `routes-douyin.js` / `routes-v07.js`（要用它们的处理函数）
 *   `routes-douyin.js` / `routes-v07.js` → `routes.js`（要用 `maskKey`）
 *   两个方向都成立 ⇒ 环。运行时的症状是 TDZ（`Cannot access 'maskKey' before
 *   initialization`），而且报错点离环很远。
 *
 * 修法就是「设计消除」：把被反向依赖的这一个纯函数抽到零依赖的底层模块，
 * 让依赖重新变成单向 —— 不是靠约定「这里别 import」，而是让它没法成环。
 */

/** API key / accessToken 打码：只留后 4 位，短串全遮。 */
export function maskKey(key) {
	if (!key) return '';
	return key.length <= 4 ? '••••' : `sk-••••••••••••••••${key.slice(-4)}`;
}
