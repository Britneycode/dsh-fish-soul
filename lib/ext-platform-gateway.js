/**
 * ext-platform-gateway.js —— ChatGateway 对 `ext:` 外部平台通道的入站与出站辅助逻辑。
 * 从 gateway.js 拆出，避免主网关突破 1500 行预算。
 */
import { readFileSync } from 'node:fs';
import { resolveOrCreateExternalPerson } from './db.js';
import { extChannelId, parseExtChannelId } from './ext-platform-bridge.js';
import { applyManualName, clampReplyWindow } from './gateway-util.js';
import { collapseOverflowParagraphs, QQ_MAX_PARAGRAPHS } from './behavior.js';
import { stripForSpeech } from './tts-text.js';
import { askedForVoice, UNHEARD } from './voice.js';
import { safeDownload } from './safe-download.js';

const VOICE_RE = /^\s*\[语音\]\s*/;

/** 外部平台入站消息 → 身份解析、语音转写、暂停/旧消息/主人命令处理与批处理派发。 */
export async function onExtMessage(gw, platformId, rawMsg) {
	if (gw.stopped || !rawMsg || typeof rawMsg !== 'object') return false;
	const adapter = gw.extPlatforms?.get(platformId);
	if (!adapter) return false;
	const chatType = rawMsg.chatType === 'group' ? 'group' : 'private';
	const userId = String(rawMsg.externalUserId ?? '').trim();
	const groupId = chatType === 'group' ? String(rawMsg.externalGroupId ?? '').trim() : '';
	const targetId = chatType === 'group' ? groupId : userId;
	if (!userId || !targetId) return false;
	let channelId;
	try { channelId = extChannelId(platformId, chatType, targetId); } catch { return false; }
	const messageId = String(rawMsg.messageId ?? '').trim();
	if (messageId !== '' && !gw.markSeen(`${channelId}#${messageId}`)) return false;

	const timeMs = Number.isFinite(Number(rawMsg.timeMs)) && Number(rawMsg.timeMs) > 0 ? Number(rawMsg.timeMs) : Date.now();
	const windowMin = clampReplyWindow(rawMsg.replyWindowMinutes ?? gw.qqConfig().replyWindowMinutes);
	const stale = Date.now() - timeMs > windowMin * 60_000;
	const isMaster = chatType === 'private' && rawMsg.isMaster === true;
	const person = resolveOrCreateExternalPerson(gw.db, {
		platform: platformId,
		externalId: userId,
		displayName: String(rawMsg.displayName ?? ''),
		isMaster,
		linkQqUin: String(rawMsg.linkQqUin ?? ''),
		now: gw.clock.now()
	});
	if (person === null) return false;
	if (rawMsg.replyContext && typeof rawMsg.replyContext === 'object') {
		gw.extReplyContext ??= new Map();
		gw.extReplyContext.set(channelId, { ...rawMsg.replyContext, at: Date.now() });
		while (gw.extReplyContext.size > 500) gw.extReplyContext.delete(gw.extReplyContext.keys().next().value);
	}

	let text = String(rawMsg.text ?? '').trim();
	let voiceIn = false;
	const records = Array.isArray(rawMsg.records) ? rawMsg.records : [];
	if (records.length > 0) {
		voiceIn = true;
		const transcripts = [];
		for (const rec of records) {
			const heard = await transcribeExtRecord(gw, rec);
			transcripts.push(heard ? `【语音】${heard}` : UNHEARD);
		}
		text = [text, ...transcripts].filter(Boolean).join('\n');
	}

	const m = {
		channel: 'ext',
		platform: platformId,
		chatType,
		channelId,
		targetId,
		groupId: chatType === 'group' ? groupId : null,
		userId,
		nickname: String(rawMsg.displayName ?? person.display_name ?? userId),
		messageId,
		mentioned: chatType === 'private' ? true : rawMsg.mentioned === true,
		replyId: rawMsg.replyId ?? null,
		text,
		images: Array.isArray(rawMsg.images) ? rawMsg.images : [],
		links: Array.isArray(rawMsg.links) ? rawMsg.links : [],
		records: [],
		forwards: [],
		files: [],
		voice: voiceIn,
		timeMs
	};
	applyManualName(m, person);
	gw.soul.noteInteraction?.(`user:${person.canonical_id}`);
	if (!stale && isMaster && await gw.handleCommand(m)) return true;
	const who = m.nickname || person.display_name || userId;
	if (gw.isPaused(channelId)) {
		gw.note('paused', { channelId, who, text: m.text || '[消息]', reason: '这个聊天暂停着，只记不回' });
		gw.soul.memorizeUnanswered(person, m);
		return true;
	}
	if (stale) {
		gw.note('stale', { channelId, who, text: m.text || '[消息]', reason: `太旧的消息（>${windowMin} 分钟），只记不回` });
		gw.soul.memorizeUnanswered(person, m);
		return true;
	}
	if (m.text === '' && m.images.length === 0) return false;
	gw.note('reply', { channelId, who, text: m.text || '[图片]', reason: chatType === 'group' ? '外部平台群@' : '外部平台私聊' });
	const batchCfg = {
		batchMs: Number.isFinite(Number(rawMsg.batchMs)) ? Math.max(0, Number(rawMsg.batchMs)) : Number(gw.qqConfig().batchMs ?? 3000),
		batchMaxWaitMs: Number.isFinite(Number(rawMsg.batchMaxWaitMs)) ? Math.max(0, Number(rawMsg.batchMaxWaitMs)) : Number(gw.qqConfig().batchMaxWaitMs ?? 8000)
	};
	gw.enqueue(m, person, batchCfg, { interject: false });
	return true;
}

