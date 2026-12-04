// 「不同心情下怎么说话」存不下来（用户反馈 2026-12-04）。
//
// 症状：在人格页写了一行「委屈：只回几个字」，点保存，界面上是成功的，
//       下次进来那一行没了；而且她永远不会照这条说话。
//
// 真根因是**两个白名单互相不认识**：
//   ① `moodsOf` 只认 5 个标签（开心/低落/生气/犯懒/好久不见），
//      而情绪引擎真正产出的是 7 个（MOODS：开心/感动/想念/担心/委屈/生气/失落），
//      今天基调还会给 元气/慵懒 ⇒ 写「委屈：…」被**静默丢掉**（接口照样 200）。
//   ② `moodStyle` 只按**档位**查（委屈 → 低落），所以就算 ① 放行了，
//      写「委屈：」也永远用不上 —— 存的和他实际用的不是同一个键。
//
// 这里守三件事：
//   A. 面板上说的每个标签都真的能存下来（不是「写进去再筛掉」）
//   B. 写的哪个标签，她那个心情时就读到哪一条（同名优先，没有才回落档位）
//   C. 不认识的真垃圾还是照旧丢掉（白名单不能因为修这个 bug 就放开成什么都收）
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('fish-persona-moods-');
process.env.DSH_HOME = home;
const dir = join(home, 'fish-soul');

const { MOOD_KEYS, moodsOf, normalizeCard, loadPersona } = await import('../lib/persona.js');
const { moodStyle, moodProfile } = await import('../lib/behavior.js');
const { openDatabase } = await import('../lib/db.js');
const { handlePersonaRoute } = await import('../lib/routes-persona.js');

const ok = (m) => console.log('✓', m);

// ── A. 面板列出来的标签，`moodsOf` 必须全都认（两处文案不许再走散）──
{
	// 面板文案里的标签就是给用户看的合同；从真实源码里抠，别在测试里抄一份
	const src = readFileSync(new URL('../lib/client.persona.js', import.meta.url), 'utf8');
	const m = src.match(/可写 ([\u4e00-\u9fff]+(?: \/ [\u4e00-\u9fff]+)+)，她正好是这个心情时才用上/);
	assert.ok(m, '面板文案里那句「可写 …」找不到了（文案改了这条测试要跟着改）');
	const panelLabels = m[1].split(' / ');
	for (const label of panelLabels) {
		assert.ok(MOOD_KEYS.includes(label), `面板让她写「${label}」，但 moodsOf 的白名单里没有它 —— 等于骗人`);
	}
	// 反向：引擎产出的标签一个都不能漏
	const engineLabels = ['开心', '感动', '想念', '担心', '委屈', '生气', '失落'];
	for (const label of engineLabels) {
		assert.ok(MOOD_KEYS.includes(label), `情绪引擎会产出「${label}」，白名单漏了它`);
		assert.ok(panelLabels.includes(label), `「${label}」能存但面板没提示，用户不知道可以写`);
	}
	for (const label of ['元气', '慵懒', '犯懒', '好久不见', '低落']) {
		assert.ok(MOOD_KEYS.includes(label), `今日基调 / 老卡里的「${label}」也得能存`);
	}
	ok('A 白名单覆盖情绪引擎全部标签，面板文案与白名单一致');
}

