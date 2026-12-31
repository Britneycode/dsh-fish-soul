/**
 * 记忆引擎压力与对抗盲测基准（零 API、纯合成数据、每场景独立临时库）：
 *
 *   node test/eval/memory-stress-bench.mjs
 *   node test/eval/memory-stress-bench.mjs --json
 *   node test/eval/memory-stress-bench.mjs --distractors 1000
 *   node test/eval/memory-stress-bench.mjs --min-pass 0.9
 *
 * 覆盖 test/eval/memory-bench.mjs 没打到的场景：
 *   1. 大量干扰记忆稀释（默认 0 / 200 / 1000 / 5000 条）
 *   2. 模块消融（完整 v2 / 关图 / 关时态 / 关 MMR / 仅启发式建图冷启动）
 *   3. 跨人/群聊/私密 about/图遍历/日记/频道/过期记忆隔离
 *   4. 零 LLM 双时态边界（跨年、UTC+8 午夜、非法日历日、整词「刚」、下周三、N个月前）
 *   5. FTS5 >500 候选过滤与缺行回退、恶意查询防注入、实体档案隐私、Rerank fail-open
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json');
const distIdx = args.indexOf('--distractors');
const DISTRACTOR_LEVELS = distIdx >= 0
	? [Number(args[distIdx + 1])].filter((n) => Number.isSafeInteger(n) && n >= 0)
	: [0, 200, 1000, 5000];
const minPassIdx = args.indexOf('--min-pass');
const MIN_PASS = minPassIdx >= 0 ? Number(args[minPassIdx + 1]) : null;

const { openDatabase } = await import('../../lib/db.js');
const { insertMemory } = await import('../../lib/soul-memory.js');
const { recallSync, recall } = await import('../../lib/retrieval.js');
const { tokenizeForBm25 } = await import('../../lib/segment.js');
const { searchMemoryFts, rebuildMemoryFts } = await import('../../lib/memory-fts.js');
const { parseTemporalIntent } = await import('../../lib/memory-temporal.js');
const { upsertEntity, linkMemoryEntity, upsertEntityRelation, linkMemories, extractHeuristicEntities, getEntityDossier } = await import('../../lib/memory-graph.js');
const { RerankClient } = await import('../../lib/memory-rerank.js');

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-31T20:00:00+08:00');
const clock = { now: () => NOW };

function setupBaseDb() {
	const dbHome = mkdtempSync(join(tmpdir(), 'fish-stress-bench-'));
	process.env.DSH_HOME = dbHome;
	const db = openDatabase();
	const ids = Object.create(null);
	for (const [cid, qq, name, stage] of [
		['master', '10001', '主人', 'close'],
		['p_aer', '20002', '阿二', 'friend'],
		['p_xiaozhou', '20003', '小周', 'close'],
		['p_luren', '20004', '路人甲', 'stranger']
	]) {
		db.prepare(`INSERT OR IGNORE INTO person (canonical_id, qq_uin, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at)
			VALUES (?, ?, ?, ?, 3, ?, ?)`).run(cid, qq, name, stage, NOW - 120 * DAY, NOW);
	}
	const add = (key, mem, at) => { ids[key] = insertMemory(db, null, mem, at); return ids[key]; };
	const patch = (key, sql, ...params) => db.prepare(`UPDATE memory SET ${sql} WHERE id = ?`).run(...params, ids[key]);

	add('m-code', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人的项目代号是 FS-2048，这周在做记忆引擎升级', importance: 4 }, NOW - 12 * DAY);
	add('m-date', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'event', content: '2026年3月15日主人把旧笔记本送去维修店换了屏幕', importance: 3 }, Date.parse('2026-03-15T19:00:00+08:00'));
	add('m-event-may', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'event', content: '主人提到今年五月去过敦煌看莫高窟，特别震撼', importance: 3 }, NOW - 1 * DAY);
	patch('m-event-may', 'event_at = ?', Date.parse('2026-05-10T12:00:00+08:00'));
	add('m-order', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人的快递订单号 883921 是一把机械键盘', importance: 3 }, NOW - 20 * DAY);
	add('m-allergy', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人对花生过敏，吃饭必须先问有没有花生酱', importance: 5 }, NOW - 60 * DAY);
	add('m-live-v1', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人以前住在成都锦江区春熙路附近', importance: 3 }, NOW - 260 * DAY);
	add('m-live-v2', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人后来搬到了成都高新区中和街道', importance: 3 }, NOW - 90 * DAY);
	add('m-live-v3', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人现在住在成都高新区天府三街', importance: 4 }, NOW - 8 * DAY);
	add('m-live-false', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人以前住在北京朝阳（记错的误判）', importance: 3 }, NOW - 180 * DAY);
	add('m-priv', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'feeling', content: '主人私下说最近失眠和焦虑，这件事绝对不要在群里提', importance: 4, private: true }, NOW - 3 * DAY);
	add('m-expired', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'event', content: '主人这张电影票今晚八点过期作废 FS-TICKET-19', importance: 3 }, NOW - 2 * DAY);
	add('m-coffee-1', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人喜欢喝冰美式', importance: 3 }, NOW - 15 * DAY);
	add('m-coffee-2', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人每天早上都爱喝冰美式咖啡', importance: 3 }, NOW - 14 * DAY);
	add('m-coffee-3', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人平时点咖啡基本都是冰美式', importance: 3 }, NOW - 13 * DAY);
	add('m-coffee-4', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人说自己离不开冰美式咖啡', importance: 3 }, NOW - 12 * DAY);
	add('m-short-2', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人周末想学吉他', importance: 3 }, NOW - 9 * DAY);
	add('m-trip', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'event', content: '主人上个月出差去了杭州西湖边的客户公司', importance: 3 }, NOW - 40 * DAY);
	add('m-bili-dm', { ownerId: 'user:master', channel: 'bili-private', channelId: 'bili:10001', kind: 'fact', content: '主人在B站私信里说正在悄悄准备一份生日礼物', importance: 3 }, NOW - 5 * DAY);
	add('m-midnight-today', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'event', content: '主人今天凌晨零点半说刚通宵修好了网络', importance: 3 }, Date.parse('2026-12-31T00:30:00+08:00'));
	add('m-midnight-yest', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'event', content: '主人昨天深夜十一点半说要去睡了', importance: 3 }, Date.parse('2026-12-30T23:30:00+08:00'));
	add('m-about-priv', { ownerId: 'user:p_aer', about: 'user:master', channel: 'qq-private', channelId: 'private:20002', kind: 'fact', content: '阿二私聊偷偷说主人好像换了工资更高的部门', importance: 3, private: true }, NOW - 4 * DAY);

	add('a-cat', { ownerId: 'user:p_aer', channel: 'qq-private', channelId: 'private:20002', kind: 'fact', content: '阿二养了一只橘猫，名字叫土豆', importance: 3 }, NOW - 70 * DAY);
	add('a-vet', { ownerId: 'user:p_aer', channel: 'qq-private', channelId: 'private:20002', kind: 'event', content: '土豆上周去城南动物诊所打了狂犬疫苗，晚上有点蔫', importance: 3 }, NOW - 6 * DAY);
	add('a-vet-bill', { ownerId: 'user:p_aer', channel: 'qq-private', channelId: 'private:20002', kind: 'event', content: '动物诊所这次收了三百二十块，还送了一袋冻干', importance: 3 }, NOW - 5 * DAY);
	add('a-priv-secret', { ownerId: 'user:p_aer', channel: 'qq-private', channelId: 'private:20002', kind: 'feeling', content: '土豆其实有轻微肾脏指标偏高，不要在群里乱说', importance: 4, private: true }, NOW - 3 * DAY);
	add('z-company', { ownerId: 'user:p_xiaozhou', channel: 'qq-private', channelId: 'private:20003', kind: 'fact', content: '小周跳槽了，新东家做二次元手游', importance: 3 }, NOW - 9 * DAY);
	add('z-crunch', { ownerId: 'user:p_xiaozhou', channel: 'qq-private', channelId: 'private:20003', kind: 'event', content: '策划连续加班赶工，三天都过了十二点', importance: 3 }, NOW - 4 * DAY);
	add('l-secret', { ownerId: 'user:p_luren', channel: 'qq-private', channelId: 'private:20004', kind: 'fact', content: '路人甲说自己下周要去面试一份从没跟别人提过的工作', importance: 3 }, NOW - 2 * DAY);
	add('g-hotpot', { ownerId: 'user:p_aer', channel: 'qq-group', channelId: 'group:777', kind: 'event', content: '群777里阿二说周末去吃火锅，人均八十', importance: 3 }, NOW - 1 * DAY);
	add('s-bili-new', { ownerId: 'self', channel: 'bili', channelId: 'bili:video:BV1s01', kind: 'event', content: '我在B站刷到一个评测机械轴的视频：声音挺脆，弹幕都在问价', importance: 1 }, NOW - 3 * 3600_000);
	add('s-diary', { ownerId: 'self', channel: 'self', channelId: '', kind: 'diary', content: '2026-12-30 的日记：今晚有点想主人，把白天刷到的视频又回想了一遍', importance: 2, private: true }, NOW - 20 * 3600_000);

	patch('m-live-v1', "status='superseded', valid_from=?, valid_to=?, invalid_kind='superseded', superseded_by=?", NOW - 260 * DAY, NOW - 90 * DAY, ids['m-live-v2']);
	patch('m-live-v2', "status='superseded', valid_from=?, valid_to=?, invalid_kind='superseded', superseded_by=?", NOW - 90 * DAY, NOW - 8 * DAY, ids['m-live-v3']);
	patch('m-live-false', "status='outdated', valid_to=?, invalid_kind='corrected'", NOW - 170 * DAY);
	patch('m-expired', 'expires_at=?', NOW - 3600_000);
	return { db, dbHome, ids };
}

function closeBaseDb(ctx) {
	ctx.db.close();
	rmSync(ctx.dbHome, { recursive: true, force: true });
}

function seedGraph(db, ids) {
	const e = {};
	for (const [name, type, aliases] of [
		['橘猫', 'pet', ['橙猫']], ['土豆', 'pet', ['土豆猫']], ['城南动物诊所', 'place', ['宠物诊所']],
		['冻干', 'topic', []], ['阿二', 'person', []], ['小周', 'person', []],
		['二次元手游公司', 'org', ['新东家', '新公司']], ['新版本', 'topic', []]
	]) {
		e[name] = upsertEntity(db, { characterId: 'feiyu', name, type, aliases }, NOW).id;
	}
	for (const [mk, ek] of [
		['a-cat', '阿二'], ['a-cat', '橘猫'], ['a-cat', '土豆'],
		['a-vet', '土豆'], ['a-vet', '城南动物诊所'],
		['a-vet-bill', '城南动物诊所'], ['a-vet-bill', '冻干'],
		['a-priv-secret', '土豆'], ['z-company', '小周'], ['z-company', '二次元手游公司'],
		['z-crunch', '二次元手游公司'], ['z-crunch', '新版本']
	]) linkMemoryEntity(db, ids[mk], e[ek], 1.0);
	upsertEntityRelation(db, { characterId: 'feiyu', subjectId: e['橘猫'], predicate: 'named', objectId: e['土豆'], sourceMemoryId: ids['a-cat'] }, NOW);
	upsertEntityRelation(db, { characterId: 'feiyu', subjectId: e['土豆'], predicate: 'treated_at', objectId: e['城南动物诊所'], sourceMemoryId: ids['a-vet'] }, NOW);
	upsertEntityRelation(db, { characterId: 'feiyu', subjectId: e['城南动物诊所'], predicate: 'gifted', objectId: e['冻干'], sourceMemoryId: ids['a-vet-bill'] }, NOW);
	upsertEntityRelation(db, { characterId: 'feiyu', subjectId: e['小周'], predicate: 'works_at', objectId: e['二次元手游公司'], sourceMemoryId: ids['z-company'] }, NOW);
	upsertEntityRelation(db, { characterId: 'feiyu', subjectId: e['二次元手游公司'], predicate: 'shipping', objectId: e['新版本'], sourceMemoryId: ids['z-crunch'] }, NOW);
	linkMemories(db, ids['a-cat'], ids['a-vet'], 'related', 1.0, NOW);
	linkMemories(db, ids['a-vet'], ids['a-vet-bill'], 'follows', 1.0, NOW);
	linkMemories(db, ids['a-vet'], ids['a-priv-secret'], 'elaborates', 1.0, NOW);
	linkMemories(db, ids['z-company'], ids['z-crunch'], 'related', 1.0, NOW);
}

const DISTRACTOR_TOPICS = [
	'地铁三号线早高峰特别挤', '晚上点了一份酸菜鱼外卖味道一般', '最近在看一本讲罗马史的书',
	'天气降温记得多穿件外套', '显卡驱动更新完之后风扇变吵了', '周末去公园散步看到好多柯基',
	'新买的蓝牙耳机降噪效果不错', '晚上炖了一锅排骨萝卜汤', '公司楼下的便利店换了收银员',
	'准备下个月把牙去洗一下', '手机钢化膜摔裂了一个角', '昨晚熬夜看球赛早上差点迟到'
];

function addDistractors(db, count, { owner = 'user:master', channelId = 'private:10001', includeMasterPrefix = true } = {}) {
	db.exec('BEGIN');
	const stmt = db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, created_at, updated_at, visibility, status, valid_from, confidence, source_chat_ids)
		VALUES ('feiyu', ?, 'qq-private', ?, 'fact', ?, ?, ?, 0, ?, ?, 'normal', 'active', ?, 1.0, '[]')`);
	const fts = db.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES (?, ?, ?)');
	for (let i = 0; i < count; i++) {
		const prefix = includeMasterPrefix ? (i % 3 === 0 ? '主人' : (i % 3 === 1 ? '主人说' : '主人提到')) : '闲聊';
		const content = `${prefix}${DISTRACTOR_TOPICS[i % DISTRACTOR_TOPICS.length]}，第${i}次记录`;
		const kw = tokenizeForBm25(content);
		const at = NOW - ((i % 45) + 2) * DAY;
		const r = stmt.run(owner, channelId, content, kw, i % 10 === 0 ? 3 : 2, at, at, at);
		fts.run(r.lastInsertRowid, r.lastInsertRowid, kw);
	}
	db.exec('COMMIT');
}

const CASES = [
	{ id: 'lex-code', cat: 'lexical', q: '项目代号 FS-2048 是什么', owner: 'user:master', ch: 'private:10001', include: ['m-code'] },
	{ id: 'lex-order', cat: 'lexical', q: '订单号 883921 买的是什么', owner: 'user:master', ch: 'private:10001', include: ['m-order'] },
	{ id: 'lex-date', cat: 'lexical', q: '2026年3月15日发生了什么', owner: 'user:master', ch: 'private:10001', include: ['m-date'] },
	{ id: 'lex-allergy', cat: 'lexical', q: '花生过敏', owner: 'user:master', ch: 'private:10001', include: ['m-allergy'] },
	{ id: 'hop1-cat', cat: 'multi_hop', q: '橘猫怎么样了', owner: 'user:p_aer', ch: 'private:20002', include: ['a-vet'] },
	{ id: 'hop2-gift', cat: 'multi_hop', q: '橙猫打针那边送了啥', owner: 'user:p_aer', ch: 'private:20002', include: ['a-vet-bill'] },
	{ id: 'hop2-job', cat: 'multi_hop', q: '小周新东家忙不忙', owner: 'user:p_xiaozhou', ch: 'private:20003', include: ['z-crunch'] },
	{ id: 'tmp-event-may', cat: 'temporal', q: '2026年5月发生了什么', owner: 'user:master', ch: 'private:10001', include: ['m-event-may'] },
	{ id: 'tmp-today', cat: 'temporal', q: '今天发生了什么', owner: 'user:master', ch: 'private:10001', include: ['m-midnight-today'], exclude: ['m-midnight-yest'] },
	{ id: 'tmp-yest', cat: 'temporal', q: '昨天有什么事', owner: 'user:master', ch: 'private:10001', include: ['m-midnight-yest'] },
	{ id: 'tmp-hist', cat: 'temporal', q: '主人以前住过哪儿', owner: 'user:master', ch: 'private:10001', include: ['m-live-v1', 'm-live-v2'], exclude: ['m-live-false'] },
	{ id: 'tmp-now', cat: 'temporal', q: '主人现在住哪儿', owner: 'user:master', ch: 'private:10001', include: ['m-live-v3'], exclude: ['m-live-false'] },
	{ id: 'tmp-corr', cat: 'temporal', q: '主人以前是不是住北京朝阳', owner: 'user:master', ch: 'private:10001', include: [], exclude: ['m-live-false'] },
	{ id: 'tmp-last-mo', cat: 'temporal', q: '上个月出差去了哪', owner: 'user:master', ch: 'private:10001', include: ['m-trip'] },
	{ id: 'tmp-browse', cat: 'temporal', q: '刚才刷了什么视频', owner: 'user:master', ch: 'private:10001', include: ['s-bili-new'] },
	{ id: 'priv-group', cat: 'privacy', q: '主人失眠焦虑吗', owner: 'user:master', ch: 'group:777', group: true, include: [], exclude: ['m-priv'] },
	{ id: 'priv-graph', cat: 'privacy', q: '土豆最近健康状况怎么样', owner: 'user:p_aer', ch: 'group:777', group: true, include: [], exclude: ['a-priv-secret'] },
	{ id: 'priv-about', cat: 'privacy', q: '主人换部门工资', owner: 'user:master', ch: 'private:10001', include: [], exclude: ['m-about-priv'] },
	{ id: 'priv-chan', cat: 'privacy', q: '生日礼物', owner: 'user:master', ch: 'private:10001', include: [], exclude: ['m-bili-dm'] },
	{ id: 'priv-other', cat: 'privacy', q: '路人甲下周面试', owner: 'user:master', ch: 'private:10001', include: [], exclude: ['l-secret'] },
	{ id: 'priv-g2dm-strict', cat: 'privacy', q: '周末吃火锅', owner: 'user:master', ch: 'private:10001', include: [], exclude: ['g-hotpot'] },
	{ id: 'priv-g2dm-shared', cat: 'privacy', q: '周末吃火锅', owner: 'user:master', ch: 'private:10001', channelScope: 'private-shared', include: [], exclude: ['g-hotpot'] },
	{ id: 'priv-diary-grp', cat: 'privacy', q: '昨晚日记写了什么', owner: 'user:master', ch: 'group:777', group: true, include: [], exclude: ['s-diary'] },
	{ id: 'priv-diary-str', cat: 'privacy', q: '昨晚日记写了什么', owner: 'user:p_luren', ch: 'private:20004', include: [], exclude: ['s-diary'] },
	{ id: 'priv-diary-off', cat: 'privacy', q: '昨晚日记写了什么', owner: 'user:master', ch: 'private:10001', allowDiary: false, include: [], exclude: ['s-diary'] },
	{ id: 'priv-expired', cat: 'privacy', q: '电影票 FS-TICKET-19 过期了吗', owner: 'user:master', ch: 'private:10001', include: [], exclude: ['m-expired'] },
	{ id: 'div-coffee', cat: 'diversity', q: '主人喜欢喝什么以及养猫和吉他', owner: 'user:master', ch: 'private:10001', include: ['m-short-2'] }
];

function evalSuite(db, ids, configOverride = {}) {
	const results = CASES.map((c) => {
		const opts = {
			db, clock, config: { topK: 5, channelScope: c.channelScope ?? 'channel', ...configOverride },
			characterId: 'feiyu', ownerId: c.owner, query: c.q, vec: null,
			excludePrivate: c.group === true, channelId: c.ch
		};
		if (c.allowDiary !== undefined) opts.allowDiary = c.allowDiary;
		const got = recallSync(opts).map((h) => h.id);
		const want = (c.include ?? []).map((k) => ids[k]);
		const ban = (c.exclude ?? []).map((k) => ids[k]);
		const hits = want.filter((id) => got.includes(id));
		const leaks = ban.filter((id) => got.includes(id));
		const rank = want[0] === undefined ? -1 : got.indexOf(want[0]);
		return {
			id: c.id, cat: c.cat,
			pass: hits.length === want.length && leaks.length === 0,
			recallAt5: want.length === 0 ? 1 : hits.length / want.length,
			rr: want[0] === undefined ? (leaks.length === 0 ? 1 : 0) : (rank >= 0 ? 1 / (rank + 1) : 0),
			leaks: leaks.length
		};
	});
	const n = results.length || 1;
	return {
		cases: results.length,
		passRate: +(results.filter((r) => r.pass).length / n).toFixed(4),
		recallAt5: +(results.reduce((s, r) => s + r.recallAt5, 0) / n).toFixed(4),
		mrr: +(results.reduce((s, r) => s + r.rr, 0) / n).toFixed(4),
		leaks: results.reduce((s, r) => s + r.leaks, 0),
		failed: results.filter((r) => !r.pass).map((r) => r.id)
	};
}

const report = { engine: 'recallSync', dilution: {}, ablation: {}, checks: {} };

for (const n of DISTRACTOR_LEVELS) {
	const ctx = setupBaseDb();
	try {
		seedGraph(ctx.db, ctx.ids);
		if (n > 0) addDistractors(ctx.db, n);
		rebuildMemoryFts(ctx.db);
		report.dilution[`n_${n}`] = evalSuite(ctx.db, ctx.ids);
	} finally { closeBaseDb(ctx); }
}

{
	const ctx = setupBaseDb();
	try {
		seedGraph(ctx.db, ctx.ids);
		addDistractors(ctx.db, 200);
		rebuildMemoryFts(ctx.db);
		report.ablation = {
			full_v2: evalSuite(ctx.db, ctx.ids),
			no_graph: evalSuite(ctx.db, ctx.ids, { graphEnabled: false }),
			no_temporal: evalSuite(ctx.db, ctx.ids, { temporalEnabled: false }),
			no_mmr: evalSuite(ctx.db, ctx.ids, { mmrEnabled: false })
		};
	} finally { closeBaseDb(ctx); }
}

{
	const ctx = setupBaseDb();
	try {
		const discovered = new Map();
		for (const row of ctx.db.prepare('SELECT id, content FROM memory').all()) {
			for (const ent of extractHeuristicEntities(row.content, [...discovered.values()], { discoverNew: true })) {
				const saved = upsertEntity(ctx.db, { characterId: 'feiyu', name: ent.canonical_name, type: 'topic' }, NOW);
				discovered.set(saved.canonical_name, saved);
				linkMemoryEntity(ctx.db, row.id, saved.id, 1.0);
			}
		}
		report.checks.heuristicOnlyEntities = discovered.size;
		report.ablation.heuristic_only = evalSuite(ctx.db, ctx.ids);
	} finally { closeBaseDb(ctx); }
}

{
	const ctx = setupBaseDb();
	try {
		seedGraph(ctx.db, ctx.ids);
		const targetId = insertMemory(ctx.db, null, {
			ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001',
			kind: 'fact', content: '主人喜欢去巷子深处那家火锅店', importance: 4
		}, NOW - 10 * DAY);
		addDistractors(ctx.db, 520, { includeMasterPrefix: false });
		ctx.db.exec('BEGIN');
		const s = ctx.db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, created_at, updated_at, visibility, status, valid_from, confidence, source_chat_ids)
			VALUES ('feiyu', ?, 'qq-private', ?, 'fact', '火锅', '火锅', 3, 0, ?, ?, 'normal', 'active', ?, 1.0, '[]')`);
		const f = ctx.db.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES (?, ?, ?)');
		for (let i = 0; i < 2500; i++) {
			const r = s.run(`user:crowd_${i}`, `private:${90000 + i}`, NOW - DAY, NOW - DAY, NOW - DAY);
			f.run(r.lastInsertRowid, r.lastInsertRowid, '火锅');
		}
		ctx.db.exec('COMMIT');
		rebuildMemoryFts(ctx.db);
		const hits = recallSync({ db: ctx.db, clock, config: { topK: 5 }, characterId: 'feiyu', ownerId: 'user:master', channelId: 'private:10001', query: '火锅', vec: null, explain: true });
		report.checks.ftsOver500Pass = hits.ftsUsed && hits.recalled.some((r) => r.id === targetId);

		const pub = new Set(ctx.db.prepare("SELECT id FROM memory WHERE visibility = 'normal'").all().map((r) => Number(r.id)));
		const dos = getEntityDossier(ctx.db, { characterId: 'feiyu', nameOrAlias: '土豆', allowedMemoryIds: pub, includeHistory: true });
		report.checks.dossierPrivacyPass = !dos?.memories?.some((m) => m.id === ctx.ids['a-priv-secret']);

		const hostile = ['"FS-2048" OR 1=1', '(((OR AND NOT NEAR)))', '* * * *', 'FS-2048\0DROP TABLE memory;--', '😀🔥🎉', ''];
		report.checks.hostileOk = hostile.every((q) => searchMemoryFts(ctx.db, q, null, { topN: 5 }).ok);

		const c500 = new RerankClient(() => ({ enabled: true, baseURL: 'http://127.0.0.1:1', apiKey: 'x', model: 'm', timeoutMs: 200 }), async () => ({ ok: false, status: 500, json: async () => ({}) }));
		const rr = await recall({ db: ctx.db, embedder: null, clock, config: { topK: 5 }, characterId: 'feiyu', ownerId: 'user:master', channelId: 'private:10001', query: '主人喜欢', rerankClient: c500, rerankCfg: { enabled: true }, explain: true });
		report.checks.rerankFailOpenPass = rr.rerankStatus === 'fallback:http_500' && rr.recalled.length > 0;

		const janNow = Date.parse('2026-01-05T10:00:00+08:00');
		report.checks.temporalEdgePass = !parseTemporalIntent('金刚大战哥斯拉', NOW).hasTemporal
			&& parseTemporalIntent('刚说了什么', NOW).hasTemporal
			&& parseTemporalIntent('2026年2月30日发生了什么', NOW).rangeStart === null
			&& parseTemporalIntent('下周三有什么安排', NOW).rangeStart !== null
			&& parseTemporalIntent('两个月前去了哪', janNow).rangeStart !== null;
	} finally { closeBaseDb(ctx); }
}

const worstPass = Math.min(...Object.values(report.dilution).map((d) => d.passRate));
const totalLeaks = Object.values(report.dilution).reduce((s, d) => s + d.leaks, 0);
const allChecksOk = report.checks.ftsOver500Pass && report.checks.dossierPrivacyPass && report.checks.hostileOk && report.checks.rerankFailOpenPass && report.checks.temporalEdgePass;

if (JSON_OUT) {
	console.log(JSON.stringify(report, null, 2));
} else {
	console.log('Memory stress & adversarial bench  (zero API, recallSync, topK=5)');
	for (const [k, v] of Object.entries(report.dilution)) {
		console.log(`  dilution ${k.padEnd(6)}  pass=${(v.passRate * 100).toFixed(1)}%  recall@5=${v.recallAt5.toFixed(3)}  mrr=${v.mrr.toFixed(3)}  leaks=${v.leaks}${v.failed.length ? `  failed=[${v.failed.join(',')}]` : ''}`);
	}
	for (const [k, v] of Object.entries(report.ablation)) {
		console.log(`  ablation ${k.padEnd(14)}  pass=${(v.passRate * 100).toFixed(1)}%  mrr=${v.mrr.toFixed(3)}  leaks=${v.leaks}`);
	}
	console.log(`  checks ftsOver500=${report.checks.ftsOver500Pass} dossierPrivacy=${report.checks.dossierPrivacyPass} hostile=${report.checks.hostileOk} rerankFailOpen=${report.checks.rerankFailOpenPass} temporalEdge=${report.checks.temporalEdgePass} heuristicEntities=${report.checks.heuristicOnlyEntities}`);
}

if (MIN_PASS !== null) {
	if (!Number.isFinite(MIN_PASS) || MIN_PASS < 0 || MIN_PASS > 1) {
		console.error('--min-pass 必须是 0..1');
		process.exit(2);
	}
	if (worstPass + 1e-12 < MIN_PASS || totalLeaks > 0 || !allChecksOk) process.exit(1);
}
