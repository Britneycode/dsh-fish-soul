// 发布成功后必须把作品 id 写进 social_post.post_id。
//
// 为什么单独一个套件（2026-11-30 真机发现）：
//   创作者中心点「发布」只回 `{ok:true}`、不带作品 id，而 `SocialBase.post()` 里
//   `const id = String(await this.publish(...) ?? '')` 拿到的是空串 ⇒
//   `social_post.post_id` 永远是空 ⇒ `commentPoll()` 那句「按 post_id 反查完整文案」
//   （`WHERE platform='douyin' AND post_id = ?`）永远查不到 ⇒ 那段保护是死代码，
//   作品标题只能用列表页的「标题 + 摘要」拼接 —— 真机上标题重复了两遍。
//
// 钉住：
//   ① 正常发布成功后 post_id = 读回来的作品 id
//   ② 读不到（listWorks 抛错 / 返回空）⇒ post_id 空串，但**发布仍然算成功**
//      （作品已经发出去了，不能因为读不到 id 判失败）
//   ③ 人工核实「已发布」那条路也要回填
//   ④ 读回在**发布那把锁里**做 —— 不能额外占一次 exclusive
//      （`douyin-video-post` 的「发布阶段才占锁」契约守着这条）
//   ⑤ hybrid / CLI driver（videoNeedsBrowserLock === false）人工核实「已发布」：
//      listWorks 走 CLI 不碰浏览器 ⇒ 读 id **不抢浏览器锁**，照样回填
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const home = mkdtempSync(join(tmpdir(), 'fish-post-id-'));
process.env.DSH_HOME = home;
const { openDatabase } = await import('../lib/db.js');
const { DouyinSocial } = await import('../lib/douyin-social.js');
const db = openDatabase();

/** 造一个最小可用的 DouyinSocial + 可控的 driver。 */
function makeSocial({ works = [{ id: '7713924450059619618' }], listWorksThrows = false, cliLike = false } = {}) {
	let exclusiveCalls = 0;
	const driver = {
		// cliLike = true 时模拟 hybrid / CLI driver：视频发布不碰浏览器（videoNeedsBrowserLock === false）。
		// 默认不挂这个字段（undefined），走「需要浏览器锁」的旧行为 —— ①②③④ 不变。
		...(cliLike ? { videoNeedsBrowserLock: false } : {}),
		renderCard: async () => Buffer.from('card'),
		prepareNote: async () => ({ ok: true }),
		listRecommendedMusic: async () => ({ ok: true, songs: ['歌'] }),
		closeMusicPanel: async () => {},
		listWorks: async () => {
			if (listWorksThrows) throw new Error('列表读不到');
			return works;
		},
		publishNote: async ({ beforeSubmit }) => { await beforeSubmit(); return { ok: true, musicPicked: true }; },
	};
	const host = {
		running: true, loggedIn: true,
		exclusive: async (_label, fn) => { exclusiveCalls += 1; return await fn(); },
	};
	const social = new DouyinSocial({
		db, clock: { now: () => 100, getRoleDateParts: () => ({ dateStr: '2026-11-30', hour: 12, minute: 0 }) },
		host, driver,
		getConfig: () => ({ enabled: true, post: { enabled: true, perDay: 5 } }),
		// 心情提示词回 '{}'（走随机主题）；配乐提示词回歌名；其余回正文
		callLlm: async (p) => (p.includes('心情') ? '{}' : p.includes('背景音乐') ? '歌' : '测试内容'),
		persona: () => ({ name: '鱼' }), cardDir: join(home, 'cards'),
	});
	return { social, getExclusiveCalls: () => exclusiveCalls };
}

const lastPost = () => db.prepare("SELECT platform, post_id, content FROM social_post WHERE platform='douyin' ORDER BY id DESC LIMIT 1").get();

