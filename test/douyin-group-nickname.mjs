// #342：抖音群聊昵称取不到（person 表里大量「群友XXXX」占位）。
//
// 根因是两条数据源各缺一半：
//   · 接口路（protobuf / 快路径）有 senderId + sec_uid，**没有昵称**；
//   · DOM 路（avatarName）有昵称，**没有 uid**。
//
// 修法：
//   ① DOM 选择器补上真实的 `MessageBoxMessageTitleavatarName`（旧词根命中 0）；
//   ② 接口路按消息 #14 的 sec_uid 调 IM 用户资料接口换昵称，再回填 senderName。
//
// 这里打的是真入口：readAllConversations 用真实抓包 fixture，fillGroupSenderNames
// 走真的 DouyinChannel.readConversation 接线，不是复制一份逻辑。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { senderNameOf } from '../lib/channels/vendor/douyin-bridge/douyin-dm.mjs';
import { readAllConversations } from '../lib/douyin-http-fast.js';
import { fillGroupSenderNames } from '../lib/channels/douyin-fastpath.js';
import { groupSender } from '../lib/channels/douyin-pure.js';
import { DouyinChannel } from '../lib/channels/douyin.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = readFileSync(join(HERE, 'fixtures', 'douyin-get_message_by_init.bin'));
const ok = (m) => console.log('✓', m);

/** 模拟页面：只有 avatarName 节点存在；不含该词根的选择器一律命中 0。 */
const boxWithAvatarName = (text) => ({
	querySelector(sel) {
		if (sel.includes('MessageBoxMessageTitleavatarName')) return { innerText: text, textContent: text };
		return null;
	},
});

// ── ① DOM 选择器：avatarName 命中真名；头衔 / 超长 / 落空都不编名字 ──
{
	assert.equal(senderNameOf(boxWithAvatarName('测试昵称·甲')), '测试昵称·甲', 'avatarName 里的真名要取到');
	assert.equal(senderNameOf({ querySelector: () => null }), '', '选择器落空时返回空串');
	// 回退成旧词根（去掉 avatarName）时，上面第一条会变红 —— 这就是 #342 第二节的回归点。
	assert.equal(senderNameOf(boxWithAvatarName('测试昵称·甲\n管理员')), '', '多行（头衔）不算名字');
	assert.equal(senderNameOf(boxWithAvatarName('x'.repeat(41))), '', '超长不算名字');
	ok('DOM：avatarName 命中真名，管理员头衔 / 超长不误吞');
}

// ── ② 快路径：消息要带 #14 sec_uid（补昵称的唯一线索）──
{
	const SELF_UID = '146711185479164';
	const fetchImpl = async (url) => {
		const u = String(url);
		if (u.includes('/user/profile/self/')) {
			return { status: 200, ok: true, json: async () => ({ user: { uid: SELF_UID } }) };
		}
		if (u.includes('/message/get_message_by_init')) {
			return {
				status: 200,
				ok: true,
				arrayBuffer: async () => FIXTURE.buffer.slice(FIXTURE.byteOffset, FIXTURE.byteOffset + FIXTURE.byteLength),
			};
		}
		throw new Error(`未预期的请求：${u}`);
	};
	const r = await readAllConversations({ cookie: 'sessionid=fake', fetchImpl });
	assert.equal(r.ok, true, '真实 fixture 要能解出消息');
	const msgs = r.conversations.flatMap((c) => c.messages).filter((m) => m.text);
	assert.ok(msgs.length > 0, 'fixture 里应有带正文的消息');
	assert.ok(
		msgs.every((m) => String(m.senderId ?? '') !== '' && String(m.secUid ?? '') !== ''),
		'有正文的消息必须同时带 senderId + sec_uid',
	);
	ok('快路径：get_message_by_init 的 #14 sec_uid 被解出来');
}

