# Ingot design system

Direction: a Swiss fixed-income clearing desk. A withdrawal-queue ticket is treated as a short-dated zero-coupon
bill: it has a face value, a maturity of 1 to 14 days, and a discount. The interface is a statement of account.

Source of truth: [`tokens.css`](tokens.css) (values), [`base.css`](base.css) (components). This file explains how
to use them. Nothing loads from a third party; the pages run under `default-src 'none'; script-src 'self';
style-src 'self'; font-src 'self'`, so there is no inline script, no inline style and no web font request.

## 1. Four rules

1. **One accent, two meanings.** `--accent` (emerald) marks a verified status and a positive amount saved. Nothing
   else: not buttons, not links, not charts, not hover.
2. **Numbers are set in mono.** Every price, bps, hash, address and wei value uses `.num` (JetBrains Mono,
   `tabular-nums`), so columns align on the digit.
3. **Negatives are not coloured.** A result that is worse for the user is printed in full ink with an explicit sign
   and a plain label ("DEX route pays more"). There is no red.
4. **Hairlines, not shadows.** Borders are 1px. Elevation is a surface step. A shadow exists only on things that
   float: tooltip, menu, dialog.

## 2. Colour tokens

| Token | Dark (default) | Light | Use |
|---|---|---|---|
| `--bg` | `#08090B` | `#F6F5F1` | Page ground |
| `--surface` | `#0F1115` | `#FFFFFF` | Cards, tables, panels |
| `--surface-2` | `#14171C` | `#FAF9F6` | Inset wells, table header, code |
| `--surface-3` | `#1B1F26` | `#EFEEE9` | Hover, pressed |
| `--overlay` | `#181B21` | `#FFFFFF` | Tooltip, menu, dialog |
| `--scrim` | `rgba(4,5,7,.72)` | `rgba(15,23,42,.36)` | Behind a dialog |
| `--border` | `rgba(255,255,255,.08)` | `rgba(15,23,42,.10)` | Default hairline |
| `--border-strong` | `rgba(255,255,255,.16)` | `rgba(15,23,42,.18)` | Controls, emphasised cells |
| `--border-ink` | `rgba(255,255,255,.32)` | `rgba(15,23,42,.40)` | Hovered control, chart axis |
| `--text` | `#ECEEF1` (16.9:1) | `#0F172A` (16.3:1) | Primary text, figures |
| `--text-2` | `#A6ACB6` (8.6:1) | `#475569` (7.0:1) | Secondary text |
| `--text-3` | `#7E8592` (5.3:1) | `#5B6576` (4.9:1) | Captions, units, placeholders |
| `--action` / `--action-text` | `#ECEEF1` / `#08090B` | `#0F172A` / `#FFFFFF` | Primary button: ink, not accent |
| `--accent` | `#10B981` | `#16A34A` | Dots, strokes, fills |
| `--accent-text` | `#10B981` | `#15803D` | Accent as text (4.6:1 on light ground) |
| `--accent-tint` / `--accent-line` | 10% / 36% of accent | 8% / 36% | Verified block ground and border |
| `--focus` | `#ECEEF1` | `#0F172A` | Focus ring |
| `--hatch` | `rgba(255,255,255,.05)` | `rgba(15,23,42,.05)` | Diagonal hatch on flagged rows |

Theme: `<html data-theme="dark|light">`. [`theme.js`](theme.js) sets it before first paint from
`localStorage["qrfq-theme"]`, default dark. The toggle swaps the attribute; no transition, no reload.

## 3. Type

Sans: `Inter`, `Geist`, then the system UI stack. Mono: `JetBrains Mono`, `Geist Mono`, then the system mono stack.
Weights 400, 500, 600 only.

| Token | Size / line | Use |
|---|---|---|
| `--t-micro` | 12 / 16 | Table headers, units, uppercase labels (`.label`, tracking 0.04em) |
| `--t-small` | 13 / 20 | Dense UI text, mono data |
| `--t-body` | 14 / 22 | App body |
| `--t-read` | 16 / 26 | Landing body copy |
| `--t-title` | 20 / 28 | Panel and view titles |
| `--t-head` | 28 / 34 | Landing section headings |
| `--t-figure` | clamp(28, 3.2vw, 40) | Proceeds, TVL |
| `--t-display` | clamp(34, 4.4vw, 56) / 1.06 | Landing h1, tracking -0.022em |

