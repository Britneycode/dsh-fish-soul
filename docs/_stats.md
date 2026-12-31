# 项目规模与闸门（自动生成，别手改）

> 由 `node scripts/gen-docs-stats.mjs` 生成。这个文件是**数字的权威来源**：
> 其他文档要写套件数、文件数时引用这里，别各写各的 —— 2026-11-28 核实发现
> AGENTS.md / PROJECT_INDEX.md / runbook.md 三处写的套件数**互不相同且全都过时**。

| 项 | 值 |
|---|---|
| 版本 | 0.20.17 |
| Node engines | >=22.5.0 |
| 运行时依赖 | 零依赖 |
| peer 依赖 | @deepseek-ai/dsh-tools / @deepseek-ai/schemastery |
| `lib/` 文件数 | 164 |
| `test/` 磁盘 `.mjs` | 430 |
| 真套件数 | **414**（全部登记在 test 链：414 条） |
| 非套件辅助脚本 | 16（smoke 子套件 / 并行器 / `_wire` / `_tmp` / bench） |
| 真启 Chromium、必须单跑 | 5：`douyin-browser` / `douyin-music` / `douyin-video-driver` / `douyin-wave12-fixes` / `douyin-ax-button` |
| 日常命令跑的套件数 | 409（= 真套件 − skip 正则命中的套件） |
| HEAD | `4f2bd19` |

## 机械约束闸

这些是**已经由工具保证**的规则，文字文档只需引用、不必重复描述：

- `node test/check-bridge-versions.mjs` —— 静态检查：注入页面的桥源码变了，版本号必须 +1，基线必须同步
- `node test/check-channel-enum.mjs` —— 静态检查：禁止在业务模块散落手写多平台群聊枚举或通道推导，统一复用 lib/gateway-util.js 单一判据（PR #478 教训）
- `node test/check-chromium-suites.mjs` —— Chromium 套件名单三处一致 —— test/chromium-suites.json 是唯一来源
- `node test/check-ci-workflow-invariants.mjs` —— CI 工作流三条不变量 —— 都是「改的时候觉得对、跑起来才发现错」的地方
- `node test/check-client-imports.mjs` —— 静态检查：client 半边（client.js）不能 import 宿主侧模块
- `node test/check-commit-author-rule.mjs` —— 提交作者检查器（test/check-commit-author.mjs）的测试
- `node test/check-commit-author-wire.mjs` —— test/check-commit-author.mjs 的接线测试：这个闸门必须真的接进 test 链和 CI
- `node test/check-commit-author.mjs` —— 静态检查：提交作者必须是仓库认可的账号
- `node test/check-dep-methods.mjs` —— 依赖方法契约闸 —— this.<dep>?.<method>() 里的方法不在真实依赖类上时，?. 会静默吞成 undefined
- `node test/check-docs-freshness.mjs` —— 交接文档跟得上版本吗 —— docs/handoff.md 顶部那段必须提到当前版本号
- `node test/check-docs-version-refs-rule.mjs` —— 文档版本引用检查器（test/check-docs-version-refs.mjs）的测试
- `node test/check-docs-version-refs-wire.mjs` —— test/check-docs-version-refs.mjs 的接线测试：闸门必须真的被跑，且扫的目录对
- `node test/check-docs-version-refs.mjs` —— 静态检查：文档里「当前版本 / 回滚点」这类指向最新版的版本号必须与 package.json 一致
- `node test/check-file-size-budget-rule.mjs` —— 行数预算检查器（test/check-file-size-budget.mjs）的测试
- `node test/check-file-size-budget.mjs` —— 文件行数预算 —— 「一个文件不要长到没人能一眼看懂」的机械版本
- `node test/check-fork-pr-gate.mjs` —— fork PR 审查门槛（scripts/check-fork-pr-gate.mjs 的 gateDecision 纯函数）
- `node test/check-import-cycles.mjs` —— 循环依赖检查 —— lib 内部模块的 import 图不能有环
- `node test/check-no-stash-scripts.mjs` —— 静态检查：仓库里的脚本不能调用 git stash
- `node test/check-no-undef-client.mjs` —— client.js 是浏览器面板，拼错的名字只会在真宿主里变成 ReferenceError；因此必须走与仓库 no-undef 完全相同的 CLI，而不是另写一套近似规则
- `node test/check-package-json-format.mjs` —— package.json 的格式必须逐字节等于「JSON 解析后再序列化」的结果
- `node test/check-path-prefix.mjs` —— 静态检查 + 契约测试：禁止在 lib/ 里手写 + sep / startsWith(...sep) 路径前缀包含判断，统一复用 lib/path-guard.js 的 isInside / remapPathPrefix（PR #527
- `node test/check-pr-hygiene.mjs` —— PR 增量卫生（scripts/pr-diff-hygiene.mjs）
- `node test/check-release-version.mjs` —— 静态检查：发版三处版本号必须一致 —— package.json / CHANGELOG.md / README.md
- `node test/check-rings.mjs` —— 发版四环校验（scripts/check-rings.mjs）
- `node test/check-route-guard.mjs` —— 静态检查：写操作路由（POST/PUT/DELETE/PATCH）必须有 sameOrigin 校验
- `node test/check-schemastery-contract-rule.mjs` —— Schemastery 契约检查器（test/check-schemastery-contract.mjs）的单元测试
- `node test/check-schemastery-contract.mjs` —— 宿主 @deepseek-ai/schemastery 契约检查，防 z.record 等 Zod 幻觉方法与测试假桩污染
- `node test/check-secrets-nickname.mjs` —— 昵称扫描器的切分/粘连回归测试
- `node test/check-secrets.mjs` —— 静态检查：真实身份标识符（QQ 号 / 抖音 uid / B站 uid）不进仓库
- `node test/check-silent-catch-rule.mjs` —— 静默吞异常检查器（test/check-silent-catch.mjs）的测试
- `node test/check-silent-catch.mjs` —— 静默吞异常检查 —— 空 catch 必须写明「为什么可以忽略」
- `node test/check-suite-count-rule.mjs` —— 套件数漂移闸（test/check-suite-count.mjs）的测试
- `node test/check-suite-count.mjs` —— 套件数漂移闸 —— docs/runbook.md 里写的「跑多少个套件」必须与 package.json test 链一致
- `node test/check-test-chain.mjs` —— 自指检查：test/ 下的每个 .mjs 套件都必须在 package.json 的 test 脚本里
- `node test/check-test-integrity-rule.mjs` —— 测试完整性闸（test/check-test-integrity.mjs）的测试
- `node test/check-test-integrity.mjs` —— 测试完整性闸 —— PR 的 test/.mjs 增量里不许「把测试改成不会红」
- `node test/check-tsconfig-ts-check.mjs` —— 静态检查：tsconfig.check.json 与 // @ts-check 双向一致
- `node test/check-unhandled-void.mjs` —— 裸 void 与无兜底 async 定时器静态闸 —— void this.foo() 与 setTimeout/setInterval(async () => ...)不自己 catch，错误会变成 unhandledRejection