// ── ③ 补名：sec_uid → 昵称，按返回的 uid 回填到每条消息 ──
{
	const msgs = [
		{ senderId: '111', secUid: 'SEC_A', fromMe: false, text: '在吗' },
		{ senderId: '111', secUid: 'SEC_A', fromMe: false, text: '再一句' },
		{ senderId: '222', secUid: 'SEC_B', fromMe: false, text: '来了' },
		{ senderId: '333', secUid: 'SEC_ME', fromMe: true, text: '我' },
	];
	const reqs = [];
	const ctx = {
		http: {
			imUserInfo: async (secs) => {
				reqs.push([...secs]);
				return { ok: true, data: [{ uid: '111', nickname: '甲' }, { uid: '222', nickname: '乙' }] };
			},
		},
	};
	await fillGroupSenderNames(ctx, msgs, {});
	assert.equal(msgs[0].senderName, '甲');
	assert.equal(msgs[1].senderName, '甲');
	assert.equal(msgs[2].senderName, '乙');
	assert.equal(msgs[3].senderName, undefined, '自己发的不用补');
	assert.equal(reqs.length, 1, '同一批发送者只查一次');
	assert.deepEqual([...reqs[0]].sort(), ['SEC_A', 'SEC_B'], '只查缺名字的人');
	ok('接口路：sec_uid → 昵称，按 uid 回填到每条消息');
}

// ── ④ 已学成员跳过；请求失败静默（不影响消息入库）──
{
	const reqs = [];
	const ctx = {
		http: {
			imUserInfo: async (secs) => {
				reqs.push(secs);
				return { ok: true, data: [{ uid: '555', nickname: '丙' }] };
			},
		},
	};
	const known = [{ senderId: '555', secUid: 'SEC_KNOWN', fromMe: false, text: 'x' }];
	await fillGroupSenderNames(ctx, known, { 555: '丙' });
	assert.equal(reqs.length, 0, 'cursor 里已学到的人不再请求');

	const bad = [{ senderId: '444', secUid: 'SEC_DOWN', fromMe: false, text: 'x' }];
	const ctxBad = { http: { imUserInfo: async () => { throw new Error('network'); } } };
	await fillGroupSenderNames(ctxBad, bad, {});
	assert.equal(bad[0].senderName, undefined, '补名失败不改动消息');
	ok('补名：已学成员跳过；失败静默，不影响入库');
}

// ── ⑤ 接线：readConversation 的群分支真的会补名（不是只导出函数）──
{
	const GROUP_CONV = '111222333444555666:777888999000111222:0';
	const SENDER = '1467111854790910';
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const got = [];
	const ch = new DouyinChannel({
		db,
		host: {},
		getConfig: () => ({ groups: [] }),
		selfSecUid: '9000000000000000001',
		driver: {
			read: async () => ({
				ok: true,
				convId: GROUP_CONV,
				messages: [{ fromMe: false, seq: '900', text: '有人一起玩吗', time: Date.now(), senderId: SENDER, secUid: 'SEC_E2E', convId: GROUP_CONV, convType: 2 }],
			}),
		},
		onMessage: async (m) => { got.push(m); return { queued: true }; },
		http: { imUserInfo: async () => ({ ok: true, data: [{ uid: SENDER, nickname: '真名甲' }] }) },
	});
	try {
		await ch.readConversation({ c: { time: '' }, name: '测试群', key: 'conv-e2e', st: null, sig: 'new', unread: true });
		const row = db.prepare("SELECT payload FROM douyin_inbox WHERE channel_id='douyin-group:测试群'").get();
		assert.notEqual(row, undefined, '群消息要入库');
		const p = JSON.parse(row.payload);
		assert.equal(p.nickname, '真名甲', '接口路群消息要落真名（接线：fillGroupSenderNames 真的被调用了）');
		assert.equal(p.userId, `douyin:${SENDER}`, '身份键仍是发送者 uid');
		assert.equal(got.length, 1);
	} finally {
		db.close();
	}
	ok('接线：readConversation 群分支按 sec_uid 补名后再入库');
}

// ── ⑥ 有真名就不再落占位；仍无名字时保留占位（历史 53 个不回填）──
{
	const named = groupSender({ senderId: '111', secUid: 'SEC_A', fromMe: false, senderName: '甲', text: 'hi' }, {});
	assert.equal(named.nickname, '甲');
	assert.ok(!named.nickname.startsWith('群友'), '有真名时不能落占位');
	const unknown = groupSender({ senderId: '1467111854790910', fromMe: false, text: 'hi' }, {});
	assert.equal(unknown.nickname, '群友0910', '仍无名字时保留占位（不回填历史）');
	ok('落库效果：有名字用真名；没名字才落占位');
}

