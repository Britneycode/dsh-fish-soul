/**
 * #263 方案一：4 段固定框架提示词外置（memoryExtract / weekly / historyEra / historyRecent）。
 * 验证默认渲染无残留占位符、可选/必填占位符声明准确、自定义覆盖生效、缺失必填或未登记占位符回退默认，
 * 以及 ChatDigester / WeeklyCompressor / HistoryImporter 端到端接线。
 */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpHome } from './_tmp.mjs';

const HOME = tmpHome('fish-soul-prompts-263-');
process.env.DSH_HOME = HOME;
const PDIR = join(HOME, 'fish-soul', 'prompts');

const { openDatabase } = await import('../lib/db.js');
const { PROMPT_KEYS, promptState, renderPrompt, resetPrompt } = await import('../lib/prompts.js');
const { ChatDigester } = await import('../lib/soul-memory.js');
const { WeeklyCompressor } = await import('../lib/weekly.js');
const { HistoryImporter } = await import('../lib/history-import.js');

const writePrompt = (key, content) => {
	mkdirSync(PDIR, { recursive: true });
	writeFileSync(join(PDIR, `${key}.md`), content, 'utf8');
};

const clearAll = () => {
	for (const k of ['memoryExtract', 'weekly', 'historyEra', 'historyRecent']) {
		try { resetPrompt(k); } catch { /* ignore */ }
	}
};

// 1. 键列表与占位符元数据
const state = promptState();
const expectMeta = {
	memoryExtract: { req: ['name', 'date', 'where', 'known', 'chat'], opt: ['growthSchema', 'growthRules', 'privateHint'] },
	weekly: { req: ['name', 'scope', 'range', 'rows'], opt: ['priorBlock'] },
	historyEra: { req: ['name', 'who', 'chatDesc', 'when', 'chat'], opt: ['sampled'] },
	historyRecent: { req: ['name', 'who', 'chatDesc', 'when', 'chat'], opt: [] }
};
for (const [key, spec] of Object.entries(expectMeta)) {
	assert.ok(PROMPT_KEYS.includes(key), `PROMPT_KEYS 应含 ${key}`);
	const row = state.find((x) => x.key === key);
	assert.ok(row, `promptState 应含 ${key}`);
	const reqNames = row.placeholders.filter((p) => p.required).map((p) => p.name).sort();
	const optNames = row.placeholders.filter((p) => !p.required).map((p) => p.name).sort();
	assert.deepEqual(reqNames, [...spec.req].sort(), `${key} 必填占位符`);
	assert.deepEqual(optNames, [...spec.opt].sort(), `${key} 可选占位符`);
}

// 2. 默认渲染零残留 {{...}} + 删必填/未登记回退
const samples = {
	memoryExtract: { name: '小鱼', date: '2026-12-21', where: '和甲私聊', known: '（没有）', chat: '甲：你好', growthSchema: '', growthRules: '', privateHint: '' },
	weekly: { name: '小鱼', scope: '私聊 private:1', range: '2026-12-07 至 2026-12-13', rows: '- 2026-12-08 聊了猫', priorBlock: '' },
	historyEra: { name: '小鱼', who: '甲', chatDesc: '你和「甲」过去的私聊记录', when: '（日期未标注）', sampled: '', chat: '甲：早' },
	historyRecent: { name: '小鱼', who: '甲', chatDesc: '你和「甲」过去的私聊记录', when: '，2026-12-01', chat: '甲：晚安' }
};
for (const [key, vars] of Object.entries(samples)) {
	const out = renderPrompt(key, vars);
	assert.ok(!out.includes('{{'), `${key} 默认渲染不能残留占位符：${out}`);
	writePrompt(key, `自定义框架缺必填 {{name}}`);
	const fb1 = renderPrompt(key, vars);
	assert.ok(!fb1.startsWith('自定义框架缺必填'), `${key} 缺必填占位符应回退默认`);
	writePrompt(key, `${expectMeta[key].req.map((n) => `{{${n}}}`).join(' ')} {{未知}}`);
	const fb2 = renderPrompt(key, vars);
	assert.ok(!fb2.includes('{{未知}}'), `${key} 未登记占位符应回退默认`);
}
clearAll();

