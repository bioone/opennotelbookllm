# Phase-3 `task-scale-ui` receipt (R3-T30 + R3-T31, audit P1 #4/#6)

Date: 2026-12-15 · repo `E:/electron/notebook/open-notebook-rust` · HEAD `64af6e2`
plus the uncommitted phase1/2 working tree. No Rust changed, nothing committed.

Verification: all commands in `commands.log` exit 0; every JSON receipt is in
this directory. Environment is recorded from the running process, not hardcoded
(see `environment.json`): `win32/x64`, Electron `45.6.1`, `window_visible: true`,
`document_hidden: false`, `headless: false`.

## 1. PDF render + pixel gate (R3-I15) — PASS

- Before (RED/absence): `red-ui-doc-blocks.log` — the test waited only for the
  `.pdf-page-canvas` node and never asserted pixels; no render-complete marker
  wait.
- After: `ui-doc-blocks.log` + `ui-doc-blocks.json`. Waits for
  `.pdf-page-canvas[data-rendered-page="1"]` (set after the pdf.js render promise
  resolves) then checks exact RGB at fixture geometry:
  - normal page: `rgb(255,0,0)` inside / `rgb(255,255,255)` outside, red run
    fraction 0.3257;
  - zoomed page: red keeps its normalized place, run 229 px -> 309 px,
    canvas 703 px -> 948 px;
  - rotated page (`/Rotate 90`): red at the rotated place, white at the
    unrotated place;
  - different original: blue fixture is `rgb(0,0,255)` with 0 red pixels.
- A white/alpha-only canvas fails by construction (exact RGB comparison).

## 2. Narrow-window accessibility — PASS

- Before (RED): `red-a11y-probe.log` — Chromium AX tree at 1000/1190 px had an
  unnamed actionable button (the collapsed archived toggle, `App.tsx:816`) and a
  duplicate `探针笔记本` name (notebook entry vs title button).
- After: `ui-sidebar-accessibility.log` + `ui-sidebar-accessibility.json` at
  1000/1190/1191/1280 px, empty (16 controls) and populated (59 controls):
  no empty names, no duplicate role+name, every name resolves to exactly one
  visible control, `Tab`+`Enter` triggers, and `Escape` returns focus to the
  invoking control (`focus_return: true` for every width). The native import
  picker path still passes in both workspaces.
- Focus-return RED before the fix is recorded in `red-focus-return.txt`
  (`autoFocus` dialog field captured as the return target; focus fell to
  `<body>`). Fixed in `App.tsx` with a last-focus-outside-dialog fallback.

## 3. Honest environment recording — PASS

Every UI report now carries `platform`, `architecture`, `electron`,
`window_visible`, `document_hidden`, `headless`, `display` and a
`headless_variant` entry; visible and hidden/headless outcomes are separate
fields. On this machine the headless/offscreen variant is **Not Run**: the
harness (`tests/electron-harness.cjs`) substitutes an offscreen window only for
`linux && !DISPLAY`; there is no win32 headless window mode. The reason is
recorded verbatim in each report and in `environment.json`. No script was found
writing a fixed platform string after the change.

## 4. Keyboard shortcuts — PASS

- Inventory: `Ctrl/Cmd+K` (search, `App.tsx:514`), `Escape` (modal close,
  `Modal.tsx:21`), `Ctrl/Cmd+Enter` (ask inputs), `Enter`/`Shift+Enter`
  (composer), `Enter` on focused buttons/results (native).
- Implemented the missing list navigation: `ArrowUp`/`ArrowDown` on
  `.notebook-nav-item` in `App.tsx` (focus stays on the entry; `Enter` switches).
- New deterministic test `tests/ui-keyboard.mjs` (registered in `npm run test:ui`
  after `ui-sidebar-accessibility`): Ctrl+K search open, Escape close with focus
  return to the notebook entry, Tab+Enter opens the focused search result,
  ArrowUp/ArrowDown + Enter switches notebooks with focus retained.
  Receipt: `ui-keyboard.json`.
- Complete list documented in `docs/desktop-accessibility.md`.

## 5. Large workspace UI (T31) — PASS, one part Not Run

- `large-workspace.log` + `large-workspace-ui.json` (5.2 s total):
  - out-of-scope marker absence through the real UI search: `MARK-99-9` from
    another notebook appears in no result; `MARK-0-3` opens;
  - notebook list focus return after switching: ArrowDown/ArrowUp move in DOM
    order, Enter switches (工作区 50 -> 工作区 1) and the entry keeps focus
    (51-entry list);
  - reading return: the shared T20-A citation-return scenario runs against this
    100-notebook workspace and keeps the thread anchor, the unsent draft and
    the composer focus.
- **Multi-window draft isolation: Not Run.** `apps/desktop/electron/main.cjs:332`
  creates exactly one `BrowserWindow`; `tests/electron-harness.cjs` forces
  `requestSingleInstanceLock = () => true`. There is no second window, so two
  unsent drafts / independent source selection cannot be exercised. Recorded
  with this exact reason instead of being claimed as passed.

## Files changed

- `apps/desktop/src/App.tsx` — a11y names (archived toggle, notebook entry,
  title button), notebook-list ArrowUp/Down, modal focus-return fallback.
- `tests/ui-doc-blocks.mjs` — render marker wait, pixel gate, receipt.
- `tests/ui-sidebar-accessibility.mjs` — AX-name/duplicate/findability checks,
  Tab+Enter, focus return, receipt.
- `tests/ui-keyboard.mjs` — new, registered in `package.json` `test:ui`.
- `tests/ui-workspace.mjs`, `tests/ui-render-stability.mjs`,
  `tests/ui-smoke.mjs` — environment/headless-variant recording.
- `tests/large-workspace.test.mjs` — UI section (out-of-scope, focus return,
  reading return, multi-window Not Run).
- `docs/desktop-accessibility.md` — new record.
- this directory — raw logs and receipts.

## Residual risks

- `observe.mjs` in this checkout defines 11 named checks (all PASS, exit 0), not
  the 17 quoted in the task text; verified against the actual script.
- Name uniqueness is asserted per exact role+name. Substring collisions
  (`添加资料` vs `添加已有资料`) are left as-is.
- The focus-return fallback only fires when the dialog leaves focus on `<body>`;
  deliberate caret moves (T20-A) still win. It is a renderer-level fallback
  rather than a `Modal.tsx` change because that component is outside this
  workstream's file ownership.
- The headless/offscreen comparison remains Not Run on this win32 machine; the
  Linux comparison required by T30 cannot be produced here.
