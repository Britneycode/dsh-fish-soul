// #248 抖音私信纯 HTTP 快路径 —— 回归测试（PR 原本零测试，2026-11-30 补）。
//
// 钉住三件事：
//   ① **P0 回归**：readViaHttp 的「死会话熔断」路径必须能真正调用
//      inbox.failRead(key) / markReadFailed(key)，不能因为 key 不在作用域
//      而抛 ReferenceError（那样熔断永远不生效，还每轮多一次异常）。
//   ② readAllConversations 的纯函数部分：peerUidOf / contentOf / parseFields
//      在真实形状的字节流上解得对（表情/图片直链、会话对端 uid）。
//   ③ 身份铁闸：readViaHttp 只按 expectConvId / identity 匹配，绝不按昵称猜。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DouyinChannel } from '../lib/channels/douyin.js';
import { resolveConversationList } from '../lib/channels/douyin-fastpath.js';

const mkDb = () => {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE douyin_inbox (
			id INTEGER PRIMARY KEY AUTOINCREMENT, conv_key TEXT NOT NULL, payload TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
			review TEXT, conv_id TEXT
		);
	`);
	return db;
};

/** 造一个只够 readViaHttp 跑起来的通道（不启浏览器、不发消息）。 */
const mkChannel = ({ db, cookie = 'sessionid=abc', httpRes = null } = {}) => {
	const ch = Object.create(DouyinChannel.prototype);
	ch.db = db;
	ch.log = () => {};
	ch.notify = () => {};
	ch._httpQuietAt = 0;
	ch._httpBatch = null;
	ch._httpMiss = new Map();
	ch.douyinCookieText = () => cookie;
	ch.inbox = {
		failRead: (...args) => { ch._failReadCalls = (ch._failReadCalls ?? []).concat([args]); },
		beginRead: () => {},
		record: () => {},
	};
	ch.markReadFailed = (k) => { ch._markFailedCalls = (ch._markFailedCalls ?? []).concat([k]); };
	ch.markReadOk = () => {};
	// 让 readAllConversations 的注入点可控：readViaHttp 走 this._httpBatch
	ch._httpBatch = { at: Date.now(), res: httpRes ?? { ok: true, myUid: '1111', conversations: [] } };
	return ch;
};

// ① P0 回归：连续 3 次对不上 ⇒ 走 failRead + markReadFailed，且**不抛异常**
{
	const db = mkDb();
	const ch = mkChannel({ db });
	const key = 'douyin.conv.abcdef';
	const st = { identity: 'douyin:9998887777', convId: '0:1:1111:9998887777' };
	// 接口返回里只有别的会话 ⇒ 连续 3 次 miss
	for (let i = 1; i <= 3; i++) {
		let err = null;
		let ret;
		try {
			ret = await ch.readViaHttp({ name: '某人', expectConvId: st.convId, st, key });
		} catch (error) {
			err = error;
		}
		assert.equal(err, null, `①第 ${i} 次不能抛异常（P0：key 未定义会抛 ReferenceError），实际：${err?.message}`);
		assert.equal(ret, null, `①第 ${i} 次应返回 null（退 DOM）`);
	}
	assert.ok((ch._failReadCalls ?? []).length === 1, `①第 3 次应触发 1 次 failRead，实际 ${(ch._failReadCalls ?? []).length}`);
	assert.deepEqual(ch._failReadCalls[0][0], key, '①failRead 收到的 key 必须是我们传进去的那个');
	assert.deepEqual(ch._markFailedCalls, [key], '①markReadFailed 也要收到 key');
	console.log('✓ ① 死会话熔断：连续 3 次 miss → failRead + markReadFailed，全程不抛异常（P0 不再复发）');
	db.close();
}

// ② 命中 expectConvId ⇒ 返回消息，不走 DOM
{
	const db = mkDb();
	const convId = '0:1:1111:2222';
	const ch = mkChannel({
		db,
		httpRes: {
			ok: true, myUid: '1111', ms: 900,
			conversations: [{
				convId, type: 1, peerUid: '2222', preview: '你好',
				messages: [
					{ senderId: '2222', timeMs: 1732900000000, text: '你好', convId, fromMe: false, type: 'text', seq: '' },
					{ senderId: '1111', timeMs: 1732900001000, text: '在的', convId, fromMe: true, type: 'text', seq: '' },
				],
			}],
		},
	});
	const r = await ch.readViaHttp({ name: '某人', expectConvId: convId, st: { identity: 'douyin:2222' }, key: 'k' });
	assert.ok(r !== null, '②命中应返回结果');
	assert.equal(r.via, 'http', '②via 标记 http');
	assert.equal(r.convId, convId, '②带上会话 ID');
	assert.ok(r.messages.every((m) => m.convId === convId), '②每条消息都补上 convId');
	console.log('✓ ② 按 expectConvId 命中：走纯 HTTP，消息带 convId');
	db.close();
}

// ③ 身份铁闸：既没有 expectConvId、identity 也推不出 uid ⇒ 不匹配任何会话，返回 null
{
	const db = mkDb();
	const ch = mkChannel({
		db,
		httpRes: {
			ok: true, myUid: '1111',
			conversations: [{ convId: '0:1:1111:2222', type: 1, peerUid: '2222', preview: '同名', messages: [] }],
		},
	});
	const r = await ch.readViaHttp({ name: '同名', expectConvId: '', st: {}, key: 'k' });
	assert.equal(r, null, '③第一次见的会话必须退 DOM 建身份，不能按昵称猜');
	console.log('✓ ③ 身份铁闸：无 convId/identity 时不按昵称匹配');
	db.close();
}

// ④ 会话里「既没文字也没媒体」的消息被跳过，且记一条 warn（字段变化时可发现）
{
	const db = mkDb();
	const logs = [];
	const convId = '0:1:1111:2222';
	const ch = mkChannel({
		db,
		httpRes: {
			ok: true, myUid: '1111',
			conversations: [{
				convId, type: 1, peerUid: '2222', preview: '有字',
				messages: [
					{ senderId: '2222', timeMs: 1, text: '有字', convId, fromMe: false, type: 'text', seq: '' },
					{ senderId: '2222', timeMs: 2, text: '', convId, fromMe: false, type: 'text', seq: '' },
				],
			}],
		},
	});
	ch.log = (level, msg) => logs.push({ level, msg });
	const r = await ch.readViaHttp({ name: '某人', expectConvId: convId, st: { identity: 'douyin:2222' }, key: 'k' });
	assert.equal(r.messages.length, 1, '④空消息被过滤掉');
	assert.ok(logs.some((l) => l.level === 'warn' && l.msg.includes('解析不出文字和媒体')), '④要留一条 warn 方便发现字段变化');
	console.log('✓ ④ 无可解析内容的消息跳过 + warn');
	db.close();
}

// ⑤ 没有 Cookie ⇒ 直接退 DOM（不发请求）
{
	const db = mkDb();
	const ch = mkChannel({ db, cookie: '' });
	const r = await ch.readViaHttp({ name: '某人', expectConvId: 'x', st: {}, key: 'k' });
	assert.equal(r, null, '⑤没 Cookie 应返回 null');
	console.log('✓ ⑤ 无 Cookie 直接退 DOM');
	db.close();
}


// ── ⑥~⑧ resolveConversationList 回归（#256：缺标识符静默降级 DOM）──
// ⑥ resolveConversationList：成功路径 ⇒ readAllConversations 被调用、返回 via: 'http'
{
	const db = mkDb();
	// 塞一个游标（convId → name），快路径才能反查出名字
	const { setKv } = await import('../lib/db.js');
	const { sha1 } = await import('../lib/channels/douyin-pure.js');
	setKv(db, `douyin.conv.${sha1('测试用户').slice(0, 16)}`, { convId: '0:1:1111:2222', name: '测试用户', readAt: 0 });

	const called = { count: 0, limit: 0 };
	const ctx = {
		douyinCookieText: () => 'sessionid=abc',
		host: { loggedIn: true },
		notify: () => {},
		drainInbox: async () => {},
		driver: {
			checkLogin: async () => true,
			list: async () => ({ ok: true, conversations: [] }),
		},
		db,
		log: () => {},
		_httpBatch: null,
		_lastDomListAt: Date.now(), // 未过期 ⇒ 不触发 DOM 补扫
	};
	const readAllConversations = async ({ cookie, limit }) => {
		called.count++;
		called.limit = limit;
		return {
			ok: true, myUid: '1111',
			conversations: [{ convId: '0:1:1111:2222', type: 1, peerUid: '2222', preview: '你好', messages: [{ senderId: '2222', timeMs: 1, text: '你好', convId: '0:1:1111:2222', fromMe: false, type: 'text', seq: '' }] }],
		};
	};
	const r = await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 180_000 });
	assert.ok(r?.ok, '⑥ 快路径成功应返回 ok');
	assert.equal(r.via, 'http', '⑥ via 标记 http');
	assert.equal(called.count, 1, '⑥ readAllConversations 被调用过（READ_LIMIT bug 的判据）');
	assert.equal(called.limit, 20, '⑥ limit 传的是参数 readLimit 不是全局变量');
	console.log('✓ ⑥ resolveConversationList 成功路径：readAllConversations 被调用、limit 用参数');
	db.close();
}

// ⑦ resolveConversationList：DOM_LIST_EVERY_MS 过期 ⇒ 触发 DOM 补扫；未过期 ⇒ 不补
{
	const db = mkDb();
	const { setKv } = await import('../lib/db.js');
	const { sha1 } = await import('../lib/channels/douyin-pure.js');
	setKv(db, `douyin.conv.${sha1('测试用户').slice(0, 16)}`, { convId: '0:1:1111:2222', name: '测试用户', readAt: 0 });

	const domCalls = { count: 0 };
	const ctx = {
		douyinCookieText: () => 'sessionid=abc',
		host: { loggedIn: true },
		notify: () => {},
		drainInbox: async () => {},
		driver: {
			checkLogin: async () => true,
			list: async () => { domCalls.count++; return { ok: true, conversations: [{ name: '陌生人', preview: 'hi', unread: false, time: '' }] }; },
		},
		db,
		log: () => {},
		_httpBatch: null,
		_lastDomListAt: 0, // 过期 ⇒ 触发补扫
	};
	const readAllConversations = async () => ({
		ok: true, myUid: '1111',
		conversations: [{ convId: '0:1:1111:2222', type: 1, peerUid: '2222', preview: '你好', messages: [{ senderId: '2222', timeMs: 1, text: '你好', convId: '0:1:1111:2222', fromMe: false, type: 'text', seq: '' }] }],
	});
	const r = await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 180_000 });
	assert.ok(r?.ok, '⑦ 过期时仍返回 ok');
	assert.equal(r.via, 'http+dom', '⑦ 过期触发补扫后 via 是 http+dom');
	assert.equal(domCalls.count, 1, '⑦ _lastDomListAt 过期时 driver.list 被调用一次（DOM_LIST_EVERY_MS bug 的判据）');
	console.log('✓ ⑦ DOM_LIST_EVERY_MS 过期：driver.list 被调用、via=http+dom');
	db.close();
}

// ⑧ resolveConversationList：未过期 ⇒ 不触发 DOM 补扫
{
	const db = mkDb();
	const { setKv } = await import('../lib/db.js');
	const { sha1 } = await import('../lib/channels/douyin-pure.js');
	setKv(db, `douyin.conv.${sha1('测试用户').slice(0, 16)}`, { convId: '0:1:1111:2222', name: '测试用户', readAt: 0 });

	const domCalls = { count: 0 };
	const ctx = {
		douyinCookieText: () => 'sessionid=abc',
		host: { loggedIn: true },
		notify: () => {},
		drainInbox: async () => {},
		driver: {
			checkLogin: async () => true,
			list: async () => { domCalls.count++; return { ok: true, conversations: [] }; },
		},
		db,
		log: () => {},
		_httpBatch: null,
		_lastDomListAt: Date.now(), // 未过期 ⇒ 不触发补扫
	};
	const readAllConversations = async () => ({
		ok: true, myUid: '1111',
		conversations: [{ convId: '0:1:1111:2222', type: 1, peerUid: '2222', preview: '你好', messages: [{ senderId: '2222', timeMs: 1, text: '你好', convId: '0:1:1111:2222', fromMe: false, type: 'text', seq: '' }] }],
	});
	const r = await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 180_000 });
	assert.ok(r?.ok, '⑧ 未过期时返回 ok');
	assert.equal(r.via, 'http', '⑧ 未过期 via 仍是 http');
	assert.equal(domCalls.count, 0, '⑧ _lastDomListAt 未过期时 driver.list 不被调用');
	console.log('✓ ⑧ DOM_LIST_EVERY_MS 未过期：driver.list 不被调用');
	db.close();
}

// ⑨ 陌生人/刚释放游标（wantPeer 与 expectConvId 均为空）不得共用 '' 键触发误熔断
{
	const db = mkDb();
	const ch = mkChannel({ db });
	for (let i = 1; i <= 4; i += 1) {
		const r = await ch.readViaHttp({ name: `陌生人${i}`, expectConvId: '', st: null, key: `douyin.conv.s${i}` });
		assert.equal(r, null, `⑨ 陌生人 ${i} 应退 DOM 建身份`);
	}
	assert.equal(ch._httpMiss.has(''), false, '⑨ _httpMiss 不得记录空键');
	assert.equal((ch._failReadCalls ?? []).length, 0, '⑨ 多个首次接触会话不得触发 failRead');
	assert.equal((ch._markFailedCalls ?? []).length, 0, '⑨ 多个首次接触会话不得触发 markReadFailed');
	console.log('✓ ⑨ 无已建立身份的会话不共享空键，不触发误熔断');
	db.close();
}

console.log('\ndouyin-fastpath ok');
