# Design System: dsh-fish-soul

The plugin ID is `dsh-fish-soul`, scoped under `.fs` and `.fs-page-shell` inside DeepSeek Harness.

## 1. Visual Theme & Atmosphere

The interface pairs cold architectural silver-gray minimalism with optical liquid glass. It sits at a balanced daily-application density (`6` on a `1` to `10` scale), restrained layout variance (`4` on a `1` to `10` scale), and fluid CSS and Web Animations API motion (`6` on a `1` to `10` scale).

The plugin runs inside DeepSeek Harness in two host slots that share the same visual rules: a settings modal view (`.fs.fs-settings`) and a standalone main workspace (`.fs-page-shell > .fs-page-scroll > .fs.fs-standalone`) capped at `1180px` wide with a centered `800px` task column. Signed-distance-field (SDF) optical liquid glass appears exclusively on hero blocks and floating elements over solid neutral backgrounds.

Theme polarity follows the host automatically. Dark mode is the default when no host theme attribute is present, and light mode activates under `html[data-ds-theme-source] body:not([data-ds-dark-theme])`.

## 2. Color Palette & Roles

Every color token comes from `lib/panel.css` and enforces a single neutral-contrast accent with zero blue brand hues.

### Dark mode palette (default)

| Descriptive name | Exact value | CSS token | Functional role |
|---|---|---|---|
| Obsidian Slate Canvas | `#0b0c0e` | `--bg-window` | Standalone outer viewport background (`.fs-page-shell`) |
| Deep Graphite Rail | `#111215` | `--bg-sidebar` | Root workbench frame, sticky header base, and report code blocks |
| Elevated Charcoal Container | `#17181c` | `--bg-surface` | Setting group cards (`.fs-group`), onboarding container, and life settings card |
| Lifted Slate Layer | `#1e2025` | `--fs-surface-elevated` | QuickJump and confirm dialogs, open persona cards, and toast container base |
| Recessed Control Well | `#101114` | `--bg-control` | Inputs, numeric steppers, select triggers, segmented tracks, and inverted accent ink (`--fg-on-accent`, `--fs-switch-thumb-on`) |
| Frosted Silver Ink | `#f3f4f6` | `--fg-primary` | Primary labels, headings, active counters, and input values |
| Cool Ash Text | `#9ca1ac` | `--fg-secondary` | Resting tabs, unit annotations, descriptions, and diagnostic copy |
| Muted Pewter Text | `#6c727f` | `--fg-tertiary` | Group titles, row metadata, placeholders, chart ticks, and idle status dots |
| Brushed Platinum Accent | `#e4e6eb` | `--accent` | Primary fallback buttons, active switches, progress fills, and focus rings (`color-mix(in srgb, var(--accent) 22%, transparent)`); hovers to `#ffffff` (`--accent-hover`), micro-accent `#d4d8e0` (`--fs-micro-accent`) |
| Dark Hairline Border | `rgba(255, 255, 255, 0.075)` | `--border-hairline` | `1px` row dividers and group borders (`--fs-line`) |
| Dark Subtle Border | `rgba(255, 255, 255, 0.14)` | `--border-subtle` | Input strokes, workbench frame border, and strong dividers (`--fs-line-strong`) |
| Dark Interactive Wash | `rgba(255, 255, 255, 0.055)` / `rgba(255, 255, 255, 0.095)` | `--bg-hover` / `--bg-active` | Hover and pressed control backgrounds |
| Emerald Mist Status | `#45b884` | `--status-success` | Healthy connection dots, completed onboarding checks, and long-term storage bars |
| Warm Amber Status | `#e2a44c` | `--status-warn` | Stale indexes, available update dots, and warning quota thresholds |
| Coral Crimson Status | `#e05d52` | `--status-error` | Error alerts, destructive buttons, failed chart bars, and danger quota states |

