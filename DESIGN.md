# Design System: dsh-fish-soul

The plugin ID is `dsh-fish-soul`, scoped under `.fs` and `.fs-page-shell` inside DeepSeek Harness.

For platform plugin integration (`configFields` declarative adapters, `ui` component kit API, standalone CSS token subset, and automated lint gates), read [docs/ui-design-guide.md](docs/ui-design-guide.md) (Chinese).

## 1. Visual Theme & Atmosphere

The interface pairs **Crisp Gallery White** in light mode and **Warm Sumi Charcoal** in dark mode with **Koi Terracotta** (`陶红`) — an editorial multi-role palette inspired by Claude Desktop, Japanese stationery, and native macOS controls that blends seamlessly into DeepSeek Harness light settings and workspaces — plus crystal-clear neutral Tip 010 optical liquid glass. It sits at a balanced daily-application density (`6` on a `1` to `10` scale), restrained layout variance (`4` on a `1` to `10` scale), and fluid CSS and Web Animations API motion (`6` on a `1` to `10` scale).

The plugin runs inside DeepSeek Harness in two host slots that share the same visual rules: a settings modal view (`.fs.fs-settings`) and a standalone main workspace (`.fs-page-shell > .fs-page-scroll > .fs.fs-standalone`) capped at `1180px` wide with a centered `800px` task column. Instead of painting buttons, switches, charts, and tags one monotonous blue, each role carries its own quiet signal: Sumi Ink anchors primary CTAs and selected metrics, Pine Green marks active switches, Warm Koi Terracotta signs the fish mark, level-1 navigation, and focus outlines, and Warm Stone / Parchment grounds resting chart columns, info badges, and chat bubbles.

Theme polarity follows the host automatically. Dark mode is the default when no host theme attribute is present, and light mode activates under `html[data-ds-theme-source] body:not([data-ds-dark-theme])`. Non-Chromium browsers degrade cleanly to pure-CSS frosted glass, and `@media (prefers-reduced-transparency: reduce)` collapses translucent layers (`--bg-surface`, `--bg-sidebar`, `--fs-surface-elevated`) to solid surfaces automatically with zero extra user toggles.

## 2. Color Palette & Roles

Every color token comes from `lib/panel.css`, eliminates heavy blue-washed controls, and enforces `#4d6bfe` suppression.

### Dark mode palette (default)

| Descriptive name | Exact value | CSS token | Functional role |
|---|---|---|---|
| Sumi Ink Canvas | `#151412` | `--bg-window` | Standalone outer viewport background (`.fs-page-shell`) |
| Warm Charcoal Rail | `#1b1917` | `--bg-sidebar` | Root workbench frame, sticky header base, and report code blocks |
| Hearth Charcoal Card | `#22201d` | `--bg-surface` | Setting group cards (`.fs-group`), onboarding container, and solid fallback panels |
| Lifted Umber Slate | `#292622` | `--fs-surface-elevated` | High-contrast fallback dialogs, open persona cards, and reduced-transparency popovers |
| Deep Espresso Well | `#171513` | `--bg-control` | Inputs, numeric steppers, select triggers, and segmented tracks |
| Warm Cotton Text | `#f2eee7` | `--fg-primary` | Primary labels, headings, active counters, and input values |
| Sand Ash Text | `#aba498` | `--fg-secondary` | Resting tabs, unit annotations, descriptions, and diagnostic copy |
| Weathered Stone Text | `#8e867a` | `--fg-tertiary` | Group titles, row metadata, placeholders, chart ticks, and idle status dots |
| Warm Ivory CTA | `#efeae1` | `--accent` | Solid primary buttons, progress tracks, pinned chart day pills, and focus fallback; hovers to `#ffffff` (`--accent-hover`), inverted ink `#161513` (`--fg-on-accent`) |
| Warm Koi Terracotta | `#e07e5c` | `--fs-micro-accent` | Brand fish mark (`.fs-brand-mark`), level-1 active tab bar/icon, focus outlines, and info toast dot |
| Pine Leaf Switch | `#46ac82` | `--fs-switch-on` | Enabled switch tracks pairing with crisp `#ffffff` `--fs-switch-thumb-on` |
| Parchment Bubble Well | `#2e2b26` | `--fs-bubble-me-bg` | User speech bubbles in persona examples |
| Warm Ivory Hairline | `rgba(244, 238, 228, 0.08)` | `--border-hairline` | `1px` row dividers and group borders (`--fs-line`) |
| Warm Ivory Subtle | `rgba(244, 238, 228, 0.145)` | `--border-subtle` | Input strokes, workbench frame border, and strong dividers (`--fs-line-strong`) |
| Warm Neutral Wash | `rgba(244, 238, 228, 0.055)` / `rgba(244, 238, 228, 0.095)` | `--bg-hover` / `--bg-active` | Hover and pressed control backgrounds plus neutral `.fs-tag[data-tone=info]` fills |
| Sage Moss Status | `#4cb387` | `--status-success` | Healthy connection dots, completed onboarding checks, and long-term storage bars |
| Ochre Wheat Status | `#dda34f` | `--status-warn` | Stale indexes and warning quota thresholds |
| Terracotta Red Status | `#df685d` | `--status-error` | Error alerts, destructive buttons, failed chart bars, danger quotas, and `.fs-update-dot` |

