// #486：默认 RRF 的词法锚点保护 + 低对比度向量降权回归与合成 A/B 对照基准。
// 覆盖：@OakcoderX 反例（已全量入索引 & 未全量入索引）、无数字的强 BM25 领先、
// 纯语义查询、已失效/被替换旧约定零误召回、向量区分度降权、explain 字段与合成 A/B 汇总。
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { tmpHome } from './_tmp.mjs';

const home = tmpHome('dsh-retrieval-anchor-486-');
process.env.DSH_HOME = home;

const { openDatabase } = await import('../lib/db.js');
const {
	recallSync,
	vectorContrastWeight,
	extractLexicalAnchors,
	computeLexicalAnchorIds,
	VEC_CONTRAST_LOW,
	VEC_CONTRAST_HIGH,
	VEC_CONTRAST_FLOOR,
	LEXICAL_ANCHOR_RATIO,
	LEXICAL_ANCHOR_BOOST
} = await import('../lib/retrieval.js');
const { tokenizeForBm25 } = await import('../lib/segment.js');

const db = openDatabase();
const NOW = 1_800_000_000_000;
const OWNER = 'user:eval486';
const clock = { now: () => NOW };

// 辅助：用指定 characterId 插入（便于隔离各用例）。
const insertChar = db.prepare(`
	INSERT INTO memory (character_id, owner_id, channel, kind, content, keywords, importance, created_at, updated_at, visibility, status, valid_to)
	VALUES (?, ?, 'qq-private', 'fact', ?, ?, 3, ?, ?, 'normal', ?, ?)
`);
const put = (charId, content, { status = 'active', validTo = null, keywords = null } = {}) =>
	Number(insertChar.run(charId, OWNER, content, keywords ?? tokenizeForBm25(content), NOW - 1000, NOW - 1000, status, validTo).lastInsertRowid);

function legacyRrfScore({ br, vr, vecActive, vectorized, full = true }) {
	const bm25Part = br !== undefined ? (full ? 1 : 0.25) / (60 + br) : 0;
	let vecPart = 0;
	if (vr !== undefined) vecPart = 1 / (60 + vr);
	else if (vecActive && !vectorized && br !== undefined) vecPart = 0.85 * bm25Part;
	return bm25Part + vecPart;
}

