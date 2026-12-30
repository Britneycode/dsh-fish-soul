#!/usr/bin/env node
/**
 * panel-ui-check.mjs —— 零依赖无头 Chromium 面板渲染与截图自检脚本（按需手动运行，不进 npm test）。
 *
 * 为什么要有（2026-12-30）：
 *   `test/client-panels.mjs` 只在 vm 假 React 里测虚拟节点结构，无法暴露真实浏览器中的
 *   CSS 令牌失配、窄屏吸顶错位或运行时 DOM 渲染异常。本脚本复用仓库自带 `lib/browsers.js`
 *   发现本机 Chrome/Edge，拉起本地假 API 加载真实 `lib/client.js` 与 `lib/panel.css`，
 *   验证零运行时异常并输出暗/亮主题与窄/宽屏 PNG 截图供视觉检查。
 *
 * 用法：
 *   node scripts/panel-ui-check.mjs [--out <dir>]
 *   npm run verify:panel-ui
 */
import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { detectBrowsers } from '../lib/browsers.js';

const execFileAsync = promisify(execFile);
const ROOT = join(import.meta.dirname, '..');

/**
 * 生成加载真实 `lib/client.js` 与 `lib/panel.css` 的最小浏览器测试页 HTML。
 * 内置轻量 DOM 渲染器，零外部依赖即可在真实 Chromium 中渲染主面板 / 设置页并捕获运行时错误。
 *
 * @param {{ theme?: 'dark' | 'light', mode?: 'main' | 'settings' }} [opts]
 * @returns {string}
 */