Dark neutral glass and matte stone chart tokens use `--fs-ambient-1` (`rgba(255, 250, 240, 0.035)`), `--fs-ambient-2` (`rgba(235, 226, 210, 0.025)`), `--fs-ambient-3` (`rgba(255, 252, 245, 0.018)`), `--fs-glass-bg` (`rgba(34, 31, 28, 0.58)`), `--fs-glass-bar-bg` (`rgba(26, 24, 22, 0.68)`), `--fs-glass-modal-bg` (`rgba(32, 29, 26, 0.84)`), `--fs-glass-bright` (`0.95`), `--fs-glass-wash` (`linear-gradient(180deg, rgba(255, 252, 245, 0.07) 0%, transparent 52%)`), `--fs-glass-border` (`rgba(244, 238, 228, 0.13)`), `--fs-glass-sep` (`rgba(244, 238, 228, 0.08)`), `--fs-glass-rim` (`inset 1px 1px 0 rgba(255, 252, 245, 0.20), inset -1px -1px 0 rgba(255, 252, 245, 0.06)`), `--fs-glass-shadow` (`0 10px 28px -12px rgba(0, 0, 0, 0.58)`), resting stone chart bars (`#b8b0a3` to `#877f73`), and active ivory chart bars (`#f2ece2` to `#d0c9bc`).

### Light mode palette (host theme override)

| Descriptive name | Exact value | CSS token | Functional role |
|---|---|---|---|
| Gallery White Canvas | `#ffffff` | `--bg-window` | Standalone outer viewport background |
| Neutral Ash Rail | `#f6f6f7` | `--bg-sidebar` | Root workbench frame, sticky header base, and report code blocks |
| Pure White Card | `#ffffff` | `--bg-surface` | Section cards (`.fs-group`), onboarding container, and neutral segmented indicator |
| Cool Stone Well | `#f1f2f4` | `--bg-control` | Inputs, numeric boxes, selects, and segmented control tracks |
| Carbon Ink | `#1a1a1c` | `--fg-primary` | Primary labels, headings, and active metrics |
| Graphite Slate Ink | `#555558` | `--fg-secondary` | Resting tabs, unit labels, and secondary descriptions |
| Neutral Ash Ink | `#6e6e73` | `--fg-tertiary` | Group headers, metadata, placeholders, and chart axis ticks |
| Sculptural Sumi CTA | `#22201d` | `--accent` | Solid primary buttons (`--accent-hover` `#12110f`), progress bars, pinned day pills, and `--fg-on-accent` `#ffffff` contrast |
| Terracotta Signature | `#b0492c` | `--fs-micro-accent` | Brand fish mark, level-1 active navigation line/icon, focus outlines, and info toast dot |
| Forest Pine Switch | `#2f8a64` | `--fs-switch-on` | Enabled switch tracks with crisp `#ffffff` `--fs-switch-thumb-on` |
| Soft Mist Bubble | `#eef0f3` | `--fs-bubble-me-bg` | User speech bubbles in persona examples |
| Crisp Pure White | `#ffffff` | `--fs-surface-elevated` / `--fg-on-accent` | Elevated fallback dialogs and white ink on controls |
| Neutral Hairline Border | `rgba(0, 0, 0, 0.075)` | `--border-hairline` | `1px` row dividers and subtle separators (`--fs-line`) |
| Neutral Subtle Border | `rgba(0, 0, 0, 0.135)` | `--border-subtle` | Input outlines and container strokes (`--fs-line-strong`) |
| Neutral Interactive Wash | `rgba(0, 0, 0, 0.042)` / `rgba(0, 0, 0, 0.078)` | `--bg-hover` / `--bg-active` | Hover, pressed, and neutral tag washes |
| Forest Pine Status | `#237352` | `--status-success` | Healthy states and completed checklist indicators |
| Warm Ochre Status | `#8f5a10` | `--status-warn` | Warnings, non-renewable auth tags, and threshold alerts |
| Cinnabar Stamp Status | `#b3382e` | `--status-error` | Errors, destructive confirmations, failure bars, and `.fs-update-dot` |

