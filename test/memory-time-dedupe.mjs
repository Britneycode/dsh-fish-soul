// 记忆的两处用户反馈（2026-12-01）：
//   ① 「她不知道自己记的事是早中晚还是今天昨天的」——
//      relTime 以前只给「今天 / 昨天」，同一天里早中晚全糊成一个词。
//   ② 「连续 3 天反复记同一件事，别的啥都不记」——
//      同一件事换个说法就判成新记忆（真机截图里 15 条几乎一模一样的「讨论日程模型」）。
//
// 两条都要有断言守着：放宽了判重就必须同时守住「不同的事不能被并掉」。
import assert from 'node:assert/strict';

const sm = await import('../lib/soul-memory.js');
const { daySlot, relTime, sameMeaning, stripUnansweredPrefix } = sm;

// ── ① 时段：同一天里要分得出早中晚 ──
{
	const at = (h, m = 0) => Date.UTC(2026, 11, 1, h - 8, m); // 北京时间 h:m
	const now = at(20);
	assert.equal(daySlot(at(3)), '凌晨');
	assert.equal(daySlot(at(7)), '早上');
	assert.equal(daySlot(at(9)), '上午');
	assert.equal(daySlot(at(12)), '中午');
	assert.equal(daySlot(at(15)), '下午');
	assert.equal(daySlot(at(18)), '傍晚');
	assert.equal(daySlot(at(21)), '晚上');
	assert.equal(daySlot(at(23, 30)), '深夜');

	// 今天要带时段（这是用户抱怨的那一条）
	assert.equal(relTime(at(9), now), '今天上午');
	assert.equal(relTime(at(15), now), '今天下午');
	// 一小时以内仍然是「刚才」——太近的时刻说时段没有信息量
	assert.equal(relTime(at(19, 30), now), '刚才');
	// 昨天 / 前天也要带
	assert.equal(relTime(at(9) - 86_400_000, now), '昨天上午');
	assert.equal(relTime(at(15) - 2 * 86_400_000, now), '前天下午');
	// 再往前只给天数：带上时段只会变长，不会更准
	assert.equal(relTime(at(9) - 4 * 86_400_000, now), '4 天前');
}

// ── ② 判重：同一件事换说法要认得出，不同的事不能并 ──
{
	const same = [
		// 真机截图里那一簇（用户贴的那十几条）
		['今天鱼大与沥青铀矿残渣讨论生成日程模型对AI的影响，发现AI可能误解用户的生活状态',
			'我今天和残渣聊了生成日程模型对AI的影响，发现AI可能会误解生活状态'],
		['今天鱼大与沥青铀矿残渣讨论生成日程模型对AI的影响，发现AI可能误解用户的生活状态',
			'沥青铀矿残渣在调整日程模型时发现AI仍可能误解用户的生活状态'],
		['鱼大今天与沥青铀矿残渣讨论生成日程模型对AI的影响，并分享了调整体验',
			'我（鱼大）：我今天和沥青铀矿残渣聊了生成日程模型对AI的影响，发现AI可能会误解用户'],
		// 一字不差
		['阿六在抖音私信里说（当时没回）：在干嘛呢', '阿六在抖音私信里说（当时没回）：在干嘛呢'],
		// 同一句话重复不同次数：抖音私信里刷表情 / 连打「哈哈」正是这个形态。
		// 长度护栏会把它判成两条（正文 4 字 vs 12 字），但它们是同一条消息。
		['阿六在抖音私信里说（当时没回）：【表情】', '阿六在抖音私信里说（当时没回）：【表情】【表情】【表情】'],
		['阿六在抖音私信里说（当时没回）：哈哈', '阿六在抖音私信里说（当时没回）：哈哈哈哈哈哈'],
	];
	for (const [a, b] of same) {
		assert.equal(sameMeaning(stripUnansweredPrefix(a), stripUnansweredPrefix(b)), true, `该判成同一件事：${a.slice(0, 14)} / ${b.slice(0, 14)}`);
	}

	const differ = [
		// 🔴 主语不同 = 不同的人的事，不能并
		['小明在准备考研', '主人在准备考研'],
		// 否定词不同 = 反义
		['我不喜欢吃辣', '我喜欢吃辣'],
		['Re. 说他明天不上班', 'Re. 说他明天要上班'],
		// 数字不同 = 不同的东西（集数 / 语音时长）
		['我在B站刷到X的视频《全600集》', '我在B站刷到X的视频《全698集》'],
		// 完全不相干
		['主人今天中午吃了牛肉面', '主人明天要去看牙医'],
		['鱼大在调整日程模型', '鱼大在刷B站视频'],
		// 时间不同（明天 / 后天）——长度都没变，只能靠词
		['主人说明天要考试', '主人说后天要考试'],
		// 同一模板下完全不同的两句话（分离包装的意义就在这儿）
		['阿六在抖音私信里说（当时没回）：你好', '阿六在抖音私信里说（当时没回）：你发个表情包给我'],
		['阿六在抖音私信里说（当时没回）：在干嘛呢', '阿六在抖音私信里说（当时没回）：你收藏一下这两个表情包'],
		// 不是整数倍重复 ⇒ 不能靠「共同片段」并掉（语音时长分别是 2323 / 3038 秒）
		['【语音 2323 秒（听不了）】', '【语音 3038 秒（听不了）】'],
	];
	for (const [a, b] of differ) {
		assert.equal(sameMeaning(stripUnansweredPrefix(a), stripUnansweredPrefix(b)), false, `不能并成一条：${a.slice(0, 16)} / ${b.slice(0, 16)}`);
	}
}

// ── ③ 包装剥离：只剥「当时没回」那种模板，普通记忆原样返回 ──
{
	assert.equal(stripUnansweredPrefix('阿六在抖音私信里说（当时没回）：在干嘛呢'), '在干嘛呢');
	assert.equal(stripUnansweredPrefix('阿六在QQ私聊说（当时没回）：我下个月去成都'), '我下个月去成都');
	assert.equal(stripUnansweredPrefix('鱼大在B站私信里说（当时没回）：你好'), '你好');
	// 普通记忆不含模板 ⇒ 一个字都不能动
	assert.equal(stripUnansweredPrefix('主人养了一只叫年糕的猫'), '主人养了一只叫年糕的猫');
	assert.equal(stripUnansweredPrefix(''), '');
}

// ── ④ 真库回归：这条规则不能把「不同的通知」并成一条 ──
{
	// 同一个 UP 主发的两集不同视频：主体完全一样，只有集数不同
	const a = '我在B站刷到呆呆课堂_物理 的视频《全600集〔高中化学〕终于把高中化学做成了动漫片》：讲得挺清楚';
	const b = '我在B站刷到呆呆课堂_物理 的视频《全698集〔高中数学〕终于把高中数学做成了动漫片》：讲得挺清楚';
	assert.equal(sameMeaning(a, b), false, '集数不同就是两条不同的记忆');
}

console.log('✓ 记忆时间感知（早中晚）+ 同一件事换说法去重，且不同的事不被并掉');
