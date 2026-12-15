# Desktop keyboard and accessibility record (R3-T30 / R3-T31)

Scope: the Electron renderer (`apps/desktop/src`). This record closes the P1 #4
(PDF pixel gate) and P1 #6 (narrow-window names, focus return, headless
recording, keyboard shortcuts, large-workspace UI) gates from
`agent-handoff/verification/goal-baseline-20261214/feature-matrix-audit.md`.
Raw logs and JSON receipts live in
`agent-handoff/verification/goal-baseline-20261214/phase3-scale/`.

## Keyboard shortcuts (complete inventory)

| Shortcut | Where | Effect |
|---|---|---|
| `Ctrl+K` / `Cmd+K` | any workspace view without an open dialog | open the current notebook search; in the global library views it opens library search |
| `Escape` | any open dialog | close it (ignored while the dialog reports a locked/busy state) |
| `Tab` / `Shift+Tab` | anywhere | move focus; inside a dialog the focus is trapped in the panel |
| `Enter` | focused button/result/notebook entry | activate it (opens the focused search result in the reader; switches to the focused notebook) |
| `Enter` | chat composer (without Shift) | send the question |
| `Shift+Enter` | chat composer | insert a newline instead of sending |
| `Ctrl+Enter` / `Cmd+Enter` | single-source chat and library Ask inputs | submit the question |
| `ArrowDown` / `ArrowUp` | notebook list in the sidebar (focus on an entry) | move focus to the next / previous notebook; `Enter` then switches |
| `Enter` | numeric budget input (`TaskUsage`) | save the value |

Notes: `ArrowDown`/`ArrowUp` are scoped to `.notebook-nav-item` and are
implemented in `App.tsx`; they prevent the page scroll only while an entry owns
focus. Search results are regular buttons, so `Enter` opens the focused one
without extra wiring.

## Narrow-window accessibility (tested contract)

`tests/ui-sidebar-accessibility.mjs` reads the real Chromium accessibility tree
(CDP `Accessibility.getFullAXTree`) at 1000, 1190, 1191 and 1280 CSS px, in an
empty and a populated workspace, and asserts:

1. every actionable control (button, link, textbox, searchbox, combobox,
   checkbox, radio, switch, menu item, tab, slider, spinbutton) has a
   non-empty accessible name;
2. no two actionable controls share the same role + name;
3. every name resolves back to exactly one visible control
   (`getByRole(role, { name, exact: true })` visible count == 1);
4. `Tab` reaches the first sidebar control and `Enter` opens its dialog;
5. `Escape` closes that dialog and focus returns to the invoking control;
6. `Tab` + `Enter` on `导入笔记本` still opens the original native picker in
   both workspaces (the OS dialog is stubbed in the main process; the renderer
   focus path, IPC bridge and handler are real).

Fixes made for this contract, all in `apps/desktop/src/App.tsx`:

- the collapsed-sidebar archived toggle had no accessible name (the text is
  hidden at <= 1190 px); it now has an `aria-label`/`title`;
- at <= 1190 px the notebook list entry and the notebook title button were both
  named `工作区 …`; the entry is now `打开笔记本 …` and the title button is
  `编辑笔记本设置：…`;
- dialogs whose first field uses `autoFocus` (notebook create/edit, search,
  session rename, …) captured the already-focused input as the return target, so
  `Escape` dropped focus to `<body>`. `App.tsx` now remembers the last focused
  element outside a dialog and restores it after a dialog closes when nothing
  else claimed focus. This keeps the existing T20-A composer-caret behaviour
  (the composer wins when it was asked to).
- the notebook list handles `ArrowDown`/`ArrowUp` to move focus between entries.

## PDF render + pixel gate (R3-I15)

`tests/ui-doc-blocks.mjs` waits for the real render-complete marker
(`.pdf-page-canvas[data-rendered-page="1"]`, set only after the pdf.js render
promise resolves) and then reads real canvas pixels for fixtures whose original
identity is a solid rectangle (PDF 72,612..272,712 on a 612x792 page):

