// 回归测试：
// 1. 顶部两级导航滚动吸顶与 DSH 标题栏安全区（--dsh-frame-top-clearance）保留
// 2. 版本更新说明按需加载 client.markdown.js 分块，旧宿主无 require.async / 加载失败时安全回退纯文本
// 3. 安全 Markdown 渲染：DOM 结构、无 innerHTML、http(s) 链接安全属性与 4 项已知缺陷回归
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const mdSrc = readFileSync(new URL('../lib/client.markdown.js', import.meta.url), 'utf8');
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

// ── ② 源码安全检查：禁止 innerHTML / dangerouslySetInnerHTML，校验分块接线 ──
{
	for (const [label, src] of [['lib/client.js', clientSrc], ['lib/client.markdown.js', mdSrc]]) {
		assert.doesNotMatch(src, /dangerouslySetInnerHTML/, `${label} 禁止使用 dangerouslySetInnerHTML`);
		assert.doesNotMatch(src, /\.innerHTML\s*=/, `${label} 禁止写入 innerHTML`);
	}
	assert.match(
		clientSrc,
		/data\.notes \? h\(ChunkTab, \{ file: "client\.markdown\.js", pick: \(m\) => m\.ReleaseNotesPane, notes: data\.notes, fallback: h\("pre", \{ className: "fs-report" \}, data\.notes\) \}\)/,
		'UpdateBar 必须通过 ChunkTab 按需加载 client.markdown.js 并提供纯文本回退'
	);
}

// ── ③ 旧宿主无 require.async / 分块加载失败时 ChunkTab 回退到纯文本；加载成功后渲染 Markdown ──
{
	function makeChunkTabRuntime(requireAsync) {
		const states = [];
		const effects = [];
		let si = 0;
		const react = {
			createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
			Component: class {},
			useState(init) {
				const idx = si++;
				if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
				return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
			},
			useCallback(fn) { return fn; },
			useEffect(fn) { effects.push(fn); },
		};
		const req = (name) => { assert.equal(name, 'react'); return react; };
		if (requireAsync !== undefined) req.async = requireAsync;
		const instrumented = clientSrc.replace('exports.apply = apply;', 'exports.__chunkTest = { ChunkTab }; exports.apply = apply;');
		let factory;
		vm.runInNewContext(instrumented, { window: { __ModuleLoader__: { load: ({ factory: f }) => { factory = f; } } }, URL, console });
		const { ChunkTab } = factory(req).__chunkTest;
		const render = (props) => { si = 0; effects.length = 0; return ChunkTab(props); };
		const flushEffects = () => { while (effects.length > 0) effects.shift()(); };
		return { react, render, flushEffects };
	}

	const fallbackNode = { type: 'pre', props: { className: 'fs-report' }, children: ['plain notes'] };

	// 旧宿主无 require.async
	const oldHost = makeChunkTabRuntime(undefined);
	assert.equal(oldHost.render({ file: 'client.markdown.js', pick: (m) => m.ReleaseNotesPane, notes: 'plain notes', fallback: fallbackNode }), fallbackNode);
	oldHost.flushEffects();
	assert.equal(oldHost.render({ file: 'client.markdown.js', pick: (m) => m.ReleaseNotesPane, notes: 'plain notes', fallback: fallbackNode }), fallbackNode);

	// require.async 同步抛错
	const throwingHost = makeChunkTabRuntime(() => { throw Error('chunk unavailable'); });
	assert.equal(throwingHost.render({ file: 'client.markdown.js', pick: (m) => m.ReleaseNotesPane, notes: 'plain notes', fallback: fallbackNode }), fallbackNode);
	assert.doesNotThrow(() => throwingHost.flushEffects());
	assert.equal(throwingHost.render({ file: 'client.markdown.js', pick: (m) => m.ReleaseNotesPane, notes: 'plain notes', fallback: fallbackNode }), fallbackNode);

	// require.async 拒绝
	const failingHost = makeChunkTabRuntime(() => Promise.reject(new Error('network error')));
	assert.equal(failingHost.render({ file: 'client.markdown.js', pick: (m) => m.ReleaseNotesPane, notes: 'plain notes', fallback: fallbackNode }), fallbackNode);
	failingHost.flushEffects();
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(failingHost.render({ file: 'client.markdown.js', pick: (m) => m.ReleaseNotesPane, notes: 'plain notes', fallback: fallbackNode }), fallbackNode);

	// require.async 成功
	const mdStub = { ReleaseNotesPane: function StubPane() {} };
	const okHost = makeChunkTabRuntime(() => Promise.resolve(mdStub));
	assert.equal(okHost.render({ file: 'client.markdown.js', pick: (m) => m.ReleaseNotesPane, notes: '# Hi', fallback: fallbackNode }), fallbackNode);
	okHost.flushEffects();
	await Promise.resolve();
	const loaded = okHost.render({ file: 'client.markdown.js', pick: (m) => m.ReleaseNotesPane, notes: '# Hi', fallback: fallbackNode });
	assert.equal(loaded.type, mdStub.ReleaseNotesPane);
	assert.equal(loaded.props.notes, '# Hi');
	console.log('✓ ChunkTab 按需加载与旧宿主无 require.async / 加载失败纯文本回退通过');
}

