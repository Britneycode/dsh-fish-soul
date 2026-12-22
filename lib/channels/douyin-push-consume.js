/**
 * douyin-push-consume.js —— 抖音 WebSocket 推送路的消费逻辑（从 douyin.js 抽出）。
 *
 * 为什么单独成文件（2026-11-30）：
 *   `lib/channels/douyin.js` 有 < 1500 行硬约束（test/llm-budget-and-social-backoff.mjs
 *   的行数守卫）。#248 的快路径补丁把它顶到 1825 行，拆模块的成果被回退。
 *   快路径那一半去了 `douyin-fastpath.js`，推送消费这一簇来这里。
 *
 * 手法：注入 `ctx`（DouyinChannel 实例），`this` 全换成 `ctx` —— 语义一字未改。
 *   调用方保留同名方法做薄转发，所以既有的打桩点（测试替换 this.consumePushFrames 等）不变。
 *
 * 这一簇管的是**不丢消息**：帧里的消息直接入库；认不出昵称就先攒着（parkedPush），
 * 等轮询路学到昵称再补收，超时才真丢且留痕。
 */
import { sha1, pushFrameVerdict, matchConversationByPreviewDetailed } from './douyin-pure.js';
import { conversationIdentity, isGroupConversationId } from '../douyin-conversation.js';
import { getKv, setKv } from '../db.js';
import { capMap } from '../gateway-util.js';
import { drainPushFrames } from './vendor/douyin-bridge/douyin-dm.mjs';

/** 同一个丢弃原因最多多久喊一次（防刷屏；丢了多少仍记在 pushStats 里）。 */
export const PUSH_DROP_LOG_GAP_MS = 10 * 60_000;
/** 攒着的帧最多等多久（毫秒）——过了还学不到昵称才真丢。 */
const PARKED_TTL_MS = 10 * 60_000;
/** 攒着的会话数上限：超出丢最老的（同样记账）。 */
const PARKED_MAX_CONVS = 20;
/** 单个会话最多攒多少条：超出丢最老的。 */
const PARKED_MAX_MESSAGES = 50;

const errText = (error) => String(error instanceof Error ? error.message : error);

/**
 * 消费 WebSocket 推送帧里的新消息。
 *
 * 轮询路在「目标会话已经打开」时读不到数据（抖音不发新请求，CDP 无响应可取）。
 * 推送帧不依赖发请求，每条新消息都会推一帧。
 *
 * 🔴 入库只认**轮询游标里确认过**的昵称。DOM 预览反绑来的名字只记内存（TTL），
 *    不拿来入库 —— channel_id 按昵称拼，撞名会让同一条消息落两行。
 *    只有预览名字时**攒着**（parkedPush）等轮询路确认，不猜也不丢 —— 见 `parkPushFrame`。
 */