Eight steps, nothing in between. Headings are sentence case. No emoji, no exclamation marks.

**Self-hosting the fonts (optional, not yet bundled).** No `.woff2` files are checked into `web/queue/fonts/` yet. To self-host, drop `Inter-Variable.woff2` and `JetBrainsMono-Variable.woff2` into `web/queue/fonts/` and
add two `@font-face` rules at the top of `tokens.css` with `font-display: swap`. Until then the stacks fall back to
installed or system fonts; layout does not depend on the family.

## 4. Space, shape, layout

- Spacing: 4px grid (`--s-1` 4, `--s-2` 8, `--s-3` 12, `--s-4` 16, `--s-5` 20, `--s-6` 24, `--s-8` 32, `--s-10` 40,
  `--s-12` 48, `--s-16` 64, `--s-24` 96, `--s-32` 128).
- Radii: `--r-1` 2px (chips), `--r-2` 4px (controls), `--r-3` 6px (panels). Nothing is pill-shaped.
- Page: `--page-max` 1200px (landing), 1440px (app); gutter `clamp(16px, 4vw, 32px)`.
- Controls: 36px high; primary actions and touch targets 44px. Table rows 40px. The Exit card is 520px wide.
- Breakpoints: 640 (forms to one column), 720 (ledger rows stack), 860 (app tabs move to a second row; flow diagram
  turns vertical), 1080 (two-column grids collapse). Verified from 375 to 1440px with no horizontal scroll.

## 5. Motion

| Token | Value | Use |
|---|---|---|
| `--ease-out` | `cubic-bezier(0.2, 0, 0, 1)` | Everything that enters or responds |
| `--ease-in-out` | `cubic-bezier(0.4, 0, 0.2, 1)` | Position changes |
| `--d-fast` | 100ms | Hover, press |
| `--d-base` | 160ms | Disclosure |
| `--d-slow` | 240ms | Panel enter |

Only colour, background, border and opacity animate. Nothing bounces, scales or slides. Tab changes are instant.
Under `prefers-reduced-motion: reduce` all three durations are 0 and the skeleton stops pulsing.

## 6. Components and their states

| Component | Class | Rest | Hover | Focus | Disabled |
|---|---|---|---|---|---|
| Primary button | `.btn .btn-primary` | Ink fill (`--action`) | `--action-hover` | 2px `--focus` ring, 2px offset | `--surface-2` fill, dashed `--border`, `--text-3`, `not-allowed` |
| Secondary button | `.btn .btn-secondary` | `--border-strong` outline | `--surface-3`, `--border-ink` | as above | as above |
| Ghost / icon | `.btn-ghost`, `.icon-btn` | Ghost: no border. Icon: 36px square, `--border` | `--surface-3`, ink text | as above | n/a |
| Segmented control | `.seg` (`role="radiogroup"`) | Selected option on `--surface`, ink text | `--text` | Roving tabindex, arrow keys | n/a |
| Input, select | `.input`, `.select` in `.field` | `--border-strong` | `--border-ink` | Border becomes `--focus` | n/a |
| Field message | `.field-hint`, `.field-error` | `--text-3` | n/a | n/a | Error: ink text, weight 500; the input gets `aria-invalid` and a dashed ink border |
| Chip | `.chip` + `--verified`, `--open`, `--caution`, `--sev-high/medium/low` | Outline only; `--verified` is the one accent chip | n/a | n/a | n/a |
| Status dot | `.dot`, `.dot--verified`, `.dot--open` | Filled accent = verified; hollow ink ring = open or stale | n/a | n/a | n/a |
| Table | `.table` in `.table-wrap` | Hairline rows, `--surface-2` header | Row `--surface-2` | n/a | `.is-flagged`: hatch ground, for quotes that are not comparable |
| Key-value list | `.kv` / `.kv-row` | Label left, `.num` value right; wraps under 375px | n/a | n/a | n/a |
| Tabs | `[role="tablist"]` | `--text-2` | `--text` | Arrow keys, Home, End | Selected: ink text, 2px ink underline |
| Drawer | `details.drawer` | Collapsed by default (hashes, signature) | `--surface-2` summary | Native | n/a |
| Code block | `.code` with `.copy-btn` | `--surface-2`, mono 13px | n/a | n/a | Copy confirms in place for 1.6 s (`data-copied="true"`) |
| Chart | `.chart` (SVG, drawn at container width) | Ink and gray lines; dashed for references | Crosshair and tooltip | ←/→, Home, End, Esc | n/a |
| Dialog | `dialog.dialog` | `--overlay`, `--shadow-float`, `--scrim` | n/a | Focus trapped by `<dialog>` | n/a |

