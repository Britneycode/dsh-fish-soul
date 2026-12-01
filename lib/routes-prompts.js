/**
 * routes-prompts.js —— 设置页「提示词」(#263)：
 *   GET  /prompts/state           每一段的标题 / 说明 / 当前生效文本 / 是否改过 / 内置默认
 *   POST /prompts/save    {key, text}   写入 prompts/<key>.md（text 为空 = 恢复默认）
 *   POST /prompts/reset   {key}         删掉用户文件，回内置默认
 *   POST /prompts/open                 返回目录路径（面板显示给人抄，不代开资源管理器）
 *
 * 为什么没有开关：这些段落本来就是「有默认值、默认可覆盖」，加 schema 开关反而
 * 要用户先想「我该不该开」。文件在就是生效，文件不在就是内置 —— 状态自解释。
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fishSoulDir } from './db.js';
import { isPromptKey, MAX_BYTES, promptOf, promptState, resetPrompt, stripInvisible } from './prompts.js';

export async function handlePromptsRoute({ method, path, req, send, readBody, sameOrigin, deps = {} }) {
	if (!path.startsWith('/prompts/')) return false;
	const dir = deps.promptsDir ?? fishSoulDir();
	const state = () => ({ ok: true, dir: join(dir, 'prompts'), items: promptState({ dir }) });
	if (path === '/prompts/state' && method === 'GET') {
		send(200, state());
		return true;
	}
	if (method !== 'POST') return false;
	if (!sameOrigin(req)) {
		send(403, { ok: false, error: 'forbidden' });
		return true;
	}
	let body;
	try {
		const raw = await readBody(req);
		if (raw.length > MAX_BYTES) throw new Error(`内容太大（上限 ${MAX_BYTES / 1024}KB）`);
		body = JSON.parse(raw || '{}');
	} catch (error) {
		send(400, { ok: false, error: String(error instanceof Error ? error.message : error) });
		return true;
	}
	const key = String(body.key ?? '');

	if (path === '/prompts/save') {
		// 非法 key 直接拒：它会被拼进文件路径，不能靠「应该不会有人传」
		if (!isPromptKey(key)) { send(400, { ok: false, error: '没有这一段提示词' }); return true; }
		const text = String(body.text ?? '');
		// 判空口径必须与读侧一致：只认 stripInvisible，不能只 trim（U+200B 剥不掉，
		// 会存出一个「面板显示已自定义、实际回退默认」的文件）。
		if (stripInvisible(text) === '') {
			// 清空 = 恢复默认（等价于删文件），比留个空文件更直观
			resetPrompt(key, { dir });
			send(200, state());
			return true;
		}
		try {
			mkdirSync(join(dir, 'prompts'), { recursive: true });
			// 原子写：直接覆盖正在生效的文件，进程被杀 / 两个面板同时保存会留下半截规则，
			// 而读侧完全信任文件内容 ⇒ 半截规则会静默生效。先写临时文件再 rename。
			const target = join(dir, 'prompts', `${key}.md`);
			const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
			try {
				writeFileSync(tmp, text, 'utf8');
				renameSync(tmp, target);
			} catch (error) {
				try { rmSync(tmp, { force: true }); } catch { /* 临时文件可能没建出来 */ }
				throw error;
			}
		} catch (error) {
			send(200, { ok: false, error: `写入失败：${String(error instanceof Error ? error.message : error)}` });
			return true;
		}
		// 回读一次：写没写进去要看得见，不能只信 writeFileSync 没抛
		send(200, { ...state(), saved: { key, effective: promptOf(key, { dir }) } });
		return true;
	}

	if (path === '/prompts/reset') {
		if (!isPromptKey(key)) { send(400, { ok: false, error: '没有这一段提示词' }); return true; }
		// 与 save 一样要兜住 fs 异常：文件被占用 / 同名目录都会抛，
		// 裸抛会把 EISDIR 这种原始错误串直接吐到面板上。
		try {
			const removed = resetPrompt(key, { dir });
			send(200, { ...state(), reset: { key, removed } });
		} catch {
			// 不转发原始 message：EISDIR / EPERM / EBUSY 这种串对用户没有意义，
			// 反而像是插件坏了。给出「该怎么办」就够了。
			send(200, { ok: false, error: '恢复默认失败：这个文件可能被别的程序占用，或它已经不是普通文件了。手动删掉 prompts 目录里对应的 .md 也一样。' });
		}
		return true;
	}
	return false;
}
