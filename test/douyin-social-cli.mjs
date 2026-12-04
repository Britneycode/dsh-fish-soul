/**
 * 抖音开放 CLI（douyin-open-cli）混合架构离线单测与集成测试。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DouyinCli, parseCliJson, buildCommentReplyJson } from '../lib/douyin-cli.js';
import { douyinSocialCliDriver, hybridDouyinSocialDriver } from '../lib/douyin-social-cli.js';
import { DouyinSocial } from '../lib/douyin-social.js';
import { DouyinBrowser } from '../lib/douyin-browse.js';
import { douyinState, handleDouyinRoute } from '../lib/routes-douyin.js';
import { openDatabase, setActiveDataDir, setKv } from '../lib/db.js';
import { WRITE_ATTEMPTED_UNKNOWN } from '../lib/channels/vendor/douyin-bridge/douyin-comment.js';

const tmp = mkdtempSync(join(tmpdir(), 'fish-soul-dycli-test-'));
const clock = { getRoleDateParts: () => ({ dateStr: '2026-12-04', hour: 14 }), now: () => Date.now() };

try {
	// ── 1. 64 位大整数 ID 保真 & buildCommentReplyJson ──
	{
		const raw = '{"ok":true,"data":{"item_id":7429182736451829371,"comment_id":7429182736451829999,"count":20}}';
		const parsed = parseCliJson(raw);
		assert.equal(parsed.data.item_id, '7429182736451829371', '19 位 item_id 必须保持原样字符串');
		assert.equal(parsed.data.comment_id, '7429182736451829999', '19 位 comment_id 必须保持原样字符串');
		assert.equal(parsed.data.count, 20, '安全整数保持 number');

		const body = buildCommentReplyJson({
			itemId: '7429182736451829371',
			replyId: '7429182736451829999',
			replyToReplyId: '7429182736451828888',
			text: '哈哈收到'
		});
		assert.equal(body, '{"ItemId":7429182736451829371,"ReplyId":7429182736451829999,"ReplyToReplyId":7429182736451828888,"Text":"哈哈收到"}');
		console.log('✓ 1. 64 位大整数 ID 保真与 JSON 构造');
	}

	// ── 2. stdout/stderr 分离、@FILE 无 BOM 传参清理、DOUYIN_OPEN_CLI_AUTH_DIR 注入 ──
	{
		let seenDataFile = '';
		let seenDataContent = '';
		let seenAuthDir = '';
		const cli = new DouyinCli({
			getConfig: () => ({ socialBackend: 'hybrid', binaryPath: '/fake/douyin-open-cli', authDir: '/tmp/custom-auth' }),
			execFileImpl: async (_bin, args, opts) => {
				seenAuthDir = opts.env.DOUYIN_OPEN_CLI_AUTH_DIR;
				const idx = args.indexOf('--data');
				if (idx >= 0) {
					seenDataFile = args[idx + 1].slice(1);
					seenDataContent = readFileSync(seenDataFile, 'utf8');
				}
				return {
					stdout: '{"ok":true,"data":{"comment_id":7429182736451827777}}',
					stderr: 'update check: v1.0.1 available, auto-updating...'
				};
			}
		});
		const r = await cli.commentReply({
			itemId: '7429182736451829371',
			replyId: '7429182736451829999',
			text: '谢谢支持'
		});
		assert.equal(r.ok, true);
		assert.equal(r.cid, '7429182736451827777');
		assert.equal(seenAuthDir, '/tmp/custom-auth');
		assert.ok(seenDataContent.includes('"ItemId":7429182736451829371'));
		assert.equal(seenDataContent.charCodeAt(0) === 0xFEFF, false, '临时 JSON 文件不得包含 UTF-8 BOM');
		assert.equal(existsSync(seenDataFile), false, '执行完毕后必须清理临时 JSON 文件');
		console.log('✓ 2. stdout/stderr 分离、@FILE 无 BOM 传参清理与环境变量注入');
	}

	// ── 3. 错误分类：ENOENT / AUTH_REQUIRED / WRITE_OUTCOME_UNKNOWN ──
	{
		const cliNotFound = new DouyinCli({
			execFileImpl: async () => { const e = new Error('spawn ENOENT'); e.code = 'ENOENT'; throw e; }
		});
		const r1 = await cliNotFound.authStatus();
		assert.equal(r1.ok, false);
		assert.equal(r1.code, 'CLI_NOT_FOUND');

		const cliUnknown = new DouyinCli({
			execFileImpl: async () => ({
				stdout: '{"ok":false,"error":{"code":"WRITE_OUTCOME_UNKNOWN","message":"gateway timeout"}}',
				stderr: ''
			})
		});
		const r2 = await cliUnknown.videoPublish({ videoId: 'enc_vid_1', title: '测试' });
		assert.equal(r2.ok, false);
		assert.equal(r2.code, 'WRITE_UNKNOWN');
		assert.equal(r2.writeState, WRITE_ATTEMPTED_UNKNOWN);
		console.log('✓ 3. CLI 错误分类与 WRITE_OUTCOME_UNKNOWN 映射');
	}

	// ── 4. DouyinSocial hybrid 模式：发短视频免浏览器锁、前置 auth 拦截、unknown 落账防重发 ──
	{
		setActiveDataDir(join(tmp, 'd1'));
		const db = openDatabase();
		const mp4 = join(tmp, 'sample.mp4');
		writeFileSync(mp4, Buffer.from('fake-mp4'));

		let exclusiveCalls = 0;
		let genCalls = 0;
		let publishMode = 'no_scope';
		const notifications = [];

		const host = {
			running: false, // 刻意关闭浏览器，验证 hybrid 视频与评论不依赖浏览器运行
			loggedIn: false,
			exclusive: async (_label, fn) => { exclusiveCalls++; return fn(); }
		};

		const cli = new DouyinCli({
			getConfig: () => ({ socialBackend: 'hybrid' }),
			execFileImpl: async (_bin, args) => {
				if (args[0] === 'auth' && args[1] === 'status') {
					if (publishMode === 'no_scope') {
						return { stdout: '{"ok":true,"data":{"logged_in":true,"missing_scopes":["video.create"]}}', stderr: '' };
					}
					return { stdout: '{"ok":true,"data":{"logged_in":true,"missing_scopes":[]}}', stderr: '' };
				}
				if (args[0] === 'video' && args[1] === 'upload') {
					return { stdout: '{"ok":true,"data":{"video":{"video_id":"enc_v_123"}}}', stderr: '' };
				}
				if (args[0] === 'video' && args[1] === 'publish') {
					if (publishMode === 'unknown') {
						return { stdout: '{"ok":false,"error":{"code":"WRITE_OUTCOME_UNKNOWN","message":"timeout"}}', stderr: '' };
					}
					return { stdout: '{"ok":true,"data":{"item_id":7429182736451829001}}', stderr: '' };
				}
				return { stdout: '{"ok":true,"data":{}}', stderr: '' };
			}
		});

		const browserDriver = {
			prepareNote: async () => ({ ok: true }),
			listRecommendedMusic: async () => ({ ok: true, songs: ['晴天'], counts: { 晴天: 1 } }),
			publishNote: async () => ({ ok: true, workId: 'note_1' }),
			prepareVideo: async () => { throw new Error('hybrid 不应走浏览器 prepareVideo'); },
			publishVideo: async () => { throw new Error('hybrid 不应走浏览器 publishVideo'); },
			listWorks: async () => { throw new Error('hybrid 不应走浏览器 listWorks'); }
		};

		const hybrid = hybridDouyinSocialDriver({
			browserDriver,
			cliDriver: douyinSocialCliDriver(cli),
			getMode: () => 'hybrid',
			browserReady: () => false
		});

		const musicList = await hybrid.listRecommendedMusic();
		assert.equal(musicList.ok, true);
		assert.deepEqual(musicList.songs, ['晴天']);

		const social = new DouyinSocial({
			db, clock, host,
			driver: hybrid,
			getConfig: () => ({
				enabled: true,
				post: { enabled: true, perDay: 1 },
				video: { enabled: true, provider: 'volc', apiKey: 'k', model: 'm', perDay: 2 },
				comments: { enabled: true, perHour: 4 },
				cli: { socialBackend: 'hybrid' }
			}),
			callLlm: async () => '随手拍一段窗外的云',
			notify: (k, msg) => notifications.push({ k, msg }),
			videoGen: {
				generate: async () => { genCalls++; return { ok: true, file: mp4 }; }
			},
			videoPrune: () => {},
			persona: () => ({ name: '肥鱼', brief: '' })
		});

		// 4a. 缺少 video.create scope：前置拦截，零费用不调 videoGen，不占浏览器锁
		const blockedRes = await social.post({ force: true, kind: 'video', text: '测试短视频' });
		assert.equal(blockedRes.ok, false);
		assert.equal(genCalls, 0, '未授权时绝不能调付费 videoGen');
		assert.equal(exclusiveCalls, 0, 'hybrid 视频发布不应抢浏览器锁');
		assert.ok(notifications.some((n) => n.k === 'douyin.creator'), `预期触发授权提醒，实际错误：${blockedRes.error}`);

		// 4b. 权限正常：成功发布，返回 19 位 workId，全程 0 次浏览器锁
		publishMode = 'ok';
		const okRes = await social.post({ force: true, kind: 'video', text: '今天傍晚的风很舒服' });
		assert.equal(okRes.ok, true, `预期发布成功，实际：${okRes.error}`);
		assert.equal(genCalls, 1);
		assert.equal(exclusiveCalls, 0);

		// 4c. 投稿返回 WRITE_OUTCOME_UNKNOWN：落账为 unknown 并挡住后续重发
		publishMode = 'unknown';
		const unkRes = await social.post({ force: true, kind: 'video', text: '第二条测试视频' });
		assert.equal(unkRes.ok, false);
		assert.ok(social.postBlockReason('video') !== '', 'unknown 必须挡住后续视频投稿');
		assert.equal(exclusiveCalls, 0);
		db.close();
		console.log('✓ 4. hybrid 发短视频（免浏览器锁、零费用鉴权拦截、unknown 防重发、图文保留浏览器）');
	}

	// ── 5. DouyinSocial hybrid 模式：评论轮询与回复（免锁、无 DOM 回退、19 位 ID、幂等去重）──
	{
		setActiveDataDir(join(tmp, 'd2'));
		const db = openDatabase();
		setKv(db, 'douyin.comments.seeded', true);

		let exclusiveCalls = 0;
		const sentReplies = [];

		const host = {
			running: false,
			loggedIn: false,
			exclusive: async (_label, fn) => { exclusiveCalls++; return fn(); }
		};

		const cli = new DouyinCli({
			getConfig: () => ({ socialBackend: 'hybrid' }),
			execFileImpl: async (_bin, args) => {
				if (args[0] === 'video' && args[1] === 'list') {
					return { stdout: '{"ok":true,"data":{"list":[{"item_id":7429182736451829371,"title":"晚风"}]}}', stderr: '' };
				}
				if (args[0] === 'comment' && args[1] === 'list') {
					return {
						stdout: JSON.stringify({
							ok: true,
							data: {
								comments: [{
									cid: '7429182736451829555',
									uid: '10086',
									author: '路人甲',
									text: '拍得真好看',
									create_time: Math.floor(Date.now() / 1000),
									reply_comment_total: 0
								}]
							}
						}),
						stderr: ''
					};
				}
				if (args[0] === 'comment' && args[1] === 'reply') {
					const idx = args.indexOf('--data');
					sentReplies.push(readFileSync(args[idx + 1].slice(1), 'utf8'));
					return { stdout: '{"ok":true,"data":{"comment_id":7429182736451829666}}', stderr: '' };
				}
				return { stdout: '{"ok":true,"data":{}}', stderr: '' };
			}
		});

		const social = new DouyinSocial({
			db, clock, host,
			driver: douyinSocialCliDriver(cli),
			getConfig: () => ({
				enabled: true,
				comments: { enabled: true, perHour: 4, replyChars: 40 },
				cli: { socialBackend: 'hybrid' }
			}),
			callLlm: async () => '谢谢夸奖呀',
			persona: () => ({ name: '肥鱼', brief: '' })
		});

		const r1 = await social.pollComments();
		assert.equal(r1.ok, true);
		assert.equal(r1.replied, 1);
		assert.equal(exclusiveCalls, 0, 'CLI 评论轮询与回复不应抢浏览器锁');
		assert.equal(sentReplies.length, 1);
		assert.ok(sentReplies[0].includes('"ItemId":7429182736451829371'));
		assert.ok(sentReplies[0].includes('"ReplyId":7429182736451829555'));

		// 同一条评论再次轮询不会重发
		const r2 = await social.pollComments();
		assert.equal(r2.replied, 0);
		assert.equal(sentReplies.length, 1);
		db.close();
		console.log('✓ 5. hybrid 作品评论轮询与回复（免浏览器锁、19 位 ID 保真、幂等去重）');
	}

	// ── 6. DouyinBrowser.httpDescribe 接入 CLI video text 补强 ──
	{
		setActiveDataDir(join(tmp, 'd3'));
		const db = openDatabase();
		const cli = new DouyinCli({
			execFileImpl: async (_bin, args) => {
				if (args[0] === 'video' && args[1] === 'text') {
					return { stdout: '{"ok":true,"data":{"high_quality_text":"这是一段官方提取的视频口播内容"}}', stderr: '' };
				}
				return { stdout: '{"ok":true,"data":{}}', stderr: '' };
			}
		});
		const browser = new DouyinBrowser({
			db, clock,
			host: { running: false, loggedIn: false },
			getConfig: () => ({ enabled: true, browse: { mode: 'http' }, cli: { browseText: true } }),
			callLlm: async () => '',
			persona: () => ({ name: '肥鱼', brief: '' }),
			http: {
				detail: async () => ({ ok: true, detail: { desc: '日常vlog', author: { nickname: '阿鱼' } } }),
				comments: async () => ({ ok: true, list: [] })
			},
			cli
		});
		const desc = await browser.httpDescribe('7429182736451829371');
		assert.ok(desc.includes('视频文本：这是一段官方提取的视频口播内容'), `预期包含视频文本，实际：${desc}`);
		db.close();
		console.log('✓ 6. DouyinBrowser.httpDescribe 接入 CLI video text 补强');
	}

	// ── 7. routes-douyin CLI 配置回显、持久化与 /douyin/cli/* 扫码路由 ──
	{
		const qrPng = join(tmp, 'qr.png');
		writeFileSync(qrPng, Buffer.from([0x89, 0x50, 0x4E, 0x47]));
		let saved = { douyin: { enabled: true } };
		const cli = new DouyinCli({
			execFileImpl: async (_bin, args) => {
				if (args[1] === 'status') return { stdout: '{"ok":true,"data":{"logged_in":true,"open_id":"open_1"}}', stderr: '' };
				if (args[1] === 'login' && args.includes('--begin')) {
					return { stdout: JSON.stringify({ ok: true, data: { status: 'pending', qr_image_path: qrPng, retry_after_seconds: 2 } }), stderr: '' };
				}
				if (args[1] === 'login' && args.includes('--complete')) {
					return { stdout: '{"ok":true,"data":{"logged_in":true,"open_id":"open_1"}}', stderr: '' };
				}
				return { stdout: '{"ok":true,"data":{}}', stderr: '' };
			}
		});
		const deps = {
			getConfig: () => saved,
			saveConfig: (patch) => { saved = { ...saved, ...patch }; },
			douyin: { status: () => ({ running: false }), start: () => {}, stop: () => {} },
			douyinHost: { status: () => ({ state: 'stopped' }), running: false, browsers: [] },
			douyinBrowser: null,
			douyinSocial: null,
			douyinCli: cli
		};

		const callRoute = async (path, payload = {}) => {
			let out = null;
			await handleDouyinRoute({
				method: 'POST',
				path,
				req: {},
				send: (code, data) => { out = { code, data }; },
				readBody: async () => JSON.stringify(payload),
				sameOrigin: () => true,
				deps
			});
			return out;
		};

		const fakeBin = join(tmp, 'douyin-open-cli');
		writeFileSync(fakeBin, '#!/bin/sh\n', 'utf8');
		const badBinRes = await callRoute('/channels/douyin-config', {
			cli: { binaryPath: join(tmp, 'does-not-exist-cli') }
		});
		assert.equal(badBinRes.data.ok, false);
		const badAuthDirRes = await callRoute('/channels/douyin-config', {
			cli: { authDir: 'relative/auth/dir' }
		});
		assert.equal(badAuthDirRes.data.ok, false);

		const saveRes = await callRoute('/channels/douyin-config', {
			cli: { socialBackend: 'hybrid', binaryPath: fakeBin, authDir: join(tmp, 'auth'), browseText: true }
		});
		assert.equal(saveRes.data.ok, true);
		const st = douyinState(deps);
		assert.equal(st.cli.socialBackend, 'hybrid');
		assert.equal(st.cli.binaryPath, fakeBin);
		assert.equal(st.cli.authDir, join(tmp, 'auth'));
		assert.equal(st.cli.browseText, true);

		const cliStatus = await callRoute('/douyin/cli/status');
		assert.equal(cliStatus.data.ok, true);
		assert.equal(cliStatus.data.loggedIn, true);

		const loginBegin = await callRoute('/douyin/cli/login/begin');
		assert.equal(loginBegin.data.ok, true);
		assert.ok(loginBegin.data.qrDataUrl.startsWith('data:image/png;base64,'));

		const loginDone = await callRoute('/douyin/cli/login/complete');
		assert.equal(loginDone.data.ok, true);
		assert.equal(loginDone.data.loggedIn, true);
		console.log('✓ 7. routes-douyin CLI 配置回显、持久化与扫码路由（含路径校验）');
	}

	// 8. 审查回归：带图评论加浏览器独占锁、token_expired 自动续期、WRITE_NOT_ATTEMPTED 不误锁 unknown、非 PNG 二维码拦截
	{
		// 8a. authLoginBegin 拒绝读取非 .png 路径
		const secretTxt = join(tmp, 'not-a-png.txt');
		writeFileSync(secretTxt, 'secret-data', 'utf8');
		const cliSec = new DouyinCli({
			execFileImpl: async () => ({
				stdout: JSON.stringify({ ok: true, data: { status: 'pending', qr_image_path: secretTxt } }),
				stderr: ''
			})
		});
		const secBegin = await cliSec.authLoginBegin();
		assert.equal(secBegin.ok, true);
		assert.equal(secBegin.qrDataUrl, '');

		// 8b. checkVideoAuth 遇到 access_token 过期但无需重授权时，通过轻量只读命令触发自动续期
		let statusCalls = 0;
		let refreshedByList = false;
		const cliRefresh = new DouyinCli({
			execFileImpl: async (_bin, args) => {
				if (args[0] === 'auth' && args[1] === 'status') {
					statusCalls++;
					if (statusCalls === 1) {
						return { stdout: '{"ok":true,"data":{"logged_in":false,"token_expired":true,"reauthorization_required":false,"missing_scopes":[]}}', stderr: '' };
					}
					return { stdout: '{"ok":true,"data":{"logged_in":true,"token_expired":false,"reauthorization_required":false,"missing_scopes":[]}}', stderr: '' };
				}
				if (args[0] === 'video' && args[1] === 'list') {
					refreshedByList = true;
					return { stdout: '{"ok":true,"data":{"list":[]}}', stderr: '' };
				}
				return { stdout: '{"ok":true,"data":{}}', stderr: '' };
			}
		});
		const drvRefresh = douyinSocialCliDriver(cliRefresh);
		const authRes = await drvRefresh.checkVideoAuth();
		assert.equal(authRes.ok, true);
		assert.equal(refreshedByList, true);
		assert.equal(statusCalls, 2);

		// 8c. videoPublish 返回确定性未提交（AUTH_REQUIRED / WRITE_NOT_ATTEMPTED）不锁死为 unknown，并给 CLI 提示
		const db8 = openDatabase(join(tmp, 'test8.db'));
		const mp48 = join(tmp, 'clip8.mp4');
		writeFileSync(mp48, Buffer.alloc(16, 2));
		const cliAuthFail = new DouyinCli({
			execFileImpl: async (_bin, args) => {
				if (args[0] === 'auth' && args[1] === 'status') return { stdout: '{"ok":true,"data":{"logged_in":true,"missing_scopes":[]}}', stderr: '' };
				if (args[0] === 'video' && args[1] === 'upload') return { stdout: '{"ok":true,"data":{"video":{"video_id":"v_enc_8"}}}', stderr: '' };
				if (args[0] === 'video' && args[1] === 'publish') return { stdout: '{"ok":false,"error":{"code":"AUTH_REQUIRED","message":"token revoked"}}', stderr: '' };
				return { stdout: '{"ok":true,"data":{}}', stderr: '' };
			}
		});
		const notifications = [];
		const social8 = new DouyinSocial({
			db: db8,
			clock: { now: () => Date.now(), getRoleDateParts: () => ({ dateStr: '2026-12-04', hour: 14, minute: 0 }) },
			host: { running: false, loggedIn: false, exclusive: async () => { throw new Error('unexpected lock'); } },
			driver: hybridDouyinSocialDriver({
				browserDriver: { prepareNote: async () => ({ ok: true }), publishNote: async () => ({ ok: true }) },
				cliDriver: douyinSocialCliDriver(cliAuthFail),
				getMode: () => 'hybrid',
				browserReady: () => false
			}),
			getConfig: () => ({ enabled: true, video: { enabled: true, perDay: 3, provider: 'volc', apiKey: 'k' }, cli: { socialBackend: 'hybrid' } }),
			callLlm: async () => '测试确定性失败',
			notify: (k, msg) => notifications.push({ k, msg }),
			videoGen: { generate: async () => ({ ok: true, file: mp48 }) },
			videoPrune: () => {}
		});
		const rFail = await social8.post({ force: true, kind: 'video' });
		assert.equal(rFail.ok, false);
		assert.equal(social8.postBlockReason('video'), '');
		assert.ok(notifications.some((n) => n.k === 'douyin.creator' && String(n.msg).includes('douyin-open-cli')));

		// 8d. hybrid 模式下带图评论委托给浏览器接口时必须走 host.exclusive() 独占锁
		let replyLockCalls = 0;
		let browserReplyCalls = 0;
		const stickerDir = join(tmp, 'ws8', '_stickers');
		writeFileSync(join(tmp, 's8.png'), Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
		const cliImg = new DouyinCli({
			execFileImpl: async (_bin, args) => {
				if (args[0] === 'video' && args[1] === 'list') return { stdout: '{"ok":true,"data":{"list":[{"item_id":7381234567890123456,"title":"作品8"}]}}', stderr: '' };
				if (args[0] === 'comment' && args[1] === 'list') {
					return { stdout: '{"ok":true,"data":{"comments":[{"comment_id":7389876543210987654,"uid":7380000000000000009,"nickname":"路人丙","text":"发张图看看","create_time":' + Math.floor(Date.now() / 1000) + '}]}}', stderr: '' };
				}
				return { stdout: '{"ok":true,"data":{}}', stderr: '' };
			}
		});
		const db8c = openDatabase(join(tmp, 'test8c.db'));
		setKv(db8c, 'douyin.comments.seeded', true);
		const social8c = new DouyinSocial({
			db: db8c,
			clock: { now: () => Date.now(), getRoleDateParts: () => ({ dateStr: '2026-12-04', hour: 14, minute: 0 }) },
			host: {
				running: true,
				loggedIn: true,
				exclusive: async (label, fn) => {
					if (label === '回抖音评论') replyLockCalls++;
					return fn();
				}
			},
			driver: hybridDouyinSocialDriver({
				browserDriver: {
					replyApi: async (payload) => {
						browserReplyCalls++;
						assert.ok(payload.images.length > 0);
						return { ok: true, cid: '7389999999999999999' };
					}
				},
				cliDriver: douyinSocialCliDriver(cliImg),
				getMode: () => 'hybrid',
				browserReady: () => true
			}),
			getConfig: () => ({ enabled: true, comments: { enabled: true, perHour: 10 }, cli: { socialBackend: 'hybrid' } }),
			callLlm: async () => '给你看图 ![猫](s8.png)',
			replyGapMs: 0
		});
		social8c.replyImages = async () => ({ text: '给你看图', images: [{ bytes: Buffer.from([1, 2, 3]), format: 'png' }] });
		const pollImg = await social8c.pollComments();
		assert.equal(pollImg.ok, true);
		assert.equal(pollImg.replied, 1);
		assert.equal(browserReplyCalls, 1);
		assert.equal(replyLockCalls, 1);
		db8.close();
		db8c.close();
		console.log('✓ 8. 审查回归（带图评论加锁、token_expired 续期、WRITE_NOT_ATTEMPTED 不误锁、非 PNG 拦截）');
	}

	// 9. 前端设置页 client.douyin.js：CLI 配置回显、扫码路由接线与 hybrid 模式下按钮解禁
	{
		const clientSrc = readFileSync(new URL('../lib/client.douyin.js', import.meta.url), 'utf8');
		assert.ok(clientSrc.includes('抖音开放 CLI'), '设置页应包含「抖音开放 CLI」分组');
		assert.ok(clientSrc.includes('/douyin/cli/status'), '设置页应接入 /douyin/cli/status');
		assert.ok(clientSrc.includes('/douyin/cli/login/begin'), '设置页应接入 /douyin/cli/login/begin');
		assert.ok(clientSrc.includes('/douyin/cli/login/complete'), '设置页应接入 /douyin/cli/login/complete');
		assert.ok(clientSrc.includes('(!running && !cliHybrid)'), 'hybrid 模式下发视频与回评论按钮不应被 !running 禁用');
		for (const key of ['socialBackend', 'binaryPath', 'authDir', 'browseText']) {
			assert.ok(clientSrc.includes(key), `设置页应绑定 douyin.cli.${key}`);
		}
		console.log('✓ 9. 设置页 client.douyin.js CLI 面板、扫码路由与 hybrid 按钮联动');
	}

	console.log('\ndouyin-social-cli ok');
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
