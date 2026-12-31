# 假对象测接线与可选链静默吞错（#219）

`_wire.mjs` 解决「上游没传参」；本条解决近亲问题：**测试手搓的假对象比真对象更像样**，盖住「方法根本不在真实依赖类上」。

## 病例（2026-12-02，#219）

- 代码写了 `this.bili?.recentKeywords?.() ?? []`。
- 测试塞了假对象 `{ recentKeywords: () => ['猫'] }`，四组断言全绿。
- 生产中 `lib/index.js` 传入 `ChatGateway` 的 `bili` 是 `lib/channels/bilibili.js` 的 `BiliChannel`（私信渠道），而 `recentKeywords` 在 `lib/browse.js` 的 `BiliBrowser` 上——生产恒为 `undefined` 且因 `?.` / `?? []` 零报错，最终由 `npm run typecheck`（`TS2339`）偶然抓出。

## 可复用原则

- **从外部对象取数据，测试必须用真对象或真存储**：把读 kv 抽成纯函数 `recentSearchKeywords(db)` 直接测真 kv（`setKv`），并覆盖非 JSON / 非数组 / null 项 / 空词等坏数据。
- **先看生产调用点再决定从哪取**：两个对象都叫「bili」，grep `new ChatGateway(...)` 构造函数调用点只需十秒。
- **警惕 `?.` + `?? []` 掩盖错配**：同一行同时承担「容错」与「吞掉拼错/错类」，别指望运行时日志发现。

## 工具防线

- `test/check-dep-methods.mjs`：静态校验 `DEP_FIELDS` 中登记依赖的可选链方法是否存在于真实类原型链。
- `tsconfig.check.json`：覆盖的文件清单以 [tsconfig.check.json](../../tsconfig.check.json) 为准，由 `test/check-tsconfig-ts-check.mjs` 保证与 `// @ts-check` 双向一致。
- `typescript` 固定 `7.1.2`（见 `package.json`），全仓 `scripts/check-no-undef.mjs` 已在 CI 启用。