export function buildHarnessHtml({ theme = 'dark', mode = 'main' } = {}) {
	const darkAttr = theme === 'dark' ? ' data-ds-dark-theme="1"' : '';
	return `<!doctype html>
<html lang="zh-CN" data-ds-theme-source="harness">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>fish-soul panel check (${theme}/${mode})</title>
<link rel="stylesheet" href="/panel.css">
<style>
  html,body,#root{margin:0;padding:0;height:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:${theme === 'dark' ? '#151412' : '#ffffff'};color:${theme === 'dark' ? '#efeae1' : '#22201d'};}
</style>
</head>
<body${darkAttr}>
<div id="root"></div>
<script>
(() => {
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.message || e.error || e)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason || e)));

  // 最小同步 React 兼容层：支持 createElement / Component / 常用 hooks，将树渲染为真实 DOM
  let hookStates = new Map();
  let currentPath = '';
  let hookIdx = 0;
  let rerenderScheduled = false;
  let rootComp = null;

  function scheduleRender() {
    if (rerenderScheduled) return;
    rerenderScheduled = true;
    queueMicrotask(() => { rerenderScheduled = false; renderRoot(); });
  }

  function nextSlot(init) {
    const key = currentPath + '#' + (hookIdx++);
    if (!hookStates.has(key)) hookStates.set(key, typeof init === 'function' ? init() : init);
    return [key, hookStates.get(key)];
  }

  const pendingEffects = [];
  const React = {
    Fragment: Symbol('Fragment'),
    Component: class Component { constructor(props) { this.props = props; this.state = {}; } render() { return null; } },
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity) };
    },
    useState(init) {
      const [key, val] = nextSlot(init);
      const set = (next) => {
        const cur = hookStates.get(key);
        const v = typeof next === 'function' ? next(cur) : next;
        if (!Object.is(cur, v)) { hookStates.set(key, v); scheduleRender(); }
      };
      return [val, set];
    },
    useRef(init) {
      const [, ref] = nextSlot(() => ({ current: init }));
      return ref;
    },
    useMemo(fn, deps) {
      const [key, prev] = nextSlot(() => ({ deps: null, val: undefined }));
      const same = prev.deps && deps && prev.deps.length === deps.length && deps.every((d, i) => Object.is(d, prev.deps[i]));
      if (!same) { prev.deps = deps; prev.val = fn(); hookStates.set(key, prev); }
      return prev.val;
    },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps); },
    useEffect(fn, deps) {
      const [key, prev] = nextSlot(() => ({ deps: null, cleanup: null }));
      const same = prev.deps && deps && prev.deps.length === deps.length && deps.every((d, i) => Object.is(d, prev.deps[i]));
      if (!same) {
        prev.deps = deps;
        pendingEffects.push(() => {
          try { prev.cleanup?.(); } catch {}
          prev.cleanup = fn() || null;
        });
      }
    }
  };

  function toDom(node, path) {
    if (node === null || node === undefined || node === false || node === true) return document.createTextNode('');
    if (typeof node === 'string' || typeof node === 'number') return document.createTextNode(String(node));
    if (Array.isArray(node)) {
      const frag = document.createDocumentFragment();
      node.forEach((c, i) => frag.appendChild(toDom(c, path + '.' + i)));
      return frag;
    }
    if (node.type === React.Fragment) {
      const frag = document.createDocumentFragment();
      (node.children || []).forEach((c, i) => frag.appendChild(toDom(c, path + '.f' + i)));
      return frag;
    }
    if (typeof node.type === 'function') {
      const p = { ...(node.props || {}), children: node.children };
      if (node.type.prototype && node.type.prototype.isReactComponent || node.type.prototype instanceof React.Component) {
        try {
          const inst = new node.type(p);
          return toDom(inst.render(), path + '.C');
        } catch (err) {
          errors.push(String(err));
          return document.createTextNode('');
        }
      }
      const prevPath = currentPath;
      const prevIdx = hookIdx;
      currentPath = path + '/' + (node.type.name || 'fn');
      hookIdx = 0;
      let out = null;
      try { out = node.type(p); } catch (err) { errors.push(String(err)); }
      currentPath = prevPath;
      hookIdx = prevIdx;
      return toDom(out, path + '.r');
    }
    const isSvg = node.type === 'svg' || node.type === 'path' || node.type === 'circle' || node.type === 'rect' || node.type === 'line' || node.type === 'polyline';
    const el = isSvg ? document.createElementNS('http://www.w3.org/2000/svg', node.type) : document.createElement(node.type);
    for (const [k, v] of Object.entries(node.props || {})) {
      if (v === undefined || v === null || k === 'children' || k === 'key') continue;
      if (k === 'className') { el.setAttribute('class', String(v)); continue; }
      if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sv === undefined || sv === null) continue;
          if (sk.startsWith('--')) el.style.setProperty(sk, String(sv));
          else el.style[sk] = sv;
        }
        continue;
      }
      if (k === 'ref') { if (typeof v === 'function') v(el); else if (v && typeof v === 'object') v.current = el; continue; }
      if (k.startsWith('on') && typeof v === 'function') { el.addEventListener(k.slice(2).toLowerCase(), v); continue; }
      if (typeof v === 'boolean') {
        if (k.startsWith('aria-') || k.startsWith('data-')) { el.setAttribute(k, String(v)); continue; }
        if (v) el.setAttribute(k, '');
        continue;
      }
      el.setAttribute(k, String(v));
    }
    (node.children || []).forEach((c, i) => el.appendChild(toDom(c, path + '.' + i)));
    return el;
  }

  function renderRoot() {
    if (!rootComp) return;
    const mount = document.getElementById('root');
    mount.innerHTML = '';
    mount.appendChild(toDom(React.createElement(rootComp, {}), 'root'));
    while (pendingEffects.length > 0) {
      const eff = pendingEffects.shift();
      try { eff(); } catch (err) { errors.push(String(err)); }
    }
    document.documentElement.dataset.panelErrors = String(errors.length);
    if (errors.length > 0) document.documentElement.dataset.panelErrorText = errors.join(' | ');
    document.documentElement.dataset.panelReady = '1';
  }

  let registeredFactory = null;
  window.__ModuleLoader__ = {
    load(def) { if (def && def.factory) registeredFactory = def.factory; }
  };

  const script = document.createElement('script');
  script.src = '/client.js';
  script.onload = () => {
    try {
      const req = (name) => {
        if (name === 'react') return React;
        throw new Error('optional external unavailable in harness: ' + name);
      };
      req.async = () => Promise.resolve({});
      const plugin = registeredFactory(req);
      const entries = new Map();
      const ctx = {
        effect(fn) { fn(); return () => {}; },
        get() { return null; },
        slots: {
          inject(_name, cb) { cb(); return () => {}; },
          register(opts, comp) { entries.set(opts.name, comp); return () => {}; }
        }
      };
      plugin.apply(ctx);
      rootComp = entries.get(${JSON.stringify(mode === 'settings' ? 'settings.section' : 'main')}) || entries.get('settings.section');
      renderRoot();
    } catch (err) {
      errors.push(String(err));
      document.documentElement.dataset.panelErrors = String(errors.length);
      document.documentElement.dataset.panelErrorText = errors.join(' | ');
      document.documentElement.dataset.panelReady = '1';
    }
  };
  document.head.appendChild(script);
})();
</script>
</body>
</html>`;
}

