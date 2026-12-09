//! Notebook-scoped visual questions with durable exact evidence snapshots.
mod provider;
mod routes;
mod service;
mod store;

pub(crate) use routes::routes;
pub(crate) use store::{list_for_notebook, migrate};
