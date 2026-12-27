#!/usr/bin/env node
/**
 * pr-diff-hygiene.mjs —— PR 增量的两条硬约束（2026-11-30，#250 引出）。
 *
 * 为什么要有这两条：
 *   ① #250 给 `bili.browse.playback` 加了完整 schemastery schema，但设置页没有任何
 *      入口 —— 用户开了也关不掉，只能改 JSON。schema 是承诺，UI 才是兑现。
 *   ② #250 的 `lib/life.js` import 区被 Prettier 风格整段重排 —— 与 main
 *      上其他在途改动必然冲突，还把 `git blame` 变成噪音。纯格式改动必须
 *      单独标出来，别混在功能 diff 里。
 *
 * 判定基线：只查**新增/变更**，存量（main 上已有的）不算 —— 全仓早就存在
 *   大量「无 UI 的 schema 键」，拿全量当门槛 = 假红，会变成没人敢动 schema。
 *
 * 两条规则：
 *   规则 A（schema 入口）：config-schema.js / config-platforms.js 里新增的
 *     schema 键，必须在 client*.js 有引用（Switch/Num/Input 等），或已在
 *     `SCHEMA_UI_ALLOWLIST` 里登记为「刻意内部键」（带理由）。
 *   规则 B（纯格式改动）：三点 diff 里「整段只有空白/换行变化的块」要报出来。
 *     用 `git diff -w` 对比：带 `-w` 后消失的 hunk = 纯格式 hunk。
 *
 * 用法：
 *   node scripts/pr-diff-hygiene.mjs                       # 工作区 vs origin/main（本地审查用）
 *   node scripts/pr-diff-hygiene.mjs --base <sha> --head <sha>  # 显式指定（CI 用）
 * 退出码：0 = 通过 / 无新增变更；1 = 有违规；2 = 用法错误。
 * 拿不到 base（没 git / 不是仓库）：跳过并打 warning，exit 0（本地测试链不该被 git 环境卡死）。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

/** 刻意不给 UI 的 schema 键（内部状态 / 只读派生 / 高级调参），登记时必须写理由。 */
export const SCHEMA_UI_ALLOWLIST = new Map([
	// B站真播留痕（#250）：浏览器怎么起、放哪是本机环境细节，
	// 暴露到设置页只会让普通用户配错。开关/倍速/时长上限都已经有 UI 了。
	['bili.browse.playback.seconds', '拿不到视频时长时的兜底秒数；有「一条最多占多久」就够了'],
	['bili.browse.playback.browserKind', '用哪个浏览器（空=自动挑 Edge 优先）；本机环境细节'],
	['bili.browse.playback.customPath', '手填浏览器可执行文件路径；只在自动挑不到时需要'],
	['bili.browse.playback.userDataDir', '播放用浏览器的 profile 目录；空=默认位置就够'],
	['bili.browse.playback.abortOnDislike', '判了「划走」是否提前关标签；默认行为已合理'],
	// 数据目录（2026-12-02）：**有 UI**（记忆存档 → 数据目录），但走的是 /storage/state 的
	// `dataDir` 字段 + POST /storage/datadir，不是 `dataDir: xxx` 这种键值写法 —— 判据按
	// 「父键 fishSoul 与叶子 dataDir 同行」找，这里必然找不到。它也不能走普通 schema 保存：
	// 这个值要在 `openDatabase()` **之前**读到，所以真正的读取是 db.js 的 configuredDataDir()。
	['fishSoul.dataDir', '设置页「记忆存档 → 数据目录」已提供输入框；走 /storage/datadir 而非 schema 保存（必须在建库前读到）'],
	// 桌面宠物互通令牌（v0.19.30，#262）：设置页「模型与工具 → 桌面宠物互通令牌」已提供生成/重新生成/撤销入口，
	// 但明文只在生成当次展示一次，走 POST /desktop/pet-token 与 /models/state 的 desktopPet 掩码字段，不经普通 schema 表单读写。
	['fishSoul.tools.desktopPetToken', '设置页「模型与工具 → 桌面宠物互通令牌」已提供生成/重新生成/撤销入口；走 /desktop/pet-token 专用路由而非普通 schema 表单'],
	// 按聊天选模型（2026-12-10）：`overrides` 是「单个聊天 → 模型」的内部存储数组。
	// 设置页（习惯 → 聊天用哪个模型）按 `channelId + selection` 逐行 POST /chat-models/config，
	// 没有可直接编辑这个数组的入口 —— 它是后端落盘形状，不是表单字段。
	['fishSoul.chatModels.overrides', '设置页按单个聊天（channelId + selection）逐行写；overrides 只是后端存储数组，没有可编辑入口'],
	// QQ 出站文件（#507）：默认值（工作区 exports/ + 50MB）即安全可用，设置页主壳受只降不升行数预算约束，面板入口留到独立 UI PR。
	['fishSoul.qq.fileExportDir', '默认值（工作区 exports/）安全可用，面板入口留到独立 UI PR（client.js 行数预算锁死只降不升）'],
	['fishSoul.qq.sendFileMaxMb', '默认单文件上限 50MB 安全可用，面板入口留到独立 UI PR（client.js 行数预算锁死只降不升）'],
]);

