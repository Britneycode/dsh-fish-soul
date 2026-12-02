// 「改动 ⇒ 套件」映射器（test/affected-suites.mjs）的测试。
//
// 为什么必须有（2026-12-02）：这个映射器决定「Agent 跑哪几个套件」，它出错的两种方式代价完全不同：
//   · 多跑 ⇒ 只是慢（可接受）；
//   · **漏跑 ⇒ 假绿**（本次要根治的病）。
// 所以下面每一条「必须选中」的用例都对着一个真实失败模式；最后两组钉住「算不出来就退回全量」。
import assert from 'node:assert/strict';
import { suitesForChanges } from './affected-suites.mjs';

// 假的测试源码表：模拟真实仓库里「测试怎么引用被测模块」
const FILES = {
	'test/bili-playback.mjs': "import { BiliPlayback } from '../lib/bili-playback.js';",
	'test/smoke.mjs': "import { Gateway } from '../lib/gateway.js';",
	'test/gateway-media-wire.mjs': "// 打 lib/gateway-media.js 的接线\nconst m = 0;",
	'test/voice-mention-guard.mjs': "import { normalizeVoiceParagraphs } from '../lib/behavior.js';",
	'test/douyin-route.mjs': "import { routeOf } from '../lib/douyin-adapter.js';",
	'test/unrelated.mjs': "// 什么都没 import"
};
const SUITES = Object.keys(FILES);
const read = (f) => {
	if (!(f in FILES)) throw new Error(`测试里没准备 ${f}`);
	return FILES[f];
};

// ① 改 lib 模块 ⇒ 只选引用它的套件（这是「快」的本体）
{
	const r = suitesForChanges(['lib/bili-playback.js'], { suites: SUITES, read });
	assert.equal(r.full, false, '①能映射就不该退回全量');
	assert.deepEqual(r.suites, ['test/bili-playback.mjs'], `①应只选中它，实际 ${JSON.stringify(r.suites)}`);
	console.log('✓ ① 改 lib/bili-playback.js → 只跑 bili-playback');
}

// ② 一个模块被多个套件引用 ⇒ 全都要选中（漏一个就是假绿）
{
	const r = suitesForChanges(['lib/gateway-media.js'], { suites: SUITES, read });
	assert.deepEqual(r.suites, ['test/gateway-media-wire.mjs'], '②注释里提到也要算（本项目的接线测试常这么写）');
	const r2 = suitesForChanges(['lib/gateway.js'], { suites: SUITES, read });
	assert.ok(r2.suites.includes('test/smoke.mjs'), '②smoke 引用 gateway，必须选中');
	console.log('✓ ② 注释引用也算；多引用全部选中');
}

// ③ 改测试文件本身 ⇒ 直接跑它
{
	const r = suitesForChanges(['test/voice-mention-guard.mjs'], { suites: SUITES, read });
	assert.deepEqual(r.suites, ['test/voice-mention-guard.mjs'], '③改套件就只跑套件');
	console.log('✓ ③ 改 test/x.mjs → 只跑 x');
}

// ④ 多个文件一起改 ⇒ 并集去重
{
	const r = suitesForChanges(['lib/bili-playback.js', 'lib/behavior.js', 'test/smoke.mjs'], { suites: SUITES, read });
	assert.deepEqual(
		r.suites,
		['test/bili-playback.mjs', 'test/smoke.mjs', 'test/voice-mention-guard.mjs'],
		`④并集且按名字排序，实际 ${JSON.stringify(r.suites)}`
	);
	console.log('✓ ④ 多文件改动取并集');
}

// ⑤ 必须退回全量的三种情形（漏了就是「静默跑 0 个」的假绿）
{
	const cases = [
		['package.json', '配置改动可能影响所有套件的运行条件'],
		['README.md', '文档改动'],
		['.github/workflows/test.yml', 'CI 配置'],
		['lib/没人引用的新模块.js', '新模块还没被任何套件引用']
	];
	for (const [file, why] of cases) {
		const r = suitesForChanges([file], { suites: SUITES, read });
		assert.equal(r.full, true, `⑤ ${file}（${why}）必须退回全量`);
		assert.deepEqual(r.suites, [], `⑤退回全量时 suites 为空，由调用方决定跑全部`);
		assert.ok(r.reason.length > 0, '⑤必须说明为什么退回全量');
	}
	console.log(`✓ ⑤ ${cases.length} 种「算不出来」全部退回全量，且原因非空`);
}

// ⑥ 空改动 / 非法输入：不崩，且明说
{
	const r = suitesForChanges([], { suites: SUITES, read });
	assert.equal(r.full, true, '⑥空改动退回全量（由调用方决定，不静默跑 0 个）');
	assert.equal(r.reason, '没有改动文件');
	assert.equal(suitesForChanges(null, { suites: SUITES, read }).full, true, '⑥null 不崩');
	console.log('✓ ⑥ 空输入不崩且退回全量');
}

// ⑦ 反斜杠路径（Windows）要能认
{
	const r = suitesForChanges(['lib\\bili-playback.js'], { suites: SUITES, read });
	assert.equal(r.full, false, '⑦Windows 反斜杠路径要能映射');
	assert.deepEqual(r.suites, ['test/bili-playback.mjs'], '⑦映射结果与正斜杠一致');
	console.log('✓ ⑦ Windows 反斜杠路径可识别');
}

console.log('\naffected-suites ok');