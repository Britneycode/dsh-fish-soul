# 平台插件前端 UI 设计与接入指南

`dsh-fish-soul` 的前端面板遵循暖纸陶红配色的克制多角色语义体系与 Tip 010 纯透液态玻璃规则，运行在 DeepSeek Harness（以下简称 DSH）的设置页弹窗（`.fs.fs-settings`）和独立主工作台（`.fs-page-shell > .fs-page-scroll > .fs.fs-standalone`）两个插槽中。

本文面向两类平台插件作者：

- **声明式接入（路线 A，推荐）**：外置 `fish-platform` 插件不写前端代码，只注册适配器与 `configFields`，由 `dsh-fish-soul` 的 [client.platform-plugin.js](../lib/client.platform-plugin.js) 自动渲染同款通道页。
- **自定义前端页面（路线 B）**：需要扫码登录、截图控制、复杂列表或独立工作台的仓内新平台分块与独立 DSH 插件，复用本文的颜色令牌、排版刻度、控件契约和交互规范。

英文版视觉语义规范见 [DESIGN.md](../DESIGN.md)；两者如有数值差异，以 [lib/panel.css](../lib/panel.css) 和 [lib/client.js](../lib/client.js) 实代码为准。

## 1. 选型路径

| 你的场景 | 选用路线 | 需要维护的前端文件 |
|---|---|---|
| 外置平台插件，只需要接入开关、文本、密钥、多行列表和「重新连接」 | 路线 A（声明式） | 无，只实现适配器字段和方法 |
| 给 `dsh-fish-soul` 提 PR 新增内置平台，或需要定制卡片、扫码、分页、截图区 | 路线 B-1（仓内分块） | `lib/client.<platform>.js` 与对应路由及测试 |
| 独立的 DSH 插件，希望自己的设置页或主面板和 `dsh-fish-soul` 保持一致 | 路线 B-2（独立插件） | 自有客户端文件，拷贝第 7.3 节最小 CSS 令牌子集并改用自有前缀 |

## 2. 视觉氛围与色彩系统

界面采用均衡密度（6/10）、克制结构变化（4/10）、流畅 CSS 与 Web Animations API 动效（6/10）。主操作按钮、开关、品牌导航、图表和状态各自承担固定颜色角色，不把整页染成单一蓝色。

主题极性自动跟随宿主：无宿主主题属性时默认深色，宿主解析出浅色模式时命中 `html[data-ds-theme-source] body:not([data-ds-dark-theme])`。

### 2.1 深色模式令牌（默认）

所有令牌定义在 [lib/panel.css](../lib/panel.css) 的 `:is(.fs,.fs-page-shell)` 作用域内。

| 角色名 | CSS 变量 | 精确值 | 用途 |
|---|---|---|---|
| 墨纸画布 | `--bg-window` | `#151412` | 独立主工作台外层背景（`.fs-page-shell`） |
| 暖炭侧栏 | `--bg-sidebar` | `#1b1917` | 面板主框架、吸顶头底色、代码块与聊天底色 |
| 炉炭卡片 | `--bg-surface` | `#22201d` | 普通分组卡片（`.fs-group`）、引导卡和降级实色面 |
| 抬升页板 | `--fs-surface-elevated` | `#292622` | 展开的人格卡、低透明模式下的弹窗与气泡提示 |
| 浓缩槽底 | `--bg-control` | `#171513` | 输入框、数字框、下拉触发器、分段控件轨道 |
| 暖棉主字 | `--fg-primary` | `#f2eee7` | 标题、标签、输入值、激活态数值 |
| 沙灰次字 | `--fg-secondary` | `#aba498` | 静息页签、内联 `hint`、单位、诊断正文 |
| 风化石字 | `--fg-tertiary` | `#8e867a` | 分组标题、元信息、占位符、图表刻度、空闲状态点 |
| 暖象牙主操作 | `--accent` | `#efeae1` | 主按钮底色、进度条填充、选中柱条；悬停 `#ffffff`（`--accent-hover`），反色字 `#161513`（`--fg-on-accent`） |
| 暖鲤陶红 | `--fs-micro-accent` | `#e07e5c` | 品牌鱼标、一级激活导航下划线与图标、`:focus-visible` 焦点环、info Toast 圆点 |
| 松绿开关 | `--fs-switch-on` | `#46ac82` | 开启态 Switch 轨道；滑块 `#ffffff`（`--fs-switch-thumb-on`） |
| 羊皮气泡 | `--fs-bubble-me-bg` | `#2e2b26` | 示例对话与问客服里我方气泡底色 |
| 暖象牙细线 | `--border-hairline` | `rgba(244,238,228,.08)` | `1px` 行分隔与卡片描边（别名 `--fs-line`） |
| 暖象牙强线 | `--border-subtle` | `rgba(244,238,228,.145)` | 输入框描边、外框描边与强分隔（别名 `--fs-line-strong`） |
| 交互态强边 | `--fs-border-interactive` | `rgba(244,238,228,.24)` | 按钮/输入框/下拉悬停描边、激活分段/页签边线与静息开关轮廓 |
| 中性交互态 | `--bg-hover` / `--bg-active` | `rgba(244,238,228,.055)` / `rgba(244,238,228,.095)` | 悬停、按下背景以及 info 标签底色 |
| 语义成功 | `--status-success` | `#4cb387` | 已连接圆点、已完成引导项 |
| 语义警告 | `--status-warn` | `#dda34f` | 索引过期、配额警告、待核实提醒 |
| 语义错误 | `--status-error` | `#df685d` | 报错、失败柱条、更新红点、文字型危险按钮 |
| 危险确认实底 | `--fs-danger-fill` | `#b83c32` | 不可逆删除或重置确认按钮实底（配 `#ffffff` 字） |

### 2.2 浅色模式令牌（宿主主题覆盖）

