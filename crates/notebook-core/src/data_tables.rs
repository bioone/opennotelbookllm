//! Local Studio data tables with immutable per-revision source-cell snapshots.
mod analysis;
mod backup;
mod cells;
mod revisions;
mod routes;
mod series;
mod sources;
mod xlsx;

pub(crate) use backup::{export_for_bundle, import_from_bundle};
pub(crate) use analysis::install as install_analysis;
pub(crate) use revisions::{list_for_notebook, migrate};

pub(crate) fn routes() -> axum::Router<crate::AppState> {
    routes::routes().merge(analysis::routes())
}