export async function consumePushFrames(ctx) {
	const browser = ctx.host?.browser;
	if (!browser || !Array.isArray(browser.events)) return;
	// 事件游标。真 Browser 用**单调序号**（`eventCursor()`，只增不减）——
	// 事件缓冲会裁剪头部、导航还会清空，长度 / indexOf 都会跟下标脱钩。
	//
	// ⚠️ 没有 `eventCursor` 的假 browser（测试手造的、只有 `events` 的）必须**原样**
	//    走老的 indexOf 语义，不能换成 `events.length`：老逻辑在「锚点事件被裁掉时
	//    indexOf 返回 -1 ⇒ 从头重扫」这个行为上有契约（`test/douyin-read-cache.mjs`
	//    的「裁剪后仍消费新推送、同一帧不重复消费」守着它）。换成长度就把这条打挂了。
	let since;
	if (typeof browser.eventCursor === 'function') {
		since = Number(ctx.pushCursor ?? 0);
		ctx.pushCursor = browser.eventCursor();
	} else {
		const previous = ctx.pushLastEvent ? browser.events.indexOf(ctx.pushLastEvent) : -1;
		since = previous + 1;
		ctx.pushLastEvent = browser.events.at(-1);
	}
	const frames = drainPushFrames(browser, since, ctx.selfSecUid ?? '');
	// droppedNoIdentity / droppedNoName 是「丢了多少」的账 —— 以前这两条
	// 是静默 continue，丢了什么都查不到，只能靠用户报「消息不回复」。
	// `parked` 是「先攒着等昵称」的条数，和「真丢了」分开记。
	ctx.pushStats = ctx.pushStats ?? {
		runs: 0, frames: 0, stored: 0,
		droppedNoIdentity: 0, droppedNoName: 0, parked: 0,
		// #336：群侧攒帧的账（缺群游标）。和私信的 droppedNoName 分开记。
		droppedNoGroupCursor: 0, parkedGroup: 0,
	};
	// 老进程里已存在的 pushStats 对象没有这两个键（?? 不重建）——补齐，免得下面 += 出 NaN。
	ctx.pushStats.droppedNoGroupCursor = ctx.pushStats.droppedNoGroupCursor ?? 0;
	ctx.pushStats.parkedGroup = ctx.pushStats.parkedGroup ?? 0;
	ctx.pushStats.runs++;
	ctx.pushStats.frames += frames.length;
	ctx.parkedPush = ctx.parkedPush ?? new Map();
	// #336：群帧攒着等游标。key 是 convId（群游标按 convId 反查，私信按 identity）。
	ctx.parkedGroupPush = ctx.parkedGroupPush ?? new Map();
	// uid → 昵称：从轮询路存的游标里反查
	const nameByIdentity = ctx.pushNames();
	// 不可信来源：推送路「预览反绑」来的昵称（内存 + TTL，不落库）。
	const hints = ctx.pushNameHints();
	// 「为什么没认出来」的原因表（撞名 / 零命中）—— park 的 warn 要写清。
	ctx.pushNameMissReason = ctx.pushNameMissReason ?? new Map();
	const groupCursors = ctx.pushGroupCursors();
	if (frames.length) await ctx.learnPushNames(frames, nameByIdentity, hints);
	for (const { convId, messages } of frames) {
		ctx.learnSelfUid(convId, messages);
		const selfIds = ctx.selfUids();
		if (!ctx.selfSecUid && selfIds.length > 0) {
			const mineMsg = messages.find((m) => selfIds.includes(String(m?.senderId ?? '').trim()) && m?.secUid);
			if (mineMsg) {
				ctx.selfSecUid = mineMsg.secUid;
				try { setKv(ctx.db, 'douyin.selfSecUid', mineMsg.secUid); } catch { /* 落盘失败不影响本轮：下次从消息里还能学到 */ }
			}
		}
		const tagged = ctx.selfSecUid
			? messages.map((m) => (m.fromMe == null && m.secUid ? { ...m, fromMe: m.secUid === ctx.selfSecUid } : m))
			: messages;
		if (isGroupConversationId(convId)) {
			const g = groupCursors.get(String(convId).trim());
			// #336：群游标只在轮询路读到那个群时才写。新群第一次来推送帧时还没游标，
			//    以前 `if (!g) continue` 直接静默丢 —— 丢了不写游标、下次推送还丢，死循环。
			//    跟私信侧 parked 对齐：先攒着（parkedGroupPush），轮询路读到这个群
			//    （群有未读/预览变化就会触发读）写了游标，下一轮 flush 补收。过期才真丢。
			if (!g) { parkGroupPushFrame(ctx, String(convId).trim(), tagged); continue; }
			try {
				ctx.storePushMessages({ name: g.name, convId, identity: '', messages: tagged, group: true, members: g.members });
			} catch (error) {
				ctx.log('warn', `[fish-soul] 抖音群推送帧入库失败：${errText(error)}`);
			}
			continue;
		}
		const identity = conversationIdentity(convId, selfIds);
		// 🔴 这两条以前是**静默 continue**：消息在入库之前就没了，
		//    连 unknown / gap 都进不去，日志和界面都看不见 ——
		//    表现就是「uid 和 convId 都解出来了，但就是不回复」。
		//    现在先问纯函数「这一帧能不能处理」，不能就留痕（节流）+ 记账。
		// 🔴 只有**可信**名字（轮询游标确认过）才能拿去入库。
		//    channel_id = `douyin:<昵称>`（面板按名字打开会话，不能改成 ID），
		//    用预览反绑来的名字入库 ⇒ 同一条消息按两个昵称落两行（用户报的症状）。
		//    convId + senderId 只能确认**身份**（userId，本来就从 convId 推出），
		//    给不了昵称 —— 帮不上这个忙，所以不可信名字一律先 park。
		const trustedName = nameByIdentity.get(identity) ?? '';
		const hintName = hints.get(identity) ?? '';
		const verdict = pushFrameVerdict({
			identity,
			name: identity === '' ? '' : trustedName,
			convId,
			selfUidCount: selfIds.length,
		});
		if (!verdict.ok) {
			// 🔴 缺可信昵称**不丢**：陌生人第一次发私信时这里必然缺（没有游标、
			//    DOM 里也可能还没渲染出那一行），丢了就永远收不到 —— 而轮询路
			//    恰恰要等「推送路认出来」才有昵称，两边互等 = 死锁。
			//    现在先攒着，轮询路读到那个会话（写出可信游标）就补入库。
			//    ⇒ 所以这条**不记在 droppedNoName 上**：攒着不是丢，
			//      真丢是「攒到过期还学不到」（见 flushParkedPush）。
			if (verdict.reason === 'noName') {
				const missReason = ctx.pushNameMissReason?.get(identity) ?? '';
				const why = hintName !== ''
					? `预览反绑名「${hintName}」不可信（可能撞名）`
					: missReason === 'ambiguous'
						? '预览撞名（多个会话的预览都命中）'
						: missReason === 'noHit'
							? '零命中（DOM 预览没认出来这一行）'
							: '零命中（轮询游标没有、DOM 预览也没认出来）';
				ctx.parkPushFrame(identity, convId, tagged, why);
				continue;
			}
			ctx.pushStats[verdict.stat] = (ctx.pushStats[verdict.stat] ?? 0) + 1;
			ctx.notePushDrop(verdict.reason, verdict.message);
			continue;
		}
		try {
			ctx.storePushMessages({ name: verdict.name, convId, identity, messages: tagged });
		} catch (error) {
			ctx.log('warn', `[fish-soul] 推送帧入库失败：${errText(error)}`);
		}
	}
	// 上一轮（或更早）攒下的：这一轮昵称学到了就补入库，学不到就等
	// （过 PARKED_TTL_MS 才真丢）。没有新帧也要跑 —— 昵称是轮询路学的。
	ctx.flushParkedPush(nameByIdentity, hints);
	// #336：群侧同理 —— 攒下的群帧，这一轮群游标学到了就补入库，过期真丢。
	flushParkedGroupPush(ctx, groupCursors);
	ctx.drainInbox().catch((e) => {
		const msg = errText(e);
		if (msg !== ctx.lastDrainError || Date.now() - (ctx.lastDrainErrorAt ?? 0) > 3600_000) {
			ctx.lastDrainError = msg; ctx.lastDrainErrorAt = Date.now();
			ctx.log('warn', `[fish-soul] 抖音收件队列异常（内层消息已单独记录）：${msg}`);
		}
	});
}

