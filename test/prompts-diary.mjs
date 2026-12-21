/**
 * #263 第三步：日记提示词外置（`~/.dsh/fish-soul/prompts/diary.md`）。
 *
 * 为什么这条比前 7 段难：日记提示词里塞着「今天聊过的 / 她自己说过的 / 最近几篇日记 / 明天想跟谁聊」
 * 四块材料，而且是**有就加、没有就不加**。整段交给用户去拼，删一个占位符就会拿到半截提纲。
 * 现在的切法：材料整块走一个 `{{materials}}`（代码拼好再传），条件分支留在代码里。
 *
 * 契约（五条，都打真行为）：
 *   ① 默认模板渲染出来的提示词，与改动前那段字符串**逐字一致**（外置不能改变行为）
 *   ② 用户写 `prompts/diary.md` 就生效，且材料照样被填进去
 *   ③ 删掉 `{{materials}}` ⇒ 整段回退默认（不是「材料没了、规则还在」）
 *   ④ 写了未登记的占位符（`{{材料}}`）⇒ 整块回退默认，不把裸括号喂给模型
 *   ⑤ 调用方漏传 `materials` ⇒ 回退默认（只看文本不看值正是要防的形态）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { tmpHome } = await import('./_tmp.mjs');
const HOME = tmpHome('fish-soul-diary263-');
process.env.DSH_HOME = HOME;

const { openDatabase } = await import('../lib/db.js');
const { DiaryWriter } = await import('../lib/behavior.js');
const { renderPrompt, promptState, PROMPT_DEFAULTS, PROMPT_KEYS } = await import('../lib/prompts.js');

const NOW = Date.parse('2026-11-24T23:30:00+08:00');
const PROMPT_DIR = join(HOME, 'fish-soul', 'prompts');

function freshDb() {
	const file = openDatabase();
	const schema = file.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL').all().map((r) => r.sql);
	const db = new DatabaseSync(':memory:');
	for (const sql of schema) { try { db.exec(sql); } catch { /* 索引 / 触发器顺序 */ } }
	file.close();
	return db;
}

const ins = (db, owner, kind, content) => db.prepare(
	`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, source_session, created_at, updated_at, status)
	 VALUES ('feiyu',?,?,?,?,?,'',2,0,'',?,?,'active')`
).run(owner, 'qq', 'private:x', kind, content, NOW, NOW);

/** 真 DiaryWriter：callLlm 把收到的 prompt 交出来，其余按最小时序走。 */
function makeDiary(db, seen) {
	return new DiaryWriter({
		db,
		clock: { now: () => NOW },
		callLlm: async (prompt) => {
			seen.prompt = prompt;
			return JSON.stringify({ diary: '今天挺平常的，随便写两句。', topics: [] });
		},
		getConfig: () => ({ behavior: { diary: { enabled: true, hour: 18 } } }),
		personaName: () => '小鱼',
		findOwnerByName: () => null,
		log: () => {}
	});
}

function writePrompt(key, text) {
	mkdirSync(PROMPT_DIR, { recursive: true });
	writeFileSync(join(PROMPT_DIR, `${key}.md`), text);
}

const clean = () => { try { writeFileSync(join(PROMPT_DIR, 'diary.md'), ''); } catch { /* 没文件就算了 */ } };

