// #221：顺口提起（surfaced）的待办没有「对方接话 → 结案」收尾，
//   只能等 6 小时兜底回收后重发一遍。
//
// 真机证据（报告者）：08:02 顺口提起分享，14:14 同一条原样重发 ——
//   surfaced 后没有任何代码把它标成 done，满 6 小时退回 pending 立刻投递。
//
// 修法两层：
//   ① surfacePendingFor 开头先把「上一轮 surfaced 且之后对方有新互动」的标 done
//     （lastInteractionVirtualMs 是每条入站消息写入的虚拟时间戳）；
//   ② beginTurn 的 proactive 回合不再调 surfacePendingFor——硬插回合把别的待办
//     顺手标 surfaced，它们谁都没被说出口，标了既不会再软插也走不了投递。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
import { VirtualClock } from '../lib/clock.js';
import { LifeEngine } from '../lib/life.js';

const MIN = 60_000;
const home = tmpHome('dsh-221-');
const prevHome = process.env.DSH_HOME;
process.env.DSH_HOME = home;
const { openDatabase } = await import('../lib/db.js');
const db = openDatabase();
process.env.DSH_HOME = prevHome;

const t = Date.parse('2030-01-01T06:00:00Z');
const clock = new VirtualClock(1000, t);
const life = new LifeEngine({
	db, clock, getConfig: () => ({}), callLlm: async () => null, log: () => {},
	deliver: async () => true,
});

const addPending = (dueAt, { ownerId = 'user:master', status = 'pending', surfacedAt = null, reason = '分享个视频' } = {}) => {
	const r = db.prepare(`
		INSERT INTO pending (character_id, owner_id, channel, channel_id, due_at, reason, status, created_at, origin, surfaced_at)
		VALUES ('feiyu', ?, 'qq-private', 'private:123', ?, ?, ?, ?, 'share', ?)
	`).run(ownerId, dueAt, reason, status, t, surfacedAt);
	return Number(r.lastInsertRowid);
};
const row = (id) => db.prepare('SELECT * FROM pending WHERE id = ?').get(id);
const clear = () => db.prepare('DELETE FROM pending').run();

// ① surfaced 之后对方开口 → 标 done，不再等 6 小时回收
clear();
const surfaced = addPending(t - 2 * MIN, { status: 'surfaced', surfacedAt: t - 10 * MIN });
// 模拟对方在 surfaced 之后开口（noteInteraction 写入互动时间戳）
life.lastInteractionVirtualMs.set('user:master', t - 5 * MIN);
const reasons = life.surfacePendingFor('user:master');
assert.equal(row(surfaced).status, 'done', '对方接话了就该结案，别等 6 小时重发（#221 ①）');
assert.deepEqual(reasons, [], '没有新的 pending 待办，不该再有顺口提起');
console.log('ok 1 surfaced 后对方开口：直接 done');

// ② surfaced 之后对方没开口 → 保持 surfaced（给回话机会，仍走 6 小时兜底）
clear();
const waiting = addPending(t - 2 * MIN, { status: 'surfaced', surfacedAt: t - 10 * MIN });
life.lastInteractionVirtualMs.set('user:master', t - 20 * MIN); // surfaced 之前的互动
life.surfacePendingFor('user:master');
assert.equal(row(waiting).status, 'surfaced', '对方还没接话，保持 surfaced 别动');
console.log('ok 2 surfaced 后没开口：保持等回话');

// ③ surfaced 之前就有互动、surfaced 之后没有 → 不误判成已接话
clear();
const notYet = addPending(t - 2 * MIN, { status: 'surfaced', surfacedAt: t - 10 * MIN });
life.lastInteractionVirtualMs.set('user:master', t - 30 * MIN); // 远早于 surfaced
life.surfacePendingFor('user:master');
assert.equal(row(notYet).status, 'surfaced', 'surfaced 之前的互动不算接话');
console.log('ok 3 surfaced 之前的互动：不算接话');

// ④ 新 pending 待办照常标 surfaced（原有行为没破）
clear();
const fresh = addPending(t - MIN, {});
life.lastInteractionVirtualMs.set('user:master', t - 2 * MIN);
const reasons2 = life.surfacePendingFor('user:master');
assert.equal(row(fresh).status, 'surfaced', '到期 pending 照常标 surfaced');
assert.deepEqual(reasons2, ['分享个视频'], '返回 reason 注入瞬态块');
console.log('ok 4 新到期待办：照常 surfaced');

// ⑤ 收尾是批量的：对方一开口，之前 surfaced 的全部结案（不逐条归因，#221 方案 B2 语义）
clear();
const talkedDone = addPending(t - 2 * MIN, { status: 'surfaced', surfacedAt: t - 10 * MIN, reason: '刚提的' });
const talkedOld = addPending(t - 2 * MIN, { status: 'surfaced', surfacedAt: t - 7 * 3600_000, reason: '提了很久的' });
life.lastInteractionVirtualMs.set('user:master', t - 5 * MIN);
life.surfacePendingFor('user:master');
assert.equal(row(talkedDone).status, 'done', '对方开口：刚 surfaced 的结案');
assert.equal(row(talkedOld).status, 'done', '对方开口：7 小时前 surfaced 的也一并结案（不逐条归因）');
// 没接话的老 surfaced 仍走 6h 兜底回收（#80 语义不破，pending-delivery ⑥ 守着）
console.log('ok 5 收尾批量：对方开口 = 之前 surfaced 的全部 done');

console.log('\npending-surfaced-closure ok');