/**
 * 没有昵称映射时，用消息正文匹配会话列表的预览来补。
 * 只在确实缺映射时才碰页面，平时不读 DOM。
 *
 * 🔴 以前这里还要求 `messages.some(m => m.text)` —— 对方只发图片 / 表情 / 语音
 *    （帧里没有 text）时 `missing` 就是 false，兜底压根不触发，然后
 *    `!name` 把整帧丢掉。表现是「发文字能收到，发图片永远收不到」。
 *    现在只要有「不是我自己发的」消息就值得去补昵称。
 *
 * 🔴 也不再要求文本 >= 2 个字符：陌生人第一句话经常就是「在」「hi」，
 *    要求两个字等于把最常见的冷启动场景排除掉。歧义由
 *    `matchConversationByPreviewDetailed` 负责（唯一命中才算）。
 *
 * @param {Array<{convId: string, messages: Array<object>}>} frames
 * @param {Map<string,string>} nameByIdentity 可信来源（轮询游标确认过的昵称）
 * @param {Map<string,string>} hints 不可信来源（预览反绑来的昵称，内存 + TTL）
 */
export async function learnPushNames(ctx, frames, nameByIdentity, hints = new Map()) {
	const selfUids = ctx.selfUids();
	const missing = frames.filter(({ convId, messages }) => {
		const id = conversationIdentity(convId, selfUids);
		return id !== '' && !nameByIdentity.has(id) && !hints.has(id) && messages.some((m) => m.fromMe !== true);
	});
	if (!missing.length) return;
	let rows = [];
	try {
		// 直接读 DOM 里的会话列表，不走 dmList（那要开面板，轮询占用时会失败）。
		// 预览文本里有最后一条消息的内容，用它和帧里的文本匹配出昵称。
		rows = await ctx.host.browser.eval(`(() => {
			const items = [...document.querySelectorAll('[data-e2e="conversation-item"]')]
			return items.slice(0, 40).map((el) => {
				const lines = (el.innerText || '').trim().split('\\n').map((s) => s.trim()).filter(Boolean)
				return { name: lines[0] || '', preview: lines.slice(1).join(' ') }
			}).filter((r) => r.name)
		})()`).catch(() => []);
	} catch (error) {
		// 兜底失败要留痕：以前是静默吞掉，于是「昵称学不到」这件事
		// 在日志里完全没有痕迹，只能靠用户报「消息不回复」。
		ctx.notePushDrop('nameFallback', `推送路补昵称失败（${errText(error)}）——消息先攒着，等轮询路读到`);
		rows = [];
	}
	for (const { convId, messages } of missing) {
		const id = conversationIdentity(convId, selfUids);
		const texts = messages
			.filter((m) => m.fromMe !== true)
			.map((m) => String(m.text ?? '').trim())
			.filter((t) => t !== '');
		const hit = matchConversationByPreviewDetailed(Array.isArray(rows) ? rows : [], texts);
		if (hit.name === '') {
			// 🔴 认不出要分清两种：**撞名**（多行预览都命中）与**零命中**（一行都没命中）。
			//    撞名是「对话列表里有重名的人」，零命中是「这一行还没渲染出来 / 消息不在这」——
			//    park 的 warn 要写清原因，主人一看日志就知道该等还是该查。
			ctx.pushNameMissReason = ctx.pushNameMissReason ?? new Map();
			ctx.pushNameMissReason.set(id, hit.reason);
			capMap(ctx.pushNameMissReason, 500);
			continue;
		}
		const name = hit.name;
		// 认出来了（唯一命中）⇒ 忘掉之前「没认出来」的原因
		ctx.pushNameMissReason = ctx.pushNameMissReason ?? new Map();
		ctx.pushNameMissReason.delete(id);
		// 🔴 只记在内存里（带 TTL），**不落库**：预览反绑可能撞名，
		//    写进 `douyin.name.<identity>` 就是永久错绑，还会经游标固化成
		//    「一个会话 ID 被好几个昵称共用」⇒ 一条消息落多行。
		ctx.rememberPushName(id, name);
		hints.set(id, name);
	}
	// 兜底跑完了还是没补上：这条也要能看见（「跑了但没匹配上」同样是黑的）
	const stillMissing = missing.filter(({ convId }) => {
		const id = conversationIdentity(convId, selfUids);
		return !nameByIdentity.has(id) && !hints.has(id);
	}).length;
	if (stillMissing > 0) {
		ctx.notePushDrop('nameUnmatched', `推送路没匹配到昵称（${stillMissing} 个会话）——消息先攒着，轮询路读到会话就补上`);
	}
}