// ── ① 外置不改变行为：默认渲染 == 老代码拼出来的那串 ──
test('默认模板渲染与改动前的字符串逐字一致', async () => {
	// 老实现（v0.19.21 里 lib/behavior.js 的那段模板字符串）逐字抄在这里当基准。
	// 抄一份是**故意的**：外置的全部风险就是「文本被改了」，必须有东西钉住原文。
	const legacy = (name, date, mat) => `你是${name}。今天是 ${date}，睡前给自己写一篇日记（只给自己看，以后自己会翻）。\n` +
		`语气：像跟自己说话，口语、自然、有点情绪温度；写自己的感受和琢磨，不要汇报流水账。\n` +
		`从下面这些里面挑真的有感觉的写（每次换着挑，别全用；没感觉就不硬写）：\n` +
		`- 某件小事让你想到别的什么（联想、突然明白的瞬间）\n- 今天某个让你在意/开心/别扭的时刻，具体在哪\n- 对某个人的新印象或改观\n- 一句随手的小念头或自言自语\n` +
		`规则：\n` +
		`- 只写材料里有依据的事，没提到的不要编；别人的私事一笔带过、别写细节。\n` +
		`- 旧日记只用来换角度参考，不是今天的事实来源，不要把旧日记里的人名、对象或旧事写成今天发生的。\n` +
		`- 标了「[群聊]」的内容照实写成群聊或群友，不要写成和某个人的私聊，也不要把群友安到别人头上。\n` +
		`- 她自己刷到的内容、主动分享和反应就写是她自己的，不要写成对方分享或对方做的。\n` +
		`- 100~200 字，连贯短文；不要列表、不要分点、不要小标题。\n` +
		`- 不要提 AI、模型、系统这些词，也不要任何关于「写日记」这件事本身的说明。\n` +
		`- 日期写 ${date} 就行，不要用「今天」开头的套话开头。\n` +
		`最近几篇日记（换一个新角度写，除非今天有新的事，别重复之前的写法和切入点）：\n- 昨天那篇\n` +
		`今天聊过的：\n- 聊了章 31\n今天自己说过的事：\n- 我说过要早点睡\n` +
		`今天实在平淡，日记就写一两句平淡本身也行，不要硬凑。\n` +
		`再想想明天想主动跟谁聊点什么（最多 3 条，没有就空）。只能挑今天真的跟你说过话的这些人：\n- 阿甲\n上面第一个是你的主人。who 必须原样照抄上面的名字（连括号都不要加），不要自己编称呼。刷到的视频作者、群里没跟你说过话的路人都不算。\n` +
		`只输出 JSON：{"diary":"……","topics":[{"who":"对方的名字","topic":"想聊的事（一句话）"}]}`;

	const name = '小鱼';
	const date = '2026-11-24';
	const materials = '最近几篇日记（换一个新角度写，除非今天有新的事，别重复之前的写法和切入点）：\n- 昨天那篇\n' +
		'今天聊过的：\n- 聊了章 31\n今天自己说过的事：\n- 我说过要早点睡\n' +
		'今天实在平淡，日记就写一两句平淡本身也行，不要硬凑。\n' +
		'再想想明天想主动跟谁聊点什么（最多 3 条，没有就空）。只能挑今天真的跟你说过话的这些人：\n- 阿甲\n上面第一个是你的主人。who 必须原样照抄上面的名字（连括号都不要加），不要自己编称呼。刷到的视频作者、群里没跟你说过话的路人都不算。\n';

	assert.equal(clean(), undefined);
	assert.equal(renderPrompt('diary', { name, date, materials }), legacy(name, date, materials), '默认模板必须与老文本逐字一致');
	assert.equal(PROMPT_DEFAULTS.diary.includes('{{materials}}'), true, '默认模板里要有 {{materials}} 锚点');
	console.log('  ✓ 默认模板渲染 == 改动前那段字符串（逐字）');
});

// ── ② 真 DiaryWriter 里，材料真的被填进去了（接线）──
test('真 DiaryWriter：提示词含真实材料、无裸占位符', async () => {
	const db = freshDb();
	ins(db, 'user:master', 'episode', '今天聊了章 31，她说那个角色嘴很硬');
	const seen = {};
	const wrote = await makeDiary(db, seen).tick({ force: true });
	assert(wrote !== null, '日记应该写成（材料和模型回答都给了）');
	assert(!seen.prompt.includes('{{'), `提示词里不能残留未替换的占位符：${seen.prompt.slice(0, 120)}`);
	assert(seen.prompt.includes('你是小鱼。'), '人格名要填进 {{name}}');
	assert(seen.prompt.includes('今天是 2026-11-24'), '日期要填进 {{date}}');
	assert(seen.prompt.includes('今天聊了章 31'), '真实的会话小结要进材料');
	assert(seen.prompt.includes('只输出 JSON'), 'JSON 契约要在最后（材料插在它前面）');
	assert(seen.prompt.trimEnd().endsWith('"topic":"想聊的事（一句话）"}]}'), '结尾就是 JSON 那句，材料没插错位置');
	console.log('  ✓ DiaryWriter 接线：材料 / 名字 / 日期都填进去了，结尾仍是 JSON 契约');
});

