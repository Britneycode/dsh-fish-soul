// 前端静态检查：client*.js 里的 Group / Row / Button / Tag … 是普通函数（子元素从第二个参数起），
// 不能写成 h(Group, …) 当组件用——宿主 React 会把 legacy context（{}）当第二个参数传进去，变成对象子元素，整个面板空白。
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { maskStringsAndComments, stripCommentsSinglePass, findMatchingBrace } from './_js-scan.mjs';

const dir = join(import.meta.dirname, '..', 'lib');
const PLAIN = ['Group', 'Row', 'Button', 'Tag', 'Muted', 'Input', 'Num', 'Area'];
const bad = [];
for (const f of readdirSync(dir).filter((x) => /^client(\..+)?\.js$/.test(x))) {
	const lines = readFileSync(join(dir, f), 'utf8').split('\n');
	lines.forEach((l, i) => { for (const n of PLAIN) if (new RegExp(`\\bh\\(${n}\\s*,`).test(l)) bad.push(`${f}:${i + 1} h(${n}, …)`); });
}
assert.deepEqual(bad, [], `这些普通函数被当成组件用了：\n${bad.join('\n')}`);
const main = readFileSync(join(dir, 'client.js'), 'utf8');
assert.match(main, /class Boundary extends react\.Component/);
assert.match(main, /h\(Boundary, \{ name: "版本" \}, h\(UpdateBar/);
console.log('  ✓ client：普通函数没被当组件用；版本条 / 引导 / 每页都有出错兜底');

// #82：useConfirm() 返回 [confirm, confirmNode] 两件东西，confirm() 只是把待确认的那件事存进 state，
// 真正画出对话框的是 confirmNode。组件里只解构不渲染，点「删除这张卡」就什么都不发生——界面无反应、
// Promise 永不 settle。凡是用 useConfirm 的组件，必须把 confirmNode 挂进它返回的那棵树。
const confirmHoles = [];
let confirmUsers = 0;
for (const f of readdirSync(dir).filter((x) => /^client(\..+)?\.js$/.test(x))) {
	const src = readFileSync(join(dir, f), 'utf8');
	const masked = maskStringsAndComments(src);
	for (const m of masked.matchAll(/\bconst\s*\[[^\]]*,\s*confirmNode\s*\]\s*=\s*useConfirm\s*\(\s*\)/g)) {
		confirmUsers += 1;
		// 向上找包裹这行声明的直接函数体 `{`（不依赖缩进层数，也不被内部箭头辅助函数截断）
		let depth = 0;
		let open = -1;
		for (let i = m.index - 1; i >= 0; i -= 1) {
			if (masked[i] === '}') depth += 1;
			else if (masked[i] === '{') {
				if (depth === 0) { open = i; break; }
				depth -= 1;
			}
		}
		if (open === -1) continue;
		const close = findMatchingBrace(masked, open);
		if (close === -1) continue;
		const rest = masked.slice(open, m.index) + masked.slice(m.index + m[0].length, close);
		if (!/\bconfirmNode\b/.test(rest)) {
			const line = src.slice(0, m.index).split('\n').length;
			confirmHoles.push(`${f}:${line}`);
		}
	}
}
assert.deepEqual(confirmHoles, [], `这些组件调了 confirm() 却没把对话框挂出去，点了没反应：\n${confirmHoles.join('\n')}`);
assert(confirmUsers >= 13, `只找到 ${confirmUsers} 个用 useConfirm 的组件，检查逻辑可能失效了`);
console.log(`  ✓ 确认对话框：${confirmUsers} 个组件都把 confirmNode 挂出去了（#82）`);

// #517：子面板（lib/client.*.js）boolean 控件统一走 ui.Switch，禁止写原生 input[type="checkbox"]（仅 client.js 的 Check 兜底允许）。
{
	const nativeCheckboxes = [];
	for (const f of readdirSync(dir).filter((x) => /^client\..+\.js$/.test(x)).sort()) {
		const noComments = stripCommentsSinglePass(readFileSync(join(dir, f), 'utf8'));
		noComments.split('\n').forEach((line, i) => {
			if (/type\s*:\s*['"]checkbox['"]/.test(line)) nativeCheckboxes.push(`${f}:${i + 1}`);
		});
	}
	assert.deepEqual(
		nativeCheckboxes,
		[],
		`这些子面板使用了原生 input[type=checkbox]（会渲染成浏览器默认蓝色方框，#517）：\n${nativeCheckboxes.join('\n')}\n怎么改：改用共享控件 ui.Switch / Check。`
	);
	console.log('  ✓ 控件统一：全部 client.*.js 子面板无原生 checkbox（#517）');
}

// 窄容器导航在宿主内部滚动列中吸顶，保持单行并允许横向滚动。
const css = readFileSync(join(dir, 'panel.css'), 'utf8');
const narrow = css.slice(css.indexOf('@container (max-width:720px)'));
assert.match(narrow, /\.fs-side\{[^}]*position:sticky;top:0/);
assert.match(narrow, /\.fs-nav\{[^}]*flex-wrap:nowrap;[^}]*overflow-x:auto/);
assert.match(narrow, /\.fs-tab\{flex:none\}/);
assert.match(narrow, /grid-template-rows:auto minmax\(0,1fr\)/);
console.log('  ✓ 窄容器：顶部导航吸顶、单行并可横向滚动');

// 插件使用暖纸陶红 × 多角色克制语义 × Tip 010 纯透液态玻璃调色板，仅随宿主深浅模式切换；数值与进度条沿用统一规则。
assert.match(css, /--bg-window:#151412;--bg-sidebar:#1b1917;--bg-surface:#22201d;--bg-control:#171513/);
assert.match(css, /--border-hairline:rgba\(244,238,228,\.08\);--border-subtle:rgba\(244,238,228,\.145\)/);
assert.match(css, /html\[data-ds-theme-source\] body:not\(\[data-ds-dark-theme\]\) :is\(\.fs,\.fs-page-shell\)\{[^}]*--bg-window:#ffffff;[^}]*--accent:#22201d/);
assert.match(css, /--accent:#efeae1/);
assert.match(css, /--fs-micro-accent:#e07e5c/);
assert.doesNotMatch(css, /#4d6bfe/i);
assert.match(css, /\.fs-track\{[^}]*height:5px/);
assert.match(css, /\.fs-row-meta\{[^}]*font-variant-numeric:tabular-nums/);
assert.doesNotMatch(main, /desc && !tip \? h\("span", \{ className: "fs-row-desc"/);
console.log('  ✓ 插件主题：深浅模式、细边框、数字排版与进度条');

// 主面板与设置页都以系统分组下的独立页签打开版本更新，不再有顶部更新栏。
assert.match(main, /\["system", "系统", \[\["interface", "界面"\], \["version", "版本更新"\], \["diag", "运行日志"\], \["support", "问客服"\]\]\]/);
assert.match(main, /tab === "version" \? h\(Boundary, \{ name: "版本" \}, h\(UpdateBar, \{ notify, onUpdateState: setUpdateAvailable \}\)\)/);
assert.match(main, /h\(GroupedTabs, \{ value: tab, onChange: goTab, hasUpdate: updateAvailable \}\)/);
assert.doesNotMatch(main, /fs-settings-update/);
assert.doesNotMatch(main, /fs-ver-panel/);
console.log('  ✓ 版本入口：主面板与设置页同为系统分组独立页签');

// 引导进度只计算实际已完成项；短标题不会改变接口或未知步骤。
assert.match(main, /steps\.filter\(\(x\) => x\.done\)\.length/);
assert.match(main, /ONBOARDING_LABELS\[x\.id\] \?\? x\.title/);
assert.match(main, /api\("GET", "\/onboarding\/state"\)/);
assert.match(main, /api\("POST", "\/onboarding\/dismiss"/);
assert.match(css, /\.fs-onboarding \.fs-item-main\{white-space:normal/);
console.log('  ✓ 首次引导：真实进度、兼容未知步骤与窄屏换行');

// 主页面导航单行吸顶，版本提示来自实际状态；设置页与主页共用同一导航。
assert.match(css, /\.fs-standalone \.fs-side\{[^}]*position:sticky;top:0/);
assert.match(css, /\.fs-standalone \.fs-nav\{[^}]*flex-direction:row;flex-wrap:nowrap;[^}]*overflow-x:auto/);
assert.match(main, /nav\.scrollLeft/);
assert.match(main, /hasUpdate: updateAvailable/);
assert.match(main, /onUpdateState: setUpdateAvailable/);
assert.match(css, /\.fs\.fs-standalone \.fs-side,\.fs\.fs-settings \.fs-side\{[^}]*position:sticky;top:0/);
assert.match(main, /\["memory", "记忆", \[\["retrieval", "检索设置"\], \["people", "人物与关系"\], \["memories", "记忆内容"\], \["recall-test", "检索测试"\], \["weekly", "周记"\], \["archives", "记忆存档"\], \["backups", "导入与备份"\]\]\]/);
assert.match(main, /\["daily", "日常", \[\["life", "主动开口"\], \["scheduled-tasks", "定时任务"\], \["relay", "熟人传话"\], \["activity", "最近动态"\], \["diary", "日记"\], \["stickers", "表情包"\], \["slang", "学到的说法"\]\]\]/);
assert.match(main, /\["channels", "平台", \[\["qq", "QQ"\], \["bili", "B站"\], \["douyin", "抖音"\], \["platform-catalog", "插件目录"\]\]\]/);
assert.match(main, /remembered\.current/);
console.log('  ✓ 两级导航：完整分类、吸顶、状态记忆和更新提示');

// 引导为独立可复访页面；仅未完成且用户未操作时自动打开。

assert.match(main, /goTab\("guide"\)/);
assert.match(main, /tab === "guide" \? \[\] : SUBTABS\[tab\] \?\? \[\]/);
assert.match(main, /!hasInteracted\.current && readGuideVisible\(\) && r\?\.ok && r\.dismissed === false/);
assert.match(main, /r\.steps\.some\(\(step\) => !step\.done\)/);
assert.match(main, /tab === "guide" \? h\(Onboarding/);
assert.match(main, /data\.dismissed \? null : IconButton\("close", "以后不再自动显示"/);
assert.match(main, /onDismiss: \(\) => goTab\("memory"\)/);
console.log('  ✓ 使用引导：独立入口、自动显示和可重新访问');
// 隐藏入口与引导进度分离，设置页可恢复，并防止隐藏后自动打开。
assert.match(main, /fish-soul:guide-visible/);
assert.match(main, /Button\(\{ variant: "ghost", onClick: onHide \}, "隐藏开始"\)/);
assert.match(main, /subtab === "interface" \? Row\(\{ title: "显示开始" \}/);
assert.match(main, /readGuideVisible\(\) && r\?\.ok/);
assert.match(main, /current === "guide" \? "memory" : current/);
console.log('  ✓ 开始入口：可隐藏、持久化并在界面设置中恢复');

// 表单键必须对得上：扫描全部 lib/client*.js 的 useForm(data, () => ({...})) 与 form.xxx，
// 拼错一个就变成 undefined —— 表现是数字框显示空白、改了还存不进去（#61 教训）。
{
	let totalBlocks = 0;
	let totalKeys = 0;
	let formFiles = 0;
	const missingAll = [];
	for (const f of readdirSync(dir).filter((x) => /^client(\..+)?\.js$/.test(x)).sort()) {
		const src = readFileSync(join(dir, f), 'utf8');
		const blocks = [...src.matchAll(/useForm\(data,\s*\(\)\s*=>\s*\(\{([\s\S]*?)\}\)\)/g)].map((m) => m[1]);
		if (blocks.length === 0) continue;
		formFiles += 1;
		totalBlocks += blocks.length;
		const initKeys = new Set();
		for (const block of blocks) {
			for (const m of block.matchAll(/(?:^|[\s{,])([A-Za-z_$][\w$]*)\s*:/g)) initKeys.add(m[1]);
		}
		const used = [...new Set([...src.matchAll(/\bform\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))];
		totalKeys += used.length;
		for (const k of used) {
			if (!initKeys.has(k)) missingAll.push(`${f}: form.${k}`);
		}
	}
	assert.ok(formFiles >= 2 && totalBlocks > 0, `应扫描到 >=2 个含 useForm 的 client 文件（实际 ${formFiles} 个）`);
	assert.deepEqual(missingAll, [],
		`这些 form 键读了但初始化块里没有（会显示空白 / 存不进去）：${missingAll.join(', ')}`);
	console.log(`  ✓ 表单键对得上：${formFiles} 个文件 / ${totalBlocks} 套表单 / ${totalKeys} 个 form 键全有初始化`);
}

// 通用控件重置必须是「零特异性」，否则它会盖掉宿主原子控件的组件样式。
// 真机症状：更新页「更新到 vX」渲染成黑底黑字（宿主 primary 是深色实心 + 反色字）。
// 根因：写成 `.fs :where(button,…)` ⇒ 特异性 (0,1,0)，跟宿主 `._button_xxx{color}` 打平，
// 而插件样式注入在宿主之后 ⇒ 平局时后者胜 ⇒ 反色字被改回继承色。
// 这里直接算特异性，不依赖具体写法（包 :where() 或去掉 .fs 前缀都算过）。
{
	const selectorOfReset = (raw) => {
		// 先去掉注释：注释里写了 `._button_xxx{color}` 这种例子，括号会带偏配对
		const cssNoComments = raw.replace(/\/\*[\s\S]*?\*\//g, '');
		for (const m of cssNoComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
			const [, sel, body] = m;
			if (!/color\s*:\s*inherit/.test(body)) continue;
			// 目标规则同时点名 button / input / textarea（不管有没有被 :where( 包着）
			if (/\bbutton\b/.test(sel) && /\binput\b/.test(sel) && /\btextarea\b/.test(sel)) return sel.trim();
		}
		return null;
	};
	// 特异性：(id, class/attr/pseudo-class, type/pseudo-element)。:where() 内部一律计 0。
	const specificity = (sel) => {
		let s = sel.replace(/:where\([^)]*\)/g, '*');   // :where() 不参与特异性
		s = s.replace(/::[\w-]+/g, ' ');                 // 伪元素
		const ids = (s.match(/#[\w-]+/g) || []).length;
		const classes = (s.match(/\.[\w-]+/g) || []).length + (s.match(/\[[^\]]+\]/g) || []).length
			+ (s.match(/:(?!:)[\w-]+(\([^)]*\))?/g) || []).length;
		const types = (s.match(/(^|[\s>+~,])[a-zA-Z][\w-]*/g) || []).length;
		return ids * 100 + classes * 10 + types;
	};
	const sel = selectorOfReset(css);
	assert.ok(sel, 'panel.css 里应该能找到通用控件重置规则（button/input/textarea 的 color:inherit）');
	assert.equal(specificity(sel), 0,
		`通用控件重置的选择器「${sel}」特异性是 ${specificity(sel)}，必须为 0 —— `
		+ '否则会盖掉宿主原子控件（Button/Pill/Input…）自己的组件类样式，'
		+ '宿主 primary 按钮会变成黑底黑字。包一层 :where() 即可。');
	assert.ok(!/^\.fs\s/.test(sel), `重置不要以 .fs 开头（特异性不为 0）：${sel}`);
	console.log(`  ✓ 控件重置零特异性：${sel}`);
}

// DSH 0.3.0+ primitives.Checkbox 在 <label> 下渲染两个直接 <span>（span.control 勾选框 + span 文字标签）。
// 若写成 .fs-native-check.label-hidden>span，会把勾选框自身一并裁成 1×1px；必须只藏 :last-child。
{
	assert.ok(css.includes('.fs-native-check.label-hidden>span:last-child{'),
		'panel.css 必须用 .fs-native-check.label-hidden>span:last-child 仅隐藏文字标签');
	assert.doesNotMatch(css, /\.fs-native-check\.label-hidden>span\{/,
		'禁止使用 .fs-native-check.label-hidden>span{，否则会把 DSH 0.3.0 Checkbox 的 span.control 勾选框也藏成 1×1px');
	console.log('  ✓ Checkbox hideLabel：仅隐藏最后一项标签 span，不裁掉勾选框');
}

// 渲染性能防退化：下列约束来自 11177ff..HEAD 的 Chromium CDP 实测。
// 先剥注释再扫，避免注释里的反例把闸门误伤；@media / @keyframes 用配对花括号切开，禁止 [^{}]+ 误解析嵌套块。
{
	const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
	const jsNoComments = stripCommentsSinglePass(main);
	const classInSel = (sel, cls) => new RegExp(`(?:^|[\\s,>+~(])\\.${cls}(?![\\w-])`).test(sel);
	const reducedTransparency = (stack) => stack.some((a) => /prefers-reduced-transparency\s*:\s*reduce/.test(a));
	const activeBackdrop = (body) => {
		for (const m of body.matchAll(/(?:-webkit-)?backdrop-filter\s*:\s*([^;]+)/g)) {
			if (m[1].trim() && m[1].trim() !== 'none') return true;
		}
		return false;
	};
	const walkCss = (src, visit, stack = []) => {
		let i = 0;
		while (i < src.length) {
			while (i < src.length && /\s/.test(src[i])) i += 1;
			if (i >= src.length) break;
			const open = src.indexOf('{', i);
			if (open === -1) break;
			const prelude = src.slice(i, open).trim();
			const close = findMatchingBrace(src, open);
			if (close === -1) break;
			const body = src.slice(open + 1, close);
			if (/^@(media|supports|container|layer|starting-style)\b/.test(prelude)) walkCss(body, visit, stack.concat(prelude));
			else visit({ prelude, body, stack });
			i = close + 1;
		}
	};

	assert.doesNotMatch(cssNoComments, /corner-shape\s*:/,
		'panel.css 禁止 corner-shape：会迫使 Chromium 离开 SkRRect 圆角快路径、改走 CPU SkPath 细分（滚动 P95 +37–45%、折叠渲染 +61%）。怎么改：删掉 corner-shape，继续用 border-radius。');
	assert.doesNotMatch(cssNoComments, /content-visibility\s*:\s*auto/,
		'panel.css 禁止 content-visibility:auto：实测造成滚动 PrePaint 约 12 倍回退，FLIP 无法跳过的强制回流约 3 倍。怎么改：删掉该声明，改用 contain / 视口裁剪。');
	assert.doesNotMatch(cssNoComments, /interpolate-size\s*:\s*allow-keywords/,
		'panel.css 禁止 interpolate-size:allow-keywords：会让 <details> 走主线程高度插值，折叠时布局抖动。怎么改：删掉该声明，折叠展开只用 compositor 动画（opacity/transform）。');
	assert.doesNotMatch(cssNoComments, /(?:^|[;{\s])filter\s*:\s*saturate\(/,
		'panel.css 禁止 filter:saturate(...)：柱图逐条饱和度滤镜会把每根柱子打成独立图层。怎么改：删掉该 filter，饱和度如需保留请放进 backdrop-filter。');
	assert.doesNotMatch(cssNoComments, /url\(#fs-lg-pill\)/,
		'panel.css 禁止 url(#fs-lg-pill)：第三套 SDF 贴图已实测无收益且增加解码。怎么改：删掉 pill 滤镜引用，液态玻璃只保留 url(#fs-lg-card) 与 url(#fs-lg-bar)。');
	assert.match(cssNoComments, /url\(#fs-lg-card\)/,
		'panel.css 必须保留 url(#fs-lg-card)：卡片液态玻璃位移贴图被误删后折射会消失。怎么改：恢复 html.fs-lg-url 下卡片的 url(#fs-lg-card)。');
	assert.match(cssNoComments, /url\(#fs-lg-bar\)/,
		'panel.css 必须保留 url(#fs-lg-bar)：导航条液态玻璃位移贴图被误删后折射会消失。怎么改：恢复 html.fs-lg-url 下侧栏的 url(#fs-lg-bar)。');

	let shimmerBody = null;
	let skelSweep = false;
	const nestedGlass = [];
	const toastLg = [];
	const foldBlockSize = [];
	walkCss(cssNoComments, ({ prelude, body, stack }) => {
		if (/^@keyframes\s+fs-shimmer\b/.test(prelude)) shimmerBody = body;
		if (prelude.startsWith('@')) return;
		if (classInSel(prelude, 'fs-skel-card') && /::after/.test(prelude)
			&& /animation\s*:[^;]*fs-shimmer/.test(body) && /transform\s*:/.test(body)) skelSweep = true;
		if (!reducedTransparency(stack)
			&& (classInSel(prelude, 'fs-tab-ind') || classInSel(prelude, 'fs-qj-dialog') || classInSel(prelude, 'fs-confirm-dialog'))
			&& (activeBackdrop(body) || /url\(#fs-lg-/.test(body))) nestedGlass.push(prelude);
		if (classInSel(prelude, 'fs-toast') && /url\(#fs-lg-/.test(body)) toastLg.push(prelude);
		if ((/(?:^|[\s,>+~])(?:details)?\.fs-fold(?![\w-])/.test(prelude) || /(?:^|[\s,>+~])(?:details)?\.fs-step(?![\w-])/.test(prelude))) {
			for (const m of body.matchAll(/transition\s*:\s*([^;]+)/g)) {
				if (/\bblock-size\b/.test(m[1])) foldBlockSize.push(prelude);
			}
		}
	});
	assert.ok(shimmerBody, 'panel.css 必须保留 @keyframes fs-shimmer。怎么改：用 transform:translate3d 做骨架屏扫光，不要改回 background-position。');
	assert.match(shimmerBody, /transform\s*:/,
		'@keyframes fs-shimmer 必须动画 transform（例如 translate3d），才能走 GPU 合成层。怎么改：关键帧只写 transform，不要写 background-position。');
	assert.doesNotMatch(shimmerBody, /background-position/,
		'@keyframes fs-shimmer 禁止动画 background-position：会迫使骨架屏每帧主线程重绘。怎么改：改成 transform:translate3d 扫光。');
	assert.ok(skelSweep,
		'.fs-skel-card::after 必须承载单层扫光（transform + animation:fs-shimmer）。怎么改：把扫光伪元素留在 ::after，不要拆成多层或改回 background-position。');
	assert.deepEqual(foldBlockSize, [],
		`details.fs-fold / details.fs-step 的 transition 禁止包含 block-size（会在主线程插值高度）：${foldBlockSize.join(', ')}\n怎么改：transition 只保留颜色/边框等，展开动画改用 compositor 的 opacity/transform。`);
	assert.deepEqual(nestedGlass, [],
		`这些规则给 .fs-tab-ind / .fs-qj-dialog / .fs-confirm-dialog 叠了 backdrop-filter 或 url(#fs-lg-...)（嵌套毛玻璃会重复采样背景）：${nestedGlass.join(', ')}\n怎么改：这三处不要写 backdrop-filter（prefers-reduced-transparency 里的 none 除外），也不要挂 url(#fs-lg-...)。`);
	assert.deepEqual(toastLg, [],
		`.fs-toast 禁止 url(#fs-lg-...)：倒计时 Toast 挂 SVG 位移会每帧重滤镜。怎么改：Toast 只用 blur/saturate，不要 url(#fs-lg-...)。命中：${toastLg.join(', ')}`);
	console.log('  ✓ 渲染性能 CSS：圆角快路径、无 content-visibility:auto、GPU 扫光、折叠无高度插值、无嵌套毛玻璃、无柱图 saturate');

	assert.doesNotMatch(jsNoComments, /\bfeColorMatrix\b/,
		'lib/client.js 禁止 feColorMatrix：液态玻璃已收成单次 feDisplacementMap。怎么改：删掉 feColorMatrix，滤镜只保留 feImage + feDisplacementMap。');
	assert.doesNotMatch(jsNoComments, /\bfeBlend\b/,
		'lib/client.js 禁止 feBlend：多通道混合会把 SDF 滤镜打回多 pass。怎么改：删掉 feBlend，只保留单次 feDisplacementMap。');
	assert.doesNotMatch(jsNoComments, /fs-lg-pill/,
		'lib/client.js 禁止 fs-lg-pill：第三套 SDF 贴图已删除。怎么改：只生成并挂载 fs-lg-card 与 fs-lg-bar。');
	assert.match(jsNoComments, /\bfeDisplacementMap\b/,
		'lib/client.js 必须保留 feDisplacementMap：这是液态玻璃唯一的位移通道。怎么改：恢复单次 feDisplacementMap。');
	assert.match(jsNoComments, /fs-lg-card/,
		'lib/client.js 必须保留 fs-lg-card。怎么改：恢复卡片 SDF 滤镜 id。');
	assert.match(jsNoComments, /fs-lg-bar/,
		'lib/client.js 必须保留 fs-lg-bar。怎么改：恢复导航条 SDF 滤镜 id。');
	assert.doesNotMatch(jsNoComments, /void\s+\w+\.offsetWidth/,
		'lib/client.js 禁止 void ….offsetWidth：这是同步强制回流冲洗。怎么改：用已缓存的几何，不要为了重启动画去读 offsetWidth。');
	assert.match(jsNoComments, /scrollDirty/,
		'lib/client.js 必须保留 scrollDirty：页签切换回顶只能在被动滚动标记为脏时执行，否则每次切页都会强制读 scrollTop。怎么改：用 passive scroll 监听维护 scrollDirty，回顶前先看这个标记。');
	for (const m of jsNoComments.matchAll(/typeof\s+scrollEl\.scrollTop\s*===\s*["']number["']/g)) {
		const before = jsNoComments.slice(Math.max(0, m.index - 96), m.index);
		assert.match(before, /scrollDirty/,
			'lib/client.js 禁止无条件 typeof scrollEl.scrollTop === "number"：读取 scrollTop 会强制回流。怎么改：写成 scrollDirty.get(scrollEl) && typeof scrollEl.scrollTop === "number"。');
	}
	assert.match(jsNoComments, /h\(PluginStyle,\s*\{\s*css\s*\}\)/,
		'lib/client.js 必须使用 h(PluginStyle, { css })：PluginStyle 经 memo 后，重渲染不会反复拆装 <style>。怎么改：继续通过 PluginStyle 注入面板 CSS，不要改回内联 h("style", …)。');
	console.log('  ✓ 渲染性能 JS：单次 SDF 位移、无 void offsetWidth、scrollDirty 门控回顶、PluginStyle 记忆化');
}