Light ambient, stone chart, and crystal waterglass tokens use `--fs-ambient-1` (`rgba(255, 255, 255, 0.70)`), `--fs-ambient-2` (`rgba(226, 227, 230, 0.24)`), `--fs-ambient-3` (`rgba(250, 250, 251, 0.45)`), `--fs-glass-bg` (`rgba(255, 255, 255, 0.68)`), `--fs-glass-bar-bg` (`rgba(246, 246, 247, 0.76)`), `--fs-glass-modal-bg` (`rgba(255, 255, 255, 0.90)`), `--fs-glass-bright` (`1.03`), `--fs-glass-wash` (`linear-gradient(180deg, rgba(255, 255, 255, 0.72) 0%, transparent 56%)`), `--fs-glass-border` (`rgba(0, 0, 0, 0.09)`), `--fs-glass-sep` (`rgba(0, 0, 0, 0.07)`), `--fs-glass-rim` (`inset 1px 1px 0 rgba(255, 255, 255, 0.94), inset -1px -1px 0 rgba(0, 0, 0, 0.04)`), `--fs-glass-shadow` (`0 1px 3px rgba(0, 0, 0, 0.045), 0 10px 26px -10px rgba(0, 0, 0, 0.09)`), resting neutral chart bars (`#9a9aa0` to `#717177`), and active charcoal chart bars (`#343438` to `#18181b`).

### Multi-role restraint and legacy hex ban

`#4d6bfe` and `#4663f3` remain strictly banned in `lib/panel.css` (enforced by `test/client-lint.mjs`), and heavy blue washes are removed across all UI surfaces. Primary CTAs use Sumi Ink / Warm Ivory, switches use Pine Green, brand/nav/focus uses Warm Koi Terracotta, tags and bubbles stay neutral warm stone/linen, and Tip 010 liquid glass stays neutrally transparent.

## 3. Typography Rules

* **Font stacks.** UI text inherits the host system sans-serif stack on `.fs` (`13px` size, `20px` line-height, `-webkit-font-smoothing: antialiased`). Monospace blocks (`.fs-report`, `.fs-kbd`) use `--fs-mono` (`"JetBrains Mono", SFMono-Regular, ui-monospace, Menlo, Consolas, "Liberation Mono", monospace`).
* **Scale hierarchy.** Main section titles (`.fs-main-title`) sit at `16px` (`22px` line-height, weight `600`, `-0.015em` tracking). Hero headings and KPI values sit at `15px` (`.fs-now-title`, `.fs-person-hero-name`, `21px` line-height, weight `600`) or `16px` (`.fs-usage-kpi-val`, `22px` line-height, weight `600`; `.fs-confirm-title` sits at `15px` / `22px`). Row titles and list copy sit at `13px` (`20px` line-height). Group headings (`.fs-group-head`) sit at `12px` (`18px` line-height, weight `600`, no extra letter-spacing). Descriptions, inline hints, and tooltips (`.fs-row-desc`, `.fs-row-hint`, `.fs-tip-pop`, `.fs-item-sub`, `.fs-prompt-desc`) sit at `12px` (`19px` line-height). Metadata, units, and buttons sit at `12px` (`18px` line-height). Badges, chart ticks, and axis labels (`.fs-usage-col-lbl`) sit at `11px` (`15px` to `16px` line-height, no extra letter-spacing).
* **Tabular numerals.** `.fs`, `.num`, `.fs-unit.num`, `.fs-row-meta`, `.fs-tag`, `.fs-item-meta`, `.fs-usage-kpi-val`, and chart footers set `font-variant-numeric: tabular-nums` so ticking clocks and token counters keep fixed horizontal alignment.
* **Type switches (Tip 007).** Short headings and titles (`.fs-main-title`, `.fs-now-title`, `.fs-persona-title`, `.fs-task-title`, `.fs-empty-title`, `.fs-prompt-title`) apply `text-wrap: balance`. Descriptions, inline hints, notices, and long copy (`.fs-row-desc`, `.fs-row-hint`, `.fs-notice`, `.fs-empty-desc`, `.fs-persona-desc`, `.fs-prompt-desc`, `.fs-task-prompt`, `.fs-diary-body`) apply `text-wrap: pretty`. `.fs` enables `line-break: strict`, `text-autospace: normal`, and `text-spacing-trim: trim-start` for Chinese and Latin mixed copy, and resets autospace/trim to `no-autospace` and `normal` inside `input`, `textarea`, `pre`, `code`, `.fs-report`, `.fs-kbd`, and `.fs-qj-input`.

