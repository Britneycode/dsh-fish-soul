/**
 * 依赖方法契约闸 —— `this.<dep>?.<method>()` 里的方法不在真实依赖类上时，`?.` 会静默吞成 undefined。
 *
 * 为什么（docs/engineering-lessons.md:138-179，#219）：
 *   网关里写过 `this.bili?.recentKeywords?.()`，`bili` 实际是 **BiliChannel**（私信渠道），
 *   而 `recentKeywords` 在 **BiliBrowser** 上 ⇒ 生产里恒 undefined，功能整条不生效、零报错。
 *   测试塞了假对象 `{ recentKeywords: () => [...] }`，四组断言全绿，洞被盖住。
 *   只有 typecheck（只覆盖 4/129 文件）偶然抓到。
 *
 * 判据（保守，宁可不报）：
 *   · 只扫可选链调用：`this.F?.m(`、`this.F?.m?.(`、`this.F.m?.(`、`deps.F?.m(`；
 *     纯 `this.F.m(` 不扫 —— 方法不存在会当场 TypeError，不属于「静默吞掉」。
 *   · 只对 DEP_FIELDS 登记过的字段断言「方法存在于真实类」，不断言参数 / 返回。
 *   · 类的方法表 = prototype 链（含 Object.assign 混入的），不含实例字段函数 ——
 *     建闸时核对过这些类都用原型方法。
 *   · 未登记的字段（集合 / 函数 / 定时器 / 鸭子类型注入）一律跳过，不猜类型。
 *   · vendor/ 是第三方原样搬入，不扫；字符串 / 注释先抹掉再扫。
 *
 * 红线：新增「被当 dep 注入的核心服务」时，把字段名登记进 DEP_FIELDS；
 *   不想登记就说明它为什么不是类实例（放进 SKIP_FIELDS 或保持未登记）。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = join(import.meta.dirname, '..');

/**
 * 字段名 → 真实类（模块路径 + 导出名）。
 * 前提：同一个字段名在 lib/ 里只指一种类 —— 建闸时按实际构造点逐项核对过。
 */
const DEP_FIELDS = {
	bili: ['lib/channels/bilibili.js', 'BiliChannel'],
	browser: ['lib/browse.js', 'BiliBrowser'],
	douyin: ['lib/channels/douyin.js', 'DouyinChannel'],
	douyinBrowser: ['lib/douyin-browse.js', 'DouyinBrowser'],
	douyinAdapter: ['lib/douyin-adapter.js', 'DouyinAdapter'],
	douyinHost: ['lib/channels/douyin-host.js', 'DouyinHost'],
	voice: ['lib/voice.js', 'VoiceService'],
	stickers: ['lib/stickers.js', 'StickerBox'],
	slang: ['lib/slang.js', 'SlangLearner'],
	groupAdmin: ['lib/qq-group-admin.js', 'GroupAdmin'],
	diag: ['lib/diag-log.js', 'DiagLog'],
	outbox: ['lib/outbox.js', 'Outbox'],
	postJobs: ['lib/douyin-post-jobs.js', 'DouyinPostJobs'],
	worker: ['lib/retrieval.js', 'VectorWorker'],
	journal: ['lib/soul-memory.js', 'ChatJournal'],
	client: ['lib/channels/bilibili.js', 'BiliClient'],
	clock: ['lib/clock.js', 'VirtualClock'],
	host: ['lib/channels/douyin-host.js', 'DouyinHost'],
	http: ['lib/douyin-http.js', 'DouyinHttp'],
	cli: ['lib/douyin-cli.js', 'DouyinCli'],
	life: ['lib/life.js', 'LifeEngine'],
	inbox: ['lib/douyin-inbox.js', 'DouyinInbox'],
};

/**
 * 同名不同类的字段：只在匹配的文件里按指定类检查，其它文件跳过（不猜）。
 * channel：网关里是 SnowLumaChannel；DouyinAdapter 里的 channel 是 DouyinChannel
 *   （只作 `this.channel()` 函数调用，不进本闸），全局映射会张冠李戴。
 */
