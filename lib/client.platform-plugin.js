/**
 * dsh-fish-soul — 已安装平台插件的正式通道页（client.platform-plugin.js，按需加载的包内分块）
 *
 * 主面板 client.js 用 require.async("./client.platform-plugin.js") 拿到 PlatformPluginPane；
 * api / 控件（props.ui）都由主面板传进来，分块自己不 require 主文件。
 *
 * 这一页跟 QQ / B站 / 抖音页同款结构：
 *   Group 卡片 → 第一行「<名称> 接入」+ 连接状态 + Switch（开关就是插件的 enabled 字段）
 *   → 下面依次是插件自报的 configFields（boolean 用 Switch、secret 用 Secret、lines 用 Area、text 用 Input）
 *   → 「操作」行放「保存配置」「重新连接」。
 *
 * 🔴 配置编辑只在这里有一份：目录页（client.platform-catalog.js）的已安装卡片只留
 *    名字 / 状态 / 「打开设置」/ 最近收到的 ID，避免两处各写一遍保存逻辑而行为漂移。
 *
 * 🔴 boolean 一律走 ui.Switch（插件统一的深色小拨动），**不许**再出现 input[type=checkbox]：
 *    原生蓝勾选框跟整页的黑色拨动开关不是一套视觉（主人截图反馈过）。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.platform-plugin.js",
	factory: (require) => {
		const react = require("react");

		/**
		 * 接入开关（第一行那个 Switch）只在插件自己声明了 enabled 时才出现：
		 * 插件没声明这个字段，就不渲染开关、保存体里也不写 enabled —— 免得凭空给人家造一个假开关。
		 */
		function declaresEnabled(fields, view) {
			if ((fields ?? []).some((f) => f?.key === "enabled")) return true;
			return view !== null && typeof view === "object" && Object.hasOwn(view, "enabled");
		}
		/** 草稿初值：secret 一律空（服务端只回 hasXxx 布尔，绝不回明文）。 */
		function initDraft(plugin) {
			const view = plugin?.configView ?? {};
			const fields = Array.isArray(plugin?.configFields) ? plugin.configFields : [];
			const out = declaresEnabled(fields, view) ? { enabled: view.enabled === true } : {};
			for (const f of plugin?.configFields ?? []) {
				if (f.key === "enabled") continue; // 接入开关单独占第一行，不在字段列表里重复
				if (f.type === "secret") out[f.key] = "";
				else if (f.type === "lines") out[f.key] = Array.isArray(view[f.key]) ? view[f.key].join("\n") : "";
				else if (f.type === "boolean") out[f.key] = view[f.key] === true;
				else out[f.key] = String(view[f.key] ?? "");
			}
			return out;
		}

		/**
		 * 保存体：boolean 恒为 true/false（不是 "true" 字符串）；secret 留空就**不出现**在体里，
		 * 免得把已存的密钥冲掉；lines 拆成去空行的数组。
		 */
		function buildBody(fields, draft, plugin) {
			const body = declaresEnabled(fields, plugin?.configView) ? { enabled: draft.enabled === true } : {};
			for (const f of fields) {
				if (f.key === "enabled") continue;
				if (f.type === "secret") { if (draft[f.key]) body[f.key] = draft[f.key]; }
				else if (f.type === "lines") body[f.key] = String(draft[f.key] ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
				else if (f.type === "boolean") body[f.key] = draft[f.key] === true;
				else body[f.key] = String(draft[f.key] ?? "").trim();
			}
			return body;
		}

		function PlatformPluginPane({ api, ui, plugin, refresh }) {
			const { h, Group, Row, Button, Switch, State, Input, Area, Secret } = ui;
			const [draft, setDraft] = react.useState(() => initDraft(plugin));
			const [busy, setBusy] = react.useState(false);
			const [msg, setMsg] = react.useState(null);
			const fields = Array.isArray(plugin?.configFields) ? plugin.configFields : [];
			// 插件被重新拉取后配置视图会换新对象，用它的指纹当依赖重置草稿
			const viewKey = JSON.stringify([plugin?.id, plugin?.configView ?? {}]);
			react.useEffect(() => { setDraft(initDraft(plugin)); }, [viewKey]);

			const setVal = (key, val) => setDraft((prev) => ({ ...prev, [key]: val }));

			const save = async (next) => {
				setBusy(true); setMsg(null);
				try {
					const r = await api("POST", `/ext-platforms/${plugin.id}/config`, buildBody(fields, next ?? draft, plugin));
					setMsg(r?.ok ? { ok: true, text: "已保存" } : { ok: false, text: r?.error || "保存失败" });
					if (r?.ok) refresh?.();
				} catch { setMsg({ ok: false, text: "保存失败" }); }
				finally { setBusy(false); }
			};

			const runAction = async (action, extra = {}) => {
				setBusy(true); setMsg(null);
				try {
					const r = await api("POST", `/ext-platforms/${plugin.id}/action`, { action, ...extra });
					setMsg(r?.ok ? { ok: true, text: r?.message || "操作完成" } : { ok: false, text: r?.error || "操作失败" });
					if (r?.ok) refresh?.();
				} catch { setMsg({ ok: false, text: "操作失败" }); }
				finally { setBusy(false); }
			};

			// 接入开关：拨一下立刻存，跟 QQ 页「QQ 接入」一个手感
			const onToggleEnabled = (value) => {
				const next = { ...draft, enabled: value === true };
				setDraft(next);
				save(next);
			};

			const st = plugin?.status ?? {};
			const showAccess = declaresEnabled(fields, plugin?.configView);
			const enabled = draft.enabled === true;
			const accessTitle = `${plugin?.name || plugin?.id || "平台"} 接入`;
			const status = !enabled ? null
				: st.connected === true ? State("done", "已连接")
					: st.lastError ? State("error", String(st.lastError))
						: State("ongoing", "连接中");

			const renderField = (f) => {
				const hint = f.hint || "";
				if (f.type === "boolean") {
					return Row({ key: f.key, title: f.label, hint },
						h(Switch, { label: f.label, checked: draft[f.key] === true, onChange: (v) => setVal(f.key, v === true) }));
				}
				if (f.type === "lines") {
					return Row({ key: f.key, title: f.label, hint },
						Area({ rows: 3, value: draft[f.key] ?? "", placeholder: f.placeholder || "", onChange: (e) => setVal(f.key, e.target.value) }));
				}
				if (f.type === "secret") {
					const hasSaved = plugin?.configView?.[f.hasKey || "hasSecret"] === true;
					return Row({ key: f.key, title: f.label, hint: hasSaved ? `${hint}（已保存，留空保持不变）`.trim() : hint },
						h(Secret, { label: f.label, value: draft[f.key] ?? "", placeholder: hasSaved ? "留空保持原密钥" : (f.placeholder || ""), onChange: (e) => setVal(f.key, e.target.value) }));
				}
				return Row({ key: f.key, title: f.label, hint },
					Input({ value: draft[f.key] ?? "", placeholder: f.placeholder || "", onChange: (e) => setVal(f.key, e.target.value) }));
			};

			return h("div", null,
				Group({ title: plugin?.name || plugin?.id || "平台插件" },
					showAccess ? Row({ title: accessTitle }, status, h(Switch, { label: accessTitle, checked: enabled, disabled: busy, onChange: onToggleEnabled })) : null,
					...fields.filter((f) => f.key !== "enabled").map(renderField),
					st.lastError ? Row({ title: "连接提示", hint: String(st.lastError) }) : null,
					st.voiceToolchain ? Row({ title: "语音工具链", hint: String(st.voiceToolchain) }) : null,
					msg ? Row({ title: msg.ok ? "状态" : "错误", hint: msg.text }) : null,
					Row({ title: "操作" },
						Button({ onClick: () => save(), disabled: busy }, "保存配置"),
						Button({ variant: "ghost", onClick: () => runAction("reconnect"), disabled: busy }, "重新连接"))));
		}

		return { PlatformPluginPane };
	}
});
