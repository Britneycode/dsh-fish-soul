/**
 * dsh-fish-soul — 桌面端设置面板（client.js）
 *
 * 真源：业务逻辑见 DESIGN-fish-soul.md；接口契约见 lib/routes.js（100% 走 /api/plugins/fish-soul/*）。
 *
 * 宿主契约：
 *  - window.__ModuleLoader__.load({ id, factory })，exports.apply / inject；inject: ["slots"]
 *  - 通过 settings.section 保留设置入口；在宿主支持时通过 main + sidebar.panellist 注册独立页；样式随组件挂载 / 卸载
 *  - 优先使用宿主提供的 @deepseek-ai/dsh-client-ui-primitives；旧宿主缺失时基础控件降级，
 *    个别需要专用语义与布局的控件使用插件局部实现（lib/panel.css，fs- 前缀）
 *
 * 设计信条：Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.
 *  - DeepSeek Harness 工作台骨架：主页与设置页共用两级顶部导航 | 居中主任务流 | 按需展开的详情面板
 *  - 动态 / 整理记录渲染成单行步骤胶囊（<details>），默认收起，点开看原因与想起的记忆
 *  - 平铺紧凑行（标题左 / 控件右），1px 低对比分隔；Row 的 desc 只作悬停提示，meta（实时状态）用等宽小字
 *  - 状态 = 一颗 StateDot + 一个短句；只在出问题时多说一句
 *  - 依赖总开关的设置，总开关关着就不显示
 *  - 只改视图层：状态、事件、接口调用保持原样
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		// 新版宿主把官方组件作为共享模块提供；旧宿主无此模块时保留原控件。
		/** @type {any} */
		let primitives = null;
		try { primitives = require("@deepseek-ai/dsh-client-ui-primitives"); } catch { /* 旧宿主 */ }

		const inject = ["slots"];
		const PLUGIN_ID = "dsh-fish-soul";
		const API = "/api/plugins/fish-soul";
		const h = react.createElement;
		const cx = (...names) => names.filter(Boolean).join(" ");
		const useIsoLayoutEffect = react.useLayoutEffect ?? react.useEffect;
		const prefersReducedMotion = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && Boolean(window.matchMedia("(prefers-reduced-motion: reduce)")?.matches);

		// ── 通信层：fail-open（任何请求失败都不抛到宿主） ──
		// opts.raw：body 直接当原始二进制发（File/Blob/Buffer），不做 JSON 序列化。
		// 大文件上传走这条：base64 有 33% 膨胀 + 客户端 4× 峰值内存，服务端还要再吃 2.4×。
		async function api(method, path, body, opts = {}) {
			const raw = opts?.raw === true;
			try {
				const response = await fetch(API + path, {
					method,
					headers: raw
						? { "content-type": (body && body.type) || "application/octet-stream" }
						: { "content-type": "application/json" },
					...(body !== undefined ? { body: raw ? body : JSON.stringify(body) } : {})
				});
				const data = await response.json().catch(() => null);
				if (response.status === 503 && data && (data.starting || data.failed)) {
					const at = data.step ? `第 ${data.stepIndex}/${data.stepTotal} 步「${data.step}」` : "";
					return { ok: false, error: data.failed ? `插件启动失败${at ? "，挂在" + at : ""}：${data.error ?? "未知原因"}（详见宿主日志）` : `插件还在启动${at ? "（" + at + "）" : ""}，稍等再刷新` };
				}
				if (data) return data;
				if (response.status === 404) return { ok: false, error: "HTTP 404：插件后台没加载，或宿主没把请求转给插件。请看宿主日志里有没有「[fish-soul] 启动闸门已挂」" };
				return { ok: false, error: `HTTP ${response.status}` };
			} catch (error) {
				return { ok: false, error: String(error instanceof Error ? error.message : error) };
			}
		}

		// 样式只拉一次；<style> 作为面板的子元素渲染，面板卸载即移除
		let cssPromise = null;
		function useCss() {
			const [css, setCss] = react.useState(null);
			react.useEffect(() => {
				let alive = true;
				cssPromise ??= fetch(`${API}/ui/panel.css`).then((r) => (r.ok ? r.text() : "")).catch(() => "");
				cssPromise.then((text) => { if (alive) setCss(text); if (text === "") cssPromise = null; });
				return () => { alive = false; };
			}, []);
			return css;
		}

		const pad = (n) => String(n).padStart(2, "0");
		const fmtClock = (ms) => {
			if (typeof ms !== "number" || !Number.isFinite(ms)) return "--:--";
			const d = new Date(ms);
			return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
		};
		const fmtDueAt = (ms) => {
			if (typeof ms !== "number" || !Number.isFinite(ms)) return "--";
			const d = new Date(ms);
			return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
		};
		function relTime(ms, nowMs) {
			if (typeof ms !== "number" || !Number.isFinite(ms)) return "--";
			const m = Math.floor(Math.max(0, nowMs - ms) / 60000);
			if (m < 1) return "刚刚";
			if (m < 60) return `${m} 分钟前`;
			const hr = Math.floor(m / 60);
			return hr < 24 ? `${hr} 小时前` : `${Math.floor(hr / 24)} 天前`;
		}

		// ── 控件：参考 dsh-ui-primitives，自包含以兼容插件加载器 ──
		const ICONS = {
			eye: "M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z",
			eyeOff: "M3 3l18 18 M10.6 10.6a2.5 2.5 0 0 0 3.4 3.4 M9.9 5.2A10.8 10.8 0 0 1 12 5c6.4 0 10 7 10 7a18.2 18.2 0 0 1-4 4.8 M6.6 6.6A18.3 18.3 0 0 0 2 12s3.6 7 10 7c1.6 0 3.1-.4 4.4-1.1",
			close: "M7 7l10 10M17 7 7 17",
			refresh: "M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6",
			chevron: "m7 10 5 5 5-5", chevronUp: "m7 14 5-5 5 5",
			edit: "M4 20h4L18.5 9.5a2.1 2.1 0 0 0-4-4L4 16v4Z M13.5 6.5l4 4",
			sidebar: "M4 5h16v14H4Z M9 5v14",
			info: "M12 8h.01 M11 12h1v5h1 M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z",
			search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z M20 20l-4-4",
			group_memory: "M12 3 3 7.5 12 12l9-4.5L12 3Z M3 12l9 4.5 9-4.5 M3 16.5l9 4.5 9-4.5",
			group_character: "M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3Z M19 16v3 M20.5 17.5h-3",
			group_daily: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Z M12 8v4l3 2",
			group_channels: "M4 11a9 9 0 0 1 9 9 M4 4a16 16 0 0 1 16 16 M5 19a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z",
			group_models: "M9 4v2 M15 4v2 M9 18v2 M15 18v2 M4 9h2 M4 15h2 M18 9h2 M18 15h2 M6 6h12v12H6Z M10 10h4v4h-4Z",
			group_system: "M4 6h16 M4 12h16 M4 18h16 M9 4v4 M15 10v4 M10 16v4",
			guide: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z M15 9l-2 4-4 2 2-4 4-2Z"
		};
		const ICON_COMPONENTS = { close: "IconCloseOutlineRegular", refresh: "IconRefreshOutlineRegular", chevron: "IconChevronDownOutlineRegular", chevronUp: "IconChevronUpOutlineRegular", edit: "IconEditOutlineRegular", sidebar: "IconPanelLeftOutlineRegular", info: "IconInfoOutlineRegular" };
		const Icon = (name, size = 16, className) => primitives?.[ICON_COMPONENTS[name]] ? h(primitives[ICON_COMPONENTS[name]], { size, ...(className ? { className } : {}), "aria-hidden": true })
			: h("svg", { ...(className ? { className } : {}), width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, h("path", { d: ICONS[name] }));

		function Switch({ checked, onChange, label, disabled }) {
			if (primitives?.Switch) return h(primitives.Switch, { checked: checked === true, onChange, label, disabled, className: "fs-native-switch" });
			return h("button", { type: "button", role: "switch", "aria-checked": checked === true, "aria-label": label, disabled, className: "fs-switch", onClick: () => onChange(!checked) },
				h("span", { className: "fs-switch-thumb" }));
		}
		const Button = ({ variant, ...props }, ...kids) => primitives?.Button
			// ⚠️ 不要给 primary 加自定义 class 去改底色 —— 宿主原生是深色实心
			//    （--dsw-alias-button-primary-fill + 反色字），改色就是「近似模拟」。
			? h(primitives.Button, { ...props, variant: variant === "danger" ? "outline" : variant ?? "outline", size: "sm", className: cx("fs-native-btn", variant === "danger" && "fs-native-danger", variant === "ghost" && "fs-native-ghost", props.className) }, ...kids)
			: h("button", { type: "button", ...props, className: cx("fs-btn", variant, props.className) }, ...kids);
		const IconButton = (icon, label, onClick, extra) => {
			const { className: extraClass, ...rest } = extra ?? {};
			return primitives?.Button
				? h(primitives.Button, { variant: "ghost", size: "sm", "aria-label": label, title: label, onClick, ...rest, className: cx("fs-icon-btn fs-native-icon", extraClass) }, Icon(icon, 14))
				: h("button", { type: "button", "aria-label": label, title: label, onClick, ...rest, className: cx("fs-icon-btn", extraClass) }, Icon(icon, 14));
		};

		function Seg({ options, value, onChange, label }) {
			const index = Math.max(0, options.findIndex((o) => o.value === value));
			const onKeyDown = (event, i) => {
				const n = options.length;
				if (n === 0) return;
				const next = event.key === "ArrowLeft" || event.key === "ArrowUp" ? (i + n - 1) % n
					: event.key === "ArrowRight" || event.key === "ArrowDown" ? (i + 1) % n
					: event.key === "Home" ? 0 : event.key === "End" ? n - 1 : -1;
				if (next < 0) return;
				event.preventDefault();
				event.currentTarget.parentElement?.querySelectorAll('[role="radio"]').item(next)?.focus();
				if (options[next].value !== value) onChange(options[next].value);
			};
			return h("div", { className: "fs-seg", role: "radiogroup", "aria-label": label, style: { "--n": options.length, "--i": index } },
				h("span", { className: "fs-seg-ind", "aria-hidden": true }),
				options.map((o, i) => h(primitives?.Pill ?? "button", {
					type: "button", key: o.value, role: "radio", "aria-checked": o.value === value,
					tabIndex: o.value === value ? 0 : -1,
					className: "fs-seg-btn", onClick: () => { if (o.value !== value) onChange(o.value); },
					onKeyDown: (e) => onKeyDown(e, i)
				}, o.label)));
		}

		function useSlidingIndicator(navRef, activeSelector, deps, { mode = "width", y = "0px" } = {}) {
			const indRef = react.useRef(null);
			const rafRef = react.useRef(0);
			const syncRef = react.useRef(null);
			syncRef.current = (forceStatic = false) => {
				const nav = navRef.current;
				const ind = indRef.current;
				if (!nav || !ind) return;
				const active = typeof nav.querySelector === "function" ? nav.querySelector(activeSelector) : null;
				if (!active) {
					nav.removeAttribute?.("data-ready");
					ind.style.opacity = "0";
					return;
				}
				const left = active.offsetLeft ?? 0;
				const width = Math.max(0, active.offsetWidth ?? 0);
				const first = typeof nav.hasAttribute === "function" ? !nav.hasAttribute("data-ready") : false;
				const isStatic = first || forceStatic;
				if (isStatic) {
					nav.setAttribute?.("data-static", "true");
				} else if (nav.hasAttribute?.("data-static")) {
					nav.removeAttribute?.("data-static");
					void ind.offsetWidth;
				}
				ind.style.opacity = "";
				if (mode === "scaleX") {
					ind.style.transform = `translate3d(${left}px, ${y}, 0) scaleX(${width})`;
				} else {
					ind.style.transform = `translate3d(${left}px, ${y}, 0)`;
					ind.style.width = `${width}px`;
				}
				if (first) nav.setAttribute?.("data-ready", "true");
				if (isStatic) {
					void ind.offsetWidth;
					if (typeof cancelAnimationFrame === "function" && rafRef.current) cancelAnimationFrame(rafRef.current);
					if (typeof requestAnimationFrame === "function") {
						rafRef.current = requestAnimationFrame(() => {
							rafRef.current = 0;
							navRef.current?.removeAttribute?.("data-static");
						});
					} else {
						nav.removeAttribute?.("data-static");
					}
				}
			};

			useIsoLayoutEffect(() => {
				syncRef.current?.(false);
			}, deps);

			react.useEffect(() => {
				const nav = navRef.current;
				const cancelPending = () => {
					if (typeof cancelAnimationFrame === "function" && rafRef.current) {
						cancelAnimationFrame(rafRef.current);
						rafRef.current = 0;
					}
				};
				if (!nav || typeof ResizeObserver !== "function") return cancelPending;
				const ro = new ResizeObserver(() => syncRef.current?.(true));
				ro.observe(nav);
				return () => {
					ro.disconnect();
					cancelPending();
				};
			}, [navRef]);

			return indRef;
		}

		function Tabs({ items, value, onChange, horizontal = false, hasUpdate = false }) {
			const navRef = react.useRef(null);
			const indRef = useSlidingIndicator(navRef, '[role="tab"][aria-selected="true"]', [value, items.length, hasUpdate], { mode: "width", y: "-50%" });
			react.useEffect(() => {
				const nav = navRef.current;
				const selected = nav?.querySelector('[role="tab"][aria-selected="true"]');
				if (!nav || !selected) return;
				const outer = nav.getBoundingClientRect(), inner = selected.getBoundingClientRect();
				if (inner.left < outer.left) nav.scrollLeft -= outer.left - inner.left;
				else if (inner.right > outer.right) nav.scrollLeft += inner.right - outer.right;
			}, [value]);
			const index = Math.max(0, items.findIndex(([v]) => v === value));
			const onKeyDown = (event, i) => {
				const n = items.length;
				const next = event.key === "ArrowLeft" || event.key === "ArrowUp" ? (i + n - 1) % n : event.key === "ArrowRight" || event.key === "ArrowDown" ? (i + 1) % n
					: event.key === "Home" ? 0 : event.key === "End" ? n - 1 : -1;
				if (next < 0) return;
				event.preventDefault();
				event.currentTarget.parentElement?.querySelectorAll('[role="tab"]').item(next)?.focus();
				onChange(items[next][0]);
			};
			return h("nav", { className: "fs-nav", ref: navRef, role: "tablist", "aria-label": "鱼", "aria-orientation": horizontal ? "horizontal" : "vertical", style: { "--n": items.length, "--i": index } },
				h("span", { className: "fs-tab-ind", ref: indRef, "aria-hidden": true }),
				items.map(([v, label], i) => h("button", {
					type: "button", key: v, role: "tab", id: `fs-tab-${v}`, "aria-selected": v === value, "aria-controls": "fs-tabpanel",
					tabIndex: v === value ? 0 : -1, className: "fs-tab", title: v === "version" && hasUpdate ? "版本更新（有新版本）" : label, "aria-label": v === "version" && hasUpdate ? "版本更新（有新版本）" : label, onClick: () => onChange(v), onKeyDown: (e) => onKeyDown(e, i)
				}, h("span", { className: "fs-tab-key", "aria-hidden": true }, TAB_KEYS[v] ?? label.slice(0, 1)), h("span", { className: "fs-tab-label" }, label), v === "version" && hasUpdate ? h("span", { className: "fs-update-dot", "aria-hidden": true }) : null)));
		}

		// 大项是页面，不再让每个大项重复一个同名子页签。
		function GroupedTabs({ value, onChange, hasUpdate }) {
			const active = NAV_GROUPS.find((group) => group.id === value) ?? NAV_GROUPS[0];
			let navRef = null;
			let indRef = null;
			try {
				navRef = react.useRef(null);
				indRef = useSlidingIndicator(navRef, '[aria-pressed="true"]', [active.id, hasUpdate], { mode: "scaleX", y: "0px" });
				react.useEffect(() => {
					const nav = navRef.current;
					const selected = nav?.querySelector?.('[aria-pressed="true"]');
					if (!nav || !selected) return;
					const outer = nav.getBoundingClientRect(), inner = selected.getBoundingClientRect();
					if (inner.left < outer.left) nav.scrollLeft -= outer.left - inner.left + 8;
					else if (inner.right > outer.right) nav.scrollLeft += inner.right - outer.right + 8;
				}, [active.id]);
			} catch (err) {
				/* test/life-clock-refresh 直接调用 GroupedTabs()，无 hooks 上下文时退化为无滑块渲染 */
				if (err?.name !== "TypeError") throw err;
			}
			const onGroupKeyDown = (event, i) => {
				const n = NAV_GROUPS.length;
				if (n === 0) return;
				const next = event.key === "ArrowLeft" ? (i + n - 1) % n
					: event.key === "ArrowRight" ? (i + 1) % n
					: event.key === "Home" ? 0
					: event.key === "End" ? n - 1 : -1;
				if (next < 0) return;
				event.preventDefault?.();
				event.currentTarget?.parentElement?.querySelectorAll?.(".fs-group-tab")?.item(next)?.focus?.();
				onChange(NAV_GROUPS[next].id);
			};
			return [
				h("span", { className: "fs-brand", key: "brand" }, h(FishSoulPanelIcon, { size: 15, className: "fs-brand-mark" }), "鱼"),
				h("nav", { className: "fs-group-nav", key: "nav", ref: navRef, "aria-label": "设置分类" },
					h("span", { className: "fs-group-ind", ref: indRef, "aria-hidden": true }),
					NAV_GROUPS.map((group, idx) => {
						const selected = group.id === active.id;
						const showUpdate = hasUpdate && group.id === "system";
						return h("button", { type: "button", key: group.id, className: "fs-group-tab", "aria-pressed": selected,
							tabIndex: selected ? 0 : -1,
							"aria-label": showUpdate ? `${group.label}（有新版本）` : group.label,
							onClick: () => onChange(group.id),
							onKeyDown: (e) => onGroupKeyDown(e, idx) },
							Icon(`group_${group.id}`, 14, "fs-group-icon"),
							group.label, showUpdate ? h("span", { className: "fs-update-dot", "aria-hidden": true }) : null);
					}))
			];
		}

		const QUICK_JUMP_KEYWORDS = {
			retrieval: "向量 embedding 融合 topk 权重 记不住 找不到 召回",
			people: "人物 关系 好友 亲密度 羁绊",
			memories: "记忆 搜索 删除 整理 忘掉 记错了 记不住",
			"recall-test": "检索 测试 召回 调试 记不住",
			weekly: "周记 周报 汇总",
			archives: "存档 归档 容量 预算 空间 占满",
			backups: "导入 导出 备份 聊天记录",
			persona: "人格 人设 卡片 性格",
			templates: "人格 模板 角色库",
			growth: "成长 演化 记忆变化",
			worldinfo: "世界书 设定 词条 lorebook",
			prompts: "提示词 system prompt 自定义",
			habits: "说话 习惯 语气 口癖 刷屏 不回",
			groups: "群设定 群聊 白名单 刷屏 不回",
			"chat-models": "聊天 模型 对话 引擎",
			life: "主动 开口 生命 时钟 作息 日程 配额 刷屏 不回",
			"scheduled-tasks": "定时 任务 提醒 闹钟 日程",
			relay: "熟人 传话 带话 白名单",
			activity: "最近 动态 刷视频",
			diary: "日记 心情 随笔",
			stickers: "表情包 斗图 图片",
			slang: "学到 说法 热词 梗",
			qq: "qq 频道 群 私聊 会话 刷屏 不回 插话 断连",
			bili: "b站 bilibili 弹幕 评论 动态 刷视频 扫码 登录 过期",
			douyin: "抖音 短视频 私信 扫码 登录",
			models: "功能 模型 路由 fallback 换模型 看图 视觉",
			usage: "用量 价格 token 花费 账单 统计 预算 太贵 省钱 费用",
			web: "联网 搜索 网页",
			voice: "语音 tts stt 声音 音色",
			interface: "界面 显示 开始 引导",
			version: "版本 更新 升级 检查 新版",
			diag: "运行 日志 诊断 报错 排查 卡住 失败 没回 故障",
			guide: "引导 开始 入门 向导"
		};

		function matchesTokens(haystack, rawQuery) {
			const tokens = String(rawQuery ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
			if (tokens.length === 0) return true;
			return tokens.every((tk) => haystack.includes(tk));
		}

		function isEditableTarget(el) {
			if (!el || typeof el !== "object") return false;
			const tag = String(el.tagName ?? "").toUpperCase();
			if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
			if (el.isContentEditable) return true;
			return Boolean(typeof el.closest === "function" && el.closest('[contenteditable=""],[contenteditable="true"]'));
		}

		function buildQuickJumpEntries(guideVisible) {
			const items = [];
			for (const [groupId, groupLabel, subs] of TABS) {
				for (const [subId, subLabel] of subs) {
					items.push({
						tab: groupId,
						groupLabel,
						subtab: subId,
						subLabel,
						icon: `group_${groupId}`,
						keywords: `${groupLabel} ${subLabel} ${subId} ${QUICK_JUMP_KEYWORDS[subId] ?? ""}`.toLowerCase()
					});
				}
			}
			if (guideVisible) {
				items.push({
					tab: "guide",
					groupLabel: "入口",
					subtab: "guide",
					subLabel: "使用引导",
					icon: "guide",
					keywords: `使用引导 guide 开始 入门 ${QUICK_JUMP_KEYWORDS.guide}`.toLowerCase()
				});
			}
			return items;
		}

		function quickJumpShortcut() {
			const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(String(navigator.platform || navigator.userAgent || ""));
			return isMac ? "⌘K" : "Ctrl K";
		}

		function QuickJumpTrigger({ open, triggerRef, onOpen }) {
			const shortcut = quickJumpShortcut();
			return h("button", {
				ref: triggerRef,
				type: "button",
				className: "fs-qj-trigger",
				"aria-label": "快速跳转",
				"aria-haspopup": "dialog",
				"aria-expanded": open,
				title: `快速跳转 (${shortcut})`,
				onClick: onOpen
			}, Icon("search", 13), h("span", { className: "fs-qj-label" }, "跳转"), h("kbd", { className: "fs-kbd" }, shortcut));
		}

		// 弹窗挂载在 .fs 根节点，避免被 .fs-side 的 z-index:4 层叠上下文裁切
		function QuickJumpDialog({ guideVisible, currentTab, currentSubtab, commands = [], triggerRef, onJump, onClose }) {
			const [query, setQuery] = react.useState("");
			const [cursor, setCursor] = react.useState(0);
			const inputRef = react.useRef(null);
			const dialogRef = react.useRef(null);
			const listRef = react.useRef(null);
			const scrollViaKeyRef = react.useRef(false);
			const entriesCacheRef = react.useRef(null);

			react.useEffect(() => {
				const prev = typeof document !== "undefined" ? document.activeElement : null;
				inputRef.current?.focus?.();
				return () => {
					const target = prev && typeof prev.focus === "function" && prev.isConnected !== false ? prev : triggerRef?.current;
					target?.focus?.();
				};
			}, [triggerRef]);

			react.useEffect(() => {
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const onKey = (e) => {
					if (e.key === "Escape") { e.preventDefault?.(); onClose(); }
				};
				window.addEventListener("keydown", onKey);
				return () => window.removeEventListener?.("keydown", onKey);
			}, [onClose]);

			if (!entriesCacheRef.current || entriesCacheRef.current.guideVisible !== guideVisible) {
				entriesCacheRef.current = { guideVisible, entries: buildQuickJumpEntries(guideVisible) };
			}
			const entries = entriesCacheRef.current.entries;
			const rawQ = query.trim();
			const commandOnly = rawQ.startsWith(">") || rawQ.startsWith("＞");
			const term = commandOnly ? rawQ.slice(1).trim() : rawQ;
			const matchedCommands = commands
				.filter((cmd) => matchesTokens(`${cmd.label} ${cmd.keywords ?? ""}`.toLowerCase(), term))
				.map((cmd) => ({ ...cmd, kind: "command", key: `cmd:${cmd.id}` }));
			const matchedPages = commandOnly
				? []
				: entries
					.filter((x) => matchesTokens(x.keywords, term))
					.map((x) => ({ ...x, kind: "page", key: `${x.tab}:${x.subtab}` }));
			const filtered = [...matchedCommands, ...matchedPages].map((item, idx) => ({ ...item, domId: `fs-qj-opt-${idx}` }));
			const safeCursor = filtered.length > 0 ? Math.min(cursor, filtered.length - 1) : 0;
			const activeItem = filtered[safeCursor] ?? null;

			react.useEffect(() => {
				if (!scrollViaKeyRef.current) return;
				scrollViaKeyRef.current = false;
				listRef.current?.querySelectorAll?.('[role="option"]')?.item(safeCursor)?.scrollIntoView?.({ block: "nearest" });
			}, [safeCursor]);

			const selectEntry = (entry) => {
				onClose();
				if (entry.kind === "command") {
					entry.run?.();
					return;
				}
				onJump(entry.tab, entry.tab === "guide" ? undefined : entry.subtab);
			};

			const onInputKeyDown = (e) => {
				if (e.isComposing) return;
				if (e.key === "Escape") { e.preventDefault?.(); onClose(); return; }
				if (e.key === "ArrowDown" && filtered.length > 0) {
					e.preventDefault?.();
					scrollViaKeyRef.current = true;
					setCursor((c) => (c + 1) % filtered.length);
					return;
				}
				if (e.key === "ArrowUp" && filtered.length > 0) {
					e.preventDefault?.();
					scrollViaKeyRef.current = true;
					setCursor((c) => (c - 1 + filtered.length) % filtered.length);
					return;
				}
				if (e.key === "Enter" && activeItem) { e.preventDefault?.(); selectEntry(activeItem); }
			};

			const onDialogKeyDown = (e) => {
				if (e.key === "Escape") { e.preventDefault?.(); onClose(); return; }
				if (e.key !== "Tab") return;
				const root = dialogRef.current;
				if (!root || typeof root.querySelectorAll !== "function") return;
				const focusables = Array.from(root.querySelectorAll('input:not(:disabled),button:not(:disabled),[tabindex]:not([tabindex="-1"])'));
				if (focusables.length === 0) return;
				const first = focusables[0];
				const last = focusables[focusables.length - 1];
				const active = typeof document !== "undefined" ? document.activeElement : null;
				if (!e.shiftKey && (active === last || !root.contains(active))) {
					e.preventDefault?.();
					first.focus?.();
				} else if (e.shiftKey && (active === first || !root.contains(active))) {
					e.preventDefault?.();
					last.focus?.();
				}
			};

			const renderOption = (item, idx) => {
				if (item.kind === "command") {
					return h("button", {
						type: "button",
						key: item.key,
						id: item.domId,
						role: "option",
						"aria-selected": idx === safeCursor,
						"data-active": idx === safeCursor ? "true" : undefined,
						className: "fs-qj-item",
						onMouseEnter: () => setCursor(idx),
						onClick: () => selectEntry(item)
					},
						h("span", { className: "fs-qj-item-left" }, Icon(item.icon ?? "refresh", 14), h("span", { className: "fs-qj-item-label" }, item.label)),
						h("span", { className: "fs-qj-item-right" }, Tag(item.badge ?? "指令", "info")));
				}
				const isCurrent = item.tab === "guide" ? currentTab === "guide" : currentTab === item.tab && currentSubtab === item.subtab;
				return h("button", {
					type: "button",
					key: item.key,
					id: item.domId,
					role: "option",
					"aria-selected": idx === safeCursor,
					"data-active": idx === safeCursor ? "true" : undefined,
					className: "fs-qj-item",
					onMouseEnter: () => setCursor(idx),
					onClick: () => selectEntry(item)
				},
					h("span", { className: "fs-qj-item-left" }, Icon(item.icon, 14), h("span", { className: "fs-qj-item-label" }, item.subLabel)),
					h("span", { className: "fs-qj-item-right" }, Tag(item.groupLabel + (isCurrent ? " · 当前" : ""), isCurrent ? "info" : "outline")));
			};

			const listChildren = [];
			if (filtered.length === 0) {
				listChildren.push(h("div", { className: "fs-qj-empty", key: "empty" },
					h("span", null, "没有找到与 ", h("span", { className: "fs-qj-empty-query" }, `“${rawQ}”`), " 匹配的页面或指令"),
					Button({ variant: "ghost", onClick: () => { setQuery(""); setCursor(0); inputRef.current?.focus?.(); } }, "清空搜索")));
			} else {
				const cmdCount = matchedCommands.length;
				if (cmdCount > 0) {
					listChildren.push(h("div", { className: "fs-qj-section", key: "sec-cmd", "aria-hidden": true }, "快捷指令"));
					for (let i = 0; i < cmdCount; i++) listChildren.push(renderOption(filtered[i], i));
				}
				if (matchedPages.length > 0) {
					if (cmdCount > 0) listChildren.push(h("div", { className: "fs-qj-section", key: "sec-page", "aria-hidden": true }, "设置页面"));
					for (let i = cmdCount; i < filtered.length; i++) listChildren.push(renderOption(filtered[i], i));
				}
			}

			return h("div", {
				className: "fs-qj-backdrop",
				onClick: (e) => { if (e.target === e.currentTarget) onClose(); }
			}, h("div", {
				ref: dialogRef,
				className: "fs-qj-dialog",
				role: "dialog",
				"aria-modal": "true",
				"aria-label": "快速跳转与指令",
				onKeyDown: onDialogKeyDown
			}, h("div", { className: "fs-qj-head" },
				Icon("search", 15),
				h("input", {
					ref: inputRef,
					className: "fs-qj-input",
					type: "text",
					role: "combobox",
					"aria-autocomplete": "list",
					"aria-expanded": true,
					"aria-controls": "fs-qj-listbox",
					"aria-activedescendant": activeItem ? activeItem.domId : undefined,
					value: query,
					placeholder: "搜索页面或输入 > 执行指令，例如：qq 群、省钱、> 整理…",
					"aria-label": "搜索页面或指令",
					onChange: (e) => { setQuery(e.target.value); setCursor(0); },
					onKeyDown: onInputKeyDown
				}),
				h("kbd", { className: "fs-kbd" }, "Esc")),
			h("div", { ref: listRef, id: "fs-qj-listbox", className: "fs-qj-list", role: "listbox" }, ...listChildren),
			h("div", { className: "fs-qj-foot", "aria-hidden": true },
				h("span", null, h("kbd", { className: "fs-kbd" }, "↑↓"), " 选择"),
				h("span", null, h("kbd", { className: "fs-kbd" }, "Enter"), " 执行"),
				h("span", null, h("kbd", { className: "fs-kbd" }, ">"), " 指令"),
				h("span", null, h("kbd", { className: "fs-kbd" }, "Esc"), " 关闭"))));
		}

		/** StateDot：done / warning / error / idle 是圆点，ongoing 是转圈。 */
		const Dot = (state) => primitives?.StateDot ? h(primitives.StateDot, { state }) : state === "ongoing"
			? h("svg", { className: "fs-spin", width: 14, height: 14, viewBox: "0 0 24 24", "aria-hidden": true },
				h("g", null, h("circle", { cx: 12, cy: 12, r: 9.5 }), h("circle", { cx: 12, cy: 12, r: 9.5 })))
			: h("span", { className: "fs-dot", "data-state": state, "aria-hidden": true });
		const State = (state, text, title, wrap) => h("span", { className: cx("fs-state", wrap && "wrap"), "data-state": state, title: title ?? text, role: "status" }, Dot(state), h("span", null, text));
		const Tag = (text, tone, extra, ...kids) => {
			if (!primitives?.Tag) return h("span", { className: "fs-tag", "data-tone": tone, ...extra }, text, ...kids);
			const tag = h(primitives.Tag, { tone: tone ?? "neutral", className: "fs-native-tag" }, text, ...kids);
			return extra ? h("span", { className: "fs-native-tag-wrap", ...extra }, tag) : tag;
		};
		const Pill = ({ active, children, ...props }) => primitives?.Pill
			? h(primitives.Pill, { ...props, active }, children)
			: h("button", { type: "button", ...props }, children);
		function Check({ checked, onChange, label, hideLabel, title }) {
			return primitives?.Checkbox ? h(primitives.Checkbox, { checked, onChange, label, title, className: cx("fs-native-check", hideLabel && "label-hidden") })
				: h("label", { className: cx("fs-native-check", hideLabel && "label-hidden"), title }, h("input", { type: "checkbox", checked, onChange: (e) => onChange(e.target.checked) }), h("span", null, label));
		}
		const Muted = (text, extra) => h("span", { className: "fs-unit", ...extra }, text);

		// 行：标题左 / 控件右。desc/tip 以可聚焦/悬停信息气泡展示；hint 内联显示关键规则或格式；meta 以等宽小字展示实时状态
		/** @param {{ key?: any, title: any, desc?: any, tip?: string, hint?: any, meta?: any, stack?: boolean }} props @param {...any} kids */
		function Row({ key, title, desc, tip, hint, meta, stack }, ...kids) {
			const tipText = typeof tip === "string" && tip !== "" ? tip : typeof desc === "string" && desc !== "" ? desc : undefined;
			return h("div", { key, className: cx("fs-row", stack && "stack") },
				h("div", { className: "fs-row-title" },
					h("span", { className: cx("fs-row-label", tipText && "has-tip") },
						h("span", null, title),
						tipText ? h("span", { className: "fs-tip-wrap" },
							h("button", {
								type: "button",
								className: "fs-tip-trigger",
								"aria-label": typeof title === "string" ? `${title}说明：${tipText}` : tipText
							}, Icon("info", 13)),
							h("span", { className: "fs-tip-pop", role: "tooltip" }, tipText)) : null),
					hint ? h("span", { className: "fs-row-hint" }, hint) : null,
					meta ? h("span", { className: "fs-row-meta" }, meta) : null),
				h("div", { className: "fs-ctl" }, ...kids));
		}
		/** @param {{ title?: any, aside?: any, tip?: string, className?: string }} props @param {...any} kids */
		function Group({ title, aside, tip, className }, ...kids) {
			return h("section", { className: cx("fs-group", className) },
				title ? h("h3", { className: "fs-group-head", title: tip }, h("span", null, title), aside ?? null) : null, ...kids);
		}
		const Input = (props) => {
			const { onSubmit, onEscape, onKeyDown, ...rest } = props ?? {};
			const handleKeyDown = (onSubmit || onEscape)
				? (e) => {
					onKeyDown?.(e);
					if (e.defaultPrevented || e.isComposing) return;
					if (onSubmit && e.key === "Enter") { e.preventDefault?.(); onSubmit(e); }
					else if (onEscape && e.key === "Escape") { e.preventDefault?.(); onEscape(e); }
				}
				: onKeyDown;
			const merged = handleKeyDown ? { ...rest, onKeyDown: handleKeyDown } : rest;
			if (!primitives?.Input) return h("input", { spellCheck: false, autoComplete: "off", ...merged, className: cx("fs-input", merged.className) });
			const { className, style, ...input } = merged;
			return h("span", { className: cx("fs-native-input-wrap", className), style }, h(primitives.Input, { spellCheck: false, autoComplete: "off", ...input, className: "fs-native-input" }));
		};
		function NumberControl(props) {
			const wrap = react.useRef(null);
			const step = (direction) => {
				const input = wrap.current?.querySelector('input');
				if (!input || input.disabled || input.readOnly) return;
				input.focus();
				const before = input.value;
				try { direction > 0 ? input.stepUp() : input.stepDown(); } catch { return; }
				if (before !== input.value) props.onChange?.({ target: input, currentTarget: input });
			};
			const onKeyDown = (e) => {
				props.onKeyDown?.(e);
				if (e.defaultPrevented || e.isComposing) return;
				if (e.key === "Enter" && !props.onSubmit) {
					e.preventDefault?.();
					(e.target || e.currentTarget)?.blur?.();
				}
			};
			const chars = String(props.value ?? "").length;
			const numeric = props.value === "" || props.value == null ? NaN : Number(props.value);
			return h("span", { className: cx("fs-number", chars >= 4 && "long-value"), ref: wrap,
				style: chars >= 4 ? { width: `${Math.max(72, 40 + chars * 8)}px` } : undefined },
				Input({ type: "number", inputMode: "numeric", ...props, onKeyDown, className: cx("num", props.className) }),
				h("span", { className: "fs-number-steps" }, ...[1, -1].map((direction) => h("button", {
					type: "button", key: direction, disabled: props.disabled || props.readOnly || (Number.isFinite(numeric) &&
						(direction > 0 ? props.max != null && numeric >= Number(props.max) : props.min != null && numeric <= Number(props.min))),
					"aria-label": `${direction > 0 ? "增加" : "减少"}${props["aria-label"] ?? "数值"}`,
					onMouseDown: (event) => event.preventDefault(), onClick: () => step(direction)
				}, Icon(direction > 0 ? "chevronUp" : "chevron", 9)))));
		}
		const Num = (props) => h(NumberControl, props);
		const Area = (props) => {
			const { onSubmit, onKeyDown, className, ...rest } = props ?? {};
			const handleKeyDown = onSubmit
				? (e) => {
					onKeyDown?.(e);
					if (e.defaultPrevented || e.isComposing) return;
					if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault?.(); onSubmit(e); }
				}
				: onKeyDown;
			return h("textarea", { rows: 2, spellCheck: false, ...rest, ...(handleKeyDown ? { onKeyDown: handleKeyDown } : {}), className: cx("fs-input wide", className) });
		};

		function Secret({ value, onChange, onBlur, onSubmit, onEscape, placeholder, label }) {
			const [shown, setShown] = react.useState(false);
			return h("div", { className: "fs-affix" },
				Input({ type: shown ? "text" : "password", value, placeholder, onChange, onBlur, onSubmit, onEscape, autoComplete: "off", spellCheck: false, "aria-label": label }),
				IconButton(shown ? "eyeOff" : "eye", shown ? "隐藏" : "显示", () => setShown(!shown), { "aria-pressed": shown }));
		}
		function SelectControl({ selectProps, options }) {
			const [open, setOpen] = react.useState(false);
			const anchorRef = react.useRef(null);
			const entries = [];
			const add = (children, disabled = false) => react.Children.forEach(children, (option) => {
				if (!react.isValidElement(option)) return;
				if (option.type === "optgroup") {
					entries.push({ type: "label", id: `group-${entries.length}`, text: option.props.label });
					add(option.props.children, disabled || option.props.disabled);
				} else if (option.type === "option") {
					const value = String(option.props.value ?? option.props.children ?? "");
					entries.push({ id: `option-${entries.length}`, value, label: option.props.children, disabled: disabled || option.props.disabled });
				}
			});
			add(options);
			const rawValue = String(selectProps.value ?? "");
			const selected = entries.find((entry) => entry.value === rawValue);
			const displayLabel = selected?.label ?? (rawValue !== "" ? rawValue : (selectProps.placeholder ?? ""));
			if (!primitives?.Menu) return h("div", { className: "fs-affix select" },
				h("select", { ...selectProps, className: "fs-input" },
					rawValue !== "" && !selected ? h("option", { key: "__unmatched__", value: rawValue }, rawValue) : null,
					...options), Icon("chevron", 12));
			return h(primitives.Menu, {
				open: open && !selectProps.disabled, onClose: () => setOpen(false), items: entries,
				selectedId: selected?.id, portal: true, align: "end", minWidthFromAnchor: true, anchorRef,
				className: "fs-select-anchor",
				onSelect: (id) => {
					const choice = entries.find((entry) => entry.id === id && entry.type !== "label" && !entry.disabled);
					setOpen(false);
					if (choice && choice.value !== rawValue) selectProps.onChange?.({ target: { value: choice.value }, currentTarget: { value: choice.value } });
				},
				anchor: h("button", { ref: anchorRef, type: "button", className: "fs-select-trigger", disabled: selectProps.disabled,
					"aria-label": selectProps["aria-label"], "aria-haspopup": "menu", "aria-expanded": open,
					onClick: () => setOpen((v) => !v) }, h("span", null, displayLabel), Icon("chevron", 16))
			});
		}
		const Select = (props, ...options) => h(SelectControl, { selectProps: props, options });

		function Skeleton({ variant = "group", rows = 4 } = {}) {
			const count = Math.max(1, Number(rows) || 4);
			const rowList = (n, leftCls, rightNode) => Array.from({ length: n }, (_, i) =>
				h("div", { className: "fs-skel-row", key: i },
					h("span", { className: `fs-skel-line ${leftCls}` }),
					rightNode(i)));
			let body;
			if (variant === "list") {
				body = h("div", { className: "fs-skel-card" }, rowList(count, "w-lg", () => h("span", { className: "fs-skel-line w-sm" })));
			} else if (variant === "cards") {
				body = h("div", { className: "fs-skel-grid" }, Array.from({ length: count }, (_, i) =>
					h("div", { className: "fs-skel-card", key: i },
						h("span", { className: "fs-skel-line w-sm" }),
						h("span", { className: "fs-skel-line w-lg" }),
						h("span", { className: "fs-skel-pill" }))));
			} else if (variant === "hero") {
				body = h(react.Fragment, null,
					h("div", { className: "fs-skel-card" },
						h("span", { className: "fs-skel-line w-md" }),
						h("span", { className: "fs-skel-line w-lg" }),
						h("div", { className: "fs-skel-grid" },
							h("span", { className: "fs-skel-line w-sm" }),
							h("span", { className: "fs-skel-line w-sm" }),
							h("span", { className: "fs-skel-line w-sm" }))),
					h("div", { className: "fs-skel-card" }, rowList(Math.max(2, count - 1), "w-md", () => h("span", { className: "fs-skel-pill" }))));
			} else {
				body = h("div", { className: "fs-skel-card" },
					h("span", { className: "fs-skel-line w-sm" }),
					...rowList(count, "w-md", () => h("span", { className: "fs-skel-pill" })));
			}
			return h("div", { className: "fs-skel-wrap", role: "status", "aria-busy": true, "aria-label": "加载中" }, body);
		}

		function isEmptySpec(arg) {
			if (!arg || typeof arg !== "object" || Array.isArray(arg)) return false;
			if (react.isValidElement?.(arg) || ("$$typeof" in arg) || ("type" in arg && "props" in arg)) return false;
			return "title" in arg || "desc" in arg || "icon" in arg || "action" in arg;
		}
		function Empty(arg) {
			if (!isEmptySpec(arg)) return h("div", { className: "fs-empty" }, arg);
			const { icon, title, desc, action } = arg;
			return h("div", { className: "fs-empty fs-empty-card" },
				icon ? h("div", { className: "fs-empty-icon", "aria-hidden": true }, typeof icon === "string" ? Icon(icon, 18) : icon) : null,
				title ? h("div", { className: "fs-empty-title" }, title) : null,
				desc ? h("p", { className: "fs-empty-desc" }, desc) : null,
				action ? h("div", { className: "fs-empty-actions" }, ...(Array.isArray(action) ? action : [action])) : null);
		}
		/** @param {{ title?: any, desc?: any, tone?: "error"|"warn"|"info", action?: any, onRetry?: Function, retryLabel?: string, className?: string, style?: object }} props */
		function Notice({ title, desc, tone = "error", action, onRetry, retryLabel = "重试", className, style } = {}) {
			const actions = [];
			if (action) {
				for (const a of Array.isArray(action) ? action : [action]) if (a) actions.push(a);
			}
			if (onRetry) actions.push(Button({ key: "__retry__", onClick: onRetry }, retryLabel));
			return h("div", { className: cx("fs-notice", className), "data-tone": tone, role: tone === "error" ? "alert" : "status", style },
				title ? h("b", null, title) : null,
				desc ? h("span", null, desc) : null,
				actions.length > 0 ? h("div", { className: "fs-notice-actions" }, ...actions) : null);
		}
		/** @param {{ title: any, summary?: any, defaultOpen?: boolean, className?: string }} props @param {...any} kids */
		function Fold({ title, summary, defaultOpen = false, className } = {}, ...kids) {
			return h("details", { className: cx("fs-fold", className), open: defaultOpen || undefined },
				h("summary", { className: "fs-fold-head" },
					Icon("chevron", 12, "fs-fold-chev"),
					h("span", { className: "fs-fold-title" }, title),
					summary ? h("span", { className: "fs-fold-meta" }, summary) : null),
				h("div", { className: "fs-fold-body" }, ...kids));
		}
		/**
		 * 延迟提交的可撤销操作（纯函数、无 hooks，子面板事件处理器可直接调用）。
		 * @param {Function} notify
		 * @param {{ label: string, undoLabel?: string, duration?: number, apply: () => any, undo: () => any, commit: () => Promise<any>, onError?: (err: any) => void }} opts
		 */
		function undoable(notify, { label, undoLabel = "撤销", duration = 5000, apply, undo, commit, onError } = {}) {
			let undone = false;
			let committed = false;
			const rollback = () => {
				if (undone) return;
				undone = true;
				undo?.();
			};
			const runCommit = async () => {
				if (undone || committed) return;
				committed = true;
				try {
					const res = await commit?.();
					if (res && res.ok === false) {
						rollback();
						onError?.(res);
						notify?.(res.error ?? "操作失败", { tone: "error" });
					}
				} catch (err) {
					rollback();
					onError?.(err);
					notify?.(String(err instanceof Error ? err.message : err) || "操作失败", { tone: "error" });
				}
			};
			apply?.();
			if (typeof notify === "function") {
				notify(label, {
					tone: "info",
					duration,
					action: { label: undoLabel, onClick: rollback },
					onCommit: runCommit
				});
			} else {
				void runCommit();
			}
		}
		const Item = ({ key, lead, text, title, meta, onRemove }) => h("div", { className: "fs-item", key },
			lead ?? null, h("span", { className: "fs-item-main", title: title ?? text }, text), meta ? h("span", { className: "fs-item-meta" }, ...meta) : null,
			onRemove ? IconButton("close", "删除", onRemove) : null);

		/** 表单：服务端数据到了才初始化一次，之后本地编辑、失焦保存。 */
		function useForm(data, init) {
			const [form, setForm] = react.useState(null);
			react.useEffect(() => { if (data && data.ok !== false && form === null) setForm(init()); }, [data, form]);
			return [form, setForm, (p) => setForm((f) => ({ ...f, ...p }))];
		}
		const split = (v, re = /[,，\s]+/) => String(v).split(re).map((x) => x.trim()).filter(Boolean);

		// 宿主原生确认对话框：优先用 dsh-client-ui-primitives 的 Modal（portal + mask + Esc + 原生样式）。
		// 调用后返回 confirm 函数与需挂进组件树的弹窗节点：confirm({ title, description, confirmLabel?, danger? }) → Promise<boolean>
		// 旧宿主无 Modal 时渲染插件内嵌高对比弹窗，保证键盘 Esc 与遮罩可取消。
		let activeConfirmCount = 0;
		function useConfirm() {
			const [pending, setPending] = react.useState(null);
			const pendingRef = react.useRef(null);
			const dialogRef = react.useRef(null);
			const confirm = react.useCallback((opts) => {
				if (pendingRef.current?.resolve) {
					const prev = pendingRef.current;
					pendingRef.current = null;
					prev.resolve(false);
				}
				return new Promise((resolve) => {
					const entry = { ...opts, resolve };
					pendingRef.current = entry;
					setPending(entry);
				});
			}, []);
			const settle = react.useCallback((ok) => {
				const entry = pendingRef.current;
				pendingRef.current = null;
				setPending(null);
				entry?.resolve?.(ok);
			}, []);
			react.useEffect(() => () => {
				if (pendingRef.current?.resolve) {
					const prev = pendingRef.current;
					pendingRef.current = null;
					prev.resolve(false);
				}
			}, []);
			const confirmOpen = pending !== null;
			react.useEffect(() => {
				if (!confirmOpen) return undefined;
				activeConfirmCount += 1;
				return () => { activeConfirmCount = Math.max(0, activeConfirmCount - 1); };
			}, [confirmOpen]);
			const fallbackOpen = confirmOpen && !primitives?.Modal;
			const isDanger = Boolean(pending?.danger);
			react.useEffect(() => {
				if (!fallbackOpen) return undefined;
				const prev = typeof document !== "undefined" ? document.activeElement : null;
				const root = dialogRef.current;
				if (root && typeof root.querySelectorAll === "function") {
					const buttons = Array.from(root.querySelectorAll("button:not(:disabled)"));
					const target = isDanger ? buttons[0] : (buttons[buttons.length - 1] ?? buttons[0]);
					target?.focus?.();
				}
				const onKey = (e) => { if (e.key === "Escape") { e.preventDefault?.(); settle(false); } };
				if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("keydown", onKey);
				return () => {
					if (typeof window !== "undefined" && typeof window.removeEventListener === "function") window.removeEventListener("keydown", onKey);
					if (prev && typeof prev.focus === "function" && prev.isConnected !== false) prev.focus();
				};
			}, [fallbackOpen, isDanger, settle]);
			const onFallbackKeyDown = (e) => {
				if (e.key === "Escape") { e.preventDefault?.(); e.stopPropagation?.(); settle(false); return; }
				if (e.key !== "Tab") return;
				const root = dialogRef.current;
				if (!root || typeof root.querySelectorAll !== "function") return;
				const focusables = Array.from(root.querySelectorAll('button:not(:disabled),input:not(:disabled),[tabindex]:not([tabindex="-1"])'));
				if (focusables.length === 0) return;
				const first = focusables[0];
				const last = focusables[focusables.length - 1];
				const active = typeof document !== "undefined" ? document.activeElement : null;
				if (!e.shiftKey && (active === last || !root.contains(active))) {
					e.preventDefault?.();
					first.focus?.();
				} else if (e.shiftKey && (active === first || !root.contains(active))) {
					e.preventDefault?.();
					last.focus?.();
				}
			};
			const node = pending && primitives?.Modal
				? h(primitives.Modal, {
					open: true,
					title: pending.title,
					description: pending.description,
					closeLabel: "取消",
					onClose: () => settle(false),
					footer: h(react.Fragment, null,
						h(primitives.Button, { variant: "outline", size: "sm", onClick: () => settle(false) }, "取消"),
						h(primitives.Button, {
							variant: pending.danger ? "outline" : "primary",
							size: "sm",
							className: pending.danger ? "fs-native-btn fs-native-danger fs-btn-danger-fill" : "fs-native-btn",
							onClick: () => settle(true)
						}, pending.confirmLabel ?? "确定"))
				})
				: pending
					? h("div", {
						className: "fs-confirm-backdrop",
						onClick: (e) => { if (e.target === e.currentTarget) settle(false); }
					}, h("div", {
						ref: dialogRef,
						className: "fs-confirm-dialog",
						role: "alertdialog",
						"aria-modal": "true",
						"aria-labelledby": "fs-confirm-title",
						onKeyDown: onFallbackKeyDown
					},
						h("div", { className: "fs-confirm-title", id: "fs-confirm-title" }, pending.title),
						pending.description ? h("div", { className: "fs-confirm-desc" }, pending.description) : null,
						h("div", { className: "fs-confirm-foot" },
							Button({ onClick: () => settle(false) }, "取消"),
							Button({
								variant: pending.danger ? "danger" : "primary",
								className: pending.danger ? "fs-btn-danger-fill" : undefined,
								onClick: () => settle(true)
							}, pending.confirmLabel ?? "确定"))))
					: null;
			return [confirm, node];
		}

		function useFlipList(keySig) {
			const listRef = react.useRef(null);
			const rectsRef = react.useRef(new Map());
			const widthRef = react.useRef(null);
			const animsRef = react.useRef(new WeakMap());

			useIsoLayoutEffect(() => {
				const el = listRef.current;
				if (!el || typeof el.querySelectorAll !== "function") return;
				const items = Array.from(el.querySelectorAll("[data-flip-key]"));
				for (const child of items) {
					const prevAnim = animsRef.current.get(child);
					if (prevAnim) {
						try { prevAnim.cancel(); } catch { /* 动画已结束或环境不支持 */ }
						animsRef.current.delete(child);
					}
				}
				const base = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { left: 0, top: 0 };
				const scrollLeft = el.scrollLeft ?? 0;
				const scrollTop = el.scrollTop ?? 0;
				const nextRects = new Map();
				const pairs = [];
				for (const child of items) {
					const k = child.getAttribute?.("data-flip-key");
					if (!k || typeof child.getBoundingClientRect !== "function") continue;
					const r = child.getBoundingClientRect();
					const next = { left: r.left - base.left + scrollLeft, top: r.top - base.top + scrollTop };
					nextRects.set(k, next);
					pairs.push([k, child, next]);
				}
				const width = el.clientWidth;
				if (prefersReducedMotion() || typeof el.animate !== "function" || widthRef.current === null || widthRef.current !== width) {
					widthRef.current = width;
					rectsRef.current = nextRects;
					return;
				}
				for (const [k, child, next] of pairs) {
					const prev = rectsRef.current.get(k);
					if (!prev) continue;
					const dx = prev.left - next.left;
					const dy = prev.top - next.top;
					if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
					try { child.getAnimations?.().forEach((a) => a.cancel()); } catch { /* 旧环境不支持 */ }
					if (typeof child.animate === "function") {
						const anim = child.animate(
							[{ transform: `translate3d(${dx}px, ${dy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
							{ duration: 240, easing: "cubic-bezier(0.32, 0.72, 0, 1)" }
						);
						if (anim) animsRef.current.set(child, anim);
					}
				}
				widthRef.current = width;
				rectsRef.current = nextRects;
			}, [keySig]);

			return listRef;
		}

		/**
		 * 仅在页面可见时运行轮询/定时器，切到后台自动暂停，回到前台按需补一次并恢复。
		 * 无 document 环境（Node VM 单测）退回普通 setInterval；绝不调用 setTimeout。
		 */
		function startVisibleInterval(fn, ms, opts = {}) {
			const { runNow = false, runOnResume = true, onHide, onResume } = opts ?? {};
			if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
				if (runNow) fn();
				if (ms > 0) {
					const timer = setInterval(fn, ms);
					return () => clearInterval(timer);
				}
				return () => {};
			}
			let stopped = false;
			let timer = null;
			let hidden = Boolean(document.hidden);
			const stopTimer = () => {
				if (timer !== null) {
					clearInterval(timer);
					timer = null;
				}
			};
			const startTimer = () => {
				if (!stopped && timer === null && !hidden && ms > 0) {
					timer = setInterval(fn, ms);
				}
			};
			const onVis = () => {
				const nowHidden = Boolean(document.hidden);
				if (stopped || nowHidden === hidden) return;
				hidden = nowHidden;
				if (hidden) {
					stopTimer();
					onHide?.();
				} else {
					onResume?.();
					if (runOnResume) fn();
					startTimer();
				}
			};
			document.addEventListener("visibilitychange", onVis);
			if (!hidden) {
				if (runNow) fn();
				startTimer();
			} else {
				onHide?.();
			}
			return () => {
				stopped = true;
				stopTimer();
				document.removeEventListener?.("visibilitychange", onVis);
			};
		}

		const ui = { h, cx, Icon, Switch, Button, IconButton, Seg, Dot, State, Tag, Pill, Check, Muted, Row, Group, Input, Num, Area, Secret, Select, Skeleton, Empty, Notice, Fold, Item, useForm, split, useConfirm, useFlipList, startVisibleInterval, undoable };

		// ── 记忆检索 ──
		function RetrievalPane({ data, refresh, notify, goSetting }) {
			const cfg = data?.config ?? {};
			const vecMeta = data?.vecMeta ?? {};
			const cov = data?.coverage ?? {};
			const [probing, setProbing] = react.useState(false);
			const [rebuilding, setRebuilding] = react.useState(false);
			const [form, setForm, patch] = useForm(data, () => ({
				enabled: cfg.enabled !== false, baseURL: cfg.baseURL ?? "", apiKey: "", model: cfg.model ?? "",
				fusionMethod: cfg.fusionMethod ?? "rrf", topK: cfg.topK ?? 5, tokenBudget: cfg.tokenBudget ?? 1200,
				tierRecent: cfg.tierWeights?.recent ?? 1.1, tierLongTerm: cfg.tierWeights?.longTerm ?? 1.2, tierWeekly: cfg.tierWeights?.weekly ?? 0.9
			}));
			if (!data) return Skeleton({ variant: "group", rows: 5 });
			if (data.ok === false) return Notice({ title: "检索设置加载失败", desc: data.error, onRetry: refresh });
			if (!form) return Skeleton({ variant: "group", rows: 5 });

			const dirty = form.baseURL !== (cfg.baseURL ?? "") || form.model !== (vecMeta.modelId ?? cfg.model ?? "");
			const configured = Boolean((cfg.hasApiKey || form.apiKey !== "") && form.baseURL !== "" && form.model !== "");
			const building = cov.isWorkerRunning === true || vecMeta.status === "building";
			const status = !configured || vecMeta.status === "error" ? "error" : building ? "building" : dirty || vecMeta.status === "stale" ? "stale" : "ready";
			const total = cov.totalActiveCount ?? 0;
			const done = cov.vectorizedCount ?? 0;
			const partial = done > 0 && done < total;

			// 夹范围后再显示：面板里写的数必须就是实际存进去、实际生效的数。
			// 不夹的话，输 0 会存成 0.1 而框里还留着 0，留空会存旧值而框里是空白。
			const clampTier = (v, fallback) => {
				const s = String(v ?? "").trim();
				const n = Number(s);
				return s !== "" && Number.isFinite(n) ? Math.min(2, Math.max(0.1, n)) : fallback;
			};
			async function save(p = {}) {
				const prev = form;
				const next = { ...form, ...p };
				const tierWeights = {
					recent: clampTier(next.tierRecent, cfg.tierWeights?.recent ?? 1.1),
					longTerm: clampTier(next.tierLongTerm, cfg.tierWeights?.longTerm ?? 1.2),
					weekly: clampTier(next.tierWeekly, cfg.tierWeights?.weekly ?? 0.9)
				};
				const optimistic = { ...next, tierRecent: tierWeights.recent, tierLongTerm: tierWeights.longTerm, tierWeekly: tierWeights.weekly };
				setForm(optimistic);
				const res = await api("POST", "/retrieval/config", {
					enabled: next.enabled, baseURL: next.baseURL, ...(next.apiKey ? { apiKey: next.apiKey } : {}), model: next.model,
					fusionMethod: next.fusionMethod, topK: next.topK, tokenBudget: next.tokenBudget,
					tierWeights
				});
				if (res?.ok) {
					if (next.apiKey !== "") setForm((f) => (f ? { ...f, apiKey: "" } : f));
					refresh();
				} else {
					setForm(prev);
					notify(res?.error ?? "保存失败");
				}
			}
			async function probe() {
				setProbing(true);
				const res = await api("POST", "/retrieval/probe", { baseURL: form.baseURL, ...(form.apiKey ? { apiKey: form.apiKey } : {}), model: form.model, timeoutMs: 800 });
				setProbing(false);
				notify(res?.ok ? `可用 · ${res.latencyMs}ms` : (res?.message ?? "连接失败"));
				refresh();
			}
			async function rebuild(action) {
				setRebuilding(true);
				const res = await api("POST", "/retrieval/rebuild", { action });
				setRebuilding(false);
				if (res?.ok) refresh(); else notify(res?.error ?? "重建失败");
			}

			const lat = vecMeta.lastProbeLatencyMs;
			const conn = status === "ready" ? State("done", lat ? `可用 · ${lat}ms` : "可用")
				: status === "stale" ? State("warning", "模型变了，需要重建索引")
				: status === "building" ? State("ongoing", "正在重建")
				: State(configured ? "error" : "idle", configured ? "连不上，先只用关键词" : "未配置");
			const rebuildBtn = building ? Button({ disabled: rebuilding, onClick: () => rebuild("pause") }, rebuilding ? "暂停中…" : "暂停")
				: Button({ variant: status === "stale" ? "primary" : undefined, disabled: rebuilding || (status !== "ready" && status !== "stale"), onClick: () => rebuild(status !== "stale" && partial ? "resume" : "start") },
					rebuilding ? "启动中…" : status !== "stale" && partial ? "继续重建" : "重建");
			const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;

			const blurOnEnter = (e) => (e.target || e.currentTarget)?.blur?.();
			return h(react.Fragment, null,
				Group({},
					Row({ title: "检索方式" }, h(Seg, { label: "检索方式", options: [{ value: "bm25", label: "关键词" }, { value: "hybrid", label: "混合" }], value: form.enabled ? "hybrid" : "bm25", onChange: (v) => save({ enabled: v === "hybrid" }) })),
					Row({ title: "召回条数" }, Num({ min: 1, max: 20, value: form.topK, onChange: (e) => patch({ topK: Number(e.target.value) || 5 }), onBlur: () => save() })),
					Row({ title: "Token 预算" }, Num({ min: 300, max: 4000, step: 100, value: form.tokenBudget, onChange: (e) => patch({ tokenBudget: Number(e.target.value) || 1200 }), onBlur: () => save() }))),
				// #252：分层权重。只修正已排上的结果，不凭层级制造相关性；0.1~2，默认近期 1.1 / 长期 1.2 / 周记 0.9
				Fold({ title: "分层权重（高级）", summary: `近期 ${form.tierRecent} · 长期 ${form.tierLongTerm} · 周记 ${form.tierWeekly}` },
					Row({ title: "近期（7 天内）", desc: "最近一周聊出来的事。调高=更容易被想起来", hint: "只调整已命中记忆的排序，不会凭空推荐" },
						Num({ min: 0.1, max: 2, step: 0.1, value: form.tierRecent, "aria-label": "近期权重", onChange: (e) => patch({ tierRecent: e.target.value }), onBlur: () => save() })),
					Row({ title: "长期（重要 / 较旧）", desc: "重要度高或者放久了的记忆" },
						Num({ min: 0.1, max: 2, step: 0.1, value: form.tierLongTerm, "aria-label": "长期权重", onChange: (e) => patch({ tierLongTerm: e.target.value }), onBlur: () => save() })),
					Row({ title: "周记", desc: "每周压缩出来的长期记忆。低于另外两层时，周记在这种排序里更靠后" },
						Num({ min: 0.1, max: 2, step: 0.1, value: form.tierWeekly, "aria-label": "周记权重", onChange: (e) => patch({ tierWeekly: e.target.value }), onBlur: () => save() }))),
				form.enabled ? Group({ title: "向量", aside: conn },
					Row({ title: "接口地址" }, Input({ value: form.baseURL, placeholder: "https://…/v1", onChange: (e) => patch({ baseURL: e.target.value }), onBlur: () => save(), onSubmit: blurOnEnter })),
					Row({ title: "API Key" }, h(Secret, { label: "API Key", value: form.apiKey, placeholder: cfg.hasApiKey ? (cfg.apiKeyMasked ?? "已保存") : "sk-…", onChange: (e) => patch({ apiKey: e.target.value }), onBlur: () => { if (form.apiKey !== "") save(); }, onSubmit: blurOnEnter })),
					Row({ title: "模型" }, vecMeta.dim ? Tag(`${vecMeta.dim} 维`) : null,
						Input({ value: form.model, onChange: (e) => patch({ model: e.target.value }), onBlur: () => save(), onSubmit: blurOnEnter }),
						Button({ disabled: probing || form.baseURL === "" || form.model === "", onClick: probe }, probing ? "测试中…" : "测试")),
					Row({ title: "融合", desc: "RRF 按各自排名融合，抗分值漂移更稳；加权按分数直接相加，向量语义占比更高" }, h(Seg, { label: "融合", options: [{ value: "rrf", label: "RRF" }, { value: "weighted", label: "加权" }], value: form.fusionMethod, onChange: (v) => save({ fusionMethod: v }) })),
					Row({ title: "索引" },
						h("div", { className: "fs-track", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": total, "aria-valuenow": done },
							h("div", { className: "fs-fill", "data-state": building ? "ongoing" : status === "ready" ? undefined : "warning", style: { width: `${pct}%` } })),
						Muted(`${done.toLocaleString()} / ${total.toLocaleString()}`, { className: "fs-unit num", title: vecMeta.builtAt ? `上次重建 ${relTime(vecMeta.builtAt, Date.now())}` : undefined }),
						rebuildBtn)) : null,
				h(DigestGroup, { notify, goSetting }));
		}

		// 聊完自动记：一段聊天空下来就整理（契约 34–35）
		function DigestGroup({ notify, goSetting }) {
			const [d, setD] = react.useState(null);
			const [error, setError] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [idle, setIdle] = react.useState("");
			const [tMax, setTMax] = react.useState(""); // 「整理时对照聊天原文」最多看几句
			const [acking, setAcking] = react.useState(false); // #456：确认「有聊天没记成」这条告警
			const synced = react.useRef(false);
			const load = react.useCallback(async () => {
				const r = await api("GET", "/memory/state");
				if (r?.ok) { setD(r); setError(null); }
				else setError((prev) => prev ?? (r?.error ?? "记忆整理状态暂不可用"));
			}, []);
			react.useEffect(() => startVisibleInterval(load, 5000, { runNow: true }), [load]);
			react.useEffect(() => {
				if (!d || synced.current) return;
				synced.current = true;
				setIdle(String(d.idleMinutes));
				setTMax(String(d.transcriptMaxLines ?? 40));
			}, [d]);
			if (!d) return error
				? Notice({ title: "记忆整理状态加载失败", desc: error, onRetry: load })
				: Skeleton({ variant: "group", rows: 4 });
			async function save(p) {
				const prev = d;
				setD((cur) => (cur ? { ...cur, ...p } : cur));
				const r = await api("POST", "/memory/config", p);
				if (r?.ok) setD(r);
				else {
					setD(prev);
					notify(r?.error ?? "保存失败");
				}
			}
			async function now() {
				setBusy(true);
				const r = await api("POST", "/memory/digest-now", {});
				setBusy(false);
				if (r?.ok) { setD(r); notify(r.chats ? `整理了 ${r.chats} 段，记了 ${r.added} 条` : "没有要整理的"); } else notify(r?.error ?? "整理失败");
			}
			const last = d.last;
			// #456：确认只是「知道了」—— 不删诊断记录，之后新发生的失败会重新提醒。
			async function ack() {
				if (acking) return;
				setAcking(true);
				const r = await api("POST", "/memory/dropped/ack", {});
				setAcking(false);
				if (r?.ok) setD(r);
				else notify(r?.error ?? "确认失败");
			}
			const lastText = last ? `${relTime(last.at, Date.now())} · ${last.title || last.channelId} · 记了 ${(last.added ?? 0) + (last.self ?? 0)} 条${last.summary ? `：${last.summary}` : ""}` : "还没整理过";
			return Group({ title: "聊完自动记", aside: d.running ? State("ongoing", "整理中") : d.pending > 0 ? Muted(`攒了 ${d.pending} 句`) : null },
				Row({ title: "自动整理", desc: "聊天空下来就记下事实、她自己说过的话、一句小结，顺便更新好感和情绪" },
					h(Switch, { label: "自动整理", checked: d.autoExtract, onChange: (v) => save({ autoExtract: v }) })),
				d.autoExtract ? Row({ title: "空多久整理" },
					Num({ min: 1, max: 240, value: idle, onChange: (e) => setIdle(e.target.value), onBlur: () => { const n = Number(idle); if (n >= 1 && n !== d.idleMinutes) save({ idleMinutes: n }); } }), Muted("分钟")) : null,
				// 睡前整理（Dream）复核记忆时，要不要拿聊天原文对照
				Row({ title: "整理时对照聊天原文", desc: "睡前整理记忆时，把这段时间的真实对话一起给她看，好发现「记错了」的地方并改掉。要配合「记忆存档」开着才有原文；拿不到就自动只看记忆" },
					d.transcriptReview === true && goSetting ? Button({ variant: "ghost", onClick: () => goSetting("archives") }, "查看聊天存档") : null,
					h(Switch, { label: "整理时对照聊天原文", checked: d.transcriptReview === true, onChange: (v) => save({ transcriptReview: v }) })),
				d.transcriptReview === true ? Row({ title: "最多看几句", desc: "一次给多少条原文，太多会占掉整理用的上下文" },
					Num({ min: 1, max: 200, value: tMax, onChange: (e) => setTMax(e.target.value), onBlur: () => { const n = Number(tMax); if (n >= 1 && n !== d.transcriptMaxLines) save({ transcriptMaxLines: n }); } }), Muted("句")) : null,
				// #252 ①：先只在主人身上试，别一开就对所有人
				d.transcriptReview === true ? Row({ title: "只对主人开", desc: "打开后只有整理「主人」的记忆时才对照原文，别人仍只看记忆。想在主人身上先试一轮就打开它" },
					h(Switch, { label: "只对主人开", checked: d.transcriptMasterOnly === true, onChange: (v) => save({ transcriptMasterOnly: v }) })) : null,
				Row({ title: "上次", meta: lastText },
					!d.running && d.pending === 0 ? Muted("暂无待整理") : null,
					Button({ disabled: busy || d.running || d.pending === 0, title: d.pending === 0 ? "当前没有待整理的聊天" : undefined, onClick: now }, busy ? "整理中…" : "现在整理")),
				// #239：有被丢弃的批次时内联警告，方便一键跳转到运行日志排查
				d.dropped ? Notice({
					tone: "warn",
					title: "有聊天没记成",
					desc: `${relTime(d.dropped.at, Date.now())} · ${d.dropped.channelId || "未知聊天"} · ${d.dropped.lines} 行因模型连续失败 ${d.dropped.streak} 次被丢弃${d.dropped.lastText ? `（最后一句：${d.dropped.lastText}）` : ""}`,
					action: [
						goSetting ? Button({ variant: "ghost", onClick: () => goSetting("diag") }, "查看运行日志") : null,
						Button({ variant: "ghost", disabled: acking, onClick: ack }, acking ? "处理中…" : "知道了")
					],
					style: { margin: "8px 0 4px" }
				}) : null);
		}

		function LifeClock({ virtualNowMs, subscribe }) {
			const [nowMs, setNowMs] = react.useState(virtualNowMs);
			react.useEffect(() => { setNowMs(virtualNowMs); }, [virtualNowMs]);
			react.useEffect(() => (subscribe ? subscribe(setNowMs) : undefined), [subscribe]);
			return h("span", { className: "num" }, fmtClock(nowMs));
		}

		// ── 自走与主动 ──
		/** 当前状态快照（只读）：聊完自动记 / 睡前整理完成时由服务端写一次。 */
		function LifeStatus({ snapshot }) {
			if (!snapshot) {
				return Group({ title: "当前状态", className: "fs-life-status" },
					Row({ title: "还没有快照" }, Muted("聊完自动记或睡前整理后会更新")));
			}
			const mood = snapshot.mood ?? null;
			const current = snapshot.current ?? null;
			const next = snapshot.next ?? null;
			const sourceLabel = snapshot.source === "digest" ? "聊完自动记" : snapshot.source === "dream" ? "睡前整理" : "";
			return Group({ title: "当前状态", className: "fs-life-status",
				aside: h("span", { className: "fs-unit" }, `${sourceLabel ? `${sourceLabel} · ` : ""}更新于 ${fmtDueAt(snapshot.updatedAt)}`) },
				Row({ title: "心情" }, mood
					? h(react.Fragment, null, Tag(mood.label, "outline"), mood.reason ? Muted(mood.reason) : null)
					: snapshot.tone ? Tag(snapshot.tone, "outline") : Muted("—")),
				Row({ title: "在干嘛" }, current
					? h(react.Fragment, null, h("span", null, current.activity || "—"), current.range ? Muted(current.range) : null)
					: Muted("未排期")),
				Row({ title: "接下来" }, next
					? h(react.Fragment, null, h("span", null, next.activity || "—"), next.range ? Muted(next.range) : null)
					: Muted("还没有安排")));
		}

		function LifePane({ data, refresh, notify, subscribeClock, getClockMs }) {
			const clock = data?.clock ?? {};
			const today = data?.today ?? {};
			const pc = data?.proactiveConfig ?? {};
			const targets = pc.targets ?? {};
			const [newGroup, setNewGroup] = react.useState("");
			const [form, setForm, patch] = useForm(data, () => ({
				enabled: pc.enabled !== false, dailyMaxCount: pc.dailyMaxCount ?? 10,
				activeStart: pc.activeHours?.[0] ?? 8, activeEnd: pc.activeHours?.[1] ?? 24, idleTriggerHours: pc.idleTriggerHours ?? 6,
				idleRealGapMinutes: pc.idleRealGapMinutes ?? 30, scheduleEnabled: pc.scheduleEnabled !== false,
				timeDisplay: pc.timeDisplay === "date" ? "date" : pc.timeDisplay === "minute" ? "minute" : "auto", suppressHostContext: pc.suppressHostContext === true,
				shareMaxPerDay: pc.shareMaxPerDay ?? 2, shareFallbackDays: pc.shareFallbackDays ?? 2,
				masterPrivateChannelId: targets.masterPrivateChannelId ?? "", selfGroupChannelIds: [...(targets.selfGroupChannelIds ?? [])]
			}));
			const formRef = react.useRef(form);
			formRef.current = form;
			const groupListRef = useFlipList((form?.selfGroupChannelIds ?? []).join("|"));
			if (!data) return Skeleton({ variant: "hero", rows: 5 });
			if (data.ok === false) return Notice({ title: "主动开口加载失败", desc: data.error, onRetry: refresh });
			if (!form) return Skeleton({ variant: "hero", rows: 5 });
			const status = data?.statusSnapshot ?? null;

			const scale = clock.timeScale ?? 1;
			const slot = today.currentSlot ?? {};
			const schedule = today.scheduleSummary ?? [];
			const sleeping = slot.availability === "sleeping" || slot.availability === "sleep";

			async function save(p = {}) {
				const prev = formRef.current ?? form;
				const next = { ...prev, ...p };
				setForm(next);
				const res = await api("POST", "/life/proactive-config", {
					enabled: next.enabled,
					dailyMaxCount: Math.min(50, Math.max(0, Math.floor(Number(next.dailyMaxCount)))),
					activeHours: [next.activeStart, next.activeEnd],
					idleTriggerHours: next.idleTriggerHours,
					idleRealGapMinutes: next.idleRealGapMinutes,
					scheduleEnabled: next.scheduleEnabled,
					timeDisplay: next.timeDisplay,
					suppressHostContext: next.suppressHostContext,
					// #133：这两个字段不进 body ⇒ 面板改了存不进去（读回又是默认值，像保存失败但没报错）
					shareMaxPerDay: next.shareMaxPerDay,
					shareFallbackDays: next.shareFallbackDays,
					targets: { masterCanonicalId: targets.masterCanonicalId ?? "user:master", masterPrivateChannelId: next.masterPrivateChannelId, selfGroupChannelIds: next.selfGroupChannelIds }
				});
				if (res?.ok) refresh();
				else { setForm(prev); notify(res?.error ?? "保存失败"); }
				return res;
			}
			function addGroup() {
				let v = newGroup.trim();
				if (!v) return;
				if (!v.startsWith("group:")) v = `group:${v}`;
				if (form.selfGroupChannelIds.includes(v)) {
					notify(`${v} 已在列表中`, { tone: "info" });
				} else {
					save({ selfGroupChannelIds: [...form.selfGroupChannelIds, v] });
				}
				setNewGroup("");
			}
			async function removeGroup(cid) {
				const cur = formRef.current?.selfGroupChannelIds ?? form.selfGroupChannelIds;
				const res = await save({ selfGroupChannelIds: cur.filter((x) => x !== cid) });
				if (res?.ok) {
					notify(`已移除 ${cid}`, {
						tone: "info",
						action: {
							label: "撤销",
							onClick: () => {
								const latest = formRef.current?.selfGroupChannelIds ?? [];
								if (!latest.includes(cid)) save({ selfGroupChannelIds: [...latest, cid] });
							}
						}
					});
				}
			}
			const num = (name, label, min, max, fallback) => Num({ min, max, value: form[name], "aria-label": label,
				onChange: (e) => patch({ [name]: e.target.value === "" ? "" : Number(e.target.value) }), onBlur: () => save({ [name]: form[name] === "" ? fallback : form[name] }) });

			const cap = Math.max(0, Number(form.dailyMaxCount) || 0);
			const used = Math.max(0, Number(today.proactiveCount) || 0);
			const ratio = cap > 0 ? used / cap : 0;
			const pct = Math.min(100, Math.max(0, ratio * 100));
			const quotaTone = ratio >= 1 ? "danger" : ratio >= 0.8 ? "warn" : undefined;
			const liveClockMs = getClockMs ? (getClockMs() ?? clock.virtualNowMs) : clock.virtualNowMs;

			const explicitMasterTarget = String(form.masterPrivateChannelId ?? "").trim();
			const noTarget = form.enabled && explicitMasterTarget === "" && String(data.masterChannelId ?? "").trim() === "" && form.selfGroupChannelIds.length === 0;
			const blurOnEnter = (e) => (e.target || e.currentTarget)?.blur?.();

			return h(react.Fragment, null,
				h(LifeStatus, { snapshot: status }),
				h("section", { className: "fs-life-overview" },
					h("div", { className: "fs-now" },
						h("div", { className: "fs-now-activity" }, Dot(sleeping ? "idle" : "done"),
							h("span", { className: "fs-now-title" }, slot.activity ?? (form.scheduleEnabled ? "未排期" : "自走日程已关闭"))),
						h("span", { className: "fs-now-meta" },
							today.dailyMoodTone ? Tag(today.dailyMoodTone) : null,
							clock.isAccelerated || scale > 1 ? Tag(`${scale}×`, "warning") : null,
							h(LifeClock, { virtualNowMs: liveClockMs, subscribe: subscribeClock }))),
					schedule.length > 0 ? h("div", { className: "fs-schedule" },
						schedule.map((s, i) => {
							const active = s.range === slot.range;
							return h("div", { className: "fs-slot", key: i, "aria-current": active },
								h("div", { className: "fs-slot-head" },
									h("span", null, s.range),
									active ? Tag("此刻", "info") : null),
								h("span", { title: s.activity }, s.activity));
						})) : null,
					form.enabled && cap > 0 ? h("div", { className: "fs-life-quota" },
						h("span", { className: "fs-life-quota-lbl" }, "今日主动配额"),
						h("div", { className: "fs-track", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": cap, "aria-valuenow": used, "aria-label": "今日主动开口配额" },
							h("div", { className: "fs-fill", "data-tone": quotaTone, style: { width: `${pct.toFixed(2)}%` } })),
						h("span", { className: "fs-life-quota-val", "data-tone": quotaTone }, `${used} / ${cap} 次`)) : null),
				Group({ className: "fs-life-settings" },
					Row({ title: "主动开口" }, h(Switch, { label: "主动开口", checked: form.enabled, onChange: (v) => save({ enabled: v }) })),
					noTarget ? Notice({
						tone: "warn",
						title: "还没设置发给谁",
						desc: "请填写下方「主人私聊」或添加至少一个「群聊」，否则她想主动开口时找不到发送目标。",
						style: { margin: "6px 0" }
					}) : null,
					Row({ title: "时间显示", desc: "提示词里的时间（此刻状态 / 主动开口 / 定时任务）怎么写" },
						Seg({ label: "时间显示", value: form.timeDisplay, onChange: (v) => save({ timeDisplay: v }), options: [
							{ value: "auto", label: "自动" }, { value: "date", label: "只显示日期" }, { value: "minute", label: "精确到分钟" }
						] })),
					Row({ title: "屏蔽宿主时间", desc: "连 DSH 每轮注入的环境 / 时间也一并屏蔽；新会话 / 重启后生效" },
						h(Switch, { label: "屏蔽宿主时间", checked: form.suppressHostContext, onChange: (v) => save({ suppressHostContext: v }) })),
					form.enabled ? Row({ title: "每天最多", desc: "0 = 不限" }, Tag(`今天 ${today.proactiveCount ?? 0}`), num("dailyMaxCount", "每天最多", 0, 50, 10), Muted("次")) : null,
					form.enabled ? Row({ title: "时段" }, num("activeStart", "开始", 0, 23, 8), Muted("–"), num("activeEnd", "结束", 1, 24, 24), Muted("点")) : null,
					form.enabled ? Fold({
						title: "触发节奏与视频分享",
						summary: `空闲 ${form.idleTriggerHours}h · 分享 ${form.shareMaxPerDay}/天`
					},
						Row({ title: "空闲多久后" }, num("idleTriggerHours", "空闲多久后", 1, 48, 6), Muted("小时")),
						Row({ title: "刚聊完先等等" }, num("idleRealGapMinutes", "刚聊完先等等", 0, 1440, 30), Muted("分钟 · 0 = 不等")),
						Row({ title: "自走日程" }, Muted("关掉就不排今天干什么"), h(Switch, { label: "自走日程", checked: form.scheduleEnabled, onChange: (v) => save({ scheduleEnabled: v }) })),
						Row({ title: "分享视频", desc: "她刷到特别想分享的才会发" },
							num("shareMaxPerDay", "分享视频每天最多", 0, 20, 2), Muted("条/天")),
						Row({ title: "几天没分享就主动挑一条", desc: "0 = 不主动挑（只用她自己想分享的）" },
							num("shareFallbackDays", "几天没分享就主动挑一条", 0, 30, 2), Muted("天"))) : null,
					form.enabled ? Row({ title: "主人私聊", hint: "格式示例：private:主人 QQ" }, Input({ value: form.masterPrivateChannelId, placeholder: "private:主人 QQ", onChange: (e) => patch({ masterPrivateChannelId: e.target.value }), onBlur: () => save(), onSubmit: blurOnEnter })) : null,
					form.enabled ? Row({ title: "群聊", hint: "填 group:群号，按 Enter 添加", stack: true },
						h("div", { className: "fs-tags", ref: groupListRef },
							form.selfGroupChannelIds.map((cid) => Tag(cid, undefined, { key: cid, "data-flip-key": cid },
								IconButton("close", `移除 ${cid}`, () => removeGroup(cid))))),
						Input({ value: newGroup, placeholder: "group:群号", style: { flex: "0 1 160px", width: "160px" }, onChange: (e) => setNewGroup(e.target.value), onSubmit: addGroup }),
						Button({ variant: "ghost", disabled: newGroup.trim() === "", onClick: addGroup }, "添加")) : null));
		}

		// ── 熟人传话：白名单里的人可以托她给白名单里的另一个人带句话（默认关）──
		function RelayPane({ data, refresh, notify }) {
			const rc = data?.relayConfig ?? {};
			const [form, setForm, patch] = useForm(data, () => ({
				enabled: rc.enabled === true,
				allowList: (rc.allowList ?? []).join(", "),
				perDay: rc.perDay ?? 5
			}));
			if (!data) return Skeleton({ variant: "group", rows: 3 });
			if (data.ok === false) return Notice({ title: "熟人传话加载失败", desc: data.error, onRetry: refresh });
			if (!form) return Skeleton({ variant: "group", rows: 3 });

			async function save(p = {}, opts = {}) {
				const prev = form;
				const next = { ...form, ...p };
				setForm(next);
				const res = await api("POST", "/relay/config", {
					enabled: next.enabled === true,
					allowList: split(next.allowList),
					perDay: Number(next.perDay)
				});
				if (res?.ok) {
					if (opts.toast) notify("已保存熟人传话设置", { tone: "success" });
					refresh();
				} else { setForm(prev); notify(res?.error ?? "保存失败"); }
			}
			const allowCount = split(form.allowList).length;

			return h(react.Fragment, null,
				Group({ className: "fs-life-settings" },
					Row({ title: "熟人传话", hint: "发出时自动带发起人前缀，不支持匿名传话", desc: "打开后，白名单里的人可以让她给对方带一句话" },
						h(Switch, { label: "熟人传话", checked: form.enabled, onChange: (v) => save({ enabled: v }) })),
					form.enabled ? Row({
						title: h("span", { className: "fs-group-note-title" }, "白名单", Tag(allowCount < 2 ? `${allowCount} 人 · 至少填 2 个 uid` : `${allowCount} 人`, allowCount < 2 ? "warning" : "outline")),
						hint: "填平台 uid（不是昵称），逗号或换行分隔；发起人和收件人都要在白名单内，Ctrl/Cmd+Enter 保存",
						stack: true
					},
						Area({ value: form.allowList, placeholder: "平台 uid，逗号或换行分隔：\nqq:12345678\nbili:1234567890\ndouyin:1234567890123456789", onChange: (e) => patch({ allowList: e.target.value }), onBlur: () => save(), onSubmit: () => save({}, { toast: true }) })) : null,
					form.enabled ? Row({ title: "每人每天最多", hint: "到达上限即拒，避免被当成群发工具" },
						Num({ min: 1, max: 50, value: form.perDay, "aria-label": "每人每天最多", onChange: (e) => patch({ perDay: e.target.value === "" ? "" : Number(e.target.value) }), onBlur: () => save({ perDay: form.perDay === "" ? 5 : form.perDay }) }),
						Muted("条")) : null));
		}

		/**
		 * QQ 面板保存时的 interject 请求体（抽成纯函数才测得动，同 biliSaveBody）。
		 *
		 * 🔴 **这里必须逐个字段拼**，不能把 form 里的 ij 整个发过去：服务端 `/channels/qq-config`
		 * 是 `{ ...cur.interject, ...body.interject }` 合并后过 `interjectConfig()`，
		 * 所以**请求体里没有的键会退回配置里的旧值**（首次保存时就是默认值）。
		 * #219 的 interest 少了这一行，用户点开关 → 请求体没这个键 → 存进去还是 `enabled:false`，
		 * 表现是「开关点了又弹回去」。
		 */
		function qqInterjectBody(ij) {
			// 空串不能被 Number() 变成 0：用户清空输入框 = 「没改」，不是「命中不加分」
			const raw = ij?.interest?.weight;
			const w = raw === '' || raw === null || raw === undefined ? NaN : Number(raw);
			return {
				enabled: ij?.enabled === true, chance: Number(ij?.chance) / 100,
				cooldownMinutes: Number(ij?.cooldownMinutes), maxPerHour: Number(ij?.maxPerHour),
				keywords: split(ij?.keywords),
				watchUins: split(ij?.watchUins),
				allowWhenBusy: ij?.allowWhenBusy === true,
				// 写入口也夹一次（读侧 interjectConfig 夹只保护「用」，不保护「存」）
				interest: { enabled: ij?.interest?.enabled === true, weight: Number.isFinite(w) ? Math.min(1, Math.max(0, w)) : 0.2 }
			};
		}

		// ── QQ 接入（SnowLuma 直连）与会话工作区 ──
		function ChannelPane({ data, refresh, notify }) {
			const qq = data?.qq ?? {};
			const ses = data?.sessions ?? {};
			const [confirm, confirmNode] = useConfirm();
			const [busyKey, setBusyKey] = react.useState(null);
			const [opt, setOpt] = react.useState({});
			const [showAllChats, setShowAllChats] = react.useState(false);
			const [archivedPage, setArchivedPage] = react.useState(0);
			// 已归档会话一屏 30 条：与会话列表、记忆列表同页大小（#415 ④）
			const ARCHIVED_PAGE_SIZE = 30;
			const [form, setForm, patch] = useForm(data, () => ({
				enabled: qq.enabled === true, wsUrl: qq.wsUrl ?? "ws://127.0.0.1:3001", accessToken: "", masterQqUin: data.masterQqUin ?? "",
				groupAllowList: (qq.groupAllowList ?? []).join(", "), allGroups: qq.allGroups === true, privateAllowList: (qq.privateAllowList ?? []).join(", "), allFriends: qq.allFriends === true, mentionOnly: qq.mentionOnly === true, quoteReply: qq.quoteReply === true, deliveryMode: qq.deliveryMode === "steer" ? "steer" : "followup", followUpCount: qq.followUpCount ?? 3, followUpSeconds: qq.followUpSeconds ?? 120, batchMs: qq.batchMs ?? 3000, replyWindowMinutes: qq.replyWindowMinutes ?? 120,
				callNames: (qq.callNames ?? []).join(", "), ij: { ...(qq.interject ?? {}), chance: Math.round((qq.interject?.chance ?? 0.05) * 100), keywords: (qq.interject?.keywords ?? []).join(", "), watchUins: (qq.interject?.watchUins ?? []).join(", "), allowWhenBusy: qq.interject?.allowWhenBusy === true },
				autoResetEnabled: ses.autoReset?.enabled === true,
				autoResetRatio: Math.round((ses.autoReset?.ratio ?? 0.8) * 100),
				stickersPerDay: qq.stickers?.perDay ?? 10
			}));
			react.useEffect(() => { setOpt({}); }, [data]);
			if (!data) return Skeleton({ variant: "group", rows: 6 });
			if (data.ok === false) return Notice({ title: "QQ 设置加载失败", desc: data.error, onRetry: refresh });
			if (!form) return Skeleton({ variant: "group", rows: 6 });

			async function save(p = {}) {
				const prev = form;
				const next = { ...form, ...p };
				setForm(next);
				const res = await api("POST", "/channels/qq-config", {
					enabled: next.enabled, wsUrl: next.wsUrl, ...(next.accessToken !== "" ? { accessToken: next.accessToken } : {}),
					masterQqUin: next.masterQqUin, groupAllowList: split(next.groupAllowList), allGroups: next.allGroups === true, privateAllowList: split(next.privateAllowList), allFriends: next.allFriends === true, mentionOnly: next.mentionOnly === true, quoteReply: next.quoteReply === true, deliveryMode: next.deliveryMode === "steer" ? "steer" : "followup",
					followUpCount: Number(next.followUpCount), followUpSeconds: Number(next.followUpSeconds), batchMs: Number(next.batchMs), replyWindowMinutes: Number(next.replyWindowMinutes), callNames: split(next.callNames),
					interject: qqInterjectBody(next.ij)
				});
				if (res?.ok) {
					if (next.accessToken !== "") setForm((f) => (f ? { ...f, accessToken: "" } : f));
					refresh();
				} else {
					setForm(prev);
					notify(res?.error ?? "保存失败");
				}
			}
			async function run(path, body, okText, failText, key = "global") {
				setBusyKey(key);
				const res = await api("POST", path, body);
				setBusyKey(null);
				if (res?.ok) notify(typeof okText === "function" ? okText(res) : okText); else notify(res?.error ?? failText);
				refresh();
				return res;
			}
			async function runOpt(optKey, nextVal, path, body, okText, failText, key = "global") {
				setOpt((o) => ({ ...o, [optKey]: nextVal }));
				const res = await run(path, body, okText, failText, key);
				if (!res?.ok) setOpt((o) => { const next = { ...o }; delete next[optKey]; return next; });
				return res;
			}

			const blurOnEnter = (e) => (e.target || e.currentTarget)?.blur?.();
			const connected = qq.connected === true;
			// 连上过又掉了和压根没连上要分得开：「连接中」只留给真的还在握手的第一次
			const status = !form.enabled ? null : connected ? State("done", `${qq.nickname || qq.selfId || ""}${qq.friendCount != null ? ` · ${qq.friendCount} 位好友` : ""}${qq.autoToken ? "（令牌自动同步）" : ""}`) : qq.lastError ? State(qq.connectedAt ? "error" : "ongoing", qq.lastError) : State("ongoing", "连接中");
			const field = (name, props) => Input({ value: form[name], onChange: (e) => patch({ [name]: e.target.value }), onBlur: () => save(), onSubmit: blurOnEnter, ...props });
			const chats = ses.chats ?? [];
			const ij = form.ij;
			const ijNum = (name, label, min, max) => Num({ min, max, value: ij[name] ?? "", "aria-label": label, onChange: (e) => patch({ ij: { ...ij, [name]: e.target.value } }), onBlur: () => save() });
			const stickersCollect = opt.stickersCollect ?? (qq.stickers?.collect !== false);
			const slangEnabled = opt.slangEnabled ?? (qq.slang?.enabled !== false);
			const slangExpressions = opt.slangExpressions ?? (qq.slang?.expressions !== false);
			const slangPrivate = opt.slangPrivate ?? (qq.slang?.privateChats !== false);
			const replyTarget = opt.replyTarget ?? (ses.replyTarget ?? "source");
			const workspaceVal = opt.workspace ?? (ses.isDedicated ? "__dedicated__" : ses.workspacePath);
			const isPaused = (c) => (opt[`pause:${c.sessionId}`] !== undefined ? opt[`pause:${c.sessionId}`] : Boolean(c.paused));
			const pause = async (c) => {
				const nextPaused = !isPaused(c);
				const optKey = `pause:${c.sessionId}`;
				setOpt((o) => ({ ...o, [optKey]: nextPaused }));
				setBusyKey(optKey);
				const res = await api("POST", "/sessions/pause", { channelId: c.channelId, minutes: nextPaused ? -1 : 0 });
				setBusyKey(null);
				if (res?.ok) {
					refresh();
					if (nextPaused) {
						notify(`已暂停「${c.title || c.sessionId}」（只记不回）`, {
							tone: "info",
							action: {
								label: "撤销",
								onClick: async () => {
									setOpt((o) => ({ ...o, [optKey]: false }));
									const undoRes = await api("POST", "/sessions/pause", { channelId: c.channelId, minutes: 0 });
									if (undoRes?.ok) { notify("已恢复回复", { tone: "success" }); refresh(); }
									else {
										setOpt((o) => { const next = { ...o }; delete next[optKey]; return next; });
										notify(undoRes?.error ?? "恢复失败");
									}
								}
							}
						});
					} else {
						notify("已恢复", { tone: "success" });
					}
				} else {
					setOpt((o) => { const next = { ...o }; delete next[optKey]; return next; });
					notify(res?.error ?? "操作失败");
				}
			};
			const reset = async (c) => {
				const ok = await confirm({
					title: "换一条新会话？",
					description: `会清空「${c.title || c.sessionId}」当前对话上下文，长期记忆不会受影响。`,
					confirmLabel: "换新会话"
				});
				if (!ok) return;
				await run("/sessions/reset", { channelId: c.channelId }, "已换一条新会话（记忆不受影响）", "换会话失败", `reset:${c.sessionId}`);
			};
			const archive = async (c) => {
				const shared = [...new Set((c.sharedChannels ?? []).map((cid) => cid.startsWith("bili:") ? "B站" : cid.startsWith("douyin") ? "抖音" : "").filter(Boolean))];
				const sharedNote = shared.length > 0 ? `共用这条会话的 ${shared.join("、")} 也一起停。` : "";
				const ok = await confirm({
					title: "归档这条会话？",
					description: `「${c.title || c.sessionId}」会从列表消失，归档后这条通道再来消息不会自动新建会话、也不会回话（正在发送中的那条回复可能仍会发出）。${sharedNote}记忆和聊天文本都保留，可以在下面「已归档」里恢复。`,
					confirmLabel: "归档"
				});
				if (!ok) return;
				await run("/sessions/archive", { sessionId: c.sessionId }, "已归档（记忆和聊天文本保留，可恢复）", "归档失败", `archive:${c.sessionId}`);
			};
			const restore = (c) => run("/sessions/restore", { sessionId: c.sessionId }, "已恢复，这条会话会重新出现在列表", "恢复失败", `restore:${c.sessionId}`);
			const elsewhere = chats.filter((c) => c.workspacePath !== ses.workspacePath).length;
			const globalBusy = busyKey === "global" || busyKey === "workspace" || busyKey === "migrate";
			const groupAllowCount = split(form.groupAllowList).length;
			const privateAllowCount = split(form.privateAllowList).length;
			const visibleChats = showAllChats ? chats : chats.slice(0, 30);
			const archivedAll = ses.archived ?? [];
			const archivedTotal = archivedAll.length;
			const archivedPages = Math.max(1, Math.ceil(archivedTotal / ARCHIVED_PAGE_SIZE));
			// 归档被恢复掉几条后页码会越界 ⇒ 用夹过的页码，别翻到空白页
			const archivedPageIndex = Math.min(archivedPage, archivedPages - 1);
			const visibleArchived = archivedAll.slice(archivedPageIndex * ARCHIVED_PAGE_SIZE, (archivedPageIndex + 1) * ARCHIVED_PAGE_SIZE);

			return h(react.Fragment, null,
				Group({ title: "连接与白名单" },
					Row({ title: "QQ 接入" }, status, h(Switch, { label: "QQ 接入", checked: form.enabled, onChange: (v) => save({ enabled: v }) })),
					form.enabled ? Row({ title: "SnowLuma 地址" }, field("wsUrl", { placeholder: "ws://127.0.0.1:3001" })) : null,
					form.enabled ? Row({ title: "访问令牌" }, h(Secret, { label: "访问令牌", value: form.accessToken, placeholder: qq.hasToken ? qq.tokenMasked : "accessToken", onChange: (e) => patch({ accessToken: e.target.value }), onBlur: () => { if (form.accessToken !== "") save(); }, onSubmit: blurOnEnter })) : null,
					form.enabled ? Row({ title: "主人 QQ" }, field("masterQqUin", { inputMode: "numeric" })) : null,
					form.enabled ? Row({ title: "所有群" }, Muted(form.allGroups ? "任何群里 @ 都回" : "只回下面列的群"), h(Switch, { label: "所有群", checked: form.allGroups, onChange: (v) => save({ allGroups: v }) })) : null,
					form.enabled && !form.allGroups ? Row({ title: h("span", { className: "fs-group-note-title" }, "只在这些群", Tag(groupAllowCount > 0 ? `${groupAllowCount} 个群` : "未填", groupAllowCount > 0 ? "outline" : "warning")) }, field("groupAllowList", { placeholder: "群号，逗号分隔；空 = 谁都不回" })) : null,
					form.enabled ? Row({ title: "所有好友", desc: "关掉后只回下面名单里的人，主人始终回。升级前好友私聊都会回，想保持那样就打开" }, Muted(form.allFriends ? "任何好友的私聊都回" : "只回名单里的人"), h(Switch, { label: "所有好友", checked: form.allFriends === true, onChange: (v) => save({ allFriends: v }) })) : null,
					form.enabled && !form.allFriends ? Row({ title: h("span", { className: "fs-group-note-title" }, "只回这些人", Tag(privateAllowCount > 0 ? `${privateAllowCount} 人` : "只回主人", "outline")) }, field("privateAllowList", { placeholder: "QQ 号，逗号分隔；空 = 只回主人" })) : null),
				form.enabled ? Group({ title: "回复节奏" },
					Row({ title: "群里只回点名", desc: "打开后：只在她被 @ 或叫名字时开口，关掉「接着听」和「自己想插一句」。几个机器人待在同一个群、互相接话刷屏时打开它" },
						h(Switch, { label: "群里只回点名", checked: form.mentionOnly === true, onChange: (v) => save({ mentionOnly: v }) })),
					Row({ title: "叫这些名字也算点名" }, field("callNames", { placeholder: "人格卡名字" })),
					Fold({ title: "高级节奏与去重", summary: `合批 ${form.batchMs}ms · 窗口 ${form.replyWindowMinutes} 分钟` },
						Row({ title: "群里回复挂引用", desc: "默认关：群里直接平铺说，别每条都挂 QQ「回复」引用条。打开后也只引用真正 @ 了她那条，不会挂一批消息的最后一条" },
							h(Switch, { label: "群里回复挂引用", checked: form.quoteReply === true, onChange: (v) => save({ quoteReply: v }) })),
						Row({ title: "新消息进来时正在回复", desc: "「排队等说完」等这一轮聊完再回；「插进当前轮」直接把消息插进正在跑的这一轮，群里也一样（仅改变本轮对话，记忆召回等下一轮刷新）" },
							h(Seg, {
								label: "新消息进来时正在回复",
								value: form.deliveryMode ?? "followup",
								options: [{ value: "followup", label: "排队等说完" }, { value: "steer", label: "插进当前轮" }],
								onChange: (v) => save({ deliveryMode: v })
							})),
						!form.mentionOnly ? Row({ title: "点名后接着听" },
							Num({ min: 0, max: 20, value: form.followUpCount, "aria-label": "条数", onChange: (e) => patch({ followUpCount: e.target.value }), onBlur: () => save() }), Muted("条"),
							Num({ min: 0, max: 1800, value: form.followUpSeconds, "aria-label": "秒数", onChange: (e) => patch({ followUpSeconds: e.target.value }), onBlur: () => save() }), Muted("秒")) : null,
						Row({ title: "连着发几条时", desc: "你连着发消息，她等你停手再一起回；0 = 每条都回" },
							Num({ min: 0, max: 15000, step: 500, value: form.batchMs, "aria-label": "等待毫秒", onChange: (e) => patch({ batchMs: e.target.value }), onBlur: () => save({ batchMs: form.batchMs === "" ? 3000 : Number(form.batchMs) }) }), Muted("毫秒")),
						Row({ title: "超过多久的消息只记不回", desc: "断线补拉 / 重启后积压的老消息，超过这个时间就只记进记忆、不回复（避免回一堆过时的话）" },
							Num({ min: 1, max: 1440, value: form.replyWindowMinutes, "aria-label": "分钟", onChange: (e) => patch({ replyWindowMinutes: e.target.value }), onBlur: () => save({ replyWindowMinutes: form.replyWindowMinutes === "" ? 120 : Number(form.replyWindowMinutes) }) }), Muted("分钟")))) : null,
				form.enabled && !form.mentionOnly ? Group({ title: "群里主动插话" },
					Row({ title: "群里主动插话" }, h(Switch, { label: "群里主动插话", checked: ij.enabled === true, onChange: (v) => save({ ij: { ...ij, enabled: v } }) })),
					ij.enabled ? Row({ title: "插话概率" }, ijNum("chance", "插话概率", 0, 100), Muted("%"), ijNum("maxPerHour", "每小时最多", 0, 30), Muted("次/小时")) : null,
					ij.enabled ? Row({ title: "说完话后冷却" }, ijNum("cooldownMinutes", "冷却", 0, 1440), Muted("分钟")) : null,
					ij.enabled ? Row({ title: "感兴趣的话题" }, Input({ value: ij.keywords ?? "", placeholder: "猫, 原神, 考研", onChange: (e) => patch({ ij: { ...ij, keywords: e.target.value } }), onBlur: () => save(), onSubmit: blurOnEnter })) : null,
					ij.enabled ? Row({ title: "特别关注（必接话）", desc: "名单里的 QQ 号发言时跳过随机概率直接接话，仍受冷却与每小时上限约束" }, Input({ value: ij.watchUins ?? "", placeholder: "QQ 号，逗号分隔", onChange: (e) => patch({ ij: { ...ij, watchUins: e.target.value } }), onBlur: () => save(), onSubmit: blurOnEnter })) : null,
					ij.enabled ? Row({ title: "日程忙碌时也允许插话", desc: "打开后日程处于 busy 时概率减半，睡觉时段仍不出声" }, h(Switch, { label: "忙时允许插话", checked: ij.allowWhenBusy === true, onChange: (v) => save({ ij: { ...ij, allowWhenBusy: v } }) })) : null,
					ij.enabled ? Row({ title: "最近搜的也算兴趣", desc: "她最近在 B 站搜过的词被群里提及时也加分；命中只算一次，不按命中几个词叠加" },
						h(Switch, { label: "动态兴趣", checked: ij.interest?.enabled === true, onChange: (v) => save({ ij: { ...ij, interest: { ...(ij.interest ?? {}), enabled: v } } }) }),
						ij.interest?.enabled === true ? Num({ min: 0, max: 1, step: 0.05, value: ij.interest?.weight ?? 0.2, "aria-label": "兴趣加分", onChange: (e) => patch({ ij: { ...ij, interest: { ...(ij.interest ?? {}), weight: e.target.value } } }), onBlur: () => save() }) : null) : null) : null,
				form.enabled ? Group({ title: "收藏与学习" },
					Row({ title: "收藏表情包", desc: stickersCollect ? undefined : "看到喜欢的表情会存下来，之后自己用" },
						Num({ min: 0, max: 100, value: form.stickersPerDay, "aria-label": "每天收藏几张", onChange: (e) => patch({ stickersPerDay: e.target.value }), onBlur: () => { if (form.stickersPerDay !== "") run("/stickers/config", { perDay: form.stickersPerDay }, "每天的上限改了", "保存失败"); } }),
						Muted("张/天"),
						h(Switch, { label: "收藏表情包", checked: stickersCollect, onChange: (v) => runOpt("stickersCollect", v, "/stickers/config", { collect: v }, v ? "会收藏喜欢的表情了" : "不再收藏表情", "保存失败") })),
					Row({ title: "学群里的说法", desc: slangEnabled ? undefined : "学每个群的梗和说话风格" }, h(Switch, { label: "学群里的说法", checked: slangEnabled, onChange: (v) => runOpt("slangEnabled", v, "/slang/config", { enabled: v }, v ? "会学群里的说法了" : "不再学群里的说法", "保存失败") })),
					slangEnabled ? Row({ title: "学说话方式", desc: "从别人的话里学「什么场合怎么说」，只学别人的、不带人名" }, h(Switch, { label: "学说话方式", checked: slangExpressions, onChange: (v) => runOpt("slangExpressions", v, "/slang/config", { expressions: v }, v ? "会学说话方式了" : "不再学说话方式", "保存失败") })) : null,
					slangEnabled ? Row({ title: "私聊也学", desc: "好友私聊里学到的只在那个私聊里用" }, h(Switch, { label: "私聊也学", checked: slangPrivate, onChange: (v) => runOpt("slangPrivate", v, "/slang/config", { privateChats: v }, v ? "私聊里也会学了" : "只学群里的", "保存失败") })) : null) : null,
				Group({ title: "会话", aside: chats.length > 0 ? Tag(String(chats.length), "outline") : null },
					Row({ title: "工作区" }, Select({ disabled: globalBusy, value: workspaceVal, "aria-label": "工作区",
						onChange: (e) => runOpt("workspace", e.target.value, "/sessions/workspace", e.target.value === "__dedicated__" ? { dedicated: true } : { path: e.target.value }, "新会话会放在这里", "切换失败", "workspace") },
						h("option", { key: "__dedicated__", value: "__dedicated__" }, "鱼的专用工作区"),
						...(ses.workspaces ?? []).filter((w) => w.path !== ses.dedicatedPath).map((w) => h("option", { key: w.path, value: w.path }, `${w.title || "未命名"} · ${w.path}`)))),
					Row({ title: "回复发到哪", desc: "B站 / 抖音 私信跟 QQ 共用会话时，回在哪一边" },
						h(Seg, {
							label: "回复发到哪",
							value: replyTarget,
							options: [{ value: "source", label: "哪边问的就回哪边" }, { value: "qq", label: "一律回 QQ" }],
							onChange: (v) => runOpt("replyTarget", v, "/sessions/reply-target", { replyTarget: v }, "回复发到这里", "保存失败", "replyTarget")
						})),
					Row({ title: "上下文达到阈值自动换新会话", desc: "每轮正常回复后检测窗口占比，达标自动退役旧会话并开新会话（记忆不受影响）" },
						h(Switch, { label: "自动换新会话", checked: form.autoResetEnabled === true, onChange: (v) => { patch({ autoResetEnabled: v }); run("/sessions/auto-reset", { enabled: v, ratio: Number(form.autoResetRatio) / 100 }, v ? "已开启自动换新会话" : "已关闭自动换新会话", "保存失败", "autoReset"); } }),
						form.autoResetEnabled ? Num({ min: 50, max: 95, value: form.autoResetRatio, "aria-label": "触发比例", onChange: (e) => patch({ autoResetRatio: e.target.value }), onBlur: () => run("/sessions/auto-reset", { enabled: form.autoResetEnabled === true, ratio: Number(form.autoResetRatio) / 100 }, "触发阈值已保存", "保存失败", "autoReset") }) : null,
						form.autoResetEnabled ? Muted("%") : null),
					elsewhere > 0 ? Row({ title: `${elsewhere} 个会话在别的工作区` }, Button({ disabled: globalBusy, onClick: () => run("/sessions/migrate", {}, (r) => `已迁移 ${r.migrated} 个${r.failed?.length ? `，${r.failed.length} 个失败` : ""}`, "迁移失败", "migrate") }, busyKey === "migrate" ? "迁移中…" : "迁过来")) : null,
					chats.length === 0
						? Empty({
							icon: "group_channels",
							title: "还没有会话",
							desc: form.enabled ? "收到 QQ 消息后会自动创建会话并显示在这里。" : "开启上方「QQ 接入」并连上 SnowLuma 后，收到的会话会出现在这里。"
						})
						: h(react.Fragment, null,
							h("div", { className: "fs-list" }, visibleChats.map((c) => {
								const paused = isPaused(c);
								const rowBusy = busyKey === `reset:${c.sessionId}` || busyKey === `pause:${c.sessionId}` || busyKey === `archive:${c.sessionId}`;
								return Item({ key: c.sessionId, text: c.title || c.sessionId, meta: [
									paused ? Tag("暂停中", "warning", { key: "p" }) : null, h("span", { key: "c" }, c.channelId),
									Button({ key: "r", variant: "ghost", disabled: rowBusy, onClick: () => reset(c) }, busyKey === `reset:${c.sessionId}` ? "切换中…" : "换新会话"),
									Button({ key: "b", variant: "ghost", disabled: rowBusy, onClick: () => pause(c) }, busyKey === `pause:${c.sessionId}` ? "处理中…" : paused ? "恢复" : "暂停"),
									Button({ key: "a", variant: "ghost", disabled: rowBusy, onClick: () => archive(c) }, busyKey === `archive:${c.sessionId}` ? "归档中…" : "归档")] });
							})),
							chats.length > 30 ? h("div", { className: "fs-pag-bar" },
								Button({ variant: "ghost", onClick: () => setShowAllChats((v) => !v) }, showAllChats ? "收起多余会话" : `展开全部 ${chats.length} 个会话`)) : null),
					archivedTotal > 0 ? h("div", null,
						h("div", { className: "fs-list" }, visibleArchived.map((c) =>
							Item({ key: `archived:${c.sessionId}`, text: c.title || c.sessionId, meta: [
								h("span", { key: "c" }, c.channelId), Tag("已归档", "outline", { key: "s" }),
								Button({ key: "b", variant: "ghost", disabled: busyKey === `restore:${c.sessionId}`, onClick: () => restore(c) }, busyKey === `restore:${c.sessionId}` ? "恢复中…" : "恢复")]
							}))),
						// 归档不止一屏时也要能翻过去，并且看得见一共多少条（#415 ④）
						h("div", { className: "fs-pag-bar" },
							Muted(`共 ${archivedTotal} 个已归档会话`),
							archivedTotal > ARCHIVED_PAGE_SIZE ? h("div", { className: "fs-row" },
								Button({ variant: "ghost", disabled: archivedPageIndex === 0, onClick: () => setArchivedPage((p) => Math.max(0, p - 1)) }, "上一页"),
								Muted(`第 ${archivedPageIndex + 1} / ${archivedPages} 页`),
								Button({ variant: "ghost", disabled: (archivedPageIndex + 1) * ARCHIVED_PAGE_SIZE >= archivedTotal, onClick: () => setArchivedPage((p) => p + 1) }, "下一页")) : null)) : null),
				confirmNode);
		}

		/**
		 * B站设置页「整份保存」的请求体（#77）。
		 *
		 * 这一页有两种保存：开关只把新值发给服务端（`save({ browse: { frames: v } })`），
		 * 输入框失焦走整份保存（把 form 里的字段全发一遍）。开关不回写 form 的话，
		 * 之后任何一次失焦都会带着 form 里的旧值把它盖回去 ——
		 * 表现就是「开关打开以后点别处，自己又关掉了」。所以先把这次的覆盖值并进 form，
		 * 再按并进去的结果拼请求体，调用方拿 `next` 写回表单。
		 * @param {object} form 表单当前值
		 * @param {{top?: object, browse?: object, post?: object, comments?: object}} [p] 这一次的覆盖值
		 */
		function biliSaveBody(form, p = {}) {
			const next = p.browse ? { ...form, ...p.browse } : form;
			return {
				next,
				body: {
					masterUid: form.masterUid, allowList: split(form.allowList), links: split(form.links, /\n+/), ...(p.top ?? {}),
					browse: { perDay: Number(next.perDay), videosPerSession: Number(next.videosPerSession), favoritePerDay: Number(next.favoritePerDay), searchKeywords: split(next.searchKeywords), searchPerDay: Number(next.searchPerDay), frames: next.frames === true, framesPerDay: Number(next.framesPerDay), framesPerDayChat: Number(next.framesPerDayChat),
						maxLinks: Number(next.maxLinks), subtitleChars: Number(next.subtitleChars), comment: next.comment === true, commentPerDay: Number(next.commentPerDay),
						// 回评论的每日上限：界面读得到、保存时却没带上，改了永远不生效
						commentReplyPerDay: Number(next.commentReplyPerDay),
						descChars: Number(next.descChars), hotCommentChars: Number(next.hotCommentChars),
						// 播放留痕：只让设置页管开与倍速，其余高级键（端口/profile/上限）原样带回。
						// ⚠️ 用 next.playback（配置里的原对象），别用 data —— biliSaveBody 是纯函数，没有 data。
						playback: { ...(next.playback && typeof next.playback === 'object' ? next.playback : {}), enabled: (next.playback?.enabled === true), rate: Number(next.playbackRate) || 2, maxMinutes: Number(next.playbackMaxMinutes) || 60 },
						...(p.browse ?? {}) },
					post: { perDay: Number(form.postPerDay), ...(p.post ?? {}) },
					comments: { perHour: Number(form.commentsPerHour), replyChars: Number(form.commentsReplyChars), ...(p.comments ?? {}) }
				}
			};
		}

		// 她在 B站 评论区留的话 → 能点开的链接（#191）。
		// post_id 是 browse.js 写的两条形状：comment-<aid>-<时间戳>（留一句）/ reply-<aid>-<rpid>（回一条）。
		// 自己发的动态 post_id 是 B站给的动态 id，不是 aid，这里认不出就返回空串 —— 别拼出打不开的链接。
		function biliPostUrl(pid) {
			const m = /^(comment|reply)-(\d+)(?:-(\d+))?$/.exec(String(pid ?? ''));
			if (m === null || (m[1] === 'reply' && m[3] === undefined)) return '';
			return `https://www.bilibili.com/video/av${m[2]}/?comment_on=1&comment_root_id=${m[1] === 'reply' ? m[3] : 0}`;
		}

		// ── B站（登录 / 私信 / 自己刷视频） ──
		function BiliPane({ data, refresh, notify, goSetting }) {
			const rawB = data?.bili ?? {};
			const rawBr = rawB.browse ?? {};
			const [confirm, confirmNode] = useConfirm();
			const [qr, setQr] = react.useState(null);
			const [cookie, setCookie] = react.useState("");
			const [acTime, setAcTime] = react.useState("");
			const [showCookie, setShowCookie] = react.useState(false);
			const [busy, setBusy] = react.useState(false);
			const [checkingComments, setCheckingComments] = react.useState(false);
			const [olderSeen, setOlderSeen] = react.useState({ items: [], next: null, started: false, busy: false });
			const [olderLog, setOlderLog] = react.useState({ items: [], next: null, started: false, busy: false });
			const [optBili, setOptBili] = react.useState({});
			const [form, setForm, patch] = useForm(data, () => ({
				masterUid: rawB.masterUid ?? "", allowList: (rawB.allowList ?? []).join("\n"), links: (rawB.links ?? []).join("\n"), replyWindowMinutes: rawB.replyWindowMinutes ?? 120,
				perDay: rawBr.perDay ?? 3, videosPerSession: rawBr.videosPerSession ?? 3, favoritePerDay: rawBr.favoritePerDay ?? 2, searchKeywords: (rawBr.searchKeywords ?? []).join("，"), searchPerDay: rawBr.searchPerDay ?? 2, frames: rawBr.frames === true, framesPerDay: rawBr.framesPerDay ?? 1, framesPerDayChat: rawBr.framesPerDayChat ?? 10,
				maxLinks: rawBr.maxLinks ?? 3, subtitleChars: rawBr.subtitleChars ?? 1200, comment: rawBr.comment === true, commentPerDay: rawBr.commentPerDay ?? 1, descChars: rawBr.descChars ?? 300, hotCommentChars: rawBr.hotCommentChars ?? 80,
				postPerDay: rawB.post?.perDay ?? 1, commentsPerHour: rawB.comments?.perHour ?? 6, commentsReplyChars: rawB.comments?.replyChars ?? 40,
				// 回评论的每日上限：以前只读了 form.commentReplyPerDay 却没初始化，那个数字框一直空白
				commentReplyPerDay: rawB.commentReplyPerDay ?? 1,
				// 真播一遍留观看痕迹（B站按 heartbeat 记进度；不播历史里什么都没有）。
				// 整个 playback 对象存进 form —— 保存时才能原样带回端口/profile 这些高级键。
				playback: rawBr.playback ?? {}, playbackRate: rawBr.playback?.rate ?? 2, playbackMaxMinutes: rawBr.playback?.maxMinutes ?? 60
			}));
			react.useEffect(() => { setOptBili({}); }, [data]);

			// 扫码状态 2s 轮询一次
			const qrLive = qr !== null && (qr.status === "waiting" || qr.status === "scanned");
			react.useEffect(() => {
				if (!qrLive) return undefined;
				let alive = true;
				const pollQr = async () => {
					const r = await api("POST", "/bili/qr/poll", {});
					if (!alive) return;
					if (!r?.ok) { setQr((q) => (q ? { ...q, status: "error", error: r?.error ?? "出错了" } : q)); return; }
					if (r.status === "ok") { setQr(null); notify(`已登录 ${r.uname || ""}`); refresh(); return; }
					setQr((q) => (q ? { ...q, status: r.status } : q));
				};
				const stop = startVisibleInterval(pollQr, 2000);
				return () => { alive = false; stop(); };
			}, [qrLive]);
			if (!data) return Skeleton({ variant: "group", rows: 6 });
			if (data.ok === false) return Notice({ title: "B站设置加载失败", desc: data.error, onRetry: refresh });
			if (!form) return Skeleton({ variant: "group", rows: 6 });

			const b = {
				...rawB, ...(optBili.top ?? {}),
				browse: {
					...rawBr, ...(optBili.browse ?? {}),
					playback: { ...(rawBr.playback ?? {}), ...(optBili.browse?.playback ?? {}) }
				},
				post: { ...(rawB.post ?? {}), ...(optBili.post ?? {}) },
				comments: { ...(rawB.comments ?? {}), ...(optBili.comments ?? {}) }
			};
			const br = b.browse;

			const act = async (path, body, okMsg, failMsg) => {
				setBusy(true);
				const r = await api("POST", path, body);
				setBusy(false);
				if (!r?.ok) notify(r?.error ?? failMsg);
				else { if (okMsg) notify(typeof okMsg === "function" ? okMsg(r) : okMsg); refresh(); }
				return r;
			};
			const save = async (p = {}) => {
				const prev = form;
				const prevOpt = optBili;
				const hasOverlay = Boolean(p.top || p.browse || p.post || p.comments);
				if (hasOverlay) {
					setOptBili((cur) => ({
						top: { ...(cur.top ?? {}), ...(p.top ?? {}) },
						browse: {
							...(cur.browse ?? {}), ...(p.browse ?? {}),
							...(p.browse?.playback ? { playback: { ...(cur.browse?.playback ?? {}), ...p.browse.playback } } : {})
						},
						post: { ...(cur.post ?? {}), ...(p.post ?? {}) },
						comments: { ...(cur.comments ?? {}), ...(p.comments ?? {}) }
					}));
				}
				const { next, body } = biliSaveBody(form, p);
				if (next !== form) setForm(next);
				const r = await act("/channels/bili-config", body, null, "保存失败");
				if (!r?.ok) {
					setForm(prev);
					if (hasOverlay) setOptBili(prevOpt);
				}
				return r;
			};
			const logout = async () => {
				const ok = await confirm({
					title: "退出 B站登录？",
					description: "退出后将停止收取 B站私信和自动刷视频，需要重新扫码或填写 Cookie 才能登录。",
					confirmLabel: "退出登录",
					danger: true
				});
				if (ok) act("/bili/logout", {}, "已退出", "退出失败");
			};
			const checkCommentsNow = async () => {
				setCheckingComments(true);
				await act("/bili/comments-now", {}, (r) => (r.replied || r.skipped ? `回了 ${r.replied} 条，跳过 ${r.skipped} 条` : "没有新评论"), "没看成");
				setCheckingComments(false);
			};
			const startQr = async () => {
				const r = await act("/bili/qr/start", {}, null, "拿不到二维码");
				if (r?.ok) { setShowCookie(false); setQr({ svg: r.svg, status: "waiting" }); }
			};
			const cookieLogin = async () => {
				const r = await act("/bili/cookie", { cookie, acTimeValue: acTime }, (x) => `已登录 ${x.uname || ""}`, "登录失败");
				if (r?.ok) { setCookie(""); setAcTime(""); setShowCookie(false); }
			};
			const blurOnEnter = (e) => (e.target || e.currentTarget)?.blur?.();
			const submitCookie = () => { if (!busy && cookie !== "") cookieLogin(); };
			const sw = (label, checked, onChange) => h(Switch, { label, checked, onChange });
			const field = (name, props) => Input({ value: form[name], onChange: (e) => patch({ [name]: e.target.value }), onBlur: () => save(), onSubmit: blurOnEnter, ...props });

			const live = b.loggedIn && !b.authInvalid;
			const account = live ? State("done", b.uname || `UID ${b.uid}`, `UID ${b.uid || "?"}`) : b.authInvalid ? State("error", "登录失效") : State("idle", "未登录");
			const renewIssue = !live ? null : !b.canRenew ? "这种登录不能自动续期，扫码登录一次就好" : b.renewError ? `续期失败：${b.renewError}` : null;
			const poll = !b.enabled || !live ? null : b.lastError ? State("error", b.lastError) : b.lastPollAt ? State("done", relTime(b.lastPollAt, Date.now()), "上次收私信") : State("ongoing", "启动中");
			const qrText = qr === null ? null : qr.status === "scanned" ? "在手机上确认" : qr.status === "expired" ? "二维码过期了" : qr.status === "error" ? (qr.error || "出错了") : "用 B站 App 扫码";
			const recent = b.recent ?? [];
			const so = b.social ?? {};
			const post = b.post ?? {};
			const cm = b.comments ?? {};
			const socialLog = [
				...(so.post?.recent ?? []).map((x) => ({ key: `p${x.id}`, tag: Tag(/^(comment|reply)-/.test(x.id) ? "评论" : "动态", "outline"), text: x.content, at: x.at, href: biliPostUrl(x.id) })),
				...(so.comments?.recent ?? []).map((x, i) => ({ key: `c${i}${x.at}`, tag: Tag(x.status === "replied" ? "回了" : x.status === "failed" ? "没发出" : "没回", x.status === "failed" ? "danger" : undefined),
					text: `${x.name}：${x.content}${x.reply ? ` → ${x.reply}` : ""}`, at: x.at }))
			].sort((x, y) => y.at - x.at).slice(0, 10);
			// #132：加载更多的旧记录合并进面板给的最近几条后面
			const socialLogAll = [...socialLog, ...olderLog.items.map((x) => ({
				key: x.key,
				tag: x.kind === "post" ? Tag(/^(comment|reply)-/.test(x.pid ?? "") ? "评论" : "动态", "outline")
					: Tag(x.status === "replied" ? "回了" : x.status === "failed" ? "没发出" : "没回", x.status === "failed" ? "danger" : undefined),
				text: x.text, at: x.at, href: x.kind === "post" ? biliPostUrl(x.pid) : ""
			}))].sort((x, y) => y.at - x.at);
			const recentAll = [...recent, ...olderSeen.items];
			const seenNext = olderSeen.started ? olderSeen.next : (recent.length > 0 ? recent[recent.length - 1].seenAt : null);
			const logNext = olderLog.started ? olderLog.next : (socialLog.length > 0 ? socialLog[socialLog.length - 1].at : null);
			const loadMoreSeen = async () => {
				if (seenNext === null || olderSeen.busy) return;
				setOlderSeen((s) => ({ ...s, busy: true }));
				const r = await api("GET", `/bili/seen?before=${seenNext}&limit=20`);
				if (r?.ok) setOlderSeen((s) => ({ items: [...s.items, ...r.items], next: r.next, started: true, busy: false }));
				else { setOlderSeen((s) => ({ ...s, busy: false })); notify(r?.error ?? "加载失败"); }
			};
			const loadMoreLog = async () => {
				if (logNext === null || olderLog.busy) return;
				setOlderLog((s) => ({ ...s, busy: true }));
				const r = await api("GET", `/bili/social-log?before=${logNext}&limit=20`);
				if (r?.ok) setOlderLog((s) => ({ items: [...s.items, ...r.items], next: r.next, started: true, busy: false }));
				else { setOlderLog((s) => ({ ...s, busy: false })); notify(r?.error ?? "加载失败"); }
			};

			const disabledHint = b.enabled !== true ? "请先开启上方「B站接入」" : undefined;

			return h(react.Fragment, null,
				Group({ title: "账号" },
					Row({ title: "B站账号" }, account, renewIssue ? Tag("不能续期", "warning") : null,
						Button({ variant: live ? undefined : "primary", disabled: busy, onClick: startQr }, live ? "换号" : "扫码登录"),
						Button({ variant: "ghost", "aria-expanded": showCookie, onClick: () => { setQr(null); setShowCookie(!showCookie); } }, "Cookie"),
						b.loggedIn ? Button({ variant: "danger", disabled: busy, onClick: logout }, "退出") : null),
					renewIssue ? Notice({
						tone: "warn",
						title: "登录状态无法自动续期",
						desc: renewIssue,
						action: Button({ disabled: busy, onClick: startQr }, "扫码重新登录"),
						style: { margin: "6px 0" }
					}) : null,
					qr === null ? null : h("div", { className: "fs-qr" },
						qr.status === "expired" || qr.status === "error" ? null
							: h("div", { className: "fs-qr-box" }, h("img", { alt: "B站登录二维码", src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr.svg)}` })),
						State(qr.status === "scanned" ? "ongoing" : qr.status === "expired" || qr.status === "error" ? "error" : "idle", qrText),
						qr.status === "expired" || qr.status === "error" ? Button({ onClick: startQr }, "重新获取") : null),
					showCookie ? Row({ title: "Cookie" }, h(Secret, { label: "Cookie", value: cookie, placeholder: "SESSDATA=…; bili_jct=…", onChange: (e) => setCookie(e.target.value), onSubmit: submitCookie })) : null,
					showCookie ? Row({ title: "ac_time_value" }, h(Secret, { label: "ac_time_value", value: acTime, placeholder: "可选，用于自动续期", onChange: (e) => setAcTime(e.target.value), onSubmit: submitCookie }),
						Button({ variant: "primary", disabled: busy || cookie === "", onClick: cookieLogin }, "登录")) : null,
					Row({ title: "B站接入" }, poll, sw("B站接入", b.enabled === true, (v) => save({ top: { enabled: v } })))),
				Group({ title: "私信" },
					Row({ title: "自动回复" }, b.autoReply ? null : Muted("只记不回"), sw("自动回复", b.autoReply === true, (v) => save({ top: { autoReply: v } }))),
					Row({ title: "主人 UID", desc: "填了之后，可以在 QQ 私聊里让她去 B站 给你发一条私信" }, field("masterUid", { inputMode: "numeric" })),
					Row({ title: "白名单", stack: true, desc: "在名单里的人，不用互关也会回。填 B站数字 UID，一行一个。", hint: "一行一个 B站数字 UID；Ctrl/Cmd+Enter 保存" },
						Area({ value: form.allowList, placeholder: "B站 UID，一行一个", onChange: (e) => patch({ allowList: e.target.value }), onBlur: () => save(), onSubmit: () => save() })),
					Row({ title: "互关的人也回" }, sw("互关的人也回", b.replyMutual !== false, (v) => save({ top: { replyMutual: v } }))),
					Row({ title: "主动私信主人" }, sw("主动私信主人", b.proactive === true, (v) => save({ top: { proactive: v } }))),
					Fold({
						title: "高级私信与账号关联",
						summary: `窗口 ${form.replyWindowMinutes} 分钟 · 关联 ${split(form.links, /\n+/).length} 人`
					},
						Row({ title: "超过多久的消息只记不回", desc: "断线补拉 / 重启后积压的老消息，超过这个时间就只记进记忆、不回复" },
							Num({ min: 1, max: 1440, value: form.replyWindowMinutes, "aria-label": "分钟", onChange: (e) => patch({ replyWindowMinutes: e.target.value }), onBlur: () => save({ top: { replyWindowMinutes: form.replyWindowMinutes === "" ? 120 : Number(form.replyWindowMinutes) } }) }), Muted("分钟")),
						Row({ title: "同一个人", stack: true, hint: "格式：B站 UID=QQ 号，每行一个；Ctrl/Cmd+Enter 保存" },
							Area({ value: form.links, placeholder: "B站 UID=QQ 号，每行一个", onChange: (e) => patch({ links: e.target.value }), onBlur: () => save(), onSubmit: () => save() })))),
				Group({ title: "刷视频", aside: Tag(`今天 ${br.todayCount ?? 0} / ${br.perDay ?? 3}`, "outline") },
					Row({ title: "空闲时自己刷" },
						br.enabled !== false && b.enabled !== true ? Muted("需先开启接入") : null,
						br.enabled !== false ? Button({ variant: "ghost", disabled: br.running === true || b.enabled !== true, title: disabledHint, onClick: () => act("/bili/browse-now", {}, "开始刷了", "没刷成") }, br.running ? "正在刷…" : "现在刷") : null,
						sw("空闲时自己刷", br.enabled !== false, (v) => save({ browse: { enabled: v } }))),
					br.enabled !== false ? Row({ title: "每天" },
						Num({ min: 0, max: 12, value: form.perDay, "aria-label": "轮数", onChange: (e) => patch({ perDay: e.target.value }), onBlur: () => save() }), Muted("轮 ×"),
						Num({ min: 1, max: 6, value: form.videosPerSession, "aria-label": "每轮条数", onChange: (e) => patch({ videosPerSession: e.target.value }), onBlur: () => save() }), Muted("条")) : null,
					br.enabled !== false ? Row({ title: "喜欢就点赞" }, sw("喜欢就点赞", br.like === true, (v) => save({ browse: { like: v } }))) : null,
					br.enabled !== false ? Row({ title: "刷到就分享", desc: "带链接和感受，发到你的 QQ 私聊；多少条受「主动开口」那边的额度管" },
						br.share !== false && goSetting ? Button({ variant: "ghost", onClick: () => goSetting("life") }, "主动开口配额") : null,
						sw("刷到就分享", br.share !== false, (v) => save({ browse: { share: v } }))) : null,
					br.enabled !== false ? Row({ title: "看完就收藏", desc: "收进默认收藏夹，建议 1–3 个/天；要能看图的模型（flash 可以、pro 不行）" },
						br.favorite ? Muted(`今天收藏了 ${br.favoritedToday ?? 0}`) : null,
						sw("想再看的就收藏", br.favorite === true, (v) => save({ browse: { favorite: v } })),
						br.favorite ? Num({ min: 0, max: 30, value: form.favoritePerDay, "aria-label": "一天最多收藏几个", onChange: (e) => patch({ favoritePerDay: e.target.value }), onBlur: () => save() }) : null,
						br.favorite ? Muted("个/天") : null) : null,
					br.enabled !== false ? Row({ title: "也看弹幕", desc: "看视频时顺便看几条弹幕（只看不发）" }, sw("也看弹幕", br.danmaku !== false, (v) => save({ browse: { danmaku: v } }))) : null,
					br.enabled !== false ? Row({ title: "按关键词搜一下", desc: "让她偶尔按自己最近感兴趣的东西搜一下，当作刷视频的又一个来源；只读" },
						br.search ? Muted(`今天搜了 ${br.searchedToday ?? 0} / ${br.searchPerDay ?? 2} 次`) : null,
						sw("按关键词搜一下", br.search === true, (v) => save({ browse: { search: v } }))) : null,
					br.enabled !== false && br.search ? Row({ title: "搜什么词", desc: "留空 = 她自己按最近看过的提一个；填了就按你的搜（逗号分隔，比如：插件，大肥鱼）" },
						Input({ value: form.searchKeywords, placeholder: "插件，大肥鱼", "aria-label": "搜索关键词", onChange: (e) => patch({ searchKeywords: e.target.value }), onBlur: () => save(), onSubmit: blurOnEnter })) : null,
					br.enabled !== false && br.search ? Row({ title: "一天最多搜" },
						Num({ min: 0, max: 12, value: form.searchPerDay, "aria-label": "一天最多搜几次", onChange: (e) => patch({ searchPerDay: e.target.value }), onBlur: () => save() }), Muted("次")) : null),
				br.enabled !== false ? Group({ title: "画面与评论互动" },
					Row({ title: "看一眼画面", desc: "抽开头 1 分钟拼 9 格一起看，一条十几秒；要用能看图的模型（flash 可以、pro 不行）" },
						br.frames ? Muted(`今天看了 ${br.framedToday ?? 0}`) : null,
						sw("看一眼画面", br.frames === true, (v) => save({ browse: { frames: v } }))),
					br.frames ? Row({ title: "看图每日上限" },
						Muted("自己刷"),
						Num({ min: 0, max: 15, value: form.framesPerDay, "aria-label": "自己刷每天最多几条", onChange: (e) => patch({ framesPerDay: e.target.value }), onBlur: () => save() }),
						Muted("条/天 · 你发链接"),
						Num({ min: 0, max: 30, value: form.framesPerDayChat, "aria-label": "你发链接时每天最多几条", onChange: (e) => patch({ framesPerDayChat: e.target.value }), onBlur: () => save() }),
						Muted(`条/天（今天 ${br.framedTodayChat ?? 0}）`)) : null,
					Row({ title: "回一条评论", desc: "在她看的视频评论区挑一条值得搭话的回一句（楼中楼）；不追着聊、不抬杠" },
						sw("回一条评论", br.commentReply === true, (v) => save({ browse: { commentReply: v } })),
						br.commentReply ? Num({ min: 0, max: 20, value: form.commentReplyPerDay, "aria-label": "一天最多回几条", onChange: (e) => patch({ commentReplyPerDay: e.target.value }), onBlur: () => save() }) : null,
						br.commentReply ? Muted("条/天") : null,
						br.commentReply ? Muted(`（今天回了 ${br.repliedToday ?? 0}）`) : null,
						br.commentReply && br.replyLast
							? h("a", {
									className: "fs-unit",
									style: { flexBasis: "100%", marginTop: "2px" },
									href: `https://www.bilibili.com/video/${br.replyLast.bvid}?comment_on=1`,
									target: "_blank",
									rel: "noreferrer",
									title: br.replyLast.title ?? ""
								}, `最近一次：回 @${br.replyLast.name || "某人"}「${String(br.replyLast.text ?? "").slice(0, 20)}」`)
							: null),
					Row({ title: "留一句", desc: `真看完、有感觉的视频，在评论区留一句（不超过 25 字，只写不追回复），一天最多 ${br.commentPerDay ?? 1} 条` },
						br.comment ? Muted(`今天留了 ${br.commentedToday ?? 0}`) : null,
						sw("留一句", br.comment === true, (v) => save({ browse: { comment: v } })),
						br.comment ? Num({ min: 0, max: 20, value: form.commentPerDay, "aria-label": "一天最多几条", onChange: (e) => patch({ commentPerDay: e.target.value }), onBlur: () => save() }) : null,
						br.comment ? Muted("条/天") : null),
					Fold({
						title: "播放留痕与链接细读（高级）",
						summary: `${br.playback?.enabled ? `留痕 ${form.playbackRate}×` : "不留痕"} · 链接 ${form.maxLinks} 条`
					},
						Row({ title: "真播一遍留观看痕迹",
							desc: "在真的浏览器里把视频放一遍，B站历史里才有记录、首页推荐才会跟着变，播放时另开独立窗口" },
							sw("留观看痕迹", br.playback?.enabled === true, (v) => save({ browse: { playback: { ...(form.playback ?? {}), enabled: v, rate: Number(form.playbackRate) || 2 } } }))),
						br.playback?.enabled ? Row({ title: "播放倍速与上限", desc: "2 倍速 = 视频时长一半；单条上限防长视频拖慢整轮" },
							Muted("倍速"),
							Num({ min: 1, max: 8, step: 1, value: form.playbackRate, "aria-label": "播放倍速", onChange: (e) => patch({ playbackRate: e.target.value }), onBlur: () => save({ browse: { playback: { ...(br.playback ?? {}), enabled: true, rate: Number(form.playbackRate) || 2 } } }) }),
							Muted("× · 最多"),
							Num({ min: 1, max: 180, step: 10, value: form.playbackMaxMinutes, "aria-label": "一条最多占多久", onChange: (e) => patch({ playbackMaxMinutes: e.target.value }), onBlur: () => save({ browse: { playback: { ...(form.playback ?? {}), enabled: true, rate: Number(form.playbackRate) || 2, maxMinutes: Number(form.playbackMaxMinutes) || 60 } } }) }),
							Muted("分钟")) : null,
						Row({ title: "你发视频给她时读多细", stack: true, desc: "你在聊天里发 B站 链接，她先看一遍再回；四个数字都可以改，字数是节选上限，不写 0 就行" },
							h("div", { className: "fs-inline-ctl" },
								Num({ min: 1, max: 5, value: form.maxLinks, "aria-label": "最多读几条", onChange: (e) => patch({ maxLinks: e.target.value }), onBlur: () => save() }), Muted("条"),
								Num({ min: 0, max: 3000, step: 100, value: form.subtitleChars, "aria-label": "字幕字数", onChange: (e) => patch({ subtitleChars: e.target.value }), onBlur: () => save() }), Muted("字字幕"),
								Num({ min: 0, max: 1000, step: 50, value: form.descChars, "aria-label": "简介字数", onChange: (e) => patch({ descChars: e.target.value }), onBlur: () => save() }), Muted("字简介"),
								Num({ min: 0, max: 500, step: 20, value: form.hotCommentChars, "aria-label": "热评字数", onChange: (e) => patch({ hotCommentChars: e.target.value }), onBlur: () => save() }), Muted("字热评"))))) : null,
				Group({ title: "动态和评论", aside: post.enabled ? Tag(`今天发了 ${so.post?.todayCount ?? 0} / ${post.perDay ?? 1}`, "outline") : null },
					Row({ title: "自己发动态", desc: "醒着的时候按心情和最近刷到的随手发，纯文字" },
						post.enabled && b.enabled !== true ? Muted("需先开启接入") : null,
						post.enabled ? Button({ variant: "ghost", disabled: busy || so.post?.running === true || b.enabled !== true, title: disabledHint, onClick: () => act("/bili/post-now", {}, (r) => `发了：${r.text}`, "没发成") }, so.post?.running ? "正在写…" : "现在发一条") : null,
						sw("自己发动态", post.enabled === true, (v) => save({ post: { enabled: v } }))),
					post.enabled ? Row({ title: "每天最多" }, Num({ min: 0, max: 5, value: form.postPerDay, "aria-label": "每天最多几条", onChange: (e) => patch({ postPerDay: e.target.value }), onBlur: () => save() }), Muted("条")) : null,
					Row({ title: "回评论", desc: "别人在她的动态 / 视频下评论或回复她时回一句；广告、引战不回" },
						cm.enabled && b.enabled !== true ? Muted("需先开启接入") : null,
						cm.enabled ? Button({ variant: "ghost", disabled: busy || checkingComments || b.enabled !== true, title: disabledHint, onClick: checkCommentsNow }, checkingComments ? "查看中…" : "现在看一眼") : null,
						sw("回评论", cm.enabled === true, (v) => save({ comments: { enabled: v } }))),
				cm.enabled ? Row({ title: "别人评论区 @ 她也回", desc: "在别人的视频 / 动态评论区 @ 她时回一句；回复大家都看得到" }, sw("别人评论区 @ 她也回", cm.atMe === true, (v) => save({ comments: { atMe: v } }))) : null,
				cm.enabled && cm.atMe ? Row({ title: "@ 她时先读一下视频", desc: "把简介和字幕节选塞进提示词再回；多两次 B站 接口调用" }, sw("@ 她时先读一下视频", cm.atReadVideo === true, (v) => save({ comments: { atReadVideo: v } }))) : null,
					cm.enabled ? Row({ title: "每小时最多" }, Num({ min: 0, max: 30, value: form.commentsPerHour, "aria-label": "每小时最多回几条", onChange: (e) => patch({ commentsPerHour: e.target.value }), onBlur: () => save() }), Muted("条")) : null,
					cm.enabled ? Row({ title: "回一句大概多长", desc: "给模型的上限提示，不是硬截断；评论区默认 40 字比较像真人" },
						Num({ min: 10, max: 300, step: 10, value: form.commentsReplyChars, "aria-label": "回评论字数", onChange: (e) => patch({ commentsReplyChars: e.target.value }), onBlur: () => save() }), Muted("字")) : null,
					so.lastError ? Row({ title: "上次出错" }, State("error", so.lastError)) : null,
					socialLogAll.length === 0 ? null : h(react.Fragment, null,
						h("div", { className: "fs-list" }, socialLogAll.map((x) => h("div", { className: "fs-read-item", key: x.key },
							h("div", { className: "fs-read-head" }, x.tag, h("span", { className: "fs-read-text" }, x.text)),
							h("div", { className: "fs-read-foot" },
								x.href ? h("a", { href: x.href, target: "_blank", rel: "noreferrer" }, "打开") : null,
								h("span", null, relTime(x.at, Date.now())))))),
						logNext !== null ? h("div", { className: "fs-pag-bar" }, Button({ variant: "ghost", disabled: olderLog.busy, onClick: loadMoreLog }, olderLog.busy ? "加载中…" : "加载更多")) : null)),
				recentAll.length === 0 ? null : Group({ title: "最近看过" },
					h("div", { className: "fs-list" }, recentAll.map((v) => h("div", { className: "fs-read-item", key: v.bvid },
						h("div", { className: "fs-read-head" },
							Tag(v.favorited ? "藏" : v.liked ? "赞" : v.skipped ? "划走" : v.source === "following" ? "关注" : v.source === "search" ? "搜索" : "推荐", v.liked ? "danger" : undefined),
							h("span", { className: "fs-read-text" }, `${v.title}${v.impression ? ` · ${v.impression}` : ""}`)),
						h("div", { className: "fs-read-foot" },
							h("a", { href: `https://www.bilibili.com/video/${v.bvid}`, target: "_blank", rel: "noreferrer" }, v.owner || v.bvid),
							h("span", null, relTime(v.seenAt, Date.now())))))),
					seenNext !== null ? h("div", { className: "fs-pag-bar" }, Button({ variant: "ghost", disabled: olderSeen.busy, onClick: loadMoreSeen }, olderSeen.busy ? "加载中…" : "加载更多")) : null),
				confirmNode);
		}

		// ── 按需加载的分块：抖音页（client.douyin.js）、记忆检视 / 动态（client.soul.js）、模型（client.models.js）、人格（client.persona.js）；控件通过 props.ui 传过去 ──
		const chunks = Object.create(null);
		const resolvedChunks = Object.create(null);
		function ChunkTab({ file, pick, failText, ...props }) {
			const [mod, setMod] = react.useState(() => (resolvedChunks[file] ? { module: resolvedChunks[file] } : null));
			const [attempt, setAttempt] = react.useState(0);
			const retry = react.useCallback(() => {
				delete chunks[file];
				delete resolvedChunks[file];
				setMod(null);
				setAttempt((n) => n + 1);
			}, [file]);
			react.useEffect(() => {
				let alive = true;
				if (resolvedChunks[file]) {
					setMod((prev) => (prev?.module === resolvedChunks[file] ? prev : { module: resolvedChunks[file] }));
					return undefined;
				}
				if (typeof require.async !== "function") {
					setMod({ error: "这个版本的 DSH 不支持按需加载，升级后再试" });
					return undefined;
				}
				chunks[file] ??= require.async(`./${file}`);
				chunks[file].then((m) => {
					resolvedChunks[file] = m;
					if (alive) setMod({ module: m });
				}, (error) => {
					delete chunks[file];
					if (alive) setMod({ error: String(error instanceof Error ? error.message : error) });
				});
				return () => { alive = false; };
			}, [file, attempt]);
			const cached = resolvedChunks[file] ?? mod?.module;
			const Pane = cached ? (pick(cached) ?? pick(cached?.default ?? {})) : null;
			if (Pane) return h(Pane, { ...props, api, apiBase: API, relTime, fmtDueAt, ui });
			if (mod === null) return Skeleton({ variant: "group", rows: 4 });
			return Notice({ title: failText, desc: mod.error, onRetry: retry });
		}

		// ── 面板根组件：页签 + 数据装载 + 轮询 ──
		const TAB_KEYS = { memory: "忆", character: "角", daily: "常", channels: "台", models: "模", system: "统", guide: "引", retrieval: "索", persona: "人", life: "自", inspector: "忆", activity: "动", behavior: "习", qq: "Q", bili: "B", douyin: "抖", version: "版", diag: "志", support: "服" };
		const TABS = [
			["memory", "记忆", [["retrieval", "检索设置"], ["people", "人物与关系"], ["memories", "记忆内容"], ["recall-test", "检索测试"], ["weekly", "周记"], ["archives", "记忆存档"], ["backups", "导入与备份"]]],
			["character", "角色", [["persona", "人格卡"], ["templates", "人格模板"], ["growth", "成长"], ["worldinfo", "世界书"], ["prompts", "提示词"], ["habits", "说话习惯"], ["groups", "群设定"], ["chat-models", "聊天模型"]]],
			["daily", "日常", [["life", "主动开口"], ["scheduled-tasks", "定时任务"], ["relay", "熟人传话"], ["activity", "最近动态"], ["diary", "日记"], ["stickers", "表情包"], ["slang", "学到的说法"]]],
			["channels", "平台", [["qq", "QQ"], ["bili", "B站"], ["douyin", "抖音"], ["platform-catalog", "插件目录"]]],
			["models", "模型", [["models", "功能模型"], ["usage", "用量与价格"], ["web", "联网搜索"], ["voice", "语音"]]],
			["system", "系统", [["interface", "界面"], ["version", "版本更新"], ["diag", "运行日志"], ["support", "问客服"]]]
		];
		const NAV_GROUPS = TABS.map(([id, label]) => ({ id, label }));
		const SUBTABS = Object.fromEntries(TABS.map(([id, , subs]) => [id, subs]));
		const DEFAULT_TABS = Object.fromEntries(TABS.map(([id, , subs]) => [id, subs[0][0]]));
		// 已装平台插件的动态子页签：列表运行时拉，装不进 SUBTABS（client-lint 钉着那几行原文）⇒ 渲染处拼接，
		// 这里只管位置记忆认不认得。ext- 前缀保证跟静态 id 不撞车。
		const EXT_SUBTAB_RE = /^ext-[a-z0-9][a-z0-9_-]{0,31}$/;
		const extSubtabId = (id) => `ext-${String(id ?? "").trim().toLowerCase()}`;
		const subtabKnown = (group, id) => (SUBTABS[group] ?? []).some(([sid]) => sid === id) || (group === "channels" && EXT_SUBTAB_RE.test(String(id ?? "")));
		// ── 设置页位置记忆（#405）──
		// 只存在当前浏览器的 localStorage：换台设备 / 清缓存就没了，也不碰服务端状态。
		// 键名跟 guide-visible 一个风格；带版本号，将来 schema 变了读不懂就回默认值。
		const NAV_STATE_KEY = "fish-soul:panel-nav";
		const NAV_STATE_VERSION = 1;
		// 记忆筛选条件的存储键由主面板定（主面板的「恢复默认」要清它），分块通过 props 接过来。
		const MEMORY_FILTER_KEY = "fish-soul:memory-filter";
		let navCache = null;
		const readNavState = () => {
			let raw = null;
			try { raw = window.localStorage.getItem(NAV_STATE_KEY); } catch { raw = null; }
			if (navCache && navCache.raw === raw) return navCache.parsed;
			let parsed = null;
			if (raw) {
				try {
					const obj = JSON.parse(raw);
					if (obj && typeof obj === "object" && obj.v === NAV_STATE_VERSION) parsed = obj;
				} catch { parsed = null; }
			}
			navCache = { raw, parsed };
			return parsed;
		};
		// 读到的值一律按当前 TABS 校一遍：分组 / 子页认不出来的就回落默认，坏值不会白屏。
		const navStateOf = (raw) => {
			const obj = raw && typeof raw === "object" ? raw : {};
			const tab = NAV_GROUPS.some((g) => g.id === obj.tab) ? obj.tab : "memory";
			const subtab = subtabKnown(tab, obj.subtab) ? obj.subtab : (DEFAULT_TABS[tab] ?? "");
			const remembered = {};
			const rawRemembered = obj.remembered && typeof obj.remembered === "object" ? obj.remembered : {};
			for (const group of NAV_GROUPS) {
				const id = rawRemembered[group.id];
				if (typeof id === "string" && subtabKnown(group.id, id)) remembered[group.id] = id;
			}
			return { tab, subtab, remembered };
		};
		// 写侧也校验一遍：只写当前 TABS 里认得的分组 / 子页，手工改坏的存储不会传染。
		const saveNavState = (tab, subtab, remembered) => {
			const clean = {};
			for (const [group, id] of Object.entries(remembered ?? {})) {
				if (NAV_GROUPS.some((g) => g.id === group) && subtabKnown(group, id)) clean[group] = id;
			}
			const payload = { v: NAV_STATE_VERSION, tab, subtab, remembered: clean };
			navCache = null;
			try { window.localStorage.setItem(NAV_STATE_KEY, JSON.stringify(payload)); } catch { /* 存不下就算了，不影响使用 */ }
		};

		// 服务端仍提供原始步骤与状态；短标题只调整展示，未知步骤保留服务端原文。
		const ONBOARDING_LABELS = { persona: "选择人格", model: "配置模型", qq: "连接 QQ", master: "设置主人 QQ", retrieval: "配置向量检索", import: "导入聊天记录", voice: "配置语音" };
		// 独立引导页：关闭自动显示后仍可从「开始」重新打开。
		function Onboarding({ onGo, onDismiss, onHide, notify }) {
			const [data, setData] = react.useState(null);
			const [error, setError] = react.useState(null);
			const load = react.useCallback(async () => { const r = await api("GET", "/onboarding/state"); if (r?.ok) { setData(r); setError(null); } else setError(r?.error ?? "引导状态暂不可用"); }, []);
			const steps = data?.steps ?? [];
			const completed = steps.filter((x) => x.done).length;
			const allDone = steps.length > 0 && completed === steps.length;
			react.useEffect(() => {
				if (allDone) {
					load();
					return undefined;
				}
				return startVisibleInterval(load, 10000, { runNow: true });
			}, [load, allDone]);
			if (!data) return error ? Notice({ title: "引导加载失败", desc: error, onRetry: load }) : Skeleton({ variant: "list", rows: 5 });
			async function dismiss() {
				const r = await api("POST", "/onboarding/dismiss", { dismissed: true });
				if (r?.ok) {
					setData({ ...data, dismissed: true });
					notify("已关闭自动引导，可在「系统 → 界面」或顶部重新打开", {
						tone: "info",
						action: {
							label: "撤销",
							onClick: async () => {
								const undoRes = await api("POST", "/onboarding/dismiss", { dismissed: false });
								if (undoRes?.ok) notify("已恢复自动引导", { tone: "success" });
								else notify(undoRes?.error ?? "恢复失败");
							}
						}
					});
					onDismiss();
				} else notify(r?.error ?? "操作失败");
			}
			const left = steps.filter((x) => !x.done && !x.optional).length;
			const firstNextId = steps.find((x) => !x.done && !x.optional)?.id ?? null;
			const pct = steps.length > 0 ? Math.round((completed / steps.length) * 100) : 0;
			return Group({ className: "fs-onboarding", title: `${left === 0 ? "基础就绪" : "开始"} · ${completed}/${steps.length}`, aside: h("span", { className: "fs-group-aside" }, Button({ variant: "ghost", onClick: onHide }, "隐藏开始"), data.dismissed ? null : IconButton("close", "以后不再自动显示", dismiss)) },
				h("div", { className: "fs-row", style: { minHeight: "30px", padding: "4px 0 8px" } },
					h("div", { className: "fs-track fs-full-track", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": steps.length, "aria-valuenow": completed, "aria-label": "引导进度" },
						h("div", { className: "fs-fill", style: { width: `${pct}%` } }))),
				allDone ? Notice({
					tone: "info",
					title: "全部引导步骤已完成",
					desc: "以后随时可以从顶部入口或「系统 → 界面」回到这里查看配置。",
					action: Button({ variant: "primary", onClick: () => onGo("retrieval") }, "进入记忆设置"),
					style: { margin: "4px 0 8px" }
				}) : null,
				h("div", { className: "fs-list" }, steps.map((x) => {
					const label = ONBOARDING_LABELS[x.id] ?? x.title;
					const isPrimary = !x.done && x.id === firstNextId;
					return h("div", { className: "fs-item", key: x.id },
						h("span", { className: "fs-onboarding-dot", role: "img", "aria-label": x.done ? "已完成" : x.optional ? "可选，未完成" : "未完成" }, Dot(x.done ? "done" : x.optional ? "idle" : "warning")),
						h("span", { className: cx("fs-item-main", x.done && "fs-muted") }, label),
						h("span", { className: "fs-item-meta" },
							x.optional && !x.done ? Tag("可选", "outline") : null,
							x.tab ? Button({ variant: isPrimary ? "primary" : "ghost", "aria-label": `${x.done ? "查看" : "设置"}${label}`, onClick: () => onGo(x.tab) }, x.done ? "查看" : "去设置") : null));
				})));
		}
		// 只放行 http(s) 协议且拒绝控制字符与反斜杠，避免 javascript: / data: / //evil.com 注入。
		function safeMdUrl(raw) {
			const s = String(raw ?? "").trim();
			if (!/^https?:\/\//i.test(s) || /[\u0000-\u001f\u007f\\]/.test(s)) return null;
			try { const u = new URL(s); return u.protocol === "http:" || u.protocol === "https:" ? u.href : null; } catch { return null; }
		}
		const MD_INLINE_RE = /(`+)([\s\S]+?)\1|\[([^\]]+)\]\(([^)\s]+)\)|\*\*\*([^\n]+?)\*\*\*|\*\*([^\n]+?)\*\*|__([^\n]+?)__|~~([^\n]+?)~~|\*([^*\n]+)\*|(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])|(https?:\/\/[^\s<>()]+)/gu;
		function renderInlineMd(text, keyPrefix, depth = 0) {
			const src = String(text ?? "");
			if (depth > 4 || src === "") return src;
			const out = []; let last = 0, idx = 0, m;
			const re = new RegExp(MD_INLINE_RE.source, MD_INLINE_RE.flags);
			while ((m = re.exec(src)) !== null) {
				if (m.index > last) out.push(src.slice(last, m.index));
				const k = `${keyPrefix}-${idx++}`;
				if (m[2] !== undefined) out.push(h("code", { key: k, className: "fs-md-inline-code" }, m[2]));
				else if (m[3] !== undefined && m[4] !== undefined) {
					const href = safeMdUrl(m[4]);
					out.push(href ? h("a", { key: k, href, target: "_blank", rel: "noopener noreferrer" }, renderInlineMd(m[3], k, depth + 1)) : m[0]);
				} else if (m[5] !== undefined) out.push(h("strong", { key: k }, h("em", null, renderInlineMd(m[5], k, depth + 1))));
				else if (m[6] !== undefined || m[7] !== undefined) out.push(h("strong", { key: k }, renderInlineMd(m[6] ?? m[7], k, depth + 1)));
				else if (m[8] !== undefined) out.push(h("del", { key: k }, renderInlineMd(m[8], k, depth + 1)));
				else if (m[9] !== undefined || m[10] !== undefined) out.push(h("em", { key: k }, renderInlineMd(m[9] ?? m[10], k, depth + 1)));
				else if (m[11] !== undefined) {
					const raw = m[11].replace(/[.,;:!?]+$/, ""), tail = m[11].slice(raw.length), href = safeMdUrl(raw);
					out.push(href ? h("a", { key: k, href, target: "_blank", rel: "noopener noreferrer" }, raw) : raw);
					if (tail) out.push(tail);
				}
				last = m.index + m[0].length;
			}
			if (last < src.length) out.push(src.slice(last));
			return out.length === 0 ? src : out;
		}
		function ReleaseNotes({ notes }) {
			const lines = String(notes ?? "").replace(/\r\n?/g, "\n").split("\n"), blocks = [];
			let i = 0, bk = 0;
			const isBlockStart = (s) => /^(?:`{3,}|~{3,}|#{1,6}\s+|\s*[-*+]\s+|\s*\d+[.)]\s+|>\s?|(?:-{3,}|\*{3,}|_{3,})\s*$)/.test(s);
			while (i < lines.length) {
				const line = lines[i], k = `md-${bk++}`;
				if (/^\s*$/.test(line)) { i++; continue; }
				const fence = /^\s*(`{3,}|~{3,})/.exec(line);
				if (fence) {
					const mark = fence[1], code = []; i++;
					while (i < lines.length && !new RegExp(`^\\s*${mark[0]}{${mark.length},}\\s*$`).test(lines[i])) code.push(lines[i++]);
					if (i < lines.length) i++;
					blocks.push(h("pre", { key: k, className: "fs-md-code" }, h("code", null, code.join("\n"))));
					continue;
				}
				const heading = /^(#{1,6})\s+(.*)$/.exec(line);
				if (heading) {
					const lvl = heading[1].length, tag = `h${Math.min(6, lvl + 2)}`;
					blocks.push(h(tag, { key: k, className: `fs-md-h fs-md-h${lvl}` }, renderInlineMd(heading[2].replace(/\s+#+\s*$/, ""), k)));
					i++; continue;
				}
				if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { blocks.push(h("hr", { key: k, className: "fs-md-hr" })); i++; continue; }
				if (/^\s*>\s?/.test(line)) {
					const q = [];
					while (i < lines.length && /^\s*>\s?/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ""));
					blocks.push(h("blockquote", { key: k, className: "fs-md-quote" }, q.flatMap((t, j) => (j ? [h("br", { key: `${k}-b${j}` }), renderInlineMd(t, `${k}-${j}`)] : [renderInlineMd(t, `${k}-${j}`)]))));
					continue;
				}
				const ul = /^\s*[-*+]\s+(.*)$/.exec(line), ol = ul ? null : /^\s*\d+[.)]\s+(.*)$/.exec(line);
				if (ul || ol) {
					const re = ul ? /^\s*[-*+]\s+(.*)$/ : /^\s*\d+[.)]\s+(.*)$/, items = [];
					while (i < lines.length) { const lm = re.exec(lines[i]); if (!lm) break; items.push(h("li", { key: `${k}-${items.length}` }, renderInlineMd(lm[1], `${k}-${items.length}`))); i++; }
					blocks.push(h(ul ? "ul" : "ol", { key: k, className: ul ? "fs-md-ul" : "fs-md-ol" }, items));
					continue;
				}
				const p = [];
				while (i < lines.length && !/^\s*$/.test(lines[i]) && (p.length === 0 || !isBlockStart(lines[i]))) p.push(lines[i++]);
				blocks.push(h("p", { key: k, className: "fs-md-p" }, p.flatMap((t, j) => (j ? [h("br", { key: `${k}-b${j}` }), renderInlineMd(t, `${k}-${j}`)] : [renderInlineMd(t, `${k}-${j}`)]))));
			}
			return h("div", { className: "fs-report fs-md" }, blocks);
		}
		// 版本与更新：显示当前版本，自动 / 手动去 npm（不通再 GitHub）看有没有新版；只提示，不替你装
		function UpdateBar({ notify, onUpdateState }) {
			const [data, setData] = react.useState(null);
			const [error, setError] = react.useState(null);
			const [checking, setChecking] = react.useState(false);
			const [updating, setUpdating] = react.useState(false);
			const [copiedCmd, setCopiedCmd] = react.useState(null);
			const copyTimerRef = react.useRef(null);
			const load = react.useCallback(async () => {
				const r = await api("GET", "/update/state");
				if (r?.ok) { setData(r); setError(null); }
				else setError((prev) => prev ?? (r?.error ?? "版本状态暂不可用"));
			}, []);
			react.useEffect(() => startVisibleInterval(load, 60000, { runNow: true }), [load]);
			react.useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); }, []);
			react.useEffect(() => { if (data && onUpdateState) onUpdateState(data.hasUpdate === true); }, [data, onUpdateState]);
			if (!data) return error
				? Notice({ title: "版本信息加载失败", desc: error, onRetry: load })
				: Skeleton({ variant: "group", rows: 3 });
			const markCopied = (kind) => {
				setCopiedCmd(kind);
				if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
				copyTimerRef.current = setTimeout(() => { setCopiedCmd(null); copyTimerRef.current = null; }, 1800);
			};
			async function check() {
				setChecking(true);
				const r = await api("POST", "/update/check");
				setChecking(false);
				if (r?.ok) { setData(r); notify(r.hasUpdate ? `有新版本 v${r.latest}` : r.latest ? "已是最新" : `没查成：${r.error || "网络不通"}`); }
				else notify(r?.error ?? "没查成");
			}
			// 自动检查开关：跟换渠道同一手感 —— 点了先切过去（乐观更新），存不上再回滚。
			async function toggle(v) {
				const prev = data.autoCheck !== false;
				setData((d) => (d ? { ...d, autoCheck: v } : d));
				const r = await api("POST", "/update/config", { autoCheck: v });
				if (r?.ok) { setData(r); notify(v ? "已开自动检查" : "已关自动检查"); }
				else { setData((d) => (d ? { ...d, autoCheck: prev } : d)); notify(r?.error ?? "没存上"); }
			}
			// 换渠道：服务端会按新渠道重查一次，但**不阻塞响应**（干等联网，UI 会卡住不动）。
			// ⇒ 乐观更新：点了先把选中态切过去，存不上再回滚。
			async function setChannel(next) {
				const prev = data.channel;
				setData((d) => (d ? { ...d, channel: next } : d));
				const r = await api("POST", "/update/config", { channel: next });
				if (r?.ok) { setData(r); notify(next === "preview" ? "已切到预览版" : "已切到稳定版"); }
				else { setData((d) => (d ? { ...d, channel: prev } : d)); notify(r?.error ?? "没存上"); }
			}
			async function copy() {
				try { await navigator.clipboard.writeText(data.command); markCopied("npm"); notify("已复制更新命令"); } catch { notify("复制失败，手动选中复制"); }
			}
			async function apply() {
				setUpdating(true);
				const r = await api("POST", "/update/apply");
				setUpdating(false);
				if (r?.ok) { setData(r); notify(`已更新到 v${r.to}，重启 DSH 生效`); }
				else notify(r?.error ?? "没更新成");
			}
			// 开发目录（link）安装：更新 = 在那个目录里 git pull + 重启 DSH，不是 pnpm add。
			// 用真实的开发目录路径，别给占位符（复制过去直接报错，等于没给命令）。
			const devPath = String(data.installPath ?? "");
			const devCommand = devPath === "" ? "在开发目录里 git pull，然后重启 DSH" : `git -C "${devPath}" pull && 重启 DSH`;
			async function copyDev() {
				try { await navigator.clipboard.writeText(devCommand); markCopied("dev"); notify("已复制更新命令"); } catch { notify("复制失败，手动选中复制"); }
			}
			const when = data.checkedAt ? new Date(data.checkedAt).toLocaleString("zh-CN", { hour12: false }) : "";
			// 当前渠道：stable = 定时任务满观察期后自动推进的稳定版；preview = 每次发版自动前进的最新版。
			const channel = data.channel === "preview" ? "preview" : "stable";
			const channelLabel = channel === "preview" ? "预览版" : "稳定版";
			const status = data.hasUpdate ? Tag(`有新版本 v${data.latest}`, "warning")
				: data.latest ? Tag(`已是最新（${channelLabel}）`, "success")
				: data.noStable ? Tag("还没有稳定版", "outline")
				: data.error ? Tag("没查成", "outline") : Tag("还没检查", "outline");
			// Group / Row 是普通函数（第二个参数起是子元素），不能当组件（createElement）用：
			// 宿主的 React 会把 legacy context（{}）当第二个参数传进来，变成一个对象子元素，整个面板崩成空白
			return Group({ title: "版本", aside: h("span", { className: "fs-unit num" }, `v${data.current}`) },
				Row({ title: status, meta: [when, channelLabel, data.source].filter(Boolean).join(" · ") || undefined, desc: "每 12 小时自动看一次 npm / GitHub" },
					Button({ onClick: check, disabled: checking || updating || data.checking }, checking || data.checking ? "检查中…" : "检查更新"),
					data.hasUpdate ? Button({ onClick: () => window.open(data.notesUrl, "_blank", "noopener") }, "更新说明") : null,
					// ⚠️ 按钮的显隐由 **canApply**（宿主有没有插件管理服务）决定，
					//    不是由 installMode 决定 —— 宿主才是唯一权威（updateBundle 自己会拒
					//    link 装并给出明确理由）。插件拿自己的启发式去藏按钮，
					//    等于把「判据可能出错」从「多一句废话」升级成「功能直接没了」。
					data.hasUpdate && data.canApply ? Button({ variant: "primary", onClick: apply, disabled: updating || checking }, updating ? "更新中…" : `更新到 v${data.latest}`) : null,
					data.hasUpdate && data.command ? Button({ variant: data.canApply ? "ghost" : "primary", onClick: copy, title: data.command }, copiedCmd === "npm" ? "已复制" : "复制更新命令") : null),
				data.error && !data.hasUpdate && !data.latest
					? Notice({ tone: "warn", title: "检查更新失败", desc: data.error, onRetry: check, retryLabel: checking ? "检查中…" : "重试", style: { margin: "6px 0" } })
					: null,
				data.hasUpdate ? (data.notes ? h(ReleaseNotes, { notes: data.notes })
					: h("p", { className: "fs-row-meta" },
						h("a", { href: data.notesUrl, target: "_blank", rel: "noopener noreferrer" }, "GitHub Releases"))) : null,
				// 开发目录（link）安装：npm 版不会覆盖它 ⇒ 这里的「更新」是 git pull + 重启。
				// 只是**追加一句说明**，不去替代上面那个按钮（宿主说行就行）。
				data.installMode === "dev" ? Row({ title: "开发目录安装", desc: "npm 上的新版本不会覆盖这个目录，要更新在这里 git pull 之后重启 DSH" },
					Button({ variant: "ghost", onClick: copyDev, title: devCommand }, copiedCmd === "dev" ? "已复制" : "复制 git pull 命令"),
					devPath === "" ? null : Muted(devPath)) : null,
				Row({ title: "更新渠道", desc: channel === "preview" ? "跟着每次发版自动前进" : "观察期结束后自动前进" },
					Seg({ options: [{ value: "stable", label: "稳定版" }, { value: "preview", label: "预览版" }], value: channel, onChange: setChannel, label: "更新渠道" })),
				Row({ title: "自动检查更新", desc: "只提示，不会自动安装；点「更新到」才装，装完重启 DSH 生效" },
					h(Switch, { checked: data.autoCheck !== false, onChange: toggle, label: "自动检查更新" })));
		}

		// 某一块渲染出错只换成一行提示，别让整个设置页变空白
		class Boundary extends react.Component {
			constructor(props) { super(props); this.state = { error: null }; }
			static getDerivedStateFromError(error) { return { error }; }
			componentDidCatch(error) { try { console.error(`[fish-soul] ${this.props.name}渲染出错`, error); } catch { /* 无 */ } }
			render() {
				if (this.state.error === null) return this.props.children ?? null;
				const msg = String(this.state.error?.message ?? this.state.error).slice(0, 200);
				return Notice({
					title: `${this.props.name}显示出错了`,
					desc: `${msg} — 其它部分不受影响；可以把这句话发给开发者`,
					onRetry: () => this.setState({ error: null }),
					style: { margin: "8px 0" }
				});
			}
		}

		let lgMapsCache = null;
		let lgDecodedReady = false;
		function buildSdfDisplacementMap(w, h, radius, rim) {
			const canvas = document.createElement("canvas");
			canvas.width = w; canvas.height = h;
			const ctx = canvas.getContext("2d"); if (!ctx) return "";
			const img = ctx.createImageData(w, h), data = img.data;
			const hx = w / 2 - radius, hy = h / 2 - radius, maxDisp = Math.max(1, 1.1 * rim);
			for (let y = 0; y < h; y++) {
				const py = y + 0.5 - h / 2, ay = Math.abs(py) - hy, qy = Math.max(ay, 0), sy = py >= 0 ? 1 : -1;
				for (let x = 0; x < w; x++) {
					const px = x + 0.5 - w / 2, ax = Math.abs(px) - hx, qx = Math.max(ax, 0), sx = px >= 0 ? 1 : -1;
					const distIn = -(Math.hypot(qx, qy) + Math.min(Math.max(ax, ay), 0) - radius);
					let nx = 0, ny = 0, mag = 0;
					if (distIn >= 0 && distIn < rim) {
						if (qx > 0 || qy > 0) { const len = Math.max(1e-5, Math.hypot(qx, qy)); nx = (qx / len) * sx; ny = (qy / len) * sy; }
						else if (ax > ay) nx = sx; else ny = sy;
						mag = Math.min(1, (1.1 * rim * Math.pow(1 - distIn / rim, 2.6)) / maxDisp);
					}
					const i = (y * w + x) * 4;
					data[i] = Math.max(0, Math.min(255, Math.round(128 + nx * mag * 127)));
					data[i + 1] = Math.max(0, Math.min(255, Math.round(128 + ny * mag * 127)));
					data[i + 2] = 128; data[i + 3] = 255;
				}
			}
			ctx.putImageData(img, 0, 0);
			return canvas.toDataURL("image/png");
		}
		function getLiquidGlassMaps() {
			if (lgMapsCache !== null) return lgMapsCache;
			if (typeof document === "undefined") return null;
			try {
				const pill = buildSdfDisplacementMap(300, 48, 24, 16);
				const card = buildSdfDisplacementMap(380, 140, 14, 24);
				const bar = buildSdfDisplacementMap(760, 86, 14, 28);
				lgMapsCache = pill && card && bar ? { pill, card, bar } : null;
			} catch {
				/* 非浏览器环境或 Canvas 不可用时降级为纯 CSS 液态玻璃 */
				lgMapsCache = null;
			}
			return lgMapsCache;
		}
		function supportsUrlBackdrop() {
			return typeof document !== "undefined"
				&& typeof CSS !== "undefined"
				&& typeof CSS.supports === "function"
				&& CSS.supports("backdrop-filter", "url(#a)");
		}
		function decodeDataUrl(url) {
			if (typeof Image !== "function") return Promise.resolve();
			const img = new Image();
			img.src = url;
			return typeof img.decode === "function" ? img.decode().catch(() => {}) : Promise.resolve();
		}
		let lgNextId = 1;
		let lgOwnerId = null;
		const lgInstances = new Set();
		const lgListeners = new Set();
		function syncLgOwner() {
			if (lgOwnerId !== null && lgInstances.has(lgOwnerId)) return;
			lgOwnerId = lgInstances.size > 0 ? lgInstances.values().next().value : null;
			for (const fn of lgListeners) fn(lgOwnerId);
		}
		function LiquidGlassFiltersImpl() {
			const idRef = react.useRef(null);
			if (idRef.current === null) idRef.current = lgNextId++;
			const myId = idRef.current;
			const [ownerId, setOwnerId] = react.useState(lgOwnerId);
			react.useEffect(() => {
				let alive = true;
				lgInstances.add(myId);
				lgListeners.add(setOwnerId);
				syncLgOwner();
				setOwnerId(lgOwnerId);
				const maps = getLiquidGlassMaps();
				if (maps && supportsUrlBackdrop()) {
					if (lgDecodedReady) {
						document.documentElement?.classList?.add("fs-lg-url");
					} else {
						Promise.all([decodeDataUrl(maps.pill), decodeDataUrl(maps.card), decodeDataUrl(maps.bar)]).then(() => {
							lgDecodedReady = true;
							if (alive && lgInstances.size > 0) document.documentElement?.classList?.add("fs-lg-url");
						});
					}
				}
				return () => {
					alive = false;
					lgInstances.delete(myId);
					lgListeners.delete(setOwnerId);
					syncLgOwner();
					if (lgInstances.size === 0 && typeof document !== "undefined") {
						document.documentElement?.classList?.remove("fs-lg-url");
					}
				};
			}, [myId]);
			if (ownerId !== myId) return null;
			const maps = getLiquidGlassMaps();
			if (!maps || !supportsUrlBackdrop()) return null;
			const specs = [
				{ id: "fs-lg-pill", href: maps.pill, base: 20 },
				{ id: "fs-lg-card", href: maps.card, base: 24 },
				{ id: "fs-lg-bar", href: maps.bar, base: 28 }
			];
			const channels = [
				["R", 1.14, "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0"],
				["G", 1.0, "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0"],
				["B", 0.86, "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0"]
			];
			return h("svg", { width: 0, height: 0, "aria-hidden": true, style: { position: "fixed", overflow: "hidden", pointerEvents: "none" } },
				h("defs", null, specs.map((s) => h("filter", {
					key: s.id, id: s.id, x: "0%", y: "0%", width: "100%", height: "100%", colorInterpolationFilters: "sRGB"
				},
				h("feImage", { result: "disp", preserveAspectRatio: "none", href: s.href }),
				channels.flatMap(([k, ratio, matrix]) => [
					h("feDisplacementMap", { key: `d${k}`, in: "SourceGraphic", in2: "disp", scale: (s.base * ratio).toFixed(1), xChannelSelector: "R", yChannelSelector: "G", result: `d${k}` }),
					h("feColorMatrix", { key: `c${k}`, in: `d${k}`, type: "matrix", values: matrix, result: `c${k}` })
				]),
				h("feBlend", { in: "cR", in2: "cG", mode: "screen", result: "cRG" }),
				h("feBlend", { in: "cRG", in2: "cB", mode: "screen" })))));
		}
		const LiquidGlassFilters = typeof react.memo === "function" ? react.memo(LiquidGlassFiltersImpl) : LiquidGlassFiltersImpl;

		function inferToastTone(text) {
			const s = String(text ?? "");
			if (/失败|出错|连不上|不可用|没发出|没看成|没发成|没刷成|没写成|没更新成|没查成|没存上|拿不到|无效|错误|异常|超时|崩溃|断开|拒绝|格式错|error|fail/i.test(s)) return "error";
			if (/警告|注意|上限|接近|过期|需要|未配置|不能为空|不支持|提示|稍等|冲突|warn/i.test(s)) return "warn";
			if (/^已|成功|可用|完成|保存|写好|清空|删掉|恢复|更新到|登录|迁移|复制|整理了|回了 \d/i.test(s)) return "success";
			return "info";
		}

		function FishSoulSection({ standalone = false } = {}) {
			const css = useCss();
			// 界面偏好只保存在当前宿主浏览器，不修改服务端引导进度。
			const guideVisibilityKey = "fish-soul:guide-visible";
			const readGuideVisible = () => { try { return window.localStorage.getItem(guideVisibilityKey) !== "false"; } catch { return true; } };
			const [guideVisible, setGuideVisible] = react.useState(readGuideVisible);
			// #405：回到设置页时接着上次的位置，而不是每次都从头开始。
			const navInit = navStateOf(readNavState());
			const [tab, setTab] = react.useState(navInit.tab);
			const [subtab, setSubtab] = react.useState(navInit.subtab);
			const hasInteracted = react.useRef(false);
			const remembered = react.useRef(navInit.remembered);
			const rootRef = react.useRef(null);
			const qjTriggerRef = react.useRef(null);
			const subtabRef = react.useRef(subtab);
			subtabRef.current = subtab;
			const [qjOpen, setQjOpen] = react.useState(false);
			const qjOpenRef = react.useRef(qjOpen);
			qjOpenRef.current = qjOpen;
			const [reloadSeq, setReloadSeq] = react.useState(0);
			// 「恢复默认」：忘掉记住的位置，回到「记忆 → 检索设置」，记忆筛选条件也一并清掉。
			const resetPanelPosition = () => {
				try { window.localStorage.removeItem(NAV_STATE_KEY); } catch { /* 忽略 */ }
				try { window.localStorage.removeItem(MEMORY_FILTER_KEY); } catch { /* 忽略 */ }
				navCache = null;
				remembered.current = {};
				setPaneDir(0);
				setTab("memory");
				setSubtab(DEFAULT_TABS.memory);
			};
			const goTab = (next, child) => {
				hasInteracted.current = true;
				if (next === "guide") { setPaneDir(0); setTab(next); return; }
				const curIdx = NAV_GROUPS.findIndex((g) => g.id === tab);
				const nextIdx = NAV_GROUPS.findIndex((g) => g.id === next);
				const dir = curIdx >= 0 && nextIdx >= 0 ? (nextIdx > curIdx ? 1 : nextIdx < curIdx ? -1 : 0) : 0;
				setPaneDir(dir);
				const nextSub = SUBTABS[next] ? (child ?? remembered.current[next] ?? DEFAULT_TABS[next]) : subtab;
				if (SUBTABS[next]) setSubtab(nextSub);
				setTab(next);
				saveNavState(next, nextSub, { ...remembered.current, [next]: nextSub });
			};
			const goSubtab = (next) => {
				hasInteracted.current = true;
				const list = SUBTABS[tab] ?? [];
				const curIdx = list.findIndex(([id]) => id === subtab);
				const nextIdx = list.findIndex(([id]) => id === next);
				const dir = curIdx >= 0 && nextIdx >= 0 ? (nextIdx > curIdx ? 1 : nextIdx < curIdx ? -1 : 0) : 0;
				setPaneDir(dir);
				remembered.current[tab] = next;
				setSubtab(next);
				saveNavState(tab, next, remembered.current);
			};
			const goSetting = (next) => {
				const group = TABS.find(([, , subs]) => subs.some(([id]) => id === next));
				if (group) goTab(group[0], next);
			};
			const [retrieval, setRetrieval] = react.useState(null);
			const [life, setLife] = react.useState(null);
			const [channels, setChannels] = react.useState(null);
			const [extPlatforms, setExtPlatforms] = react.useState(null); // 放 channels 之后：测试按固定槽位喂初值
			const extList = Array.isArray(extPlatforms?.platforms) ? extPlatforms.platforms : [];
			const extTabs = extList.map((p) => [extSubtabId(p.id), p.name || p.id]);
			const onExtSubtab = tab === "channels" && EXT_SUBTAB_RE.test(String(subtab));
			const activeExt = onExtSubtab ? extList.find((p) => extSubtabId(p.id) === subtab) ?? null : null;
			const [toasts, setToasts] = react.useState([]);
			const toastSeqRef = react.useRef(0);
			const toastTimersRef = react.useRef(new Map());
			const toastIdsRef = react.useRef([]);
			const toastMetaRef = react.useRef(new Map());
			const mountedRef = react.useRef(true);
			const lifeRef = react.useRef(null);
			lifeRef.current = life;
			const clockTrackRef = react.useRef({ sourceMs: null, liveMs: null });
			const currentSourceMs = life?.clock?.virtualNowMs ?? null;
			if (currentSourceMs !== clockTrackRef.current.sourceMs) {
				clockTrackRef.current = { sourceMs: currentSourceMs, liveMs: currentSourceMs };
			}
			const lifeClockSubsRef = react.useRef(null);
			if (!lifeClockSubsRef.current) lifeClockSubsRef.current = new Set();
			const subscribeLifeClock = react.useCallback((fn) => {
				lifeClockSubsRef.current.add(fn);
				if (clockTrackRef.current.liveMs !== null) fn(clockTrackRef.current.liveMs);
				return () => { lifeClockSubsRef.current.delete(fn); };
			}, []);
			const getLifeClockMs = react.useCallback(() => clockTrackRef.current.liveMs, []);
			const [updateAvailable, setUpdateAvailable] = react.useState(false);
			const [storageWarning, setStorageWarning] = react.useState(null);
			const [paneDir, setPaneDir] = react.useState(0);

			const clearToastTimer = (id) => {
				const entry = toastTimersRef.current.get(id);
				if (entry?.timer) clearTimeout(entry.timer);
				toastTimersRef.current.delete(id);
			};
			const settleToast = react.useCallback((id, runCommit) => {
				const meta = toastMetaRef.current.get(id);
				if (!meta || meta.settled) return;
				meta.settled = true;
				toastMetaRef.current.delete(id);
				if (runCommit && typeof meta.onCommit === "function") {
					try {
						const res = meta.onCommit();
						if (res && typeof res.catch === "function") res.catch(() => { /* 错误由 onCommit 自身处理 */ });
					} catch { /* 同步异常由调用方处理 */ }
				}
			}, []);
			const dismissToast = react.useCallback((id, runCommit = true) => {
				settleToast(id, runCommit);
				clearToastTimer(id);
				toastIdsRef.current = toastIdsRef.current.filter((x) => x !== id);
				if (!mountedRef.current) return;
				setToasts((prev) => prev.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
				const timer = setTimeout(() => {
					toastTimersRef.current.delete(id);
					if (mountedRef.current) setToasts((prev) => prev.filter((t) => t.id !== id));
				}, 160);
				toastTimersRef.current.set(id, { timer, remaining: 0, startedAt: 0, paused: true });
			}, [settleToast]);
			const triggerToastAction = react.useCallback((id) => {
				const meta = toastMetaRef.current.get(id);
				if (!meta || meta.settled) return;
				const action = meta.action;
				settleToast(id, false);
				try {
					const res = action?.onClick?.();
					if (res && typeof res.catch === "function") res.catch(() => { /* 撤销回调错误由调用方处理 */ });
				} finally {
					dismissToast(id, false);
				}
			}, [settleToast, dismissToast]);
			const scheduleToast = react.useCallback((id, ms) => {
				clearToastTimer(id);
				if (!mountedRef.current) return;
				const timer = setTimeout(() => dismissToast(id, true), ms);
				toastTimersRef.current.set(id, { timer, remaining: ms, startedAt: Date.now(), paused: false });
			}, [dismissToast]);
			const pauseToast = react.useCallback((id) => {
				const entry = toastTimersRef.current.get(id);
				if (!entry || entry.paused) return;
				clearTimeout(entry.timer);
				entry.remaining = Math.max(300, entry.remaining - (Date.now() - entry.startedAt));
				entry.paused = true;
			}, []);
			const resumeToast = react.useCallback((id) => {
				const entry = toastTimersRef.current.get(id);
				if (!entry || !entry.paused || entry.remaining <= 0) return;
				scheduleToast(id, entry.remaining);
			}, [scheduleToast]);
			const notify = react.useCallback((text, opts = {}) => {
				if (!mountedRef.current || text === undefined || text === null || text === "") return;
				const id = ++toastSeqRef.current;
				const msg = String(text);
				const tone = opts?.tone || inferToastTone(msg);
				const duration = opts?.duration ?? (opts?.action ? 5000 : tone === "error" ? 4200 : 2600);
				const nextIds = [...toastIdsRef.current, id];
				while (nextIds.length > 3) {
					const evicted = nextIds.shift();
					settleToast(evicted, true);
					clearToastTimer(evicted);
				}
				toastIdsRef.current = nextIds;
				if (opts?.action || typeof opts?.onCommit === "function") {
					toastMetaRef.current.set(id, { action: opts?.action ?? null, onCommit: opts?.onCommit ?? null, settled: false });
				}
				setToasts((prev) => {
					const kept = prev.filter((t) => nextIds.includes(t.id));
					return [...kept, { id, text: msg, tone, action: opts?.action ?? null, duration, leaving: false }];
				});
				scheduleToast(id, duration);
			}, [scheduleToast, settleToast]);
			react.useEffect(() => {
				mountedRef.current = true;
				return () => {
					mountedRef.current = false;
					for (const id of [...toastMetaRef.current.keys()]) settleToast(id, true);
					for (const entry of toastTimersRef.current.values()) clearTimeout(entry.timer);
					toastTimersRef.current.clear();
					toastIdsRef.current = [];
				};
			}, [settleToast]);

			const setGuideVisibility = (visible) => {
				try { window.localStorage.setItem(guideVisibilityKey, String(visible)); }
				catch { notify("无法保存界面设置"); return; }
				setGuideVisible(visible);
				if (!visible) {
					setTab((current) => current === "guide" ? "memory" : current);
					notify("已隐藏顶部「使用引导」入口，可在「系统 → 界面」恢复", {
						tone: "info",
						action: { label: "撤销", onClick: () => setGuideVisibility(true) }
					});
				}
				window.dispatchEvent(new Event("fish-soul:guide-visibility"));
			};
			react.useEffect(() => {
				const sync = () => { const visible = readGuideVisible(); setGuideVisible(visible); if (!visible) setTab((current) => current === "guide" ? "memory" : current); };
				window.addEventListener("fish-soul:guide-visibility", sync); window.addEventListener("storage", sync);
				return () => { window.removeEventListener("fish-soul:guide-visibility", sync); window.removeEventListener("storage", sync); };
			}, []);
			react.useEffect(() => {
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const onKey = (e) => {
					if (e.isComposing || e.altKey) return;
					const key = String(e.key ?? "").toLowerCase();
					const confirmOpen = activeConfirmCount > 0 || Boolean(rootRef.current?.querySelector?.(".fs-confirm-backdrop"));
					if (!e.shiftKey && (e.metaKey || e.ctrlKey) && key === "k") {
						if (confirmOpen) return;
						e.preventDefault?.();
						setQjOpen((v) => !v);
						return;
					}
					const modalOpen = confirmOpen || qjOpenRef.current || Boolean(rootRef.current?.querySelector?.(".fs-qj-backdrop"));
					if (modalOpen) return;
					if (!e.shiftKey && (e.metaKey || e.ctrlKey) && key === "z") {
						if (isEditableTarget(e.target) || isEditableTarget(typeof document !== "undefined" ? document.activeElement : null)) return;
						for (let i = toastIdsRef.current.length - 1; i >= 0; i--) {
							const tid = toastIdsRef.current[i];
							const meta = toastMetaRef.current.get(tid);
							if (meta && !meta.settled && meta.action?.onClick) {
								e.preventDefault?.();
								triggerToastAction(tid);
								return;
							}
						}
						return;
					}
					if (!e.metaKey && !e.ctrlKey && e.key === "/") {
						if (isEditableTarget(e.target) || isEditableTarget(typeof document !== "undefined" ? document.activeElement : null)) return;
						const paneEl = rootRef.current?.querySelector?.(".fs-pane");
						if (!paneEl || typeof paneEl.querySelectorAll !== "function") return;
						const candidates = paneEl.querySelectorAll('[data-fs-search], input[type="search"], input[placeholder*="搜"], input[placeholder*="筛选"]');
						for (const el of candidates) {
							const input = el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? el : el.querySelector?.("input,textarea");
							if (!input || input.disabled) continue;
							const rect = typeof input.getBoundingClientRect === "function" ? input.getBoundingClientRect() : { width: 1, height: 1 };
							if (rect.width === 0 && rect.height === 0) continue;
							e.preventDefault?.();
							input.focus?.();
							input.select?.();
							return;
						}
					}
				};
				window.addEventListener("keydown", onKey);
				return () => window.removeEventListener?.("keydown", onKey);
			}, [triggerToastAction]);

			const load = (path, set) => async () => {
				const res = await api("GET", path);
				if (res?.ok !== false) set(res);
				else set((prev) => (prev && prev.ok !== false ? prev : { ok: false, error: res?.error ?? "加载失败" }));
			};
			const loadRetrieval = react.useCallback(load("/retrieval/state", setRetrieval), []);
			const loadLife = react.useCallback(load("/life/state", setLife), []);
			const loadChannels = react.useCallback(load("/channels/state", setChannels), []);
			const loadExtPlatforms = react.useCallback(load("/ext-platforms/state", setExtPlatforms), []);

			react.useEffect(() => { loadRetrieval(); loadLife(); loadChannels(); loadExtPlatforms(); }, []);
			// 仅在初次加载且用户尚未操作时自动进入引导，慢请求不能打断用户。
			react.useEffect(() => {
				let active = true;
				api("GET", "/onboarding/state").then((r) => {
					if (active && !hasInteracted.current && readGuideVisible() && r?.ok && r.dismissed === false && Array.isArray(r.steps) && r.steps.some((step) => !step.done)) setTab("guide");
				});
				return () => { active = false; };
			}, []);
			// 检索页 2s 刷新（重建进度）；QQ / B站 / 抖音 3s 刷新
			react.useEffect(() => {
				const fn = subtab === "retrieval" ? loadRetrieval : tab === "channels" ? () => { loadChannels(); loadExtPlatforms(); } : null;
				if (fn === null) return undefined;
				return startVisibleInterval(fn, subtab === "retrieval" ? 2000 : 3000);
			}, [subtab]);
			react.useEffect(() => { if (tab === "channels" && extPlatforms !== null && onExtSubtab && activeExt === null) goSubtab(DEFAULT_TABS.channels); }, [tab, extPlatforms, subtab]);
			// 虚拟时钟走秒（仅通知叶子节点 LifeClock，避免整页重绘）
			react.useEffect(() => {
				if (tab !== "daily" || subtab !== "life") return undefined;
				let hiddenAt = null;
				const advance = (elapsedMs) => {
					const cur = clockTrackRef.current.liveMs;
					if (!cur || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
					const scale = lifeRef.current?.clock?.timeScale ?? 1;
					const next = cur + elapsedMs * scale;
					clockTrackRef.current.liveMs = next;
					for (const fn of lifeClockSubsRef.current) fn(next);
				};
				return startVisibleInterval(() => advance(1000), 1000, {
					runOnResume: false,
					onHide: () => { hiddenAt = Date.now(); },
					onResume: () => {
						if (hiddenAt !== null) {
							const delta = Date.now() - hiddenAt;
							hiddenAt = null;
							advance(delta);
						}
					}
				});
			}, [tab, subtab]);
			// 切换页签或子页签时把独立主面板滚动条复位到顶部
			react.useEffect(() => {
				const scrollEl = rootRef.current?.closest?.(".fs-page-scroll");
				if (scrollEl && typeof scrollEl.scrollTop === "number") scrollEl.scrollTop = 0;
			}, [tab, subtab]);

			react.useEffect(() => {
				let active = true;
				const loadStorage = async () => { const r = await api("GET", "/storage/state"); if (active && r?.ok) setStorageWarning(r.warning ? "容量告警" : r.budget?.consecutive >= 3 ? "记忆预算接近上限" : null); };
				const stop = startVisibleInterval(loadStorage, 60000, { runNow: true });
				return () => { active = false; stop(); };
			}, []);

			// 导航红点仅在挂载时初始化与后台每 60s 轮询；进入版本页时由 UpdateBar 即时同步，不随子页切换重复请求。
			react.useEffect(() => {
				let active = true;
				const loadUpdate = async () => {
					if (subtabRef.current === "version") return;
					const r = await api("GET", "/update/state");
					if (active && r?.ok) setUpdateAvailable(r.hasUpdate === true);
				};
				const stop = startVisibleInterval(loadUpdate, 60000, { runNow: true });
				return () => { active = false; stop(); };
			}, []);

			if (css === null) return null;
			const quickCommands = [
				{ id: "update-check", label: "检查插件更新", icon: "refresh", keywords: "检查 插件 更新 升级 版本 check update", run: async () => {
					const r = await api("POST", "/update/check");
					if (r?.ok) { setUpdateAvailable(r.hasUpdate === true); notify(r.hasUpdate ? `有新版本 v${r.latest}` : r.latest ? "已是最新" : `没查成：${r.error || "网络不通"}`); }
					else notify(r?.error ?? "没查成");
				} },
				{ id: "digest-now", label: "现在整理记忆", icon: "group_memory", keywords: "现在 整理 记忆 摘要 digest memory", run: async () => {
					const r = await api("POST", "/memory/digest-now", {});
					if (r?.ok) { notify(r.chats ? `整理了 ${r.chats} 段，记了 ${r.added} 条` : "没有要整理的"); loadRetrieval(); }
					else notify(r?.error ?? "整理失败");
				} },
				...(channels?.bili?.enabled === true && channels?.bili?.loggedIn === true ? [{ id: "bili-browse", label: "现在刷一次 B站", icon: "group_channels", keywords: "现在 刷 一次 b站 bilibili 视频 browse", run: async () => {
					const r = await api("POST", "/bili/browse-now", {});
					if (r?.ok) { notify("开始刷了"); loadChannels(); } else notify(r?.error ?? "没刷成");
				} }] : []),
				{ id: "toggle-guide", label: "切换使用引导显示", icon: "guide", badge: guideVisible ? "指令 · 已显示" : "指令 · 已隐藏", keywords: "切换 显示 隐藏 使用引导 开始 guide", run: () => setGuideVisibility(!guideVisible) },
				{ id: "refresh-page", label: "刷新当前页", icon: "refresh", keywords: "刷新 当前页 重新加载 reload refresh", run: () => {
					if (subtab === "retrieval") loadRetrieval();
					else if (subtab === "life" || subtab === "relay") loadLife();
					else if (subtab === "qq" || subtab === "bili" || subtab === "douyin") loadChannels();
					setReloadSeq((n) => n + 1);
					notify("已刷新当前页", { tone: "info" });
				} }
			];
			const pane = tab === "guide" ? h(Onboarding, { onGo: goSetting, onDismiss: () => goTab("memory"), onHide: () => setGuideVisibility(false), notify })
				: subtab === "interface" ? Row({ title: "显示开始" }, h(Switch, { label: "显示开始", checked: guideVisible, onChange: setGuideVisibility }))
				: subtab === "version" ? h(Boundary, { name: "版本" }, h(UpdateBar, { notify, onUpdateState: setUpdateAvailable }))
				: subtab === "retrieval" ? h(RetrievalPane, { data: retrieval, refresh: loadRetrieval, notify, goSetting })
				: subtab === "life" ? h(LifePane, { data: life, refresh: loadLife, notify, goSetting, subscribeClock: subscribeLifeClock, getClockMs: getLifeClockMs })
				: subtab === "relay" ? h(RelayPane, { data: life, refresh: loadLife, notify, goSetting })
				: ["people", "memories", "recall-test", "weekly", "archives", "backups"].includes(subtab) ? h(ChunkTab, { file: "client.soul.js", pick: (m) => m.InspectorPane, failText: "记忆管理加载失败", section: subtab, notify, goSetting, memoryFilterKey: MEMORY_FILTER_KEY })
				: ["activity", "stickers", "slang"].includes(subtab) ? h(ChunkTab, { file: "client.soul.js", pick: (m) => m.ActivityPane, failText: "动态加载失败", section: subtab, notify, goSetting })
				: ["habits", "groups", "chat-models", "diary"].includes(subtab) ? h(ChunkTab, { file: "client.behavior.js", pick: (m) => m.BehaviorPane, failText: "习惯页加载失败", section: subtab === "chat-models" ? "models" : subtab, notify, goSetting })
				: ["models", "usage", "web", "voice"].includes(subtab) ? h(ChunkTab, { file: "client.models.js", pick: (m) => m.ModelsPane, failText: "模型页加载失败", section: subtab, notify, goSetting })
				: ["persona", "templates", "growth", "worldinfo", "prompts"].includes(subtab) ? h(ChunkTab, { file: "client.persona.js", pick: (m) => m.PersonaPane, failText: "人格页加载失败", section: subtab === "persona" ? "current" : subtab, notify, goSetting })
				: subtab === "scheduled-tasks" ? h(ChunkTab, { file: "client.scheduled-tasks.js", pick: (m) => m.ScheduledTasksPane, failText: "定时任务页加载失败", notify, goSetting })
				: ["diag", "support"].includes(subtab) ? h(ChunkTab, { file: subtab === "diag" ? "client.diag.js" : "client.support.js", pick: (m) => (subtab === "diag" ? m.DiagPane : m.SupportPane), failText: subtab === "diag" ? "运行日志加载失败" : "问客服加载失败", notify, goSetting })
				: subtab === "platform-catalog" ? h(ChunkTab, { file: "client.platform-catalog.js", pick: (m) => m.PlatformCatalogPane, failText: "插件目录加载失败", onOpenPlugin: (pluginId) => goSubtab(extSubtabId(pluginId)) })
				: onExtSubtab ? (activeExt ? h(ChunkTab, { file: "client.platform-plugin.js", pick: (m) => m.PlatformPluginPane, failText: "平台插件页加载失败", plugin: activeExt, refresh: loadExtPlatforms }) : Skeleton({ variant: "group", rows: 4 }))
				: subtab === "qq" ? h(ChannelPane, { data: channels, refresh: loadChannels, notify, goSetting })
				: subtab === "bili" ? h(BiliPane, { data: channels, refresh: loadChannels, notify, goSetting })
				: h(ChunkTab, { file: "client.douyin.js", pick: (m) => m.DouyinPane, failText: "抖音页加载失败", data: channels, refresh: loadChannels, notify, goSetting });

			const tabs = tab === "guide" ? [] : SUBTABS[tab] ?? [];
			const subtabs = tab === "channels" ? [...tabs.slice(0, -1), ...extTabs, ...tabs.slice(-1)] : tabs; // 插件目录永远最后
			const paneTail = subtab === "interface"
				? Row({ title: "上次停留的位置", tip: "下次打开设置页直接回到这里；记忆筛选条件也会一起记住" }, Button({ variant: "ghost", onClick: resetPanelPosition }, "恢复默认"))
				: null;
			const activeGroup = NAV_GROUPS.find((g) => g.id === tab);
			const label = tab === "guide" ? "使用引导" : subtabs.find(([v]) => v === subtab)?.[1] ?? "";
			return h("div", { className: "fs-host" }, h("div", { ref: rootRef, className: cx("fs", standalone ? "fs-standalone" : "fs-settings"), onPointerDown: () => { hasInteracted.current = true; }, onKeyDown: () => { hasInteracted.current = true; } },
				css === "" ? null : h("style", { "data-plugin-css": `${PLUGIN_ID}/panel.css` }, css),
				h(LiquidGlassFilters),
				h("div", { className: "fs-side" }, h("div", { className: "fs-side-inner" },
					h("div", { className: "fs-group-row" },
						h(GroupedTabs, { value: tab, onChange: goTab, hasUpdate: updateAvailable }),
						h("span", { className: "fs-group-aside" },
							h(QuickJumpTrigger, { open: qjOpen, triggerRef: qjTriggerRef, onOpen: () => setQjOpen(true) }),
							guideVisible && tab !== "guide" ? Button({ variant: "ghost", className: "fs-guide-btn", "aria-label": "使用引导", title: "使用引导", onClick: () => goTab("guide") }, Icon("guide", 14), h("span", { className: "fs-guide-label" }, "使用引导")) : null)),
					subtabs.length > 0 ? h("div", { className: "fs-subnav-row" }, h(Tabs, { items: subtabs, value: subtab, onChange: goSubtab, horizontal: true, hasUpdate: updateAvailable })) : null)),
				h("main", { className: "fs-main" },
					h("header", { className: "fs-main-head" },
						tab !== "guide" && activeGroup ? h("span", { className: "fs-crumb-group" }, activeGroup.label) : null,
						tab !== "guide" && activeGroup ? h("span", { className: "fs-crumb-sep", "aria-hidden": true }, "/") : null,
						h("h2", { className: "fs-main-title", id: "fs-main-title" }, label),
						storageWarning ? h("span", { role: "status", style: { marginLeft: "auto" } }, Button({ variant: "ghost", onClick: () => goSetting("archives") }, Dot("warning"), storageWarning)) : null),
					h("div", { className: "fs-pane", role: "tabpanel", id: "fs-tabpanel", "aria-labelledby": subtabs.length > 0 ? `fs-tab-${subtab}` : "fs-main-title", "data-dir": String(paneDir), key: `${tab}:${subtab}:${reloadSeq}` }, h(Boundary, { name: "这一页" }, h(react.Fragment, null, pane, paneTail)))),
				qjOpen ? h(QuickJumpDialog, { guideVisible, currentTab: tab, currentSubtab: subtab, commands: quickCommands, triggerRef: qjTriggerRef, onJump: (g, s) => goTab(g, s), onClose: () => setQjOpen(false) }) : null,
				toasts.length > 0 ? h("div", { className: "fs-toast-stack" }, toasts.map((t) => h("div", {
					key: t.id, className: "fs-toast", "data-tone": t.tone, "data-leaving": t.leaving ? "true" : undefined,
					role: t.tone === "error" ? "alert" : "status", "aria-live": t.tone === "error" ? "assertive" : "polite",
					onMouseEnter: () => pauseToast(t.id), onMouseLeave: () => resumeToast(t.id), onFocus: () => pauseToast(t.id),
					onBlur: (e) => { if (!e.currentTarget?.contains?.(e.relatedTarget)) resumeToast(t.id); }
				},
					h("span", { className: "fs-toast-dot", "data-tone": t.tone, "aria-hidden": true }),
					h("span", { className: "fs-toast-text" }, t.text),
					t.action ? h("button", { type: "button", className: "fs-toast-action", onClick: () => triggerToastAction(t.id) }, t.action.label) : null,
					h("button", { type: "button", className: "fs-toast-close", "aria-label": "关闭通知", onClick: () => dismissToast(t.id, true) }, Icon("close", 12)),
					t.action ? h("span", { className: "fs-toast-progress", "aria-hidden": true, style: { "--fs-toast-dur": `${t.duration}ms` } }) : null))) : null));
		}

		// 同一组件可在设置弹窗或宿主主面板内渲染；只改变承载容器。
		function FishSoulPage() {
			return h("div", { className: "fs-page-shell" }, h("div", { className: "fs-page-scroll" }, h(FishSoulSection, { standalone: true })));
		}

		function FishSoulPanelIcon({ size = 16, className } = {}) {
			return h("svg", { ...(className ? { className } : {}), width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
				h("path", { d: "M3 12c3-5 9-7 14-3l4-3v12l-4-3c-5 4-11 2-14-3Z M14 11h.01 M7 12h.01" }));
		}

		function apply(ctx) {
			ctx.effect(() => ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "fish-soul",
				order: 60,
				label: () => "鱼 · 记忆与自走"
			}, FishSoulSection)), `${PLUGIN_ID}: panel`);
			// main 先于入口注册；主面板不存在的旧宿主只保留设置页。
			ctx.effect(() => ctx.slots.inject("main", function* () {
				yield ctx.slots.register({ name: "main", key: PLUGIN_ID }, FishSoulPage);
				yield ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
					name: "sidebar.panellist", id: PLUGIN_ID, order: 2, label: () => "鱼"
				}, FishSoulPanelIcon));
				// 卸载当前页前回到会话；layout 为可选服务，不阻塞旧宿主。
				yield () => {
					const layout = typeof ctx.get === "function" ? ctx.get("layout") : null;
					if (layout?.panelInfo?.getSnapshot()?.activePanelId === PLUGIN_ID) layout.selectPanel(null);
				};
			}), `${PLUGIN_ID}: main panel`);
		}

		exports.apply = apply;
		exports.inject = inject;
		// 纯函数抽出来才测得动（test/bili-switch-persist.mjs）：不碰 DOM，只拼请求体。
		exports.__test = { biliSaveBody, biliPostUrl, qqInterjectBody, safeMdUrl, renderInlineMd, ReleaseNotes };
		return module.exports;
	}
});