| Case | Assertion |
|---|---|
| normal page | exact `rgb(255,0,0)` at the fixture rectangle, `rgb(255,255,255)` outside; the red run fraction is 0.33 of the canvas |
| zoomed page | after two zoom steps, the same normalized place keeps `rgb(255,0,0)` and the drawn red run grows with the canvas (229 px -> 309 px measured) |
| rotated page | `/Rotate 90` puts the rectangle at the rotated viewport place; the unrotated place stays white |
| different original file | the blue fixture is `rgb(0,0,255)` at the same place and the page contains zero red pixels |

A white or alpha-only canvas cannot pass any case because the gate compares
exact RGB components (tolerance 2/255) at positions derived from the original
fixture geometry.

## Large workspace UI (R3-T31)

`tests/large-workspace.test.mjs` (100 notebooks, 1000 sources) now also drives
the real app:

- **out-of-scope marker absence**: the notebook search for `MARK-99-9` (another
  notebook) lists local results but none contains the foreign marker or the
  foreign source title; the in-scope `MARK-0-3` result opens;
- **notebook list focus return after switching**: `ArrowDown`/`ArrowUp` move
  focus in DOM order and `Enter` switches notebooks while the entry keeps focus;
- **reading return**: the shared T20-A scenario
  (`tests/ui-citation-return.mjs`) is run against this 100-notebook workspace;
  the thread anchor, the unsent draft and the composer focus survive the round
  trip through a citation snapshot.

### Multi-window draft isolation: Not Run

The product opens exactly one `BrowserWindow`
(`apps/desktop/electron/main.cjs:332`: `window = new BrowserWindow(...)`) and
`tests/electron-harness.cjs` forces `requestSingleInstanceLock = () => true`.
There is no second window, so two unsent drafts / independent source selection
cannot be exercised on this checkout. Recorded as `not_run` with this reason in
`test-output/large-workspace-ui.json`; this is a product gap, not a test gap.

## Environment recording (audit P1 #6)

No UI script writes a fixed platform/environment string. Each report now carries
values read from the running process:

```json
"platform": "win32", "architecture": "x64",
"electron": "45.6.1",
"window_visible": true, "document_hidden": false,
"headless": false, "display": null
```

Visible and hidden/headless outcomes are separate fields, and every report has a
`headless_variant` entry. On this machine the headless/offscreen variant is
`not_run`: `tests/electron-harness.cjs` substitutes an offscreen window only for
`process.platform === 'linux' && !process.env.DISPLAY`; there is no win32
headless window mode in the harness. The recorded run is therefore the
visible-window outcome, and the evidence says so explicitly instead of reusing a
Linux receipt.

## Reproduce

From `E:/electron/notebook/open-notebook-rust` (after `npm run build:web`):

```bash
node tests/ui-doc-blocks.mjs              # PDF render marker + pixel gate
node tests/ui-sidebar-accessibility.mjs   # narrow-window names, Tab+Enter, focus return
node tests/ui-keyboard.mjs                # Ctrl+K / Escape / Enter / Arrow keys
node tests/ui-workspace.mjs               # workspace backup / restore UI
node tests/ui-smoke.mjs                   # full-shell smoke receipt (test-output/ui-validation.json)
node tests/ui-render-stability.mjs        # visibility, rAF cadence, click centers
node tests/large-workspace.test.mjs       # 100 notebooks / 1000 sources, including UI checks
node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check
```

Receipts: `test-output/ui-doc-blocks.json`,
`test-output/ui-sidebar-accessibility.json`, `test-output/ui-keyboard.json`,
`test-output/ui-workspace.json`, `test-output/ui-validation.json`,
`test-output/ui-render-stability.json`, `test-output/large-workspace-ui.json`.
Raw logs with exit codes are archived under
`agent-handoff/verification/goal-baseline-20261214/phase3-scale/`.

## Known limits

- Name uniqueness is asserted per exact role+name pair. Substring collisions
  (for example `添加资料` vs `添加已有资料`) are intentionally left alone; exact
  duplicates and unnamed controls are the gate.
- The duplicate-name check runs on the main workspace chrome (the AX tree of the
  open view). Dialog-internal names are covered by the dialogs' own tests.
- The focus-return fallback fires only when the dialog leaves focus on `<body>`;
  a dialog that intentionally moves the caret (T20-A citation return) keeps its
  target.
