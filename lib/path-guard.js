// @ts-check
/**
 * path-guard.js —— 零依赖路径包含与前缀重映射纯函数（单一真相源）。
 *
 * 为什么单独抽出来（2026-12-30，PR #527 / #545 教训）：
 *   手写 `root + sep` / `startsWith(root + sep)` 在盘符根（`D:\`）与 UNC 根（`\\srv\share`）
 *   上会因为 `resolve('D:\\')` 自带尾分隔符而拼出 `D:\\`（漏匹配）或吃掉分隔符；
 *   统一使用 `path.relative` + `path.join` + `path.isAbsolute`，同时正确处理盘符根、UNC 根、
 *   兄弟前缀（`foo` vs `foo-2`）、`..foo` 合法文件名及 Windows 大小写/分隔符归一。
 */
import * as defaultPath from 'node:path';

/**
 * 判断 `target` 是否位于 `root` 目录之内（含等于 `root` 本身）。
 *
 * @param {string} root 基准目录
 * @param {string} target 待校验目标路径
 * @param {typeof defaultPath} [pathApi] 可注入 `path.win32` / `path.posix` 便于跨平台单测
 * @returns {boolean}
 */
export function isInside(root, target, pathApi = defaultPath) {
	const r = String(root ?? '').trim();
	const t = String(target ?? '').trim();
	if (r === '' || t === '') return false;
	const rel = pathApi.relative(pathApi.resolve(r), pathApi.resolve(t));
	return rel === '' || (rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel));
}

/**
 * 将位于 `from` 目录下的路径安全重映射到 `to` 目录下；若不在 `from` 内则返回 `null`。
 *
 * @param {string} target 原始路径
 * @param {string} from 旧根目录
 * @param {string} to 新根目录
 * @param {typeof defaultPath} [pathApi] 可注入 `path.win32` / `path.posix` 便于跨平台单测
 * @returns {string | null}
 */
export function remapPathPrefix(target, from, to, pathApi = defaultPath) {
	const raw = String(target ?? '').trim();
	const oldRaw = String(from ?? '').trim();
	const newRaw = String(to ?? '').trim();
	if (raw === '' || oldRaw === '' || newRaw === '') return null;
	const oldRoot = pathApi.resolve(oldRaw);
	const newRoot = pathApi.resolve(newRaw);
	const rel = pathApi.relative(oldRoot, pathApi.resolve(raw));
	if (rel === '' || (rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel))) {
		return pathApi.join(newRoot, rel);
	}
	return null;
}
