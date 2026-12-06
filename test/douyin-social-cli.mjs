/**
 * 抖音开放 CLI（douyin-open-cli）混合架构离线单测与集成测试。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { DouyinCli, parseCliJson, buildCommentReplyJson, parseHelpCommands } from '../lib/douyin-cli.js';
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

		// win32 下 spawn 一个不可执行的 binary 会抛 EFTYPE；它属于「未执行」，与 EACCES 同分支
		const cliEftype = new DouyinCli({
			execFileImpl: async () => { const e = new Error('spawn EFTYPE'); e.code = 'EFTYPE'; throw e; }
		});
		const r3 = await cliEftype.videoPublish({ videoId: 'enc_vid_eftype', title: '测试' });
		assert.equal(r3.ok, false);
		assert.equal(r3.code, 'CLI_NOT_EXECUTABLE', 'EFTYPE 应归类为未执行，不得落入 WRITE_UNKNOWN');
		assert.equal(r3.writeState, 'NOT_ATTEMPTED', 'EFTYPE 是 spawn-failed 语义，必须保持 NOT_ATTEMPTED 防误锁');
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
		const relBinRes = await callRoute('/channels/douyin-config', {
			cli: { binaryPath: 'package.json' }
		});
		assert.equal(relBinRes.data.ok, false, '相对路径的现有文件必须被 isAbsolute 拦截');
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

		// 8c-2. videoPublish 遇到非结构化崩溃（非零退出且无 JSON）或 SIGKILL 时必须 fail-closed 判 WRITE_ATTEMPTED_UNKNOWN 并锁住防重发
		const cliCrash = new DouyinCli({
			execFileImpl: async () => {
				const e = new Error('Command failed: panic');
				e.code = 1;
				e.stdout = '';
				e.stderr = 'fatal panic';
				throw e;
			}
		});
		const crashRes = await cliCrash.videoPublish({ videoId: 'enc_vid_crash', title: '测试崩溃' });
		assert.equal(crashRes.ok, false);
		assert.equal(crashRes.code, 'WRITE_UNKNOWN');
		assert.equal(crashRes.writeState, WRITE_ATTEMPTED_UNKNOWN);

		const cliSigkill = new DouyinCli({
			execFileImpl: async () => {
				const e = new Error('killed');
				e.signal = 'SIGKILL';
				e.stdout = '';
				throw e;
			}
		});
		const killRes = await cliSigkill.videoPublish({ videoId: 'enc_vid_kill', title: '测试强杀' });
		assert.equal(killRes.ok, false);
		assert.equal(killRes.code, 'WRITE_UNKNOWN');
		assert.equal(killRes.writeState, WRITE_ATTEMPTED_UNKNOWN);

		const db8Crash = openDatabase(join(tmp, 'test8crash.db'));
		const mp48Crash = join(tmp, 'clip8crash.mp4');
		writeFileSync(mp48Crash, Buffer.alloc(16, 3));
		const cliSocialCrash = new DouyinCli({
			execFileImpl: async (_bin, args) => {
				if (args[0] === 'auth' && args[1] === 'status') return { stdout: '{"ok":true,"data":{"logged_in":true,"missing_scopes":[]}}', stderr: '' };
				if (args[0] === 'video' && args[1] === 'upload') return { stdout: '{"ok":true,"data":{"video":{"video_id":"v_enc_crash"}}}', stderr: '' };
				if (args[0] === 'video' && args[1] === 'publish') {
					const e = new Error('Command failed');
					e.code = 2;
					e.stdout = 'not-json-panic';
					throw e;
				}
				return { stdout: '{"ok":true,"data":{}}', stderr: '' };
			}
		});
		const social8Crash = new DouyinSocial({
			db: db8Crash,
			clock: { now: () => Date.now(), getRoleDateParts: () => ({ dateStr: '2026-12-06', hour: 14, minute: 0 }) },
			host: { running: false, loggedIn: false, exclusive: async () => { throw new Error('unexpected lock'); } },
			driver: hybridDouyinSocialDriver({
				browserDriver: { prepareNote: async () => ({ ok: true }), publishNote: async () => ({ ok: true }) },
				cliDriver: douyinSocialCliDriver(cliSocialCrash),
				getMode: () => 'hybrid',
				browserReady: () => false
			}),
			getConfig: () => ({ enabled: true, video: { enabled: true, perDay: 3, provider: 'volc', apiKey: 'k' }, cli: { socialBackend: 'hybrid' } }),
			callLlm: async () => '测试非结构化崩溃防重发',
			videoGen: { generate: async () => ({ ok: true, file: mp48Crash }) },
			videoPrune: () => {}
		});
		const rCrashPost = await social8Crash.post({ force: true, kind: 'video' });
		assert.equal(rCrashPost.ok, false);
		assert.ok(social8Crash.postBlockReason('video') !== '', 'CLI 投稿非结构化崩溃必须落账 unknown 挡住自动重发');
		db8Crash.close();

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

	// 9. 前端设置页 client.douyin.js：vm 真渲染 DouyinPane（不用 grep，与 test/data-dir-panel.mjs 同款）
	{
		// 最小 react/ui 运行时（照 data-dir-panel.mjs）：真渲染面板，点按钮看真请求。
		const cliSource = readFileSync(new URL('../lib/client.douyin.js', import.meta.url), 'utf8');
		function mkReact() {
			let idx = 0, dirty = false, slots = [], effects = [];
			const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
			return {
				createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
				Fragment: 'Fragment',
				useState(init) { const i = idx++; if (slots[i] === undefined || slots[i].kind !== 'state') slots[i] = { kind: 'state', value: typeof init === 'function' ? init() : init }; const s = slots[i]; return [s.value, (v) => { s.value = typeof v === 'function' ? v(s.value) : v; dirty = true; }]; },
				useCallback(fn, deps) { const i = idx++; const p = slots[i]; if (p !== undefined && p.kind === 'memo' && sameDeps(p.deps, deps)) return p.value; slots[i] = { kind: 'memo', deps, value: fn }; return fn; },
				useEffect(fn, deps) { const i = idx++; const p = slots[i]; if (p !== undefined && p.kind === 'effect' && sameDeps(p.deps, deps)) return; slots[i] = { kind: 'effect', deps }; effects.push(fn); },
				useRef(v) { const i = idx++; if (slots[i] === undefined || slots[i].kind !== 'ref') slots[i] = { kind: 'ref', value: { current: v } }; return slots[i].value; },
				useMemo(fn) { return fn(); },
				begin() { idx = 0; dirty = false; effects = []; },
				takeEffects() { const e = effects; effects = []; return e; },
				get dirty() { return dirty; },
			};
		}
		function mkUi() {
			const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
			const ui = { h };
			for (const name of ['Group', 'Row', 'Button', 'Tag', 'Muted', 'Input', 'Num', 'Area', 'Switch', 'Select', 'State', 'Secret', 'Seg', 'Empty', 'Dot', 'Icon', 'IconButton', 'Item']) {
				ui[name] = (props, ...children) => ({ type: name, props: props !== null && typeof props === 'object' ? props : { value: props }, children });
			}
			ui.useConfirm = () => [async () => true, null];
			ui.useForm = (init) => [init ?? {}, () => {}];
			return ui;
		}
		function loadDouyinPane(react) {
			let factory;
			const sandbox = { window: { __ModuleLoader__: { load: (m) => { factory = m.factory; } } }, console, URLSearchParams, Date, JSON, Math, Number, String, Object, Array, Promise, setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
			vm.createContext(sandbox);
			vm.runInContext(cliSource, sandbox);
			if (typeof factory !== 'function') throw new Error('client.douyin.js 没有经 __ModuleLoader__.load 注册');
			return factory((name) => { if (name === 'react') return react; throw new Error(`意外的 require：${name}`); });
		}
		async function settle(react, Component, props) {
			const expand = (node) => {
				if (node === null || typeof node !== 'object') return node;
				if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
				const kids = (node.children ?? []).map(expand);
				if (node.type === 'Fragment') return { type: 'Fragment', props: {}, children: kids };
				return { type: node.type, props: node.props, children: kids };
			};
			let tree;
			for (let i = 0; i < 20; i++) {
				react.begin();
				tree = expand(Component(props));
				for (const fn of react.takeEffects()) { const r = fn(); if (r && typeof r.then === 'function') await r.catch(() => {}); }
				await new Promise((r) => setImmediate(r));
				if (!react.dirty) return tree;
			}
			throw new Error('渲染一直没稳定（setState 循环）');
		}
		const findAll = (node, test, out = []) => { if (node === null || typeof node !== 'object') return out; if (test(node)) out.push(node); for (const c of node.children ?? []) findAll(c, test, out); return out; };
		const textOf = (node) => { if (node === null || typeof node !== 'object') return String(node ?? ''); return (node.children ?? []).map(textOf).join(''); };

		// hybrid 模式 + 浏览器没跑：这是「(!running && !cliHybrid) 不该禁用按钮」的关键场景。
		const calls = [];
		const api = async (method, path, body) => { calls.push({ method, path, body });
			if (path === '/douyin/uin-candidates') return { ok: true, candidates: [] };
			if (path === '/douyin/cli/status') return { ok: true, installed: true, loggedIn: false, missingScopes: [], version: '1.0.0', capabilities: { videoList: true, videoText: true, videoPublish: true, comments: true } };
			if (path === '/douyin/cli/login/begin') return { ok: true, session: 's1', qrDataUrl: 'data:image/png;base64,x', expiresAt: Date.now() + 60000 };
			return { ok: true };
		};
		const data = { douyin: { enabled: true, host: { state: 'stopped' }, channel: {}, browse: {}, social: {}, video: { enabled: true }, comments: { enabled: true }, cli: { socialBackend: 'hybrid', binaryPath: '', authDir: '', browseText: true }, recent: [] } };
		const react9 = mkReact();
		const { DouyinPane } = loadDouyinPane(react9);
		const tree = await settle(react9, DouyinPane, { data, refresh: () => {}, notify: () => {}, api, relTime: () => 'x', ui: mkUi() });

		// ① 「抖音开放 CLI」分组真渲染出来了（不是名字出现在源码里）。
		const cliGroup = findAll(tree, (n) => n.type === 'Group' && n.props && n.props.title === '抖音开放 CLI')[0];
		assert.ok(cliGroup, '设置页应真渲染出「抖音开放 CLI」分组');
		// ② 社交后端 Seg 绑的是 CLI_BACKENDS 两项（browser / hybrid）。
		const seg = findAll(cliGroup, (n) => n.type === 'Seg')[0];
		assert.ok(seg && Array.isArray(seg.props.options) && seg.props.options.length === 2, '社交后端应是 Seg 两项选择');
		assert.equal(seg.props.value, 'hybrid', 'hybrid 配置应回显到 Seg');
		// ③ 点「扫码登录」真的发 POST /douyin/cli/login/begin。
		const loginBtn = findAll(cliGroup, (n) => n.type === 'Button' && textOf(n).includes('扫码登录'))[0];
		assert.ok(loginBtn, '应渲染出「扫码登录」按钮');
		await loginBtn.props.onClick();
		assert.ok(calls.some((c) => c.path === '/douyin/cli/login/begin' && c.method === 'POST'), '点「扫码登录」应发 POST /douyin/cli/login/begin');
		// ④ hybrid 模式下浏览器没跑（host.state=stopped），「发视频」按钮不被 !running 禁用。
		const videoBtn = findAll(tree, (n) => n.type === 'Button' && textOf(n).includes('现在发一条视频'))[0];
		assert.ok(videoBtn, 'hybrid 下应渲染出「现在发一条视频」按钮');
		assert.equal(videoBtn.props.disabled, false, 'hybrid 模式发视频按钮不应被 !running 禁用');
		// ⑤ v1.0.12 只读版（videoPublish=false, comments=false）且浏览器未运行时，发视频按钮应保持禁用并展示只读提示。
		const apiRo = async (_m, path) => {
			if (path === '/douyin/uin-candidates') return { ok: true, candidates: [] };
			if (path === '/douyin/cli/status') return { ok: true, loggedIn: true, missingScopes: [], version: '1.0.12', capabilities: { videoList: true, videoText: true, videoPublish: false, comments: false } };
			return { ok: true };
		};
		const react9b = mkReact();
		const { DouyinPane: DouyinPaneRo } = loadDouyinPane(react9b);
		const treeRo = await settle(react9b, DouyinPaneRo, { data, refresh: () => {}, notify: () => {}, api: apiRo, relTime: () => 'x', ui: mkUi() });
		const videoBtnRo = findAll(treeRo, (n) => n.type === 'Button' && textOf(n).includes('现在发一条视频'))[0];
		assert.equal(videoBtnRo.props.disabled, true, 'v1.0.12 只读 CLI 下浏览器未运行时发视频按钮应保持禁用');
		console.log('✓ 9. 设置页 client.douyin.js CLI 面板真渲染、扫码真发请求、hybrid 按钮与只读版联动');
	}

	// 10. douyin-open-cli v1.0.12 只读版能力探测、自动回退浏览器与登录协议兼容（status=success / AUTH_DEVICE_UNAVAILABLE）
	{
		const v1012RootHelp = 'Available Commands:\n  auth        登录\n  help        Help\n  self        更新\n  user        收藏\n  video       作品\n\nFlags:\n  -h, --help\n';
		const v1012VideoHelp = 'Available Commands:\n  list        List published videos\n  parse       Get video text\n  text        Get video text\n\nFlags:\n  -h, --help\n';
		assert.equal(parseHelpCommands(v1012RootHelp).has('comment'), false);
		assert.equal(parseHelpCommands(v1012VideoHelp).has('text'), true);
		assert.equal(parseHelpCommands(v1012VideoHelp).has('publish'), false);

		const cli1012 = new DouyinCli({
			execFileImpl: async (_bin, args) => {
				if (args[0] === '--version') return { stdout: 'douyin-open-cli version 1.0.12\n', stderr: '' };
				if (args[0] === '-h') return { stdout: v1012RootHelp, stderr: '' };
				if (args[0] === 'video' && args[1] === '-h') return { stdout: v1012VideoHelp, stderr: '' };
				if (args[0] === 'auth' && args[1] === 'login' && args.includes('--begin')) {
					return { stdout: '{"ok":true,"data":{"status":"success","open_id":"open_1012"}}', stderr: '' };
				}
				if (args[0] === 'auth' && args[1] === 'login' && args.includes('--complete')) {
					return { stdout: '{"ok":true,"data":{"status":"success","open_id":"open_1012"}}', stderr: '' };
				}
				if (args[0] === 'auth' && args[1] === 'status') {
					return { stdout: '{"ok":false,"error":{"code":"AUTH_DEVICE_UNAVAILABLE","message":"device sdk failed"}}', stderr: '' };
				}
				return { stdout: '{"ok":true,"data":{}}', stderr: '' };
			}
		});
		const cap = await cli1012.probeCapabilities();
		assert.equal(cap.ok, true);
		assert.equal(cap.version, '1.0.12');
		assert.equal(cap.capabilities.videoText, true);
		assert.equal(cap.capabilities.videoList, true);
		assert.equal(cap.capabilities.videoPublish, false);
		assert.equal(cap.capabilities.comments, false);

		let browserVideoCalled = 0;
		let browserWorksCalled = 0;
		const hybrid1012 = hybridDouyinSocialDriver({
			browserDriver: {
				prepareVideo: async () => { browserVideoCalled++; return { ok: true }; },
				publishVideo: async () => ({ ok: true }),
				listWorks: async () => { browserWorksCalled++; return []; }
			},
			cliDriver: douyinSocialCliDriver(cli1012),
			getMode: () => 'hybrid',
			browserReady: () => true
		});
		assert.equal(hybrid1012.videoNeedsBrowserLock, true);
		assert.equal(hybrid1012.commentsNeedBrowserLock, true);
		assert.equal(hybrid1012.cliActive, false);
		await hybrid1012.prepareVideo({ title: 't', text: 't', file: 'x.mp4' });
		await hybrid1012.listWorks(3);
		assert.equal(browserVideoCalled, 1);
		assert.equal(browserWorksCalled, 1);

		const bRes = await cli1012.authLoginBegin();
		assert.equal(bRes.alreadyLoggedIn, true);
		const cRes = await cli1012.authLoginComplete();
		assert.equal(cRes.loggedIn, true);
		const sRes = await cli1012.authStatus();
		assert.equal(sRes.ok, false);
		assert.equal(sRes.code, 'AUTH_DEVICE_UNAVAILABLE');
		assert.ok(sRes.error.includes('设备身份采集失败'));
		console.log('✓ 10. douyin-open-cli v1.0.12 只读版能力探测、自动回退浏览器与登录协议兼容');
	}

	console.log('\ndouyin-social-cli ok');
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
