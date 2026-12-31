// Issue #566：当前心情持续到下一情绪事件或跨天，不再衰减后回落到今早起调；
// moodProfile 单一来源优先，避免叠加矛盾的基调与情绪倍率和提示。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-issue-566-');
process.env.DSH_HOME = home;

const { openDatabase, getKv, setKv } = await import('../lib/db.js');
const { getMood, setMood, getDailyMoodTone, resolveDailyMoodTone } = await import('../lib/soul-memory.js');
const { moodProfile, moodStyle, behaviorLines } = await import('../lib/behavior.js');
const { stateLineFor, stateLineText } = await import('../lib/time-awareness.js');
const { LifeEngine } = await import('../lib/life.js');

const ok = (msg) => console.log('✓', msg);
const H = 3600_000;

// ── 1. resolveDailyMoodTone / getDailyMoodTone 生命周期 ──
{
	const db = openDatabase();
	const day1 = '2031-05-01';
	const day2 = '2031-05-02';
	const t08 = Date.parse('2031-05-01T00:00:00Z'); // UTC+8 08:00
	const t09 = t08 + 1 * H;
	const t0930 = t09 + 30 * 60_000;
	const t10 = t09 + 1 * H;
	const t23 = t08 + 15 * H; // UTC+8 23:00（intensity=1 在 12h 后衰减到 0.42 < 0.75 → null）
	const tNext08 = Date.parse('2031-05-02T00:00:00Z'); // 次日 UTC+8 08:00

	assert.equal(getDailyMoodTone(db, ''), null);
	assert.equal(getDailyMoodTone(db, day1), null);

	// 写入当日日程（今早起调 = 慵懒）
	db.prepare('INSERT INTO day (date, character_id, plan_json, proactive_count, generated_at) VALUES (?, ?, ?, 0, ?)')
		.run(day1, 'feiyu', JSON.stringify({ date: day1, dailyMoodTone: '慵懒', schedule: [] }), t08);

	// 无情绪事件时取 baseTone
	const base = resolveDailyMoodTone(db, { date: day1, baseTone: '慵懒', baseReason: '早起犯困', now: t08 });
	assert.equal(base.source, 'base');
	assert.equal(base.tone, '慵懒');
	assert.equal(base.baseTone, '慵懒');
	assert.equal(base.moodAt, null);
	assert.deepEqual(getDailyMoodTone(db, day1), base);

	// 1h 内无新事件且 baseTone 不变：不重写 checkedAt
	const cached = resolveDailyMoodTone(db, { date: day1, baseTone: '慵懒', now: t08 + 20 * 60_000 });
	assert.equal(cached.checkedAt, t08);
	assert.equal(getDailyMoodTone(db, day1).checkedAt, t08);

	// 新情绪事件（开心）：即使未满 1h 也立即切换
	setMood(db, 'user:master', { label: '开心', reason: '收到好消息', intensity: 1 }, t09);
	const happy = resolveDailyMoodTone(db, { date: day1, baseTone: '慵懒', now: t09 });
	assert.equal(happy.source, 'mood');
	assert.equal(happy.tone, '开心');
	assert.equal(happy.reason, '收到好消息');
	assert.equal(happy.baseTone, '慵懒');
	assert.equal(happy.moodAt, t09);
	assert.equal(JSON.parse(db.prepare('SELECT plan_json FROM day WHERE date = ?').get(day1).plan_json).dailyMoodTone, '慵懒', 'day.plan_json.dailyMoodTone 不得被覆盖');

	// 同情绪 1h 内无新事件：直接复用缓存，不重写 checkedAt
	const cachedHappy = resolveDailyMoodTone(db, { date: day1, baseTone: '慵懒', now: t0930 });
	assert.equal(cachedHappy.checkedAt, t09);
	assert.equal(getDailyMoodTone(db, day1).checkedAt, t09);

	// 情绪连续切换：开心 -> 失落 -> 开心，每次都立即更新
	setMood(db, 'user:master', { label: '失落', reason: '事情黄了', intensity: 1 }, t0930 + 1000);
	const sad = resolveDailyMoodTone(db, { date: day1, baseTone: '慵懒', now: t0930 + 1000 });
	assert.equal(sad.source, 'mood');
	assert.equal(sad.tone, '失落');
	assert.equal(sad.reason, '事情黄了');

	setMood(db, 'user:master', { label: '开心', reason: '反转了', intensity: 1 }, t10);
	const happyAgain = resolveDailyMoodTone(db, { date: day1, baseTone: '慵懒', now: t10 });
	assert.equal(happyAgain.source, 'mood');
	assert.equal(happyAgain.tone, '开心');
	assert.equal(happyAgain.reason, '反转了');

	// 衰减到 null（当天 23:00，距 t10 已过 13h，intensity=1 减半后 < 0.75）：保持 held，不回退到慵懒
	assert.equal(getMood(db, 'user:master', t23), null, '前提：13h 后 intensity=1 的 live mood 应已衰减为 null');
	const held = resolveDailyMoodTone(db, { date: day1, baseTone: '慵懒', now: t23 });
	assert.equal(held.source, 'held');
	assert.equal(held.tone, '开心');
	assert.equal(held.reason, '反转了');
	assert.equal(held.baseTone, '慵懒');
	assert.equal(held.moodAt, t10);
	assert.equal(held.checkedAt, t23);

	// held 状态超过 1h 仍继续保持
	const heldAgain = resolveDailyMoodTone(db, { date: day1, baseTone: '慵懒', now: t23 + 2 * H, force: true });
	assert.equal(heldAgain.source, 'held');
	assert.equal(heldAgain.tone, '开心');

	// 跨天且无新情绪：重置为次日 baseTone
	const nextDay = resolveDailyMoodTone(db, { date: day2, baseTone: '元气', baseReason: '新的一天', now: tNext08 });
	assert.equal(nextDay.source, 'base');
	assert.equal(nextDay.tone, '元气');
	assert.equal(nextDay.baseTone, '元气');
	assert.equal(nextDay.reason, '新的一天');
	assert.equal(nextDay.moodAt, null);

	// getDailyMoodTone 日期不匹配保护
	setKv(db, `daily.moodTone.${day2}`, { ...nextDay, date: day1 });
	assert.equal(getDailyMoodTone(db, day2), null);

	ok('resolveDailyMoodTone：覆盖起调、立即切换、1h 节流、衰减保持、跨天重置');
}

