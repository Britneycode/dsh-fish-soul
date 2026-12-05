/**
 * 抖音模块 Phase 3 单测：
 *  1. 个性化兴趣画像：正负反馈学习、时间衰减、推荐流预排序（兴趣+质量+同作者去重+探索槽位）；
 *  2. 爆款结构学习：钩子识别（question/contrast/list/emotion/story）、高互动样本提炼；
 *  3. 互动效果闭环：发作品记录 → 评论回流聚合 → 反哺下一次创作提示词；
 *  4. 端到端接线：DouyinBrowser.httpScroll + httpWatch 自动学习并改变下一轮筛选排序。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, setActiveDataDir } from '../lib/db.js';
import {
	extractKeywords,
	extractViralPattern,
	recordWatchSignal,
	scoreCandidate,
	rankFeedCandidates,
	interestSummaryForPrompt,
	recordViralObservation,
	recordPostPublished,
	recordPostEngagement,
	buildCreationGuidance
} from '../lib/douyin-intelligence.js';
import { DouyinBrowser } from '../lib/douyin-browse.js';
import { SocialBase } from '../lib/social.js';

const tmp = mkdtempSync(join(tmpdir(), 'fish-soul-dy-p3-'));

try {
	// ── 1. 个性化兴趣画像、时间衰减与推荐流预排序 ──
	{
		setActiveDataDir(join(tmp, 'p3_1'));
		const db = openDatabase();
		const kws = extractKeywords('深夜探店手工拉面馆，汤底太香了 #美食探店 https://v.douyin.com/abc');
		const kws2 = extractKeywords('周末探店拉面真的好吃');
		assert.ok(kws.some((k) => kws2.includes(k)), `跨视频中文关键词应能命中交集：${kws.join(',')} vs ${kws2.join(',')}`);

		const t0 = 1_760_000_000_000;
		// 正反馈：喜欢猫咪 + 咖啡；负反馈：划走理财广告
		recordWatchSignal(db, { title: '橘猫偷喝拿铁咖啡', author: '阿橘日记', tags: ['萌宠', '咖啡'], liked: true, share: true, now: t0 });
		recordWatchSignal(db, { title: '三天教你搞懂基金理财', author: '财经老王', tags: ['理财'], skipped: true, now: t0 });
		recordWatchSignal(db, { title: '理财避坑指南', author: '财经老王', tags: ['理财'], skipped: true, now: t0 });

		const sCat = scoreCandidate(db, { id: '1', title: '小猫在咖啡店打盹', author: '阿橘日记', tags: ['萌宠'], stats: { digg_count: 5000 } }, t0);
		const sFin = scoreCandidate(db, { id: '2', title: '基金理财必看', author: '财经老王', tags: ['理财'], stats: { digg_count: 5000 } }, t0);
		assert.ok(sCat.total > sFin.total + 5, `萌宠分(${sCat.total}) 应远高于被划走的理财(${sFin.total})`);

		// 14 天后权重衰减至约一半
		const sCatLater = scoreCandidate(db, { id: '1', title: '小猫在咖啡店打盹', author: '阿橘日记', tags: ['萌宠'], stats: { digg_count: 5000 } }, t0 + 14 * 86_400_000);
		assert.ok(sCatLater.interest < sCat.interest * 0.6 && sCatLater.interest > sCat.interest * 0.4, '14 天半衰期衰减应准确');

		// 预排序：同作者去重 + 保留探索槽位
		const ranked = rankFeedCandidates(db, [
			{ id: 'f1', title: '理财入门', author: '财经老王', tags: ['理财'], stats: { digg_count: 800 } },
			{ id: 'c1', title: '橘猫日常 1', author: '阿橘日记', tags: ['萌宠'], stats: { digg_count: 12000 } },
			{ id: 'c2', title: '橘猫日常 2', author: '阿橘日记', tags: ['萌宠'], stats: { digg_count: 11000 } },
			{ id: 'c3', title: '手冲咖啡教学', author: '咖啡师小周', tags: ['咖啡'], stats: { digg_count: 9000 } },
			{ id: 'e1', title: '极光延时摄影大片', author: '星空猎人', tags: ['摄影'], stats: { digg_count: 80000, comment_count: 2000 } }
		], 3, { exploreRatio: 0.34, now: t0 });

		assert.equal(ranked.length, 3);
		assert.equal(ranked[0].id, 'c1', '第 1 条应命中最高兴趣+质量');
		assert.ok(!ranked.some((x) => x.id === 'c2'), '同作者不应在单轮内霸占多个槽位');
		assert.ok(ranked.some((x) => x.id === 'e1'), '探索槽位应引入高质新领域视频');
		assert.ok(!ranked.some((x) => x.id === 'f1'), '被连续划走的类型应被排在后面');

		const taste = interestSummaryForPrompt(db, t0);
		assert.ok(taste.includes('萌宠') && taste.includes('理财'), `兴趣摘要应同时体现偏爱与常划走：${taste}`);
		db.close();
		console.log('✓ 1. 个性化兴趣画像、时间衰减、同作者去重与探索槽位');
	}

	// ── 2. 爆款结构学习与互动效果闭环 ──
	{
		setActiveDataDir(join(tmp, 'p3_2'));
		const db = openDatabase();
		assert.equal(extractViralPattern({ desc: '只有我一个人凌晨两点还睡不着吗？' }).hookType, 'question');
		assert.equal(extractViralPattern({ desc: '本来以为会翻车，结果没想到直接封神' }).hookType, 'contrast');
		assert.equal(extractViralPattern({ desc: '1. 选豆子 2. 控水温 3. 闷蒸30秒' }).hookType, 'list');
		assert.equal(extractViralPattern({ desc: '这一刻真的被晚风治愈到了' }).hookType, 'emotion');

		recordViralObservation(db, { desc: '你们下班路上都会买点什么吃的吗？', stats: { digg_count: 25000, comment_count: 1800 } });
		recordViralObservation(db, { desc: '有没有人跟我一样看到晚霞就会停下来？', liked: true });

		recordPostPublished(db, { postId: 'w_1001', content: '你们深夜饿了一般点什么外卖？我纠结二十分钟了' });
		recordPostPublished(db, { postId: 'w_1002', content: '今天出门买了杯水' });
		recordPostEngagement(db, { postId: 'w_1001', subject: '你们深夜饿了', commentDelta: 5, replied: true, diggCount: 18 });

		const guidance = buildCreationGuidance(db);
		assert.ok(guidance.includes('反问/提问开头'), `创作提示应包含高频爆款钩子规律：${guidance}`);
		assert.ok(guidance.includes('收到 5 条评论'), `创作提示应回流自己历史高互动作品数据：${guidance}`);

		// 验证 SocialBase.postPrompt 在 platform='douyin' 时自动注入创作闭环提示
		const social = new SocialBase({
			platform: 'douyin',
			label: '抖音',
			db,
			clock: { now: () => Date.now() },
			getConfig: () => ({}),
			callLlm: async () => '[不发]',
			persona: () => ({ name: '鱼', brief: '爱观察日常' })
		});
		const pText = social.postPrompt({ parts: { dateStr: '2026-12-05', hour: 21, minute: 30 }, mood: '开心' });
		assert.ok(pText.includes('反问/提问开头') && pText.includes('收到 5 条评论'), '抖音发文提示词应自动注入 Phase 3 闭环参考');

		// 验证 SocialBase.record 在 platform='douyin' 时自动回流评论计数
		social.record({ id: 'w_1002:cid:991', title: '今天出门买了杯水', name: '路人甲', content: '我也刚买' }, 'failed', '');
		social.record({ id: 'w_1002:cid:991', title: '今天出门买了杯水', name: '路人甲', content: '我也刚买' }, 'replied', '哈哈同款');
		social.record({ id: 'w_1002:cid:992', title: '今天出门买了杯水', name: '路人乙', content: '旧评论' }, 'stale', '');
		const guidance2 = buildCreationGuidance(db);
		assert.ok(guidance2.includes('反问/提问开头'), '回流新评论不应覆盖更高分的历史最佳作品');
		db.close();
		console.log('✓ 2. 爆款结构学习、互动效果闭环与抖音发文提示词注入');
	}

	// ── 3. DouyinBrowser.httpScroll + httpWatch 端到端接线 ──
	{
		setActiveDataDir(join(tmp, 'p3_3'));
		const db = openDatabase();
		// 先喂入对「烘焙」的强偏好和对「游戏代练」的负反馈
		recordWatchSignal(db, { title: '家庭烤箱做巴斯克蛋糕', author: '甜点师林林', tags: ['烘焙'], liked: true, collected: true });
		recordWatchSignal(db, { title: '游戏代练上分广告', author: '上分工作室', tags: ['代练'], skipped: true });

		let promptSeen = '';
		const fakeHttp = {
			isLoggedIn: () => true,
			ensureCookies: async () => true,
			feed: async () => ({
				ok: true,
				list: [
					{ aweme_id: '900000000000000001', desc: '游戏代练包上王者', author: { nickname: '上分工作室' }, text_extra: [{ hashtag_name: '代练' }], statistics: { digg_count: 50 } },
					{ aweme_id: '900000000000000002', desc: '零失败焦糖布丁烘焙教程', author: { nickname: '甜点师林林' }, text_extra: [{ hashtag_name: '烘焙' }], statistics: { digg_count: 9800, comment_count: 320 } }
				]
			}),
			detail: async (id) => ({
				ok: true,
				detail: {
					aweme_id: id,
					desc: '零失败焦糖布丁烘焙教程，是不是看着就想吃？',
					author: { nickname: '甜点师林林' },
					text_extra: [{ hashtag_name: '烘焙' }],
					statistics: { digg_count: 9800, comment_count: 320 }
				}
			}),
			comments: async () => ({ ok: true, list: [{ text: '学废了明天就试', user: { nickname: '吃货A' } }] })
		};

		const browser = new DouyinBrowser({
			db,
			clock: { now: () => Date.now() },
			host: { running: false, loggedIn: false },
			getConfig: () => ({ enabled: true, browse: { enabled: true, mode: 'http', like: true } }),
			callLlm: async (prompt) => {
				promptSeen = prompt;
				return '焦糖布丁看起来好丝滑，周末也想试着烤一个 [点赞]';
			},
			persona: () => ({ name: '鱼', brief: '喜欢甜食' }),
			dwellMs: [0, 0],
			http: fakeHttp
		});

		const picked = await browser.httpScroll(1);
		assert.equal(picked.length, 1);
		assert.equal(picked[0].id, '900000000000000002', 'httpScroll 应优先挑选兴趣匹配的烘焙视频而非排在前面的代练视频');
		const watched = await browser.httpWatch(picked[0], true, false);
		assert.equal(watched.skipped, false);
		assert.ok(!promptSeen.includes('你最近偏爱看'), `单条视频决策提示词不应注入历史偏好以防跨视频串味：${promptSeen}`);
		db.close();
		console.log('✓ 3. DouyinBrowser.httpScroll + httpWatch 兴趣排序与闭环学习端到端通过');
	}

	console.log('\ndouyin-phase3-intelligence ok');
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
