# DESIGN.md — PawPilot + CareDay design decision record

**Decision:** **Refinement** of the incumbent identity, not a redesign.
**Scope:** the 8 surfaces in `app/tests/browser.test.mjs` — `#/`, `#/passport`,
`#/transparency`, `#/anti-abuse`, `#/embed`, `#/model`, `embed.html`, and
`embed-demo.html`.
**Constraints honoured:** vanilla ES modules, zero npm dependencies, static build
via `node app/scripts/build.mjs`, `app/_headers` `default-src 'self'` and
`font-src 'self'`. No external assets, fonts, analytics, or network hosts were
added. All data, model artifacts, labels and copy remain `FIXTURE_SYNTHETIC`.

## 1. Identity lock

The incumbent identity is warm, human and evidence-first: a resilient paper-and-forest
care passport rather than a clinical dashboard.

| Token | Value |
|---|---|
| Dominant surfaces | page `--color-bg: #faf6ed` warm paper · card `--color-surface: #ffffff` · alt surface `--color-surface-alt: #f1e9da` oat |
| Ink | `--color-ink: #1b2a20` forest-black · soft `#3f5046` · muted `#57675d` |
| Primary / accent | forest `--color-primary: #1d5b3a` / `#133f28` · burnt-terracotta `--color-accent: #b4440c` / `#8a3008` |
| Status | ok/warn/danger `#17603a` / `#8a4b08` / `#9b1c1c` on explicit tinted backgrounds and borders |
| Type | body: `system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif` (16px/1.55); display: `"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif`; data/hashes: `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` |
| Spacing / shape | 4–8px rhythm; 12/14/16/18/24px padding; 18px cards; 10–14px fields/details; pill 999px buttons and badges; 1px soft borders |
| Signature motif | paw mark + inline rescue illustration, serif “Care Passport” numerals, paper cards with forest primary, terracotta attention marks, tinted status callouts and transparent split bars |

**Dark theme:** added as an explicit second token set in `:root` under
`@media (prefers-color-scheme: dark)` — elevation surfaces `#101712` / `#18211b` /
`#222e26` with dedicated ink, primary, accent, status, focus, selection, scrollbar
and border contrast tokens. It is not a mechanical inversion and is gated by
`scripts/check_contrast.mjs`.

**Typography decision:** keep the incumbent system/self-hosted-free font stack.
A custom display face would require committing a webfont and increasing the offline
precache; the honest cost is **0 B added**, vs a new font asset plus build/copy/font
config changes. The system stack already satisfies the “warm, human, no external
assets or fonts” rule.

## 2. Surface modes

| Surface | Mode | Primary job |
|---|---|---|
| `#/` Home | **Persuade** | Explain the promise and route to Passport / Transparency |
| `#/passport` | **Operate** | Upload, validate, infer, checkout and ledger operations |
| `#/transparency` | **Read** | Inspect the generated money flow and adjust declared assumptions |
| `#/anti-abuse` | **Operate** | Generate synthetic profiles and inspect deterministic verdicts/curve |
| `#/embed` | **Read** | Explain the sandbox contract and copy the iframe snippet |
| `#/model` | **Read** | Audit evidence, gates, parity, limitations and disclosure |
| `embed.html` | **Operate** | Compact in-iframe estimate + simulated payment |
| `embed-demo.html` | **Experience** | Host-page sandbox demonstration and message receipt |

## 3. Diagnostic baseline (before → after)

Scoring rubric: 5 technical dimensions each 0–4 = **/20**; UX rubric =
Nielsen heuristics /10 + cognitive-load limits /5 + 5 persona walkthroughs /5 =
**/20**.

### Technical dimensions

| Dimension | Before | After | Why |
|---|---:|---:|---|
| Accessibility (contrast, focus, targets, names) | 2 | 4 | 36 light pairs → 110 light+dark/new-token pairs gated; real Tab + focus ring; 44×44 targets at ≤768px; 16px inputs; text+SVG icons not color/glyph-only |
| Semantics & IA | 3 | 4 | Removed kickers/eyebrows above headings and 01/02/03 noise; one h1 and sane heading order per surface; named landmarks; Verb+Object action labels; inline validation linked via `aria-describedby` |
| Responsive / layout | 1 | 4 | All 128 surface×width×theme cells have zero overflow; overflow guards and wrapping; fixed rem type scale in panels; table scrollers contained |
| Performance / resilience | 3 | 3 | Zero dependencies, local artifacts, SW precache unchanged in architecture; build grew 367,711 → 381,934 B raw and 115,749 → 118,721 B gzip-9 (44 files), still far inside the 256,000 B model budget; no font/network cost |
| Security / hardening | 3 | 4 | CSP/header contract preserved, sandboxed iframe isolation preserved, no external hosts in any matrix cell, XSS/upload/nonce tests still green; `::selection`/caret/scrollbar/link tokens now explicit and contrast-gated |

**Technical total: 12/20 → 19/20.**

### UX rubric

