// 写入路径 v2 + Dream v2 / 回填：断言打库里的行和提示词，不读实现猜。
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('dsh-mem-write-dream-v2-');
const { openDatabase } = await import('../lib/db.js');
const {
	insertMemory, nearDuplicateSync, ChatDigester, findSemanticDuplicate,
	archiveExpiredMemories, safeSyncMemoryFts, safeDeleteMemoryFts
} = await import('../lib/soul-memory.js');
const { LifeEngine } = await import('../lib/life.js');
const {
	selectDreamCandidates, buildDreamPrompt, applyDreamResult, backfillMemoryIndex, formatMentalModelLines
} = await import('../lib/memory-consolidate.js');
const { parseEventDateText } = await import('../lib/memory-temporal.js');
const { tokenizeForBm25 } = await import('../lib/segment.js');
const { upsertEntity, linkMemoryEntity, getEntityDossier } = await import('../lib/memory-graph.js');
const { recallSync } = await import('../lib/retrieval.js');

const db = openDatabase();
const now = Date.parse('2026-12-20T12:00:00+08:00');

const ftsHas = (id) => db.prepare('SELECT 1 FROM memory_fts WHERE rowid = ?').get(id) !== undefined;

// ── 1. insertMemory 写入 v2 字段并立刻同步 memory_fts ──
{
	const eventAt = parseEventDateText('2026-03-14', now);
	const id = insertMemory(db, null, {
		ownerId: 'user:writer', channel: 'qq-private', channelId: 'private:w1',
		kind: 'event', content: '阿写三月十四去了西湖', importance: 3,
		memoryLayer: 'world', confidence: 0.8, eventAt: '2026-03-14',
		sourceChatIds: ['private:w1', 42],
		entities: [{ name: '西湖', type: 'place' }]
	}, now);
	const row = db.prepare('SELECT memory_layer, confidence, event_at, valid_from, source_chat_ids, keywords FROM memory WHERE id = ?').get(id);
	assert.equal(row.memory_layer, 'world');
	assert.equal(Number(row.confidence), 0.8);
	assert.equal(Number(row.event_at), eventAt);
	assert.equal(Number(row.valid_from), eventAt);
	assert.deepEqual(JSON.parse(row.source_chat_ids), ['private:w1', 42]);
	assert.equal(ftsHas(id), true, 'insertMemory 后 memory_fts 必须立刻有这一行');
	const linked = db.prepare('SELECT e.canonical_name FROM memory_entity me JOIN entity e ON e.id = me.entity_id WHERE me.memory_id = ?').get(id);
	assert.equal(linked?.canonical_name, '西湖');

	const selfId = insertMemory(db, null, {
		ownerId: 'self', channel: 'self', channelId: '', kind: 'fact', content: '我答应周末去喂猫', importance: 2
	}, now);
	assert.equal(db.prepare('SELECT memory_layer FROM memory WHERE id = ?').get(selfId).memory_layer, 'experience');
	const diaryId = insertMemory(db, null, {
		ownerId: 'self', channel: 'self', channelId: '', kind: 'diary', content: '今天的日记', importance: 2, private: true
	}, now);
	assert.equal(db.prepare('SELECT memory_layer FROM memory WHERE id = ?').get(diaryId).memory_layer, '');
	console.log('  ✓ insertMemory 写入 layer/confidence/eventAt/sourceChatIds/entities，并同步 FTS');
}

// ── 2. nearDuplicateSync 走缓存 keywords，仍守否定 / 数字护栏 ──
{
	insertMemory(db, null, {
		ownerId: 'user:dup', channel: 'qq-private', channelId: 'private:d1',
		kind: 'fact', content: '阿重每周五去打羽毛球锻炼身体', importance: 2
	}, now);
	const hit = nearDuplicateSync(db, 'user:dup', '阿重每周五去打羽毛球锻炼身体', now);
	assert.ok(hit, '同一句话必须判重');
	assert.equal(nearDuplicateSync(db, 'user:dup', '阿重每周五不去打羽毛球锻炼身体', now), null, '否定不同不能并');
	insertMemory(db, null, {
		ownerId: 'user:dup', channel: 'qq-private', channelId: 'private:d1',
		kind: 'fact', content: '这部番看到第 600 集了', importance: 2
	}, now);
	assert.equal(nearDuplicateSync(db, 'user:dup', '这部番看到第 698 集了', now), null, '数字不同不能并');
	console.log('  ✓ nearDuplicateSync 用缓存 keywords 仍抓住重复，并守否定/数字护栏');
}

