/**
 * #349：评论面板把 replied / skipped 全标成「没回」，且 lastError 只有回过才清。
 *
 * ① 前端：social.comments.recent 的 status 有 4 种（backlog 已被 SQL 排除），
 *    以前只认 replied / failed，其余一律「没回」——作者本人的评论（skipped）和
 *    「已回」混在一屏「没回」里，看起来像大面积漏回。现在 skipped 单独显示「跳过」。
 *
 * ② 后端：lastError 以前只有 `replied > 0` 才清，旧的导航超时能挂好几天。
 *    现在一轮读完且没有新错误就清（回 0 条也算正常读完）；本轮真有回评论失败时保留。
 *
 * 前端用 vm 跑真的 client.douyin.js（假 React / ui），后端用真 DouyinSocial + 真 db
 * + 假 driver —— 钉的是「那轮流程真的调了清错」，不是某个纯函数。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { tmpHome } from './_tmp.mjs';

const ok = (name) => console.log('✓', name);
const FORM = {
	masterName: '', masterUid: '', allowList: '', groups: '', callNames: '',
	customPath: '', perDay: 3, videosPerSession: 3, custom: false,
	postPerDay: 1, commentsPerHour: 4, replyWindowMinutes: 120,
	videoProvider: 'volc', videoBaseURL: '', videoApiKey: '', videoModel: '',
	videoDurationSec: 5, videoAspect: '9:16', videoResolution: '768P', videoPerDay: 1,
	cliBinaryPath: 'douyin-open-cli', cliAuthDir: ''
};

// ── ① 面板渲染：skipped 显示「跳过」 ────────────────────────────────────────
{
	const src = readFileSync(new URL('../lib/client.douyin.js', import.meta.url), 'utf8');
	let plugin = null;
	const tags = [];
	const react = {
		Fragment: Symbol('Fragment'),
		useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
		useRef: (init) => ({ current: init }),
		useCallback: (fn) => fn,
		useEffect: (fn) => { fn(); }
	};
	const sandbox = {
		window: { __ModuleLoader__: { load(def) { plugin = def.factory(() => react); } } },
		setInterval, clearInterval, setTimeout, clearTimeout,
		Date, Number, String, Array, Boolean, Object, Math, JSON, URL, RegExp, Promise
	};
	vm.runInNewContext(src, sandbox);
	assert.ok(plugin?.DouyinPane, 'DouyinPane 应正常加载');

	const h = (type, props, ...children) => ({
		type, props: props ?? {},
		children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
	});
	const Tag = (text, variant) => { tags.push({ text, variant }); return h('span', { class: 'tag' }, text); };
	const ui = {
		h, Tag, Switch: () => null, Secret: () => null, Seg: () => null,
		Skeleton: () => h('div'),
		Button: (p, ...c) => h('button', p, ...c),
		IconButton: (icon, label, onClick, p) => h('button', { ...p, 'aria-label': label, onClick }, icon),
		State: (kind, text) => h('span', { kind }, text),
		Muted: (text) => h('span', {}, text),
		Row: (p, ...c) => h('div', p, ...c),
		Group: (p, ...c) => h('section', p, ...c),
		Input: (p) => h('input', p),
		Num: (p) => h('input', { ...p, type: 'number' }),
		Area: (p) => h('textarea', p),
		Select: (p, ...c) => h('select', p, ...c),
		Item: (p, ...c) => h('div', p, ...c),
		useForm: () => [FORM, () => {}, () => {}],
		useConfirm: () => [async () => true, null]
	};
	const data = {
		ok: true,
		douyin: {
			enabled: true,
			host: { state: 'running', loggedIn: true, browsers: [] },
			channel: {}, browse: {}, post: {}, video: { enabled: false },
			comments: { enabled: true },
			social: {
				comments: {
					recent: [
						{ name: '甲', content: '你好', reply: '谢谢', status: 'replied', at: 1000 },
						{ name: '乙', content: '这条没发出去', reply: '', status: 'failed', at: 2000 },
						{ name: '丙', content: '作者自己的评论', reply: '', status: 'skipped', at: 3000 }
					]
				}
			}
		}
	};
	plugin.DouyinPane({ data, refresh: () => {}, notify: () => {}, api: async () => ({ ok: true }), relTime: () => '', ui });

	const texts = tags.map((t) => t.text);
	assert.ok(texts.includes('回了'), 'replied 要显示「回了」');
	assert.ok(texts.includes('没发出'), 'failed 要显示「没发出」');
	assert.ok(texts.includes('跳过'), 'skipped 要显示「跳过」，不能混进「没回」');
	assert.ok(!texts.includes('没回'), '这三条里不该再有「没回」');
	assert.equal(tags.find((t) => t.text === '没发出')?.variant, 'danger', 'failed 保留红色标记');
	ok('面板：skipped 显示「跳过」，replied / failed 各自成词');
}

// ── ② lastError 自愈：成功读完就清，本轮有新失败则保留 ──────────────────────
const base = tmpHome('dy-comment-lasterror-');
process.env.DSH_HOME = base;
process.env.HOME = base;
process.env.USERPROFILE = base;
process.env.TMP = base;
process.env.TEMP = base;
process.env.TMPDIR = base;

const { openDatabase, setKv } = await import('../lib/db.js');
const db = openDatabase();
const { DouyinSocial } = await import('../lib/douyin-social.js');

setKv(db, 'douyin.comments.seeded', true); // 要它真回，不要只记 backlog

const WORK = { id: '7001', kind: 'note', title: '晚饭吃了泡面' };

/** 假 driver：listComments / replyApi / reply 都只记账。 */
function makeSocial({ comments = [], replyResult = { ok: true } } = {}) {
	const driver = {
		listWorks: async () => [WORK],
		openWork: async () => ({ ok: true }),
		listComments: async () => comments,
		replyApi: async () => replyResult,
		reply: async () => replyResult
	};
	const social = new DouyinSocial({
		db,
		host: { running: true, loggedIn: true, exclusive: async (_label, fn) => fn() },
		driver,
		getConfig: () => ({ enabled: true, comments: { enabled: true, perHour: 30 } }),
		callLlm: async () => '哈哈谢谢',
		log: () => {}, note: () => {},
		replyGapMs: 0
	});
	return social;
}

