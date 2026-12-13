/**
 * outbox.js —— QQ 发送失败的重发队列（v0.11.1）。
 *
 * 模型已经写好的回复，因为 QQ 没连上 / 被接口拒了而没发出去，以前只记一条「发送失败」就丢了。
 * 现在先落到 soul.db 的 outbox 表，按 2s → 10s → 30s → 60s → 120s 退避重发，连上 QQ 时立刻补发；
 * 超过回复时限（replyWindowMinutes）或重试用完就放弃并记进「动态」。
 *
 * 只重发"肯定没发出去"的：QQ 未连接、接口明确拒绝（retcode）。
 * 连接中途断开 / 调用超时时消息可能已经到了对方那里，重发会刷屏，所以不重发，只记一笔。
 * 同一个聊天里有排队的消息时，新的回复也排到后面，保证顺序不乱。
 */
const BACKOFF_MS = [2000, 10_000, 30_000, 60_000, 120_000];
const KEEP_DONE_MS = 24 * 3600_000;
const OFFLINE_RECHECK_MS = 30_000;
/**
 * 队列条数上限。超过就丢最老的 queued。
 *
 * 没有上限时：QQ 长时间离线 + 群里刷屏 → 表无限增长，而且 `hasQueued` 恒真 →
 * 那个聊天的新回复只入队不直发（表现为「她突然不说话」）。200 条足够覆盖
 * 任何合理的离线窗口（10 分钟 × 多条/分钟）。
 */
const MAX_QUEUE = 200;

export const OUTBOX_SQL = `
CREATE TABLE IF NOT EXISTS outbox (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id  TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  segs        TEXT NOT NULL,
  text        TEXT NOT NULL DEFAULT '',
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_at     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'queued',
  last_error  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_outbox_queued ON outbox(status, channel_id, id);
`;

/**
 * 老库补列。
 *
 * `conv_id` 是抖音私信的**目标会话 ID**（`0:1:uidA:uidB`）：重发时可能已经隔了几分钟，
 * 期间用户完全可能在抖音里切过会话。没有这个 ID 就只能靠昵称找会话，
 * 名字一变或撞名就把消息发给了别人。补列失败（比如并发已经补过）不影响使用。
 */
function migrate(db) {
	try { db.exec("ALTER TABLE outbox ADD COLUMN conv_id TEXT NOT NULL DEFAULT ''"); } catch { /* 已经补过 */ }
}

/** 'retry' = 肯定没发出去，可以重发；'unknown' = 可能已经发出去了，不重发。 */
export function classifySendError(error) {
	const msg = String(error instanceof Error ? error.message : error);
	if (/未连接/.test(msg)) return 'retry';
	if (/retcode/.test(msg)) return 'retry';
	return 'unknown';
}

export class Outbox {
	/**
	 * @param {object} deps
	 * @param {import('node:sqlite').DatabaseSync} deps.db
	 * @param {{ connected?: boolean, send: (channelId: string, segs: object[], convId?: string) => Promise<string> }} deps.channel
	 * @param {() => number} deps.windowMs 超过多久就不再重发（取回复时限）
	 * @param {(id: string, item: object) => void} [deps.onSent]
	 * @param {(item: object, reason: string) => void} [deps.onGiveUp]
	 * @param {(level: string, msg: string) => void} [deps.log]
	 * @param {() => number} [deps.now]
	 */
	constructor({ db, channel, windowMs, onSent, onGiveUp, log, now }) {
		this.db = db;
		this.channel = channel;
		this.windowMs = windowMs;
		this.onSent = onSent ?? (() => {});
		this.onGiveUp = onGiveUp ?? (() => {});
		this.log = log ?? (() => {});
		this.now = now ?? (() => Date.now());
		this.timer = null;
		this.flushing = null;
		this.stopped = false;
		db.exec(OUTBOX_SQL);
		migrate(db);
		// 上次进程可能在远端收到消息后、写入结果前退出：不能猜测是否送达。
		this.interrupted = db.prepare("SELECT * FROM outbox WHERE status = 'sending' ORDER BY id").all();
		db.prepare("UPDATE outbox SET status = 'unknown', last_error = ? WHERE status = 'sending'")
			.run('发送过程中程序中断，结果未知');
		if (this.interrupted.length > 0) {
			this.log('warn', `[fish-soul] ${this.interrupted.length} 条重发在上次退出时状态未知，需核实，不会自动重发`);
			this.schedule(3000); // 构造结束后再通知，避免调用方尚未初始化
		}
	}

