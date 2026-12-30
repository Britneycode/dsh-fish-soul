/**
 * gateway-behavior.js —— v0.9 网关的"习惯"部分（混入 ChatGateway.prototype）：
 * 心情 → 回复快慢 / 插话 / 表情包和语音、去 AI 味、展开合并转发、群里冷热、戳回去 / 表情回应 / 正在输入、
 * 按聊天选模型、每轮判断心情。所有 OneBot 扩展接口都是"试一下"：不支持就记住、以后不再调。
 */
import { normalizeVoiceParagraphs, behaviorConfig, moodProfile, firstDelayMs, deAi, detectRewriteReasons, rewriteAiText, softenPunctuation, splitChat, QQ_MAX_PARAGRAPHS, QQ_GROUP_MAX_PARAGRAPHS, stripSelfName, stripModelTags, extractFinalAnswer, dedupeParagraphs, splitLongParagraphs, forwardLines, GroupHeat, resolveChatModel, FORWARD_MARK, NEUTRAL_MOOD } from './behavior.js';
import { normalizeReasoningEfforts } from './llm.js';
import { service, platformOf } from './gateway-util.js';

/** 表情回应用的 QQ 表情 id：赞 / OK / 微笑；开心时爱心 / 笑哭；难过时流泪；生气时不回应 */
const REACT_IDS = { '': ['76', '124', '14'], 开心: ['66', '76', '182'], 感动: ['66'], 想念: ['66'], 担心: ['76'], 委屈: ['5'], 失落: ['5'] };