Dark optical glass tokens use `--fs-glass-bg` (`linear-gradient(180deg, rgba(28, 30, 36, 0.68), rgba(17, 18, 22, 0.60))`), `--fs-glass-wash` (`radial-gradient(95% 80% at 14% 0%, rgba(226, 232, 240, 0.065), transparent 58%), radial-gradient(75% 70% at 90% 0%, rgba(255, 255, 255, 0.035), transparent 55%)`), `--fs-glass-border` (`rgba(255, 255, 255, 0.15)`), `--fs-glass-sep` (`rgba(255, 255, 255, 0.08)`), `--fs-fresnel-tl` (`rgba(255, 255, 255, 0.36)`), `--fs-fresnel-edge` (`rgba(255, 255, 255, 0.13)`), `--fs-fresnel-br` (`rgba(255, 255, 255, 0.16)`), `--fs-rim-top` (`rgba(255, 255, 255, 0.085)`), and `--fs-rim-soft` (`rgba(255, 255, 255, 0.05)`).

### Light mode palette (host theme override)

| Descriptive name | Exact value | CSS token | Functional role |
|---|---|---|---|
| Alabaster Mist Canvas | `#f5f6f8` | `--bg-window` | Standalone outer viewport background |
| Cool Vapor Rail | `#edeff3` | `--bg-sidebar` | Root workbench frame, sticky header base, and report code blocks |
| Crisp Porcelain Container | `#ffffff` | `--bg-surface` | Cards, elevated dialogs (`--fs-surface-elevated`), inactive switch thumbs, and inverted button text (`--fg-on-accent`, `--fs-switch-thumb-on`) |
| Cloud Control Well | `#f2f4f7` | `--bg-control` | Inputs, numeric boxes, selects, and segmented control tracks |
| Deep Carbon Ink | `#14161a` | `--fg-primary` | Primary labels, headings, active metrics, and hover accent (`--accent-hover`) |
| Slate Graphite Text | `#4e5460` | `--fg-secondary` | Resting tabs, unit labels, and secondary descriptions |
| Cool Quartz Text | `#767d8b` | `--fg-tertiary` | Group headers, metadata, placeholders, and chart axis ticks |
| Anthracite Charcoal Accent | `#272a30` | `--accent` | Active toggles, primary fallback buttons, progress bars, and focus rings; micro-accent `#181a1f` (`--fs-micro-accent`) |
| Slate Hairline Border | `rgba(15, 23, 42, 0.075)` | `--border-hairline` | `1px` row dividers and subtle separators (`--fs-line`) |
| Slate Subtle Border | `rgba(15, 23, 42, 0.135)` | `--border-subtle` | Input outlines and container strokes (`--fs-line-strong`) |
| Slate Interactive Wash | `rgba(15, 23, 42, 0.045)` / `rgba(15, 23, 42, 0.085)` | `--bg-hover` / `--bg-active` | Hover and pressed state washes |
| Forest Jade Status | `#1f8a5e` | `--status-success` | Healthy states and completed checklist indicators |
| Burnished Ochre Status | `#b86e14` | `--status-warn` | Warnings, non-renewable auth tags, and threshold alerts |
| Vermilion Brick Status | `#cc3e36` | `--status-error` | Errors, destructive confirmations, and failure bars |

Light optical glass tokens use `--fs-glass-bg` (`linear-gradient(180deg, rgba(255, 255, 255, 0.86), rgba(246, 248, 251, 0.70))`), `--fs-glass-wash` (`radial-gradient(95% 80% at 14% 0%, rgba(255, 255, 255, 0.72), transparent 58%), radial-gradient(75% 70% at 92% 0%, rgba(148, 163, 184, 0.08), transparent 55%)`), `--fs-glass-border` (`rgba(15, 23, 42, 0.11)`), `--fs-glass-sep` (`rgba(15, 23, 42, 0.075)`), `--fs-fresnel-tl` (`rgba(255, 255, 255, 0.98)`), `--fs-fresnel-edge` (`rgba(255, 255, 255, 0.72)`), `--fs-fresnel-br` (`rgba(15, 23, 42, 0.09)`), `--fs-rim-top` (`rgba(255, 255, 255, 0.96)`), and `--fs-rim-soft` (`rgba(255, 255, 255, 0.92)`).

### Zero-blue and single-accent discipline

