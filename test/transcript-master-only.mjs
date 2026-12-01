/**
 * #252 ①：「整理时对照聊天原文」加一个「只对主人开」的开关。
 *
 * 为什么需要它：`memory.transcriptReview` 是**全员生效**的默认值。issue 里要求的是
 * 「先在 master 一人身上开，看 dream.log 的 transcriptLines 是否非零，再全开」——
 * 而「只对一个人开」这个能力原来根本不存在，只能要么全开、要么不开。
 *
 * 契约（四条，走真 LifeEngine + 真 ChatArchive，不看源码猜）：
 *   ① 默认（不配 transcriptMasterOnly）= 老行为：谁的 Dream 都能拿到原文
 *   ② 打开后：主人拿到原文，别人拿不到
 *   ③ 总闸（transcriptReview）关着时，这个开关打开也没用
 *   ④ 拦在取样函数上：两条调用路径（runDream / history-import）都经过它，不会漏
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-252-transcript-');
process.env.DSH_HOME = home;
const { openDatabase } = await import('../lib/db.js');
const db = openDatabase();
const { LifeEngine } = await import('../lib/life.js');
const { ChatArchive } = await import('../lib/chat-archive.js');

const archive = new ChatArchive({ getConfig: () => ({ chatArchive: { enabled: true, channels: [], days: 30 } }), log: () => {} });
archive.add('private:10001', { who: '10001', text: '我搬去杭州了' });
archive.add('private:20002', { who: '20002', text: '我下周去成都出差' });

const now = Date.now();
const addMemory = (owner, channelId, content) => db.prepare(
	`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, importance, created_at, updated_at, status, evidence)
	 VALUES ('feiyu', ?, 'qq-private', ?, 'fact', ?, 2, ?, ?, 'active', '对方说的')`
).run(owner, channelId, content, now, now);
addMemory('user:master', 'private:10001', '主人住在成都');
addMemory('user:p_abc', 'private:20002', '阿乙要出差');

function makeLife(memoryCfg) {
	const life = new LifeEngine({
		db, clock: { now: () => Date.now() }, getConfig: () => ({ memory: memoryCfg }),
		callLlm: async () => '{}', deliver: async () => true, log: () => {}, persona: () => ({}),
		get transcripts() { return archive; }
	});
	life.callLlm = async () => '{}';
	return life;
}

/** 跑一次 Dream，返回这次喂给模型的 prompt。 */
async function promptFor(memoryCfg, ownerId) {
	const life = makeLife(memoryCfg);
	let prompt = '';
	life.callLlm = async (p) => { prompt = p; return '{}'; };
	await life.runDream(ownerId);
	return prompt;
}

// ── ① 默认：老行为不变 ──
{
	const master = await promptFor({ transcriptReview: true }, 'user:master');
	const other = await promptFor({ transcriptReview: true }, 'user:p_abc');
	assert(master.includes('我搬去杭州了'), '没配新键时主人照样拿得到原文（老行为）');
	assert(other.includes('我下周去成都出差'), '没配新键时别人也照样拿得到原文（老行为）');
	console.log('  ✓ 默认（不配 transcriptMasterOnly）：和以前一样，谁的 Dream 都能对照原文');
}

// ── ② 打开后：只有主人能对照原文 ──
{
	const cfg = { transcriptReview: true, transcriptMasterOnly: true };
	const master = await promptFor(cfg, 'user:master');
	const other = await promptFor(cfg, 'user:p_abc');
	assert(master.includes('我搬去杭州了'), '主人要有原文');
	assert(!other.includes('我下周去成都出差'), `别人不该拿到原文：${other.slice(0, 160)}`);
	// 只是少了原文那一段，记忆本身照旧在（别把整份材料都吞了）
	assert(other.includes('阿乙要出差'), '别人的记忆材料照旧（只是没有原文）');
	console.log('  ✓ 打开后：主人有原文，别人只有记忆（材料本身不受影响）');
}

// ── ③ 总闸关着时，只对主人也等于没开 ──
{
	const cfg = { transcriptReview: false, transcriptMasterOnly: true };
	assert(!(await promptFor(cfg, 'user:master')).includes('我搬去杭州了'), '总闸关着就不该有原文');
	console.log('  ✓ 总闸关着：只对主人开也不生效（两个开关是「与」的关系）');
}

// ── ④ 闸门在取样函数上：直接调也拦得住（history-import 那条路）──
{
	const life = makeLife({ transcriptReview: true, transcriptMasterOnly: true });
	// 通道名从「这个人自己的记忆行」推（真机行为），所以 recent 里要带 channel_id
	const recentOf = (channelId) => [{ created_at: now, channel: 'qq-private', channel_id: channelId }];
	assert.equal(life.transcriptSample('user:p_abc', recentOf('private:20002'), null), '', '取样函数自己就要拦住非主人');
	assert(life.transcriptSample('user:master', recentOf('private:10001'), null).includes('我搬去杭州了'), '主人直接取样要拿得到');

	const life2 = makeLife({ transcriptReview: true });
	assert(life2.transcriptSample('user:p_abc', recentOf('private:20002'), null).includes('我下周去成都出差'), '没开「只对主人」时别人也拿得到');
	console.log('  ✓ 闸门在 transcriptSample 上：任何调用方都绕不过去');
}

archive.stop();
