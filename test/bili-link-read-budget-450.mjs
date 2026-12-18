// #450：文字、抽帧和视觉读图串行时，给整段链接读取留够预算。
// 超时仍降级为空结果，不让读取失败打断正常聊天；这里不宣称中止后台读取。
import assert from 'node:assert/strict';

const { mediaMethods } = await import('../lib/gateway-media.js');

const ctx = Object.create(mediaMethods);
ctx.masterQq = () => '';
ctx.biliConfig = () => ({ enabled: true });
ctx.douyinConfig = () => ({ enabled: false });
ctx.douyinBrowser = null;

const items = [{ m: { text: 'https://www.bilibili.com/video/BV1xx411c7mD', links: [], chatType: 'group', userId: '10001' } }];

// 从真实入口验预算：超过旧 8 秒的文字 + 抽帧 + 读图仍能一起返回。
// 替换定时器只模拟时间，不真实等 9 秒；以真正到期的预算决定哪一侧胜出。
const timers = [];
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let fakeNow = 0;
let tid = 0;
globalThis.setTimeout = (fn, ms = 0, ...args) => {
	const t = { id: ++tid, at: fakeNow + Number(ms), fn, args, cleared: false, unref() {} };
	timers.push(t);
	return t;
};
globalThis.clearTimeout = (t) => { if (t) t.cleared = true; };
const later = async (ms, value) => {
	await new Promise((resolve) => realSetTimeout(() => {
		fakeNow += ms;
		for (const t of timers) {
			if (!t.cleared && t.at <= fakeNow) {
				t.cleared = true;
				t.fn(...t.args);
			}
		}
		resolve(value);
	}, 0));
	return value;
};
const expectTimer = async (p, ms) => {
	await new Promise((resolve) => realSetTimeout(resolve, 5));
	const timer = timers.find((t) => !t.cleared && t.at === fakeNow + ms);
	assert.ok(timer, `真实入口应设置 ${ms}ms 的降级预算，实际 ${JSON.stringify(timers.map((t) => t.at - fakeNow))}`);
	fakeNow += ms;
	timer.cleared = true;
	timer.fn();
	return await p;
};
try {
	ctx.browser = {
		describe: async () => {
			await later(5000);
			await later(4000);
			return ['【视频 BV1xx411c7mD】标题\n（画面：桌上有一本书）'];
		}
	};
	const notes = await ctx.videoNotes(items);
	assert.equal(notes.length, 1, '9 秒的串行文字和画面不该被旧 8 秒预算截掉');
	assert.match(notes[0], /标题/);
	assert.match(notes[0], /画面：桌上有一本书/);
	console.log('✓ 真实 videoNotes 入口：9 秒的文字与画面都保留');

	// 超过共同预算仍按原契约降级为空，不把 Promise rejection 传给聊天。
	timers.length = 0;
	ctx.browser = { describe: () => new Promise(() => {}) };
	const timedOut = ctx.videoNotes(items);
	assert.deepEqual(await expectTimer(timedOut, 30_000), [], '超时仍降级为空');
	console.log('✓ 30 秒共同预算到期：仍降级为空，不影响聊天');

	// 已拒绝的读取也不能把异常漏出去。
	timers.length = 0;
	ctx.browser = { describe: async () => { throw new Error('读图失败'); } };
	assert.deepEqual(await ctx.videoNotes(items), []);
	console.log('✓ 读取失败：保留原有空结果降级');
} finally {
	globalThis.setTimeout = realSetTimeout;
	globalThis.clearTimeout = realClearTimeout;
}