/**
 * 从 config-*.js 源码里抽 schema 键路径（逐行正则 + 对象深度跟踪）。
 *
 * 🔴 必须带上**域前缀**（2026-11-30 自查发现的第四个假阴性）：
 *   `biliConfigSchema()` 里写的是 `browse: { playback: { port } }`，
 *   但那个 schema 挂在 `bili` 下（见 config-schema.js 的 `bili: biliConfigSchema(z)`）。
 *   不带前缀就得到 `browse.playback.port`，而 allowlist 登记的是
 *   `bili.browse.playback.port` ⇒ **登记了等于没登记**，闸门照样报红。
 *
 * 域前缀从「这段源码在哪个 *ConfigSchema 函数里」推：`biliConfigSchema` → `bili`。
 */
export function extractSchemaKeys(src, file) {
	const keys = [];
	const stack = []; // 对象层级名
	let domain = ''; // 当前所在的 *ConfigSchema 域（bili / douyin …）
	for (const raw of String(src).split('\n')) {
		const line = raw.replace(/\/\/.*$/, '');
		// 进入一个 *ConfigSchema 函数 ⇒ 确定这一段属于哪个域
		const fn = line.match(/^export function (\w+)ConfigSchema\s*\(/);
		if (fn) { domain = fn[1]; stack.length = 0; continue; }
		const indent = line.match(/^[\t ]*/)[0].replace(/\t/g, '  ').length;
		// 对象开始：`foo: z.object({` 或 `foo: z.object({...}).default({})`
		const objMatch = line.match(/^\s*([A-Za-z_$][\w$]*)\s*:\s*z\.object\s*\(\s*\{/);
		if (objMatch) {
			stack.push({ name: objMatch[1], indent });
			continue;
		}
		// 闭括号：按缩进出栈（indent 变小且本行含 } 时）
		if (/^\s*[\}\)]/.test(line)) {
			while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
		}
		// 叶子键：`foo: z.xxx(...)`
		const leaf = line.match(/^\s*([A-Za-z_$][\w$]*)\s*:\s*z\.(string|number|boolean|array|dict|union|const|any|natural|percent|date|regExp|tuple)/);
		if (leaf) {
			const path = [domain, ...stack.map((s) => s.name), leaf[1]].filter((x) => x !== '').join('.');
			keys.push({ path, file });
		}
	}
	return keys;
}

/**
 * 剥掉 JS 源码里的注释（行注释 + 块注释）。
 *
 * 为什么要剥：注释里提到键名是**说明**，不是 UI 入口。
 * `// 没有 playback 相关的 customPath` 这种句子会让「父键+叶子同行」判据误判。
 * 字符串里的 `//` 会误伤，但对本用途（找键名用法）可接受 —— 保守方向是
 * 「剥多了 ⇒ 更容易报红」，不会漏报。
 */
export function stripComments(src) {
	return String(src ?? '')
		.replace(/\/\*[\s\S]*?\*\//g, '')   // 块注释
		.replace(/(^|[^:\\])\/\/[^\n]*/g, '$1'); // 行注释（跳过 http:// 这类）
}

/**
 * 这个键名在 client 源码里真的被**当作键**用过吗？
 *
 * 🔴 不能退化成 `src.includes(leaf)`（2026-11-30 自查发现的假阴性）：
 *    `leaf = 'port'` 会命中 `exports` / `important` / `report` 里的子串，
 *    于是「新增了 playback.port 但设置页没有入口」被静默放过。
 *    一道会漏报的闸门比没有闸门更危险 —— 它给的是虚假的安全感。
 *
 * 判据（任一即可，都要求标识符边界）：
 *   ① `name:` / `name =` / `.name` / `name,` / `name}` —— 当对象键或属性读写；
 *   ② `'name'` / `"name"` —— 字符串字面量（aria-label、字段名映射等）。
 */
export function referencesKey(src, leaf) {
	const esc = leaf.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	// 标识符边界：前后都不能是 [A-Za-z0-9_$]（\b 对 $ 不可靠，显式写）
	const b = '[^A-Za-z0-9_$]';
	return new RegExp(
		`(?:${b}|^)${esc}\\s*[:=,}?!]` +     // 当键 / 赋值 / 参数尾 / 比较 / 可选链
		`|${b}\\.?${esc}(?:${b}|$)` +        // 成员访问：a.name 或 a?.name
		`|${b}${esc}\\.` +                   // 被访问：name.b（如 playback.customPath 里的 playback）
		`|[\\'"\`]${esc}[\\'"\`]`,           // 字符串字面量
	).test(src);
}

/**
 * 判定：新增的 schema 键有没有 UI 入口。
 *
 * 判据分两级（都要求标识符边界，别用 `src.includes`）：
 *   ① **强证据**：路径里的**父键**和叶子键出现在同一行（`playback.customPath`
 *      就找同时含 `playback` 与 `customPath` 的行）—— 这能防住「别的功能
 *      有同名键」冒充：抖音的 `browser.customPath` 不含 `playback`，作不了证。
 *   ② **弱证据**：整条 schema 路径的任何一段以**带引号的字符串**出现
 *      （`"bili.browse.playback.customPath"`），说明被文档化标注了。
 *
 * 🔴 为什么不靠「叶子名全局命中」：2026-11-30 自查发现两个假阴性 ——
 *    ① `leaf='port'` 命中 `exports` / `important` 的子串；
 *    ② B站的 `playback.customPath` 被抖音的 `browser.customPath` 冒充作证。
 *    一道会漏报的闸门比没有闸门更危险（虚假安全感）。
 */
export function schemaUiViolations({ addedKeys, clientSources }) {
	const bad = [];
	for (const { path, file } of addedKeys) {
		if (SCHEMA_UI_ALLOWLIST.has(path)) continue;
		const parts = path.split('.');
		const leaf = parts.pop();
		const parent = parts[parts.length - 1] ?? '';
		const sources = Object.values(clientSources).map(stripComments);
		// ① 父键与叶子键出现在**同一个文件**里，且至少一方是「键用法」：
		//    实际表单代码长这样 —— `maxLinks: Number(next.maxLinks)` 只有叶子，
		//    父键 `browse` 在同一个文件的其他行。要求同行会大量假阳性（实测 3 个）。
		//    但也不能只看叶子：抖音的 `browser.customPath` 会替 B站的
		//    `playback.customPath` 作证 —— 所以**父键必须在这个文件里也出现过**。
		//    🔴 必须先剥注释：注释里提到键名是说明，不是入口（2026-11-30 自查踩到）。
		const sameFile = sources.some((src) =>
			referencesKey(src, parent)
			&& src.split('\n').some((line) => referencesKey(line, leaf)));
		if (sameFile) continue;
		// ② 整条路径以字符串字面量出现（文档化标注）
		if (sources.some((src) => src.includes(`'${path}'`) || src.includes(`"${path}"`) || src.includes(`\`${path}\``))) continue;
		bad.push(`${file} 新增 schema 键 \`${path}\`，但设置页（client*.js）里找不到入口（父键 \`${parent}\` 与 \`${leaf}\` 没在同一处出现）—— 用户够不着。要么补 UI，要么登记进 SCHEMA_UI_ALLOWLIST（写理由）`);
	}
	return bad;
}

/** 判定：diff 里哪些 hunk 是纯格式改动。 */
export function formatOnlyHunks(fullDiff, _ignoreWsDiff) {
	// 判据（比 `git diff -w` 强）：逐 hunk 把「删掉的行」和「新增的行」分别拼接、
	//   去掉**所有空白字符（含换行 / tab / 空格）**后比对。
	//   完全相等 = 纯格式；token 集合相等（内容一样只是重排）= 疑似格式噪音。
	//   比较 token 而不是字符多重集：ab→ba 的字符相同，但标识符已经变了。
	//   为什么不用 `git diff -w`：它只忽略空白**字符**，不忽略「换行插入/删除」
	//   和「标识符重排序」—— #250 的 import 重排（单行 → 多行 + 排序）`-w` 消不掉。
	const strip = (s) => s.replace(/\s+/g, '');
	const tokens = (s) => JSON.stringify(strip(s).match(/[A-Za-z_$][\w$]*|\d+|[^\sA-Za-z0-9_$]/g) ?? []);
	const tokenMultiset = (s) => JSON.stringify(JSON.parse(tokens(s)).sort());
	const out = [];
	let file = '';
	let minus = [];
	let plus = [];
	let hunkLines = 0;
	let location = '';
	const flush = () => {
		if (hunkLines === 0) return;
		const a = minus.join('\n');
		const b = plus.join('\n');
		if (strip(a) === strip(b)) out.push(`${file}:${location} 是纯格式改动（只动了空白/换行），建议从功能 PR 里摘出去`);
		else if (tokenMultiset(a) === tokenMultiset(b) && a !== b) out.push(`${file}:${location} 疑似格式噪音（token 一样只是重排/缩进），建议从功能 PR 里摘出去`);
		hunkLines = 0; minus = []; plus = []; location = '';
	};
	for (const line of fullDiff.split('\n')) {
		const m = line.match(/^diff --git a\/(.+?) b\//);
		if (m) { flush(); file = m[1]; continue; }
		if (line.startsWith('@@')) {
			flush();
			hunkLines = 1;
			location = line.match(/@@ -\d+(?:,\d+)? \+(\d+)/)?.[1] ?? '?';
			continue;
		}
		if (hunkLines === 0) continue;
		if (line.startsWith('---') || line.startsWith('+++')) continue;
		if (line.startsWith('-')) minus.push(line.slice(1));
		else if (line.startsWith('+')) plus.push(line.slice(1));
	}
	flush();
	return out;
}

/**
 * 规则 C（发版 PR 纯净度）：一旦本次增量改了 package.json 的 `"version"`，
 * 就不应在同一笔 PR 里夹带 lib/ 或 wechat/ 业务代码改动（防 PR #475/#454 大杂烩发版）。
 * @param {{ versionChanged: boolean, changedFiles: string[] }} o
 * @returns {string[]}
 */
export function releasePrPurityViolations({ versionChanged, changedFiles }) {
	if (!versionChanged) return [];
	const codeChanges = (Array.isArray(changedFiles) ? changedFiles : [])
		.filter((f) => /^(?:lib|wechat)\/.+\.(?:js|mjs|py|css)$/.test(f));
	if (codeChanges.length === 0) return [];
	return [
		`发版改动（package.json version 变更）不得夹带 lib/ 或 wechat/ 业务代码（请拆成独立 PR 合入后再发版）：${codeChanges.slice(0, 8).join('、')}${codeChanges.length > 8 ? ` 等共 ${codeChanges.length} 个文件` : ''}`
	];
}

/** 本地工作区 vs origin/main 的增量入口。 */
function runCli() {
	const args = process.argv.slice(2);
	let base = '';
	let head = '';
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--base') base = args[++i];
		else if (args[i] === '--head') head = args[++i];
	}
	const git = (a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
	try { git(['rev-parse', '--is-inside-work-tree']); } catch { console.log('⚠️ 不在 git 仓库里，跳过'); return 0; }
	if (!base) {
		try { git(['fetch', 'origin', 'main', '--quiet']); base = git(['merge-base', 'HEAD', 'origin/main']).trim(); head = 'HEAD'; }
		catch { console.log('⚠️ 拿不到与 origin/main 的共同祖先，跳过'); return 0; }
	}
	const diff = git(['diff', `${base}...${head}`, '--', 'lib/config-schema.js', 'lib/config-platforms.js']);
	const fullDiff = git(['diff', `${base}...${head}`]);
	const wsDiff = git(['diff', '-w', `${base}...${head}`]);

	// 规则 A：新增的 schema 键
	const violations = [];
	if (diff.trim() !== '') {
		const newKeys = [];
		for (const file of ['lib/config-schema.js', 'lib/config-platforms.js']) {
			const oldSrc = (() => { try { return git(['show', `${base}:${file}`]); } catch { return ''; } })();
			const newSrc = (() => { try { return git(['show', `${head}:${file}`]); } catch { return readFileSync(join(root, file), 'utf8'); } })();
			const oldSet = new Set(extractSchemaKeys(oldSrc, file).map((k) => k.path));
			for (const k of extractSchemaKeys(newSrc, file)) if (!oldSet.has(k.path)) newKeys.push(k);
		}
		const clientSources = {};
		for (const f of readdirSync(join(root, 'lib')).filter((x) => /^client(\..+)?\.js$/.test(x))) {
			clientSources[f] = readFileSync(join(root, 'lib', f), 'utf8');
		}
		violations.push(...schemaUiViolations({ addedKeys: newKeys, clientSources }));
	}
	// 规则 B：纯格式 hunk
	const fmt = formatOnlyHunks(fullDiff, wsDiff);
	if (fmt.length > 0) violations.push(...fmt);
	// 规则 C：发版 PR 纯净度（改 version 时不得夹带 lib/ 或 wechat/ 代码）
	const changedFiles = git(['diff', '--name-only', `${base}...${head}`]).split('\n').map((s) => s.trim()).filter(Boolean);
	if (changedFiles.includes('package.json')) {
		const pkgVer = (rev) => {
			try { return JSON.parse(git(['show', `${rev}:package.json`])).version ?? ''; } catch { return ''; }
		};
		const oldVer = pkgVer(base);
		const newVer = pkgVer(head);
		if (oldVer && newVer && oldVer !== newVer) {
			violations.push(...releasePrPurityViolations({ versionChanged: true, changedFiles }));
		}
	}

	if (violations.length > 0) {
		console.error('✗ PR 增量卫生检查没过：\n' + violations.map((v) => '  ' + v).join('\n'));
		return 1;
	}
	console.log('✓ PR 增量卫生：无新增无 UI 的 schema 键，无纯格式 hunk');
	return 0;
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('scripts/pr-diff-hygiene.mjs');
if (invoked) {
	process.exit(runCli());
}
