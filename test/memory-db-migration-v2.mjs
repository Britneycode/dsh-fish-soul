// v2 soul.db 无损升级 + restore 清 invalid_kind + resolveOrCreatePerson 原子合并。
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpHome } from './_tmp.mjs';

const ok = (m) => console.log('✓', m);

const tableNames = (db) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((r) => r.name));
const indexNames = (db) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
const triggerNames = (db) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().map((r) => r.name));
const columnsOf = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

/** 造一份 v0.20.17 形态的旧库：有当时的列，没有 v2 列 / 图 / FTS。 */
function writeLegacyV02017(home) {
	const dir = join(home, 'fish-soul');
	mkdirSync(dir, { recursive: true });
	const db = new DatabaseSync(join(dir, 'soul.db'));
	db.exec(`
		CREATE TABLE memory (
		  id INTEGER PRIMARY KEY AUTOINCREMENT,
		  character_id TEXT NOT NULL DEFAULT 'feiyu',
		  owner_id TEXT NOT NULL,
		  channel TEXT NOT NULL,
		  channel_id TEXT NOT NULL DEFAULT '',
		  kind TEXT NOT NULL,
		  content TEXT NOT NULL,
		  keywords TEXT NOT NULL DEFAULT '',
		  importance INTEGER NOT NULL DEFAULT 1,
		  emotion INTEGER NOT NULL DEFAULT 0,
		  source_session TEXT,
		  created_at INTEGER NOT NULL,
		  updated_at INTEGER NOT NULL,
		  valid_to INTEGER,
		  expires_at INTEGER,
		  superseded_by INTEGER,
		  status TEXT NOT NULL DEFAULT 'active',
		  evidence TEXT NOT NULL DEFAULT '',
		  visibility TEXT NOT NULL DEFAULT 'normal',
		  about TEXT,
		  recall_count INTEGER NOT NULL DEFAULT 0,
		  last_recalled_at INTEGER,
		  importance_locked INTEGER NOT NULL DEFAULT 0,
		  importance_auto_recalled INTEGER NOT NULL DEFAULT 0,
		  sort_date TEXT,
		  invalid_kind TEXT,
		  source_message_id TEXT
		);
		CREATE TABLE person (
		  canonical_id TEXT PRIMARY KEY,
		  qq_uin TEXT UNIQUE,
		  douyin_uid TEXT UNIQUE,
		  display_name TEXT NOT NULL DEFAULT '未知用户',
		  display_name_manual INTEGER NOT NULL DEFAULT 0,
		  aliases TEXT NOT NULL DEFAULT '[]',
		  relation_stage TEXT NOT NULL DEFAULT 'stranger',
		  interaction_count INTEGER NOT NULL DEFAULT 0,
		  first_seen_at INTEGER NOT NULL,
		  last_seen_at INTEGER NOT NULL,
		  bili_uid TEXT,
		  affinity REAL,
		  affinity_at INTEGER,
		  prev_seen_at INTEGER,
		  stage_locked INTEGER NOT NULL DEFAULT 0,
		  deleted_at INTEGER
		);
		CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		INSERT INTO person (canonical_id, qq_uin, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at)
		  VALUES ('master', '10001', '主人', 'close', 7, 1000, 2000);
		INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
		                    source_session, created_at, updated_at, status, evidence, visibility)
		  VALUES ('feiyu', 'user:master', 'qq-private', 'private:10001', 'fact', '主人住在成都高新区', '主人 住 成都 高新', 3, 0,
		          'chat', 1500, 1500, 'active', '主人说的', 'normal');
		INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
		                    source_session, created_at, updated_at, status, evidence, visibility, invalid_kind, valid_to)
		  VALUES ('feiyu', 'user:master', 'qq-private', 'private:10001', 'fact', '主人是医生', '主人 医生', 2, 0,
		          'chat', 1600, 1600, 'outdated', '记错了', 'normal', 'corrected', 1600);
	`);
	db.close();
}