const SCOPED_FIELDS = {
	channel: { files: /^lib\/gateway(?:-[a-z]+)?\.js$/, module: 'lib/channels/snowluma.js', export: 'SnowLumaChannel' },
};

/**
 * 明确不检查的字段（不是项目里的服务实例）：
 *   集合：Map / Set；函数 / 鸭子类型：soul（对象字面量）、driver（可被 hook 替换）；
 *   定时器：Timeout，只调 .unref()；ctx：Cordis 上下文。
 * 列出来是为了让「跳过」可审计 —— 不是静默忽略。
 */
const SKIP_FIELDS = new Set([
	'_modelApplied', '_rewriteNudge',
	'turns', 'retryableTurns', 'pendingVoicePaths', 'steerWaiters',
	'recycleBreaker', 'recentSent', 'lastInbound', 'turnMood',
	'controller', 'running',
	'soul', 'driver', 'ctx',
	'timer', 'first', 'initial', 'retryTimer', 'requestTimer', 'friendTimer', 'reconnectTimer', 'kick', 'alarm', 'taskAlarm', '_graceTimer',
]);

/**
 * 可选链方法调用：`(this|deps).FIELD(?.|. )METHOD(?.|.)? (`。
 * 至少一个是 `?.` 才算；两个都不是（纯直接调用）不匹配。
 */