// ── 2. moodProfile 单一来源 & moodStyle 支持 held mood label ──
{
	const liveWins = moodProfile({ tone: '慵懒', activeTone: '元气', mood: { label: '生气', level: 2 } });
	assert.equal(liveWins.mood, '生气');
	assert.equal(liveWins.tone, '');
	assert.equal(liveWins.delay, 1.7);
	assert.equal(liveWins.interject, 0.3);
	assert.equal(liveWins.sticker, 0.3);
	assert.equal(liveWins.voice, 0.4);
	assert.match(liveWins.hint, /生气/);
	assert.doesNotMatch(liveWins.hint, /懒洋洋|挺有精神/);

	const heldHappy = moodProfile({ tone: '慵懒', activeTone: '开心', mood: null });
	assert.equal(heldHappy.tone, '开心');
	assert.equal(heldHappy.mood, '');
	assert.ok(heldHappy.delay < 1 && heldHappy.interject > 1 && heldHappy.sticker > 1 && heldHappy.voice > 1);
	assert.match(heldHappy.hint, /心情不错/);
	assert.doesNotMatch(heldHappy.hint, /懒洋洋/);

	const heldAngry = moodProfile({ tone: '元气', activeTone: '生气', mood: null });
	assert.equal(heldAngry.tone, '生气');
	assert.equal(heldAngry.mood, '');
	assert.ok(heldAngry.delay > 1 && heldAngry.interject < 1);
	assert.doesNotMatch(heldAngry.hint, /挺有精神/);

	const activeToneWins = moodProfile({ tone: '慵懒', activeTone: '元气', mood: null });
	assert.equal(activeToneWins.tone, '元气');
	assert.equal(activeToneWins.delay, 0.8);
	assert.match(activeToneWins.hint, /挺有精神/);
	assert.doesNotMatch(activeToneWins.hint, /懒洋洋/);

	const legacyMoodTone = moodProfile({ tone: '失落', mood: null });
	assert.equal(legacyMoodTone.tone, '失落');
	assert.equal(legacyMoodTone.mood, '');
	assert.ok(legacyMoodTone.delay > 1 && legacyMoodTone.interject < 1);

	const moods = { 开心: '多聊两句', 低落: '少说点', 生气: '冷淡简短', 犯懒: '慢吞吞' };
	assert.equal(moodStyle(moods, { mood: '', tone: '开心' }), '你开心的时候一般：多聊两句');
	assert.equal(moodStyle(moods, { mood: '', tone: '委屈' }), '你低落的时候一般：少说点');
	assert.equal(moodStyle(moods, { mood: '', tone: '失落' }), '你低落的时候一般：少说点');
	assert.equal(moodStyle(moods, { mood: '', tone: '生气' }), '你生气的时候一般：冷淡简短');
	assert.equal(moodStyle(moods, { mood: '', tone: '慵懒' }), '你懒洋洋的时候一般：慢吞吞');

	// behaviorLines 将 activeTone 传入 moodProfile
	const db = openDatabase();
	const lines = behaviorLines({
		db,
		getConfig: () => ({ behavior: { moodAffects: true, outFilter: { enabled: false } } }),
		session: { channel: 'qq-private', channelId: 'private:1' },
		known: [{ ownerId: 'user:master', displayName: '主人' }],
		tone: '慵懒',
		activeTone: '开心',
		now: Date.now(),
		diary: null,
		moods,
		includeStatic: false
	});
	assert.equal(lines.length, 1);
	assert.match(lines[0], /心情不错/);
	assert.match(lines[0], /你开心的时候一般：多聊两句/);
	assert.doesNotMatch(lines[0], /懒洋洋/);

	ok('moodProfile / moodStyle / behaviorLines：单一来源、不双倍叠加、held 标签命中人格档位');
}