/**
 * 缺昵称的帧先攒起来，等昵称学到了一起入库。
 *
 * 为什么不能直接丢：陌生人第一次发私信时，推送路拿不到昵称（没有游标、DOM 也
 * 可能还没渲染那一行），而轮询路要靠「有变化 / 有未读」才会去读 —— 冷启动时
 * 两条路互为前提。攒着就把「丢」变成「晚」。
 *
 * 攒也有边界（`PARKED_TTL_MS` / `PARKED_MAX_CONVS` / `PARKED_MAX_MESSAGES`）：
 * 学不到昵称时不能无限占内存，超出上限的按「真丢」记账。
 *
 * @param {string} identity 会话身份（`douyin:<对端uid>`）
 * @param {string} convId
 * @param {Array<object>} messages 原始帧消息
 * @param {string} why park 的原因（写进 warn：预览反绑名不可信 / 撞名 / 零命中）
 */
export function parkPushFrame(ctx, identity, convId, messages, why = '缺可信昵称') {
	if (identity === '') return;
	const selfIds = new Set(ctx.selfUids());
	const peer = messages.filter((m) => m.fromMe !== true && !selfIds.has(String(m.senderId ?? '').trim()));
	if (!peer.length) return;
	const entry = ctx.parkedPush.get(identity);
	const merged = [...(entry?.messages ?? []), ...peer];
	const overflow = Math.max(0, merged.length - PARKED_MAX_MESSAGES);
	if (overflow > 0) ctx.pushStats.droppedNoName += overflow;
	const kept = merged.slice(-PARKED_MAX_MESSAGES);
	ctx.parkedPush.set(identity, { convId, messages: kept, at: Date.now() });
	ctx.pushStats.parked += peer.length;
	// 会话数上限：超出就丢最老的（同样记账，不悄悄消失）
	while (ctx.parkedPush.size > PARKED_MAX_CONVS) {
		const [oldestId, oldest] = [...ctx.parkedPush].sort((a, b) => a[1].at - b[1].at)[0];
		ctx.pushStats.droppedNoName += oldest.messages.length;
		ctx.parkedPush.delete(oldestId);
	}
	ctx.notePushDrop('noNameWaiting', `无法确定归属（identity=${identity}，原因：${why}）——先攒着 ${kept.length} 条，轮询路读到这个会话就补收`);
}