const CALL_RE = /\b(this|deps)\.([A-Za-z_$][\w$]*)(\?)?\.([A-Za-z_$][\w$]*)(\?)?\.?\s*\(/g;

/** 把字符串 / 模板 / 注释替换成等长空白，避免里面的调用参与判断。 */
function maskStringsAndComments(src) {
	let out = '';
	let i = 0;
	const n = src.length;
	while (i < n) {
		const ch = src[i];
		const next = src[i + 1];
		if (ch === '/' && next === '/') {
			let j = i;
			while (j < n && src[j] !== '\n') { out += ' '; j += 1; }
			i = j;
			continue;
		}
		if (ch === '/' && next === '*') {
			let j = i;
			while (j < n && !(src[j] === '*' && src[j + 1] === '/')) { out += ' '; j += 1; }
			out += '  ';
			i = Math.min(n, j + 2);
			continue;
		}
		if (ch === '"' || ch === "'" || ch === '`') {
			const quote = ch;
			out += quote;
			let j = i + 1;
			while (j < n) {
				if (src[j] === '\\') { out += '  '; j += 2; continue; }
				if (src[j] === quote) { out += quote; j += 1; break; }
				out += ' ';
				j += 1;
			}
			i = j;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}

/**
 * 找源码里的可选链依赖方法调用。
 * @param {string} src
 * @returns {Array<{ line: number, scope: string, field: string, method: string, snippet: string }>}
 */
export function findOptionalDepCalls(src) {
	const text = String(src ?? '');
	const masked = maskStringsAndComments(text);
	const lines = text.split('\n');
	const out = [];
	for (const m of masked.matchAll(CALL_RE)) {
		const [, scope, field, q1, method, q2] = m;
		if (!q1 && !q2) continue;
		const line = text.slice(0, m.index).split('\n').length;
		out.push({ line, scope, field, method, snippet: (lines[line - 1] ?? '').trim().slice(0, 120) });
	}
	return out;
}

/**
 * 字段在本文件里该用哪套方法表：作用域字段看文件是否匹配，其余查全局表。
 * @returns {Set<string>|null} null = 这个字段在本文件不检查
 */
function methodsFor(field, rel, methodSets, scopedSets) {
	const scoped = scopedSets?.[field];
	if (scoped) return scoped.files.test(rel) ? scoped.methods : null;
	return methodSets[field] ?? null;
}

/**
 * @param {object} args
 * @param {string} args.rel
 * @param {string} args.src
 * @param {Record<string, Set<string>>} args.methodSets
 * @param {Record<string, { files: RegExp, methods: Set<string> }>} [args.scopedSets]
 * @returns {{ violations: any[], checked: any[], skipped: any[], unmapped: any[] }}
 */
export function checkDepCalls({ rel, src, methodSets, scopedSets }) {
	const violations = [];
	const checked = [];
	const skipped = [];
	const unmapped = [];
	for (const call of findOptionalDepCalls(src)) {
		const methods = methodsFor(call.field, rel, methodSets, scopedSets);
		if (!methods) {
			if (SCOPED_FIELDS[call.field] || SKIP_FIELDS.has(call.field)) skipped.push({ file: rel, ...call });
			else unmapped.push({ file: rel, ...call });
			continue;
		}
		if (methods.has(call.method)) checked.push({ file: rel, ...call });
		else violations.push({ file: rel, ...call });
	}
	return { violations, checked, skipped, unmapped };
}

/** 类的方法表：沿 prototype 链收集，停在 Object.prototype；去掉 constructor。 */
function methodSetOf(klass) {
	const set = new Set();
	let proto = klass.prototype;
	while (proto && proto !== Object.prototype) {
		for (const name of Object.getOwnPropertyNames(proto)) set.add(name);
		proto = Object.getPrototypeOf(proto);
	}
	set.delete('constructor');
	return set;
}

async function loadMethodSets() {
	const modules = new Map();
	const load = async (mod, exportName) => {
		if (!modules.has(mod)) modules.set(mod, await import(pathToFileURL(join(ROOT, mod)).href));
		const klass = modules.get(mod)[exportName];
		assert.equal(typeof klass, 'function', `${mod} 没有导出类 ${exportName}（DEP_FIELDS 登记错了）`);
		return klass;
	};
	const sets = {};
	for (const [field, [mod, exportName]] of Object.entries(DEP_FIELDS)) {
		sets[field] = methodSetOf(await load(mod, exportName));
	}
	// 内置对象也走同一套：`this.db?.close()` 的 db 是 node:sqlite 的 DatabaseSync。
	sets.db = methodSetOf(DatabaseSync);
	const scopedSets = {};
	for (const [field, spec] of Object.entries(SCOPED_FIELDS)) {
		scopedSets[field] = { files: spec.files, methods: methodSetOf(await load(spec.module, spec.export)) };
	}
	return { sets, scopedSets };
}

/** 收集 lib 下的 .js（vendor 是第三方原样搬入的，不扫）。 */
function collect(root) {
	const out = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === 'vendor') continue;
				walk(full);
				continue;
			}
			if (entry.name.endsWith('.js')) out.push(relative(root, full).split('\\').join('/'));
		}
	};
	walk(join(root, 'lib'));
	return out;
}