| Rubric | Before | After | Notes |
|---|---:|---:|---|
| Nielsen heuristics | 6/10 | 9/10 | Visibility of state (loading/disabled/error/inline validation), user control (Esc/persistent labels), consistency (one SVG icon set, one empty-state pattern), error prevention (linked validation), helpful copy |
| Cognitive-load limits | 3/5 | 5/5 | One decision path per card; heading hierarchy carries structure; repetitive kickers removed; tables scroll rather than crush content; mobile tap/type floors reduce effort |
| 5 persona walkthroughs | 3/5 | 5/5 | Rescue volunteer on phone, first-time adopter, shelter reviewer, embed developer, judge/auditor: all reach controls, understand statuses and verify numbers at 320–1920px and both themes |

**UX total: 12/20 → 19/20.**

### Baseline findings classified and remediated

| Priority | Finding | Status |
|---|---|---|
| **P0** | Real horizontal overflow in 18 baseline cells (transparency/model 8 widths each, anti-abuse 2); mobile layout expanded to 447px at 320px | Fixed with `min-width:0` guards, wrapping long badge/code text, contained table scrollers; matrix asserts 128/128 |
| **P0** | Touch targets at 40px (`.btn-sm`, embed buttons, profile buttons) and 15px embed body/text | Fixed to 44×44 and 16px; matrix asserts ≤768px targets and ≥16px inputs |
| **P0** | Contrast gate covered only light theme; dark mode absent while final matrix requires both themes | Added explicit dark elevation/contrast tokens; `check_contrast.mjs` now checks 110 pairs across light + dark + new tokens |
| **P1** | `✓`/`!`/`×` glyphs and `🐾` emoji used as UI icons | Replaced with one SVG `icon()` set (`check`/`alert`/`x`/`info`/`paw`/`plus`/arrows), uniform 2px stroke, text stays alongside icon |
| **P1** | `.eyebrow` / `.card-kicker` kickers above headings (12 call sites incl. embed CSS/HTML) and `01/02/03` numerals | Removed from markup and CSS; headings carry weight |
| **P1** | Wildcard reduced-motion rule (`animation-duration: 0.01ms !important`) suppressed/erased state feedback | Replaced with targeted reduced-motion rule at end of cascade: stop spin/large motion, keep hover/active/disabled/error/selection feedback |
| **P1** | Fluid `clamp()` headings and estimate number shrank in panels | Replaced with fixed rem scale (`h1 2.5rem`, `h2 1.5rem`, `h3 1.125rem`, `.lede 1.125rem`, `.estimate-number 2.75rem`) |
| **P1** | Missing browser surfaces: selection, caret, scrollbar, link underline offset | Added token-driven `::selection`, `caret-color`, `scrollbar-color`/`::-webkit-scrollbar`, `text-underline-offset` |
| **P1** | Inline validation/empty states incomplete; check-in empty state missing after checkout | Added blame-free inline errors with `aria-describedby`/`aria-live`, `aria-invalid`, and 5 explicit empty states (photo, result, ledger, check-in, embed receipt) |
| **P1** | Interactive labels noun-only; summaries and profile buttons lacked Verb+Object | Rewritten action labels (e.g. “Use Replay nonce profile”, “Show telemetry JSON”, “Re-run estimate”, “Use second angle”) while preserving testable names |
| **P2** | `backdrop-filter: blur(6px)` on sticky header had no spatial meaning | Removed; header uses opaque page token |
| **P2** | Raw hexes escaped tokens in `styles.css` (border tints, code block, six split segments) | Moved to semantic `--color-border-*`, `--color-code-*`, `--color-seg-*`; design contract asserts zero raw hex outside `tokens.css` |
| **P2** | Missing controls state matrix (default/hover/focus-visible/active/disabled/loading/error) | Added explicit hover/active/disabled/loading/error rules for buttons, inputs and fields; design contract + matrix focus checks gate them |
| **P2** | SVG/illustration/media lacked explicit dimensions; flex/grid children with dynamic text could overflow | Added width/height or aspect-ratio to SVGs, images, chart, spinner, iframe; added `min-width:0` guards across card/grid/stack/flex children |
| **P3** | Auxiliary copy and disclosure microcopy “Telemetry JSON” / “Copied ✓” | Rewritten to Verb+Object, no glyph copy; retained all `FIXTURE_SYNTHETIC` / `SIMULATED / SANDBOX` truth labels |

## 4. Verification record

- `app/tests/_helpers.mjs` now drives CDP viewports, emulated media
  (`prefers-color-scheme`, `prefers-reduced-motion`, `prefers-contrast`,
  `forced-colors`), page scale, real key events, full AX tree and screenshots.
- Baseline (unmodified build) is archived under `artifacts/baseline/`
  (`ci.stdout.log`, `baseline_metrics.json`, 128 screenshots, 128 AX trees).
- `app/tests/browser.test.mjs` matrix asserts per surface × width × theme:
  width containment, zero console/page/failed-response/external-host errors,
  clipped/overlapping text, Tab reachability + visible focus + no trap,
  Esc overlay check, ≥44×44 targets at ≤768px, ≥16px inputs, explicit media
  dimensions, 200% `setPageScaleFactor` layout, and AX landmarks/heading order.
- `app/scripts/check_contrast.mjs` gates 110 WCAG AA pairs across both themes.
- Every command in `.github/workflows/ci.yml` was run and passed on the final tree.

**Known limits / deferred:** no self-hosted display webfont was added (0 B, keeps
offline/CSP posture); no physical-device screen-reader or real network/host
deployment test is possible in this local headless-Chrome environment; overlay
dismissal is asserted vacuously because the app has no overlay/modal surfaces.
