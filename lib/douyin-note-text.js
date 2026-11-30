/**
 * 抖音作品「标题 / 描述」的文本切分。
 *
 * 编辑页的标题和描述是两个独立的框（2026-11-30 真机核对：
 * 标题 placeholder「添加作品标题」，标题计数 4/20；
 * 描述 placeholder「添加作品描述...」，计数 0/1000）。
 *
 * 以前标题取正文第一句、描述又原样填全文 ⇒ 页面上「标题 + 描述」连读会把第一句念两遍。
 * 真机作品标题就长这样：
 *   post_id 回填验证，发完就删。post_id 回填验证，发完就删
 * 更早那条也是：
 *   下班顺路买吃的，在冰柜里纠结了五分钟。下班顺路买吃的，在冰柜里纠结了五分钟。 *最后拎了瓶酸奶走。
 *
 * 所以描述只写「标题没占用的那部分」。
 */

/** 标题：正文第一句，最多 20 字（抖音图文标题上限 20）。 */
export function noteTitle(text) {
	const first = String(text ?? '').split(/[。！？!?\n]/).map((s) => s.trim()).find(Boolean) ?? '';
	return first.slice(0, 20);
}

/**
 * 描述：正文里去掉标题已经占用的那段，并削掉紧跟的标点。
 *
 * 只削「与标题逐字重合的前缀」，所以不会丢字 —— 标题可能被截到 20 字，
 * 截断后剩下的半句仍然留在描述里。
 * 正文恰好只有标题那一句时返回空串：真机验过「只填标题、描述空着」时
 * 「发布」按钮 `disabled: false`，可以发（2026-11-30 上传页探针，未点发布）。
 *
 * @param {string} text 正文全文
 * @param {string} title 实际填进标题框的文本（空 = 没填标题，此时原样返回全文）
 */
export function noteBody(text, title) {
	const full = String(text ?? '');
	const head = String(title ?? '');
	if (!head) return full;
	const rest = full.replace(/^\s+/, '');
	if (!rest.startsWith(head)) return full;
	return rest.slice(head.length).replace(/^[。！？!?，,、；;：:\s]+/, '').trim();
}
