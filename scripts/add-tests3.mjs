import { readFileSync, writeFileSync } from 'node:fs';

// ① memory-time-dedupe：补「重复次数不同也算同一条」
{
	const P = 'test/memory-time-dedupe.mjs';
	let src = readFileSync(P, 'utf8');
	const anchor = `		// 一字不差
		['阿六在抖音私信里说（当时没回）：在干嘛呢', '阿六在抖音私信里说（当时没回）：在干嘛呢'],`;
	const add = `		// 一字不差
		['阿六在抖音私信里说（当时没回）：在干嘛呢', '阿六在抖音私信里说（当时没回）：在干嘛呢'],
		// 同一句话重复不同次数：抖音私信里刷表情 / 连打「哈哈」正是这个形态。
		// 长度护栏会把它判成两条（正文 4 字 vs 12 字），但它们是同一条消息。
		['阿六在抖音私信里说（当时没回）：【表情】', '阿六在抖音私信里说（当时没回）：【表情】【表情】【表情】'],
		['阿六在抖音私信里说（当时没回）：哈哈', '阿六在抖音私信里说（当时没回）：哈哈哈哈哈哈'],`;
	if (!src.includes(anchor)) { console.error('no anchor in dedupe test'); process.exit(1); }
	src = src.replace(anchor, add);

	// 反方向：不是整数倍重复的都不能并
	const anchor2 = `		['阿六在抖音私信里说（当时没回）：在干嘛呢', '阿六在抖音私信里说（当时没回）：你收藏一下这两个表情包'],`;
	const add2 = `		['阿六在抖音私信里说（当时没回）：在干嘛呢', '阿六在抖音私信里说（当时没回）：你收藏一下这两个表情包'],
		// 不是整数倍重复 ⇒ 不能因为「有共同片段」就并掉
		['主人喜欢猫和狗', '主人喜欢猫和狗和兔子'],
		['【语音 2323 秒（听不了）】', '【语音 3038 秒（听不了）】'],`;
	if (!src.includes(anchor2)) { console.error('no anchor2 in dedupe test'); process.exit(1); }
	src = src.replace(anchor2, add2);
	writeFileSync(P, src);
	console.log('ok dedupe test');
}

// ② douyin-cookie-refresh：补 TTL 节流
{
	const P = 'test/douyin-cookie-refresh.mjs';
	let src = readFileSync(P, 'utf8');
	const tail = "console.log('\\ndouyin-cookie-refresh ok');";
	if (!src.includes(tail)) { console.error('no tail'); process.exit(1); }
	const add = `// ── ⑨ TTL 刷新必须节流 ──
//    cookieAgeMs() 在「不知道落盘时间」时返回 Infinity，而 Infinity > TTL 恒真 ⇒
//    不节流就是**每轮轮询都去 CDP 抓一次**（最坏 5s + 10s），把快路径的意义全吃掉。
{
	let refreshed = 0;
	const ctx = {
		douyinCookieText: () => 'sessionid=OLD',
		host: { loggedIn: true },
		notify: () => {},
		drainInbox: async () => {},
		driver: { checkLogin: async () => true, list: async () => ({ ok: true, conversations: [] }) },
		http: { cookieAgeMs: () => Infinity }, // 老文件没有 savedAt 就是这个值
		async refreshCookies() { refreshed++; return false; },
		_httpBatch: null,
		_lastDomListAt: Date.now(),
		log: () => {},
	};
	const readAllConversations = async () => ({ ok: true, myUid: '1111', conversations: [] });
	for (let i = 0; i < 5; i++) {
		await resolveConversationList({ ctx, readAllConversations, readLimit: 20, domListEveryMs: 180_000 });
	}
	assert.equal(refreshed, 1, '⑨ cookieAgeMs=Infinity 时 5 轮只该抓一次（节流 1 小时），实际 ' + refreshed);
	console.log('✓ ⑨ TTL 刷新节流：未知保存时间也只抓一次');
}

${tail}`;
	src = src.replace(tail, add);
	writeFileSync(P, src);
	console.log('ok cookie test');
}
