//! Notebook-scoped mind maps with editable nodes and saved source evidence.
mod backup;
mod generation;
mod routes;
mod store;
mod tree;

pub(crate) use backup::{export_for_bundle, import_from_bundle};
pub(crate) use routes::routes;
pub(crate) use store::{list_for_notebook, migrate};