// ── 3. 归档 / 到期会从 memory_fts 删掉 ──
{
	const id = insertMemory(db, null, {
		ownerId: 'user:exp', channel: 'qq-private', channelId: 'private:e1',
		kind: 'fact', content: '这条明天就过期', importance: 2, expiresAt: now + 1000
	}, now);
	assert.equal(ftsHas(id), true);
	archiveExpiredMemories(db, now + 2000);
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(id).status, 'archived');
	assert.equal(ftsHas(id), false, 'archived 行必须离开 memory_fts');
	console.log('  ✓ archiveExpiredMemories 同步清掉 memory_fts');
}

// ── 4. ChatDigester 抽取 v2 字段、channelId、invalid_kind、FTS ──
{
	const oldId = insertMemory(db, null, {
		ownerId: 'user:dig', channel: 'qq-private', channelId: 'private:dig1',
		kind: 'fact', content: '阿整以前住在成都高新区', importance: 2
	}, now - 86400_000);
	const staleId = insertMemory(db, null, {
		ownerId: 'user:dig', channel: 'qq-private', channelId: 'private:dig1',
		kind: 'fact', content: '阿整说过自己不会游泳这件事已经过时了吗先放着', importance: 2
	}, now - 80000_000);
	let seenChannel = null;
	const relatedCalls = [];
	const digester = new ChatDigester({
		db, clock: { now: () => now }, worker: null,
		getConfig: () => ({ enabled: true }),
		related: async (ownerId, text, channelId) => {
			relatedCalls.push({ ownerId, channelId });
			seenChannel = channelId;
			return db.prepare("SELECT * FROM memory WHERE owner_id = ? AND status = 'active'").all(ownerId);
		},
		callLlm: async () => JSON.stringify({
			memories: [{
				who: '阿整', kind: 'event', content: '阿整 2026-11-02 搬去了杭州西湖区',
				importance: 3, layer: 'world', eventAt: '2026-11-02', entities: ['杭州', '西湖'],
				replaces: oldId
			}],
			outdated: [{ id: staleId, reason: '已经不成立' }],
			self: [], summary: '', people: [],
			relations: [{ subject: '阿整', predicate: '住在', object: '杭州' }]
		}),
		findOwnerByName: () => null, personaName: () => '鱼', titleOf: (c) => c, log: () => {}, note: () => {}
	});
	const res = await digester.run('private:dig1', [{ who: '阿整', ownerId: 'user:dig', text: '我十一月二号搬去杭州西湖区了' }]);
	assert.equal(seenChannel, 'private:dig1', 'related 必须收到 channelId');
	assert.ok(relatedCalls.every((c) => c.channelId === 'private:dig1'));
	assert.equal(res.added, 1);
	const neu = db.prepare("SELECT * FROM memory WHERE owner_id = 'user:dig' AND content LIKE '%杭州西湖区%' AND status = 'active'").get();
	assert.equal(neu.memory_layer, 'world');
	assert.equal(Number(neu.event_at), parseEventDateText('2026-11-02', now));
	assert.deepEqual(JSON.parse(neu.source_chat_ids), ['private:dig1']);
	assert.equal(ftsHas(neu.id), true);
	const old = db.prepare('SELECT status, invalid_kind FROM memory WHERE id = ?').get(oldId);
	assert.equal(old.status, 'superseded');
	assert.equal(old.invalid_kind, 'superseded');
	assert.equal(ftsHas(oldId), true, 'superseded 行要留在 memory_fts 里给历史查询');
	const stale = db.prepare('SELECT status, invalid_kind FROM memory WHERE id = ?').get(staleId);
	assert.equal(stale.status, 'outdated');
	assert.equal(stale.invalid_kind, 'superseded');
	assert.equal(ftsHas(staleId), true, 'invalid_kind=superseded 的 outdated 行要留在 memory_fts 给历史查询');
	const rel = db.prepare(`
		SELECT r.predicate FROM entity_relation r
		JOIN entity s ON s.id = r.subject_id JOIN entity o ON o.id = r.object_id
		WHERE s.canonical_name = '阿整' AND o.canonical_name = '杭州'
	`).get();
	assert.equal(rel?.predicate, '住在');
	console.log('  ✓ ChatDigester 抽取 v2 字段，replace/outdate 写 invalid_kind 并维护 FTS');
}

