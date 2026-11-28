# 项目规模与闸门（自动生成，别手改）

> 由 `node scripts/gen-docs-stats.mjs` 生成。这个文件是**数字的权威来源**：
> 其他文档要写套件数、文件数时引用这里，别各写各的 —— 2026-11-28 核实发现
> AGENTS.md / PROJECT_INDEX.md / runbook.md 三处写的套件数**互不相同且全都过时**。

| 项 | 值 |
|---|---|
| 版本 | 0.19.9 |
| Node engines | >=22.5.0 |
| 运行时依赖 | 零依赖 |
| peer 依赖 | @deepseek-ai/dsh-tools / @deepseek-ai/schemastery |
| `lib/` 文件数 | 111 |
| `test/` 磁盘 `.mjs` | 245 |
| 真套件数 | **233**（全部登记在 test 链：233 条） |
| 非套件辅助脚本 | 12（smoke 子套件 / 并行器 / `_wire` / `_tmp` / bench） |
| 真启 Chromium、必须单跑 | 4：`douyin-browser` / `douyin-music` / `douyin-video-driver` / `douyin-wave12-fixes` |
| 日常命令跑的套件数 | 229（= 真套件 − Chromium 批） |
| HEAD | `4969c27` |

## 机械约束闸

这些是**已经由工具保证**的规则，文字文档只需引用、不必重复描述：

- `node test/check-test-chain.mjs` —— 新增套件必须在 test 链里登记
- `node test/check-route-guard.mjs` —— 写操作路由必须有 sameOrigin 校验
- `node test/check-client-imports.mjs` —— client 分块不能 import 宿主侧模块
- `node test/check-release-version.mjs` —— package.json / README / CHANGELOG 版本号一致
- `node test/check-secrets.mjs` —— 真实群名 / 昵称 / uid 不进仓库
- `node test/check-docs-freshness.mjs` —— docs/handoff.md 首标题跟得上当前版本
- `node test/check-chromium-suites.mjs` —— Chromium 套件名单与 CI 一致