`#4d6bfe` is strictly banned in `lib/panel.css` and enforced by `test/client-lint.mjs`. Interactive focus, active selection, and primary action contrast rely solely on the neutral `--accent` (`#e4e6eb` dark, `#272a30` light). Semantic status colors (`--status-success`, `--status-warn`, `--status-error`) appear only on status dots, error banners, threshold bars, toast indicators, and failure chart bars.

## 3. Typography Rules

* **Font stacks.** UI text inherits the host system sans-serif stack on `.fs` (`13px` size, `20px` line-height, `-webkit-font-smoothing: antialiased`). Monospace blocks (`.fs-report`, `.fs-kbd`) use `--fs-mono` (`"JetBrains Mono", SFMono-Regular, ui-monospace, Menlo, Consolas, "Liberation Mono", monospace`).
* **Scale hierarchy.** Main section titles (`.fs-main-title`) sit at `16px` (`24px` line-height, weight `600`, `-0.015em` tracking). Hero headings (`.fs-now-title`, `.fs-person-hero-name`, `.fs-usage-kpi-val`) sit at `15px` to `16px` (`21px` to `22px` line-height, weight `600`). Row titles and list copy sit at `13px` (`20px` line-height). Group headings (`.fs-group-head`) sit at `12px` (`18px` line-height, weight `600`, `+0.02em` tracking). Descriptions, metadata, and units sit at `12px` (`18px` line-height). Badges, chart ticks, and axis labels sit at `11px` (`15px` to `16px` line-height).
* **Tabular numerals.** `.fs`, `.num`, `.fs-unit.num`, `.fs-row-meta`, `.fs-tag`, `.fs-item-meta`, `.fs-usage-kpi-val`, and chart footers set `font-variant-numeric: tabular-nums` so ticking clocks and token counters keep fixed horizontal alignment.
* **Type switches (Tip 007).** Short headings and titles (`.fs-main-title`, `.fs-now-title`, `.fs-persona-title`, `.fs-task-title`, `.fs-empty-title`, `.fs-prompt-title`) apply `text-wrap: balance`. Descriptions, inline hints, notices, and long copy (`.fs-row-desc`, `.fs-row-hint`, `.fs-notice`, `.fs-empty-desc`, `.fs-persona-desc`, `.fs-prompt-desc`, `.fs-task-prompt`, `.fs-diary-body`) apply `text-wrap: pretty`. `.fs` enables `text-autospace: normal` and `text-spacing-trim: trim-start` for Chinese and Latin mixed copy, and resets both to `no-autospace` and `normal` inside `input`, `textarea`, `pre`, `code`, `.fs-report`, and `.fs-kbd`.

## 4. Component Stylings & Geometry

### Concentric corner scale and continuous curvature (Tip 004)

Corner radii follow a concentric progression (`r = R - p`) from outer container down to inner controls:

| Layer | Radius | Representative classes |
|---|---|---|
| Outer shell | `16px` | `.fs`, `.fs.fs-standalone .fs-side`, `.fs.fs-settings .fs-side` |
| Section cards and dialogs | `14px` | `.fs-pane .fs-group`, `.fs-onboarding`, `.fs-life-overview`, `.fs-qj-dialog`, `.fs-confirm-dialog` |
| Liquid-glass hero panels | `12px` | `.fs-usage-kpis`, `.fs-usage-daily`, `.fs-person-hero`, `.fs-persona-hero`, `.fs-qr img` |
| Sub-cards, docks, and grids | `10px` | `.fs-schedule`, `.fs-persona-card`, `.fs-task-card`, `.fs-diary-card`, `.fs-dock`, `.fs-sticker`, `.fs-bulk-bar`, `.fs-subpanel` |
| Inputs, selects, and step rows | `8px` | `.fs-input`, `.fs-native-input`, `.fs-number`, `.fs-select-trigger`, `.fs-seg`, `.fs-notice`, `.fs-step`, `.fs-shot`, `.fs-chat`, `.fs-qj-trigger` |
| Buttons, tabs, and logs | `6px` | `.fs-btn`, `.fs-tab`, `.fs-seg-ind`, `.fs-seg-btn`, `.fs-report`, `.fs-diag-row[data-level]` |
| Micro icons and keycaps | `4px` | `.fs-icon-btn`, `.fs-tab-key`, `.fs-kbd`, `.fs-number-steps button`, directional bubble tail corners |
| Pills, tracks, and avatars | `999px` or `50%` | `.fs-switch`, `.fs-tag`, `.fs-pill`, `.fs-person-pill`, `.fs-track`, `.fs-tab-ind`, `.fs-toast`, `.fs-dot` |