	hasQueued(channelId) {
		return this.db.prepare("SELECT 1 FROM outbox WHERE status IN ('queued', 'sending') AND channel_id = ? LIMIT 1").get(channelId) !== undefined;
	}

	/**
	 * 归档后不再回话：把该通道还没发出去的排队消息改成取消态。行保留（不 DELETE），
	 * 恢复会话也不补发 —— 用户归档就是不想让它再发。
	 * 连 sending 一起取消：flush 可能正卡在 send 里，等它失败重排时守卫会看到已取消、
	 * 不再写回 queued（否则归档通道会在下一轮被补发）。
	 * rethrow 供归档事务用：失败必须冒出去整体回滚，不能吞掉留下半状态。
	 */
	cancelQueued(channelId, reason = '会话已归档，不再发送', { rethrow = false } = {}) {
		try {
			return Number(this.db.prepare("UPDATE outbox SET status = 'canceled', last_error = ? WHERE channel_id = ? AND status IN ('queued', 'sending')")
				.run(reason, String(channelId)).changes);
		} catch (error) {
			this.log('warn', `[fish-soul] 取消重发队列失败：${String(error instanceof Error ? error.message : error)}`);
			if (rethrow) throw error;
			return 0;
		}
	}

	/** 还有排队消息的通道（归档时判断哪些通道跟着这条会话一起停）。sending 也算：在途的也可能失败重排。 */
	queuedChannelIds() {
		try {
			return this.db.prepare("SELECT DISTINCT channel_id FROM outbox WHERE status IN ('queued', 'sending')").all().map((r) => r.channel_id);
		} catch (error) {
			this.log('warn', `[fish-soul] 读排队通道失败：${String(error instanceof Error ? error.message : error)}`);
			return [];
		}
	}

	/**
	 * 把卡住的 `sending` 收成 `unknown`。
	 *
	 * 构造期只回收「上次进程留下的」那些。运行中也可能卡住：标记 sending 成功后发送成功，
	 * 但把结果写回 sent 时写库失败 —— 这一行既不会被重发（flush 只捞 queued），
	 * 也不会被清理，而 hasQueued 认它，于是这个聊天之后每条回复都被塞进队列干等。
	 * 它没有对应的 interrupted 条目，所以不会自己冒出来，只能在这里扫。
	 */
	reclaimStuck() {
		let rows;
		try {
			rows = this.db.prepare("SELECT * FROM outbox WHERE status = 'sending' ORDER BY id").all();
		} catch (error) { this.log('warn', `[fish-soul] 检查卡住的重发记录失败：${error}`); return; }
		for (const row of rows) {
			let ok = false;
			try {
				ok = Number(this.db.prepare("UPDATE outbox SET status = 'unknown', last_error = ? WHERE id = ? AND status = 'sending'")
					.run('发送结果未能写回，可能已经发出去了，请先核实', row.id).changes) === 1;
			} catch (error) { this.log('warn', `[fish-soul] 回收卡住的重发记录失败：${error}`); continue; }
			if (!ok) continue;
			// onGiveUp 只用 channel_id / title / text，不需要解析 segs
			try { this.onGiveUp(row, '发送结果未能写回，可能已经发出去了，请先核实，不再重发'); }
			catch (error) { this.log('warn', `[fish-soul] 卡住记录的通知失败：${error}`); }
		}
	}