// ── 3. time-awareness.js：区分「现在心情」与「今早起调」，兼容旧快照 ──
{
	const activeLine = stateLineFor({
		snapshot: {
			clock: { virtualIsoLocal: '2031-05-01 23:00:00', virtualDate: '2031-05-01' },
			today: { dailyMoodTone: '慵懒', baseMoodTone: '慵懒', activeMoodTone: '开心', activeMoodSource: 'held', currentSlot: null }
		}
	});
	assert.ok(activeLine.includes('现在心情 开心'), `应包含现在心情：${activeLine}`);
	assert.ok(activeLine.includes('今早起调 慵懒'), `应包含今早起调：${activeLine}`);
	assert.ok(!activeLine.includes('基调 慵懒'), `不应再退回旧基调文案：${activeLine}`);

	const sameLine = stateLineText({
		virtualIsoLocal: '2031-05-01 12:00:00', weekday: '周四',
		tone: '开心', baseTone: '开心', activeTone: '开心', activeSource: 'mood', slot: null
	});
	assert.ok(sameLine.includes('现在心情 开心'));
	assert.ok(!sameLine.includes('今早起调'), '与起调相同时不重复输出今早起调');

	const legacyLine = stateLineFor({
		snapshot: {
			clock: { virtualIsoLocal: '2031-05-01 09:00:00', virtualDate: '2031-05-01' },
			today: { dailyMoodTone: '元气', currentSlot: null }
		}
	});
	assert.ok(legacyLine.includes('基调 元气'), `旧快照保持兼容：${legacyLine}`);

	ok('time-awareness：区分现在心情 / 今早起调，旧快照保持基调格式');
}

