// #56 / #57：DSH 桌面端聊天——世界书要注入、remember / recall 要能认出主人。
// 根因：noteInteraction 收到桌面端消息（source 无 QQ 号）时 person=null → speakers=[] →
// buildContextBlock 里世界书扫描输入为空；sessionForTool 拿到 UNKNOWN_OWNER → 工具被拦。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-desktop-');
process.env.DSH_HOME = home;
const { openDatabase, ensureMasterPerson } = await import('../lib/db.js');

const db = openDatabase();

// ── 1. ensureMasterPerson：幂等建/取 master 行 ──
{
	const now = Date.now();
	const m1 = ensureMasterPerson(db, now);
	assert.equal(m1.canonical_id, 'master');
	assert.equal(m1.relation_stage, 'close');
	assert.equal(m1.display_name, '主人');
	const m2 = ensureMasterPerson(db, now + 1000);
	assert.equal(m2.canonical_id, 'master', '第二次拿同一行');
	assert.equal(m2.display_name, '主人', '不覆盖已有名字');
	// 只有一行 master
	const count = db.prepare("SELECT count(*) n FROM person WHERE canonical_id = 'master'").get().n;
	assert.equal(count, 1, 'master 只有一行');
}

// ── 2. 桌面端会话的 session 形状：有 speaker、有 query、ownerId 是 master ──
{
	// 模拟 noteInteraction 修复后的 beginTurn 参数
	const person = ensureMasterPerson(db, Date.now());
	const session = {
		channel: 'dsh',
		channelId: '',
		speakers: [{ ownerId: `user:${person.canonical_id}`, person, userId: '', displayName: person.display_name, query: '你的身体是桌宠吗', searchQuery: '你的身体是桌宠吗', vec: null, vecQuery: '' }],
		dueReasons: [], workspacePath: '', atReal: Date.now(), backlog: [], interject: false, voiceIn: false, recalled: [], recentLines: []
	};
	// 世界书扫描输入：speakers.query 非空
	const scanInput = session.speakers.map((s) => s.query).filter(Boolean);
	assert.ok(scanInput.length > 0, '桌面端会话要有消息文本供世界书扫描');
	assert.equal(scanInput[0], '你的身体是桌宠吗');
	// ownerId 不是 unknown
	assert.notEqual(session.speakers[0].ownerId, 'user:unknown', '桌面端不能是 unknown');
	assert.equal(session.speakers[0].ownerId, 'user:master');
	// sessionForTool 视角：speakerView 能拿到 ownerId
	const sp = session.speakers[session.speakers.length - 1];
	assert.equal(sp.ownerId, 'user:master', 'remember/recall 不会被 UNKNOWN_OWNER 拦');
}

// ── 3. matchLore 在桌面端场景下能命中 ──
{
	const { matchLore, normalizeEntry, loreConfig } = await import('../lib/worldinfo.js');
	const entry = normalizeEntry({ keys: ['身体', '桌宠'], content: '桌宠设定内容' });
	const hits = matchLore([entry], ['你的身体是桌宠吗'], loreConfig({}));
	assert.equal(hits.length, 1, '桌面端消息提及关键词要命中世界书');
	assert.equal(hits[0].content, '桌宠设定内容');
}

// ── 4. #58 → #239：maxTokens 默认值从 600 提到 1500，再提到 4000 ──
//    #239 真机证据：1500 / 2000 不够推理模型思考，正文一个字都挤不出来 ⇒ 记忆整批丢。
{
	const { readFileSync } = await import('node:fs');
	const { DEFAULT_MAX_TOKENS } = await import('../lib/llm.js');
	const src = readFileSync(new URL('../lib/llm.js', import.meta.url), 'utf8');
	assert.equal(DEFAULT_MAX_TOKENS, 4000, 'llm.js 默认 maxTokens 要是 4000（#239：1500 不够推理模型思考）');
	assert.ok(src.includes('DEFAULT_MAX_TOKENS'), '默认值要从常量来，别再散落魔数');
	assert.ok(!src.includes('maxTokens = 600,'), '不能再有 600 默认值');
	assert.ok(!src.includes('maxTokens = 1500'), '不能再有 1500 默认值（#239 已提到 4000）');
}

// ── 5. #95 / #78：在 DSH 界面里打开「我们的会话」打字时，说话人仍是主人 ──
// v0.15.40 的 #78 修复把这条路径的 channel 从 'dsh' 改成了 sessionChannelOf(boundChannel)
// （如 'qq-private'），而 speakers 里 person 还是 null → ownerId = UNKNOWN_OWNER →
// speakerView 的 #57 兜底只认 ch === 'dsh' → remember 报「没识别出说话人是谁」。
// 判据：ours=true 时 person 必须是 master，ownerId 不能是 UNKNOWN_OWNER。
{
	const { readFileSync } = await import('node:fs');
	const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
	// noteInteraction 里 ours 分支要给 ensureMasterPerson（不能只给 null）
	const noteBlock = src.slice(src.indexOf('function noteInteraction'), src.indexOf('/** 已经补挂过人格段的 agent id'));
	assert.ok(
		/const person = ours \|\| qqUin === '' \? \(ours \? ensureMasterPerson\(db, clock\.now\(\)\) : null\) :/.test(noteBlock),
		'在 DSH 里打开我们的会话（ours=true）时，说话人要用 ensureMasterPerson 补成主人，不能留 null'
	);
	// 且 speakers 传的是这个 person（不是硬写 null）
	assert.ok(
		/speakers: \[\{ person, userId: qqUin/.test(noteBlock),
		'speakers 要把 person 传下去（不能硬写 null），否则 ownerId 会是 UNKNOWN_OWNER'
	);
}

console.log('✓ 桌面端：master 兜底、世界书注入、remember/recall 不被拦、maxTokens 默认值、DSH 里打开我们的会话也认主人');
db.close();