	size() {
		return Number(this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status = 'queued'").get().n);
	}

	/**
	 * 入队一条待重发。
	 *
	 * 🔴 有上限：以前只受时间窗（replyWindowMinutes）约束，没有条数上限。
	 *    QQ 长时间离线 + 群里刷屏时表会无限增长；更糟的是 `hasQueued` 恒真 →
	 *    那个聊天的新回复**只入队不直发**，表现就是「她突然不说话」。
	 *    到上限时丢掉**最老的**（它们本来也快过期了），保证新的能进。
	 */
	enqueue({ channelId, title = '', segs, text = '', error = '', convId = '' }) {
		const now = this.now();
		try {
			// 超上限就先清掉最老的几条（只清 queued，sending / 已了结的不动）
			const n = Number(this.db.prepare("SELECT COUNT(*) n FROM outbox WHERE status = 'queued'").get().n);
			if (n >= MAX_QUEUE) {
				const over = n - MAX_QUEUE + 1;
				this.db.prepare(`DELETE FROM outbox WHERE id IN (
					SELECT id FROM outbox WHERE status = 'queued' ORDER BY id LIMIT ?)`).run(over);
				this.log('warn', `[fish-soul] 重发队列超过 ${MAX_QUEUE} 条，丢掉最老的 ${over} 条`);
			}
			this.db.prepare(`INSERT INTO outbox (channel_id, title, segs, text, next_at, created_at, last_error, conv_id)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(channelId, title, JSON.stringify(segs), text, now + BACKOFF_MS[0], now, String(error), String(convId ?? ''));
		} catch (error) {
			// 写不进去不能让调用方崩（sendReply 在回复路径上）
			this.log('warn', `[fish-soul] 入队重发失败：${String(error instanceof Error ? error.message : error)}`);
			return;
		}
		this.schedule(BACKOFF_MS[0]);
	}

	schedule(delayMs) {
		if (this.stopped) return;
		if (this.timer !== null) clearTimeout(this.timer);
		// 🔴 定时器里的 `void this.flush()` 必须带 catch：宿主没有全局 unhandledRejection 兜底，
		//    库被关（插件卸载）或 SQLITE_BUSY 超时时这一轮 reject 会让进程直接退出。
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.flush().catch((error) => this.log('warn', `[fish-soul] 重发队列这一轮出错：${String(error instanceof Error ? error.message : error)}`));
		}, Math.max(0, delayMs));
		this.timer.unref?.();
	}

	/** 把到点的排队消息按聊天、按顺序发出去；某个聊天发失败就停在那里，下一轮再试。 */
	flush({ force = false } = {}) {
		this.flushing ??= this.flushOnce({ force }).finally(() => { this.flushing = null; });
		return this.flushing;
	}

	async flushOnce({ force }) {
		if (this.stopped) return;
		const now = this.now();
		for (const item of this.interrupted.splice(0)) {
			try { this.onGiveUp(item, '发送过程中程序中断，可能已经发出去了，请先核实，不再重发'); }
			catch (error) { this.log('warn', `[fish-soul] 重发恢复通知失败：${error}`); }
		}
		// 清理过期记录只是卫生工作：写库失败不该让整轮重发（以及宿主进程）跟着挂。
		// canceled 是还没发出去的用户消息文本，属于用户数据：只清真正的终态，绝不删取消行。
		try { this.db.prepare("DELETE FROM outbox WHERE status NOT IN ('queued', 'canceled') AND created_at < ?").run(now - KEEP_DONE_MS); }
		catch (error) { this.log('warn', `[fish-soul] 清理重发记录失败：${error}`); }
		this.reclaimStuck();
		// 读队列失败（库关了 / 被锁）不该让整轮崩：这一轮什么都不发，等下一轮。
		let rows;
		try { rows = this.db.prepare("SELECT * FROM outbox WHERE status = 'queued' ORDER BY id").all(); }
		catch (error) {
			this.log('warn', `[fish-soul] 读重发队列失败：${String(error instanceof Error ? error.message : error)}`);
			return;
		}
		const blocked = new Set();
		const mark = this.db.prepare('UPDATE outbox SET status = ?, attempts = ?, next_at = ?, last_error = ? WHERE id = ?');
		// 带前置状态的条件更新：只有仍处于 from 的行才允许迁移。归档把行标成 canceled 后，
		// 在途 send 的失败重排不会把它写回 queued（否则下一轮又发出去）。
		const markFrom = this.db.prepare('UPDATE outbox SET status = ?, attempts = ?, next_at = ?, last_error = ? WHERE id = ? AND status = ?');
		/**
		 * 写库本身失败时不能让异常冒出去：flush 的两个调用点都是 `void`（schedule 的定时器、
		 * 宿主的 onConnected），没有 unhandledRejection 兜底，抛出去就是进程退出。
		 * 返回 false 表示这条这次没动成，调用方按「这个聊天先停手」处理。
		 */
		const markSafe = (status, attempts, nextAt, lastError, id, from) => {
			try {
				if (from === undefined) { mark.run(status, attempts, nextAt, lastError, id); return true; }
				return Number(markFrom.run(status, attempts, nextAt, lastError, id, from).changes) === 1;
			} catch (error) { this.log('warn', `[fish-soul] 重发状态写入失败（${status}）：${error}`); return false; }
		};

		/**
		 * 终态写回（expired / gave_up）：只允许从 from 迁移。返回 'ok' / 'stale'（行已被归档
		 * 取消，保持原状）/ 'error'（写库失败）。'error' 与原来的 markSafe 一样，调用方照旧处理。
		 */
		const markTerminal = (status, attempts, nextAt, lastError, id, from) => {
			try { return Number(markFrom.run(status, attempts, nextAt, lastError, id, from).changes) === 1 ? 'ok' : 'stale'; }
			catch (error) { this.log('warn', `[fish-soul] 重发状态写入失败（${status}）：${error}`); return 'error'; }
		};
		for (const row of rows) {
			if (blocked.has(row.channel_id)) continue;
			// 🔴 segs 落盘坏了（断电 / 磁盘满）不能整轮抛：以前一条坏记录会让整个队列
			//    永远卡在同一行，所有排队的回复再也不发出去。这条直接放弃并告知。
			let segs;
			try { segs = JSON.parse(row.segs); }
			catch (error) {
				const msg = `重发记录损坏（${String(error instanceof Error ? error.message : error)}），这条不再重发`;
				this.log('warn', `[fish-soul] ${msg}`);
				markSafe('gave_up', row.attempts, row.next_at, msg, row.id);
				this.onGiveUp({ ...row, segs: [] }, msg);
				continue;
			}
			const item = { ...row, segs };
			if (now - row.created_at > this.windowMs()) {
				// 归档可能在上一行的 send 在途时把这一行标成 canceled：只从 queued 迁移，已取消的保持原状，
				// 也不对已归档会话再发一条「放弃重发」动态。
				if (markTerminal('expired', row.attempts, row.next_at, row.last_error, row.id, 'queued') !== 'ok') { blocked.add(row.channel_id); continue; }
				this.onGiveUp(item, '超过回复时限，不再重发');
				continue;
			}
			if (!force && row.next_at > now) { blocked.add(row.channel_id); continue; }
			if (this.channel.connected === false) { blocked.add(row.channel_id); continue; }
			// 先持久化发送中，重启后将其视为未知，不作自动重发。
			// 这一步写不进去就别发了：发了之后记不住「可能已发出」，重启就会重发刷屏。
			if (!markSafe('sending', row.attempts, row.next_at, '', row.id, 'queued')) { blocked.add(row.channel_id); continue; }
			let id;
			try {
				// conv_id 一路带到驱动层：抖音重发前要用它校验「打开的还是那个会话」。
				id = await this.channel.send(row.channel_id, item.segs, row.conv_id ?? '');
			} catch (error) {
				const attempts = row.attempts + 1;
				const msg = String(error instanceof Error ? error.message : error);
				if (classifySendError(error) !== 'retry' || attempts >= BACKOFF_MS.length) {
					// 同上：发送在途时被归档取消的行，不能被不可重试失败改写成 gave_up。
					const r = markTerminal('gave_up', attempts, row.next_at, msg, row.id, 'sending');
					if (r === 'stale') continue;
					this.onGiveUp(item, attempts >= BACKOFF_MS.length ? `重发 ${attempts} 次都没成功：${msg}` : `重发时${msg}，可能已经发出去了，不再重发`);
					continue;
				}
				markSafe('queued', attempts, now + BACKOFF_MS[attempts], msg, row.id, 'sending');
				blocked.add(row.channel_id);
				continue;
			}
			// 消息已经真的发出去了。这里写失败只影响记账（重启后会被当成 unknown 请人核实），
			// 绝不能让异常冒出去 —— 那等于「发成功了一条，宿主却崩了」。
			markSafe('sent', row.attempts + 1, row.next_at, '', row.id);
			try { this.onSent(id, item); }
			catch (error) { this.log('warn', `[fish-soul] 重发成功通知失败：${error}`); }
		}
		// 读不到下一条的时间只影响「下次几点醒来」，不该让这一轮崩掉。
		let next = null;
		try { next = this.db.prepare("SELECT MIN(next_at) AS t FROM outbox WHERE status = 'queued'").get()?.t ?? null; }
		catch (error) { this.log('warn', `[fish-soul] 读下一条重发时间失败：${String(error instanceof Error ? error.message : error)}`); }
		if (next !== null && next !== undefined) {
			const delay = Number(next) - this.now();
			this.schedule(this.channel.connected === false ? Math.max(OFFLINE_RECHECK_MS, delay) : delay);
		}
	}

	stop() {
		this.stopped = true;
		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = null;
	}
}
