// 回归测试：
// 1. 顶部两级导航滚动吸顶与 DSH 标题栏安全区（--dsh-frame-top-clearance）保留
// 2. 版本更新说明安全 Markdown 渲染（DOM 结构、无 innerHTML、http(s) 链接安全属性与危险协议拦截）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../lib/panel.css', import.meta.url), 'utf8');

// ── ① 吸顶导航与滚动容器 CSS / 结构回归 ──
{
	// 保留 DSH 提供的 --dsh-frame-top-clearance 安全区，避免覆盖 Windows/macOS 标题栏
	const shellMatch = /\.fs-page-shell\{([^}]*)\}/.exec(css);
	assert(shellMatch, 'panel.css 必须定义 .fs-page-shell');
	const shell = shellMatch[1];
	assert.match(shell, /padding-top:max\(24px,var\(--dsh-frame-top-clearance,0px\)\)/, '.fs-page-shell 必须保留 --dsh-frame-top-clearance 安全区');
	assert.match(shell, /max-height:100vh/, '.fs-page-shell 必须声明 max-height:100vh 回退以防止父容器 height:auto 时撑开');
	assert.match(shell, /max-height:100dvh/, '.fs-page-shell 必须声明 max-height:100dvh 以确保内部滚动容器接管滚动');
	assert.match(shell, /overflow:hidden/, '.fs-page-shell 必须限制溢出，避免外层容器误接管滚动而把吸顶导航滚走');

	const scrollMatch = /\.fs-page-scroll\{([^}]*)\}/.exec(css);
	assert(scrollMatch, 'panel.css 必须定义 .fs-page-scroll');
	const scroll = scrollMatch[1];
	assert.match(scroll, /flex:1 1 0%/, '.fs-page-scroll 应使用 flex:1 1 0% 避免撑破外壳');
	assert.match(scroll, /min-height:0/, '.fs-page-scroll 必须保留 min-height:0');
	assert.match(scroll, /overflow-y:auto/, '.fs-page-scroll 必须是垂直滚动容器');
	assert.match(scroll, /overscroll-behavior:contain/, '.fs-page-scroll 应阻止滚动链透传到外层宿主容器');

	// 单列两级导航使用 flex column 作为吸顶包含块，避免 sticky 被限制在 auto grid track 内
	const rootFlexMatch = /\.fs\.fs-standalone,\.fs\.fs-settings\{([^}]*)\}/.exec(css);
	assert(rootFlexMatch, 'panel.css 必须定义 .fs.fs-standalone,.fs.fs-settings');
	assert.match(rootFlexMatch[1], /display:flex;flex-direction:column;align-items:stretch/, '两级导航模式根容器应为 flex column 以保证 sticky 包含块覆盖整页高度');

	const sideMatch = /\.fs\.fs-standalone \.fs-side,\.fs\.fs-settings \.fs-side\{([^}]*)\}/.exec(css);
	assert(sideMatch, 'panel.css 必须定义 .fs.fs-standalone .fs-side,.fs.fs-settings .fs-side');
	const side = sideMatch[1];
	assert.match(side, /position:sticky;top:0/, '.fs-side 必须吸顶');
	assert.match(side, /z-index:4/, '.fs-side 必须保持 z-index:4');
	assert.match(side, /align-self:stretch/, '.fs-side 在 flex column 中应拉满宽度');
	assert.match(side, /width:100%/, '.fs-side 应明确 width:100%');
	assert.match(side, /isolation:isolate/, '.fs-side 应隔离层叠上下文保护 ::before 液态玻璃层');

	const mainMatch = /\.fs\.fs-standalone \.fs-main,\.fs\.fs-settings \.fs-main\{([^}]*)\}/.exec(css);
	assert(mainMatch, 'panel.css 必须定义 .fs-main 在 flex column 下的居中宽度规则');
	assert.match(mainMatch[1], /align-self:center;width:100%;max-width:800px/);

	// Markdown 发布说明样式回归
	assert.match(css, /\.fs-report\.fs-md\{[^}]*white-space:normal/, '.fs-report.fs-md 必须恢复正常正文折行');
	assert.match(css, /\.fs-md \.fs-md-code\{[^}]*white-space:pre/, '代码块必须保留 pre 排版');
	assert.match(css, /\.fs-md \.fs-md-ul\{list-style:disc\}/, '无序列表应显示圆点');
	assert.match(css, /\.fs-md \.fs-md-ol\{list-style:decimal\}/, '有序列表应显示序号');
	console.log('✓ 吸顶导航布局、标题栏安全区与 Markdown 样式回归通过');
}

// ── ② 源码安全检查：禁止 innerHTML / dangerouslySetInnerHTML ──
{
	assert.doesNotMatch(clientSrc, /dangerouslySetInnerHTML/, 'lib/client.js 禁止使用 dangerouslySetInnerHTML');
	assert.doesNotMatch(clientSrc, /\.innerHTML\s*=/, 'lib/client.js 禁止写入 innerHTML');
	assert.match(clientSrc, /data\.notes \? h\(ReleaseNotes, \{ notes: data\.notes \}\)/, 'UpdateBar 必须使用 ReleaseNotes 渲染发布说明');
	assert.doesNotMatch(clientSrc, /data\.notes \? h\("pre", \{ className: "fs-report" \}, data\.notes\)/, 'UpdateBar 不能再把 data.notes 原样塞进 <pre>');
}

// ── ③ 加载真实 lib/client.js 测试 ReleaseNotes / safeMdUrl 输出树 ──
let factory;
const react = {
	createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
	Component: class {},
};
vm.runInNewContext(clientSrc, { window: { __ModuleLoader__: { load: ({ factory: f }) => { factory = f; } } }, URL, console });
const mod = factory((name) => { assert.equal(name, 'react'); return react; });
const { safeMdUrl, ReleaseNotes } = mod.__test;