// ── 4. LifeEngine：stateSnapshot / captureStatus / tick social 回调接线 ──
{
	const db = openDatabase();
	const date = '2031-05-03';
	let nowMs = Date.parse('2031-05-03T00:00:00Z');
	let parts = { dateStr: date, hour: 8, minute: 0 };
	const clock = { now: () => nowMs, getRoleDateParts: () => ({ ...parts }) };
	const socialMoods = [];
	db.prepare('INSERT INTO day (date, character_id, plan_json, proactive_count, generated_at) VALUES (?, ?, ?, 0, ?)')
		.run(date, 'feiyu', JSON.stringify({
			date,
			dailyMoodTone: '慵懒',
			schedule: [{ range: '08:00 - 23:59', activity: '待着', availability: 'idle' }]
		}), nowMs);

	const life = new LifeEngine({
		db, clock,
		getConfig: () => ({ proactive: { enabled: false, scheduleEnabled: true, activeHours: [8, 24] } }),
		callLlm: async () => '{}',
		deliver: async () => true,
		social: ({ mood }) => socialMoods.push(mood),
		log: () => {}
	});

	setMood(db, 'user:master', { label: '开心', reason: '午后散步', intensity: 1 }, nowMs);
	const snapLive = life.captureStatus('digest');
	assert.equal(snapLive.tone, '慵懒');
	assert.equal(snapLive.baseTone, '慵懒');
	assert.equal(snapLive.activeTone, '开心');
	assert.equal(snapLive.activeToneSource, 'mood');
	assert.equal(snapLive.currentMood.label, '开心');
	assert.equal(snapLive.currentMood.source, 'mood');

	const stateLive = life.stateSnapshot();
	assert.equal(stateLive.today.dailyMoodTone, '慵懒');
	assert.equal(stateLive.today.baseMoodTone, '慵懒');
	assert.equal(stateLive.today.activeMoodTone, '开心');
	assert.equal(stateLive.today.activeMoodSource, 'mood');
	assert.equal(stateLive.today.currentMood.label, '开心');

	// 推进到当天 23:00，live mood 已衰减为 null
	nowMs += 15 * H;
	parts = { dateStr: date, hour: 23, minute: 0 };
	assert.equal(getMood(db, 'user:master', nowMs), null);

	const stateHeld = life.stateSnapshot();
	assert.equal(stateHeld.today.dailyMoodTone, '慵懒');
	assert.equal(stateHeld.today.activeMoodTone, '开心');
	assert.equal(stateHeld.today.activeMoodSource, 'held');
	assert.equal(stateHeld.today.currentMood.label, '开心');
	assert.equal(stateHeld.today.currentMood.source, 'held');
	assert.equal(stateHeld.today.currentMood.level, null);

	const snapHeld = life.captureStatus('dream');
	assert.equal(snapHeld.mood, null, '兼容字段 mood 仍反映 live getMood 结果');
	assert.equal(snapHeld.activeTone, '开心');
	assert.equal(snapHeld.activeToneSource, 'held');
	assert.equal(snapHeld.currentMood.label, '开心');
	assert.equal(snapHeld.currentMood.source, 'held');

	await life.tick();
	assert.equal(socialMoods.length, 1);
	assert.equal(socialMoods[0], '开心', '自动发动态回调应拿到持续生效的心情');

	// 跨午夜仍活着的昨日情绪：次日衰减后不得被当成次日情绪 held 一整天
	const xDay1 = '2031-05-04';
	const xDay2 = '2031-05-05';
	const tX1_2330 = Date.parse('2031-05-04T15:30:00Z'); // UTC+8 2031-05-04 23:30
	const tX2_0030 = tX1_2330 + 1 * H; // UTC+8 2031-05-05 00:30
	const tX2_0800 = Date.parse('2031-05-05T00:00:00Z'); // UTC+8 2031-05-05 08:00
	const tX2_1800 = tX2_0800 + 10 * H; // UTC+8 2031-05-05 18:00（距 23:30 已 18.5h）
	assert.equal(new Date(tX1_2330 + 8 * H).toISOString().slice(0, 10), xDay1);
	assert.equal(new Date(tX2_0030 + 8 * H).toISOString().slice(0, 10), xDay2);
	setMood(db, 'user:master', { label: '开心', reason: '睡前开心', intensity: 2 }, tX1_2330);
	const xLive = resolveDailyMoodTone(db, { date: xDay2, baseTone: '', now: tX2_0030 });
	assert.equal(xLive.source, 'mood');
	assert.equal(xLive.tone, '开心');
	assert.equal(xLive.moodAt, tX1_2330);
	db.prepare('INSERT INTO day (date, character_id, plan_json, proactive_count, generated_at) VALUES (?, ?, ?, 0, ?)')
		.run(xDay2, 'feiyu', JSON.stringify({ date: xDay2, dailyMoodTone: '元气', schedule: [] }), tX2_0800);
	resolveDailyMoodTone(db, { date: xDay2, baseTone: '元气', now: tX2_0800 });
	assert.equal(getMood(db, 'user:master', tX2_1800), null, '前提：18.5h 后 intensity=2 应已衰减为 null');
	const xDecayed = resolveDailyMoodTone(db, { date: xDay2, baseTone: '元气', now: tX2_1800 });
	assert.equal(xDecayed.source, 'base', '昨日情绪在次日衰减后不得继续 held');
	assert.equal(xDecayed.tone, '元气');
	assert.equal(xDecayed.moodAt, null);

	// 当日未生成 day 行时不得漏出空字符串 tone（`基调 ；今天没排日程`）
	const emptyDate = '2031-05-06';
	const emptyNowMs = Date.parse('2031-05-06T01:00:00Z'); // UTC+8 09:00
	assert.equal(getMood(db, 'user:master', emptyNowMs), null, '前提：无活跃情绪');
	const emptyLife = new LifeEngine({
		db,
		clock: { now: () => emptyNowMs, getRoleDateParts: () => ({ dateStr: emptyDate, hour: 9, minute: 0 }) },
		getConfig: () => ({ proactive: { enabled: false, scheduleEnabled: true, activeHours: [8, 24] } }),
		callLlm: async () => '{}',
		deliver: async () => true,
		log: () => {}
	});
	const emptyState = emptyLife.stateSnapshot();
	assert.equal(emptyState.today.activeMoodTone, null);
	const emptySnap = emptyLife.captureStatus('auto');
	assert.equal(emptySnap.activeTone, null);
	const emptyLine = stateLineFor({ snapshot: emptyState });
	assert.ok(emptyLine.includes('基调 未生成'), `未生成 day 行应显示基调未生成：${emptyLine}`);
	assert.ok(!emptyLine.includes('基调 ；'), `不应出现空基调分隔符：${emptyLine}`);
	const emptyDirectLine = stateLineText({
		virtualIsoLocal: '2031-05-06 09:00:00',
		tone: '',
		activeTone: '',
		activeSource: 'base',
		slot: null
	});
	assert.ok(emptyDirectLine.includes('基调 未生成'), `空字符串 tone 应回退到未生成：${emptyDirectLine}`);
	assert.ok(!emptyDirectLine.includes('基调 ；'), `不应出现空基调分隔符：${emptyDirectLine}`);

	ok('LifeEngine：stateSnapshot / captureStatus / social 回调均使用持续心情并保持兼容字段');
}

