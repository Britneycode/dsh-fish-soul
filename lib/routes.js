/**
 * routes.js —— 8 条 HTTP 路由（UI 设计文档 §4 契约）+ 三个工具 + 会话拦截（pre-step）。
 *
 * 宿主机制（以 dsh-archive-vault-desktop 为参照）：ctx.webServer.register({kind:'prefix', path, handler})。
 * 所有写操作路由做 sameOrigin 校验；响应 JSON 字段名与契约 1~8 严格对齐。
 * 渠道（QQ / B站 / 抖音）路由在这里和 routes-douyin.js；v0.6 的记忆纠正 / 人物画像 / 动态 / 暂停 / 备份 /
 * 聊天记录导入在 routes-soul.js；v0.7 的模型 / 用量 / 语音 / 表情包 / 群里的说法 / 首次引导在 routes-v07.js（UI 文档契约 21~31）。
 */
import { readFileSync, statSync } from 'node:fs';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { readBody, readJsonBody } from './routes-body.js';

export { readBody, readJsonBody };
import { readVecMeta, writeVecMeta, listChatSessions, ensureMasterPerson, getProfile, setKv } from './db.js';
import { douyinState, handleDouyinRoute } from './routes-douyin.js';
import { handleBiliRoute } from './routes-bili.js';
import { handleSoulRoute, sourceLabel } from './routes-soul.js';
import { handleV07Route } from './routes-v07.js';
import { maskKey } from './mask.js';
import { splitChannelId, normalizeDeliveryMode, SESSION_CHANNELS, CHANNEL_ID_RE, isGroupChannelId, isGroupSessionChannel } from './gateway-util.js';

// 对外仍然从 routes.js 导出（既有调用方不用改）
export { maskKey };
import { handleV09Route } from './routes-v09.js';
import { handleUpdateRoute } from './routes-update.js';
import { handleSupportRoute } from './routes-support.js';
import { diagnoseItems } from './support-snapshot.js';
import { handlePlatformCatalogRoute } from './platform-catalog.js';
import { enrichCatalogPayload } from './platform-install.js';
import { handleExtPlatformsRoute } from './routes-ext-platforms.js';
import { handleWorldInfoRoute } from './routes-worldinfo.js';
import { handlePromptsRoute } from './routes-prompts.js';
import { handlePersonaRoute } from './routes-persona.js';
import { handleScheduledTaskRoute } from './routes-scheduled-tasks.js';
import { pluginVersion } from './update-check.js';
import { stickerConfig } from './stickers.js';
import { slangConfig } from './slang.js';
import { importMemories } from './importer.js';
import { deleteMemoryFtsRow } from './memory-fts.js';
import { insertMemory, STAGE_LABEL, stageStyle, effectiveAffinity, getMood, relTime } from './soul-memory.js';
import { bulkMemory, filterWhere, MEMORY_DATE } from './memory-bulk.js';
import { dedicatedWorkspacePath, interjectConfig, clampReplyWindow, sessionChannelOf } from './gateway.js';
import { DEFAULT_DAILY_MAX, DEFAULT_IDLE_REAL_GAP_MIN } from './life.js';
import { behaviorConfig, SPEECH_STYLE_LINE } from './behavior.js';
import { applyMacros } from './persona.js';
import { promptOf, renderPrompt } from './prompts.js';
import { recallSync, normalizeTierWeights, normalizeChannelScope, normalizeRerankConfig } from './retrieval.js';
import { formatMentalModelLines } from './memory-consolidate.js';
import { TIME_DISPLAY_MODES, registerHostTimeFilter } from './time-awareness.js';
import { validateQqExportDir } from './qq-send-file.js';

const PANEL_CSS_URL = new URL('./panel.css', import.meta.url);
let panelCssCache = null;
function getPanelCssAsset() {
	const st = statSync(PANEL_CSS_URL);
	if (panelCssCache && panelCssCache.mtimeMs === st.mtimeMs && panelCssCache.size === st.size) {
		return panelCssCache;
	}
	const buf = readFileSync(PANEL_CSS_URL);
	const etag = `"${createHash('sha1').update(buf).digest('base64url')}"`;
	panelCssCache = { mtimeMs: st.mtimeMs, size: st.size, buf, etag };
	return panelCssCache;
}

const API_PREFIX = '/api/plugins/fish-soul';

function sameOrigin(req) {
	const h = req.headers ?? {};
	if (h['sec-fetch-site'] !== undefined) {
		return h['sec-fetch-site'] === 'same-origin' || h['sec-fetch-site'] === 'none';
	}
	const src = h.origin !== undefined ? h.origin : h.referer;
	if (src === undefined) return true; // 非浏览器或桌面代理无源头头，不拦截
	const host = String(h.host ?? '').trim();
	if (host === '' || /[\s/@\\]/.test(host)) return false;
	try {
		const u = new URL(String(src));
		return (u.protocol === 'http:' || u.protocol === 'https:')
			&& u.host.toLowerCase() === new URL(`${u.protocol}//${host}`).host.toLowerCase();
	} catch { return false; /* 非法 Origin/Referer（含 null）一律拒 */ }
}

/**
 * 桌面宠物互通端点（/life/context、/life/interaction）的共享密钥闸。
 * tools.desktopPetToken 为空 = 互通端点关闭（一律 401），需先在设置页生成令牌；
 * 非空 = 必须带 Authorization: Bearer <token>，不符 401。
 * 为什么放在 sameOrigin 之外另算：sameOrigin 只认浏览器头（sec-fetch-site），
 * 桌宠端 / curl 这类同机进程不带那个头，sameOrigin 一律放行 —— 那层管不了它们。
 */