// ── 4b. 群聊 related 丢掉其它频道的记忆 ──
{
	const other = insertMemory(db, null, {
		ownerId: 'user:grp', channel: 'qq-private', channelId: 'private:grp',
		kind: 'fact', content: '阿群私聊里说过的秘密住址', importance: 2
	}, now);
	let knownPrompt = '';
	const digester = new ChatDigester({
		db, clock: { now: () => now }, worker: null,
		related: async () => [{ id: other, owner_id: 'user:grp', channel_id: 'private:grp', content: '阿群私聊里说过的秘密住址', updated_at: now }],
		callLlm: async (p) => { knownPrompt = p; return '{"memories":[],"self":[],"summary":""}'; },
		findOwnerByName: () => null, personaName: () => '鱼', titleOf: () => '测试群', log: () => {}
	});
	await digester.run('group:g1', [{ who: '阿群', ownerId: 'user:grp', text: '今晚吃啥' }]);
	assert.equal(knownPrompt.includes('秘密住址'), false, '群聊不得把其它频道的 related 记忆喂进提示词');
	console.log('  ✓ 群聊 related 过滤掉不同 channel_id 的记忆');
}

// ── 4c. 旧 JSON schema 仍然 fail-open ──
{
	const digester = new ChatDigester({
		db, clock: { now: () => now }, worker: null,
		related: async () => [],
		callLlm: async () => JSON.stringify({
			memories: [{ who: '阿旧', kind: 'fact', content: '阿旧喜欢喝豆浆', importance: 2 }],
			self: [], summary: '聊了早餐', people: []
		}),
		findOwnerByName: () => null, personaName: () => '鱼', titleOf: (c) => c, log: () => {}
	});
	const res = await digester.run('private:old', [{ who: '阿旧', ownerId: 'user:oldschema', text: '我喜欢喝豆浆' }]);
	assert.equal(res.added, 1);
	assert.equal(db.prepare("SELECT COUNT(*) n FROM memory WHERE owner_id = 'user:oldschema' AND content = '阿旧喜欢喝豆浆'").get().n, 1);
	console.log('  ✓ 旧抽取 JSON 不带 v2 字段时仍然能落库');
}

// ── 5. selectDreamCandidates 能捞到 35 条之后的旧低重要记忆 ──
{
	const owner = 'user:blind';
	const oldId = insertMemory(db, null, {
		ownerId: owner, channel: 'qq-private', channelId: 'private:blind',
		kind: 'fact', content: '很久以前答应过要一起去看海', importance: 2
	}, now - 80 * 86400_000);
	for (let i = 0; i < 40; i++) {
		insertMemory(db, null, {
			ownerId: owner, channel: 'qq-private', channelId: 'private:blind',
			kind: 'fact', content: `近期琐事编号${i}今天天气不错随便聊聊`, importance: 2
		}, now - (40 - i) * 60_000);
	}
	const picked = selectDreamCandidates(db, owner, now);
	assert.ok(picked.some((m) => m.id === oldId), '超过 35 条新记忆后，旧的 importance=2 未入图记忆仍应入选');
	assert.ok(picked.length <= 50);
	console.log('  ✓ selectDreamCandidates 打破 35 条盲区');
}

