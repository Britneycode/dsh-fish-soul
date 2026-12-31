/**
 * dsh-fish-soul — 4 路召回调试器、实体与心智档案、高级检索 v2 与 Rerank 设置（client.memory.js，按需加载分块）
 *
 * 主面板 client.js 通过 ChunkTab（require.async("./client.memory.js")）挂载 RecallDebuggerPane 与 RetrievalV2Section。
 * 分块只依赖 react，所有控件与 api 函数通过 props 传入。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.memory.js",
	factory: (require) => {
		const react = require("react");

		const LAYER_META = {
			observation: ["观察", "info"],
			opinion: ["看法", "warning"],
			experience: ["经历", "outline"],
			episode: ["经历", "outline"],
			fact: ["事实", "outline"]
		};

		const ENTITY_TYPE_LABEL = {
			person: "人物",
			pet: "宠物",
			place: "地点",
			project: "项目",
			hobby: "爱好",
			org: "组织",
			topic: "话题",
			object: "物品",
			event: "事件",
			preference: "偏好",
			other: "其他"
		};

		const fmtDate = (ms) => {
			if (!ms || !Number.isFinite(Number(ms))) return "";
			try {
				return new Date(Number(ms) + 8 * 3600_000).toISOString().slice(0, 10);
			} catch { return ""; /* 无效时间戳不显示日期 */ }
		};

		const fmtRerankStatus = (status) => {
			const s = String(status ?? "disabled");
			if (s === "ok") return ["Rerank 已重排", "success"];
			if (s === "disabled") return ["Rerank 未开启", "outline"];
			if (s === "skipped") return ["Rerank 已跳过", "outline"];
			if (s.startsWith("fallback:")) return [`Rerank 回退(${s.slice(9)})`, "warning"];
			return [`Rerank ${s}`, "outline"];
		};

		const clampNum = (v, lo, hi, fallback) => {
			const s = String(v ?? "").trim();
			const n = Number(s);
			return s !== "" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
		};

		function RecallDebuggerPane({ api, notify, ui, goSetting }) {
			const { h, Group, Row, Input, Button, Switch, Tag, Pill, Muted, Select, Fold, Notice, Empty, Skeleton } = ui;
			const [persons, setPersons] = react.useState(null);
			const [overviewErr, setOverviewErr] = react.useState("");
			const [ownerId, setOwnerId] = react.useState("");
			const [text, setText] = react.useState("");
			const [inGroup, setInGroup] = react.useState(false);
			const [includeHistory, setIncludeHistory] = react.useState(true);
			const [timeRange, setTimeRange] = react.useState("");
			const [entity, setEntity] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [res, setRes] = react.useState(null);

			const [dossierQuery, setDossierQuery] = react.useState("");
			const [dossierBusy, setDossierBusy] = react.useState(false);
			const [dossierData, setDossierData] = react.useState(null);
			const dossierSeq = react.useRef(0);
			const debugSeq = react.useRef(0);
			const personsReady = persons !== null;

			const loadPersons = react.useCallback(async () => {
				const r = await api("GET", "/inspector/overview?limit=1");
				if (r?.ok) {
					const list = (r.persons ?? []).filter((p) => p.ownerId && p.ownerId !== "self");
					setPersons(list);
					setOverviewErr("");
					setOwnerId((cur) => (cur && list.some((p) => p.ownerId === cur) ? cur : (list[0]?.ownerId ?? "")));
				} else {
					setOverviewErr(r?.error ?? "人物列表读取失败");
				}
			}, [api]);

			const loadDossier = react.useCallback(async (opts = {}) => {
				const seq = ++dossierSeq.current;
				const qName = opts.name !== undefined ? String(opts.name).trim() : dossierQuery.trim();
				const qOwner = opts.ownerId !== undefined ? opts.ownerId : ownerId;
				const qHist = opts.includeHistory !== undefined ? opts.includeHistory : includeHistory;
				const params = new URLSearchParams();
				if (qName !== "") params.set("name", qName);
				if (qOwner) params.set("ownerId", qOwner);
				params.set("includeHistory", qHist ? "1" : "0");
				setDossierBusy(true);
				const r = await api("GET", `/inspector/dossier?${params.toString()}`);
				if (seq !== dossierSeq.current) return;
				setDossierBusy(false);
				if (r?.ok) setDossierData(r);
				else notify(r?.error ?? "档案读取失败", { tone: "error" });
			}, [api, dossierQuery, ownerId, includeHistory, notify]);

			react.useEffect(() => { loadPersons(); }, [loadPersons]);
			react.useEffect(() => () => {
				dossierSeq.current += 1;
				debugSeq.current += 1;
			}, []);
			react.useEffect(() => {
				if (!personsReady) return;
				setRes(null);
				debugSeq.current++;
				setBusy(false);
				loadDossier({ ownerId, includeHistory });
			}, [personsReady, ownerId, includeHistory]);

			async function runDebug() {
				if (busy || !ownerId || text.trim() === "") return;
				const seq = ++debugSeq.current;
				setBusy(true);
				const payload = {
					ownerId,
					text: text.trim(),
					inGroup,
					includeHistory,
					...(timeRange.trim() !== "" ? { timeRange: timeRange.trim() } : {}),
					...(entity.trim() !== "" ? { entity: entity.trim() } : {})
				};
				const r = await api("POST", "/inspector/recall-debug", payload);
				if (seq !== debugSeq.current) return;
				setBusy(false);
				if (r?.ok) setRes(r);
				else notify(r?.error ?? "召回调试失败", { tone: "error" });
			}

			const renderScoreBadges = (m) => {
				const items = [];
				if (m.bm25 != null) items.push(`BM25 ${m.bm25}${m.bm25Rank ? `#${m.bm25Rank}` : ""}`);
				if (m.vec != null) items.push(`向量 ${m.vec}${m.vecRank ? `#${m.vecRank}` : ""}`);
				if (m.graph != null) items.push(`图PPR ${m.graph}${m.graphRank ? `#${m.graphRank}` : ""}`);
				if (m.temporal != null) items.push(`时间 ×${m.temporal}`);
				if (m.rerank != null) items.push(`Rerank ${m.rerank}`);
				if (m.score != null) items.push(`总分 ${Number(m.score).toFixed(3)}`);
				return items.map((label, idx) => h("span", { key: `${m.id}-s-${idx}`, className: "fs-unit num" }, label));
			};

			const renderMemRow = (m, lead, tone) => {
				const layer = m.memoryLayer ? (LAYER_META[m.memoryLayer] ?? [m.memoryLayer, "outline"]) : null;
				const evDate = fmtDate(m.eventAt);
				return h("div", { className: "fs-read-item", key: `${lead}-${m.id}` },
					h("div", { className: "fs-read-head" },
						Tag(lead, tone),
						layer ? Tag(layer[0], layer[1]) : null,
						m.historical ? Tag("历史", "warning") : null,
						evDate ? Tag(evDate, "outline") : null,
						h("span", { className: "fs-read-text", title: m.content }, m.content)),
					h("div", { className: "fs-read-foot" },
						...renderScoreBadges(m),
						m.when ? h("span", null, m.when) : null,
						Muted(m.why ?? "")));
			};

			if (!persons) {
				if (overviewErr) return Notice({ title: "召回调试加载失败", desc: overviewErr, onRetry: loadPersons });
				return Skeleton({ variant: "group", rows: 5 });
			}

			const rrBadge = res ? fmtRerankStatus(res.rerankStatus) : null;
			const temporal = res?.temporalIntent ?? null;
			const entities = dossierData?.entities ?? [];
			const ownerEntities = dossierData?.ownerEntities ?? [];
			const observations = dossierData?.observations ?? [];
			const dossier = dossierData?.dossier ?? null;

			const pickEntity = (name) => {
				setDossierQuery(name);
				loadDossier({ name, ownerId, includeHistory });
			};

			return h(react.Fragment, null,
				Group({
					title: "4 路召回调试",
					aside: res ? h("span", { className: "fs-group-aside" },
						Tag(res.ftsUsed ? "FTS5" : "内存扫描", "outline"),
						Tag(res.vector ? "向量参与" : "仅关键词", res.vector ? "info" : "outline"),
						rrBadge ? Tag(rrBadge[0], rrBadge[1]) : null,
						!res.vector && typeof goSetting === "function" ? Button({ variant: "ghost", onClick: () => goSetting("retrieval") }, "去配向量") : null) : null
				},
					persons.length === 0
						? Empty({ icon: "search", title: "还没有人物档案", desc: "和别人聊过天或导入聊天记录后，这里才能做 4 路召回调试" })
						: h(react.Fragment, null,
							h("div", { className: "fs-dock" },
								Select({ value: ownerId, "aria-label": "测试哪个人", onChange: (e) => setOwnerId(e.target.value) },
									...persons.map((p) => h("option", { key: p.ownerId, value: p.ownerId }, p.displayName))),
								Input({ value: text, className: "wide", disabled: busy, placeholder: "输入一句话，看 4 路（BM25 / 向量 / 图PPR / 时间）会想起什么", "aria-label": "召回调试查询", onChange: (e) => setText(e.target.value), onKeyDown: (e) => { if (e.key === "Enter" && !e.isComposing && !e.nativeEvent?.isComposing && text.trim() && !busy) runDebug(); } }),
								h("span", { className: "fs-unit", title: "群聊不会想起私聊内容" }, "群"),
								h(Switch, { label: "在群里", checked: inGroup, disabled: busy, onChange: setInGroup }),
								h("span", { className: "fs-unit", title: "包含已被替换的历史记忆" }, "历史"),
								h(Switch, { label: "包含历史演进", checked: includeHistory, disabled: busy, onChange: setIncludeHistory }),
								Button({ variant: "primary", disabled: busy || !ownerId || text.trim() === "", onClick: runDebug }, busy ? "检索中…" : "调试")),
							h("div", { className: "fs-row" },
								Input({ value: timeRange, disabled: busy, placeholder: "时间窗（可选，如 去年夏天 / 2025-01 / 最近7天）", "aria-label": "时间窗过滤", onChange: (e) => setTimeRange(e.target.value) }),
								Input({ value: entity, disabled: busy, placeholder: "限定实体（可选，如 猫 / 成都）", "aria-label": "实体过滤", onChange: (e) => setEntity(e.target.value) })),
							res === null ? null : h("div", { className: "fs-list" },
								((res.matchedEntities ?? []).some((x) => x !== null && x !== undefined) || temporal?.matchedCues?.length > 0 || temporal?.historicalIntent)
									? h("div", { className: "fs-ctl" },
										...(res.matchedEntities ?? []).filter((ent) => ent !== null && ent !== undefined).map((ent, idx) => {
											const entName = typeof ent === "string" ? ent : (ent.canonical_name ?? ent.name ?? String(ent));
											return Pill({ key: `me-${idx}`, onClick: () => pickEntity(entName), children: `实体: ${entName}` });
										}),
										...(temporal?.matchedCues ?? []).map((cue, idx) => Tag(`时间: ${cue}`, "info", { key: `tc-${idx}` })),
										temporal?.historicalIntent ? Tag("历史意图", "warning") : null)
									: null,
								(res.recalled ?? []).length === 0
									? Empty({ icon: "search", title: "没有召回记忆", desc: "可展开下方候选或排除列表查看原因" })
									: (res.recalled ?? []).map((m) => renderMemRow(m, `#${m.rank}`, "success")),
								(res.others ?? []).length > 0 ? Fold({ title: `没想起的候选（${res.others.length}）`, summary: "未进入 TopK" },
									h("div", { className: "fs-list" }, ...res.others.slice(0, 15).map((m) => renderMemRow(m, "未入选", "outline")))) : null,
								(res.excluded ?? []).length > 0 ? Fold({ title: `不参与检索的记忆（${res.excluded.length}）`, summary: "作用域或状态排除" },
									h("div", { className: "fs-list" }, ...res.excluded.slice(0, 15).map((m) => renderMemRow(m, "已排除", "warning")))) : null))),
				Group({
					title: "实体与心智档案",
					aside: dossierBusy ? Muted("加载中…") : Muted(`实体 ${entities.length} 个`)
				},
					h("div", { className: "fs-dock" },
						Input({ value: dossierQuery, className: "wide", disabled: dossierBusy, placeholder: "搜实体名或别名，查看双向关系与时间线", "aria-label": "实体档案搜索", onChange: (e) => setDossierQuery(e.target.value), onKeyDown: (e) => { if (e.key === "Enter" && !e.isComposing && !e.nativeEvent?.isComposing) loadDossier({ name: dossierQuery }); } }),
						Button({ disabled: dossierBusy, onClick: () => loadDossier({ name: dossierQuery }) }, "查档案")),
					entities.length > 0 ? h("div", { className: "fs-pills", role: "group", "aria-label": "热门实体" },
						...entities.map((e) => Pill({
							key: `ent-${e.id}`,
							active: dossier?.entity?.id === e.id,
							onClick: () => pickEntity(e.canonical_name),
							title: `${ENTITY_TYPE_LABEL[e.entity_type] ?? e.entity_type}${e.aliases?.length ? ` · 别名: ${e.aliases.join(" / ")}` : ""}`,
							children: `${e.canonical_name} · ${e.mention_count}`
						}))) : Muted("暂无提取的实体，聊天整理后会自动出现在这里。"),
					dossier ? h("div", { className: "fs-list" },
						h("div", { className: "fs-item" },
							h("div", { className: "fs-mem-top" },
								Tag(ENTITY_TYPE_LABEL[dossier.entity.entity_type] ?? dossier.entity.entity_type, "info"),
								h("b", { className: "fs-strong" }, dossier.entity.canonical_name),
								Tag(`提及 ${dossier.entity.mention_count} 次`, "outline"),
								dossier.entity.aliases?.length ? Muted(`别名：${dossier.entity.aliases.join("、")}`) : null),
							dossier.entity.summary ? h("div", { className: "fs-item-sub" }, dossier.entity.summary) : null),
						(dossier.relations?.all?.length ?? 0) > 0 ? Fold({ title: `关系三元组（${dossier.relations.all.length}）`, summary: "主语 — 关系 → 宾语", defaultOpen: true },
							h("div", { className: "fs-list" }, ...dossier.relations.all.map((r) => h("div", { className: "fs-read-item", key: `rel-${r.id}` },
								h("div", { className: "fs-read-head" },
									Tag(r.valid_to ? "历史" : "当前", r.valid_to ? "warning" : "success"),
									h("span", { className: "fs-read-text" }, `${r.subject_name} — ${r.predicate} → ${r.object_name}`)),
								h("div", { className: "fs-read-foot" },
									h("span", { className: "fs-unit num" }, `置信 ${Number(r.confidence ?? 1).toFixed(2)}`),
									r.valid_from ? Muted(`自 ${fmtDate(r.valid_from)}`) : null,
									r.valid_to ? Muted(`至 ${fmtDate(r.valid_to)}`) : null))))) : Muted("暂无关系三元组。"),
						(dossier.memories?.length ?? 0) > 0 ? Fold({ title: `时间线记忆（${dossier.memories.length}）`, summary: "按事件时间升序", defaultOpen: true },
							h("div", { className: "fs-list" }, ...dossier.memories.map((m) => h("div", { className: "fs-read-item", key: `dm-${m.id}` },
								h("div", { className: "fs-read-head" },
									Tag(fmtDate(m.effective_time || m.event_at || m.created_at) || "未知日期", "outline"),
									(m.status === "superseded" || (m.status === "outdated" && (m.invalid_kind ?? "superseded") === "superseded")) ? Tag("历史", "warning") : null,
									h("span", { className: "fs-read-text" }, m.content)))))) : Muted("暂无关联记忆。"))
						: (dossierQuery.trim() !== "" && !dossierBusy ? Muted(`未找到「${dossierQuery.trim()}」对应的实体档案。`) : null),
					ownerId ? Fold({ title: `当前人物心智模型（${observations.length}）`, summary: ownerEntities.length > 0 ? `关联实体 ${ownerEntities.length} 个` : "观察与看法" },
						observations.length === 0
							? Muted("该人物暂无活跃的观察或看法。")
							: h("div", { className: "fs-list" }, ...observations.map((o) => {
								const meta = LAYER_META[o.memoryLayer] ?? [o.memoryLayer, "outline"];
								return h("div", { className: "fs-read-item", key: `obs-${o.id}` },
									h("div", { className: "fs-read-head" },
										Tag(meta[0], meta[1]),
										h("span", { className: "fs-unit num" }, `置信 ${Math.round(Number(o.confidence ?? 1) * 100)}%`),
										h("span", { className: "fs-read-text" }, o.content)));
							}))) : null));
		}

		function RetrievalV2Section({ api, data, refresh, notify, ui }) {
			const { h, Row, Input, Num, Secret, Switch, Button, Fold, useForm } = ui;
			const retCfg = data?.config ?? {};
			const rrCfg = data?.rerank ?? {};
			const [form, setForm, patch] = useForm(data, () => ({
				graphEnabled: retCfg.graphEnabled !== false,
				temporalEnabled: retCfg.temporalEnabled !== false,
				mmrEnabled: retCfg.mmrEnabled !== false,
				rerankEnabled: rrCfg.enabled === true,
				baseURL: rrCfg.baseURL ?? "",
				apiKey: "",
				model: rrCfg.model ?? "",
				timeoutMs: rrCfg.timeoutMs ?? 800,
				topN: rrCfg.topN ?? 15,
				weight: rrCfg.weight ?? 0.6
			}));
			if (!data || !form) return null;

			async function save(p = {}, { clearApiKey = false } = {}) {
				const prev = form;
				const next = { ...form, ...p };
				const sentKey = String(next.apiKey ?? "");
				const nextBase = String(next.baseURL ?? "").trim();
				const nextModel = String(next.model ?? "").trim();
				const persistEnabled = next.rerankEnabled === true && nextBase !== "" && nextModel !== "";
				const timeoutMs = Math.round(clampNum(next.timeoutMs, 200, 5000, rrCfg.timeoutMs ?? 800));
				const topN = Math.round(clampNum(next.topN, 1, 100, rrCfg.topN ?? 15));
				const weight = clampNum(next.weight, 0, 1, rrCfg.weight ?? 0.6);
				setForm({ ...next, timeoutMs, topN, weight });
				const r = await api("POST", "/retrieval/config", {
					retrieval: {
						graphEnabled: next.graphEnabled === true,
						temporalEnabled: next.temporalEnabled === true,
						mmrEnabled: next.mmrEnabled === true
					},
					rerank: {
						enabled: persistEnabled,
						baseURL: nextBase,
						...(clearApiKey ? { clearApiKey: true } : (sentKey !== "" ? { apiKey: sentKey } : {})),
						model: nextModel,
						timeoutMs,
						topN,
						weight
					}
				});
				if (r?.ok) {
					if (sentKey !== "") setForm((f) => (f && f.apiKey === sentKey ? { ...f, apiKey: "" } : f));
					refresh?.();
				} else {
					setForm((cur) => {
						if (!cur) return prev;
						const reverted = { ...cur };
						for (const k of Object.keys(p)) reverted[k] = prev[k];
						return reverted;
					});
					notify?.(r?.error ?? "高级检索设置保存失败", { tone: "error" });
				}
			}

			const toggleRerank = (v) => {
				if (v && (String(form.baseURL ?? "").trim() === "" || String(form.model ?? "").trim() === "")) {
					// 缺地址/模型时先在本地展开配置表单，待填完失焦再落库，避免立刻触发 fallback:missing_config。
					patch({ rerankEnabled: true });
					return;
				}
				save({ rerankEnabled: v });
			};

			const summary = [
				form.graphEnabled ? "图" : "",
				form.temporalEnabled ? "时间" : "",
				form.mmrEnabled ? "MMR" : "",
				form.rerankEnabled ? "Rerank" : ""
			].filter(Boolean).join(" · ") || "基础模式";

			return Fold({ title: "高级检索 v2 与 Rerank", summary },
				Row({ title: "实体图多跳联想", desc: "沿人物、地点与话题关系网做 PPR 多跳召回" },
					h(Switch, { label: "实体图多跳联想", checked: form.graphEnabled, onChange: (v) => save({ graphEnabled: v }) })),
				Row({ title: "中文时间与历史演进", desc: "识别时间线索与「以前/曾经」意图，自动召回历史状态" },
					h(Switch, { label: "中文时间与历史演进", checked: form.temporalEnabled, onChange: (v) => save({ temporalEnabled: v }) })),
				Row({ title: "MMR 多样性去重", desc: "避免返回内容高度重复的多条记忆" },
					h(Switch, { label: "MMR 多样性去重", checked: form.mmrEnabled, onChange: (v) => save({ mmrEnabled: v }) })),
				Row({ title: "远程 Rerank 重排", desc: "兼容 Cohere / Jina / SiliconFlow / vLLM 的 /rerank 接口；超时或失败自动回退" },
					h(Switch, { label: "启用远程 Rerank 重排", checked: form.rerankEnabled, onChange: toggleRerank })),
				form.rerankEnabled ? h(react.Fragment, null,
					Row({ title: "Rerank 接口地址" },
						Input({ value: form.baseURL, placeholder: "https://…/v1", onChange: (e) => patch({ baseURL: e.target.value }), onBlur: () => save() })),
					Row({ title: "Rerank API Key" },
						h(Secret, { label: "Rerank API Key", value: form.apiKey, placeholder: rrCfg.hasApiKey ? (rrCfg.apiKeyMasked ?? "已保存") : "sk-…", onChange: (e) => patch({ apiKey: e.target.value }), onBlur: () => { if (form.apiKey !== "") save(); } }),
						rrCfg.hasApiKey ? Button({ variant: "ghost", onClick: () => save({ apiKey: "" }, { clearApiKey: true }) }, "清除") : null),
					Row({ title: "Rerank 模型" },
						Input({ value: form.model, placeholder: "bge-reranker-v2-m3", onChange: (e) => patch({ model: e.target.value }), onBlur: () => save() })),
					Row({ title: "超时（ms）" },
						Num({ min: 200, max: 5000, step: 100, value: form.timeoutMs, "aria-label": "Rerank 超时毫秒", onChange: (e) => patch({ timeoutMs: e.target.value }), onBlur: () => save() })),
					Row({ title: "重排候选数（topN）" },
						Num({ min: 1, max: 100, step: 1, value: form.topN, "aria-label": "Rerank 候选数", onChange: (e) => patch({ topN: e.target.value }), onBlur: () => save() })),
					Row({ title: "重排权重（0~1）", desc: "0 = 全用融合分，1 = 全用 Rerank 分" },
						Num({ min: 0, max: 1, step: 0.05, value: form.weight, "aria-label": "Rerank 权重", onChange: (e) => patch({ weight: e.target.value }), onBlur: () => save() }))) : null);
		}

		return { RecallDebuggerPane, RetrievalV2Section };
	}
});
