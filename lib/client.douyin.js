/**
 * dsh-fish-soul — 设置面板「抖音」页（client.douyin.js，按需加载的包内分块）
 *
 * 主面板 client.js 用 require.async("./client.douyin.js") 拿到 DouyinPane；分块不能同步 require 主文件，
 * api / relTime / 控件（props.ui：照抄 dsh-ui-primitives 的 Switch / Button / Row / Group …）都由主面板传进来。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.douyin.js",
	factory: (require) => {
		const react = require("react");
		const CUSTOM = "__custom__";
		const WINDOW_MODES = [{ value: "background", label: "藏在后台" }, { value: "visible", label: "正常显示" }];
		const CLI_BACKENDS = [{ value: "browser", label: "专用浏览器" }, { value: "hybrid", label: "CLI 混合模式" }];
		// 视频服务商：值必须跟 lib/video-gen.js 的 PROVIDERS 一致（改了那边这里就对不上了）。
		const VIDEO_PROVIDERS = [
			{ value: "volc", label: "火山方舟" },
			{ value: "minimax", label: "MiniMax" },
			{ value: "openai-compat", label: "OpenAI 兼容" },
			{ value: "openmotion", label: "OpenMotion 本地渲染" }
		];
		// 各家常用接口地址示例（接口地址、API Key、模型名都必须填；填错会被对方拒绝）。
		const VIDEO_BASE_URLS = {
			volc: "https://ark.cn-beijing.volces.com/api/v3",
			minimax: "https://api.minimax.cn",
			"openai-compat": "https://api.openai.com/v1",
			openmotion: "http://127.0.0.1:4173"
		};
		const VIDEO_RATIOS = [{ value: "9:16", label: "9:16 竖屏" }, { value: "16:9", label: "16:9 横屏" }, { value: "1:1", label: "1:1 方形" }];
		const VIDEO_RESOLUTIONS = [{ value: "480P", label: "480P" }, { value: "768P", label: "768P" }, { value: "2K", label: "2K" }];
		const isOpenMotionUrl = (v) => {
			const s = String(v ?? "").trim();
			return s === "" || /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/?$/i.test(s);
		};
		const lines = (v) => String(v).split(/\n+/).map((x) => x.trim()).filter(Boolean);

		/** 登录截图：每 3 秒刷一张，点图片 = 点那个窗口。 */
		function LoginView({ api, notify, refresh, ui }) {
			const { h, Empty, Dot, Button, Skeleton } = ui;
			const [shot, setShot] = react.useState(null);
			const [err, setErr] = react.useState("");
			const [ripple, setRipple] = react.useState(null);
			const timerRef = react.useRef(null);
			const rippleTimerRef = react.useRef(null);
			const aliveRef = react.useRef(true);
			const inflightRef = react.useRef(false);
			const load = react.useCallback(async () => {
				if (inflightRef.current) return;
				inflightRef.current = true;
				try {
					const r = await api("POST", "/douyin/screenshot", { checkLogin: true });
					if (!aliveRef.current) return;
					if (r?.ok) {
						setShot(r);
						setErr("");
						if (r.loggedIn === true) { notify("抖音已登录"); refresh(); }
					} else {
						setErr(r?.error ?? "截图获取失败");
					}
				} catch {
					if (aliveRef.current) setErr("截图获取失败");
				} finally {
					inflightRef.current = false;
				}
			}, [api, notify, refresh]);
			const startVisibleInterval = ui?.startVisibleInterval;
			react.useEffect(() => {
				aliveRef.current = true;
				const startPoll = startVisibleInterval ?? ((fn, ms, o) => {
					if (o?.runNow) fn();
					const t = ms > 0 ? setInterval(fn, ms) : null;
					return () => { if (t !== null) clearInterval(t); };
				});
				const stop = startPoll(load, 3000, { runNow: true });
				return () => {
					aliveRef.current = false;
					stop();
					if (timerRef.current) clearTimeout(timerRef.current);
					if (rippleTimerRef.current) clearTimeout(rippleTimerRef.current);
				};
			}, [load, startVisibleInterval]);
			const triggerClick = async (rx, ry) => {
				const id = Date.now();
				setRipple({ x: rx * 100, y: ry * 100, id });
				if (rippleTimerRef.current) clearTimeout(rippleTimerRef.current);
				rippleTimerRef.current = setTimeout(() => {
					if (aliveRef.current) setRipple(null);
				}, 500);
				await api("POST", "/douyin/click", { x: rx, y: ry });
				if (!aliveRef.current) return;
				if (timerRef.current) clearTimeout(timerRef.current);
				timerRef.current = setTimeout(load, 700);
			};
			const click = (e) => {
				const rect = e.currentTarget.getBoundingClientRect();
				if (!rect || rect.width <= 0 || rect.height <= 0) return;
				const rx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
				const ry = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
				void triggerClick(rx, ry);
			};
			if (shot === null && err) {
				return h("div", { className: "fs-notice", role: "alert", style: { margin: "4px 0 12px" } },
					h("b", null, "浏览器截图获取失败"),
					h("span", null, err),
					typeof Button === "function" ? h("div", { style: { marginTop: "6px" } }, Button({ onClick: () => { void load(); } }, "重试")) : null);
			}
			return h(react.Fragment, null,
				h("figure", {
					className: "fs-shot", role: "button", tabIndex: 0, "aria-label": "抖音浏览器截图，点击操作窗口",
					onClick: click,
					onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void triggerClick(0.5, 0.5); } },
					title: "点击会点到那个浏览器窗口"
				},
					h("div", { className: "fs-shot-stage" },
						shot === null
							? (typeof Skeleton === "function" ? Skeleton({ variant: "cards", rows: 1 }) : Empty(Dot("ongoing")))
							: h("img", { alt: "抖音浏览器截图", src: shot.image, draggable: false }),
						ripple ? h("span", {
							key: ripple.id,
							className: "fs-shot-ripple",
							"aria-hidden": true,
							style: { left: `${ripple.x.toFixed(2)}%`, top: `${ripple.y.toFixed(2)}%` }
						}) : null)),
				shot !== null && err ? h("div", { className: "fs-notice", role: "alert", style: { marginBottom: "10px" } },
					h("b", null, "截图刷新失败"),
					h("span", null, err),
					typeof Button === "function" ? h("div", { style: { marginTop: "6px" } }, Button({ onClick: () => { void load(); } }, "重试")) : null) : null);
		}

		/** 抖音开放 CLI 扫码登录视图：展示二维码并自动轮询 /douyin/cli/login/complete。 */
		function CliQrView({ login, api, notify, onDone, onRetry, onCancel, ui }) {
			const { h, Button, State } = ui;
			const [phase, setPhase] = react.useState("pending");
			const [statusText, setStatusText] = react.useState("请用抖音 App 扫码并确认授权");
			const aliveRef = react.useRef(true);
			const timerRef = react.useRef(null);
			react.useEffect(() => {
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const onKey = (e) => { if (e.key === "Escape") { e.preventDefault?.(); onCancel(); } };
				window.addEventListener("keydown", onKey);
				return () => window.removeEventListener?.("keydown", onKey);
			}, [onCancel]);
			react.useEffect(() => {
				aliveRef.current = true;
				setPhase("pending");
				setStatusText("请用抖音 App 扫码并确认授权");
				const pollMs = Math.max(2, Number(login?.retryAfterSeconds) || 3) * 1000;
				const hasDoc = typeof document !== "undefined" && typeof document.addEventListener === "function";
				let done = false;
				let waitingVisible = false;
				let inflight = false;
				const isHidden = () => hasDoc && Boolean(document.hidden);
				const clearPending = () => {
					if (timerRef.current !== null) {
						clearTimeout(timerRef.current);
						timerRef.current = null;
					}
				};
				const scheduleNext = (ms) => {
					clearPending();
					if (!aliveRef.current || done) return;
					if (isHidden()) {
						waitingVisible = true;
						return;
					}
					waitingVisible = false;
					timerRef.current = setTimeout(() => {
						timerRef.current = null;
						void poll();
					}, ms);
				};
				const poll = async () => {
					if (!aliveRef.current || done || inflight) return;
					if (isHidden()) {
						waitingVisible = true;
						return;
					}
					inflight = true;
					waitingVisible = false;
					try {
						const r = await api("POST", "/douyin/cli/login/complete", {});
						if (!aliveRef.current) return;
						if (r?.ok && r.loggedIn) {
							done = true;
							notify("抖音开放 CLI 扫码授权成功");
							onDone();
							return;
						}
						if (r?.ok && r.status === "pending") {
							const nextMs = Math.max(2, Number(r.retryAfterSeconds) || 3) * 1000;
							scheduleNext(nextMs);
							return;
						}
						done = true;
						setPhase("error");
						setStatusText(r?.error || "扫码已过期或取消，请重新获取二维码");
					} catch {
						if (!aliveRef.current) return;
						done = true;
						setPhase("error");
						setStatusText("检查扫码状态失败，请重新获取二维码");
					} finally {
						inflight = false;
					}
				};
				const onVis = () => {
					if (!aliveRef.current || done) return;
					if (isHidden()) {
						if (timerRef.current !== null) {
							clearPending();
							waitingVisible = true;
						}
					} else if (waitingVisible) {
						waitingVisible = false;
						void poll();
					}
				};
				if (hasDoc) document.addEventListener("visibilitychange", onVis);
				scheduleNext(pollMs);
				return () => {
					aliveRef.current = false;
					done = true;
					clearPending();
					if (hasDoc) document.removeEventListener?.("visibilitychange", onVis);
				};
			}, [login, api, notify, onDone]);
			return h("div", {
				className: "fs-qr",
				onKeyDown: (e) => { if (e.key === "Escape") { e.stopPropagation?.(); onCancel(); } }
			},
				phase === "error"
					? null
					: login?.qrDataUrl
						? h("div", { className: "fs-qr-box" }, h("img", { alt: "抖音开放 CLI 登录二维码", src: login.qrDataUrl, draggable: false }))
						: (login?.verificationUrl ? h("a", { href: login.verificationUrl, target: "_blank", rel: "noreferrer" }, "打开抖音授权链接") : State("warning", "未返回二维码图片")),
				State(phase === "error" ? "error" : "ongoing", statusText, undefined, true),
				phase === "error" && typeof onRetry === "function" ? Button({ variant: "primary", onClick: onRetry }, "重新获取二维码") : null,
				Button({ variant: "ghost", onClick: onCancel }, "取消扫码"));
		}

		const HOST_STATE = {
			running: ["done", "运行中"], starting: ["ongoing", "启动中"], checking: ["ongoing", "连接断了，正在检查"], closing: ["ongoing", "正在关闭"],
			paused: ["idle", "已暂停"], stopped: ["idle", "未运行"], error: ["error", "出错了"]
		};

		function DouyinPane({ data, refresh, notify, api, relTime, ui }) {
			const { h, Switch, Button, IconButton, State, Tag, Muted, Row, Group, Input, Num, Area, Select, Item, Seg, Secret, useForm, useConfirm = () => [async () => true, null] } = ui;
			const [confirm, confirmNode] = useConfirm();
			const [opt, setOpt] = react.useState({});
			const skipBlurRef = react.useRef(null);
			const mountedRef = react.useRef(true);
			react.useEffect(() => {
				mountedRef.current = true;
				return () => { mountedRef.current = false; };
			}, []);
			react.useEffect(() => { setOpt({}); }, [data]);
			const rawD = data?.douyin ?? {};
			const d = opt.top ? { ...rawD, ...opt.top } : rawD;
			const host = d.host ?? {};
			const ch = d.channel ?? {};
			const br = opt.browse ? { ...(rawD.browse ?? {}), ...opt.browse } : (rawD.browse ?? {});
			const [busy, setBusy] = react.useState(false);
			const [report, setReport] = react.useState(null);
			const [showShot, setShowShot] = react.useState(false);
			const [framesPerDay, setFramesPerDay] = react.useState("");
			const [noteText, setNoteText] = react.useState("");
			const [cliStatus, setCliStatus] = react.useState(null);
			const [cliBusy, setCliBusy] = react.useState(false);
			const [cliLogin, setCliLogin] = react.useState(null);
			const [showCliAdv, setShowCliAdv] = react.useState(false);
			const [omStatus, setOmStatus] = react.useState(null);
			const [omBusy, setOmBusy] = react.useState(false);
			const [showOmAdv, setShowOmAdv] = react.useState(false);
			const [creator, setCreator] = react.useState(null);
			const [creatorBusy, setCreatorBusy] = react.useState(false);
			react.useEffect(() => { if (framesPerDay === "" && br.framesPerDay !== undefined) setFramesPerDay(String(br.framesPerDay)); }, [br.framesPerDay]);
			// 待确认的抖音身份（昵称配了但还没主人确认过）。
			// 放在面板里而不是自动绑定 —— 主人是唯一能看懂 uid 的人。
			const [candidates, setCandidates] = react.useState([]);
			const loadCandidates = react.useCallback(async () => {
				try {
					const r = await api("POST", "/douyin/uin-candidates", {});
					setCandidates(Array.isArray(r?.candidates) ? r.candidates : []);
				} catch { setCandidates([]); }
			}, [api]);
			react.useEffect(() => { void loadCandidates(); }, [loadCandidates]);
			const loadCliStatus = react.useCallback(async () => {
				setCliBusy(true);
				try {
					const r = await api("POST", "/douyin/cli/status", {});
					setCliStatus(r ?? { ok: false, error: "无法获取 CLI 状态" });
				} catch {
					setCliStatus({ ok: false, error: "检查 CLI 状态失败" });
				} finally {
					setCliBusy(false);
				}
			}, [api]);
			react.useEffect(() => { void loadCliStatus(); }, [loadCliStatus]);
			const loadCreator = react.useCallback(async () => {
				setCreatorBusy(true);
				try {
					const r = await api("POST", "/douyin/creator-status", {});
					setCreator(r ?? { ok: false, error: "无法获取创作者中心状态" });
				} catch {
					setCreator({ ok: false, error: "检查创作者中心状态失败" });
				} finally {
					setCreatorBusy(false);
				}
			}, [api]);
			react.useEffect(() => {
				if (host.state !== "running") { setCreator(null); return; }
				void loadCreator();
			}, [loadCreator, host.state]);

			const loadOmStatus = react.useCallback(async (urlOverride) => {
				setOmBusy(true);
				try {
					const body = urlOverride !== undefined ? { baseURL: urlOverride } : {};
					const r = await api("POST", "/douyin/openmotion/status", body);
					setOmStatus(r ?? { ok: false, running: false, error: "无法检测 OpenMotion 状态" });
				} catch {
					setOmStatus({ ok: false, running: false, error: "检测 OpenMotion 状态失败" });
				} finally {
					setOmBusy(false);
				}
			}, [api]);
			// 各家服务商的 baseURL 分存（持久记忆）：切服务商时恢复，不把另一家的清掉。
			// 种子来自服务端持久化的 video.baseURLs（含当前生效 baseURL 兜底），在 data 首次就绪时水合（避免冷挂载 data=null 时冻结成空）。
			const savedBaseURLs = react.useRef({});
			const seededBaseURLs = react.useRef(false);
			if (!seededBaseURLs.current && data && data.ok !== false && d.video) {
				savedBaseURLs.current = { ...(d.video.baseURLs ?? {}), [d.video.provider ?? "volc"]: d.video.baseURL ?? "" };
				seededBaseURLs.current = true;
			}
			const [form, , patch] = useForm(data, () => ({
				masterName: d.masterName ?? "", masterUid: d.masterUid ?? "", allowList: (d.allowList ?? []).join("\n"),
				groups: (d.groups ?? []).join("\n"), callNames: (d.callNames ?? []).join("\n"),
				customPath: d.browserPref?.customPath ?? "", perDay: br.perDay ?? 3, videosPerSession: br.videosPerSession ?? 3,
				custom: (d.browserPref?.customPath ?? "") !== "",
				postPerDay: d.post?.perDay ?? 1, commentsPerHour: d.comments?.perHour ?? 4, replyWindowMinutes: d.replyWindowMinutes ?? 120,
				// 视频：apiKey 一律空串起步 —— 明文 key 不回显到面板（回显里只有掩码）；enabled 不放进 form，避免旧值反写。
				videoProvider: d.video?.provider ?? "volc",
				videoBaseURL: d.video?.baseURL ?? "",
				videoApiKey: "",
				videoModel: d.video?.model ?? "",
				videoDurationSec: d.video?.durationSec ?? 5,
				videoAspect: d.video?.aspectRatio ?? "9:16",
				videoResolution: d.video?.resolution ?? "768P",
				videoPerDay: d.video?.perDay ?? 1,
				cliBinaryPath: d.cli?.binaryPath ?? "douyin-open-cli",
				cliAuthDir: d.cli?.authDir ?? ""
			}));
			const so = d.social ?? {};
			const post = opt.post ? { ...(rawD.post ?? {}), ...opt.post } : (rawD.post ?? {});
			const video = opt.video ? { ...(rawD.video ?? {}), ...opt.video } : (rawD.video ?? {});
			const cli = opt.cli ? { ...(rawD.cli ?? {}), ...opt.cli } : (rawD.cli ?? {});
			const cliHybrid = cli.socialBackend === "hybrid";
			const cliCaps = cliStatus?.capabilities ?? null;
			const cliVideoReady = cliHybrid && cliCaps?.videoPublish === true;
			const cliCommentsReady = cliHybrid && cliCaps?.comments === true;
			const cliReadOnly = Boolean(cliCaps && !cliCaps.videoPublish && !cliCaps.comments);
			const cm = opt.comments ? { ...(rawD.comments ?? {}), ...opt.comments } : (rawD.comments ?? {});
			const socialLog = [
				...(so.post?.recent ?? []).map((x, i) => ({ key: `p${i}${x.at}`, tag: Tag("图文", "outline"), text: x.content, at: x.at })),
				...(so.comments?.recent ?? []).map((x, i) => ({ key: `c${i}${x.at}`, tag: Tag(x.status === "replied" ? "回了" : x.status === "failed" ? "没发出" : x.status === "skipped" ? "跳过" : "没回", x.status === "failed" ? "danger" : undefined),
					text: `${x.name}：${x.content}${x.reply ? ` → ${x.reply}` : ""}`, at: x.at }))
			].sort((x, y) => y.at - x.at).slice(0, 10);
			// hook 必须放在下面任何早退 return 之前：data / form 从空到有值时 hook 数量要恒定，
			// 否则 React 抛 #310（Rendered more hooks than during the previous render）。
			const candFlipKey = (candidates ?? []).map((c) => c.name).join(",");
			const candListRef = typeof ui.useFlipList === "function" ? ui.useFlipList(candFlipKey) : undefined;
			const isOpenMotion = form?.videoProvider === "openmotion";
			const omUrlInvalid = isOpenMotion && !isOpenMotionUrl(form?.videoBaseURL);
			react.useEffect(() => {
				if (video?.enabled && isOpenMotion) void loadOmStatus(form?.videoBaseURL ?? "");
			}, [video?.enabled, isOpenMotion, loadOmStatus]);
			if (!data) return typeof ui.Skeleton === "function" ? ui.Skeleton({ variant: "group", rows: 6 }) : null;
			if (data.ok === false) return h("div", { className: "fs-notice", role: "alert" },
				h("b", null, "抖音设置加载失败"),
				data.error ? h("span", null, data.error) : null,
				h("div", { style: { marginTop: "6px" } }, Button({ onClick: refresh }, "重试")));
			if (!form) return typeof ui.Skeleton === "function" ? ui.Skeleton({ variant: "group", rows: 6 }) : null;

			const act = async (path, body, okMsg, failMsg) => {
				setBusy(true);
				try {
					const r = await api("POST", path, body);
					if (!r?.ok) notify(r?.error ?? failMsg);
					else { if (okMsg) notify(okMsg); refresh(); }
					return r;
				} finally {
					setBusy(false);
				}
			};
			const serverSnapshot = {
				masterName: d.masterName,
				masterUid: d.masterUid,
				allowList: d.allowList,
				groups: d.groups,
				callNames: d.callNames,
				browser: { kind: d.browserPref?.kind ?? "edge", customPath: d.browserPref?.customPath },
				browse: { perDay: br.perDay, videosPerSession: br.videosPerSession, mode: br.mode === "browser" ? "browser" : "http" },
				post: { perDay: post.perDay },
				video: {
					provider: video.provider,
					baseURL: video.baseURL,
					model: video.model,
					durationSec: video.durationSec,
					aspectRatio: video.aspectRatio,
					resolution: video.resolution,
					perDay: video.perDay
				},
				comments: { perHour: cm.perHour },
				cli: {
					socialBackend: cli.socialBackend === "hybrid" ? "hybrid" : "browser",
					binaryPath: cli.binaryPath,
					authDir: cli.authDir,
					browseText: cli.browseText === true
				}
			};
			const OPT_SECTIONS = ["top", "browse", "post", "video", "comments", "cli"];
			const save = async (p = {}, opts = {}) => {
				const hadKey = form.videoApiKey !== "";
				const body = {
					masterName: form.masterName.trim(), masterUid: form.masterUid.trim(), allowList: lines(form.allowList), groups: lines(form.groups), callNames: lines(form.callNames), ...(p.top ?? {}),
					browser: { kind: d.browserPref?.kind ?? "edge", customPath: form.custom ? form.customPath.trim() : "", ...(p.browser ?? {}) },
					browse: { perDay: Number(form.perDay), videosPerSession: Number(form.videosPerSession), mode: br.mode === "browser" ? "browser" : "http", ...(p.browse ?? {}) },
					post: { perDay: Number(form.postPerDay), ...(p.post ?? {}) },
					video: {
						provider: form.videoProvider,
						baseURL: String(form.videoBaseURL ?? "").trim(),
						// 🔴 apiKey **只在用户真填了新的才带**：带上空串会把面板上存的 key 冲掉。
						...(form.videoApiKey !== "" ? { apiKey: form.videoApiKey } : {}),
						model: String(form.videoModel ?? "").trim(),
						durationSec: Number(form.videoDurationSec),
						aspectRatio: form.videoAspect,
						resolution: form.videoResolution,
						perDay: Number(form.videoPerDay),
						...(p.video ?? {})
					},
					comments: { perHour: Number(form.commentsPerHour), ...(p.comments ?? {}) },
					cli: {
						socialBackend: cli.socialBackend === "hybrid" ? "hybrid" : "browser",
						binaryPath: String(form.cliBinaryPath ?? "").trim() || "douyin-open-cli",
						authDir: String(form.cliAuthDir ?? "").trim(),
						browseText: cli.browseText === true,
						...(p.cli ?? {})
					}
				};
				if (Object.keys(p).length === 0 && !hadKey && JSON.stringify(body) === JSON.stringify(serverSnapshot)) {
					return { ok: true, skipped: true };
				}
				const optEntries = [];
				for (const sec of OPT_SECTIONS) {
					if (p[sec] && typeof p[sec] === "object") {
						for (const [k, v] of Object.entries(p[sec])) {
							optEntries.push([sec, k, v, opt[sec]?.[k]]);
						}
					}
				}
				if (optEntries.length > 0) {
					setOpt((prev) => {
						const next = { ...prev };
						for (const [sec, k, v] of optEntries) {
							next[sec] = { ...(next[sec] ?? {}), [k]: v };
						}
						return next;
					});
				}
				const rollbackOpt = () => {
					if (optEntries.length === 0 || !mountedRef.current) return;
					setOpt((prev) => {
						const next = { ...prev };
						for (const [sec, k, v, oldVal] of optEntries) {
							if (!next[sec]) continue;
							const copySec = { ...next[sec] };
							if (copySec[k] !== v) continue;
							if (oldVal === undefined) delete copySec[k];
							else copySec[k] = oldVal;
							if (Object.keys(copySec).length === 0) delete next[sec];
							else next[sec] = copySec;
						}
						return next;
					});
				};
				savedBaseURLs.current[body.video.provider] = body.video.baseURL;
				body.video.baseURLs = { ...savedBaseURLs.current, ...(p.video?.baseURLs ?? {}) };
				const isBlurSave = Object.keys(p).length === 0 || opts?.toast === true;
				let ok = false;
				try {
					const r = await act("/channels/douyin-config", body, isBlurSave ? "已保存" : null, "保存失败");
					ok = Boolean(r?.ok);
					if (ok && hadKey) patch({ videoApiKey: "" });
					return r;
				} finally {
					if (!ok) rollbackOpt();
				}
			};
			const serverForm = {
				masterName: d.masterName ?? "",
				masterUid: d.masterUid ?? "",
				allowList: (d.allowList ?? []).join("\n"),
				groups: (d.groups ?? []).join("\n"),
				callNames: (d.callNames ?? []).join("\n"),
				customPath: d.browserPref?.customPath ?? "",
				perDay: br.perDay ?? 3,
				videosPerSession: br.videosPerSession ?? 3,
				postPerDay: post.perDay ?? 1,
				commentsPerHour: cm.perHour ?? 4,
				replyWindowMinutes: d.replyWindowMinutes ?? 120,
				videoBaseURL: video.baseURL ?? "",
				videoModel: video.model ?? "",
				videoDurationSec: video.durationSec ?? 5,
				videoPerDay: video.perDay ?? 1,
				cliBinaryPath: cli.binaryPath ?? "douyin-open-cli",
				cliAuthDir: cli.authDir ?? ""
			};
			const bind = (name, { multiline = false } = {}) => ({
				value: form[name],
				onChange: (e) => {
					if (skipBlurRef.current === name) skipBlurRef.current = null;
					patch({ [name]: e.target.value });
				},
				onBlur: () => {
					if (skipBlurRef.current === name) { skipBlurRef.current = null; return; }
					return save();
				},
				onKeyDown: (e) => {
					if (e.isComposing) return;
					if (!multiline && e.key === "Enter") {
						e.preventDefault?.();
						(e.target || e.currentTarget)?.blur?.();
					} else if (multiline && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
						e.preventDefault?.();
						(e.target || e.currentTarget)?.blur?.();
					} else if (e.key === "Escape") {
						e.preventDefault?.();
						skipBlurRef.current = name;
						if (name in serverForm) patch({ [name]: serverForm[name] });
						(e.target || e.currentTarget)?.blur?.();
					}
				}
			});
			const sw = (label, checked, onChange, disabled) => h(Switch, { label, checked, onChange, disabled });
			const fmtRel = (ts) => {
				const ms = typeof ts === "number" ? ts : Date.parse(String(ts ?? ""));
				return Number.isFinite(ms) ? relTime(ms, Date.now()) : "";
			};

			const browsers = host.browsers ?? [];
			const pick = (v) => {
				if (v === CUSTOM) { patch({ custom: true }); return; }
				patch({ custom: false, customPath: "" });
				save({ browser: { kind: v, customPath: "" } });
			};
			const running = host.state === "running";
			const who = host.browser ? `${host.browser.name}${host.browser.version ? ` ${host.browser.version}` : ""}` : "";
			const [hs, ht] = HOST_STATE[host.state] ?? ["idle", host.state ?? "未运行"];
			const hostState = running && host.loggedIn === false ? State("warning", "未登录")
				: State(hs, host.state === "paused" && host.pausedWhy ? `${ht} · ${host.pausedWhy}` : running && who ? who : ht, host.lastError || undefined);
			const poll = !d.enabled || !running || host.loggedIn !== true ? null
				: ch.lastError ? State("error", ch.lastError) : ch.lastPollAt ? State("done", relTime(ch.lastPollAt, Date.now()), "上次看私信") : State("ongoing", "启动中");

			const notices = [];
			if (d.enabled && ch.replyPaused) notices.push(["页面变了", "自动回复已暂停，跑一次页面自检看看", "canary"]);
			if (d.enabled && host.state === "error" && host.lastError) notices.push(["浏览器", host.lastError]);

			const selfCheck = async () => {
				setBusy(true);
				try {
					const r = await api("POST", "/douyin/self-check", {});
					setReport(r?.report ?? { ok: false, error: r?.error ?? "自检失败" });
					refresh();
				} finally {
					setBusy(false);
				}
			};
			const reportText = report === null ? "" : JSON.stringify({ at: new Date().toISOString(), browser: who, ...report }, null, 2);
			const copy = async () => {
				try { await navigator.clipboard.writeText(reportText); notify("已复制"); } catch { notify("复制失败，手动选中复制"); }
			};
			const beginCliLogin = async (force = false) => {
				setCliBusy(true);
				try {
					const r = await api("POST", "/douyin/cli/login/begin", { force });
					if (!r?.ok) { notify(r?.error ?? "发起 CLI 扫码失败"); return; }
					if (r.alreadyLoggedIn) {
						notify("抖音开放 CLI 已处于登录状态");
						setCliLogin(null);
						void loadCliStatus();
						return;
					}
					setCliLogin(r);
				} finally {
					setCliBusy(false);
				}
			};
			const cliStateNode = cliStatus === null ? State("ongoing", "检查中")
				: !cliStatus.ok ? State("error", cliStatus.code === "CLI_NOT_FOUND" ? "未安装 CLI" : (cliStatus.error || "不可用"))
				: cliStatus.loggedIn && (cliStatus.missingScopes?.length ?? 0) === 0 ? State("done", "已授权")
				: cliStatus.loggedIn ? State("warning", `缺少权限：${cliStatus.missingScopes.join(" / ")}`)
				: cliStatus.tokenExpired && !cliStatus.reauthRequired ? State("warning", "Token 将自动续期")
				: State("warning", "未扫码登录");
			const omStateNode = omStatus === null ? State("idle", "检测中")
				: !omStatus.ok ? State("warning", omStatus.error || "接口地址格式不对")
				: omStatus.running ? State("done", `已连接 · ${omStatus.origin}`)
				: State("warning", omStatus.error || `未检测到本机服务（${omStatus.origin || VIDEO_BASE_URLS.openmotion}）`);
			const recent = d.recent ?? [];
			const browseOn = br.enabled === true;
			const needEnableTip = d.enabled !== true ? "需先打开「抖音接入」总开关" : "";
			const needBrowserTip = !running ? "需先启动专用浏览器" : "";
			const busyTip = busy ? "操作进行中…" : undefined;
			const creatorNode = creator === null ? Muted("未检查")
				: creator.ok === true && creator.loggedIn === true ? State("done", "已登录")
				: State("warning", creator.error || "未登录（先在浏览器打开 creator.douyin.com 登录一次）");

			const pendingTip = so.postPending ? "有待核实的发布记录，请先在下方核实" : "";
			const postingTip = (so.post?.running || so.video?.running) ? "有发布任务正在进行中…" : "";
			const browseNeed = d.enabled !== true ? "需先开「抖音接入」" : !running ? "需先启动浏览器" : "";
			const postNeed = d.enabled !== true ? "需先开「抖音接入」" : !running ? "需先启动浏览器" : so.postPending ? "有待核实记录" : "";
			const videoNeed = d.enabled !== true ? "需先开「抖音接入」" : (!running && !cliVideoReady) ? (cliReadOnly ? "CLI 只读，需先启动浏览器" : "需先启动浏览器") : so.postPending ? "有待核实记录" : "";
			const cmNeed = d.enabled !== true ? "需先开「抖音接入」" : (!running && !cliCommentsReady) ? (cliReadOnly ? "CLI 只读，需先启动浏览器" : "需先启动浏览器") : "";
			const resolveCandidate = async (c, kind) => {
				const prev = candidates;
				setCandidates((list) => (list ?? []).filter((x) => x.name !== c.name));
				setBusy(true);
				try {
					const path = kind === "confirm" ? "/douyin/uin-confirm" : "/douyin/uin-dismiss";
					const r = await api("POST", path, { name: c.name });
					if (r?.ok) {
						notify(kind === "confirm" ? `已确认：${c.name}` : `已忽略：${c.name}`);
						void loadCandidates();
						refresh();
					} else {
						if (mountedRef.current) setCandidates(prev);
						notify(r?.error ?? (kind === "confirm" ? "没确认成" : "操作失败"));
					}
				} catch {
					if (mountedRef.current) setCandidates(prev);
					notify(kind === "confirm" ? "没确认成" : "操作失败");
				} finally {
					if (mountedRef.current) setBusy(false);
				}
			};

			return h(react.Fragment, null,
				notices.length === 0 ? null : h("div", { className: "fs-notice", role: "alert" },
					...notices.map(([t, text, kind]) => h("span", { key: t },
						h("b", null, t),
						` · ${text}`,
						kind === "canary" ? h("span", { style: { marginLeft: "8px" } },
							Button({ variant: "ghost", disabled: busy || !running, title: needBrowserTip || busyTip || "立即运行页面自检", onClick: selfCheck }, "去页面自检")) : null))),
				Group({ title: "浏览器" },
					Row({ title: "抖音接入" }, poll, sw("抖音接入", d.enabled === true, (v) => save({ top: { enabled: v } }))),
					Row({ title: "专用浏览器" },
						Select({ value: form.custom ? CUSTOM : (d.browserPref?.kind ?? "edge"), "aria-label": "专用浏览器", onChange: (e) => pick(e.target.value) },
							...browsers.map((b) => h("option", { key: b.kind, value: b.kind }, `${b.name}${b.version ? ` ${b.version}` : ""}`)),
							browsers.length === 0 ? h("option", { key: "none", value: d.browserPref?.kind ?? "edge", disabled: true }, "没找到浏览器") : null,
							h("option", { key: CUSTOM, value: CUSTOM }, "手动指定路径…")),
						IconButton("refresh", "重新查找", () => act("/douyin/browser/rescan", {}, "已重新查找", "没找到"), { disabled: busy })),
					form.custom ? Row({ title: "浏览器路径" }, Input({ ...bind("customPath"), "aria-label": "浏览器路径", placeholder: "C:\\…\\chrome.exe" })) : null,
					Row({ title: "状态" }, hostState,
						!running && d.enabled !== true ? Muted("需先开「抖音接入」") : null,
						running ? null : Button({ variant: "primary", disabled: busy || d.enabled !== true, title: needEnableTip || busyTip, onClick: () => act("/douyin/browser/start", {}, "浏览器已启动", "没启动起来") }, "启动"),
						running && host.loggedIn === true ? Button({ "aria-expanded": showShot, onClick: () => setShowShot(!showShot) }, showShot ? "收起截图" : "截图") : null,
						running ? Button({ variant: "danger", disabled: busy, title: busyTip, onClick: async () => { if (await confirm({ title: "关闭专用浏览器", description: "关闭正在运行的抖音浏览器？", danger: true })) await act("/douyin/browser/close", {}, "浏览器已关闭", "关不掉"); } }, "关闭") : null),
					Row({ title: "窗口", desc: d.window === "visible" ? "最小化了的话，她看私信 / 刷视频时会弹出来" : "停在屏幕外，不会弹出来打扰你；别在任务栏把它最小化" },
						running && d.window !== "visible" ? Button({ disabled: busy, title: busyTip, onClick: () => act("/douyin/window", { show: !d.windowShown }, null, "窗口挪不动") }, d.windowShown ? "藏起来" : "显示一下") : null,
						h(Seg, { label: "窗口", value: d.window === "visible" ? "visible" : "background", options: WINDOW_MODES, onChange: (v) => save({ top: { window: v } }) })),
					Row({ title: "当前阶段" }, host.busy ? State("ongoing", host.busy) : State("idle", running ? "空闲" : "未运行"),
						host.zombies > 0 ? State("warning", `${host.zombies} 个旧任务超时未收尾`) : null),
					running && (host.loggedIn !== true || showShot) ? h(LoginView, { api, notify, refresh, ui }) : null),
				Group({ title: "抖音开放 CLI" },
					Row({ title: "社交后端", desc: cliReadOnly ? `当前 douyin-open-cli${cliStatus?.version ? ` v${cliStatus.version}` : ""} 为只读版本（仅支持口播文本 / 作品查询），发视频与回评论已自动回退专用浏览器` : (cliHybrid ? "发短视频与回评论走官方 douyin-open-cli（免浏览器锁、免创作者中心登录）；图文与私信保留浏览器" : "默认全部走专用浏览器；若本机 CLI 支持投稿/评论，切到混合模式可脱离浏览器锁") },
						h(Seg, { label: "社交后端", value: cliHybrid ? "hybrid" : "browser", options: CLI_BACKENDS, onChange: (v) => save({ cli: { socialBackend: v } }) })),
					cliHybrid ? Row({ title: "CLI 授权", desc: "扫码一次后双 Token 自动续期；缺权限时可点「重新扫码」补齐" }, cliStateNode,
						IconButton("refresh", "检查 CLI 状态", loadCliStatus, { disabled: cliBusy }),
						Button({ variant: cliStatus?.loggedIn ? "outline" : "primary", disabled: cliBusy, title: cliBusy ? "正在检查 CLI 状态…" : undefined, onClick: () => beginCliLogin(Boolean(cliStatus?.loggedIn)) }, cliLogin ? "刷新二维码" : (cliStatus?.loggedIn ? "重新扫码" : "扫码登录"))) : null,
					cliHybrid && cliLogin ? h(CliQrView, { login: cliLogin, api, notify, onDone: () => { setCliLogin(null); void loadCliStatus(); refresh(); }, onRetry: () => beginCliLogin(true), onCancel: () => setCliLogin(null), ui }) : null,
					cliHybrid && cliCaps ? Row({ title: "CLI 能力" }, cliReadOnly ? State("warning", `${cliStatus?.version ? `v${cliStatus.version} · ` : ""}仅只读（口播文本 / 作品查询），投稿与评论自动走浏览器`) : State("done", `${cliStatus?.version ? `v${cliStatus.version} · ` : ""}支持投稿 / 评论 / 口播文本`)) : null,
					cliHybrid ? Row({ title: "刷视频补强口播文本", desc: "刷视频或读分享链接时可选调 CLI video text 获取官方口播/字幕摘要，失败静默降级" },
						sw("刷视频补强口播文本", cli.browseText === true, (v) => save({ cli: { browseText: v } }))) : null,
					cliHybrid ? Row({ title: "高级路径", desc: "默认从系统 PATH 查找 douyin-open-cli 并使用默认凭证目录" },
						Button({ variant: "ghost", "aria-expanded": showCliAdv, onClick: () => setShowCliAdv(!showCliAdv) }, showCliAdv ? "收起" : "展开")) : null,
					cliHybrid && showCliAdv ? Row({ title: "CLI 可执行路径" }, Input({ ...bind("cliBinaryPath"), "aria-label": "CLI 可执行路径", placeholder: "douyin-open-cli" })) : null,
					cliHybrid && showCliAdv ? Row({ title: "CLI 凭证目录", desc: "留空使用默认目录；填写时必须为绝对路径" }, Input({ ...bind("cliAuthDir"), "aria-label": "CLI 凭证目录", placeholder: "绝对路径（可选）" })) : null),
				Group({ title: "私信" },
					d.channel?.identityBlocked
						? Row({ title: "私信身份未就绪", meta: d.channel?.identityState?.disabledByFlag ? "已被 DOUYIN_IDENTITY_BLOCKED 手动停用" : "尚未学到这个抖音号自己的 uid，正常聊过一轮后自动学到" },
							State("warning", "未就绪"))
						: Row({ title: "私信按会话认人", meta: (d.channel?.identityState?.selfUids ?? []).length ? `本号 uid：${d.channel.identityState.selfUids.join(" / ")}` : "按独立会话 ID 认人，改名或同名都不会串人", desc: "昵称只作展示，改名或同名都不会串人；发送前用会话 ID 校验目标" },
							State("done", "已就绪")),
					Row({ title: "自动回复" }, d.autoReply ? null : Muted("只记不回"), sw("自动回复", d.autoReply === true, (v) => save({ top: { autoReply: v } }))),
					(d.channel?.inbox?.counts?.processing ?? 0) > 0
						? h("div", { className: "fs-notice", "data-tone": "info", style: { margin: "6px 0" } },
							Muted(`正在处理 ${d.channel.inbox.counts.processing} 条；如果长时间不变，重启后核实`))
						: null,
					Row({ title: "主人身份", meta: "可选，仅用于标为主人，不影响收发私信", desc: "填你自己的抖音数字 uid；注意上面显示的是机器人自己这个号的 uid，不是你的。只填数字就行" },
						Input({ ...bind("masterUid"), inputMode: "numeric", "aria-label": "主人身份 uid", placeholder: "你的抖音数字 uid" })),
					Row({ title: "主人的名字", desc: "仅作显示，不授予任何权限" }, Input({ ...bind("masterName"), "aria-label": "主人的名字", placeholder: "她私信列表里你的名字" })),
					d.channel?.identityState?.masterUidMismatch
						? Row({ title: "这个 uid 认不出来" }, State("warning",
							`你填的 ${d.channel.identityState.masterUidMismatch.filled} 跟已学到的抖音身份对不上，多半填成了账号短号。留空就行；已学到的身份：${d.channel.identityState.masterUidMismatch.learned.join(" / ")}`,
							undefined, true))
						: null,
					d.autoReply ? Row({ title: "回所有能私信她的人", desc: d.replyAll ? "建议在抖音隐私设置里把「谁可以私信我」设为互关好友" : null },
						sw("回所有能私信她的人", d.replyAll === true, (v) => save({ top: { replyAll: v } }))) : null,
					d.autoReply ? Row({ title: "超过多久的消息只记不回", desc: "断线补拉或重启后积压的老消息，超过这个时间就只记进记忆、不回复" },
						Num({
							min: 1, max: 1440, value: form.replyWindowMinutes, "aria-label": "分钟",
							onChange: (e) => {
								if (skipBlurRef.current === "replyWindowMinutes") skipBlurRef.current = null;
								patch({ replyWindowMinutes: e.target.value });
							},
							onBlur: () => {
								if (skipBlurRef.current === "replyWindowMinutes") { skipBlurRef.current = null; return; }
								const nextMin = form.replyWindowMinutes === "" ? 120 : Number(form.replyWindowMinutes);
								if (Number.isFinite(nextMin) && nextMin !== (d.replyWindowMinutes ?? 120)) save({ top: { replyWindowMinutes: nextMin } }, { toast: true });
							},
							onKeyDown: (e) => {
								if (e.isComposing) return;
								if (e.key === "Enter") {
									e.preventDefault?.();
									(e.target || e.currentTarget)?.blur?.();
								} else if (e.key === "Escape") {
									e.preventDefault?.();
									skipBlurRef.current = "replyWindowMinutes";
									patch({ replyWindowMinutes: d.replyWindowMinutes ?? 120 });
									(e.target || e.currentTarget)?.blur?.();
								}
							}
						}), Muted("分钟")) : null,
					d.autoReply && !d.replyAll ? Row({ title: "白名单", stack: true }, Area({ ...bind("allowList", { multiline: true }), "aria-label": "白名单", placeholder: "对方的抖音数字 uid，每行一个；昵称不参与放行" })) : null),
				(candidates ?? []).length === 0 ? null : Group({ title: "待确认的抖音身份" },
					h("div", { className: "fs-row-meta", style: { padding: "6px 0" } }, Muted("请核对 uid 是不是你自己，确认后点「是我」。")),
					h("div", { className: "fs-list", ref: candListRef },
						...(candidates ?? []).map((c) => h("div", { key: c.name, "data-flip-key": c.name },
							Row({ title: `${c.name} → QQ ${c.qq}`,
								meta: `抖音 uid ${c.uid}${c.at && fmtRel(c.at) ? ` · ${fmtRel(c.at)}` : ""}` },
								Button({ variant: "primary", disabled: busy, title: busyTip, onClick: () => { void resolveCandidate(c, "confirm"); } }, "是我"),
								Button({ variant: "outline", disabled: busy, title: busyTip, onClick: () => { void resolveCandidate(c, "dismiss"); } }, "不是我")))))),
				Group({ title: "群聊" },
					Row({ title: "群里被叫到时回", desc: "群聊按说话的人分开认，不会当成一个人；没人 @ 她或叫她名字时只看不说" },
						sw("群里被叫到时回", d.groupReply === true, (v) => save({ top: { groupReply: v } }))),
					d.groupReply ? Row({ title: "叫她的名字", stack: true }, Area({ ...bind("callNames", { multiline: true }), "aria-label": "叫她的名字", placeholder: "她的抖音昵称等，每行一个" })) : null,
					d.groupReply ? Row({ title: "这些会话是群", stack: true }, Area({ ...bind("groups", { multiline: true }), "aria-label": "这些会话是群", placeholder: "认不出来的群在这里填会话名，每行一个" })) : null),
				Group({ title: "刷视频", aside: Tag(`今天 ${br.todayCount ?? 0} / ${br.perDay ?? 3}`, "outline") },
					Row({ title: "空闲时自己刷" },
						browseOn && !br.running && browseNeed ? Muted(browseNeed) : null,
						browseOn ? Button({ disabled: busy || br.running === true || d.enabled !== true || !running, title: needEnableTip || needBrowserTip || (br.running ? "正在刷视频中…" : undefined) || busyTip, onClick: () => act("/douyin/browse-now", {}, "开始刷了", "没刷成") }, br.running ? "正在刷…" : "现在刷") : null,
						sw("空闲时自己刷", browseOn, (v) => save({ browse: { enabled: v } }))),
					browseOn ? Row({ title: "每天" },
						Num({ min: 0, max: 12, "aria-label": "轮数", ...bind("perDay") }), Muted("轮 ×"),
						Num({ min: 1, max: 6, "aria-label": "每轮条数", ...bind("videosPerSession") }), Muted("条")) : null,
					browseOn ? Row({ title: "走接口刷", desc: "直接调抖音网页端接口拉推荐流和评论，不用开专用浏览器；关掉就回到浏览器里滑推荐页" },
						sw("走接口刷", br.mode !== "browser", (v) => save({ browse: { mode: v ? "http" : "browser" } }))) : null,
					browseOn ? Row({ title: "喜欢就点赞", desc: "模型判断特别喜欢时才点赞" }, sw("喜欢就点赞", br.like === true, (v) => save({ browse: { like: v } }))) : null,
					browseOn ? Row({ title: "喜欢就收藏", desc: "模型说想留着以后再看时收藏，默认关" }, sw("喜欢就收藏", br.collect === true, (v) => save({ browse: { collect: v } }))) : null,
					browseOn ? Row({ title: "抽帧看画面", desc: "把视频开头均匀抽 9 张拼成九宫格让模型识图；每条多一次识图调用" }, sw("抽帧看画面", br.frames === true, (v) => save({ browse: { frames: v } }))) : null,
					browseOn && br.frames === true ? Row({ title: "一天最多看几条", desc: "自己刷的时候，一天最多抽几次帧" },
						Num({
							min: 0, max: 20, value: framesPerDay, "aria-label": "一天最多看几条",
							onChange: (e) => {
								if (skipBlurRef.current === "framesPerDay") skipBlurRef.current = null;
								setFramesPerDay(e.target.value);
							},
							onBlur: () => {
								if (skipBlurRef.current === "framesPerDay") { skipBlurRef.current = null; return; }
								if (framesPerDay === "") return;
								const n = Number(framesPerDay);
								if (Number.isFinite(n) && n !== br.framesPerDay) save({ browse: { framesPerDay: n } }, { toast: true });
							},
							onKeyDown: (e) => {
								if (e.isComposing) return;
								if (e.key === "Enter") {
									e.preventDefault?.();
									(e.target || e.currentTarget)?.blur?.();
								} else if (e.key === "Escape") {
									e.preventDefault?.();
									skipBlurRef.current = "framesPerDay";
									setFramesPerDay(br.framesPerDay !== undefined ? String(br.framesPerDay) : "");
									(e.target || e.currentTarget)?.blur?.();
								}
							}
						}), Muted("条")) : null,
					browseOn ? Row({ title: "刷到有意思的发给你", desc: br.shareInDm !== false ? "带链接和感受发到你的抖音私信，没连上就发 QQ；一天最多 2 条" : "带链接和感受发到你的 QQ 私聊；一天最多 2 条" }, sw("刷到有意思的发给你", br.share !== false, (v) => save({ browse: { share: v } }))) : null,
					browseOn && br.share !== false ? Row({ title: "在抖音私信里分享", desc: "要填「主人的名字」、开自动回复" }, sw("在抖音私信里分享", br.shareInDm !== false, (v) => save({ browse: { shareInDm: v } }))) : null,
					browseOn && br.share !== false && br.shareInDm !== false ? Row({ title: "发原生视频卡片", desc: "在抖音私信里发点开就播的原生卡片；需专用浏览器开着，且按收件人身份锁定" }, sw("发原生视频卡片", d.shareCard === true, (v) => save({ top: { shareCard: v } }))) : null),
				Group({ title: "图文发布", aside: post.enabled ? Tag(`今天发了 ${so.post?.todayCount ?? 0} / ${post.perDay ?? 1}`, "outline") : null },
					Row({ title: "创作者中心登录", desc: "在专用浏览器里打开 creator.douyin.com 单独登录；发图文 / 视频前会用到" }, creatorNode,
						IconButton("refresh", "检查创作者中心登录态", loadCreator, { disabled: creatorBusy || !running, title: !running ? "专用浏览器没在运行" : (creatorBusy ? "检查中…" : undefined) })),
					Row({ title: "自己发图文", desc: "把想说的话做成文字卡片，在创作者中心发图文；创作者中心可能要单独登录一次" },
						post.enabled && !so.post?.running && !so.video?.running && postNeed ? Muted(postNeed) : null,
						post.enabled ? Button({ disabled: busy || so.post?.running === true || so.video?.running === true || Boolean(so.postPending) || d.enabled !== true || !running, title: needEnableTip || needBrowserTip || pendingTip || postingTip || busyTip, onClick: async () => {
							if (await confirm({ title: "现在发一条图文？", description: "将在抖音创作者中心公开发布一条图文动态。", confirmLabel: "发布" })) {
								const r = await act("/douyin/post-now", { text: noteText.trim() }, "发出去了", "没发成");
								if (r?.ok) setNoteText("");
							}
						} }, so.post?.running ? "正在发…" : "现在发一条") : null,
						sw("自己发图文", post.enabled === true, (v) => save({ post: { enabled: v } }))),
					post.enabled ? Row({ title: "指定内容", desc: "留空则按她此刻的心情随机写一条" }, Input({ value: noteText, onChange: (e) => setNoteText(e.target.value), placeholder: "想发什么就写在这里", "aria-label": "图文指定内容" })) : null,
					post.enabled ? Row({ title: "每天最多" }, Num({ min: 0, max: 5, "aria-label": "每天最多几条", ...bind("postPerDay") }), Muted("条")) : null,
					so.postPending && so.postPending.kind !== "video" ? Row({ title: "图文结果待核实", meta: so.postPending.text || "先到创作者中心核实，不会自动重发" },
						Button({ disabled: busy || so.postPending.status !== "unknown", title: so.postPending.status !== "unknown" ? "当前状态无需人工核实" : busyTip, onClick: () => act("/douyin/post-resolve", { jobId: so.postPending.id, outcome: "not_published" }, "已记录为未发布", "记录失败") }, "已核实未发布"),
						Button({ disabled: busy || so.postPending.status !== "unknown", title: so.postPending.status !== "unknown" ? "当前状态无需人工核实" : busyTip, onClick: () => act("/douyin/post-resolve", { jobId: so.postPending.id, outcome: "published" }, "已记录为已发布", "记录失败") }, "已核实已发布")) : null),
				Group({ title: "AI 视频生成", aside: video.enabled ? Tag(`今天视频 ${so.video?.todayCount ?? 0} / ${video.perDay ?? 1}`, "outline") : null },
					// 视频：云端服务商按条计费；OpenMotion 走本机渲染（免 API Key / 模型名），按服务商区分提示。
					Row({
						title: "自己发视频",
						hint: isOpenMotion ? "使用本机 OpenMotion 本地渲染（免 API Key、不走付费视频接口）" : "调用付费视频接口（按条计费），每发一条都会产生实际费用",
						desc: isOpenMotion ? (cliVideoReady ? "使用本机 OpenMotion 本地渲染（免 API Key、不走付费视频接口）；当前已切到 CLI 混合模式，无需开启专用浏览器" : "使用本机 OpenMotion 本地渲染（免 API Key、不走付费视频接口）；创作者中心也要先登录过") : (cliVideoReady ? "生成视频要调用付费接口（按条计费）；当前已切到 CLI 混合模式，无需开启专用浏览器" : "生成视频要调用付费接口（按条计费），每发一条都真花钱；创作者中心也要先登录过")
					},
						video.enabled && !so.video?.running && !so.post?.running && videoNeed ? Muted(videoNeed) : null,
						video.enabled ? Button({ variant: "ghost", disabled: busy || so.video?.running === true || so.post?.running === true || Boolean(so.postPending) || d.enabled !== true || (!running && !cliVideoReady), title: needEnableTip || ((!running && !cliVideoReady) ? (cliHybrid ? "当前 CLI 不支持投稿且专用浏览器未启动" : "需先启动专用浏览器") : "") || pendingTip || postingTip || busyTip, onClick: async () => {
							const ok = await confirm({ title: "确认生成并发布视频？", description: isOpenMotion ? (cliVideoReady ? "将通过本机 OpenMotion 渲染视频，完成后通过 douyin-open-cli 自动上传并发布。" : "将通过本机 OpenMotion 渲染视频，完成后自动上传到抖音创作者中心并发布。") : (cliVideoReady ? "将调用已配置的付费视频接口（按条计费），完成后通过 douyin-open-cli 自动上传并发布。" : "将调用已配置的付费视频接口（按条计费），完成后自动上传到抖音创作者中心并发布。"), confirmLabel: "开始生成并发布" });
							if (ok) await act("/douyin/video-now", {}, "已开始生成视频，完成后会自动发布", "没发成");
						} }, so.video?.running ? "正在发…" : "现在发一条视频") : null,
						sw("自己发视频", video.enabled === true, (v) => save({ video: { enabled: v } }))),
					video.enabled ? Row({ title: "服务商" },
						Select({ value: form.videoProvider, "aria-label": "视频服务商", onChange: (e) => {
							const v = e.target.value;
							savedBaseURLs.current[form.videoProvider] = form.videoBaseURL;
							const remembered = savedBaseURLs.current[v] ?? "";
							patch({ videoProvider: v, videoBaseURL: remembered });
							save({ video: { provider: v, baseURL: remembered, baseURLs: { ...savedBaseURLs.current } } });
						} },
							...VIDEO_PROVIDERS.map((o) => h("option", { key: o.value, value: o.value }, o.label)))) : null,
					video.enabled && isOpenMotion ? Row({ title: "本地服务", desc: "免 API Key 和模型名；默认自动连接本机 http://127.0.0.1:4173" }, omStateNode,
						IconButton("refresh", "重新检测 OpenMotion", () => loadOmStatus(form.videoBaseURL), { disabled: omBusy }),
						omUrlInvalid ? Button({ variant: "outline", disabled: busy || omBusy, onClick: async () => { patch({ videoBaseURL: "" }); await save({ video: { baseURL: "" } }); void loadOmStatus(""); } }, "恢复默认地址") : null) : null,
					video.enabled && isOpenMotion ? Row({ title: "高级地址", desc: "默认自动连接 4173 端口；仅改了 OpenMotion 端口时展开填写" },
						Button({ variant: "ghost", "aria-expanded": showOmAdv || omUrlInvalid, onClick: () => setShowOmAdv(!showOmAdv) }, (showOmAdv || omUrlInvalid) ? "收起" : "展开")) : null,
					video.enabled && (!isOpenMotion || showOmAdv || omUrlInvalid) ? Row({ title: "接口地址", desc: isOpenMotion ? "留空默认 http://127.0.0.1:4173；仅支持本机回环地址，不要带 /v1 等路径" : null }, Input({ ...bind("videoBaseURL"), placeholder: VIDEO_BASE_URLS[form.videoProvider] ?? "", "aria-label": "视频接口地址" })) : null,
					video.enabled && !isOpenMotion ? Row({ title: "API Key" },
						h(Secret, {
							label: "视频 API Key", value: form.videoApiKey, placeholder: video.hasApiKey ? (video.apiKeyMasked ?? "已保存") : "粘贴 API Key",
							onChange: (e) => {
								if (skipBlurRef.current === "videoApiKey") skipBlurRef.current = null;
								patch({ videoApiKey: e.target.value });
							},
							onBlur: () => {
								if (skipBlurRef.current === "videoApiKey") { skipBlurRef.current = null; return; }
								if (form.videoApiKey !== "") return save();
							},
							onSubmit: (e) => { (e.target || e.currentTarget)?.blur?.(); },
							onEscape: (e) => { skipBlurRef.current = "videoApiKey"; patch({ videoApiKey: "" }); (e.target || e.currentTarget)?.blur?.(); }
						})) : null,
					video.enabled && !isOpenMotion ? Row({ title: "模型" }, Input({ ...bind("videoModel"), placeholder: "服务商那边的模型名", "aria-label": "视频模型" })) : null,
					video.enabled ? Row({ title: "时长" }, Num({ min: 4, max: 15, "aria-label": "视频时长", ...bind("videoDurationSec") }), Muted("秒")) : null,
					video.enabled ? Row({ title: "画面比例" },
						Select({ value: form.videoAspect, "aria-label": "画面比例", onChange: (e) => { const v = e.target.value; patch({ videoAspect: v }); save({ video: { aspectRatio: v } }); } },
							...VIDEO_RATIOS.map((o) => h("option", { key: o.value, value: o.value }, o.label)))) : null,
					video.enabled && !isOpenMotion ? Row({ title: "分辨率" },
						Select({ value: form.videoResolution, "aria-label": "分辨率", onChange: (e) => { const v = e.target.value; patch({ videoResolution: v }); save({ video: { resolution: v } }); } },
							...VIDEO_RESOLUTIONS.map((o) => h("option", { key: o.value, value: o.value }, o.label)))) : null,
					video.enabled ? Row({ title: "每天最多" }, Num({ min: 0, max: 5, "aria-label": "每天最多几条视频", ...bind("videoPerDay") }), Muted("条")) : null,
					so.postPending && so.postPending.kind === "video" ? Row({ title: "视频结果待核实", meta: so.postPending.text || "先到创作者中心核实，不会自动重发" },
						Button({ disabled: busy || so.postPending.status !== "unknown", title: so.postPending.status !== "unknown" ? "当前状态无需人工核实" : busyTip, onClick: () => act("/douyin/post-resolve", { jobId: so.postPending.id, outcome: "not_published" }, "已记录为未发布", "记录失败") }, "已核实未发布"),
						Button({ disabled: busy || so.postPending.status !== "unknown", title: so.postPending.status !== "unknown" ? "当前状态无需人工核实" : busyTip, onClick: () => act("/douyin/post-resolve", { jobId: so.postPending.id, outcome: "published" }, "已记录为已发布", "记录失败") }, "已核实已发布")) : null),
				Group({ title: "评论互动" },
					Row({ title: "回评论", desc: cliCommentsReady ? "每 20 分钟通过 douyin-open-cli 检查最近 3 个作品的评论区（免浏览器锁）" : "每 20 分钟看看最近 3 个作品的评论区；抖音可能要短信验证，碰到会停下来提醒你" },
						cm.enabled && cmNeed ? Muted(cmNeed) : null,
						cm.enabled ? Button({ disabled: busy || d.enabled !== true || (!running && !cliCommentsReady), title: needEnableTip || ((!running && !cliCommentsReady) ? (cliHybrid ? "当前 CLI 不支持评论且专用浏览器未启动" : "需先启动专用浏览器") : "") || busyTip, onClick: () => act("/douyin/comments-now", {}, "看完了", "没看成") }, "现在看一眼") : null,
						sw("回评论", cm.enabled === true, (v) => save({ comments: { enabled: v } }))),
					cm.enabled ? Row({ title: "每小时最多" }, Num({ min: 0, max: 30, "aria-label": "每小时最多回几条", ...bind("commentsPerHour") }), Muted("条")) : null,
					cm.enabled ? Row({ title: "允许发表情", desc: "把抖音的表情码（[微笑] 这种）写进提示词，平台会自动渲染成表情图" },
						sw("允许发表情", cm.emoji === true, (v) => save({ comments: { emoji: v } }))) : null,
					so.blockedUntil ? Row({ title: "等验证" }, State("error", `抖音要验证，${Math.max(1, Math.ceil((so.blockedUntil - Date.now()) / 3600000))} 小时内先不试；去浏览器里验证一下`, undefined, true)) : null,
					so.lastError ? Row({ title: "上次出错" }, State("error", so.lastError)) : null,
					socialLog.length === 0 ? null : h("div", { className: "fs-list" }, socialLog.map((x) => h("div", { className: "fs-read-item", key: x.key },
						h("div", { className: "fs-read-head" }, x.tag, h("span", { className: "fs-read-text" }, x.text)),
						h("div", { className: "fs-read-foot" }, h("span", null, relTime(x.at, Date.now()))))))),
				recent.length === 0 ? null : Group({ title: "最近看过" },
					h("div", { className: "fs-list" }, recent.map((v) => h("div", { className: "fs-read-item", key: v.id },
						h("div", { className: "fs-read-head" },
							Tag(v.liked ? "赞" : v.skipped ? "划走" : "推荐", v.liked ? "danger" : undefined),
							h("span", { className: "fs-read-text" }, `${v.title || "没写文案"}${v.impression ? ` · ${v.impression}` : ""}`)),
						h("div", { className: "fs-read-foot" },
							h("a", { href: `https://www.douyin.com/video/${v.id}`, target: "_blank", rel: "noreferrer" }, v.author || "打开"),
							h("span", null, relTime(v.seenAt, Date.now()))))))),
				Group({ title: "页面自检" },
					Row({ title: "能否认出私信页" },
						ch.canary ? State(ch.canary.ok ? "done" : "error", relTime(ch.canary.at, Date.now()), ch.canary.ok ? (ch.canary.recovered?.ok === true ? "上次没通过，刷新后好了" : "上次通过") : "上次没通过") : null,
						report === null ? null : Button({ variant: "ghost", onClick: copy }, "复制报告"),
						!running ? Muted("需先启动浏览器") : null,
						Button({ disabled: busy || !running, title: needBrowserTip || busyTip, onClick: selfCheck }, "自检")),
					report === null ? null : h("pre", { className: "fs-report" }, reportText)),
				confirmNode);
		}

		return { DouyinPane };
	}
});
