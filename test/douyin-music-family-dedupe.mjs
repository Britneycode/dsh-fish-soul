/**
 * 抖音配乐：歌族去重 + 精确命中优先。
 *
 * 为什么要单独一个套件（2026-12-09）：真机连续 4 次配到「慌啥子嘛」家族的不同变体。
 *   · pickRecommendedSong 的兜底按长度倒序 ⇒ 带【】的长版本永远赢；
 *   · 选歌前不按家族去重 ⇒ 抖音周级刷新的推荐列表里三个变体同时占位时反复命中。
 * 这里钉住四件事：家族键、过滤（含空表回退）、精确命中、视频路失败留痕；最后从 chooseMusic
 * 真实入口断言过滤真的发生在喂给模型的列表上（纯函数测试覆盖不到接线）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const home = mkdtempSync(join(tmpdir(), 'fish-music-family-'));
process.env.DSH_HOME = home;

const { musicFamilyOf, filterRecentMusicFamilies, pickRecommendedSong } = await import('../lib/douyin-social-pure.js');
const { openDatabase } = await import('../lib/db.js');
const { DouyinSocial } = await import('../lib/douyin-social.js');

const db = openDatabase();
try {
	// ── a) musicFamilyOf ──
	const variants = [
		'【慌啥子嘛慢慢来】的原声',
		'慌啥子嘛（剪辑版）',
		'慌啥子嘛慢慢来'
	];
	for (const v of variants) assert.equal(musicFamilyOf(v), '慌啥子嘛', `同一家族应同键：${v}`);
	assert.equal(new Set(variants.map(musicFamilyOf)).size, 1, '三个变体必须归到同一家族键');
	assert.equal(musicFamilyOf('晚风心里吹'), '晚风心里吹', '普通歌名原样返回');
	assert.equal(musicFamilyOf('  晚风心里吹  '), '晚风心里吹', '去掉首尾空白');
	assert.equal(musicFamilyOf('晚风心里吹（原声）'), '晚风心里吹', '全角括号后缀');
	assert.equal(musicFamilyOf('晚风心里吹(剪辑版)'), '晚风心里吹', '半角括号后缀');
	assert.equal(musicFamilyOf('晚风心里吹 - 合集热歌版'), '晚风心里吹', '连字符 + 版本词');
	assert.equal(musicFamilyOf('原声'), '原声', '剥完为空回退原名');
	assert.equal(musicFamilyOf('（剪辑版）'), '（剪辑版）', '只有括号后缀时剥空回退原名');
	assert.equal(musicFamilyOf(''), '', '空串给空串');
	assert.equal(musicFamilyOf(null), '', 'null 不崩');
	console.log('✓ a) musicFamilyOf：变体同键、普通歌名不变、全半角括号、剥空回退');

	// ── b) 家族过滤 ──
	const songs = ['秋风一吹', '【慌啥子嘛慢慢来】的原声', 'Stay with me', '慌啥子嘛（剪辑版）', '荒屿'];
	const kept = filterRecentMusicFamilies(songs, new Set(['慌啥子嘛']));
	assert.deepEqual(kept, ['秋风一吹', 'Stay with me', '荒屿'], '近期家族的两个变体都要剔除');
	assert.deepEqual(
		filterRecentMusicFamilies(songs, []),
		songs,
		'没有历史时原样返回'
	);
	const onlyUsed = ['慌啥子嘛（剪辑版）', '【慌啥子嘛慢慢来】的原声'];
	assert.deepEqual(
		filterRecentMusicFamilies(onlyUsed, new Set(['慌啥子嘛'])),
		onlyUsed,
		'过滤后为空必须回退完整列表，不能让发布失败'
	);
	console.log('✓ b) 家族过滤：近期家族剔除、空列表回退、无历史不动');

	// ── c) pickRecommendedSong 精确命中优先 ──
	const sameFamily = ['【慌啥子嘛慢慢来】的原声', '慌啥子嘛慢慢来'];
	assert.equal(
		pickRecommendedSong('慌啥子嘛慢慢来', sameFamily),
		'慌啥子嘛慢慢来',
		'模型输出与列表某项完全相等时必须精确命中它，不能选更长的【】版本'
	);
	assert.equal(pickRecommendedSong('晚风心里吹', ['晚风心里吹', '小美满']), '晚风心里吹', '完全相等命中');
	assert.equal(pickRecommendedSong('配个《晚风心里吹》吧', ['小美满', '晚风心里吹']), '晚风心里吹', '包含式兜底仍可用');
	assert.equal(
		pickRecommendedSong('配个某某某某', ['某某', '某某某某']),
		'某某',
		'兜底按歌单原顺序，不再偏向更长的那项'
	);
	assert.equal(pickRecommendedSong('不存在的歌', ['晚风心里吹']), '', '不命中回空串');
	assert.equal(pickRecommendedSong('', ['晚风心里吹']), '', '空输出回空串');
	console.log('✓ c) pickRecommendedSong：精确命中优先、原顺序兜底、不命中回空');

	// ── d) 接线：chooseMusic 真的把过滤后的列表喂给 LLM ──
	const now = Date.now();
	const clock = { now: () => now, getRoleDateParts: () => ({ dateStr: '2026-12-09', hour: 12, minute: 0 }) };
	const makeSocial = (reply) => {
		const prompts = [];
		const logs = [];
		const social = new DouyinSocial({
			db, clock,
			host: { running: false },
			driver: {},
			getConfig: () => ({}),
			log: (level, msg) => logs.push({ level, msg }),
			callLlm: async (prompt) => { prompts.push(prompt); return reply; }
		});
		return { social, prompts, logs };
	};
	// 先构造一次：douyin_post_job 由 DouyinPostJobs 在构造期建表，之后才能 prepare。
	makeSocial('');
	const insert = db.prepare("INSERT INTO douyin_post_job(text,role_date,kind,status,music,created_at,updated_at) VALUES ('t','2026-12-01','note',?,?,?,?)");
	const clear = () => db.prepare('DELETE FROM douyin_post_job').run();

	// 场景一：近期用过「慌啥子嘛」家族 → 两个变体都不该出现在提示词里
	clear();
	insert.run('confirmed', '慌啥子嘛（剪辑版）', now, now);
	insert.run('failed', '慌啥子嘛慢慢来', now, now);
	{
		const { social, prompts } = makeSocial('秋风一吹');
		const r = await social.chooseMusic('今天的图文正文', ['【慌啥子嘛慢慢来】的原声', '慌啥子嘛（剪辑版）', '秋风一吹', 'Stay with me']);
		const prompt = prompts.at(-1) ?? '';
		assert.ok(prompt.includes('- 秋风一吹'), '未用过的歌要出现在提示词里');
		assert.ok(prompt.includes('- Stay with me'), '未用过的歌要出现在提示词里');
		assert.ok(!prompt.includes('慌啥子嘛'), `近期家族的变体不应喂给模型：${prompt}`);
		assert.equal(r.song, '秋风一吹');
		assert.deepEqual(r.songs, ['秋风一吹', 'Stay with me'], '返回的候选也是过滤后的');
	}

	// 场景二：过滤后只剩一首时，模型只能看到这一首
	clear();
	insert.run('confirmed', '秋风一吹', now, now);
	insert.run('failed', 'Stay with me', now, now);
	{
		const { social, prompts } = makeSocial('晚风心里吹');
		const r = await social.chooseMusic('正文', ['秋风一吹', 'Stay with me', '晚风心里吹']);
		const prompt = prompts.at(-1) ?? '';
		assert.ok(prompt.includes('- 晚风心里吹'), '剩下的一首要出现在提示词里');
		assert.ok(!prompt.includes('秋风一吹') && !prompt.includes('Stay with me'), '近期歌族要剔除');
		assert.equal(r.song, '晚风心里吹');
	}

	// 场景三：候选全部属于近期家族 → 回退完整列表，发布不被卡死
	clear();
	insert.run('confirmed', '慌啥子嘛慢慢来', now, now);
	{
		const { social, prompts } = makeSocial('慌啥子嘛（剪辑版）');
		const songs = ['【慌啥子嘛慢慢来】的原声', '慌啥子嘛（剪辑版）'];
		const r = await social.chooseMusic('正文', songs);
		const prompt = prompts.at(-1) ?? '';
		assert.ok(prompt.includes('- 【慌啥子嘛慢慢来】的原声'), '全被过滤时必须回退完整列表');
		assert.ok(prompt.includes('- 慌啥子嘛（剪辑版）'), '全被过滤时必须回退完整列表');
		assert.equal(r.song, '慌啥子嘛（剪辑版）', '回退后仍能正常选歌');
	}
	// 场景四：人工核实「已发布」（confirmed_manual）的行同样参与去重
	clear();
	insert.run('confirmed_manual', '慌啥子嘛（剪辑版）', now, now);
	{
		const { social, prompts } = makeSocial('秋风一吹');
		const r = await social.chooseMusic('正文', ['慌啥子嘛慢慢来', '秋风一吹']);
		const prompt = prompts.at(-1) ?? '';
		assert.ok(!prompt.includes('慌啥子嘛'), 'confirmed_manual 的歌族也要剔除');
		assert.equal(r.song, '秋风一吹');
	}
	console.log('✓ d) 接线：chooseMusic 喂给模型的列表已按近期家族过滤，全空回退完整列表');

	// ── e) 视频路选歌失败要留痕，且降级为无声视频 ──
	{
		let publishedMusic = 'unset';
		const logs = [];
		const social = new DouyinSocial({
			db, clock,
			host: { running: true, exclusive: async (_label, fn) => await fn() },
			driver: {
				prepareVideo: async () => ({ ok: true }),
				listRecommendedMusic: async () => ({ ok: true, songs: ['慌啥子嘛慢慢来', '秋风一吹'] }),
				publishVideo: async ({ music }) => { publishedMusic = music; return { ok: true, workId: 'w1' }; }
			},
			getConfig: () => ({ video: { enabled: true, perDay: 1, provider: 'openmotion' } }),
			log: (level, msg) => logs.push({ level, msg }),
			callLlm: async (prompt) => {
				if (prompt.includes('配背景音乐')) throw new Error('模型挂了');
				return '一个人走在傍晚的街上';
			},
			videoGen: { generate: async () => ({ ok: true, file: join(home, 'v1.mp4') }) },
			videoPrune: () => {},
			note: () => {},
			notify: () => {}
		});
		const jobId = social.postJobs.begin('视频正文', '2026-12-09', 'video');
		await social.publishVideoWork('视频正文', jobId);
		assert.equal(publishedMusic, undefined, '选歌失败要降级为无声视频，不能因此不发布');
		assert.ok(
			logs.some((x) => x.level === 'warn' && x.msg.includes('视频配乐选歌失败')),
			'视频路选歌失败必须留 warn 痕迹，不能静默吞掉'
		);
	}
	console.log('✓ e) 视频路选歌失败：降级无声发布并留 warn');

	console.log('\ndouyin-music-family-dedupe ok');
} finally {
	db.close();
	rmSync(home, { recursive: true, force: true });
}