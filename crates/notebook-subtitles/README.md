# Notebook subtitles

Dependency-free Rust parser for local WebVTT and SubRip (SRT) bytes. It returns cleaned, timed cues and a plain-text transcript for source import. The crate does not read files, contact services, select languages, or fetch video/transcripts.

```rust
use notebook_subtitles::{Format, parse};

let parsed = parse(b"WEBVTT\n\n00:03.250 --> 00:05.500\nHello <i>world</i>.")?;
assert_eq!(parsed.format, Format::WebVtt);
assert_eq!(parsed.cues[0].start_ms, 3_250);
assert_eq!(parsed.cues[0].end_ms, 5_500);
assert_eq!(parsed.cues[0].text, "Hello world.");
assert_eq!(parsed.text, "Hello world.");
# Ok::<(), notebook_subtitles::ParseError>(())
```

## Import contract

- Pass at most `MAX_INPUT_BYTES` (8 MiB, including the optional UTF-8 BOM). Limit the read at the caller, before allocating the input. UTF-8 is validated without replacement or legacy encoding guesses. UTF-16 and legacy code pages must be transcoded by the caller. LF, CRLF, and CR are accepted. Control characters other than tab and line delimiters are rejected. Already-transcoded mojibake cannot be detected reliably.
- `WEBVTT` identifies WebVTT; otherwise the parser expects a SubRip interval with a comma and optional numeric index. WebVTT accepts `MM:SS.mmm` and `HH:MM:SS.mmm`. It ignores header metadata and separate `NOTE`, `STYLE`, and `REGION` blocks. Cue layout settings and SubRip positioning are not used. Intervals must be strictly increasing from start to end, with timestamps no greater than `MAX_TIMESTAMP_MS` (99:59:59.999). Cue intervals may overlap, and cues remain in source order.
- Visible cue lines are separated by `\n`. WebVTT cue tags (including voice, classes, and inline timestamps) are removed; ruby base text is kept, but annotations are omitted. SubRip supports common `b`/`i`/`u`/`s`/`font` and `br` tags and a subset of inline ASS overrides (e.g. `\an8`, `\i1`, `\pos(...)`). WebVTT escapes and common SubRip numeric/quote escapes are decoded once. Unrecognized angle-bracket text and entities are retained. **Render as text, not as HTML**; this is not an HTML sanitizer or a subtitle renderer.
- After cleanup, empty cues and exact `(start_ms, end_ms, text)` duplicates are skipped. The transcript, not the timed data, folds identical text in adjacent overlapping/touching cues and exact trailing/leading whole-line matches in forward-moving adjacent cues. It keeps repeated text across gaps and does not fold partial matches between cues starting at the same time. No fuzzy deduplication or translation is performed.
- Errors are typed; when available they report the one-based input line without returning partial text. A document without readable cues is `ParseError::NoCues`. Malformed timing and recognized structural damage are errors; the parser does not attempt complete WebVTT/SRT conformance validation.

## Upstream and verification

In `open-notebook@ef2ef536f0a22af363c03429333af699f0e643ca`, `open_notebook/graphs/source.py` delegates extraction and subtitle-language selection to `content-core` (`pyproject.toml`), then stores extracted text as `source.full_text`. This library supplies only the deterministic local-bytes step. It is not a port of `content-core`'s provider behavior or evidence of end-to-end P19 parity.

The authored `.vtt` and `.srt` files under `tests/fixtures/` contain no provider or user data. They exercise valid subtitle syntax and intentionally repeated cues. The integration tests also construct BOM/line-ending combinations, damaged inputs, and byte/timestamp boundary cases. Run from this crate:

```sh
cargo fmt --all -- --check
cargo clippy --locked -j 2 --all-targets -- -D warnings
cargo test --locked -j 2
cargo test --locked --release -j 2
```
