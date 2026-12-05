# `notebook-doc-import`

Rust text extraction for in-memory DOC/DOCX, PPT/PPTX, XLS/XLSX, ODT/ODS/ODP, EPUB and HTML/HTM. The caller supplies original bytes and an explicit format. The library does not use the network, run macros or scripts, calculate formulas, or require an Office installation.

```rust
use notebook_doc_import::{Error, Format, extract};

fn import_docx(upload_bytes: &[u8]) -> Result<String, Error> {
    extract(Format::Docx, upload_bytes)
}
```

- **DOCX:** Follows the internal OPC main-document relationship and verifies its content type. Supports Transitional and Strict WordprocessingML. Keeps body paragraphs and top-level table rows in document order. Blank lines separate blocks; tabs separate cells; line breaks within runs are preserved. It does not reconstruct pages, formatting, list numbering, nested tables, or separate parts like headers, footers, and notes.
- **EPUB:** Opens the package document through `META-INF/container.xml` and reads its local XHTML spine entries in declared order, including references marked `linear="no"`. Percent-encoded hrefs resolve relative to the package document. It extracts body text with paragraph and line boundaries, skipping scripts, styles, and `hidden` subtrees. It does not render CSS, process media/DRM, resolve XML base URLs, fetch linked assets, or implement non-XHTML spine fallbacks. Missing or corrupt spine files fail the whole extraction.
- **XLSX:** Locates the workbook and worksheets through OPC relationships. Emits `[sheet name]` headers in workbook order, then lines and tabs for rows and columns, including gaps in coordinates and explicit blank cells. Blank worksheets have headers only; a workbook with no readable cell values returns `NoText`. Reads inline and shared strings, booleans, and stored number/date/error values, without applying Excel formatting. A formula contributes only its saved value, if any; external workbook declarations and nonlocal required relationships fail, and other links/connections are not opened. Chartsheets, workbook layouts, and rendering are not supported; the plain text is not a round-trippable TSV serialization.
- **ODT:** Requires the text-document mimetype, manifest, and UTF-8 `content.xml`. Reads body headings and paragraphs (including in local sections/lists) and basic tables. Supports explicit spaces, tabs, line breaks, repeated rows/cells, and covered cells. Rejects linked sections/tables; hyperlinks can contribute their labels only. Does not render styles, numbering, nested tables, tracked changes, media, or embedded objects.
- **DOC/PPT/XLS:** Common legacy Office OLE files via `office_oxide` with strict per-call options and no password support. DOC extracts main body, PPT emits slides in order (with table rows when recognized), and XLS reads stored values. Does not read external files, restore visual layout, or accept renamed RTF/HTML.
- **PPTX:** Follows internal slide relationships in the presentation's order. Extracts text boxes and basic tables, ignoring master/layout content, embedded objects and notes. `[Slide n]` is text, not a PDF page coordinate.
- **ODS/ODP:** Shares the validated ODT container. ODS preserves worksheets, repetitions, interior gaps and saved values while discarding unused trailing grids. ODP extracts slides, shapes and basic tables in content order, not visual layout.
- **HTML/HTM:** Static HTML5 body text and basic tables, with UTF-8 by default, a Unicode BOM or an early explicit legacy encoding. Script, style, hidden and embedded elements are skipped; CSS, linked resources and page layout are not loaded. Input is limited to 2 MiB before building the HTML tree.
- **ZIP limits:** Stored and Deflate ZIP members only. Input ≤ 100 MiB, ≤ 4,096 ZIP entries and EPUB spine references, ≤ 1,024 UTF-8 bytes per member name, ≤ 16 MiB inflated per read, and ≤ 64 MiB total inflated data. Repeated reads count toward both inflated and compressed (100 MiB) budgets. Reads verify sizes and CRCs; duplicate or overlapping entries and inconsistent headers are rejected. No filesystem paths are resolved; links and encryption are rejected for referenced parts. XML is UTF-8 (with optional BOM), with nesting, node, attribute, and namespace limits. XHTML may declare a DOCTYPE without an internal subset; external DTDs and custom entities are never loaded.
- **XLSX/ODT expansion limits:** Each text buffer (including output) is limited to 16 MiB, and all bytes written to those buffers, including intermediate copies and discarded whitespace, share a 64 MiB budget. XLSX also caps worksheet references at 4,096 and coordinates at Excel's 1,048,576 rows by 16,384 columns.

## Parity and desktop verification

Reference: Open Notebook `ef2ef536f0a22af363c03429333af699f0e643ca`, `docs/3-USER-GUIDE/adding-sources.md` and `open_notebook/graphs/source.py`. Its locked `content-core` 2.3.0 Office fallback formats DOCX body paragraphs as Markdown and skips tables; the EPUB path delegates to `fast-ebook` 0.2.0 `to_markdown()`. This crate deliberately returns plain text with structure separators, includes DOCX tables, and rejects an all-whitespace result as `Error::NoText`, like the upstream source processing graph's empty-text failure. It is not a Markdown or alternate-engine compatibility layer.

The [P16 ledger](../../docs/parity/README.md#p16-本地文档导入) distinguishes extraction coverage, actual Electron/SQLite import and original retention, and upstream API/engine differences. The desktop runs a separate Rust worker with a 50 MiB staged-input bound, 120-second deadline and bounded output; this is not an OS sandbox.

## Verify independently

Run from the repository root. Parser tests use generated ZIP packages and checked-in [synthetic fixtures](../../tests/fixtures/document-import/); no Office runtime, local sources or credentials are required.

```console
cargo fmt --all -- --check
cargo clippy --locked -p notebook-doc-import -j 2 --all-targets -- -D warnings
cargo test --locked -p notebook-doc-import -j 2
cargo test --locked -p open-notebook-core --test document_extract
```