try {
	// ── ① 纯函数：vectorContrastWeight / extractLexicalAnchors / computeLexicalAnchorIds ──
	assert.equal(VEC_CONTRAST_LOW, 0.015);
	assert.equal(VEC_CONTRAST_HIGH, 0.05);
	assert.equal(VEC_CONTRAST_FLOOR, 0.25);
	assert.equal(LEXICAL_ANCHOR_RATIO, 1.25);
	assert.equal(LEXICAL_ANCHOR_BOOST, 1.15);

	assert.equal(vectorContrastWeight([]), 1, '<4 条返回 1');
	assert.equal(vectorContrastWeight([{ sim: 0.9 }, { sim: 0.89 }, { sim: 0.88 }]), 1, '3 条返回 1');
	assert.equal(vectorContrastWeight([0.76, 0.758, 0.755, 0.752, 0.750, 0.748]), VEC_CONTRAST_FLOOR, '低区分度压到 floor');
	assert.equal(vectorContrastWeight([0.9, 0.85, 0.8, 0.75, 0.7, 0.6]), 1, '高区分度保持 1');
	const mid = vectorContrastWeight([0.8325, 0.82, 0.81, 0.8]); // spread = 0.0325 = midpoint
	assert.ok(Math.abs(mid - 0.625) < 1e-6, `中间区分度应线性插值到 0.625，实际 ${mid}`);
	assert.equal(vectorContrastWeight([NaN, 0.8, 0.7, 0.6]), 1, '非有限值回退 1');

	const anchors = extractLexicalAnchors('PROJ-2048 在 12月23日 敲定的方案');
	assert.ok(anchors.includes('proj-2048'), '应提取字母数字编号');
	assert.ok(anchors.includes('12月23日'), '应提取中文日期');
	assert.deepEqual(extractLexicalAnchors('昨天心情不错吗'), [], '普通闲聊无锚点');

	const sampleRows = [
		{ id: 1, content: 'PROJ-2048 于 12月23日 正式确认', keywords: 'proj 2048 12月23日' },
		{ id: 2, content: '类似但错的方案说明', keywords: '方案' }
	];
	assert.equal(computeLexicalAnchorIds({ query: 'PROJ-2048 12月23日', rows: sampleRows, bm25All: [{ id: 1, score: 2, full: true }, { id: 2, score: 1.9, full: true }] }).has(1), true);
	assert.equal(computeLexicalAnchorIds({ query: 'PROJ-2048 12月23日', rows: sampleRows, bm25All: [{ id: 1, score: 2, full: true }, { id: 2, score: 1.9, full: true }] }).has(2), false);
	console.log('✓ ① 纯函数：contrastWeight、extractLexicalAnchors、computeLexicalAnchorIds 通过');

	// ── ② @OakcoderX 反例：已全量入索引 & 未全量入索引 ──
	{
		const c = 'case-oak';
		const aId = put(c, '约定编号 PROJ-2048 在 12月23日 更新为正式交付');
		const bId = put(c, '约定编号更新与交付方案的近义草稿讨论');
		const q = '约定 PROJ-2048 12月23日 交付';
		const allVec = {
			generationId: 1,
			ranks: new Map([[bId, 1], [aId, 50]]),
			vectorizedIds: new Set([aId, bId]),
			contrastWeight: 1
		};
		// 验证旧公式确实被 B 反超（1/61 + 1/110 < 1/62 + 1/61）
		assert.ok(legacyRrfScore({ br: 1, vr: 50, vecActive: true, vectorized: true }) < legacyRrfScore({ br: 2, vr: 1, vecActive: true, vectorized: true }));
		const fullExplain = recallSync({ db, clock, config: { topK: 5 }, characterId: c, ownerId: OWNER, query: q, vec: allVec, explain: true });
		assert.equal(fullExplain.recalled[0].id, aId, '全量入索引时新 RRF 必须把精确锚点 A 排第一');
		assert.equal(fullExplain.recalled[0].lexicalAnchor, true, 'explain 应标记 lexicalAnchor=true');
		assert.equal(fullExplain.recalled[0].vecContrast, 1, 'explain 应暴露 vecContrast');
		assert.equal(fullExplain.recalled[1].id, bId);

		// 未全量入索引（A 尚未向量化）
		const pendingVec = {
			generationId: 1,
			ranks: new Map([[bId, 1]]),
			vectorizedIds: new Set([bId]),
			contrastWeight: 1
		};
		const pendingRes = recallSync({ db, clock, config: { topK: 5 }, characterId: c, ownerId: OWNER, query: q, vec: pendingVec });
		assert.equal(pendingRes[0].id, aId, '未全量入索引时新 RRF 同样把 A 排第一');
		console.log('✓ ② @OakcoderX 反例（全量/未全量入索引）：A 均排第 1，explain 字段完整');
	}

	// ── ③ 无数字/编号的强 BM25 领先（唯一专有词，得分比 >= 1.25）──
	{
		const c = 'case-dominant';
		const aId = put(c, '明天去青鸟书屋参加读书会');
		const bId = put(c, '上次参加线下读书会聊得很开心');
		const vec = {
			generationId: 1,
			ranks: new Map([[bId, 1], [aId, 40]]),
			vectorizedIds: new Set([aId, bId]),
			contrastWeight: 1
		};
		const res = recallSync({ db, clock, config: { topK: 5 }, characterId: c, ownerId: OWNER, query: '青鸟书屋 读书会', vec, explain: true });
		assert.equal(res.recalled[0].id, aId, '强 BM25 领先的唯一专有词命中应胜过语义近邻');
		assert.equal(res.recalled[0].lexicalAnchor, true);
		console.log('✓ ③ 无数字专有词强领先：A 仍排第 1');
	}

	// ── ④ 纯语义查询（BM25 零命中）：高低区分度向量均可召回第一 ──
	{
		const c = 'case-semantic';
		const sId = put(c, '周末去海边吹风散心非常放松');
		const oId = put(c, '办公室空调坏了一下午');
		for (const cw of [1, VEC_CONTRAST_FLOOR]) {
			const res = recallSync({
				db, clock, config: { topK: 5 }, characterId: c, ownerId: OWNER, query: '哪里适合缓解焦虑',
				vec: { generationId: 1, ranks: new Map([[sId, 1], [oId, 2]]), vectorizedIds: new Set([sId, oId]), contrastWeight: cw }
			});
			assert.equal(res[0].id, sId, `纯语义查询在 contrastWeight=${cw} 下仍应召回语义第一`);
		}
		console.log('✓ ④ 纯语义查询：高低区分度下向量候选仍排第 1');
	}

	// ── ⑤ 低对比度向量不能翻转相邻 BM25 排名（高对比度会翻转）──
	{
		const c = 'case-contrast-pure';
		const aPlain = put(c, '苹果 苹果 苹果 香蕉 柠檬 芒果');
		const bPlain = put(c, '苹果 苹果 香蕉 柠檬 芒果 樱桃');
		const q = '苹果 香蕉 柠檬 芒果';
		const resLo = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: OWNER, query: q,
			vec: { generationId: 1, ranks: new Map([[bPlain, 1], [aPlain, 5]]), vectorizedIds: new Set([aPlain, bPlain]), contrastWeight: VEC_CONTRAST_FLOOR },
			explain: true
		});
		const resHi = recallSync({
			db, clock, config: { topK: 5 }, characterId: c, ownerId: OWNER, query: q,
			vec: { generationId: 1, ranks: new Map([[bPlain, 1], [aPlain, 5]]), vectorizedIds: new Set([aPlain, bPlain]), contrastWeight: 1 },
			explain: true
		});
		assert.equal(resLo.recalled[0].lexicalAnchor, false, '本用例不触发锚点保护，纯粹验证向量对比度降权');
		assert.equal(resLo.recalled[0].bm25Rank, 1);
		assert.equal(resLo.recalled[1].bm25Rank, 2);
		assert.equal(resHi.recalled[0].id, bPlain, '高对比度下 vec#1 可反超 BM25#1');
		assert.equal(resLo.recalled[0].id, aPlain, '低对比度下 vec#1 不能反超 BM25#1');
		assert.equal(resLo.recalled[0].vecContrast, VEC_CONTRAST_FLOOR);
		console.log('✓ ⑤ 低对比度向量降权：阻止噪声向量翻转 BM25 排名');
	}

	// ── ⑥ 合成 A/B 对照基准（bm25-only / legacy-rrf / weighted / new-rrf）──
	{
		const c = 'bench-ab';
		const exactCases = [
			{ code: 'TASK-101', date: '10月12日', trueText: '约定 TASK-101 在 10月12日 提交初稿', wrongText: '约定提交初稿的旧版草稿讨论', oldText: '约定 TASK-101 在 10月01日 取消', q: 'TASK-101 10月12日 提交' },
			{ code: 'ORDER-889', date: '11月03日', trueText: '订单 ORDER-889 于 11月03日 签收完成', wrongText: '订单签收与物流跟进通用说明', oldText: '订单 ORDER-889 原定 10月28日 派送', q: 'ORDER-889 11月03日 签收' },
			{ code: 'MEET-404', date: '12月05日', trueText: '会议 MEET-404 改在 12月05日 三楼举行', wrongText: '会议三楼场地预约常规流程', oldText: '会议 MEET-404 定在 12月01日 二楼', q: 'MEET-404 12月05日 三楼' },
			{ code: 'BUG-7721', date: '2026-12-18', trueText: '缺陷 BUG-7721 已于 2026-12-18 合并主干', wrongText: '缺陷合并主干与发版核对清单', oldText: '缺陷 BUG-7721 于 2026-12-10 复现', q: 'BUG-7721 2026-12-18 合并' }
		];
		const semCases = [
			{ trueText: '他养了一只叫汤圆的银渐层猫咪', wrongText: '今天晚餐吃了黑椒牛柳意面', q: '家里宠物是什么品种' },
			{ trueText: '最近在练晨跑准备参加十公里比赛', wrongText: '下午整理了桌面文件归档', q: '最近有什么运动健身计划' },
			{ trueText: '他对芒果严重过敏不能碰甜品', wrongText: '周末打算去看新上映的电影', q: '有哪些饮食忌口需要注意' }
		];
		const exactItems = exactCases.map((tc) => ({
			...tc,
			trueId: put(c, tc.trueText),
			wrongId: put(c, tc.wrongText),
			oldId: put(c, tc.oldText, { status: 'outdated', validTo: NOW - 500 })
		}));
		const semItems = semCases.map((tc) => ({
			...tc,
			trueId: put(c, tc.trueText),
			wrongId: put(c, tc.wrongText)
		}));
		const noiseIds = [];
		for (let i = 0; i < 40; i++) noiseIds.push(put(c, `日常闲聊记录第${i}条与任务无关`));

		const allVecIds = new Set([...exactItems.flatMap((x) => [x.trueId, x.wrongId]), ...semItems.flatMap((x) => [x.trueId, x.wrongId]), ...noiseIds]);
		const allOldIds = new Set(exactItems.map((x) => x.oldId));

		const modes = ['bm25-only', 'legacy-rrf', 'weighted', 'new-rrf'];
		const summary = [];
		for (const indexed of [true, false]) {
			for (const mode of modes) {
				let exactTop1 = 0, exactTop5 = 0, semTop1 = 0, semTop5 = 0, oldHits = 0;
				const lat = [];
				for (const tc of exactItems) {
					const ranks = new Map([[tc.wrongId, 1], ...(indexed ? [[tc.trueId, 50]] : [])]);
					const vectorizedIds = indexed ? allVecIds : new Set([...allVecIds].filter((id) => id !== tc.trueId));
					const vec = mode === 'bm25-only' ? null : { generationId: 1, ranks, vectorizedIds, contrastWeight: 1 };
					const t0 = performance.now();
					let ids;
					if (mode === 'legacy-rrf') {
						const exp = recallSync({ db, clock, config: { topK: 50, fusionMethod: 'rrf' }, characterId: c, ownerId: OWNER, query: tc.q, vec, explain: true });
						const all = [...exp.recalled, ...exp.others].map((x) => ({
							id: x.id,
							s: legacyRrfScore({ br: x.bm25Rank ?? undefined, vr: x.vecRank ?? undefined, vecActive: true, vectorized: vectorizedIds.has(x.id) })
						})).sort((a, b) => b.s - a.s);
						ids = all.slice(0, 5).map((x) => x.id);
					} else {
						const fm = mode === 'weighted' ? 'weighted' : 'rrf';
						ids = recallSync({ db, clock, config: { topK: 5, fusionMethod: fm }, characterId: c, ownerId: OWNER, query: tc.q, vec }).map((r) => r.id);
					}
					lat.push(performance.now() - t0);
					if (ids[0] === tc.trueId) exactTop1++;
					if (ids.includes(tc.trueId)) exactTop5++;
					if (ids.some((id) => allOldIds.has(id))) oldHits++;
				}
				for (const tc of semItems) {
					const ranks = new Map([[tc.trueId, 1], [tc.wrongId, 2]]);
					const vec = mode === 'bm25-only' ? null : { generationId: 1, ranks, vectorizedIds: allVecIds, contrastWeight: 1 };
					const t0 = performance.now();
					let ids;
					if (mode === 'legacy-rrf') {
						const exp = recallSync({ db, clock, config: { topK: 50, fusionMethod: 'rrf' }, characterId: c, ownerId: OWNER, query: tc.q, vec, explain: true });
						const all = [...exp.recalled, ...exp.others].map((x) => ({
							id: x.id,
							s: legacyRrfScore({ br: x.bm25Rank ?? undefined, vr: x.vecRank ?? undefined, vecActive: true, vectorized: allVecIds.has(x.id) })
						})).sort((a, b) => b.s - a.s);
						ids = all.slice(0, 5).map((x) => x.id);
					} else {
						const fm = mode === 'weighted' ? 'weighted' : 'rrf';
						ids = recallSync({ db, clock, config: { topK: 5, fusionMethod: fm }, characterId: c, ownerId: OWNER, query: tc.q, vec }).map((r) => r.id);
					}
					lat.push(performance.now() - t0);
					if (ids[0] === tc.trueId) semTop1++;
					if (ids.includes(tc.trueId)) semTop5++;
				}
				lat.sort((a, b) => a - b);
				const medianMs = Number(lat[Math.floor(lat.length / 2)].toFixed(2));
				summary.push({
					indexed: indexed ? 'full' : 'pending',
					mode,
					exactTop1: `${exactTop1}/${exactItems.length}`,
					exactTop5: `${exactTop5}/${exactItems.length}`,
					semTop1: `${semTop1}/${semItems.length}`,
					semTop5: `${semTop5}/${semItems.length}`,
					oldMisrecall: `${oldHits}/${exactItems.length}`,
					medianMs
				});
				assert.equal(oldHits, 0, `${mode} (${indexed ? 'full' : 'pending'}) 已失效旧约定不得误召回`);
				if (mode === 'new-rrf') {
					assert.equal(exactTop1, exactItems.length, `new-rrf (${indexed ? 'full' : 'pending'}) 精确题 top1 必须全中`);
					assert.equal(semTop1, semItems.length, `new-rrf (${indexed ? 'full' : 'pending'}) 语义题 top1 必须全中`);
				}
			}
		}
		console.log('AB_SUMMARY=' + JSON.stringify(summary));
		console.log('✓ ⑥ 合成 A/B 基准完成，已失效旧约定零误召回，new-rrf 精确与语义题 top1 全中');
	}
} finally {
	db.close();
}

console.log('retrieval-lexical-anchor-486 ok');
