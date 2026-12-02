// `--changed` 的 porcelain 解析测试：`parsePorcelainPaths` 的四种真实坑。
//
// 为什么必须有（2026-12-02 独立审查逐个实跑指出）：原来用 `l.slice(3).trim()` 一刀切，
// 在这四种情形下都会出错，其中两种是**假阴性**（漏掉真改动）——`--changed` 最不该犯的错。
//
// ⚠️ 这里打的是 test/parallel.mjs 真正 import 的**同一个函数**，不是复制版。
import assert from 'node:assert/strict';
import { parsePorcelainPaths } from './affected-suites.mjs';

// ① 普通修改 / 新增 / 删除：状态 2 字符 + 1 空格 = slice(3) 恰好对
{
	assert.deepEqual(
		parsePorcelainPaths([' M lib/a.js', 'A  lib/b.js', ' D lib/c.js'].join('\n')),
		['lib/a.js', 'lib/b.js', 'lib/c.js'],
		'①三种普通状态都要正确取到路径'
	);
	console.log('✓ ① 三种普通状态');
}

// ② 重命名：箭头两侧都要（旧名被删、新名要跑），不能把整条箭头串当路径
{
	const got = parsePorcelainPaths('RM lib/old-a.js -> lib/new-a.js');
	assert.ok(got.includes('lib/old-a.js'), '②旧路径要收');
	assert.ok(got.includes('lib/new-a.js'), '②新路径要收');
	assert.ok(!got.some((p) => p.includes('->')), '②不能把整条箭头串当路径');
	console.log('✓ ② 重命名拆成两边');
}

// ③ 路径含空格：git 会加引号，不去掉的话 `startsWith('lib/')` 为 false ⇒ 被判成不可映射 ⇒ 假的全量
{
	const got = parsePorcelainPaths(' M "lib/has space.js"');
	assert.deepEqual(got, ['lib/has space.js'], '③要去掉 git 加的引号');
	assert.ok(got[0].startsWith('lib/'), '③去引号后必须能匹配前缀');
	console.log('✓ ③ 含空格路径去引号');
}

// ④ 未跟踪目录：-uall 下展开成文件；展开后的文件必须保留（否则被静默丢弃）
{
	const got = parsePorcelainPaths('?? lib/new-module/\n?? lib/new-module/helper.js');
	assert.ok(got.includes('lib/new-module/helper.js'), '④展开后的文件必须保留');
	console.log('✓ ④ 未跟踪目录（-uall 展开）');
}

// ⑤ 空输入 / 纯空白不崩
{
	assert.deepEqual(parsePorcelainPaths(''), [], '⑤空输入给空数组');
	assert.deepEqual(parsePorcelainPaths('\n\n  \n'), [], '⑤纯空白不崩');
	assert.deepEqual(parsePorcelainPaths(null), [], '⑤null 不崩');
	console.log('✓ ⑤ 空输入不崩');
}

console.log('\naffected-suites-clean ok');