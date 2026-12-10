/**
 * douyin-emoji-store.js —— 抖音表情名映射的 kv 持久化（宿主半边，#346）。
 *
 * 为什么单独一层：`media.mjs` 是 vendor 的浏览器桥，不能直接依赖宿主 SQLite；
 * 这里把 kv 读写包成 store 注入回去。表情名的 key 是**去掉 CDN 子域名的路径**
 * （见 media.mjs 的 emojiKey —— 子域名会变），所以按 key 存才稳定。
 */
import { getKv, setKv } from '../db.js';
import { bindEmojiNameStore } from './vendor/douyin-bridge/media.mjs';

export const EMOJI_NAMES_KV = 'douyin.emojiNames';

/**
 * 读回已落盘的表情名。
 *
 * kv 不可用（老库 / 测试库没建 kv 表）或格式不对时返回空表，不抛。
 *
 * @param {object} db
 * @returns {Array<{key: string, name: string}>}
 */
export function readEmojiNames(db) {
	let raw;
	try { raw = getKv(db, EMOJI_NAMES_KV, []); } catch { return []; }
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((e) => e && typeof e.key === 'string' && e.key !== '' && typeof e.name === 'string' && e.name !== '')
		.map((e) => ({ key: e.key, name: e.name }));
}

/**
 * 把新增的表情名合并落盘（按 key 去重）。
 *
 * kv 写失败静默 —— 内存里这一轮仍然可用，下次学到了还会再试。
 *
 * @param {object} db
 * @param {Array<{key: string, name: string}>} added
 */
export function mergeEmojiNames(db, added) {
	const list = Array.isArray(added) ? added : [];
	if (list.length === 0) return;
	const map = new Map(readEmojiNames(db).map((e) => [e.key, e]));
	let changed = false;
	for (const e of list) {
		if (!e || typeof e.key !== 'string' || e.key === '' || typeof e.name !== 'string' || e.name === '') continue;
		if (map.has(e.key)) continue;
		map.set(e.key, { key: e.key, name: e.name });
		changed = true;
	}
	if (!changed) return;
	try { setKv(db, EMOJI_NAMES_KV, [...map.values()]); } catch { /* kv 不可用时只保留内存表 */ }
}

/**
 * 启动时调用一次：读回落盘的名字，并把后续新学到的名字增量写回。
 *
 * @param {object} db
 */
export function bindDouyinEmojiStore(db) {
	bindEmojiNameStore({
		load: () => readEmojiNames(db),
		save: (added) => mergeEmojiNames(db, added)
	});
}