CSS adds `@supports (corner-shape: superellipse(1.25))` for rectangular shells, cards, dialogs, inputs, and buttons (`corner-shape: superellipse(1.25)`), while pills, switches, dots, and circular avatars stay round.

### Host-first progressive enhancement and zero-specificity reset

Controls delegate first to `@deepseek-ai/dsh-client-ui-primitives` (`Button`, `Switch`, `StateDot`, `Input`, `Checkbox`, `Pill`, `Tag`, `Menu`, `Modal`, and standard icons) and fall back to self-contained `.fs-*` elements when mounted in legacy hosts.

The baseline reset rule in `lib/panel.css` MUST stay at `(0,0,0)` specificity using `:where(.fs) :where(button,input,select,textarea){font:inherit;color:inherit}`. Higher specificity overrides host component styles and breaks host primary button fills (`--dsw-alias-button-primary-fill` and `--dsw-alias-label-primary-inverted`).

### SDF optical liquid glass (hero and floating elements only)

`LiquidGlassFilters` generates two PNG displacement maps via `buildSdfDisplacementMap` (`220x60` with `30px` radius, `18px` bevel, and scale `14` for `#fs-lg-pill`; `360x180` with `18px` radius, `22px` bevel, and scale `10` for `#fs-lg-card`) with R/G/B channel dispersion ratios (`1.12`, `1.0`, `0.88`). It mounts once with module refcounting so duplicate SVG filter IDs do not occur when standalone and settings panels coexist.

CSS pairs `backdrop-filter: url(#fs-lg-card)` or `url(#fs-lg-pill)` with a `1px` Fresnel rim (`::after` diagonal gradient masked to `1px` padding). Apply liquid glass only to hero summary blocks (`.fs-life-overview`, `.fs-usage-kpis`, `.fs-usage-daily`, `.fs-person-hero`, `.fs-persona-hero`) and floating chrome (`.fs-side::before`, `.fs-tab-ind`, `.fs-toast`). Standard form groups remain solid flat cards (`--bg-surface`).

### Buttons, choice controls, and confirmations (Tips 001 and 020)

* **Buttons (Tip 001).** Fallback `.fs-btn` (`height: 28px`, `border-radius: 6px`) pairs a `1px` top highlight and bottom shadow with `:active:not(:disabled)` tactile press (`translateY(1px) scale(0.985)`). Host `.fs-native-btn` adds only `:active:not(:disabled){transform:scale(0.97)}` and never overrides host primary fill. Destructive confirm actions use `.fs-btn-danger-fill` (`background: var(--status-error); color: #ffffff`) or `.fs-native-danger`. `IconButton` merges `extra.className` rather than overwriting base classes.
* **Choice controls (Tip 020).** Use `Seg` (`role="radiogroup"`, roving `tabIndex`, Arrow, Home, and End keyboard support, and a sliding `.fs-seg-ind`) for `2` to `4` short mutually exclusive options (such as retrieval fusion or QQ reply target). Use `Switch` (`30x18px` pill) for binary toggles. Use `Select` (`primitives.Menu` popover or native `<select>` with a fallback label for unmatched values) for longer or grouped lists. Password fields (`Secret`) include an `eye` and `eye-off` visibility button with `aria-pressed`.
* **Confirmations.** Every `useConfirm()` call MUST render `confirmNode` in the calling component's returned element tree (`test/client-lint.mjs` rule #82). Re-entering `useConfirm()` resolves prior pending promises as `false`. When `primitives.Modal` is unavailable, `useConfirm()` falls back to a styled in-DOM modal (`.fs-confirm-backdrop` and `.fs-confirm-dialog`) with `Esc` and backdrop dismissal.

### Directional bubbles, skeletons, empty states, toasts, and tooltips