| 角色名 | CSS 变量 | 精确值 | 用途 |
|---|---|---|---|
| 画廊白画布 | `--bg-window` | `#ffffff` | 独立主工作台外层背景 |
| 中性灰框架 | `--bg-sidebar` | `#f6f6f7` | 面板外框、吸顶头底色、代码块底色 |
| 纯白卡片 | `--bg-surface` | `#ffffff` | 分组卡片与分段控件滑块 |
| 冷石槽底 | `--bg-control` | `#f1f2f4` | 输入框、数字框、下拉触发器、分段控件轨道 |
| 碳墨主字 | `--fg-primary` | `#1a1a1c` | 标题、主标签、激活态数值 |
| 石墨次字 | `--fg-secondary` | `#555558` | 静息页签、内联 `hint`、单位与说明 |
| 灰烬辅字 | `--fg-tertiary` | `#6e6e73` | 分组标题、元信息、占位符与图表刻度 |
| 雕塑墨主操作 | `--accent` | `#22201d` | 主按钮底色（悬停 `#12110f`）、进度条填充、反色字 `#ffffff` |
| 陶红印记 | `--fs-micro-accent` | `#b0492c` | 品牌图标、一级激活导航下划线与图标、焦点环 |
| 林松开关 | `--fs-switch-on` | `#2f8a64` | 开启态 Switch 轨道；滑块 `#ffffff` |
| 轻雾气泡 | `--fs-bubble-me-bg` | `#eef0f3` | 我方对话气泡底色 |
| 中性细线 | `--border-hairline` | `rgba(0,0,0,.075)` | `1px` 行分隔与卡片描边（别名 `--fs-line`） |
| 中性强线 | `--border-subtle` | `rgba(0,0,0,.135)` | 输入框与外框描边（别名 `--fs-line-strong`） |
| 交互态强边 | `--fs-border-interactive` | `rgba(0,0,0,.22)` | 悬停描边、激活分段/页签边线与静息开关轮廓 |
| 中性交互态 | `--bg-hover` / `--bg-active` | `rgba(0,0,0,.042)` / `rgba(0,0,0,.078)` | 悬停、按下与中性标签底色 |
| 语义状态色 | `--status-success` / `--status-warn` / `--status-error` | `#237352` / `#8f5a10` / `#b3382e` | 成功、警告、错误（浅色下 `--fs-danger-fill` 复用 `--status-error`） |

### 2.3 宿主原语桥接变量（15 个）

使用 `@deepseek-ai/dsh-client-ui-primitives` 时，必须在作用域根上完整保留这 15 个 `--dsw-alias-*` 映射，否则宿主按钮、输入框或标签会与插件底色脱节：

```css
--dsw-alias-bg-module-platform:var(--bg-window);
--dsw-alias-bg-layer-1:var(--bg-surface);
--dsw-alias-bg-layer-3:var(--bg-control);
--dsw-alias-border-l2:var(--border-hairline);
--dsw-alias-border-l3:var(--border-subtle);
--dsw-alias-state-business-primary:var(--accent);
--dsw-alias-button-primary-fill:var(--accent);
--dsw-alias-label-primary-inverted:var(--fg-on-accent);
--dsw-alias-label-primary:var(--fg-primary);
--dsw-alias-label-secondary:var(--fg-secondary);
--dsw-alias-label-tertiary:var(--fg-tertiary);
--dsw-alias-interactive-bg-hover:var(--bg-hover);
--dsw-alias-state-success-primary:var(--status-success);
--dsw-alias-state-warn-primary:var(--status-warn);
--dsw-alias-state-error-primary:var(--status-error);
```

### 2.4 液态玻璃使用边界

Tip 010 纯透液态玻璃（`url(#fs-lg-*)`）只用在 **5 个首屏总览块**（`.fs-life-overview`、`.fs-usage-kpis`、`.fs-usage-daily`、`.fs-person-hero`、`.fs-persona-hero`）和**吸顶导航**（`.fs-side::before`）。`LiquidGlassFilters` 生成 **2 张**半分辨率、象限对称、LUT 加速的 PNG 位移贴图（`#fs-lg-card`：`190×70`、圆角 `7px`、边带 `12px`、scale `24`；`#fs-lg-bar`：`380×43`、圆角 `7px`、边带 `14px`、scale `28`；已移除 `#fs-lg-pill`），经 `requestAnimationFrame` 延迟到首帧后挂载，在 `prefers-reduced-transparency: reduce` 下完全跳过；每个 SVG 滤镜改用单通道 `feImage` + `feDisplacementMap`（取代 3 通道 RGB 色散拆分）。

浮动弹层不做嵌套 SVG 位移：`.fs-toast` 和 `.fs-tip-pop` 使用纯 CSS 磨砂玻璃（`blur(6px) saturate(165%)` / `blur(8px) saturate(165%)`）；`.fs-qj-backdrop` 与 `.fs-confirm-backdrop` 负责弹窗视口模糊（`blur(6px)`），而 `.fs-qj-dialog`、`.fs-confirm-dialog` 和 `.fs-tab-ind` 依赖自身磨砂/着色表面与边缘高光，不再叠加冗余的嵌套 `backdrop-filter`。普通设置卡片（`.fs-group`）保持实色 `--bg-surface`。

在 `html.fs-lg-url` 就绪时，`url(#fs-lg-*)` 滤镜必须排在 `blur(...) saturate(...) brightness(...)` 之后，以便 Chromium 在一次 pass 内合成。`@media (prefers-reduced-transparency: reduce)` 会自动撤掉 `backdrop-filter` 和环境光渐变，回落到实色表面。

## 3. 间距、排版与圆角刻度

### 3.1 4/8pt 间距与控件高度令牌

所有 `padding`、`margin`、`gap` 均取自 `:is(.fs,.fs-page-shell)` 上的 4/8pt 阶梯令牌（仅极紧凑的轨道内隙保留 `2px` / `1.5px`）：

- 间距：`--fs-space-1: 4px`、`--fs-space-2: 8px`、`--fs-space-3: 12px`、`--fs-space-4: 16px`、`--fs-space-6: 24px`、`--fs-space-8: 32px`、`--fs-space-12: 48px`。
- 行内控件高度：`--fs-ctl-sm: 28px`（顶栏 `.fs-tab`、`.fs-qj-trigger`、`.fs-guide-btn`），`--fs-ctl-md: 32px`（`.fs-btn`、`.fs-input`、`.fs-native-input`、`.fs-number`、`.fs-select-trigger`、`.fs-seg` 外框）。

### 3.2 字体与字号（4 阶 × 4pt 行高）

UI 正文继承宿主无衬线字体栈（`.fs` 上 `font-size: var(--fs-text-body); line-height: var(--fs-lh-body); -webkit-font-smoothing: antialiased`）。代码、日志、键帽与 ID 使用 `--fs-mono`（`"JetBrains Mono", SFMono-Regular, ui-monospace, Menlo, Consolas, "Liberation Mono", monospace`）。

