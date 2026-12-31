// 插件 Config 的结构（从 index.js 拆出来，免得那边太长；B站 / 抖音那部分在 config-platforms.js）
// 注意：z 是宿主注入的 @deepseek-ai/schemastery，不是 Zod（字典用单参数 z.dict(valueSchema)，枚举用 z.union([...z.const(...)])）。
import { biliConfigSchema, douyinConfigSchema } from './config-platforms.js';
import { DEFAULT_DAILY_MAX, DEFAULT_IDLE_REAL_GAP_MIN } from './life.js';

export function fishSoulConfigSchema(z) {
	return z.object({
		// 数据目录（库 / 备份 / 存档 / 浏览器 profile / 缓存）。空 = $DSH_HOME/fish-soul。
		// ⚠️ 这个键在建库**之前**就要读到，所以它不经 schema 生效 —— 真正读它的是
		//    db.js 的 configuredDataDir()（直接读配置文件）。在这里登记是为了让它
		//    出现在设置页的读写与校验链里。
		dataDir: z.string().default(''),
		masterQqUin: z.string().default(''),
		qq: z.object({
			enabled: z.boolean().default(false),
			wsUrl: z.string().default('ws://127.0.0.1:3001'), // SnowLuma OneBot 11 正向 WS（Universal）
			accessToken: z.string().default(''),
			groupAllowList: z.array(z.string()).default([]), // 白名单：空 = 谁都不放行（默认拒绝）；群要在这里列出才会被回应
			allGroups: z.boolean().default(false), // 显式放开：true = 所有群（仍然只听点名）
			privateAllowList: z.array(z.string()).default([]), // 私聊白名单：空 = 谁都不放行（默认拒绝，主人永远放行）；要放开所有好友见 allFriends
			allFriends: z.boolean().default(false), // 显式放开：true = 所有好友的私聊都回（等价于旧的默认行为）
			followUpCount: z.number().default(3),
			followUpSeconds: z.number().default(120),
			followUpSmart: z.boolean().default(false), // #59 她自己说"这轮聊完了"就不接着听（默认关）
			mentionOnly: z.boolean().default(false), // 群里只回点名：关掉"接着听"和"自己插话"，只在她被 @ / 叫名字时开口（默认关，老行为不变）
			quoteReply: z.boolean().default(false), // 群里回复挂 QQ「回复」引用条。默认关：直接平铺说，别每条都带引用（#319）；开着也只引用真正 @ 了她那条，不再默认挂批次最后一条
			deliveryMode: z.union([z.const('followup'), z.const('steer')]).default('followup'), // QQ 入站投递：followup 排队等当前轮说完；steer 插进当前轮 next-step
			batchMs: z.number().default(3000),
			replyWindowMinutes: z.number().default(120), // 超过多久的旧消息只记不回（单位：分钟）。默认 120：断线补拉 / 程序重启后积压的老消息，以前 10 分钟就全被当成旧消息不回，太容易「明明在线却不吭声」
			callNames: z.array(z.string()).default([]), // 叫这些名字也算点名；空 = 人格卡名字（≥2 个字才算）
			fileExportDir: z.string().default(''), // #507：QQ 私聊出站文件只许从这个目录发；空 = 工作区 exports/
			sendFileMaxMb: z.number().default(50), // #507：单个出站文件上限（MB），默认 50
			interject: z.object({ // 群里没点名时自己插一句（默认关）
				enabled: z.boolean().default(false),
				chance: z.number().default(0.05),
				cooldownMinutes: z.number().default(15),
				maxPerHour: z.number().default(3),
				keywords: z.array(z.string()).default([]),
				// #219 她最近搜过的词也算兴趣来源。默认关 ⇒ 不配就是老行为（只认手填的 keywords）。
				interest: z.object({
					enabled: z.boolean().default(false),
					weight: z.number().default(0.2) // 命中加分（与手填关键词的 +0.35 分开，好单独调）
				}).default({}),
				masterQuiet: z.boolean().default(true), // #59 主人在跟她聊时少插话（默认开）
				masterQuietMinutes: z.number().default(5), // 主人多久内说过话算"在聊"
				watchUins: z.array(z.string()).default([]), // #466 这些人发言跳过随机概率必接话（仍受冷却/每小时上限约束）
				allowWhenBusy: z.boolean().default(false) // #466 日程 busy 时是否允许插话（开启后概率减半，默认关）
			}).default({})
		}).default({}),
		attachments: z.object({ // QQ 附件：txt/md 这类直接读进提示词；pdf/docx 存到插件数据目录再报路径
			readText: z.boolean().default(true),
			saveBinary: z.boolean().default(false)
		}).default({}),
		lore: z.object({ // 世界书：扫描最近几条消息、每轮最多带几条、总字数预算（条目自己写了 scanDepth 的以条目为准）
			scanDepth: z.number().default(4),
			maxEntries: z.number().default(6),
			budgetChars: z.number().default(1200)
		}).default({}),
		update: z.object({ // 版本更新：只检查、提示，不自动安装
			autoCheck: z.boolean().default(true),
			// 更新渠道：stable = 定时任务满观察期后自动推进的稳定版（npm 的 stable 标签）；preview = 每次发版自动前进的最新版。
			channel: z.union([z.const('stable'), z.const('preview')]).default('stable')
		}).default({}),
		backup: z.object({
			auto: z.boolean().default(true), // 每天自动备份 soul.db
			keep: z.number().default(7)
		}).default({}),
		// v0.7：按功能选模型（{ provider, model }，空 = DSH 默认模型）+ 单价（元 / 百万 token，只用来估花费）
		models: z.dict(z.any()).default({}),
		modelPrices: z.dict(z.any()).default({}),
		llmBudget: z.object({ dailyCalls: z.number().default(0), dailyTokens: z.number().default(0) }).default({}),
		voice: z.object({ // 语音：听 QQ 语音、偶尔发语音（听 / 说可以各配一套地址和 key；空 = 沿用下面的 baseURL/apiKey）
			enabled: z.boolean().default(false),
			saveIncoming: z.boolean().default(false), // 只保存允许回复的 QQ 语音
			desktopTts: z.boolean().default(false), // DSH 聊天回复生成本地文件
			baseURL: z.string().default(''), // 听说共用（老配置）；ttsBaseURL / sttBaseURL 优先
			apiKey: z.string().default(''),
			sttBaseURL: z.string().default(''), // 听（ASR）单独用的地址，空 = 用上面的
			sttApiKey: z.string().default(''),
			ttsBaseURL: z.string().default(''), // 说（TTS）单独用的地址，空 = 用上面的
			ttsApiKey: z.string().default(''),
			sttModel: z.string().default(''),
			ttsModel: z.string().default(''),
			ttsVoice: z.string().default(''),
			ttsProvider: z.string().default(''), // 说的服务商：空 = 自动认；openai / dashscope / mimo / volcengine / minimax
			volcAppId: z.string().default(''), // 火山引擎的 AppID（老版控制台）；空 = 新版 API Key 模式（key 填在 ttsApiKey）
			volcCluster: z.string().default(''), // 火山集群（V1 用），空 = volcano_tts；声音复刻填 volcano_icl
			volcResourceId: z.string().default(''), // 火山 V3 的 Resource ID，空 = seed-tts-2.0
			volcEndpoint: z.string().default(''), // 火山合成地址，空 = 按模式用官方地址
			speak: z.string().default('mirror'), // never / mirror（对方发语音时可以回语音）/ sometimes
			maxChars: z.number().default(60),
			ttsPerDay: z.number().default(30),
			sttPerDay: z.number().default(200),
			timeoutSec: z.number().default(60), // 单次请求最多等几秒（长句合成经常超过 20 秒）
			autoVoice: z.object({ // #466 普通回复在冷却与每日额度内主动发语音（默认关）
				enabled: z.boolean().default(false),
				cooldownMinutes: z.number().default(8),
				maxPerDay: z.number().default(15),
				group: z.boolean().default(true),
				private: z.boolean().default(true)
			}).default({})
		}).default({}),
		stickers: z.object({
			collect: z.boolean().default(true), // 她觉得好玩的表情包存进 _stickers
			perDay: z.number().default(10),
			// B站 私信能用平台自带的表情（写 `[doge]` 这种码，服务端自己渲染）。
			// 默认关：多一个外部请求，且面板是按账号的，开之前得先确认能拿到。
			biliPanel: z.boolean().default(false),
			biliPanelListed: z.number().default(30) // 提示词里最多列几个码（面板有 400+，放不下）
		}).default({}),
		images: z.object({ // 发图：打开后模型可以发工作区里任意图片（默认只发 _stickers 里的表情包）
			sendAny: z.boolean().default(false)
		}).default({}),
		slang: z.object({
			enabled: z.boolean().default(true), // 学群里的梗 / 说话风格
			minLines: z.number().default(60),
			intervalHours: z.number().default(6),
			expressions: z.boolean().default(true), // 学「什么场合怎么说」（只学别人的话、不带人名）
			privateChats: z.boolean().default(true) // 好友私聊也学（只在那个私聊里用）
		}).default({}),
		// 熟人传话：白名单里的人 A 托她给白名单里的 B 带一句话（默认关）。
		// 白名单按平台身份（QQ 号 / B站 UID / 抖音 uid）精确匹配，昵称不参与 —— 同名可冒充。
		// 发出的消息自动带来源前缀，B 知道是谁托带的，她不能匿名传话。
		relay: z.object({
			enabled: z.boolean().default(false),
			allowList: z.array(z.string()).default([]), // 白名单（平台 uid，一行一个）；空 = 谁都不能用
			perDay: z.number().default(5) // 每个发起人每天最多带几条
		}).default({}),
		tools: z.object({
			web: z.object({ // 让她能上网查东西（默认关）：DSH 自带的 web_search，或自己填的搜索 API key
				enabled: z.boolean().default(false),
				perDay: z.number().default(20),
				provider: z.string().default('host'), // host | bocha | tavily | brave | searxng
				apiKeys: z.dict(z.string()).default({}), // 每个搜索服务各存一个 key，切换不丢
				baseURL: z.string().default('') // SearXNG 地址
			}).default({}),
			// #37 聊天会话（QQ / B站 / 抖音）放行哪些工具：memory 只放记忆 + 联网（默认）| master 主人的私聊会话放开宿主全部工具 | all 所有会话全放
			sessionAllow: z.string().default('memory'),
			// #340：主人私聊会话额外放行的宿主工具（工具名，如 search_meme_wiki）；只在主人私聊生效，其它会话不变。
			extraAllow: z.array(z.string()).default([]),
			// #255：桌面会话（channel=dsh）是否继承主人身份（默认 true 保持现行为）。
			// 关掉后 dsh 会话 ownerId 保持 UNKNOWN，recall 不返回私聊记忆。
			desktopAsMaster: z.boolean().default(true),
			allowFakeIp: z.boolean().default(false), // #556：允许域名解析到 198.18.0.0/15（mihomo/Clash TUN fake-ip）时下载媒体；默认关，且永不放行 IP 字面量
			// 桌面宠物互通令牌（/life/context、/life/interaction 的 Bearer 校验）。
			// 空 = 互通端点关闭；非空 = 必须带 Authorization: Bearer <token>。
			desktopPetToken: z.string().default('')
		}).default({}),
		onboarding: z.object({ dismissed: z.boolean().default(false) }).default({}),
		storage: z.object({ auto: z.boolean().default(true), keep: z.number().default(10), warnMB: z.number().default(1024), freeMB: z.number().default(512) }).default({}),
		// 聊天原文存档（本地 SQLite，0600 权限）。
		// ⚠️ 默认开：它是记忆体系的「原始记录层」—— 睡前整理（Dream）要靠它核对记忆有没有记错
		//    （原来默认关 + 要显式列会话 = 这一层一直是空的，Dream 只能拿结论校验结论）。
		// channels 留空 = **所有会话**都记；填了就只记这些。
		chatArchive: z.object({ enabled: z.boolean().default(true), channels: z.array(z.string()).default([]), days: z.number().default(30) }).default({}),
		memory: z.object({ // v0.8 聊完自动记：一段聊天空下来 idleMinutes 分钟（或攒够 maxLines 句）就整理一次
			autoExtract: z.boolean().default(true),
			weeklyAuto: z.boolean().default(false),
			idleMinutes: z.number().default(10),
			maxLines: z.number().default(40),
			// Dream 复核时要不要拿「聊天原文」当参照（默认开）。
			// 关着就只看她已经记下的结论 —— 结论本身错了她发现不了。
			// 开了要配合 chatArchive（原文存在那）。取不到原文就自动退回只看记忆。
			transcriptReview: z.boolean().default(true),
			transcriptMaxLines: z.number().default(40), // 一次最多给多少条原文（夹到 1~200）
			// #252 ①：只对主人这一个 owner 开原文对照（其余人继续只看记忆）。
			// 为什么要这个：默认值是全员生效还是只对主人生效，是两件完全不同的事 ——
			// 想「先在主人身上试一轮，看 dream.log 的 transcriptLines 是不是非零」时，
			// 只有这个开关能做到，不然一开就是所有人。默认 false ⇒ 与以前完全一致。
			transcriptMasterOnly: z.boolean().default(false)
		}).default({}),
		growth: z.object({ // 她慢慢长出来的变化：聊完整理时攒证据，够了才生效（人格页可看 / 删 / 清空）
			enabled: z.boolean().default(true),
			autoApply: z.boolean().default(true) // false = 证据够了也先等主人确认
		}).default({}),
		relationship: z.object({ // 每个关系阶段怎么说话（空 = 内置说法）
			styles: z.dict(z.string()).default({})
		}).default({}),
		behavior: z.object({ // 「她的习惯」页（/behavior/config）：去 AI 味 / 合并转发 / 群冷热 / 小互动 / 每轮判断心情 / 日记
			moodAffects: z.boolean().default(true), // 心情影响回复快慢 / 插话积极性 / 表情包 / 语音
			outFilter: z.object({
				enabled: z.boolean().default(true),
				maxChars: z.number().default(300),
				split: z.boolean().default(true),
				completeQq: z.boolean().default(false),
				rewrite: z.boolean().default(true),
				softPunct: z.boolean().default(true),
				extra: z.array(z.string()).default([])
			}).default({}),
			forward: z.object({ enabled: z.boolean().default(true), maxLines: z.number().default(15) }).default({}),
			heat: z.object({
				enabled: z.boolean().default(true), windowSec: z.number().default(120), hotCount: z.number().default(6),
				hotSpeakers: z.number().default(3), boost: z.number().default(1.8), coolMinutes: z.number().default(20)
			}).default({}),
			interactions: z.object({
				pokeBack: z.boolean().default(true), pokeBackChance: z.number().default(0.5),
				react: z.boolean().default(false), reactChance: z.number().default(0.3), typing: z.boolean().default(true)
			}).default({}),
			turnMood: z.object({ enabled: z.boolean().default(false), minConfidence: z.number().default(0.7) }).default({}),
			diary: z.object({ enabled: z.boolean().default(true), hour: z.number().default(23), qzone: z.boolean().default(false) }).default({})
		}).default({}),
		chatModels: z.object({ // 按聊天选模型（/chat-models/config）。选择值是运行时提供方 / 模型 ID，没选时值为 null，
			// 具体规整交给 chatModelsConfig()；这里只用 any 声明形状，不复制它的校验规则。
			private: z.any().default(null),
			group: z.any().default(null),
			overrides: z.array(z.any()).default([])
		}).default({}),
		bili: biliConfigSchema(z), // B站：登录凭据不在这里（存 $DSH_HOME/fish-soul/bili-auth.json）
		douyin: douyinConfigSchema(z), // 抖音：登录态在专用浏览器的 profile 里，不在这里
		sessions: z.object({
			workspacePath: z.string().default(''), // 空 = $DSH_HOME/fish-soul/workspace（专用工作区"鱼"）
			// #78 第 3 步：共享会话里回复发到哪。'source' = 这一轮从哪个通道进来就回哪（默认）；
			// 'qq' = 一律回 QQ（会话的主通道），B站 / 抖音 那边只当"听到的地方"
			replyTarget: z.string().default('source'),
			// #466 上下文占用达到阈值时在回复结束后自动换新会话（默认关）
			autoReset: z.object({
				enabled: z.boolean().default(false),
				ratio: z.number().default(0.8)
			}).default({})
		}).default({}),
		embedding: z.object({
			enabled: z.boolean().default(true),
			baseURL: z.string().default(''),
			apiKey: z.string().default(''),
			model: z.string().default(''),
			timeoutMs: z.number().default(800)
		}).default({}),
		retrieval: z.object({
			fusionMethod: z.string().default('rrf'),
			graphEnabled: z.boolean().default(true),
			temporalEnabled: z.boolean().default(true),
			mmrEnabled: z.boolean().default(true),
			tierWeights: z.object({ recent: z.number().default(1.1), longTerm: z.number().default(1.2), weekly: z.number().default(0.9) }).default({}),
			channelScope: z.union([z.const('channel'), z.const('private-shared')]).default('channel'),
			topK: z.number().default(5),
			tokenBudget: z.number().default(1200)
		}).default({}),
		rerank: z.object({
			enabled: z.boolean().default(false),
			baseURL: z.string().default(''),
			apiKey: z.string().default(''),
			model: z.string().default(''),
			timeoutMs: z.number().default(800),
			topN: z.number().default(15),
			weight: z.number().default(0.6)
		}).default({}),
		proactive: z.object({
			enabled: z.boolean().default(true),
			dailyMaxCount: z.number().default(DEFAULT_DAILY_MAX),
			activeHours: z.array(z.number()).default([8, 24]),
			idleTriggerHours: z.number().default(6),
			// #75：主人刚说过话就别立刻主动开口（真实分钟，0 = 关掉这道护栏）
			idleRealGapMinutes: z.number().default(DEFAULT_IDLE_REAL_GAP_MIN),
			// #75：自走日程开关。关掉 = 不生成日程、不注入时段、不用忙/闲卡住主动与刷视频
			scheduleEnabled: z.boolean().default(true),
			// #380 提示词里「此刻状态」的时间怎么写：auto = 原行为（常态对齐 30 分钟、问到时间时精确）；
			// date = 只显示日期；minute = 精确到分钟。手改坏的值按 auto 处理（见 time-awareness.js）。
			timeDisplay: z.union([z.const('auto'), z.const('date'), z.const('minute')]).default('auto'),
			// #380 独立屏蔽宿主每轮注入的 runtime context（环境 / 时间）。默认 false = 旧行为：
			// 只有受限会话（tools.sessionAllow 没对它放开的）才屏蔽。
			suppressHostContext: z.boolean().default(false),
			shareMaxPerDay: z.number().default(2), // 刷到想分享的视频，一天最多主动发几条
			shareVideos: z.boolean().default(true), // 分享视频总开关（以前代码读它但 schema 里没有 ⇒ 读不到，等于写不了）
			// #133：最近 N 天没分享过就主动挑一条（0 = 关）。分享原本只靠模型标 [分享]，
			// 而提示词明说「大多数视频不用」⇒ 实测她几乎不标，分享待办长期为 0。
			shareFallbackDays: z.number().default(2),
			targets: z.object({
				masterCanonicalId: z.string().default('user:master'),
				masterPrivateChannelId: z.string().default(''),
				selfGroupChannelIds: z.array(z.string()).default([])
			}).default({})
		}).default({})
	});
}