* **Directional message bubbles (Tip 012).** Example chats (`.fs-chat`) align character lines left (`border-radius: 12px 12px 12px 4px`) and user lines (`[data-me]`) right (`border-radius: 12px 4px 12px 12px`). Consecutive `[data-grouped="true"]` turns tighten adjacent corners, and `.fs-chat-sep` plus `.fs-chat-opener` separate distinct scenes.
* **Delayed shimmer skeletons (Tip 017).** `Skeleton({ variant, rows })` supports `"group"`, `"list"`, `"cards"`, and `"hero"` layouts. `.fs-skel-wrap` waits `160ms` before fading in a `1.2s` shimmer sweep across `.fs-skel-card`, `.fs-skel-row`, `.fs-skel-line` (`.w-sm`, `.w-md`, `.w-lg`), `.fs-skel-pill`, and `.fs-skel-grid` so responses under `160ms` never flash loading states. Background refreshes apply `.fs-refetching` opacity feedback.
* **Structured empty states (Tip 022).** `Empty(arg)` accepts plain text or `{ icon, title, desc, action }` rendered inside `.fs-empty.fs-empty-card` with `.fs-empty-icon`, `.fs-empty-title`, `.fs-empty-desc`, and `.fs-empty-actions`. QuickJump empty search states echo the query and offer a `"清空搜索"` reset button.
* **Bottom-center multi-tone toast stack (Tip 016).** `notify(text, opts)` mounts up to `3` liquid-glass pills inside `.fs-toast-stack` (`position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); z-index: 1100; flex-direction: column-reverse; gap: 8px; max-width: min(540px, calc(100vw - 32px))`) keyed by monotonic counter IDs. Each pill includes `.fs-toast-dot[data-tone=success|warn|error|info]`, hover-to-pause timers, `.fs-toast-close` dismiss button, optional `.fs-toast-action` for Undo or Retry, `[data-leaving=true]` exit transitions, and `role="alert"` with `aria-live="assertive"` for errors.
* **Accessible tooltips and inline hints (Tip 025).** `Row` renders `desc` inside an accessible `.fs-tip-wrap` popover triggered by a focusable `.fs-tip-trigger` (`Icon("info", 13)`, `240ms` open delay, `0ms` close delay, viewport-clamped `.fs-tip-pop`). Critical billing, safety, or syntax constraints render permanently inline via `Row({ hint })` (`.fs-row-hint`) instead of hidden hover text.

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
3. **No pure black (`#000000`) fills.** Use `#0b0c0e` (`--bg-window`), `#111215` (`--bg-sidebar`), and `#17181c` (`--bg-surface`).
4. **No fabricated metrics or placeholder filler.** Every counter, timestamp, and quota bar binds to live `/api/plugins/fish-soul/*` payloads or renders an explicit empty or error state.
5. **No native-only `title` attributes hiding critical warnings.** Place essential safety, billing, or syntax guidance inline via `Row({ hint })` (`.fs-row-hint`) and secondary help inside focusable `.fs-tip-wrap` popovers.
6. **No blank `return null` loading voids.** Async panes render dimension-matched `Skeleton` layouts or an actionable error notice with a `"重试"` button.
7. **No instant spinner or skeleton flashes under `160ms`.** Delay `.fs-skel-wrap` visibility by `160ms` and resolve cached chunks synchronously in `ChunkTab`.
8. **No unconfirmed irreversible actions.** Destructive operations (session resets, platform logout, item or card deletion) require `useConfirm` (rendering `confirmNode` in-tree) or toast Undo recovery.
9. **No overriding host primary button fill or breaking zero-specificity reset.** Keep `:where(.fs) :where(button,input,select,textarea)` at specificity `(0,0,0)` so host `--dsw-alias-button-primary-fill` and `--dsw-alias-label-primary-inverted` stay intact.
10. **No `Inter` or generic serif fonts (`Times New Roman`, `Georgia`, `Garamond`), and no unguarded `react.useMemo` or `react.memo` or altered initial hook order in `FishSoulSection`.** Legacy hosts and `test/life-clock-refresh.mjs` depend on the exact hook sequence and minimal React mock surface.