## 4. Component Stylings & Geometry

### Concentric corner scale and continuous curvature (Tip 004)

Corner radii follow a concentric progression (`r = R - p`) from outer container down to inner controls:

| Layer | Radius | Representative classes |
|---|---|---|
| Outer shell | `16px` | `.fs`, `.fs.fs-standalone .fs-side`, `.fs.fs-settings .fs-side` |
| Section cards and dialogs | `14px` | `.fs-pane .fs-group`, `.fs-fold`, `.fs-onboarding`, `.fs-life-overview`, `.fs-qj-dialog`, `.fs-confirm-dialog` |
| Liquid-glass hero panels | `12px` | `.fs-usage-kpis`, `.fs-usage-daily`, `.fs-person-hero`, `.fs-persona-hero`, `.fs-qr img` |
| Sub-cards, docks, and grids | `10px` | `.fs-schedule`, `.fs-group .fs-fold`, `.fs-persona-card`, `.fs-task-card`, `.fs-diary-card`, `.fs-dock`, `.fs-sticker`, `.fs-bulk-bar`, `.fs-subpanel` |
| Inputs, selects, and step rows | `8px` | `.fs-input`, `.fs-native-input`, `.fs-number`, `.fs-select-trigger`, `.fs-seg`, `.fs-notice`, `.fs-step`, `.fs-shot`, `.fs-chat`, `.fs-qj-trigger` |
| Buttons, tabs, and logs | `6px` | `.fs-btn`, `.fs-tab`, `.fs-seg-ind`, `.fs-seg-btn`, `.fs-report`, `.fs-diag-row[data-level]` |
| Micro icons and keycaps | `4px` | `.fs-icon-btn`, `.fs-tab-key`, `.fs-kbd`, `.fs-number-steps button`, directional bubble tail corners |
| Pills, tracks, and avatars | `999px` or `50%` | `.fs-switch`, `.fs-tag`, `.fs-pill`, `.fs-person-pill`, `.fs-track`, `.fs-tab-ind`, `.fs-toast`, `.fs-dot` |

CSS adds `@supports (corner-shape: superellipse(1.25))` for rectangular shells, cards, dialogs, inputs, and buttons (`corner-shape: superellipse(1.25)`), while pills, switches, dots, and circular avatars stay round.

### Host-first progressive enhancement and zero-specificity reset

Controls delegate first to `@deepseek-ai/dsh-client-ui-primitives` (`Button`, `Switch`, `StateDot`, `Input`, `Checkbox`, `Pill`, `Tag`, `Menu`, `Modal`, and standard icons) and fall back to self-contained `.fs-*` elements when mounted in legacy hosts.

The baseline reset rule in `lib/panel.css` MUST stay at `(0,0,0)` specificity using `:where(.fs) :where(button,input,select,textarea){font:inherit;color:inherit}`. Higher specificity overrides host component styles and breaks host primary button fills (`--dsw-alias-button-primary-fill` and `--dsw-alias-label-primary-inverted`).

### SDF optical liquid glass (hero and floating elements only)

`LiquidGlassFilters` generates three thick-slab PNG displacement maps via `buildSdfDisplacementMap` using the Tip 010 `1.1 * rim * (1 - d / rim)^2.6` rim lens (`300x48` with `24px` radius, `16px` rim, scale `20` for `#fs-lg-pill`; `380x140` with `14px` radius, `24px` rim, scale `24` for `#fs-lg-card`; `760x86` with `14px` radius, `28px` rim, scale `28` for `#fs-lg-bar`) with subtle R/G/B channel dispersion ratios (`1.14`, `1.0`, `0.86`). It checks `CSS.supports("backdrop-filter", "url(#a)")`, decodes every map via `Image.decode()` before adding `fs-lg-url` on `document.documentElement`, and mounts once with module refcounting so duplicate SVG filter IDs do not occur when standalone and settings panels coexist.

