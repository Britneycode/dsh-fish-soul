// 离线测试夹具：只存在内存中，不加载第三方代码，不连接任何真实平台。
// 不是可安装插件 API；网关默认不创建它。收到的身份只能证明测试夹具内部的一致性。
import { randomUUID } from 'node:crypto';
import { platformChannelId, parsePlatformChannelId } from './platform-contract.js';

export class MockPlatform {
	constructor(gateway, allowed, sendText = null) {
		this.gateway = gateway;
		this.sendText = sendText;
		if (!Array.isArray(allowed) || allowed.some((identity) => !/^mock-[a-z0-9-]+$/.test(identity?.platform ?? ''))) throw new TypeError('only synthetic mock identities are allowed');
		this.allowed = new Set(allowed.map(platformChannelId));
		this.pending = new Map();
		this.seen = new Set();
		this.sent = [];
		this.enabled = false;
	}

	start() {
		if (this.gateway.platformMock) throw new Error('mock already attached');
		this.gateway.platformMock = this;
		this.enabled = true;
	}

	stop() {
		this.enabled = false;
		this.pending.clear();
		if (this.gateway.platformMock === this) this.gateway.platformMock = null;
	}

	hasPending(channelId) {
		const entry = this.pending.get(channelId);
		return this.enabled && this.gateway.platformMock === this && !this.gateway.stopped
			&& !this.gateway.isPaused(channelId) && this.allowed.has(channelId) && entry !== undefined;
	}

	authorized(channelId, token) {
		if (this.gateway.isPaused(channelId)) { this.pending.delete(channelId); return false; }
		return typeof token === 'string' && token !== '' && this.hasPending(channelId) && this.pending.get(channelId).token === token;
	}

	acceptsDispatch(channelId, items) {
		const entry = this.pending.get(channelId);
		return Array.isArray(items) && items.length === 1 && entry?.item === items[0]
			&& this.authorized(channelId, items[0]?.m?.platformToken);
	}

	cancel(channelId, token) {
		if (this.pending.get(channelId)?.token === token) this.pending.delete(channelId);
	}

	async receive({ identity, messageId, text, timeMs, live, fromSelf, chatType }) {
		if (!this.enabled || this.gateway.platformMock !== this || this.gateway.stopped || !this.gateway.voiceGuardReady) return false;
		let channelId;
		try { channelId = platformChannelId(identity); } catch { return false; }
		const now = Date.now();
		if (!this.allowed.has(channelId) || this.pending.has(channelId) || chatType !== 'private' || live !== true || fromSelf !== false
			|| !Number.isFinite(timeMs) || timeMs > now + 30_000 || timeMs < now - 300_000
			|| typeof messageId !== 'string' || !messageId || messageId.length > 256 || /[\u0000-\u001f\u007f]/u.test(messageId)
			|| typeof text !== 'string' || !text.trim() || text.length > 16000
			|| this.gateway.isPaused(channelId)) return false;
		const dedupe = JSON.stringify([channelId, messageId]);
		if (this.seen.has(dedupe)) return false;
		this.seen.add(dedupe);
		while (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value);
		const token = randomUUID();
		this.pending.set(channelId, { token });
		try {
			// canonical_id 包含平台、账号、对方与会话，不链接既有 QQ/B站/抖音人物。
			this.gateway.db.prepare('INSERT OR IGNORE INTO person (canonical_id, display_name, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)')
				.run(channelId, identity.peer, now, now);
			const person = this.gateway.db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(channelId);
			const m = { channel: 'platform', chatType: 'private', channelId, targetId: identity.peer, userId: channelId,
				nickname: identity.peer, messageId, text, images: [], links: [], records: [], files: [], forwards: [],
				timeMs, mentioned: true, replyId: null, platformToken: token };
			const item = { m, person };
			this.pending.get(channelId).item = item;
			await this.gateway.dispatch(channelId, [item]);
			return true;
		} catch (error) {
			this.cancel(channelId, token);
			throw error;
		}
	}

	async deliver(channelId, token, text) {
		if (!this.authorized(channelId, token) || typeof text !== 'string') return false;
		this.cancel(channelId, token);
		if (!text.trim() || /^\s*\[(?:不回|沉默|skip)\]/i.test(text)) return true;
		if (this.sendText) {
			try { return (await this.sendText({ identity: parsePlatformChannelId(channelId), text }))?.status === 'sent'; }
			catch { return false; }
		}
		this.sent.push({ channelId, text });
		return true;
	}
}
