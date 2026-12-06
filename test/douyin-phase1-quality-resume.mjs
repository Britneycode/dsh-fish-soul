/**
 * 抖音模块 Phase 1 优化单测：
 *  1. 刷视频并发拉取（detail / comments / cliText）+ 口播文本免 100 字截断 + 有口播智能跳过抽帧；
 *  2. AI 视频文案与导演分镜 Prompt 分离及兜底清洗；
 *  3. 付费生成视频失败后本地 MP4 保护与断点续传（零重复扣费）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DouyinBrowser } from '../lib/douyin-browse.js';
import { DouyinSocial } from '../lib/douyin-social.js';
import { videoVisualPromptInstruction, parseVideoVisualPrompt } from '../lib/douyin-social-pure.js';
import { pruneVideos } from '../lib/video-gen.js';
import { openDatabase, setActiveDataDir } from '../lib/db.js';

const tmp = mkdtempSync(join(tmpdir(), 'fish-soul-dy-p1-'));
const clock = { getRoleDateParts: () => ({ dateStr: '2026-12-05', hour: 15, minute: 0 }), now: () => Date.now() };

try {
	// ── 1. DouyinBrowser: cliText 免截断 + 并发拉取 + 有口播智能跳过抽帧 ──
	{
		setActiveDataDir(join(tmp, 'b1'));
		const db = openDatabase();
		const longTranscript = '这是一段超过两百字的官方口播全文：' + '今天带大家沿着江边慢慢走一圈看看晚霞和路灯。'.repeat(12);
		let inFlight = 0;
		let maxConcurrent = 0;
		const track = async (ms, fn) => {
			inFlight++;
			maxConcurrent = Math.max(maxConcurrent, inFlight);
			await new Promise((r) => setTimeout(r, ms));
			try { return fn(); } finally { inFlight--; }
		};
		let seenPrompt = '';
		let frameCalls = 0;

		const browser = new DouyinBrowser({
			db, clock,
			host: { running: false, loggedIn: false },
			getConfig: () => ({
				enabled: true,
				browse: { mode: 'http', frames: true, framesPerDay: 6 },
				cli: { browseText: true }
			}),
			callLlm: async (prompt) => { seenPrompt = prompt; return '晚霞配江风好治愈'; },
			persona: () => ({ name: '肥鱼', brief: '' }),
			frames: async () => { frameCalls++; return { data: 'abc', mimeType: 'image/jpeg' }; },
			http: {
				detail: async () => track(30, () => ({
					ok: true,
					detail: { desc: '江边散步', author: { nickname: '阿鱼' }, video: { play_addr: { url_list: ['https://example.com/v.mp4'] }, duration: 15000 } }
				})),
				comments: async () => track(30, () => ({ ok: true, list: [{ text: '好美呀', user: { nickname: '路人' } }] }))
			},
			cli: {
				videoText: async () => track(30, () => ({ ok: true, text: longTranscript }))
			}
		});

		const w1 = await browser.httpWatch({ id: '7429182736451829001', title: '江边散步', author: '阿鱼' }, false, false);
		assert.ok(w1 !== null);
		assert.ok(maxConcurrent >= 2, `detail/comments/cliText 应并发执行，实际最大并发=${maxConcurrent}`);
		assert.ok(seenPrompt.includes('口播/字幕：'), 'promptFor 应包含独立「口播/字幕」字段');
		assert.ok(seenPrompt.includes(longTranscript.slice(0, 220)), '口播文本不应被截断到 100 字');
		assert.equal(frameCalls, 0, '已有充足官方口播文本（>=60 字）时应跳过抽帧省配额');

		// 短口播 / 无口播视频仍正常触发抽帧
		const browserNoText = new DouyinBrowser({
			db, clock,
			host: { running: false, loggedIn: false },
			getConfig: () => ({
				enabled: true,
				browse: { mode: 'http', frames: true, framesPerDay: 6 },
				cli: { browseText: true }
			}),
			callLlm: async (prompt) => (prompt.includes('九宫格') ? '橘猫趴在窗台晒太阳' : '好乖的猫'),
			persona: () => ({ name: '肥鱼', brief: '' }),
			frames: async () => { frameCalls++; return { data: 'abc', mimeType: 'image/jpeg' }; },
			http: {
				detail: async () => ({
					ok: true,
					detail: { desc: '晒太阳', author: { nickname: '猫奴' }, video: { play_addr: { url_list: ['https://example.com/cat.mp4'] }, duration: 10000 } }
				}),
				comments: async () => ({ ok: true, list: [] })
			},
			cli: { videoText: async () => ({ ok: false, text: '' }) }
		});
		const w2 = await browserNoText.httpWatch({ id: '7429182736451829002', title: '晒太阳', author: '猫奴' }, false, false);
		assert.equal(frameCalls, 1, '无口播视频应正常触发抽帧');
		assert.equal(w2.visual, '橘猫趴在窗台晒太阳');
		db.close();
		console.log('✓ 1. 刷视频并发拉取、口播全文免截断与智能抽帧降本');
	}

	// ── 2. 视频导演分镜 Prompt 指令与清洗兜底 ──
	{
		const inst = videoVisualPromptInstruction('傍晚窗外的橘色云', { durationSec: 8, aspectRatio: '9:16' });
		assert.ok(inst.includes('8 秒') && inst.includes('9:16') && inst.includes('傍晚窗外的橘色云'));
		assert.equal(
			parseVideoVisualPrompt('```text\n画面提示词：“黄昏窗边特写，暖橘色晚霞铺满天空，轻风吹动白纱窗帘，缓慢推镜，胶片质感，无字幕。”\n```', '兜底'),
			'黄昏窗边特写，暖橘色晚霞铺满天空，轻风吹动白纱窗帘，缓慢推镜，胶片质感，无字幕。'
		);
		assert.equal(parseVideoVisualPrompt('太短', '原配文兜底'), '原配文兜底');
		assert.equal(parseVideoVisualPrompt('[不发]', '原配文兜底'), '原配文兜底');
		console.log('✓ 2. 视频导演分镜 Prompt 指令与清洗兜底');
	}

	// ── 3. 付费视频断点续传（零重复扣费）+ pruneVideos 保护未发布 MP4 ──
	{
		setActiveDataDir(join(tmp, 's1'));
		const db = openDatabase();
		const videoDir = join(tmp, 'videos');
		let genCalls = 0;
		let genPromptSeen = '';
		let publishFail = true;
		let preparedCaption = '';
		let preparedFile = '';

		const mp4Old = join(videoDir, 'old-expired.mp4');
		const mp4Paid = join(videoDir, 'paid-clip.mp4');

		const social = new DouyinSocial({
			db, clock,
			host: {
				running: true,
				loggedIn: true,
				exclusive: async (_label, fn) => fn()
			},
			driver: {
				videoNeedsBrowserLock: false,
				checkVideoAuth: async () => ({ ok: true }),
				prepareVideo: async ({ text, file }) => {
					preparedCaption = text;
					preparedFile = file;
					if (publishFail) return { ok: false, code: 'UPLOAD_FAILED', error: '网络超时' };
					return { ok: true };
				},
				publishVideo: async ({ beforeSubmit }) => {
					beforeSubmit?.();
					return { ok: true, workId: '7429182736451829888' };
				}
			},
			getConfig: () => ({
				enabled: true,
				video: { enabled: true, provider: 'volc', apiKey: 'k', model: 'm', perDay: 1, durationSec: 5, aspectRatio: '9:16' }
			}),
			callLlm: async (prompt) => {
				if (prompt.includes('视觉画面提示词')) {
					return '中景手持镜头，傍晚暖金色逆光洒在安静的阳台绿植上，微风轻拂叶片，镜头缓慢平移，电影感自然光，无文字无水印。';
				}
				return '今天傍晚的阳光刚好照到阳台上';
			},
			videoGen: {
				generate: async (_cfg, { prompt, outDir }) => {
					genCalls++;
					genPromptSeen = prompt;
					mkdirSync(outDir, { recursive: true });
					writeFileSync(mp4Old, Buffer.alloc(64, 1));
					const past = new Date(Date.now() - 10 * 86_400_000);
					utimesSync(mp4Old, past, past);
					writeFileSync(mp4Paid, Buffer.alloc(128, 2));
					utimesSync(mp4Paid, past, past); // 刻意设超龄，验证 protectedPaths 能保住它
					return { ok: true, file: mp4Paid };
				}
			},
			videoPrune: pruneVideos,
			persona: () => ({ name: '肥鱼', brief: '' })
		});
		social.videoDir = videoDir;

		// 第一次：生成成功并扣 1 次生成额度，但上传失败（未进入 submitting）
		const r1 = await social.post({ force: true, kind: 'video', text: '今天傍晚的阳光刚好照到阳台上' });
		assert.equal(r1.ok, false);
		assert.equal(genCalls, 1);
		assert.ok(genPromptSeen.includes('中景手持镜头'), `videoGen 应收到扩写后的视觉分镜 Prompt，实际：${genPromptSeen}`);
		assert.equal(preparedCaption, '今天傍晚的阳光刚好照到阳台上', '抖音配文应保持原口语文案');
		assert.equal(existsSync(mp4Old), false, '未受保护的过期 MP4 应被正常清理');
		assert.equal(existsSync(mp4Paid), true, '已付费但未发布的 MP4 必须受 protectedPaths 保护不被删');

		// 即使 perDay=1 且今天已生成过 1 次，因有可续传 MP4，videoQuotaError 应放行
		assert.equal(social.videoQuotaError('2026-12-05'), '', '有可续传本地视频时不应被生成次数上限挡住');

		// 第二次：恢复网络重发 → 直接复用本地 MP4，不再调用 videoGen.generate
		publishFail = false;
		const r2 = await social.post({ force: true, kind: 'video', text: '另一句新文案' });
		assert.equal(r2.ok, true, `续传发布应成功，实际：${r2.error}`);
		assert.equal(genCalls, 1, '续传绝不能再次调用付费 videoGen.generate');
		assert.equal(preparedFile, mp4Paid, '应复用上次已付费的本地 MP4');
		assert.equal(preparedCaption, '今天傍晚的阳光刚好照到阳台上', '续传应沿用原视频配套文案');
		assert.equal(social.postJobs.resumableVideo(), null, '发布成功后旧任务应被标记 consumed 不再重复复用');
		db.close();
		console.log('✓ 3. 付费视频断点续传（零重复扣费）与 pruneVideos 保护机制');
	}

	// ── 4. 连续多次失败续传 + 人工核实已发布：不得遗留旧 failed 任务导致重复投稿 ──
	{
		setActiveDataDir(join(tmp, 's2'));
		const db = openDatabase();
		const videoDir = join(tmp, 'videos2');
		const mp4 = join(tmp, 'videos2', 'paid-multi.mp4');
		let genCalls = 0;
		let publishMode = 'fail_prepare';
		let lastPreparedCaption = '';

		const social = new DouyinSocial({
			db, clock,
			host: { running: true, loggedIn: true, exclusive: async (_label, fn) => fn() },
			driver: {
				videoNeedsBrowserLock: false,
				checkVideoAuth: async () => ({ ok: true }),
				prepareVideo: async ({ text }) => {
					lastPreparedCaption = text;
					if (publishMode === 'fail_prepare') return { ok: false, code: 'UPLOAD_FAILED', error: '上传失败' };
					return { ok: true };
				},
				publishVideo: async ({ beforeSubmit }) => {
					beforeSubmit?.();
					if (publishMode === 'unknown') return { ok: false, error: 'gateway timeout' };
					return { ok: true, workId: '7429182736451829991' };
				},
				listWorks: async () => [{ id: '7429182736451829991' }]
			},
			getConfig: () => ({
				enabled: true,
				video: { enabled: true, provider: 'volc', apiKey: 'k', model: 'm', perDay: 2, durationSec: 5, aspectRatio: '9:16' }
			}),
			callLlm: async () => '初始配文甲',
			videoGen: {
				generate: async (_cfg, { outDir }) => {
					genCalls++;
					mkdirSync(outDir, { recursive: true });
					writeFileSync(mp4, Buffer.alloc(64, 7));
					return { ok: true, file: mp4 };
				}
			},
			videoPrune: () => {},
			persona: () => ({ name: '肥鱼', brief: '' })
		});
		social.videoDir = videoDir;

		// 第 1 次：生成后上传失败
		const a1 = await social.post({ force: true, kind: 'video', text: '初始配文甲' });
		assert.equal(a1.ok, false);
		assert.equal(genCalls, 1);

		// 第 2 次：带着新文案续传，再次在准备阶段失败
		const a2 = await social.post({ force: true, kind: 'video', text: '重跑文案乙' });
		assert.equal(a2.ok, false);
		assert.equal(genCalls, 1, '第 2 次续传不得重新生成');
		assert.equal(lastPreparedCaption, '初始配文甲', '第 2 次续传应沿用初始配文');

		// 第 3 次：带着新文案续传，终于发布成功 → 必须清掉第 1、2 次的 failed 路径持有
		publishMode = 'ok';
		const a3 = await social.post({ force: true, kind: 'video', text: '重跑文案丙' });
		assert.equal(a3.ok, true);
		assert.equal(genCalls, 1);
		assert.equal(lastPreparedCaption, '初始配文甲', '连续失败后第 3 次续传仍应保留初始配文');
		assert.equal(social.postJobs.resumableVideo(), null, '发布成功后不得遗留旧 failed 任务可被再次续传');

		// 补充路径：若第 2 次走成 unknown 且用户人工核实为已发布，也不得遗留旧 failed 任务
		const mp4b = join(tmp, 'videos2', 'paid-resolve.mp4');
		writeFileSync(mp4b, Buffer.alloc(64, 8));
		const j1 = social.postJobs.begin('核实文案', '2026-12-06', 'video');
		social.postJobs.prepared(j1, mp4b, '');
		social.postJobs.fail(j1, '上传失败');
		const j2 = social.postJobs.begin('核实文案', '2026-12-06', 'video');
		social.postJobs.adoptVideo(j2, mp4b, '核实文案');
		social.postJobs.submitting(j2);
		social.postJobs.fail(j2, '超时');
		assert.equal(social.postJobs.pending('video')?.id, j2);
		const resolved = await social.resolvePost(j2, 'published');
		assert.equal(resolved.ok, true);
		assert.equal(social.postJobs.resumableVideo(), null, '人工核实已发布后不得遗留同路径旧 failed 任务');
		db.close();
		console.log('✓ 4. 连续多次失败续传与人工核实已发布均不再遗留旧 failed 任务');
	}

	console.log('\ndouyin-phase1-quality-resume ok');
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
