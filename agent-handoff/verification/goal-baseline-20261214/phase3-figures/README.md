# phase3-figures — precise and honest figure/table citations (R3-phase3 slice 2)

Scope: two files that both say "图 2" must not borrow each other's caption; a
figure group resolves to the group's own region; an unresolvable sub-panel
degrades to the whole page with a stated label; a table citation carries the
caption's header unit and its footnote; a figure/table value that disagrees with
another source under the same metric/condition is surfaced as a conflict; a
figure missing from the pinned parse says so; a re-parsed source keeps the saved
snapshot; a caption-cue citation uses its `[start_ms,end_ms)` range or degrades
with a label. No schema migration, no new route, no ranking change.

## Contract added to `GET …/citations/{label}/resolve`

Only when the cited excerpt contains a figure/table reference
(`anchors::figures::parse_reference`):

- `figure = { kind: "figure"|"table", number, panel, status, scope, page, box,
  label, unit, footnotes, reason }`.
  - `status: caption` / `panel`: one proven caption block owns the region;
    `locator` adopts that box (`exact: true`, `scope`, `kind`, `number`,
    `label`).
  - `status: group`: the union of the caption parts that share the number;
    `locator` is inexact with the group reason.
  - `status: whole_page`: the asked sub-panel cannot be tied to its own box
    (only a group caption mentions it); `figure.box` is `{0,0,1,1}` and
    `label` says the whole page is shown.
  - `status: not_found`: the pinned parse carries no such number (or no text
    layer); `box: null`, `reason` states it. Nothing falls back to another
    source.
- `media_timecode = { status: "matched"|"unmatched"|"ambiguous"|"no_timing",
  kind, start_ms, end_ms, cue_count, reason }` for sources with
  `media_kind`; `matched` collapses consecutive matched cues to their union
  `[start_ms,end_ms)`, every other state carries null timings and a reason.

## Files changed (this slice)

- `crates/notebook-core/src/anchors/figures.rs` (new) — caption-key parsing,
  reference scanning, panel/group resolution, table unit + footnote extraction,
  unit tests.
- `crates/notebook-core/src/anchors.rs` — declares the module.
- `crates/notebook-core/src/anchors/roles.rs` — caption classification now uses
  `figures::caption_head`, so one regex pair defines a caption everywhere.
- `crates/notebook-core/src/citation_resolve.rs` — `figure_resolution` +
  `media_timecode`, locator adoption/inexact handling in `resolve_source`.
- `apps/desktop/src/PdfViewer.tsx` — a selected `caption` block renders its own
  `pdf-caption-label` (region rendering only; no App wiring change).
- `tests/figure-citation.test.mjs` (new) — R3-FIG-1…6.
- `tests/ui-doc-blocks.mjs` — caption-region fixture + Electron assertion.
- `package.json` — `test:integration` includes `tests/figure-citation.test.mjs`.

## RED (before implementation)

| log | command | exit | failure |
|---|---|---|---|
| `red-figure-citation.log` | `node --test tests/figure-citation.test.mjs` | 1 | all 6 fail: `Cannot read properties of undefined (reading 'kind'/'status')` on `figure`/`media_timecode` (contract absent); citation version/region fixtures already pass |
| `red-ui-doc-blocks.log` | `node tests/ui-doc-blocks.mjs` | 1 | `locator.waitFor: Timeout 20000ms … waiting for getByTestId('pdf-caption-label')` |

## GREEN / intermediate runs

| log | result |
|---|---|
| `run1-figure-citation.log` | 3/6 (fixture + contract fixes) |
| `run2-figure-citation.log` | 5/6 (table normalization + missing-figure page) |
| `run3-figure-citation.log` = `green-figure-citation.log` | 6/6 |
| `green-ui-doc-blocks.log` | exit 0; caption region at 0.118/0.328 with its label |
| `cargo-lib-tests.log` | `cargo test -p open-notebook-core --lib` 294/294 |

## VERIFY (all exit 0)

| log | command | exit | result |
|---|---|---|---|
| `verify-cargo-build.log` | `CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core` | 0 | only the pre-existing learning dead-code warning |
| `verify-node-tests.log` | `node --test tests/figure-citation.test.mjs tests/doc-blocks.test.mjs tests/citation-locator.test.mjs tests/epub-chapters.test.mjs` | 0 | 22/22 |
| `verify-typecheck.log` | `npm run typecheck` | 0 | |
| `verify-build-web.log` | `npm run build:web` | 0 | |
| `verify-ui-doc-blocks.log` | `node tests/ui-doc-blocks.mjs` | 0 | PASS with the caption assertion |
| `verify-observe.log` | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0 | 11 PASS |
| `verify-learning-invariants.log` | `…/learning-invariants.mjs --check` | 0 | 6/6 → 17/17 |

Extra regression: `extra-node-regression.log` (`note-evidence` + `source-library`
46/46), `extra-ui-regression.log` (`ui-ask-citations`, `ui-citation-return`,
`ui-reading-selection`, all PASS), `extra-source-manifest.log` (3/3).

## AV scope check

The import path already stores caption cues (`sources.media_kind/media_cues`,
covered by `tests/source-library.test.mjs`). This slice makes the citation path
use them (`media_timecode`), and R3-FIG-6 pins the union of consecutive cue
ranges plus the `unmatched`/`no_timing` degrades. A reading *selection* from a
cue still goes through the selection module (`note_origins.rs`, out of this
slice's ownership) and keeps the existing regression (`note-evidence` asserts no
invented `start_ms`); no new media pipeline was built.

## Residual risks / Not Run

- Not Run: the full `test:integration` suite (518 baseline + 6 new) and other UI
  suites outside the regression set above; `observe.mjs` itself only resumes
  that its 11 scenarios still pass.
- Not Run (UI): opening a citation whose `figure.status` is `group`/`whole_page`
  and drawing that region in the reader still needs the citation dialog/App host
  (outside this slice). The HTTP contract carries the box and label; the
  Electron assertion covers the caption region the locator adopts.
- Footnote capture for XLSX cells is not added (no schema migration): cells keep
  the existing header `unit`; PDF table captions carry `unit` + `footnotes`.
- `source-manifest.sha256` is not updated (out of scope; its audit still passes
  3/3 with 0 unexplained mismatches).