{
	// 上一轮留下旧错误；这一轮没有新评论（回 0 条）—— 正常读完就该清掉
	db.exec('DELETE FROM social_reply');
	const social = makeSocial({ comments: [] });
	social.lastError = '看评论：导航超时（24000ms）：https://www.douyin.com/user/self?showTab=post';
	const r = await social.pollComments();
	assert.equal(r.ok, true, '这一轮应该正常读完');
	assert.equal(r.replied, 0);
	assert.equal(social.lastError, '', '回 0 条的正常轮次也要把旧 lastError 清掉');
	ok('lastError 自愈：正常读完（回 0 条）即清空');
}

{
	// 本轮回评论真失败：lastError 要保留，不能被「这一轮读完了」顺手清掉
	db.exec('DELETE FROM social_reply');
	const social = makeSocial({
		comments: [{ author: '路人甲', content: '好可爱', cid: 'CID1', canReply: true }],
		replyResult: { ok: false, error: '接口挂了' }
	});
	const r = await social.pollComments();
	assert.equal(r.ok, true, '读评论本身成功');
	assert.equal(r.replied, 0, '回复失败，replied 不涨');
	assert.match(social.lastError, /回评论：接口挂了/, '本轮真实失败要留在「上次出错」里');
	ok('lastError：本轮回评论失败时保留，不被误清');
}

{
	// 成功回了一条：照旧清空
	db.exec('DELETE FROM social_reply');
	const social = makeSocial({ comments: [{ author: '路人乙', content: '在吗', cid: 'CID2', canReply: true }] });
	social.lastError = '看评论：旧错误';
	const r = await social.pollComments();
	assert.equal(r.replied, 1);
	assert.equal(social.lastError, '');
	ok('lastError：成功回复一条后清空');
}

console.log('douyin-comment-panel-status ok');