function startStubServer() {
	const server = http.createServer((req, res) => {
		const u = new URL(req.url ?? '/', 'http://127.0.0.1');
		if (u.pathname === '/') {
			const theme = u.searchParams.get('theme') === 'light' ? 'light' : 'dark';
			const mode = u.searchParams.get('mode') === 'settings' ? 'settings' : 'main';
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(buildHarnessHtml({ theme, mode }));
			return;
		}
		if (u.pathname === '/panel.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(readFileSync(join(ROOT, 'lib', 'panel.css'), 'utf8'));
			return;
		}
		if (/^\/client(?:\.[\w-]+)?\.js$/.test(u.pathname)) {
			const target = join(ROOT, 'lib', u.pathname.slice(1));
			if (existsSync(target)) {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(readFileSync(target, 'utf8'));
				return;
			}
		}
		if (u.pathname.startsWith('/api/plugins/fish-soul/')) {
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			if (u.pathname.endsWith('/onboarding/state')) {
				res.end(JSON.stringify({ ok: true, dismissed: true, steps: [{ id: 'qq', title: '连接 QQ', done: true }] }));
				return;
			}
			if (u.pathname.endsWith('/update/state')) {
				res.end(JSON.stringify({ ok: true, current: '0.20.15', latest: '0.20.15', hasUpdate: false }));
				return;
			}
			if (u.pathname.endsWith('/ext-platforms/state')) {
				res.end(JSON.stringify({ ok: true, platforms: [] }));
				return;
			}
			if (u.pathname.endsWith('/retrieval/state')) {
				res.end(JSON.stringify({
					ok: true,
					config: {
						enabled: true,
						baseURL: 'https://api.example.invalid/v1',
						hasApiKey: true,
						apiKeyMasked: 'sk-••••••1234',
						model: 'text-embedding-3-small',
						fusionMethod: 'rrf',
						channelScope: 'channel',
						topK: 5,
						tokenBudget: 1200
					},
					vecMeta: { status: 'ready', dim: 1536, lastProbeLatencyMs: 124, modelId: 'text-embedding-3-small' },
					coverage: { totalActiveCount: 320, vectorizedCount: 320 }
				}));
				return;
			}
			if (u.pathname.endsWith('/memory/state')) {
				res.end(JSON.stringify({ ok: true, autoExtract: true, idleMinutes: 15, transcriptReview: false, pending: 3, running: false, last: null }));
				return;
			}
			res.end(JSON.stringify({ ok: true, config: {}, items: [], memories: [], people: [], sessions: [], steps: [] }));
			return;
		}
		res.writeHead(404);
		res.end('not found');
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const addr = server.address();
			resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0 });
		});
	});
}

async function main() {
	const argv = process.argv.slice(2);
	const outIdx = argv.indexOf('--out');
	const outDir = outIdx >= 0 && argv[outIdx + 1]
		? argv[outIdx + 1]
		: mkdtempSync(join(tmpdir(), 'fish-soul-panel-ui-'));
	mkdirSync(outDir, { recursive: true });

	const browsers = (await detectBrowsers().catch(() => [])).filter((b) => b.path);
	if (browsers.length === 0) {
		console.error('✗ 未检测到本机 Chromium/Chrome/Edge，无法执行无头 UI 渲染检查');
		process.exit(1);
	}
	const chrome = browsers[0].path;
	const { server, port } = await startStubServer();
	const cases = [
		{ name: 'dark-desktop', url: `http://127.0.0.1:${port}/?theme=dark&mode=main`, size: '1280,820' },
		{ name: 'light-desktop', url: `http://127.0.0.1:${port}/?theme=light&mode=main`, size: '1280,820' },
		{ name: 'dark-narrow', url: `http://127.0.0.1:${port}/?theme=dark&mode=settings`, size: '640,820' }
	];
	try {
		for (const c of cases) {
			const png = join(outDir, `${c.name}.png`);
			const baseArgs = ['--headless=new', '--disable-gpu', '--no-sandbox', '--virtual-time-budget=2500', `--window-size=${c.size}`];
			const { stdout: dom } = await execFileAsync(chrome, [...baseArgs, '--dump-dom', c.url], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
			const errMatch = dom.match(/data-panel-errors="(\d+)"/);
			const errCount = errMatch ? Number(errMatch[1]) : -1;
			if (errCount !== 0 || !dom.includes('fs-nav')) {
				const errText = dom.match(/data-panel-error-text="([^"]*)"/)?.[1] ?? '未渲染出 .fs-nav';
				throw new Error(`${c.name} 渲染异常（errors=${errCount}）：${errText}`);
			}
			await execFileAsync(chrome, [...baseArgs, `--screenshot=${png}`, c.url], { timeout: 30_000 });
			const bytes = statSync(png).size;
			if (bytes < 1024) throw new Error(`${c.name} 截图体积异常偏小（${bytes}B）`);
			console.log(`✓ ${c.name}: 0 运行时错误，已输出 ${png} (${Math.round(bytes / 1024)}KB)`);
		}
		console.log(`✓ 面板无头 Chromium 渲染自检全部通过（浏览器：${browsers[0].name}）`);
	} finally {
		server.close();
	}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	await main();
}