/**
 * 把攒下的帧过一遍：学到昵称的补入库，过期的真丢。
 *
 * 补入库时按游标的 `readAt` 去重：轮询路在这条消息之后读过这个会话，说明它
 * 已经在窗口里收过了，不能再收一遍（否则同一条消息会回两次）。
 *
 * 🔴 只有轮询游标确认过的可信名字才补入库。预览反绑来的名字（hints）不能用来
 *    补收 —— channel_id 按昵称拼，用它补收就是同一条消息落两行（MAJOR-3）。
 *
 * @param {Map<string,string>} nameByIdentity 可信来源（轮询游标确认过的昵称）
 * @param {Map<string,string>} _hints 不可信来源（保留接口兼容，补收路径不使用）
 */
export function flushParkedPush(ctx, nameByIdentity, _hints = new Map()) {
	if (!ctx.parkedPush?.size) return;
	const now = Date.now();
	for (const [identity, entry] of [...ctx.parkedPush]) {
		const name = nameByIdentity.get(identity) ?? '';
		if (name !== '') {
			const key = `douyin.conv.${sha1(name).slice(0, 16)}`;
			let readAt = 0;
			try { readAt = Number(getKv(ctx.db, key, null)?.readAt) || 0; } catch { readAt = 0; }
			try {
				ctx.storePushMessages({ name, convId: entry.convId, identity, messages: entry.messages, skipBefore: readAt });
			} catch (error) {
				ctx.log('warn', `[fish-soul] 推送帧补入库失败（下一轮再试）：${errText(error)}`);
				continue;
			}
			ctx.parkedPush.delete(identity);
			continue;
		}
		if (now - entry.at < PARKED_TTL_MS) continue;
		// 超时还是学不到昵称：真丢。留痕 + 记账（不能悄悄没）
		ctx.pushStats.droppedNoName += entry.messages.length;
		ctx.parkedPush.delete(identity);
		ctx.notePushDrop('noName', `推送帧缺可信昵称超时丢弃（identity=${identity}，${entry.messages.length} 条）——轮询路一直没读到这个会话，这些消息收不到了`);
	}
}