// ── ① 旧库升级：老行原样留下，新列 / 索引 / FTS / 图都能用 ──
{
	const home = tmpHome('fs-mig-v2-');
	writeLegacyV02017(home);
	process.env.DSH_HOME = home;
	const { openDatabase } = await import('../lib/db.js');
	const db = openDatabase();

	const old = db.prepare("SELECT content, owner_id, status, invalid_kind, importance FROM memory WHERE content = '主人住在成都高新区'").get();
	assert.equal(old.owner_id, 'user:master');
	assert.equal(old.status, 'active');
	assert.equal(old.importance, 3);
	const wrong = db.prepare("SELECT status, invalid_kind FROM memory WHERE content = '主人是医生'").get();
	assert.equal(wrong.status, 'outdated');
	assert.equal(wrong.invalid_kind, 'corrected');
	assert.equal(db.prepare("SELECT display_name, interaction_count FROM person WHERE canonical_id = 'master'").get().interaction_count, 7);

	const cols = columnsOf(db, 'memory');
	for (const col of ['memory_layer', 'confidence', 'event_at', 'valid_from', 'source_chat_ids']) {
		assert.ok(cols.includes(col), `升级后要有列 ${col}`);
	}
	const upgraded = db.prepare("SELECT memory_layer, confidence, event_at, valid_from, source_chat_ids FROM memory WHERE content = '主人住在成都高新区'").get();
	assert.equal(upgraded.memory_layer, '');
	assert.equal(upgraded.confidence, 1);
	assert.equal(upgraded.event_at, null);
	assert.equal(upgraded.valid_from, null);
	assert.equal(upgraded.source_chat_ids, '[]');

	const idx = indexNames(db);
	assert.ok(idx.has('idx_memory_layer'), '要有 idx_memory_layer');
	assert.ok(idx.has('idx_memory_event_at'), '要有 idx_memory_event_at');
	assert.ok(idx.has('idx_memory_entity_eid'));
	assert.ok(idx.has('idx_entity_rel_subj'));
	assert.ok(idx.has('idx_entity_rel_obj'));
	assert.ok(idx.has('idx_memory_link_to'));

	const tables = tableNames(db);
	for (const name of ['memory_fts', 'entity', 'memory_entity', 'entity_relation', 'memory_link']) {
		assert.ok(tables.has(name), `要有表 ${name}`);
	}
	assert.ok(triggerNames(db).has('memory_fts_ad'), '要有 memory_fts_ad 删除触发器');

	const now = 3000;
	const mid = Number(db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status, memory_layer, confidence, event_at, valid_from, source_chat_ids)
		VALUES ('feiyu', 'user:master', 'qq-private', 'private:10001', 'event', 'v2 新行', 'v2', 2, ?, ?, 'active', 'experience', 0.8, ?, ?, '["c1"]')`).run(now, now, now, now).lastInsertRowid);
	db.prepare('INSERT INTO memory_fts(rowid, id, terms) VALUES (?, ?, ?)').run(mid, mid, 'v2 新行');
	assert.equal(db.prepare('SELECT terms FROM memory_fts WHERE rowid = ?').get(mid).terms, 'v2 新行');

	const eid = Number(db.prepare(`INSERT INTO entity (character_id, canonical_name, entity_type, aliases_json, summary, mention_count, created_at, updated_at)
		VALUES ('feiyu', '成都', 'place', '["蓉城"]', '主人住的城市', 1, ?, ?)`).run(now, now).lastInsertRowid);
	db.prepare('INSERT INTO memory_entity (memory_id, entity_id, weight) VALUES (?, ?, 1.0)').run(mid, eid);
	const eid2 = Number(db.prepare(`INSERT INTO entity (character_id, canonical_name, entity_type, created_at, updated_at)
		VALUES ('feiyu', '高新区', 'place', ?, ?)`).run(now, now).lastInsertRowid);
	db.prepare(`INSERT INTO entity_relation (character_id, subject_id, predicate, object_id, source_memory_id, confidence, created_at, updated_at)
		VALUES ('feiyu', ?, 'located_in', ?, ?, 1.0, ?, ?)`).run(eid2, eid, mid, now, now);
	db.prepare('INSERT INTO memory_link (from_id, to_id, link_type, weight, created_at) VALUES (?, ?, ?, 1.0, ?)').run(mid, mid, 'related', now);

	db.prepare('DELETE FROM memory WHERE id = ?').run(mid);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM memory_fts WHERE rowid = ?').get(mid).n, 0, '删记忆后 FTS 行要被 memory_fts_ad 清掉');
	assert.equal(db.prepare('SELECT COUNT(*) n FROM memory_entity WHERE memory_id = ?').get(mid).n, 0, 'memory_entity 应随记忆级联删除');
	assert.equal(db.prepare('SELECT source_memory_id FROM entity_relation WHERE subject_id = ?').get(eid2).source_memory_id, null);

	db.close();
	const again = openDatabase();
	assert.equal(again.prepare("SELECT content FROM memory WHERE content = '主人住在成都高新区'").get().content, '主人住在成都高新区', '再开一次仍无损');
	again.close();
	ok('旧库升级：老行留下，新列 / 索引 / FTS / 图可用，删记忆会清 FTS');
}

// ── ② bulkMemory('restore') 把 invalid_kind 清回 NULL ──
{
	process.env.DSH_HOME = tmpHome('fs-mig-v2-restore-');
	const { openDatabase } = await import('../lib/db.js');
	const { bulkMemory } = await import('../lib/memory-bulk.js');
	const db = openDatabase();
	const now = 5000;
	const id = Number(db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status, invalid_kind, valid_to, superseded_by)
		VALUES ('feiyu', 'user:master', 'qq-private', 'private:10001', 'fact', '主人以前住在锦江区', '主人 锦江', 2, ?, ?, 'outdated', 'superseded', ?, NULL)`).run(now, now, now).lastInsertRowid);
	const clock = { now: () => now + 1 };
	const worker = { enqueueRealtime() {} };
	const r = bulkMemory({ db, clock, worker, ids: [id], action: 'restore' });
	assert.equal(r.ok, true);
	assert.equal(r.changed, 1);
	const row = db.prepare('SELECT status, valid_to, superseded_by, invalid_kind FROM memory WHERE id = ?').get(id);
	assert.equal(row.status, 'active');
	assert.equal(row.valid_to, null);
	assert.equal(row.superseded_by, null);
	assert.equal(row.invalid_kind, null, '恢复后 invalid_kind 必须回到 NULL，否则历史语义还挂在活记忆上');
	db.close();
	ok("bulkMemory('restore') 清掉 invalid_kind");
}