CSS pairs base frosted filtering (`blur(...) saturate(180%) brightness(var(--fs-glass-bright))`) with `url(#fs-lg-...)` appended LAST under `html.fs-lg-url` so blur and color fold in one pass while rim bending stays crisp. Apply liquid glass exclusively to hero summary blocks (`.fs-life-overview`, `.fs-usage-kpis`, `.fs-usage-daily`, `.fs-person-hero`, `.fs-persona-hero`) and floating chrome (`.fs-side::before`, `.fs-tab-ind`, `.fs-toast`, `.fs-qj-dialog`, `.fs-confirm-dialog`, `.fs-tip-pop`), while standard `.fs-group` form cards remain solid stationery surfaces (`--bg-surface`). `@media (prefers-reduced-transparency: reduce)` disables `backdrop-filter` and ambient gradients automatically, collapsing all glass surfaces to `--bg-surface`, `--bg-sidebar`, and `--fs-surface-elevated`.

### Buttons, choice controls, and confirmations (Tips 001 and 020)

* **Buttons (Tip 001).** Fallback `.fs-btn` (`height: 28px`, `border-radius: 6px`) pairs a `1px` top highlight and bottom shadow with `:active:not(:disabled)` tactile press (`translateY(1px) scale(0.985)`). Host `.fs-native-btn` adds only `:active:not(:disabled){transform:scale(0.97)}` and never overrides host primary fill. Destructive confirm actions use `.fs-btn-danger-fill` (`background: var(--fs-danger-fill)` — `#b83c32` in dark, `var(--status-error)` in light — with `#ffffff` text) or `.fs-native-danger`. `IconButton` merges `extra.className` rather than overwriting base classes.
* **Choice controls (Tip 020).** Use `Seg` (`role="radiogroup"`, roving `tabIndex`, Arrow, Home, and End keyboard support, and a sliding `.fs-seg-ind`) for `2` to `4` short mutually exclusive options (such as retrieval fusion or QQ reply target). Use `Switch` (`30x18px` pill) for binary toggles. Use `Select` (`primitives.Menu` popover or native `<select>` with a fallback label for unmatched values) for longer or grouped lists. Password fields (`Secret`) include an `eye` and `eye-off` visibility button with `aria-pressed`.
* **Confirmations.** Every `useConfirm()` call MUST render `confirmNode` in the calling component's returned element tree (`test/client-lint.mjs` rule #82). Re-entering `useConfirm()` resolves prior pending promises as `false`. When `primitives.Modal` is unavailable, `useConfirm()` falls back to a styled in-DOM modal (`.fs-confirm-backdrop` and `.fs-confirm-dialog`) with `Esc` and backdrop dismissal, `Tab` focus trapping, safe `"取消"` default focus when `danger` is true, and focus restoration on close.
* **Keyboard focus rings and shortcuts.** Interactive buttons, tabs, disclosures (`summary.fs-step-head`, `summary.fs-fold-head`), and triggers share a unified `2px solid var(--fs-micro-accent)` `:focus-visible` outline (`outline-offset` tuned inside scrolling strips). Outside editable fields and open modals, `Cmd/Ctrl+K` opens the `QuickJumpDialog` command palette (multi-token navigation + `>` contextual commands + combobox ARIA + `.fs-qj-foot` hint bar), `/` focuses the first visible `[data-fs-search]` or search input in `.fs-pane`, and `Cmd/Ctrl+Z` triggers the latest active toast's Undo action.

### Directional bubbles, skeletons, empty states, toasts, and tooltips