// ── 6. Dream v2：user owner ──
{
	const owner = 'user:dreamv2';
	db.prepare("INSERT OR REPLACE INTO person (canonical_id, qq_uin, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at) VALUES ('dreamv2', '70001', '阿梦二', 'friend', 12, ?, ?)").run(now, now);
	const a = insertMemory(db, null, { ownerId: owner, channel: 'qq-private', channelId: 'private:dreamv2', kind: 'fact', content: '阿梦二不学吉他了', importance: 2 }, now - 3 * 86400_000);
	const b = insertMemory(db, null, { ownerId: owner, channel: 'qq-private', channelId: 'private:dreamv2', kind: 'fact', content: '阿梦二的吉他课已经停了', importance: 2 }, now - 60_000);
	const live = insertMemory(db, null, { ownerId: owner, channel: 'qq-private', channelId: 'private:dreamv2', kind: 'fact', content: '阿梦二住在成都', importance: 2 }, now - 10 * 86400_000);
	const moved = insertMemory(db, null, { ownerId: owner, channel: 'qq-private', channelId: 'private:dreamv2', kind: 'fact', content: '阿梦二搬去杭州了', importance: 2 }, now - 50_000);
	const wrong = insertMemory(db, null, { ownerId: owner, channel: 'qq-private', channelId: 'private:dreamv2', kind: 'fact', content: '阿梦二是医生', importance: 2 }, now - 40_000);
	const milk = insertMemory(db, null, { ownerId: owner, channel: 'qq-private', channelId: 'private:dreamv2', kind: 'event', content: '阿梦二说明天提醒买牛奶', importance: 2 }, now - 30_000);
	const noCh = insertMemory(db, null, { ownerId: owner, channel: 'self', channelId: '', kind: 'fact', content: '渠道丢了的老记忆', importance: 2 }, now - 20_000);
	let prompt = '';
	const life = new LifeEngine({
		db, clock: { now: () => now }, getConfig: () => ({ memory: {} }),
		callLlm: async (p) => {
			prompt = p;
			return JSON.stringify({
				duplicates: [[a, b]],
				outdated: [{ id: live, by: moved, reason: '搬家了' }],
				corrected: [{ id: wrong, reason: '原文说的是在念书' }],
				missedPending: [
					{ dueInHours: 3, reason: '提醒买牛奶', source: milk },
					{ dueInHours: 5, reason: '没来源不写' },
					{ dueInHours: 9, reason: '来源无渠道不写', source: noCh }
				],
				observations: [{ content: '阿梦二做事容易半途停掉兴趣班', evidenceIds: [a, b], confidence: 0.8 }],
				opinions: [{ content: '她觉得阿梦二最近有点忙乱', evidenceIds: [moved], confidence: 0.7 }],
				entities: [{ name: '杭州', type: 'place', aliases: [], memoryIds: [moved] }],
				relations: [{ subject: '阿梦二', predicate: '住在', object: '杭州', memoryId: moved }],
				links: [{ from: moved, to: live, type: 'follows' }]
			});
		},
		deliver: async () => true, log: () => {}
	});
	await life.runDream(owner);
	assert.match(prompt, /"duplicates"/);
	assert.match(prompt, /"observations"/);
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(a).status, 'outdated');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(b).status, 'active');
	assert.equal(ftsHas(a), true, 'duplicates 合并（invalid_kind=superseded）保留在 memory_fts 给历史查询');
	assert.equal(db.prepare('SELECT invalid_kind FROM memory WHERE id = ?').get(live).invalid_kind, 'superseded');
	assert.equal(ftsHas(live), true, 'outdated（invalid_kind=superseded）保留在 memory_fts 给历史查询');
	assert.equal(db.prepare('SELECT invalid_kind FROM memory WHERE id = ?').get(wrong).invalid_kind, 'corrected');
	assert.equal(ftsHas(wrong), false, 'corrected 必须离开 memory_fts');
	const pending = db.prepare('SELECT * FROM pending WHERE owner_id = ?').all(owner);
	assert.equal(pending.length, 1);
	assert.equal(pending[0].channel_id, 'private:dreamv2');
	const obs = db.prepare("SELECT * FROM memory WHERE owner_id = ? AND memory_layer = 'observation' AND status = 'active'").get(owner);
	assert.ok(obs, '应写入 observation');
	assert.equal(obs.evidence, 'Dream 归纳');
	assert.equal(Number(obs.importance), 3);
	const op = db.prepare("SELECT * FROM memory WHERE owner_id = ? AND memory_layer = 'opinion' AND status = 'active'").get(owner);
	assert.ok(op, '应写入 opinion');
	assert.equal(Number(op.importance), 2);
	const support = db.prepare("SELECT 1 FROM memory_link WHERE from_id = ? AND to_id = ? AND link_type = 'supports'").get(obs.id, a);
	assert.ok(support, 'observation 要链到 evidenceIds');
	assert.ok(db.prepare('SELECT 1 FROM memory_entity me JOIN entity e ON e.id = me.entity_id WHERE me.memory_id = ? AND e.canonical_name = ?').get(moved, '杭州'));
	assert.ok(db.prepare("SELECT 1 FROM memory_link WHERE from_id = ? AND to_id = ? AND link_type = 'follows'").get(moved, live));
	console.log('  ✓ Dream v2 用户侧：合并/失效/待办/#492/观察/实体/边');
}

