# 自动化合并与边界审计教训（2026-12-22）

背景：PR #444 / #454 / #472 / #475 / #478，在零人工 review 的自动合并流中仅靠局部单测绿灯不足以守住安全与可维护性。当轮双仓审计确认零恶意/后门代码，并固化以下 5 条：

- **渠道与外置平台复用单一判据 + 真实接线测试（PR #478）**：禁止各模块散落手写 `qq-group` / `douyin-group` 枚举或漏掉 `SOURCE_*`（漏 `SOURCE_EXT` 曾将陌生人覆盖为 `user:master`，漏 `ext-group` 导致隐私与模型路由失真）。
  - 统一复用 `lib/gateway-util.js`：`SESSION_CHANNELS` / `CHANNEL_ID_RE` / `isGroupChannelId` / `isGroupSessionChannel` / `sessionChannelOf` / `groupOwnerOf`（已由 `test/check-channel-enum.mjs` 拦截）。
  - 外置平台测试不得只 mock `gw`，至少一条打穿真实 `index.js` 与 `ChatGateway`。
- **跨平台 `masterQqUin` 先限定平台**：各平台 uid 命名空间独立，非 QQ 通道禁直接与 `masterQqUin` 比对；外置平台群聊消息即使带 `isMaster: true` 也不得触发主人命令。
- **发版 PR 纯度（PR #454 / #472 / #475）**：严禁夹带功能、重构或门禁改动；仅允许版本号、`CHANGELOG.md`、`README` 与自动生成的统计文档（已由 `scripts/pr-diff-hygiene.mjs` Rule C 拦截）。
- **新增门禁须自证「在 CI 真会红」（PR #444）**：
  - `tsconfig.check.json` 与 `// @ts-check` 双向一致（`test/check-tsconfig-ts-check.mjs`）。
  - 静态门禁统一复用 `test/_js-scan.mjs` 单遍词法剥离器（避免行注释含 `/*` 吞代码），同步覆盖 `lib/`（含子目录）与 `wechat/`，并聚合进 `npm run check:fast` 与 CI 快速闸。
- **外部边界入口自带负向测试**：网络下载、本地路径、子进程、安装器或上游重定向须覆盖 SSRF、symlink/junction 逃逸、TOCTOU、超时结果未知与无权调用（`sameOrigin`）。定时巡检脚本还要查历史执行结果，只看启用状态会漏掉连续超时失败。