async function transcribeExtRecord(gw, rec) {
	if (!gw.voice || typeof gw.voice.transcribe !== 'function') return '';
	try {
		if (Buffer.isBuffer(rec?.audioBytes) && rec.audioBytes.length > 0) {
			return String(await gw.voice.transcribe(rec.audioBytes) ?? '').trim();
		}
		if (typeof rec?.url === 'string' && /^https?:\/\//i.test(rec.url)) {
			const bytes = await safeDownload(rec.url, { maxBytes: 10 * 1024 * 1024, timeoutMs: 20_000, allowFakeIp: Boolean(gw?.getConfig?.()?.tools?.allowFakeIp === true) });
			if (bytes && bytes.length > 0) return String(await gw.voice.transcribe(bytes) ?? '').trim();
		}
	} catch (error) {
		gw.log('warn', `[fish-soul] 外部平台语音转文字失败：${String(error instanceof Error ? error.message : error)}`);
	}
	return '';
}

/** 外部平台命令确认回复（暂停 / 继续 / 新会话）。 */
export async function sendExtCommandReply(gw, channelId, text) {
	const p = parseExtChannelId(channelId);
	if (!p) return false;
	const adapter = gw.extPlatforms?.get(p.platform);
	if (!adapter) return false;
	const replyContext = gw.extReplyContext?.get(channelId) ?? null;
	try {
		const r = await adapter.send({
			channelId,
			chatType: p.chatType,
			targetId: p.targetId,
			items: [{ text: String(text ?? '') }],
			replyContext,
			proactive: false
		});
		return r?.ok === true;
	} catch {
		return false;
	}
}

function readLocalImageBytes(gw, value, workspacePath) {
	const seg = gw.resolveImageFile(value, workspacePath);
	const raw = String(seg?.data?.file ?? '');
	if (raw.startsWith('base64://')) return Buffer.from(raw.slice('base64://'.length), 'base64');
	if (raw.startsWith('file://')) {
		try { return readFileSync(new URL(raw)); } catch { return null; }
	}
	return null;
}

/**
 * 把一轮回复发到 `ext:` 外部平台；失败绝不回落 SnowLuma。
 * @returns {Promise<boolean>}
 */