function flatten(node, out = []) {
	if (node === null || node === undefined || typeof node === 'boolean') return out;
	if (Array.isArray(node)) { for (const x of node) flatten(x, out); return out; }
	out.push(node);
	if (typeof node === 'object' && node.children) flatten(node.children, out);
	return out;
}
function textOf(node) {
	if (node === null || node === undefined || typeof node === 'boolean') return '';
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map(textOf).join('');
	return textOf(node.children);
}
function byType(tree, type) {
	return flatten(tree).filter((n) => n && typeof n === 'object' && n.type === type);
}

// URL 安全白名单
assert.equal(safeMdUrl('https://github.com/Britneycode/dsh-fish-soul/releases/tag/v1.0.0'), 'https://github.com/Britneycode/dsh-fish-soul/releases/tag/v1.0.0');
assert.equal(safeMdUrl('http://example.com/a?b=1#c'), 'http://example.com/a?b=1#c');
for (const bad of [
	'javascript:alert(1)',
	'JAVASCRIPT:alert(1)',
	'java\tscript:alert(1)',
	'data:text/html,<script>alert(1)</script>',
	'vbscript:msgbox(1)',
	'//evil.example/path',
	'ftp://example.com/file',
	'https://example.com\\evil',
	'https://',
	'',
]) {
	assert.equal(safeMdUrl(bad), null, `应拒绝不安全 URL：${JSON.stringify(bad)}`);
}

// 全语法渲染 + 危险 HTML / 协议防护
const sample = [
	'# Release v1.2.3',
	'## Highlights',
	'### Details ###',
	'',
	'First **bold**, *italic*, ***both***, __under__, ~~old~~ and `inline_code`.',
	'Second line with snake_case_name and [Docs](https://example.com/docs) and bare https://github.com/org/repo.',
	'Unsafe [click](javascript:alert(1)) and [img](data:text/html,boom) and [proto](//evil.com).',
	'Raw HTML: <script>alert(1)</script> <img src=x onerror=alert(1)>',
	'',
	'- item one with **strong**',
	'* item two',
	'',
	'1. step one',
	'2. step two',
	'',
	'> quoted line',
	'',
	'---',
	'',
	'```js',
	'const x = "**not bold**";',
	'console.log(x);',
	'```',
].join('\n');

const tree = ReleaseNotes({ notes: sample });
assert.equal(tree.type, 'div');
assert.equal(tree.props.className, 'fs-report fs-md');

// 标题映射
assert.equal(textOf(byType(tree, 'h3')[0]), 'Release v1.2.3');
assert.equal(textOf(byType(tree, 'h4')[0]), 'Highlights');
assert.equal(textOf(byType(tree, 'h5')[0]), 'Details');

// 段落与行内样式
const strongTexts = byType(tree, 'strong').map(textOf);
assert(strongTexts.includes('bold'), '应渲染 **bold**');
assert(strongTexts.includes('under'), '应渲染 __under__');
assert(strongTexts.includes('both'), '应渲染 ***both***');
assert(strongTexts.includes('strong'), '列表项内应支持加粗');

const emTexts = byType(tree, 'em').map(textOf);
assert(emTexts.includes('italic'), '应渲染 *italic*');
assert(emTexts.includes('both'), '应渲染 ***both*** 的斜体');
assert(!emTexts.some((t) => t.includes('case')), 'snake_case_name 不应被误拆成斜体');

assert.deepEqual(byType(tree, 'del').map(textOf), ['old']);
const codeTexts = byType(tree, 'code').map(textOf);
assert(codeTexts.includes('inline_code'), '应渲染行内代码');

// 列表 / 引用 / 分隔线 / fenced code
const uls = byType(tree, 'ul');
const ols = byType(tree, 'ol');
assert.equal(uls.length, 1);
assert.equal(byType(uls[0], 'li').length, 2);
assert.equal(ols.length, 1);
assert.equal(byType(ols[0], 'li').length, 2);
assert.equal(byType(tree, 'blockquote').length, 1);
assert.equal(byType(tree, 'hr').length, 1);
const pres = byType(tree, 'pre');
assert.equal(pres.length, 1);
assert.equal(pres[0].props.className, 'fs-md-code');
assert.equal(textOf(pres[0]), 'const x = "**not bold**";\nconsole.log(x);');

// 链接安全属性与危险协议过滤
const links = byType(tree, 'a');
assert.equal(links.length, 2, `只应渲染 2 个安全 http(s) 链接，实际 ${links.length}`);
for (const a of links) {
	assert.match(a.props.href, /^https?:\/\//);
	assert.equal(a.props.target, '_blank');
	assert.equal(a.props.rel, 'noopener noreferrer');
}
assert.equal(textOf(links[0]), 'Docs');
assert.equal(links[0].props.href, 'https://example.com/docs');
assert.equal(textOf(links[1]), 'https://github.com/org/repo');

// 原始 HTML 标签不得变成元素节点，只能作为转义文本出现
assert.equal(byType(tree, 'script').length, 0);
assert.equal(byType(tree, 'img').length, 0);
assert(textOf(tree).includes('<script>alert(1)</script>'), '原始 script 标签应以纯文本保留');
assert(textOf(tree).includes('[click](javascript:alert(1))'), 'javascript: 链接应退化为纯文本');

console.log('✓ ReleaseNotes 安全 Markdown 渲染：块级/行内结构、链接安全属性与 XSS 防护通过');