* **Directional message bubbles (Tip 012).** Example chats (`.fs-chat`) align character lines left (`border-radius: 12px 12px 12px 4px`) and user lines (`[data-me]`) right (`border-radius: 12px 4px 12px 12px`). Consecutive `[data-grouped="true"]` turns tighten adjacent corners, and `.fs-chat-sep` plus `.fs-chat-opener` separate distinct scenes.
* **Delayed shimmer skeletons (Tip 017).** `Skeleton({ variant, rows })` supports `"group"`, `"list"`, `"cards"`, and `"hero"` layouts. `.fs-skel-wrap` waits `160ms` before fading in a `1.2s` shimmer sweep across `.fs-skel-card`, `.fs-skel-row`, `.fs-skel-line` (`.w-sm`, `.w-md`, `.w-lg`), `.fs-skel-pill`, and `.fs-skel-grid` so responses under `160ms` never flash loading states. Background refreshes apply `.fs-refetching` opacity feedback.
* **Structured empty states (Tip 022).** `Empty(arg)` accepts plain text or `{ icon, title, desc, action }` rendered inside `.fs-empty.fs-empty-card` with `.fs-empty-icon`, `.fs-empty-title`, `.fs-empty-desc`, and `.fs-empty-actions`. QuickJump empty search states echo the query and offer a `"清空搜索"` reset button.
* **Inline notices and progressive folds.** `ui.Notice({ title, desc, tone, action, onRetry })` standardizes inline alerts (`.fs-notice` with `error`, `warn`, and `info` tones plus `.fs-notice-actions`). `ui.Fold({ title, summary, defaultOpen, className }, ...kids)` renders native `<details class="fs-fold">` disclosures with right-aligned tabular `.fs-fold-meta` summaries and `interpolate-size: allow-keywords` height animation. Open `.fs-fold[open]` and `.fs-step[open]` containers (and their `::details-content`) switch to `overflow: visible` so downward tooltips on the last row are never clipped.
* **Bottom-center multi-tone toast stack and delayed-commit Undo (Tip 016).** `notify(text, opts)` mounts up to `3` liquid-glass pills inside `.fs-toast-stack` (`position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); z-index: 1100; flex-direction: column-reverse; gap: 8px; max-width: min(540px, calc(100vw - 32px))`) keyed by monotonic counter IDs. Each pill includes `.fs-toast-dot[data-tone=success|warn|error|info]`, hover/focus-paused timers, `.fs-toast-close` dismiss button, optional `.fs-toast-action` with `.fs-toast-progress` countdown bar (disabled under `prefers-reduced-motion: reduce`), optional at-most-once `opts.onCommit` (paired with `ui.undoable` for reversible deletions without confirmation modals), `[data-leaving=true]` exit transitions, and `role="alert"` with `aria-live="assertive"` for errors.
* **Accessible tooltips and inline hints (Tip 025).** `Row` renders `desc` inside an accessible `.fs-tip-wrap` popover triggered by a focusable `.fs-tip-trigger` (`Icon("info", 13)`, `240ms` open delay, `0ms` close delay, `display: none` when closed so hidden popovers never inflate container width, anchored full-width under `.fs-row` at `<=720px`). Critical billing, safety, or syntax constraints render permanently inline via `Row({ hint })` (`.fs-row-hint`) instead of hidden hover text.

## 5. Layout Principles

* **Container-query responsive shell.** `.fs-host` establishes `container-type: inline-size`. Above `720px`, the workbench caps at `1180px`, centers `.fs-main` at `max-width: 800px` with `32px` side padding, and lays rows out horizontally (`.fs-row-title` max `50%`, controls aligned right). At `@container (max-width: 720px)`, inputs and select anchors expand to `100%`, KPI grids collapse to `2` columns, sticky headers tighten (`44px` group row, `42px` subnav row), and QuickJump hides its text label and keycap.
* **Sticky two-tier navigation and scroll-driven edge masks.** `.fs-side` (`position: sticky; top: 0; z-index: 4`) stacks `.fs-group-row` (`48px`) with `.fs-group-nav`, QuickJump (`⌘K` on macOS, `Ctrl K` otherwise), and the guide toggle above `.fs-subnav-row` (`44px`) and `.fs-nav`. Under `@supports (animation-timeline: scroll(self inline))`, horizontal scroll strips apply `mask-image` edge fades (`--fade-size: 20px`) driven by `@property --fs-fade-start` and `--fs-fade-end`.
* **Zero-CLS state transitions (Tip 028).** `ChunkTab` resolves already-loaded chunks synchronously via `resolvedChunks` to prevent height collapse or spinner flashes between sibling subtabs. Fixed dimensions lock dynamic regions: `.fs-shot-stage` enforces `aspect-ratio: 16 / 10`, `.fs-usage-daily-foot` enforces `min-height: 40px`, `.fs-qr-box` preserves `#ffffff` `8px` quiet-zone padding around QR images, and `.fs-model-mt-slot` reserves `72px`.
* **Scroll reset and overlay stacking.** Switching tabs or subtabs resets `.fs-page-scroll` `scrollTop` to `0`. Floating overlays (`QuickJump` and `useConfirm`) mount at `.fs` root rather than inside `.fs-side` (`z-index: 4`) so sticky bars never trap modal backdrops (`z-index: 1050`).

