/** 插件目录与已安装外置平台插件管理页；默认不预装，仅在用户确认后调用宿主 pluginManager 安装/更新/卸载。 */
window.__ModuleLoader__.load({
 id: "dsh-fish-soul",
 chunk: "client.platform-catalog.js",
 factory: (require) => {
  const react = require("react");
  const kinds = { "dsh-tool": "DSH 工具", "fish-platform": "平台插件" };
  const statuses = { experimental: "实验中", stable: "稳定版" };
  const capabilities = { "public-read": "读取公开内容", "private-read": "读取私信", send: "发送内容" };
  const actionLabels = { install: "安装", update: "更新", uninstall: "卸载" };

  function initDraft(plugin) {
   const out = {};
   const view = plugin.configView ?? {};
   for (const f of plugin.configFields ?? []) {
    if (f.type === "secret") out[f.key] = "";
    else if (f.type === "lines") out[f.key] = Array.isArray(view[f.key]) ? view[f.key].join("\n") : "";
    else if (f.type === "boolean") out[f.key] = view[f.key] === true;
    else out[f.key] = String(view[f.key] ?? "");
   }
   return out;
  }

  function InstalledPluginCard({ plugin, api, ui, onReload }) {
   const { h, Group, Row, Tag, Button, Notice } = ui;
   const [draft, setDraft] = react.useState(() => initDraft(plugin));
   const [busy, setBusy] = react.useState(false);
   const [msg, setMsg] = react.useState(null);
   react.useEffect(() => { setDraft(initDraft(plugin)); }, [plugin.id, JSON.stringify(plugin.configView ?? {})]);

   const setVal = (key, val) => setDraft((prev) => ({ ...prev, [key]: val }));
   const save = async () => {
    setBusy(true); setMsg(null);
    try {
     const body = {};
     for (const f of plugin.configFields ?? []) {
      if (f.type === "secret") { if (draft[f.key]) body[f.key] = draft[f.key]; }
      else if (f.type === "lines") body[f.key] = String(draft[f.key] ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      else if (f.type === "boolean") body[f.key] = draft[f.key] === true;
      else body[f.key] = String(draft[f.key] ?? "").trim();
     }
     const r = await api("POST", `/ext-platforms/${plugin.id}/config`, body);
     setMsg(r?.ok ? { ok: true, text: "已保存" } : { ok: false, text: r?.error || "保存失败" });
     if (r?.ok) onReload();
    } catch { setMsg({ ok: false, text: "保存失败" }); }
    finally { setBusy(false); }
   };

   const runAction = async (action, extra = {}) => {
    setBusy(true); setMsg(null);
    try {
     const r = await api("POST", `/ext-platforms/${plugin.id}/action`, { action, ...extra });
     setMsg(r?.ok ? { ok: true, text: r?.message || "操作完成" } : { ok: false, text: r?.error || "操作失败" });
     if (r?.ok) onReload();
    } catch { setMsg({ ok: false, text: "操作失败" }); }
    finally { setBusy(false); }
   };

   const st = plugin.status ?? {};
   const peers = Array.isArray(plugin.recentPeers) ? plugin.recentPeers : [];
   const statusTag = st.connected ? Tag("已连接", "ok") : plugin.configView?.enabled ? Tag("未连接", "warn") : Tag("已关闭", "neutral");

   return Group({ title: plugin.name, aside: statusTag },
    st.lastError ? Notice({ title: "连接提示", desc: String(st.lastError) }) : null,
    st.voiceToolchain ? Row({ title: "语音工具链", hint: st.voiceToolchain }) : null,
    msg ? Row({ title: msg.ok ? "状态" : "错误", hint: msg.text }) : null,
    ...(plugin.configFields ?? []).map((f) => {
     if (f.type === "boolean") {
      return Row({ key: f.key, title: f.label, hint: f.hint || "" },
       h("input", { type: "checkbox", checked: draft[f.key] === true, onChange: (e) => setVal(f.key, e.target.checked) }));
     }
     if (f.type === "lines") {
      return Row({ key: f.key, title: f.label, hint: f.hint || "" },
       h("textarea", { className: "fs-area", rows: 3, value: draft[f.key] ?? "", placeholder: f.placeholder || "", onChange: (e) => setVal(f.key, e.target.value) }));
     }
     const isSecret = f.type === "secret";
     const hasSaved = isSecret && plugin.configView?.[f.hasKey || "hasSecret"] === true;
     return Row({ key: f.key, title: f.label, hint: hasSaved ? `${f.hint || ""}（已保存，留空保持不变）`.trim() : (f.hint || "") },
      h("input", { className: "fs-input", type: isSecret ? "password" : "text", value: draft[f.key] ?? "", placeholder: hasSaved ? "留空保持原密钥" : (f.placeholder || ""), onChange: (e) => setVal(f.key, e.target.value) }));
    }),
    Row({ title: "操作" },
     Button({ onClick: save, disabled: busy }, "保存配置"),
     Button({ variant: "ghost", onClick: () => runAction("reconnect"), disabled: busy }, "重新连接")),
    peers.length > 0 ? Row({ title: "最近收到过的 ID", hint: "可直接设为主人或加入白名单" },
     h("div", { style: { display: "flex", flexDirection: "column", gap: "6px", width: "100%" } },
      ...peers.map((p) => h("div", { key: `${p.chatType}:${p.id}`, style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
       Tag(p.chatType === "group" ? "群" : "私聊", "neutral"),
       h("code", null, p.id),
       p.preview ? h("span", { style: { opacity: 0.7 } }, p.preview) : null,
       p.chatType === "private" ? Button({ variant: "ghost", disabled: busy, onClick: () => runAction("set_master", { id: p.id }) }, "设为主人") : null,
       Button({ variant: "ghost", disabled: busy, onClick: () => runAction(p.chatType === "group" ? "allow_group" : "allow_user", { id: p.id }) }, "加入白名单"))))) : null);
  }

  function PlatformCatalogPane({ api, ui }) {
   const { h, Group, Row, Tag, Button, Skeleton, Empty, Notice } = ui;
   const [state, setState] = react.useState(null);
   const [attempt, setAttempt] = react.useState(0);
   const [pending, setPending] = react.useState(null);
   const [busyId, setBusyId] = react.useState(null);
   const [actionMsg, setActionMsg] = react.useState(null);
   react.useEffect(() => {
    let active = true;
    setState(null);
    api("GET", "/platform-catalog").then((result) => { if (active) setState(result); }, () => { if (active) setState({ ok: false, error: "目录暂时不可用，请稍后重试。" }); });
    return () => { active = false; };
   }, [api, attempt]);
   const retry = () => setAttempt((n) => n + 1);
   const installed = Array.isArray(state?.installed) ? state.installed : [];
   const pkgMap = state?.installedPackages && typeof state.installedPackages === "object" ? state.installedPackages : {};
   const canManage = state?.canManage === true;
   const canUpdate = state?.canUpdate === true;

   const copyCmd = async (plugin) => {
    const cmd = `dsh plugin --profile web add ${plugin.install.npm}@${plugin.install.version}`;
    let copied = false;
    try {
     if (typeof navigator !== "undefined" && navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(cmd);
      copied = true;
     }
    } catch { /* 剪贴板不可用时直接展示命令 */ }
    setActionMsg({ ok: true, text: copied ? `已复制命令：${cmd}` : "请复制以下命令在命令行执行：", command: cmd });
   };

   const execute = async () => {
    if (!pending) return;
    const { action, plugin } = pending;
    setBusyId(plugin.id);
    setActionMsg(null);
    try {
     const r = await api("POST", `/platform-catalog/${action}`, {
      id: plugin.id,
      confirm: true,
      expectedNpm: plugin.install?.npm || "",
      expectedVersion: plugin.install?.version || ""
     });
     setPending(null);
     if (r?.ok) {
      const tip = r.restart ? "，请重启 DSH 后生效" : "";
      setActionMsg({ ok: true, text: `${plugin.name} ${actionLabels[action]}完成${tip}。` });
      retry();
     } else {
      setActionMsg({ ok: false, text: r?.error || `${actionLabels[action]}失败`, command: r?.command || "" });
     }
    } catch {
     setPending(null);
     setActionMsg({ ok: false, text: `${actionLabels[action]}失败` });
    } finally {
     setBusyId(null);
    }
   };

   const renderPluginRows = (p) => {
    const info = p.install ? pkgMap[p.id] : null;
    const isInstalled = info?.installed === true;
    const isLink = info?.isLink === true;
    const needsUpdate = isInstalled && !isLink && Boolean(p.install) && Boolean(info.version) && info.version !== p.install.version;
    const badge = isInstalled
     ? (isLink ? Tag("本地开发链接", "neutral") : needsUpdate ? Tag(`可升级到 v${p.install.version}`, "warn") : Tag(`已安装${info.version ? ` v${info.version}` : ""}`, "ok"))
     : null;
    const isBusy = busyId === p.id;
    const buttons = [];
    if (p.install) {
     if (!isInstalled && canManage) buttons.push(Button({ disabled: isBusy || busyId !== null, onClick: () => setPending({ action: "install", plugin: p }) }, "安装"));
     else if (!isInstalled && !canManage) buttons.push(Button({ variant: "ghost", disabled: isBusy, onClick: () => copyCmd(p) }, "复制安装命令"));
     if (needsUpdate && canUpdate) buttons.push(Button({ disabled: isBusy || busyId !== null, onClick: () => setPending({ action: "update", plugin: p }) }, `更新到 v${p.install.version}`));
     if (isInstalled && !isLink && canManage) buttons.push(Button({ variant: "ghost", disabled: isBusy || busyId !== null, onClick: () => setPending({ action: "uninstall", plugin: p }) }, "卸载"));
    }
    const row = Row({
     key: p.id,
     title: p.name,
     hint: p.summary,
     meta: `${kinds[p.kind]} · ${statuses[p.status]} · ${p.capabilities.map((x) => capabilities[x]).join("、")}${p.install ? ` · ${p.install.npm}@${p.install.version}` : ""}`
    },
    h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
     badge,
     ...buttons,
     h("a", { className: "fs-btn ghost", href: p.detailsUrl, target: "_blank", rel: "noopener noreferrer", "aria-label": `查看${p.name}详情（新窗口）` }, "查看详情 ↗")));

    if (pending?.plugin?.id !== p.id) return [row];
    const srcLabel = p.sourceType === "local" ? "官方仓库" : "第三方外部仓库";
    const capsText = p.capabilities.map((x) => capabilities[x]).join("、");
    const confirmRow = Row({
     key: `${p.id}:confirm`,
     title: `确认${actionLabels[pending.action]} ${p.name}`,
     hint: `目标包：${p.install.npm}@${p.install.version}（来源：${srcLabel} ${p.detailsUrl}，声明能力：${capsText}）。插件与鱼同进程运行、无安全沙箱；收录不代表安全审计，请仅安装信任维护者的插件。操作完成后通常需要重启 DSH 生效。`
    },
    h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
     Button({ disabled: busyId !== null, onClick: execute }, isBusy ? "执行中…" : `确认${actionLabels[pending.action]}`),
     Button({ variant: "ghost", disabled: busyId !== null, onClick: () => setPending(null) }, "取消")));
    return [row, confirmRow];
   };

   return h("div", null,
    installed.length > 0 ? h("div", null,
     Group({ title: "已安装的平台插件", aside: Tag(`${installed.length} 个`, "ok") },
      Row({ title: "说明", hint: "由用户显式安装的独立平台插件；默认不随鱼安装或下载。" })),
     ...installed.map((plugin) => h(InstalledPluginCard, { key: plugin.id, plugin, api, ui, onReload: retry }))) : null,
    Group({ title: "插件目录" },
     Row({ title: "可选插件目录", hint: "打开此页会从项目仓库读取目录；默认不自动下载或安装。点击「安装」并确认后由宿主 pluginManager 安装精确 npm 版本。收录不代表安全审计。" }, Button({ onClick: retry, disabled: state === null }, "刷新")),
     actionMsg ? Row({
      title: actionMsg.ok ? "操作提示" : "操作失败",
      hint: actionMsg.text
     }, actionMsg.command ? h("code", null, actionMsg.command) : null) : null),
    state === null ? Skeleton({ variant: "group", rows: 3 })
     : !state.ok ? Notice({ title: "目录加载失败", desc: state.reason ? `${state.error}
${state.reason}` : state.error, onRetry: retry })
     : state.plugins.length === 0 ? Empty("目录暂时没有插件")
     : Group({ title: "可浏览的项目", aside: h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } }, Tag(`${state.plugins.length} 个`, "neutral"), state.via === "api.github.com" ? Tag("备用源", "neutral") : null) },
      ...state.plugins.flatMap(renderPluginRows)));
  }
  return { PlatformCatalogPane };
 }
});
