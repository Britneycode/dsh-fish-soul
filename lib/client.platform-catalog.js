/** 只读插件目录与已安装外置平台插件管理页；目录不会下载、安装或运行插件。 */
window.__ModuleLoader__.load({
 id: "dsh-fish-soul",
 chunk: "client.platform-catalog.js",
 factory: (require) => {
  const react = require("react");
  const kinds = { "dsh-tool": "DSH 工具", "fish-platform": "平台插件" };
  const statuses = { experimental: "实验中", stable: "稳定版" };
  const capabilities = { "public-read": "读取公开内容", "private-read": "读取私信", send: "发送内容" };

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
   react.useEffect(() => {
    let active = true;
    setState(null);
    api("GET", "/platform-catalog").then((result) => { if (active) setState(result); }, () => { if (active) setState({ ok: false, error: "目录暂时不可用，请稍后重试。" }); });
    return () => { active = false; };
   }, [api, attempt]);
   const retry = () => setAttempt((n) => n + 1);
   const installed = Array.isArray(state?.installed) ? state.installed : [];
   return h("div", null,
    installed.length > 0 ? h("div", null,
     Group({ title: "已安装的平台插件", aside: Tag(`${installed.length} 个`, "ok") },
      Row({ title: "说明", hint: "由用户显式安装的独立平台插件；默认不随鱼安装或下载。" })),
     ...installed.map((plugin) => h(InstalledPluginCard, { key: plugin.id, plugin, api, ui, onReload: retry }))) : null,
    Group({ title: "插件目录" },
     Row({ title: "只读目录", hint: "打开此页会从项目仓库读取目录；不会下载、安装或运行插件。收录不代表安全审计。" }, Button({ onClick: retry, disabled: state === null }, "刷新"))),
    state === null ? Skeleton({ variant: "group", rows: 3 })
     : !state.ok ? Notice({ title: "目录加载失败", desc: state.error, onRetry: retry })
     : state.plugins.length === 0 ? Empty("目录暂时没有插件")
     : Group({ title: "可浏览的项目", aside: Tag(`${state.plugins.length} 个`, "neutral") },
      ...state.plugins.map((p) => Row({ key: p.id, title: p.name, hint: p.summary, meta: `${kinds[p.kind]} · ${statuses[p.status]} · ${p.capabilities.map((x) => capabilities[x]).join("、")}` },
       h("a", { className: "fs-btn ghost", href: p.detailsUrl, target: "_blank", rel: "noopener noreferrer", "aria-label": `查看${p.name}详情（新窗口）` }, "查看详情 ↗")))));
  }
  return { PlatformCatalogPane };
 }
});