## 6. Motion & Interaction

* **Semantic easing tokens (Tip 011).**
  * `--fs-ease-out` (`cubic-bezier(0.22, 1, 0.36, 1)`) drives entrances, pane slides, and hover transitions.
  * `--fs-ease-in` (`cubic-bezier(0.42, 0, 1, 1)`) drives exits and dismissed elements.
  * `--fs-ease-in-out` (`cubic-bezier(0.42, 0, 0.58, 1)`) drives on-screen state glides (`.fs-group-ind`, `.fs-tab-ind`, `.fs-seg-ind`).
  * `--fs-ease-spring-sm` (`cubic-bezier(0.2, 1.38, 0.35, 1)`) drives small snap toggles (`.fs-switch-thumb`).
  * Duration scale uses `--fs-dur-fast` (`150ms`), `--fs-dur-base` (`220ms`), and `--fs-dur-slow` (`280ms`).
* **Elastic modals and directional entrances (Tip 027).** Modal backdrops (`.fs-qj-backdrop`, `.fs-confirm-backdrop`) animate opacity separately from dialog spring-scale entrances (`.fs-qj-dialog`, `.fs-confirm-dialog`). Panes animate directionally (`data-dir` values `"1"`, `"-1"`, `"0"`) via `translate3d` and `opacity`. Collapsible `<details class="fs-step">` blocks animate `block-size` via `interpolate-size: allow-keywords` and stagger list rows at `25ms` increments up to `150ms`.
* **WAAPI FLIP lists.** `useFlipList(keySig)` tracks `[data-flip-key]` coordinates across renders, cancels prior active animations in a `WeakMap`, and animates position deltas over `240ms` via GPU-only `transform: translate3d(...)`. It skips animation when container width changes.
* **Reduced motion parity.** `@media (prefers-reduced-motion: reduce)` sets `transition: none` on controls and indicators, stops spinner and step stagger animations, disables hover and press `transform` scaling, and replaces sliding or elastic entrances with `150ms` `fs-fade-in` opacity fades. `useFlipList` skips animations when `prefersReducedMotion()` returns `true`.

## 7. Anti-Patterns (Banned)

1. **No emojis anywhere in UI labels, docs, or status badges.** Use `1.8px`-stroke geometric SVG icons (`Icon`, `FishSoulPanelIcon`) and `StateDot`.
2. **No `#4d6bfe`, `#4663f3`, or purple-blue neon glows.** `test/client-lint.mjs` fails if `#4d6bfe` appears in `lib/panel.css`.
3. **No pure black (`#000000`) fills.** Use `#151412` (`--bg-window`), `#1b1917` (`--bg-sidebar`), and `#22201d` (`--bg-surface`).
4. **No fabricated metrics or placeholder filler.** Every counter, timestamp, and quota bar binds to live `/api/plugins/fish-soul/*` payloads or renders an explicit empty or error state.
5. **No native-only `title` attributes hiding critical warnings.** Place essential safety, billing, or syntax guidance inline via `Row({ hint })` (`.fs-row-hint`) and secondary help inside focusable `.fs-tip-wrap` popovers.
6. **No blank `return null` loading voids.** Async panes render dimension-matched `Skeleton` layouts or an actionable error notice with a `"重试"` button.
7. **No instant spinner or skeleton flashes under `160ms`.** Delay `.fs-skel-wrap` visibility by `160ms` and resolve cached chunks synchronously in `ChunkTab`.
8. **No unconfirmed irreversible actions.** Destructive operations (session resets, platform logout, item or card deletion) require `useConfirm` (rendering `confirmNode` in-tree) or toast Undo recovery.
9. **No overriding host primary button fill or breaking zero-specificity reset.** Keep `:where(.fs) :where(button,input,select,textarea)` at specificity `(0,0,0)` so host `--dsw-alias-button-primary-fill` and `--dsw-alias-label-primary-inverted` stay intact.
10. **No `Inter` or generic serif fonts (`Times New Roman`, `Georgia`, `Garamond`), and no unguarded `react.useMemo` or `react.memo` or altered initial hook order in `FishSoulSection`.** Legacy hosts and `test/life-clock-refresh.mjs` depend on the exact hook sequence and minimal React mock surface.
