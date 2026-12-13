/**
 * 宿主 @deepseek-ai/schemastery 契约检查，防 z.record 等 Zod 幻觉方法与测试假桩污染。
 *
 * 为什么要有这个检查（v0.19.39 启动加载失败复盘）：
 *   宿主注入的 `z` 是 `@deepseek-ai/schemastery`，不是 Zod：
 *   - Schemastery 没有 `z.record(k, v)` / `z.enum(...)` / `z.literal(...)` / `.optional()`；
 *   - 字典必须用单参数 `z.dict(valueSchema)`；枚举用 `z.union([...z.const(...)])`；
 *   - `lib/config-platforms.js` 误写 `z.record(...)` 时，测试里被投毒的 `fakeZ` 补了 `record:`，
 *     导致全套测试全绿、装进真实宿主才在顶层 ESM 求值阶段直接抛 `TypeError` 无法加载。
 *
 * 判据（纯导出 + CLI 四步检查）：
 *   ① 严格桩自检：拒绝 `z.record` / `z.enum` / `.optional()` / 双参数 `z.dict(k, v)`；
 *   ② 全量运行 `fishSoulConfigSchema(createStrictSchemastery())` 并核对关键默认值；
 *   ③ 静态审计 `lib/config-schema.js` / `lib/config-platforms.js` 与 `test/*.mjs` 里的 `fakeZ`；
 *   ④ 若设置 `DSH_SCHEMASTERY_PATH` 或 `loadHostDeps()` 拿到真实宿主包，实跑并 round-trip。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 实测 @deepseek-ai/schemastery 暴露的顶层静态键（共 26 个）。 */
export const SCHEMASTERY_STATIC_METHODS = new Set([
	'ValidationError',
	'any',
	'array',
	'arrayBuffer',
	'bitset',
	'boolean',
	'const',
	'date',
	'dict',
	'extend',
	'from',
	'function',
	'intersect',
	'is',
	'lazy',
	'natural',
	'never',
	'number',
	'object',
	'percent',
	'regExp',
	'resolve',
	'string',
	'transform',
	'tuple',
	'union',
]);

/** 实测 @deepseek-ai/schemastery Schema 原型链方法（共 23 个）。 */
export const SCHEMASTERY_CHAIN_METHODS = new Set([
	'collapse',
	'comment',
	'default',
	'deprecated',
	'description',
	'disabled',
	'experimental',
	'extra',
	'hidden',
	'i18n',
	'link',
	'loose',
	'max',
	'min',
	'pattern',
	'push',
	'required',
	'role',
	'set',
	'simplify',
	'step',
	'toJSON',
	'toString',
]);

const ZOD_ONLY_KEYS = ['record', 'enum', 'literal', 'unknown', 'optional', 'nullable'];

function zodMismatchError(prop, isChain = false) {
	const target = isChain ? `.${String(prop)}()` : `z.${String(prop)}`;
	return new TypeError(
		`z 是宿主注入的 @deepseek-ai/schemastery，不是 Zod！Schemastery 没有 ${target}` +
		'（字典请用单参数 z.dict(valueSchema)，枚举请用 z.union([...z.const(...)])）。严禁修改测试 stub 补 Zod 方法。'
	);
}

