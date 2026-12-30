/**
 * dsh-fish-soul — 设置面板「习惯」页（client.behavior.js，按需加载的包内分块）
 *
 * 心情影响行为 / 每轮判断心情 / 去 AI 味、QQ 小习惯（合并转发、戳回去、表情回应、正在输入、群里冷热）、
 * 每个群的群设定、聊天用哪个模型（私聊 / 群聊默认 + 单个聊天）、每日日记。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.behavior.js",
	factory: (require) => {
		const react = require("react");
		const SEP = "\u0001";
		const HEAT = { hot: ["热闹", "warning"], cooling: ["冷却中", "info"], diving: ["潜水", "outline"], off: ["没开", "outline"] };

		function renderLoading(ui, variant = "group", rows = 4) {
			return typeof ui.Skeleton === "function" ? ui.Skeleton({ variant, rows }) : ui.Empty(ui.Dot("ongoing"));
		}

		function renderEmpty(ui, spec) {
			return typeof ui.Skeleton === "function" ? ui.Empty(spec) : ui.Empty(spec.title ?? "");
		}

		function renderError(ui, title, error, onRetry, retrying) {
			if (typeof ui.Notice === "function") {
				return ui.Notice({
					title,
					desc: error,
					action: ui.Button({ disabled: retrying, onClick: onRetry }, retrying ? "重试中…" : "重试")
				});
			}
			return ui.h("div", { className: "fs-notice", role: "alert" },
				ui.h("b", null, title),
				ui.h("span", null, error),
				ui.h("div", { style: { marginTop: "6px" } }, ui.Button({ disabled: retrying, onClick: onRetry }, retrying ? "重试中…" : "重试")));
		}

		function mergeConfig(cur, patch) {
			if (!cur || !patch) return cur;
			const merged = { ...cur };
			for (const k of Object.keys(patch)) {
				if (patch[k] === undefined) continue;
				merged[k] = cur[k] && typeof cur[k] === "object" && !Array.isArray(cur[k])
					&& patch[k] !== null && typeof patch[k] === "object" && !Array.isArray(patch[k])
					? { ...cur[k], ...patch[k] }
					: patch[k];
			}
			return merged;
		}

		function applyChatModelPatch(cm, body) {
			if (!cm || !body) return cm;
			const cfg = { ...(cm.config ?? {}) };
			let chats = cm.chats ?? [];
			let reasoning = cm.reasoning ? { ...cm.reasoning } : undefined;
			const modelKey = (sel) => (sel && sel.provider && sel.model ? `${sel.provider}${SEP}${sel.model}` : "");
			for (const k of ["private", "group"]) {
				if (!(k in body)) continue;
				const changedModel = modelKey(cfg[k]) !== modelKey(body[k]);
				cfg[k] = body[k];
				if (changedModel) {
					reasoning = { ...(reasoning ?? {}), [k]: { reasoningEfforts: [], reasoningStatus: "loading" } };
				}
			}
			if (body.channelId) {
				chats = chats.map((c) => (c.channelId === body.channelId ? { ...c, override: body.selection } : c));
			}
			return { ...cm, config: cfg, chats, ...(reasoning ? { reasoning } : {}) };
		}

		function validateExtraLines(text) {
			const warnings = [];
			const lines = String(text ?? "").split("\n");
			let nonEmptyCount = 0;
			lines.forEach((raw, idx) => {
				const line = raw.trim();
				if (line === "") return;
				nonEmptyCount++;
				if (line.length > 100) warnings.push(`第 ${idx + 1} 行超过 100 字上限，保存时会被跳过`);
				if (line.startsWith("/") && line.length > 1) {
					const m = /^\/(.+)\/([imsu]*)$/.exec(line);
					if (m) {
						try { new RegExp(m[1], `${m[2]}g`); }
						catch { warnings.push(`第 ${idx + 1} 行正则语法有误，保存后会被跳过`); }
					} else if (/^\/.+\/[a-zA-Z]+$/.test(line)) {
						warnings.push(`第 ${idx + 1} 行正则修饰符只支持 i/m/s/u（含其他字母会按普通文字匹配）`);
					} else if (/^\/[^/]*$/.test(line)) {
						warnings.push(`第 ${idx + 1} 行以 / 开头但缺少结尾 /，会按普通文字匹配`);
					}
				}
			});
			if (nonEmptyCount > 50) warnings.push(`最多保留前 50 条（当前 ${nonEmptyCount} 条）`);
			return warnings;
		}

		function useLoad(api, path, startVisibleInterval) {
			const [data, setData] = react.useState(null);
			const [retrying, setRetrying] = react.useState(false);
			const load = react.useCallback(async (guard) => {
				const r = await api("GET", path);
				if (guard && !guard()) return;
				if (r && r.ok !== false) setData(r);
				else setData((d) => (d && !d.error ? d : { error: r?.error || "加载失败" }));
			}, [api, path]);
			const retry = react.useCallback(async () => {
				setRetrying(true);
				try { await load(); } finally { setRetrying(false); }
			}, [load]);
			react.useEffect(() => {
				let alive = true;
				const run = () => load(() => alive);
				const startPoll = startVisibleInterval ?? ((fn, ms, o) => {
					if (o?.runNow) fn();
					const t = ms > 0 ? setInterval(fn, ms) : null;
					return () => { if (t !== null) clearInterval(t); };
				});
				const stop = startPoll(run, 15000, { runNow: true });
				return () => { alive = false; stop(); };
			}, [load, startVisibleInterval]);
			return [data, () => load(), retry, retrying, setData];
		}

		/** 失焦或按 Enter 保存的数字框 */
		function NumField({ value, min, max, step, label, disabled, onSave, ui }) {
			const [v, setV] = react.useState(String(value));
			const focusedRef = react.useRef(false);
			const skipBlurRef = react.useRef(false);
			react.useEffect(() => {
				if (!focusedRef.current) setV(String(value));
			}, [value]);
			const commit = async () => {
				if (v.trim() === "" || !Number.isFinite(Number(v))) { setV(String(value)); return; }
				const clamped = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, Number(v)));
				setV(String(clamped));
				if (clamped !== value && !disabled) {
					const ok = await onSave(clamped);
					if (ok === false && !focusedRef.current) setV(String(value));
				}
			};
			return ui.Num({
				value: v, min, max, step, disabled, "aria-label": label,
				onFocus: () => { focusedRef.current = true; skipBlurRef.current = false; },
				onChange: (e) => { skipBlurRef.current = false; setV(e.target.value); },
				onBlur: () => {
					focusedRef.current = false;
					if (skipBlurRef.current) { skipBlurRef.current = false; return; }
					commit();
				},
				onKeyDown: (e) => {
					if (e.key === "Enter") {
						e.preventDefault?.();
						skipBlurRef.current = true;
						commit();
						e.currentTarget?.blur?.();
					} else if (e.key === "Escape") {
						skipBlurRef.current = true;
						setV(String(value));
						e.currentTarget?.blur?.();
					}
				}
			});
		}

		/** 失焦才保存的多行列表（一行一个） */
		function ExtraField({ value, disabled, onSave, ui }) {
			const { h, Area } = ui;
			const joined = (value ?? []).join("\n");
			const [v, setV] = react.useState(joined);
			const focusedRef = react.useRef(false);
			const skipBlurRef = react.useRef(false);
			react.useEffect(() => {
				if (!focusedRef.current) setV(joined);
			}, [joined]);
			const warnings = validateExtraLines(v);
			const linesOf = (s) => String(s ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
			const commit = () => {
				if (disabled) return;
				const next = linesOf(v);
				const prev = linesOf(joined);
				if (next.join("\n") !== prev.join("\n")) onSave(next);
			};
			return h("div", { className: "fs-lore" },
				Area({
					value: v, rows: 3, maxLength: 3000, disabled, "aria-label": "额外要删的说法",
					placeholder: "比如：\n说实话吧，\n/宝子们?/",
					onFocus: () => { focusedRef.current = true; skipBlurRef.current = false; },
					onChange: (e) => { skipBlurRef.current = false; setV(e.target.value); },
					onBlur: () => {
						focusedRef.current = false;
						if (skipBlurRef.current) { skipBlurRef.current = false; return; }
						commit();
					},
					onKeyDown: (e) => {
						if (e.isComposing) return;
						if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
							e.preventDefault?.();
							skipBlurRef.current = true;
							commit();
							(e.target || e.currentTarget)?.blur?.();
						} else if (e.key === "Escape") {
							e.preventDefault?.();
							skipBlurRef.current = true;
							setV(joined);
							(e.target || e.currentTarget)?.blur?.();
						}
					}
				}),
				h("span", { className: "fs-char-count", "data-over": v.length > 3000 ? "true" : undefined }, `${v.length} / 3000`),
				warnings.length > 0 ? h("div", { className: "fs-notice", role: "alert" },
					h("b", null, "以下规则可能不会按预期生效"),
					...warnings.map((w, idx) => h("span", { key: idx }, w))) : null);
		}

		/** 心情和说话 + QQ 小习惯 */
		function Habits({ cfg, save, goSetting, ui }) {
			const { h, Group, Row, Switch, Muted, Button } = ui;
			const ia = cfg.interactions; const ht = cfg.heat;
			const pct = (x) => Math.round(x * 100);
			const canJumpModels = typeof goSetting === "function" && typeof Button === "function";
			return h(react.Fragment, null,
				Group({ title: "心情和说话" },
					Row({ title: "心情影响行为", desc: "今天的基调和她对这个人的情绪，会让她回得快或慢、插话多或少、表情包和语音多或少" },
						h(Switch, { label: "心情影响行为", checked: cfg.moodAffects, onChange: (v) => save({ moodAffects: v }) })),
					Row({ title: "每轮判断心情", desc: cfg.turnMood.enabled ? "每条消息多调一次模型（「模型」页里「每轮判断心情」选的那个）" : "默认关：情绪只在聊完整理时更新" },
						cfg.turnMood.enabled && canJumpModels ? Button({ variant: "ghost", onClick: () => goSetting("models") }, "去选模型") : null,
						h(Switch, { label: "每轮判断心情", checked: cfg.turnMood.enabled, onChange: (v) => save({ turnMood: { enabled: v } }) })),
					cfg.turnMood.enabled ? h("div", { className: "fs-subrows" },
						Row({ title: "把握够多少才改", hint: "范围 0～100%", desc: "模型给的把握低于这个就不改情绪" },
							h(NumField, { ui, value: pct(cfg.turnMood.minConfidence), min: 0, max: 100, step: 5, label: "把握门槛", onSave: (n) => save({ turnMood: { minConfidence: n / 100 } }) }), Muted("%"))) : null,
					Row({ title: "去 AI 味", desc: "发出去之前去掉\"作为 AI / 希望对你有帮助 / 好问题 / 让我们来看看\"、括号里的动作描写（\"（揉了揉眼睛）\"）和 markdown；也会提醒她别这么说" },
						h(Switch, { label: "去 AI 味", checked: cfg.outFilter.enabled, onChange: (v) => save({ outFilter: { enabled: v } }) })),
					cfg.outFilter.enabled ? h("div", { className: "fs-subrows" },
						Row({ title: "一次最多说多少字", hint: "范围 60～2000 字", desc: "整轮回复的总字数上限，超出会截短；QQ 开启下方选项后不受此上限限制" },
							h(NumField, { ui, value: cfg.outFilter.maxChars, min: 60, max: 2000, step: 10, label: "最多字数", onSave: (n) => save({ outFilter: { maxChars: n } }) }), Muted("字")),
						Row({ title: "QQ 超长回复不截短", desc: "默认关。开启后 QQ 回复不按总字数截短，仍会去 AI 味、去重并按原规则分段（私聊最多 8 条、群聊 5 条）；其他平台不受影响。过长消息是否送达取决于 QQ 和连接端" },
							h(Switch, { label: "QQ 超长回复不截短", checked: cfg.outFilter.completeQq, onChange: (v) => save({ outFilter: { completeQq: v } }) })),
						Row({ title: "自动拆成几条", desc: "一段里好几句时按句号拆开发（一段最多 3 条、每次拆法不一样），句尾的句号去掉；问号、感叹号、省略号留着" },
							h(Switch, { label: "自动拆成几条", checked: cfg.outFilter.split, onChange: (v) => save({ outFilter: { split: v } }) })),
						Row({ title: "触发式口语改写", desc: "只在抓到剧场腔、书面腔或分点列表时才调一次模型改成真人短句（平时零延迟；可在「模型」页单独指定「去 AI 味改写」用的模型）" },
							cfg.outFilter.rewrite && canJumpModels ? Button({ variant: "ghost", onClick: () => goSetting("models") }, "去选模型") : null,
							h(Switch, { label: "触发式口语改写", checked: cfg.outFilter.rewrite, onChange: (v) => save({ outFilter: { rewrite: v } }) })),
						Row({ title: "书面标点柔化", desc: "把单破折号、分号和部分句内逗号按概率换成空格，引号、链接和语音段不动" },
							h(Switch, { label: "书面标点柔化", checked: cfg.outFilter.softPunct, onChange: (v) => save({ outFilter: { softPunct: v } }) })),
						Row({ title: "额外要删的说法", hint: "一行一个；支持 /正则/imsu 写法", desc: "发出去之前删掉；删了什么在「动态」里能看到", stack: true },
							h(ExtraField, { ui, value: cfg.outFilter.extra, onSave: (list) => save({ outFilter: { extra: list } }) }))) : null),
				Group({ title: "QQ 小习惯" },
					Row({ title: "看合并转发", desc: "展开一层，最多看前几条" },
						h(Switch, { label: "看合并转发", checked: cfg.forward.enabled, onChange: (v) => save({ forward: { enabled: v } }) })),
					Row({ title: "被戳了戳回去", hint: ia.pokeBack ? "概率范围 0～100%" : undefined, desc: "SnowLuma 不支持时不会戳回" },
						ia.pokeBack ? h(NumField, { ui, value: pct(ia.pokeBackChance), min: 0, max: 100, step: 10, label: "戳回去的概率", onSave: (n) => save({ interactions: { pokeBackChance: n / 100 } }) }) : null,
						ia.pokeBack ? Muted("%") : null,
						h(Switch, { label: "被戳了戳回去", checked: ia.pokeBack, onChange: (v) => save({ interactions: { pokeBack: v } }) })),
					Row({ title: "群里点表情回应", hint: ia.react ? "概率范围 0～100%（生气时不点）" : undefined, desc: ia.react ? `叫她的那条，有 ${pct(ia.reactChance)}% 的时候点个表情（生气时不点）` : "默认关" },
						ia.react ? h(NumField, { ui, value: pct(ia.reactChance), min: 0, max: 100, step: 10, label: "表情回应的概率", onSave: (n) => save({ interactions: { reactChance: n / 100 } }) }) : null,
						ia.react ? Muted("%") : null,
						h(Switch, { label: "群里点表情回应", checked: ia.react, onChange: (v) => save({ interactions: { react: v } }) })),
					Row({ title: "私聊显示正在输入" },
						h(Switch, { label: "私聊显示正在输入", checked: ia.typing, onChange: (v) => save({ interactions: { typing: v } }) })),
					Row({ title: "群里冷热", hint: ht.enabled ? "热闹阈值 3～50 条" : undefined, desc: ht.enabled ? `${Math.round(ht.windowSec / 60)} 分钟内有 ${ht.hotCount} 条、${ht.hotSpeakers} 个人在说就算热闹，插话概率 ×${ht.boost}；她说完话 ${ht.coolMinutes} 分钟内慢慢恢复` : "插话只看概率和冷却" },
						ht.enabled ? h(NumField, { ui, value: ht.hotCount, min: 3, max: 50, step: 1, label: "热闹的条数", onSave: (n) => save({ heat: { hotCount: n } }) }) : null,
						ht.enabled ? Muted("条") : null,
						h(Switch, { label: "群里冷热", checked: ht.enabled, onChange: (v) => save({ heat: { enabled: v } }) }))));
		}

		/** 每个群：群设定（失焦保存）+ 现在冷不冷 */
		function GroupNote({ g, api, notify, onSaved, ui }) {
			const { h, Area, Tag, Muted } = ui;
			const [text, setText] = react.useState(g.note);
			const [busy, setBusy] = react.useState(false);
			const busyRef = react.useRef(false);
			const focusedRef = react.useRef(false);
			const skipBlurRef = react.useRef(false);
			react.useEffect(() => {
				if (!focusedRef.current) setText(g.note);
			}, [g.note]);
			async function save() {
				if (busyRef.current) return;
				if (text.trim() === String(g.note ?? "").trim()) return;
				busyRef.current = true;
				setBusy(true);
				try {
					const r = await api("POST", "/groups/note", { groupId: g.groupId, note: text });
					if (r?.ok) { notify(r.note ? "已保存" : "群设定已清空", { tone: "success" }); onSaved(); }
					else notify(r?.error ?? "保存失败", { tone: "error" });
				} finally {
					busyRef.current = false;
					setBusy(false);
				}
			}
			const [label, tone] = HEAT[g.heat?.state] ?? HEAT.off;
			return h("div", { className: "fs-row stack", key: g.groupId },
				h("div", { className: "fs-row-title" }, h("div", { className: "fs-group-note-title" }, h("span", null, g.title),
					h("span", { className: "fs-unit" }, Tag(label, tone), g.heat && g.heat.count > 0 ? Muted(` 最近 ${g.heat.count} 条 · ${g.heat.speakers} 人`) : null))),
				h("div", { className: "fs-ctl" },
					Area({
						value: text, rows: 2, maxLength: 500, disabled: busy, "aria-label": `${g.title} 的群设定`,
						placeholder: "你在这个群是什么身份、气氛和忌讳（只在这个群里给她看），比如：考研群，你是过来人学姐，大家叫你鱼老师；别聊游戏",
						onFocus: () => { focusedRef.current = true; skipBlurRef.current = false; },
						onChange: (e) => { skipBlurRef.current = false; setText(e.target.value); },
						onBlur: () => {
							focusedRef.current = false;
							if (skipBlurRef.current) { skipBlurRef.current = false; return; }
							save();
						},
						onKeyDown: (e) => {
							if (e.isComposing) return;
							if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
								e.preventDefault?.();
								skipBlurRef.current = true;
								save();
								(e.target || e.currentTarget)?.blur?.();
							} else if (e.key === "Escape") {
								e.preventDefault?.();
								skipBlurRef.current = true;
								setText(g.note);
								(e.target || e.currentTarget)?.blur?.();
							}
						}
					}),
					h("span", { className: "fs-char-count", "data-over": text.length > 500 ? "true" : undefined }, `${text.length} / 500`)));
		}

		/** 聊天用哪个模型：私聊 / 群聊默认（含思考强度）+ 单个聊天（仅选模型） */
		function ChatModels({ data, setData, api, notify, load, ui }) {
			const { h, Group, Row, Select, Muted } = ui;
			const postSeqRef = react.useRef(0);
			const inflightRef = react.useRef(0);
			const mountedRef = react.useRef(true);
			react.useEffect(() => {
				mountedRef.current = true;
				return () => { mountedRef.current = false; };
			}, []);
			const cm = data.chatModels ?? {};
			const providers = cm.providers ?? [];
			const host = cm.hostDefault;
			const reasoningMap = cm.reasoning ?? {};
			const hasModel = (sel) => Boolean(sel && typeof sel.provider === "string" && sel.provider !== "" && typeof sel.model === "string" && sel.model !== "");
			const effortOf = (sel) => (typeof sel?.reasoningEffort === "string" ? sel.reasoningEffort.trim() : "");
			const val = (sel) => (hasModel(sel) ? `${sel.provider}${SEP}${sel.model}` : "");
			const parse = (v) => { if (v === "") return null; const [provider, model] = v.split(SEP); return { provider, model }; };
			async function post(body) {
				const seq = ++postSeqRef.current;
				const overlapped = inflightRef.current > 0;
				inflightRef.current += 1;
				const prevCm = data.chatModels;
				setData?.((cur) => (cur ? { ...cur, chatModels: applyChatModelPatch(cur.chatModels, body) } : cur));
				try {
					const r = await api("POST", "/chat-models/config", body);
					inflightRef.current = Math.max(0, inflightRef.current - 1);
					if (!mountedRef.current) return;
					if (r?.ok) {
						if (seq === postSeqRef.current) {
							if (r.config && typeof setData === "function") {
								setData((cur) => (cur ? {
									...cur,
									chatModels: {
										config: r.config,
										providers: r.providers ?? cur.chatModels?.providers ?? [],
										hostDefault: "hostDefault" in r ? r.hostDefault : cur.chatModels?.hostDefault ?? null,
										reasoning: r.reasoning ?? cur.chatModels?.reasoning ?? {},
										chats: r.chats ?? cur.chatModels?.chats ?? []
									}
								} : cur));
							} else {
								await load();
							}
						}
						notify("已保存，下一轮就用", { tone: "success" });
					} else {
						if (!overlapped && inflightRef.current === 0 && seq === postSeqRef.current) {
							setData?.((cur) => (cur ? { ...cur, chatModels: prevCm } : cur));
						} else {
							void load();
						}
						notify(r?.error ?? "保存失败", { tone: "error" });
					}
				} catch {
					inflightRef.current = Math.max(0, inflightRef.current - 1);
					if (mountedRef.current) {
						if (!overlapped && inflightRef.current === 0 && seq === postSeqRef.current) {
							setData?.((cur) => (cur ? { ...cur, chatModels: prevCm } : cur));
						} else {
							void load();
						}
						notify("保存失败", { tone: "error" });
					}
				}
			}
			const cfg = cm.config ?? {};
			const chats = cm.chats ?? [];
			const pickDefault = (key, value) => {
				if (value === val(cfg[key])) return;
				// 切换模型时清掉旧思考强度，避免跨模型误传不兼容档位。
				post({ [key]: parse(value) });
			};
			const saveEffort = (key, value) => {
				const sel = cfg[key];
				if (value === effortOf(sel)) return;
				const next = hasModel(sel)
					? (value ? { provider: sel.provider, model: sel.model, reasoningEffort: value } : { provider: sel.provider, model: sel.model })
					: (value ? { reasoningEffort: value } : null);
				post({ [key]: next });
			};
			const effortControl = (key, label) => {
				const info = reasoningMap[key] ?? {};
				const efforts = Array.isArray(info.reasoningEfforts) ? info.reasoningEfforts : [];
				const status = info.reasoningStatus;
				const curEffort = effortOf(cfg[key]);
				const supported = efforts.length > 0;
				const stale = curEffort !== "" && !efforts.some((e) => e.id === curEffort);
				let opts;
				if (status === "loading") {
					opts = [h("option", { key: "__loading", value: "" }, "查询档位…")];
				} else if (!supported) {
					const text = status === "unavailable" ? "不可选" : "不支持";
					opts = [h("option", { key: "__unsupported", value: "" }, curEffort !== "" ? `${text}（清除）` : text)];
					if (curEffort !== "") opts.push(h("option", { key: "__stale", value: curEffort, disabled: true }, `${curEffort}（已失效）`));
				} else {
					opts = [
						h("option", { key: "", value: "" }, "跟随 DSH 默认"),
						...efforts.map((e) => h("option", { key: e.id, value: e.id }, e.name || e.id))
					];
					if (stale) opts.push(h("option", { key: "__stale", value: curEffort, disabled: true }, `${curEffort}（已失效）`));
				}
				const canSelect = status !== "loading" && (supported || curEffort !== "");
				const title = status === "loading"
					? "正在查询模型支持的思考强度"
					: !supported
						? (status === "unavailable" ? "无法获取该模型的思考强度声明" : "该模型未声明可选的思考强度档位")
						: stale
							? `已保存的档位「${curEffort}」不在当前模型支持列表里，运行时将忽略；请重新选择或切回跟随 DSH 默认`
							: "思考强度（跟随 DSH 默认 = 不额外指定，交由宿主默认处理）";
				return h("span", { className: "fs-model-effort-slot", title }, Muted("思考"),
					Select({
						value: status === "loading" ? "" : curEffort,
						disabled: !canSelect,
						"aria-label": `${label} 思考强度`,
						title,
						onChange: (e) => saveEffort(key, e.target.value)
					}, ...opts));
			};
			const options = (sel, empty) => {
				const opts = [h("option", { key: "", value: "" }, empty)];
				for (const p of providers) opts.push(h("optgroup", { key: p.id, label: p.name }, (p.models ?? []).map((m) => h("option", { key: m.id, value: `${p.id}${SEP}${m.id}` }, m.name || m.id))));
				if (hasModel(sel) && !providers.some((p) => p.id === sel.provider && (p.models ?? []).some((m) => m.id === sel.model))) opts.push(h("option", { key: "__x", value: val(sel) }, `${sel.model}（现在找不到）`));
				return opts;
			};
			const hostText = host ? `跟 DSH 默认（${host.model}）` : "跟 DSH 默认";
			return Group({ title: "聊天用哪个模型", className: "fs-model-routes", tip: "单个聊天 → 私聊 / 群聊默认 → DSH 默认" },
				Row({ title: "私聊默认", desc: "QQ / B站 / 抖音私信" },
					Select({ value: val(cfg.private), "aria-label": "私聊默认", onChange: (e) => pickDefault("private", e.target.value) }, ...options(cfg.private, hostText)),
					effortControl("private", "私聊默认")),
				Row({ title: "群聊默认" },
					Select({ value: val(cfg.group), "aria-label": "群聊默认", onChange: (e) => pickDefault("group", e.target.value) }, ...options(cfg.group, hostText)),
					effortControl("group", "群聊默认")),
				...chats.map((c) => Row({ title: c.title, key: c.channelId, meta: c.override ? undefined : c.resolved ? `现在用 ${c.resolved.model}` : undefined },
					Select({ value: val(c.override), "aria-label": `${c.title} 用的模型`, onChange: (e) => post({ channelId: c.channelId, selection: parse(e.target.value) }) },
						...options(c.override, c.channelId.startsWith("group:") ? "跟群聊默认" : "跟私聊默认")))));
		}

		/** 每日日记 */
		function Diary({ data, setData, save, api, notify, load, retry, retrying, relTime, ui }) {
			const { h, Group, Row, Switch, Muted, Button, Tag, IconButton } = ui;
			const [busy, setBusy] = react.useState(false);
			const [hiddenTopics, setHiddenTopics] = react.useState([]);
			const busyRef = react.useRef(false);
			const mountedRef = react.useRef(true);
			react.useEffect(() => {
				mountedRef.current = true;
				return () => { mountedRef.current = false; };
			}, []);
			const d = data.diary;
			const topics = (d?.topics?.items ?? []).filter((x) => !hiddenTopics.includes(`${x.who ?? ""}:${x.topic}`));
			const topicsFlipKey = topics.map((x) => `${x.who ?? ""}:${x.topic}`).join(",");
			const topicsListRef = typeof ui.useFlipList === "function" ? ui.useFlipList(topicsFlipKey) : undefined;
			if (!d) return renderEmpty(ui, {
				icon: "group_daily",
				title: "日记暂不可用",
				desc: "日记服务还没启动，可以稍后重试",
				action: Button({ disabled: retrying, onClick: retry }, retrying ? "重试中…" : "重试")
			});
			const c = data.config.diary;
			async function writeNow() {
				if (busyRef.current) return;
				busyRef.current = true;
				setBusy(true);
				try {
					const r = await api("POST", "/diary/write-now", {});
					if (r?.ok) { notify("写好了", { tone: "success" }); await load(); }
					else notify(r?.error ?? "没写成", { tone: "error" });
				} finally {
					busyRef.current = false;
					if (mountedRef.current) setBusy(false);
				}
			}
			function removeTopic(x) {
				const key = `${x.who ?? ""}:${x.topic}`;
				const label = `${x.who ? `${x.who}：` : ""}${x.topic}`;
				const commitRemove = async () => {
					const r = await api("POST", "/diary/topic-remove", { who: x.who ?? "", topic: x.topic });
					if (r?.ok) {
						if (mountedRef.current) {
							setData?.((cur) => {
								if (!cur?.diary?.topics?.items) return cur;
								return {
									...cur,
									diary: {
										...cur.diary,
										topics: {
											...cur.diary.topics,
											items: cur.diary.topics.items.filter((it) => `${it.who ?? ""}:${it.topic}` !== key)
										}
									}
								};
							});
							setHiddenTopics((prev) => prev.filter((k) => k !== key));
						}
						return r;
					}
					return { ok: false, error: r?.error ?? "删除失败" };
				};
				if (typeof ui.undoable === "function") {
					ui.undoable(notify, {
						label: `已删掉「${label}」`,
						apply: () => {
							if (mountedRef.current) setHiddenTopics((prev) => (prev.includes(key) ? prev : [...prev, key]));
						},
						undo: () => {
							if (mountedRef.current) setHiddenTopics((prev) => prev.filter((k) => k !== key));
						},
						commit: commitRemove
					});
				} else {
					setHiddenTopics((prev) => (prev.includes(key) ? prev : [...prev, key]));
					void commitRemove().then((r) => {
						if (r?.ok) notify("删掉了", { tone: "success" });
						else {
							if (mountedRef.current) setHiddenTopics((prev) => prev.filter((k) => k !== key));
							notify(r?.error ?? "删除失败", { tone: "error" });
						}
					}, () => {
						if (mountedRef.current) setHiddenTopics((prev) => prev.filter((k) => k !== key));
						notify("删除失败", { tone: "error" });
					});
				}
			}
			const entries = d.entries ?? [];
			const now = Date.now();
			const splitEntry = (text) => {
				const raw = String(text ?? "");
				const m = /^(\d{4}-\d{2}-\d{2}) 的日记：([\s\S]*)$/.exec(raw);
				return m ? { date: m[1], body: m[2] } : { date: null, body: raw };
			};
			return h(react.Fragment, null,
				Group({ title: "每晚记录", aside: Button({ disabled: busy, onClick: writeNow }, busy ? "在写…" : "现在写一篇") },
					Row({ title: "每晚写日记", desc: "记成她自己的私密记忆（群里不会想起），顺便想想明天想跟谁聊什么" },
						h(Switch, { label: "每晚写日记", checked: c.enabled, onChange: (v) => save({ diary: { enabled: v } }) })),
					c.enabled ? Row({ title: "几点写", hint: "范围 18～23 点" },
						h(NumField, { ui, value: c.hour, min: 18, max: 23, step: 1, label: "几点写", onSave: (n) => save({ diary: { hour: n } }) }), Muted("点以后")) : null,
					Row({
						title: "发到 QQ 空间",
						hint: c.qzone && !c.enabled ? "「每晚写日记」已关，仅在手动点「现在写一篇」时会同步发到空间" : undefined,
						desc: "默认关；SnowLuma 不支持的话会在动态里记一条失败"
					},
						h(Switch, { label: "发到 QQ 空间", checked: c.qzone, onChange: (v) => save({ diary: { qzone: v } }) }))),
				topics.length === 0 ? null : Group({ title: "明天想聊的话题", aside: Tag(String(topics.length), "outline") },
					h("div", { className: "fs-list", ref: topicsListRef }, topics.map((x) => {
						const key = `${x.who ?? ""}:${x.topic}`;
						const label = `${x.who ? `${x.who} · ` : ""}${x.topic}`;
						return h("div", { className: "fs-read-item", key, "data-flip-key": key },
							h("div", { className: "fs-read-head" },
								Tag("想聊", "info"),
								h("span", { className: "fs-read-text" }, `${x.who ? `${x.who}：` : ""}${x.topic}`),
								h("span", { className: "fs-read-actions" }, IconButton("close", `删掉话题：${label}`, () => removeTopic(x), { disabled: busy }))));
					}))),
				Group({ title: "日记本", aside: entries.length ? Tag(String(entries.length), "outline") : null },
					entries.length === 0
						? renderEmpty(ui, {
							icon: "group_daily",
							title: "还没写过日记",
							desc: "开启每晚写日记后，她会在睡前记下自己的感受和明天想聊的话题",
							action: Button({ variant: "primary", disabled: busy, onClick: writeNow }, busy ? "在写…" : "现在写一篇")
						})
						: entries.map((e) => {
							const parsed = splitEntry(e.content);
							return h("div", { className: "fs-diary-card", key: e.id },
								h("div", { className: "fs-diary-head" },
									h("span", { className: "fs-diary-date" }, parsed.date ?? "随笔"),
									h("span", { className: "fs-diary-time" }, relTime(e.at, now))),
								h("div", { className: "fs-diary-body" }, parsed.body));
						})));
		}

		function BehaviorPane({ api, notify, relTime, ui, goSetting, section = "habits" }) {
			const { h, Group, Button } = ui;
			const [data, load, retry, retrying, setData] = useLoad(api, "/behavior/state", ui?.startVisibleInterval);
			const saveSeqRef = react.useRef(0);
			const inflightRef = react.useRef(0);
			const mountedRef = react.useRef(true);
			react.useEffect(() => {
				mountedRef.current = true;
				return () => { mountedRef.current = false; };
			}, []);
			if (data === null) return renderLoading(ui, "group", section === "diary" ? 5 : 4);
			if (data.error) return renderError(ui, "习惯设置读不到", data.error, retry, retrying);
			async function save(patch) {
				const seq = ++saveSeqRef.current;
				const overlapped = inflightRef.current > 0;
				inflightRef.current += 1;
				const prevConfig = data.config;
				setData((cur) => (cur && cur.config ? { ...cur, config: mergeConfig(cur.config, patch) } : cur));
				try {
					const r = await api("POST", "/behavior/config", patch);
					inflightRef.current = Math.max(0, inflightRef.current - 1);
					if (!mountedRef.current) return Boolean(r?.ok);
					if (r?.ok) {
						if (seq === saveSeqRef.current) {
							if (r.config) setData((cur) => (cur ? { ...cur, config: r.config } : cur));
							else await load();
						}
						notify("已保存", { tone: "success" });
						return true;
					}
					if (!overlapped && inflightRef.current === 0 && seq === saveSeqRef.current) {
						setData((cur) => (cur ? { ...cur, config: prevConfig } : cur));
					} else {
						void load();
					}
					notify(r?.error ?? "保存失败", { tone: "error" });
					return false;
				} catch {
					inflightRef.current = Math.max(0, inflightRef.current - 1);
					if (mountedRef.current) {
						if (!overlapped && inflightRef.current === 0 && seq === saveSeqRef.current) {
							setData((cur) => (cur ? { ...cur, config: prevConfig } : cur));
						} else {
							void load();
						}
						notify("保存失败", { tone: "error" });
					}
					return false;
				}
			}
			const groups = data.groups ?? [];
			return h(react.Fragment, null,
				section === "habits" ? h(Habits, { cfg: data.config, save, goSetting, ui }) : null,
				section === "groups" ? Group({ title: "每个群" }, groups.length === 0
					? renderEmpty(ui, {
						icon: "group_channels",
						title: "还没有群",
						desc: "收到群消息或配置群白名单后，这里就能给每个群写单独的设定",
						action: typeof goSetting === "function" && typeof Button === "function"
							? Button({ variant: "ghost", onClick: () => goSetting("qq") }, "去配 QQ 群白名单")
							: null
					})
					: groups.map((g) => h(GroupNote, { key: g.groupId, g, api, notify, onSaved: load, ui }))) : null,
				section === "models" ? h(ChatModels, { data, setData, api, notify, load, ui }) : null,
				section === "diary" ? h(Diary, { data, setData, save, api, notify, load, retry, retrying, relTime, ui }) : null);
		}

		return { BehaviorPane };
	}
});
