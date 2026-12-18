// #450：真实 videoNotes → BiliBrowser.describe 链路保留文字与画面。
// 可选视觉模型悬挂时只丢画面；整段超时仍按原契约降级为空。
import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('bili-link-budget-450-');
const { openDatabase } = await import('../lib/db.js');
const { BiliBrowser } = await import('../lib/browse.js');
const { mediaMethods } = await import('../lib/gateway-media.js');

const db = openDatabase();
test.after(() => db.close());
const BVID = 'BV1xx411c7mD';
const FRAME = { data: Buffer.from('frame').toString('base64'), mediaType: 'image/jpeg' };
const items = [{ m: { text: `看看 https://www.bilibili.com/video/${BVID}`, links: [], chatType: 'group', userId: '10001' } }];

function setup(t, { gatherMs = 0, frameMs = 0, visual = '桌上有一本书' } = {}) {
	t.mock.timers.enable({ apis: ['setTimeout'], now: 0 });
	const later = (ms) => ms === 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
	const seen = { bvid: '', frame: null, images: null };
	const browser = new BiliBrowser({
		db,
		clock: { getRoleDateParts: () => ({ dateStr: '2026-12-18' }), now: () => Date.now() },
		client: {
			view: async (bvid) => {
				seen.bvid = bvid;
				await later(gatherMs);
				return { bvid, aid: 42, cid: 7, duration: 300, title: '完整标题', owner: '测试 UP', desc: '完整简介' };
			},
			subtitleText: async () => '完整字幕内容',
			hotComments: async () => ['完整热评']
		},
		getConfig: () => ({ browse: { frames: true, maxLinks: 3, subtitleChars: 100, descChars: 100, hotCommentChars: 80 } }),
		frames: async (v) => {
			seen.frame = v;
			await later(frameMs);
			return FRAME;
		},
		callLlm: async (_prompt, opts) => {
			seen.images = opts.images;
			if (visual === null) return await new Promise(() => {});
			return visual;
		},
		log: () => {}
	});
	const ctx = Object.create(mediaMethods);
	ctx.masterQq = () => '';
	ctx.biliConfig = () => ({ enabled: true });
	ctx.douyinConfig = () => ({ enabled: false });
	ctx.douyinBrowser = null;
	ctx.browser = browser;
	return { ctx, seen };
}

const advance = async (t, ms) => {
	t.mock.timers.tick(ms);
	await new Promise((resolve) => setImmediate(resolve));
};

test('9 秒的 gather + 抽帧仍返回完整文字和画面，且参数传到真实 describe', async (t) => {
	const { ctx, seen } = setup(t, { gatherMs: 5000, frameMs: 4000 });
	const pending = ctx.videoNotes(items);
	await advance(t, 5000);
	await advance(t, 4000);
	const notes = await pending;
	assert.equal(notes.length, 1, '9 秒的串行文字和画面不该被旧 8 秒预算截掉');
	assert.match(notes[0], /《完整标题》/);
	assert.match(notes[0], /字幕节选：完整字幕内容/);
	assert.match(notes[0], /画面：桌上有一本书/);
	assert.equal(seen.bvid, BVID);
	assert.equal(seen.frame.bvid, BVID);
	assert.deepEqual(seen.images, [FRAME]);
});

test('gather 已成功但视觉读取悬挂：保留标题、简介、字幕和热评', async (t) => {
	const { ctx, seen } = setup(t, { visual: null });
	const pending = ctx.videoNotes(items);
	// 等真实串行 gather → 抽帧 → 视觉调用到达，再只推进视觉预算。
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(seen.images, [FRAME]);
	await advance(t, 10_000);
	const notes = await pending;
	assert.equal(notes.length, 1, '视觉悬挂不能把已成功的文字读取整段丢掉');
	assert.match(notes[0], /《完整标题》/);
	assert.match(notes[0], /简介：完整简介/);
	assert.match(notes[0], /字幕节选：完整字幕内容/);
	assert.match(notes[0], /热评：完整热评/);
	assert.doesNotMatch(notes[0], /画面：/);
});

test('describe 真正超过 30 秒仍按原契约降级为空', async (t) => {
	const { ctx } = setup(t, { visual: null });
	ctx.browser = { describe: () => new Promise(() => {}) };
	const pending = ctx.videoNotes(items);
	await advance(t, 30_000);
	assert.deepEqual(await pending, []);
});

test('describe 拒绝仍降级为空，不把异常传给聊天', async (t) => {
	const { ctx } = setup(t);
	ctx.browser = { describe: async () => { throw new Error('读取失败'); } };
	assert.deepEqual(await ctx.videoNotes(items), []);
});

test('没有浏览器或没有链接时不新增后台工作', async (t) => {
	const { ctx } = setup(t);
	ctx.browser = null;
	assert.deepEqual(await ctx.videoNotes(items), []);
	const noLinks = Object.create(ctx);
	noLinks.browser = { describe: async () => { throw new Error('无链接不应读取'); } };
	assert.deepEqual(await noLinks.videoNotes([{ m: { text: '随便聊聊', links: [], chatType: 'group', userId: '10001' } }]), []);
});
