# AGENTS.md

> `dsh-fish-soul` 跨会话 / 跨 worktree 共享协作总则（入库版，仅含脱敏通用规则）。

## 0. 项目速查与路由

- **技术栈**：Node `>=22.5.0`（见 `package.json` `engines`；若当前 shell 的默认 `PATH` 里没有 Node，执行前自行加入）；零运行时依赖，双可选 peer `@deepseek-ai/dsh-tools` / `@deepseek-ai/schemastery`；宿主半边 `lib/index.js` + client 半边 `lib/client.js`（React external）；单 SQLite（WAL）。
- **核心目录**：`lib/`（宿主逻辑与面板分块）；`lib/channels/` 平台通道；`lib/channels/vendor/douyin-bridge/` 抖音 CDP 桥（vendor）；`test/` 纯 Node 零依赖测试；`scripts/` 检查与运维脚本；`wechat/` 微信适配。规模数字与闸门清单以 `docs/_stats.md` 为权威来源。
- **高频命令**：

```bash
npm run check:fast                   # 改完先跑：全部快速静态/契约闸门（清单见 scripts/check-gates.mjs，与 CI 快速闸一致）
node test/parallel.mjs 4 --changed   # 只跑受影响的套件（无法判定则退回全量）
node test/parallel.mjs 4             # 日常首选（与 CI 一致）：并行 4，默认排除真启 Chromium 的套件
npm test                             # 全量串跑（package.json test 链，仅发版前跑）
node test/<name>.mjs                 # 单套件
npm run typecheck                    # tsc -p tsconfig.check.json（覆盖清单见该文件）
node scripts/check-no-undef.mjs      # 全仓未定义标识符检查
```

- **真启 Chromium 的套件不进并行批** `[测试] test/check-chromium-suites.mjs` —— 唯一名单 `test/chromium-suites.json`，`parallel.mjs` 默认排除、CI 拆独立 job。
- **参照文件**：新增路由参照 `lib/routes.js`（如 `/bili/seen` 只读分页 + limit 钳制）；新增面板分块参照 `lib/client.douyin.js`；新增测试参照 `test/bili-panel-pagination.mjs`（真路由 + 真 SQLite）；新增设置页开关参照 `test/qq-mention-only-echo.mjs`（保存 → 回显 → 缺字段不冲掉）。
- **项目红线（Do Not）**：
  - 真实群名 / 昵称 / uid / sec_uid 不进仓库 `[测试] test/check-secrets.mjs`（探测脚本命中 `.gitignore` 通配，勿 `git add -f`）。
  - 只从 `main` 发版、不手动 push tag（改 `package.json` 走 PR 合入 `main`，由 CI 自动 tag/Release/npm）`[CI]`。
  - 本地交接文档 / `history/` / `.benchmark/` / `.alma-snapshots` 只留本机，勿 `git add -f`。
  - 永不执行 `git stash` / `git stash pop` 或改动他人已有 stash `[测试] test/check-no-stash-scripts.mjs`（拦截脚本调用）。
- **文档路由（按需读取）**：
  - 入库必有：`docs/_stats.md`（规模/闸门数字）、`docs/engineering-lessons.md`（索引 → `docs/lessons/` 单主题经验）、`docs/ui-design-guide.md` 与 `DESIGN.md`（面板 UI）、`README.md`（公开能力与安全边界）。
  - 仅本机可选（`.gitignore`，新 worktree 默认不存在）：`PROJECT_INDEX.md`、`docs/handoff.md`、`docs/runbook.md`、`docs/architecture.md`、`docs/decisions/`、`docs/risks.md`、`history/`、`scripts/verify-pr.mjs`。若存在则按任务局部读取；缺失时勿报异常或自行创建占位空文件。

## 1. 按需检索

- 禁止默认全量遍历或整篇载入文档，尤其是 `CHANGELOG.md` 与本机 `history/`。
- 先定位文件与关键词（grep），再按行范围局部读；搜索无结果时合理扩大范围，不把「未命中」当作「不存在」。
- 若当前仓库位于更大的多项目工作区内，只改本插件时仅读本层文档；跨组件任务再向上层确认规则。

## 2. 修改与验证

- **动手前先查**：`git status --short` + `git branch --show-current` + `git worktree list`。
  - 本仓库常有多 worktree 并行，`main` 通常由主仓库持有，其他 worktree 直接 `git checkout main` 会失败。临时 worktree 完成后 `git checkout --detach <sha>` 脱离；删分支前先确认未被其他 worktree 检出。
  - 若 `git status` 出现来源不明的改动，先停下确认，不覆盖他人工作。
- **提交身份**：使用仓库 `git config`，不加 `-c user.name=` / `-c user.email=` 覆盖 `[CI] test/check-commit-author.mjs`。
- **完成定义 = 附验证证据**：
  - 逻辑改动：`npm run check:fast` + 相关套件；修复类改动做红绿验证 `[工具] scripts/red-verify.mjs`。
  - 界面改动：截图或复现步骤；`client-lint` / `client-syntax` 已在 `npm run check:fast` 中执行 `[CI]`。
  - CLI/脚本：实际运行输出。
- 无法验证时标 `[未验证]` 并写明原因，不把「未跑」写成「已通过」。
- 搬代码 / 加参数 / 接依赖时，须补「A 真的经过 B」的接线测试 `[测试] test/_wire.mjs`（边界见 `docs/lessons/wire-testing.md` 与 `docs/lessons/fake-object-wiring.md`）。
- 渠道枚举统一复用 `lib/gateway-util.js` `[测试] test/check-channel-enum.mjs`；路径包含判断统一复用 `lib/path-guard.js` `[测试] test/check-path-prefix.mjs`；新增导出测试闸 `[CI] scripts/new-export-gate.mjs`。
- 不通过禁用 lint、跳过测试或放宽断言让检查通过 `[CI] test/check-test-integrity.mjs`；合并前可跑 `node scripts/check-unreleased.mjs` 核对未合分支。
- 破坏性操作（数据丢失 / 真实外发 / 真实库写入）先确认再执行；代码改动走单关注点 PR，经独立审查后在本地合入。

## 3. 文档、纠正与交接

- 路径、命令或架构边界变化时更新对应权威文档，删除失效内容；未实质变化不机械更新时间戳。
- 工程经验优先按主题写进 `docs/lessons/`（单篇约 50 行以内、无 frontmatter）并在 `docs/engineering-lessons.md` 补链接；实时交接状态、本机路径、运行端口/PID、真实群号等只记在本机忽略文档中，不入库。
- 重复纠错按顺序处理：设计防错 → 静态/测试/CI 自动拦截 → Agent 自行验证 → 最后才写入本文。前两项先提建议，不擅自重构。
- 已被工具保证的文字规则应删减或缩为一句引用，保持本文简短。

## 4. 表达与注释

- 用层级、表格、列表直接陈述事实，删除过渡废话；不省略必要上下文、安全提示或可访问性信息。
- 面板样式沿用 `lib/panel.css` 约定，避免堆砌说明小字。
- 注释解释「为什么」（业务原因、上游限制），不写 `// temporary` / `// hack` 借口式注释；空 `catch` 必须写理由 `[测试] test/check-silent-catch.mjs`。

## 5. 事实纪律

- 本插件涉及登录态、风控与外部运行时，「已合入 main」≠「线上可用」；状态明确区分 `[已修改]` / `[已验证]` / `[未验证]`。
- 报告运行状态前现查端口与进程，不引用旧快照。
- 入库内容一律遵守脱敏硬约束（无真实群名、昵称、uid、sec_uid、本机私有路径或凭据）。