// ① 正常发布 ⇒ post_id 是读回来的作品 id
{
	db.exec("DELETE FROM social_post");
	const { social, getExclusiveCalls } = makeSocial();
	const r = await social.post({ force: true, text: '测试一下新配置' });
	assert.equal(r.ok, true, `① 发布应成功：${r.error}`);
	const row = lastPost();
	assert.ok(row, '① 应有 social_post 行');
	assert.equal(row.post_id, '7713924450059619618', '① post_id 必须是读回来的作品 id（以前恒为空串）');
	// ④ 两次锁 = 画卡片 + 发布。读回 id 在发布那把锁里做，不该多出第三次。
	//    （douyin-video-post 的「发布阶段才占锁」守的是视频路径，这里守图文路径同一条原则）
	assert.equal(getExclusiveCalls(), 2, '④ 读回 id 不该额外占一次浏览器锁（画卡片 + 发布 = 2）');
	console.log('✓ ① 正常发布 ⇒ post_id 回填 + 只占一次锁');
}

// ② 读不到 id ⇒ post_id 空串，但发布仍成功
{
	db.exec("DELETE FROM social_post");
	const { social } = makeSocial({ listWorksThrows: true });
	const r = await social.post({ force: true, text: '读不到也得好' });
	assert.equal(r.ok, true, '② 读不到 id 不能把发布判失败（作品已经发出去了）');
	const row = lastPost();
	assert.ok(row, '② 仍应写 social_post 行');
	assert.equal(row.post_id, '', '② 读不到就是空串（回到旧行为）');
	console.log('✓ ② 读不到 id ⇒ post_id 空串但发布成功');
}

// ③ 人工核实「已发布」也要回填
{
	db.exec("DELETE FROM social_post");
	const first = makeSocial().social;
	const jobId = first.beginPost('人工核实的这条', '2026-11-30', 'note');
	first.postJobs.submitting(jobId); // 模拟「点了发布之后进程断了」
	// unknown 是**新建实例时**由 recover() 把 submitting 转过来的（模拟重启）
	const { social } = makeSocial();
	const pending = social.postJobs.pending();
	assert.equal(pending?.status, 'unknown', '③ 前置：重启后任务应处于 unknown');
	const r = await social.resolvePost(pending.id, 'published');
	assert.equal(r.ok, true, `③ 核实应成功：${r.error}`);
	const row = lastPost();
	assert.ok(row, '③ 应有 social_post 行');
	assert.equal(row.post_id, '7713924450059619618', '③ 人工核实那条也要回填 id');
	console.log('✓ ③ 人工核实「已发布」⇒ 也回填 post_id');
}

// ⑤ hybrid / CLI driver：人工核实「已发布」不抢浏览器锁，照样回填 post_id
{
	db.exec("DELETE FROM social_post");
	const first = makeSocial({ cliLike: true }).social;
	const jobId = first.beginPost('hybrid 人工核实的这条', '2026-11-30', 'note');
	first.postJobs.submitting(jobId);
	const { social, getExclusiveCalls } = makeSocial({ cliLike: true });
	const pending = social.postJobs.pending();
	assert.equal(pending?.status, 'unknown', '⑤ 前置：重启后任务应处于 unknown');
	const r = await social.resolvePost(pending.id, 'published');
	assert.equal(r.ok, true, `⑤ 核实应成功：${r.error}`);
	const row = lastPost();
	assert.ok(row, '⑤ 应有 social_post 行');
	assert.equal(row.post_id, '7713924450059619618', '⑤ hybrid 人工核实也要回填 id');
	// 关键契约：CLI 的 listWorks 不碰浏览器，读 id 绝不能去抢 host.exclusive
	// （以前无条件 exclusive，hybrid 下浏览器可能没启动，会白白等锁 90s 甚至卡死）。
	assert.equal(getExclusiveCalls(), 0, '⑤ hybrid 读 id 不该抢浏览器锁');
	console.log('✓ ⑤ hybrid 人工核实「已发布」⇒ 免浏览器锁回填 post_id');
}

db.close();
rmSync(home, { recursive: true, force: true });
console.log('\ndouyin-post-id-backfill ok');