/** 检查器自检：命中的必须是「方法缺失」这一种形状，不是 import / 语法 / 字符串噪声。 */
function selfCheck() {
	const methodSets = { bili: new Set(['status', 'restart']) };
	const scopedSets = { channel: { files: /^lib\/gateway(?:-[a-z]+)?\.js$/, methods: new Set(['getMessage']) } };
	const run = (src, rel = 'x.js') => checkDepCalls({ rel, src, methodSets, scopedSets });
	// #219 的三种写法都必须红
	assert.equal(run('this.bili?.recentKeywords?.();').violations.length, 1, 'this.bili?.m?.() 必须命中');
	assert.equal(run('this.bili?.recentKeywords();').violations.length, 1, 'this.bili?.m() 必须命中');
	assert.equal(run('this.bili.recentKeywords?.();').violations.length, 1, 'this.bili.m?.() 必须命中');
	assert.equal(run('deps.bili?.recentKeywords?.();').violations.length, 1, 'deps.bili?.m?.() 必须命中');
	// 方法存在 → 绿
	assert.equal(run('this.bili?.status();').violations.length, 0, '方法存在不能误报');
	assert.equal(run('this.bili?.restart?.();').violations.length, 0, '双可选链且方法存在不能误报');
	// 纯直接调用不扫（不存在会当场 TypeError）
	const direct = run('this.bili.recentKeywords();');
	assert.equal(direct.checked.length + direct.skipped.length + direct.violations.length + direct.unmapped.length, 0, '直接调用不在范围内');
	// 未登记 / 显式跳过 → 不误报，但要进入对应桶
	assert.equal(run('this.unknown?.nope();').violations.length, 0, '未登记字段不猜类型');
	assert.equal(run('this.unknown?.nope();').unmapped.length, 1, '未登记字段要能审计到');
	assert.equal(run('this.turns?.get(1);').skipped.length, 1, '集合字段进跳过桶');
	// 同名不同类：只在作用域文件里查
	assert.equal(run('this.channel?.getMessage();', 'lib/gateway.js').checked.length, 1, '作用域文件里要检查');
	assert.equal(run('this.channel?.getMessage();', 'lib/douyin-adapter.js').skipped.length, 1, '作用域外不猜、算跳过');
	// 字符串 / 注释不算代码
	assert.equal(findOptionalDepCalls('// this.bili?.recentKeywords?.()').length, 0, '行注释不算');
	assert.equal(findOptionalDepCalls('/* this.bili?.nope?.() */').length, 0, '块注释不算');
	assert.equal(findOptionalDepCalls('const s = "this.bili?.nope?.()";').length, 0, '字符串不算');
}

async function main() {
	selfCheck();
	const methodSets = await loadMethodSets();
	const { sets, scopedSets } = methodSets;
	const files = collect(ROOT).sort();
	const violations = [];
	const unmapped = [];
	const all = [];
	let checked = 0;
	for (const rel of files) {
		const result = checkDepCalls({ rel, src: readFileSync(join(ROOT, rel), 'utf8'), methodSets: sets, scopedSets });
		violations.push(...result.violations);
		unmapped.push(...result.unmapped);
		checked += result.checked.length;
		all.push({ rel, ...result });
	}
	if (process.argv.includes('--dump')) {
		for (const { rel, checked: ok, skipped, unmapped: unk } of all) {
			for (const c of ok) console.log(`CHECK   ${rel}:${c.line}  ${c.scope}.${c.field}?.${c.method}()`);
			for (const c of unk) console.log(`UNMAP   ${rel}:${c.line}  ${c.scope}.${c.field}?.${c.method}()`);
			for (const c of skipped) console.log(`SKIP    ${rel}:${c.line}  ${c.scope}.${c.field}?.${c.method}()`);
		}
	}
	assert.ok(files.length > 0, '受检文件数为 0 —— 检查器没扫到文件，闸门形同虚设');
	assert.ok(checked > 0, '没有任何可选链调用命中真实类 —— 检查器或 DEP_FIELDS 失效了');

	const label = (field) => DEP_FIELDS[field]?.[1] ?? SCOPED_FIELDS[field]?.export ?? 'DatabaseSync';
	assert.deepEqual(
		violations.map((v) => `${v.file}:${v.line}`),
		[],
		'这些可选链调用里的方法在真实依赖类上不存在，`?.` 会静默吞成 undefined（#219）：\n'
		+ violations.map((v) => `  ${v.file}:${v.line}  ${v.scope}.${v.field}?.${v.method}()  —— ${label(v.field)} 上没有 ${v.method}\n     ${v.snippet}`).join('\n')
		+ '\n怎么改：从真实类上取数据（或修正依赖注入），别用 `?.` 掩盖；确属鸭子类型注入就把字段移出 DEP_FIELDS/SKIP_FIELDS 并说明。'
	);

	const unmappedFields = [...new Set(unmapped.map((u) => u.field))].sort();
	console.log(
		`✓ 依赖方法闸：${files.length} 个文件，${checked} 处可选链调用命中真实类，0 处方法缺失`
		+ (unmappedFields.length > 0 ? `；未登记字段 ${unmapped.length} 处（跳过）：${unmappedFields.join(', ')}` : '')
	);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	await main();
}