/**
 * dsh-fish-soul — 设置面板「运行日志」页（client.diag.js，按需加载的包内分块）
 *
 * 主面板 client.js 用 require.async("./client.diag.js") 拿到 DiagPane；
 * api / notify / 控件（props.ui）都由主面板传进来，分块自己不 require 主文件。
 *
 * 🔴 必须走 window.__ModuleLoader__.load 注册：裸 ES module 宿主能加载文件，
 *    但不会注册，设置页报 "loaded without registering"（2026-11-12 真机踩过）。
 *
 * 两个视图共用一份数据：
 *   - 默认中文时间线：给用户看，也方便原样贴到 issue；
 *   - 「看原始」切 JSON：给维护者 grep。
 *
 * 这里只放**装置层面**的事件（启动卡在哪、人格段挂不上、会话恢复失败、上下文长度）。
 * 对话层面的「谁说了什么、想起了几条」在「日常 → 最近动态」那边 —— 一事实一出处。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.diag.js",
	factory: (require) => {
		const react = require("react");

		/** 跟 ActivityPane 一样的轮询小工具（各分块页各有一份，不跨块 import）。 */
		function usePoll(api, path, ms, paused = false, startVisibleInterval) {
			const [data, setData] = react.useState(null);
			const [err, setErr] = react.useState("");
			const [lastSync, setLastSync] = react.useState(0);
			const [busy, setBusy] = react.useState(false);
			const load = react.useCallback(async (guard) => {
				setBusy(true);
				try {
					const r = await api("GET", path);
					if (guard && !guard()) return;
					if (r?.ok) {
						setData(r);
						setErr("");
						setLastSync(Date.now());
					} else {
						setErr(r?.error ?? "日志读取失败");
					}
				} catch {
					if (!guard || guard()) setErr("日志读取失败");
				} finally {
					if (!guard || guard()) setBusy(false);
				}
			}, [api, path]);
			react.useEffect(() => {
				if (paused) return undefined;
				let alive = true;
				const run = () => load(() => alive);
				const startPoll = startVisibleInterval ?? ((fn, delay, o) => {
					if (o?.runNow) fn();
					const t = delay > 0 ? setInterval(fn, delay) : null;
					return () => { if (t !== null) clearInterval(t); };
				});
				const stop = startPoll(run, ms, { runNow: true });
				return () => { alive = false; stop(); };
			}, [load, ms, paused, startVisibleInterval]);
			return [data, () => load(), err, lastSync, busy];
		}

		function DiagPane({ api, notify, ui }) {
			const { h, Group, Tag, Button, Muted, Input, Skeleton, Empty, useConfirm = () => [async () => true, null] } = ui;
			const [raw, setRaw] = react.useState(false);
			const [level, setLevel] = react.useState("all");
			const [search, setSearch] = react.useState("");
			const [paused, setPaused] = react.useState(false);
			const [clearing, setClearing] = react.useState(false);
			const [data, load, err, lastSync, busy] = usePoll(api, "/diag-log", 15000, paused, ui?.startVisibleInterval);
			const [confirm, confirmNode] = useConfirm();
			const entries = data?.entries ?? [];

			const pad = (n) => String(n).padStart(2, "0");
			const fmtTime = (ms) => {
				const d = new Date(ms);
				return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
			};
			// 一行中文：时间 + 说人话的标题 + 细节
			const describe = (e) => {
				const d = e.detail ?? {};
				const bits = [];
				if (d.op) bits.push(`操作 ${String(d.op).slice(0, 12)}`);
				if (d.step !== undefined) bits.push(`第 ${d.step} 步${d.name ? `「${d.name}」` : ""}`);
				if (d.sessionId) bits.push(`会话 ${String(d.sessionId).slice(0, 12)}…`);
				if (d.channelId) bits.push(`聊天 ${d.channelId}`);
				if (d.count !== undefined) bits.push(`${d.count} 条`);
				if (d.chars !== undefined) bits.push(`${d.chars} 字${d.budget ? ` / 预算 ${d.budget}` : ""}${d.over80 ? " · 超 80%" : ""}`);
				if (d.code) bits.push(`错误码 ${String(d.code).slice(0, 48)}`);
				if (d.model) bits.push(`模型 ${String(d.model).slice(0, 40)}`);
				if (d.status) bits.push(`HTTP ${d.status}`);
				if (e.firstAt && e.firstAt !== e.at) bits.push(`首次 ${fmtTime(e.firstAt)}`);
				if (d.reason) bits.push(String(d.reason).slice(0, 120));
				if (d.error) bits.push(String(d.error).slice(0, 120));
				if (d.reasonKind) bits.push(`结束原因 ${String(d.reasonKind).slice(0, 40)}`);
				if (d.fromUs === false) bits.push("这轮不是我们发的");
				if (Array.isArray(d.ids) && d.ids.length) bits.push(`${d.ids.length} 条私信`);
				if (e.count > 1) bits.push(`重复 ${e.count} 次`);
				return bits.join("，") || "无细节";
			};

			// 从最旧条目到最新条目分配稳定 key，新增顶部日志或筛选时既有条目 key 不漂移
			const keyedEntries = entries.map(() => null);
			const seenSig = new Map();
			for (let i = entries.length - 1; i >= 0; i--) {
				const e = entries[i];
				const base = `${e.at}-${e.key ?? e.label ?? ""}-${e.detail?.step ?? ""}-${e.detail?.channelId ?? ""}-${e.detail?.sessionId ?? ""}`;
				const n = (seenSig.get(base) ?? 0) + 1;
				seenSig.set(base, n);
				keyedEntries[i] = { entry: e, flipKey: n === 1 ? base : `${base}#${n}` };
			}
			const q = search.trim().toLowerCase();
			const levelFiltered = level === "all" ? keyedEntries : keyedEntries.filter((x) => x.entry.level === level);
			const shownItems = q === ""
				? levelFiltered
				: levelFiltered.filter(({ entry: e }) => `${e.label ?? ""}\n${e.key ?? ""}\n${describe(e)}\n${JSON.stringify(e.detail ?? {})}`.toLowerCase().includes(q));
			const shownEntries = shownItems.map((x) => x.entry);
			const diagFlipKey = shownItems.map((x) => x.flipKey).join(",");
			const diagListRef = typeof ui.useFlipList === "function" ? ui.useFlipList(diagFlipKey) : undefined;

			if (!data) {
				if (err) return h("div", { className: "fs-notice", role: "alert" },
					h("b", null, "运行日志读取失败"),
					h("span", null, err),
					h("div", { style: { marginTop: "6px" } }, Button({ disabled: busy, onClick: () => load() }, busy ? "重试中…" : "重试")));
				return typeof Skeleton === "function"
					? Skeleton({ variant: "list", rows: 6 })
					: (typeof Empty === "function" ? Empty("加载中…") : h("div", { className: "fs-empty" }, "加载中…"));
			}

			const warnCount = entries.filter((e) => e.level === "warn").length;
			const errCount = entries.filter((e) => e.level === "error").length;
			const copy = async () => {
				const text = raw
					? JSON.stringify(shownEntries, null, 2)
					: shownEntries.map((e) => `${fmtTime(e.at)} [${e.level ?? "info"}] ${e.label} — ${describe(e)}`).join("\n");
				try {
					if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
						await navigator.clipboard.writeText(text);
						notify(`已复制 ${shownEntries.length} 条${raw ? "原始 JSON" : "时间线"}`);
					} else {
						notify("复制失败，手动选中复制");
					}
				} catch {
					notify("复制失败，手动选中复制");
				}
			};
			const clearLogs = async () => {
				if (clearing) return;
				if (!(await confirm({ title: "清空运行日志", description: "清空当前的运行记录？", danger: true }))) return;
				setClearing(true);
				try {
					const r = await api("POST", "/diag-log/clear", {});
					if (r?.ok) { notify("已清空"); load(); } else notify(r?.error ?? "清空失败");
				} finally {
					setClearing(false);
				}
			};
			const resetFilters = () => { setLevel("all"); setSearch(""); };
			const searchInputProps = {
				type: "search",
				value: search,
				placeholder: "搜关键字、会话、错误码…",
				"aria-label": "搜索运行日志",
				onChange: (e) => setSearch(e.target.value)
			};

			const emptyAllNode = typeof Empty === "function"
				? Empty({
					icon: "group_system",
					title: "还没有记录",
					desc: "插件启动步骤、人格卡挂载与每轮上下文长度仅留内存不落盘，重启宿主后回来就能看到。"
				})
				: h("div", { className: "fs-empty" }, "还没有记录。重启宿主后回来就能看到启动过程。");

			const emptyFilteredNode = typeof Empty === "function"
				? Empty({
					icon: "search",
					title: q ? `没有匹配「${search.trim()}」的日志` : "这个级别下没有日志",
					desc: "可以切换日志级别或清空搜索关键字。",
					action: Button({ variant: "ghost", onClick: resetFilters }, "查看全部")
				})
				: h("div", { className: "fs-empty fs-empty-card" },
					h("div", { className: "fs-empty-title" }, q ? `没有匹配「${search.trim()}」的日志` : "这个级别下没有日志"),
					h("div", { className: "fs-empty-actions" }, Button({ variant: "ghost", onClick: resetFilters }, "查看全部")));

			return Group({
				title: "最近 200 条",
				tip: "插件启动步骤、人格卡挂载与每轮上下文长度，仅留内存不落盘",
				aside: h("span", { className: "fs-group-aside" },
					lastSync > 0 ? Muted(`更新于 ${fmtTime(lastSync)}`) : null,
					err ? Tag("刷新失败", "warning", { title: err }) : null,
					Tag(shownEntries.length === entries.length ? String(entries.length) : `${shownEntries.length}/${entries.length}`, "outline"),
					Button({ "aria-pressed": paused, onClick: () => setPaused((v) => !v) }, paused ? "继续刷新" : "暂停刷新"),
					Button({ disabled: busy, onClick: () => load() }, busy ? "刷新中…" : "刷新"),
					Button({ disabled: shownEntries.length === 0, onClick: copy }, "复制"),
					Button({ "aria-pressed": raw, onClick: () => setRaw((v) => !v) }, raw ? "看时间线" : "看原始"),
					Button({ variant: "danger", disabled: clearing || entries.length === 0, onClick: clearLogs }, clearing ? "清空中…" : "清空"))
			},
				entries.length === 0
					? emptyAllNode
					: h("div", { className: "fs-diag-tools" },
						h("div", { className: "fs-pills", role: "group", "aria-label": "日志级别筛选" },
							h("button", { type: "button", className: "fs-pill", "aria-pressed": level === "all", onClick: () => setLevel("all") }, `全部 ${entries.length}`),
							h("button", { type: "button", className: "fs-pill", "aria-pressed": level === "warn", onClick: () => setLevel("warn") }, `警告 ${warnCount}`),
							h("button", { type: "button", className: "fs-pill", "aria-pressed": level === "error", onClick: () => setLevel("error") }, `错误 ${errCount}`)),
						typeof Input === "function"
							? Input(searchInputProps)
							: h("input", { ...searchInputProps, className: "fs-input" }),
						q !== "" ? Button({ variant: "ghost", onClick: () => setSearch("") }, "清除") : null),
				entries.length === 0
					? null
					: shownItems.length === 0
						? emptyFilteredNode
						: raw
							? h("pre", { className: "fs-report fs-diag-raw" }, JSON.stringify(shownEntries, null, 2))
							: h("div", { className: "fs-diag-list", ref: diagListRef },
								shownItems.map(({ entry: e, flipKey }) => h("details", { key: flipKey, "data-flip-key": flipKey, className: "fs-diag-item" },
									h("summary", { className: "fs-diag-row", "data-level": e.level, style: { borderBottom: 0, cursor: "pointer", listStyle: "none" } },
										h("span", { className: "fs-diag-time" }, fmtTime(e.at)),
										e.level === "error" ? Tag("错误", "danger") : e.level === "warn" ? Tag("警告", "warning") : null,
										h("span", { className: "fs-diag-label", "data-level": e.level }, e.label),
										h("span", { className: "fs-diag-detail" }, describe(e))),
									h("pre", { className: "fs-report", style: { marginTop: "4px" } }, JSON.stringify(e, null, 2))))),
				confirmNode);
		}

		return { DiagPane };
	}
});