// ── B. 写的标签真能存下来、真被读到 ──
{
	const text = [
		'开心：话多一点，表情包也多',
		'委屈：只回几个字，不解释',
		'担心：少开玩笑',
		'失落：话少一点',
		'想念：回得快一点',
		'感动：心里暖暖的',
		'生气：只回几个字，句号结尾',
		'低落：回得慢、话少',
		'元气：更有精神',
		'犯懒：回得零零碎碎',
		'好久不见：哟 冒泡了',
	].join('\n');
	const parsed = moodsOf(text);
	assert.equal(Object.keys(parsed).length, 11, `11 条应该全留下，实际只留了 ${JSON.stringify(Object.keys(parsed))}`);

	// 端到端：走真路由写盘，再从磁盘读回来 —— 用户看到的就是这一份
	const db = openDatabase();
	let reply = null;
	await handlePersonaRoute({
		method: 'POST', path: '/persona/apply', req: {},
		send: (code, body) => { reply = { code, body }; },
		sameOrigin: () => true,
		readBody: async () => JSON.stringify({
			card: {
				spec: 'chara_card_v2', spec_version: '2.0',
				data: { name: '鱼', description: 'd', personality: 'p', mes_example: '', first_mes: '', extensions: { fish_soul: { moods: parsed } }, character_book: { entries: [] } },
			},
		}),
		deps: { db, persona: { name: '鱼' }, reloadPersona: () => {}, log: () => {} },
	});
	assert.equal(reply?.code, 200, `保存失败：${JSON.stringify(reply?.body)}`);
	const onDisk = JSON.parse(readFileSync(join(dir, 'persona.json'), 'utf8'));
	assert.deepEqual(onDisk.data.extensions.fish_soul.moods, parsed, '盘上的和用户写的不一致');
	// 响应里回给面板的也得是这一份（面板就是拿它回显的）
	assert.deepEqual(reply.body.current.card.data.extensions.fish_soul.moods, parsed, '回读给面板的那份被筛过');

	// 热加载那一侧：她实际跑的时候读到的也是这一份
	const loaded = loadPersona(dir);
	assert.deepEqual(loaded.moods, parsed, 'loadPersona 读到的和盘上的不一致');
	ok('B 十一种心情都能存、能回显、能热加载');
}

// ── C. 同名优先，没有同名才回落档位（存的键 = 用的键）──
{
	const both = { 委屈: '只回几个字', 低落: '话少一点' };
	assert.equal(moodStyle(both, { mood: '委屈', tone: '' }), '你委屈的时候一般：只回几个字', '写了委屈那条就该用委屈那条');
	assert.equal(moodStyle({ 低落: '话少一点' }, { mood: '委屈', tone: '' }), '你低落的时候一般：话少一点', '没写委屈就回落到低落档');
	assert.equal(moodStyle({ 想念: '回得快一点' }, { mood: '想念', tone: '' }), '你想念的时候一般：回得快一点');
	assert.equal(moodStyle({ 元气: '更有精神' }, { mood: '', tone: '元气' }), '你元气的时候一般：更有精神', '今日基调「元气」也要能用上');
	assert.equal(moodStyle({ 犯懒: '瘫着' }, { mood: '', tone: '慵懒' }), '你懒洋洋的时候一般：瘫着', '慵懒 → 犯懒 的老契约不变');
	assert.equal(moodStyle({ 开心: '话多一点' }, { mood: '', tone: '平静' }), '', '平静不套任何一条');
	ok('C 同名优先 / 档位回落 / 元气可用');
}

// ── D. 不认识的标签照样丢掉（修 bug 不等于把白名单放开）──
{
	assert.deepEqual(moodsOf('开心：话多一点\n无聊：x\n高兴：y'), { 开心: '话多一点' });
	assert.deepEqual(normalizeCard({ name: '测试', extensions: { fish_soul: { moods: { 低落: '不说话', 无聊: 'x' } } } }).data.extensions.fish_soul.moods, { 低落: '不说话' });
	// 空值 / 超长的老规矩不变
	assert.deepEqual(moodsOf('委屈：   '), {});
	assert.equal(Object.values(moodsOf(`委屈：${'字'.repeat(200)}`))[0].length, 80);
	ok('D 白名单未被放开，空值与长度上限照旧');
}

// ── E. 回归：情绪引擎真实心情 → 人格卡里那条（走 moodProfile，不是手搓对象）──
{
	const moods = moodsOf('开心：话多一点\n委屈：只回几个字，不解释\n担心：少开玩笑');
	const p = moodProfile({ tone: '', mood: { label: '委屈', level: 2 } });
	assert.equal(p.mood, '委屈', 'moodProfile 要把标签原样带出来，moodStyle 才查得到同名那条');
	assert.match(moodStyle(moods, p), /你委屈的时候一般：只回几个字/);
	ok('E 引擎产出「委屈」→ 命中人格卡「委屈」');
}