/**
 * dsh-fish-soul — 设置面板「记忆检视」「动态」页（client.soul.js，按需加载的包内分块）
 *
 * 主面板 client.js 用 require.async("./client.soul.js") 拿到 InspectorPane / ActivityPane；
 * api / relTime / fmtDueAt / 控件（props.ui）都由主面板传进来，分块自己不 require 主文件。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.soul.js",
	factory: (require) => {
		const react = require("react");
		const fmtClock = (ms) => {
			const d = new Date(ms);
			const p = (n) => String(n).padStart(2, "0");
			const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
			return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
		};
		const STAGES = [["stranger", "陌生人"], ["acquaintance", "认识"], ["friend", "朋友"], ["close", "很熟"]];
		const KIND = { fact: "事实", event: "事件", feeling: "感受", episode: "聊过", diary: "日记", weekly: "周记" };
		const SOURCES = [["", "所有来源"], ["chat", "聊天里记的"], ["history-import", "导入（聊天记录）"], ["import", "导入（记忆文件）"], ["manual", "主人手动加的"], ["weekly", "周记"]];
		const KIND_OPTIONS = [["", "所有类型"], ...Object.entries(KIND).filter(([k]) => k !== "weekly" && k !== "diary")];
		const SOURCE_VALUES = SOURCES.map(([v]) => v);
		const KIND_VALUES = KIND_OPTIONS.map(([v]) => v);
		// ── 记忆筛选条件记忆（#405）──
		// 存在本机浏览器 localStorage：离开设置页再回来，筛的人 / 词 / 来源 / 类型 / 日期 / 第几页都还在。
		// 写侧夹范围（脏页码 / 超长查询串），读侧逐字段容错（存坏了就回落默认值，不白屏）。
		const FILTER_STATE_VERSION = 1;
		const FILTER_TEXT_MAX = 200;
		const FILTER_PAGE_MAX = 999;
		let filterCache = null;
		const filterKeyOf = (key) => (typeof key === "string" && key ? key : "");
		const cleanFilterState = (raw) => {
			const obj = raw && typeof raw === "object" ? raw : {};
			const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
			const day = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "");
			const num = Number(obj.page);
			const page = Number.isFinite(num) ? Math.min(Math.max(Math.floor(num), 0), FILTER_PAGE_MAX) : 0;
			return {
				owner: text(obj.owner, 64) || "all",
				q: text(obj.q, FILTER_TEXT_MAX),
				source: SOURCE_VALUES.includes(obj.source) ? obj.source : "",
				kind: KIND_VALUES.includes(obj.kind) ? obj.kind : "",
				from: day(obj.from),
				to: day(obj.to),
				page
			};
		};
		const readFilterState = (key) => {
			const k = filterKeyOf(key);
			if (!k) return null;
			let raw = null;
			try { raw = window.localStorage.getItem(k); } catch { raw = null; }
			if (filterCache && filterCache.key === k && filterCache.raw === raw) return filterCache.parsed;
			let parsed = null;
			if (raw) {
				try {
					const obj = JSON.parse(raw);
					if (obj && typeof obj === "object" && obj.v === FILTER_STATE_VERSION) parsed = obj;
				} catch { parsed = null; }
			}
			filterCache = { key: k, raw, parsed };
			return parsed;
		};
		const writeFilterState = (key, state) => {
			const k = filterKeyOf(key);
			if (!k) return;
			const clean = cleanFilterState(state);
			filterCache = null;
			try { window.localStorage.setItem(k, JSON.stringify({ ...clean, v: FILTER_STATE_VERSION })); } catch { /* 存不下就算了 */ }
		};
		const stageLabel = (v) => STAGES.find(([k]) => k === v)?.[1] ?? v ?? "";
		const fmtDay = (ms) => (typeof ms === "number" && Number.isFinite(ms) ? `${new Date(ms).getFullYear()}-${String(new Date(ms).getMonth() + 1).padStart(2, "0")}-${String(new Date(ms).getDate()).padStart(2, "0")}` : "--");
		const fmtSnapshotName = (file) => {
			const m = /^memory-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-([a-f0-9]+)\.db\.gz$/.exec(String(file ?? ""));
			return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]} · ${m[7]}` : String(file ?? "");
		};
		const scrollPageTop = (node) => {
			const el = node?.closest?.(".fs-page-scroll") ?? (typeof document !== "undefined" ? document.querySelector?.(".fs-page-scroll") : null);
			if (el && typeof el.scrollTop === "number") el.scrollTop = 0;
		};
		const renderLoading = (ui, variant = "group", rows = 4) => (
			typeof ui.Skeleton === "function"
				? ui.Skeleton({ variant, rows })
				: typeof ui.Empty === "function"
					? ui.Empty(typeof ui.Dot === "function" ? ui.Dot("ongoing") : "加载中…")
					: null
		);
		const renderEmpty = (ui, spec, fallbackText) => {
			if (typeof ui.Empty !== "function") return null;
			return typeof ui.Skeleton === "function" ? ui.Empty(spec) : ui.Empty(fallbackText ?? spec?.title ?? "");
		};
		const renderNotice = (ui, props) => {
			if (typeof ui.Notice === "function") return ui.Notice(props);
			const { h, Button } = ui;
			const { title, desc, tone = "error", action, onRetry, retryLabel = "重试", className, style } = props ?? {};
			const actions = [];
			if (action) for (const a of Array.isArray(action) ? action : [action]) if (a) actions.push(a);
			if (onRetry && typeof Button === "function") actions.push(Button({ key: "__retry__", onClick: onRetry }, retryLabel));
			return h("div", { className: className ? `fs-notice ${className}` : "fs-notice", "data-tone": tone, role: tone === "error" ? "alert" : "status", style },
				title ? h("b", null, title) : null,
				desc ? h("span", null, desc) : null,
				actions.length > 0 ? h("div", { className: "fs-notice-actions" }, ...actions) : null);
		};
		const renderError = (ui, title, err, onRetry) => renderNotice(ui, { title, desc: err || undefined, tone: "error", onRetry });
		const renderFold = (ui, props, ...kids) => {
			if (typeof ui.Fold === "function") return ui.Fold(props, ...kids);
			const { h } = ui;
			const { title, summary, defaultOpen = false, className } = props ?? {};
			return h("details", { className: className ? `fs-fold ${className}` : "fs-fold", open: defaultOpen || undefined },
				h("summary", { className: "fs-fold-head" },
					h("span", { className: "fs-fold-title" }, title),
					summary ? h("span", { className: "fs-fold-meta" }, summary) : null),
				h("div", { className: "fs-fold-body" }, ...kids));
		};
		const runUndoable = (ui, notify, opts) => {
			if (typeof ui.undoable === "function") {
				ui.undoable(notify, opts);
				return;
			}
			opts?.apply?.();
			Promise.resolve().then(() => opts?.commit?.()).then((res) => {
				if (res && res.ok === false) {
					opts?.undo?.();
					opts?.onError?.(res);
					notify?.(res.error ?? "操作失败", { tone: "error" });
				}
			}, (err) => {
				opts?.undo?.();
				opts?.onError?.(err);
				notify?.(String(err instanceof Error ? err.message : err) || "操作失败", { tone: "error" });
			});
		};
		const wrapPollData = (r, path) => {
			if (!r || typeof r !== "object") return r;
			const out = Array.isArray(r) ? [...r] : { ...r };
			Object.defineProperty(out, "__pollPath", { value: path, enumerable: false });
			return out;
		};

		function usePoll(api, path, ms, enabled = true, startVisibleInterval) {
			const [state, setState] = react.useState(null);
			const load = react.useCallback(async (guard) => {
				if (!enabled) return null;
				const r = await api("GET", path);
				if (guard && !guard()) return null;
				if (r?.ok !== false) {
					const wrapped = wrapPollData(r, path);
					setState(wrapped);
					return wrapped;
				}
				setState((prev) => (prev && !prev.__pollError && prev.__pollPath === path ? prev : { __pollError: r?.error ?? "读取失败", __pollPath: path }));
				return null;
			}, [api, path, enabled]);
			react.useEffect(() => {
				if (!enabled) return undefined;
				let alive = true;
				const run = () => load(() => alive);
				if (!ms) {
					run();
					return () => { alive = false; };
				}
				const startPoll = startVisibleInterval ?? ((fn, delay, o) => {
					if (o?.runNow) fn();
					const t = delay > 0 ? setInterval(fn, delay) : null;
					return () => { if (t !== null) clearInterval(t); };
				});
				const stop = startPoll(run, ms, { runNow: true });
				return () => { alive = false; stop(); };
			}, [load, ms, enabled, startVisibleInterval]);
			const err = state?.__pollError ?? "";
			const data = state && !state.__pollError ? state : null;
			const refetching = Boolean(enabled && data && data.__pollPath && data.__pollPath !== path);
			return [data, () => load(), err, refetching];
		}

		// ── 一条记忆：点笔改，改内容 = 新写一条、旧的留档 ──
		function MemoryItem({ m, ui, api, notify, refresh, curGen, selectable, selected, onSelect }) {
			const { h, Tag, Dot, IconButton, Input, Area, Num, Select, Button } = ui;
			const [edit, setEdit] = react.useState(null);
			const [sources, setSources] = react.useState(null);
			const [leaving, setLeaving] = react.useState(false);
			const [lockedOpt, setLockedOpt] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const leaveTimerRef = react.useRef(null);
			const mountedRef = react.useRef(true);
			const cardRef = react.useRef(null);
			const wasEditingRef = react.useRef(false);
			react.useEffect(() => () => {
				mountedRef.current = false;
				if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
			}, []);
			react.useEffect(() => { setLockedOpt(null); }, [m.importanceLocked]);
			react.useEffect(() => {
				if (edit !== null) {
					wasEditingRef.current = true;
				} else if (wasEditingRef.current) {
					wasEditingRef.current = false;
					const root = cardRef.current;
					const btn = root?.querySelector?.("[data-fs-edit-trigger]") ?? root?.querySelector?.('button[aria-label^="修改 "]');
					btn?.focus?.();
				}
			}, [edit]);
			const isLocked = lockedOpt !== null ? lockedOpt : m.importanceLocked === true;
			const imp = m.importance ?? 1;
			const vec = m.vecGenerationId == null ? ["idle", "待向量化"] : m.vecGenerationId === curGen ? ["done", "已向量化"] : ["warning", "向量过期"];
			const origin = `出处：${m.source ?? ""}${m.evidence ? ` · ${m.evidence}` : ""}`;
			async function restore(id) {
				if (leaveTimerRef.current) { clearTimeout(leaveTimerRef.current); leaveTimerRef.current = null; }
				if (mountedRef.current) { setLeaving(false); setBusy(false); }
				const r = await api("POST", "/inspector/memory-restore", { id });
				if (r?.ok) { notify(`已恢复 #${id}`, { tone: "success" }); refresh(); } else notify(r?.error ?? "恢复失败", { tone: "error" });
			}
			async function forget() {
				if (busy || leaving) return;
				setLeaving(true);
				setBusy(true);
				const r = await api("POST", "/inspector/forget", { targetType: "memory", id: m.id });
				if (!r?.ok) {
					if (mountedRef.current) { setLeaving(false); setBusy(false); }
					notify(r?.error ?? "删除失败", { tone: "error" });
					return;
				}
				notify("已放进旧记忆", { tone: "success", action: { label: "撤销", onClick: () => restore(m.id) } });
				leaveTimerRef.current = setTimeout(() => { leaveTimerRef.current = null; if (mountedRef.current) refresh(); }, 180);
			}
			async function toggleImportanceLock() {
				if (busy || leaving) return;
				const next = !isLocked;
				setLockedOpt(next);
				setBusy(true);
				try {
					const r = await api("POST", "/inspector/importance-lock", { id: m.id, locked: next });
					if (r?.ok) {
						notify(next ? "重要度已锁定" : "已允许自动提升", { tone: "success" });
						if (mountedRef.current) {
							const fresh = await refresh();
							if (mountedRef.current && fresh) setLockedOpt(null);
						}
					} else {
						if (mountedRef.current) setLockedOpt(null);
						notify(r?.error ?? "设置失败", { tone: "error" });
					}
				} finally {
					if (mountedRef.current) setBusy(false);
				}
			}
			async function save() {
				if (busy || String(edit.content).trim() === "") return;
				setBusy(true);
				const importanceChanged = Number(edit.importance) !== (m.importance ?? 1);
				const r = await api("POST", "/inspector/memory-edit", { id: m.id, content: edit.content, kind: edit.kind, sortDate: edit.sortDate || null, ...(importanceChanged ? { importance: Number(edit.importance) } : {}) });
				if (mountedRef.current) setBusy(false);
				if (r?.ok) {
					if (mountedRef.current) setEdit(null);
					notify(r.replaced ? "已改（旧的留档了）" : "已保存", { tone: "success" });
					refresh();
				} else notify(r?.error ?? "保存失败", { tone: "error" });
			}
			if (edit !== null) {
				const editKinds = Object.entries(KIND).filter(([k]) => k !== "weekly" && (k !== "diary" || edit.kind === "diary"));
				return h("div", { className: "fs-item edit", "data-flip-key": String(m.id), onKeyDown: (e) => { if (!e.defaultPrevented && !e.isComposing && !busy && e.key === "Escape") { e.preventDefault?.(); setEdit(null); } } },
					Area({ value: edit.content, rows: 2, autoFocus: true, disabled: busy, "aria-label": "记忆内容", onChange: (e) => setEdit({ ...edit, content: e.target.value }), onKeyDown: (e) => { if (e.isComposing) return; if (e.key === "Escape") { if (!busy) { e.preventDefault?.(); setEdit(null); } } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !busy && String(edit.content).trim() !== "") { e.preventDefault?.(); save(); } } }),
					h("div", { className: "fs-ctl" },
						Select({ value: edit.kind, disabled: busy, "aria-label": "类型", onChange: (e) => setEdit({ ...edit, kind: e.target.value }) },
							...editKinds.map(([k, v]) => h("option", { key: k, value: k }, v))),
						h("span", { className: "fs-unit" }, "事件日期"),
						Input({ type: "date", value: edit.sortDate, disabled: busy, "aria-label": "事件日期（留空按创建日期排序）", onChange: (e) => setEdit({ ...edit, sortDate: e.target.value }) }),
						h("span", { className: "fs-unit" }, "重要度"),
						Num({ min: 1, max: 5, value: edit.importance, disabled: busy, "aria-label": "重要度", onChange: (e) => setEdit({ ...edit, importance: e.target.value }) }),
						h("span", { className: "fs-fill-gap" }),
						Button({ variant: "ghost", disabled: busy, onClick: () => setEdit(null) }, "取消"),
						Button({ variant: "primary", onClick: save, disabled: busy || String(edit.content).trim() === "" }, busy ? "保存中…" : "保存")),
					h("span", { className: "fs-item-sub" }, origin));
			}
			return h(react.Fragment, null, h("div", { ref: cardRef, className: leaving ? "fs-item fs-mem-card fs-item-leaving" : "fs-item fs-mem-card", "data-flip-key": String(m.id) },
				h("div", { className: "fs-mem-top" },
					selectable ? h(ui.Check, { checked: selected === true, label: `选中 #${m.id}`, hideLabel: true, onChange: (v) => onSelect(m.id, v) }) : null,
					Tag(KIND[m.kind] ?? m.kind),
					h("span", { className: "fs-mem-body", title: origin }, m.content)),
				h("div", { className: "fs-mem-foot" },
					m.visibility === "private" ? Tag("私密", "warning", { title: "私聊里说的，群里不会提" }) : null,
					m.importanceAutoRecalled ? Tag("召回提升", "outline") : null,
					m.about ? Tag(`关于 ${m.aboutName ?? m.about.replace(/^user:/, "")}`, "outline") : null,
					imp >= 2 ? h("span", { role: "img", "aria-label": `重要度 ${imp}/5`, title: imp >= 3 && !m.expiresAt ? `重要度 ${imp}/5 · 不会淡忘` : `重要度 ${imp}/5` }, "★".repeat(imp)) : null,
					m.sortDate ? h("span", { title: "事件日期，仅用于列表排序" }, m.sortDate) : null,
					m.expiresAt ? Tag("到期 " + new Date(m.expiresAt - 1 + 8 * 3600_000).toJSON()?.slice(0, 10), "outline", { title: "最后有效日（UTC+8），到期后可从人物卡恢复" }) : null,
					h("span", { className: "fs-mem-source", title: origin }, m.source ?? ""),
					h("span", { className: "fs-mem-dot", title: vec[1] }, Dot(vec[0])),
					h("span", { className: "fs-mem-actions" },
						m.kind === "weekly" ? Button({ variant: "ghost", disabled: busy, onClick: async () => { if (sources) { setSources(null); return; } setBusy(true); const r = await api("GET", `/memory/weekly/sources?summaryId=${m.id}`); if (mountedRef.current) setBusy(false); if (r?.ok) { if (mountedRef.current) setSources(r.sources); } else notify(r?.error ?? "来源读取失败", { tone: "error" }); } }, sources ? "收起来源" : "查看来源") : IconButton("edit", `修改 #${m.id}`, () => setEdit({ content: m.content, importance: imp, kind: m.kind, sortDate: m.sortDate ?? "" }), { disabled: busy || leaving, "data-fs-edit-trigger": "true" }),
						IconButton("close", `删除 #${m.id}`, forget, { disabled: busy || leaving }),
						Button({ variant: "ghost", disabled: busy || leaving, "aria-pressed": isLocked, onClick: toggleImportanceLock, "aria-label": isLocked ? `解锁 #${m.id} 的重要度` : `锁定 #${m.id} 的重要度` }, isLocked ? "已锁定" : "锁定"))),
				sources ? h("div", { className: "fs-item-sub" }, sources.length === 0 ? "没有记录来源" : sources.map((x) => h("div", { key: x.id }, `#${x.id} · ${x.content}`))) : null));
		}

		// ── 人物：关系 / 称呼 / 印象 ──
		/**
		 * 旧记忆的标签：区分「记错」和「过时」。
		 *
		 * 为什么必须分开：这两种在时间线上的含义是相反的 ——
		 * 「记错」= 从来没真过（他随口编自己是医生），该从历史真相里排除；
		 * 「过时」= 曾经确实是那样（他以前住 A 区），历史查询里应该看得到。
		 * 后端 memoryView 给 invalidKind，老库这一列是 NULL，兜底成 superseded。
		 */
		const invalidLabel = (m) => m.expired ? "已到期" : (m.invalidKind === "corrected" ? "记错" : "过时");
		function PersonCard({ ownerId, ui, api, notify, onChanged }) {
			const { h, Row, Group, Input, Select, Area, Button, Tag, Muted, Item, useConfirm } = ui;
			const [confirm, confirmNode] = useConfirm();
			const [data, load, err, refetching] = usePoll(api, `/inspector/person?ownerId=${encodeURIComponent(ownerId)}`, 0, true, ui?.startVisibleInterval);
			const [form, setForm] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const busyRef = react.useRef(false);
			const resetFormFromData = react.useCallback((d) => {
				if (!d?.ok) return;
				setForm({
					ownerId: d.person.ownerId,
					displayName: d.person.displayName,
					profile: d.profile?.text ?? "",
					fields: { ...(d.profileFields ?? {}) }
				});
			}, []);
			react.useEffect(() => {
				if (data?.ok && data.person?.ownerId === ownerId && (form === null || form.ownerId !== ownerId)) {
					resetFormFromData(data);
				}
			}, [data, ownerId, form, resetFormFromData]);
			if (!data) return err ? renderError(ui, "人物读取失败", err, load) : renderLoading(ui, "hero", 5);
			if (!data.ok) return renderError(ui, "读不到这个人", data.error, load);
			const isRefetching = refetching || data.person?.ownerId !== ownerId;
			const p = data.person;
			const prof = data.profile;
			async function save(patch, okText) {
				if (busyRef.current || isRefetching) return;
				busyRef.current = true;
				setBusy(true);
				try {
					const r = await api("POST", "/inspector/person", { ownerId, ...patch });
					if (r?.ok) {
						notify(okText, { tone: "success" });
						const fresh = await load();
						if (fresh?.ok && fresh.person?.ownerId === ownerId) resetFormFromData(fresh);
						onChanged();
					} else {
						notify(r?.error ?? "保存失败", { tone: "error" });
						if (data?.ok && data.person?.ownerId === ownerId) resetFormFromData(data);
					}
				} finally {
					busyRef.current = false;
					setBusy(false);
				}
			}
			async function dream() {
				if (busyRef.current || isRefetching) return;
				busyRef.current = true;
				setBusy(true);
				try {
					const r = await api("POST", "/inspector/dream", { ownerId });
					if (r?.ok) {
						notify(r.profile ? "整理完了" : "整理完了（模型没给印象）", { tone: "success" });
						const fresh = await load();
						if (fresh?.ok && fresh.person?.ownerId === ownerId) resetFormFromData(fresh);
						onChanged();
					} else {
						notify(r?.error ?? "整理失败", { tone: "error" });
					}
				} finally {
					busyRef.current = false;
					setBusy(false);
				}
			}
			async function restore(id) {
				if (busyRef.current || isRefetching) return;
				busyRef.current = true;
				setBusy(true);
				try {
					const r = await api("POST", "/inspector/memory-restore", { id });
					if (r?.ok) {
						notify(`已恢复 #${id}`, { tone: "success" });
						await load();
						onChanged();
					} else {
						notify(r?.error ?? "恢复失败", { tone: "error" });
					}
				} finally {
					busyRef.current = false;
					setBusy(false);
				}
			}
			async function forgetAll() {
				if (busyRef.current || isRefetching) return;
				busyRef.current = true;
				setBusy(true);
				let dry;
				try {
					dry = await api("POST", "/inspector/bulk", { filter: { ownerId }, action: "forget", dryRun: true });
				} finally {
					busyRef.current = false;
					setBusy(false);
				}
				if (!dry?.ok) { notify(dry?.error ?? "操作失败", { tone: "error" }); return; }
				if (dry.matched === 0) { notify("没有要删的记忆", { tone: "info" }); return; }
				if (!(await confirm({ title: `清空 ${p.displayName} 的记忆`, description: `删掉这个人的全部 ${dry.matched} 条记忆？（能在下面「改掉 / 过时的」里恢复）`, confirmLabel: "全部删掉", danger: true }))) return;
				if (busyRef.current) return;
				busyRef.current = true;
				setBusy(true);
				try {
					const r = await api("POST", "/inspector/bulk", { filter: { ownerId }, action: "forget" });
					if (r?.ok) { notify(`已删除 ${r.changed} 条记忆`, { tone: "success" }); await load(); onChanged(); } else notify(r?.error ?? "删除失败", { tone: "error" });
				} finally {
					busyRef.current = false;
					setBusy(false);
				}
			}
			async function deletePerson() {
				if (busyRef.current || isRefetching) return;
				if (!(await confirm({ title: `删除「${p.displayName}」这张人物卡？`, description: `这个人在记忆区里的卡片会消失，\n所有记忆标为已删（可恢复）、待办丢弃、心情印象清空。\n人物卡本身不可恢复。`, confirmLabel: "删除人物卡", danger: true }))) return;
				if (busyRef.current) return;
				busyRef.current = true;
				setBusy(true);
				try {
					const r = await api("POST", "/inspector/person/delete", { ownerId });
					if (r?.ok) { notify("已删除这个人物卡", { tone: "success" }); onChanged(); } else notify(r?.error ?? "删除失败", { tone: "error" });
				} finally {
					busyRef.current = false;
					setBusy(false);
				}
			}
			const ids = [p.qqUin && `QQ ${p.qqUin}`, p.biliUid && `B站 ${p.biliUid}`, p.douyinName && `抖音 ${p.douyinName}`].filter(Boolean).join(" · ");
			const dirty = form !== null && form.profile !== (prof?.text ?? "");
			const fieldsSaved = data.profileFields ?? {};
			const lockedF = new Set(data.lockedFields ?? []);
			const legacy = prof && Object.keys(fieldsSaved).length === 0;
			const commitName = () => {
				if (!form || busyRef.current || isRefetching) return;
				const trimmed = form.displayName.trim();
				if (!trimmed) {
					setForm((f) => (f ? { ...f, displayName: p.displayName } : f));
					return;
				}
				if (trimmed !== p.displayName) save({ displayName: trimmed }, "已改名字");
				else if (form.displayName !== p.displayName) setForm((f) => (f ? { ...f, displayName: p.displayName } : f));
			};
			const saveField = (id) => {
				if (!form || busyRef.current || isRefetching) return;
				const v = (form.fields[id] ?? "").trim();
				if (v !== (fieldsSaved[id] ?? "")) save({ profileFields: { [id]: v } }, v ? "已保存（这栏记忆整理不再改）" : "已清空（交还给记忆整理）");
				else if ((form.fields[id] ?? "") !== (fieldsSaved[id] ?? "")) setForm((f) => (f ? { ...f, fields: { ...f.fields, [id]: fieldsSaved[id] ?? "" } } : f));
			};
			const mood = data.mood;
			const affinityVal = Math.max(0, Math.min(100, Number(p.affinity ?? 0)));
			const avatarText = p.canonicalId === "self" ? "她" : (p.displayName || "?").slice(0, 1);
			const lockEdits = busy || isRefetching;
			return h(react.Fragment, null,
				h("div", { className: isRefetching ? "fs-refetching" : undefined },
					h("section", { className: "fs-person-hero" },
						h("div", { className: "fs-person-hero-top" },
							h("span", { className: "fs-person-avatar", "aria-hidden": true }, avatarText),
							h("div", { className: "fs-person-hero-info" },
								h("div", { className: "fs-person-hero-name" },
									h("span", null, p.displayName),
									Tag(stageLabel(p.relationStage), "info"),
									mood ? Tag(`${mood.label}${mood.reason ? ` · ${mood.reason}` : ""}`, "outline") : null),
								h("span", { className: "fs-person-hero-meta" }, `${ids}${ids ? " · " : ""}互动 ${p.interactionCount} 次 · ${fmtDay(p.firstSeenAt)} 认识`))),
						h("div", { className: "fs-person-affinity" },
							h("span", null, "好感"),
							h("div", { className: "fs-track", role: "meter", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": p.affinity ?? 0, "aria-label": "好感" },
								h("div", { className: "fs-fill", style: { width: `${affinityVal}%` } })),
							Muted(String(Math.round(affinityVal)), { className: "fs-unit num" }))),
					Group({},
						form ? Row({ title: "名字", desc: p.nameLocked ? "手动起的，平台昵称不会再盖掉" : "她心里怎么叫这个人（群里署名也用它）" },
							p.nameLocked ? Button({ variant: "ghost", disabled: lockEdits, onClick: () => save({ displayNameManual: false }, "名字交还给平台昵称了") }, "改回自动") : null,
							Input({ value: form.displayName, disabled: lockEdits, "aria-label": "名字",
							onChange: (e) => setForm({ ...form, displayName: e.target.value }),
							onBlur: commitName,
							onKeyDown: (e) => {
								if (e.key === "Enter") { e.preventDefault?.(); commitName(); }
								else if (e.key === "Escape") setForm((f) => (f ? { ...f, displayName: p.displayName } : f));
							} })) : null,
						Row({ title: "关系", desc: p.stageLocked ? "手动定的，不随好感自动升降" : "按好感自动升降" },
							p.stageLocked && p.canonicalId !== "master" ? Button({ variant: "ghost", disabled: lockEdits, onClick: () => save({ stageLocked: false }, "关系交还给好感了") }, "改回自动") : null,
							Select({ value: p.relationStage, disabled: lockEdits, "aria-label": "关系", onChange: (e) => save({ relationStage: e.target.value }, `关系改成「${stageLabel(e.target.value)}」`) },
							...STAGES.map(([k, v]) => h("option", { key: k, value: k }, v)))),
						form ? (data.fieldDefs ?? []).map((f) => h(react.Fragment, { key: f.id }, Row({ title: f.label },
							lockedF.has(f.id) ? Tag("手写", "info", { title: "主人写的，记忆整理不改；清空就交还" }) : null,
							Input({ value: form.fields[f.id] ?? "", placeholder: "还不知道", "aria-label": f.label, disabled: lockEdits,
								onChange: (e) => setForm({ ...form, fields: { ...form.fields, [f.id]: e.target.value } }),
								onBlur: () => saveField(f.id),
								onKeyDown: (e) => {
									if (e.key === "Enter") { e.preventDefault?.(); saveField(f.id); }
									else if (e.key === "Escape") setForm((prev) => (prev ? { ...prev, fields: { ...prev.fields, [f.id]: fieldsSaved[f.id] ?? "" } } : prev));
								} })))) : null,
						form && !legacy ? Row({ title: "印象", meta: prof ? `${prof.by === "user" ? "改过" : "记忆整理"} · ${fmtDay(prof.updatedAt)}` : undefined },
							Button({ variant: "ghost", disabled: lockEdits, onClick: dream }, "现在整理一次")) : null,
						form && legacy ? Row({ title: "印象", stack: true },
							Area({ value: form.profile, rows: 3, disabled: lockEdits, placeholder: "还没有印象：聊得多了记忆整理会写，也可以自己写", "aria-label": "印象",
								onChange: (e) => setForm({ ...form, profile: e.target.value }),
								onKeyDown: (e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && dirty && !lockEdits) save({ profile: form.profile }, "印象已保存"); } }),
							prof ? Tag(prof.locked ? "手动写的（记忆整理不改）" : "记忆整理写的", prof.locked ? "info" : "outline") : null,
							h("span", { className: "fs-fill-gap" }),
							prof?.locked ? Button({ variant: "ghost", disabled: lockEdits, onClick: () => save({ profileLocked: false }, "交还给记忆整理了") }, "交给记忆整理") : null,
							Button({ variant: "ghost", disabled: lockEdits, onClick: dream }, "现在整理一次"),
							Button({ variant: "primary", disabled: lockEdits || !dirty, onClick: () => save({ profile: form.profile }, "印象已保存") }, "保存")) : null,
					p.canonicalId !== "master" && p.canonicalId !== "self" ? Row({ title: "清空记忆", desc: "删掉这个人的全部记忆（人还在，之后还能聊）" },
						Button({ variant: "danger", disabled: lockEdits, onClick: forgetAll }, "全部删掉")) : null,
					// #68：删除整个人物卡（不只是清空记忆——人本身从记忆区里消失）
					p.canonicalId !== "master" && p.canonicalId !== "self" ? Row({ title: "删除这个人", desc: "把这张人物卡整个删掉（记忆可在「改掉 / 过时的」里恢复，人物卡不可恢复）" },
						Button({ variant: "danger", disabled: lockEdits, onClick: deletePerson }, "删除这张卡")) : null),
					(data.episodes ?? []).length === 0 ? null : Group({ title: "最近聊过" },
						h("div", { className: "fs-list" }, data.episodes.map((x) => Item({ key: x.id, text: x.content, meta: [h("span", { key: "t" }, fmtDay(x.at))] })))),
					(data.outdated ?? []).length === 0 ? null : Group({ title: "记错 / 过时 / 到期的", aside: Tag(String(data.outdated.length), "outline") },
						h("div", { className: "fs-list" }, data.outdated.map((m) => Item({
							key: m.id, lead: Tag(invalidLabel(m), "outline"),
							text: m.content, title: `${m.content}\n${m.evidence || m.source}`,
							meta: [Button({ key: "r", variant: "ghost", disabled: lockEdits, onClick: () => restore(m.id) }, "恢复")]
						}))))),
				confirmNode); // #82：confirm() 的对话框要挂进这棵树，否则点「删除这张卡」只是 pending 了、界面什么都不出
		}

		// 她自己没有人物关系卡；只展示自己的已删除 / 过时记忆。
		function SelfArchive({ ui, api, notify, onChanged }) {
			const { h, Group, Item, Button, Muted } = ui;
			const [page, setPage] = react.useState(0);
			const [data, load, err, refetching] = usePoll(api, `/inspector/self-outdated?offset=${page * 30}`, 0, true, ui?.startVisibleInterval);
			if (!data) return err ? renderError(ui, "旧记忆读取失败", err, load) : renderLoading(ui, "list", 4);
			if (data.ok === false) return renderError(ui, "旧记忆读取失败", data.error, load);
			async function restore(m) {
				const r = await api("POST", "/inspector/memory-restore", { id: m.id });
				if (!r?.ok) { notify(r?.error ?? "恢复失败", { tone: "error" }); return; }
				notify(`已恢复 #${m.id}`, { tone: "success" }); onChanged();
				if (data.items.length === 1 && page > 0) setPage(page - 1); else await load();
			}
			const goSelfPage = (next) => { setPage(next); scrollPageTop(); };
			return Group({ title: "她自己的改掉 / 过时的", aside: Muted(`${data.total} 条`) },
				data.items.length === 0
					? renderEmpty(ui, { icon: "search", title: "没有旧记忆", desc: "她自己改掉或判为过时的记忆会留在这里，之后还能恢复" }, "没有旧记忆")
					: h("div", { className: refetching ? "fs-list fs-refetching" : "fs-list" }, data.items.map((m) => Item({
						key: m.id, lead: ui.Tag(invalidLabel(m), "outline"),
						text: m.content, title: `${m.content}\n${m.evidence || m.source}`,
						meta: m.kind === "weekly" ? [Muted("失效周记不能恢复")] : [Button({ key: "r", variant: "ghost", disabled: refetching, onClick: () => restore(m) }, "恢复")]
					}))),
				(data.total ?? 0) > 30 ? h("div", { className: "fs-row" },
					Button({ variant: "ghost", disabled: page === 0 || refetching, onClick: () => goSelfPage(page - 1) }, "上一页"),
					Muted(`第 ${page + 1} / ${Math.ceil(data.total / 30)} 页`),
					Button({ variant: "ghost", disabled: (page + 1) * 30 >= data.total || refetching, onClick: () => goSelfPage(page + 1) }, "下一页")) : null);
		}

		// ── 导入聊天记录 / 备份 ──
		function ImportBackup({ ui, api, notify, relTime, onDone }) {
			const { h, Row, Group, Input, Num, Button, Switch, State, Muted, Tag, useConfirm } = ui;
			const [pv, setPv] = react.useState(null);
			const [opts, setOpts] = react.useState(null);
			const [dbPath, setDbPath] = react.useState("");
			const [showDb, setShowDb] = react.useState(false);
			const [busy, setBusy] = react.useState(false);
			const [autoOpt, setAutoOpt] = react.useState(null);
			const [confirm, confirmNode] = useConfirm();
			const [pollMs, setPollMs] = react.useState(0);
			const [job, loadJob, jobErr] = usePoll(api, "/import/history/state", pollMs, true, ui?.startVisibleInterval);
			const [bk, loadBk, bkErr] = usePoll(api, "/backup/state", 0, true, ui?.startVisibleInterval);
			const fileRef = react.useRef(null);
			const mountedRef = react.useRef(true);
			react.useEffect(() => () => { mountedRef.current = false; }, []);
			react.useEffect(() => { setAutoOpt(null); }, [bk?.auto]);
			const [mx, setMx] = react.useState(null);
			const [mxOpts, setMxOpts] = react.useState({ emojis: true, expressions: true, jargons: true, maxEmojis: 30 });
			const running = job?.job?.status === "running";
			react.useEffect(() => { setPollMs(running ? 2000 : 0); }, [running]);
			const wasRunning = react.useRef(false);
			react.useEffect(() => { if (wasRunning.current && !running) onDone(); wasRunning.current = running; }, [running, onDone]);

			async function preview(body) {
				if (busy) return;
				setBusy(true);
				const r = await api("POST", "/import/history/preview", body);
				setBusy(false);
				if (!r?.ok) { notify(r?.error ?? "读不了这个文件", { tone: "error" }); return; }
				setPv(r);
				setOpts({ self: Object.fromEntries(r.speakers.map((s) => [s.key, s.self])), qq: Object.fromEntries(r.speakers.map((s) => [s.key, s.suggestQq || ""])), maxCalls: r.estimate.calls });
			}
			function pick(e) {
				const f = e.target.files?.[0];
				e.target.value = "";
				if (!f) return;
				if (f.size > 40 * 1024 * 1024) { notify("文件太大（上限 40 MB）", { tone: "warn" }); return; }
				const reader = new FileReader();
				reader.onload = () => preview({ text: String(reader.result ?? ""), fileName: f.name });
				reader.onerror = () => notify("读文件失败", { tone: "error" });
				reader.readAsText(f);
			}
			async function start() {
				if (busy) return;
				setBusy(true);
				const selfKeys = Object.entries(opts.self).filter(([, v]) => v).map(([k]) => k);
				const mapping = Object.fromEntries(Object.entries(opts.qq).filter(([, v]) => /^\d{5,12}$/.test(String(v).trim())).map(([k, v]) => [k, String(v).trim()]));
				const r = await api("POST", "/import/history/start", { previewId: pv.previewId, selfKeys, mapping, maxCalls: Number(opts.maxCalls) });
				setBusy(false);
				if (r?.ok) { setPv(null); setOpts(null); notify("开始导入（后台慢慢提炼）", { tone: "success" }); loadJob(); } else notify(r?.error ?? "开始失败", { tone: "error" });
			}
			async function previewExtras() {
				if (busy) return;
				setBusy(true);
				const r = await api("POST", "/import/maibot-extras/preview", { dbPath });
				setBusy(false);
				if (r?.ok) setMx(r); else notify(r?.error ?? "读不了这个数据库", { tone: "error" });
			}
			async function applyExtras() {
				if (busy) return;
				setBusy(true);
				const r = await api("POST", "/import/maibot-extras/apply", { dbPath, ...mxOpts, maxEmojis: Number(mxOpts.maxEmojis) });
				setBusy(false);
				if (!r?.ok) { notify(r?.error ?? "导入失败", { tone: "error" }); return; }
				setMx(null);
				notify(`导入了 ${r.emojis} 张表情、${r.expressions} 种说话方式、${r.terms} 个梗`
					+ (r.emojiTagged ? `（${r.emojiTagged} 张看图打上了标签）` : "")
					+ (r.emojiDup ? `（${r.emojiDup} 张已经有了）` : "")
					+ ((r.warnings ?? []).length ? `；${r.warnings.join("；")}` : ""), { tone: "success" });
			}
			async function backupNow() {
				if (busy) return;
				setBusy(true);
				const r = await api("POST", "/backup/now", {});
				setBusy(false);
				if (r?.ok) { notify(`已备份：${r.file}`, { tone: "success" }); loadBk(); } else notify(r?.error ?? "备份失败", { tone: "error" });
			}
			async function restore(f) {
				if (busy) return;
				if (!(await confirm({ title: "恢复备份", description: `恢复到 ${f.file}？\n重启 DSH 后生效：现在的库会先另存成 pre-restore-….db，恢复错了还能换回来。\n这份备份之后新记的东西会回到这份备份的样子。`, confirmLabel: "恢复备份", danger: true }))) return;
				setBusy(true);
				const r = await api("POST", "/backup/restore", { file: f.file });
				setBusy(false);
				if (r?.ok) { notify(`已选好（${r.pending.memories} 条记忆），重启 DSH 后换上`, { tone: "success" }); loadBk(); } else notify(r?.error ?? "这份备份用不了", { tone: "error" });
			}
			async function cancelRestore() {
				if (busy) return;
				setBusy(true);
				const r = await api("POST", "/backup/restore-cancel", {});
				setBusy(false);
				if (r?.ok) { notify("不恢复了", { tone: "info" }); loadBk(); } else notify(r?.error ?? "操作失败", { tone: "error" });
			}
			async function setAuto(v) {
				if (busy) return;
				setAutoOpt(v);
				setBusy(true);
				try {
					const r = await api("POST", "/backup/config", { auto: v });
					if (r?.ok) {
						notify(v ? "已开启每天自动备份" : "已关闭每天自动备份", { tone: "success" });
						if (mountedRef.current) {
							const fresh = await loadBk();
							if (mountedRef.current && fresh) setAutoOpt(null);
						}
					} else {
						if (mountedRef.current) setAutoOpt(null);
						notify(r?.error ?? "保存失败", { tone: "error" });
					}
				} finally {
					if (mountedRef.current) setBusy(false);
				}
			}
			async function resume() {
				if (busy) return;
				setBusy(true);
				const r = await api("POST", "/import/history/resume", { id: j.id });
				setBusy(false);
				if (r?.ok) { notify(`从第 ${r.job.done + 1} 段接着导`, { tone: "info" }); loadJob(); } else notify(r?.error ?? "继续失败", { tone: "error" });
			}
			async function discard() {
				if (busy) return;
				if (!(await confirm({ title: "放弃继续导入", description: "不再提示继续这次导入？已经导进去的记忆会保留。", confirmLabel: "放弃导入", danger: true }))) return;
				setBusy(true);
				const r = await api("POST", "/import/history/discard", { id: j.id });
				setBusy(false);
				if (r?.ok) { notify("不再提示继续（已经导进去的记忆还在）", { tone: "info" }); loadJob(); } else notify(r?.error ?? "操作失败", { tone: "error" });
			}
			const j = job?.job;
			const jobState = !j ? null : j.status === "running" ? State("ongoing", `导入中 ${j.done}/${j.total}${j.current ? ` · ${j.current}` : ""} · 新记忆 ${j.inserted}`)
				: j.resumable ? State("warning", `${j.status === "interrupted" ? "上次没导完（DSH 重启了）" : j.status === "cancelled" ? "停在一半" : "出错停了"}：${j.done}/${j.total} 段 · 新记忆 ${j.inserted}`, (j.errors ?? []).slice(-5).join("\n") || undefined)
				: j.status === "error" ? State("error", j.errors?.[j.errors.length - 1] ?? "导入失败")
				: State("done", `${j.status === "cancelled" ? "已停止" : "导入完成"}：新记忆 ${j.inserted + (j.direct ?? 0)} 条，重复跳过 ${j.duplicates} 条`, (j.errors ?? []).join("\n") || undefined);
			const FORMAT = { "qq-txt": "QQ 导出", sillytavern: "SillyTavern", "json-messages": "消息 JSON", memories: "记忆 JSON", maibot: "麦麦数据库" };
			const persons = pv ? pv.speakers.filter((s) => !opts.self[s.key]) : [];
			const mapped = persons.filter((s) => /^\d{5,12}$/.test(String(opts.qq[s.key] ?? "").trim())).length;
			const backupFiles = bk ? [...(bk.list ?? []), ...(bk.preRestore ?? [])] : [];

			return h(react.Fragment, null,
				Group({ title: "导入" },
					!job && jobErr ? renderError(ui, "导入状态读取失败", jobErr, loadJob) : null,
					Row({ title: "聊天记录 / 记忆" },
						jobState,
						h("input", { ref: fileRef, type: "file", accept: ".txt,.json,.jsonl", className: "fs-hidden", onChange: pick }),
						running ? Button({ variant: "ghost", disabled: busy, onClick: async () => { if (busy) return; setBusy(true); const r = await api("POST", "/import/history/cancel", {}); setBusy(false); if (r?.ok) loadJob(); else notify(r?.error ?? "停止失败", { tone: "error" }); } }, "停止")
							: Button({ disabled: busy, onClick: () => fileRef.current?.click() }, "选文件"),
						!running && j?.resumable ? Button({ variant: "primary", disabled: busy, onClick: resume, title: j.fileName }, "继续") : null,
						!running && j?.resumable ? Button({ variant: "ghost", disabled: busy, onClick: discard }, "放弃") : null,
						running ? null : Button({ variant: "ghost", disabled: busy, onClick: () => setShowDb(!showDb) }, "麦麦数据库")),
					showDb && !running ? Row({ title: "麦麦数据库路径" },
						Input({ value: dbPath, disabled: busy, "aria-label": "麦麦数据库路径", placeholder: "…/MaiBot/data/MaiBot.db", onChange: (e) => setDbPath(e.target.value), onKeyDown: (e) => { if (e.key === "Enter" && dbPath.trim() && !busy) preview({ dbPath }); } }),
						Button({ disabled: busy || dbPath.trim() === "", onClick: () => preview({ dbPath }) }, "读聊天记录"),
						Button({ variant: "ghost", disabled: busy || dbPath.trim() === "", onClick: previewExtras, title: "表情包 → _stickers；表达方式 / 黑话 → 学到的说法" }, "读表情和说法")) : null,
					mx && showDb && !running ? h(react.Fragment, null,
						Row({ title: `表情包 ${mx.emojis.count} 张`, meta: mx.emojis.sample.length ? `比如：${mx.emojis.sample.join("、")}。按麦麦里用得多的挑；她每轮只看得到 _stickers 里前 40 张` : "没找到能用的表情（被禁用 / 未注册 / 图片文件不在的跳过）" },
							Num({ min: 0, max: 100, value: mxOpts.maxEmojis, disabled: busy, "aria-label": "最多导入几张", onChange: (e) => setMxOpts({ ...mxOpts, maxEmojis: e.target.value }) }), Muted("张"),
							h(Switch, { label: "导入表情包", checked: mxOpts.emojis && mx.emojis.count > 0, disabled: busy || mx.emojis.count === 0, onChange: (v) => setMxOpts({ ...mxOpts, emojis: v }) })),
						Row({ title: `表达方式 ${mx.expressions.count} 条`, meta: mx.expressions.sample.join("；") || undefined },
							h(Switch, { label: "导入表达方式", checked: mxOpts.expressions && mx.expressions.count > 0, disabled: busy || mx.expressions.count === 0, onChange: (v) => setMxOpts({ ...mxOpts, expressions: v }) })),
						Row({ title: `黑话 ${mx.jargons.count} 个`, meta: mx.jargons.sample.join("；") || undefined },
							h(Switch, { label: "导入黑话", checked: mxOpts.jargons && mx.jargons.count > 0, disabled: busy || mx.jargons.count === 0, onChange: (v) => setMxOpts({ ...mxOpts, jargons: v }) })),
						Row({ title: "分到这些聊天", meta: mx.chats.map((c) => `${c.title}（${c.expressions} / ${c.jargons}）`).join("、") + "。每个聊天最多留 60 种说话方式、40 个梗，按次数留" },
							...(mx.warnings ?? []).map((w, i) => Tag(w, "warning", { key: i })),
							Button({ variant: "ghost", disabled: busy, onClick: () => setMx(null) }, "取消"),
							Button({ variant: "primary", disabled: busy, onClick: applyExtras }, busy ? "导入中…" : "导入"))) : null,
					pv && opts ? h(react.Fragment, null,
						Row({ title: `${FORMAT[pv.format] ?? pv.format} · ${pv.chatCount} 个聊天 · ${pv.messageCount} 条消息${pv.memoryCount ? ` · 现成记忆 ${pv.memoryCount} 条` : ""}` },
							...(pv.warnings ?? []).map((w, i) => Tag(w, "warning", { key: i }))),
						pv.speakers.length > 0 ? h("div", { className: "fs-list" }, pv.speakers.slice(0, 40).map((s) => h("div", { className: "fs-item", key: s.key },
							h(ui.Check, { checked: opts.self[s.key] === true, label: "是她", title: "勾上 = 这是她自己说的话", onChange: (v) => setOpts({ ...opts, self: { ...opts.self, [s.key]: v } }) }),
							h("span", { className: "fs-item-main", title: s.chats.join("、") }, s.name),
							h("span", { className: "fs-item-meta" },
								s.existing ? Tag(`已认识 · ${stageLabel(s.existing.relationStage)}`, "success") : null,
								h("span", null, `${s.count} 条`),
								opts.self[s.key] ? null : Input({ value: opts.qq[s.key] ?? "", placeholder: "QQ 号", inputMode: "numeric", className: "fs-qq-input", "aria-label": `${s.name} 的 QQ 号`,
									onChange: (e) => setOpts({ ...opts, qq: { ...opts.qq, [s.key]: e.target.value } }) }))))) : null,
						pv.speakers.length > 40 ? renderNotice(ui, { tone: "info", desc: `共识别到 ${pv.speakers.length} 位说话人，仅展示前 40 位（其余无法映射 QQ 号，将跳过）` }) : null,
						pv.coverage && pv.coverage.droppedChunks > 0 ? Row({
							title: `${pv.coverage.truncatedPersons} 个人的较早聊天按时间段总结`,
							meta: `每人最近 ${pv.coverage.chunksPerPerson} 段（每段约 ${pv.coverage.chunkChars} 字）逐段提炼；更早的 ${pv.coverage.droppedChunks} 段、约 ${Math.round(pv.coverage.droppedChars / 1000) / 10} 万字` +
								(pv.coverage.droppedFromMs ? `（最早到 ${new Date(pv.coverage.droppedFromMs).toLocaleDateString()}）` : "") +
								`压成 ${pv.coverage.eraChunks ?? 0} 个时间段总结（每人最多 ${pv.coverage.maxEras ?? 4} 段，聊天太多时只看抽样，细节会丢）。` +
								(pv.coverage.topTruncated ?? []).map((t) => `${t.name}：${t.droppedChunks} 段压成总结${t.keptFromMs ? `，${new Date(t.keptFromMs).toLocaleDateString()} 之后逐段` : ""}`).join("；")
						}, Tag("早期压缩", "warning")) : null,
						pv.coverage && Number(opts.maxCalls) < pv.coverage.keptChunks ? Row({
							title: `调用上限 ${opts.maxCalls} 次，还有 ${pv.coverage.keptChunks - Number(opts.maxCalls)} 段会跳过`,
							meta: `要全部导入需要 ${pv.coverage.keptChunks} 次（最多 500）；不够时每人从最近的往前轮流分，时间段总结最先砍`
						}, Tag("额度不够", "warning")) : null,
						Row({ title: "最多调用模型", meta: pv.memoryCount && !pv.messageCount ? undefined : `${mapped} 个人能导入；没填 QQ 号的人跳过` },
							Num({ min: 0, max: 500, value: opts.maxCalls, disabled: busy, "aria-label": "最多调用模型", onChange: (e) => setOpts({ ...opts, maxCalls: e.target.value }) }), Muted("次"),
							Button({ variant: "ghost", disabled: busy, onClick: () => { setPv(null); setOpts(null); } }, "取消"),
							Button({ variant: "primary", disabled: busy || running || (mapped === 0 && !pv.memoryCount), onClick: start }, busy ? "启动中…" : "开始导入"))) : null),
				Group({ title: "备份" },
					Row({ title: "每天自动备份" }, bk?.lastAt ? Muted(`上次 ${relTime(bk.lastAt, Date.now())}`) : null, h(Switch, { label: "每天自动备份", checked: autoOpt !== null ? autoOpt : (bk ? bk.auto !== false : false), disabled: !bk || busy, onChange: setAuto })),
					Row({ title: "备份", meta: bk?.dir ? `${bk.dir}（每天一份，留最近 ${bk.keep ?? 7} 份）` : undefined },
						Button({ disabled: busy, onClick: backupNow }, "立刻备份"),
						h("a", { className: "fs-btn ghost", href: "/api/plugins/fish-soul/export/memories", download: "" }, "导出记忆")),
					bk?.pendingRestore ? Row({ title: `重启 DSH 后恢复到 ${bk.pendingRestore.file}`, meta: `这份有 ${bk.pendingRestore.memories} 条记忆、${bk.pendingRestore.persons} 个人；现在的库会先另存` },
						Tag("等重启", "warning"), Button({ variant: "ghost", disabled: busy, onClick: cancelRestore }, "不恢复了")) : null,
					bk?.lastRestored ? Row({ title: `上次从 ${bk.lastRestored.file} 恢复`, meta: bk.lastRestored.safety ? `恢复前的库另存为 ${bk.lastRestored.safety}，恢复错了可以在下面换回去` : undefined }, Muted(relTime(bk.lastRestored.at, Date.now()))) : null,
					!bk
						? (bkErr ? renderError(ui, "备份状态读取失败", bkErr, loadBk) : renderLoading(ui, "list", 2))
						: backupFiles.length > 0
							? h("div", { className: "fs-list" }, backupFiles.map((f) => h("div", { className: "fs-item", key: f.file },
								f.preRestore ? Tag("恢复前另存", "outline") : null,
								h("span", { className: "fs-item-main" }, f.file),
								h("span", { className: "fs-item-meta" },
									Muted(`${Math.max(1, Math.round(f.size / 1024))} KB · ${relTime(f.at, Date.now())}`),
									bk?.pendingRestore?.file === f.file ? Tag("等重启", "warning") : Button({ variant: "ghost", disabled: busy, onClick: () => restore(f) }, "恢复到这份")))))
							: renderEmpty(ui, { icon: "search", title: "还没有备份", desc: "点「立刻备份」生成一份本地备份，或开启每天自动备份" }, "还没有备份")),
				confirmNode);
		}

		// ── 记忆调试器：输一句话，看她会想起哪几条、为什么没想起别的 ──
		function MemoryDebug({ ownerId, ui, api, notify, goSetting }) {
			const { h, Group, Input, Button, Switch, Tag, Muted } = ui;
			const [text, setText] = react.useState("");
			const [inGroup, setInGroup] = react.useState(false);
			const [res, setRes] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			async function run() {
				if (busy || text.trim() === "") return;
				setBusy(true);
				const r = await api("POST", "/memory/debug", { ownerId, text, inGroup });
				setBusy(false);
				if (r?.ok) setRes(r); else notify(r?.error ?? "没试成", { tone: "error" });
			}
			const row = (m, lead, tone) => h("div", { className: "fs-read-item", key: `${lead}-${m.id}` },
				h("div", { className: "fs-read-head" },
					Tag(lead, tone),
					h("span", { className: "fs-read-text", title: m.content }, m.content)),
				h("div", { className: "fs-read-foot" },
					m.score != null ? h("span", { title: `原始 ${m.raw} × 新鲜度 ${m.decay} × ${({ recent: "近期", longTerm: "长期", weekly: "周记" })[m.tier] ?? "记忆"} ${m.tierWeight ?? 1}${m.bm25Rank ? ` · 关键词第 ${m.bm25Rank}` : ""}${m.vecRank ? ` · 意思第 ${m.vecRank}` : ""}` }, m.score.toFixed(3)) : null,
					m.when ? h("span", null, m.when) : null,
					Muted(m.why)));
			return Group({
				title: "记忆调试",
				aside: res ? h("span", { className: "fs-group-aside" },
					Tag(res.vector ? "关键词 + 意思" : "只有关键词", "outline", { title: res.vector ? "向量检索参与了" : "向量没开或还没算好，只按关键词" }),
					!res.vector && typeof goSetting === "function" ? Button({ variant: "ghost", onClick: () => goSetting("retrieval") }, "去配向量检索") : null) : null
			},
				h("div", { className: "fs-dock" },
					Input({ value: text, className: "wide", disabled: busy, placeholder: "假如他说……", "aria-label": "记忆调试", onChange: (e) => setText(e.target.value), onKeyDown: (e) => { if (e.key === "Enter" && text.trim() && !busy) run(); } }),
					h("span", { className: "fs-unit", title: "群里不会想起私聊说的事" }, "群"),
					h(Switch, { label: "在群里", checked: inGroup, disabled: busy, onChange: setInGroup }),
					Button({ disabled: busy || text.trim() === "", onClick: run }, busy ? "想…" : "试一下")),
				renderNotice(ui, { tone: "info", desc: "这里只按这一句检索；真实对话会带上最近几句（指代、追问会重复一次），实际召回可能不同，这里看到的不代表实战一定也这样。" }),
				res === null ? null : h("div", { className: "fs-list" },
					res.recalled.length === 0
						? renderEmpty(ui, { icon: "search", title: "什么都想不起来", desc: (res.others?.length || res.excluded?.length) ? "下面列出了没想起或被排除的候选记忆" : "这个人名下还没有相关记忆" }, "什么都想不起来")
						: res.recalled.map((m) => row(m, `#${m.rank}`, "success")),
					...(res.others ?? []).slice(0, 8).map((m) => row(m, "没想起", "outline")),
					...(res.excluded ?? []).slice(0, 6).map((m) => row(m, "不参与", "warning"))));
		}

		// ── 记忆检视 ──
		function WeeklyPanel({ ui, api, notify, onDone }) {
			const { h, Group, Row, Button, Switch, Muted, useConfirm } = ui;
			const [data, load, err] = usePoll(api, "/memory/weekly/state", 30000, true, ui?.startVisibleInterval);
			const [busy, setBusy] = react.useState(false);
			const [confirm, confirmNode] = useConfirm();
			if (!data) return err ? renderError(ui, "周记状态读取失败", err, load) : renderLoading(ui, "group", 2);
			if (data.ok === false) return renderError(ui, "周记暂不可用", data.error, load);
			const consent = () => confirm({ title: "生成周记", description: "会把相关记忆（可能包含私密内容）发送给“写日记”使用的模型，模型可能由远程服务提供。原记忆不会删除。继续吗？", confirmLabel: "继续" });
			async function setAuto(v) {
				if (busy) return;
				if (v && !(await consent())) return;
				setBusy(true); const r = await api("POST", "/memory/weekly/config", { enabled: v }); setBusy(false);
				if (r?.ok) { await load(); notify(v ? "已开启自动周记" : "已关闭自动周记", { tone: "success" }); } else notify(r?.error ?? "设置失败", { tone: "error" });
			}
			async function run() {
				if (busy) return;
				if (!(await consent())) return;
				setBusy(true); const r = await api("POST", "/memory/weekly/run", {}); setBusy(false);
				if (r?.ok) { notify(r.empty ? "暂无可整理的记忆" : `已生成周记（${r.count} 条来源）`, { tone: r.empty ? "info" : "success" }); await load(); onDone(); } else notify(r?.error ?? "生成失败", { tone: "error" });
			}
			return h(react.Fragment, null,
				Group({ title: "周记生成" },
					Row({ title: "自动生成", meta: "按周整理，保留原记忆；使用写日记模型", desc: "可在记忆内容的来源筛选中选择「周记」，查看正文与来源" }, h(Switch, { label: "自动生成周记", checked: data.enabled, disabled: busy, onChange: setAuto })),
					Row({ title: "待整理" }, Muted(`${data.pending} 条`), Button({ variant: "primary", disabled: busy || data.running || !data.pending, onClick: run }, busy || data.running ? "生成中" : "生成一批"))),
				confirmNode);
		}

		function StoragePanel({ ui, api, notify }) {
			const { h, Group, Row, Input, Num, Button, Switch, Muted, Tag, useConfirm } = ui;
			const [storage, load, storageErr] = usePoll(api, "/storage/state", 30000, true, ui?.startVisibleInterval);
			const [chat, loadChat, chatErr] = usePoll(api, "/chat-archive/state", 30000, true, ui?.startVisibleInterval);
			const [form, setForm] = react.useState(null);
			const [threshold, setThreshold] = react.useState(null);
			const [autoOpt, setAutoOpt] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [items, setItems] = react.useState(null);
			const [history, setHistory] = react.useState(null);
			const [historyQuery, setHistoryQuery] = react.useState("");
			const [showAllFiles, setShowAllFiles] = react.useState(false);
			const [dataDirForm, setDataDirForm] = react.useState(null);
			const [confirm, confirmNode] = useConfirm();
			const mountedRef = react.useRef(true);
			react.useEffect(() => () => { mountedRef.current = false; }, []);
			react.useEffect(() => { setAutoOpt(null); }, [storage?.auto]);
			react.useEffect(() => { if (chat && chat.ok !== false && form === null) setForm({ enabled: chat.enabled, channels: (chat.channels ?? []).join(", "), days: chat.days }); }, [chat, form]);
			react.useEffect(() => { if (storage && storage.ok !== false && threshold === null) setThreshold({ warnMB: storage.warnMB, freeMB: storage.freeMB, keep: storage.keep ?? 10 }); }, [storage, threshold]);
			if (!storage) return storageErr ? renderError(ui, "存储状态读取失败", storageErr, load) : renderLoading(ui, "hero", 5);
			if (storage.ok === false) return renderError(ui, "存储状态读取失败", storage.error, load);
			if (!chat && chatErr) return renderError(ui, "聊天存档读取失败", chatErr, () => { load(); loadChat(); });
			if (!chat || !threshold || (chat.ok !== false && !form)) return renderLoading(ui, "hero", 5);
			const size = (x) => `${(Number(x || 0) / 1048576).toFixed(1)} MB`;
			async function storageConfig(patch) {
				if (busy) return;
				const hasAuto = Object.prototype.hasOwnProperty.call(patch, "auto");
				if (hasAuto) setAutoOpt(Boolean(patch.auto));
				setBusy(true);
				try {
					const r = await api("POST", "/storage/config", patch);
					if (r?.ok) {
						const fresh = await load();
						if (mountedRef.current && hasAuto && fresh) setAutoOpt(null);
						notify("已保存", { tone: "success" });
					} else {
						if (mountedRef.current && hasAuto) setAutoOpt(null);
						notify(r?.error ?? "保存失败", { tone: "error" });
					}
				} finally {
					if (mountedRef.current) setBusy(false);
				}
			}
			async function snapshot() {
				if (busy) return;
				setBusy(true); const r = await api("POST", "/storage/snapshot", {}); setBusy(false);
				if (r?.ok) { notify("存档已校验", { tone: "success" }); await load(); } else notify(r?.error ?? "存档失败", { tone: "error" });
			}
			async function saveDataDir() {
				if (busy) return;
				const next = String(dataDirForm ?? storage.dataDir ?? "").trim();
				const warning = next === "" ? "改回默认目录？重启后会把数据从当前目录搬回默认位置。" : `改到 ${next}？重启插件后会把当前数据（含浏览器登录态，可能几百 MB）复制过去，成功后旧目录改名留档。`;
				if (!(await confirm({ title: "换数据目录", description: warning, confirmLabel: next === "" ? "改回默认" : "确定更换" }))) return;
				setBusy(true); const r = await api("POST", "/storage/datadir", { dir: next }); setBusy(false);
				if (r?.ok) { setDataDirForm(r.dataDir === "" ? storage.defaultDataDir : r.dataDir); notify("已保存，重启插件后生效", { tone: "success" }); await load(); } else notify(r?.error ?? "保存失败", { tone: "error" });
			}
			/** 用系统的选文件夹对话框挑路径（桌面端才有；浏览器里没有绝对路径可用）。 */
			async function pickDataDir() {
				const picker = globalThis.__DSH_DIRECTORY_PICKER__;
				if (!picker || typeof picker.pick !== "function") { notify("这个界面里没有系统选择框，直接填路径也可以", { tone: "info" }); return; }
				try {
					const picked = await picker.pick();
					if (typeof picked === "string" && picked.trim() !== "") setDataDirForm(picked);
				} catch (e) { notify(`打开选择框失败：${String(e?.message ?? e)}`, { tone: "error" }); }
			}
			/** 删掉一份留档（搬家留下的旧目录）。 */
			async function removeArchived(dir) {
				if (busy) return;
				if (!(await confirm({ title: "删除旧目录留档", description: `永久删除 ${dir}？这份是搬家前的完整副本，删了就不能退回旧目录了。`, confirmLabel: "删除留档", danger: true }))) return;
				setBusy(true); const r = await api("POST", "/storage/archived/delete", { dir }); setBusy(false);
				if (r?.ok) { notify("已删除", { tone: "success" }); await load(); } else notify(r?.error ?? "删除失败", { tone: "error" });
			}
			/** 一键回到默认目录（等价于把「数据目录」清空）。 */
			async function resetDataDir() {
				if (busy) return;
				if (!(await confirm({ title: "恢复默认数据目录", description: `重启插件后会把数据搬回 ${storage.defaultDataDir}，成功后当前目录改名留档。`, confirmLabel: "恢复默认" }))) return;
				setBusy(true); const r = await api("POST", "/storage/datadir", { dir: "" }); setBusy(false);
				if (r?.ok) { setDataDirForm(null); notify("已改回默认，重启插件后生效", { tone: "success" }); await load(); } else notify(r?.error ?? "保存失败", { tone: "error" });
			}
			async function fileAction(action, file) {
				if (busy) return;
				const warning = action === "restore" ? "恢复将于重启后替换当前记忆库；当前库会先另存。确定？" : "永久删除这份存档？不会删除在线记忆。";
				if (!(await confirm({ title: action === "restore" ? "恢复存档" : "删除存档", description: warning, confirmLabel: action === "restore" ? "恢复存档" : "删除存档", danger: action === "delete" }))) return;
				setBusy(true); const r = await api("POST", `/storage/${action}`, { file }); setBusy(false);
				if (r?.ok) { notify(action === "restore" ? "已安排恢复，重启后生效" : "存档已删除", { tone: "success" }); await load(); } else notify(r?.error ?? "操作失败", { tone: "error" });
			}
			async function saveChat(override = null) {
				if (busy || !form) return;
				const onlyEnabled = override !== null && override.enabled !== undefined && override.channels === undefined && override.days === undefined;
				const nextEnabled = override?.enabled !== undefined ? override.enabled : form.enabled;
				const nextChannels = onlyEnabled
					? (chat.channels ?? [])
					: override?.channels !== undefined
						? override.channels
						: form.channels.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
				const nextDays = onlyEnabled
					? Number(chat.days)
					: override?.days !== undefined
						? Number(override.days)
						: Number(form.days);
				if (nextDays < chat.days && !(await confirm({ title: "缩短保留期限", description: "会立即清理已过期的本地聊天文本，备份和复制件不会同步清理。继续？", confirmLabel: "确认缩短", danger: true }))) return;
				if (nextEnabled && !chat.enabled && !(await confirm({ title: "启用聊天文本存档", description: "保存选定会话中插件接入的聊天文本（包括在鱼会话的 DSH 窗口里输入和完成的回复），可能包含私密内容；文件未加密。附件和未接入的消息不会保存，历史消息无法补录。继续？", confirmLabel: "启用存档" }))) return;
				setBusy(true);
				const r = await api("POST", "/chat-archive/config", { enabled: nextEnabled, channels: nextChannels, days: nextDays });
				setBusy(false);
				if (r?.ok) {
					setForm((prev) => (onlyEnabled && prev ? { ...prev, enabled: r.enabled } : { enabled: r.enabled, channels: (r.channels ?? []).join(", "), days: r.days }));
					setItems(null);
					await loadChat();
					notify("聊天存档设置已保存", { tone: "success" });
				} else {
					notify(r?.error ?? "保存失败", { tone: "error" });
				}
			}
			async function showChat(channel, before) {
				if (busy) return;
				setBusy(true);
				const r = await api("GET", `/chat-archive/list?channel=${encodeURIComponent(channel)}${before ? `&before=${before}` : ""}`);
				setBusy(false);
				if (r?.ok) setItems((prev) => ({ channel, next: r.next, rows: before && prev?.channel === channel ? [...prev.rows, ...r.items] : r.items }));
				else notify(r?.error ?? "读取失败", { tone: "error" });
			}
			async function dropChat(channel) {
				if (busy) return;
				if (!(await confirm({ title: "删除聊天文本", description: `永久删除 ${channel} 的本地聊天文本？备份和复制件需另行清理。`, confirmLabel: "删除文本", danger: true }))) return;
				setBusy(true);
				const r = await api("POST", "/chat-archive/delete", { channel });
				setBusy(false);
				if (r?.ok) { setItems(null); await loadChat(); notify("聊天文本已删除", { tone: "success" }); } else notify(r?.error ?? "删除失败", { tone: "error" });
			}
			async function searchHistory(before) {
				if (busy) return;
				setBusy(true);
				const r = await api("GET", `/storage/search?q=${encodeURIComponent(historyQuery)}${before ? `&before=${before}` : ""}`);
				setBusy(false);
				if (r?.ok) setHistory((prev) => ({ next: r.next, rows: before && prev ? [...prev.rows, ...r.items] : r.items }));
				else notify(r?.error ?? "搜索失败", { tone: "error" });
			}
			const usedBytes = Number(storage.databaseBytes || 0) + Number(storage.archivesBytes || 0) + Number(storage.backupsBytes || 0) + Number(storage.chatBytes || 0);
			const tRecent = Number(storage.tiers?.recent || 0);
			const tLong = Number(storage.tiers?.longTerm || 0);
			const tWeekly = Number(storage.tiers?.weekly || 0);
			const tierSum = tRecent + tLong + tWeekly;
			const tierPct = (n) => (tierSum > 0 && n > 0 ? Math.max(4, (n / tierSum) * 100) : 0);
			const budgetPct = Math.min(100, Math.max(0, Math.round(Number(storage.budget?.lastRatio || 0) * 100)));
			const budgetWarn = storage.budget?.consecutive >= 3 || budgetPct >= 80;
			const STATUS_LABEL = { active: "当前", archived: "已归档", outdated: "过时", superseded: "已替换" };
			const saveThreshold = () => storageConfig({ warnMB: Number(threshold.warnMB), freeMB: Number(threshold.freeMB), keep: Number(threshold.keep) });
			const dirDraft = dataDirForm === null ? null : String(dataDirForm).trim();
			const isRunningDefaultDir = storage.dataDir === storage.defaultDataDir;
			const hasQueuedOrDraftDir = (dirDraft !== null && dirDraft !== "" && dirDraft !== storage.defaultDataDir)
				|| (typeof storage.configuredDataDir === "string" && storage.configuredDataDir !== "" && storage.configuredDataDir !== storage.defaultDataDir);
			const isDefaultDir = isRunningDefaultDir && !hasQueuedOrDraftDir;
			const autoOn = autoOpt !== null ? autoOpt : storage.auto;
			const chatRuleRows = form ? [
				Row({ key: "ch", title: "只记这些会话", meta: "留空 = 所有会话都记（推荐）；多个 ID 用逗号分隔，如 private:123、group:456", stack: true }, Input({ className: "wide", value: form.channels, disabled: busy, "aria-label": "聊天存档会话 ID", onChange: (e) => setForm({ ...form, channels: e.target.value }), onKeyDown: (e) => { if (e.key === "Enter" && !busy) saveChat(); } })),
				Row({ key: "days", title: "保留天数", meta: "过期文本按天清理；备份和复制件需另行清理" }, Num({ min: 1, max: 3650, value: form.days, disabled: busy, "aria-label": "聊天存档保留天数", onChange: (e) => setForm({ ...form, days: e.target.value }), onKeyDown: (e) => { if (e.key === "Enter" && !busy) saveChat(); } }), Button({ disabled: busy, onClick: () => saveChat() }, "保存"))
			] : [];
			return h(react.Fragment, null,
				h("div", { className: "fs-usage-kpis", "data-cols": "3" },
					h("div", { className: "fs-usage-kpi" },
						h("span", { className: "fs-usage-kpi-label" }, "存储占用"),
						h("span", { className: storage.warning ? "fs-usage-kpi-val is-status" : "fs-usage-kpi-val" },
							storage.warning ? h("span", { className: "fs-usage-status-dot", "data-tone": "warn", "aria-hidden": true }) : null,
							size(usedBytes)),
						h("span", { className: "fs-usage-kpi-sub" }, `库 ${size(storage.databaseBytes)} · 存档 ${size(storage.archivesBytes)} · 备份 ${size(storage.backupsBytes)}`),
						h("span", { className: "fs-usage-kpi-sub" }, storage.warning ? "容量告警，建议清理" : `可用 ${storage.freeBytes == null ? "未知" : size(storage.freeBytes)}`)),
					h("div", { className: "fs-usage-kpi" },
						h("span", { className: "fs-usage-kpi-label" }, "记忆分层"),
						h("span", { className: "fs-usage-kpi-val" }, `${tierSum} 条`),
						tierSum > 0 ? h("div", { className: "fs-storage-tiers", "aria-hidden": true },
							tRecent > 0 ? h("span", { className: "fs-storage-tier is-recent", style: { width: `${tierPct(tRecent).toFixed(1)}%` } }) : null,
							tLong > 0 ? h("span", { className: "fs-storage-tier is-long", style: { width: `${tierPct(tLong).toFixed(1)}%` } }) : null,
							tWeekly > 0 ? h("span", { className: "fs-storage-tier is-weekly", style: { width: `${tierPct(tWeekly).toFixed(1)}%` } }) : null) : null,
						h("span", { className: "fs-usage-kpi-sub" }, `近期 ${tRecent} · 长期 ${tLong} · 周记 ${tWeekly}`)),
					h("div", { className: "fs-usage-kpi" },
						h("span", { className: "fs-usage-kpi-label" }, "上下文预算"),
						h("span", { className: "fs-usage-kpi-val" }, `${budgetPct}%`),
						h("div", { className: "fs-track fs-full-track", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": budgetPct, "aria-label": "上下文预算" },
							h("div", { className: "fs-fill", "data-tone": budgetWarn ? "warn" : undefined, style: { width: `${budgetPct}%` } })),
						h("span", { className: "fs-usage-kpi-sub" }, storage.budget.consecutive >= 3 ? `连续 ${storage.budget.consecutive} 次接近上限` : "按记忆片段字符估算"))),
				Group({ title: "数据目录", tip: "记忆库、备份、存档、浏览器 profile、缓存都在这个目录下。改到别的盘后要重启插件才生效，旧目录会在下次启动时搬到新位置并改名留档" },
					Row({ title: "当前目录", meta: isDefaultDir ? "默认位置" : "已改到别处", stack: true },
						h("div", { className: "fs-inline-ctl" },
							Input({ className: "wide", value: dataDirForm ?? storage.dataDir, disabled: busy, placeholder: storage.defaultDataDir, "aria-label": "数据目录", onChange: (e) => setDataDirForm(e.target.value), onKeyDown: (e) => { if (e.key === "Enter" && !busy) saveDataDir(); } }),
							Button({ disabled: busy, onClick: pickDataDir }, "选文件夹"),
							Button({ disabled: busy, onClick: saveDataDir }, "保存"))),
					Row({ title: "恢复默认", meta: isDefaultDir ? "当前已经是默认目录" : "等价于把上面的路径清空；重启后数据搬回默认位置" }, Button({ variant: "ghost", disabled: busy || isDefaultDir, onClick: resetDataDir }, "用默认目录")),
					Row({ title: "默认位置" }, Muted(storage.defaultDataDir)),
					Row({ title: "换目录后" }, Muted("重启插件生效；旧数据会复制到新位置并逐文件核对，成功后旧目录改名留档，失败就继续用旧目录")),
					...(storage.archived ?? []).map((a) => Row({ title: "旧目录留档", meta: a.dir, stack: true },
						Button({ variant: "danger", disabled: busy, onClick: () => removeArchived(a.dir) }, "删除")))),
				Group({ title: "存储与快照", tip: "压缩快照保留全部记忆及来源，不删除在线数据；本地文件未加密" },
					Row({ title: "每周自动存档", meta: "压缩校验，不删除原文；存档未加密" }, h(Switch, { label: "每周自动存档", checked: autoOn, disabled: busy, onChange: (v) => storageConfig({ auto: v }) })),
					Row({ title: "立即存档", meta: `现有 ${storage.files.length} 份，当前库 ${size(storage.databaseBytes)}；每次大小取决于数据` }, Button({ disabled: busy || storage.running, onClick: snapshot }, busy || storage.running ? "处理中" : "立即存档")),
					storage.error ? Row({ title: "存档异常" }, Muted(storage.error)) : null,
					renderFold(ui, { title: "告警与保留策略", summary: `占用 > ${storage.warnMB}MB · 剩余 < ${storage.freeMB}MB · 留 ${storage.keep ?? 10} 份` },
						Row({ title: "占用告警 MB" }, Num({ min: 50, max: 1048576, value: threshold.warnMB, disabled: busy, "aria-label": "占用告警 MB", onChange: (e) => setThreshold({ ...threshold, warnMB: e.target.value }), onKeyDown: (e) => { if (e.key === "Enter" && !busy) saveThreshold(); } })),
						Row({ title: "剩余空间告警 MB" }, Num({ min: 50, max: 1048576, value: threshold.freeMB, disabled: busy, "aria-label": "剩余空间告警 MB", onChange: (e) => setThreshold({ ...threshold, freeMB: e.target.value }), onKeyDown: (e) => { if (e.key === "Enter" && !busy) saveThreshold(); } })),
						Row({ title: "存档最多保留", meta: "超过就自动删最旧的；0 = 不限。在线记忆永远不删" }, Num({ min: 0, max: 200, value: threshold.keep, disabled: busy, "aria-label": "存档最多保留几份", onChange: (e) => setThreshold({ ...threshold, keep: e.target.value }), onKeyDown: (e) => { if (e.key === "Enter" && !busy) saveThreshold(); } }), Button({ disabled: busy, onClick: saveThreshold }, "保存"))),
					...storage.files.slice(0, showAllFiles ? undefined : 5).map((f) => Row({ title: fmtSnapshotName(f.file), meta: size(f.size) }, Button({ variant: "ghost", disabled: busy, onClick: () => fileAction("restore", f.file) }, "恢复"), Button({ variant: "danger", disabled: busy, onClick: () => fileAction("delete", f.file) }, "删除"))),
					storage.files.length > 5 ? Button({ variant: "ghost", onClick: () => setShowAllFiles(!showAllFiles) }, showAllFiles ? "收起存档" : `显示全部 ${storage.files.length} 份`) : null,
					Row({ title: "全部记忆记录", meta: "包括已归档和失效记录", stack: true }, h("div", { className: "fs-inline-ctl" },
						Input({ value: historyQuery, disabled: busy, "data-fs-search": "true", placeholder: "搜索记忆（/）", "aria-label": "搜索全部记忆", onChange: (e) => setHistoryQuery(e.target.value), onKeyDown: (e) => { if (e.isComposing) return; if (e.key === "Enter" && !busy) searchHistory(null); else if (e.key === "Escape") { e.preventDefault?.(); if (historyQuery) setHistoryQuery(""); else e.currentTarget?.blur?.(); } } }),
						Button({ disabled: busy, onClick: () => searchHistory(null) }, "搜索"),
						history ? Button({ variant: "ghost", disabled: busy, onClick: () => setHistory(null) }, "收起") : null)),
					history ? (history.rows.length === 0
						? renderEmpty(ui, { icon: "search", title: "没有找到匹配的记忆", desc: historyQuery.trim() ? `没有包含「${historyQuery.trim()}」的记忆记录` : "目前没有记忆记录", action: Button({ variant: "ghost", onClick: () => { setHistory(null); setHistoryQuery(""); } }, "收起") }, "没有找到匹配的记忆")
						: h(react.Fragment, null,
							h("div", { className: "fs-list" }, ...history.rows.map((x) => h("div", { className: "fs-read-item", key: x.id },
								h("div", { className: "fs-read-head" }, Tag(STATUS_LABEL[x.status] ?? x.status, x.status === "active" ? "info" : "outline"), x.visibility === "private" ? Tag("私密", "warning") : null, h("span", { className: "fs-read-text" }, `#${x.id} · ${x.content}`))))),
							history.next ? h("div", { className: "fs-pag-bar" }, Button({ variant: "ghost", disabled: busy, onClick: () => searchHistory(history.next) }, "加载更早")) : null)) : null),
				Group({ title: "聊天文本存档", tip: "保存选定会话中插件接入的文本，包括鱼会话的 DSH 对话；不包括附件或全部平台消息" },
					chat.ok === false
						? renderError(ui, "聊天存档暂不可用", chat.error, loadChat)
						: h(react.Fragment, null,
							Row({ title: "启用", meta: "包含鱼会话在 DSH 里的输入及回复，仅本机可读未加密，开启后生效不补录历史" }, h(Switch, { label: "聊天文本存档", checked: form.enabled, disabled: busy, onChange: (v) => saveChat({ enabled: v }) })),
							!form.enabled && (chat.stored ?? []).length === 0
								? renderFold(ui, { title: "存档范围与保留天数", summary: `未启用 · 保留 ${form.days} 天` }, ...chatRuleRows)
								: h(react.Fragment, null, ...chatRuleRows),
							Row({ title: "已保存文本" }, Muted(`${chat.count} 条`)),
							...(chat.stored ?? []).map((x) => Row({ title: x.channel }, Muted(`${x.count} 条`), Button({ variant: "ghost", disabled: busy, onClick: () => showChat(x.channel, null) }, "查看"), Button({ variant: "danger", disabled: busy, onClick: () => dropChat(x.channel) }, "删除"))),
							chat.error ? Row({ title: "存档异常" }, Muted(chat.error)) : null,
							items ? (items.rows.length === 0
								? renderEmpty(ui, { icon: "search", title: "还没有保存的聊天文本", desc: `${items.channel} 目前没有已保存的记录`, action: Button({ variant: "ghost", onClick: () => setItems(null) }, "收起") }, "没有已保存的聊天文本")
								: h(react.Fragment, null,
									Row({ title: `${items.channel} 的聊天文本`, meta: `已加载 ${items.rows.length} 条` },
										Button({ variant: "ghost", disabled: busy, onClick: () => setItems(null) }, "收起")),
									h("div", { className: "fs-list" }, ...items.rows.map((x) => h("div", { className: "fs-read-item", key: x.id },
										h("div", { className: "fs-read-head" }, Tag(x.self ? "我" : x.who, x.self ? "info" : "outline"), h("span", { className: "fs-read-text" }, x.content))))),
									items.next ? h("div", { className: "fs-pag-bar" }, Button({ variant: "ghost", disabled: busy, onClick: () => showChat(items.channel, items.next) }, "加载更早")) : null)) : null)),
				confirmNode);
		}

		function InspectorPane({ section = "memories", ...props }) {
			const { api, notify, ui, goSetting } = props;
			const { h, Tag, Muted, Group, Row, Input, Button, IconButton, useConfirm = () => [async () => true, null] } = ui;
			// #405：记忆列表的筛选条件跟着上次走（人 / 搜的词 / 来源 / 类型 / 日期 / 第几页）。
			// 只有「记忆内容」这一页记筛选；人物页 / 检索测试仍按各自的默认值起。
			const savedFilter = section === "memories" ? cleanFilterState(readFilterState(props.memoryFilterKey)) : null;
			const [owner, setOwner] = react.useState(savedFilter?.owner ?? "all");
			const [q, setQ] = react.useState(savedFilter?.q ?? "");
			const [qApplied, setQApplied] = react.useState(savedFilter?.q ?? "");
			const [source, setSource] = react.useState(savedFilter?.source ?? "");
			const [kind, setKind] = react.useState(savedFilter?.kind ?? "");
			const [from, setFrom] = react.useState(savedFilter?.from ?? "");
			const [to, setTo] = react.useState(savedFilter?.to ?? "");
			const [bulk, setBulk] = react.useState(false);
			const [sel, setSel] = react.useState(() => new Set());
			const [page, setPage] = react.useState(savedFilter?.page ?? 0);
			const [showAllPeople, setShowAllPeople] = react.useState(false);
			const [dateValue, setDateValue] = react.useState("");
			const [moveTo, setMoveTo] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [hiddenPendings, setHiddenPendings] = react.useState(() => new Set());
			const [confirm, confirmNode] = useConfirm();
			const fallbackListRef = react.useRef(null);
			const prevPageRef = react.useRef(page);
			const mountedRef = react.useRef(true);
			react.useEffect(() => () => { mountedRef.current = false; }, []);
			const pageSize = 100;
			const needOverview = ["people", "memories", "recall-test"].includes(section);
			const qs = new URLSearchParams({ ...(owner !== "all" ? { ownerId: owner } : {}), ...(qApplied ? { q: qApplied } : {}), ...(source ? { source } : {}), ...(kind ? { kind } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), limit: String(pageSize), offset: String(page * pageSize) }).toString();
			const [data, load, err, refetching] = usePoll(api, `/inspector/overview${qs ? `?${qs}` : ""}`, 0, needOverview, ui?.startVisibleInterval);
			const loadRef = react.useRef(load);
			loadRef.current = load;
			react.useEffect(() => {
				if (!Array.isArray(data?.pendings)) return;
				const live = new Set(data.pendings.map((p) => p.id));
				setHiddenPendings((prev) => {
					if (prev.size === 0) return prev;
					let changed = false;
					const next = new Set();
					for (const id of prev) {
						if (live.has(id)) next.add(id);
						else changed = true;
					}
					return changed ? next : prev;
				});
			}, [data?.pendings]);
			function dropPending(id) {
				if (busy || hiddenPendings.has(id)) return;
				const hide = () => { if (mountedRef.current) setHiddenPendings((prev) => { const next = new Set(prev); next.add(id); return next; }); };
				const show = () => { if (mountedRef.current) setHiddenPendings((prev) => { const next = new Set(prev); next.delete(id); return next; }); };
				runUndoable(ui, notify, {
					label: "已删掉这条待办",
					apply: hide,
					undo: show,
					commit: async () => {
						const r = await api("POST", "/inspector/forget", { targetType: "pending", id });
						if (!r?.ok) return { ok: false, error: r?.error ?? "删除失败" };
						if (mountedRef.current) {
							const fresh = await loadRef.current?.();
							if (mountedRef.current && fresh) show();
						}
						return r;
					}
				});
			}
			const [adding, setAdding] = react.useState("");
			const persons = data?.persons ?? [];
			const memories = data?.memories ?? [];
			const pendings = (data?.pendings ?? []).filter((p) => !hiddenPendings.has(p.id));
			const sortedPeople = [...persons].sort((a, b) => (b.memoryCount ?? 0) - (a.memoryCount ?? 0));
			const peopleOwner = section === "people" && owner === "all" && persons.length > 0 ? persons[0].ownerId : owner;
			let quickPeople = sortedPeople.slice(0, 6);
			if (peopleOwner !== "all" && !quickPeople.some((p) => p.ownerId === peopleOwner)) {
				const selected = persons.find((p) => p.ownerId === peopleOwner);
				if (selected) quickPeople = [selected, ...sortedPeople.filter((p) => p.ownerId !== peopleOwner).slice(0, 5)];
			}
			const peopleFlipKey = quickPeople.map((p) => p.ownerId).join(",");
			const peopleBarRef = typeof ui.useFlipList === "function" ? ui.useFlipList(peopleFlipKey) : undefined;
			const memFlipKey = memories.map((m) => String(m.id)).join(",");
			const pendFlipKey = pendings.map((p) => String(p.id)).join(",");
			const memFlipRef = typeof ui.useFlipList === "function" ? ui.useFlipList(memFlipKey) : undefined;
			const pendingsRef = typeof ui.useFlipList === "function" ? ui.useFlipList(pendFlipKey) : undefined;
			const listRef = memFlipRef ?? fallbackListRef;
			// 首次挂载不算「改了筛选条件」：否则刚恢复出来的页码会被自己清零，再发一次默认请求。
			const filterMounted = react.useRef(false);
			react.useEffect(() => {
				if (!filterMounted.current) { filterMounted.current = true; return; }
				setSel(new Set());
				setPage(0);
		}, [owner, qApplied, source, kind, from, to]);
			// 筛选条件写回本机：下次进来还在（离开设置页、换浏览器标签都算）。
			react.useEffect(() => {
				if (section !== "memories") return;
				writeFilterState(props.memoryFilterKey, { owner, q: qApplied, source, kind, from, to, page });
		}, [section, owner, qApplied, source, kind, from, to, page]);
			react.useEffect(() => {
				if (prevPageRef.current !== page) {
					prevPageRef.current = page;
					if (section === "memories") scrollPageTop(listRef.current);
				}
			}, [page, section]);
			react.useEffect(() => {
				if (section !== "people") return;
				if (persons.length > 0 && (owner === "all" || !persons.some((p) => p.ownerId === owner))) {
					setOwner(persons[0].ownerId);
				} else if (data && persons.length === 0 && owner !== "all") {
					setOwner("all");
				}
			}, [section, owner, data, persons.length, persons[0]?.ownerId]);
			if (needOverview && !data) {
				if (err) return renderError(ui, "记忆读取失败", err, load);
				return renderLoading(ui, section === "people" ? "hero" : "list", 6);
			}
			if (needOverview && data?.ok === false) return renderError(ui, "记忆读取失败", data.error, load);
			const pill = (ownerId, label, title) => ui.Pill({ key: ownerId, active: owner === ownerId, className: "fs-pill", "aria-pressed": owner === ownerId, title, onClick: () => setOwner(ownerId), children: label });
			const visiblePersons = showAllPeople ? persons : persons.slice(0, 10);
			const selectedPerson = owner !== "all" && !visiblePersons.some((p) => p.ownerId === owner) ? persons.find((p) => p.ownerId === owner) : null;
			const shownPersons = selectedPerson ? [...visiblePersons, selectedPerson] : visiblePersons;
			const onSelect = (id, on) => setSel((prev) => { const next = new Set(prev); if (on) next.add(id); else next.delete(id); return next; });
			const filter = { ownerId: owner, q: qApplied, source, kind, from, to };
			const narrowed = owner !== "all" || qApplied !== "" || source !== "" || kind !== "" || from !== "" || to !== "";
			const clearFilters = () => { setOwner("all"); setQ(""); setQApplied(""); setSource(""); setKind(""); setFrom(""); setTo(""); };
			async function runBulk(action, value, label, byFilter = false) {
				if (busy) return;
				const target = byFilter ? { filter } : { ids: [...sel] };
				if (byFilter || action === "owner") {
					setBusy(true);
					const dry = await api("POST", "/inspector/bulk", { ...target, action, value, dryRun: true });
					setBusy(false);
					if (!dry?.ok) { notify(dry?.error ?? "操作失败", { tone: "error" }); return; }
					if (dry.matched === 0) { notify("没有符合条件的", { tone: "info" }); return; }
					const desc = byFilter ? `符合当前筛选的 ${dry.matched} 条，确定？` : `把选中的 ${dry.matched} 条${label}，确定？`;
					if (!(await confirm({ title: label, description: desc, confirmLabel: action === "forget" ? "确定删除" : "确定", danger: action === "forget" }))) return;
				} else if (action === "forget" && !(await confirm({ title: "删除记忆", description: `删掉选中的 ${sel.size} 条？（能在人物卡里恢复）`, confirmLabel: "删除选中", danger: true }))) return;
				setBusy(true);
				const r = await api("POST", "/inspector/bulk", { ...target, action, value });
				setBusy(false);
				if (r?.ok) { notify(`${label}：${r.changed} 条`, { tone: "success" }); setSel(new Set()); load(); } else notify(r?.error ?? "操作失败", { tone: "error" });
			}
			const n = sel.size;
			const moveName = moveTo === "" ? "" : moveTo === "self" ? "她自己" : persons.find((p) => p.ownerId === moveTo)?.displayName ?? moveTo;
			const bulkBar = !bulk ? null : h("div", { className: "fs-bulk-bar" },
				h("div", { className: "fs-bulk-row" },
					Button({ variant: "ghost", disabled: busy, onClick: () => setSel(n === memories.length ? new Set() : new Set(memories.map((m) => m.id))) }, n === memories.length && n > 0 ? "全不选" : `全选这 ${memories.length} 条`),
					Muted(`已选 ${n} 条`),
					Button({ variant: "danger", disabled: busy || n === 0, onClick: () => runBulk("forget", null, "删除") }, "删除"),
					Button({ variant: "ghost", disabled: busy || n === 0, onClick: () => runBulk("visibility", "private", "标成私密") }, "标私密"),
					Button({ variant: "ghost", disabled: busy || n === 0, onClick: () => runBulk("visibility", "normal", "取消私密") }, "取消私密"),
					...[1, 3, 5].map((v) => Button({ key: v, variant: "ghost", disabled: busy || n === 0, onClick: () => runBulk("importance", v, `重要度改成 ${v}`) }, `重要度 ${v}`))),
				h("div", { className: "fs-bulk-row" },
					Input({ type: "date", value: dateValue, disabled: busy, "aria-label": "批量事件日期", onChange: (e) => setDateValue(e.target.value) }),
					Button({ variant: "ghost", disabled: busy || n === 0 || dateValue === "", onClick: () => runBulk("sortDate", dateValue, "事件日期已改") }, "设日期"),
					Button({ variant: "ghost", disabled: busy || n === 0, onClick: () => runBulk("sortDate", null, "事件日期已清空") }, "清日期"),
					ui.Select({ value: moveTo, disabled: busy, "aria-label": "搬到谁", onChange: (e) => setMoveTo(e.target.value) },
						h("option", { value: "" }, "选择目标"),
						...persons.map((p) => h("option", { key: p.ownerId, value: p.ownerId }, p.ownerId === "self" ? "她自己" : p.displayName))),
					Button({ variant: "ghost", disabled: busy || n === 0 || moveTo === "", onClick: () => runBulk("owner", moveTo, `搬给${moveName}`) }, "搬给")),
				h("div", { className: "fs-bulk-row" },
					Button({ variant: "ghost", disabled: busy || !narrowed || moveTo === "", title: narrowed ? "把符合当前筛选（人 / 来源 / 类型 / 日期 / 包含的字）的记忆全部搬给这个人，不只是这页显示的" : "先选一个人、来源、类型、日期或输入要包含的字", onClick: () => runBulk("owner", moveTo, `搬给${moveName}`, true) },
						`符合筛选的都搬给${moveName || "…"}`),
					Button({ variant: "danger", disabled: busy || !narrowed, title: narrowed ? "删掉符合当前筛选（人 / 来源 / 类型 / 日期 / 包含的字）的全部记忆，不只是这页显示的" : "先选一个人、来源、类型、日期或输入要包含的字", onClick: () => runBulk("forget", null, "按筛选删除", true) },
						`删掉符合筛选的全部${data?.matchedTotal != null ? ` ${data.matchedTotal} 条` : ""}`)));
			async function add() {
				if (busy || !adding.trim()) return;
				setBusy(true);
				const r = await api("POST", "/inspector/memory-add", { ownerId: owner, content: adding, importance: 3 });
				setBusy(false);
				if (r?.ok) { setAdding(""); notify("已记下", { tone: "success" }); load(); } else notify(r?.error ?? "添加失败", { tone: "error" });
			}
			return h(react.Fragment, null,
				section === "people" ? Group({
					title: "档案",
					aside: persons.length > 0 ? h("span", { className: "fs-group-aside fs-people-aside" },
						Muted(`共 ${persons.length} 位`),
						persons.length > 6 ? ui.Select({ value: peopleOwner, "aria-label": "选择人物", onChange: (e) => setOwner(e.target.value) },
							...persons.map((p) => h("option", { key: p.ownerId, value: p.ownerId }, `${p.ownerId === "self" ? "她自己" : p.displayName} · ${p.memoryCount ?? 0} 条`))) : null) : null
				},
					persons.length > 0 ? h("div", { className: "fs-people-bar", ref: peopleBarRef, role: "group", "aria-label": "人物快选" }, quickPeople.map((p) => {
						const name = p.ownerId === "self" ? "她自己" : p.displayName;
						const active = peopleOwner === p.ownerId;
						return h("button", {
							type: "button", key: p.ownerId, className: "fs-person-pill", "data-flip-key": p.ownerId, "aria-pressed": active, title: name,
							onClick: () => setOwner(p.ownerId)
						},
							h("span", { className: "fs-avatar-mini", "aria-hidden": true }, name.slice(0, 1)),
							h("span", { className: "fs-person-pill-name" }, name),
							h("span", { className: "fs-person-count" }, String(p.memoryCount ?? 0)));
					})) : null,
					peopleOwner === "self"
						? h(SelfArchive, { ui, api, notify, onChanged: load })
						: peopleOwner !== "all"
							? h(PersonCard, { ownerId: peopleOwner, ui, api, notify, onChanged: load })
							: renderEmpty(ui, { icon: "search", title: "还没有人物档案", desc: "和别人聊过天，或导入聊天记录后，这里会列出人物卡片" }, "选一个人，查看关系、称呼和印象")) : null,
				section === "recall-test" ? Group({ title: "检索测试" },
					Row({ title: "选择人物" }, ui.Select({ value: owner, "aria-label": "测试哪个人", onChange: (e) => setOwner(e.target.value) },
						h("option", { value: "all" }, "请选择"),
						...persons.filter((p) => p.ownerId !== "self").map((p) => h("option", { key: p.ownerId, value: p.ownerId }, p.displayName)))),
					owner !== "all" && owner !== "self"
						? h(MemoryDebug, { key: `dbg-${owner}`, ownerId: owner, ui, api, notify, goSetting })
						: renderEmpty(ui, { icon: "search", title: "选一个人做检索测试", desc: "输入一句话，模拟她会想起哪些记忆、为什么没想起别的" }, "选一个人，输入一句话试试会想起什么")) : null,
				section === "memories" ? h(react.Fragment, null,
				Group({ title: "筛选与列表", aside: h("span", { className: "fs-group-aside" },
					data?.matchedTotal != null && data.matchedTotal > memories.length ? Muted(`显示 ${memories.length} / ${data.matchedTotal} 条`) : null,
					Button({ variant: bulk ? "primary" : undefined, onClick: () => { if (bulk) setSel(new Set()); setBulk(!bulk); } }, bulk ? "完成" : "批量")) },
					h("div", { className: "fs-pills", role: "group", "aria-label": "按人筛选" }, pill("all", "全部"),
						...shownPersons.map((p) => pill(p.ownerId, p.ownerId === "self" ? "她自己" : p.displayName, p.ownerId === "self" ? undefined : `${stageLabel(p.relationStage)} · ${p.memoryCount} 条`)),
						persons.length > 10 ? Button({ key: "__more", variant: "ghost", onClick: () => setShowAllPeople((v) => !v) }, showAllPeople ? "收起" : `展开其余 ${persons.length - 10} 人`) : null),
					h("div", { className: "fs-row" },
						Input({ value: q, className: "wide", "data-fs-search": "true", placeholder: "搜记忆内容（/）", "aria-label": "搜记忆内容", onChange: (e) => setQ(e.target.value), onKeyDown: (e) => { if (e.isComposing) return; if (e.key === "Enter") setQApplied(q.trim()); else if (e.key === "Escape") { e.preventDefault?.(); if (q || qApplied) { setQ(""); setQApplied(""); } else e.currentTarget?.blur?.(); } }, onBlur: () => setQApplied(q.trim()) }),
						q !== "" ? Button({ variant: "ghost", "aria-label": "清空搜索词", onMouseDown: (e) => e.preventDefault?.(), onClick: () => { setQ(""); setQApplied(""); } }, "清空") : null,
						ui.Select({ value: source, "aria-label": "来源", onChange: (e) => setSource(e.target.value) }, ...SOURCES.map(([v, l]) => h("option", { key: v, value: v }, l))),
						ui.Select({ value: kind, "aria-label": "类型", onChange: (e) => setKind(e.target.value) }, ...KIND_OPTIONS.map(([v, l]) => h("option", { key: v, value: v }, l)))),
					h("div", { className: "fs-row" },
						h("div", { className: "fs-ctl" },
							h("span", { className: "fs-unit" }, "日期"),
							Input({ type: "date", value: from, "aria-label": "日期从", onChange: (e) => setFrom(e.target.value) }),
							h("span", { className: "fs-unit" }, "到"),
							Input({ type: "date", value: to, "aria-label": "日期到", onChange: (e) => setTo(e.target.value) })),
						narrowed ? Button({ variant: "ghost", onClick: clearFilters }, "清除筛选") : null),
					bulkBar,
					owner !== "all" ? h("div", { className: "fs-row" },
						Input({ value: adding, className: "wide", disabled: busy, placeholder: "手动记一条", "aria-label": "手动记一条", onChange: (e) => setAdding(e.target.value), onKeyDown: (e) => { if (e.key === "Enter" && adding.trim() && !busy) add(); } }),
						Button({ disabled: busy || adding.trim() === "", onClick: add }, "记下")) : null,
					h("div", { className: refetching ? "fs-list fs-refetching" : "fs-list", ref: listRef }, memories.length === 0
						? (narrowed
							? renderEmpty(ui, { icon: "search", title: "没有符合条件的记忆", desc: qApplied ? `没有找到包含「${qApplied}」的记忆，试试调整或清除筛选` : "当前筛选条件下没有记忆", action: Button({ variant: "ghost", onClick: clearFilters }, "清除筛选") }, "没有符合条件的记忆")
							: renderEmpty(ui, { icon: "search", title: "还没有记忆", desc: "聊天之后她会自己记下重要的事；也可以先选一个人手动记一条", action: typeof goSetting === "function" ? Button({ variant: "ghost", onClick: () => goSetting("backups") }, "去导入聊天记录") : undefined }, "还没有记忆"))
						: memories.map((m) => h(MemoryItem, { key: m.id, m, ui, api, notify, refresh: load, curGen: data?.currentGenerationId ?? 1, selectable: bulk, selected: sel.has(m.id), onSelect }))),
					(data?.matchedTotal ?? 0) > pageSize ? h("div", { className: "fs-row" },
						Button({ variant: "ghost", disabled: page === 0 || refetching, onClick: () => setPage(page - 1) }, "上一页"),
						Muted(`第 ${page + 1} / ${Math.ceil(data.matchedTotal / pageSize)} 页`),
						Button({ variant: "ghost", disabled: (page + 1) * pageSize >= data.matchedTotal || refetching, onClick: () => setPage(page + 1) }, "下一页")) : null),
				pendings.length === 0 ? null : Group({ title: "待办", aside: Tag(String(pendings.length), "outline") },
					h("div", { className: "fs-list", ref: pendingsRef }, pendings.map((p) => {
						const meta = [p.status === "failed" ? Tag(`没发出去（试了 ${p.attempts ?? 0} 次）`, "danger", { key: "f" }) : null, p.channelId ?? ""].filter(Boolean);
						return h("div", { className: "fs-item", key: p.id, "data-flip-key": String(p.id) },
							Muted(props.fmtDueAt(p.dueAt), { className: "fs-unit num" }),
							h("span", { className: "fs-item-main", title: p.reason }, p.reason),
							// 重试到放弃的也列出来：以前它悄悄消失，主人以为提醒还在（#80）
							meta.length > 0 ? h("span", { className: "fs-item-meta" }, ...meta) : null,
							typeof IconButton === "function" ? IconButton("close", "删除待办", () => dropPending(p.id)) : Button({ variant: "ghost", onClick: () => dropPending(p.id) }, "删除"));
					})))) : null,
				section === "weekly" ? h(WeeklyPanel, { ui, api, notify, onDone: load }) : null,
				section === "archives" ? h(StoragePanel, { ui, api, notify }) : null,
				section === "backups" ? h(ImportBackup, { ui, api, notify, relTime: props.relTime, onDone: load }) : null,
				confirmNode);
		}

		// ── 动态：为什么回 / 为什么没回 / 想起了什么 ──
		const KINDS = {
			reply: ["要回", "info"], interject: ["插话", "info"], sent: ["已发", "success"], silent: ["没说", "outline"],
			memorize: ["只记", "outline"], paused: ["暂停", "warning"], resumed: ["恢复", "success"], failed: ["失败", "danger"],
			recalled: ["撤回", "outline"], command: ["命令", "info"], proactive: ["主动", "info"], digest: ["记下", "success"],
			filtered: ["改写", "outline"], diary: ["日记", "success"], browse: ["刷视频", "outline"], share: ["分享", "success"], post: ["发动态", "success"], comment: ["评论区", "info"], mood: ["心情", "info"], poke: ["戳回", "info"], react: ["回应", "info"],
			// 发出去了但回读没看到 —— 抖音风控会静默吞消息，这种要跟「失败」区分开
			unconfirmed: ["可能被吞", "warning"],
			relay: ["转达", "success"],
			session: ["会话", "warning"],
			dsh: ["桌面", "outline"]
		};
		/** 单张图上限：跟后端 `IMPORT_BYTES_MAX` 对齐（原始二进制上传，不再有 base64 膨胀）。 */
		const IMPORT_MAX_BYTES = 20 * 1024 * 1024;

		/** 一张表情：名字能直接改（失焦 / 回车保存，Esc 撤销），标签能补（老表情没标签就进不了「按感觉挑」），也能删 */
		function StickerCard({ x, api, apiBase, notify, refresh, relTime, ui, onRemove, flipKey }) {
			const { h, Input, IconButton, Tag } = ui;
			const base = x.file.replace(/\.[a-z]+$/i, "");
			const [name, setName] = react.useState(base);
			// 标签草稿：null = 收着；开着时是输入框里的串（顿号 / 逗号分隔都认，后端会洗）
			const [tags, setTags] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [imgErr, setImgErr] = react.useState(false);
			const saving = react.useRef(false);
			const done = react.useRef(false);
			const skipName = react.useRef(false);
			const tagSaving = react.useRef(false);
			const figureRef = react.useRef(null);
			const restoreFocusRef = react.useRef(false);
			react.useEffect(() => { setName(base); done.current = false; }, [base]);
			react.useEffect(() => { setImgErr(false); }, [x.file, x.workspacePath]);
			react.useEffect(() => {
				if (tags === null && restoreFocusRef.current) {
					restoreFocusRef.current = false;
					const root = figureRef.current;
					const btn = root?.querySelector?.("[data-fs-tag-trigger]") ?? root?.querySelector?.('button[aria-label^="编辑标签"]');
					btn?.focus?.();
				}
			}, [tags]);
			async function save() {
				if (saving.current || done.current || busy) return;
				if (skipName.current) { skipName.current = false; return; }
				const next = name.trim();
				if (next === "" || next === base) { setName(base); return; }
				saving.current = true; setBusy(true);
				try {
					const r = await api("POST", "/stickers/rename", { file: x.file, workspacePath: x.workspacePath, name: next });
					if (r?.ok) { done.current = true; notify("改好了", { tone: "success" }); refresh(); }
					else { notify(r?.error ?? "改名失败", { tone: "error" }); setName(base); }
				} finally {
					saving.current = false; setBusy(false);
				}
			}
			const current = (x.tags ?? []).join("、");
			// Esc 是「撤销」：要跳过紧接着那次 blur 的保存，否则撤销完还是把草稿存进去了
			const skipped = react.useRef(false);
			async function saveTags() {
				if (tags === null || busy || tagSaving.current) return;
				if (skipped.current) { skipped.current = false; return; }
				const next = tags.trim();
				if (next === current) { setTags(null); return; }
				tagSaving.current = true; setBusy(true);
				try {
					// 保存后向量由后端作废，下次「按感觉挑」自己懒补 —— 这里不用额外触发
					const r = await api("POST", "/stickers/tags", { file: x.file, workspacePath: x.workspacePath, tags: next });
					if (r?.ok) { setTags(null); notify(r.tags?.length ? `标签：${r.tags.join("、")}` : "标签清空了", { tone: "success" }); refresh(); }
					else { restoreFocusRef.current = false; notify(r?.error ?? "保存标签失败", { tone: "error" }); }
				} finally {
					tagSaving.current = false; setBusy(false);
				}
			}
			const tip = [x.file, x.tracked ? (x.from === "主人" ? "主人导入的" : x.from ? `从 ${x.from} 那里` : "") : "主人自己放进目录的", x.summary, x.tags?.length ? x.tags.join("、") : "", relTime(x.at, Date.now())].filter(Boolean).join("\n");
			const stickerTags = Array.isArray(x.tags) ? x.tags : [];
			return h("figure", { ref: figureRef, className: "fs-sticker", title: tip, "data-flip-key": flipKey },
				imgErr
					? h("div", { className: "fs-empty-icon", role: "img", "aria-label": `${base} 图片加载失败`, style: { width: "80px", height: "80px" } }, typeof ui.Icon === "function" ? ui.Icon("close", 18) : "×")
					: h("img", { alt: base, width: 80, height: 80, loading: "lazy", decoding: "async", onError: () => setImgErr(true), src: `${apiBase}/stickers/file?file=${encodeURIComponent(x.file)}&ws=${encodeURIComponent(x.workspacePath)}` }),
				h("figcaption", null,
					Input({ value: name, "aria-label": `给 ${x.file} 改名`, disabled: busy,
						onFocus: () => { skipName.current = false; },
						onChange: (e) => { skipName.current = false; setName(e.target.value); },
						onBlur: save,
						onKeyDown: (e) => {
							if (e.isComposing) return;
							if (e.key === "Enter") { e.preventDefault?.(); save(); e.currentTarget?.blur?.(); }
							else if (e.key === "Escape") { e.preventDefault?.(); skipName.current = true; setName(base); e.currentTarget?.blur?.(); }
						} }),
					tags === null ? null : Input({ value: tags, "aria-label": `给 ${x.file} 改标签`, placeholder: "得意、猫", autoFocus: true, disabled: busy,
						onFocus: () => { skipped.current = false; },
						onChange: (e) => { skipped.current = false; setTags(e.target.value); },
						onBlur: saveTags,
						onKeyDown: (e) => {
							if (e.isComposing) return;
							if (e.key === "Enter") { e.preventDefault?.(); restoreFocusRef.current = true; saveTags(); }
							else if (e.key === "Escape") { e.preventDefault?.(); restoreFocusRef.current = true; skipped.current = true; setTags(null); }
						} })),
				tags === null ? (stickerTags.length > 0
					? h("div", { className: "fs-sticker-tags", title: stickerTags.join("、") },
						h("span", { className: "fs-sticker-tag-line" }, stickerTags.slice(0, 3).join(" · ")),
						stickerTags.length > 3 ? Tag(`+${stickerTags.length - 3}`, "outline") : null)
					: h("div", { className: "fs-sticker-empty-tag" }, "未打标签")) : null,
				IconButton("edit", stickerTags.length ? `编辑标签（现在：${current}）` : "编辑标签", () => setTags(tags === null ? current : null), { className: "fs-icon-btn fs-native-icon fs-sticker-tag-btn", "data-fs-tag-trigger": "true", disabled: busy }),
				IconButton("close", `删除 ${x.file}`, () => onRemove(x), { disabled: busy }));
		}

		/** 表情包：她收藏的 + 主人自己放进 _stickers 的（动态页底部） */
		function StickerShelf({ api, apiBase, notify, relTime, ui }) {
			const { h, Group, Tag, Input, Row, Button, Muted, Switch, Num } = ui;
			const [data, load, err] = usePoll(api, "/stickers/state", 15000, true, ui?.startVisibleInterval);
			const [busy, setBusy] = react.useState(false);
			const [backfilling, setBackfilling] = react.useState(false);
			const [uploadProgress, setUploadProgress] = react.useState(null);
			const [saving, setSaving] = react.useState(false);
			const [biliPanelOpt, setBiliPanelOpt] = react.useState(null);
			const [hiddenStickers, setHiddenStickers] = react.useState(() => new Set());
			// 数字框的草稿值：null = 还没动过（显示真值），改了才有值；失焦才提交
			const [listedDraft, setListedDraft] = react.useState(null);
			const [query, setQuery] = react.useState("");
			const [onlyUntagged, setOnlyUntagged] = react.useState(false);
			const [limit, setLimit] = react.useState(60);
			const picker = react.useRef(null);
			const mountedRef = react.useRef(true);
			react.useEffect(() => () => { mountedRef.current = false; }, []);
			react.useEffect(() => { setBiliPanelOpt(null); }, [data?.config?.biliPanel]);
			react.useEffect(() => {
				if (!Array.isArray(data?.items)) return;
				const live = new Set(data.items.filter((x) => x.exists).map((x) => `${x.workspacePath}/${x.file}`));
				setHiddenStickers((prev) => {
					if (prev.size === 0) return prev;
					let changed = false;
					const next = new Set();
					for (const k of prev) {
						if (live.has(k)) next.add(k);
						else changed = true;
					}
					return changed ? next : prev;
				});
			}, [data?.items]);
			react.useEffect(() => { setLimit(60); }, [query, onlyUntagged]);
			// 最近的排前面：主人刚放进目录的图不会被收藏记录挤出前 60 张
			const items = (data?.items ?? []).filter((x) => x.exists && !hiddenStickers.has(`${x.workspacePath}/${x.file}`)).slice().sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
			const qNorm = query.trim().toLowerCase();
			const filtered = items.filter((x) => {
				if (onlyUntagged && (x.tags ?? []).length > 0) return false;
				if (qNorm !== "") {
					const fileMatch = String(x.file ?? "").toLowerCase().includes(qNorm);
					const tagMatch = (x.tags ?? []).some((t) => String(t).toLowerCase().includes(qNorm));
					if (!fileMatch && !tagMatch) return false;
				}
				return true;
			});
			const visibleStickers = filtered.slice(0, limit);
			const hasMore = filtered.length > visibleStickers.length;
			const stickerFlipKey = visibleStickers.map((x) => `${x.workspacePath}/${x.file}`).join(",");
			const stickersRef = typeof ui.useFlipList === "function" ? ui.useFlipList(stickerFlipKey) : undefined;
			if (!data) return err ? renderError(ui, "表情包读取失败", err, load) : renderLoading(ui, "cards", 6);
			if (data.ok === false) return renderError(ui, "表情包暂不可用", data.error, load);
			const cfg = data.config ?? {};
			const panelOn = biliPanelOpt !== null ? biliPanelOpt : cfg.biliPanel === true;
			const anyBusy = busy || backfilling || saving || Boolean(uploadProgress);
			async function saveConfig(patch, doneText) {
				if (saving) return;
				const hasPanel = Object.prototype.hasOwnProperty.call(patch, "biliPanel");
				if (hasPanel) setBiliPanelOpt(Boolean(patch.biliPanel));
				setSaving(true);
				try {
					const r = await api("POST", "/stickers/config", patch);
					if (r?.ok) {
						notify(doneText, { tone: "success" });
						if (mountedRef.current) {
							const fresh = await load();
							if (mountedRef.current && hasPanel && fresh) setBiliPanelOpt(null);
						}
					} else {
						if (mountedRef.current && hasPanel) setBiliPanelOpt(null);
						notify(r?.error ?? "保存失败", { tone: "error" });
					}
				} finally {
					if (mountedRef.current) setSaving(false);
				}
			}
			function remove(x) {
				const key = `${x.workspacePath}/${x.file}`;
				if (anyBusy || hiddenStickers.has(key)) return;
				const hide = () => { if (mountedRef.current) setHiddenStickers((prev) => { const next = new Set(prev); next.add(key); return next; }); };
				const show = () => { if (mountedRef.current) setHiddenStickers((prev) => { const next = new Set(prev); next.delete(key); return next; }); };
				runUndoable(ui, notify, {
					label: `已删除表情包「${x.file}」`,
					apply: hide,
					undo: show,
					commit: async () => {
						const r = await api("POST", "/stickers/delete", { file: x.file, workspacePath: x.workspacePath });
						if (!r?.ok) return { ok: false, error: r?.error ?? "删除失败" };
						if (mountedRef.current) {
							const fresh = await load();
							if (mountedRef.current && fresh) show();
						}
						return r;
					}
				});
			}
			async function importFiles(files) {
				const list = Array.from(files ?? []);
				if (list.length === 0 || anyBusy) return;
				setBusy(true);
				let doneCount = 0; let skipped = 0; let failed = 0; let full = false;
				const errors = [];
				try {
					for (let i = 0; i < list.length; i++) {
						const f = list[i];
						setUploadProgress({ current: i + 1, total: list.length });
						if (f.size > IMPORT_MAX_BYTES) { skipped++; continue; }
						// 🔴 直接发 File 本体（原始二进制），不再读成 base64。
						// base64 有 33% 膨胀，而且客户端要 4× 峰值内存（读→切片→stringify→编码），
						// 服务端还要再吃 2.4×；中文文件名更糟（V8 整串升 TwoByte，再翻倍）。
						// 改成流式写盘后，内存几乎不随文件大小增长。
						// 文件名走查询串（放 header 里中文会抛）。
						const r = await api("POST", `/stickers/import?name=${encodeURIComponent(f.name.replace(/\.[a-z]+$/i, ""))}`, f, { raw: true });
						if (r?.ok) doneCount++;
						else if (r?.full === true) { failed++; full = true; errors.push(`${f.name}：${r?.error ?? "_stickers 满了"}`); break; }
						else if (r?.dup === true) { errors.push(`${f.name}：${r?.error ?? "已经有了"}`); }
						else { failed++; errors.push(`${f.name}：${r?.error ?? "导入失败"}`); }
					}
				} finally {
					setUploadProgress(null);
					setBusy(false);
				}
				const parts = [];
				if (doneCount > 0) parts.push(`导入了 ${doneCount} 张`);
				if (skipped > 0) parts.push(`${skipped} 张超过 ${Math.round(IMPORT_MAX_BYTES / 1024 / 1024)}MB 跳过`);
				if (failed > 0) parts.push(`${failed} 张没导进去`);
				if (full) parts.push("_stickers 满了");
				const summary = parts.length > 0 ? parts.join("，") : "没有导入";
				notify(errors.length > 0 ? `${summary}（${errors.join("；")}）` : summary, { tone: failed > 0 ? "warn" : doneCount > 0 ? "success" : "info" });
				load();
			}
			// 没标签的进不了「按感觉挑」的池子（pickByFeel 只认有标签的），所以这个数字是问题的入口
			// 文件已经没了的记录不算：它永远打不上标签，留在数字里只会让人一直点「补标签」（#118）
			const untaggedCount = items.filter((x) => (x.tags ?? []).length === 0 && x.exists !== false).length;
			async function backfill() {
				if (anyBusy || untaggedCount === 0) return;
				setBackfilling(true);
				const r = await api("POST", "/stickers/backfill", { workspacePath: data.workspacePath ?? "" });
				setBackfilling(false);
				if (!r?.ok) { notify(r?.error ?? "补标签失败", { tone: "error" }); return; }
				const parts = [`${r.tagged} 张打上了标签`];
				if (r.skipped > 0) parts.push(`${r.skipped} 张没打上`);
				if (r.embedded > 0) parts.push(`${r.embedded} 张补了向量`);
				const summary = parts.join("，");
				// 一张都没打上时把后端给的失败原因直接显示出来，别让人去翻日志
				notify(r.hint ? `${summary}：${r.hint}` : summary, { tone: r.tagged > 0 ? "success" : "warn" });
				load();
			}

			return Group({ title: "管理与收藏", aside: items.length ? h("span", { className: "fs-group-aside" }, filtered.length !== items.length ? Muted(`匹配 ${filtered.length} / ${items.length} 张`) : hasMore ? Muted(`显示 ${visibleStickers.length} / ${filtered.length} 张`) : null, Tag(String(items.length), "outline")) : null },
				// B站 私信能用平台自带的表情：正文写 [doge] 这种码，服务端自己渲染成图。
				// 默认关——要打一次面板接口，且面板按账号不同，先确认拿得到再开。
				Row({ title: "B站私信用平台小表情",
					desc: panelOn ? "正文里写 [doge] 这类码就会变成表情" : "开了之后，她在 B站私信里可以用 B站自带的表情" },
					panelOn ? Tag("开着", "outline") : null,
					h(Switch, { label: "B站私信用平台小表情", disabled: anyBusy,
						checked: panelOn,
						onChange: (v) => saveConfig({ biliPanel: v }, v ? "她可以在 B站私信里用平台表情了" : "不再用平台表情") })),
				panelOn ? Row({ title: "最多告诉她几个", desc: "面板有 400 多个，提示词放不下" },
					// 失焦才存：每敲一个字就发一次请求，既费接口又会把中间值（「3」）存进去
					// value 永远是「看得见的值」：没动过就显示配置里的真值，不会是空白
					Num({ min: 0, max: 60, value: listedDraft ?? (cfg.biliPanelListed ?? 30), disabled: anyBusy, "aria-label": "最多告诉她几个",
						onChange: (e) => setListedDraft(e.target.value),
						onKeyDown: (e) => { if (e.key === "Enter") e.currentTarget?.blur?.(); else if (e.key === "Escape") setListedDraft(null); },
						onBlur: () => {
							const raw = String(listedDraft ?? "").trim();
							setListedDraft(null);
							if (raw === "" || Number(raw) === (cfg.biliPanelListed ?? 30)) return; // 空 / 没变：还原成真值
							saveConfig({ biliPanelListed: Number(raw) }, "个数改了");
						} }), Muted("个")) : null,
				Row({ title: "导入本地图片" },
					h("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", multiple: true, ref: picker, className: "fs-hidden", "aria-label": "选要导入的表情图", onChange: (e) => {
						// 🔴 先 Array.from 做快照，再清空 input。
						// 以前先存 e.target.files（活的 FileList）再清空 value —— HTML 规范里
						// 设置 value="" 会清空 selected files 列表，FileList 跟着变空，
						// 于是 importFiles() 拿到 0 张，**连 /stickers/import 都不发**，表现为「选图后毫无反应」。
						const files = Array.from(e.target.files ?? []);
						e.target.value = "";
						importFiles(files);
					} }),
					Button({ variant: "ghost", disabled: anyBusy, "aria-label": "导入本地图片", onClick: () => picker.current?.click() }, uploadProgress ? `导入中 ${uploadProgress.current}/${uploadProgress.total}` : busy ? "导入中…" : "选图导入"),
					Muted("不占每天收藏的额度")),
				// 老表情补标签：没标签的进不了「按感觉挑」的池子，她就只会反复用那几张有标签的
				Row({ title: "给没标签的表情补标签",
					desc: "让模型看一眼图，打上「得意 / 看戏 / 表示同意」这类短词，之后她才能按感觉挑" },
					Muted(untaggedCount > 0 ? `${untaggedCount} 张没标签` : "都打上了"),
					Button({ variant: "ghost", disabled: anyBusy || untaggedCount === 0, "aria-label": "补标签", onClick: backfill }, backfilling ? "补标签中…" : "补标签")),
				items.length > 0 ? h("div", { className: "fs-row" },
					h("div", { className: "fs-inline-ctl" },
						Input({ value: query, "data-fs-search": "true", placeholder: "搜文件名或标签（/）", "aria-label": "搜表情包", onChange: (e) => setQuery(e.target.value), onKeyDown: (e) => { if (e.isComposing) return; if (e.key === "Escape") { e.preventDefault?.(); if (query) setQuery(""); else e.currentTarget?.blur?.(); } } }),
						query !== "" ? Button({ variant: "ghost", "aria-label": "清空搜索", onClick: () => setQuery("") }, "清空") : null,
						ui.Pill({ active: onlyUntagged, className: "fs-pill", "aria-pressed": onlyUntagged, onClick: () => setOnlyUntagged((v) => !v), children: untaggedCount > 0 ? `仅看未打标签 ${untaggedCount}` : "仅看未打标签" }))) : null,
				items.length === 0
					? renderEmpty(ui, { icon: "search", title: "还没有表情包", desc: "聊天里看到喜欢的，她会自己存下来；也可以点「选图导入」或把图片放进工作区的 _stickers 目录" }, "还没有表情包。聊天里看到喜欢的，她会自己存下来；你也可以直接把图片放进工作区的 _stickers 目录")
					: filtered.length === 0
						? renderEmpty(ui, { icon: "search", title: "没有符合条件的表情包", desc: qNorm ? `没有找到匹配「${query.trim()}」的表情包` : "当前所有表情包都已打上标签", action: Button({ variant: "ghost", onClick: () => { setQuery(""); setOnlyUntagged(false); } }, "查看全部") }, "没有符合条件的表情包")
						: h(react.Fragment, null,
							h("div", { className: "fs-stickers", ref: stickersRef }, visibleStickers.map((x) => {
								const flipKey = `${x.workspacePath}/${x.file}`;
								return h(StickerCard, { key: flipKey, flipKey, x, api, apiBase, notify, refresh: load, relTime, ui, onRemove: remove });
							})),
							hasMore ? h("div", { className: "fs-pag-bar" }, Button({ variant: "ghost", onClick: () => setLimit((n) => n + 60) }, `加载更多（还剩 ${filtered.length - visibleStickers.length} 张）`)) : null));
		}

		/** 一个群 / 私聊学到的说法 */
		function SlangGroupCard({ g, api, notify, relTime, ui, onChanged }) {
			const { h, Group, Row, Input, Button, IconButton, Tag, Muted, Empty } = ui;
			const [style, setStyle] = react.useState(g.style ?? "");
			react.useEffect(() => { setStyle(g.style ?? ""); }, [g.style]);
			const [term, setTerm] = react.useState("");
			const [meaning, setMeaning] = react.useState("");
			const [when, setWhen] = react.useState("");
			const [how, setHow] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [hiddenTerms, setHiddenTerms] = react.useState(() => new Set());
			const [hiddenWays, setHiddenWays] = react.useState(() => new Set());
			const mountedRef = react.useRef(true);
			const onChangedRef = react.useRef(onChanged);
			onChangedRef.current = onChanged;
			react.useEffect(() => () => { mountedRef.current = false; }, []);
			react.useEffect(() => {
				const live = new Set((g.terms ?? []).map((t) => t.term));
				setHiddenTerms((prev) => {
					if (prev.size === 0) return prev;
					let changed = false;
					const next = new Set();
					for (const k of prev) {
						if (live.has(k)) next.add(k);
						else changed = true;
					}
					return changed ? next : prev;
				});
			}, [g.terms]);
			react.useEffect(() => {
				const live = new Set((g.expressions ?? []).map((w) => w.id));
				setHiddenWays((prev) => {
					if (prev.size === 0) return prev;
					let changed = false;
					const next = new Set();
					for (const k of prev) {
						if (live.has(k)) next.add(k);
						else changed = true;
					}
					return changed ? next : prev;
				});
			}, [g.expressions]);
			const isGroup = g.kind !== "private";
			const isGlobal = g.kind === "global";
			const visibleTerms = (g.terms ?? []).filter((t) => !hiddenTerms.has(t.term));
			const visibleWays = (g.expressions ?? []).filter((w) => !hiddenWays.has(w.id));
			const termsFlipKey = visibleTerms.map((t) => t.term).join("\0");
			const waysFlipKey = visibleWays.map((w) => String(w.id)).join(",");
			const termsRef = typeof ui.useFlipList === "function" ? ui.useFlipList(termsFlipKey) : undefined;
			const waysRef = typeof ui.useFlipList === "function" ? ui.useFlipList(waysFlipKey) : undefined;
			async function edit(body, okText) {
				if (busy) return false;
				setBusy(true);
				try {
					const r = await api("POST", "/slang/edit", { channelId: g.channelId, ...body });
					if (r?.ok) { if (okText) notify(okText, { tone: "success" }); onChanged(); return true; }
					notify(r?.error ?? "保存失败", { tone: "error" });
					return false;
				} finally {
					if (mountedRef.current) setBusy(false);
				}
			}
			async function learn() {
				if (busy) return;
				setBusy(true);
				const r = await api("POST", "/slang/learn", { channelId: g.channelId });
				if (mountedRef.current) setBusy(false);
				const got = [r?.added ? `${r.added} 个新梗` : "", r?.expressionsAdded ? `${r.expressionsAdded} 种新的说话方式` : ""].filter(Boolean).join("、");
				if (r?.ok) { notify(got ? `学到 ${got}` : "没学到新的", { tone: got ? "success" : "info" }); onChanged(); } else notify(r?.error ?? "没学成", { tone: "error" });
			}
			const commitStyle = () => {
				if (busy) return;
				if (style !== (g.style ?? "")) edit({ style }, "改好了");
			};
			const add = async () => {
				if (busy || !term.trim() || !meaning.trim()) return;
				if (await edit({ add: { term: term.trim(), meaning: meaning.trim() } }, "加上了")) {
					setTerm("");
					setMeaning("");
				}
			};
			const addWay = async () => {
				if (busy || !when.trim() || !how.trim()) return;
				if (await edit({ addExpression: { situation: when.trim(), style: how.trim() } }, "加上了")) {
					setWhen("");
					setHow("");
				}
			};
			const removeTerm = (t) => {
				if (busy || hiddenTerms.has(t.term)) return;
				const hide = () => { if (mountedRef.current) setHiddenTerms((prev) => { const next = new Set(prev); next.add(t.term); return next; }); };
				const show = () => { if (mountedRef.current) setHiddenTerms((prev) => { const next = new Set(prev); next.delete(t.term); return next; }); };
				runUndoable(ui, notify, {
					label: `已删除说法「${t.term}」`,
					apply: hide,
					undo: show,
					commit: async () => {
						const r = await api("POST", "/slang/edit", { channelId: g.channelId, remove: t.term });
						if (!r?.ok) return { ok: false, error: r?.error ?? "删除失败" };
						if (mountedRef.current) {
							const fresh = await onChangedRef.current?.();
							if (mountedRef.current && fresh) show();
						}
						return r;
					}
				});
			};
			const removeWay = (w) => {
				if (busy || hiddenWays.has(w.id)) return;
				const hide = () => { if (mountedRef.current) setHiddenWays((prev) => { const next = new Set(prev); next.add(w.id); return next; }); };
				const show = () => { if (mountedRef.current) setHiddenWays((prev) => { const next = new Set(prev); next.delete(w.id); return next; }); };
				runUndoable(ui, notify, {
					label: `已删除说话方式「${w.style}」`,
					apply: hide,
					undo: show,
					commit: async () => {
						const r = await api("POST", "/slang/edit", { channelId: g.channelId, removeExpression: w.id });
						if (!r?.ok) return { ok: false, error: r?.error ?? "删除失败" };
						if (mountedRef.current) {
							const fresh = await onChangedRef.current?.();
							if (mountedRef.current && fresh) show();
						}
						return r;
					}
				});
			};
			return Group({ title: isGlobal ? "所有聊天都能用" : `${isGroup ? "群里的说法" : "私聊学到的"} · ${g.title || g.channelId}`, tip: isGlobal ? "手动加在这里，每个群和私聊都能用" : undefined, aside: isGlobal ? null : h("span", { className: "fs-group-aside" },
				Muted(`${g.learnedAt ? `${relTime(g.learnedAt, Date.now())}学的` : "还没学过"} · 攒了 ${g.lines} 句`),
				Button({ variant: "ghost", disabled: busy, onClick: learn }, busy ? "学习中" : "现在学一次")) },
				isGlobal ? null : Row({ title: "说话风格", desc: g.styleByUser ? "你改过，不会被覆盖" : undefined },
					Input({ value: style, disabled: busy, "aria-label": "说话风格", placeholder: "学到了会写在这里", onChange: (e) => setStyle(e.target.value), onBlur: commitStyle, onKeyDown: (e) => { if (e.key === "Enter") { e.preventDefault?.(); commitStyle(); } else if (e.key === "Escape") setStyle(g.style ?? ""); } })),
				visibleTerms.length === 0 ? Empty("还没有学到梗") : h("div", { className: "fs-list", ref: termsRef }, visibleTerms.map((t) => h("div", { className: "fs-read-item", key: t.term, "data-flip-key": t.term, title: t.example || undefined },
					h("div", { className: "fs-read-head" },
						h("b", { className: "fs-strong" }, t.term),
						h("span", { className: "fs-read-text" }, t.meaning),
						h("span", { className: "fs-read-actions" }, IconButton("close", `删除 ${t.term}`, () => removeTerm(t), { disabled: busy }))),
					(t.byUser || t.from === "maibot") ? h("div", { className: "fs-read-foot" },
						t.byUser ? Tag("手动", "outline") : Tag("麦麦", "outline")) : null))),
				Row({ title: "加一个梗", stack: true },
					h("div", { className: "fs-inline-ctl" },
						Input({ value: term, disabled: busy, placeholder: "说法", "aria-label": "说法", onChange: (e) => setTerm(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") add(); } }),
						Input({ value: meaning, disabled: busy, placeholder: "什么意思", "aria-label": "什么意思", onChange: (e) => setMeaning(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") add(); } }),
						Button({ disabled: busy || !term.trim() || !meaning.trim(), onClick: add }, "添加"))),
				Row({ title: "说话方式", desc: `从${isGroup ? "群友" : "对方"}的话里学的，学到次数越多越常用；她自己说的不学` }, visibleWays.length ? Tag(String(visibleWays.length), "outline") : null),
				visibleWays.length === 0 ? Empty("还没学到说话方式") : h("div", { className: "fs-list", ref: waysRef }, visibleWays.map((w) => h("div", { className: "fs-read-item", key: w.id, "data-flip-key": String(w.id), title: w.example ? `原话：${w.example}` : undefined },
					h("div", { className: "fs-read-head" },
						h("span", { className: "fs-read-text" }, Muted(`当${w.situation}时`), " ", h("b", { className: "fs-strong" }, w.style)),
						h("span", { className: "fs-read-actions" }, IconButton("close", `删除 ${w.style}`, () => removeWay(w), { disabled: busy }))),
					h("div", { className: "fs-read-foot" },
						w.byUser ? Tag("手动", "outline") : w.from === "maibot" ? Tag(`麦麦 · ${w.count ?? 1} 次`, "outline") : Muted(`学到 ${w.count ?? 1} 次`))))),
				Row({ title: "加一种说法", stack: true },
					h("div", { className: "fs-inline-ctl" },
						Input({ value: when, disabled: busy, placeholder: "什么时候", "aria-label": "什么时候", onChange: (e) => setWhen(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") addWay(); } }),
						Input({ value: how, disabled: busy, placeholder: "怎么说", "aria-label": "怎么说", onChange: (e) => setHow(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") addWay(); } }),
						Button({ disabled: busy || !when.trim() || !how.trim(), onClick: addWay }, "添加"))));
		}

		function SlangShelf({ api, notify, relTime, ui, goSetting }) {
			const { h, Group, Button } = ui;
			const [data, load, err] = usePoll(api, "/slang/state", 0, true, ui?.startVisibleInterval);
			const [busy, setBusy] = react.useState(false);
			if (!data) return err ? renderError(ui, "说法读取失败", err, load) : renderLoading(ui, "group", 4);
			if (data.ok === false) return renderError(ui, "说法暂不可用", data.error, load);
			const groups = data.groups ?? [];
			if (groups.length === 0) {
				if (data.config?.enabled === false) {
					return Group({ title: "学到的说法" }, renderEmpty(ui, {
						icon: "search",
						title: "自动学说法已关闭",
						desc: "开启后，她会从群聊和私聊里学梗、说话风格与常用表达方式",
						action: Button({ variant: "primary", disabled: busy, onClick: async () => {
							if (busy) return;
							setBusy(true);
							const r = await api("POST", "/slang/config", { enabled: true });
							setBusy(false);
							if (r?.ok) { notify("已开启学说法", { tone: "success" }); load(); } else notify(r?.error ?? "开启失败", { tone: "error" });
						} }, busy ? "开启中…" : "开启自动学习")
					}, "自动学说法已关闭"));
				}
				return Group({ title: "学到的说法" }, renderEmpty(ui, {
					icon: "search",
					title: "还没有学到说法",
					desc: "群里、私聊里的话攒够了，她会自己学梗、说话风格和说话方式；也可以在「导入与备份」导入麦麦数据库里的表达",
					action: typeof goSetting === "function" ? Button({ variant: "ghost", onClick: () => goSetting("backups") }, "去导入与备份") : undefined
				}, "群里、私聊里的话攒够了，她会自己学梗、说话风格和说话方式"));
			}
			return h(react.Fragment, null, groups.map((g) => h(SlangGroupCard, { key: g.channelId, g, api, notify, relTime, ui, onChanged: load })));
		}

		// 未提供召回诊断的事件（如要回、心情、记下、重发）不能被推断为「没组装」。
		function recallStatus(d) {
			if (!d.recallChecked && !d.recallAt && !d.recallMiss) return null;
			const missWhy = d.recallMiss === "notMounted"
				? "瞬态块压根没挂上（这个会话的人格卡/上下文注册失败，插件启动时可能没挂成）"
				: d.recallMiss === "noSession"
					? "瞬态块跑了但找不到这个会话的登记（重启后 agent 复用了旧 id，或这一轮没走我们的 beginTurn）"
					: "这一轮没组装记忆（瞬态块没跑）";
			return { badge: !d.recallAt ? "记忆没进这轮" : d.speakerUnknown ? "认不出是谁" : d.memories?.length ? `想起 ${d.memories.length}` : "没召回到",
				tone: !d.recallAt || d.speakerUnknown ? "warning" : null, missWhy: !d.recallAt ? missWhy : "" };
		}

		const ACT_FILTERS = [
			{ id: "all", label: "全部", match: () => true },
			{ id: "chat", label: "回复与互动", match: (d) => ["reply", "interject", "sent", "silent", "command", "proactive", "poke", "react", "relay", "comment"].includes(d.kind) },
			{ id: "memory", label: "记忆与日常", match: (d) => ["memorize", "digest", "filtered", "diary", "browse", "share", "post", "mood", "recalled"].includes(d.kind) },
			{ id: "alert", label: "异常与警告", match: (d) => ["failed", "paused", "unconfirmed", "session"].includes(d.kind) || (d.recallChecked && !d.recallAt) || d.speakerUnknown }
		];

		function ActivityPane({ api, apiBase, notify, relTime, ui, goSetting, section = "activity" }) {
			const { h, Group, Tag, Button, Muted } = ui;
			const [actFilter, setActFilter] = react.useState("all");
			const [resumingIds, setResumingIds] = react.useState(() => new Set());
			const mountedRef = react.useRef(true);
			react.useEffect(() => () => { mountedRef.current = false; }, []);
			const [data, load, err] = usePoll(api, "/activity", 3000, section === "activity", ui?.startVisibleInterval);
			react.useEffect(() => {
				if (!Array.isArray(data?.paused)) return;
				const live = new Set(data.paused.map((p) => p.channelId));
				setResumingIds((prev) => {
					if (prev.size === 0) return prev;
					let changed = false;
					const next = new Set();
					for (const id of prev) {
						if (live.has(id)) next.add(id);
						else changed = true;
					}
					return changed ? next : prev;
				});
			}, [data?.paused]);
			const decisions = data?.decisions ?? [];
			const pausedList = (data?.paused ?? []).filter((p) => !resumingIds.has(p.channelId));
			const activeFilter = ACT_FILTERS.find((f) => f.id === actFilter) ?? ACT_FILTERS[0];
			const shownDecisions = decisions.filter(activeFilter.match);
			const seenStepKeys = new Map();
			const stepKeys = shownDecisions.map((d) => {
				if (d.id != null) return String(d.id);
				const base = `${d.at ?? ""}-${d.kind ?? ""}-${d.channelId ?? ""}-${d.title ?? ""}`;
				const count = seenStepKeys.get(base) ?? 0;
				seenStepKeys.set(base, count + 1);
				return count === 0 ? base : `${base}#${count}`;
			});
			const stepsRef = typeof ui.useFlipList === "function" ? ui.useFlipList(stepKeys.join(",")) : undefined;
			if (section === "activity" && !data) {
				return err ? renderError(ui, "动态读取失败", err, load) : renderLoading(ui, "list", 6);
			}
			if (section === "activity" && data?.ok === false) {
				return renderError(ui, "动态读取失败", data.error, load);
			}
			const now = Date.now();
			async function resume(channelId) {
				if (resumingIds.has(channelId)) return;
				setResumingIds((prev) => { const next = new Set(prev); next.add(channelId); return next; });
				const r = await api("POST", "/sessions/pause", { channelId, minutes: 0 });
				if (r?.ok) {
					notify("已恢复", { tone: "success" });
					if (mountedRef.current) {
						const fresh = await load();
						if (mountedRef.current && fresh) setResumingIds((prev) => { const next = new Set(prev); next.delete(channelId); return next; });
					}
				} else {
					if (mountedRef.current) setResumingIds((prev) => { const next = new Set(prev); next.delete(channelId); return next; });
					notify(r?.error ?? "恢复失败", { tone: "error" });
				}
			}
			const seenDreamKeys = new Map();
			return h(react.Fragment, null,
				section === "activity" ? h(react.Fragment, null,
				pausedList.length === 0 ? null : Group({ title: "暂停中" },
					h("div", { className: "fs-list" }, pausedList.map((p) => h("div", { className: "fs-item", key: p.channelId },
						h("span", { className: "fs-item-main" }, p.title),
						h("span", { className: "fs-item-meta" }, h("span", null, p.until ? `到 ${fmtClock(p.until)}` : "一直"),
							Button({ variant: "ghost", onClick: () => resume(p.channelId) }, "恢复")))))),
				Group({ title: "最近", aside: Tag(String(decisions.length), "outline") },
					decisions.length > 0 ? h("div", { className: "fs-pills fs-filter-bar", role: "group", "aria-label": "动态筛选" },
						ACT_FILTERS.map((f) => {
							const count = decisions.filter(f.match).length;
							return h("button", {
								type: "button", key: f.id, className: "fs-pill", "aria-pressed": actFilter === f.id,
								onClick: () => setActFilter(f.id)
							}, `${f.label} ${count}`);
						})) : null,
					h("div", { className: "fs-steps", ref: stepsRef }, shownDecisions.length === 0
						? (decisions.length === 0
							? renderEmpty(ui, { icon: "search", title: "还没有动静", desc: "她收到消息、思考回复或整理记忆时，每一步都会记在这里" }, "还没有动静")
							: renderEmpty(ui, { icon: "search", title: "这个分类下还没有动态", desc: "当前筛选条件下没有记录，可以切换分类或查看全部动态", action: Button({ variant: "ghost", onClick: () => setActFilter("all") }, "查看全部") }, "这个分类下还没有动态"))
						: shownDecisions.map((d, i) => {
						const [label, tone] = KINDS[d.kind] ?? [d.kind, "outline"];
						const body = d.text ? [d.who && `${d.who}：`, d.text].filter(Boolean).join("") : d.who;
						const recall = recallStatus(d);
						const tip = [d.title, body, d.reason, d.memories?.length ? `想起了：\n${d.memories.join("\n")}` : "",
							recall?.missWhy].filter(Boolean).join("\n");
						const more = Boolean((body && body.length > 36) || d.reason || d.memories?.length || recall?.missWhy);
						const rowKey = stepKeys[i];
						const head = [
							h("span", { className: "fs-step-dot", "data-tone": tone, key: "d", "aria-hidden": true }),
							h("span", { className: "fs-step-kind", key: "k" }, label),
							h("span", { className: "fs-item-main", key: "m", title: tip }, h("b", { className: "fs-strong" }, d.title), body ? ` ${body}` : ""),
							h("span", { className: "fs-item-meta", key: "t" },
								recall ? (recall.tone ? Tag(recall.badge, recall.tone) : Muted(recall.badge)) : null,
								d.op ? Muted(`#${d.op}`) : null,
								h("span", { className: "num" }, relTime(d.at, now)))];
						if (!more) return h("div", { className: "fs-step", key: rowKey, "data-flip-key": rowKey }, h("div", { className: "fs-step-head" }, ...head));
						return h("details", { className: "fs-step", key: rowKey, "data-flip-key": rowKey },
							h("summary", { className: "fs-step-head" }, ...head, ui.Icon("chevron", 12)),
							h("div", { className: "fs-step-body" },
								body && body.length > 36 ? h("p", null, body) : null,
								d.reason ? h("p", { className: "fs-muted" }, d.reason) : null,
								recall?.missWhy ? h("p", { className: "fs-muted" }, recall.missWhy) : null,
								d.memories?.length ? h("ul", null, d.memories.map((m, j) => h("li", { key: j }, m))) : null));
					}))),
				(data.dreamLog ?? []).length === 0 ? null : Group({ title: "整理记录" },
					h("div", { className: "fs-steps" }, data.dreamLog.map((x) => {
						const dreamKey = (() => {
							if (x.id != null) return String(x.id);
							const base = `${x.at ?? ""}-${x.name ?? ""}`;
							const count = seenDreamKeys.get(base) ?? 0;
							seenDreamKeys.set(base, count + 1);
							return count === 0 ? base : `${base}#${count}`;
						})();
						const head = [
							h("span", { className: "fs-step-dot", "data-tone": "success", key: "d", "aria-hidden": true }),
						// #252 ②：列出被合并的旧记忆，方便查找和恢复。
						h("span", { className: "fs-item-main", key: "m" }, `${x.name}：${[x.profile ? "更新了印象" : "", x.outdated?.length ? `${x.outdated.length} 条记忆判为过时` : "", x.corrected?.length ? `${x.corrected.length} 条记忆判为记错` : "", x.merged?.length ? `${x.merged.length} 条重复记忆合并到新说法` : "", typeof x.transcriptLines === "number" ? (x.transcriptLines > 0 ? `核对了 ${x.transcriptLines} 行原文` : "未核对原文") : ""].filter(Boolean).join("，")}`),
						h("span", { className: "fs-item-meta", key: "t" }, h("span", { className: "num" }, relTime(x.at, now)))];
					const rows = [...(x.outdated ?? []).map((o) => `#${o.id}「${o.content}」→ #${o.by}：${o.reason}`), ...(x.corrected ?? []).map((o) => `#${o.id}「${o.content}」记错${o.reason ? `：${o.reason}` : ""}`),
						...(x.merged ?? []).map((o) => `#${o.id}「${o.content}」和 #${o.by} 说的是同一件事，已合并`)]; // #252 ②
					if (rows.length === 0) return h("div", { className: "fs-step", key: dreamKey }, h("div", { className: "fs-step-head" }, ...head));
					return h("details", { className: "fs-step", key: dreamKey },
						h("summary", { className: "fs-step-head" }, ...head, ui.Icon("chevron", 12)),
						h("div", { className: "fs-step-body" }, h("ul", null, rows.map((line, j) => h("li", { key: j }, line)))));
					})))) : null,
				section === "stickers" ? h(StickerShelf, { api, apiBase, notify, relTime, ui }) : null,
				section === "slang" ? h(SlangShelf, { api, notify, relTime, ui, goSetting }) : null);
		}

		return { InspectorPane, ActivityPane };
	}
});