/**
 * #336：群推送帧缺游标时先攒着，等轮询路读到那个群（写出游标）再补收。
 *
 * 为什么攒而不是丢：群游标只在轮询路 `readConversation` 读到群时写，新群第一次
 * 来推送帧时必然没游标 —— 直接丢就「丢了不写游标、下次推送还丢」死循环。
 * 而轮询路会因为「群有未读 / 预览变化」去读这个群、写出游标，所以攒着能把
 * 「丢」变成「晚」。key 是 convId（群游标按 convId 反查，跟私信的 identity 不同）。
 *
 * 边界同私信 parked：TTL / 会话数 / 单会话条数，超出按「真丢」记账，不悄悄消失。
 */
function parkGroupPushFrame(ctx, convId, messages) {
	if (convId === '') return;
	const selfIds = new Set(ctx.selfUids());
	const peer = messages.filter((m) => m.fromMe !== true && !selfIds.has(String(m?.senderId ?? '').trim()));
	if (!peer.length) return;
	const entry = ctx.parkedGroupPush.get(convId);
	const merged = [...(entry?.messages ?? []), ...peer];
	const overflow = Math.max(0, merged.length - PARKED_MAX_MESSAGES);
	if (overflow > 0) ctx.pushStats.droppedNoGroupCursor += overflow;
	const kept = merged.slice(-PARKED_MAX_MESSAGES);
	ctx.parkedGroupPush.set(convId, { messages: kept, at: Date.now() });
	ctx.pushStats.parkedGroup += peer.length;
	while (ctx.parkedGroupPush.size > PARKED_MAX_CONVS) {
		const [oldestId, oldest] = [...ctx.parkedGroupPush].sort((a, b) => a[1].at - b[1].at)[0];
		ctx.pushStats.droppedNoGroupCursor += oldest.messages.length;
		ctx.parkedGroupPush.delete(oldestId);
	}
	ctx.notePushDrop('noGroupCursor', `群推送帧缺游标（convId=${convId}）——先攒着 ${kept.length} 条，轮询路读到这个群就补收`);
}

/**
 * #336：把攒下的群帧过一遍 —— 群游标学到的补入库，过期的真丢。
 * 补入库按游标 `readAt` 去重：轮询路在这条消息之后读过这个群，说明它已收过，不能重收。
 */
function flushParkedGroupPush(ctx, groupCursors) {
	if (!ctx.parkedGroupPush?.size) return;
	const now = Date.now();
	for (const [convId, entry] of [...ctx.parkedGroupPush]) {
		const g = groupCursors.get(convId);
		if (g) {
			let readAt = 0;
			try { readAt = Number(getKv(ctx.db, `douyin.conv.${sha1(g.name).slice(0, 16)}`, null)?.readAt) || 0; } catch { readAt = 0; }
			try {
				ctx.storePushMessages({ name: g.name, convId, identity: '', messages: entry.messages, group: true, members: g.members, skipBefore: readAt });
			} catch (error) {
				ctx.log('warn', `[fish-soul] 群推送帧补入库失败（下一轮再试）：${errText(error)}`);
				continue;
			}
			ctx.parkedGroupPush.delete(convId);
			continue;
		}
		if (now - entry.at < PARKED_TTL_MS) continue;
		// 超时还是没游标（轮询路始终没读到这个群）：真丢。留痕 + 记账。
		ctx.pushStats.droppedNoGroupCursor += entry.messages.length;
		ctx.parkedGroupPush.delete(convId);
		ctx.notePushDrop('noGroupCursor', `群推送帧缺游标超时丢弃（convId=${convId}，${entry.messages.length} 条）——轮询路一直没读到这个群，这些消息收不到了`);
	}
}

