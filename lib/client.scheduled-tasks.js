/**
 * dsh-fish-soul — 设置面板「日常 → 定时任务」页（client.scheduled-tasks.js，按需加载的包内分块）
 *
 * 主面板 client.js 用 require.async("./client.scheduled-tasks.js") 拿到 ScheduledTasksPane；
 * api / notify / 控件（props.ui）都由主面板传进来，分块自己不 require 主文件。
 *
 * 🔴 必须走 window.__ModuleLoader__.load 注册：裸 ES module 宿主能加载文件，但不会注册，
 *    设置页会报 "loaded without registering"（2026-11-12 真机踩过）。
 *
 * 这一页是「用户自己排的自动化任务」（#190）：
 *   - 增删改查全在这里（AI 那边只能看和改，不能建也不能删）；
 *   - 「回复发到哪儿」只给真实的可选目标（主人私聊 / 主动开口白名单里的自建群），不让手填 id；
 *   - 时间按角色时区（UTC+8）显示与填写 —— 面板里的 datetime-local 值就是角色时区的字面量，
 *     浏览器本地时区不参与，免得同一个时间在面板和服务端对不上。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.scheduled-tasks.js",
	factory: (require) => {
		const react = require("react");

		const RECURRENCES = [
			{ value: "once", label: "仅一次" },
			{ value: "interval", label: "每隔 N 分钟" },
			{ value: "daily", label: "每天" }
		];

		function defaultNextAtUtc8(offsetMinutes = 20) {
			const d = new Date(Date.now() + (8 * 60 + offsetMinutes) * 60000);
			const p = (n) => String(n).padStart(2, "0");
			return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
		}

		function ScheduledTasksPane({ api, notify, ui, goSetting }) {
			const { h, Group, Row, Input, Num, Area, Select, Seg, Switch, Button, Tag, Muted, useConfirm, Skeleton, Empty, Notice } = ui;
			const [data, setData] = react.useState(null);
			const [err, setErr] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [togglingIds, setTogglingIds] = react.useState({});
			const [form, setForm] = react.useState(null);
			const [confirm, confirmNode] = useConfirm();
			const dataRef = react.useRef(null);
			const formRef = react.useRef(null);
			const titleWrapRef = react.useRef(null);
			const returnFocusRef = react.useRef(null);
			const openSeqRef = react.useRef(0);
			dataRef.current = data;

			const load = react.useCallback(async () => {
				const r = await api("GET", "/scheduled-tasks/state");
				if (r?.ok) {
					setData(r);
					setErr("");
				} else {
					const msg = r?.error ?? "读不到定时任务";
					setErr(msg);
					if (dataRef.current !== null) notify(msg);
				}
			}, [api, notify]);

			const closeForm = react.useCallback(() => {
				setForm(null);
				const prev = returnFocusRef.current;
				returnFocusRef.current = null;
				if (prev && typeof prev.focus === "function" && prev.isConnected !== false) {
					prev.focus();
				}
			}, []);

			react.useEffect(() => { void load(); }, [load]);

			react.useEffect(() => {
				if (form === null) return undefined;
				formRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
				const el = titleWrapRef.current;
				const input = el?.tagName === "INPUT" ? el : el?.querySelector?.("input");
				input?.focus?.();
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const onKey = (e) => {
					if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
					if (typeof document !== "undefined" && document.querySelector?.('.fs-confirm-backdrop,.fs-qj-backdrop,[role="dialog"],[role="alertdialog"],[aria-modal="true"]')) return;
					e.preventDefault?.();
					closeForm();
				};
				window.addEventListener("keydown", onKey);
				return () => window.removeEventListener?.("keydown", onKey);
			}, [form?.openSeq, closeForm]);

			const tasks = data?.tasks ?? [];
			const destinations = data?.destinations ?? [];
			const tasksFlipKey = tasks.map((t) => String(t.id)).join(",");
			const tasksListRef = typeof ui.useFlipList === "function" ? ui.useFlipList(tasksFlipKey) : undefined;
			const patch = (p) => setForm((f) => ({ ...f, ...p }));

			const captureFocus = () => {
				if (typeof document !== "undefined") returnFocusRef.current = document.activeElement;
			};
			const openNew = () => {
				captureFocus();
				setForm({
					id: null, openSeq: ++openSeqRef.current, name: "", prompt: "", recurrence: "interval",
					at: defaultNextAtUtc8(20), intervalMinutes: 20, dailyHhmm: "08:00", target: destinations[0]?.id ?? ""
				});
			};
			const openEdit = (t) => {
				captureFocus();
				setForm({
					id: t.id, openSeq: ++openSeqRef.current, name: t.name, prompt: t.prompt, recurrence: t.recurrence,
					at: t.nextRunAtInput ?? defaultNextAtUtc8(t.intervalMinutes ?? 20), intervalMinutes: t.intervalMinutes ?? 20,
					dailyHhmm: t.dailyHhmm ?? "08:00", target: t.target
				});
			};

			async function refresh() {
				if (busy) return;
				setBusy(true);
				try { await load(); } finally { setBusy(false); }
			}

			async function save() {
				if (busy) return;
				const v = form;
				if (v.name.trim() === "") { notify("任务名称不能为空"); return; }
				if (v.prompt.trim() === "") { notify("唤醒提示词不能为空"); return; }
				if (v.target === "") { notify("要选一个回复发到的地方"); return; }
				if (v.recurrence !== "daily" && v.at === "") { notify("要选一个时间"); return; }
				if (v.recurrence === "interval" && Number(v.intervalMinutes) < 1) { notify("间隔最少 1 分钟"); return; }
				const body = { name: v.name.trim(), prompt: v.prompt.trim(), recurrence: v.recurrence, target: v.target };
				if (v.recurrence === "daily") body.dailyHhmm = v.dailyHhmm;
				else {
					body.at = v.at;
					if (v.recurrence === "interval") body.intervalMinutes = Number(v.intervalMinutes);
				}
				const creating = v.id === null;
				if (!creating) body.id = v.id;
				setBusy(true);
				try {
					const r = await api("POST", creating ? "/scheduled-tasks/create" : "/scheduled-tasks/update", body);
					if (r?.ok) {
						notify(creating ? "任务已加上" : "任务已改好");
						closeForm();
						if (Array.isArray(r.tasks)) setData(r);
						else await load();
					} else {
						notify(r?.error ?? "保存失败");
					}
				} finally {
					setBusy(false);
				}
			}

			async function toggle(t, enabled) {
				if (togglingIds[t.id]) return;
				setTogglingIds((m) => ({ ...m, [t.id]: true }));
				setData((cur) => (cur && Array.isArray(cur.tasks)
					? { ...cur, tasks: cur.tasks.map((x) => (x.id === t.id ? { ...x, enabled } : x)) }
					: cur));
				const rollbackOne = () => setData((cur) => (cur && Array.isArray(cur.tasks)
					? { ...cur, tasks: cur.tasks.map((x) => (x.id === t.id ? { ...x, enabled: t.enabled } : x)) }
					: cur));
				try {
					const r = await api("POST", "/scheduled-tasks/toggle", { id: t.id, enabled });
					if (r?.ok) {
						notify(enabled ? "已开启" : "已关闭");
						if (Array.isArray(r.tasks)) setData(r);
						else await load();
					} else {
						rollbackOne();
						notify(r?.error ?? "改不动");
					}
				} catch {
					rollbackOne();
					notify("改不动");
				} finally {
					setTogglingIds((m) => {
						const next = { ...m };
						delete next[t.id];
						return next;
					});
				}
			}

			async function remove(t) {
				if (busy) return;
				const ok = await confirm({
					title: `删掉「${t.name}」？`,
					description: "删了就再也不会按这个安排唤醒了。",
					confirmLabel: "删掉",
					danger: true
				});
				if (!ok) return;
				const prevTasks = dataRef.current?.tasks;
				setData((cur) => (cur && Array.isArray(cur.tasks)
					? { ...cur, tasks: cur.tasks.filter((x) => x.id !== t.id) }
					: cur));
				setBusy(true);
				try {
					const r = await api("POST", "/scheduled-tasks/delete", { id: t.id });
					if (r?.ok) {
						notify("已删除");
						if (Array.isArray(r.tasks)) setData(r);
						else await load();
					} else {
						if (prevTasks) setData((cur) => (cur ? { ...cur, tasks: prevTasks } : cur));
						notify(r?.error ?? "删除失败");
					}
				} catch {
					if (prevTasks) setData((cur) => (cur ? { ...cur, tasks: prevTasks } : cur));
					notify("删除失败");
				} finally {
					setBusy(false);
				}
			}

			if (data === null) {
				if (err) {
					if (typeof Notice === "function") {
						return Notice({
							title: "定时任务加载失败",
							desc: err,
							action: typeof Button === "function" ? Button({ disabled: busy, onClick: () => { void refresh(); } }, busy ? "重试中…" : "重试") : null
						});
					}
					return h("div", { className: "fs-notice", role: "alert" },
						h("b", null, "定时任务加载失败"),
						h("span", null, err),
						typeof Button === "function" ? h("div", { style: { marginTop: "6px" } }, Button({ disabled: busy, onClick: () => { void refresh(); } }, busy ? "重试中…" : "重试")) : null);
				}
				return typeof Skeleton === "function"
					? Skeleton({ variant: "group", rows: 4 })
					: (typeof Empty === "function" ? Empty("加载中…") : h("div", { className: "fs-empty" }, "加载中…"));
			}

			const formView = form === null ? null : h("div", {
				ref: formRef,
				onKeyDown: (e) => {
					if (e.isComposing) return;
					if (e.key === "Escape") { e.preventDefault?.(); e.stopPropagation?.(); closeForm(); }
					else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
						e.preventDefault?.();
						e.stopPropagation?.();
						if (!(form.id === null && destinations.length === 0)) void save();
					}
				}
			}, Group({
				title: form.id === null ? "新建定时任务" : `改任务：${form.name || form.id}`,
				className: "fs-task-form",
				aside: Button({ variant: "ghost", disabled: busy, onClick: closeForm }, "取消")
			},
				Row({ title: "任务名称", desc: "用来分辨是哪件事" },
					h("span", { ref: titleWrapRef, className: "fs-ctl" },
						Input({ value: form.name, "aria-label": "任务名称", placeholder: "比如：盯着服务器", onChange: (e) => patch({ name: e.target.value }) }))),
				Row({ title: "唤醒提示词", desc: "到点时她要做什么 —— 写成一句交代给她的话", stack: true },
					Area({ value: form.prompt, "aria-label": "唤醒提示词", rows: 3, placeholder: "比如：看看我的服务器有没有挂，挂了跟我说一声", onChange: (e) => patch({ prompt: e.target.value }) })),
				Row({ title: "重复方式" },
					Seg({
						label: "重复方式",
						options: RECURRENCES,
						value: form.recurrence,
						onChange: (v) => patch({ recurrence: v, ...(v !== "daily" && !form.at ? { at: defaultNextAtUtc8(Number(form.intervalMinutes) || 20) } : {}) })
					})),
				form.recurrence === "daily"
					? Row({ title: "每天几点", hint: "按角色时区（东八区 UTC+8）" }, Input({ type: "time", "aria-label": "每天几点", value: form.dailyHhmm, onChange: (e) => patch({ dailyHhmm: e.target.value }) }))
					: Row({ title: "首次时间", hint: "按角色时区（东八区 UTC+8）填写" }, Input({ type: "datetime-local", "aria-label": "首次时间", value: form.at, onChange: (e) => patch({ at: e.target.value }) })),
				form.recurrence === "interval"
					? Row({ title: "每隔多少分钟", desc: "最少 1 分钟" }, Num({ "aria-label": "每隔多少分钟", value: form.intervalMinutes, min: 1, max: 43200, onChange: (e) => patch({ intervalMinutes: e.target.value }) }))
					: null,
				Row({ title: "回复发到哪儿" },
					destinations.length === 0
						? Muted("还没有可选的位置 —— 去「日常 → 主动开口」配一下主人私聊或自建群")
						: Select({ value: form.target, "aria-label": "回复发到哪儿", onChange: (e) => patch({ target: e.target.value }) },
							...destinations.map((d) => h("option", { value: d.id, key: d.id }, d.label))),
					destinations.length === 0 && typeof goSetting === "function"
						? Button({ variant: "ghost", onClick: () => goSetting("life") }, "去配主动开口")
						: null),
				h("div", { className: "fs-row" },
					Muted("Ctrl/Cmd + Enter 保存"),
					h("div", { className: "fs-ctl" },
						Button({ variant: "primary", disabled: busy || (form.id === null && destinations.length === 0), onClick: () => { void save(); } }, form.id === null ? "加上任务" : "保存修改")))
			));

			const emptyCard = typeof Empty === "function"
				? Empty({
					icon: "group_daily",
					title: "还没有定时任务",
					desc: "到点时她会照你写的提示词做一件事，回复发到你选的地方。",
					action: typeof Button === "function" ? Button({ variant: "primary", disabled: busy, onClick: openNew }, "新建任务") : null
				})
				: h("div", { className: "fs-empty fs-empty-card" },
					h("div", { className: "fs-empty-title" }, "还没有定时任务"),
					h("p", { className: "fs-empty-desc" }, "到点时她会照你写的提示词做一件事，回复发到你选的地方。"),
					typeof Button === "function" ? h("div", { className: "fs-empty-actions" }, Button({ variant: "primary", disabled: busy, onClick: openNew }, "新建任务")) : null);

			const refreshErrNode = err
				? (typeof Notice === "function"
					? Notice({
						title: "刷新失败",
						desc: err,
						action: typeof Button === "function" ? Button({ disabled: busy, onClick: () => { void refresh(); } }, "重试") : null,
						style: { marginBottom: "8px" }
					})
					: h("div", { className: "fs-notice", role: "alert", style: { marginBottom: "8px" } },
						h("b", null, "刷新失败"),
						h("span", null, err),
						typeof Button === "function" ? h("div", { style: { marginTop: "6px" } }, Button({ disabled: busy, onClick: () => { void refresh(); } }, "重试")) : null))
				: null;

			const infoBanner = tasks.length > 0
				? (typeof Notice === "function"
					? Notice({ tone: "info", desc: "到点她会照你写的提示词做一件事，回复发到你选的地方。定时任务不占「主动开口」的每日配额，也不受活跃时段限制。" })
					: h("div", { className: "fs-notice", "data-tone": "info" }, h("span", null, "到点她会照你写的提示词做一件事，回复发到你选的地方。定时任务不占「主动开口」的每日配额，也不受活跃时段限制。")))
				: null;

			return h("div", null,
				formView,
				Group({
					title: "任务列表",
					aside: h("span", { className: "fs-group-aside" },
						Tag(String(tasks.length), "outline"),
						Button({ variant: "ghost", disabled: busy, onClick: () => { void refresh(); } }, busy ? "刷新中…" : "刷新"),
						Button({ variant: "primary", disabled: busy, onClick: openNew }, "新建任务"))
				},
					refreshErrNode,
					infoBanner,
					tasks.length === 0
						? emptyCard
						: h("div", { className: "fs-list", ref: tasksListRef }, tasks.map((t) => h("div", { key: t.id, "data-flip-key": String(t.id), className: "fs-task-card", "data-enabled": t.enabled ? "true" : "false" },
							h("div", { className: "fs-task-head" },
								h("span", { className: "fs-task-title" }, t.name),
								h("div", { className: "fs-ctl" },
									t.lastError ? Tag("上次失败", "danger", { title: t.lastError }) : null,
									Switch({ checked: t.enabled, disabled: busy || Boolean(togglingIds[t.id]), label: `${t.name} 是否开启`, onChange: (v) => { void toggle(t, v); } }),
									Button({ variant: "ghost", disabled: busy, "aria-label": "编辑任务", title: "编辑任务", onClick: () => openEdit(t) }, "改"),
									Button({ variant: "danger", disabled: busy, "aria-label": "删除任务", title: "删除任务", onClick: () => { void remove(t); } }, "删"))),
							h("div", { className: "fs-task-prompt" }, t.prompt),
							t.lastError ? h("div", { className: "fs-notice", role: "alert" }, h("b", null, "上次没发出去"), h("span", null, t.lastError)) : null,
							h("div", { className: "fs-task-meta" }, `${t.scheduleLabel} · ${t.stateLabel} · 发到 ${t.targetLabel}`))))),
				confirmNode
			);
		}

		return { ScheduledTasksPane };
	}
});
