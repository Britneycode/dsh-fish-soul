/**
 * #466 功能回归测试：
 * 1) qq.interject.watchUins（必接话但受冷却/每小时上限约束）与 allowWhenBusy（默认关；打开后 busy 概率减半；sleeping 恒 0）
 * 2) sessions.autoReset（maybeRotateByPressure：默认关、未达阈值不换、达标换新、缺服务静默跳过）
 * 3) voice.autoVoice（配置规整、冷却/日额度、群私聊范围、显式语音绕过额度、发出才扣额度、kv 持久化）
 * 4) say_in_group 工具（仅主人 QQ 私聊可见、白名单、连通性、暂停校验、60 秒冷却、origin='master-ask'）
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-issue-466-');

const { openDatabase } = await import('../lib/db.js');
const { ChatGateway, interjectConfig, SAY_IN_GROUP_TOOL } = await import('../lib/gateway.js');
const { autoVoiceConfig, voiceLines } = await import('../lib/voice.js');
const { buildChatToolWhen, registerExtraTools } = await import('../lib/index-tools.js');

const db = openDatabase();
try {
	// 1) interjectConfig + watchUins + allowWhenBusy
	const ijDefault = interjectConfig({});
	assert.deepEqual(ijDefault.watchUins, []);
	assert.equal(ijDefault.allowWhenBusy, false);

	let availability = 'busy';
	const gw = new ChatGateway({
		ctx: {
			get: (name) => {
				if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 8500 }) };
				if (name === 'llm') return { resolveModelInfo: async () => ({ context: { contextWindow: 10000 } }) };
				return null;
			}
		},
		db,
		clock: { now: () => Date.now() },
		getConfig: () => ({
			masterQqUin: '10001',
			qq: { groupAllowList: ['999001'], interject: { enabled: true, chance: 0.2, cooldownMinutes: 5, maxPerHour: 2, watchUins: ['20002'], allowWhenBusy: false } },
			sessions: { autoReset: { enabled: false, ratio: 0.8 } },
			voice: { enabled: true, speak: 'mirror', autoVoice: { enabled: true, cooldownMinutes: 10, maxPerDay: 2, group: false, private: true } }
		}),
		soul: { availability: () => availability, recallInfo: () => ({}), nowLabel: () => '', profile: () => ({ mood: '', tone: '', voice: 0, delay: 0 }) },
		channel: { connected: true, send: async () => 'm1' },
		voice: { readyFor: () => true, synthesize: async () => Buffer.from('mp3') },
		log: () => {},
		note: () => {},
		random: () => 0.5
	});

	const baseCfg = { interject: interjectConfig({ enabled: true, chance: 0.2, cooldownMinutes: 5, maxPerHour: 2, watchUins: ['20002'], allowWhenBusy: false }) };
	const msgNormal = { channelId: 'group:999001', userId: '30003', text: '今天天气不错' };
	const msgWatch = { channelId: 'group:999001', userId: '20002', text: '随便说一句' };

	// busy 且 allowWhenBusy=false -> 0
	assert.equal(gw.interjectChance(msgNormal, null, baseCfg), 0);
	assert.equal(gw.interjectChance(msgWatch, null, baseCfg), 0);

	// busy 且 allowWhenBusy=true -> 普通减半、watchUins=1
	const busyOkCfg = { interject: interjectConfig({ enabled: true, chance: 0.2, cooldownMinutes: 5, maxPerHour: 2, watchUins: ['20002'], allowWhenBusy: true }) };
	availability = 'idle';
	const idleScore = gw.interjectChance(msgNormal, null, busyOkCfg);
	availability = 'busy';
	const busyScore = gw.interjectChance(msgNormal, null, busyOkCfg);
	assert.ok(idleScore > 0);
	assert.ok(Math.abs(busyScore - idleScore * 0.5) < 1e-6, `busyScore=${busyScore} 应为 idleScore=${idleScore} 的一半`);
	assert.equal(gw.interjectChance(msgWatch, null, busyOkCfg), 1);

	// sleeping 恒 0（即使在 watchUins）
	availability = 'sleeping';
	assert.equal(gw.interjectChance(msgWatch, null, busyOkCfg), 0);

	// 冷却与每小时上限仍约束 watchUins
	availability = 'idle';
	gw.lastSpoke.set('group:999001', Date.now());
	assert.equal(gw.interjectChance(msgWatch, null, busyOkCfg), 0);
	gw.lastSpoke.delete('group:999001');
	gw.interjects.set('group:999001', [Date.now(), Date.now()]);
	assert.equal(gw.interjectChance(msgWatch, null, busyOkCfg), 0);
	gw.interjects.delete('group:999001');

	// 2) sessions.autoReset
	let resets = 0;
	gw.resetSession = async () => { resets++; };
	const fakeSession = { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) };
	assert.equal(await gw.maybeRotateByPressure(fakeSession, 's1', 'private:10001'), false);
	assert.equal(resets, 0);

	gw.getConfig = () => ({ sessions: { autoReset: { enabled: true, ratio: 0.9 } } });
	assert.equal(await gw.maybeRotateByPressure(fakeSession, 's1', 'private:10001'), false);
	assert.equal(resets, 0);

	gw.getConfig = () => ({ sessions: { autoReset: { enabled: true, ratio: 0.8 } } });
	assert.equal(await gw.maybeRotateByPressure(fakeSession, 's1', 'private:10001'), true);
	assert.equal(resets, 1);

	// 3) voice.autoVoice
	assert.deepEqual(autoVoiceConfig({}), { enabled: false, cooldownMinutes: 8, maxPerDay: 15, group: true, private: true });
	gw.getConfig = () => ({ voice: { enabled: true, speak: 'mirror', autoVoice: { enabled: true, cooldownMinutes: 10, maxPerDay: 2, group: false, private: true } } });
	const t0 = Date.parse('2026-12-21T12:00:00+08:00');
	assert.equal(gw.autoVoiceQuota(t0).ok, true);
	gw.autoVoiceConsume(t0);
	assert.equal(gw.autoVoiceQuota(t0 + 60_000).reason, 'cooldown');
	assert.equal(gw.autoVoiceQuota(t0 + 11 * 60_000).ok, true);
	gw.autoVoiceConsume(t0 + 11 * 60_000);
	assert.equal(gw.autoVoiceQuota(t0 + 30 * 60_000).reason, 'daily-cap');
	const lines = voiceLines({ v: { speak: 'mirror', maxChars: 60 }, ttsReady: true, where: 'QQ', autoVoiceOk: true });
	assert.match(lines[0] ?? '', /\[语音提示\]/);

	// 发出才扣额度 + group:false 不走 autoVoice 限制 + 显式语音绕过冷却（固定 Date.now 避免跨零点漂移）
	const sentSegs = [];
	const realNow = Date.now;
	Date.now = () => t0 + 30 * 60_000;
	try {
		gw.channel = { connected: true, send: async (_ch, segs) => { sentSegs.push(segs); return 'm2'; } };
		gw.bound.set('s-av', { channel_id: 'private:10001', title: '私聊', workspace_path: '' });
		await gw.sendReply('s-av', { text: '[语音] 冷却期间自动语音', images: [], autoVoiceExplicit: false });
		assert.equal(sentSegs[0][0].type, 'text', '日额度耗尽时自动语音应降级为文字');
		await gw.sendReply('s-av', { text: '[语音] 显式请求语音', images: [], autoVoiceExplicit: true });
		assert.equal(sentSegs[1][0].type, 'record', '显式语音请求应绕过冷却/额度');

		// group:false 时群聊不走 autoVoice 限制（即使日额度已耗尽也照常发语音）
		gw.bound.set('s-av-grp', { channel_id: 'group:999001', title: '群聊', workspace_path: '' });
		await gw.sendReply('s-av-grp', { text: '[语音] 群聊不受 autoVoice 限制', images: [], autoVoiceExplicit: false });
		assert.equal(sentSegs[2][0].type, 'record', 'group:false 时群聊不应受 autoVoice 额度限制');

		// 发出失败时不消耗 autoVoice 额度
		const tFresh = t0 + 24 * 3600_000;
		Date.now = () => tFresh;
		gw.channel = { connected: true, send: async () => { throw new Error('network down'); } };
		await gw.sendReply('s-av', { text: '[语音] 发送失败不应扣额度', images: [], autoVoiceExplicit: false });
		assert.equal(gw.autoVoiceQuota(tFresh).ok, true, '发送失败不得消耗 autoVoice 冷却/额度');
	} finally {
		Date.now = realNow;
	}

	// 4) say_in_group 工具可见性与边界
	const { visibleToolNames } = buildChatToolWhen({
		getGateway: () => ({
			isMasterPrivateChat: (cid) => cid === 'private:10001' || cid === 'bili:777',
			isMasterChannel: (cid) => cid === 'private:10001'
		}),
		sessions: new Map(),
		getConfig: () => ({}),
		webConfig: () => ({ enabled: false, provider: 'host' }),
		RELAY_TOOL: 'send_elsewhere',
		RELAY_FRIEND_TOOL: 'relay_to_friend',
		SAY_IN_GROUP_TOOL,
		DOUYIN_VIDEO_TOOL: 'make_douyin_video',
		DOUYIN_NOTE_TOOL: 'make_douyin_note',
		OWN_WEB_TOOL: 'fish_search'
	});
	assert.ok(visibleToolNames('private:10001').includes(SAY_IN_GROUP_TOOL));
	assert.ok(!visibleToolNames('group:999001').includes(SAY_IN_GROUP_TOOL));
	assert.ok(!visibleToolNames('private:20002').includes(SAY_IN_GROUP_TOOL));
	assert.ok(!visibleToolNames('bili:777').includes(SAY_IN_GROUP_TOOL));

	const tools = new Map();
	const triggers = [];
	const toolGw = {
		isMasterPrivateChat: (cid) => cid === 'private:10001',
		channel: { connected: true },
		isPaused: (cid) => cid === 'group:999002',
		triggerProactive: async (target, reason, meta) => { triggers.push({ target, reason, meta }); }
	};
	registerExtraTools(
		{ tools: { register: (def) => { tools.set(def.name, def); } }, effect: (fn) => fn() },
		{
			defineTool: (def) => def,
			objectSchema: (s) => s,
			clock: { now: () => Date.now() },
			db, life: {}, worker: {}, embedder: {}, embeddingCfg: () => ({}), retrievalCfg: () => ({}),
			memoryLabel: () => '', nearDuplicateSync: () => false, tokenizeForBm25: () => '',
			parseRoleIso: () => 0,
			sessionForTool: (tc) => ({ channelId: tc.channelId }),
			UNKNOWN_OWNER: 'unknown', recall: async () => [], reinforce: () => {},
			gateway: toolGw, douyinSocial: null,
			getConfig: () => ({ qq: { groupAllowList: ['999001', '999002'] } }),
			webConfig: () => ({ enabled: false }), ownSearchReady: () => false, runWebSearch: async () => '', formatSearch: () => '',
			relaySenderId: () => '', parseRelayTarget: () => null, log: () => {},
			RELAY_TOOL: 'send_elsewhere', RELAY_FRIEND_TOOL: 'relay_to_friend', SAY_IN_GROUP_TOOL,
			DOUYIN_VIDEO_TOOL: 'make_douyin_video', DOUYIN_NOTE_TOOL: 'make_douyin_note', OWN_WEB_TOOL: 'fish_search'
		}
	);
	const sayTool = tools.get(SAY_IN_GROUP_TOOL);
	assert.ok(sayTool);
	assert.match(await sayTool.execute({ group: '999001' }, { channelId: 'group:999001' }), /只能在主人的 QQ 私聊/);
	assert.match(await sayTool.execute({ group: '777777' }, { channelId: 'private:10001' }), /不在 QQ 群白名单/);
	assert.match(await sayTool.execute({ group: '999002' }, { channelId: 'private:10001' }), /暂停/);
	assert.match(await sayTool.execute({ group: '999001', hint: '聊晚饭' }, { channelId: 'private:10001' }), /已经去群里（999001）/);
	assert.equal(triggers.length, 1);
	assert.equal(triggers[0].target, 'group:999001');
	assert.equal(triggers[0].meta.origin, 'master-ask');
	assert.match(await sayTool.execute({ group: '999001' }, { channelId: 'private:10001' }), /等 \d+ 秒/);
	console.log('✓ #466 四组功能回归断言全部通过');
} finally {
	db.close();
}
