/**
 * dsh-fish-soul — 设置面板「人格」页（client.persona.js，按需加载的包内分块）
 *
 * 现在的人格、内置模板（看看 / 换上）、编辑（名字 / 人设 / 性格 / 看事情的方式 / 说话示例 / 作息 / 世界书）、
 * 她慢慢长出来的变化（聊完整理攒证据，够了才生效；看 / 确认 / 删 / 自己加 / 清空）、
 * 导入 SillyTavern 角色卡（JSON / PNG）、导出、撤销上一次更换。换完下一轮就生效。
 * 主面板 client.js 用 require.async("./client.persona.js") 拿到 PersonaPane；api / 控件（props.ui）由主面板传进来。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.persona.js",
	factory: (require) => {
		const react = require("react");
		const SOURCE = { builtin: "内置的鱼", "persona.json": "persona.json", "persona.png": "persona.png" };
		const KNOWN_MOOD_KEYS = ["开心", "感动", "想念", "担心", "委屈", "生气", "失落", "低落", "元气", "慵懒", "犯懒", "好久不见"];
		const MOOD_LINE_RE = /^\s*([^：:]{1,6})[：:]\s*(.+)$/;
		const FIELDS = [
			{ key: "name", section: "basic", title: "名字", hint: "必填；群里叫这个名字也算点名（两个字以上）", max: 40, hardMax: true },
			{ key: "anchor", section: "basic", title: "一句话人设", hint: "每轮提醒她一次，聊久了也不跑偏", max: 80, hardMax: true, fish: true, stack: true },
			{ key: "description", section: "basic", title: "她是谁", desc: "住处、宠物、爱好、喜欢和讨厌的、拖着没做完的事、说话方式；职业和城市可写可不写", area: 8, max: 8000 },
			{ key: "personality", section: "basic", title: "性格", desc: "写她什么时候会怎么做，别堆形容词；优点毛病都写，最好有一处嘴上和行动对不上（嘴上「随便」，其实记着）", area: 3, max: 2000 },
			{ key: "perspective", section: "basic", title: "看事情的方式", hint: "一行一条（最多 5 条，每条 ≤120 字）；遇到相关的事才体现，不会拿来说教", desc: "2～3 条她自己的价值观，可以有点矛盾", area: 3, fish: true, lines: true },
			{ key: "moods", section: "speech", title: "不同心情下怎么说话", hint: "一行一条，比如「生气：只回几个字，句号结尾，不解释」；可写 开心 / 感动 / 想念 / 担心 / 委屈 / 生气 / 失落 / 低落 / 元气 / 慵懒 / 犯懒 / 好久不见，她正好是这个心情时才用上", desc: "每条最多 80 字；格式不对或不在列表中的心情会被忽略", area: 4, fish: true },
			{ key: "first_mes", section: "speech", title: "开场白", area: 1, max: 1000 },
			{ key: "mes_example", section: "speech", title: "说话示例", hint: "<START> 隔开每段；{{user}}: / {{char}}: 开头，一条消息一行", area: 8, max: 6000 },
			{ key: "scenario", section: "context", title: "平时在哪聊", area: 2, max: 2000 },
			{ key: "routine", section: "context", title: "作息", hint: "每天排日程时照这个来", area: 2, fish: true, max: 300 },
			{ key: "post_history_instructions", section: "context", title: "每轮提醒", hint: "附在每轮最后的一两句话，比如「回得短一点」", area: 2, max: 1000 }
		];
		const EDITOR_SECTIONS = [
			{ id: "basic", title: "基础设定" },
			{ id: "speech", title: "说话与心情" },
			{ id: "context", title: "场景、作息与提醒" }
		];

		function renderLoading(ui, variant = "group", rows = 4) {
			return typeof ui.Skeleton === "function" ? ui.Skeleton({ variant, rows }) : ui.Empty(ui.Dot("ongoing"));
		}

		function renderEmpty(ui, spec) {
			return typeof ui.Skeleton === "function" ? ui.Empty(spec) : ui.Empty(spec.title ?? "");
		}

		const markEscBlur = (e) => {
			const el = e?.target || e?.currentTarget;
			if (!el) return;
			if (el.dataset) {
				el.dataset.fsEsc = "1";
				if (typeof queueMicrotask === "function") {
					queueMicrotask(() => { if (el.dataset?.fsEsc === "1") delete el.dataset.fsEsc; });
				}
			}
			el.blur?.();
		};
		const consumeEsc = (e) => {
			const el = e?.target || e?.currentTarget;
			if (el?.dataset?.fsEsc === "1") {
				delete el.dataset.fsEsc;
				return true;
			}
			return false;
		};

		function renderError(ui, title, error, onRetry, retrying) {
			const retryBtn = ui.Button({ disabled: retrying, onClick: onRetry }, retrying ? "重试中…" : "重试");
			if (typeof ui.Notice === "function") return ui.Notice({ title, desc: error, tone: "error", action: retryBtn });
			return ui.h("div", { className: "fs-notice", role: "alert" },
				ui.h("b", null, title),
				ui.h("span", null, error),
				ui.h("div", { className: "fs-notice-actions" }, retryBtn));
		}

		function analyzeMoods(text) {
			const lines = String(text ?? "").split(/\n+/);
			const badFormat = [];
			const unknownKeys = [];
			const parsed = {};
			lines.forEach((raw, idx) => {
				const trimmed = raw.trim();
				if (trimmed === "") return;
				const m = raw.match(MOOD_LINE_RE);
				if (!m) {
					badFormat.push({ line: idx + 1, raw: trimmed });
					return;
				}
				const key = m[1].trim();
				const val = m[2].trim();
				if (!KNOWN_MOOD_KEYS.includes(key)) {
					if (!unknownKeys.includes(key)) unknownKeys.push(key);
					return;
				}
				parsed[key] = val;
			});
			return { badFormat, unknownKeys, parsed };
		}

		function useLoad(api, path, enabled = true) {
			const [data, setData] = react.useState(null);
			const [retrying, setRetrying] = react.useState(false);
			const load = react.useCallback(async () => {
				const r = await api("GET", path);
				if (r && r.ok !== false) setData(r);
				else setData((d) => (d && !d.error ? d : { error: r?.error || "加载失败" }));
			}, [api, path]);
			const retry = react.useCallback(async () => {
				setRetrying(true);
				try { await load(); } finally { setRetrying(false); }
			}, [load]);
			react.useEffect(() => { if (enabled) load(); }, [load, enabled]);
			return [data, setData, load, retry, retrying];
		}

		const dataOf = (card) => card?.data ?? card ?? {};
		const fishOf = (card) => dataOf(card).extensions?.fish_soul ?? {};
		const entriesOf = (card) => { const e = dataOf(card).character_book?.entries ?? []; return Array.isArray(e) ? e : Object.values(e); };
		const keysOf = (e) => (Array.isArray(e?.keys) ? e.keys : Array.isArray(e?.key) ? e.key : []);

		/** 说话示例 → 气泡（预览用） */
		function Chat({ h, card }) {
			const d = dataOf(card);
			const name = d.name || "她";
			const fill = (t) => t.replace(/\{\{char\}\}/gi, name).replace(/\{\{user\}\}/gi, "你");
			const blocks = String(d.mes_example ?? "").split(/<START>/i).map((b) => b.trim()).filter(Boolean).slice(0, 4).map((b) => {
				let prevSpeaker = null;
				const bubbles = [];
				const lines = b.split("\n");
				for (let j = 0; j < lines.length; j++) {
					const m = lines[j].match(/^\s*\{\{(user|char)\}\}\s*[:：]\s*(.*)$/i);
					if (!m || !m[2]) continue;
					const speaker = m[1].toLowerCase();
					const grouped = speaker === prevSpeaker;
					prevSpeaker = speaker;
					bubbles.push({ key: j, me: speaker === "user", grouped, text: fill(m[2]) });
				}
				return bubbles;
			}).filter((bubbles) => bubbles.length > 0);
			if (blocks.length === 0 && !d.first_mes) return null;
			return h("div", { className: "fs-chat", role: "log", "aria-label": "说话示例" },
				d.first_mes ? h(react.Fragment, { key: "opener" },
					h("div", { className: "fs-chat-opener" }, "开场白"),
					h("div", { className: "fs-bubble", key: "first" }, fill(d.first_mes))) : null,
				...blocks.map((bubbles, i) => h(react.Fragment, { key: i },
					h("div", { className: "fs-chat-sep", role: "separator", "aria-label": `场景 ${i + 1}` }),
					blocks.length > 1 || d.first_mes
						? h("span", { className: "fs-muted", style: { fontSize: "11px", lineHeight: "16px", alignSelf: "center" } }, `场景 ${i + 1}`)
						: null,
					...bubbles.map((msg) => h("div", {
						className: "fs-bubble",
						key: msg.key,
						"data-me": msg.me ? "" : undefined,
						"data-grouped": msg.grouped ? "true" : undefined
					}, msg.text)))));
		}

		/** 模板：看看 → 预览；用这个 → 一键换上，toast 支持撤销 */
		function Template({ t, h, ui, open, onOpen, onApply, onEdit, current, busy, applying }) {
			const { Button, Tag } = ui;
			const d = dataOf(t.card);
			const f = fishOf(t.card);
			return h("div", { className: "fs-persona fs-persona-card", "data-open": open ? "true" : "false" },
				h("div", { className: "fs-persona-head" },
					h("div", { className: "fs-persona-title" },
						h("b", null, t.title), current ? Tag("在用", "info") : null,
						!open && (t.tags ?? []).length > 0 ? h("span", { className: "fs-tags" }, t.tags.slice(0, 3).map((x) => h(react.Fragment, { key: x }, Tag(x, "outline")))) : null),
					h("div", { className: "fs-ctl" },
						Button({ variant: "ghost", onClick: onOpen, "aria-expanded": open }, open ? "收起" : "看看"),
						Button({ onClick: onApply, disabled: current || busy }, applying ? "切换中…" : "用这个"))),
				open ? h("div", { className: "fs-persona-body" },
					(t.tags ?? []).length > 0 ? h("div", { className: "fs-tags" }, (t.tags ?? []).map((x) => h(react.Fragment, { key: x }, Tag(x, "outline")))) : null,
					h("p", { className: "fs-persona-desc" }, String(d.description ?? "").replace(/\{\{char\}\}/g, d.name)),
					(f.perspective ?? []).length > 0 ? h("div", { className: "fs-persona-field" },
						h("span", { className: "fs-persona-lbl" }, "看事情的方式"),
						h("p", { className: "fs-persona-desc" }, f.perspective.join("；"))) : null,
					Object.keys(f.moods ?? {}).length > 0 ? h("div", { className: "fs-persona-field" },
						h("span", { className: "fs-persona-lbl" }, "不同心情"),
						h("p", { className: "fs-persona-desc" }, Object.entries(f.moods).map(([k, x]) => `${k}：${x}`).join("；"))) : null,
					f.routine ? h("div", { className: "fs-persona-field" },
						h("span", { className: "fs-persona-lbl" }, "作息"),
						h("p", { className: "fs-persona-desc" }, f.routine)) : null,
					h(Chat, { h, card: t.card }),
					h("div", { className: "fs-ctl" }, Button({ variant: "ghost", disabled: busy, onClick: onEdit }, "改一改再用"))) : null);
		}

		/** 编辑器：常用字段 + 世界书（关键词空着 = 一直记得） */
		function Editor({ h, ui, card, onSave, onCancel, busy, notify }) {
			const { Group, Row, Input, Area, Button, IconButton, useConfirm = () => [async () => true, null] } = ui;
			const nextLoreId = react.useRef(1);
			const mountedRef = react.useRef(true);
			const rootRef = react.useRef(null);
			const pendingFocusLoreRef = react.useRef(null);
			const [confirm, confirmNode] = useConfirm();
			const [dirty, setDirty] = react.useState(false);
			const [form, setForm] = react.useState(() => {
				const d = dataOf(card); const f = fishOf(card);
				const v = {};
				for (const x of FIELDS) { const raw = x.fish ? f[x.key] : d[x.key]; v[x.key] = Array.isArray(raw) ? raw.join("\n") : raw && typeof raw === "object" ? Object.entries(raw).map(([k, t]) => `${k}：${t}`).join("\n") : String(raw ?? ""); }
				v.lore = entriesOf(card).map((e) => ({ _id: nextLoreId.current++, keys: keysOf(e).join("，"), content: String(e.content ?? ""), raw: e }));
				return v;
			});
			const loreFlipKey = form.lore.map((e) => e._id).join(",");
			const loreListRef = typeof ui.useFlipList === "function" ? ui.useFlipList(loreFlipKey) : undefined;
			react.useEffect(() => () => { mountedRef.current = false; }, []);
			react.useEffect(() => {
				const scrollEl = rootRef.current?.closest?.(".fs-page-scroll")
					?? (typeof document !== "undefined" ? document.querySelector?.(".fs-page-scroll") : null);
				if (scrollEl && typeof scrollEl.scrollTop === "number") scrollEl.scrollTop = 0;
			}, []);
			react.useEffect(() => {
				const targetId = pendingFocusLoreRef.current;
				if (targetId === null) return;
				pendingFocusLoreRef.current = null;
				const row = loreListRef?.current?.querySelector?.(`[data-flip-key="${targetId}"]`)
					?? rootRef.current?.querySelector?.(`.fs-lore [data-flip-key="${targetId}"]`);
				row?.querySelector?.("input")?.focus?.();
			}, [form.lore.length, loreListRef]);
			const set = (k, val) => { setDirty(true); setForm((f) => ({ ...f, [k]: val })); };
			const setLore = (i, p) => { setDirty(true); setForm((f) => ({ ...f, lore: f.lore.map((e, j) => (j === i ? { ...e, ...p } : e)) })); };
			const moodCheck = analyzeMoods(form.moods);
			function build() {
				const base = dataOf(card);
				const data = { ...base };
				for (const x of FIELDS) if (!x.fish) data[x.key] = form[x.key];
				data.extensions = { ...(base.extensions ?? {}), fish_soul: { ...(base.extensions?.fish_soul ?? {}), anchor: form.anchor, routine: form.routine, perspective: form.perspective.split(/\n+/).map((x) => x.trim()).filter(Boolean), moods: moodCheck.parsed } };
				data.character_book = { ...(base.character_book ?? {}), entries: form.lore.filter((e) => e.content.trim() !== "").map((e, i) => {
					const keys = ui.split(e.keys, /[,，、\n]+/);
					return { ...(e.raw ?? {}), keys, content: e.content, constant: keys.length === 0, enabled: true, insertion_order: e.raw?.insertion_order ?? 100 - i };
				}) };
				return { spec: "chara_card_v2", spec_version: "2.0", data };
			}
			const canSave = !busy && form.name.trim() !== "";
			const save = () => {
				if (!canSave) return;
				if (moodCheck.badFormat.length > 0) {
					notify?.(`「不同心情」第 ${moodCheck.badFormat.map((x) => x.line).join("、")} 行格式不对（需「心情：内容」），已跳过`, { tone: "warn" });
				} else if (moodCheck.unknownKeys.length > 0) {
					notify?.(`「不同心情」含不支持的心情（${moodCheck.unknownKeys.join("、")}），已跳过`, { tone: "warn" });
				}
				onSave(build());
			};
			const cancel = async () => {
				if (busy) return;
				if (dirty && !(await confirm({ title: "放弃未保存的修改", description: "确定离开编辑？未保存的人格修改会丢失。", danger: true }))) return;
				onCancel();
			};
			const onKeyDown = (e) => {
				if (e.isComposing) return;
				if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
					e.preventDefault?.();
					save();
				} else if (e.key === "Escape") {
					if (typeof document !== "undefined" && document.querySelector?.('.fs-confirm-backdrop,.fs-qj-backdrop,[role="dialog"],[role="alertdialog"],[aria-modal="true"]')) return;
					e.preventDefault?.();
					cancel();
				}
			};
			const removeLore = (item, idx) => {
				if (busy) return;
				setDirty(true);
				setForm((f) => ({ ...f, lore: f.lore.filter((x) => x._id !== item._id) }));
				if (item.keys.trim() !== "" || item.content.trim() !== "") {
					const summary = item.keys.trim() ? `「${item.keys.trim().slice(0, 16)}」` : "世界书条目";
					notify?.(`已移除${summary}`, {
						tone: "info",
						duration: 5000,
						action: {
							label: "撤销",
							onClick: () => {
								if (!mountedRef.current) return;
								setDirty(true);
								setForm((f) => {
									if (f.lore.some((x) => x._id === item._id)) return f;
									const next = [...f.lore];
									next.splice(Math.min(idx, next.length), 0, item);
									return { ...f, lore: next };
								});
							}
						}
					});
				}
			};
			const renderField = (x) => {
				const val = form[x.key];
				const len = val.length;
				const over = x.max ? len > x.max : false;
				const pLines = x.lines ? val.split(/\n+/).map((l) => l.trim()).filter(Boolean) : null;
				const pOver = pLines ? pLines.length > 5 || pLines.some((l) => l.length > 120) : false;
				const control = x.area
					? Area({ rows: x.area, value: val, maxLength: x.hardMax ? x.max : undefined, "aria-label": x.title, onChange: (e) => set(x.key, e.target.value) })
					: Input({ value: val, maxLength: x.hardMax ? x.max : undefined, "aria-label": x.title, onChange: (e) => set(x.key, e.target.value) });
				const counter = x.max
					? h("span", { className: "fs-char-count", "data-over": over ? "true" : undefined }, `${len} / ${x.max}${over ? "（保存时截断）" : ""}`)
					: x.lines
						? h("span", { className: "fs-char-count", "data-over": pOver ? "true" : undefined }, `${pLines.length} / 5 条`)
						: null;
				const moodWarn = x.key === "moods" && (moodCheck.badFormat.length > 0 || moodCheck.unknownKeys.length > 0)
					? h("div", { className: "fs-notice", role: "alert", style: { width: "100%" } },
						h("b", null, "以下心情行在保存时会被忽略"),
						moodCheck.badFormat.length > 0 ? h("span", null, `第 ${moodCheck.badFormat.map((m) => m.line).join("、")} 行需写成「心情：怎么说话」`) : null,
						moodCheck.unknownKeys.length > 0 ? h("span", null, `不支持的心情名称：${moodCheck.unknownKeys.join("、")}`) : null)
					: null;
				return Row({ key: x.key, title: x.title, desc: x.desc, hint: x.hint, stack: Boolean(x.area || x.stack) }, control, counter, moodWarn);
			};
			return Group({ title: "编辑人格", className: "fs-editor-panel", tip: "记忆和关系不变，换的是她是谁、怎么说话" },
				h("div", { ref: rootRef, onKeyDown },
					...EDITOR_SECTIONS.map((sec) => h("div", { className: "fs-editor-section", key: sec.id },
						h("h3", { className: "fs-group-head" }, h("span", null, sec.title)),
						Group({}, ...FIELDS.filter((f) => f.section === sec.id).map(renderField)))),
					h("div", { className: "fs-editor-section", key: "lore" },
						h("h3", { className: "fs-group-head" }, h("span", null, "世界书"), h("span", { className: "fs-unit" }, `${form.lore.length} 条`)),
						Group({}, Row({ title: "关键词条目", desc: "聊到关键词才想起来的细节（猫、老家、工作）", hint: "关键词空着 = 一直记得；支持逗号分隔或 /正则/", stack: true },
							h("div", { className: "fs-lore", ref: loreListRef },
								...form.lore.map((e, i) => h("div", { className: "fs-lore-item", key: e._id, "data-flip-key": String(e._id) },
									Input({ value: e.keys, placeholder: "关键词，用逗号隔开", "aria-label": `关键词 #${i + 1}`, onChange: (ev) => setLore(i, { keys: ev.target.value }) }),
									Area({ rows: 2, value: e.content, placeholder: "要她想起的内容", "aria-label": `内容 #${i + 1}`, onChange: (ev) => setLore(i, { content: ev.target.value }) }),
									IconButton("close", `删掉第 ${i + 1} 条`, () => removeLore(e, i), { disabled: busy }))),
								h("div", null, Button({ variant: "ghost", disabled: busy, onClick: () => {
									const newId = nextLoreId.current++;
									pendingFocusLoreRef.current = newId;
									setDirty(true);
									setForm((f) => ({ ...f, lore: [...f.lore, { _id: newId, keys: "", content: "" }] }));
								} }, "加一条"))))))),
				h("div", { className: "fs-ctl fs-persona-foot" },
					h("span", { className: "fs-unit", style: { marginRight: "auto" } }, "Ctrl/Cmd + Enter 保存 · Esc 取消"),
					Button({ variant: "ghost", disabled: busy, onClick: cancel }, "取消"),
					Button({ variant: "primary", disabled: !canSave, title: "保存并使用 (Ctrl/Cmd+Enter)", onClick: save }, busy ? "保存中…" : "保存并使用")),
				confirmNode);
		}

		const STATUS = { active: ["生效中", "info"], pending: ["等你确认", "warning"], candidate: ["观察中", "outline"], retired: ["退场了", "outline"] };
		const GROWTH_DOT = { active: "success", pending: "warning", candidate: "info", retired: undefined };

		/** 她慢慢长出来的变化：生效的 / 等确认的 / 观察中的；可删、可确认、可自己加 */
		function Growth({ h, ui, api, notify, growth, setData, post, busy }) {
			const { Group, Row, Button, IconButton, Switch, Tag, Input, Select, useConfirm = () => [async () => true, null] } = ui;
			const [target, setTarget] = react.useState("character");
			const [text, setText] = react.useState("");
			const [hiddenIds, setHiddenIds] = react.useState(() => new Set());
			const [confirm, confirmNode] = useConfirm();
			const addWrapRef = react.useRef(null);
			const mountedRef = react.useRef(true);
			const pendingRemoveIdsRef = react.useRef(new Set());
			const clearEpochRef = react.useRef(0);
			react.useEffect(() => () => { mountedRef.current = false; }, []);
			const cfg = growth?.config ?? { enabled: true, autoApply: true };
			const items = growth?.items ?? [];
			const order = { active: 0, pending: 1, candidate: 2, retired: 3 };
			const visibleItems = items.filter((i) => !hiddenIds.has(i.id));
			const list = [...visibleItems].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
			const listFlipKey = list.map((i) => i.id).join(",");
			const listRef = typeof ui.useFlipList === "function" ? ui.useFlipList(listFlipKey) : undefined;
			const evid = (i) => (i.by === "user" ? "你加的" : `看到 ${i.n} 次 · ${i.days} 天${i.channels > 1 ? ` · ${i.channels} 个聊天` : ""}`);
			const clearAll = async () => {
				if (busy) return;
				if (!(await confirm({ title: "清空成长记录", description: "删除全部已生成的性格与看法变化？", confirmLabel: "全部清空", danger: true }))) return;
				if (await post({ action: "clear" }, "已清空")) {
					clearEpochRef.current += 1;
					pendingRemoveIdsRef.current.clear();
					if (mountedRef.current) setHiddenIds(new Set());
				}
			};
			const removeItem = (item) => {
				if (busy || pendingRemoveIdsRef.current.has(item.id) || hiddenIds.has(item.id)) return;
				if (typeof ui.undoable !== "function") {
					post({ action: "remove", id: item.id }, "已删掉");
					return;
				}
				const epoch = clearEpochRef.current;
				const raw = String(item.text ?? "");
				const short = raw.length > 18 ? `${raw.slice(0, 18)}…` : raw;
				ui.undoable(notify, {
					label: `已删掉「${short}」`,
					duration: 5000,
					apply: () => {
						pendingRemoveIdsRef.current.add(item.id);
						setHiddenIds((prev) => {
							const next = new Set(prev);
							next.add(item.id);
							return next;
						});
					},
					undo: () => {
						pendingRemoveIdsRef.current.delete(item.id);
						if (!mountedRef.current) return;
						setHiddenIds((prev) => {
							if (!prev.has(item.id)) return prev;
							const next = new Set(prev);
							next.delete(item.id);
							return next;
						});
					},
					commit: async () => {
						if (clearEpochRef.current !== epoch) {
							pendingRemoveIdsRef.current.delete(item.id);
							return { ok: true };
						}
						const r = await api("POST", "/persona/growth", { action: "remove", id: item.id });
						if (clearEpochRef.current !== epoch) {
							pendingRemoveIdsRef.current.delete(item.id);
							return { ok: true };
						}
						if (r?.ok) {
							pendingRemoveIdsRef.current.delete(item.id);
							setData(r);
							if (mountedRef.current) {
								setHiddenIds((prev) => {
									if (!prev.has(item.id)) return prev;
									const next = new Set(prev);
									next.delete(item.id);
									return next;
								});
							}
							return r;
						}
						return { ok: false, error: r?.error ?? "删除失败" };
					}
				});
			};
			const toggleCfg = async (patch, okText) => {
				if (busy) return;
				const prevCfgVals = {};
				for (const k of Object.keys(patch)) prevCfgVals[k] = cfg[k];
				setData((prev) => {
					if (!prev) return prev;
					return { ...prev, growth: { ...(prev.growth ?? {}), config: { ...(prev.growth?.config ?? {}), ...patch } } };
				});
				const ok = await post(patch, okText);
				if (!ok) {
					setData((prev) => {
						if (!prev) return prev;
						const curCfg = prev.growth?.config ?? {};
						const nextCfg = { ...curCfg };
						let changed = false;
						for (const [k, val] of Object.entries(patch)) {
							if (curCfg[k] === val) { nextCfg[k] = prevCfgVals[k]; changed = true; }
						}
						return changed ? { ...prev, growth: { ...(prev.growth ?? {}), config: nextCfg } } : prev;
					});
				}
			};
			const approveItem = async (item) => {
				if (busy) return;
				const prevStatus = item.status;
				setData((prev) => {
					if (!prev) return prev;
					return {
						...prev,
						growth: {
							...(prev.growth ?? {}),
							items: (prev.growth?.items ?? []).map((x) => (x.id === item.id ? { ...x, status: "active" } : x))
						}
					};
				});
				const ok = await post({ action: "approve", id: item.id }, "已生效");
				if (!ok) {
					setData((prev) => {
						if (!prev) return prev;
						return {
							...prev,
							growth: {
								...(prev.growth ?? {}),
								items: (prev.growth?.items ?? []).map((x) => (x.id === item.id && x.status === "active" ? { ...x, status: prevStatus } : x))
							}
						};
					});
				}
			};
			const trimmed = text.trim();
			const canAdd = !busy && trimmed.length >= 2;
			const addItem = async () => {
				if (!canAdd) return;
				if (await post({ action: "add", target, text: trimmed }, "已加上")) setText("");
			};
			return Group({ title: "她慢慢长出来的", aside: visibleItems.length > 0 ? Button({ variant: "danger", disabled: busy, onClick: clearAll }, "全部清空") : null },
				Row({ title: "让她慢慢变", desc: "聊完整理时留意她自己反复的选择和看法；跨好几次、好几天都这样才算数，一时的心情和别人要她改的都不算" },
					h(Switch, { label: "让她慢慢变", checked: cfg.enabled, disabled: busy, onChange: (v) => toggleCfg({ enabled: v }, v ? "已打开" : "已关闭") })),
				cfg.enabled ? Row({ title: "证据够了直接生效", desc: cfg.autoApply ? "关掉的话，先放在这里等你确认" : "证据够了也先等你确认" },
					h(Switch, { label: "证据够了直接生效", checked: cfg.autoApply, disabled: busy, onChange: (v) => toggleCfg({ autoApply: v }, "已保存") })) : null,
				list.length === 0
					? renderEmpty(ui, {
						icon: "group_character",
						title: "还没有长出来的变化",
						desc: "聊得多了才会慢慢攒出跨天证据；也可以在下方自己加一条",
						action: Button({ variant: "ghost", onClick: () => addWrapRef.current?.querySelector?.("input")?.focus?.() }, "自己加一条")
					})
					: h("div", { className: "fs-growth-list", ref: listRef },
						list.map((i) => h("div", { key: i.id, "data-flip-key": String(i.id), className: "fs-growth-item" },
							h("span", { className: "fs-step-dot", "data-tone": GROWTH_DOT[i.status], "aria-hidden": true }),
							h("div", { className: "fs-growth-main" },
								h("span", { className: "fs-growth-text" }, i.text),
								h("span", { className: "fs-growth-meta" }, `${i.label} · ${evid(i)}${i.retiredReason ? ` · ${i.retiredReason}` : ""}`)),
							h("div", { className: "fs-ctl" },
								Tag(...(STATUS[i.status] ?? STATUS.candidate)),
								i.status === "pending" || i.status === "candidate" ? Button({ variant: "ghost", disabled: busy, onClick: () => approveItem(i) }, "就这样") : null,
								IconButton("close", `删掉 ${i.text}`, () => removeItem(i), { disabled: busy }))))),
				Row({ title: "自己加一条", hint: "直接生效，至少写 2 个字（最多 60 字），按 Enter 添加", desc: "比如「熟了以后会主动约人出去」", stack: true },
					h("div", { ref: addWrapRef, className: "fs-inline-ctl" },
						Select({ value: target, disabled: busy, "aria-label": "类型", onChange: (e) => setTarget(e.target.value) },
							h("option", { value: "character" }, "性格"), h("option", { value: "perspective" }, "看事情的方式")),
						Input({
							value: text, maxLength: 60, placeholder: "一句话（至少 2 个字）", "aria-label": "变化",
							onChange: (e) => setText(e.target.value),
							onKeyDown: (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault?.(); addItem(); } }
						}),
						h("span", { className: "fs-char-count" }, `${trimmed.length} / 60`),
						Button({ disabled: !canAdd, onClick: addItem }, "加上"))),
				confirmNode);
		}

		/**
		 * 提示词自定义（#263）：只开放「纯静态」那几段，整段覆盖。
		 * 为什么不做成开关：文件在就生效、删了就回默认，状态自解释，少一步「该不该开」。
		 */
		function Prompts({ api, notify, ui }) {
			const { h, Group, Button, Tag, Muted, Area, Fold } = ui;
			const [data, setData, , retry, retrying] = useLoad(api, "/prompts/state");
			const [draft, setDraft] = react.useState({});
			const [busyKey, setBusyKey] = react.useState(null);
			const busyRef = react.useRef(false);
			const mountedRef = react.useRef(true);
			const pendingResetRef = react.useRef(new Map());
			const initialOpenRef = react.useRef(null);
			react.useEffect(() => () => { mountedRef.current = false; }, []);
			if (!data) return renderLoading(ui, "cards", 4);
			if (data.error) return renderError(ui, "提示词读不到", data.error, retry, retrying);
			const items = data.items ?? [];
			if (initialOpenRef.current === null) {
				initialOpenRef.current = new Set(items.filter((it) => it.customized).map((it) => it.key));
			}
			const busy = busyKey !== null;
			const applyPendingResets = (res) => {
				if (!res || !Array.isArray(res.items) || pendingResetRef.current.size === 0) return res;
				return {
					...res,
					items: res.items.map((x) => {
						const pend = pendingResetRef.current.get(x.key);
						return pend ? { ...x, customized: false, text: pend.builtin ?? x.builtin ?? x.text } : x;
					})
				};
			};
			async function post(keyTag, path, body, okText, clearKey) {
				if (busyRef.current) return;
				if (body?.key) pendingResetRef.current.delete(body.key);
				busyRef.current = true;
				setBusyKey(keyTag);
				try {
					const r = await api("POST", path, body);
					if (r?.ok) {
						if (mountedRef.current) {
							setData(applyPendingResets(r));
							if (clearKey) setDraft((d) => { const n = { ...d }; delete n[clearKey]; return n; });
						}
						notify(okText, { tone: "success" });
					} else {
						notify(r?.error ?? "操作失败", { tone: "error" });
					}
				} finally {
					busyRef.current = false;
					if (mountedRef.current) setBusyKey(null);
				}
			}
			const resetPromptItem = (it) => {
				if (busyRef.current) return;
				if (typeof ui.undoable !== "function") {
					post(`reset:${it.key}`, "/prompts/reset", { key: it.key }, `「${it.title}」已恢复默认`, it.key);
					return;
				}
				const prevItem = { customized: it.customized, text: it.text };
				const hasDraft = Object.prototype.hasOwnProperty.call(draft, it.key);
				const prevDraftVal = draft[it.key];
				const fallbackText = it.builtin ?? it.text;
				const token = Symbol();
				ui.undoable(notify, {
					label: `「${it.title}」已恢复默认`,
					duration: 5000,
					apply: () => {
						pendingResetRef.current.set(it.key, { token, builtin: fallbackText });
						setData((prev) => {
							if (!prev || !Array.isArray(prev.items)) return prev;
							return {
								...prev,
								items: prev.items.map((x) => (x.key === it.key ? { ...x, customized: false, text: fallbackText } : x))
							};
						});
						setDraft((d) => { const n = { ...d }; delete n[it.key]; return n; });
					},
					undo: () => {
						if (pendingResetRef.current.get(it.key)?.token !== token) return;
						pendingResetRef.current.delete(it.key);
						if (!mountedRef.current) return;
						setData((prev) => {
							if (!prev || !Array.isArray(prev.items)) return prev;
							return {
								...prev,
								items: prev.items.map((x) => (x.key === it.key ? { ...x, customized: prevItem.customized, text: prevItem.text } : x))
							};
						});
						if (hasDraft) setDraft((d) => ({ ...d, [it.key]: prevDraftVal }));
					},
					commit: async () => {
						if (pendingResetRef.current.get(it.key)?.token !== token) return { ok: true };
						const r = await api("POST", "/prompts/reset", { key: it.key });
						if (pendingResetRef.current.get(it.key)?.token !== token) return { ok: true };
						if (r?.ok) {
							pendingResetRef.current.delete(it.key);
							if (mountedRef.current) setData(applyPendingResets(r));
							return r;
						}
						return { ok: false, error: r?.error ?? "恢复默认失败" };
					}
				});
			};
			const textOf = (it) => (draft[it.key] !== undefined ? draft[it.key] : it.text);
			const dirty = (it) => draft[it.key] !== undefined && draft[it.key] !== it.text;
			const useFold = typeof Fold === "function";
			return Group({ title: "自定义段落", aside: Muted(`改的是 ${data.dir} 里的文件；留空 = 恢复默认`) },
				h("div", { className: "fs-notice", "data-tone": "info" }, h("span", null, "带变量的段落用 {{名字}} 占位（下方每段都列了能写哪些）。写错名字或删掉必填的，会整段回退默认，不会把半截提示词喂给模型。")),
				items.length === 0
					? renderEmpty(ui, {
						icon: "edit",
						title: "没有可改的提示词",
						desc: "当前没有开放自定义的提示词段落",
						action: Button({ variant: "ghost", disabled: retrying, onClick: retry }, retrying ? "刷新中…" : "刷新")
					})
					: items.map((it) => {
						const curText = textOf(it);
						const isDirty = dirty(it);
						const placeholders = it.placeholders ?? [];
						const allowed = new Set(placeholders.map((p) => p.name));
						const missingReq = curText.trim() !== "" ? placeholders.filter((p) => p.required && !curText.includes(`{{${p.name}}}`)) : [];
						const unknownPh = [...new Set([...curText.matchAll(/\{\{([^{}]*)\}\}/g)].map((m) => m[1]).filter((n) => !allowed.has(n)))];
						const savePrompt = () => {
							if (busy || !isDirty) return;
							post(`save:${it.key}`, "/prompts/save", { key: it.key, text: curText }, `已保存「${it.title}」`, it.key);
						};
						const discardDraft = () => {
							if (!isDirty) return;
							setDraft((d) => { const n = { ...d }; delete n[it.key]; return n; });
						};
						const body = h("div", {
							className: "fs-prompt-card",
							...(useFold ? { style: { border: 0, background: "transparent", marginTop: 0, padding: "8px 0 6px" } } : {})
						},
							useFold ? null : h("div", { className: "fs-prompt-head" },
								h("span", { className: "fs-prompt-title" }, it.title),
								h("span", { className: "fs-ctl" },
									isDirty ? Tag("未保存", "warning") : null,
									Tag(it.customized ? "已自定义" : "内置默认", it.customized ? "info" : "outline"))),
							it.desc ? h("span", { className: "fs-prompt-desc" }, it.desc) : null,
							placeholders.length > 0 ? Muted(`可用占位符：${placeholders.map((p) => `{{${p.name}}}${p.required ? "（必填）" : ""} — ${p.desc}`).join("；")}。写错名字或删掉必填的，会整段回退默认。`) : null,
							Area({
								value: curText,
								rows: 5,
								"aria-label": it.title,
								onChange: (e) => setDraft((d) => ({ ...d, [it.key]: e.target.value })),
								onSubmit: savePrompt,
								onKeyDown: (e) => {
									if (e.isComposing) return;
									if (e.key === "Escape") {
										e.preventDefault?.();
										discardDraft();
										(e.target || e.currentTarget)?.blur?.();
									}
								}
							}),
							missingReq.length > 0 || unknownPh.length > 0 ? h("div", { className: "fs-notice", role: "alert" },
								h("b", null, "保存后运行时会回退默认"),
								missingReq.length > 0 ? h("span", null, `缺少必填占位符：${missingReq.map((p) => `{{${p.name}}}`).join("、")}`) : null,
								unknownPh.length > 0 ? h("span", null, `未登记的占位符：${unknownPh.map((n) => `{{${n}}}`).join("、")}`) : null) : null,
							h("div", { className: "fs-ctl" },
								Button({ variant: "primary", disabled: busy || !isDirty, title: "保存 (Ctrl/Cmd+Enter)", onClick: savePrompt }, busyKey === `save:${it.key}` ? "保存中…" : "保存"),
								isDirty ? Button({ variant: "ghost", disabled: busy, onClick: discardDraft }, "放弃修改") : null,
								Button({ variant: "ghost", disabled: busy || !it.customized, onClick: () => resetPromptItem(it) }, busyKey === `reset:${it.key}` ? "恢复中…" : "恢复默认")));
						if (!useFold) return h(react.Fragment, { key: it.key }, body);
						return h(react.Fragment, { key: it.key }, Fold({
							title: it.title,
							summary: isDirty ? "未保存" : (it.customized ? "已自定义" : "内置默认"),
							defaultOpen: initialOpenRef.current.has(it.key)
						}, body));
					}));
		}

		/** 单独导入的世界书（SillyTavern World Info）：开关 / 删除 / 扫描深度与预算 / 试一试 */
		function WorldInfo({ api, notify, ui }) {
			const { h, Group, Row, Button, Switch, Tag, Muted, IconButton, Num, Area, Fold, useConfirm = () => [async () => true, null] } = ui;
			const [data, setData, , retry, retrying] = useLoad(api, "/worldinfo/state");
			const [cfg, setCfg] = react.useState(null);
			const [probe, setProbe] = react.useState("");
			const [hits, setHits] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [testing, setTesting] = react.useState(false);
			const busyRef = react.useRef(false);
			const fileRef = react.useRef(null);
			const mountedRef = react.useRef(true);
			const [confirm, confirmNode] = useConfirm();
			const books = data?.books ?? [];
			const booksFlipKey = books.map((b) => b.id).join(",");
			const booksListRef = typeof ui.useFlipList === "function" ? ui.useFlipList(booksFlipKey) : undefined;
			react.useEffect(() => () => { mountedRef.current = false; }, []);
			react.useEffect(() => { if (data?.config) setCfg(data.config); }, [data]);
			if (!data) return renderLoading(ui, "group", 5);
			if (data.error) return renderError(ui, "世界书读不到", data.error, retry, retrying);
			async function runBusy(fn) {
				if (busyRef.current) return false;
				busyRef.current = true;
				setBusy(true);
				try { return await fn(); }
				finally { busyRef.current = false; if (mountedRef.current) setBusy(false); }
			}
			async function post(path, body, okText, failText = "操作失败") {
				return runBusy(async () => {
					const r = await api("POST", path, body);
					if (r?.ok) {
						if (mountedRef.current) setData(r);
						if (okText) notify(typeof okText === "function" ? okText(r) : okText, { tone: "success" });
						return true;
					}
					notify(r?.error ?? failText, { tone: "error" });
					return false;
				});
			}
			const toggleBook = async (b, v) => {
				if (busyRef.current) return;
				const prevEnabled = b.enabled;
				setData((prev) => (prev ? { ...prev, books: (prev.books ?? []).map((x) => (x.id === b.id ? { ...x, enabled: v } : x)) } : prev));
				const ok = await post("/worldinfo/toggle", { id: b.id, enabled: v });
				if (!ok && mountedRef.current) {
					setData((prev) => (prev ? { ...prev, books: (prev.books ?? []).map((x) => (x.id === b.id && x.enabled === v ? { ...x, enabled: prevEnabled } : x)) } : prev));
				}
			};
			function pick(e) {
				const f = e.target.files?.[0];
				e.target.value = "";
				if (!f || busyRef.current) return;
				if (f.size > 8 * 1024 * 1024) { notify("文件太大（上限 8 MB）", { tone: "warn" }); return; }
				busyRef.current = true;
				setBusy(true);
				const reader = new FileReader();
				reader.onload = async () => {
					try {
						const r = await api("POST", "/worldinfo/import", { text: String(reader.result ?? ""), fileName: f.name });
						if (r?.ok) { if (mountedRef.current) setData(r); notify(`导入了「${r.imported.name}」${r.imported.entries} 条`, { tone: "success" }); }
						else notify(r?.error ?? "导入失败", { tone: "error" });
					} finally {
						busyRef.current = false;
						if (mountedRef.current) setBusy(false);
					}
				};
				reader.onerror = () => { busyRef.current = false; if (mountedRef.current) setBusy(false); notify("文件读取失败", { tone: "error" }); };
				reader.readAsText(f);
			}
			const CFG_BOUNDS = { scanDepth: [1, 50], maxEntries: [1, 50], budgetChars: [100, 20000] };
			const saveCfg = (k) => {
				if (!cfg || busyRef.current) return;
				const raw = cfg[k];
				const n = Number(raw);
				if (raw === "" || !Number.isFinite(n)) { setCfg({ ...cfg, [k]: data.config[k] }); return; }
				const [lo, hi] = CFG_BOUNDS[k];
				const clamped = Math.min(hi, Math.max(lo, Math.floor(n)));
				if (clamped !== n) setCfg({ ...cfg, [k]: clamped });
				if (clamped !== data.config[k]) post("/worldinfo/config", { [k]: clamped }, "改好了");
			};
			const cfgNum = (k, label) => {
				const [min, max] = CFG_BOUNDS[k];
				return Num({
					min, max, value: cfg[k], disabled: busy, "aria-label": label,
					onChange: (e) => setCfg((c) => (c ? { ...c, [k]: e.target.value } : c)),
					onBlur: (e) => { if (consumeEsc(e)) return; saveCfg(k); },
					onKeyDown: (e) => {
						if (e.isComposing) return;
						if (e.key === "Enter") {
							e.preventDefault?.();
							const el = e.target || e.currentTarget;
							if (typeof el?.blur === "function") el.blur();
							else saveCfg(k);
						} else if (e.key === "Escape") {
							e.preventDefault?.();
							setCfg((c) => (c ? { ...c, [k]: data.config[k] } : c));
							markEscBlur(e);
						}
					}
				});
			};
			async function test() {
				if (testing || probe.trim() === "") return;
				setTesting(true);
				try {
					const r = await api("POST", "/worldinfo/test", { text: probe });
					if (r?.ok) setHits(r.hits); else notify(r?.error ?? "没试成", { tone: "error" });
				} finally {
					setTesting(false);
				}
			}
			const cfgRows = cfg ? [
				Row({ key: "scanDepth", title: "扫描深度", hint: "范围 1～50 条", desc: "只看最近几条消息里有没有关键词（条目自己写了 scanDepth 的以条目为准，最多 50）" },
					cfgNum("scanDepth", "扫描深度"), Muted("条")),
				Row({ key: "limits", title: "每轮最多带", hint: "条数 1～50 条 · 字数预算 100～20000 字", desc: "按优先级（常驻的最先、order 大的先）装，装满条数或字数就停；放不下的长条目跳过，换后面短的" },
					cfgNum("maxEntries", "每轮最多条数"), Muted("条"),
					cfgNum("budgetChars", "字数预算"), Muted("字"))
			] : [];
			return Group({ title: "已导入世界书", aside: Muted(`人格卡里另有 ${data.cardEntries ?? 0} 条关键词条目`) },
				Row({ title: "导入世界书", desc: "SillyTavern 的 World Info / Lorebook JSON（也认角色卡里的 character_book）；所有聊天生效。关键词可以写正则，比如 /龙(族|人)/i" },
					Button({ disabled: busy, onClick: () => fileRef.current?.click() }, busy ? "导入中…" : "选文件"),
					h("input", { ref: fileRef, type: "file", accept: ".json,application/json", hidden: true, onChange: pick })),
				books.length === 0
					? renderEmpty(ui, {
						icon: "group_memory",
						title: "还没有单独导入的世界书",
						desc: "支持 SillyTavern 的 World Info / Lorebook JSON，导入后所有聊天按关键词自动触发",
						action: Button({ variant: "primary", disabled: busy, onClick: () => fileRef.current?.click() }, busy ? "导入中…" : "导入世界书")
					})
					: h("div", { className: "fs-list", ref: booksListRef }, books.map((b) => h("div", { className: "fs-item", key: b.id, "data-flip-key": String(b.id), title: b.sample.join("\n") },
						h("span", { className: "fs-item-main" }, h("b", { className: "fs-strong" }, b.name), " ", Muted(`${b.entries} 条${b.constant ? ` · 常驻 ${b.constant}` : ""}${b.regex ? ` · 正则 ${b.regex}` : ""}`)),
						h("span", { className: "fs-item-meta" },
							h(Switch, { label: `启用 ${b.name}`, checked: b.enabled, disabled: busy, onChange: (v) => toggleBook(b, v) }),
							IconButton("close", `删除 ${b.name}`, async () => { if (!busy && await confirm({ title: "删除世界书", description: `删掉世界书「${b.name}」？`, confirmLabel: "删除", danger: true })) post("/worldinfo/delete", { id: b.id }, "删掉了"); }, { disabled: busy }))))),
				cfg
					? (typeof Fold === "function"
						? Fold({ title: "触发与预算设置", summary: `深度 ${cfg.scanDepth} · 最多 ${cfg.maxEntries} 条 / ${cfg.budgetChars} 字` }, ...cfgRows)
						: h(react.Fragment, null, ...cfgRows))
					: null,
				Row({ title: "试一试", desc: "一行一条消息，看这轮会带上哪些条目（概率触发的按必中算）", stack: true },
					Area({ value: probe, rows: 2, placeholder: "比如：听说龙族要来了", "aria-label": "试一试", onChange: (e) => setProbe(e.target.value), onKeyDown: (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.isComposing) { e.preventDefault?.(); test(); } } }),
					Button({ disabled: testing || probe.trim() === "", onClick: test }, testing ? "测试中…" : "看看")),
				hits === null ? null : hits.length === 0
					? renderEmpty(ui, {
						icon: "search",
						title: "一条都没带上",
						desc: "试试换包含条目关键词的句子，或适当调大扫描深度",
						action: Button({ variant: "ghost", onClick: () => { setProbe(""); setHits(null); } }, "清空测试")
					})
					: h("div", { className: "fs-list" }, hits.map((x, i) => h("div", { className: "fs-read-item", key: i, title: x.content },
						h("div", { className: "fs-read-head" },
							Tag(x.constant ? "常驻" : x.book || "世界书", x.constant ? "info" : "outline"),
							h("span", { className: "fs-read-text" }, x.content)),
						h("div", { className: "fs-read-foot" }, Muted(`${x.keys.slice(0, 3).join(" / ")} · ${x.chars} 字`))))),
				confirmNode);
		}

		function PersonaPane({ api, notify, ui, section = "current", goSetting }) {
			const { h, Group, Row, Button, Switch, Tag } = ui;
			const [data, setData, , retry, retrying] = useLoad(api, "/persona/state", section !== "worldinfo" && section !== "prompts");
			const [open, setOpen] = react.useState(null);
			const [editing, setEditing] = react.useState(null);
			const [fresh, setFresh] = react.useState(null);
			const [pending, setPending] = react.useState(null);
			const [freshBusy, setFreshBusy] = react.useState(false);
			const pendingRef = react.useRef(null);
			const mountedRef = react.useRef(true);
			const opSeqRef = react.useRef(0);
			const freshOnRef = react.useRef(false);
			const fileRef = react.useRef(null);
			const setDataSafe = react.useCallback((updater) => {
				if (mountedRef.current) setData(updater);
			}, [setData]);
			react.useEffect(() => () => { mountedRef.current = false; }, []);

			if (section === "worldinfo") return h(WorldInfo, { api, notify, ui });
			if (section === "prompts") return h(Prompts, { api, notify, ui });
			if (data === null) return renderLoading(ui, section === "current" ? "hero" : "group", 4);
			if (data.error) return renderError(ui, "人格读不到", data.error, retry, retrying);
			const cur = data.current ?? {};
			const busy = pending !== null;
			// 开关跟着人走（服务端 kv 持久化），进页面带回来；没到手的写入前不发请求
			const freshOn = fresh ?? data.freshDefault === true;
			freshOnRef.current = freshOn;
			const toggleFresh = async (on) => {
				if (freshBusy || pendingRef.current) return;
				const prev = fresh;
				freshOnRef.current = on === true;
				setFresh(on);
				setFreshBusy(true);
				try {
					const r = await api("POST", "/persona/fresh", { enabled: on === true });
					if (!r?.ok) {
						freshOnRef.current = (prev ?? data.freshDefault === true);
						if (mountedRef.current) setFresh(prev);
						notify(r?.error ?? "保存失败", { tone: "error" });
					}
				} finally {
					if (mountedRef.current) setFreshBusy(false);
				}
			};

			async function runPending(kind, path, body, okText, { withFresh = true, clearEdit = true, failText = "保存失败", onOk } = {}) {
				if (pendingRef.current) return false;
				pendingRef.current = kind;
				setPending(kind);
				try {
					const r = await api("POST", path, withFresh ? { ...body, fresh: freshOnRef.current } : body);
					if (r?.ok) {
						const seq = withFresh ? ++opSeqRef.current : opSeqRef.current;
						if (mountedRef.current) {
							setData(r);
							if (clearEdit) setEditing(null);
						}
						if (onOk) onOk(r, seq);
						else notify(typeof okText === "function" ? okText(r) : okText, { tone: "success" });
						return true;
					}
					notify(r?.error ?? failText, { tone: "error" });
					return false;
				} finally {
					pendingRef.current = null;
					if (mountedRef.current) setPending(null);
				}
			}
			const applyTemplate = (t) => runPending(`template:${t.id}`, "/persona/apply", { templateId: t.id }, null, {
				onOk: (r, seq) => {
					notify(`已换成${r.current.name}`, {
						tone: "info",
						duration: 5000,
						action: {
							label: "撤销",
							onClick: () => {
								if (opSeqRef.current !== seq || pendingRef.current) return;
								runPending("undo", "/persona/undo", {}, (u) => `已换回${u.current.name}`, { failText: "撤销失败" });
							}
						}
					});
				}
			});
			const saveCard = (card) => runPending("save", "/persona/apply", { card }, (r) => `已保存：${r.current.name}`);
			const undo = async () => {
				if (pendingRef.current) return;
				const prevCard = cur.card;
				await runPending("undo", "/persona/undo", {}, null, {
					onOk: (r, seq) => {
						if (!prevCard) {
							notify(`已换回${r.current.name}`, { tone: "success" });
							return;
						}
						notify(`已换回${r.current.name}`, {
							tone: "info",
							duration: 5000,
							action: {
								label: "重新应用",
								onClick: () => {
									if (opSeqRef.current !== seq || pendingRef.current) return;
									runPending("reapply", "/persona/apply", { card: prevCard }, (re) => `已重新应用：${re.current.name}`, { failText: "重新应用失败" });
								}
							}
						});
					}
				});
			};
			const growthPost = (body, okText) => runPending("growth", "/persona/growth", body, okText, { withFresh: false, clearEdit: false });
			function pickFile(e) {
				const file = e.target.files?.[0];
				e.target.value = "";
				if (!file || pendingRef.current) return;
				if (file.size > 8 * 1024 * 1024) { notify("文件太大（上限 8 MB）", { tone: "warn" }); return; }
				pendingRef.current = "import";
				setPending("import");
				const reader = new FileReader();
				reader.onerror = () => { pendingRef.current = null; if (mountedRef.current) setPending(null); notify("文件读取失败", { tone: "error" }); };
				const finishImport = async (payload) => {
					try {
						const r = await api("POST", "/persona/apply", { ...payload, fresh: freshOnRef.current });
						if (r?.ok) { opSeqRef.current += 1; if (mountedRef.current) { setData(r); setEditing(null); } notify(`已导入：${r.current.name}`, { tone: "success" }); }
						else notify(r?.error ?? "导入失败", { tone: "error" });
					} finally {
						pendingRef.current = null;
						if (mountedRef.current) setPending(null);
					}
				};
				if (/\.png$/i.test(file.name)) {
					reader.onload = () => finishImport({ png: String(reader.result) });
					reader.readAsDataURL(file);
				} else {
					reader.onload = () => {
						let card;
						try { card = JSON.parse(String(reader.result)); }
						catch { pendingRef.current = null; if (mountedRef.current) setPending(null); notify("不是有效的 JSON 角色卡", { tone: "error" }); return; }
						finishImport({ card });
					};
					reader.readAsText(file);
				}
			}
			function exportCard() {
				if (!cur.card) return;
				const url = URL.createObjectURL(new Blob([JSON.stringify(cur.card, null, 2)], { type: "application/json" }));
				const a = document.createElement("a");
				a.href = url; a.download = `${cur.name || "persona"}.json`; a.click();
				setTimeout(() => URL.revokeObjectURL(url), 1000);
			}
			const blank = { spec: "chara_card_v2", spec_version: "2.0", data: { name: "", description: "", personality: "", scenario: "", mes_example: "", first_mes: "", extensions: { fish_soul: {} }, character_book: { entries: [] } } };

			if (editing !== null) return h(Editor, { h, ui, card: editing, busy, notify, onSave: saveCard, onCancel: () => setEditing(null) });

			const templates = data.templates ?? [];
			const showBuiltinGuide = cur.source === "builtin" && typeof goSetting === "function";
			return h(react.Fragment, null,
				section === "current" ? h(react.Fragment, null,
					h("section", { className: "fs-persona-hero" },
						h("div", { className: "fs-persona-hero-top" },
							h("div", { className: "fs-persona-hero-id" },
								h("span", { className: "fs-person-avatar", "aria-hidden": true }, (cur.name || "鱼").slice(0, 1)),
								h("div", { className: "fs-person-hero-info" },
									h("div", { className: "fs-person-hero-name" },
										h("span", null, cur.name),
										Tag(SOURCE[cur.source] ?? cur.source, cur.source === "builtin" ? "outline" : "info")),
									cur.source === "persona.png"
										? h("span", { className: "fs-person-hero-meta" }, "从 persona.png 读的，在此修改后将另存为 persona.json")
										: showBuiltinGuide
											? h("span", { className: "fs-person-hero-meta" }, "当前使用内置简版人设，可挑个模板快速换上或导入自己的角色卡")
											: null)),
							h("div", { className: "fs-persona-hero-actions" },
								showBuiltinGuide ? Button({ variant: "primary", disabled: busy, onClick: () => goSetting("templates") }, "挑个模板") : null,
								data.canUndo ? Button({ variant: "ghost", disabled: busy, onClick: undo }, pending === "undo" ? "撤销中…" : "撤销上次更换") : null,
								Button({ variant: showBuiltinGuide ? undefined : "primary", disabled: busy, onClick: () => setEditing(cur.card ?? blank) }, cur.card ? "编辑" : "从空白写"),
								Button({ onClick: () => fileRef.current?.click(), disabled: busy }, pending === "import" ? "导入中…" : "导入角色卡"),
								cur.card ? Button({ variant: "ghost", disabled: busy, onClick: exportCard }, "导出") : null,
								h("input", { ref: fileRef, type: "file", accept: ".json,.png,application/json,image/png", hidden: true, onChange: pickFile }))),
						cur.source !== "builtin" ? h("div", { className: "fs-persona-grid" },
							h("div", { className: "fs-persona-field" },
								h("span", { className: "fs-persona-lbl" }, "一句话人设"),
								h("p", { className: "fs-persona-desc" }, cur.anchor || "没写（会用性格那一栏顶上）")),
							(cur.perspective ?? []).length > 0 ? h("div", { className: "fs-persona-field" },
								h("span", { className: "fs-persona-lbl" }, "看事情的方式"),
								h("p", { className: "fs-persona-desc" }, cur.perspective.join("；"))) : null,
							h("div", { className: "fs-persona-field" },
								h("span", { className: "fs-persona-lbl" }, "作息"),
								h("p", { className: "fs-persona-desc" }, cur.routine || "没写：排日程时只能按设定猜"))) : null),
					Group({},
						Row({ title: "正在聊的也马上换", meta: freshOn ? "换完后下条消息起开新会话" : undefined, desc: freshOn ? "下一条消息起开新会话，旧聊天的口吻不带过来；记忆和关系都还在" : "沿用旧会话：新人格下一轮生效，但口吻可能要几轮才转过来" },
							h(Switch, { label: "正在聊的也马上换", checked: freshOn, disabled: busy || freshBusy, onChange: toggleFresh })))) : null,
				section === "templates" ? Group({ title: "内置模板" },
					templates.length === 0
						? renderEmpty(ui, {
							icon: "group_character",
							title: "没有内置模板",
							desc: "可以直接新建空白人格卡或导入本地角色卡",
							action: Button({ variant: "primary", disabled: busy, onClick: () => setEditing(blank) }, "从空白写")
						})
						: templates.map((t) => h(Template, {
							key: t.id, t, h, ui, open: open === t.id, busy, applying: pending === `template:${t.id}`, current: cur.template === t.id && cur.source === "persona.json",
							onOpen: () => setOpen(open === t.id ? null : t.id),
							onApply: () => applyTemplate(t),
							onEdit: () => setEditing({ ...t.card, data: { ...t.card.data, extensions: { ...t.card.data.extensions, fish_soul: { ...t.card.data.extensions?.fish_soul, template: t.id } } } })
						}))) : null,
				section === "growth" ? h(Growth, { h, ui, api, notify, growth: data.growth, setData: setDataSafe, post: growthPost, busy }) : null);
		}

		return { PersonaPane };
	}
});