| 元素 | 令牌 / 字号行高 | 字重 / 字距 | 代表类 |
|---|---|---|---|
| 主标题 / KPI 主值 | `--fs-text-title / --fs-lh-title`（`16px / 24px`） | `600`，`-0.02em` | `.fs-main-title`、`.fs-usage-kpi-val`、`.fs-now-title`、`.fs-person-hero-name`、`.fs-confirm-title`、`.fs-md-h1` |
| 正文、品牌字标、行标题、输入值 | `--fs-text-body / --fs-lh-body`（`13px / 20px`） | `400` 至 `600` | `.fs`、`.fs-brand`、`.fs-row-label`、`.fs-input`、`.fs-tab`、`.fs-seg-btn`、`.fs-empty-title` |
| 单行次级信息、分组标题、按钮 | `--fs-text-sub / --fs-lh-sub`（`12px / 16px`） | `400` 至 `600` | `.fs-group-head`（`600`）、`.fs-btn`、`.fs-unit`、`.fs-row-meta`、`.fs-fold-head`、`.fs-fold-meta`、`.fs-diag-time`、`.fs-toast` |
| 多行说明、提示、气泡与报告 | `--fs-text-sub / --fs-lh-prose`（`12px / 20px`） | `400` | `.fs-row-desc`、`.fs-row-hint`、`.fs-tip-pop`、`.fs-item-sub`、`.fs-prompt-desc`、`.fs-step-body`、`.fs-report`、`.fs-md-code` |
| 徽标、图表刻度、键帽 | `--fs-text-micro / --fs-lh-micro`（`11px / 16px`；键帽/撤销按钮行高 `1`） | `400` 至 `600` | `.fs-tag`、`.fs-usage-kpi-label`、`.fs-usage-col-lbl`、`.fs-usage-axis`、`.fs-usage-peak`、`.fs-kbd`、`.fs-qj-section` |

中文排版强制规则：

- `.fs` 根容器开启 `line-break: strict`、`text-autospace: normal`、`text-spacing-trim: trim-start` 和 `font-variant-numeric: tabular-nums`。
- 在 `input`、`textarea`、`pre`、`code`、`.fs-report`、`.fs-kbd`、`.fs-qj-input` 上重置为 `text-autospace: no-autospace; text-spacing-trim: normal`，避免干扰路径、命令和数字输入。
- 短标题用 `text-wrap: balance`；短提示、说明、通知与气泡（`.fs-row-desc`、`.fs-row-hint`、`.fs-notice`、`.fs-tip-pop`、`.fs-step-body` 等）用 `text-wrap: pretty`；高频重复列表正文（`.fs-mem-body`、`.fs-read-text`、`.fs-task-prompt`、`.fs-diary-body`、`.fs-item-sub`）使用常规换行。
- 重复卡片/列表项添加 `contain: layout style paint; overflow-clip-margin: 4px`；`.fs-pane .fs-group`、`.fs-list`、`.fs-steps` 仅设 `contain: style`，避免困住 `position: fixed` 弹窗或裁剪溢出的气泡提示。
- 禁止使用 `Inter` 或通用衬线体（`Times New Roman`、`Georgia`、`Garamond`）。

### 3.3 同心圆角（5 阶令牌）

嵌套容器遵循 `r = R - p` 的递减圆角：

| 令牌 | 圆角 | 代表类 |
|---|---|---|
| `--fs-radius-lg` | `16px` | `.fs`、`.fs-side`、`.fs-standalone .fs-side`、`.fs-settings .fs-side` |
| `--fs-radius-md` | `12px` | `.fs-pane .fs-group`、`.fs-fold`、`.fs-onboarding`、`.fs-usage-kpis`、`.fs-usage-daily`、`.fs-person-hero`、`.fs-persona-hero`、`.fs-schedule`、`.fs-persona-card`、`.fs-task-card`、`.fs-dock`、`.fs-sticker`、`.fs-qj-dialog`、`.fs-confirm-dialog`、`.fs-qr img` |
| `--fs-radius-sm` | `8px` | `.fs-btn`、`.fs-tab`、`.fs-input`、`.fs-number`、`.fs-select-trigger`、`.fs-seg`、`.fs-notice`、`.fs-step`、`.fs-shot`、`.fs-qj-trigger`、`.fs-guide-btn`、`.fs-report`、`.fs-md-code`（内部 `.fs-seg-ind`/`.fs-seg-btn` 用 `calc(var(--fs-radius-sm) - 2px)` = `6px` 保持同心） |
| `--fs-radius-xs` | `4px` | `.fs-icon-btn`、`.fs-kbd`、`.fs-number-steps button`、`.fs-usage-bar`、`.fs-skel-line`、`.fs-md-inline-code`、`.fs-bubble` 尾角 |
| `--fs-radius-pill` | `999px` / `50%` | `.fs-switch`、`.fs-tag`、`.fs-pill`、`.fs-tab-ind`、`.fs-group-ind`、`.fs-track`、`.fs-toast`、`.fs-dot`、头像 |

已移除 `@supports (corner-shape: superellipse(1.25))`（该规则会让 Chromium 脱离 `SkRRect` 快路径退回 CPU `SkPath` 细分）；矩形外壳与控件直接使用上述 5 阶同心 `border-radius` 令牌走硬件快路径，胶囊和圆点保持圆形。

## 4. 布局、响应式与动效

### 4.1 布局骨架与吸顶导航

- 外层 `.fs-host` 声明 `container-type: inline-size`。全部窄屏覆盖合并在唯一的 `@container (max-width:720px)` 块内，不依赖视口媒体查询，确保设置页弹窗变窄时也能正确折叠。
- 宽容器下工作台最大宽度 `1180px`（`.fs` 直接使用纯净 `--bg-sidebar` 底色，不叠多余径向光晕），主内容列 `.fs-main` 居中且 `max-width: 800px`、内边距 `24px 32px 32px`、分组卡片间 `.fs-pane` 的 `gap` 为 `16px`。`.fs-main-head` 去掉底边线与冗余面包屑（已移除 `.fs-crumb-group`、`.fs-crumb-sep`、`.fs-tab-key`），让 `16px / 24px` 主标题直接清晰立住。
- 顶部双层吸顶导航 `.fs-side`（`position: sticky; top: 0; z-index: 4`）：
  - 一级分组行 `.fs-group-row`（宽 `48px` / 窄 `44px`）：六大分组 `记忆 / 角色 / 日常 / 平台 / 模型 / 系统` + 陶红下划线滑动指示器 + 右侧同款兄弟触发器 `.fs-qj-trigger`（`⌘K` / `Ctrl K`）与 `.fs-guide-btn`（`28px` 高，`8px` 圆角）。
  - 二级页签行 `.fs-subnav-row`（宽 `44px` / 窄 `40px`）：横向单行胶囊页签，带高对比磨砂滑块（`.fs-tab-ind`，无嵌套 `backdrop-filter`）；支持滚动边缘渐隐遮罩（`animation-timeline: scroll(self inline)`）。
