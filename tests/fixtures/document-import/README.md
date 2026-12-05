# Document import fixtures

All documents here use synthetic orchard examples; the project distributes them with its source. They contain no model credentials or user documents. The real-Electron test also builds HTML/HTM cases with a local endpoint to prove external resources are not fetched.

- `office/`: DOC, PPT, XLS and DOCX, PPTX, XLSX saved with WPS Office on Windows. `empty-paper.docx` is a valid, blank Word file. WPS exports the PPT table as plain shapes; the PPTX file has table rows. Legacy and modern files intentionally differ so deduplication cannot hide missing imports. The generator neutralizes author/host metadata.
- `open/`: standards-based ODT, ODS, ODP and EPUB packages with inline content and no remote dependencies. ODS has displayed and cached values, repeated cells/rows, gaps, and a stored formula result. The EPUB spine order differs from ZIP order. `empty.htm` has no extractable body.
- The [desktop test](../../ui-document-import.mjs) also passes a valid PPTX under an XLSX extension to check a per-item format error.

Run from the repository root. To regenerate the open fixtures, run `python tests/fixtures/document-import/generate-open.py`. To regenerate the Office files, run `python tests/fixtures/document-import/generate-wps.py <empty-directory>` with WPS Office and `pywin32`, then inspect the outputs and replace the checked-in Office fixtures. Automated tests read only the checked-in files and need neither WPS nor Python.
