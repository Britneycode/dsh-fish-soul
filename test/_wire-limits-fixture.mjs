// wire-limits.mjs 的夹具：一个普通 ESM 导出，用来证明「import 绑定剪不断」。
// 别在别处 import 它 —— 它只为 test/wire-limits.mjs 存在。

export function wireLimitSample() {
	return 'original';
}