- `useSlidingIndicator` 在绘制后缓存按钮几何信息（缓存切换零强制回流，被动 `scroll` 监听）；`FishSoulSection` 仅在确实滚离顶部（`scrollTop > 0`）时复位 `.fs-page-scroll`。
- 窄容器（`<= 720px`）下：文本输入框、下拉触发器、分段控件所在的 `.fs-row` 自动转为纵向堆叠，标题占满宽度、控件左对齐；`.fs-tip-pop` 改为相对行宽展开避免溢出；快速跳转和「使用引导」隐藏文字与键帽只留图标。
- 浮层（`QuickJump`、`useConfirm`）必须挂在 `.fs` 根层级（`z-index: 1050` / `1060`），不要放进 `.fs-side`（`z-index: 4`）内部以免被层叠上下文锁住。

### 4.2 动效与无障碍

- 语义缓动变量：`--fs-ease-out`（`cubic-bezier(.22,1,.36,1)`，入场和悬停）、`--fs-ease-in`（`cubic-bezier(.42,0,1,1)`，退场）、`--fs-ease-in-out`（`cubic-bezier(.42,0,.58,1)`，同屏滑动指示器）、`--fs-ease-spring-sm`（`cubic-bezier(.2,1.38,.35,1)`，开关滑块与弹窗弹性入场）。
- 时长变量：`--fs-dur-fast`（`150ms`）、`--fs-dur-base`（`220ms`）、`--fs-dur-slow`（`280ms`）。
- 展开后的折叠区必须允许悬浮提示溢出：`.fs-fold[open]`、`.fs-step[open]` 及对应 `::details-content` 设 `overflow: visible`，避免最后一行气泡提示被裁剪。`.fs-fold[open] > .fs-fold-body` 与 `.fs-step[open] > .fs-step-body` 使用纯合成层动画 `fs-reveal-in`（`opacity` + `translate3d`），取代会触发布局重算的 `interpolate-size: allow-keywords` / `block-size` 过渡与逐项 `li` 错峰。
- 骨架屏 `.fs-skel-card::after` 对每张卡片渲染单层 GPU 合成的 `transform: translate3d` 扫光动画（零主线程重绘），取代逐条 `background-position` 动画。
- 焦点环统一为 `2px solid var(--fs-micro-accent)`（滚动条内的页签和分段按钮用 `outline-offset: -2px`）。
- 全局快捷键：不在输入框和弹窗内时，`Cmd/Ctrl+K` 打开快速跳转、`/` 聚焦当前页首个可见搜索框、`Cmd/Ctrl+Z` 触发最新 Toast 的撤销动作。
- `@media (prefers-reduced-motion: reduce)` 下关闭过渡和位移缩放，仅保留 `150ms` 淡入淡出，并隐藏 `.fs-toast-progress` 倒计时条。

### 4.3 通用控件重置红线（零特异性）

宿主自带原子按钮（如深色实心 primary 按钮）。[lib/panel.css](../lib/panel.css) 的基础重置必须保持 CSS 特异性为 `(0,0,0)`：

```css
:where(.fs) :where(button,input,select,textarea){font:inherit;color:inherit}
```

不要写成 `.fs :where(button,...)`（特异性 `(0,1,0)`）。插件 CSS 注入在宿主之后，打平特异性会盖掉宿主按钮文字色，导致「黑底黑字」。[test/client-lint.mjs](../test/client-lint.mjs) 会自动计算选择器特异性并拦截非零值。

## 5. `ui` 控件契约与调用方式

[lib/client.js](../lib/client.js) 通过 `ChunkTab` 向每个仓内分块注入 `{ api, apiBase, relTime, fmtDueAt, ui }`。`ui` 里的元素分为**普通函数**和 **React 组件**两类。

### 5.1 普通函数（直接调用，禁止包 `h(...)`）

> 把普通函数写成 `h(Group, ...)` 时，宿主 React 会把 legacy context 对象 `{}` 当成第二个参数传进 `kids`，导致整页崩溃白屏。[test/client-lint.mjs](../test/client-lint.mjs) 会硬拦 `Group`、`Row`、`Button`、`Tag`、`Muted`、`Input`、`Num`、`Area` 这 8 个函数的误用。