// ── 7. Dream v2：self ──
{
	const s1 = insertMemory(db, null, { ownerId: 'self', channel: 'self', channelId: '', kind: 'fact', content: '我答应周末去喂猫', importance: 2 }, now - 86400_000);
	const s2 = insertMemory(db, null, { ownerId: 'self', channel: 'self', channelId: '', kind: 'fact', content: '周末要去帮人喂猫', importance: 2 }, now - 1000);
	let prompt = '';
	const life = new LifeEngine({
		db, clock: { now: () => now }, getConfig: () => ({ memory: {} }),
		callLlm: async (p) => {
			prompt = p;
			return JSON.stringify({
				duplicates: [[s1, s2]],
				observations: [{ content: '我答应别人的事会记着去做', evidenceIds: [s2], confidence: 0.75 }],
				entities: [{ name: '猫', type: 'pet', memoryIds: [s2] }],
				links: [{ from: s2, to: s1, type: 'related' }]
			});
		},
		deliver: async () => true, log: () => {}
	});
	await life.runDream('self');
	assert.equal(prompt.includes('suggestedRelationStage'), false, 'self 提示词不应要求关系阶段');
	assert.equal(prompt.includes('profileFields'), false, 'self 提示词不应要求印象栏');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(s1).status, 'outdated');
	assert.equal(db.prepare('SELECT status FROM memory WHERE id = ?').get(s2).status, 'active');
	const obs = db.prepare("SELECT * FROM memory WHERE owner_id = 'self' AND memory_layer = 'observation' AND content LIKE '%答应别人%'").get();
	assert.ok(obs, 'self Dream 应写出对自己的 observation');
	assert.equal(obs.channel, 'self');
	console.log('  ✓ Dream v2 能整理 ownerId=self');
}

// ── 8. backfillMemoryIndex 增量补 FTS 与实体，游标不回头重扫 ──
{
	const rawId = Number(db.prepare(`
		INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status)
		VALUES ('feiyu', 'user:legacy', 'qq-private', 'private:leg', 'fact', '老库里主人养了汤圆', ?, 2, ?, ?, 'active')
	`).run(tokenizeForBm25('老库里主人养了汤圆'), now, now).lastInsertRowid);
	assert.equal(ftsHas(rawId), false, '直接 INSERT 的老行起初不在 FTS');
	upsertEntity(db, { name: '汤圆', type: 'pet' }, now);
	let first = backfillMemoryIndex(db, { batchSize: 20, nowMs: now });
	assert.ok(first.ftsSynced >= 1, '应把缺失的 FTS 行补上');
	assert.equal(ftsHas(rawId), true);
	for (let i = 0; i < 20 && !db.prepare('SELECT 1 FROM memory_entity WHERE memory_id = ?').get(rawId); i++) {
		first = backfillMemoryIndex(db, { batchSize: 20, nowMs: now });
	}
	assert.ok(db.prepare('SELECT 1 FROM memory_entity me JOIN entity e ON e.id = me.entity_id WHERE me.memory_id = ? AND e.canonical_name = ?').get(rawId, '汤圆'));
	const cursor1 = JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'memory.backfillCursor'").get()?.value ?? '0');
	const second = backfillMemoryIndex(db, { batchSize: 20, nowMs: now });
	const cursor2 = JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'memory.backfillCursor'").get()?.value ?? '0');
	assert.ok(cursor2 >= cursor1, '游标只前进不后退');
	assert.equal(second.ftsSynced, 0, '已经补过的 FTS 不应再报同步');
	console.log('  ✓ backfillMemoryIndex 补 FTS / 实体，游标不无限重扫');
}

// ── 9. formatMentalModelLines 紧凑输出，群聊抑制 ──
{
	insertMemory(db, null, {
		ownerId: 'user:model', channel: 'qq-private', channelId: 'private:model',
		kind: 'fact', content: '这个人说话喜欢先讲结论', importance: 3,
		memoryLayer: 'observation', confidence: 0.9
	}, now);
	insertMemory(db, null, {
		ownerId: 'user:model', channel: 'qq-private', channelId: 'private:model',
		kind: 'feeling', content: '她觉得对方靠得住', importance: 2,
		memoryLayer: 'opinion', confidence: 0.8
	}, now);
	const priv = formatMentalModelLines(db, 'user:model', { maxChars: 400, inGroup: false });
	assert.ok(priv.length >= 1);
	assert.ok(priv.join('\n').includes('先讲结论'));
	assert.ok(priv.join('').length <= 400);
	assert.deepEqual(formatMentalModelLines(db, 'user:model', { inGroup: true }), []);
	assert.deepEqual(formatMentalModelLines(db, 'user:model', { channelId: 'group:g9' }), []);
	console.log('  ✓ formatMentalModelLines 私聊输出、群聊抑制');
}

