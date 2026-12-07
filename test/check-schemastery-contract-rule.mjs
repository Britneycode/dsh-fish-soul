// Schemastery 契约检查器（test/check-schemastery-contract.mjs）的单元测试。
//
// 钉住四个导出契约：
//   ① SCHEMASTERY_STATIC_METHODS / SCHEMASTERY_CHAIN_METHODS 严格对齐宿主包 API，不含 Zod 幻觉方法；
//   ② createStrictSchemastery() 保留 __def/__shape、拦截 Zod 幻觉与双参数 z.dict / 非对象 z.object；
//   ③ auditSchemasterySources(root) 对真实「源码 z.record / 测试 fakeZ 投毒」必红，对注释与干净源码放行；
//   ④ scripts/pr-diff-hygiene.mjs 的叶子正则与 SCHEMASTERY_STATIC_METHODS 对齐（不漏 z.dict、不留 Zod 键）。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	SCHEMASTERY_STATIC_METHODS,
	SCHEMASTERY_CHAIN_METHODS,
	createStrictSchemastery,
	auditSchemasterySources,
} from './check-schemastery-contract.mjs';

const root = join(import.meta.dirname, '..');

// ① 静态 & 链式方法白名单不含 Zod 专有方法
{
	for (const m of ['dict', 'object', 'union', 'const', 'string', 'number', 'boolean', 'array', 'any']) {
		assert.ok(SCHEMASTERY_STATIC_METHODS.has(m), `① SCHEMASTERY_STATIC_METHODS 必须包含 ${m}`);
	}
	for (const bad of ['record', 'enum', 'literal', 'unknown', 'optional', 'nullable']) {
		assert.ok(!SCHEMASTERY_STATIC_METHODS.has(bad), `① SCHEMASTERY_STATIC_METHODS 不能包含 Zod 方法 ${bad}`);
	}
	for (const c of ['default', 'min', 'max', 'description', 'required']) {
		assert.ok(SCHEMASTERY_CHAIN_METHODS.has(c), `① SCHEMASTERY_CHAIN_METHODS 必须包含 ${c}`);
	}
	for (const bad of ['optional', 'nullable']) {
		assert.ok(!SCHEMASTERY_CHAIN_METHODS.has(bad), `① SCHEMASTERY_CHAIN_METHODS 不能包含 Zod 方法 ${bad}`);
	}
	console.log('✓ ① Schemastery 静态与链式方法集合对齐宿主 API');
}

// ② createStrictSchemastery() 严格校验与 __def/__shape 保留
{
	const z = createStrictSchemastery();
	const s = z.object({
		count: z.number().min(1).max(9).default(3).description('次数'),
		urls: z.dict(z.string()).default({}),
	}).default({});
	assert.deepEqual(s.__def, {});
	assert.equal(s.__shape.count.__def, 3);
	assert.deepEqual(s.__shape.urls.__def, {});

	assert.throws(() => z.record(z.string(), z.string()), TypeError);
	assert.throws(() => z.literal('a'), TypeError);
	assert.throws(() => z.unknown(), TypeError);
	assert.throws(() => z.string().nullable(), TypeError);
	assert.throws(() => z.dict(), TypeError);
	assert.throws(() => z.dict(z.string(), z.string()), TypeError);
	assert.throws(() => z.object(['not', 'plain']), TypeError);
	console.log('✓ ② createStrictSchemastery 保留默认值并拦截 Zod 幻觉与非法参数');
}

// ③ auditSchemasterySources() 负面与正面夹具（临时目录）
{
	const tmp = mkdtempSync(join(tmpdir(), 'dsh-schemastery-audit-'));
	try {
		mkdirSync(join(tmp, 'lib'), { recursive: true });
		mkdirSync(join(tmp, 'test'), { recursive: true });
		writeFileSync(
			join(tmp, 'lib', 'config-schema.js'),
			'// 注释里写 z.record 不能误报\nexport function s(z) { return z.object({ a: z.string().default("") }); }\n',
			'utf8'
		);
		writeFileSync(
			join(tmp, 'lib', 'config-platforms.js'),
			'export function p(z) { return z.object({ bad: z.record(z.string(), z.string()).default({}) }); }\n',
			'utf8'
		);
		const fakeVar = 'fake' + 'Z';
		writeFileSync(
			join(tmp, 'test', 'poison.mjs'),
			`const ${fakeVar} = { string: () => null, record: () => null };\n${fakeVar}.optional = () => null;\n`,
			'utf8'
		);

		const dirty = auditSchemasterySources(tmp);
		assert.equal(dirty.inspectedSchemas, 2);
		assert.equal(dirty.inspectedTests, 1);
		assert.ok(dirty.violations.some((v) => v.includes('config-platforms.js') && v.includes('z.record')), '③ 必须抓到 config-platforms.js 的 z.record');
		assert.ok(!dirty.violations.some((v) => v.includes('config-schema.js')), '③ 注释里的 z.record 不能误报');
		assert.ok(dirty.violations.some((v) => v.includes('poison.mjs') && v.includes('record')), '③ 必须抓到 fakeZ 对象里的 record:');
		assert.ok(dirty.violations.some((v) => v.includes('poison.mjs') && v.includes('optional')), '③ 必须抓到 fakeZ 挂载 optional');

		writeFileSync(
			join(tmp, 'lib', 'config-platforms.js'),
			'export function p(z) { return z.object({ ok: z.dict(z.string()).default({}) }); }\n',
			'utf8'
		);
		writeFileSync(join(tmp, 'test', 'poison.mjs'), '// clean\n', 'utf8');
		const clean = auditSchemasterySources(tmp);
		assert.deepEqual(clean.violations, [], '③ 修复后静态审计必须清零');
		console.log('✓ ③ auditSchemasterySources 负面检出与注释豁免均正常');
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

// ④ pr-diff-hygiene.mjs 叶子正则与 SCHEMASTERY_STATIC_METHODS 对齐
{
	const hygieneSrc = readFileSync(join(root, 'scripts', 'pr-diff-hygiene.mjs'), 'utf8');
	const m = hygieneSrc.match(/z\\\.\(([^)]+)\)/);
	assert.ok(m, '④ 应在 scripts/pr-diff-hygiene.mjs 里找到 z.(...) 叶子正则');
	const leafMethods = m[1].split('|').map((s) => s.trim()).filter(Boolean);
	assert.ok(leafMethods.includes('dict'), '④ pr-diff-hygiene 叶子正则必须包含 dict');
	for (const method of leafMethods) {
		assert.ok(SCHEMASTERY_STATIC_METHODS.has(method), `④ pr-diff-hygiene 叶子正则不得包含非 Schemastery 方法：${method}`);
	}
	console.log(`✓ ④ pr-diff-hygiene 叶子正则（${leafMethods.length} 项）全部属于 SCHEMASTERY_STATIC_METHODS`);
}

console.log('\ncheck-schemastery-contract-rule ok');
