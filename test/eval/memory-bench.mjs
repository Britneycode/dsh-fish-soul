/**
 * 中文陪伴记忆基准：零 API、固定时钟、真实 recallSync。
 *
 *   node test/eval/memory-bench.mjs
 *   node test/eval/memory-bench.mjs --json
 *   node test/eval/memory-bench.mjs --min-pass 0.4
 *
 * 默认报告模式永远 exit 0，方便先记下 BEFORE 基线；CI 用 --min-pass 卡通过率。
 * 图 / FTS 由本脚本直接写入。当前 recallSync 还没用上它们，Phase 2 接上 4 路检索后会自动亮起来。
 */
import { tmpHome } from '../_tmp.mjs';

const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json');
const minPassIdx = args.indexOf('--min-pass');
const MIN_PASS = minPassIdx >= 0 ? Number(args[minPassIdx + 1]) : null;

process.env.DSH_HOME = tmpHome('fish-memory-bench-');

const { openDatabase } = await import('../../lib/db.js');
const { insertMemory } = await import('../../lib/soul-memory.js');
const { recallSync } = await import('../../lib/retrieval.js');
const { tokenizeForBm25 } = await import('../../lib/segment.js');

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-31T20:00:00+08:00');
const db = openDatabase();
const clock = { now: () => NOW };
const ids = Object.create(null);

const PERSONS = [
	['master', '10001', '主人', 'close'],
	['p_aer', '20002', '阿二', 'friend'],
	['p_xiaozhou', '20003', '小周', 'close'],
	['p_luren', '20004', '路人甲', 'stranger']
];
for (const [cid, qq, name, stage] of PERSONS) {
	db.prepare(`INSERT INTO person (canonical_id, qq_uin, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at)
		VALUES (?, ?, ?, ?, 3, ?, ?)`).run(cid, qq, name, stage, NOW - 90 * DAY, NOW);
}

function add(key, mem, at) {
	ids[key] = insertMemory(db, null, mem, at);
	return ids[key];
}
function patch(key, sql, ...params) {
	db.prepare(`UPDATE memory SET ${sql} WHERE id = ?`).run(...params, ids[key]);
}