| 函数 | 签名与关键参数 | 行为与样式要点 |
|---|---|---|
| `Group` | `Group({ title?, aside?, tip?, className }, ...kids)` | 渲染 `.fs-group` 卡片。`aside` 放右上角状态点或计数标签（不要堆操作按钮） |
| `Row` | `Row({ key?, title, desc?, tip?, hint?, meta?, stack? }, ...kids)` | 标题在左、控件在右。`desc`/`tip` 进 `?`/信息图标悬停/聚焦气泡；关键费用、安全、格式约束放 `hint` 常驻内联显示；实时状态数字放 `meta` |
| `Button` | `Button({ variant?, onClick, disabled?, className?, ...props }, ...kids)` | `variant`: 省略（outline）/ `"primary"` / `"ghost"` / `"danger"`。危险实底加 `className: "fs-btn-danger-fill"`。严禁覆写宿主 primary 底色 |
| `IconButton` | `IconButton(icon, label, onClick, extra?)` | 24×24 图标按钮，必须传可访问 `label`（同时作 `aria-label` 和 `title`） |
| `Tag` | `Tag(text, tone?, extra?, ...kids)` | `tone`: 宿主与回退均支持 `"success"` / `"info"` / `"warning"` / `"danger"` / `"outline"`；`"ok"` 与 `"warn"` 仅宿主 `primitives.Tag` 有对应色阶，旧宿主回退时按默认中性样式渲染。纯展示胶囊不要伪装成按钮 |
| `Muted` | `Muted(text, extra?)` | `.fs-unit` 弱化短文字或单位 |
| `Input` | `Input({ value, onChange, onSubmit?, onEscape?, placeholder?, className?, ...rest })` | `onSubmit` 监听回车且跳过输入法组合态（`isComposing`） |
| `Num` | `Num({ value, min?, max?, onChange, disabled?, ...props })` | 等高 `32px` 数字框，带上下微调按钮；长度 `>= 4` 字符时自动加宽并左对齐 |
| `Area` | `Area({ rows?, value, onChange, onSubmit?, placeholder?, className?, ...rest })` | 多行文本框，`onSubmit` 响应 `Cmd/Ctrl+Enter` |
| `State` | `State(state, text, title?, wrap?)` | `Dot(state)` + 单行短句。`state`: `"done"` / `"ongoing"` / `"warning"` / `"error"` / `"idle"` |
| `Dot` | `Dot(state)` | 状态圆点或 `ongoing` 旋转圈 |
| `Icon` | `Icon(name, size = 16, className?)` | 优先取宿主图标，回退为 `1.8px` 描边 SVG |
| `Skeleton` | `Skeleton({ variant = "group", rows = 4 })` | `variant`: `"group"` / `"list"` / `"cards"` / `"hero"`。自带 `160ms` 延迟显现，`.fs-skel-card::after` 单层 GPU `transform: translate3d` 扫光 |
| `Empty` | `Empty(arg)` | 传字符串渲染简易空态；传 `{ icon?, title?, desc?, action? }` 渲染结构化 `.fs-empty-card` |
| `Notice` | `Notice({ title?, desc?, tone = "error", action?, onRetry?, retryLabel = "重试", className?, style? })` | `tone`: `"error"`（`role="alert"`）/ `"warn"` / `"info"`（`role="status"`） |
| `Fold` | `Fold({ title, summary?, defaultOpen = false, className? }, ...kids)` | 原生 `<details>` 渐进式披露块，右侧 `summary` 显示等宽摘要 |
| `Item` | `Item({ key?, lead?, text, title?, meta?, onRemove? })` | 紧凑列表行 |
| `Select` | `Select(selectProps, ...optionNodes)` | 优先走宿主 `primitives.Menu` 弹层；回退原生 `<select>` 且自动保留未匹配当前值 |

### 5.2 React 组件（用 `h(Component, props)` 调用）

| 组件 | Props | 说明 |
|---|---|---|
| `Switch` | `{ checked, onChange, label, disabled? }` | 唯一允许的布尔开关，`onChange` 收布尔值 `true/false`（不是事件对象）。严禁在配置页用 `input[type=checkbox]` |
| `Seg` | `{ options: [{ value, label }], value, onChange, label }` | `2` 至 `4` 个短互斥项，带方向键/`Home`/`End` 游走和滑动指示块 |
| `Secret` | `{ value, onChange, onBlur?, onSubmit?, onEscape?, placeholder?, label }` | 密码框 + 显隐切换按钮（`aria-pressed`）。服务端绝不回明文，留空提交时不覆盖旧密钥 |
| `Pill` | `{ active?, children, ...props }` | 过滤/选中胶囊，优先走宿主 `primitives.Pill` |
| `Check` | `{ checked, onChange, label, hideLabel?, title? }` | 列表批量勾选框。`hideLabel` 仅隐藏文字 `:last-child` span，不能裁剪 DSH 0.3.0+ 的勾选框 span |

### 5.3 Hooks 与工具函数

- `useForm(data, init)` → `[form, setForm, patch]`：数据就绪且 `data.ok !== false` 时初始化一次。`test/client-lint.mjs` 要求 `form.xxx` 引用的每个键都出现在 `useForm` 初始化对象里。
- `useConfirm()` → `[confirm, confirmNode]`：`confirm({ title, description, confirmLabel?, danger? })` 返回 `Promise<boolean>`。**凡调用 `useConfirm()` 的组件，必须把 `confirmNode` 挂进返回的元素树**（否则点击无反应、Promise 永不 settle，`test/client-lint.mjs` #82 会硬拦）。不可逆删除优先配 `danger: true`，默认聚焦「取消」。
- `undoable(notify, { label, undoLabel?, duration?, apply, undo, commit, onError? })`：先改 UI，5 秒内底部 Toast 可撤销，到期执行一次 `commit`；用于可逆删除，免去多余确认弹窗。
- `useFlipList(keySig)`：给带 `[data-flip-key]` 的列表项提供 `240ms` WAAPI `transform` 重排动画，对视口外项做裁剪（`innerHeight ± 120`），并在 `onfinish`/`oncancel` 中清理已完成动画。
- `startVisibleInterval(fn, ms, opts?)`：页面切到后台（`document.hidden`）自动暂停轮询，切回后恢复。
- `split(value, re?)`：按逗号或空白切分白名单字符串为数组。
- `cx(...names)`：拼接非空类名。
- `notify(text, { tone?, duration?, action?, onCommit? })`：**不在 `ui` 对象内**，而是由 `FishSoulSection` 作为独立 prop 传给需要的子页（`ChunkTab` 不会自动注入；`PlatformPluginPane` 不接收它）。底部居中最多堆叠 3 条纯 CSS 磨砂玻璃 Toast（`blur(6px) saturate(165%)`，无 SVG 位移）；`tone` 为 `"success"` / `"warn"` / `"error"` / `"info"`，错误带 `role="alert"`。

## 6. 现有通道页结构对照

新增平台页时对齐下表的分组顺序和控件选择，保证用户在「平台」组内切换时心智一致。