## 7. State patterns

Every data region has exactly one of these at any time. All are built by `stateBlock()` and `skeletonRows()` in
[`core.js`](core.js).

| State | Looks like | Copy pattern |
|---|---|---|
| **Loading** | `.skeleton` bars in the shape of the content; opacity pulse 1 → 0.45 | No text |
| **Loaded** | Content | n/a |
| **Stale** | Content stays; hollow dot in the header; `.banner` above the view | "Data is 4 min old. The data service is not responding; figures below are the last received." |
| **Empty** | `.state` (dashed border, no icon colour) | What is absent and what to do: "No pending tickets match this filter." + Clear filter |
| **Error** | `.state--error` (dashed `--border-ink`, hatched ground, cross icon, ink title) | What failed, whether anything moved, one action: "Quote unavailable. Nothing was signed or sent." + Retry |
| **Simulation failed** | `.state--sim-failed`, same treatment as error | Revert name in mono, then plain language: "Simulation failed: SlippageExceeded. Proceeds would be below your minSellerPayout. No transaction was sent." + Run again |
| **Simulation passed / verified** | `.state--ok` (`--accent-tint` ground, `--accent-line` border, check icon) | "Pre-flight passed at block 26,582,409." |
| **Unavailable before launch** | Disabled primary button, dashed | "Submit is disabled before mainnet launch" |
| **Offline** | Same as stale, plus the browser's `offline` event | "You are offline." |

Rules: an error never removes data that is still valid; it is shown beside it. No toast is the only carrier of an
error. No state uses red or amber fills.

## 8. Numbers

- Token amounts are `BigInt` end to end; decimals appear only at formatting time (`fmtUnits`).
- Show the unit beside the figure in `--text-2`, never inside the number.
- Discounts and fees in bps with two decimals; a cost is written `−0.99 bps` (true minus sign), a saving `+$1,235.79`
  in `--accent-text`.
- Wei values and hashes wrap (`overflow-wrap: anywhere`) and are never truncated where they are meant to be checked;
  addresses in running UI are shortened to `0x1234…ABCD`; full values are in the calldata block and the hash drawer.
- Anything modelled rather than quoted is labelled where it appears ("Modelled at 10% APR; no makers are live").

## 9. Mark and wordmark

[`logo.svg`](logo.svg), 32 × 32, 2px square-capped strokes: an open frame, top and bottom, and one horizontal line
passing through it. The frame is the singleton, which holds nothing; the line is value settling through it. The
inline version in the page headers uses `currentColor` and follows the theme. Wordmark: the brand name in the sans
face, 15px, weight 600, tracking -0.022em, set to the right of the mark with an 8px gap. Clear space: half the mark's width.
Minimum size: 16px.

The brand name and domain are one constant, `BRAND` in `core.js`. The brief left them as placeholders; set them there.

## 10. Accessibility

- Contrast: all text tokens meet WCAG AA on both grounds (ratios in §2).
- Keyboard: skip link; ARIA tabs with arrow keys; radio groups with roving tabindex; charts readable by arrow keys;
  the wallet picker is a native `<dialog>`.
- Focus: 2px ring in `--focus`, 2px offset, on `:focus-visible` only.
- Live regions: quote, comparison, pre-flight, maker output, estimator output and chart tooltips are `aria-live="polite"`.
- Motion: honoured as in §5.
- Targets: primary actions use `.btn-lg` (44px).

## 11. Voice

Plain declarative sentences. State what is true, what is modelled, and what is not live. No superlatives, no
urgency, no "revolutionary", no "unlock". A sentence that would not appear in a clearing-house notice does not
appear here.

## 12. Files

| File | Role |
|---|---|
| `tokens.css` | All design tokens, both themes |
| `base.css` | Reset and components |
| `landing.css`, `landing.js`, `../queue.html` | Landing page `/` |
| `app.css`, `app.js`, `app.html` | App shell: Exit, Markets, Makers, Security (`/app#exit` …) |
| `core.js` | DOM builders (text nodes only), BigInt math, formatters, API client, snapshot store, charts, wallet discovery |
| `theme.js` | Pre-paint theme |
| `logo.svg` | App icon |