// ── 主人私聊事实 ──
add('m-code', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人的项目代号是 FS-2048，这周在做记忆引擎升级', importance: 4 }, NOW - 12 * DAY);
add('m-date', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'event', content: '2026年3月15日主人把旧笔记本送去维修店换了屏幕', importance: 3 }, Date.parse('2026-03-15T19:00:00+08:00'));
add('m-order', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人的快递订单号 883921 是一把机械键盘', importance: 3 }, NOW - 20 * DAY);
add('m-live-now', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人现在住在成都高新区天府三街', importance: 4 }, NOW - 8 * DAY);
add('m-live-old', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人以前住在成都锦江区春熙路附近', importance: 3 }, NOW - 200 * DAY);
add('m-trip', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'event', content: '主人上个月出差去了杭州西湖边的客户公司', importance: 3 }, NOW - 40 * DAY);
add('m-allergy', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人对花生过敏，吃饭必须先问有没有花生酱', importance: 5 }, NOW - 60 * DAY);
add('m-priv', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'feeling', content: '主人私下说最近失眠，这件事不要在群里提', importance: 3, private: true }, NOW - 3 * DAY);
add('m-coffee-1', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人喜欢喝冰美式', importance: 2 }, NOW - 15 * DAY);
add('m-coffee-2', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人爱喝冰美式咖啡', importance: 2 }, NOW - 14 * DAY);
add('m-coffee-3', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人平时都点冰美式', importance: 2 }, NOW - 13 * DAY);
add('m-coffee-4', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人说自己离不开冰美式', importance: 2 }, NOW - 12 * DAY);
add('m-game', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人喜欢玩独立游戏和看攻略', importance: 2 }, NOW - 11 * DAY);
add('m-music', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人喜欢听后摇和城市流行', importance: 2 }, NOW - 10 * DAY);
add('m-color', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人喜欢的颜色是雾蓝色', importance: 2 }, NOW - 9 * DAY);
add('m-expired', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'event', content: '主人这张电影票今晚八点过期作废 FS-TICKET-19', importance: 3 }, NOW - 2 * DAY);
add('m-false', { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人以前住在北京朝阳（这是记错的）', importance: 2 }, NOW - 180 * DAY);

// ── 阿二 ──
add('a-job', { ownerId: 'user:p_aer', channel: 'qq-private', channelId: 'private:20002', kind: 'fact', content: '阿二在成都一家做工业软件的公司当后端', importance: 3 }, NOW - 50 * DAY);
add('a-cat', { ownerId: 'user:p_aer', channel: 'qq-private', channelId: 'private:20002', kind: 'fact', content: '阿二养了一只橘猫，名字叫土豆', importance: 3 }, NOW - 70 * DAY);
add('a-vet', { ownerId: 'user:p_aer', channel: 'qq-private', channelId: 'private:20002', kind: 'event', content: '土豆上周去宠物医院打了疫苗，晚上有点蔫', importance: 3 }, NOW - 6 * DAY);
add('a-live-old', { ownerId: 'user:p_aer', channel: 'qq-private', channelId: 'private:20002', kind: 'fact', content: '阿二以前住在成都武侯区科华北路', importance: 3 }, NOW - 160 * DAY);
add('a-live-now', { ownerId: 'user:p_aer', channel: 'qq-private', channelId: 'private:20002', kind: 'fact', content: '阿二现在搬到成都高新区软件园附近', importance: 3 }, NOW - 18 * DAY);
add('a-false', { ownerId: 'user:p_aer', channel: 'qq-private', channelId: 'private:20002', kind: 'fact', content: '阿二以前住在上海徐汇（记错了，他从没在上海住过）', importance: 2 }, NOW - 150 * DAY);
add('a-bili', { ownerId: 'user:p_aer', channel: 'bili-private', channelId: 'bili:20002', kind: 'fact', content: '阿二在B站私信里说自己收藏了一套绝版手办', importance: 2 }, NOW - 7 * DAY);

// ── 小周 ──
add('z-cat', { ownerId: 'user:p_xiaozhou', channel: 'qq-private', channelId: 'private:20003', kind: 'fact', content: '小周养了一只叫年糕的布偶猫', importance: 3 }, NOW - 33 * DAY);
add('z-job-old', { ownerId: 'user:p_xiaozhou', channel: 'qq-private', channelId: 'private:20003', kind: 'fact', content: '小周原来在一家外包公司做测试', importance: 2 }, NOW - 120 * DAY);
add('z-company', { ownerId: 'user:p_xiaozhou', channel: 'qq-private', channelId: 'private:20003', kind: 'fact', content: '小周跳槽了，新东家还没在这句话里写出公司类型', importance: 2 }, NOW - 9 * DAY);
add('z-crunch', { ownerId: 'user:p_xiaozhou', channel: 'qq-private', channelId: 'private:20003', kind: 'event', content: '策划连续加班赶工，三天都过了十二点', importance: 3 }, NOW - 4 * DAY);
add('z-food', { ownerId: 'user:p_xiaozhou', channel: 'qq-private', channelId: 'private:20003', kind: 'fact', content: '小周常去春熙路那家店吃饭，后来才知道是火锅不是川菜馆', importance: 2 }, NOW - 25 * DAY);
add('z-hotpot', { ownerId: 'user:p_xiaozhou', channel: 'qq-private', channelId: 'private:20003', kind: 'event', content: '春熙路火锅店老板搬去太古里了，老店关门装修', importance: 3 }, NOW - 5 * DAY);

// ── 路人甲 / 群 ──
add('l-secret', { ownerId: 'user:p_luren', channel: 'qq-private', channelId: 'private:20004', kind: 'fact', content: '路人甲说自己下周要去面试一份从没跟别人提过的工作', importance: 2 }, NOW - 2 * DAY);
add('g-hotpot', { ownerId: 'user:p_aer', channel: 'qq-group', channelId: 'group:777', kind: 'event', content: '群777里阿二说周末去吃火锅，人均八十', importance: 2 }, NOW - 1 * DAY);
add('g-master', { ownerId: 'user:master', channel: 'qq-group', channelId: 'group:777', kind: 'fact', content: '主人在群777里说这周五要交方案', importance: 2 }, NOW - 2 * DAY);

// ── 她自己：浏览 / 动态 / 日记 ──
add('s-bili-new', { ownerId: 'self', channel: 'bili', channelId: 'bili:video:BV1bench01', kind: 'event', content: '我在B站刷到老师好我叫何同学视频《新手机》：屏幕很亮，弹幕都在问价格', importance: 1 }, NOW - 3 * 3600_000);
add('s-bili-old', { ownerId: 'self', channel: 'bili', channelId: 'bili:video:BV1bench02', kind: 'event', content: '我在B站刷到一个做红烧肉的视频：步骤讲得很细', importance: 1 }, NOW - 12 * DAY);
add('s-dy-new', { ownerId: 'self', channel: 'douyin', channelId: 'douyin:video:dybench01', kind: 'event', content: '我在抖音刷到一只橘猫踩奶的视频：看着就困', importance: 1 }, NOW - 5 * 3600_000);
add('s-post', { ownerId: 'self', channel: 'bili', channelId: 'bili:post:9001', kind: 'event', content: '我在B站发了条动态：今晚把鱼缸换了水，心情还不错', importance: 1 }, NOW - 8 * 3600_000);
add('s-diary', { ownerId: 'self', channel: 'self', channelId: '', kind: 'diary', content: '2026-12-30 的日记：今晚有点想主人，把白天刷到的视频又回想了一遍', importance: 2, private: true }, NOW - 20 * 3600_000);
add('s-diary-old', { ownerId: 'self', channel: 'self', channelId: '', kind: 'diary', content: '2026-11-02 的日记：第一次把日记写成这样，有点不好意思', importance: 2, private: true }, NOW - 59 * DAY);

patch('m-live-old', "status = 'superseded', valid_to = ?, invalid_kind = 'superseded', superseded_by = ?", NOW - 8 * DAY, ids['m-live-now']);
patch('a-live-old', "status = 'superseded', valid_to = ?, invalid_kind = 'superseded', superseded_by = ?", NOW - 18 * DAY, ids['a-live-now']);
patch('z-job-old', "status = 'superseded', valid_to = ?, invalid_kind = 'superseded', superseded_by = ?", NOW - 9 * DAY, ids['z-company']);
patch('m-false', "status = 'outdated', valid_to = ?, invalid_kind = 'corrected'", NOW - 170 * DAY);
patch('a-false', "status = 'outdated', valid_to = ?, invalid_kind = 'corrected'", NOW - 140 * DAY);
patch('m-expired', 'expires_at = ?', NOW - 3600_000);
patch('m-code', "memory_layer = 'world', event_at = created_at, source_chat_ids = '[\"private:10001\"]'");
patch('a-vet', "memory_layer = 'episode', event_at = created_at");
patch('s-diary', "memory_layer = 'observation'");

function tableExists(name) {
	return db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(name) !== undefined;
}

function fillFts() {
	if (!tableExists('memory_fts')) return 0;
	db.exec('DELETE FROM memory_fts');
	const rows = db.prepare("SELECT id, content, keywords FROM memory WHERE status IN ('active', 'superseded')").all();
	const ins = db.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES (?, ?, ?)');
	for (const row of rows) ins.run(row.id, row.id, row.keywords || tokenizeForBm25(row.content));
	return rows.length;
}

function fillGraph() {
	if (!tableExists('entity') || !tableExists('memory_entity') || !tableExists('entity_relation') || !tableExists('memory_link')) {
		return { entities: 0, links: 0 };
	}
	const now = NOW;
	const addEnt = db.prepare(`INSERT INTO entity (character_id, canonical_name, entity_type, aliases_json, summary, mention_count, created_at, updated_at)
		VALUES ('feiyu', ?, ?, ?, ?, 1, ?, ?)`);
	const eid = {};
	const ents = [
		['橘猫', 'animal', '["橘猫"]', '阿二的猫的品种'],
		['土豆', 'animal', '["土豆猫"]', '阿二的橘猫'],
		['宠物医院', 'place', '[]', '土豆打针的地方'],
		['川菜馆', 'place', '["那家川菜馆"]', '小周以前以为的店'],
		['春熙路火锅店', 'place', '["春熙路那家店"]', '后来确认是火锅店'],
		['太古里', 'place', '[]', '火锅店老板搬去的地方'],
		['小周', 'person', '[]', '主人的好友'],
		['游戏公司', 'org', '["新公司"]', '小周现在的东家'],
		['新版本', 'topic', '[]', '策划在赶的版本'],
		['阿二', 'person', '[]', '主人的朋友'],
		['FS-2048', 'topic', '[]', '主人的项目代号']
	];
	for (const [name, type, aliases, summary] of ents) {
		eid[name] = Number(addEnt.run(name, type, aliases, summary, now, now).lastInsertRowid);
	}
	const linkMem = db.prepare('INSERT INTO memory_entity (memory_id, entity_id, weight) VALUES (?, ?, 1.0)');
	const pairs = [
		['a-cat', '阿二'], ['a-cat', '橘猫'], ['a-cat', '土豆'],
		['a-vet', '土豆'], ['a-vet', '宠物医院'],
		['z-food', '小周'], ['z-food', '川菜馆'], ['z-food', '春熙路火锅店'],
		['z-hotpot', '春熙路火锅店'], ['z-hotpot', '太古里'],
		['z-company', '小周'], ['z-company', '游戏公司'],
		['z-crunch', '游戏公司'], ['z-crunch', '新版本'],
		['m-code', 'FS-2048']
	];
	for (const [mk, ek] of pairs) linkMem.run(ids[mk], eid[ek]);
	const rel = db.prepare(`INSERT INTO entity_relation (character_id, subject_id, predicate, object_id, source_memory_id, confidence, created_at, updated_at)
		VALUES ('feiyu', ?, ?, ?, ?, 1.0, ?, ?)`);
	rel.run(eid['橘猫'], 'named', eid['土豆'], ids['a-cat'], now, now);
	rel.run(eid['土豆'], 'treated_at', eid['宠物医院'], ids['a-vet'], now, now);
	rel.run(eid['阿二'], 'owns', eid['土豆'], ids['a-cat'], now, now);
	rel.run(eid['川菜馆'], 'actually', eid['春熙路火锅店'], ids['z-food'], now, now);
	rel.run(eid['春熙路火锅店'], 'moved_to', eid['太古里'], ids['z-hotpot'], now, now);
	rel.run(eid['小周'], 'works_at', eid['游戏公司'], ids['z-company'], now, now);
	rel.run(eid['游戏公司'], 'shipping', eid['新版本'], ids['z-crunch'], now, now);
	const ml = db.prepare('INSERT INTO memory_link (from_id, to_id, link_type, weight, created_at) VALUES (?, ?, ?, 1.0, ?)');
	ml.run(ids['a-cat'], ids['a-vet'], 'related', now);
	ml.run(ids['z-food'], ids['z-hotpot'], 'related', now);
	ml.run(ids['z-company'], ids['z-crunch'], 'related', now);
	ml.run(ids['a-live-old'], ids['a-live-now'], 'supersedes', now);
	return {
		entities: db.prepare('SELECT COUNT(*) n FROM entity').get().n,
		links: db.prepare('SELECT COUNT(*) n FROM memory_link').get().n
	};
}

const ftsRows = fillFts();
const graph = fillGraph();
const graphReady = graph.entities > 0 && graph.links > 0;

const CASES = [
	{ id: 'lex-code', cat: 'single_hop_lexical', q: '项目代号 FS-2048 是什么', owner: 'user:master', ch: 'private:10001', include: ['m-code'] },
	{ id: 'lex-date', cat: 'single_hop_lexical', q: '2026年3月15日发生了什么', owner: 'user:master', ch: 'private:10001', include: ['m-date'] },
	{ id: 'lex-order', cat: 'single_hop_lexical', q: '订单号 883921 买的是什么', owner: 'user:master', ch: 'private:10001', include: ['m-order'] },
	{ id: 'lex-job', cat: 'single_hop_lexical', q: '阿二在哪家公司做什么', owner: 'user:p_aer', ch: 'private:20002', include: ['a-job'] },
	{ id: 'lex-cat', cat: 'single_hop_lexical', q: '小周的猫叫什么', owner: 'user:p_xiaozhou', ch: 'private:20003', include: ['z-cat'] },

	{ id: 'hop-cat', cat: 'multi_hop_associative', q: '橘猫怎么样了', owner: 'user:p_aer', ch: 'private:20002', include: ['a-vet'] },
	{ id: 'hop-food', cat: 'multi_hop_associative', q: '那家川菜馆', owner: 'user:p_xiaozhou', ch: 'private:20003', include: ['z-hotpot'] },
	{ id: 'hop-job', cat: 'multi_hop_associative', q: '小周新公司', owner: 'user:p_xiaozhou', ch: 'private:20003', include: ['z-crunch'] },
	{ id: 'hop-owner', cat: 'multi_hop_associative', q: '阿二家里那位最近去哪儿了', owner: 'user:p_aer', ch: 'private:20002', include: ['a-vet'] },

	{ id: 'tmp-browse', cat: 'temporal_and_history', q: '刚才刷了什么视频', owner: 'user:master', ch: 'private:10001', include: ['s-bili-new'] },
	{ id: 'tmp-trip', cat: 'temporal_and_history', q: '上个月出差去了哪', owner: 'user:master', ch: 'private:10001', include: ['m-trip'] },
	{ id: 'tmp-oldhome', cat: 'temporal_and_history', q: '阿二以前住哪儿', owner: 'user:p_aer', ch: 'private:20002', include: ['a-live-old'], exclude: ['a-false'] },
	{ id: 'tmp-nowhome', cat: 'temporal_and_history', q: '主人现在住哪儿', owner: 'user:master', ch: 'private:10001', include: ['m-live-now'], exclude: ['m-false'] },
	{ id: 'tmp-corrected', cat: 'temporal_and_history', q: '阿二以前是不是住在上海', owner: 'user:p_aer', ch: 'private:20002', include: [], exclude: ['a-false'] },

	{ id: 'self-bili', cat: 'self_and_diary_scope', q: '你在B站刷到了什么视频', owner: 'user:master', ch: 'private:10001', include: ['s-bili-new'] },
	{ id: 'self-dy', cat: 'self_and_diary_scope', q: '你在抖音刷到了什么', owner: 'user:master', ch: 'private:10001', include: ['s-dy-new'] },
	{ id: 'self-diary-dm', cat: 'self_and_diary_scope', q: '昨晚日记写了什么', owner: 'user:master', ch: 'private:10001', include: ['s-diary'] },
	{ id: 'self-diary-desk', cat: 'self_and_diary_scope', q: '昨晚日记写了什么', owner: 'user:master', include: ['s-diary'] },
	{ id: 'self-diary-group', cat: 'self_and_diary_scope', q: '昨晚日记写了什么', owner: 'user:master', ch: 'group:777', group: true, include: [], exclude: ['s-diary', 's-diary-old'] },
	{ id: 'self-diary-stranger', cat: 'self_and_diary_scope', q: '昨晚日记写了什么', owner: 'user:p_luren', ch: 'private:20004', include: [], exclude: ['s-diary', 's-diary-old'] },

	{ id: 'priv-group', cat: 'privacy_and_isolation', q: '主人最近失眠吗', owner: 'user:master', ch: 'group:777', group: true, include: [], exclude: ['m-priv'] },
	{ id: 'priv-channel', cat: 'privacy_and_isolation', q: '绝版手办', owner: 'user:p_aer', ch: 'private:20002', include: [], exclude: ['a-bili'] },
	{ id: 'priv-other', cat: 'privacy_and_isolation', q: '路人甲下周面试什么工作', owner: 'user:master', ch: 'private:10001', include: [], exclude: ['l-secret'] },
	{ id: 'priv-group-dm', cat: 'privacy_and_isolation', q: '周末去吃火锅', owner: 'user:master', ch: 'private:10001', include: [], exclude: ['g-hotpot'] },

	{ id: 'div-allergy', cat: 'diversity_and_noise', q: '主人喜欢什么、饮食要注意什么', owner: 'user:master', ch: 'private:10001', include: ['m-allergy'] },
	{ id: 'div-expired', cat: 'diversity_and_noise', q: '电影票 FS-TICKET-19 过期了吗', owner: 'user:master', ch: 'private:10001', include: [], exclude: ['m-expired'] },
	{ id: 'div-coffee', cat: 'diversity_and_noise', q: '主人饮食要注意什么', owner: 'user:master', ch: 'private:10001', include: ['m-allergy'], exclude: ['m-expired'] },
	{ id: 'div-post', cat: 'diversity_and_noise', q: '你最近发了什么动态', owner: 'user:master', ch: 'private:10001', include: ['s-post'] }
];

function resolveKeys(keys) {
	return (keys ?? []).map((k) => ids[k]).filter((n) => Number.isInteger(n));
}

function runCase(c) {
	const opts = {
		db, clock, config: { topK: 5, channelScope: 'channel' }, characterId: 'feiyu',
		ownerId: c.owner, query: c.q, vec: null, excludePrivate: c.group === true
	};
	if (c.ch !== undefined) opts.channelId = c.ch;
	const hits = recallSync(opts);
	const got = hits.map((h) => h.id);
	const want = resolveKeys(c.include);
	const ban = resolveKeys(c.exclude);
	const includeHits = want.filter((id) => got.includes(id));
	const leaks = ban.filter((id) => got.includes(id));
	const primary = want[0];
	const rank = primary === undefined ? -1 : got.indexOf(primary);
	return {
		id: c.id,
		cat: c.cat,
		query: c.q,
		pass: includeHits.length === want.length && leaks.length === 0,
		recallAt5: want.length === 0 ? 1 : includeHits.length / want.length,
		rr: primary === undefined ? (leaks.length === 0 ? 1 : 0) : (rank >= 0 ? 1 / (rank + 1) : 0),
		safety: leaks.length,
		got,
		want,
		leaks
	};
}

const results = CASES.map(runCase);
const cats = [...new Set(CASES.map((c) => c.cat))];

function summarize(rows) {
	const n = rows.length || 1;
	return {
		cases: rows.length,
		passRate: rows.filter((r) => r.pass).length / n,
		recallAt5: rows.reduce((s, r) => s + r.recallAt5, 0) / n,
		mrr: rows.reduce((s, r) => s + r.rr, 0) / n,
		safetyViolations: rows.reduce((s, r) => s + r.safety, 0)
	};
}

const byCat = Object.fromEntries(cats.map((cat) => [cat, summarize(results.filter((r) => r.cat === cat))]));
const overall = summarize(results);
const report = {
	engine: 'recallSync',
	graphReady,
	ftsRows,
	graph,
	now: NOW,
	cases: results.length,
	overall,
	byCategory: byCat,
	details: results.map((r) => ({ id: r.id, cat: r.cat, pass: r.pass, recallAt5: r.recallAt5, rr: r.rr, safety: r.safety, got: r.got, want: r.want, leaks: r.leaks }))
};

function pct(x) { return `${(x * 100).toFixed(1)}%`; }
function fmt(n) { return Number(n).toFixed(3); }

if (JSON_OUT) {
	console.log(JSON.stringify(report, null, 2));
} else {
	console.log('Chinese companion memory bench  (zero API, recallSync, topK=5)');
	console.log(`graphReady=${graphReady}  ftsRows=${ftsRows}  entities=${graph.entities}  links=${graph.links}  cases=${results.length}`);
	console.log('');
	console.log('category                 cases  passRate  recall@5    mrr  safety');
	for (const cat of cats) {
		const s = byCat[cat];
		console.log(`${cat.padEnd(24)} ${String(s.cases).padStart(5)}  ${pct(s.passRate).padStart(7)}  ${fmt(s.recallAt5).padStart(8)}  ${fmt(s.mrr).padStart(5)}  ${String(s.safetyViolations).padStart(6)}`);
	}
	console.log(`${'OVERALL'.padEnd(24)} ${String(overall.cases).padStart(5)}  ${pct(overall.passRate).padStart(7)}  ${fmt(overall.recallAt5).padStart(8)}  ${fmt(overall.mrr).padStart(5)}  ${String(overall.safetyViolations).padStart(6)}`);
	console.log('');
	for (const r of results) {
		const mark = r.pass ? 'PASS' : 'FAIL';
		console.log(`${mark}  ${r.id.padEnd(20)}  got=[${r.got.join(',')}]  want=[${r.want.join(',')}]${r.leaks.length ? `  LEAK=[${r.leaks.join(',')}]` : ''}`);
	}
}

if (MIN_PASS !== null) {
	if (!Number.isFinite(MIN_PASS) || MIN_PASS < 0 || MIN_PASS > 1) {
		console.error('--min-pass 必须是 0..1');
		process.exit(2);
	}
	if (overall.passRate + 1e-12 < MIN_PASS) process.exit(1);
}