// 3. 端到端接线：自定义文件确实传入 callLlm
const db = openDatabase();
try {
	// 3a. ChatDigester
	writePrompt('memoryExtract', 'MY_EXTRACT {{name}} {{date}} {{where}} {{known}} {{chat}} {{privateHint}}');
	let seenExtract = '';
	const digester = new ChatDigester({
		db,
		clock: { now: () => Date.parse('2026-12-21T12:00:00+08:00') },
		callLlm: async (p) => { seenExtract = p; return '{"memories":[],"outdated":[],"self":[],"summary":"测试","people":[]}'; },
		personaName: () => '小鱼',
		related: async () => [],
		growth: () => ({ enabled: false }),
		log: () => {}
	});
	await digester.run('private:10001', [{ who: '甲', ownerId: 'user:p1', text: '测试', self: false }]);
	assert.ok(seenExtract.startsWith('MY_EXTRACT 小鱼'), `ChatDigester 应使用自定义 memoryExtract：${seenExtract.slice(0, 60)}`);

	// 3b. WeeklyCompressor
	writePrompt('weekly', 'MY_WEEKLY {{name}} {{scope}} {{range}} {{rows}} {{priorBlock}}');
	let seenWeekly = '';
	const oldTs = Date.parse('2026-12-08T12:00:00+08:00');
	db.prepare(`INSERT INTO memory (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, source_session, created_at, updated_at, status)
		VALUES ('feiyu','user:p1','private','private:10001','fact','喜欢喝咖啡','',2,0,'',?,?,'active')`).run(oldTs, oldTs);
	const weekly = new WeeklyCompressor({
		db,
		clock: { now: () => Date.parse('2026-12-21T12:00:00+08:00') },
		callLlm: async (p) => { seenWeekly = p; return '2026-12-08 喜欢喝咖啡。'; },
		getConfig: () => ({ weeklyAuto: true }),
		personaName: () => '小鱼',
		log: () => {}
	});
	const wr = await weekly.runOne();
	assert.equal(wr.ok, true);
	assert.ok(seenWeekly.startsWith('MY_WEEKLY 小鱼'), `WeeklyCompressor 应使用自定义 weekly：${seenWeekly.slice(0, 60)}`);

	// 3c. HistoryImporter（无时间戳也要通过 required {{when}}）
	writePrompt('historyRecent', 'MY_HIST_R {{name}} {{who}} {{chatDesc}} {{when}} {{chat}}');
	writePrompt('historyEra', 'MY_HIST_E {{name}} {{who}} {{chatDesc}} {{when}} {{sampled}} {{chat}}');
	const seenHist = [];
	const importer = new HistoryImporter({
		db,
		clock: { now: () => Date.parse('2026-12-21T12:00:00+08:00') },
		worker: null,
		callLlm: async (p) => { seenHist.push(p); return '{"memories":[],"relation":"friend"}'; },
		personaName: () => '小鱼',
		masterQq: () => '10001',
		selfQq: () => '99999',
		log: () => {}
	});
	const preview = importer.preview({
		text: '2026-12-01 12:00:00 张三(123456)\n你好呀\n2026-12-01 12:01:00 小鱼(99999)\n嗨',
		fileName: 'chat.txt'
	});
	const start = importer.start({
		previewId: preview.previewId,
		selfKeys: ['qq:99999'],
		mapping: { 'qq:123456': '123456' }
	});
	assert.equal(start.status, 'running');
	for (let i = 0; i < 40 && importer.state()?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 25));
	assert.ok(seenHist.some((p) => p.startsWith('MY_HIST_R 小鱼')), `HistoryImporter 应使用自定义 historyRecent：${seenHist[0]?.slice(0, 60)}`);

	// 3d. 无时间戳 + 超过 CHUNKS_PER_PERSON(12) 段：覆盖无时间戳 required {{when}} 与 historyEra 接线
	const eraSeen = [];
	const eraImporter = new HistoryImporter({
		db,
		clock: { now: () => Date.parse('2026-12-21T12:00:00+08:00') },
		worker: null,
		callLlm: async (p) => { eraSeen.push(p); return '{"memories":[],"relation":"friend"}'; },
		personaName: () => '小鱼',
		masterQq: () => '10001',
		selfQq: () => '99999',
		log: () => {}
	});
	const noTsMsgs = Array.from({ length: 160 }, (_, i) => ({
		sender: { uin: '123456', name: '张三' },
		content: { text: `第${i + 1}段` + '聊'.repeat(295) }
	}));
	noTsMsgs.push({ sender: { uin: '99999', name: '小鱼' }, content: { text: '收到' } });
	const eraPreview = eraImporter.preview({ text: JSON.stringify(noTsMsgs), fileName: 'no-ts.json' });
	const eraStart = eraImporter.start({
		previewId: eraPreview.previewId,
		selfKeys: ['qq:99999'],
		mapping: { 'qq:123456': '123456' }
	});
	assert.equal(eraStart.status, 'running');
	for (let i = 0; i < 80 && eraImporter.state()?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 25));
	assert.ok(eraSeen.some((p) => p.startsWith('MY_HIST_E 小鱼')), `HistoryImporter 应使用自定义 historyEra（且无时间戳不回退）：${eraSeen[0]?.slice(0, 80)}`);
	console.log('✓ #263 四段固定框架提示词外置与接线测试通过');
} finally {
	clearAll();
	db.close();
	rmSync(HOME, { recursive: true, force: true });
}