| 页面与源码 | 分组顺序 | 右上角 `aside` 与状态表达 | 高频交互约定 |
|---|---|---|---|
| 外置插件页 `PlatformPluginPane`（[lib/client.platform-plugin.js](../lib/client.platform-plugin.js)） | 单卡片：`<名称> 接入` 行 → 插件 `configFields` →（有则显示）`连接提示` / `语音工具链` / 保存结果 → `操作` 行 | 接入行内置 `State("done"/"error"/"ongoing", ...)` + `Switch` | 接入开关拨下立即保存；其余字段点「保存配置」；「重新连接」走 `action` |
| QQ `ChannelPane`（[lib/client.js](../lib/client.js)） | `连接与白名单` → `回复节奏` → `群里主动插话`（依赖总开关） → `收藏与学习` → `会话` | 会话组用 `Tag(String(chats.length), "outline")` | 依赖总开关的分组在总开关关闭时不渲染 |
| B站 `BiliPane`（[lib/client.js](../lib/client.js)） | `账号` → `私信` → `刷视频` → `画面与评论互动` → `动态和评论` → `最近看过` | 配额类分组用 `Tag("今天 X / Y", "outline")` | 扫码登录走 `.fs-qr-box` 白底静区；列表底部用 `.fs-pag-bar`「加载更多」 |
| 抖音 `DouyinPane`（[lib/client.douyin.js](../lib/client.douyin.js)） | `浏览器` → `抖音开放 CLI` → `私信` → `待确认的抖音身份`（空时隐藏） → `群聊` → `刷视频` → `图文发布` → `AI 视频生成` → `评论互动` → `最近看过` → `页面自检` | 配额组用 `Tag("今天 X / Y", "outline")` | 截图预览用 `.fs-shot-stage`（`16/10` 防跳动）；空态条件组直接返回 `null` |

「平台」组子页签顺序固定为：`QQ`、`B站`、`抖音`、动态拼入的已装外置插件（`ext-<id>`）、以及永远排在最后的 `插件目录`（[lib/client.platform-catalog.js](../lib/client.platform-catalog.js)）。目录页只放发现、安装/更新/卸载确认、「打开设置」跳转和「最近收到过的 ID」快捷操作，不重复放配置表单。

## 7. 平台插件接入实操

### 7.1 路线 A：声明式接入（零前端代码）

通过 `getGlobalExtPlatformBridge()`（或 `globalThis[Symbol.for('dsh-fish-soul.platform-bridge.v1')]`）注册适配器。`id` 必须匹配 `/^[a-z0-9][a-z0-9_-]{0,31}$/`，统一通道键格式为 `ext:<platform>:<private|group>:<targetId>`。契约定义见 [lib/ext-platform-bridge.js](../lib/ext-platform-bridge.js) 和 [lib/routes-ext-platforms.js](../lib/routes-ext-platforms.js)。

适配器与 UI 渲染的对应规则：

- 只有 `configFields` 包含 `key === "enabled"`，或 `getConfigView()` 自带 `enabled` 属性时，第一行才会渲染「`<名称> 接入`」开关并把 `enabled` 写入保存体；否则不伪造假开关。
- `configFields` 支持四种 `type`：
  - `"boolean"`：渲染为 `ui.Switch`，保存体恒为布尔值 `true` / `false`。
  - `"text"`：渲染为 `ui.Input`，保存前 `trim()`。
  - `"lines"`：渲染为 3 行 `ui.Area`，`getConfigView()` 返回字符串数组，保存体自动按换行拆成去空行的数组。
  - `"secret"`：渲染为 `ui.Secret`，服务端只通过 `hasKey`（默认 `"hasSecret"`）返回布尔值。**用户留空时该字段不会出现在保存体里**，服务端必须保留原密钥。
- `status()` 返回的对象中，`connected`（布尔）控制连接圆点，`lastError`（字符串）渲染「连接提示」行，`voiceToolchain`（字符串）渲染「语音工具链」行。
- 保存请求：`POST /api/plugins/fish-soul/ext-platforms/:id/config`，需校验 `sameOrigin`，返回 `{ ok: true }` 或 `{ ok: false, error }`。
- 动作请求：`POST /api/plugins/fish-soul/ext-platforms/:id/action`，请求体带 `{ action, ...extra }`；插件页「重新连接」固定发 `{ action: "reconnect" }`，目录页快捷按钮发 `set_master`、`allow_group`、`allow_user`。

最小适配器骨架（不依赖任何前端文件，占位符请替换为真实业务）：

```js
const BRIDGE_SYM = Symbol.for('dsh-fish-soul.platform-bridge.v1');
const PENDING_SYM = Symbol.for('dsh-fish-soul.platform-bridge.pending.v1');

export function createExampleAdapter(store) {
	let bridgeApi = null;
	return {
		id: 'example-platform',
		name: '示例平台',
		capabilities: ['private-read', 'send'],
		configFields: [
			{ key: 'enabled', label: '启用接入', type: 'boolean' },
			{ key: 'autoReply', label: '自动回复', type: 'boolean', hint: '开启后按白名单自动回复' },
			{ key: 'masterId', label: '主人 ID', type: 'text', placeholder: '例如：<用户ID>' },
			{ key: 'allowGroups', label: '群白名单', type: 'lines', hint: '每行一个群 ID' },
			{ key: 'accessToken', label: '访问令牌', type: 'secret', hasKey: 'hasAccessToken' }
		],
		status() {
			return {
				connected: false,
				lastError: '',
				voiceToolchain: ''
			};
		},
		getConfigView() {
			const cfg = store.read();
			return {
				enabled: cfg.enabled === true,
				autoReply: cfg.autoReply === true,
				masterId: cfg.masterId ?? '',
				allowGroups: Array.isArray(cfg.allowGroups) ? cfg.allowGroups : [],
				hasAccessToken: Boolean(cfg.accessToken)
			};
		},
		getRecentPeers() {
			return []; // [{ chatType: 'private' | 'group', id: '<ID>', preview: '最近一句话' }]
		},
		async saveConfig(patch) {
			const next = { ...store.read() };
			if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
			if (typeof patch.autoReply === 'boolean') next.autoReply = patch.autoReply;
			if (typeof patch.masterId === 'string') next.masterId = patch.masterId.trim();
			if (Array.isArray(patch.allowGroups)) next.allowGroups = patch.allowGroups;
			if (typeof patch.accessToken === 'string' && patch.accessToken !== '') {
				next.accessToken = patch.accessToken;
			}
			store.write(next);
			return { ok: true };
		},
		async send(envelope) {
			if (!this.status().connected) return { ok: false, error: '示例平台未连接' };
			// envelope: { channelId, chatType, targetId, items, replyContext, proactive }
			// items 每项为 { text }、{ text: '', voiceBytes, voiceText } 或 { imageBytes, text: '' }
			return { ok: true };
		},
		async runAction(action, payload) {
			if (action === 'reconnect') return { ok: true, message: '已触发重连' };
			if (action === 'set_master' && payload?.id) return { ok: true, message: '已设为主人' };
			if (action === 'allow_group' || action === 'allow_user') return { ok: true, message: '已加入白名单' };
			return { ok: false, error: `不支持的操作：${action}` };
		},
		attachBridge(api) { bridgeApi = api; },
		detachBridge() { bridgeApi = null; },
		masterChannelId() {
			const id = store.read().masterId;
			return id ? `ext:example-platform:private:${id}` : '';
		},
		isMasterChannel(channelId) { return channelId === this.masterChannelId(); },
		proactiveAllowed(channelId) {
			const cfg = store.read();
			return cfg.allowProactive === true && this.isMasterChannel(channelId);
		}
	};
}

export function registerExampleAdapter(adapter) {
	const bridge = globalThis[BRIDGE_SYM];
	if (bridge && typeof bridge.registerChannel === 'function') {
		return bridge.registerChannel(adapter);
	}
	const pending = (globalThis[PENDING_SYM] ??= []);
	const entry = { adapter, dispose: null, onRegistered: (d) => { entry.dispose = d; } };
	pending.push(entry);
	return () => {
		const idx = pending.indexOf(entry);
		if (idx >= 0) {
			pending.splice(idx, 1);
			return;
		}
		entry.dispose?.();
	};
}
```

