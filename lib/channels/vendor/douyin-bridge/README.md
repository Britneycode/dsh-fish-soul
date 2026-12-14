# vendor/douyin-bridge

抖音网页端的浏览器控制与私信读写代码，取自
[pcmxiao/dsh-douyin-bridge](https://github.com/pcmxiao/dsh-douyin-bridge)
v0.1.0（commit `6e4bb7f`，2026-10-27），MIT 许可（见同目录 `LICENSE`）。

fish-soul 只用它的「浏览器 + 页面操作」部分，不用它的桥接 / 会话 / 工具层
（会话、记忆、回复规则都由 fish-soul 自己管）。

## 文件对应

| 本目录 | 原文件 | 说明 |
| --- | --- | --- |
| `browser.mjs` | `lib/browser.mjs` | 零依赖 CDP 浏览器控制 |
| `selectors.mjs` | `lib/selectors.mjs` | 选择器降级链 + 页面体检（canary） |
| `media.mjs` | `lib/media.mjs` | 图片 / 表情 / 语音等消息识别与合并 |
| `pb.mjs` | `lib/pb.mjs` | protobuf 解码 |
| `douyin-api.mjs` | `lib/douyin-api.mjs` | hook 抖音自己的 IM 接口读私信 |
| `douyin-util.mjs` | `lib/douyin.mjs` 第 47–98 行 | 解析工具 |
| `douyin-detail.mjs` | `lib/douyin.mjs` 第 233–377 行 | 视频详情 `detail()` |
| `douyin-panel.mjs` | `lib/douyin.mjs` 第 801–1441 行 + `hasInput` | 私信面板 / 进会话 |
| `douyin-dm.mjs` | `lib/douyin.mjs` 第 1442–2625 行 | 读 / 发私信、发图、发表情、登录态、会话列表 |

原 `douyin.mjs` 有 112 KB，拆开只是为了单个文件小一些；拆分时函数体没有改。
搜索、分享、评论、贴纸、状态文件、桥接本体（`bridge.mjs` 等）没有引入。

## fish-soul 的改动

- `browser.mjs`
  - `Browser` / `getBrowser` 增加 `extraArgs`（额外启动参数，例如 `--mute-audio`）；
  - `browserProcesses()` 除了 `msedge.exe` / `chrome.exe`，也按实际启动的 exe 名找残留进程（Brave、Vivaldi 等）；
  - 新增 `Browser.quit()`：通过 CDP `Browser.close` 真正关掉浏览器（连上的是已有实例时 `close()` 只断连接）。
  - 新增 `Browser.onEvent`：每个 CDP 事件先给上层看一眼（用来判断用户是不是自己把窗口 / 标签页关了）。
  - 新增 `Browser.reload()`：走 CDP `Page.reload` 刷新当前页面（抖音页面放久了会被浏览器睡掉 → 白屏，
    刷新一下就恢复）。不用 `location.reload()`：页面正在卸载时它会抛 "Execution context was destroyed"。
- `media.mjs`：`mergeMessages()` 末尾原来把已经放进结果的 API 消息又追加了一遍，
  会让窗口对比把旧消息当成新消息；改成只补没匹配上的更新消息。
- `douyin-dm.mjs`：`shapeResult()` 带上分享视频的 `shareAweme`（视频 id）。
- `douyin-dm.mjs`（#410）：`readDM()` 里接口路最多用一半有效预算（`apiBudgetDeadline`），
  「进门时就没预算」仍然拦住 DOM 路（#364 的契约不变）；
  DOM 路单独读到消息时，用「调用方钉住的会话 ID + 聊天区标题栏名字唯一」认回身份
  （`domOnlyConvId`，与发送路径同一套标准，撞名不认）——认不出仍然读失败、不入库。
  预算切分与归属判定在 `lib/channels/douyin-read-identity.js`（不在 vendor 目录里）。
- `douyin-panel.mjs`：新增后台模式（`parkWindow` / `showWindow` / `PARK_LEFT`）。`Browser` 对象上的 `windowMode()` 返回 `'background'` 时，
  `ensureWindowVisible` 不再把窗口恢复 / 拉回屏幕，而是停到屏幕外（被最小化的先置 normal 再停出去）；不设 `windowMode` 时行为和原来一样。
- 拆分带来的 import 调整（`sleep`、`hasInput` 移到公共位置）。

刷推荐页时读当前视频的做法参考了
[LockyBee/dsh-douyin-agent](https://github.com/LockyBee/dsh-douyin-agent)（MIT）的 `core.mjs`，代码是 fish-soul 自己写的（`lib/douyin-browse.js`）。
