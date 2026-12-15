# phase3-reading — reading selections as first-class evidence (R3-phase3 slice 1)

Scope: select a passage while reading an EPUB chapter, a PDF page or flat
source text; capture it as a note / ask about it / turn it into cards, keeping
the exact quote plus provenance (source, pinned parse version, page/chapter/char
range) across restart. Real Electron UI, not just HTTP.

## Files changed

- `crates/notebook-core/src/note_origins.rs` — `save_selection` +
  `selection_snapshot` + whitespace-tolerant `squash_locate`; a selection is
  verified against the current source, notebook membership and pinned parse
  before the note exists; ambiguity degrades to page/char-range/whole-source
  instead of inventing a locator.
- `crates/notebook-core/src/api/notes.rs` — `POST /api/notes` accepts an
  optional `selection` object and creates the note with its origin in one
  transaction (no new route, so no bridge policy change).
- `apps/desktop/src/SelectionActions.tsx` (new) + `selection-actions.css` (new)
  — shared selection type, popover / action set, prefill, char-range helper,
  PDF.js text-layer styles.
- `apps/desktop/src/PdfViewer.tsx` — PDF.js `TextLayer` over the canvas
  (`getTextContent` → selectable text), normalized page box from the DOM
  range, selection cleared on page/zoom/source change; popover wired to the
  host.
- `apps/desktop/src/EpubReader.tsx` — DOM selection over chapter text mapped
  back to Unicode-scalar source offsets; selection cleared on chapter change.
- `apps/desktop/src/NoteDialog.tsx` — a selection draft posts to
  `POST /api/notes` with the verified selection payload.
- `apps/desktop/src/App.tsx` — SourceDialog host (save opens the note modal and
  returns to the reader; ask prefills the existing source chat; card starts the
  existing metered `learning-decks` generation job), full-text selection,
  `NoteOriginDialog` selection excerpt + `回到原文`, `SavedCitationDialog`
  selection label/degrade notice, shared `openResolvedCitation`.
- `tests/note-evidence.test.mjs`, `tests/epub-chapters.test.mjs` (new R3-T21
  tests), `tests/ui-reading-selection.mjs` (new) and `package.json` `test:ui`
  registration.
- No schema migration. `learning/*.rs`, slides, podcast, research reports and
  other components untouched.

## PDF capture mechanism

PDF.js **text layer** (not block data). Rationale: the requirement is a
passage selection; the text layer makes every drawn page's text selectable in
its real place, the DOM range yields the exact quote and a normalized page box,
and the server already knows how to pin a quote to page glyph boxes
(`pin_citation` compares on non-whitespace characters). On return the server
re-computes the authoritative box from the pinned parse, so a re-parse is
detected instead of highlighted at a guessed position. Block data is
click-granularity and its text is whitespace-normalized, so it cannot carry an
exact quote without extra mapping; it stays the fallback view it is today.

## RED (before implementation; old core + old dist)

| log | command | exit | failure |
|---|---|---|---|
| `red-note-evidence.log` | `node --test --test-name-pattern R3-T21 tests/note-evidence.test.mjs` | 1 | `note.has_origin: false !== true`; `Missing expected rejection` for a foreign/stale selection; `Cannot read properties of null (reading 'snapshots')` |
| `red-epub-chapters.log` | `node --test --test-name-pattern R3-T21 tests/epub-chapters.test.mjs` | 1 | `note.has_origin: false !== true` (selection ignored, plain note created) |
| `red-ui-reading-selection.log` | `node tests/ui-reading-selection.mjs` | 1 | `locator.waitFor: Timeout … waiting for getByTestId('reading-selection-actions')` |

## GREEN

| log | command | exit | result |
|---|---|---|---|
| `green-build-web.log` | `npm run build:web` | 0 | bundle with the selection UI |
| `green-run8-ui-reading-selection.log` | `node tests/ui-reading-selection.mjs` | 0 | EPUB + PDF selection, save, restart, 回到原文, ask prefill, cards, degrade label, no cross-source leak |

Intermediate UI runs (`green-run1..7`) document the fixes made while driving the
real UI (missing bundle, dropped request body, non-stream mock replying to
streamed calls, modal replacement after cards, input-vs-innerText assertion).

## VERIFY (exit 0)

| log | command | exit |
|---|---|---|
| `verify-cargo-build.log` | `CARGO_BUILD_JOBS=5 cargo build --locked -p open-notebook-core` | 0 |
| `verify-node-tests.log` | `node --test tests/note-evidence.test.mjs tests/note-revisions.test.mjs tests/epub-chapters.test.mjs tests/source-chat.test.mjs` | 0 (54/54) |
| `verify-typecheck.log` | `npm run typecheck` | 0 |
| `verify-build-web.log` | `npm run build:web` | 0 |
| `verify-ui-reading-selection.log` | `node tests/ui-reading-selection.mjs` | 0 |
| `verify-ui-note-history.log` | `node tests/ui-note-history.mjs` | 0 |
| `verify-ui-epub-chapters.log` | `node tests/ui-epub-chapters.mjs` | 0 |
| `verify-ui-doc-blocks.log` | `node tests/ui-doc-blocks.mjs` | 0 |
| `verify-observe.log` | `node agent-handoff/verification/review-64af6e2-20261214/observe.mjs --check` | 0 (11/11) |
| `verify-learning-invariants.log` | `node agent-handoff/verification/review-64af6e2-20261214/learning-invariants.mjs --check` | 0 (6/6) → 11 + 6 = 17/17 |

Extra regression runs: `extra-ui-citation-return.log`, `extra-ui-smoke.log`,
`extra-ui-ask-citations.log`, `extra-ui-source-guide.log`,
`extra-ui-visual-answers.log`, `extra-desktop-tests.log` — all exit 0.