### 7.2 路线 B-1：仓内自定义分块骨架

新建 `lib/client.<platform>.js` 时遵循以下约束：

- 只 `require("react")`，严禁 `import` 或 `require` 宿主侧 `lib/*.js` 模块（[test/check-client-imports.mjs](../test/check-client-imports.mjs) 守着）。
- 通过 `window.__ModuleLoader__.load({ id: "dsh-fish-soul", chunk: "client.<platform>.js", factory })` 注册。
- 在 `lib/client.js` 中用 `ChunkTab` 懒加载，不要把分块内容复制进主文件。
- 写路由必须校验 `sameOrigin`，并对畸形 JSON 或非对象请求体返回 HTTP `400`（[test/check-route-guard.mjs](../test/check-route-guard.mjs)）。
- 不要随意改动 `FishSoulSection` 顶部的 Hooks 调用顺序，已有测试依赖槽位对齐。

最小分块骨架：

```js
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.example.js",
	factory: (require) => {
		const react = require("react");

		function ExamplePane({ api, ui, data, refresh, notify }) {
			const { h, Group, Row, Button, Switch, State, Input, Skeleton, Notice, useConfirm } = ui;
			const [confirm, confirmNode] = useConfirm();
			const [busy, setBusy] = react.useState(false);
			const cfg = data?.example ?? {};
			const [endpoint, setEndpoint] = react.useState(() => cfg.endpoint ?? "");
			react.useEffect(() => { setEndpoint(cfg.endpoint ?? ""); }, [cfg.endpoint]);

			if (!data) return Skeleton({ variant: "group", rows: 4 });
			if (data.ok === false) return Notice({ title: "加载失败", desc: data.error, onRetry: refresh });

			const patch = async (body) => {
				setBusy(true);
				try {
					const r = await api("POST", "/example/config", body);
					if (!r?.ok) notify(r?.error ?? "保存失败", { tone: "error" });
					else { notify("已保存", { tone: "success" }); refresh?.(); }
				} finally {
					setBusy(false);
				}
			};
			const reset = async () => {
				const ok = await confirm({ title: "确认重置连接", description: "将清除当前本地会话缓存。", confirmLabel: "重置", danger: true });
				if (!ok) return;
				setBusy(true);
				try {
					const r = await api("POST", "/example/reset", {});
					if (!r?.ok) notify(r?.error ?? "重置失败", { tone: "error" });
					else { notify("已重置", { tone: "success" }); refresh?.(); }
				} finally {
					setBusy(false);
				}
			};

			return h("div", { className: "fs-pane" },
				Group({ title: "连接与白名单" },
					Row({ title: "示例平台 接入", hint: "开启前先填写访问凭据" },
						cfg.connected ? State("done", "已连接") : State("idle", "未连接"),
						h(Switch, { label: "示例平台 接入", checked: cfg.enabled === true, disabled: busy, onChange: (v) => patch({ enabled: v === true }) })),
					Row({ title: "服务地址", desc: "保留默认即可，仅自建转发时修改" },
						Input({ value: endpoint, placeholder: "https://example.invalid", onChange: (e) => setEndpoint(e.target.value), onBlur: () => patch({ endpoint: endpoint.trim() }) })),
					Row({ title: "操作" },
						Button({ variant: "danger", disabled: busy, onClick: reset }, "重置会话"))),
				confirmNode);
		}

		return { ExamplePane };
	}
});
```

### 7.3 路线 B-2：独立 DSH 插件的最小 CSS 令牌子集

如果你的插件独立挂载在 DSH 的 `settings.section` / `main` / `sidebar.panellist` 上，不能依赖 `dsh-fish-soul` 的样式注入，请把下面的 `.my-plat` 换成你的唯一作用域前缀，避免和 `.fs` 冲突。

