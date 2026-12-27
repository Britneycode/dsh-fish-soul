/**
 * #507：QQ 主人私聊出站文件工具 send_file_to_qq。
 *
 * 从真实入口验（不另造一份逻辑）：
 *   · 工具执行走真的 registerExtraTools，OneBot 走 mock channel.call 并计数：
 *     群聊/越界/三重校验不匹配一律 0 次调用，成功与超时恰 1 次（超时不重试）；
 *   · 护栏走真的 registerToolGuard：档位全开也拦得住，masterQqUin 缺省时回退 gw.masterQq()，显式为空仍拒；
 *   · 真实接线测试：经 ChatGateway.prototype.dispatch → agent.followup → onSessionEvent → turnState
 *     → registerToolGuard → send_file_to_qq 全链路验证，并确认排队第二轮不会覆盖正在进行的轮次；
 *   · 路由校验：经真的 registerRoutes 验 POST /channels/qq-config 拒收根目录、链接/junction、非目录和非法上限，
 *     允许空字符串（恢复默认）与合法目录并能从 GET /channels/state 回显；
 *   · 链接与 FIFO 安全断言：Windows junction 目录/根逃逸与非 Windows 链接/FIFO（O_NONBLOCK 限时子进程）直接失败不静默跳过。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { tmpHome } from './_tmp.mjs';
import { QQ_SEND_FILE_EXTS, checkQqFileTurn } from '../lib/qq-send-file.js';

process.env.DSH_HOME = tmpHome('dsh-qq-send-file-');

const { openDatabase } = await import('../lib/db.js');
const { ChatGateway, QQ_FILE_TOOL } = await import('../lib/gateway.js');
const { SOURCE_QQ, SOURCE_PROACTIVE } = await import('../lib/gateway-dispatch.js');
const { CHAT_TOOLS, MEMORY_TOOLS } = await import('../lib/gateway-session.js');
const { platformOf, splitChannelId } = await import('../lib/gateway-util.js');
const { buildChatToolWhen, registerExtraTools, registerToolGuard } = await import('../lib/index-tools.js');
const { registerRoutes } = await import('../lib/routes.js');
const qqFile = await import('../lib/qq-send-file.js');

const ok = (m) => console.log('✓', m);
const isWin = process.platform === 'win32';

// ── 临时工作区与导出目录 ──
const wsDir = mkdtempSync(join(tmpdir(), 'qq-send-file-ws-'));
const exportsDir = join(wsDir, 'exports');
const customExportsDir = join(wsDir, 'custom-abs');
const outsideDir = mkdtempSync(join(tmpdir(), 'qq-send-file-outside-'));
mkdirSync(join(exportsDir, 'sub'), { recursive: true });
mkdirSync(customExportsDir, { recursive: true });
const REPORT = '# 报告\n你好，世界\n';
const LARGE_CHUNKED = Buffer.alloc(190 * 1024);
for (let i = 0; i < LARGE_CHUNKED.length; i++) LARGE_CHUNKED[i] = (i * 31) & 0xff;
writeFileSync(join(exportsDir, 'report.md'), REPORT);
writeFileSync(join(exportsDir, 'chunked.txt'), LARGE_CHUNKED);
writeFileSync(join(exportsDir, 'sub', 'nested.txt'), 'nested');
writeFileSync(join(exportsDir, 'evil.exe'), 'MZ');
writeFileSync(join(exportsDir, '.hidden.md'), 'hidden');
writeFileSync(join(exportsDir, 'big.md'), Buffer.alloc(1_100_000, 0x61));
writeFileSync(join(outsideDir, 'secret.md'), 'outside-secret');
const realExports = realpathSync(exportsDir);

// 目录链接/junction 逃逸与根链接：在 Windows（junction 无需管理员）与 POSIX（dir symlink）均直接建、失败即红。
const dirLinkType = isWin ? 'junction' : 'dir';
const escapeDirLink = join(exportsDir, 'escape');
const rootDirLink = join(wsDir, 'exports-link');
symlinkSync(outsideDir, escapeDirLink, dirLinkType);
symlinkSync(exportsDir, rootDirLink, dirLinkType);

// 文件 symlink 逃逸：POSIX 必须直接建并实跑（失败即红）；Windows 非开发者模式会抛 EPERM，仅该码显式报告未覆盖。
let fileSymlinkTested = false;
const fileSymlinkPath = join(exportsDir, 'link.md');
if (!isWin) {
	symlinkSync(join(outsideDir, 'secret.md'), fileSymlinkPath);
	fileSymlinkTested = true;
} else {
	try {
		symlinkSync(join(outsideDir, 'secret.md'), fileSymlinkPath);
		fileSymlinkTested = true;
	} catch (error) {
		if (error?.code !== 'EPERM') throw error;
		console.log('! [ENV-WIN-NO-SYMLINK] 当前 Windows 环境无创建文件符号链接权限（EPERM），文件 symlink 逃逸仅在 POSIX 实跑；目录 junction 与根 junction 已实跑');
	}
}

const db = openDatabase(join(process.env.DSH_HOME, 'test.sqlite'));

try {
	// ── 配置（可变：逐组改，工具/护栏/路由都实时读） ──
	let cfg = {
		masterQqUin: '10001',
		qq: { fileExportDir: exportsDir, sendFileMaxMb: 1 },
		tools: { sessionAllow: 'memory' },
		relay: { enabled: false },
		douyin: { enabled: false }
	};
	const getConfig = () => cfg;

	// ── 真实 ChatGateway 实例（复用全部原型方法：dispatch/onSessionEvent/uploadQqPrivateFile/sendQqCaption/allowedTools/...）──
	const calls = [];
	const sentTexts = [];
	const ownRecords = [];
	const journalRecords = [];
	const noteRecords = [];
	let callBehavior = async () => ({});
	let stagedSeen = null;
	const agents = new Map();
	const sessionByChannel = new Map();
	const makeAgent = (sid) => {
		const agent = {
			id: sid,
			followup: async (msg) => {
				if (agent.deferFollowup) return;
				gw.onSessionEvent(agent, { type: 'user/message', data: { message: msg } });
			},
			steer: async (msg) => {
				if (agent.deferFollowup) return;
				gw.onSessionEvent(agent, { type: 'user/message', data: { message: msg } });
			}
		};
		return agent;
	};
	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		ctx: { tools: { get: () => ({}) } },
		db,
		getConfig,
		log: () => {},
		voiceGuardReady: false,
		turns: new Map(),
		bound: new Map(),
		turnMood: new Map(),
		pendingVoicePaths: new Map(),
		retryableTurns: new Map(),
		steerWaiters: new Map(),
		interjectTurns: new Map(),
		waiters: new Map(),
		backlog: new Map(),
		ownMessages: new Map(),
		ownMessagesByChannel: new Map(),
		listWorkspaces: () => [],
		soul: {
			beginTurn: () => undefined,
			journalOut: (channelId, text, opts) => journalRecords.push({ channelId, text, opts }),
			nowLabel: () => ''
		},
		channel: {
			connected: true,
			call: async (action, params, timeoutMs) => {
				calls.push({ action, params, timeoutMs });
				if (action === 'upload_private_file') {
					const content = readFileSync(params.file);
					stagedSeen = {
						file: params.file,
						name: params.name,
						content: content.toString('utf8'),
						bytes: content,
						inside: params.file.startsWith(realExports)
					};
				}
				return await callBehavior(action, params, timeoutMs);
			},
			send: async (channelId, segments) => {
				for (const s of segments) sentTexts.push({ channelId, text: s?.data?.text ?? '' });
				return `caption-msg-${sentTexts.length}`;
			}
		},
		workspacePath: () => wsDir,
		ensureSession: async (chat) => {
			const sid = chat.session_id ?? sessionByChannel.get(chat.channelId);
			let a = agents.get(sid);
			if (!a) { a = makeAgent(sid); agents.set(sid, a); }
			return a;
		},
		applyChatModelFor: () => {},
		replyChannelFor: (_agent, cid) => cid,
		moodOf: () => ({}),
		quoteOf: async () => ({ line: '', images: [] }),
		videoNotes: async () => [],
		admitImages: async (text) => [{ type: 'text', text }],
		note: (kind, payload) => noteRecords.push({ kind, payload }),
		rememberOwn: (id, text, channelId) => {
			ownRecords.push({ id, text, channelId });
			ChatGateway.prototype.rememberOwn.call(gw, id, text, channelId);
		},
		sessionAllowMode: () => cfg.tools.sessionAllow,
		sessionOpenFor: () => cfg.tools.sessionAllow !== 'memory'
	});

	const insertSessionRow = (sid, channelId) => {
		const [kind] = splitChannelId(channelId);
		const chatType = kind === 'group' ? 'group' : 'private';
		const targetId = channelId.split(':')[1] ?? '';
		const row = { channel: 'qq', channel_id: channelId, session_id: sid, workspace_path: wsDir, title: channelId, chatType, targetId };
		db.prepare('INSERT OR REPLACE INTO chat_session(channel, channel_id, session_id, workspace_path, title, created_at, status) VALUES(?,?,?,?,?,?,?)')
			.run('qq', channelId, sid, wsDir, channelId, Date.now(), 'active');
		gw.bound.set(sid, row);
		sessionByChannel.set(channelId, sid);
		return row;
	};
	const dispatchQq = async (sid, channelId, userId, text, nickname = '主人') => {
		const row = insertSessionRow(sid, channelId);
		const items = [{
			m: { channelId, chatType: row.chatType, targetId: row.targetId, userId, nickname, text, messageId: `m-${Date.now()}-${Math.random()}`, mentioned: true, voice: false, voicePaths: [], forwards: [], images: [], files: [] },
			person: { canonical_id: `p-${userId}`, display_name: nickname }
		}];
		await gw.dispatch(channelId, items);
	};
	const resetRecords = () => {
		calls.length = 0; sentTexts.length = 0; ownRecords.length = 0;
		journalRecords.length = 0; noteRecords.length = 0;
		stagedSeen = null; callBehavior = async () => ({});
	};

	// ── 注册真工具与真护栏 ──
	const tools = new Map();
	registerExtraTools(
		{ tools: { register: (def) => { tools.set(def.name, def); } }, effect: (fn) => fn() },
		{
			defineTool: (def) => def,
			objectSchema: (s) => s,
			clock: { now: () => Date.now() },
			db, life: {}, worker: {}, embedder: {}, embeddingCfg: () => ({}), retrievalCfg: () => ({}),
			memoryLabel: () => '', nearDuplicateSync: () => false, tokenizeForBm25: () => '',
			parseRoleIso: () => 0,
			sessionForTool: (tc) => ({ channelId: tc.channelId ?? '' }),
			UNKNOWN_OWNER: 'unknown', recall: async () => [], reinforce: () => {},
			gateway: gw, douyinSocial: null,
			getConfig, webConfig: () => ({ enabled: false }), ownSearchReady: () => false, runWebSearch: async () => '', formatSearch: () => '',
			relaySenderId: () => '', parseRelayTarget: () => null, log: () => {},
			RELAY_TOOL: 'send_elsewhere', RELAY_FRIEND_TOOL: 'relay_to_friend', SAY_IN_GROUP_TOOL: 'say_in_group',
			QQ_FILE_TOOL, DOUYIN_VIDEO_TOOL: 'make_douyin_video', DOUYIN_NOTE_TOOL: 'make_douyin_note',
			OWN_WEB_TOOL: 'fish_search'
		}
	);
	const tool = tools.get('send_file_to_qq');
	assert.ok(tool, 'send_file_to_qq 已注册');
	const execTool = (sid, channelId, args) => tool.execute(args, { agent: { id: sid }, channelId });

	let guard = null;
	registerToolGuard(
		{ tools: { guard: (fn) => { guard = fn; return () => {}; }, get: () => ({}) }, effect: (fn) => { fn(); return () => {}; } },
		{
			getGateway: () => gw, getConfig, platformOf, splitChannelId, MEMORY_TOOLS,
			isAllowedVoiceInput: () => false, webConfig: () => ({ enabled: false, provider: 'host', perDay: 0 }),
			webUsedToday: () => 0, countWebUse: () => {}, markHostWebSeen: () => {},
			CHAT_TOOLS, WEB_TOOLS: ['web_search', 'web_fetch'], OWN_WEB_TOOL: 'fish_search', QQ_FILE_TOOL,
			isOpenMotionTool: () => false, log: () => {}
		}
	);
	assert.equal(typeof guard, 'function', '护栏挂上了');
	const guardCall = (sid) => guard({ agent: { id: sid }, name: 'send_file_to_qq', arguments: { path: 'report.md' } });

	// ── 0. 文案、标签与常量（字面量钉死） ──
	assert.equal(QQ_FILE_TOOL, 'send_file_to_qq');
	assert.ok(CHAT_TOOLS.includes('send_file_to_qq'), '工具名在 CHAT_TOOLS 里');
	assert.equal(qqFile.QQ_FILE_TEXTS.group, '发不了：这个工具只在和我的私聊里可用。');
	assert.equal(qqFile.QQ_FILE_TEXTS.turn, '发不了：当前会话不能发文件。');
	assert.equal(qqFile.qqFileInvalidText('exports/'), '发不了：只能发 exports/ 里的文件。');
	assert.equal(qqFile.qqFileMissingText('exports/'), '发不了：exports/ 里没有这个文件。');
	assert.equal(qqFile.qqFileReadonlyText('exports/'), '发不了：exports/ 只读或没有写入权限，没法生成上传副本。');
	assert.equal(qqFile.qqFileTooLargeText(1), '发不了：文件超过 1 MB。');
	assert.equal(qqFile.qqFileSuccessText('a.md', '12 B'), '已发出：a.md（12 B）');
	assert.equal(qqFile.qqFileFailureText('发送超时，结果未知'), '没发出去：发送超时，结果未知。我没有自动重试，要发的话你再喊我一次。');
	assert.equal(qqFile.QQ_SEND_FILE_DEFAULT_MAX_MB, 50);
	assert.ok(QQ_SEND_FILE_EXTS.has('.md') && QQ_SEND_FILE_EXTS.has('.zip') && !QQ_SEND_FILE_EXTS.has('.exe'));
	assert.equal(qqFile.formatQqFileSize(12), '12 B');
	assert.equal(qqFile.formatQqFileSize(2048), '2.0 KB');
	assert.deepEqual(qqFile.qqSendFileLimitOf({}), { mb: 50, bytes: 50 * 1024 * 1024 });
	assert.equal(qqFile.qqExportDirOf({}, wsDir), join(wsDir, 'exports'));
	assert.equal(qqFile.qqExportDirOf({}, ''), '', '空工作区不能退回进程 CWD');
	assert.equal(qqFile.qqExportDirOf({ fileExportDir: 'my-exports' }, wsDir), join(wsDir, 'my-exports'));
	assert.equal(qqFile.qqExportDirOf({ fileExportDir: 'my-exports' }, ''), '', '相对导出目录配空工作区不能退回进程 CWD');
	assert.equal(qqFile.qqExportLabelOf({}), 'exports/');
	assert.equal(qqFile.qqExportLabelOf({ fileExportDir: 'my-exports' }), 'my-exports/');
	assert.equal(qqFile.qqExportLabelOf({ fileExportDir: customExportsDir }), 'custom-abs/');
	ok('文案/常量/显示标签/空工作区边界正确');

	// ── 1. 可见性：只有主人 QQ 私聊能看见 ──
	assert.equal(SOURCE_QQ, 'fish-soul/qq');
	const { visibleToolNames } = buildChatToolWhen({
		getGateway: () => gw,
		sessions: new Map(),
		getConfig,
		webConfig: () => ({ enabled: false, provider: 'host' }),
		RELAY_TOOL: 'send_elsewhere', RELAY_FRIEND_TOOL: 'relay_to_friend', SAY_IN_GROUP_TOOL: 'say_in_group',
		QQ_FILE_TOOL, DOUYIN_VIDEO_TOOL: 'make_douyin_video', DOUYIN_NOTE_TOOL: 'make_douyin_note',
		OWN_WEB_TOOL: 'fish_search', SCHEDULED_TASK_TOOLS: [], MEMORY_TOOLS
	});
	assert.ok(visibleToolNames('private:10001').includes('send_file_to_qq'));
	assert.ok(!visibleToolNames('group:88888').includes('send_file_to_qq'), '群聊看不见');
	assert.ok(!visibleToolNames('private:99999').includes('send_file_to_qq'), '非主人私聊看不见');
	assert.ok(!visibleToolNames('bili:10001').includes('send_file_to_qq'), 'B站看不见');
	assert.ok(gw.allowedTools(null, 'private:10001', undefined).includes('send_file_to_qq'), 'allowedTools：主人 QQ 私聊放行');
	assert.ok(!gw.allowedTools(null, 'group:88888', undefined).includes('send_file_to_qq'), 'allowedTools：群聊不放行');
	assert.ok(!gw.allowedTools(null, 'private:99999', undefined).includes('send_file_to_qq'), 'allowedTools：非主人不放行');
	ok('可见性：仅主人 QQ 私聊（visibleToolNames + allowedTools 双路）');

	// ── 2. 真实全链路接线：dispatch → onSessionEvent → turnState → guard → send_file_to_qq ──
	resetRecords();
	await dispatchQq('s-wire-ok', 'private:10001', '10001', '把 report.md 发我');
	assert.equal(guardCall('s-wire-ok'), undefined, '真实 dispatch 轮次：护栏放行');
	const reportBytes = Buffer.byteLength(REPORT, 'utf8');
	assert.equal(
		await execTool('s-wire-ok', 'private:10001', { path: 'report.md', caption: '你要的报告' }),
		`已发出：report.md（${reportBytes} B）`
	);
	assert.equal(calls.length, 1, '成功恰调一次 OneBot');
	assert.equal(calls[0].action, 'upload_private_file');
	assert.equal(calls[0].timeoutMs, 60000);
	assert.equal(calls[0].params.user_id, 10001);
	assert.equal(calls[0].params.name, 'report.md');
	assert.ok(stagedSeen && stagedSeen.inside && stagedSeen.content === REPORT);
	assert.notEqual(stagedSeen.file, join(realExports, 'report.md'), '传的不是源路径本身');
	assert.equal(existsSync(stagedSeen.file), false, '上传结束暂存副本已清理');
	assert.deepEqual(sentTexts, [{ channelId: 'private:10001', text: '你要的报告' }]);
	assert.equal(ownRecords.length, 1, 'caption 走 rememberOwn');
	assert.equal(ownRecords[0].text, '你要的报告');
	assert.equal(ownRecords[0].channelId, 'private:10001');
	assert.deepEqual(journalRecords.map((x) => x.text), ['[文件] report.md', '你要的报告'], '文件与 caption 都进 journalOut');
	assert.equal(noteRecords.filter((x) => x.kind === 'sent').length, 2, '文件与 caption 都记 note(sent)');
	ok('真实全链路：dispatch → onSessionEvent → guard → 工具 → uploadQqPrivateFile + sendQqCaption');

	// 排队第二轮不会提前覆盖当前活跃轮的 sourceKind/speakers/userId
	resetRecords();
	await dispatchQq('s-wire-queue', 'private:10001', '10001', '第一条');
	const qAgent = agents.get('s-wire-queue');
	qAgent.deferFollowup = true;
	await dispatchQq('s-wire-queue', 'private:10001', '99999', '排队中的第二条', '冒名');
	const activeTurnSnap = gw.turns.get('s-wire-queue');
	assert.equal(activeTurnSnap.userId, '10001', '排队中的 followup 不得提前覆盖活跃轮 userId');
	assert.deepEqual(activeTurnSnap.speakers.map((s) => s.userId), ['10001'], '排队中的 followup 不得提前覆盖活跃轮 speakers');
	assert.equal(guardCall('s-wire-queue'), undefined, '活跃轮仍正常放行');
	qAgent.deferFollowup = false;
	ok('并发隔离：排队 followup 不提前覆盖活跃轮来源与说话人');

	// 真实 dispatch 负向：群聊 / 非主人 / 主动开口 / 桌面端打字（档位=all 也全拦）
	cfg = { ...cfg, tools: { sessionAllow: 'all' } };
	resetRecords();
	await dispatchQq('s-wire-group', 'group:88888', '10001', '群里发文件');
	assert.equal(guardCall('s-wire-group'), '发不了：这个工具只在和我的私聊里可用。');
	assert.equal(await execTool('s-wire-group', 'group:88888', { path: 'report.md' }), '发不了：这个工具只在和我的私聊里可用。');
	assert.equal(calls.length, 0);

	resetRecords();
	await dispatchQq('s-wire-other', 'private:99999', '99999', '非主人要文件', '路人');
	assert.equal(guardCall('s-wire-other'), '发不了：当前会话不能发文件。');
	assert.equal(await execTool('s-wire-other', 'private:99999', { path: 'report.md' }), '发不了：当前会话不能发文件。');
	assert.equal(calls.length, 0);

	resetRecords();
	insertSessionRow('s-wire-pro', 'private:10001');
	gw.onSessionEvent({ id: 's-wire-pro' }, { type: 'user/message', data: { message: { id: 'p1', source: { kind: SOURCE_PROACTIVE, channelId: 'private:10001' } } } });
	assert.equal(guardCall('s-wire-pro'), '发不了：当前会话不能发文件。');
	assert.equal(await execTool('s-wire-pro', 'private:10001', { path: 'report.md' }), '发不了：当前会话不能发文件。');
	assert.equal(calls.length, 0);

	resetRecords();
	insertSessionRow('s-wire-dsh', 'private:10001');
	gw.onSessionEvent({ id: 's-wire-dsh' }, { type: 'user/message', data: { message: { id: 'u1', source: { kind: 'user' } } } });
	assert.equal(guardCall('s-wire-dsh'), '发不了：当前会话不能发文件。');
	assert.equal(await execTool('s-wire-dsh', 'private:10001', { path: 'report.md' }), '发不了：当前会话不能发文件。');
	assert.equal(calls.length, 0);
	cfg = { ...cfg, tools: { sessionAllow: 'memory' } };
	// 直调 checkQqFileTurn 覆盖合批多人 / 通道不一致 / 非 QQ 来源 / 缺 turn / 群标记
	{
		const baseTurn = { channelId: 'private:10001', sourceKind: SOURCE_QQ, fromUs: true, proactive: false, speakers: [{ userId: '10001' }], userId: '10001' };
		const isMaster = (c) => c === 'private:10001';
		assert.deepEqual(checkQqFileTurn({ turn: baseTurn, sessionChannelId: 'private:10001', boundChannelId: 'private:10001', masterUin: '10001', isMasterPrivateChat: isMaster }), { ok: true, group: false, channelId: 'private:10001' });
		assert.equal(checkQqFileTurn({ turn: { ...baseTurn, speakers: [{ userId: '10001' }, { userId: '20002' }] }, sessionChannelId: 'private:10001', boundChannelId: 'private:10001', masterUin: '10001', isMasterPrivateChat: isMaster }).ok, false, '合批多人必须拒');
		assert.equal(checkQqFileTurn({ turn: { ...baseTurn, sourceKind: 'fish-soul/bili' }, sessionChannelId: 'private:10001', boundChannelId: 'private:10001', masterUin: '10001', isMasterPrivateChat: isMaster }).ok, false, '非 QQ 来源必须拒');
		assert.equal(checkQqFileTurn({ turn: baseTurn, sessionChannelId: 'private:99999', boundChannelId: 'private:99999', masterUin: '10001', isMasterPrivateChat: isMaster }).ok, false, '通道不一致必须拒');
		assert.equal(checkQqFileTurn({ turn: undefined, sessionChannelId: 'private:10001', boundChannelId: 'private:10001', masterUin: '10001', isMasterPrivateChat: isMaster }).ok, false, '无 turn 必须拒');
		assert.deepEqual(checkQqFileTurn({ turn: { ...baseTurn, channelId: 'group:88888' }, sessionChannelId: 'group:88888', boundChannelId: 'group:88888', masterUin: '10001', isMasterPrivateChat: isMaster }), { ok: false, group: true, channelId: 'group:88888' });
	}
	ok('真实接线负向：群聊/非主人/主动开口/桌面端打字（档位=all 仍全拦 + 0 次调用）');

	// 护栏回退 gw.masterQq()：masterQqUin 缺省时可回退，显式为空字符串时必须失败关闭
	{
		let guardFallback = null;
		let fCfg = { qq: {} };
		const fGw = {
			turns: new Map([['sf', { channelId: 'private:10001', sourceKind: SOURCE_QQ, fromUs: true, proactive: false, speakers: [{ userId: '10001' }] }]]),
			chatForSession: () => ({ channel_id: 'private:10001' }),
			isMasterPrivateChat: (c) => c === 'private:10001',
			masterQq: () => '10001'
		};
		registerToolGuard(
			{ tools: { guard: (fn) => { guardFallback = fn; return () => {}; }, get: () => ({}) }, effect: (fn) => { fn(); return () => {}; } },
			{
				getGateway: () => fGw, getConfig: () => fCfg, platformOf, splitChannelId, MEMORY_TOOLS,
				isAllowedVoiceInput: () => false, webConfig: () => ({ enabled: false, provider: 'host', perDay: 0 }),
				webUsedToday: () => 0, countWebUse: () => {}, markHostWebSeen: () => {},
				CHAT_TOOLS, WEB_TOOLS: ['web_search', 'web_fetch'], OWN_WEB_TOOL: 'fish_search', QQ_FILE_TOOL,
				isOpenMotionTool: () => false, log: () => {}
			}
		);
		assert.equal(guardFallback({ agent: { id: 'sf' }, name: 'send_file_to_qq' }), undefined, 'masterQqUin 缺省时回退 gw.masterQq()');
		fCfg = { masterQqUin: '', qq: {} };
		assert.equal(guardFallback({ agent: { id: 'sf' }, name: 'send_file_to_qq' }), '发不了：当前会话不能发文件。', 'masterQqUin 显式为空时仍失败关闭');
	}
	cfg = { ...cfg, masterQqUin: '10001' };
	ok('护栏 masterQqUin：缺省回退 gw.masterQq()、显式空串失败关闭');

	// ── 3. 路径拒绝族 + 链接逃逸 + FIFO O_NONBLOCK ──
	const expectReject = async (args, expected, label) => {
		resetRecords();
		assert.equal(await execTool('s-wire-ok', 'private:10001', args), expected, label);
		assert.equal(calls.length, 0, `${label}：OneBot 调用必须为 0`);
	};
	await expectReject({ path: '../secret.md' }, '发不了：只能发 exports/ 里的文件。', '.. 越界');
	await expectReject({ path: join(exportsDir, 'report.md') }, '发不了：只能发 exports/ 里的文件。', '绝对路径');
	await expectReject({ path: 'C:\\exports\\report.md' }, '发不了：只能发 exports/ 里的文件。', 'Windows 绝对路径');
	await expectReject({ path: 'sub/../../secret.md' }, '发不了：只能发 exports/ 里的文件。', '嵌套 ..');
	await expectReject({ path: '.hidden.md' }, '发不了：只能发 exports/ 里的文件。', '隐藏文件');
	await expectReject({ path: 'evil.exe' }, '发不了：只能发 exports/ 里的文件。', '扩展名白名单外');
	await expectReject({ path: 'sub' }, '发不了：只能发 exports/ 里的文件。', '目录不是文件');
	await expectReject({ path: 'nope.md' }, '发不了：exports/ 里没有这个文件。', '不存在');
	await expectReject({ path: 'big.md' }, '发不了：文件超过 1 MB。', '超限（上限 1MB）');
	await expectReject({ path: 'escape/secret.md' }, '发不了：只能发 exports/ 里的文件。', '目录链接/junction 逃逸（必跑）');
	if (fileSymlinkTested) {
		await expectReject({ path: 'link.md' }, '发不了：只能发 exports/ 里的文件。', '文件 symlink 逃逸');
	}
	{
		const r = qqFile.resolveQqExportFile('report.md', rootDirLink, 50 * 1024 * 1024);
		assert.equal(r.ok, false);
		assert.equal(r.code, 'invalid', '根自身是链接/junction 时整单拒绝');
		const fsRoot = isWin ? 'C:\\' : '/';
		const rRoot = qqFile.resolveQqExportFile('report.md', fsRoot, 50 * 1024 * 1024);
		assert.equal(rRoot.ok, false);
		assert.equal(rRoot.code, 'invalid', '根目录自身不可作为导出根');
	}
	// 自定义目录文案：显示自定义目录名，绝不硬编码 exports/，绝不泄露绝对路径
	cfg = { ...cfg, qq: { fileExportDir: customExportsDir, sendFileMaxMb: 1 } };
	await expectReject({ path: '../secret.md' }, '发不了：只能发 custom-abs/ 里的文件。', '自定义绝对目录 invalid 文案');
	await expectReject({ path: 'nope.md' }, '发不了：custom-abs/ 里没有这个文件。', '自定义绝对目录 missing 文案');
	cfg = { ...cfg, qq: { fileExportDir: exportsDir, sendFileMaxMb: 1 } };
	// 注意：上文把 exportsDir 的文案测试写成 exports/ 是因为 basename(exportsDir) === 'exports'；再测相对目录名：
	cfg = { ...cfg, qq: { fileExportDir: 'my-exports', sendFileMaxMb: 1 } };
	await expectReject({ path: 'nope.md' }, '发不了：my-exports/ 里没有这个文件。', '自定义相对目录 missing 文案');
	cfg = { ...cfg, qq: { fileExportDir: exportsDir, sendFileMaxMb: 1 } };

	// POSIX FIFO O_NONBLOCK 限时子进程回归（Linux/macOS 必跑，超时或失败即红）
	if (!isWin) {
		const fifoPath = join(exportsDir, 'pipe.md');
		const mk = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
		assert.equal(mk.status, 0, `mkfifo 失败：${mk.stderr}`);
		const modUrl = new URL('../lib/qq-send-file.js', import.meta.url).href;
		const code = `
			import { stageQqExportFile } from ${JSON.stringify(modUrl)};
			const res = stageQqExportFile({ ok: true, realPath: ${JSON.stringify(fifoPath)}, realRoot: ${JSON.stringify(realExports)}, name: 'pipe.md', size: 0, ext: '.md' });
			console.log(JSON.stringify(res));
		`;
		const sub = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 2000 });
		assert.equal(sub.error, undefined, `FIFO open 不应阻塞超时：${sub.error?.message}`);
		assert.equal(sub.status, 0, `FIFO 子进程异常退出：${sub.stderr}`);
		assert.deepEqual(JSON.parse(sub.stdout.trim()), { ok: false, code: 'invalid' }, 'FIFO 必须非阻塞拒绝');
		ok('POSIX FIFO O_NONBLOCK 限时子进程回归通过');
	}
	ok('路径拒绝族：../绝对路径/隐藏/扩展名/目录/不存在/超大/链接逃逸/自定义目录文案全过');

	// ── 4. validateQqExportDir + 真实 POST /channels/qq-config 路由校验与回显 ──
	const badDirs = [
		['/', 'POSIX 根'],
		['///', '多斜杠根'],
		['C:\\', 'Windows 盘符根'],
		['C:/', 'Windows 正斜杠根'],
		['C:', '裸盘符'],
		['C:foo', '盘符相对路径'],
		['\\\\server\\share', 'UNC 根'],
		['\\\\server\\share\\', 'UNC 根带斜杠'],
		['\\\\?\\C:\\', '设备路径'],
		['../escape', '相对越界'],
		['.hidden', '隐藏目录'],
		['file:///tmp/x', '协议路径'],
		['   ', '纯空白'],
		[123, '非字符串'],
		['a'.repeat(501), '超长路径'],
		['bad\0dir', 'NUL 字节'],
		[rootDirLink, 'junction/symlink 目录'],
		[join(exportsDir, 'report.md'), '普通文件非目录']
	];
	for (const [val, label] of badDirs) {
		const r = qqFile.validateQqExportDir(val, wsDir);
		assert.equal(r.ok, false, `validateQqExportDir 应拒绝 ${label}（${String(val).slice(0, 30)}）`);
	}
	assert.deepEqual(qqFile.validateQqExportDir('', wsDir), { ok: true, value: '' });
	assert.deepEqual(qqFile.validateQqExportDir('my-exports', wsDir), { ok: true, value: 'my-exports' });
	assert.deepEqual(qqFile.validateQqExportDir(exportsDir, wsDir), { ok: true, value: exportsDir });

	let savedCfg = { masterQqUin: '10001', qq: { enabled: false, wsUrl: 'ws://127.0.0.1:3001', fileExportDir: '', sendFileMaxMb: 50 } };
	let routeHandler = null;
	registerRoutes(
		{ webServer: { register: (entry) => { routeHandler = entry.handler; } }, effect: (fn) => fn() },
		{
			db, clock: { getRoleDateParts: () => ({ dateStr: '2026-12-27' }) },
			embedder: {}, worker: {}, life: {},
			getConfig: () => savedCfg,
			saveConfig: (patch) => {
				savedCfg = { ...savedCfg, ...patch, qq: { ...savedCfg.qq, ...(patch.qq ?? {}) } };
			},
			log: () => {}, gateway: gw
		}
	);
	assert.equal(typeof routeHandler, 'function', '路由挂上了');
	const callRoute = async (method, path, bodyObj) => {
		const req = new EventEmitter();
		req.method = method;
		req.url = `/api/plugins/fish-soul${path}`;
		req.headers = { host: '127.0.0.1:3000', 'sec-fetch-site': 'same-origin' };
		req.destroy = () => {};
		let status = 0;
		let payload = '';
		const res = {
			writeHead: (code) => { status = code; },
			end: (text) => { payload = String(text ?? ''); }
		};
		const done = routeHandler(req, res);
		if (bodyObj !== undefined) req.emit('data', Buffer.from(JSON.stringify(bodyObj)));
		req.emit('end');
		await done;
		return { status, body: JSON.parse(payload) };
	};
	for (const [val, label] of [['/', 'POSIX 根'], ['C:\\', 'Windows 根'], [rootDirLink, 'junction 目录'], [join(exportsDir, 'report.md'), '普通文件'], ['   ', '纯空白']]) {
		const resp = await callRoute('POST', '/channels/qq-config', { fileExportDir: val });
		assert.equal(resp.body.ok, false, `路由应拒收 ${label}`);
		assert.equal(savedCfg.qq.fileExportDir, '', `拒收 ${label} 后不得落盘`);
	}
	assert.equal((await callRoute('POST', '/channels/qq-config', { sendFileMaxMb: 0 })).body.ok, false, 'sendFileMaxMb=0 拒收');
	assert.equal((await callRoute('POST', '/channels/qq-config', { sendFileMaxMb: -5 })).body.ok, false, 'sendFileMaxMb=-5 拒收');
	assert.equal((await callRoute('POST', '/channels/qq-config', { sendFileMaxMb: 'abc' })).body.ok, false, 'sendFileMaxMb 非数字拒收');
	assert.equal((await callRoute('POST', '/channels/qq-config', { fileExportDir: 'my-exports', sendFileMaxMb: 25 })).body.ok, true);
	const state = await callRoute('GET', '/channels/state');
	assert.equal(state.body.qq.fileExportDir, 'my-exports');
	assert.equal(state.body.qq.sendFileMaxMb, 25);
	assert.equal((await callRoute('POST', '/channels/qq-config', { fileExportDir: '' })).body.ok, true, '空串可恢复默认');
	assert.equal((await callRoute('GET', '/channels/state')).body.qq.fileExportDir, '');
	ok('validateQqExportDir + POST /channels/qq-config + GET /channels/state 全过');

	// ── 5. 分块暂存副本（>128KB）、失败清理、失败脱敏、超时未知不重试 ──
	resetRecords();
	const chunkRes = qqFile.resolveQqExportFile('chunked.txt', exportsDir, 1024 * 1024);
	assert.equal(chunkRes.ok, true);
	const chunkStaged = qqFile.stageQqExportFile(chunkRes);
	assert.equal(chunkStaged.ok, true);
	assert.ok(readFileSync(chunkStaged.stagePath).equals(LARGE_CHUNKED), '190KB 分块拷贝与 SHA-256 一致');
	chunkStaged.cleanup();
	chunkStaged.cleanup(); // 幂等
	assert.equal(existsSync(chunkStaged.stagePath), false, 'cleanup 删临时副本');

	const mismatch = qqFile.stageQqExportFile({ ...chunkRes, size: chunkRes.size + 1 });
	assert.deepEqual(mismatch, { ok: false, code: 'invalid' }, '长度变化时整单拒绝');
	assert.deepEqual(readdirSync(exportsDir).filter((f) => f.startsWith('.qq-send-')), [], '失败后不残留 .qq-send-* 临时文件');

	if (!isWin && process.getuid?.() !== 0) {
		const roDir = join(wsDir, 'ro-exports');
		mkdirSync(roDir, { recursive: true });
		writeFileSync(join(roDir, 'a.md'), 'readonly-test');
		const roResolved = qqFile.resolveQqExportFile('a.md', roDir, 1024 * 1024);
		chmodSync(roDir, 0o555);
		try {
			assert.deepEqual(qqFile.stageQqExportFile(roResolved), { ok: false, code: 'readonly' });
		} finally {
			chmodSync(roDir, 0o755);
		}
		ok('只读导出目录返回 code: readonly');
	}

	resetRecords();
	callBehavior = async () => { throw new Error('OneBot 调用失败（retcode 1200）'); };
	assert.equal(
		await execTool('s-wire-ok', 'private:10001', { path: 'report.md' }),
		'没发出去：OneBot 调用失败（retcode 1200）。我没有自动重试，要发的话你再喊我一次。'
	);
	assert.equal(calls.length, 1);

	resetRecords();
	callBehavior = async () => { throw new Error(`open ${exportsDir}\\report.md failed token=supersecret123`); };
	const leakResult = await execTool('s-wire-ok', 'private:10001', { path: 'report.md' });
	assert.ok(leakResult.startsWith('没发出去：'));
	assert.ok(!leakResult.includes(exportsDir), '不回显绝对路径');
	assert.ok(!leakResult.includes('supersecret123'), '不回显凭据');
	assert.equal(qqFile.sanitizeQqFileFailureReason(new Error('x timed out')), 'x timed out');
	assert.equal(qqFile.isQqFileTimeoutError(new Error('upload_private_file 超时')), true);
	assert.equal(qqFile.isQqFileTimeoutError(new Error('retcode 1200')), false);

	resetRecords();
	callBehavior = async () => { throw new Error('upload_private_file 超时'); };
	assert.equal(
		await execTool('s-wire-ok', 'private:10001', { path: 'report.md' }),
		'没发出去：发送超时，结果未知。我没有自动重试，要发的话你再喊我一次。'
	);
	assert.equal(calls.length, 1);
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(calls.length, 1, '超时后没有自动重试');
	assert.deepEqual(readdirSync(exportsDir).filter((f) => f.startsWith('.qq-send-')), [], '异常/超时后均无临时文件残留');
	ok('分块暂存/清理/脱敏/超时未知恰1次不重试全过');

	console.log('\n全部通过：#507 send_file_to_qq（QQ 主人私聊出站文件）。');
} finally {
	db.close();
	rmSync(wsDir, { recursive: true, force: true });
	rmSync(outsideDir, { recursive: true, force: true });
}
