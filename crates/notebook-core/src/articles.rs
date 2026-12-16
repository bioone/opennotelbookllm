// Integration entry point for the R4 Phase B article-spec increment.
//
// `spec` projects one saved report revision into ArticleSpec/v1 and validates
// restricted preview drafts; `export` renders the pinned offline document with
// the same strict CSP as the interactive artifacts. Routes are registered from
// `artifacts.rs` (the artifact router this feature belongs to) so `lib.rs`
// stays untouched.
pub(crate) mod export;
pub(crate) mod spec;