function lifeAuthed(req, getConfig) {
	const token = getConfig()?.tools?.desktopPetToken ?? '';
	if (token === '') return false; // 未生成令牌 = 互通关闭，避免同机进程匿名读写记忆
	const got = String(req.headers?.authorization ?? '');
	const want = `Bearer ${token}`;
	const a = Buffer.from(got, 'utf8');
	const b = Buffer.from(want, 'utf8');
	return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * DSH 0.3.0+ 的 dsh-host-webserver 默认要求 `auth: 'required'`（仅放行 Electron 私有 cookie）。
 * 桌面宠物互通端点由本机外部进程调用，必须允许匿名进入再由 `lifeAuthed()` 验 `Bearer <desktopPetToken>`；
 * 其余全部管理路由维持 `'required'`。
 */
function webServerAuth(request) {
	const method = String(request?.method ?? '').toUpperCase();
	const pathname = request?.url instanceof URL
		? request.url.pathname
		: String(request?.url ?? '').split('?')[0];
	if (method === 'GET' && pathname === `${API_PREFIX}/life/context`) return 'anonymous';
	if (method === 'POST' && pathname === `${API_PREFIX}/life/interaction`) return 'anonymous';
	return 'required';
}


/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {import('./clock.js').VirtualClock} deps.clock
 * @param {import('./retrieval.js').EmbeddingClient} deps.embedder
 * @param {import('./retrieval.js').VectorWorker} deps.worker
 * @param {import('./life.js').LifeEngine} deps.life
 * @param {() => object} deps.getConfig
 * @param {(patch: object) => void} deps.saveConfig 持久化 fish-soul-config.json
 * @param {(level: string, msg: string) => void} [deps.log]
 * @param {import('./gateway.js').ChatGateway} [deps.gateway]
 * @param {import('./channels/snowluma.js').SnowLumaChannel} [deps.channel]
 * @param {import('./channels/bilibili.js').BiliChannel} [deps.bili]
 * @param {import('./channels/bilibili.js').BiliClient} [deps.biliClient]
 * @param {import('./browse.js').BiliBrowser} [deps.browser]
 * @param {import('./channels/douyin.js').DouyinChannel} [deps.douyin]
 * @param {import('./channels/douyin.js').DouyinHost} [deps.douyinHost]
 * @param {import('./douyin-browse.js').DouyinBrowser} [deps.douyinBrowser]
 */
export function registerRoutes(ctx, deps) {
	// 🔴 **ctx 必须进 deps**：/update/ 那组路由要靠 `deps.ctx` 找宿主的 plugin-manager 服务
	//    （一键更新全靠它）。以前 deps 里没有 ctx ⇒ `deps.ctx` 恒 undefined ⇒
	//    canApply 恒 false ⇒ 面板上「更新到」按钮**从来没渲染过**。
	//    放在这里而不是各个调用方，是为了以后新增路由不用再记得传一遍。
	deps.ctx ??= ctx;
	deps.enrichCatalog ??= (result) => enrichCatalogPayload(result, { ctx: deps.ctx });
	const { db, clock, embedder, worker, life, getConfig, saveConfig, log, gateway, channel, bili, browser, biliSocial, persona } = deps;
	const logger = log ?? (() => {});
	const biliState = () => {
		const b = getConfig().bili ?? {};
		const br = b.browse ?? {};
		let todayCount = 0;
		try { todayCount = life.browseState(clock.getRoleDateParts().dateStr).count; } catch { /* 无 */ }
		return {
			enabled: b.enabled === true,
			autoReply: b.autoReply === true,
			masterUid: b.masterUid ?? '',
			allowList: Array.isArray(b.allowList) ? b.allowList : [],
			replyMutual: b.replyMutual !== false,
			links: Array.isArray(b.links) ? b.links : [],
			proactive: b.proactive === true,
			pollSeconds: b.pollSeconds ?? 20,
			replyWindowMinutes: clampReplyWindow(b.replyWindowMinutes),
			browse: {
				enabled: br.enabled !== false,
				perDay: br.perDay ?? 3,
				videosPerSession: br.videosPerSession ?? 3,
				like: br.like === true,
				share: br.share !== false,
				favorite: br.favorite === true,
				favoritePerDay: br.favoritePerDay ?? 2,
				commentReply: br.commentReply === true,
				commentReplyPerDay: br.commentReplyPerDay ?? 1,
				hotComments: br.hotComments ?? 6,
				repliedToday: browser?.repliedToday?.() ?? 0,
				replyLast: browser?.recentReply?.() ?? null,
				favoritedToday: browser?.favoritedToday?.() ?? 0,
				danmaku: br.danmaku !== false,
				comment: br.comment === true,
				commentPerDay: br.commentPerDay ?? 1,
				commentedToday: browser?.commentedToday?.() ?? 0,
				frames: br.frames === true,
				framesPerDay: br.framesPerDay ?? 1,
				framedToday: browser?.framedToday?.() ?? 0,
				framesPerDayChat: Number(br.framesPerDayChat ?? 10),
				framedTodayChat: browser?.framedTodayChat?.() ?? 0,
				search: br.search === true,
				searchKeywords: Array.isArray(br.searchKeywords) ? br.searchKeywords : [],
				searchPerDay: br.searchPerDay ?? 2,
				maxLinks: br.maxLinks ?? 3,
				subtitleChars: br.subtitleChars ?? 1200,
				descChars: br.descChars ?? 300,
				hotCommentChars: br.hotCommentChars ?? 80,
				// 真播留痕：读出侧也要带上（白名单缺它 ⇒ 配置存住了面板也永远显示关）
				playback: { ...(br.playback && typeof br.playback === 'object' ? br.playback : {}), enabled: br.playback?.enabled === true, rate: br.playback?.rate ?? 2, maxMinutes: br.playback?.maxMinutes ?? 60 },
				searchedToday: browser?.searchedToday?.() ?? 0,
				todayCount,
				running: browser?.running === true
			},
			...(bili?.status() ?? { loggedIn: false }),
			post: { enabled: b.post?.enabled === true, perDay: b.post?.perDay ?? 1 },
			comments: { enabled: b.comments?.enabled === true, perHour: b.comments?.perHour ?? 6, atMe: b.comments?.atMe === true, atReadVideo: b.comments?.atReadVideo === true, replyChars: b.comments?.replyChars ?? 40 },
			recent: browser?.recent(8) ?? [],
			social: biliSocial?.status() ?? null
		};
	};

	const handler = async (req, res) => {
			const send = (code, obj) => {
				res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify(obj));
			};
			const readJson = (maxBytes) => readJsonBody(req, send, { log: logger, maxBytes });
			try {
				const url = new URL(req.url ?? '/', 'http://localhost');
				const path = url.pathname.replace(API_PREFIX, '') || '/';
				const method = req.method ?? 'GET';

				// 面板样式（client.js 只留逻辑，样式单独给）
				if (method === 'GET' && path === '/ui/panel.css') {
					const asset = getPanelCssAsset();
					const inm = req.headers?.['if-none-match'];
					if (inm) {
						const matched = String(inm).split(',').some((tag) => {
							const t = tag.trim().replace(/^W\//i, '');
							return t === '*' || t === asset.etag;
						});
						if (matched) {
							res.writeHead(304, { etag: asset.etag, 'cache-control': 'no-cache' });
							res.end();
							return;
						}
					}
					res.writeHead(200, {
						'content-type': 'text/css; charset=utf-8',
						'cache-control': 'no-cache',
						etag: asset.etag,
						'content-length': String(asset.buf.byteLength)
					});
					res.end(asset.buf);
					return;
				}

				// ── 契约 1：检索配置与索引状态 ──
				if (method === 'GET' && path === '/retrieval/state') {
					const cfg = getConfig();
					const meta = readVecMeta(db);
					const cov = worker.coverageSnapshot();
					const rr = normalizeRerankConfig(cfg.rerank);
					return send(200, {
						ok: true,
						config: {
							enabled: cfg.embedding?.enabled !== false,
							baseURL: cfg.embedding?.baseURL ?? '',
							apiKeyMasked: maskKey(cfg.embedding?.apiKey ?? ''),
							hasApiKey: Boolean(cfg.embedding?.apiKey),
							model: cfg.embedding?.model ?? '',
							batchSize: 32,
							timeoutMs: cfg.embedding?.timeoutMs ?? 800,
							fusionMethod: cfg.retrieval?.fusionMethod ?? 'rrf',
							rrfK: 60,
							topK: cfg.retrieval?.topK ?? 5,
							tokenBudget: cfg.retrieval?.tokenBudget ?? 1200,
							tierWeights: normalizeTierWeights(cfg.retrieval?.tierWeights),
							channelScope: normalizeChannelScope(cfg.retrieval?.channelScope),
							graphEnabled: cfg.retrieval?.graphEnabled !== false,
							temporalEnabled: cfg.retrieval?.temporalEnabled !== false,
							mmrEnabled: cfg.retrieval?.mmrEnabled !== false
						},
						rerank: {
							enabled: rr.enabled,
							baseURL: rr.baseURL,
							hasApiKey: Boolean(rr.apiKey),
							apiKeyMasked: maskKey(rr.apiKey),
							model: rr.model,
							timeoutMs: rr.timeoutMs,
							topN: rr.topN,
							weight: rr.weight
						},
						vecMeta: meta === null ? null : {
							modelId: meta.model_id,
							dim: meta.dim,
							provider: meta.provider,
							generationId: meta.generation_id,
							builtAt: meta.built_at,
							status: meta.status,
							lastProbeLatencyMs: worker.lastProbeLatencyMs ?? null,
							lastError: worker.lastError
						},
						coverage: cov
					});
				}

				// ── 契约 2：保存检索与融合配置（端点/模型变更触发 stale）──
				if (method === 'POST' && path === '/retrieval/config') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					const cfg = getConfig();
					const meta = readVecMeta(db);
					const nextEmbedding = {
						...(cfg.embedding ?? {}),
						enabled: body.enabled ?? cfg.embedding?.enabled ?? true,
						baseURL: body.baseURL ?? cfg.embedding?.baseURL ?? '',
						model: body.model ?? cfg.embedding?.model ?? '',
						...(typeof body.apiKey === 'string' && body.apiKey !== '' ? { apiKey: body.apiKey } : {})
					};
					const normUrl = (u) => String(u ?? '').trim().replace(/\/+$/, '');
					// 仅当请求显式改了 embedding 的 baseURL（忽略尾部斜杠）或 model 且与已建索引不同时才置 stale，避免部分保存误触发。
					const staleTriggered = meta !== null && meta.dim > 0 && (
						(body.baseURL !== undefined && normUrl(nextEmbedding.baseURL) !== normUrl(cfg.embedding?.baseURL ?? '')) ||
						(body.model !== undefined && String(nextEmbedding.model ?? '').trim() !== String(meta.model_id ?? ''))
					);
					const retPatch = body.retrieval && typeof body.retrieval === 'object' && !Array.isArray(body.retrieval) ? body.retrieval : {};
					const cfgPatch = {
						embedding: nextEmbedding,
						retrieval: {
							fusionMethod: retPatch.fusionMethod ?? body.fusionMethod ?? cfg.retrieval?.fusionMethod ?? 'rrf',
							topK: retPatch.topK ?? body.topK ?? cfg.retrieval?.topK ?? 5,
							tokenBudget: retPatch.tokenBudget ?? body.tokenBudget ?? cfg.retrieval?.tokenBudget ?? 1200,
							// #252：分层权重可调。写入口也要夹一次，别把 NaN / 负数存进 config
							tierWeights: normalizeTierWeights(retPatch.tierWeights ?? body.tierWeights ?? cfg.retrieval?.tierWeights, cfg.retrieval?.tierWeights),
							// #547：默认严格按会话隔离；非法值统一归一为 'channel'，部分保存不冲掉现值
							channelScope: normalizeChannelScope(retPatch.channelScope ?? body.channelScope ?? cfg.retrieval?.channelScope),
							graphEnabled: typeof retPatch.graphEnabled === 'boolean' ? retPatch.graphEnabled : (typeof body.graphEnabled === 'boolean' ? body.graphEnabled : (cfg.retrieval?.graphEnabled !== false)),
							temporalEnabled: typeof retPatch.temporalEnabled === 'boolean' ? retPatch.temporalEnabled : (typeof body.temporalEnabled === 'boolean' ? body.temporalEnabled : (cfg.retrieval?.temporalEnabled !== false)),
							mmrEnabled: typeof retPatch.mmrEnabled === 'boolean' ? retPatch.mmrEnabled : (typeof body.mmrEnabled === 'boolean' ? body.mmrEnabled : (cfg.retrieval?.mmrEnabled !== false))
						}
					};
					if (body.rerank && typeof body.rerank === 'object' && !Array.isArray(body.rerank)) {
						const prevRr = normalizeRerankConfig(cfg.rerank);
						const rawBase = body.rerank.baseURL !== undefined ? String(body.rerank.baseURL ?? '').trim().replace(/\/+$/, '') : prevRr.baseURL;
						if (body.rerank.baseURL !== undefined && rawBase !== '') {
							let okScheme = false;
							try {
								const u = new URL(rawBase);
								okScheme = u.protocol === 'http:' || u.protocol === 'https:';
							} catch { okScheme = false; }
							if (!okScheme) return send(400, { ok: false, error: 'Rerank 接口地址必须是 http(s) URL' });
						}
						const originOf = (u) => { try { return u ? new URL(u).origin : ''; } catch { return ''; } };
						const originChanged = body.rerank.baseURL !== undefined && prevRr.baseURL !== '' && originOf(rawBase) !== originOf(prevRr.baseURL);
						const newKey = typeof body.rerank.apiKey === 'string' && body.rerank.apiKey.trim() !== '' ? body.rerank.apiKey.trim() : null;
						const nextKey = body.rerank.clearApiKey === true
							? ''
							: (newKey !== null ? newKey : (originChanged ? '' : prevRr.apiKey));
						const pickNum = (val, fb) => {
							if (val === undefined || val === null || typeof val === 'boolean') return fb;
							if (typeof val === 'string' && val.trim() === '') return fb;
							const n = Number(val);
							return Number.isFinite(n) ? n : fb;
						};
						cfgPatch.rerank = normalizeRerankConfig({
							...prevRr,
							...(typeof body.rerank.enabled === 'boolean' ? { enabled: body.rerank.enabled } : {}),
							baseURL: rawBase,
							...(typeof body.rerank.model === 'string' ? { model: body.rerank.model } : {}),
							timeoutMs: pickNum(body.rerank.timeoutMs, prevRr.timeoutMs),
							topN: pickNum(body.rerank.topN, prevRr.topN),
							weight: pickNum(body.rerank.weight, prevRr.weight),
							apiKey: nextKey
						});
					}
					if (staleTriggered) writeVecMeta(db, { status: 'stale' }, clock.now());
					saveConfig(cfgPatch);
					const after = readVecMeta(db);
					return send(200, {
						ok: true,
						staleTriggered,
						vecMeta: after === null ? null : {
							modelId: after.model_id, dim: after.dim,
							generationId: after.generation_id, status: after.status
						}
					});
				}

				// ── 契约 3：测试连接（["ping"]，800ms 物理超时，自动探测 dim）──
				if (method === 'POST' && path === '/retrieval/probe') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					const cfg = getConfig();
					// 探测使用请求体里的最新配置（但自定义不同 origin 的 baseURL 时不得复用已存 apiKey）
					const savedBase = String(cfg.embedding?.baseURL ?? '').trim();
					const reqBase = body.baseURL === undefined ? '' : String(body.baseURL).trim();
					let sameSavedOrigin = reqBase === '';
					if (!sameSavedOrigin && savedBase !== '') {
						try { sameSavedOrigin = new URL(reqBase).origin === new URL(savedBase).origin; } catch { /* 非法地址不复用已存密钥 */ }
					}
					const probeCfg = {
						enabled: true,
						baseURL: reqBase || savedBase,
						apiKey: body.apiKey ?? (sameSavedOrigin ? (cfg.embedding?.apiKey ?? '') : ''),
						model: body.model ?? cfg.embedding?.model ?? '',
						timeoutMs: body.timeoutMs ?? 800
					};
					if (!probeCfg.apiKey || !probeCfg.baseURL || !probeCfg.model) {
						return send(200, {
							ok: false, status: 'error', latencyMs: 0,
							fallbackMode: 'bm25-only', errorCode: 'NO_KEY_OR_ENDPOINT',
							message: '未配置 Key / BaseURL / 模型 · 已自动降级为纯 BM25（对话不受影响）'
						});
					}
					const result = await embedder.probeWith(probeCfg);
					if (!result.ok) {
						const hint = {
							HTTP_401: 'Key 无效或已过期', HTTP_403: 'Key 无权限', HTTP_404: 'BaseURL 或模型名不对',
							HTTP_429: '被限流', NETWORK: '网络不可达', BAD_RESPONSE: '返回格式不是 OpenAI embeddings'
						}[result.errorCode] ?? (String(result.errorCode).startsWith('TIMEOUT') ? '超时' : '未知错误');
						worker.lastError = `probe 失败：${result.errorCode}`;
						return send(200, {
							ok: false, status: 'error', latencyMs: result.latencyMs,
							fallbackMode: 'bm25-only', errorCode: result.errorCode,
							message: `${hint}（${result.errorCode}，${result.latencyMs}ms）· 已自动降级为纯 BM25（对话不受影响）`
						});
					}
					worker.lastProbeLatencyMs = result.latencyMs;
					const meta = readVecMeta(db);
					const indexed = meta !== null && meta.dim > 0;
					const dimensionChanged = indexed && meta.dim !== result.detectedDim;
					const modelChanged = indexed && meta.model_id !== probeCfg.model;
					// 只有"尚无索引"时才用探测结果初始化 vec_meta；已有索引时绝不覆盖 model_id/dim——
					// 旧实现在同维度换模型时直接改写 model_id，新旧模型向量混在同一世代且不提示重建。
					if (!indexed) {
						writeVecMeta(db, { model_id: probeCfg.model, dim: result.detectedDim }, clock.now());
					} else if (dimensionChanged || modelChanged) {
						writeVecMeta(db, { status: 'stale' }, clock.now());
					}
					const stale = dimensionChanged || modelChanged;
					return send(200, {
						ok: true, status: stale ? 'stale' : 'ready',
						latencyMs: result.latencyMs, detectedDim: result.detectedDim,
						dimensionChanged, modelChanged,
						generationId: readVecMeta(db)?.generation_id ?? 1,
						message: `可用 · 延迟 ${result.latencyMs}ms`
					});
				}

				// ── 契约 4：重建控制（start/pause/resume）──
				if (method === 'POST' && path === '/retrieval/rebuild') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					const action = body.action;
					if (!['start', 'pause', 'resume'].includes(action)) {
						return send(200, { ok: false, error: "action must be 'start' | 'pause' | 'resume'" });
					}
					if (action === 'start') {
						const cfg = getConfig();
						const meta = readVecMeta(db);
						const { generationId } = worker.startRebuild({
							modelId: cfg.embedding?.model ?? meta?.model_id ?? ''
						});
						return send(200, { ok: true, status: 'building', generationId, ...worker.coverageSnapshot() });
					}
					if (action === 'pause') worker.pauseRebuild();
					else worker.resumeRebuild();
					const meta = readVecMeta(db);
					return send(200, {
						ok: true,
						status: meta?.status ?? 'ready',
						generationId: meta?.generation_id ?? 1,
						...worker.coverageSnapshot()
					});
				}

				// ── 契约 5：自走层状态 ──
				if (method === 'GET' && path === '/life/state') {
					return send(200, { ok: true, apiVersion: 1, pluginVersion: pluginVersion(), ...life.stateSnapshot() });
				}

				// ── 契约 6：主动投递白名单（严格校验，审查 #01）──
				if (method === 'POST' && path === '/life/proactive-config') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					// 只限她自发的主动消息；你交代的提醒不占这个数
					const rawMax = Number(body.dailyMaxCount ?? DEFAULT_DAILY_MAX);
					const dailyMaxCount = Number.isFinite(rawMax) ? Math.min(50, Math.max(0, Math.floor(rawMax))) : DEFAULT_DAILY_MAX;
					const activeHours = Array.isArray(body.activeHours) ? body.activeHours : [8, 24];
					const [h0, h1] = activeHours;
					if (!(h0 >= 0 && h0 <= 23 && h1 >= 1 && h1 <= 24 && h0 < h1)) {
						return send(200, { ok: false, error: 'activeHours 必须满足 0<=start<end<=24' });
					}
					const groups = Array.isArray(body.targets?.selfGroupChannelIds)
						? body.targets.selfGroupChannelIds : [];
					if (!groups.every((g) => typeof g === 'string' && g.startsWith('group:'))) {
						return send(200, { ok: false, error: 'selfGroupChannelIds 必须全部以 group: 开头' });
					}
					const masterChannel = String(body.targets?.masterPrivateChannelId ?? '');
					if (masterChannel !== '' && !masterChannel.startsWith('private:')) {
						return send(200, { ok: false, error: 'masterPrivateChannelId 必须以 private: 开头' });
					}
					// #75：真实时间护栏（分钟，0 = 关掉）；日程开关
					const rawRealGap = Number(body.idleRealGapMinutes ?? DEFAULT_IDLE_REAL_GAP_MIN);
					const idleRealGapMinutes = Number.isFinite(rawRealGap) ? Math.min(1440, Math.max(0, Math.floor(rawRealGap))) : DEFAULT_IDLE_REAL_GAP_MIN;
					const rawIdleHours = Number(body.idleTriggerHours ?? 6);
					const idleTriggerHours = Number.isFinite(rawIdleHours) ? Math.min(168, Math.max(0, Math.floor(rawIdleHours))) : 6;
					// 分享相关（#133）：每天最多几条 + 几天没分享就主动挑一条（0 = 关）
					// ⚠️ **字段缺失就沿用配置里的现值**，不能拿默认值覆盖 ——
					//    否则任何一次没带这两个字段的保存（比如旧客户端、别的调用方）
					//    都会把主人手写的 0（关掉兜底）悄悄改回 2。
					const curProactive = getConfig().proactive ?? {};
					const rawShareMax = body.shareMaxPerDay === undefined ? curProactive.shareMaxPerDay : Number(body.shareMaxPerDay);
					const shareMaxPerDay = Number.isFinite(Number(rawShareMax)) ? Math.min(20, Math.max(0, Math.floor(Number(rawShareMax)))) : 2;
					const rawFallbackDays = body.shareFallbackDays === undefined ? curProactive.shareFallbackDays : Number(body.shareFallbackDays);
					const shareFallbackDays = Number.isFinite(Number(rawFallbackDays)) ? Math.min(30, Math.max(0, Math.floor(Number(rawFallbackDays)))) : 2;
					// 分享视频总开关（life.queueShare / queueShareFallback 读它）。同样「没带就沿用现值」：
					// 面板保存不带这个字段，不能因此把主人手写的 false 改回 true。
					const shareVideos = body.shareVideos === undefined ? curProactive.shareVideos !== false : body.shareVideos === true;
					// #380 时间显示三档枚举：不带就沿用现值；非法值当场拒绝（不能 200 静默丢弃）。
					// 旧配置里被手改坏的值只在读取时归一为 auto，不能让无关字段的保存跟着失败；
					// body 明确提交的非法值仍然必须拒绝且不写盘。
					const curTimeDisplay = TIME_DISPLAY_MODES.includes(curProactive.timeDisplay) ? curProactive.timeDisplay : 'auto';
					const timeDisplay = body.timeDisplay === undefined ? curTimeDisplay : String(body.timeDisplay);
					if (!TIME_DISPLAY_MODES.includes(timeDisplay)) {
						return send(200, { ok: false, error: 'timeDisplay 只能是 auto / date / minute' });
					}
					// #380 独立屏蔽宿主 runtime context：同样「没带就沿用现值」。
					// 类型不对（旧客户端 / 手写 body）就沿用现值，不静默关掉。
					const suppressHostContext = typeof body.suppressHostContext === 'boolean'
						? body.suppressHostContext
						: curProactive.suppressHostContext === true;
					saveConfig({
						proactive: {
							enabled: body.enabled !== false,
							dailyMaxCount,
							activeHours: [h0, h1],
							idleTriggerHours,
							idleRealGapMinutes,
							scheduleEnabled: body.scheduleEnabled !== false,
							timeDisplay,
							suppressHostContext,
							shareMaxPerDay,
							shareVideos,
							shareFallbackDays,
							targets: {
								masterCanonicalId: body.targets?.masterCanonicalId ?? 'user:master',
								masterPrivateChannelId: masterChannel,
								selfGroupChannelIds: groups
							}
						}
					});
					return send(200, { ok: true, savedAt: clock.now() });
				}

				// 熟人传话：白名单 + 每天上限（默认关）
				if (method === 'POST' && path === '/relay/config') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					const list = Array.isArray(body.allowList) ? body.allowList : [];
					// 只收 qq:/bili:/douyin: + 数字：昵称不参与授权（同名可冒充），写错了当场报错而不是静默失效
					const bad = list.filter((x) => typeof x !== 'string' || !/^(qq|bili|douyin):\d+$/.test(x.trim()));
					if (bad.length > 0) {
						return send(200, { ok: false, error: `白名单里这些不是平台 uid（要 qq:数字 / bili:数字 / douyin:数字）：${bad.slice(0, 3).join('、')}` });
					}
					const rawPerDay = Number(body.perDay ?? 5);
					const perDay = Number.isFinite(rawPerDay) ? Math.min(50, Math.max(1, Math.floor(rawPerDay))) : 5;
					saveConfig({
						relay: {
							enabled: body.enabled === true,
							allowList: [...new Set(list.map((x) => x.trim()))],
							perDay
						}
					});
					return send(200, { ok: true, savedAt: clock.now() });
				}

				// ── 契约 7：记忆与人物检视 ──
				if (method === 'GET' && path === '/inspector/overview') {
					const ownerFilter = url.searchParams.get('ownerId');
					// 筛选：内容包含 q、来源 source、私密 visibility、类型 kind、日期 from/to；limit 最多 500（批量操作要看得到更多）
					const listFilter = filterWhere({
						ownerId: ownerFilter,
						q: url.searchParams.get('q') ?? '',
						source: url.searchParams.get('source') ?? '',
						visibility: url.searchParams.get('visibility') ?? '',
						kind: url.searchParams.get('kind') ?? '',
						from: url.searchParams.get('from') ?? '',
						to: url.searchParams.get('to') ?? ''
					});
					const listLimit = Math.min(500, Math.max(1, Math.floor(Number(url.searchParams.get('limit') ?? 100)) || 100));
					const listOffset = Math.min(100_000, Math.max(0, Math.floor(Number(url.searchParams.get('offset') ?? 0)) || 0));
					const meta = readVecMeta(db);
					const gen = meta?.generation_id ?? 1;
				const persons = db.prepare(`
					SELECT canonical_id, qq_uin, display_name, relation_stage, interaction_count, last_seen_at
					FROM person WHERE deleted_at IS NULL ORDER BY interaction_count DESC LIMIT 50
				`).all();
					const countByOwner = new Map(
						db.prepare(`
							SELECT owner_id, COUNT(*) AS n FROM memory
							WHERE character_id = 'feiyu' AND status = 'active' AND valid_to IS NULL
							GROUP BY owner_id
						`).all().map((r) => [r.owner_id, r.n])
					);
					// 同一创建时间的记忆按最早版本的 id 排序：编辑会新建 id，不能因此换位置。
					// UNION 防止旧数据中的异常环造成递归不结束；索引支持按 superseded_by 反查。
					const memRows = db.prepare(`SELECT * FROM memory WHERE ${listFilter.sql} ORDER BY ${MEMORY_DATE} DESC, created_at DESC,
						(WITH RECURSIVE ancestors(id) AS (
							SELECT memory.id UNION SELECT old.id FROM memory old JOIN ancestors a ON old.superseded_by = a.id
						) SELECT MIN(id) FROM ancestors) ASC, id ASC LIMIT ${listLimit} OFFSET ${listOffset}`).all(...listFilter.params);
					const matchedTotal = db.prepare(`SELECT COUNT(*) AS n FROM memory WHERE ${listFilter.sql}`).get(...listFilter.params).n;
					const vecGenById = new Map();
					if (memRows.length > 0) {
						const ph = memRows.map(() => '?').join(',');
						for (const r of db.prepare(`SELECT memory_id, generation_id FROM vec WHERE memory_id IN (${ph})`).all(...memRows.map((m) => m.id))) {
							vecGenById.set(r.memory_id, r.generation_id);
						}
					}
					// failed 也要列出来：重试到放弃的提醒以前在界面上是看不见的，等于悄悄丢了（#80）
					const pendings = db.prepare(`
						SELECT * FROM pending WHERE character_id = 'feiyu' AND status IN ('pending', 'failed')
						ORDER BY status = 'failed', due_at ASC LIMIT 50
					`).all();
					return send(200, {
						ok: true,
						currentGenerationId: gen,
						matchedTotal,
						offset: listOffset,
						limit: listLimit,
						persons: [
							{ canonicalId: 'feiyu', ownerId: 'self', displayName: '鱼自身 (self)', relationStage: 'close', interactionCount: 0, memoryCount: countByOwner.get('self') ?? 0 },
							...persons.map((p) => ({
								canonicalId: p.canonical_id,
								ownerId: `user:${p.canonical_id}`,
								qqUin: p.qq_uin,
								displayName: p.display_name,
								relationStage: p.relation_stage,
								interactionCount: p.interaction_count,
								lastSeenAt: p.last_seen_at,
								memoryCount: countByOwner.get(`user:${p.canonical_id}`) ?? 0
							}))
						],
						memories: memRows.map((m) => {
							const vg = vecGenById.get(m.id) ?? null;
							return {
								id: m.id, ownerId: m.owner_id, channel: m.channel, channelId: m.channel_id,
								kind: m.kind, content: m.content, keywords: m.keywords,
								importance: m.importance, importanceLocked: m.importance_locked === 1, importanceAutoRecalled: m.importance_auto_recalled === 1, emotion: m.emotion,
								evidence: m.evidence ?? '', source: sourceLabel(m.source_session, m.channel),
								decayExempt: m.importance >= 3,
								memoryLayer: m.memory_layer ?? '',
								confidence: m.confidence ?? 1,
								eventAt: m.event_at ?? null,
								validFrom: m.valid_from ?? null,
								createdAt: m.created_at, sortDate: m.sort_date ?? null, expiresAt: m.expires_at ?? null, visibility: m.visibility ?? 'normal', about: m.about ?? null, recallCount: m.recall_count ?? 0,
								vecStatus: vg === null ? 'unvectorized_compensated' : (vg === gen ? 'vectorized' : 'stale'),
								vecGenerationId: vg
							};
						}),
						pendings: pendings.map((p) => ({
							id: p.id, ownerId: p.owner_id, channel: p.channel, channelId: p.channel_id,
							dueAt: p.due_at, reason: p.reason, status: p.status, attempts: p.attempts ?? 0
						}))
					});
				}

				// ── 契约 8：删除记忆（级联 vec）或取消待办 ──
				if (method === 'POST' && path === '/inspector/forget') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					// 批量：ids[]（记忆）
					if (Array.isArray(body.ids) && body.targetType !== 'pending') {
						const r = bulkMemory({ db, clock, worker, ids: body.ids, action: 'forget' });
						if (!r.ok) return send(200, r);
						const remaining = db.prepare("SELECT COUNT(*) AS n FROM memory WHERE status = 'active' AND valid_to IS NULL").get().n;
						return send(200, { ok: true, deletedIds: r.ids, deleted: r.changed, cascadedVecDeleted: true, remainingActiveCount: remaining });
					}
					const id = Number(body.id);
					if (!Number.isInteger(id)) return send(200, { ok: false, error: 'id 必须是整数' });
					if (body.targetType === 'pending') {
						// 手动删掉一条待办 = 它确定不会发出去了 ⇒ 分享要还额度。
						// 不还的话「用户手动取消分享」会白占当天次数 —— 和失败不回退是同一个 bug。
						const row = db.prepare('SELECT origin FROM pending WHERE id = ?').get(id);
						db.prepare("UPDATE pending SET status = 'dropped' WHERE id = ?").run(id);
						if (row?.origin === 'share') deps.life?.refundShareQuota?.(id);
						return send(200, { ok: true, deletedId: id });
					}
					// memory：valid_to 标记 + 物理删 vec（ON DELETE CASCADE 之外的显式清理，双保险）
					const nowVirtual = clock.now();
					db.exec('BEGIN');
					try {
						db.prepare("UPDATE memory SET status = 'archived', valid_to = ?, updated_at = ? WHERE id = ?")
							.run(nowVirtual, nowVirtual, id);
						db.prepare('DELETE FROM vec WHERE memory_id = ?').run(id);
						try { deleteMemoryFtsRow(db, id); } catch { /* 最小 mock 库可能没有 memory_fts */ }
						db.exec('COMMIT');
					} catch (error) {
						db.exec('ROLLBACK');
						throw error;
					}
					const remaining = db.prepare(
						"SELECT COUNT(*) AS n FROM memory WHERE status = 'active' AND valid_to IS NULL"
					).get().n;
					return send(200, { ok: true, deletedId: id, cascadedVecDeleted: true, remainingActiveCount: remaining });
				}

				// ── #68：删除整个人物卡（不只是清空记忆）──
				// #66 的「全部删掉」只清空 memory 行，person 行还在 → 广告号占着一个记忆区。
				// 这里把 person 行软删除（deleted_at 标记，不可恢复），顺手清空这个人的
				// memory（走 forget 可恢复）/ pending / mood / profile。
				if (method === 'POST' && path === '/inspector/person/delete') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					const ownerId = String(body.ownerId ?? '');
					const cid = ownerId.replace(/^user:/, '');
					// 主人（master）和她自己（self）不能删
					if (cid === 'master' || ownerId === 'self' || cid === '' || cid === 'feiyu') {
						return send(200, { ok: false, error: '这个人物卡不能删' });
					}
					const p = db.prepare('SELECT canonical_id FROM person WHERE canonical_id = ?').get(cid);
					if (!p) return send(200, { ok: false, error: '没有这个人' });
					const now = clock.now();
					db.exec('BEGIN');
					try {
						// person 行软删除：记忆区不再列出（不可恢复，但行还在 soul.db 里）
						db.prepare('UPDATE person SET deleted_at = ? WHERE canonical_id = ?').run(now, cid);
						// 这个人的 memory：走 forget（可恢复，在「改掉 / 过时的」里能看到）
						const memIds = db.prepare("SELECT id FROM memory WHERE owner_id = ? AND status = 'active'").all(ownerId).map((r) => Number(r.id));
						db.prepare("UPDATE memory SET status = 'archived', valid_to = ?, updated_at = ? WHERE owner_id = ? AND status = 'active'")
							.run(now, now, ownerId);
						db.prepare('DELETE FROM vec WHERE memory_id IN (SELECT id FROM memory WHERE owner_id = ?)').run(ownerId);
						for (const mid of memIds) { try { deleteMemoryFtsRow(db, mid); } catch { /* 最小 mock 库可能没有 memory_fts */ } }
						// pending：标 dropped
						db.prepare("UPDATE pending SET status = 'dropped' WHERE owner_id = ? AND status = 'pending'").run(ownerId);
						// mood / profile / watermark kv：删干净（人没了，情绪印象也不留）
						db.prepare('DELETE FROM kv WHERE key IN (?, ?, ?, ?)').run(
							`mood.${ownerId}`, `profile.${ownerId}`, `dream.watermark.${ownerId}`, `mood.flips.${ownerId}`
						);
						db.exec('COMMIT');
					} catch (error) {
						db.exec('ROLLBACK');
						throw error;
					}
					return send(200, { ok: true, deletedCanonicalId: cid, ownerId });
				}

				// ── 契约 9：记忆导入（迁移：dsh-fish-memory 导出 / 任意 JSON 数组）──
				// body: { items: [{ content, kind?, qqUin?|ownerId?, channel?, channelId?, createdAt?, importance?, emotion? }], dryRun? }
				if (method === 'POST' && path === '/import/memories') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					const items = Array.isArray(body.items) ? body.items : [];
					const result = importMemories({ db, clock, worker, items, dryRun: body.dryRun === true, masterQqUin: getConfig().masterQqUin ?? '' });
					return send(200, { ok: true, ...result });
				}

				// ── 契约 10：QQ 接入与会话状态 ──
				if (method === 'GET' && path === '/channels/state') {
					const cfg = getConfig();
					const q = cfg.qq ?? {};
					const current = gateway?.workspacePath() ?? dedicatedWorkspacePath();
					const workspaces = gateway?.listWorkspaces() ?? [];
					const chatRows = SESSION_CHANNELS.flatMap((c) => listChatSessions(db, c));
					const ownerChannelOfRow = (r) => {
						if (!gateway?.sessionOwnerChat) return r.channel_id;
						const [kind, id] = splitChannelId(r.channel_id);
						try {
							return gateway.sessionOwnerChat({ channelId: r.channel_id, chatType: isGroupChannelId(r.channel_id) ? 'group' : 'private', targetId: id, title: '' }).channelId;
						} catch { /* 映射失败只影响「共享」提示，不挡会话列表 */ }
					};
					return send(200, {
						ok: true,
						masterQqUin: cfg.masterQqUin ?? '',
						qq: {
							enabled: q.enabled === true,
							wsUrl: q.wsUrl ?? 'ws://127.0.0.1:3001',
							hasToken: Boolean(q.accessToken),
							tokenMasked: maskKey(q.accessToken ?? ''),
							groupAllowList: Array.isArray(q.groupAllowList) ? q.groupAllowList : [],
							allGroups: q.allGroups === true,
							privateAllowList: Array.isArray(q.privateAllowList) ? q.privateAllowList : [],
							allFriends: q.allFriends === true,
							followUpCount: q.followUpCount ?? 3,
							followUpSeconds: q.followUpSeconds ?? 120,
							followUpSmart: q.followUpSmart === true,
							mentionOnly: q.mentionOnly === true,
							// 群里回复挂引用（#319）：schema / dispatch 都认这个键，路由也得回显，
							// 否则面板点开关 → 保存被静默忽略 → 刷新弹回关闭（v0.19.36 引入的遗漏）。
							quoteReply: q.quoteReply === true,
							deliveryMode: normalizeDeliveryMode(q.deliveryMode),
							// 回显：设置页的数字框要能读回来，否则改完刷新又弹回去（写进去读不出来）
							replyWindowMinutes: clampReplyWindow(q.replyWindowMinutes),
							batchMs: q.batchMs ?? 3000,
							// #507：回显导出目录与上限（空 = 工作区 exports/，上限默认 50MB）
							fileExportDir: String(q.fileExportDir ?? ''),
							sendFileMaxMb: Number.isFinite(Number(q.sendFileMaxMb)) && Number(q.sendFileMaxMb) > 0 ? Math.min(Number(q.sendFileMaxMb), 1024) : 50,
							callNames: Array.isArray(q.callNames) ? q.callNames : [],
							interject: interjectConfig(q.interject),
							stickers: stickerConfig(cfg.stickers),
							slang: slangConfig(cfg.slang),
							...(channel?.status() ?? { connected: false })
						},
						bili: biliState(),
						douyin: douyinState(deps),
						sessions: {
							workspacePath: current,
							dedicatedPath: dedicatedWorkspacePath(),
							isDedicated: current === dedicatedWorkspacePath(),
							replyTarget: String(getConfig().sessions?.replyTarget ?? 'source') === 'qq' ? 'qq' : 'source',
							autoReset: {
								enabled: getConfig().sessions?.autoReset?.enabled === true,
								ratio: Number.isFinite(Number(getConfig().sessions?.autoReset?.ratio)) && Number(getConfig().sessions?.autoReset?.ratio) > 0 && Number(getConfig().sessions?.autoReset?.ratio) < 1
									? Number(getConfig().sessions.autoReset.ratio) : 0.8
							},
							workspaces,
							archived: ['qq', 'bili', 'douyin', 'ext'].flatMap((platform) => db.prepare("SELECT channel_id AS channelId, title, session_id AS sessionId FROM chat_session WHERE channel = ? AND status = 'archived' ORDER BY id DESC").all(platform)),
							chats: chatRows.map((r) => ({
								channelId: r.channel_id, title: r.title, sessionId: r.session_id,
								workspacePath: r.workspace_path, lastInboundAt: r.last_inbound_at, createdAt: r.created_at,
								paused: gateway?.isPaused(r.channel_id) === true,
								// 共享会话（#78）：同一会话还挂着哪些通道，确认框要说明归档会一起停
								sharedChannels: chatRows.filter((o) => o !== r && ownerChannelOfRow(o) === r.channel_id).map((o) => o.channel_id)
							}))
						}
					});
				}

				// ── 一键自检（只读：查不动的那一项标红，不抛 500）──
				// 实现在 support-snapshot.js：客服页的「当前状态」用的是同一份，别复制第二份。
				if (method === 'GET' && path === '/diagnose') {
					return send(200, { ok: true, items: diagnoseItems(deps) });
				}

				// ── 契约 11：保存 QQ 接入配置（连接参数变了就重连）──
				if (method === 'POST' && path === '/channels/qq-config') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					const cur = getConfig().qq ?? {};
					const wsUrl = String(body.wsUrl ?? cur.wsUrl ?? 'ws://127.0.0.1:3001').trim();
					if (!/^wss?:\/\//i.test(wsUrl)) return send(200, { ok: false, error: 'wsUrl 必须以 ws:// 或 wss:// 开头' });
					const groups = Array.isArray(body.groupAllowList) ? body.groupAllowList.map((g) => String(g).replace(/^group:/, '').trim()) : (cur.groupAllowList ?? []);
					if (!groups.every((g) => /^\d{4,12}$/.test(g))) return send(200, { ok: false, error: '群号只能是数字' });
					const master = body.masterQqUin === undefined ? undefined : String(body.masterQqUin).trim();
					if (master !== undefined && master !== '' && !/^\d{5,12}$/.test(master)) return send(200, { ok: false, error: '主人 QQ 号只能是数字' });
					// 私聊白名单：空 = 谁都不放行（主人永远放行）；要放开所有好友得开 allFriends
					const privates = Array.isArray(body.privateAllowList)
						? body.privateAllowList.map((u) => String(u).replace(/^private:/, '').trim()).filter(Boolean).slice(0, 50)
						: (cur.privateAllowList ?? []);
					if (!privates.every((u) => /^\d{4,12}$/.test(u))) return send(200, { ok: false, error: '私聊白名单只能是 QQ 号' });
					let fileExportDir = String(cur.fileExportDir ?? '');
					if (body.fileExportDir !== undefined) {
						const dirCheck = validateQqExportDir(body.fileExportDir, typeof gateway?.workspacePath === 'function' ? gateway.workspacePath() : '');
						if (!dirCheck.ok) return send(200, { ok: false, error: dirCheck.error });
						fileExportDir = dirCheck.value;
					}
					const rawMaxMb = body.sendFileMaxMb === undefined ? (cur.sendFileMaxMb ?? 50) : body.sendFileMaxMb;
					const parsedMaxMb = Number(rawMaxMb);
					if (body.sendFileMaxMb !== undefined && (!Number.isFinite(parsedMaxMb) || parsedMaxMb <= 0)) {
						return send(200, { ok: false, error: 'sendFileMaxMb 必须是大于 0 的数字' });
					}
					const sendFileMaxMb = Number.isFinite(parsedMaxMb) && parsedMaxMb > 0 ? Math.min(parsedMaxMb, 1024) : 50;
					const next = {
						enabled: body.enabled === undefined ? cur.enabled === true : body.enabled === true,
						wsUrl,
						...(typeof body.accessToken === 'string' && body.accessToken !== '' ? { accessToken: body.accessToken.trim() } : {}),
						...(body.clearToken === true ? { accessToken: '' } : {}),
						groupAllowList: groups,
						allGroups: body.allGroups === undefined ? cur.allGroups === true : body.allGroups === true,
						privateAllowList: privates,
						allFriends: body.allFriends === undefined ? cur.allFriends === true : body.allFriends === true,
						followUpCount: Math.min(20, Math.max(0, Math.floor(Number(body.followUpCount ?? cur.followUpCount ?? 3)) || 0)),
						followUpSeconds: Math.min(1800, Math.max(0, Math.floor(Number(body.followUpSeconds ?? cur.followUpSeconds ?? 120)) || 0)),
						followUpSmart: body.followUpSmart === undefined ? cur.followUpSmart === true : body.followUpSmart === true,
						mentionOnly: body.mentionOnly === undefined ? cur.mentionOnly === true : body.mentionOnly === true,
						quoteReply: body.quoteReply === undefined ? cur.quoteReply === true : body.quoteReply === true,
						deliveryMode: normalizeDeliveryMode(body.deliveryMode === undefined ? cur.deliveryMode : body.deliveryMode),
						// 超过多久的旧消息只记不回（分钟）。夹取规则见 clampReplyWindow 的注释。
						replyWindowMinutes: clampReplyWindow(body.replyWindowMinutes ?? cur.replyWindowMinutes),
						batchMs: Math.min(15000, Math.max(0, Math.floor(Number(body.batchMs ?? cur.batchMs ?? 3000)) || 0)),
						fileExportDir,
						sendFileMaxMb,
						callNames: Array.isArray(body.callNames) ? body.callNames.map((x) => String(x).trim()).filter(Boolean).slice(0, 10) : (cur.callNames ?? []),
						interject: interjectConfig(body.interject === undefined ? cur.interject : { ...(cur.interject ?? {}), ...body.interject })
					};
					const connectionChanged = next.enabled !== (cur.enabled === true) || next.wsUrl !== cur.wsUrl ||
						(next.accessToken !== undefined && next.accessToken !== cur.accessToken);
					saveConfig({ qq: next, ...(master !== undefined ? { masterQqUin: master } : {}) });
					if (connectionChanged) channel?.restart();
					return send(200, { ok: true, reconnecting: connectionChanged });
				}

				// ── 契约 12：选会话工作区（只影响之后新建的会话）──
				// body: { path } 选已有工作区；{ dedicated: true } 新建/选用专用工作区
				if (method === 'POST' && path === '/sessions/workspace') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					let target;
					if (body.dedicated === true) {
						target = dedicatedWorkspacePath();
					} else {
						target = String(body.path ?? '').trim();
						const known = (gateway?.listWorkspaces() ?? []).some((w) => w.path === target);
						if (!known) return send(200, { ok: false, error: '只能选 DSH 里已有的工作区' });
					}
					if (gateway) await gateway.ensureWorkspace(target);
					saveConfig({ sessions: { workspacePath: target === dedicatedWorkspacePath() ? '' : target } });
					return send(200, { ok: true, workspacePath: target });
				}

				// ── #78 第 3 步：共享会话里回复发到哪（'source' 按来源 / 'qq' 一律回 QQ）──
				if (method === 'POST' && path === '/sessions/reply-target') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					const want = String(body.replyTarget ?? '');
					if (want !== 'source' && want !== 'qq') return send(200, { ok: false, error: '只能是 source 或 qq' });
					saveConfig({ sessions: { replyTarget: want } });
					return send(200, { ok: true, replyTarget: want });
				}

				// ── #466：上下文压力达到阈值时自动换新会话（默认关）──
				if (method === 'POST' && path === '/sessions/auto-reset') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					const body = await readJson();
					if (!body) return;
					const cur = getConfig().sessions?.autoReset ?? {};
					const enabled = body.enabled === undefined ? cur.enabled === true : body.enabled === true;
					const rawRatio = body.ratio === undefined ? (cur.ratio ?? 0.8) : Number(body.ratio);
					const ratio = Number.isFinite(rawRatio) ? Math.min(0.95, Math.max(0.5, Math.round(rawRatio * 100) / 100)) : 0.8;
					saveConfig({ sessions: { autoReset: { enabled, ratio } } });
					return send(200, { ok: true, autoReset: { enabled, ratio } });
				}

				// ── 契约 13：全部迁到当前工作区（每个聊天重建一个空会话，记忆不动）──
				if (method === 'POST' && path === '/sessions/migrate') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					if (!gateway) return send(200, { ok: false, error: '网关未启动' });
					const result = await gateway.migrateAll();
					return send(200, { ok: true, ...result });
				}

				// 会话归档 / 恢复：只按 session_id 操作，绝不按显示名或 channelId 拼字符串（显示名可能被改、撞名）。
				if (method === 'POST' && (path === '/sessions/archive' || path === '/sessions/restore')) {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					if (!gateway) return send(200, { ok: false, error: '网关未启动' });
					const body = await readJson();
					if (!body) return;
					const sessionId = String(body.sessionId ?? '').trim();
					if (!/^fish-soul-[A-Za-z0-9-]+$/.test(sessionId)) return send(200, { ok: false, error: '会话 id 不对' });
					const result = path === '/sessions/archive'
						? await gateway.archiveSession(sessionId)
						: await gateway.restoreSession(sessionId);
					if (result === null) return send(200, { ok: false, error: '没有这条会话' });
					if (result.error !== undefined) return send(200, { ok: false, error: result.error });
					return send(200, { ok: true, ...result });
				}

				if (method === 'POST' && path === '/sessions/reset') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					if (!gateway) return send(200, { ok: false, error: '网关未启动' });
					const body = await readJson();
					if (!body) return;
					const channelId = String(body.channelId ?? '').trim();
					if (!CHANNEL_ID_RE.test(channelId)) return send(200, { ok: false, error: '聊天 id 不对' });
					const result = await gateway.resetSession(channelId, '设置页换新会话');
					return send(200, { ok: true, ...result });
				}

				// 转发给子路由的 readBody 带上 logger：超限时不只是断连，还留一行可查的日志
				const readBodyLogged = (r, _log, maxBytes) => readBody(r, logger, maxBytes);
				// ── 契约 14–17：B站（设置 / 扫码与 Cookie 登录 / 手动触发 / 分页记录）──
				if (await handleBiliRoute({ method, path, url, req, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				// ── 契约 18–24：抖音（设置 / 浏览器 / 登录截图 / 自检 / 现在刷一下）──
				if (await handleDouyinRoute({ method, path, req, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				// ── v0.6：记忆纠正 / 人物画像 / 动态 / 暂停 / 备份 / 聊天记录导入 ──
				if (await handleSoulRoute({ method, path, url, req, res, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				// ── v0.7：模型 / 用量 / 语音 / 表情包 / 群里的说法 / 首次引导 ──
				if (await handleV07Route({ method, path, url, req, res, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				// ── 问客服（系统 → 问客服）：脱敏快照 + 问答（无模型时离线分诊）──
				if (await handleSupportRoute({ method, path, req, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				// ── v0.9：习惯 / 群设定 / 按聊天选模型 / 记忆调试器 / 日记 ──
				if (await handleV09Route({ method, path, req, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				// ── 世界书：导入 / 开关 / 扫描深度与预算 / 试一试 ──
				if (await handleWorldInfoRoute({ method, path, req, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				// ── 提示词自定义（#263）：纯静态那几段允许整段覆盖 ──
				if (await handlePromptsRoute({ method, path, req, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				if (await handleUpdateRoute({ method, path, req, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				if (await handlePlatformCatalogRoute({ method, path, req, send, sameOrigin, deps })) return;
				if (await handleExtPlatformsRoute({ method, path, req, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				if (await handlePersonaRoute({ method, path, req, send, readBody: readBodyLogged, sameOrigin, deps })) return;
				// ── 定时任务（#190）：面板上排的自动化任务（建 / 删只在面板，AI 那边只能看和改）──
				if (await handleScheduledTaskRoute({ method, path, req, send, readBody: readBodyLogged, sameOrigin, deps })) return;

				// ── 桌面宠物 v1 互通：上下文（人格 / 画像 / 主人关系 / 最近记忆）──
				if (method === 'GET' && path === '/life/context') {
					if (!lifeAuthed(req, getConfig)) return send(401, { ok: false, error: 'unauthorized' });
					const nowVirtual = clock.now();
					const personaRaw = typeof persona === 'function' ? persona() : (persona ?? {});
					const master = ensureMasterPerson(db, nowVirtual);
					const profile = getProfile(db, 'user:master');
					const memories = db.prepare(`
						SELECT id, content, kind, keywords, importance, emotion, evidence, created_at, updated_at, source_session
						FROM memory
						WHERE character_id = 'feiyu' AND owner_id = 'user:master' AND status = 'active' AND valid_to IS NULL AND (expires_at IS NULL OR expires_at > ?)
						ORDER BY created_at DESC LIMIT 8
					`).all(nowVirtual).map((m) => ({
						id: m.id, content: m.content, kind: m.kind, keywords: m.keywords,
						importance: m.importance, emotion: m.emotion, evidence: m.evidence ?? '',
						createdAt: m.created_at, updatedAt: m.updated_at, sourceSession: m.source_session
					}));
					return send(200, {
						ok: true, apiVersion: 1,
						persona: {
							name: personaRaw.name ?? 'feiyu',
							anchor: personaRaw.anchor ?? '',
							routine: personaRaw.routine ?? '',
							brief: String(personaRaw.staticText ?? personaRaw.brief ?? '').trim().slice(0, 300)
						},
						profile: profile?.text ?? null,
						memories,
						master: {
							ownerId: 'user:master',
							displayName: master.display_name ?? '主人',
							relationStage: master.relation_stage ?? 'close',
							interactionCount: master.interaction_count ?? 0
						},
						lastInteractionVirtualAt: life.lastAnyInteractionVirtualMs ?? null,
						lastInteractionAt: life.lastAnyInteractionVirtualMs ?? null, // 兼容旧桌宠端，同 lastInteractionVirtualAt（虚拟钟，勿与 Date.now() 对表）
						lastInteractionRealAt: life.lastAnyInteractionRealMs ?? null
					});
				}

				// ── 桌面宠物 v1 互通：互动回传（点击 / 拖拽 / 聊天 / 语音 / 唤醒）──
				if (method === 'POST' && path === '/life/interaction') {
					if (!sameOrigin(req)) return send(403, { ok: false, reason: 'forbidden' });
					if (!lifeAuthed(req, getConfig)) return send(401, { ok: false, error: 'unauthorized' });
					let body;
					try { body = JSON.parse(await readBody(req, logger) || '{}'); } catch { return send(400, { ok: false, reason: 'invalid-json' }); }
					const type = String(body.type ?? '');
					if (!['click', 'drag', 'chat', 'voice', 'wake'].includes(type)) return send(400, { ok: false, reason: 'bad-request' });
					const text = String(body.text ?? '').trim().slice(0, 500);
					const petId = String(body.petId ?? '').slice(0, 80);
					const nowVirtual = clock.now();
					ensureMasterPerson(db, nowVirtual);
					life.noteInteraction('user:master');
					const isConversational = type === 'chat' || type === 'voice';
					db.prepare(isConversational
						? "UPDATE person SET interaction_count = interaction_count + 1, last_seen_at = ? WHERE canonical_id = 'master'"
						: "UPDATE person SET last_seen_at = ? WHERE canonical_id = 'master'"
					).run(nowVirtual);
					let memoryId = null;
					if ((type === 'chat' || type === 'voice') && text !== '') {
						memoryId = insertMemory(db, worker, {
							ownerId: 'user:master', channel: 'dsh', channelId: 'desktop-pet',
							kind: 'episode', content: text,
							importance: 1, emotion: 0,
							sourceSession: 'desktop-pet',
							evidence: type === 'voice' ? '桌面语音输入' : '桌面宠物对话',
							private: false
						}, nowVirtual);
					} else {
						setKv(db, 'desktop.lastInteraction', { type, petId, at: nowVirtual });
					}
					return send(200, { ok: true, apiVersion: 1, interaction: { type, petId, at: nowVirtual, memoryId } });
				}

				// ── 桌面宠物互通令牌管理：generate 当次返回一次明文（要复制给桌宠端），其余一律 masked ──
				if (method === 'POST' && path === '/desktop/pet-token') {
					if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
					let body;
					try { body = JSON.parse(await readBody(req, logger) || '{}'); } catch { return send(400, { ok: false, error: 'invalid-json' }); }
					const action = String(body.action ?? '');
					if (action !== 'generate' && action !== 'revoke') return send(400, { ok: false, error: 'bad-request' });
					const tools = getConfig()?.tools ?? {};
					const desktopPetToken = action === 'generate' ? randomBytes(24).toString('base64url') : '';
					saveConfig({ tools: { ...tools, desktopPetToken } });
					const hasToken = desktopPetToken !== '';
					return send(200, { ok: true, hasToken, tokenMasked: maskKey(desktopPetToken), ...(action === 'generate' ? { token: desktopPetToken } : {}) });
				}

				return send(404, { ok: false, error: 'not found' });
			} catch (error) {
				if (error instanceof SyntaxError) {
					return send(400, { ok: false, error: '请求体 JSON 格式不正确' });
				}
				logger('error', `[fish-soul] 路由异常：${String(error instanceof Error ? error.message : error)}`);
				return send(200, { ok: false, error: String(error instanceof Error ? error.message : error) });
			}
	};

	// 有闸门（apply 一开始就挂好的前缀路由）就把真正的处理器交给它；没有就按老办法自己挂。
	if (deps.gate) deps.gate.ready(handler);
	else ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, auth: webServerAuth, handler }), 'dsh-fish-soul: api');
}

/**
 * 启动闸门：apply 第一行就把 /api/plugins/fish-soul 前缀路由挂上。
 * 初始化没走完时回 503 + 当前步骤；中途失败回 503 + 失败的步骤和原因；走完后转给真正的处理器。
 * 这样设置页 404 只意味着"插件根本没加载"，503 意味着"加载了但卡在 / 挂在某一步"。
 */
export function mountApiGate(ctx, log = () => {}) {
	const state = { phase: 'starting', step: null, index: 0, total: 0, error: null, handler: null };
	ctx.effect(() => ctx.webServer.register({
		kind: 'prefix',
		path: API_PREFIX,
		auth: webServerAuth,
		handler: async (req, res) => {
			if (state.handler) return state.handler(req, res);
			res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '2' });
			res.end(JSON.stringify({
				ok: false,
				starting: state.phase === 'starting',
				failed: state.phase === 'failed',
				step: state.step, stepIndex: state.index, stepTotal: state.total,
				error: state.error ?? (state.phase === 'starting' ? '插件还在启动' : null)
			}));
		}
	}), 'dsh-fish-soul: api');
	log('info', `[fish-soul] 启动闸门已挂：${API_PREFIX}（初始化完成前回 503）`);
	return {
		get state() { return { ...state, handler: undefined }; },
		setTotal(n) { state.total = n; },
		step(name) { state.index += 1; state.step = name; },
		ready(handler) { state.handler = handler; state.phase = 'ready'; },
		fail(error) {
			// 路由已经交出去了（挂路由之后的步骤失败，比如注册工具）：设置页照常能用，只记下来，不把整页打回 503
			if (state.phase === 'ready') {
				state.lateError = String(error instanceof Error ? error.message : error);
				return;
			}
			state.phase = 'failed';
			state.error = String(error instanceof Error ? error.message : error);
			state.handler = null;
		}
	};
}

/**
 * 人格卡 + 瞬态上下文：**只挂在我们自己的 agent 上**，在 `agents.create/resume` 的 `setup(agentCtx)` 里调。
 *
 * 宿主文档的 seam 就是这样：`agent.ctx` 上的注册只对该 agent 生效、随 agent 释放自动摘掉，
 * 而同名的 scoped 段还会遮蔽全局段（真实宿主 rc.6 已用 probe-per-agent.mjs 验过）。
 * 以前挂在插件的全局 `ctx.systemPrompt` 上，靠 `injectsFor` 回调返回空串来兜，结果宿主里**所有**
 * 会话的每次组装都要先跑一遍这个判断，人格段也真的漏进过用户的技术对话（#40）。
 * 现在不注册全局段 = 别的会话的组装根本看不到我们这两块（#41 的架构方案，按 setup 时序重做）。
 */
export function registerAgentSections(agentCtx, deps) {
	// 兼容旧的布尔调用（true 按受限处理）；index.js 明确传两个维度，不混用。
	const { personaText, rulesText = null, buildContextBlock, log } = deps;
	const suppressHostContext = typeof deps.suppressHostContext === 'object' && deps.suppressHostContext !== null
		? { configured: deps.suppressHostContext.configured === true, restricted: deps.suppressHostContext.restricted === true }
		: { configured: false, restricted: deps.suppressHostContext === true };

	// 人格卡静态注入（KV Cache 前缀）。order 排在宿主自有段（~10200）之后。
	try {
		agentCtx.effect(() => agentCtx.systemPrompt.section({
			name: 'fish-soul-persona',
			order: 89000,
			interpolate: false,
			text: () => (typeof personaText === 'function' ? personaText() : personaText)
		}), 'dsh-fish-soul: persona section');
	} catch (error) {
		log('error', `[fish-soul] persona section 挂不上：${String(error instanceof Error ? error.message : error)}`);
	}

	// 静态行为规则与防串台约束放进 section，避免进入每轮可变的 runtime context
	if (rulesText) {
		try {
			agentCtx.effect(() => agentCtx.systemPrompt.section({
				name: 'fish-soul-rules',
				order: 89100,
				interpolate: false,
				text: (arg) => (typeof rulesText === 'function' ? rulesText(arg) : rulesText)
			}), 'dsh-fish-soul: rules section');
		} catch (error) {
			log('error', `[fish-soul] rules section 挂不上：${String(error instanceof Error ? error.message : error)}`);
		}
	}

	// 屏蔽宿主默认瞬态段，防止无变化的宿主环境/时间文本反复触发 system-reminder 追加
	if (suppressHostContext.restricted && typeof agentCtx?.systemPrompt?.suppressRuntimeContext === 'function') {
		try {
			agentCtx.effect(() => agentCtx.systemPrompt.suppressRuntimeContext(), 'dsh-fish-soul: suppress host runtime context');
		} catch (error) {
			log('error', `[fish-soul] suppressRuntimeContext 挂不上：${String(error instanceof Error ? error.message : error)}`);
		}
	}

	registerHostTimeFilter(agentCtx, suppressHostContext.configured, log);	// 瞬态上下文（此刻状态 + Top5 记忆 + 群摘要），每轮由宿主按需取 text()
	try {
		agentCtx.effect(() => agentCtx.systemPrompt.context({
			name: 'fish-soul',
			order: 900,
			interpolate: false,
			required: true,
			text: (arg) => buildContextBlock(arg)
		}), 'dsh-fish-soul: transient context');
	} catch (error) {
		log('error', `[fish-soul] context 挂不上：${String(error instanceof Error ? error.message : error)}`);
	}
}

/**
 * 全局钩子（与具体 agent 无关的那部分）：
 *  - 互动登记：`agent/inbox/inserted` 事件，payload 是 `{ agent, message }`
 *    （message.content 是块数组、message.source 是来源）。
 *
 * 人格卡 / 瞬态块的注入不在这里 —— 那是 per-agent 的，见 {@link registerAgentSections}。
 * 注意：别的插件把 QQ 消息转发进它自己建的普通会话时，那个会话不经过我们的 create/resume，
 * 要等 inbox 事件里认出 QQ 身份后，用 `payload.agent.ctx` 补挂（同样是 per-agent，不碰全局）。
 */
export function registerAgentHooks(ctx, deps) {
	const { noteInteraction, log } = deps;

	// 互动登记：agent/inbox/inserted（宿主实测事件，非每轮都有，收到即记）
	try {
		ctx.on('agent/inbox/inserted', (payload) => {
			try { noteInteraction(payload); } catch { /* 单条失败不影响会话 */ }
		});
	} catch (error) {
		log('error', `[fish-soul] inbox 监听挂不上：${String(error instanceof Error ? error.message : error)}`);
	}
}

/** 构造静态规则块：锚点、说话方式、通道回复规则、防带跑、联网声明（缓存于 section，避免放进易变 runtime context）。 */
export function buildStaticRulesBlock({
	agentId = '', channelId = '', sessions, gateway, personaVersion, persona,
	currentConfig, groupList, webToolsReady, webConfig, hostWebAvailable, hasWebTools, webToolName, staticRulesCache
}) {
	const sid = String(agentId ?? '');
	const se = sid ? sessions.get(sid) : undefined;
	const activeCh = se?.replyChannel || se?.channelId || gateway?.turns?.get(sid)?.replyChannel || gateway?.turns?.get(sid)?.channelId || channelId;
	const ch = sessionChannelOf(activeCh);
	const desktopTurn = se?.desktop === true;
	const isQq = ch === 'qq-group' || ch === 'qq-private';
	const isBili = ch === 'bili-private';
	const isDouyin = ch === 'douyin-private' || ch === 'douyin-group';
	const inGroup = isGroupSessionChannel(ch);
	const outFilterEnabled = behaviorConfig(currentConfig.behavior).outFilter.enabled;
	const webOk = webToolsReady();
	const webKnown = webConfig().enabled || (webConfig().provider === 'host' ? hostWebAvailable() : hasWebTools());
	const wName = webToolName();
	const shareCard = currentConfig.douyin?.shareCard === true;
	const hasGroupList = Boolean(groupList);
	const key = JSON.stringify([personaVersion, persona.name, persona.anchor, persona.postHistory, ch, desktopTurn, outFilterEnabled, hasGroupList, webOk, webKnown, wName, shareCard]);
	const hit = staticRulesCache.get(key);
	if (hit !== undefined) return hit;

	const lines = [];
	if (persona.anchor) lines.push(`[记住你是谁] 你是${persona.name}：${persona.anchor}。保持自己的性格和口吻，别说自己是 AI / 模型 / 助手。`);
	if (outFilterEnabled && ch !== 'dsh') {
		lines.push(SPEECH_STYLE_LINE);
	}
	if (isQq && !desktopTurn) {
		lines.push('[QQ 回复规则] 你的最后一条回复会原样发到 QQ' +
			(ch === 'qq-group'
				? '群里（群消息格式是"昵称：内容"，你回的时候直接说、前面别加自己的名字；记的是谁的事，remember 时 speaker 就填谁的署名）'
				: '私聊') +
			'；空一行会拆成多条消息；发图写 ![说明](相对路径)；不想接话就只输出 [不回]。');
	}
	if ((isBili || isDouyin) && !desktopTurn) {
		lines.push(isBili
			? '[B站私信回复规则] 你的最后一条回复会原样发到 B站私信；空一行会拆成多条消息；不想接话就只输出 [不回]。'
			: (ch === 'douyin-group'
				? '[抖音群聊回复规则] 你的最后一条回复会原样发到这个抖音群里（群消息格式是"昵称：内容"，你回的时候直接说、前面别加自己的名字；记的是谁的事，remember 时 speaker 就填谁的署名）；空一行会拆成多条消息；不想接话就只输出 [不回]。'
				: '[抖音私信回复规则] 你的最后一条回复会原样发到抖音私信；空一行会拆成多条消息；' +
					(shareCard ? '分享视频时把链接单独放一段、感受和链接之间空一行（整段只有链接才会变成原生卡片）；' : '') +
					'不想接话就只输出 [不回]。'));
	}
	if (isQq || isBili || isDouyin) {
		// #263：与 index.js 共用同一份可覆盖提示词，两边别再各写一遍
		lines.push(promptOf('antiDrift') +
			(inGroup ? promptOf('antiDriftGroup') : '') +
			(!inGroup && hasGroupList ? promptOf('antiDriftGroupList') : ''));
		if (webOk) {
			lines.push(renderPrompt('webAvailable', { tool: wName }));
		} else if (webKnown) {
			lines.push(promptOf('webUnavailable'));
		}
	}
	if (persona.postHistory !== '' && !String(persona.postHistory).includes('{{user}}')) {
		lines.push(applyMacros(persona.postHistory, { charName: persona.name, userName: '对方' }));
	}
	const res = lines.join('\n');
	if (staticRulesCache.size > 64) staticRulesCache.clear();
	staticRulesCache.set(key, res);
	return res;
}

/** 记忆召回格式化与预算截断（从 lib/index.js 拆出以保持启动文件 < 1500 行）。 */
export function buildMemoryLines({ db, clock, retrievalCfg, reinforce, storage, memoryLabel }, ownerId, query, vec, budget, used = null, { excludePrivate = false, skip = null, channelId } = {}) {
	const out = [];
	try {
		const now = clock.now();
		const memories = recallSync({ db, clock, config: retrievalCfg(), characterId: 'feiyu', ownerId, query, vec, excludePrivate, excludeIds: skip, channelId });
		let spent = 0;
		let truncated = false;
		const ids = [];
		for (const m of memories) {
			let line;
			try { line = memoryLabel(m, now); } catch { line = `- ${String(m.content ?? '').slice(0, 160)}`; }
			spent += line.length;
			if (spent > budget) { truncated = true; spent -= line.length; continue; }
			out.push(line);
			ids.push(m.id);
			skip?.add(m.id);
			used?.push(`#${m.id} ${m.content.slice(0, 40)}`);
		}
		reinforce(db, ids, now);
		storage.noteBudget(spent, budget, truncated);
	} catch { /* fail-open */ }
	return out;
}

/** 最近的聊天小结（kind='episode'），每条裁到 120 字以内。 */
export function buildEpisodeLines(db, ownerId, n, now, shown) {
	return db.prepare(`
		SELECT id, content, created_at FROM memory WHERE character_id = 'feiyu' AND owner_id = ? AND kind = 'episode' AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
		ORDER BY created_at DESC LIMIT ?
	`).all(ownerId, now, n).reverse().map((e) => { shown.add(e.id); return `- （${relTime(e.created_at, now)}）${String(e.content ?? '').slice(0, 120)}`; });
}

/** 关系 / 好感 / 情绪 / 印象行。 */
export function buildPersonLines(db, currentConfig, persona, sp, now, inGroup = false) {
	const out = [];
	const p = db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(sp.ownerId.replace(/^user:/, ''));
	if (!p) return out;
	const stage = p.relation_stage ?? 'stranger';
	const isMaster = p.canonical_id === 'master';
	out.push(`[和 ${sp.displayName} 的关系] ${isMaster ? '主人，' : ''}${STAGE_LABEL[stage] ?? stage}（好感 ${Math.round(effectiveAffinity(p, now))}/100）：${stageStyle(stage, currentConfig.relationship?.styles)}`);
	const gap = p.prev_seen_at ? now - p.prev_seen_at : 0;
	if (gap >= 7 * 86_400_000 && now - p.last_seen_at < 6 * 3600_000) out.push(`[好久没聊] 上次和 ${sp.displayName} 聊是 ${relTime(p.prev_seen_at, now)}，可以自然地提一句${persona.moods?.好久不见 ? `；你一般会这样：${persona.moods.好久不见}` : ''}`);
	const mood = getMood(db, sp.ownerId, now);
	if (mood) out.push(`[你现在对 ${sp.displayName} 的情绪] ${mood.label}${mood.reason && !inGroup ? `（${mood.reason}）` : ''}，` +
		(sp.moodFresh ? '刚有的，这轮可以自然地流露一次' : '已经表现过了，别再提，只体现在语气里'));
	// #492：profile.text 是跨会话汇总的（Dream 按人汇总所有会话的记忆），群聊不注入，免得把私聊内容带进群；私聊照常。
	const profile = inGroup ? null : getProfile(db, sp.ownerId);
	if (profile !== null) out.push(`[你对 ${sp.displayName} 的了解] ${profile.text.slice(0, 300)}`);
	if (!inGroup) {
		const profileLen = profile !== null ? profile.text.slice(0, 300).length : 0;
		const budget = Math.max(0, Math.min(240, 400 - profileLen));
		if (budget > 0) {
			const mental = formatMentalModelLines(db, sp.ownerId, { maxChars: budget, inGroup: false });
			if (mental.length > 0) out.push(`[你对 ${sp.displayName} 的印象与判断] ${mental.join('；')}`);
		}
	}
	return out;
}

/** 格式化跨平台刚说过的话（每条 <=120 字，总长 <=400 字）。 */
export function formatCrossChannelLines(elsewhere, platformLabelOf) {
	const crossLines = [];
	let spent = 0;
	for (const one of elsewhere.slice(0, 2)) {
		const items = [];
		for (const l of one.lines) {
			const item = `- ${String(l ?? '').slice(0, 120)}`;
			if (spent + item.length > 400) break;
			items.push(item);
			spent += item.length;
		}
		if (items.length > 0) crossLines.push(`（${platformLabelOf(one.channelId)}）`, ...items);
	}
	return crossLines;
}

/** 格式化本群近期（最多 3 条，单条 <=150 字，总长 <=400 字）。 */
export function formatGroupRecentLines(recent) {
	const out = [];
	let spent = 0;
	for (const r of recent.slice(0, 3)) {
		const line = `- ${String(r.content ?? '').slice(0, 150)}`;
		if (out.length > 0 && spent + line.length > 400) break;
		out.push(line);
		spent += line.length;
	}
	return out;
}