// ── ③ 用户写了文件就生效，且材料照样填 ──
test('自定义 diary.md 生效，材料照样注入', async () => {
	const db = freshDb();
	ins(db, 'user:master', 'episode', '今天聊了章 31，她说那个角色嘴很硬');
	writePrompt('diary', '自定义：我是{{name}}，记 {{date}}。\n{{materials}}只输出 JSON：{"diary":"x","topics":[]}');
	const seen = {};
	await makeDiary(db, seen).tick({ force: true });
	assert(seen.prompt.startsWith('自定义：我是小鱼，记 2026-11-24。'), `自定义文本要生效：${seen.prompt.slice(0, 80)}`);
	assert(seen.prompt.includes('今天聊了章 31'), '自定义模板里材料也要填进去（不是让用户自己拼）');
	assert(!seen.prompt.includes('规则：'), '走了自定义就不该再拼默认规则');
	console.log('  ✓ 自定义 diary.md 生效，{{materials}} 由代码填好');
	clean();
});

// ── ④ 删掉 {{materials}} ⇒ 整段回退默认 ──
test('删掉必填占位符 {{materials}} 回退默认', async () => {
	const db = freshDb();
	ins(db, 'user:master', 'episode', '今天聊了章 31');
	writePrompt('diary', '自定义但忘了材料：{{name}} {{date}} 只输出 JSON');
	const seen = {};
	await makeDiary(db, seen).tick({ force: true });
	assert(seen.prompt.includes('规则：'), `回退默认后应含默认规则：${seen.prompt.slice(0, 80)}`);
	assert(!seen.prompt.includes('自定义但忘了材料'), '缺必填占位符时不能用用户那份');
	clean();
	console.log('  ✓ 删掉 {{materials}} ⇒ 回退内置默认（不留「有规则没材料」的半截）');
});

// ── ⑤ 未登记占位符 / 漏传值 ⇒ 回退默认 ──
test('未登记的占位符与漏传值都回退默认', () => {
	writePrompt('diary', '自定义：{{材料}}只有这句');
	const vars = { name: '小鱼', date: '2026-11-24', materials: '材料\n' };
	assert.equal(renderPrompt('diary', vars), renderPrompt('diary', vars), '同一入参渲染稳定');
	assert(!renderPrompt('diary', vars).includes('{{材料}}'), '未登记占位符不能原样残留');
	assert(renderPrompt('diary', vars).includes('规则：'), '未登记占位符应回退默认');
	clean();

	// 漏传 materials：文本里有 {{materials}}、但值是空 ⇒ 也必须回退
	assert(renderPrompt('diary', { name: '小鱼', date: '2026-11-24' }).includes('规则：'), '漏传 materials 要回退默认');
	console.log('  ✓ 未登记占位符 / 漏传必填值都回退默认，不把裸 {{...}} 喂给模型');
});

// ── ⑥ 设置页能看到这一段（key 列表与占位符说明）──
test('panel state 列出 diary 与它的三个占位符', () => {
	assert(PROMPT_KEYS.includes('diary'), 'diary 要在可编辑 key 列表里');
	const row = promptState().find((x) => x.key === 'diary');
	assert(row, '面板状态里要有 diary');
	assert.equal(row.title, '每日日记');
	for (const n of ['name', 'date', 'materials']) {
		const p = row.placeholders.find((x) => x.name === n);
		assert(p, `占位符 ${n} 要列出来`);
		assert.equal(p.required, true, `${n} 是必填（删了会回退默认），面板要如实标出来`);
	}
	console.log('  ✓ 面板状态：diary + 三个必填占位符都有说明');
});

clean();