// ── 5. client.js LifeStatus / LifePane 真渲染 ──
{
	let factory;
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	let activeRunner = null;
	const react = {
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
		Fragment: Symbol('Fragment'),
		Component: class {},
		useState(initial) { return activeRunner.useState(initial); },
		useRef(initial) { return activeRunner.useRef(initial); },
		useEffect(effect, deps) { return activeRunner.useEffect(effect, deps); },
		useCallback(callback, deps) { return activeRunner.useCallback(callback, deps); }
	};
	function hookRunner(component) {
		const slots = [];
		let cursor = 0;
		let dirty = false;
		let pending = [];
		let lastProps = {};
		const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
		const runner = {
			useState(initial) {
				const i = cursor++;
				if (!slots[i]) slots[i] = { value: typeof initial === 'function' ? initial() : initial };
				const set = (next) => {
					const value = typeof next === 'function' ? next(slots[i].value) : next;
					if (Object.is(value, slots[i].value)) return;
					slots[i].value = value;
					dirty = true;
				};
				return [slots[i].value, set];
			},
			useRef(initial) { const i = cursor++; if (!slots[i]) slots[i] = { current: initial }; return slots[i]; },
			useCallback(cb, deps) {
				const i = cursor++;
				if (!slots[i] || !sameDeps(slots[i].deps, deps)) slots[i] = { cb, deps };
				return slots[i].cb;
			},
			useEffect(effect, deps) {
				const i = cursor++;
				const prev = slots[i];
				if (prev && sameDeps(prev.deps, deps)) return;
				pending.push(() => {
					prev?.cleanup?.();
					const cleanup = effect();
					slots[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
				});
			},
			render(props = lastProps) {
				lastProps = props;
				cursor = 0;
				activeRunner = runner;
				try { return component(props); } finally { activeRunner = null; }
			},
			flush() {
				let view = null;
				do {
					dirty = false;
					view = runner.render();
					const effects = pending;
					pending = [];
					for (const fn of effects) fn();
				} while (dirty);
				return view;
			}
		};
		return runner;
	}
	vm.runInNewContext(source.replace(
		'exports.apply = apply;',
		'exports.__mood566Test = { LifePane, LifeStatus }; exports.apply = apply;'
	), {
		window: {
			__ModuleLoader__: { load: ({ factory: loaded }) => { factory = loaded; } },
			localStorage: { getItem: () => null, setItem: () => {} },
			addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {}
		},
		fetch: async () => ({ ok: true, text: async () => '', json: async () => ({ ok: true }) }),
		setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {}, console
	});
	const { LifePane, LifeStatus } = factory((name) => {
		if (name === 'react') return react;
		throw new Error(`缺少模块 ${name}`);
	}).__mood566Test;
	const textOf = (n) => {
		if (n === null || n === undefined || n === true || n === false) return '';
		if (Array.isArray(n)) return n.map(textOf).join(' ');
		if (typeof n === 'string' || typeof n === 'number') return String(n);
		return typeof n === 'object' ? textOf(n.children) : '';
	};

	const heldText = textOf(hookRunner(LifeStatus).render({
		snapshot: {
			updatedAt: Date.parse('2031-05-03T15:00:00Z'),
			source: 'dream',
			tone: '慵懒',
			baseTone: '慵懒',
			activeTone: '开心',
			activeToneSource: 'held',
			activeToneReason: '午后散步',
			mood: null,
			currentMood: { label: '开心', reason: '午后散步', level: null, source: 'held' },
			current: null,
			next: null
		}
	}));
	assert.ok(heldText.includes('开心'));
	assert.ok(heldText.includes('午后散步'));
	assert.ok(heldText.includes('今早起调：慵懒'));

	const legacyText = textOf(hookRunner(LifeStatus).render({
		snapshot: {
			updatedAt: Date.parse('2031-05-03T15:00:00Z'),
			source: 'digest',
			tone: '元气',
			mood: null,
			current: null,
			next: null
		}
	}));
	assert.ok(legacyText.includes('元气'));
	assert.ok(!legacyText.includes('今早起调'));

	const paneRunner = hookRunner(LifePane);
	paneRunner.render({
		data: {
			ok: true,
			clock: { virtualNowMs: Date.parse('2031-05-03T15:00:00Z'), timeScale: 1, isAccelerated: false },
			today: { dailyMoodTone: '慵懒', activeMoodTone: '开心', currentSlot: null, scheduleSummary: [], proactiveCount: 0, dailyMaxCount: 10 },
			proactiveConfig: { enabled: false },
			statusSnapshot: null
		},
		refresh() {}, notify() {}, subscribeClock: () => () => {}, getClockMs: () => 0
	});
	const paneText = textOf(paneRunner.flush());
	assert.ok(paneText.includes('开心'), `LifePane 顶栏 tag 应优先展示 activeMoodTone，实际：${paneText}`);
	assert.ok(!paneText.includes('慵懒'), `LifePane 顶栏不应退回旧的 dailyMoodTone，实际：${paneText}`);

	ok('client.js：LifeStatus 展示当前心情与今早起调，兼容旧快照；LifePane 顶栏展示持续心情');
}
