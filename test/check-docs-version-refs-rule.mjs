// 文档版本引用检查器（test/check-docs-version-refs.mjs）的测试。
//
// 为什么必须有（2026-12-02）：这条闸门最容易的两个失效方向正好相反，必须都钉住：
//   ① 太松 —— 只判「行里有没有版本号」，会把 CHANGELOG / history 全打红（误报 100%）；
//   ② 太紧 —— 只判「第一处命中」，会漏掉同一行/同一文件后面的陈旧引用。
// 所以下面既有「必须报」也有「必须不报」的用例，只写一半等于没测。
import assert from 'node:assert/strict';
import { collectStaleRefs, findVersionRefs, IGNORE_MARK } from './check-docs-version-refs.mjs';

// ① 必须命中：指向「当前」的措辞
{
	const text = [
		'## 当前状态：v0.19.23 已发版（2026-12-02）',
		'| 代码 | `git tag` 回退，最近一个发版点 `v0.18.15`（npm 上也有的那个） |',
		'git tag --sort=-v:refname | head -3   # 回滚点，当前最新 v0.18.22（b1b4b40）',
		'当前版本 0.19.0'
	].join('\n');
	const got = findVersionRefs(text);
	assert.equal(got.length, 4, `①四行都该命中，实际 ${got.length}`);
	assert.deepEqual(got.map((g) => g.version), ['0.19.23', '0.18.15', '0.18.22', '0.19.0'], '①版本号按出现顺序取');
	assert.equal(got[1].line, 2, '①行号从 1 起');
	console.log('✓ ① 四种「指向当前」措辞全部命中');
}

// ② 必须不命中：历史叙述 / 普通版本号 / 带豁免标记
{
	const text = [
		'- v0.18.9：抖音内部模块化收官',
		'已在 DSH 0.2.1-rc.5 上验证',
		'`~/.dsh/fish-soul/bili-auth.json` 从 2026-10 就有',
		'| 版本 | 0.19.23 |',
		'最近一个发版点 v0.18.15（这条故意要固定历史）  <!-- version-refs:ignore -->',
		'',
		'   '
	].join('\n');
	const got = findVersionRefs(text);
	assert.deepEqual(got, [], `②这些都不该命中，实际命中了 ${JSON.stringify(got.map((g) => g.text.slice(0, 40)))}`);
	console.log('✓ ② 历史叙述 / 裸版本号 / 豁免标记都不命中');
}

// ③ 真实场景回放：用盘点时抓到的两个确实陈旧的例子
{
	const files = {
		'docs/risks.md': '| 代码 | `git tag` 回退，最近一个发版点 `v0.18.15`（npm 上也有的那个） |',
		'docs/runbook.md': 'git tag --sort=-v:refname | head -3   # 回滚点，当前最新 v0.18.22（b1b4b40）',
		'docs/handoff.md': '## 当前状态：v0.19.23 已发版（2026-12-02）',
		'CHANGELOG.md': '- v0.18.9：抖音内部模块化收官'
	};
	const stale = collectStaleRefs(files, '0.19.23');
	assert.equal(stale.length, 2, `③应该只报 2 处陈旧，实际 ${stale.length}：${stale.map((s) => s.file).join(', ')}`);
	assert.deepEqual(stale.map((s) => s.file).sort(), ['docs/risks.md', 'docs/runbook.md'], '③报的正是那两个真陈旧的文件');
	console.log('✓ ③ 真实陈旧例子被精确报出，handoff 与 CHANGELOG 不受影响');
}

// ④ 一致时零报告（这是「不误伤」的核心断言）
{
	const files = {
		'docs/handoff.md': '## 当前状态：v0.19.23 已发版',
		'docs/risks.md': '最近一个发版点 `v0.19.23`'
	};
	assert.deepEqual(collectStaleRefs(files, '0.19.23'), [], '④全部一致时必须零报告');
	console.log('✓ ④ 全部一致时零报告');
}

// ⑤ 空输入不崩
{
	assert.deepEqual(findVersionRefs(''), [], '⑤空串给空数组');
	assert.deepEqual(findVersionRefs(undefined), [], '⑤undefined 给空数组，不抛');
	assert.deepEqual(collectStaleRefs({}, '1.0.0'), [], '⑤空文件集合给空数组');
	console.log('✓ ⑤ 空输入不崩');
}

console.log(`\n（豁免标记 = ${IGNORE_MARK}）`);
console.log('\ndocs-version-refs ok');