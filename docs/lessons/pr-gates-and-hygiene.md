# PR 前置门槛与增量卫生

## fork PR 审查前置门槛（2026-11-30，#248 / #250）

曾有两个 fork PR 零测试零 CI 直闯人工审查（#248 改核心轮询、#250 起浏览器）。审 fork PR 前先跑 `node scripts/check-fork-pr-gate.mjs <PR 编号>`（CI `test.yml` 有同款步骤）：

- ① 非 fork PR 放行（同仓分支 CI 自动跑）。
- ② fork PR 必须已有 CI 结论（首次贡献者 workflow 须先批准，未批准 = 裸审）。
- ③ 改了 `lib/` 或 `scripts/` 必须带 `test/`。
- ④ 新增测试必须登记进 `package.json` 的 `test` 链。

可复用实现要点：

- 门槛自身须有测试（`test/check-fork-pr-gate.mjs` 覆盖放行 / 无 CI / CI 红 / 无测试 / 未登记 / 纯文档 / 只改 scripts）。
- 脚本导出纯函数供测试直 import（`check-rings` 模式）；Windows 上不要用无扩展名假 shell 脚本冒充 `gh`（`execFile` 不认）。
- 判「直接执行本文件」用 `import.meta.url` 比对 `process.argv[1]`，别比 basename（同名测试文件会误判）。

## PR 增量卫生（2026-11-30，#250）

由 `scripts/pr-diff-hygiene.mjs`（CI `test.yml` 同名步骤）对所有 PR 强制：

- **新增 schema 键必须有设置页入口**（`client*.js` 出现该键名）；存量不查，刻意内部键登记进 `SCHEMA_UI_ALLOWLIST` 并写理由。
- **禁夹带纯格式 hunk**：逐 hunk 去**所有空白（含换行）**比对两侧，全等 = 纯格式，字符多重集相等 = 疑似格式噪音（如 import 重排）。`git diff -w` 消不掉换行增删与标识符重排，不能替代。