// ── ④ 加载真实 lib/client.markdown.js 测试 ReleaseNotes / safeMdUrl 输出树 ──
const react = {
	createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
	Component: class {},
};
let mdSpec;
vm.runInNewContext(mdSrc, { window: { __ModuleLoader__: { load: (spec) => { mdSpec = spec; } } }, URL, console });
assert.equal(mdSpec.chunk, 'client.markdown.js');
const mdMod = mdSpec.factory((name) => { assert.equal(name, 'react'); return react; });
const { safeMdUrl, ReleaseNotes, ReleaseNotesPane } = mdMod;
assert.equal(typeof ReleaseNotesPane, 'function');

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

const tree = ReleaseNotesPane({ notes: sample });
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
assert.equal(ols[0].props.start, undefined, '从 1 开始的有序列表不应显式设置 start');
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

// ── ⑤ 四项审查复现缺陷回归 ──
// 缺陷 1：[Doc](https://example.com/a_(b)) 不得截断 href 或多出 ')'
{
	const t = ReleaseNotes({ notes: 'See [Doc](https://example.com/a_(b)) and [Wiki](https://en.wikipedia.org/wiki/Foo_(bar_(baz))) and (https://example.com/x_(y)).' });
	const as = byType(t, 'a');
	assert.equal(as.length, 3);
	assert.equal(textOf(as[0]), 'Doc');
	assert.equal(as[0].props.href, 'https://example.com/a_(b)');
	assert.equal(textOf(as[1]), 'Wiki');
	assert.equal(as[1].props.href, 'https://en.wikipedia.org/wiki/Foo_(bar_(baz))');
	assert.equal(textOf(as[2]), 'https://example.com/x_(y)');
	assert.equal(as[2].props.href, 'https://example.com/x_(y)');
	assert.equal(textOf(t), 'See Doc and Wiki and (https://example.com/x_(y)).', '不应残留多余的右括号');
}

// 缺陷 2：[https://example.com](https://example.org) 不得生成嵌套 <a>
{
	const t = ReleaseNotes({ notes: '[https://example.com](https://example.org) and [**https://a.example**](https://b.example) and [https://c.example/a*b*c](https://d.example)' });
	const as = byType(t, 'a');
	assert.equal(as.length, 3, `不应生成嵌套 <a>，实际 ${as.length}`);
	for (const a of as) {
		assert.equal(byType(a.children, 'a').length, 0, '<a> 子树内禁止再出现 <a>');
	}
	assert.equal(as[0].props.href, 'https://example.org/');
	assert.equal(textOf(as[0]), 'https://example.com');
	assert.equal(as[1].props.href, 'https://b.example/');
	assert.equal(byType(as[1], 'strong').map(textOf)[0], 'https://a.example');
	assert.equal(as[2].props.href, 'https://d.example/');
	assert.equal(textOf(as[2]), 'https://c.example/a*b*c');
	assert.equal(byType(as[2], 'em').length, 0, '链接标签内裸 URL 不应被拆成斜体');
}

// 缺陷 3：段落后缩进两空格的 ~~~js 围栏必须作为块边界，代码内 **x** 不得解析为粗体
{
	const t = ReleaseNotes({ notes: 'intro paragraph\n  ~~~js\nconst s = "**x**";\n  ~~~\nafter paragraph\n  ```js\nconst y = "**y**";\n  ```' });
	const ps = byType(t, 'p');
	const pres2 = byType(t, 'pre');
	assert.equal(ps.length, 2);
	assert.equal(textOf(ps[0]), 'intro paragraph');
	assert.equal(textOf(ps[1]), 'after paragraph');
	assert.equal(pres2.length, 2);
	assert.equal(textOf(pres2[0]), 'const s = "**x**";');
	assert.equal(textOf(pres2[1]), 'const y = "**y**";');
	assert.equal(byType(t, 'strong').length, 0, '围栏代码内的 **x** / **y** 不得解析为 <strong>');

	// 反引号行内代码 ```code``` 不得被误判为未闭合围栏
	const inlineFence = ReleaseNotes({ notes: 'before\n```inline``` and **real**' });
	assert.equal(byType(inlineFence, 'pre').length, 0);
	assert.deepEqual(byType(inlineFence, 'strong').map(textOf), ['real']);
}

// 缺陷 4：3. restart / 4. run 的 <ol> 必须带 start=3
{
	const t = ReleaseNotes({ notes: '3. restart\n4. run\n\n0. zero\n1. one' });
	const lists = byType(t, 'ol');
	assert.equal(lists.length, 2);
	assert.equal(lists[0].props.start, 3, '3. restart 起始的 <ol> 必须有 start=3');
	assert.deepEqual(byType(lists[0], 'li').map(textOf), ['restart', 'run']);
	assert.equal(lists[1].props.start, 0, '0. zero 起始的 <ol> 必须有 start=0');
	assert.deepEqual(byType(lists[1], 'li').map(textOf), ['zero', 'one']);
}

console.log('✓ ReleaseNotes 安全 Markdown 渲染：块级/行内结构、链接安全属性、XSS 防护与 4 项回归全部通过');