// ── 10. 向量判重可选助手 ──
{
	const id = insertMemory(db, null, {
		ownerId: 'user:vec', channel: 'qq-private', channelId: 'private:vec',
		kind: 'fact', content: '向量很像的一条记忆', importance: 2
	}, now);
	const blob = Buffer.from(new Float32Array([1, 0, 0, 0]).buffer);
	db.prepare('INSERT INTO vec (memory_id, model_id, dim, generation_id, blob) VALUES (?, ?, 4, 1, ?)').run(id, 't', blob);
	const hit = findSemanticDuplicate(db, 'user:vec', new Float32Array([1, 0, 0, 0]), { threshold: 0.92, nowMs: now });
	assert.equal(hit?.id, id);
	assert.equal(findSemanticDuplicate(db, 'user:vec', new Float32Array([0, 1, 0, 0]), { threshold: 0.92, nowMs: now }), null);
	console.log('  ✓ findSemanticDuplicate 按阈值命中');
}

// ── 11. 直接验证 buildDreamPrompt / applyDreamResult / safeSyncMemoryFts / safeDeleteMemoryFts ──
{
	const id = insertMemory(db, null, {
		ownerId: 'user:direct', channel: 'qq-private', channelId: 'private:direct',
		kind: 'fact', content: '测试直调 FTS 与 Dream 原语', importance: 2
	}, now);
	assert.equal(ftsHas(id), true);
	safeDeleteMemoryFts(db, id);
	assert.equal(ftsHas(id), false, 'safeDeleteMemoryFts 应清掉索引行');
	safeSyncMemoryFts(db, id, '测试 直调 原语');
	assert.equal(ftsHas(id), true, 'safeSyncMemoryFts 应重新写入索引行');

	const row = db.prepare('SELECT * FROM memory WHERE id = ?').get(id);
	const userPrompt = buildDreamPrompt({ ownerId: 'user:direct', name: '小测', recent: [row], profile: null, writeProfile: true, nowMs: now, transcriptLines: '' });
	assert.ok(userPrompt.includes('observations') && userPrompt.includes('profileFields'), '用户 Dream 提示词应含 v2 字段与印象栏');
	const selfPrompt = buildDreamPrompt({ ownerId: 'self', name: 'self', recent: [row], profile: null, writeProfile: false, nowMs: now, transcriptLines: '' });
	assert.ok(selfPrompt.includes('整理她自己（self）') && !selfPrompt.includes('profileFields'), 'self Dream 提示词不应含 profileFields');

	const res = applyDreamResult({
		db, worker: null, ownerId: 'user:direct', recent: [row],
		parsed: { observations: [{ content: '小测喜欢直接验证原语', evidenceIds: [id], confidence: 0.85 }] },
		person: null, profile: null, writeProfile: false, nowVirtual: now
	});
	assert.equal(res.observations.length, 1, 'applyDreamResult 应落库归纳观察');
	console.log('  ✓ buildDreamPrompt / applyDreamResult / safeSyncMemoryFts / safeDeleteMemoryFts 直接行为通过');
}