export const behaviorMethods = {
	behavior() {
		return behaviorConfig(this.getConfig?.()?.behavior);
	},

	/** 她现在（对这个人）的状态 → 行为倍率；没开"心情影响行为"或者拿不到就是 1。 */
	moodOf(person) {
		if (!this.behavior().moodAffects) return NEUTRAL_MOOD;
		try { return this.soul.moodFor?.(person ?? null) ?? NEUTRAL_MOOD; } catch { return NEUTRAL_MOOD; }
	},

	sleep(ms) {
		return ms > 0 ? new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }) : Promise.resolve();
	},

	heatTracker() {
		this._heat ??= new GroupHeat();
		return this._heat;
	},

	heatOf(channelId) {
		const cfg = this.behavior().heat;
		if (!cfg.enabled) return { state: 'off', label: '', factor: 1, count: 0, speakers: 0 };
		return this.heatTracker().state(channelId, cfg, this.lastSpoke.get(channelId) ?? 0);
	},

	/** 调一个可能不支持的 OneBot 扩展接口；明确不支持的记住，以后不再调。 */
	async tryCall(action, params) {
		this._unsupported ??= new Set();
		if (typeof this.channel.call !== 'function' || !this.channel.connected || this._unsupported.has(action)) return false;
		try {
			await this.channel.call(action, params, 8000);
			return true;
		} catch (error) {
			if (/1404|不支持|not ?(found|support)|unknown|未知|不存在/i.test(String(error instanceof Error ? error.message : error))) this._unsupported.add(action);
			return false;
		}
	},

	/**
	 * 合并转发：取一层内容拼进正文（限条数）；取不到就保持"暂时看不了"。
	 * #540：图段一起提出来并按【图N】编号；能下到字节就解出 url 并进 m.images（走正常入站图链路）。
	 */
	async expandForwards(m) {
		const cfg = this.behavior().forward;
		if (!cfg.enabled || !Array.isArray(m.forwards) || m.forwards.length === 0) return;
		m.images ??= [];
		for (const f of m.forwards.slice(0, 2)) {
			let data = f.content;
			if (!data && f.id && typeof this.channel.call === 'function' && this.channel.connected) {
				try { data = await this.channel.call('get_forward_msg', { message_id: f.id, id: f.id }, 8000); } catch { data = null; }
			}
			const room = Math.max(0, 4 - m.images.length);
			const { lines, images } = data ? forwardLines(data, { maxLines: cfg.maxLines, maxImages: room, imgBase: m.images.length }) : { lines: [], images: [] };
			if (lines.length === 0 || !m.text.includes(FORWARD_MARK)) continue;
			m.images.push(...images);
			// #499：函数式替换，转发正文里的 $& / $' / $$ 不能被 String.replace 当模板解释
			m.text = m.text.replace(FORWARD_MARK, () => `【合并转发（${lines.length} 条）：\n${lines.join('\n')}\n】`);
		}
	},

	/** 被戳了：按概率戳回去（群里 / 私聊）。 */
	async pokeBack(groupId, userId) {
		const cfg = this.behavior().interactions;
		if (!cfg.pokeBack || this.random() >= cfg.pokeBackChance) return false;
		const uid = Number(userId);
		const calls = groupId !== null
			? [['send_poke', { group_id: Number(groupId), user_id: uid }], ['group_poke', { group_id: Number(groupId), user_id: uid }]]
			: [['send_poke', { user_id: uid }], ['friend_poke', { user_id: uid }]];
		for (const [action, params] of calls) {
			if (await this.tryCall(action, params)) {
				this.note('poke', { channelId: groupId !== null ? `group:${groupId}` : `private:${userId}`, reason: '戳了回去' });
				return true;
			}
		}
		return false;
	},

	/** 群里叫她的那条：按概率点个表情回应（生气的时候不点）。 */
	async reactTo(m, person) {
		const cfg = this.behavior().interactions;
		if (!cfg.react || m.chatType !== 'group' || !/^\d+$/.test(String(m.messageId)) || this.random() >= cfg.reactChance) return false;
		const ids = REACT_IDS[this.moodOf(person).mood] ?? null;
		if (!ids) return false;
		const emoji = ids[Math.floor(this.random() * ids.length) % ids.length];
		const ok = await this.tryCall('set_msg_emoji_like', { message_id: Number(m.messageId), emoji_id: emoji });
		if (ok) this.note('react', { channelId: m.channelId, who: m.nickname, text: m.text, reason: `点了个表情回应（${emoji}）` });
		return ok;
	},

	/** QQ 私聊：显示"对方正在输入"（支持的实现才有）。 */
	typing(m) {
		if (!this.behavior().interactions.typing || m.chatType !== 'private' || m.channel !== 'qq') return;
		void this.tryCall('set_input_status', { user_id: Number(m.userId), event_type: 1 }).catch(() => {});
	},

	/** 这个聊天用哪个模型（设置页「模型 · 聊天用哪个模型」）；null = 跟 DSH 默认。 */
	chatModelFor(channelId, { checkInvalid = true } = {}) {
		let ids = [];
		try { ids = (service(this.ctx, 'llm')?.listProviders?.() ?? []).map((p) => String(p.id ?? p.name)); } catch { ids = []; }
		const sel = resolveChatModel(this.getConfig().chatModels, channelId, {
			known: (p) => ids.length === 0 || ids.includes(p),
			hostDefault: this.modelSelection?.() ?? null
		});
		if (sel === null) return null;
		const effort = typeof sel.reasoningEffort === 'string' && sel.reasoningEffort !== ''
			&& (!checkInvalid || !this._invalidEfforts?.has(`${sel.provider}\u0000${sel.model}\u0000${sel.reasoningEffort}`))
			? sel.reasoningEffort
			: '';
		return {
			provider: sel.provider,
			model: sel.model,
			...(effort !== '' ? { reasoningEffort: effort } : {})
		};
	},

	/** 建 / 恢复会话前按宿主 resolveModelInfo 复核思考强度；不可用或不在声明列表里时省略，避免下发脏档位。 */
	async validatedChatModel(sel) {
		if (!sel || !sel.reasoningEffort) return sel;
		const llm = service(this.ctx, 'llm');
		if (typeof llm?.resolveModelInfo !== 'function') return sel;
		const key = `${sel.provider}\u0000${sel.model}\u0000${sel.reasoningEffort}`;
		this._invalidEfforts ??= new Set();
		const stripped = { provider: sel.provider, model: sel.model };
		let info;
		try { info = await llm.resolveModelInfo(sel.provider, sel.model); } catch { return this._invalidEfforts.has(key) ? stripped : sel; }
		if (!info || typeof info !== 'object') return this._invalidEfforts.has(key) ? stripped : sel;
		const efforts = normalizeReasoningEfforts(info?.reasoning?.efforts);
		if (efforts.some((e) => e.id === sel.reasoningEffort)) {
			this._invalidEfforts.delete(key);
			return sel;
		}
		this._invalidEfforts.add(key);
		return stripped;
	},

	/** 这一轮应该用的模型及其来源（null = 维持会话当前模型，不动）。 */
	desiredModelFor(agent, channelId) {
		const own = this.chatModelFor(channelId);
		if (own !== null) return { selection: own, isOverride: true };
		if (this._modelApplied?.has(agent?.id)) {
			const def = this.modelSelection?.() ?? null;
			return def !== null ? { selection: def, isOverride: false } : null;
		}
		return null;
	},

	/** 已经开着的会话：模型或思考强度和设置不一样就切过去（清掉设置后切回 DSH 默认）。 */
	applyChatModel(agent, channelId) {
		const m = agent?.model;
		if (!m || typeof m.select !== 'function') return;
		this._modelApplied ??= new Set();
		this._appliedEffort ??= new Map();
		const want = this.desiredModelFor(agent, channelId);
		if (want === null) {
			if (this.chatModelFor(channelId) === null) {
				this._modelApplied.delete(agent.id);
				this._appliedEffort.delete(agent.id);
			}
			return;
		}
		if (want.isOverride) this._modelApplied.add(agent.id);
		try {
			const cur = m.current?.();
			const curEffort = typeof cur?.reasoningEffort === 'string' && cur.reasoningEffort !== '' ? cur.reasoningEffort : undefined;
			const wantEffort = typeof want.selection.reasoningEffort === 'string' && want.selection.reasoningEffort !== '' ? want.selection.reasoningEffort : undefined;
			const effortMatches = wantEffort !== undefined
				? curEffort === wantEffort
				: (curEffort === undefined || !this._appliedEffort.has(agent.id));
			if (cur && cur.provider === want.selection.provider && cur.model === want.selection.model && effortMatches) {
				if (!want.isOverride) {
					this._modelApplied.delete(agent.id);
					this._appliedEffort.delete(agent.id);
				} else if (wantEffort !== undefined) {
					this._appliedEffort.set(agent.id, wantEffort);
				} else if (curEffort === undefined) {
					this._appliedEffort.delete(agent.id);
				}
				return;
			}
			const next = {
				provider: want.selection.provider,
				model: want.selection.model,
				...(wantEffort !== undefined ? { reasoningEffort: wantEffort } : {})
			};
			m.select(next);
			if (wantEffort !== undefined) this._appliedEffort.set(agent.id, wantEffort);
			else this._appliedEffort.delete(agent.id);
			// 切回默认时等 m.current() 真正变成目标模型再摘标记：换模型是异步闸门，临时失败时下一轮还能重试切回
			if (!want.isOverride && typeof m.current !== 'function') this._modelApplied.delete(agent.id);
			this.log('info', `[fish-soul] ${this.titleOf(channelId)} 换成模型 ${next.model}${wantEffort !== undefined ? `（思考 ${wantEffort}）` : ''}`);
		} catch (error) {
			this.log('warn', `[fish-soul] 切换模型失败：${String(error instanceof Error ? error.message : error)}`);
		}
	},

	/**
	 * 按会话的主通道换模型（#78 第 2 步）：共享会话里 B站 / 抖音 的消息不能让同一个会话的模型
	 * 来回切（切一次 KV cache 就废一次），一律以会话的主通道（QQ）为准。
	 */
	applyChatModelFor(agent, channelId) {
		this.applyChatModel(agent, this.ownerChannelOf(agent) || channelId);
	},

	/** 每轮判断心情（默认关，超时不等）。 */
	async judgeTurn(channelId, speakers) {
		if (!this.behavior().turnMood.enabled || typeof this.soul.judgeMood !== 'function') return;
		const jobs = speakers.filter((s) => s.person).slice(-2).map((s) => this.soul.judgeMood(s.person, s.displayName, s.text, channelId).catch(() => null));
		if (jobs.length > 0) await this.withTimeout(Promise.all(jobs), 6000);
	},

	consumeRewriteNudge(channelId) {
		const k = String(channelId ?? '');
		const v = this._rewriteNudge?.get(k) ?? '';
		if (v) this._rewriteNudge.delete(k);
		return v;
	},

	/** 高置信度命中才触发轻量口语改写（超时 / 失败 fail-open 退回原 deAi 结果）。 */
	async maybeRewriteOut(text, row) {
		if (String(text ?? '').trim() === '') return { text, rewritten: false, reasons: [] };
		const final = extractFinalAnswer(text);
		const emptyFinal = final.matched && final.body === '';
		if (final.matched && !emptyFinal) {
			text = final.body;
			this.note('filtered', { channelId: row.channel_id, title: row.title, text: '', reason: '剥除了 Final: 标记前的推理' });
		}
		const cfg = this.behavior().outFilter;
		if (!cfg.enabled || !cfg.rewrite) return { text: emptyFinal ? '' : text, rewritten: false, reasons: [] };
		const name = String(this.soul.personaName?.() ?? '').trim();
		const pre = stripSelfName(stripModelTags(normalizeVoiceParagraphs(text)).text, [name, '鱼', '小鱼', 'feiyu']);
		const maxChars = cfg.completeQq && platformOf(row.channel_id) === 'qq' ? Infinity : cfg.maxChars;
		const preDeAi = deAi(pre, { maxChars, extra: cfg.extra });
		const reasons = detectRewriteReasons(pre, preDeAi);
		if (emptyFinal && !reasons.includes('思考泄漏')) reasons.push('思考泄漏');
		if (reasons.length === 0) return { text, rewritten: false, reasons: [] };
		// 「思考泄漏」是分析过程混进正文，不是风格问题：改写失败时宁可不发，也不把分析发到群里。
		// 其他 reason（剧场腔 / 书面腔 / 列表）保持 fail-open，退回原结果。
		const leak = reasons.includes('思考泄漏');
		const rw = typeof this.rewriteLlm === 'function'
			? await rewriteAiText(pre, {
				callLlm: this.rewriteLlm, reasons,
				personaName: name || '鱼', anchor: String(this.soul.personaAnchor?.() ?? ''),
				maxChars: Number.isFinite(maxChars) ? maxChars : 300, extra: cfg.extra, timeoutMs: 12000
			})
			: null;
		if (!rw) {
			if (leak) {
				const hasLlm = typeof this.rewriteLlm === 'function';
				const cause = hasLlm ? '改写超时、抛错或返回空/超长' : '改写模型不可用';
				const textLen = emptyFinal ? 0 : [...pre].length;
				this.log?.('warn', `[fish-soul] ${row.channel_id} 疑似思考泄漏且${cause}（${reasons.join('、')}，len=${textLen}），已拦截不发`);
				this.diag?.add(`rewrite-leak-drop:${row.channel_id}`, {
					channelId: row.channel_id,
					reasons,
					textLen,
					emptyFinal,
					rewriteConfigured: hasLlm,
					hint: cause
				}, 'warn');
				this.note('filtered', { channelId: row.channel_id, title: row.title, text: emptyFinal ? '' : pre.slice(0, 120), reason: `疑似思考泄漏，改写失败（${cause}，len=${textLen}），这轮不发` });
				return { text: '', rewritten: false, reasons };
			}
			return { text, rewritten: false, reasons };
		}
		this._rewriteNudge ??= new Map();
		this._rewriteNudge.set(row.channel_id, reasons.join('、'));
		this.note('filtered', { channelId: row.channel_id, title: row.title, text: pre.slice(0, 120), reason: `去 AI 味改写（${reasons.join('、')}）` });
		return { text: rw.text, rewritten: true, reasons };
	},

	/** 发出去之前去 AI 味（+ 拆成几条）；整段都是套话就返回 ''（这轮不发）。 */
	cleanOut(text, row) {
		// #210：[语音] 段跟前文单换行粘着时提纯成独立段，下游按空行拆段才拆得开。
		text = normalizeVoiceParagraphs(text);
		// 模型模板标签（</tool_response> / <think> 之类）漏进正文：协议垃圾不是风格问题，
		// 不管开没开去 AI 味都先剥掉（v0.15.1 在 QQ 上真漏出去过）
		const tagged = stripModelTags(text);
		if (tagged.changed) {
			this.note('filtered', { channelId: row.channel_id, title: row.title, text: String(text ?? '').slice(0, 120), reason: '剥掉了漏进正文的模型模板标签' });
			text = tagged.text;
		}
		const final = extractFinalAnswer(text);
		if (final.matched) {
			text = final.body;
			this.note('filtered', { channelId: row.channel_id, title: row.title, text: '', reason: text === '' ? 'Final: 标记后没有正文，这轮不发' : '剥除了 Final: 标记前的推理' });
			if (text === '') return '';
		}
		// 自己的名字前缀（"鱼：…"）不管开没开去 AI 味都去掉
		const name = String(this.soul.personaName?.() ?? '').trim();
		text = stripSelfName(text, [name, '鱼', '小鱼', 'feiyu']);
		// 同一轮里整段复读（模型退化时会把草稿重复两三遍全发出来）：只留第一份
		const dd = dedupeParagraphs(text);
		// #306：段内整句折叠（folded）也算复读命中 —— 纯段内复读没有跨段重复（dropped=0），
		// 只看 dropped 会把折叠结果丢掉、原文照发，Fix 3 在生产路径上就死了。
		if (dd.dropped > 0 || dd.folded > 0) {
			const parts = [];
			if (dd.dropped > 0) parts.push(`去掉了重复的 ${dd.dropped} 段`);
			if (dd.folded > 0) parts.push(`折叠了 ${dd.folded} 段内整句复读`);
			this.note('filtered', { channelId: row.channel_id, title: row.title, text: text.slice(0, 120), reason: `模型复读，${parts.join('，')}` });
			text = dd.text;
		}
		const cfg = this.behavior().outFilter;
		let out = text;
		if (cfg.enabled && String(out ?? '').trim() !== '') {
			// 可选只对 QQ 取消总长度截断；其他风格过滤和原有发送上限仍生效。
			const maxChars = cfg.completeQq && platformOf(row.channel_id) === 'qq' ? Infinity : cfg.maxChars;
			const r = deAi(out, { maxChars, extra: cfg.extra });
			const changes = [...r.changes];
			out = r.text;
			// 一段好几句就拆成几条、去掉句尾的句号（单独的开关）
			if (cfg.split && out.trim() !== '') {
				// #269：QQ 单聊放宽到 8，群聊仍是 5（群里多人语境，8 条会把别人的话淹掉）。
				// 私信（B站 / 抖音）走 splitChat 默认 5（`dmParagraphs` 也是 5），行为不变。
				// ⚠️ 不按 `completeQq` 分支：那个开关的语义是「内容不按字数截短」（见设置页文案），
				//    并不表示「别拆条」—— 实测 completeQq 开着时 splitChat 照样会拆，
				//    所以按它来关掉放宽会让开这个开关的用户 #269 原样还在。
				const qq = platformOf(row.channel_id) === 'qq';
				const maxTotal = qq ? (row.channel_id.startsWith('group:') ? QQ_GROUP_MAX_PARAGRAPHS : QQ_MAX_PARAGRAPHS) : undefined;
				const s = splitChat(out, { random: this.random, ...(maxTotal === undefined ? {} : { maxTotal }) });
				out = s.text;
				changes.push(...s.changes);
			}
			if (cfg.softPunct && out.trim() !== '') {
				const sp = softenPunctuation(out, { random: this.random });
				if (sp.changed) { out = sp.text; changes.push('标点柔化'); }
			}
			if (changes.length > 0) this.note('filtered', { channelId: row.channel_id, title: row.title, text, reason: `去 AI 味：${changes.join('、')}` });
		}
		// 分条保底：超长单段又没空行（模型偶尔这么写，到 QQ 上就是一堵长消息）→ 按空格拆开。
		// 排版问题不是风格问题，不管去 AI 味开没开都执行
		// #244：`completeQq`（QQ 群聊完整发送）时模型已经排好的段落不再按长度切，
		//   只把单换行归一成空行（发送端认空行）。否则「完整发送」会变成「拆成更多条」。
		const fs = splitLongParagraphs(out, { splitLength: !cfg.completeQq });
		if (fs.changed) {
			this.note('filtered', { channelId: row.channel_id, title: row.title, text: String(out).slice(0, 120), reason: `单段太长，按空格多拆了 ${fs.parts} 条` });
			out = fs.text;
		}
		return out;
	},

	/** 心情不好时：表情包按概率不发（只管 _stickers 里的），语音按概率改成打字。 */
	moodPick(profile, 图, row) {
		if (!(profile.sticker < 1)) return 图;
		return 图.filter((g) => {
			if (!/_stickers[\\/]/.test(String(g.value ?? '')) || this.random() < profile.sticker) return true;
			this.note('filtered', { channelId: row.channel_id, title: row.title, text: String(g.value), reason: `${profile.mood || profile.tone}，这张表情包没发` });
			return false;
		});
	},

	moodVoice(profile) {
		return !(profile.voice < 1) || this.random() < profile.voice;
	},

	firstDelay(profile) {
		return firstDelayMs(profile, this.random);
	}
};