export async function sendExtReply(gw, row, st, { netText, imageRefs, memories, recallNote, op }) {
	const p = parseExtChannelId(row.channel_id);
	const adapter = p ? gw.extPlatforms?.get(p.platform) : null;
	if (!p || !adapter) {
		gw.note('failed', { channelId: row.channel_id, title: row.title, text: netText || '[图片]', reason: '外部平台插件未加载或通道无效', memories, ...recallNote, op });
		return false;
	}
	if (adapter.status?.()?.connected !== true) {
		gw.note('failed', { channelId: row.channel_id, title: row.title, text: netText || '[图片]', reason: `${adapter.name || p.platform} 未连接`, memories, ...recallNote, op });
		return false;
	}

	const isGroup = p.chatType === 'group';
	let paragraphs = String(netText ?? '').split(/\n{2,}/).map((s) => s.trim()).filter((s) => s.replace(VOICE_RE, '').trim() !== '');
	paragraphs = gw.dropRepeats(row, paragraphs);
	const maxItems = Math.max(1, Number(adapter.maxReplySegments) || QQ_MAX_PARAGRAPHS);
	paragraphs = collapseOverflowParagraphs(paragraphs, maxItems, (line) => VOICE_RE.test(line));

	const imageItems = [];
	for (const ref of imageRefs ?? []) {
		const bytes = readLocalImageBytes(gw, ref.value, row.workspace_path);
		if (bytes && bytes.length > 0) imageItems.push({ imageBytes: bytes, text: '' });
	}
	if (paragraphs.length === 0 && imageItems.length === 0) return true;

	const avCfg = gw.autoVoiceCfg();
	const explicitVoice = st?.autoVoiceExplicit === true || askedForVoice([{ query: String(st?.proactiveHint ?? '') }]);
	const autoVoiceTurn = !explicitVoice && avCfg.enabled && (isGroup ? avCfg.group : avCfg.private);
	const items = [];
	const voicedIdx = new Set();
	const usedAutoVoice = new Set();

	for (const [i, para] of paragraphs.entries()) {
		if (!VOICE_RE.test(para)) { items.push({ text: para }); continue; }
		const clean = para.replace(VOICE_RE, '').trim();
		paragraphs[i] = clean;
		const spoken = stripForSpeech(clean);
		const avOk = !autoVoiceTurn || gw.autoVoiceQuota().ok;
		const bytes = spoken.text !== '' && avOk ? await gw.voice?.synthesize(spoken.text) ?? null : null;
		if (bytes && bytes.length > 0) {
			voicedIdx.add(i);
			if (autoVoiceTurn) usedAutoVoice.add(i);
			items.push({ text: '', voiceBytes: bytes, voiceText: clean });
		} else if (clean !== '') {
			gw.note('filtered', { channelId: row.channel_id, title: row.title, text: clean, reason: `语音没发成（${avOk ? gw.voiceFailReason(clean) : '自动语音冷却中或已达今日上限'}），改成打字`, op });
			items.push({ text: clean });
		}
	}
	items.push(...imageItems);
	const capped = items.slice(0, maxItems);
	const replyContext = gw.extReplyContext?.get(row.channel_id) ?? null;

	let res;
	try {
		res = await adapter.send({
			channelId: row.channel_id,
			chatType: p.chatType,
			targetId: p.targetId,
			items: capped,
			replyContext,
			proactive: st?.proactive === true
		});
	} catch (error) {
		const msg = String(error instanceof Error ? error.message : error);
		gw.note('failed', { channelId: row.channel_id, title: row.title, text: paragraphs.join(' / ') || '[图片]', reason: msg, memories, ...recallNote, op });
		return false;
	}
	const ok = res?.ok === true;
	if (ok && usedAutoVoice.size > 0 && !res?.degradedText) gw.autoVoiceConsume();
	if (res?.degradedText === true && res?.degradeReason) {
		gw.note('filtered', { channelId: row.channel_id, title: row.title, text: paragraphs.join(' / '), reason: String(res.degradeReason), op });
	}
	if (ok && paragraphs.length > 0) {
		gw.noteSent(row, paragraphs);
		gw.soul.journalOut?.(row.channel_id, paragraphs.join('\n'), { proactive: st?.proactive === true, ownerId: st?.journalOwnerId ?? null });
	}
	gw.note(ok ? 'sent' : 'failed', {
		channelId: row.channel_id,
		title: row.title,
		text: paragraphs.map((s, i) => (voicedIdx.has(i) ? `🔊${s}` : s)).join(' / ') || '[图片]',
		reason: ok ? '' : String(res?.error || '发送失败'),
		memories,
		...recallNote,
		op
	});
	return ok;
}
