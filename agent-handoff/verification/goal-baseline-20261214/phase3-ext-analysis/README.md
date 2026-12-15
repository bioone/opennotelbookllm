# phase3-ext first half — T24 analysis + T25 interactive artifacts, desktop-reachable

Goal items G38/T24 and G60/T25: both backends existed with deterministic node
tests but **zero desktop calls**. This change wires real desktop entries, proves
them end to end, and records the RED → GREEN path.

## What changed (all Phase-3-ext evidence lives in this directory)

- `apps/desktop/src/AnalysisPanel.tsx` (new) + `analysis-panel.css` (new):
  the constrained analysis flow (registered filter / group_by / aggregate /
  chart only, ≤8 steps), scope + revision selector visible, server refusal
  text surfaced, result table + chart, saved input digest + saved steps, replay,
  and artifact creation from the saved analysis.
- `apps/desktop/src/InteractivePreview.tsx` (new): `chart_table_v1` preview in
  a fully sandboxed `srcDoc` frame, explicit "static offline page" copy, and
  export of the stored HTML through a Blob download.
- `apps/desktop/src/DataTableEditor.tsx`: header entry `分析此版本` opens the
  panel on the revision on screen (historical revisions included).
- `apps/desktop/src/ArtifactLibrary.tsx`: reads
  `GET /api/notebooks/{id}/interactive-artifacts` and lists each stored page as
  `打开交互成果 …`; reopening the app needs no regeneration.
- `apps/desktop/src/App.tsx`: one modal variant + rendering for the artifact
  preview (minimal wiring).
- `apps/desktop/src/types.ts`: analysis/artifact types only.
- `apps/desktop/electron/policy.cjs`: **not touched** — lines 40–47 already
  allowlist both route families, which is why the missing piece was the caller.
- `package.json`: `test:ui` registration of the two new scenarios (flagged,
  test-registration line only).
- `tests/data-analysis.test.mjs`: added the missing contract test (explicit
  revision scope, list/detail readability, stable digest, wrong-revision and
  wrong-table 404s, step-ordering refusals).
- `tests/interactive-artifacts.test.mjs`: exact CSP, no script/fetch/link/img,
  `template` default, stored `data` equals the analysis result, export filename.
- `tests/ui-data-analysis.mjs` (new) and `tests/ui-interactive-artifacts.mjs`
  (new): Electron E2E through the real renderer → preload → policy → Rust path.

## RED (before the desktop wiring)

- `red-ui-data-analysis.log` — EXIT=1: `locator.click: Timeout ... waiting for
  getByRole('dialog', { name: '数据表' }).getByRole('button', { name: '分析此版本' })`.
- `red-ui-interactive-artifacts.log` — EXIT=1, same missing entry.

## GREEN on the final tree (exact commands, exit codes)

| # | command | exit |
|---|---|---|
| 1 | `npm run typecheck` | 0 (`final-typecheck.log`) |
| 2 | `npm run build:web` | 0 (`final-build-web.log`) |
| 3 | `node --test tests/data-analysis.test.mjs tests/interactive-artifacts.test.mjs tests/data-tables.test.mjs` | 0 (5/5, `final-node-trio.log`) |
| 4 | `node tests/ui-data-analysis.mjs` | 0 (`final-ui-data-analysis.log`) |
| 5 | `node tests/ui-interactive-artifacts.mjs` | 0 (`final-ui-interactive-artifacts.log`) |
| 6 | `node tests/ui-data-tables.mjs` | 0, existing behaviour preserved (`green-ui-data-tables.log`) |
| 7 | `npm run test:guards` | 0 (20/20, `final-guards.log`) |
| 8 | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0 (11 PASS / 0 FAIL, `final-observe-check.log`) |
| 9 | `node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check` | 0 (6/6 true, `final-learning-invariants.log`) |

Diagnostics: 11 + 6 = **17/17**.

## What the E2E proves

- T24: keyboard-added filter → 类别 eq X → group_by 类别 → aggregate mean →
  chart bar; result `1.5`, chart, 64-hex input digest and the 4 saved steps are
  visible; scope text carries table id + revision id; replay reports identical;
  server refusals are shown verbatim (`分析引用了不存在的列 缺失列`); the real
  bridge returns `数据表版本不存在或已删除` for a foreign revision and for a
  foreign notebook; only one stored analysis exists after the negatives.
- T25: load the seeded analysis → create `chart_table_v1` (one POST) → frame is
  `sandbox=""`, carries exactly `default-src 'none'; style-src 'unsafe-inline'`,
  has 0 scripts and 0 external references, an injected `<script>` does not
  execute, `fetch` is blocked, and the page text still shows the escaped
  `<script>alert(1)</script>` cell; export name `A 组结果.html` and bytes equal
  the stored HTML; a real app restart reopens with 0 POSTs to the analysis or
  artifact routes, 1 artifact, and unchanged HTML/job count.

## Observation (not fixed here; outside the owned files)

`probe-bridge-code.mjs` / `probe-bridge-code.log`: a refused request through
`window.notebook.request` delivers the server message but **not** the typed
`code` across `contextBridge` (own properties: `stack`, `message`). The new UI
therefore asserts the server's message; it does not depend on the code. The
existing egress/text fallbacks are unaffected.
