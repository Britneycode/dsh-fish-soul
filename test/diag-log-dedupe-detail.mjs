/**
 * #347：同一个已知误报被 DiagLog 累加成「重复 24 次」。
 *
 * 「消息窗口无法完整对齐」是有意保留的误报（lib/channels/douyin.js 的判据注释），
 * 活跃会话每轮轮询都会命中一次。DiagLog 原来只按 key 去重并 `count += 1`，
 * 5 分钟窗口内反复刷新时间戳，面板就显示成「重复 N 次」——看着像真漏了 N 条。
 *
 * 修法：同 key 且同 detail 在窗口内只刷新时间戳，不累加 count；
 * 不同 detail（真的换了原因）仍然累加，不能一刀切。
 */
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('diag-log-dedupe-detail-');
const { openDatabase } = await import('../lib/db.js');
const { DiagLog, describeEntry } = await import('../lib/diag-log.js');

const db = openDatabase();
const ok = (n) => console.log('✓', n);

{
	// 5 分钟内同 key 同 detail 打 10 次 → 仍是一条、count 恒为 1、不显示「重复 N 次」
	let now = 1_000_000;
	const d = new DiagLog({ db, now: () => now });
	const key = 'douyin-inbox-gap:douyin:某个群';
	const detail = { channelId: 'douyin:某个群', reason: '消息窗口无法完整对齐' };
	for (let i = 0; i < 10; i++) {
		d.add(key, { ...detail }, 'warn');
		now += 30_000; // 轮询间隔约 30 秒，10 次共 4.5 分钟，仍在一个去重窗口内
	}
	const list = d.list();
	assert.equal(list.length, 1, '同一个误报 10 次仍只留一条');
	assert.equal(list[0].count, 1, '同 key 同 detail 不该累加 count');
	assert.doesNotMatch(describeEntry(list[0]), /重复\s*\d+\s*次/, '不该再拼出「重复 N 次」');
	ok('5 分钟内同 key 同 detail 打 10 次：count 仍为 1');
}

{
	// 不同 detail = 真的换了原因：仍要累加，解释不了的新情况不能被吞掉
	let now = 2_000_000;
	const d = new DiagLog({ db, now: () => now });
	const key = 'douyin-inbox-gap:douyin:某个群';
	d.add(key, { channelId: 'douyin:某个群', reason: '窗口对不齐' }, 'warn');
	now += 1000;
	d.add(key, { channelId: 'douyin:某个群', reason: '超过补收条数' }, 'warn');
	const list = d.list();
	assert.equal(list.length, 1, '同 key 不同 detail 仍合并成一条');
	assert.equal(list[0].count, 2, '不同 detail 要累加 count');
	assert.equal(list[0].detail.reason, '超过补收条数', 'detail 保留最新一次');
	assert.match(describeEntry(list[0]), /重复\s*2\s*次/);
	ok('同 key 不同 detail：仍然累加，不被一刀切');
}

{
	// 同 detail 但不同 key：本来就是两件事，各留一条
	let now = 3_000_000;
	const d = new DiagLog({ db, now: () => now });
	const detail = { reason: '窗口对不齐' };
	d.add('douyin-inbox-gap:douyin:群A', { ...detail }, 'warn');
	d.add('douyin-inbox-gap:douyin:群B', { ...detail }, 'warn');
	const list = d.list();
	assert.equal(list.length, 2, '不同 key 是不同会话，不能合并');
	ok('不同 key 同 detail：各留一条');
}

console.log('diag-log-dedupe-detail ok');