/**
 * #462 回归测试：日记归属与 diary.topics 今日白名单
 * 1) 纯群聊日 material() 带 [群聊] 标记（含群名），不出现「和某人：」前缀，people 为空
 * 2) 纯群聊日即使旧日记含主人昵称、模型输出 who='A' 或 '主人'，仍全部丢弃不写入 diary.topics
 * 3) 当天真有 user:master 私聊小结时，仍可解析「主人」与昵称（#217 正常路径不回归）
 * 4) 日记默认提示词、materials 标签与聊完小结 prompt 均显式标明旧日记/群聊/主动发起归属规则
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-issue-462-');

const { openDatabase, getKv } = await import('../lib/db.js');
const { DiaryWriter } = await import('../lib/behavior.js');
const { ChatDigester } = await import('../lib/soul-memory.js');
const { PROMPT_DEFAULTS } = await import('../lib/prompts.js');

const NOW = Date.parse('2026-12-18T22:30:00+08:00');
const PREV = Date.parse('2026-12-17T22:00:00+08:00');

function freshDb() {
	const file = openDatabase();
	const schema = file.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL').all().map((r) => r.sql);
	const db = new DatabaseSync(':memory:');
	for (const sql of schema) { try { db.exec(sql); } catch { /* 索引 / 触发器顺序 */ } }
	file.close();
	db.prepare("INSERT INTO person (canonical_id, qq_uin, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at) VALUES ('master','10001','A','close',10,?,?)").run(PREV, PREV);
	db.prepare("INSERT INTO chat_session (channel, channel_id, session_id, workspace_path, title, status, created_at) VALUES ('qq','group:888001','s-g1','','电影讨论群','active',?)").run(PREV);
	return db;
}

const ins = (db, owner, channel, channelId, kind, content, ts = NOW) => db.prepare(
	`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, source_session, created_at, updated_at, status)
	 VALUES ('feiyu',?,?,?,?,?,'',2,0,'',?,?,'active')`
).run(owner, channel, channelId, kind, content, ts, ts);

function makeDiary(db, { topics = [], onPrompt } = {}) {
	return new DiaryWriter({
		db,
		clock: { now: () => NOW },
		callLlm: async (prompt) => {
			onPrompt?.(prompt);
			return JSON.stringify({ diary: '今天群里聊起电影。', topics });
		},
		getConfig: () => ({ behavior: { diary: { enabled: true, hour: 18 } } }),
		personaName: () => '她',
		findOwnerByName: (name) => (name === 'A' ? 'user:master' : null),
		log: () => {}
	});
}

// 1) & 2) 纯群聊日 + 旧日记出现 A
{
	const db = freshDb();
	ins(db, 'self', 'self', '', 'diary', '2026-12-17 的日记：晚上和 A 聊起工具权限。', PREV);
	ins(db, 'group:888001', 'qq-group', 'group:888001', 'episode', '群友讨论电影续集。', NOW);
	ins(db, 'self', 'bili', 'bili:video:BV1', 'event', '我在B站刷到一个鬼畜视频笑死我了。', NOW);

	let seenPrompt = '';
	const writer = makeDiary(db, {
		topics: [
			{ who: 'A', topic: '电影预期' },
			{ who: '主人', topic: '续集传闻' }
		],
		onPrompt: (p) => { seenPrompt = p; }
	});
	const mat = writer.material('2026-12-18');
	assert.equal(mat.people.length, 0);
	assert.equal(mat.episodes.length, 1);
	assert.match(mat.episodes[0], /^\[群聊·电影讨论群\] 群友讨论电影续集。$/);

	const res = await writer.tick({ force: true });
	assert.deepEqual(res.topics, [], '纯群聊日绝不把 A 或 主人 写入 diary.topics');
	assert.deepEqual(getKv(db, 'diary.topics', {}).items, []);
	assert.match(seenPrompt, /不是今天发生的事/);
	assert.match(seenPrompt, /今天自己的经历与动态/);
	assert.match(seenPrompt, /\[群聊·电影讨论群\]/);
	db.close();
}

// 3) 有 user:master 私聊小结时仍能解析「主人」与昵称
{
	const db = freshDb();
	ins(db, 'user:master', 'qq-private', 'private:10001', 'episode', '聊了电影。', NOW);
	const res = await makeDiary(db, {
		topics: [
			{ who: '主人', topic: '明天继续聊电影' },
			{ who: 'A', topic: '晚饭吃啥' }
		]
	}).tick({ force: true });
	assert.equal(res.topics.length, 2);
	assert.ok(res.topics.every((t) => t.ownerId === 'user:master'));
	db.close();
}

// 4) 默认提示词与聊完小结 prompt 含归属边界
assert.match(PROMPT_DEFAULTS.diary, /旧日记只用来换角度参考/);
assert.match(PROMPT_DEFAULTS.diary, /\[群聊\]/);
assert.match(PROMPT_DEFAULTS.diary, /不要写成对方分享或对方做的/);

let extractPrompt = '';
const db = freshDb();
try {
	const digest = new ChatDigester({
		db,
		clock: { now: () => NOW },
		callLlm: async (p) => { extractPrompt = p; return '{"memories":[],"outdated":[],"self":[],"summary":"她主动分享视频","people":[]}'; },
		personaName: () => '她',
		related: async () => [],
		growth: () => ({ enabled: false }),
		log: () => {}
	});
	await digest.run('private:10001', [{ who: 'A', ownerId: 'user:master', text: '哈哈好魔性', self: false }]);
	assert.match(extractPrompt, /谁主动发起了什么/);
	assert.match(extractPrompt, /不要把她主动分享写成对方分享/);
} finally {
	db.close();
}

console.log('✓ #462 日记归属与 topics 白名单检查通过');