```css
:is(.my-plat,.my-plat-shell){
	--bg-window:#151412;--bg-sidebar:#1b1917;--bg-surface:#22201d;--bg-control:#171513;
	--border-hairline:rgba(244,238,228,.08);--border-subtle:rgba(244,238,228,.145);
	--accent:#efeae1;--accent-hover:#ffffff;--micro-accent:#e07e5c;--switch-on:#46ac82;
	--fg-primary:#f2eee7;--fg-secondary:#aba498;--fg-tertiary:#8e867a;--fg-on-accent:#161513;
	--bg-hover:rgba(244,238,228,.055);--bg-active:rgba(244,238,228,.095);
	--status-success:#4cb387;--status-warn:#dda34f;--status-error:#df685d;--danger-fill:#b83c32;
	--dsw-alias-bg-module-platform:var(--bg-window);--dsw-alias-bg-layer-1:var(--bg-surface);--dsw-alias-bg-layer-3:var(--bg-control);
	--dsw-alias-border-l2:var(--border-hairline);--dsw-alias-border-l3:var(--border-subtle);
	--dsw-alias-state-business-primary:var(--accent);--dsw-alias-button-primary-fill:var(--accent);--dsw-alias-label-primary-inverted:var(--fg-on-accent);
	--dsw-alias-label-primary:var(--fg-primary);--dsw-alias-label-secondary:var(--fg-secondary);--dsw-alias-label-tertiary:var(--fg-tertiary);
	--dsw-alias-interactive-bg-hover:var(--bg-hover);
	--dsw-alias-state-success-primary:var(--status-success);--dsw-alias-state-warn-primary:var(--status-warn);--dsw-alias-state-error-primary:var(--status-error);
	--mono:"JetBrains Mono",SFMono-Regular,ui-monospace,Menlo,Consolas,"Liberation Mono",monospace;
	--ease-out:cubic-bezier(.22,1,.36,1);--dur-fast:150ms;
	--focus-ring:0 0 0 3px color-mix(in srgb,var(--micro-accent) 28%,transparent);
	color-scheme:dark
}
html[data-ds-theme-source] body:not([data-ds-dark-theme]) :is(.my-plat,.my-plat-shell){
	--bg-window:#ffffff;--bg-sidebar:#f6f6f7;--bg-surface:#ffffff;--bg-control:#f1f2f4;
	--border-hairline:rgba(0,0,0,.075);--border-subtle:rgba(0,0,0,.135);
	--accent:#22201d;--accent-hover:#12110f;--micro-accent:#b0492c;--switch-on:#2f8a64;
	--fg-primary:#1a1a1c;--fg-secondary:#555558;--fg-tertiary:#6e6e73;--fg-on-accent:#ffffff;
	--bg-hover:rgba(0,0,0,.042);--bg-active:rgba(0,0,0,.078);
	--status-success:#237352;--status-warn:#8f5a10;--status-error:#b3382e;--danger-fill:var(--status-error);
	color-scheme:light
}
.my-plat{color:var(--fg-primary);font-size:13px;line-height:20px;font-variant-numeric:tabular-nums;text-autospace:normal;text-spacing-trim:trim-start;line-break:strict;-webkit-font-smoothing:antialiased}
.my-plat :is(input,textarea,pre,code){text-autospace:no-autospace;text-spacing-trim:normal}
:where(.my-plat) :where(button,input,select,textarea){font:inherit;color:inherit}
.my-plat :where(button,a,input,select,textarea,summary):focus-visible{outline:2px solid var(--micro-accent);outline-offset:2px}
.my-plat-group{display:flex;flex-direction:column;gap:0;padding:16px 16px 8px;border:1px solid var(--border-hairline);border-radius:12px;background:var(--bg-surface)}
.my-plat-row{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:48px;padding:8px 0;border-bottom:1px solid var(--border-hairline)}
.my-plat-row:last-child{border-bottom:0}
.my-plat-input{height:32px;padding:0 10px;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-control);color:var(--fg-primary)}
.my-plat-input:focus-visible{outline:none;border-color:color-mix(in srgb,var(--micro-accent) 68%,var(--border-subtle));box-shadow:var(--focus-ring)}
@media (prefers-reduced-motion:reduce){.my-plat *{transition:none;animation:none}}
@media (prefers-reduced-transparency:reduce){.my-plat-group{background:var(--bg-surface);backdrop-filter:none;-webkit-backdrop-filter:none}}
```

## 8. 禁止项（反模式）

1. **禁止 emoji**：状态、标题和标签统一用 `Icon`（`1.8px` 描边 SVG）和 `StateDot`。
2. **禁止 `#4d6bfe`、`#4663f3` 和紫蓝霓虹发光**：主操作用暖象牙/炭墨，开关注松绿，品牌与焦点用陶红。[test/client-lint.mjs](../test/client-lint.mjs) 会硬拦 `#4d6bfe`。
3. **禁止纯黑 `#000000` 底色**：深色层级使用 `#151412`、`#1b1917`、`#22201d`。
4. **禁止原生 `input[type=checkbox]` 当配置开关**：布尔配置必须走 `ui.Switch`，否则与整页视觉割裂。
5. **禁止覆写宿主 primary 按钮底色或破坏零特异性重置**：保持 `:where(.fs) :where(button,input,select,textarea)` 为 `(0,0,0)`。
6. **禁止用纯原生 `title` 藏住计费、安全或格式警告**：关键限制通过 `Row({ hint })` 常驻内联展示。
7. **禁止空白 `return null` 等待加载**：异步页面必须返回匹配结构的 `Skeleton` 或带「重试」的 `Notice`。
8. **禁止无确认的不可逆操作**：重置、解绑或删除必须走 `useConfirm`（并把 `confirmNode` 挂进返回树）或 `undoable`。
9. **禁止虚假统计数字或占位演示数据**：所有数值必须来自真实接口，没有数据时渲染 `Empty`。
10. **禁止把真实群名、昵称、uid、sec_uid 写进代码、截图或文档**：示例一律使用 `<群号>`、`<用户ID>` 等占位符（[test/check-secrets.mjs](../test/check-secrets.mjs)）。

## 9. 自动化门禁与提交前自查清单

修改仓内前端文件或合入新平台分块前，运行下列检查：

```bash
node test/client-lint.mjs            # 普通函数误用、confirmNode 挂载、主题与禁用色、零特异性重置、表单键对齐
node test/client-syntax.mjs          # 全部 client*.js 语法检查
node test/check-no-undef-client.mjs  # client 侧未定义标识符（no-undef）
node test/check-client-imports.mjs   # client 半边禁止 import 宿主模块
node test/platform-plugin-pane.mjs   # 外置插件页 Switch / enabled / secret 留空 / 动态子页签真渲染
node test/check-route-guard.mjs      # 写操作路由 sameOrigin 校验
node test/check-secrets.mjs          # 真实群名、昵称、uid 脱敏闸
```

提交前人工核对项：

- 深色（默认）与浅色（`html[data-ds-theme-source] body:not([data-ds-dark-theme])`）两套模式下文字与控件对比度清晰。
- 容器宽度 `<= 720px` 时无横向溢出，输入框与下拉触发器撑满一行，气泡提示不超出卡片边界。
- 依赖总开关的字段和分组在总开关关闭时不显示。
- 所有 `secret` 字段留空提交不会清空服务端已有密钥。
- 所有 `useConfirm()` 都渲染了 `confirmNode`，所有可交互按钮支持键盘聚焦与 `Esc` 关闭。
- 若启用了 `@media (prefers-reduced-motion: reduce)` 或 `@media (prefers-reduced-transparency: reduce)`，动效和玻璃层可平稳降级。
