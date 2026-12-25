/**
 * dsh-fish-soul — 设置面板「问客服」页（client.support.js，按需加载的包内分块）
 *
 * 主面板 client.js 用 require.async("./client.support.js") 拿到 SupportPane；
 * api / notify / 控件（props.ui）都由主面板传进来，分块自己不 require 主文件。
 *
 * 这一页只做三件事：
 *   ① 顶部状态卡：把 /support/state 的脱敏快照说成人话（QQ 连上没、主人 QQ 填了没、模型能不能用）；
 *   ② 几个示例问题（点一下直接问）；
 *   ③ 聊天：用户右、客服左；离线分诊 / 被 defense 拦截的回答在气泡上标出来。
 *
 * 会话 id 只存在这个组件的 state 里（页面刷新就换新会话），和后端的内存会话对得上。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.support.js",
	factory: (require) => {
		const react = require("react");

		/** 一条气泡：用户右、客服左；mode 不是 model 就挂个标注。 */
		function bubble(ui, msg, key) {
			const { h, Tag, Muted } = ui;
			const mine = msg.role === "user";
			const offline = !mine && msg.mode === "offline";
			const blocked = !mine && msg.mode === "blocked";
			const warn = !mine && (msg.flags ?? []).some((f) => String(f).startsWith("inbound:"));
			return h("div", { key, className: `fs-support-row ${mine ? "fs-support-row-me" : "fs-support-row-bot"}` },
				h("div", { className: `fs-support-bubble ${mine ? "fs-support-bubble-me" : "fs-support-bubble-bot"}`, "data-mode": msg.mode ?? "model" },
					h("div", { className: "fs-support-text" }, msg.text ?? ""),
					offline || blocked || warn || (msg.terminated === true)
						? h("div", { className: "fs-support-meta" },
							offline ? Tag("离线分诊", "warning") : null,
							blocked ? Tag("已拦截", "danger") : null,
							warn ? Tag("需留意", "warning") : null,
							msg.terminated === true ? Tag("会话已重置", "outline") : null,
							offline ? Muted("本机没模型 / 模型没答上来，这条是按常见情况给的排查步骤") : null)
						: null));
		}

		function SupportPane({ api, ui }) {
			const { h, Group, Row, Button, Tag, Muted, Notice, Empty, Skeleton } = ui;
			const [state, setState] = react.useState(null);
			const [err, setErr] = react.useState("");
			const [input, setInput] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [sessionId, setSessionId] = react.useState("");
			const [messages, setMessages] = react.useState([]);

			const load = react.useCallback(async () => {
				try {
					const r = await api("GET", "/support/state");
					if (r?.ok === true) { setState(r); setErr(""); }
					else setErr(r?.error ?? "客服状态读不到");
				} catch {
					setErr("客服状态读不到");
				}
			}, [api]);
			react.useEffect(() => { load(); }, [load]);

			const ask = react.useCallback(async (text) => {
				const q = String(text ?? "").trim();
				if (q === "" || busy) return;
				setBusy(true);
				setInput("");
				setMessages((prev) => [...prev, { role: "user", text: q, mode: "model" }]);
				try {
					const r = await api("POST", "/support/ask", sessionId === "" ? { text: q } : { sessionId, text: q });
					if (typeof r?.sessionId === "string" && r.sessionId !== "") setSessionId(r.sessionId);
					if (r?.ok === true) {
						setMessages((prev) => [...prev, {
							role: "support", text: r.reply ?? "", mode: r.mode ?? "model",
							flags: Array.isArray(r.flags) ? r.flags : [], terminated: r.terminated === true
						}]);
					} else {
						setMessages((prev) => [...prev, { role: "support", text: r?.error ?? "没问成，再试一次", mode: "blocked", flags: ["error"] }]);
					}
				} catch {
					setMessages((prev) => [...prev, { role: "support", text: "请求没发出去（插件后台连不上）", mode: "blocked", flags: ["error"] }]);
				} finally {
					setBusy(false);
				}
			}, [api, busy, sessionId]);

			if (err !== "") {
				return Notice({ title: "问客服暂时用不了", desc: err, tone: "error", onRetry: load });
			}
			if (state === null) return typeof Skeleton === "function" ? Skeleton({ variant: "group", rows: 5 }) : Empty({ title: "读取中…" });

			const snap = state.snapshot ?? {};
			const qq = snap.qq ?? {};
			const on = snap.onboarding ?? {};
			const modelOk = state.modelAvailable === true;
			const questions = Array.isArray(state.questions) ? state.questions : [];
			const qqLine = qq.connected === true
				? `已连上${qq.nickname ? `（${qq.nickname}）` : ""}${qq.friendCount != null ? ` · ${qq.friendCount} 位好友` : ""}`
				: (qq.enabled === true ? `没连上${qq.lastError ? `：${qq.lastError}` : "（看「平台 → QQ」顶部那句红字）"}` : "QQ 接入没打开");

			const statusCard = Group({
				title: "现在的情况",
				tip: "只带「有没有填、连没连上」这种结论，不带任何 Key / 令牌",
				aside: modelOk ? Tag("模型可用", "success") : Tag("离线分诊", "warning")
			},
				Row({ title: "QQ 连接", hint: qqLine }),
				Row({ title: "主人 QQ", hint: qq.masterQqFilled === true ? "已填" : "还没填（她认不出谁是你）" }),
				Row({ title: "群白名单", hint: `${qq.groupAllowCount ?? 0} 个群${qq.allGroups === true ? "（或「所有群」已开）" : " · 群里只听点名"}` }),
				Row({ title: "首次引导", hint: `${on.done ?? 0}/${on.total ?? 0} 步完成` }),
				Row({ title: "版本", hint: `v${snap.pluginVersion ?? "?"} · Node ${snap.nodeVersion ?? "?"}` }),
				modelOk ? null : Row({ title: "模型", hint: "DSH 里还没配模型 —— 这几条回答是按常见情况给的离线排查步骤" }));

			const sampleCard = questions.length === 0 ? null : Group({ title: "常见问题（点一下就问）" },
				h("div", { className: "fs-support-samples" },
					questions.map((q, i) => Button({ key: `q${i}`, variant: "ghost", disabled: busy, className: "fs-support-sample", onClick: () => ask(q) }, q))));

			const chatCard = Group({
				title: "问问看",
				tip: "别把 API Key、访问令牌、cookie 贴进来 —— 贴了会被拦住"
			},
				messages.length === 0
					? Empty({ title: "还没问过", desc: "挑上面的示例问题，或者把你卡住的现象打进来（哪一步、屏幕上写的是什么）" })
					: h("div", { className: "fs-support-log" }, messages.map((m, i) => bubble(ui, m, `m${i}`))),
				h("div", { className: "fs-support-bar" },
					h("input", {
						className: "fs-input fs-support-input",
						value: input,
						placeholder: "比如：群里 @ 她也不说话",
						"aria-label": "问客服的输入框",
						disabled: busy,
						onChange: (e) => setInput(e?.target?.value ?? ""),
						onKeyDown: (e) => { if (e?.key === "Enter" && !e?.isComposing) { e.preventDefault?.(); ask(input); } }
					}),
					Button({ disabled: busy || input.trim() === "", onClick: () => ask(input) }, busy ? "想想…" : "发送")));

			return h(react.Fragment, null, statusCard, sampleCard, chatCard);
		}

		return { SupportPane };
	}
});
