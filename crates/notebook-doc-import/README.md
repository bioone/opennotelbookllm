# `notebook-doc-import`

Standalone Rust text extraction for DOCX and EPUB. The caller supplies ZIP bytes and an explicit format; the library does not identify formats, open files, extract members to disk, or use the network.

```rust
use notebook_doc_import::{Error, Format, extract};

fn import_docx(upload_bytes: &[u8]) -> Result<String, Error> {
    extract(Format::Docx, upload_bytes)
}
```

- **DOCX:** Follows the internal OPC main-document relationship and verifies its content type. Supports Transitional and Strict WordprocessingML. Keeps body paragraphs and top-level table rows in document order. Blank lines separate blocks; tabs separate cells; line breaks within runs are preserved. It does not reconstruct pages, formatting, list numbering, nested tables, or separate parts like headers, footers, and notes.
- **EPUB:** Opens the package document through `META-INF/container.xml` and reads its local XHTML spine entries in declared order, including references marked `linear="no"`. Percent-encoded hrefs resolve relative to the package document. It extracts body text with paragraph and line boundaries, skipping scripts, styles, and `hidden` subtrees. It does not render CSS, process media/DRM, resolve XML base URLs, fetch linked assets, or implement non-XHTML spine fallbacks. Missing or corrupt spine files fail the whole extraction.
- **Limits:** Stored and Deflate ZIP members only. Input ≤ 100 MiB, ≤ 4,096 ZIP entries and EPUB spine references, ≤ 1,024 UTF-8 bytes per member name, ≤ 16 MiB inflated per read, and ≤ 64 MiB total inflated data. Repeated reads count toward both inflated and compressed (100 MiB) budgets. Reads verify sizes and CRCs; duplicate or overlapping entries and inconsistent headers are rejected. No filesystem paths are resolved; links and encryption are rejected for referenced parts. XML is UTF-8 (with optional BOM), with nesting, node, attribute, and namespace limits. XHTML may declare a DOCTYPE without an internal subset; external DTDs and custom entities are never loaded.

## Parity and P16 handoff

Reference: Open Notebook `ef2ef536f0a22af363c03429333af699f0e643ca`, `docs/3-USER-GUIDE/adding-sources.md` and `open_notebook/graphs/source.py`. Its locked `content-core` 2.3.0 Office fallback formats DOCX body paragraphs as Markdown and skips tables; the EPUB path delegates to `fast-ebook` 0.2.0 `to_markdown()`. This crate deliberately returns plain text with structure separators, includes DOCX tables, and rejects an all-whitespace result as `Error::NoText`, like the upstream source processing graph's empty-text failure. It is not a Markdown or alternate-engine compatibility layer.

P16 owns desktop file identification, upload retention, API/UI error mapping, and integration tests. To integrate into the root Cargo workspace, remove this crate's standalone `[workspace]` section and lockfile when adding it as a root workspace member, then add the core path dependency and update the root lockfile. Pass the verified format and original bytes to `extract`; use the returned string as source text and map typed errors without exposing uploaded content.

## Verify independently

Run from the repository root. All fixtures are built as real ZIP packages in memory; no local sources or credentials are required.

```console
cargo fmt --manifest-path crates/notebook-doc-import/Cargo.toml -- --check
cargo clippy --locked --manifest-path crates/notebook-doc-import/Cargo.toml -j 2 --all-targets -- -D warnings
cargo test --locked --manifest-path crates/notebook-doc-import/Cargo.toml -j 2
```