function isPlainObject(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * 构造严格的 @deepseek-ai/schemastery Proxy 替身（保留 `__def` / `__shape` 供测试检查）。
 */
export function createStrictSchemastery() {
	const makeNode = (def, shape = null) => new Proxy({ __def: def, __shape: shape }, {
		get(target, prop, receiver) {
			if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);
			if (prop === 'then') return undefined;
			if (prop === '__def' || prop === '__shape') return target[prop];
			if (typeof prop !== 'string' || !SCHEMASTERY_CHAIN_METHODS.has(prop)) {
				throw zodMismatchError(prop, true);
			}
			if (prop === 'default') return (value) => makeNode(value, target.__shape);
			if (prop === 'toString') return () => '[StrictSchemasteryNode]';
			if (prop === 'toJSON') return () => ({ __def: target.__def, __shape: target.__shape });
			return () => makeNode(target.__def, target.__shape);
		},
	});

	class StrictValidationError extends TypeError {}

	const staticImpl = {
		ValidationError: StrictValidationError,
		any: () => makeNode(null),
		array: () => makeNode([]),
		arrayBuffer: () => makeNode(null),
		bitset: () => makeNode(0),
		boolean: () => makeNode(false),
		const: (value) => makeNode(value),
		date: () => makeNode(null),
		dict(...args) {
			if (args.length !== 1 || args[0] == null) {
				throw new TypeError(
					`z 是宿主注入的 @deepseek-ai/schemastery，不是 Zod！z.dict(valueSchema) 只接受 1 个参数（当前收到 ${args.length} 个），` +
					'禁止写成 Zod 的双参数 z.dict(keySchema, valueSchema) 或 z.record(keySchema, valueSchema)。'
				);
			}
			return makeNode({});
		},
		extend: () => makeNode({}),
		from: () => makeNode(null),
		function: () => makeNode(null),
		intersect: () => makeNode(null),
		is: () => makeNode(null),
		lazy: () => makeNode(null),
		natural: () => makeNode(0),
		never: () => makeNode(null),
		number: () => makeNode(0),
		object(shape) {
			if (!isPlainObject(shape)) {
				throw new TypeError('Schemastery z.object(shape) 必须接收普通对象 shape。');
			}
			return makeNode({}, shape);
		},
		percent: () => makeNode(0),
		regExp: () => makeNode(null),
		resolve: () => makeNode(null),
		string: () => makeNode(''),
		transform: () => makeNode(null),
		tuple: () => makeNode([]),
		union: () => makeNode(null),
	};

	return new Proxy(staticImpl, {
		get(target, prop, receiver) {
			if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);
			if (prop === 'then') return undefined;
			if (typeof prop === 'string' && SCHEMASTERY_STATIC_METHODS.has(prop)) {
				return target[prop];
			}
			throw zodMismatchError(prop, false);
		},
	});
}

/** 剥除 JS 注释并保留换行数（不破坏字符串字面量里的 `//` / `/*`）。 */
function stripCommentsPreserveLines(src) {
	const text = String(src ?? '');
	let out = '';
	let quote = '';
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		const next = text[i + 1];
		if (quote) {
			out += ch;
			if (ch === '\\' && i + 1 < text.length) {
				out += next;
				i += 2;
				continue;
			}
			if (ch === quote) quote = '';
			i += 1;
			continue;
		}
		if (ch === '\'' || ch === '"' || ch === '`') {
			quote = ch;
			out += ch;
			i += 1;
			continue;
		}
		if (ch === '/' && next === '/') {
			while (i < text.length && text[i] !== '\n') i += 1;
			continue;
		}
		if (ch === '/' && next === '*') {
			i += 2;
			while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
				if (text[i] === '\n') out += '\n';
				i += 1;
			}
			if (i < text.length) i += 2;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}