// ── 12. 独立审计缺陷回归锁（self 隐私 / watermark 循环 / 并发锁 / 软删人物 / 证据门槛） ──
{
	const privSelf = insertMemory(db, null, { ownerId: 'self', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '私密承诺不要外说', importance: 3, private: true }, now);
	const diarySelf = insertMemory(db, null, { ownerId: 'self', channel: 'self', channelId: '', kind: 'diary', content: '日记里的秘密', importance: 3, private: true }, now);
	const selfCands = selectDreamCandidates(db, 'self', now).map((m) => m.id);
	assert.equal(selfCands.includes(privSelf), false, 'self Dream 不得选入私密 self 记忆');
	assert.equal(selfCands.includes(diarySelf), false, 'self Dream 不得选入 diary');

	const loopOwner = 'user:dreamloop';
	const loopMem = insertMemory(db, null, { ownerId: loopOwner, channel: 'qq-private', channelId: 'private:loop', kind: 'fact', content: '喜欢喝拿铁', importance: 2 }, now - 3600_000);
	let dreamCalls = 0;
	let vNow = now;
	let rNow = now;
	const life = new LifeEngine({
		db, clock: { now: () => vNow }, realNow: () => rNow, getConfig: () => ({ memory: {} }),
		callLlm: async () => {
			dreamCalls++;
			return JSON.stringify({
				observations: [{ content: `观察${dreamCalls}喜欢拿铁`, evidenceIds: [loopMem], confidence: null }],
				entities: [{ name: '幽灵孤儿实体无记忆', type: 'topic', memoryIds: [] }],
				relations: [{ subject: '无源头A', predicate: '关系', object: '无源头B', memoryId: 999999 }]
			});
		},
		deliver: async () => true, log: () => {}
	});
	life.lastInteractionVirtualMs.set(loopOwner, now - 4 * 3600_000);
	await life.maybeDream();
	assert.equal(dreamCalls, 1);
	const obsRow = db.prepare("SELECT confidence FROM memory WHERE owner_id = ? AND source_session = 'dream'").get(loopOwner);
	assert.equal(Number(obsRow?.confidence), 0.7, 'null 置信度应回落默认 0.7');
	assert.equal(db.prepare("SELECT 1 FROM entity WHERE canonical_name = '幽灵孤儿实体无记忆'").get(), undefined, '不得创建孤儿实体');
	assert.equal(db.prepare("SELECT 1 FROM entity_relation r JOIN entity s ON s.id = r.subject_id WHERE s.canonical_name = '无源头A'").get(), undefined, '不得创建无合法 source_memory_id 的关系');
	vNow += 5 * 3600_000;
	rNow += 60_000;
	await life.maybeDream();
	assert.equal(dreamCalls, 1, '无新非 Dream 记忆时不得无限自触发');

	// 空 evidenceIds 观察不落库
	const noEv = applyDreamResult({
		db, worker: null, ownerId: loopOwner,
		recent: [db.prepare('SELECT * FROM memory WHERE id = ?').get(loopMem)],
		parsed: { observations: [{ content: '无证据幻想', evidenceIds: [999999], confidence: 0.9 }] },
		person: null, profile: null, writeProfile: false, nowVirtual: vNow
	});
	assert.equal(noEv.observations.length, 0, '无有效 evidenceIds 的观察不得落库');

	// backfill 跳过软删人物并清理 archived FTS 脏行
	db.prepare("INSERT OR REPLACE INTO person (canonical_id, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at, deleted_at) VALUES ('delspam', '已删广告号', 'stranger', 1, ?, ?, ?)").run(now, now, now);
	const archId = insertMemory(db, null, { ownerId: loopOwner, channel: 'qq-private', channelId: 'private:loop', kind: 'fact', content: '将被归档的脏词', importance: 1 }, now);
	db.prepare("UPDATE memory SET status = 'archived' WHERE id = ?").run(archId);
	backfillMemoryIndex(db, { batchSize: 50, nowMs: now });
	assert.equal(db.prepare("SELECT 1 FROM entity WHERE canonical_name = '已删广告号'").get(), undefined, 'backfill 不得播种软删人物');
	assert.equal(ftsHas(archId), false, 'backfill 应清理 archived FTS 脏行');

	// 小数值 eventAt 不得落成 1970 年
	const tinyTsId = insertMemory(db, null, { ownerId: loopOwner, channel: 'qq-private', channelId: 'private:loop', kind: 'fact', content: '小数值时间', importance: 2, eventAt: 5 }, now);
	assert.equal(db.prepare('SELECT event_at FROM memory WHERE id = ?').get(tinyTsId).event_at, null);
	console.log('  ✓ 独立审计缺陷回归锁（self 隐私 / watermark / 并发与回填）通过');
}

