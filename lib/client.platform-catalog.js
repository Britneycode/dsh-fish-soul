/** 只读插件目录；插件代码不会被下载、安装或运行。 */
window.__ModuleLoader__.load({
 id: "dsh-fish-soul",
 chunk: "client.platform-catalog.js",
 factory: (require) => {
  const react = require("react");
  const kinds = { "dsh-tool": "DSH 工具", "fish-platform": "平台插件" };
  const statuses = { experimental: "实验中", stable: "稳定版" };
  const capabilities = { "public-read": "读取公开内容", "private-read": "读取私信", send: "发送内容" };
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
   return h("div", null,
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
