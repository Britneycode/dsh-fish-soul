// 提交作者检查器（test/check-commit-author.mjs）的测试。
//
// 为什么必须有（2026-12-02）：这个检查判的是**纯函数 rejectReason**，
// 而纯函数测试最容易假绿 —— 如果测试只断言「占位被拒」，把实现改成「一律拒绝」
// 也能全绿，但会把所有真实协作者挡在门外。所以下面两组必须成对：
//   ① 历史真事（t@t / 1 字符本地部分 / 占位域名）必须拒；
//   ② 真实协作者（多个人名 + 正常邮箱）必须放行。
// 只写 ① 等于没测。
import assert from 'node:assert/strict';
import { parseAuthors, parseCommitIdentities, rejectReason } from './check-commit-author.mjs';

// ① 日志解析：git 的 %x09 是制表符，作者名里可能有空格
{
	const log = [
		'abc1234567890\tqinqiu\tme@example.org',
		'def4567890123\tSome Name\tother@qq.com',
		'',
		'bad-line-without-tabs'
	].join('\n');
	const got = parseAuthors(log);
	// 无 tab 的残行解析不出「sha/作者/邮箱」三段 ⇒ 跳过（不崩、不当成一条）。
	// 改前期望 3（含那条残行），改后是 2 —— 语义更严但不会误判，故同步断言。
	assert.equal(got.length, 2, `①空行跳过、残行跳过（解析不出三段），实际 ${got.length} 条`);
	assert.deepEqual(got[0], { sha: 'abc1234', author: 'qinqiu', email: 'me@example.org' }, '①短 sha 取 7 位');
	assert.equal(got[1].author, 'Some Name', '①作者名里的空格要保留');
	assert.deepEqual(parseAuthors(''), [], '①空输入给空数组，不抛');
	// 作者名里含制表符（`git commit --author="A\tB <x@y.z>"` 是用户可控的）时，
	// 三段解构会把邮箱切成垃圾 ⇒ 误红。必须「首段 sha、末段 email、中间拼回作者」。
	const withTab = parseAuthors('abc1234\tWei\tird Name\t<real@e.com>')[0];
	assert.equal(withTab.email, '<real@e.com>', '①作者名含 tab 时邮箱不能被切坏');
	assert.equal(rejectReason(withTab), '', '①含 tab 的真实作者不能被误红');
	console.log('✓ ① parseAuthors：跳空行、留空格、短 sha 7 位、tab 不切坏邮箱');
}

// ② 必须拒的：历史上真实造成问题的形状
{
	const bad = [
		{ author: 't', email: 't@t', why: '域名不带点 —— 历史 11 笔就是这个' },
		{ author: 'Alma', email: 'alma@local', why: 'local 不是真实域名 —— 历史 4 笔' },
		{ author: 'x', email: 'x@localhost', why: 'localhost' },
		{ author: 'x', email: 'x@example.com', why: 'example.com' },
		{ author: 'x', email: 'x@test', why: 'test 无点' },
		{ author: 'x', email: 'x@foo.invalid', why: '.invalid 保留后缀' },
		{ author: 'qinqiu', email: '', why: '空邮箱 = git config 没配' },
		{ author: '', email: 'ok@qq.com', why: '空作者名' },
		{ author: 'x', email: 'no-at-sign', why: '没有 @' }
	];
	for (const c of bad) {
		assert.notEqual(rejectReason(c), '', `②应拒绝（${c.why}）：${c.author} <${c.email}>`);
	}
	console.log(`✓ ② 占位形状全部拒（${bad.length} 种）`);
}

// ③ 必须放行的：仓库真实出现过的协作者形状
//    这一条是防「实现退化成一律拒绝」的唯一保障。
{
	const ok = [
		{ author: 'qinqiu', email: 'someone@qq.com' },
		{ author: 'Britneycode', email: 'someone@gmail.com' },
		{ author: 'wawa784512', email: 'w@163.com' },
		{ author: 'little-code-sauce', email: 'dev@outlook.com' },
		{ author: 'Alma', email: 'alma@home.lan' }
	];
	for (const c of ok) {
		assert.equal(rejectReason(c), '', `③不该拒绝真实协作者：${c.author} <${c.email}>`);
	}
	console.log(`✓ ③ 真实协作者形状全部放行（${ok.length} 种）`);
}

// ④ 边界：缺字段 / 非对象不能崩（日志解析出空字段时会走到这里）
{
	assert.notEqual(rejectReason({}), '', '④空对象要拒，不能抛');
	assert.notEqual(rejectReason(null), '', '④null 要拒，不能抛');
	assert.notEqual(rejectReason(undefined), '', '④undefined 要拒，不能抛');
	console.log('✓ ④ 缺字段不崩');
}

// ⑤ parseCommitIdentities：解析 author + committer（\x1f 分隔，tab 不干扰）
{
	const log = [
		'abc1234567890\x1fWei\tird Name\x1freal@qq.com\x1fGitHub\x1fnoreply@github.com',
		'def4567890123\x1fBritneycode\x1freal@gmail.com\x1ft\x1ft@t',
		'ghi7890123456\x1fBritneycode\x1freal@gmail.com\x1fAlma\x1falma@local',
		'incomplete\x1fonly\x1fthree'
	].join('\n');
	const parsed = parseCommitIdentities(log);
	assert.equal(parsed.length, 3, '⑤ 跳过字段不足 5 段的残行');
	assert.deepEqual(
		parsed[0],
		{ sha: 'abc1234', author: 'Wei\tird Name', email: 'real@qq.com', committer: 'GitHub', committerEmail: 'noreply@github.com' },
		'⑤ author 含 tab 不干扰切分，短 sha 7 位'
	);
	assert.equal(rejectReason({ author: parsed[0].committer, email: parsed[0].committerEmail }), '', '⑤ GitHub Web Flow committer 放行');
	assert.notEqual(rejectReason({ author: parsed[1].committer, email: parsed[1].committerEmail }), '', '⑤ 占位 committer t@t 必须拒');
	assert.notEqual(rejectReason({ author: parsed[2].committer, email: parsed[2].committerEmail }), '', '⑤ 占位 committer alma@local 必须拒');
	console.log('✓ ⑤ parseCommitIdentities：放行 GitHub noreply@github.com，拒绝占位 committer');
}

console.log('\ncommit-author ok');