/** 抽出 `fakeZ = { ... }` 块并扫描其中是否混入 Zod 专有键。 */
function findPoisonedFakeZ(src, rel) {
	const violations = [];
	const badKeyRe = new RegExp(`(?:^|[{,\\s])['"]?(${ZOD_ONLY_KEYS.join('|')})['"]?\\s*(?::|\\()`, 'g');
	const objStartRe = /\bfakeZ\s*=\s*\{/g;
	let match;
	while ((match = objStartRe.exec(src)) !== null) {
		let i = match.index + match[0].length - 1;
		let depth = 0;
		let quote = '';
		let lineNo = src.slice(0, match.index).split('\n').length;
		let depth1Text = '';
		const startLine = lineNo;
		for (; i < src.length; i += 1) {
			const ch = src[i];
			if (ch === '\n') lineNo += 1;
			if (quote) {
				if (depth === 1) depth1Text += ch;
				if (ch === '\\' && i + 1 < src.length) {
					if (depth === 1) depth1Text += src[i + 1];
					i += 1;
					continue;
				}
				if (ch === quote) quote = '';
				continue;
			}
			if (ch === '\'' || ch === '"' || ch === '`') {
				quote = ch;
				if (depth === 1) depth1Text += ch;
				continue;
			}
			if (ch === '{') {
				depth += 1;
				if (depth === 1) depth1Text += ch;
				continue;
			}
			if (ch === '}') {
				if (depth === 1) depth1Text += ch;
				depth -= 1;
				if (depth === 0) break;
				continue;
			}
			if (depth === 1) depth1Text += ch;
		}
		badKeyRe.lastIndex = 0;
		let bad;
		while ((bad = badKeyRe.exec(depth1Text)) !== null) {
			const offsetLines = depth1Text.slice(0, bad.index).split('\n').length - 1;
			violations.push(`${rel}:${startLine + offsetLines}: fakeZ 禁止包含 Zod 专有键 \`${bad[1]}:\`（严禁给测试桩补 Zod 方法）`);
		}
	}

	const assignRe = new RegExp(`\\bfakeZ\\s*(?:\\.\\s*(${ZOD_ONLY_KEYS.join('|')})|\\[\\s*['"](${ZOD_ONLY_KEYS.join('|')})['"]\\s*\\])\\s*=`, 'g');
	while ((match = assignRe.exec(src)) !== null) {
		const key = match[1] ?? match[2];
		const lineNo = src.slice(0, match.index).split('\n').length;
		violations.push(`${rel}:${lineNo}: fakeZ 禁止挂载 Zod 专有键 \`${key}\`（严禁给测试桩补 Zod 方法）`);
	}
	return violations;
}

/**
 * 静态审计 schema 源码与测试假桩（纯函数，不 assert、不退出）。
 * @param {string} root 仓库根目录
 * @returns {{ inspectedSchemas: number, inspectedTests: number, violations: string[] }}
 */
export function auditSchemasterySources(root) {
	const schemaFiles = ['lib/config-schema.js', 'lib/config-platforms.js'];
	const violations = [];

	for (const rel of schemaFiles) {
		const clean = stripCommentsPreserveLines(readFileSync(join(root, rel), 'utf8'));
		const lines = clean.split('\n');
		for (let i = 0; i < lines.length; i += 1) {
			for (const m of lines[i].matchAll(/\bz\.([A-Za-z0-9_]+)/g)) {
				const method = m[1];
				if (!SCHEMASTERY_STATIC_METHODS.has(method)) {
					violations.push(`${rel}:${i + 1}: 使用了非 @deepseek-ai/schemastery 方法 z.${method}（请改用宿主支持的 schemastery API）`);
				}
			}
		}
	}

	const testFiles = readdirSync(join(root, 'test'))
		.filter((f) => f.endsWith('.mjs') && f !== 'check-schemastery-contract.mjs')
		.sort();

	for (const file of testFiles) {
		const rel = `test/${file}`;
		const raw = readFileSync(join(root, rel), 'utf8');
		const clean = raw
			.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
			.replace(/^[ \t]*\/\/.*$/gm, '');
		violations.push(...findPoisonedFakeZ(clean, rel));
	}

	return {
		inspectedSchemas: schemaFiles.length,
		inspectedTests: testFiles.length,
		violations,
	};
}

async function main() {
	// ① 自检：严格桩必须对 Zod 幻觉方法与双参数 z.dict 报错
	{
		const z = createStrictSchemastery();
		assert.throws(
			() => z.record(z.string(), z.string()),
			(err) => err instanceof TypeError && err.message.includes('不是 Zod') && err.message.includes('z.record'),
			'① 自检：z.record 必须抛 TypeError'
		);
		assert.throws(
			() => z.enum(['a']),
			(err) => err instanceof TypeError && err.message.includes('不是 Zod') && err.message.includes('z.enum'),
			'① 自检：z.enum 必须抛 TypeError'
		);
		assert.throws(
			() => z.string().optional(),
			(err) => err instanceof TypeError && err.message.includes('不是 Zod') && err.message.includes('optional'),
			'① 自检：z.string().optional() 必须抛 TypeError'
		);
		assert.throws(
			() => z.dict(z.string(), z.string()),
			(err) => err instanceof TypeError && err.message.includes('1 个参数'),
			'① 自检：双参数 z.dict(k, v) 必须抛 TypeError'
		);
		assert.throws(
			() => z.object(null),
			(err) => err instanceof TypeError,
			'① 自检：z.object(null) 必须抛 TypeError'
		);
		console.log('✓ ① 严格 Schemastery 桩自检通过（拦截 z.record / z.enum / .optional() / 双参数 z.dict）');
	}

	// ② 全量 schema 在严格桩下求值并校验关键默认值
	const { fishSoulConfigSchema } = await import('../lib/config-schema.js');
	{
		const schema = fishSoulConfigSchema(createStrictSchemastery());
		assert.deepEqual(
			schema.__shape.douyin.__shape.video.__shape.baseURLs.__def,
			{},
			'② douyin.video.baseURLs 默认值必须为 {}'
		);
		assert.equal(
			schema.__shape.qq.__shape.quoteReply.__def,
			false,
			'② qq.quoteReply 默认值必须为 false'
		);
		console.log('✓ ② 全量 fishSoulConfigSchema 在严格 Schemastery 桩下通过（baseURLs={}, quoteReply=false）');
	}

	// ③ 静态源码审计
	{
		const root = join(import.meta.dirname, '..');
		const audit = auditSchemasterySources(root);
		assert.ok(audit.inspectedSchemas === 2 && audit.inspectedTests > 0, '③ 静态审计必须扫到 schema 与测试文件');
		assert.deepEqual(
			audit.violations,
			[],
			`③ Schemastery 源码静态审计未通过：\n  ${audit.violations.join('\n  ')}`
		);
		console.log(`✓ ③ 静态源码审计通过（${audit.inspectedSchemas} 个 schema 文件 + ${audit.inspectedTests} 个测试文件，0 处违规）`);
	}

	// ④ 机会性真实宿主 Schemastery 实跑（设置 DSH_SCHEMASTERY_PATH 或本机宿主树存在时运行；否则显式跳过）
	{
		const envPath = String(process.env.DSH_SCHEMASTERY_PATH ?? '').trim();
		let realZ = null;
		let sourceDesc = '';
		let hostEvidence = [];
		if (envPath) {
			assert.ok(existsSync(envPath), `④ DSH_SCHEMASTERY_PATH 指向的文件不存在：${envPath}`);
			const mod = await import(pathToFileURL(envPath).href);
			realZ = mod?.default ?? mod;
			sourceDesc = `DSH_SCHEMASTERY_PATH=${envPath}`;
		} else {
			const { loadHostDeps, hostTreeEvidence } = await import('../lib/hostdeps.mjs');
			const deps = await loadHostDeps();
			if (deps?.z) {
				realZ = deps.z;
				sourceDesc = 'loadHostDeps()';
			} else {
				// 宿主可能在 resources/app.asar 里（普通 Node 的 import 读不了 asar）——
				// 把「跳过」的原因与出路说清楚，不能让缺宿主看起来像通过。
				hostEvidence = hostTreeEvidence();
			}
		}

		if (realZ) {
			const realSchema = fishSoulConfigSchema(realZ);
			const emptyParsed = realSchema({});
			assert.deepEqual(emptyParsed.douyin.video.baseURLs, {}, '④ 真实宿主解析 {} 后 baseURLs 必须为 {}');
			assert.equal(emptyParsed.qq.quoteReply, false, '④ 真实宿主解析 {} 后 qq.quoteReply 必须为 false');
			assert.equal(emptyParsed.tools.desktopAsMaster, true, '④ 真实宿主解析 {} 后 tools.desktopAsMaster 必须为 true');
			assert.deepEqual(emptyParsed.llmBudget, { dailyCalls: 0, dailyTokens: 0 }, '④ 真实宿主解析 {} 后 llmBudget 必须为默认零值');

			const sample = { douyin: { video: { baseURLs: { volc: 'https://a.example', openmotion: '' } } } };
			const roundTrip = realSchema(sample);
			assert.deepEqual(
				roundTrip.douyin.video.baseURLs,
				{ volc: 'https://a.example', openmotion: '' },
				'④ 真实宿主解析 baseURLs 后必须完整 round-trip'
			);
			assert.equal(roundTrip.qq.quoteReply, false, '④ round-trip 需保留其余字段默认值');
			console.log(`✓ ④ 真实宿主 @deepseek-ai/schemastery 实跑通过（${sourceDesc}）`);
		} else if (hostEvidence.length) {
			console.log('⚠️ ④ 未检测到可用的宿主 @deepseek-ai/schemastery，已跳过第 ④ 步真实宿主实跑（跳过 ≠ 通过）');
			console.log(`   宿主位置：${hostEvidence[0]}`);
			console.log('   宿主依赖在 app.asar 内，请设置 DSH_SCHEMASTERY_PATH=/path/to/schemastery/lib/index.mjs 后重跑');
		} else {
			console.log('⚠️ ④ 未检测到宿主包，已跳过第 ④ 步真实宿主实跑（跳过 ≠ 通过；steps 1-3 硬闸门已全部通过）');
		}
	}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	await main();
}
