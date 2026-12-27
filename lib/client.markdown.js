/**
 * dsh-fish-soul — 版本更新说明安全 Markdown 渲染分块（client.markdown.js）
 *
 * 主面板 client.js 通过 ChunkTab 按需加载（require.async("./client.markdown.js")）；
 * 旧宿主不支持 require.async 或分块加载失败时，UpdateBar 会回退到纯文本 <pre className="fs-report">。
 * 全程只产出 React 元素节点，不注入原始 HTML。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.markdown.js",
	factory: (require) => {
		const react = require("react");
		const h = react.createElement;

		// 只放行 http(s) 协议且拒绝控制字符与反斜杠，避免 javascript: / data: / //evil.com 注入。
		function safeMdUrl(raw) {
			const s = String(raw ?? "").trim();
			if (!/^https?:\/\//i.test(s) || /[\u0000-\u001f\u007f\\]/.test(s)) return null;
			try {
				const u = new URL(s);
				return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
			} catch {
				return null;
			}
		}

		// 解析 `[label](url)`，支持目标 URL 内嵌套平衡圆括号（如 `https://example.com/a_(b)`）。
		function parseMdLink(src, start) {
			if (src[start] !== "[") return null;
			let i = start + 1;
			let bracketDepth = 0;
			while (i < src.length) {
				const ch = src[i];
				if (ch === "`") {
					let ticks = 1;
					while (src[i + ticks] === "`") ticks++;
					const close = src.indexOf("`".repeat(ticks), i + ticks);
					i = close !== -1 ? close + ticks : i + ticks;
					continue;
				}
				if (ch === "\\") { i += 2; continue; }
				if (ch === "[") { bracketDepth++; i++; continue; }
				if (ch === "]") {
					if (bracketDepth === 0) break;
					bracketDepth--;
					i++;
					continue;
				}
				i++;
			}
			if (i >= src.length || src[i] !== "]" || src[i + 1] !== "(") return null;
			const label = src.slice(start + 1, i);
			if (label.length === 0) return null;
			const destStart = i + 2;
			let j = destStart;
			let parenDepth = 0;
			while (j < src.length) {
				const ch = src[j];
				if (/\s/.test(ch)) return null;
				if (ch === "(") { parenDepth++; j++; continue; }
				if (ch === ")") {
					if (parenDepth === 0) {
						const url = src.slice(destStart, j);
						return url.length > 0 ? { label, url, end: j + 1 } : null;
					}
					parenDepth--;
					j++;
					continue;
				}
				j++;
			}
			return null;
		}

		// 扫描裸 http(s) URL，保留 URL 内平衡圆括号，剥离末尾未配对的 `)` 与标点。
		function scanBareUrl(src, start) {
			const m = /^https?:\/\//i.exec(src.slice(start));
			if (!m) return null;
			let j = start + m[0].length;
			let open = 0;
			let close = 0;
			while (j < src.length) {
				const ch = src[j];
				if (/[\s<>]/.test(ch)) break;
				if (ch === "(") { open++; j++; continue; }
				if (ch === ")") {
					if (close >= open) break;
					close++;
					j++;
					continue;
				}
				j++;
			}
			const raw = src.slice(start, j);
			const stripped = raw.replace(/[.,;:!?]+$/, "");
			if (stripped.length <= m[0].length) return null;
			const tail = raw.slice(stripped.length);
			return { raw: stripped, tail, end: start + stripped.length + tail.length };
		}

		const MD_INLINE_TOKEN_RE = /(`+)([\s\S]+?)\1|\[|\*\*\*([^\n]+?)\*\*\*|\*\*([^\n]+?)\*\*|__([^\n]+?)__|~~([^\n]+?)~~|\*([^*\n]+)\*|(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])|https?:\/\//gu;

		function renderInlineMd(text, keyPrefix, depth = 0, inLink = false) {
			const src = String(text ?? "");
			if (depth > 4 || src === "") return src;
			const out = [];
			let last = 0;
			let idx = 0;
			let m;
			const re = new RegExp(MD_INLINE_TOKEN_RE.source, MD_INLINE_TOKEN_RE.flags);
			while ((m = re.exec(src)) !== null) {
				if (m[0] === "[") {
					if (inLink) continue;
					const link = parseMdLink(src, m.index);
					if (!link) continue;
					if (m.index > last) out.push(src.slice(last, m.index));
					const k = `${keyPrefix}-${idx++}`;
					const href = safeMdUrl(link.url);
					out.push(href
						? h("a", { key: k, href, target: "_blank", rel: "noopener noreferrer" }, renderInlineMd(link.label, k, depth + 1, true))
						: src.slice(m.index, link.end));
					re.lastIndex = last = link.end;
					continue;
				}
				if (/^https?:\/\//i.test(m[0])) {
					const bare = scanBareUrl(src, m.index);
					if (!bare) continue;
					if (m.index > last) out.push(src.slice(last, m.index));
					if (inLink) {
						out.push(src.slice(m.index, bare.end));
					} else {
						const k = `${keyPrefix}-${idx++}`;
						const href = safeMdUrl(bare.raw);
						out.push(href ? h("a", { key: k, href, target: "_blank", rel: "noopener noreferrer" }, bare.raw) : bare.raw);
						if (bare.tail) out.push(bare.tail);
					}
					re.lastIndex = last = bare.end;
					continue;
				}
				if (m.index > last) out.push(src.slice(last, m.index));
				const k = `${keyPrefix}-${idx++}`;
				if (m[2] !== undefined) out.push(h("code", { key: k, className: "fs-md-inline-code" }, m[2]));
				else if (m[3] !== undefined) out.push(h("strong", { key: k }, h("em", null, renderInlineMd(m[3], k, depth + 1, inLink))));
				else if (m[4] !== undefined || m[5] !== undefined) out.push(h("strong", { key: k }, renderInlineMd(m[4] ?? m[5], k, depth + 1, inLink)));
				else if (m[6] !== undefined) out.push(h("del", { key: k }, renderInlineMd(m[6], k, depth + 1, inLink)));
				else if (m[7] !== undefined || m[8] !== undefined) out.push(h("em", { key: k }, renderInlineMd(m[7] ?? m[8], k, depth + 1, inLink)));
				last = m.index + m[0].length;
			}
			if (last < src.length) out.push(src.slice(last));
			return out.length === 0 ? src : out;
		}

		// 块级匹配与 isBlockStart 共享同一组规则，避免段落中断判定与解析分支漂移。
		const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
		const HEADING_RE = /^(#{1,6})\s+(.*)$/;
		const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
		const QUOTE_RE = /^\s*>\s?/;
		const UL_RE = /^\s*[-*+]\s+(.*)$/;
		const OL_RE = /^\s*(\d+)[.)]\s+(.*)$/;

		function matchFenceOpen(line) {
			const m = FENCE_OPEN_RE.exec(line);
			if (!m) return null;
			const mark = m[1];
			// 反引号围栏的 info string 不能包含反引号，避免行内 ```code``` 被误判为未闭合围栏。
			if (mark[0] === "`" && line.slice(m[0].length).includes("`")) return null;
			return mark;
		}

		function isBlockStart(line) {
			return matchFenceOpen(line) !== null
				|| HEADING_RE.test(line)
				|| UL_RE.test(line)
				|| OL_RE.test(line)
				|| QUOTE_RE.test(line)
				|| HR_RE.test(line);
		}

		function ReleaseNotes({ notes }) {
			const lines = String(notes ?? "").replace(/\r\n?/g, "\n").split("\n");
			const blocks = [];
			let i = 0;
			let bk = 0;
			while (i < lines.length) {
				const line = lines[i];
				const k = `md-${bk++}`;
				if (/^\s*$/.test(line)) { i++; continue; }
				const mark = matchFenceOpen(line);
				if (mark) {
					const closeRe = new RegExp(`^\\s*${mark[0]}{${mark.length},}\\s*$`);
					const code = [];
					i++;
					while (i < lines.length && !closeRe.test(lines[i])) code.push(lines[i++]);
					if (i < lines.length) i++;
					blocks.push(h("pre", { key: k, className: "fs-md-code" }, h("code", null, code.join("\n"))));
					continue;
				}
				const heading = HEADING_RE.exec(line);
				if (heading) {
					const lvl = heading[1].length;
					const tag = `h${Math.min(6, lvl + 2)}`;
					blocks.push(h(tag, { key: k, className: `fs-md-h fs-md-h${lvl}` }, renderInlineMd(heading[2].replace(/\s+#+\s*$/, ""), k)));
					i++;
					continue;
				}
				if (HR_RE.test(line)) {
					blocks.push(h("hr", { key: k, className: "fs-md-hr" }));
					i++;
					continue;
				}
				if (QUOTE_RE.test(line)) {
					const q = [];
					while (i < lines.length && QUOTE_RE.test(lines[i])) q.push(lines[i++].replace(QUOTE_RE, ""));
					blocks.push(h("blockquote", { key: k, className: "fs-md-quote" }, q.flatMap((t, j) => (j ? [h("br", { key: `${k}-b${j}` }), renderInlineMd(t, `${k}-${j}`)] : [renderInlineMd(t, `${k}-${j}`)]))));
					continue;
				}
				const ul = UL_RE.exec(line);
				const ol = ul ? null : OL_RE.exec(line);
				if (ul || ol) {
					const re = ul ? UL_RE : OL_RE;
					const items = [];
					while (i < lines.length) {
						const lm = re.exec(lines[i]);
						if (!lm) break;
						items.push(h("li", { key: `${k}-${items.length}` }, renderInlineMd(ul ? lm[1] : lm[2], `${k}-${items.length}`)));
						i++;
					}
					const startNum = ol ? Number(ol[1]) : 1;
					const props = ul
						? { key: k, className: "fs-md-ul" }
						: startNum !== 1
							? { key: k, className: "fs-md-ol", start: startNum }
							: { key: k, className: "fs-md-ol" };
					blocks.push(h(ul ? "ul" : "ol", props, items));
					continue;
				}
				const p = [];
				while (i < lines.length && !/^\s*$/.test(lines[i]) && (p.length === 0 || !isBlockStart(lines[i]))) p.push(lines[i++]);
				blocks.push(h("p", { key: k, className: "fs-md-p" }, p.flatMap((t, j) => (j ? [h("br", { key: `${k}-b${j}` }), renderInlineMd(t, `${k}-${j}`)] : [renderInlineMd(t, `${k}-${j}`)]))));
			}
			return h("div", { className: "fs-report fs-md" }, blocks);
		}

		function ReleaseNotesPane({ notes }) {
			return ReleaseNotes({ notes });
		}

		return { ReleaseNotesPane, ReleaseNotes, renderInlineMd, safeMdUrl };
	}
});