// ── 13. PR #567 回归：weekly_source_changed/deleted 写 invalid_kind='corrected' 且永不复活进 FTS/recall/dossier ──
{
	const owner = 'user:wkreg';
	const ent = upsertEntity(db, { name: '周记锚点词', type: 'topic' }, now);
	const makeWeekly = (label) => {
		const srcId = insertMemory(db, null, {
			ownerId: owner, channel: 'qq-private', channelId: 'private:wkreg',
			kind: 'episode', content: `来源记录${label}`, importance: 2
		}, now - 3600_000);
		const sumId = Number(db.prepare(`
			INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status)
			VALUES ('feiyu', ?, 'qq-private', 'private:wkreg', 'weekly', ?, ?, 2, ?, ?, 'active')
		`).run(owner, `周记锚点词摘要${label}`, tokenizeForBm25(`周记锚点词摘要${label}`), now, now).lastInsertRowid);
		db.prepare('INSERT INTO weekly_source (summary_id, source_id) VALUES (?, ?)').run(sumId, srcId);
		linkMemoryEntity(db, sumId, ent.id, 1);
		safeSyncMemoryFts(db, sumId, tokenizeForBm25(`周记锚点词摘要${label}`), { alreadyTokenized: true });
		return { srcId, sumId };
	};

	const chg = makeWeekly('变更版');
	db.prepare("UPDATE memory SET content = '来源已改内容', updated_at = ? WHERE id = ?").run(now + 1000, chg.srcId);
	const chgRow = db.prepare('SELECT status, invalid_kind FROM memory WHERE id = ?').get(chg.sumId);
	assert.equal(chgRow.status, 'outdated');
	assert.equal(chgRow.invalid_kind, 'corrected', 'weekly_source_changed 必须置 invalid_kind=corrected');
	assert.equal(ftsHas(chg.sumId), false, 'weekly_source_changed 后周记必须离开 memory_fts');

	const del = makeWeekly('删除版');
	db.prepare('DELETE FROM memory WHERE id = ?').run(del.srcId);
	const delRow = db.prepare('SELECT status, invalid_kind FROM memory WHERE id = ?').get(del.sumId);
	assert.equal(delRow.status, 'outdated');
	assert.equal(delRow.invalid_kind, 'corrected', 'weekly_source_deleted 必须置 invalid_kind=corrected');
	assert.equal(ftsHas(del.sumId), false, 'weekly_source_deleted 后周记必须离开 memory_fts');

	// backfillMemoryIndex 不得把 invalidated weekly 塞回 FTS
	backfillMemoryIndex(db, { batchSize: 100, nowMs: now + 2000 });
	assert.equal(ftsHas(chg.sumId), false, 'backfill 不得复活 weekly_source_changed 失效周记');
	assert.equal(ftsHas(del.sumId), false, 'backfill 不得复活 weekly_source_deleted 失效周记');

	// includeHistory=true 的 recall 和 getEntityDossier 都不得返回失效周记
	const histRecall = recallSync({
		db, clock: { now: () => now + 2000 }, config: { topK: 10 },
		characterId: 'feiyu', ownerId: owner, query: '以前周记锚点词摘要',
		vec: null, channelId: 'private:wkreg', includeHistory: true
	});
	assert.equal(histRecall.some((m) => m.id === chg.sumId || m.id === del.sumId), false, 'includeHistory recall 不得返回失效周记');
	const dossier = getEntityDossier(db, { characterId: 'feiyu', nameOrAlias: '周记锚点词', includeHistory: true, nowMs: now + 2000 });
	assert.equal(dossier.memories.some((m) => m.id === chg.sumId || m.id === del.sumId), false, 'getEntityDossier(includeHistory=true) 不得返回失效周记');

	// 幂等升级清理：模拟老库 invalid_kind=NULL 的失效周记 + 残留 FTS 行
	const legacyWeekly = Number(db.prepare(`
		INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status, invalid_kind)
		VALUES ('feiyu', ?, 'qq-private', 'private:wkreg', 'weekly', '老库失效周记', ?, 2, ?, ?, 'outdated', NULL)
	`).run(owner, tokenizeForBm25('老库失效周记'), now, now).lastInsertRowid);
	safeSyncMemoryFts(db, legacyWeekly, tokenizeForBm25('老库失效周记'), { alreadyTokenized: true });
	assert.equal(ftsHas(legacyWeekly), true);
	const db2 = openDatabase();
	try {
		assert.equal(db2.prepare('SELECT invalid_kind FROM memory WHERE id = ?').get(legacyWeekly).invalid_kind, 'corrected');
		assert.equal(db2.prepare('SELECT 1 FROM memory_fts WHERE rowid = ?').get(legacyWeekly), undefined);
	} finally { db2.close(); }
	console.log('  ✓ PR #567 回归：失效周记写 invalid_kind=corrected，FTS/recall/dossier 均不复活且老库升级清理');
}

console.log('✓ memory-write-and-dream-v2 全部通过');