// ── ⑦ imUserInfo：URL / POST body / Cookie 头 / 超时 / 响应映射（假 fetch，不联网）──
{
	const oldHome = process.env.DSH_HOME;
	process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-dy-imuser-'));
	try {
		const { DouyinHttp } = await import('../lib/douyin-http.js');

		/** 假客户端：注入 cookie，跳过 ensureCookies 的 CDP 抓取。 */
		const makeHttp = (fetchImpl) => {
			const http = new DouyinHttp({ cdpPort: 0, fetchImpl });
			http.jar = new Map([['sessionid', 'SID_TEST'], ['UIFID', 'UF_TEST']]);
			http.loaded = true;
			return http;
		};

		const calls = [];
		const http = makeHttp(async (url, init) => {
			calls.push({ url: String(url), init });
			return { ok: true, status: 200, json: async () => ({ data: [{ uid: '111', nickname: '甲' }, { uid: '222', nickname: '乙' }] }) };
		});
		const r = await http.imUserInfo(['SEC_A', 'SEC_B', 'SEC_A', '  ']);
		assert.equal(r.ok, true, '有数据时 ok 为 true');
		assert.deepEqual(r.data, [{ uid: '111', nickname: '甲' }, { uid: '222', nickname: '乙' }], '响应 data 原样映射');

		assert.equal(calls.length, 1, '一次调用只发一个请求');
		const { url, init } = calls[0];
		assert.ok(url.includes('/aweme/v1/web/im/user/info/'), `URL 要打 IM 用户资料接口，实际 ${url}`);
		assert.equal(init.method, 'POST', '必须是 POST');
		assert.equal(init.headers.Cookie, 'sessionid=SID_TEST; UIFID=UF_TEST', 'Cookie 头要带上登录态');
		assert.match(init.headers['Content-Type'], /application\/x-www-form-urlencoded/);
		assert.ok(init.body.startsWith('sec_user_ids='), `body 字段名是 sec_user_ids，实际 ${init.body}`);
		assert.equal(
			new URLSearchParams(init.body).get('sec_user_ids'),
			JSON.stringify(['SEC_A', 'SEC_B']),
			'body = sec_user_ids=<urlencoded JSON>，去重后保持顺序',
		);
		assert.ok(init.signal instanceof AbortSignal, '必须有超时 signal');
		assert.equal(init.signal.aborted, false, '请求发出时 signal 未触发');

		const httpBad = makeHttp(async () => ({ ok: false, status: 403, json: async () => ({}) }));
		assert.deepEqual(await httpBad.imUserInfo(['SEC_A']), { ok: false, data: [] }, '非 2xx 按失败处理');

		let emptyCalls = 0;
		const httpEmpty = makeHttp(async () => {
			emptyCalls += 1;
			return { ok: true, status: 200, json: async () => ({ data: [{ uid: '1', nickname: 'x' }] }) };
		});
		assert.deepEqual(await httpEmpty.imUserInfo([]), { ok: false, data: [] }, '空输入直接失败');
		assert.equal(emptyCalls, 0, '空输入不发请求');

		// 大群首读：补名最多发 2 批（每批 20 个），避免把读循环卡住；剩下的靠后续轮询缓存补齐。
		const many = Array.from({ length: 45 }, (_, i) => ({ senderId: String(1000 + i), secUid: `SEC_${i}`, fromMe: false, text: 'x' }));
		const batches = [];
		const ctxMany = { http: { imUserInfo: async (secs) => { batches.push(secs); return { ok: true, data: [] }; } } };
		await fillGroupSenderNames(ctxMany, many, {});
		assert.equal(batches.length, 2, `补名批次要有上限，实际 ${batches.length}`);
		assert.equal(batches[0].length, 20, '第一批 20 个');
		ok('imUserInfo：URL / POST body / Cookie / 超时 / 响应映射；补名批次有上限');
	} finally {
		if (oldHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = oldHome;
	}
}
