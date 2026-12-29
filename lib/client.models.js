/**
 * dsh-fish-soul — 设置面板「模型」页（client.models.js，按需加载的包内分块）
 *
 * 按功能选模型（空 = 跟 DSH 默认模型）、用量与估算花费（单价主人自己填，元 / 百万 token）、上网查、语音。
 * 主面板 client.js 用 require.async("./client.models.js") 拿到 ModelsPane；api / 控件（props.ui）由主面板传进来。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.models.js",
	factory: (require) => {
		const react = require("react");
		const SEP = "\u0001";
		const fmtTok = (n) => {
			const v = Number(n);
			if (!Number.isFinite(v) || v <= 0) return "0";
			return v >= 1e6 ? `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M` : v >= 1e4 ? `${Math.round(v / 1e3)}k` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : String(Math.round(v));
		};
		const fmtCost = (c) => {
			if (c === null || c === undefined) return "—";
			const v = Number(c);
			if (!Number.isFinite(v)) return "—";
			return v <= 0 ? "¥0" : v < 0.01 ? "<¥0.01" : `¥${v.toFixed(v < 10 ? 2 : 1)}`;
		};
		const clampPct = (num, den) => {
			const a = Number(num);
			const b = Number(den);
			if (!Number.isFinite(a) || !Number.isFinite(b) || b <= 0 || a <= 0) return 0;
			return Math.max(0, Math.min(100, (a / b) * 100));
		};
		const fmtShare = (num, den) => {
			const p = clampPct(num, den);
			if (p === 0) return "0%";
			const r = Math.round(p);
			return r === 0 ? "<1%" : `${r}%`;
		};
		const dayShort = (day) => (typeof day === "string" && day.length >= 10 ? day.slice(5) : String(day ?? ""));
		const SPEAK = [{ value: "never", label: "从不" }, { value: "mirror", label: "对方发语音时" }, { value: "sometimes", label: "偶尔自己发" }];
		const TTS_PROVIDERS = [{ value: "", label: "自动" }, { value: "openai", label: "OpenAI 兼容" }, { value: "dashscope", label: "阿里百炼 / 蚂蚁数科" }, { value: "mimo", label: "小米 MiMo" }, { value: "volcengine", label: "火山引擎" }, { value: "minimax", label: "MiniMax" }];
		// 听的服务商：百炼和 MiniMax 的端点跟 OpenAI 不一样，选错了会一直「听不到」
		const STT_PROVIDERS = [{ value: "", label: "自动" }, { value: "openai", label: "OpenAI 兼容" }, { value: "dashscope", label: "阿里百炼 / 蚂蚁数科" }, { value: "minimax", label: "MiniMax" }];

		const blurOnEnter = (e) => (e?.target || e?.currentTarget)?.blur?.();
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
		function renderError(ui, title, desc, onRetry, retrying) {
			const { h, Button, Notice } = ui;
			const retryBtn = typeof Button === "function"
				? Button({ disabled: retrying, onClick: onRetry }, retrying ? "重试中…" : "重试")
				: null;
			if (typeof Notice === "function") return Notice({ title, desc, tone: "error", action: retryBtn });
			return h("div", { className: "fs-notice", role: "alert" },
				h("b", null, title),
				h("span", null, desc),
				retryBtn ? h("div", { className: "fs-notice-actions" }, retryBtn) : null);
		}

		function useLoad(api, path) {
			const [data, setData] = react.useState(null);
			const [retrying, setRetrying] = react.useState(false);
			const load = react.useCallback(async () => {
				if (!path) return;
				const r = await api("GET", path);
				if (r?.ok !== false) setData(r);
				else setData((d) => (d && !d.error ? d : { error: r?.error ?? "加载失败" }));
			}, [api, path]);
			const retry = react.useCallback(async () => {
				setRetrying(true);
				try { await load(); } finally { setRetrying(false); }
			}, [load]);
			react.useEffect(() => { if (path) load(); }, [load, path]);
			return [data, load, setData, retry, retrying];
		}

		/** 按功能选模型 */
		function FeatureModels({ data, setData, api, notify, load, ui }) {
			const { h, Group, Row, Select, Muted, State, Num, Switch } = ui;
			const [busy, setBusy] = react.useState(false);
			const providers = data.providers ?? [];
			const host = data.hostDefault;
			const hasModel = (sel) => Boolean(sel && typeof sel.provider === "string" && sel.provider !== "" && typeof sel.model === "string" && sel.model !== "");
			const effortOf = (sel) => (typeof sel?.reasoningEffort === "string" ? sel.reasoningEffort.trim() : "");
			const modelKey = (sel) => (hasModel(sel) ? `${sel.provider}${SEP}${sel.model}` : "");
			const snapFeature = (f) => ({
				selection: f?.selection ?? null,
				resolved: f?.resolved ?? null,
				reasoningEfforts: f?.reasoningEfforts,
				reasoningStatus: f?.reasoningStatus
			});
			const patchFeature = (feature, patch) => {
				setData?.((prev) => {
					if (!prev || !Array.isArray(prev.features)) return prev;
					return {
						...prev,
						features: prev.features.map((f) => {
							if (f.id !== feature) return f;
							const nextSel = patch.selection;
							const nextResolved = patch.resolved !== undefined
								? patch.resolved
								: (hasModel(nextSel)
									? { provider: nextSel.provider, model: nextSel.model }
									: (feature === "vision" ? null : (prev.hostDefault ?? f.resolved)));
							return {
								...f,
								selection: nextSel,
								resolved: nextResolved,
								...(patch.reasoningEfforts !== undefined ? { reasoningEfforts: patch.reasoningEfforts } : {}),
								...(patch.reasoningStatus !== undefined ? { reasoningStatus: patch.reasoningStatus } : {})
							};
						})
					};
				});
			};
			const rollbackFeature = (feature, expectedSel, prevSnap) => {
				setData?.((prev) => {
					if (!prev || !Array.isArray(prev.features)) return prev;
					return {
						...prev,
						features: prev.features.map((f) => (f.id === feature && f.selection === expectedSel
							? {
								...f,
								selection: prevSnap.selection,
								resolved: prevSnap.resolved,
								...(prevSnap.reasoningEfforts !== undefined ? { reasoningEfforts: prevSnap.reasoningEfforts } : {}),
								...(prevSnap.reasoningStatus !== undefined ? { reasoningStatus: prevSnap.reasoningStatus } : {})
							}
							: f))
					};
				});
			};
			async function pick(feature, value) {
				const [provider, model] = value === "" ? [] : value.split(SEP);
				const models = Object.fromEntries((data.features ?? []).map((f) => [f.id, f.selection]));
				const curFeat = (data.features ?? []).find((f) => f.id === feature);
				const prevSel = curFeat?.selection ?? null;
				const prevSnap = snapFeature(curFeat);
				const prevEffort = effortOf(prevSel);
				const modelChanged = value !== modelKey(prevSel);
				// #239：换模型时保留已配的额度，别因为换模型把 maxTokens 弄丢
				// 思考强度按模型声明绑定，切换模型时必须清除旧档位。
				const keepMt = hasModel(prevSel) ? prevSel.maxTokens : undefined;
				const keepPass = hasModel(prevSel) && prevSel.passImage === true;
				const nextSel = value === "" ? null : { provider, model, ...(keepMt ? { maxTokens: keepMt } : {}), ...(feature === "vision" && keepPass ? { passImage: true } : {}) };
				models[feature] = (nextSel !== null && prevEffort !== "") ? { ...nextSel, reasoningEffort: null } : nextSel;
				patchFeature(feature, {
					selection: nextSel,
					...(modelChanged
						? {
							reasoningEfforts: [],
							reasoningStatus: (feature === "vision" && value === "") ? "disabled" : "loading"
						}
						: {})
				});
				setBusy(true);
				try {
					const r = await api("POST", "/models/config", { models });
					if (r?.ok) load();
					else { rollbackFeature(feature, nextSel, prevSnap); notify(r?.error ?? "保存失败"); }
				} catch (err) {
					rollbackFeature(feature, nextSel, prevSnap);
					notify(String(err instanceof Error ? err.message : err) || "保存失败");
				} finally {
					setBusy(false);
				}
			}
			async function saveReasoningEffort(feature, value) {
				const curFeat = (data.features ?? []).find((f) => f.id === feature);
				if (!curFeat) return;
				const prevSel = curFeat.selection ?? null;
				const prevSnap = snapFeature(curFeat);
				const prevEffort = effortOf(prevSel);
				const nextEffort = typeof value === "string" ? value.trim() : "";
				if (nextEffort === prevEffort) return;
				if (feature === "vision" && !hasModel(prevSel)) return;
				const models = Object.fromEntries((data.features ?? []).map((f) => [f.id, f.selection]));
				let nextSel;
				if (hasModel(prevSel)) {
					nextSel = {
						provider: prevSel.provider,
						model: prevSel.model,
						...(prevSel.maxTokens ? { maxTokens: prevSel.maxTokens } : {}),
						...(feature === "vision" && typeof prevSel.passImage === "boolean" ? { passImage: prevSel.passImage } : {}),
						...(nextEffort !== "" ? { reasoningEffort: nextEffort } : {})
					};
				} else {
					// 跟随 DSH 默认：不锁定模型，仅保存思考强度；选回「自动」则存 null
					nextSel = nextEffort !== "" ? { reasoningEffort: nextEffort } : null;
				}
				models[feature] = (nextSel !== null && nextEffort === "" && prevEffort !== "")
					? { ...nextSel, reasoningEffort: null }
					: nextSel;
				patchFeature(feature, {
					selection: nextSel,
					resolved: curFeat.resolved ?? null
				});
				setBusy(true);
				try {
					const r = await api("POST", "/models/config", { models });
					if (r?.ok) load();
					else { rollbackFeature(feature, nextSel, prevSnap); notify(r?.error ?? "保存失败"); }
				} catch (err) {
					rollbackFeature(feature, nextSel, prevSnap);
					notify(String(err instanceof Error ? err.message : err) || "保存失败");
				} finally {
					setBusy(false);
				}
			}
			async function saveMaxTokens(feature, value) {
				const models = Object.fromEntries((data.features ?? []).map((f) => [f.id, f.selection]));
				const curFeat = (data.features ?? []).find((f) => f.id === feature);
				const sel = models[feature];
				if (!hasModel(sel)) return; // 没选显式模型就没地方挂额度
				const n = Number(value);
				const nextMt = Number.isFinite(n) && n > 0 ? Math.min(32000, Math.floor(n)) : undefined;
				if (nextMt === sel.maxTokens) return;
				const keepPass = sel.passImage === true ? { passImage: true } : {};
				const keepEffort = effortOf(sel);
				const nextSel = nextMt !== undefined
					? { provider: sel.provider, model: sel.model, maxTokens: nextMt, ...keepPass, ...(keepEffort !== "" ? { reasoningEffort: keepEffort } : {}) }
					: { provider: sel.provider, model: sel.model, ...keepPass, ...(keepEffort !== "" ? { reasoningEffort: keepEffort } : {}) };
				models[feature] = nextSel;
				const prevSnap = snapFeature(curFeat);
				patchFeature(feature, { selection: nextSel });
				setBusy(true);
				try {
					const r = await api("POST", "/models/config", { models });
					if (r?.ok) load();
					else { rollbackFeature(feature, nextSel, prevSnap); notify(r?.error ?? "保存失败"); }
				} catch (err) {
					rollbackFeature(feature, nextSel, prevSnap);
					notify(String(err instanceof Error ? err.message : err) || "保存失败");
				} finally {
					setBusy(false);
				}
			}
			// #331：配了识图模型后默认只喂描述；打开这个开关再把原图也交给会话模型。
			// 必须保留已选的 provider / model / maxTokens / reasoningEffort；关闭时也要显式提交 false ——
			// 不带这个键的话，配置写回的 deepMerge 会保留旧 true，开关就关不掉了。
			async function savePassImage(value) {
				const models = Object.fromEntries((data.features ?? []).map((f) => [f.id, f.selection]));
				const curFeat = (data.features ?? []).find((f) => f.id === "vision");
				const sel = models["vision"];
				if (!hasModel(sel)) return;
				const keepEffort = effortOf(sel);
				const nextSel = {
					provider: sel.provider,
					model: sel.model,
					...(sel.maxTokens ? { maxTokens: sel.maxTokens } : {}),
					passImage: value === true,
					...(keepEffort !== "" ? { reasoningEffort: keepEffort } : {})
				};
				models["vision"] = nextSel;
				const prevSnap = snapFeature(curFeat);
				patchFeature("vision", { selection: nextSel });
				setBusy(true);
				try {
					const r = await api("POST", "/models/config", { models });
					if (r?.ok) load();
					else { rollbackFeature("vision", nextSel, prevSnap); notify(r?.error ?? "保存失败"); }
				} catch (err) {
					rollbackFeature("vision", nextSel, prevSnap);
					notify(String(err instanceof Error ? err.message : err) || "保存失败");
				} finally {
					setBusy(false);
				}
			}
			// 受控输入必须有 onChange（否则键盘输入改不动值），onBlur 才落库。
			// 草稿存在 mtDraft 里，key 用功能 id。
			const [mtDraft, setMtDraft] = react.useState({});
			const mtInput = (f) => {
				const sel = f.selection;
				if (!hasModel(sel)) return null;
				const draft = mtDraft[f.id];
				return Num({ min: 500, max: 32000, step: 500, value: draft !== undefined ? draft : (sel.maxTokens ?? ""), placeholder: "4000", title: "每次最多输出多少 token（思考 + 正文）。留空 = 默认 4000。推理模型想得多，太小会把正文挤没",
					"aria-label": `${f.label} 输出额度`, disabled: busy,
					onChange: (e) => setMtDraft((d) => ({ ...d, [f.id]: e.target.value })),
					onKeyDown: (e) => {
						if (e.isComposing) return;
						if (e.key === "Enter") { e.preventDefault?.(); blurOnEnter(e); }
						else if (e.key === "Escape") {
							e.preventDefault?.();
							setMtDraft((d) => { const n = { ...d }; delete n[f.id]; return n; });
							markEscBlur(e);
						}
					},
					onBlur: (e) => {
						if (consumeEsc(e)) return undefined;
						const p = saveMaxTokens(f.id, e.target.value);
						setMtDraft((d) => { const n = { ...d }; delete n[f.id]; return n; });
						return p;
					} });
			};
			const providerName = (id) => providers.find((p) => p.id === id)?.name ?? id;
			const effortControl = (f) => {
				const efforts = Array.isArray(f.reasoningEfforts) ? f.reasoningEfforts : [];
				const curEffort = effortOf(f.selection);
				const status = f.reasoningStatus;
				const isVisionUnset = f.id === "vision" && !hasModel(f.selection);
				const supported = efforts.length > 0;
				const stale = curEffort !== "" && !efforts.some((e) => e.id === curEffort);
				const autoLabel = supported ? `自动（${efforts[0].name || efforts[0].id}）` : "自动";
				let opts;
				if (isVisionUnset) {
					opts = [h("option", { key: "__disabled", value: "" }, "未启用")];
				} else if (status === "loading") {
					opts = [h("option", { key: "__loading", value: "" }, "查询档位…")];
				} else if (!supported) {
					const text = status === "unavailable" ? "不可选" : "不支持";
					opts = [h("option", { key: "__unsupported", value: "" }, curEffort !== "" ? `${text}（清除）` : text)];
					if (curEffort !== "") opts.push(h("option", { key: "__stale", value: curEffort, disabled: true }, `${curEffort}（已失效）`));
				} else {
					opts = [
						h("option", { key: "", value: "" }, autoLabel),
						...efforts.map((e) => h("option", { key: e.id, value: e.id }, e.name || e.id))
					];
					if (stale) opts.push(h("option", { key: "__stale", value: curEffort, disabled: true }, `${curEffort}（已失效）`));
				}
				const canSelect = !isVisionUnset && status !== "loading" && (supported || curEffort !== "");
				const title = isVisionUnset
					? "未设置识图模型，不可选思考强度"
					: status === "loading"
						? "正在查询模型支持的思考强度"
						: !supported
							? (status === "unavailable" ? "无法获取该模型的思考强度声明" : "该模型未声明可选的思考强度档位")
							: stale
								? `已保存的档位「${curEffort}」不在当前模型支持列表里，运行时将自动回退；请重新选择或切回自动`
								: `思考强度（自动 = ${efforts[0].name || efforts[0].id}，按模型声明首档显式下发）`;
				return h("span", { className: "fs-model-effort-slot", title },
					Select({
						value: isVisionUnset || status === "loading" ? "" : curEffort,
						disabled: busy || !canSelect,
						"aria-label": `${f.label} 思考强度`,
						title,
						onChange: (e) => saveReasoningEffort(f.id, e.target.value)
					}, ...opts));
			};
			const options = (sel) => {
				const opts = [h("option", { key: "", value: "" }, host ? `跟 DSH 默认（${host.model}）` : "跟 DSH 默认")];
				for (const p of providers) {
					opts.push(h("optgroup", { key: p.id, label: p.name }, (p.models ?? []).map((m) => h("option", { key: m.id, value: `${p.id}${SEP}${m.id}` }, m.name || m.id))));
				}
				if (hasModel(sel) && !providers.some((p) => p.id === sel.provider && (p.models ?? []).some((m) => m.id === sel.model))) {
					opts.push(h("option", { key: "__missing", value: `${sel.provider}${SEP}${sel.model}` }, `${sel.model}（现在找不到）`));
				}
				return opts;
			};
			return Group({ title: "按功能选模型", className: "fs-model-routes", aside: host ? Muted(`DSH 默认：${providerName(host.provider)} · ${host.model}`) : null },
				providers.length === 0 && !host ? Row({ title: "可用模型" }, State("warning", "DSH 里还没配模型")) : null,
				data.lastError ? Row({ title: "上次调用" }, State("error", data.lastError)) : null,
				...(data.features ?? []).flatMap((f) => {
					const explicit = hasModel(f.selection);
					const row = Row({ title: f.label, key: f.id, meta: f.resolved ? (explicit ? undefined : `现在用 ${f.resolved.model}`) : (f.id === "vision" ? "不启用（图直接给会话模型）" : "没有可用的模型") },
						Select({ value: modelKey(f.selection), disabled: busy, "aria-label": f.label, onChange: (e) => pick(f.id, e.target.value) }, ...options(f.selection)),
						effortControl(f),
						// #239：额度可在每个功能上单独调（留空 = 默认 4000）。以前写死在代码里，设置页调不了。
						h("span", { className: "fs-model-mt-slot" }, mtInput(f)),
						explicit ? Muted("tok") : null);
					if (f.id !== "vision" || !explicit) return [row];
					// #331：只有配了识图模型才有意义 —— 关着时原图不交给会话模型（只用描述）。
					return [row, Row({ title: "原图也交给会话模型", key: `${f.id}-pass-image`, desc: "仅当会话模型支持看图时打开；关着时只用识图模型给的文字描述" },
						Switch({ label: "原图也交给会话模型", checked: f.selection.passImage === true, disabled: busy, onChange: (v) => savePassImage(v) }))];
				}));
		}

		const DAILY_METRICS = [
			{ value: "calls", label: "调用", pick: (d) => Math.max(Number(d?.calls) || 0, Number(d?.failed) || 0) },
			{ value: "tokens", label: "Token", pick: (d) => Number(d?.tokens) || 0 },
			{ value: "cost", label: "花费", needPrice: true, pick: (d) => Number(d?.cost) || 0 }
		];
		const FEATURE_SORTS = [
			{ value: "tokens", label: "Token", pick: (f) => (Number(f?.in) || 0) + (Number(f?.out) || 0) },
			{ value: "calls", label: "调用", pick: (f) => Number(f?.calls) || 0 },
			{ value: "cost", label: "花费", needPrice: true, pick: (f) => Number(f?.cost) || 0 }
		];
		const MODEL_TONES = [
			"var(--accent)",
			"var(--status-success)",
			"var(--status-warn)",
			"color-mix(in srgb, var(--accent) 55%, var(--status-error))",
			"color-mix(in srgb, var(--status-success) 55%, var(--accent))",
			"var(--fg-tertiary)"
		];

		/** 用量 / 估算花费；按模型填单价 */
		function Usage({ data, api, notify, load, ui }) {
			const { h, Group, Row, Seg, Muted, Num, Empty, Tag, Button } = ui;
			const [range, setRange] = react.useState("7");
			const [prices, setPrices] = react.useState(() => ({ ...(data.prices ?? {}) }));
			const [budget, setBudget] = react.useState(() => ({
				dailyCalls: data.budget?.dailyCalls ?? 0,
				dailyTokens: data.budget?.dailyTokens ?? 0
			}));
			const [metric, setMetric] = react.useState("calls");
			const [activeDay, setActiveDay] = react.useState(null);
			const [hoverDay, setHoverDay] = react.useState(null);
			const [hoverModel, setHoverModel] = react.useState(null);
			const [featSort, setFeatSort] = react.useState("tokens");
			const u = range === "7" ? data.usage7 : data.usage30;
			const models = u ? Object.entries(u.byModel ?? {}).sort((a, b) => ((Number(b[1]?.in) || 0) + (Number(b[1]?.out) || 0)) - ((Number(a[1]?.in) || 0) + (Number(a[1]?.out) || 0))) : [];
			const pricedCount = models.filter(([m]) => (Number(prices[m]?.in) || 0) > 0 || (Number(prices[m]?.out) || 0) > 0).length;
			const anyPrice = pricedCount > 0;
			const serverPrices = data.prices ?? {};
			const priceDirty = models.some(([m]) => {
				const curIn = Math.max(0, Number(prices[m]?.in) || 0);
				const curOut = Math.max(0, Number(prices[m]?.out) || 0);
				const srvIn = Math.max(0, Number(serverPrices[m]?.in) || 0);
				const srvOut = Math.max(0, Number(serverPrices[m]?.out) || 0);
				return curIn !== srvIn || curOut !== srvOut;
			});
			const featSortOpts = FEATURE_SORTS.filter((s) => !s.needPrice || anyPrice);
			const currentSort = featSortOpts.find((s) => s.value === featSort) ?? featSortOpts[0];
			const features = u ? Object.entries(u.byFeature ?? {}).sort((a, b) => {
				const diff = currentSort.pick(b[1]) - currentSort.pick(a[1]);
				return diff !== 0 ? diff : (Number(b[1]?.calls) || 0) - (Number(a[1]?.calls) || 0);
			}) : [];
			const featFlipKey = features.map(([id]) => id).join(",");
			const featListRef = typeof ui.useFlipList === "function" ? ui.useFlipList(featFlipKey) : undefined;
			if (!u) {
				return Group({ title: "用量", className: "fs-usage-group" },
					typeof ui.Skeleton === "function"
						? Empty({
							icon: "group_models",
							title: "暂无用量数据",
							desc: "这段时间的数据还没准备好，可以刷新重试",
							action: typeof Button === "function" ? Button({ variant: "ghost", onClick: load }, "刷新") : null
						})
						: Empty("暂无用量数据"));
			}

			const labels = Object.fromEntries((data.features ?? []).map((f) => [f.id, f.label]));
			const estimated = features.some(([, f]) => (f?.estimated ?? 0) > 0);
			const modelStatus = data.modelStatus ?? {};
			const today = data.todayUsage ?? { calls: 0, tokens: 0 };
			const daily = Array.isArray(u.daily) ? u.daily : [];
			const dayCount = Number(u.days) || daily.length || (range === "7" ? 7 : 30);
			// #239：失败数要能看出「是持续在坏，还是某一天炸过一次」——否则一个三天前的大数字
			// 会让人以为现在的代码有毛病。只有 daily 里真的有 failed 字段时才提示。
			const dailyFailed = daily.filter((d) => (Number(d?.failed) || 0) > 0);
			const worstDay = dailyFailed.length > 0 ? dailyFailed.reduce((a, b) => ((Number(b?.failed) || 0) > (Number(a?.failed) || 0) ? b : a)) : null;
			const failedTotal = dailyFailed.reduce((s, d) => s + (Number(d?.failed) || 0), 0);
			const failRate = (f) => {
				const failed = Number(f?.failed) || 0;
				const calls = Number(f?.calls) || 0;
				return failed > 0 && calls > 0 ? Math.round((failed / calls) * 100) : null;
			};
			const failText = (f) => {
				const failed = Number(f?.failed) || 0;
				return failed > 0 ? `（失败 ${failed}${failRate(f) !== null ? ` · ${failRate(f)}%` : ""}）` : "";
			};

			async function savePrice(model) {
				const p = prices[model] ?? {};
				const inVal = Number(p.in);
				const outVal = Number(p.out);
				const safeIn = Number.isFinite(inVal) && inVal > 0 ? inVal : 0;
				const safeOut = Number.isFinite(outVal) && outVal > 0 ? outVal : 0;
				const cacheVal = Number(p.cacheIn);
				const safeCache = Number.isFinite(cacheVal) && cacheVal > 0 ? cacheVal : 0;
				const srvIn = Math.max(0, Number(serverPrices[model]?.in) || 0);
				const srvOut = Math.max(0, Number(serverPrices[model]?.out) || 0);
				const srvCache = Math.max(0, Number(serverPrices[model]?.cacheIn) || 0);
				if (safeIn === srvIn && safeOut === srvOut && safeCache === srvCache) return;
				const entry = safeIn === 0 && safeOut === 0 && safeCache === 0 ? null : { in: safeIn, out: safeOut, ...(safeCache > 0 ? { cacheIn: safeCache } : {}) };
				const r = await api("POST", "/models/config", { prices: { [model]: entry } });
				if (r?.ok) load(); else notify(r?.error ?? "保存失败");
			}
			async function saveBudget() {
				const callsVal = Number(budget.dailyCalls);
				const tokVal = Number(budget.dailyTokens);
				const next = {
					dailyCalls: Number.isFinite(callsVal) && callsVal > 0 ? Math.min(100000, Math.floor(callsVal)) : 0,
					dailyTokens: Number.isFinite(tokVal) && tokVal > 0 ? Math.min(100000000, Math.floor(tokVal)) : 0
				};
				const r = await api("POST", "/models/config", { budget: next });
				if (r?.ok) { setBudget(next); load(); } else notify(r?.error ?? "保存失败");
			}
			const budgetKeyDown = (e) => {
				if (e.isComposing) return;
				if (e.key === "Enter") { e.preventDefault?.(); blurOnEnter(e); }
				else if (e.key === "Escape") {
					e.preventDefault?.();
					setBudget({
						dailyCalls: data.budget?.dailyCalls ?? 0,
						dailyTokens: data.budget?.dailyTokens ?? 0
					});
					markEscBlur(e);
				}
			};
			const budgetBlur = (e) => {
				if (consumeEsc(e)) return undefined;
				return saveBudget();
			};
			const priceInput = (model, k, label) => h("span", { className: "fs-price-field" },
				Muted(label),
				Num({ min: 0, step: 0.1, value: prices[model]?.[k] ?? "", placeholder: "0", "aria-label": `${model} ${label}单价`,
					onChange: (e) => setPrices((all) => ({ ...all, [model]: { ...(all[model] ?? {}), [k]: e.target.value } })),
					onKeyDown: (e) => {
						if (e.isComposing) return;
						if (e.key === "Enter") { e.preventDefault?.(); blurOnEnter(e); }
						else if (e.key === "Escape") {
							e.preventDefault?.();
							setPrices((all) => ({ ...all, [model]: { ...(all[model] ?? {}), [k]: serverPrices[model]?.[k] ?? "" } }));
							markEscBlur(e);
						}
					},
					onBlur: (e) => { if (consumeEsc(e)) return undefined; return savePrice(model); } }));

			const t = u.total ?? { calls: 0, in: 0, out: 0, cost: 0 };
			const totalCalls = Math.max(0, Number(t.calls) || 0);
			const totalIn = Math.max(0, Number(t.in) || 0);
			const totalOut = Math.max(0, Number(t.out) || 0);
			const totalTok = totalIn + totalOut;
			const totalCost = Math.max(0, Number(t.cost) || 0);
			const totalFailed = daily.length > 0 ? failedTotal : features.reduce((s, [, f]) => s + Math.max(0, Number(f?.failed) || 0), 0);
			const totalFailRate = totalFailed > 0 && totalCalls > 0 ? Math.round((totalFailed / totalCalls) * 100) : null;
			const inPct = totalTok > 0 ? clampPct(totalIn, totalTok) : 0;
			const outPct = totalTok > 0 ? Math.max(0, 100 - inPct) : 0;

			const statusEntries = Object.entries(modelStatus);
			const coolingModels = statusEntries.filter(([, s]) => s?.cooling);
			const streakModels = statusEntries.filter(([, s]) => !s?.cooling && (Number(s?.streak) || 0) > 0);
			const statusInfo = coolingModels.length > 0
				? {
					tone: "danger",
					value: `${coolingModels.length} 个模型冷却`,
					sub: coolingModels.map(([m, s]) => `${m} ${Math.max(1, Math.ceil((Number(s?.cooldownMs) || 0) / 60000))}m`).slice(0, 2).join(" · ")
				}
				: streakModels.length > 0
					? {
						tone: "warn",
						value: `连败 ${Math.max(...streakModels.map(([, s]) => Number(s?.streak) || 0))} 次`,
						sub: streakModels.map(([m, s]) => `${m} (${s.streak})`).slice(0, 2).join(" · ")
					}
					: worstDay && (Number(worstDay.failed) || 0) === failedTotal
						? {
							tone: "warn",
							value: "单日波动",
							sub: `${dayShort(worstDay.day)} 占满 ${failedTotal} 次失败 · 当前正常`
						}
						: worstDay
							? {
								tone: "warn",
								value: `${dailyFailed.length} 天有失败`,
								sub: `峰值 ${dayShort(worstDay.day)}（${worstDay.failed}/${worstDay.calls || worstDay.failed} 次）`
							}
							: {
								tone: totalCalls > 0 ? "ok" : "idle",
								value: totalCalls > 0 ? "运行正常" : "暂无调用",
								sub: totalCalls > 0 ? `近 ${dayCount} 天零失败` : "等待后台调用"
							};

			const dailyMetricOpts = DAILY_METRICS.filter((m) => !m.needPrice || anyPrice);
			const currentMetric = dailyMetricOpts.find((m) => m.value === metric) ?? dailyMetricOpts[0];
			const dailyMax = daily.reduce((m, d) => Math.max(m, Math.max(0, currentMetric.pick(d))), 0);
			const peakLabel = dailyMax > 0
				? (currentMetric.value === "calls" ? `${Math.round(dailyMax)} 次` : currentMetric.value === "cost" ? fmtCost(dailyMax) : fmtTok(dailyMax))
				: "";
			const focusKey = hoverDay ?? activeDay;
			const focusedDay = focusKey ? daily.find((d) => d.day === focusKey) ?? null : null;

			const renderDailyFoot = () => {
				if (focusedDay) {
					const fc = Math.max(0, Number(focusedDay.calls) || 0);
					const ff = Math.max(0, Number(focusedDay.failed) || 0);
					const ft = Math.max(0, Number(focusedDay.tokens) || 0);
					const fCost = Math.max(0, Number(focusedDay.cost) || 0);
					return h("div", { className: "fs-usage-daily-foot", "aria-live": "polite" },
						h("span", { className: "fs-usage-daily-foot-day" }, focusedDay.day),
						h("span", null, `${fc} 次${failText({ calls: fc, failed: ff })} · ${fmtTok(ft)} token${anyPrice ? ` · ${fmtCost(fCost)}` : ""}`));
				}
				if (worstDay) {
					const wc = Math.max(0, Number(worstDay.calls) || 0);
					const wf = Math.max(0, Number(worstDay.failed) || 0);
					const text = wf === failedTotal
						? `${worstDay.day} 一天就占满 ${failedTotal} 次失败（当天 ${wc} 次调用）—— 别按这个数字判断现在的代码`
						: `近 ${dayCount} 天累计失败 ${failedTotal} 次（分布在 ${dailyFailed.length} 天），最多的一天是 ${worstDay.day}：${wf} 次（当天 ${wc} 次）`;
					return h("div", { className: "fs-usage-daily-foot", "data-tone": "warn", "aria-live": "polite" }, text);
				}
				return h("div", { className: "fs-usage-daily-foot", "aria-live": "polite" },
					totalCalls > 0 ? `近 ${dayCount} 天共 ${totalCalls} 次 · ${fmtTok(totalTok)} token，悬停或点击柱条查看单日` : `近 ${dayCount} 天暂无调用`);
			};

			const capCalls = Number(budget.dailyCalls);
			const capTokens = Number(budget.dailyTokens);
			const hasCallsCap = Number.isFinite(capCalls) && capCalls > 0;
			const hasTokensCap = Number.isFinite(capTokens) && capTokens > 0;
			const budgetBar = (label, usedRaw, cap, fmtVal, ariaLabel) => {
				const used = Math.max(0, Number(usedRaw) || 0);
				const ratio = cap > 0 ? used / cap : 0;
				const pct = Math.min(100, Math.max(0, ratio * 100));
				const pctInt = Math.round(ratio * 100);
				const tone = ratio >= 1 ? "danger" : ratio >= 0.8 ? "warn" : undefined;
				return h("div", { className: "fs-usage-budget-item", key: label },
					h("span", { className: "fs-usage-budget-lbl" }, label),
					h("div", { className: "fs-track", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": cap, "aria-valuenow": used, "aria-label": ariaLabel },
						h("div", { className: "fs-fill", "data-tone": tone, style: { width: `${pct.toFixed(2)}%` } })),
					h("span", { className: "fs-usage-budget-val", "data-tone": tone }, `${fmtVal(used)} / ${fmtVal(cap)} (${pctInt}%)`));
			};

			const featSum = features.reduce((s, [, f]) => s + Math.max(0, currentSort.pick(f)), 0);
			const modelTotalTok = models.reduce((s, [, x]) => s + Math.max(0, Number(x?.in) || 0) + Math.max(0, Number(x?.out) || 0), 0);

			return h(react.Fragment, null,
				Group({ title: "用量", className: "fs-usage-group", aside: h(Seg, { label: "时间范围", value: range, onChange: (next) => { setRange(next); setActiveDay(null); setHoverDay(null); }, options: [{ value: "7", label: "7 天" }, { value: "30", label: "30 天" }] }) },
					h("div", { className: "fs-usage-kpis", "data-cols": anyPrice ? "4" : "3" },
						h("div", { className: "fs-usage-kpi" },
							h("span", { className: "fs-usage-kpi-label" }, "调用"),
							h("span", { className: "fs-usage-kpi-val" }, `${totalCalls} 次`),
							h("span", { className: "fs-usage-kpi-sub" }, totalFailed > 0 ? `失败 ${totalFailed} · ${totalFailRate ?? 0}%` : totalCalls > 0 ? `近 ${dayCount} 天零失败` : "暂无调用")),
						h("div", { className: "fs-usage-kpi" },
							h("span", { className: "fs-usage-kpi-label" }, "Token"),
							h("span", { className: "fs-usage-kpi-val" }, fmtTok(totalTok)),
							h("div", { className: "fs-usage-io", "aria-hidden": true },
								totalTok > 0 ? h("span", { className: "fs-usage-io-in", style: { width: `${inPct.toFixed(2)}%` } }) : null,
								totalTok > 0 ? h("span", { className: "fs-usage-io-out", style: { width: `${outPct.toFixed(2)}%` } }) : null),
							h("span", { className: "fs-usage-kpi-sub" }, `入 ${fmtTok(totalIn)} · 出 ${fmtTok(totalOut)}${estimated ? " · 含估算" : ""}`)),
						anyPrice ? h("div", { className: "fs-usage-kpi" },
							h("span", { className: "fs-usage-kpi-label" }, "估算花费"),
							h("span", { className: "fs-usage-kpi-val" }, fmtCost(totalCost)),
							h("span", { className: "fs-usage-kpi-sub" }, priceDirty ? "单价待保存（失焦后重算）" : (pricedCount < models.length ? `已设 ${pricedCount}/${models.length} 个模型` : "按已填单价估算"))) : null,
						h("div", { className: "fs-usage-kpi" },
							h("span", { className: "fs-usage-kpi-label" }, "状态"),
							h("span", { className: "fs-usage-kpi-val is-status" },
								h("span", { className: "fs-usage-status-dot", "data-tone": statusInfo.tone, "aria-hidden": true }),
								statusInfo.value),
							h("span", { className: "fs-usage-kpi-sub" }, statusInfo.sub))),
					daily.length > 0 ? h("div", { className: "fs-usage-daily" },
						h("div", { className: "fs-usage-daily-head" },
							h("div", { className: "fs-usage-daily-title" },
								h("span", null, "每日趋势"),
								h("span", { className: "fs-usage-legend" },
									currentMetric.value === "calls"
										? [
											h("span", { key: "ok", className: "fs-usage-legend-item" }, h("span", { className: "fs-usage-dot is-ok", "aria-hidden": true }), "成功"),
											h("span", { key: "fail", className: "fs-usage-legend-item" }, h("span", { className: "fs-usage-dot is-fail", "aria-hidden": true }), "失败")
										]
										: [
											h("span", { key: "val", className: "fs-usage-legend-item" }, h("span", { className: "fs-usage-dot is-ok", "aria-hidden": true }), currentMetric.label),
											failedTotal > 0 ? h("span", { key: "fail", className: "fs-usage-legend-item" }, h("span", { className: "fs-usage-dot is-fail", "aria-hidden": true }), "含失败") : null
										])),
							h("div", { className: "fs-ctl" },
								activeDay !== null && typeof Button === "function"
									? Button({ variant: "ghost", onClick: () => { setActiveDay(null); setHoverDay(null); } }, "取消固定")
									: null,
								h(Seg, { label: "每日趋势指标", value: currentMetric.value, onChange: setMetric, options: dailyMetricOpts.map(({ value, label }) => ({ value, label })) }))),
						h("div", { className: "fs-usage-stage" },
							h("div", { className: "fs-usage-grid", "aria-hidden": true },
								h("span", { className: "fs-usage-grid-line is-top" }),
								h("span", { className: "fs-usage-grid-line is-mid" }),
								h("span", { className: "fs-usage-grid-base" }),
								peakLabel ? h("span", { className: "fs-usage-peak" }, peakLabel) : null),
							h("div", { className: "fs-usage-bars", "data-days": dayCount, "data-has-focus": focusedDay ? "true" : undefined, onMouseLeave: () => setHoverDay(null) }, daily.map((d, idx) => {
								const dCalls = Math.max(0, Number(d?.calls) || 0);
								const dFailed = Math.max(0, Number(d?.failed) || 0);
								const dTotalCalls = Math.max(dCalls, dFailed);
								const dOk = Math.max(0, dTotalCalls - dFailed);
								const dTokens = Math.max(0, Number(d?.tokens) || 0);
								const dCost = Math.max(0, Number(d?.cost) || 0);
								const val = Math.max(0, currentMetric.pick(d));
								const barPct = dailyMax > 0 && val > 0 ? Math.max(4, clampPct(val, dailyMax)) : 0;
								const okSegPct = dTotalCalls > 0 ? clampPct(dOk, dTotalCalls) : 0;
								const failSegPct = dTotalCalls > 0 ? clampPct(dFailed, dTotalCalls) : 0;
								const tip = `${d.day}：${dCalls} 次${failText({ calls: dCalls, failed: dFailed })} · ${fmtTok(dTokens)} token${anyPrice ? ` · ${fmtCost(dCost)}` : ""}`;
								return h("button", {
									type: "button",
									key: d.day,
									className: "fs-usage-col",
									"data-active": focusedDay?.day === d.day ? "true" : undefined,
									"data-pinned": activeDay === d.day ? "true" : undefined,
									"aria-pressed": activeDay === d.day,
									"aria-label": tip,
									onMouseEnter: () => setHoverDay(d.day),
									onFocus: () => setHoverDay(d.day),
									onBlur: () => setHoverDay(null),
									onKeyDown: (e) => {
										const nextIdx = e.key === "ArrowLeft" ? Math.max(0, idx - 1)
											: e.key === "ArrowRight" ? Math.min(daily.length - 1, idx + 1)
											: e.key === "Home" ? 0
											: e.key === "End" ? daily.length - 1
											: -1;
										if (e.key === "Escape" && activeDay !== null) { e.preventDefault?.(); setActiveDay(null); return; }
										if (nextIdx < 0 || nextIdx === idx) return;
										e.preventDefault?.();
										const nextDay = daily[nextIdx]?.day;
										if (nextDay) setHoverDay(nextDay);
										e.currentTarget?.parentElement?.querySelectorAll?.(".fs-usage-col")?.item?.(nextIdx)?.focus?.();
									},
									onClick: () => setActiveDay((cur) => (cur === d.day ? null : d.day))
								},
									h("span", { className: "fs-usage-bar-area" },
										barPct === 0
											? h("span", { className: "fs-usage-bar-zero", "data-has-fail": dFailed > 0 ? "true" : undefined })
											: currentMetric.value === "calls"
												? h("span", { className: "fs-usage-bar-stack", style: { height: `${barPct.toFixed(2)}%` } },
													dFailed > 0 ? h("span", { className: "fs-usage-bar-seg fail", style: { height: `${failSegPct.toFixed(2)}%` } }) : null,
													dOk > 0 ? h("span", { className: "fs-usage-bar-seg ok", style: { height: `${okSegPct.toFixed(2)}%` } }) : null)
												: h("span", { className: "fs-usage-bar", "data-has-fail": dFailed > 0 ? "true" : undefined, style: { height: `${barPct.toFixed(2)}%` } })),
									dayCount <= 7 ? h("span", { className: "fs-usage-col-lbl" }, dayShort(d.day)) : null);
							}))),
						dayCount > 7 && daily.length >= 2 ? h("div", { className: "fs-usage-axis", "aria-hidden": true },
							h("span", null, dayShort(daily[0].day)),
							daily.length >= 3 ? h("span", null, dayShort(daily[Math.floor((daily.length - 1) / 2)].day)) : null,
							h("span", null, dayShort(daily[daily.length - 1].day))) : null,
						renderDailyFoot()) : null,
					Row({ title: "每日后台上限", meta: `今日已用 ${Math.max(0, Number(today.calls) || 0)} 次 · ${fmtTok(today.tokens)} token（0 = 不限）` },
						Num({ min: 0, max: 100000, step: 10, value: budget.dailyCalls || "", placeholder: "次数/天", "aria-label": "每日调用上限",
							onChange: (e) => setBudget((b) => ({ ...b, dailyCalls: e.target.value })), onKeyDown: budgetKeyDown, onBlur: budgetBlur }),
						Muted("次"),
						Num({ min: 0, max: 100000000, step: 10000, value: budget.dailyTokens || "", placeholder: "token/天", "aria-label": "每日 token 上限",
							onChange: (e) => setBudget((b) => ({ ...b, dailyTokens: e.target.value })), onKeyDown: budgetKeyDown, onBlur: budgetBlur }),
						Muted("token")),
					hasCallsCap || hasTokensCap ? h("div", { className: "fs-usage-budget" },
						hasCallsCap ? budgetBar("今日调用", today.calls, capCalls, (n) => String(Math.round(n)), "今日调用预算") : null,
						hasTokensCap ? budgetBar("今日 Token", today.tokens, capTokens, fmtTok, "今日 Token 预算") : null) : null),
				Group({ title: "按功能分布", className: "fs-usage-group", aside: features.length > 0 ? h(Seg, { label: "排序方式", value: currentSort.value, onChange: setFeatSort, options: featSortOpts.map(({ value, label }) => ({ value, label })) }) : null },
					features.length === 0 ? h(react.Fragment, null,
						Empty("这段时间还没调用过模型"),
						range === "7" && typeof Button === "function"
							? h("div", { className: "fs-empty-actions", style: { marginBottom: "10px" } },
								Button({ variant: "ghost", onClick: () => { setRange("30"); setActiveDay(null); setHoverDay(null); } }, "切到 30 天"))
							: null)
						: h("div", { className: "fs-list", ref: featListRef }, features.map(([id, f]) => {
						const fCalls = Math.max(0, Number(f?.calls) || 0);
						const fFailed = Math.max(0, Number(f?.failed) || 0);
						const fDenom = Math.max(fCalls, fFailed);
						const fOk = Math.max(0, fDenom - fFailed);
						const fTok = Math.max(0, Number(f?.in) || 0) + Math.max(0, Number(f?.out) || 0);
						const val = Math.max(0, currentSort.pick(f));
						const barPct = featSum > 0 && val > 0 ? Math.max(2, clampPct(val, featSum)) : 0;
						const okBarPct = fDenom > 0 ? clampPct(fOk, fDenom) : 0;
						const failBarPct = fDenom > 0 ? clampPct(fFailed, fDenom) : 0;
						return h("div", { className: "fs-item fs-usage-feat", key: id, "data-flip-key": id },
							h("div", { className: "fs-usage-feat-top" },
								h("span", { className: "fs-item-main fs-usage-feat-main" },
									h("span", { className: "fs-usage-ellipsis" }, labels[id] ?? id),
									h("span", { className: "fs-usage-share" }, fmtShare(val, featSum))),
								h("span", { className: "fs-item-meta" },
									h("span", null, `${fCalls} 次${failText(f)}`),
									h("span", null, `${fmtTok(fTok)} token`),
									anyPrice ? h("span", null, fmtCost(f?.cost)) : null)),
							h("div", { className: "fs-usage-bar-track", "aria-hidden": true },
								barPct > 0 ? h("div", { className: "fs-usage-bar-fill", style: { width: `${barPct.toFixed(2)}%` } },
									okBarPct > 0 ? h("span", { className: "fs-usage-bar-ok", style: { width: `${okBarPct.toFixed(2)}%` } }) : null,
									failBarPct > 0 ? h("span", { className: "fs-usage-bar-fail", style: { width: `${failBarPct.toFixed(2)}%` } }) : null) : null));
					}))),
				models.length === 0 ? null : Group({ title: "模型与单价", className: "fs-usage-group", aside: Muted(priceDirty ? "单价待保存，失焦后重算花费" : `元 / 百万 token，填了才算花费${data.priceSnapshotDate ? ` · 内置价快照 ${data.priceSnapshotDate}，仅供参考` : ""}`) },
					models.length >= 2 && modelTotalTok > 0 ? h("div", { className: "fs-usage-model-share" },
						h("div", { className: "fs-usage-model-bar", "aria-hidden": true }, models.map(([m, x], i) => {
							const mTok = Math.max(0, Number(x?.in) || 0) + Math.max(0, Number(x?.out) || 0);
							const pct = clampPct(mTok, modelTotalTok);
							if (pct <= 0) return null;
							return h("span", {
								key: m,
								className: "fs-usage-model-seg",
								"data-active": hoverModel === m ? "true" : undefined,
								title: `${m}：${fmtTok(mTok)} token（${fmtShare(mTok, modelTotalTok)}）`,
								onMouseEnter: () => setHoverModel(m),
								onMouseLeave: () => setHoverModel(null),
								style: { width: `${pct.toFixed(2)}%`, background: MODEL_TONES[i % MODEL_TONES.length], ...(hoverModel && hoverModel !== m ? { opacity: 0.35 } : {}) }
							});
						})),
						h("div", { className: "fs-usage-model-legend" }, models.map(([m, x], i) => {
							const mTok = Math.max(0, Number(x?.in) || 0) + Math.max(0, Number(x?.out) || 0);
							return h("span", {
								key: m,
								className: "fs-usage-model-legend-item",
								"data-active": hoverModel === m ? "true" : undefined,
								onMouseEnter: () => setHoverModel(m),
								onMouseLeave: () => setHoverModel(null),
								style: hoverModel && hoverModel !== m ? { opacity: 0.45 } : undefined
							},
								h("span", { className: "fs-usage-dot", "aria-hidden": true, style: { background: MODEL_TONES[i % MODEL_TONES.length] } }),
								h("span", { className: "fs-usage-ellipsis" }, m),
								h("span", { className: "fs-usage-share" }, fmtShare(mTok, modelTotalTok)));
						}))) : null,
					h("div", { className: "fs-list" }, models.map(([m, x], i) => {
						const st = modelStatus[m];
						const mTok = Math.max(0, Number(x?.in) || 0) + Math.max(0, Number(x?.out) || 0);
						const rowDirty = Math.max(0, Number(prices[m]?.in) || 0) !== Math.max(0, Number(serverPrices[m]?.in) || 0)
							|| Math.max(0, Number(prices[m]?.out) || 0) !== Math.max(0, Number(serverPrices[m]?.out) || 0);
						// 缓存命中价输入框只在「看着像 DeepSeek」或已经填了缓存价时出现 —— 别的模型给了也白填（宿主不会给缓存命中数）
						const showCacheIn = /deepseek/i.test(m) || Math.max(0, Number(prices[m]?.cacheIn) || 0) > 0;
						// 「内置价」标记：没手填时后端按内置快照兜底（model-prices.js），面板上说清楚这是估的不是官方
						const builtinPrice = serverPrices[m] === undefined && x?.costSource === "builtin";
						return h("div", {
							className: "fs-item fs-usage-model-item",
							key: m,
							"data-active": hoverModel === m ? "true" : undefined,
							onMouseEnter: () => setHoverModel(m),
							onMouseLeave: () => setHoverModel(null),
							style: hoverModel === m ? { background: "color-mix(in srgb,var(--fg-primary) 3%,transparent)" } : (hoverModel ? { opacity: 0.55 } : undefined)
						},
							h("span", { className: "fs-item-main fs-usage-model-name", title: m },
								models.length >= 2 ? h("span", { className: "fs-usage-dot", "aria-hidden": true, style: { background: MODEL_TONES[i % MODEL_TONES.length] } }) : null,
								h("span", { className: "fs-usage-ellipsis" }, m),
								models.length >= 2 && modelTotalTok > 0 ? h("span", { className: "fs-usage-share" }, fmtShare(mTok, modelTotalTok)) : null),
							h("span", { className: "fs-item-meta" },
								st ? Tag(st.cooling ? `冷却 ${Math.max(1, Math.ceil(st.cooldownMs / 60000))}m` : `连败 ${st.streak}`, "warning") : null,
								h("span", null, `${Number(x?.calls) || 0} 次${failText(x)}`),
								h("span", null, `${fmtTok(mTok)} token`),
								priceInput(m, "in", "输入"), priceInput(m, "out", "输出"),
								showCacheIn ? priceInput(m, "cacheIn", "缓存") : null,
								h("span", null, fmtCost(x?.cost)),
								rowDirty ? Muted("待保存") : null,
								builtinPrice ? Muted("（内置价）") : null));
					}))));
		}

		/** 上网查：DSH 自带的 web_search，或自己填 key 的搜索服务（博查 / Tavily / Brave / SearXNG） */
		function Web({ data, setData, api, notify, load, ui }) {
			const { h, Group, Row, Switch, Num, Area, Muted, State, Select, Secret, Input, Button, Seg } = ui;
			const w = data.web ?? {};
			const providers = w.providers ?? [{ id: "host", label: "DSH 自带" }];
			const cur = providers.find((p) => p.id === (w.provider ?? "host")) ?? providers[0];
			const [perDay, setPerDay] = react.useState(w.perDay ?? 20);
			const [extraAllow, setExtraAllow] = react.useState((w.extraAllow ?? []).join(", "));
			const [key, setKey] = react.useState("");
			const [baseURL, setBaseURL] = react.useState(w.baseURL ?? "");
			const [busy, setBusy] = react.useState(false);
			const [result, setResult] = react.useState(null);
			const patchWeb = (patch) => {
				setData?.((prev) => (prev ? { ...prev, web: { ...(prev.web ?? {}), ...patch } } : prev));
			};
			const rollbackWeb = (applied, prevSnap) => {
				setData?.((prev) => {
					if (!prev) return prev;
					const curWeb = prev.web ?? {};
					const nextWeb = { ...curWeb };
					let changed = false;
					for (const [k, val] of Object.entries(applied)) {
						if (curWeb[k] === val) {
							nextWeb[k] = prevSnap[k];
							changed = true;
						}
					}
					return changed ? { ...prev, web: nextWeb } : prev;
				});
			};
			async function save(p) {
				const n = Number(perDay);
				const safePerDay = perDay === "" || !Number.isFinite(n) ? (w.perDay ?? 20) : Math.max(0, Math.min(500, n));
				const opt = { perDay: safePerDay };
				if (p.enabled !== undefined) opt.enabled = p.enabled;
				if (p.provider !== undefined) opt.provider = p.provider;
				if (p.baseURL !== undefined) opt.baseURL = p.baseURL;
				const prevSnap = {};
				for (const k of Object.keys(opt)) prevSnap[k] = w[k];
				patchWeb(opt);
				try {
					const r = await api("POST", "/models/config", { web: { enabled: w.enabled, perDay: safePerDay, ...p } });
					if (r?.ok) { if (p.apiKey !== undefined) setKey(""); load(); }
					else { rollbackWeb(opt, prevSnap); notify(r?.error ?? "保存失败"); }
				} catch (err) {
					rollbackWeb(opt, prevSnap);
					notify(String(err instanceof Error ? err.message : err) || "保存失败");
				}
			}
			async function saveSessionAllow(v) { // #37 会话工具放行档位
				const opt = { sessionAllow: v };
				const prevSnap = { sessionAllow: w.sessionAllow };
				patchWeb(opt);
				try {
					const r = await api("POST", "/models/config", { sessionAllow: v });
					if (!r?.ok) { rollbackWeb(opt, prevSnap); notify(r?.error ?? "保存失败"); }
					else load();
				} catch (err) {
					rollbackWeb(opt, prevSnap);
					notify(String(err instanceof Error ? err.message : err) || "保存失败");
				}
			}
			// #340：主人私聊额外放行的工具；逗号 / 换行分隔，空项丢掉
			async function saveExtraAllow() {
				const list = String(extraAllow).split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
				const prevList = Array.isArray(w.extraAllow) ? w.extraAllow : [];
				const same = list.length === prevList.length && list.every((x, i) => x === prevList[i]);
				if (same) {
					const normalized = list.join(", ");
					if (extraAllow !== normalized) setExtraAllow(normalized);
					return;
				}
				try {
					const r = await api("POST", "/models/config", { extraAllow: list });
					if (r?.ok) { setExtraAllow(list.join(", ")); load(); }
					else notify(r?.error ?? "保存失败");
				} catch (err) {
					notify(String(err instanceof Error ? err.message : err) || "保存失败");
				}
			}
			// #267：桌面会话认主开关（#255）。它原来被插进 saveSessionAllow 的函数体里，
			// 组件作用域上没有这个名字 ⇒ 点开关抛 ReferenceError，一个请求都不发，
			// 表现就是「开关关不掉」；旧写法里的 setWeb 在这个组件里也不存在。
			// 成功后必须 load()，否则开关还显示旧值（用户会以为没生效）。
			async function saveDesktopAsMaster(v) {
				const opt = { desktopAsMaster: v };
				const prevSnap = { desktopAsMaster: w.desktopAsMaster };
				patchWeb(opt);
				try {
					const r = await api("POST", "/models/config", { tools: { desktopAsMaster: v } });
					if (r?.ok) load();
					else { rollbackWeb(opt, prevSnap); notify(r?.error ?? "保存失败"); }
				} catch (err) {
					rollbackWeb(opt, prevSnap);
					notify(String(err instanceof Error ? err.message : err) || "保存失败");
				}
			}
			const [petToken, setPetToken] = react.useState(null); // generate 当次返回的明文，只留到用户复制走
			const [copiedPetToken, setCopiedPetToken] = react.useState(false);
			react.useEffect(() => {
				if (!copiedPetToken) return undefined;
				const t = setTimeout(() => setCopiedPetToken(false), 1800);
				return () => clearTimeout(t);
			}, [copiedPetToken]);
			async function petTokenAction(action) { // 桌面宠物互通令牌：generate / revoke
				setBusy(true);
				try {
					const r = await api("POST", "/desktop/pet-token", { action });
					if (r?.ok) {
						setCopiedPetToken(false);
						setPetToken(action === "generate" ? (r.token ?? null) : null);
						load();
					} else {
						notify(r?.error ?? "操作失败");
					}
				} finally {
					setBusy(false);
				}
			}
			async function copyPetToken() {
				if (!petToken) return;
				try {
					await navigator.clipboard.writeText(petToken);
					setCopiedPetToken(true);
					notify("已复制桌面宠物令牌");
				} catch {
					notify("复制失败，手动选中复制");
				}
			}
			async function test() {
				setBusy(true); setResult(null);
				const r = await api("POST", "/web/test", { query: "今天有什么新闻" });
				setBusy(false);
				if (!r?.ok) { notify(r?.error ?? "没搜成"); return; }
				setResult(r);
			}
			const own = cur.id !== "host";
			const why = cur.id === "host" ? "DSH 里没有联网搜索工具（web_search），可以换成自己的搜索服务" : cur.needsBaseURL ? "先填 SearXNG 地址" : "先填 API Key";
			return h(react.Fragment, null,
				Group({ title: "搜索服务" },
					Row({ title: "聊天时可以上网查", meta: w.available ? undefined : why },
						w.enabled && w.available ? State(w.usedToday >= w.perDay ? "warning" : "done", `今天 ${w.usedToday}/${w.perDay}`) : null,
						h(Switch, { label: "聊天时可以上网查", checked: w.enabled === true, disabled: !w.available && !w.enabled, onChange: (v) => save({ enabled: v }) })),
					Row({ title: "搜索服务", desc: cur.id === "host" && w.hostState === "unknown" ? `${cur.hint}。插件这边检测不到不代表没有（DSH 的联网工具常按会话挂载），打开后问她一件最近的事试试；查成过一次这里会显示「用过」` : cur.hint },
						Select({ value: cur.id, "aria-label": "搜索服务", onChange: (e) => { setResult(null); save({ provider: e.target.value }); } },
							...providers.map((p) => h("option", { key: p.id, value: p.id }, p.id === "host" && w.hostState === "unknown" ? `${p.label}（没检测到）` : p.id === "host" && w.hostState === "seen" ? `${p.label}（用过）` : p.label)))),
					own && cur.needsKey ? Row({ title: "API Key" },
						w.hasApiKey && !key ? State("done", "已填") : null,
						h(Secret, { label: "API Key", value: key, placeholder: w.hasApiKey ? w.apiKeyMasked : "粘贴 key", onChange: (e) => setKey(e.target.value), onSubmit: blurOnEnter, onEscape: (e) => { setKey(""); markEscBlur(e); }, onBlur: (e) => { if (consumeEsc(e)) return undefined; if (key.trim() !== "") return save({ apiKey: key.trim() }); return undefined; } })) : null,
					own && cur.needsBaseURL ? Row({ title: "SearXNG 地址" },
						Input({ value: baseURL, placeholder: "http://127.0.0.1:8080", "aria-label": "SearXNG 地址", onChange: (e) => setBaseURL(e.target.value), onSubmit: blurOnEnter, onEscape: (e) => { setBaseURL(w.baseURL ?? ""); markEscBlur(e); }, onBlur: (e) => { if (consumeEsc(e)) return undefined; if (baseURL !== (w.baseURL ?? "")) return save({ baseURL }); return undefined; } })) : null,
					own && w.available ? Row({ title: "测一下", meta: result ? `搜到 ${result.count} 条 · ${(result.latencyMs / 1000).toFixed(1)} 秒${result.results?.[0] ? ` · 第一条：${result.results[0].title}` : ""}` : undefined, desc: "搜一次「今天有什么新闻」，不算今天的次数" },
						Button({ disabled: busy, onClick: test }, busy ? "搜索中" : "测一下")) : null,
					w.enabled ? Row({ title: "每天最多" }, Num({ min: 0, max: 500, value: perDay, "aria-label": "每天最多",
						onChange: (e) => setPerDay(e.target.value),
						onKeyDown: (e) => {
							if (e.isComposing) return;
							if (e.key === "Enter") { e.preventDefault?.(); blurOnEnter(e); }
							else if (e.key === "Escape") { e.preventDefault?.(); setPerDay(w.perDay ?? 20); markEscBlur(e); }
						},
						onBlur: (e) => { if (consumeEsc(e)) return undefined; if (perDay === "" || !Number.isFinite(Number(perDay))) { setPerDay(w.perDay ?? 20); return undefined; } if (Number(perDay) !== (w.perDay ?? 20)) return save({}); return undefined; } }), Muted("次")) : null),
				Group({ title: "会话工具权限" },
					Row({
						title: "聊天会话能用哪些工具",
						hint: w.sessionAllow === "all"
							? "当前所有聊天会话均可使用宿主全部工具（run_code 除外），修改后需在 DSH 重开会话生效"
							: "仅记忆+上网最安全；调整权限后已打开的会话需在 DSH 重开一次才生效",
						desc: "只放记忆和上网最安全；「只对主人放开」是主人的私聊会话放开宿主全部工具（其他人不变），「全放开」是所有聊天会话都放。放开后已开着的会话要在 DSH 里重开一次才生效。run_code 始终不放行"
					},
						h(Seg, { label: "聊天会话能用哪些工具", value: w.sessionAllow ?? "memory", onChange: (v) => saveSessionAllow(v), options: [
							{ value: "memory", label: "只记忆+上网" }, { value: "master", label: "只对主人放开" }, { value: "all", label: "全放开" }
						] })),
					Row({
						title: "主人私聊额外放行的工具",
						hint: "只对主人的私聊会话生效；填宿主已注册的工具名，逗号或换行分隔",
						desc: "比如 search_meme_wiki。宿主没注册的名字会被忽略；run_code 始终不放行，改完在 DSH 里重开会话生效",
						stack: true
					},
						Area({ value: extraAllow, "aria-label": "主人私聊额外放行的工具", placeholder: "工具名，逗号或换行分隔，例如 search_meme_wiki",
							onChange: (e) => setExtraAllow(e.target.value),
							onSubmit: blurOnEnter,
							onKeyDown: (e) => {
								if (e.isComposing) return;
								if (e.key === "Escape") { e.preventDefault?.(); setExtraAllow((w.extraAllow ?? []).join(", ")); markEscBlur(e); }
							},
							onBlur: (e) => { if (consumeEsc(e)) return undefined; return saveExtraAllow(); } })),
					Row({
						title: "桌面会话继承主人身份",
						hint: w.desktopAsMaster !== false ? "当前任何 DSH 桌面会话均可视为主人并读取全部私聊记忆，共用机器建议关闭" : undefined,
						desc: "开着时任何 DSH 桌面会话都被当成主人，recall 能读到全部私聊记忆。同一台机器既跑工作会话又跑 QQ 人格时建议关掉"
					},
						h(Switch, { label: "桌面会话继承主人身份", checked: w.desktopAsMaster !== false, onChange: (v) => saveDesktopAsMaster(v) })),
					Row({
						title: "桌面宠物互通令牌",
						hint: petToken
							? "明文仅展示这一次，请立即复制保存到桌宠端配置"
							: (!data.desktopPet?.hasToken ? "未生成令牌时桌宠互通已关闭，生成后再配置到桌宠端" : undefined),
						desc: (data.desktopPet?.hasToken ? `桌宠端调用 /life/* 需带这个令牌（Authorization: Bearer …）。${petToken ? "请复制到桌宠端配置 —— 它只显示这一次" : "已配置"}` : "未生成令牌，桌宠端无法调用 /life/*")
					},
						data.desktopPet?.hasToken
							? (petToken
								? h("span", { className: "fs-token-row" },
									State("done", petToken),
									Button({ variant: "ghost", onClick: copyPetToken }, copiedPetToken ? "已复制" : "复制"))
								: State("done", data.desktopPet?.tokenMasked ?? ""))
							: null,
						Button({ disabled: busy, onClick: () => petTokenAction("generate") }, data.desktopPet?.hasToken ? "重新生成" : "生成令牌"),
						data.desktopPet?.hasToken ? Button({ disabled: busy, onClick: () => petTokenAction("revoke") }, "撤销") : null)));
		}

		/** 语音：听 QQ 语音 + 发语音 */
		function Voice({ api, notify, ui, goSetting }) {
			const { h, Group, Row, Switch, Input, Secret, Seg, Select, Num, Muted, State, Button, Empty, Dot, Skeleton, Fold, useConfirm } = ui;
			const [confirm, confirmNode] = useConfirm();
			const [v, load, setV, retry, retrying] = useLoad(api, "/voice/state");
			const [form, setForm] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [playing, setPlaying] = react.useState(false);
			const [say, setSay] = react.useState("你好呀，我是鱼。");
			const audioRef = react.useRef(null);
			const savedRef = react.useRef(null);
			const snapshotOf = (src) => ({
				sttBaseURL: src.stt?.baseURL ?? "", sttApiKey: "", ttsBaseURL: src.tts?.baseURL ?? "", ttsApiKey: "",
				sttModel: src.sttModel, ttsModel: src.ttsModel, ttsVoice: src.ttsVoice, ttsPerDay: src.ttsPerDay, sttPerDay: src.sttPerDay, maxChars: src.maxChars, timeoutSec: src.timeoutSec,
				sttProvider: src.sttProvider ?? "",
				ttsProvider: src.ttsProvider ?? "", volcAppId: src.volcAppId ?? "", volcCluster: src.volcCluster ?? "", volcResourceId: src.volcResourceId ?? "",
				avEnabled: src.autoVoice?.enabled === true,
				avCooldownMinutes: src.autoVoice?.cooldownMinutes ?? 8,
				avMaxPerDay: src.autoVoice?.maxPerDay ?? 15,
				avGroup: src.autoVoice?.group !== false,
				avPrivate: src.autoVoice?.private !== false
			});
			react.useEffect(() => () => {
				if (audioRef.current) {
					audioRef.current.onended = null;
					audioRef.current.onerror = null;
					audioRef.current.pause();
					audioRef.current = null;
				}
			}, []);
			react.useEffect(() => {
				if (v && !v.error && form === null) {
					const snap = snapshotOf(v);
					savedRef.current = snap;
					setForm(snap);
				}
			}, [v, form]);
			const loadingView = typeof Skeleton === "function" ? Skeleton({ variant: "group", rows: 5 }) : Empty(Dot("ongoing"));
			if (!v) return loadingView;
			if (v.error) return renderError(ui, "语音状态读不到", v.error, retry, retrying);
			if (!form) return loadingView;
			const stt = v.stt ?? {};
			const tts = v.tts ?? {};
			// 选了火山，或者没选但地址 / 模型看着像火山，就把火山的几行露出来
			const ttsVolc = form.ttsProvider === "volcengine" || (form.ttsProvider === "" && (/openspeech|bytedance/i.test(form.ttsBaseURL || tts.effectiveBaseURL || "") || /^(volc|doubao)/i.test(form.ttsModel || v.ttsModel || "")));
			// 火山新版控制台只给 API Key（没有 AppID）→ V3；填了 AppID 才是老版 AppID + Token
			const volcV3 = String(form.volcAppId ?? "").trim() === "";
			// 听那边同理：选了就看选的，没选就按地址 / 模型猜（跟服务端 voice.js 的判定保持一致）
			const sttSrc = (form.sttBaseURL || stt.effectiveBaseURL || "") + " " + (form.sttModel || v.sttModel || "");
			const sttDash = form.sttProvider === "dashscope" || (form.sttProvider === "" && /dashscope|antdigital|maas\.aliyuncs/i.test(sttSrc) || (form.sttProvider === "" && /qwen[\d.]*-asr|paraformer/i.test(form.sttModel || v.sttModel || "")));
			const sttMini = form.sttProvider === "minimax" || (form.sttProvider === "" && /minimax/i.test(form.sttBaseURL || stt.effectiveBaseURL || ""));
			const ttsMini = form.ttsProvider === "minimax" || (form.ttsProvider === "" && /minimax/i.test(form.ttsBaseURL || tts.effectiveBaseURL || ""));
			const ttsDash = form.ttsProvider === "dashscope" || (form.ttsProvider === "" && /dashscope|antdigital|maas\.aliyuncs/i.test(form.ttsBaseURL || tts.effectiveBaseURL || ""));
			const patch = (p) => setForm((f) => ({ ...f, ...p }));
			const numOr = (val, fallback, min, max) => {
				if (val === "" || val == null) return fallback;
				const n = Number(val);
				if (!Number.isFinite(n)) return fallback;
				return Math.min(max, Math.max(min, n));
			};
			const STR_FIELDS = ["sttBaseURL", "ttsBaseURL", "sttModel", "ttsModel", "ttsVoice", "sttProvider", "ttsProvider", "volcAppId", "volcCluster", "volcResourceId"];
			const NUM_FIELDS = ["ttsPerDay", "sttPerDay", "maxChars", "timeoutSec"];
			async function save(p = {}) {
				const next = { ...form, ...p };
				const keys = {};
				for (const k of ["sttApiKey", "ttsApiKey"]) if (String(next[k] ?? "").trim() !== "") keys[k] = String(next[k]).trim();
				const { sttApiKey: _a, ttsApiKey: _b, ...rest } = next;
				const nums = {
					ttsPerDay: numOr(next.ttsPerDay, v.ttsPerDay, 0, 500),
					sttPerDay: numOr(next.sttPerDay, v.sttPerDay, 0, 2000),
					maxChars: numOr(next.maxChars, v.maxChars, 10, 200),
					timeoutSec: numOr(next.timeoutSec, v.timeoutSec, 5, 300)
				};
				if (Object.keys(p).length === 0 && Object.keys(keys).length === 0 && savedRef.current) {
					const base = savedRef.current;
					const same = STR_FIELDS.every((k) => String(rest[k] ?? "") === String(base[k] ?? ""))
						&& NUM_FIELDS.every((k) => Number(nums[k]) === Number(base[k]));
					if (same) {
						if (NUM_FIELDS.some((k) => String(form[k] ?? "") !== String(nums[k]))) patch(nums);
						return;
					}
				}
				const appliedV = {};
				const prevVSnap = {};
				const appliedForm = {};
				const prevFormSnap = {};
				for (const [k, val] of Object.entries(p)) {
					appliedV[k] = val;
					prevVSnap[k] = v[k];
					if (Object.prototype.hasOwnProperty.call(form, k)) {
						appliedForm[k] = val;
						prevFormSnap[k] = form[k];
					}
				}
				const rollbackVoice = () => {
					if (Object.keys(appliedV).length > 0) {
						setV((cur) => {
							if (!cur || cur.error) return cur;
							const out = { ...cur };
							let changed = false;
							for (const [k, val] of Object.entries(appliedV)) {
								if (cur[k] === val) { out[k] = prevVSnap[k]; changed = true; }
							}
							return changed ? out : cur;
						});
					}
					if (Object.keys(appliedForm).length > 0) {
						setForm((cur) => {
							if (!cur) return cur;
							const out = { ...cur };
							let changed = false;
							for (const [k, val] of Object.entries(appliedForm)) {
								if (cur[k] === val) { out[k] = prevFormSnap[k]; changed = true; }
							}
							return changed ? out : cur;
						});
					}
				};
				patch(nums);
				if (Object.keys(appliedV).length > 0) setV((cur) => (cur && !cur.error ? { ...cur, ...appliedV } : cur));
				try {
					const r = await api("POST", "/voice/config", { ...rest, ...keys, ...nums, ...p });
					if (r?.ok) {
						savedRef.current = { ...rest, ...nums, sttApiKey: "", ttsApiKey: "" };
						if (Object.keys(keys).length > 0) patch({ sttApiKey: "", ttsApiKey: "" });
						load();
					} else {
						rollbackVoice();
						notify(r?.error ?? "保存失败");
					}
				} catch (err) {
					rollbackVoice();
					notify(String(err instanceof Error ? err.message : err) || "保存失败");
				}
			}
			async function setIncoming(x) {
				if (x && !(await confirm({ title: "保存 QQ 语音", description: "会把需要回复的好友私聊或白名单群语音以未加密文件保存到本机，最多 30 条；备份和复制件需另行清理。继续吗？" }))) return;
				await save({ saveIncoming: x });
			}
			async function clearIncoming() {
				if (!(await confirm({ title: "清空 QQ 语音", description: "永久删除插件保存的入站语音；备份和复制件需另行清理。继续吗？", danger: true }))) return;
				setBusy(true);
				try {
					const r = await api("POST", "/voice/clear-incoming", {});
					if (r?.ok) { notify(`已清理 ${r.removed} 条`); load(); } else notify(r?.error ?? "清理失败");
				} finally {
					setBusy(false);
				}
			}
			const stopAudio = () => {
				if (audioRef.current) {
					audioRef.current.onended = null;
					audioRef.current.onerror = null;
					audioRef.current.pause();
					audioRef.current = null;
				}
				setPlaying(false);
			};
			async function test() {
				if (say.trim() === "" || busy) return;
				setBusy(true);
				const r = await api("POST", "/voice/test", { text: say });
				setBusy(false);
				if (!r?.ok) { notify(r?.error ?? "试听失败"); return; }
				try {
					stopAudio();
					const a = new Audio(`data:${r.mediaType};base64,${r.base64}`);
					audioRef.current = a;
					a.onended = () => { if (audioRef.current === a) { audioRef.current = null; setPlaying(false); } };
					a.onerror = () => { if (audioRef.current === a) { audioRef.current = null; setPlaying(false); } };
					setPlaying(true);
					await a.play();
				} catch {
					stopAudio();
					notify("浏览器没能播放");
				}
				load();
			}
			const field = (k, props) => Input({
				value: form[k] ?? "",
				onChange: (e) => patch({ [k]: e.target.value }),
				onSubmit: blurOnEnter,
				onEscape: (e) => { patch({ [k]: savedRef.current?.[k] ?? "" }); markEscBlur(e); },
				onBlur: (e) => { if (consumeEsc(e)) return undefined; return save(); },
				...props
			});
			const numField = (k, props) => Num({
				value: form[k],
				onChange: (e) => patch({ [k]: e.target.value }),
				onKeyDown: (e) => {
					if (e.isComposing) return;
					if (e.key === "Enter") { e.preventDefault?.(); blurOnEnter(e); }
					else if (e.key === "Escape") { e.preventDefault?.(); patch({ [k]: savedRef.current?.[k] ?? v[k] }); markEscBlur(e); }
				},
				onBlur: (e) => { if (consumeEsc(e)) return undefined; return save(); },
				...props
			});
			const keyHint = (x) => (x.hasOwnKey ? x.keyMasked : x.keyFrom === "shared" ? `沿用公用的 key（${v.apiKeyMasked}）` : x.keyFrom === "embedding" ? "沿用记忆检索的 key" : "sk-…");
			const keyField = (k, x, label) => h(Secret, {
				label, value: form[k], placeholder: keyHint(x),
				onChange: (e) => patch({ [k]: e.target.value }),
				onSubmit: blurOnEnter,
				onEscape: (e) => { patch({ [k]: "" }); markEscBlur(e); },
				onBlur: (e) => { if (consumeEsc(e)) return undefined; if (String(form[k]).trim() !== "") return save(); return undefined; }
			});
			const sideState = (x, left) => (!v.enabled ? null : !x.ready ? State("warning", x.hasKey ? "还差点配置" : "还没有 key") : State("done", `今天还能 ${left} 条`));
			const status = !v.enabled ? null : !stt.hasKey && !tts.hasKey ? State("warning", "还没有 key") : v.lastError ? State("error", v.lastError) : null;
			const on = v.enabled === true;
			const foldVoiceFiles = !v.saveIncoming && !v.desktopTts && !(v.incomingCount > 0);
			const voiceFileRows = [
				Row({ key: "saveIncoming", title: "保存收到的 QQ 语音", desc: `仅保存需回复的好友私聊和明确白名单群语音，最多 30 条；未加密。目录：${v.incomingDir}。受限会话的 sound_read 仅能分析本轮单一说话人文件；已放开工具的会话保留原有权限。安装插件后可能需要重开会话。` }, h(Switch, { label: "保存收到的 QQ 语音", checked: v.saveIncoming === true, onChange: setIncoming })),
				Row({ key: "clearIncoming", title: "清理 QQ 语音", desc: v.filesError || `当前 ${v.incomingCount ?? 0} 条；不删除备份或复制件` }, Button({ disabled: (v.incomingCount ?? 0) === 0 || busy, onClick: clearIncoming }, "清空")),
				Row({ key: "desktopTts", title: "DSH 里鱼的会话生成本地语音", desc: `仅将独立的 [语音] 段生成文件，使用「说」的服务与配额；不会发送 QQ。超字数或失败保留文字。最多保留 30 条，目录：${v.desktopDir}${v.desktopLatest ? `；最近：${v.desktopLatest}` : ""}` }, h(Switch, { label: "DSH 里鱼的会话生成本地语音", checked: v.desktopTts === true, onChange: (x) => save({ desktopTts: x }) }))
			];
			const savedVolc = savedRef.current ?? v;
			const volcDefaultsUntouched = String(savedVolc?.volcAppId ?? "").trim() === ""
				&& String(savedVolc?.volcResourceId ?? "").trim() === ""
				&& String(savedVolc?.volcCluster ?? "").trim() === "";
			const volcRows = ttsVolc ? [
				Row({ key: "volcAppId", title: "AppID", desc: "老版控制台（V1）才填；新版留空，走 API Key + V3" }, field("volcAppId", { placeholder: "留空 = 新版 API Key 模式", "aria-label": "火山的 AppID" })),
				!volcV3 ? Row({ key: "volcCluster", title: "集群", desc: "普通合成填 volcano_tts；声音复刻填 volcano_icl" }, field("volcCluster", { placeholder: "volcano_tts", "aria-label": "火山的集群" })) : null,
				volcV3 ? Row({ key: "volcResourceId", title: "Resource ID", desc: "V3 的模型版本，一般不用改" }, field("volcResourceId", { placeholder: "seed-tts-2.0", "aria-label": "火山的 Resource ID" })) : null
			] : [];
			const foldTts = v.speak === "never" && !v.desktopTts;
			const ttsRows = [
				Row({ key: "ttsProvider", title: "服务商", desc: "自动也认；火山引擎新版控制台填 API Key 就行，老版还要 AppID" },
					Select({ value: form.ttsProvider, "aria-label": "说的服务商", onChange: (e) => { const x = e.target.value; patch({ ttsProvider: x }); save({ ttsProvider: x }); } },
						...TTS_PROVIDERS.map((o) => h("option", { key: o.value, value: o.value }, o.label)))),
				Row({ key: "ttsBaseURL", title: "接口地址", desc: ttsMini ? "MiniMax 填 https://api.minimax.cn/v1" : ttsDash ? "阿里百炼 / 蚂蚁数科填 https://maas-api.antdigital.com 或 https://dashscope.aliyuncs.com（带不带 /v1 都行）" : "小米 MiMo 填它的地址就行，会自动换成 MiMo 的调用方式；火山填 https://openspeech.bytedance.com" }, field("ttsBaseURL", { placeholder: tts.effectiveBaseURL || "https://api.siliconflow.cn/v1", "aria-label": "说的接口地址" })),
				Row({ key: "ttsApiKey", title: "API Key", desc: ttsVolc ? (volcV3 ? "新版控制台给的 API Key" : "老版控制台的 Access Token") : "" }, keyField("ttsApiKey", tts, "说的 API Key")),
				Row({ key: "ttsModel", title: "模型" }, field("ttsModel", { "aria-label": "说的模型" })),
				Row({ key: "ttsVoice", title: "音色", desc: ttsVolc && volcV3 ? "V3 只认 2.0 音色（*_uranus_bigtts）；声音复刻要先在火山开通" : ttsDash ? "qwen3-tts-flash 常用音色：Cherry / Serena / Ethan 等" : "" }, field("ttsVoice", { "aria-label": "音色", placeholder: ttsVolc ? (volcV3 ? "zh_female_shuangkuaisisi_uranus_bigtts" : "zh_female_qingxin") : ttsDash ? "Cherry" : "" })),
				ttsVolc
					? (typeof Fold === "function"
						? Fold({
							title: "火山引擎高级设置",
							defaultOpen: !volcDefaultsUntouched,
							summary: volcV3
								? (String(form.volcResourceId ?? "").trim() ? `V3 · ${form.volcResourceId}` : "新版 V3 默认（seed-tts-2.0）")
								: `老版 V1 · ${form.volcAppId}`
						}, ...volcRows)
						: h(react.Fragment, null, ...volcRows))
					: null
			];
			return h(react.Fragment, null,
				Group({},
					Row({ title: "启用语音", desc: on ? "听和说可以用不同的服务，各填各的；地址或 key 留空就沿用另一组 / 记忆检索的" : "能听懂 QQ 语音，也会偶尔发语音" },
						status,
						on && !stt.hasKey && !tts.hasKey && typeof goSetting === "function"
							? Button({ variant: "ghost", onClick: () => goSetting("retrieval") }, "去配记忆检索")
							: null,
						h(Switch, { label: "启用语音", checked: on, onChange: (x) => save({ enabled: x }) })),
					on ? Row({ title: "什么时候发语音" }, h(Seg, { label: "什么时候发语音", value: v.speak, options: SPEAK, onChange: (x) => save({ speak: x }) })) : null),
				on
					? (foldVoiceFiles && typeof Fold === "function"
						? Fold({ title: "语音文件", summary: "未保存本地文件" }, ...voiceFileRows)
						: Group({ title: "语音文件" }, ...voiceFileRows))
					: null,
				on ? Group({ title: "语音转文字", aside: sideState(stt, v.sttLeft) },
					Row({ title: "服务商", desc: "百炼和 MiniMax 的端点跟 OpenAI 不一样，选错了会一直「听不到」" },
						Select({ value: form.sttProvider, "aria-label": "听的服务商", onChange: (e) => { const x = e.target.value; patch({ sttProvider: x }); save({ sttProvider: x }); } },
							...STT_PROVIDERS.map((o) => h("option", { key: o.value, value: o.value }, o.label)))),
					Row({ title: "接口地址", desc: sttDash ? "阿里百炼填 https://dashscope.aliyuncs.com/compatible-mode/v1；蚂蚁数科填 https://maas-api.antdigital.com/v1" : sttMini ? "MiniMax 填 https://api.minimax.cn/v1" : "" }, field("sttBaseURL", { placeholder: stt.effectiveBaseURL || "https://api.siliconflow.cn/v1", "aria-label": "听的接口地址" })),
					Row({ title: "API Key" }, keyField("sttApiKey", stt, "听的 API Key")),
					Row({ title: "模型", desc: sttDash ? "百炼用 qwen3-asr-flash" : sttMini ? "MiniMax 用 asr-1.0" : "" }, field("sttModel", { "aria-label": "听的模型" })),
					Row({ title: "每天最多" }, numField("sttPerDay", { min: 0, max: 2000, "aria-label": "每天最多听" }), Muted("条"))) : null,
				on
					? (foldTts && typeof Fold === "function"
						? Fold({ title: "文字转语音", summary: "当前不主动发语音" }, ...ttsRows)
						: Group({ title: "文字转语音", aside: sideState(tts, v.ttsLeft) }, ...ttsRows))
					: null,
				on ? Group({ title: "语音限额与试听" },
					v.speak !== "never" ? Row({ title: "一条语音最多" }, numField("maxChars", { min: 10, max: 200, "aria-label": "字数" }), Muted("字")) : null,
					Row({ title: "每天最多" }, numField("ttsPerDay", { min: 0, max: 500, "aria-label": "每天最多说" }), Muted("条")),
					Row({ title: "自动语音", desc: "普通回复在冷却与每日额度内主动用语音说一小段（被点名要语音不受限）" },
						h(Switch, { label: "自动语音", checked: form.avEnabled === true, onChange: (x) => { patch({ avEnabled: x }); save({ autoVoice: { enabled: x, cooldownMinutes: numOr(form.avCooldownMinutes, 8, 1, 1440), maxPerDay: numOr(form.avMaxPerDay, 15, 1, 200), group: form.avGroup !== false, private: form.avPrivate !== false } }); } })),
					form.avEnabled ? Row({ title: "自动语音冷却与额度" },
						Num({ min: 1, max: 1440, value: form.avCooldownMinutes, "aria-label": "冷却分钟", onChange: (e) => patch({ avCooldownMinutes: e.target.value }), onBlur: () => save({ autoVoice: { enabled: form.avEnabled === true, cooldownMinutes: numOr(form.avCooldownMinutes, 8, 1, 1440), maxPerDay: numOr(form.avMaxPerDay, 15, 1, 200), group: form.avGroup !== false, private: form.avPrivate !== false } }) }), Muted("分钟冷却"),
						Num({ min: 1, max: 200, value: form.avMaxPerDay, "aria-label": "每日上限", onChange: (e) => patch({ avMaxPerDay: e.target.value }), onBlur: () => save({ autoVoice: { enabled: form.avEnabled === true, cooldownMinutes: numOr(form.avCooldownMinutes, 8, 1, 1440), maxPerDay: numOr(form.avMaxPerDay, 15, 1, 200), group: form.avGroup !== false, private: form.avPrivate !== false } }) }), Muted("条/天"),
						h(Switch, { label: "群聊", checked: form.avGroup !== false, onChange: (x) => { patch({ avGroup: x }); save({ autoVoice: { enabled: form.avEnabled === true, cooldownMinutes: numOr(form.avCooldownMinutes, 8, 1, 1440), maxPerDay: numOr(form.avMaxPerDay, 15, 1, 200), group: x, private: form.avPrivate !== false } }); } }),
						h(Switch, { label: "私聊", checked: form.avPrivate !== false, onChange: (x) => { patch({ avPrivate: x }); save({ autoVoice: { enabled: form.avEnabled === true, cooldownMinutes: numOr(form.avCooldownMinutes, 8, 1, 1440), maxPerDay: numOr(form.avMaxPerDay, 15, 1, 200), group: form.avGroup !== false, private: x } }); } })) : null,
					Row({ title: "最多等", desc: "长一点的语音合成会超过 20 秒，等不到就白合成一次。听也共用这个上限" }, numField("timeoutSec", { min: 5, max: 300, "aria-label": "最多等几秒" }), Muted("秒")),
					tts.hasKey ? Row({ title: "试听" },
						Input({ value: say, onChange: (e) => setSay(e.target.value), onSubmit: () => { if (!playing && !busy && say.trim() !== "") test(); }, "aria-label": "试听的话" }),
						playing ? State("ongoing", "播放中…") : null,
						Button({ disabled: !playing && (busy || say.trim() === ""), onClick: playing ? stopAudio : test }, playing ? "停止" : (busy ? "合成中" : "播放"))) : null) : null, confirmNode);
		}

		function ModelsPane({ api, notify, ui, section = "models", goSetting }) {
			const { h, Empty, Dot, Skeleton } = ui;
			const [data, load, setData, retry, retrying] = useLoad(api, section === "voice" ? null : "/models/state");
			if (section === "voice") return h(Voice, { api, notify, ui, goSetting });
			if (data === null) return typeof Skeleton === "function" ? Skeleton({ variant: section === "usage" ? "hero" : "group", rows: 5 }) : Empty(Dot("ongoing"));
			if (data.error) return renderError(ui, "模型状态读不到", data.error, retry, retrying);
			const p = { data, setData, api, notify, load, ui };
			return h(react.Fragment, null,
				section === "models" ? h(FeatureModels, p) : null,
				section === "usage" ? h(Usage, p) : null,
				section === "web" ? h(Web, p) : null);
		}

		return { ModelsPane };
	}
});