// ── ③ 路由 restore 同样清 invalid_kind（读源码钉住，避免只修了 bulk 漏了单条恢复）──
{
	const src = (await import('node:fs')).readFileSync(new URL('../lib/routes-soul.js', import.meta.url), 'utf8');
	assert.match(src, /memory-restore[\s\S]*invalid_kind = NULL/, 'POST /inspector/memory-restore 也要清 invalid_kind');
	ok('memory-restore 路由 SQL 含 invalid_kind = NULL');
}

// ── ④ resolveOrCreatePerson 合并原子：中途失败 person / 记忆都不动，weekly_protect 还在 ──
{
	process.env.DSH_HOME = tmpHome('fs-mig-v2-merge-');
	const { openDatabase, resolveOrCreatePerson } = await import('../lib/db.js');
	const db = openDatabase();
	const OLD = '10001';
	const NEW = '10002';
	resolveOrCreatePerson(db, { qqUin: OLD, nickname: '主人', nowMs: 1000, masterQqUin: OLD });
	db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status)
		VALUES ('feiyu', 'user:master', 'qq-private', 'private:10001', 'fact', '主人喜欢猫', '主人 猫', 2, 1000, 1000, 'active')`).run();
	db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status, source_session)
		VALUES ('feiyu', 'user:master', 'qq-private', 'private:10001', 'weekly', '本周主人聊了猫', '周记', 2, 1000, 1000, 'active', 'weekly')`).run();

	db.exec(`CREATE TRIGGER fail_mid_merge BEFORE UPDATE OF owner_id ON memory
		BEGIN SELECT RAISE(ABORT, 'injected mid-merge'); END`);
	assert.throws(
		() => resolveOrCreatePerson(db, { qqUin: OLD, nickname: '旧号', nowMs: 2000, masterQqUin: NEW }),
		/injected mid-merge/
	);
	db.exec('DROP TRIGGER IF EXISTS fail_mid_merge');

	const master = db.prepare("SELECT canonical_id, qq_uin FROM person WHERE canonical_id = 'master'").get();
	assert.equal(master.qq_uin, OLD, '合并失败后 master 仍挂旧号，不能半迁');
	assert.equal(db.prepare("SELECT COUNT(*) n FROM person WHERE canonical_id <> 'master' AND qq_uin = ?").get(OLD).n, 0);
	assert.equal(db.prepare("SELECT COUNT(*) n FROM memory WHERE owner_id = 'user:master'").get().n, 2, '记忆不能半搬走');
	assert.ok(triggerNames(db).has('weekly_protect'), '失败回滚后 weekly_protect 必须还在');
	assert.throws(
		() => db.prepare("UPDATE memory SET content = '篡改周记' WHERE kind = 'weekly'").run(),
		/derived weekly summary cannot be edited or restored/
	);

	const moved = resolveOrCreatePerson(db, { qqUin: OLD, nickname: '旧号', nowMs: 3000, masterQqUin: NEW });
	assert.notEqual(moved.canonical_id, 'master', '旧号应降成陌生人');
	assert.equal(db.prepare("SELECT COUNT(*) n FROM memory WHERE owner_id = ?").get(`user:${moved.canonical_id}`).n, 2, '成功合并后记忆跟着走');
	assert.equal(db.prepare("SELECT COUNT(*) n FROM memory WHERE owner_id = 'user:master'").get().n, 0);
	assert.ok(triggerNames(db).has('weekly_protect'), '成功合并后 weekly_protect 也要回来');
	db.close();
	ok('resolveOrCreatePerson 合并原子，失败不丢 weekly_protect');
}

console.log('\nmemory-db-migration-v2 ok');
