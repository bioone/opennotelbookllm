//! A workspace has at most one background index builder. A search may use
//! exact scanning at any time, even if the builder stops or is cancelled.
use super::{Maintenance, refresh_batch, schema, scope};
use crate::{AppState, Result, record_index::Kind};
use rusqlite::{Connection, params};
use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::runtime::Handle;

const FOREGROUND_ROWS: usize = 512;

/// Bound preflight work. In particular, do not count an entire backlog on
/// each keystroke while another query is already building the same index.
pub(crate) fn large(
    db: &Connection,
    selection: Option<&str>,
    kinds: &HashSet<Kind>,
) -> Result<bool> {
    if !schema::available(db)? {
        return Ok(false);
    }
    let mut left = FOREGROUND_ROWS + 1;
    for &kind in kinds {
        let sql = format!(
            "SELECT count(*) FROM (SELECT 1 FROM lexical_dirty WHERE kind=?2 AND {} LIMIT ?3)",
            scope(kind, selection),
        );
        let n: i64 = db.query_row(&sql, params![selection, kind.name(), left as i64], |row| {
            row.get(0)
        })?;
        left -= n as usize;
        if left == 0 {
            return Ok(true);
        }
    }
    Ok(false)
}

struct BuildGuard(Arc<AtomicBool>);

impl Drop for BuildGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub(crate) fn schedule(
    state: &AppState,
    selection: Option<String>,
    kinds: HashSet<Kind>,
    resume: bool,
) {
    let Ok(runtime) = Handle::try_current() else {
        return;
    };
    if state.lexical_build.swap(true, Ordering::AcqRel) {
        return;
    }
    let guard = BuildGuard(state.lexical_build.clone());
    let state = state.clone();
    runtime.spawn(async move {
        let _guard = guard;
        let mut progress = Maintenance::start(resume);
        while !progress.done() {
            let scope = selection.clone();
            let selected = kinds.clone();
            let result = state
                .db(move |db| {
                    refresh_batch(db, scope.as_deref(), &selected, &mut progress)?;
                    Ok(progress)
                })
                .await;
            match result {
                Ok(next) => progress = next,
                Err(error) => {
                    // Dirty keys stayed in the rolled-back transaction and the
                    // durable phase keeps the reason visible to the panel.
                    let reason = format!("词法索引维护失败：{error}");
                    if state
                        .db(move |db| super::status::record_failure(db, &reason))
                        .await
                        .is_err()
                    {
                        eprintln!("could not record lexical maintenance failure");
                    }
                    eprintln!("lexical maintenance deferred after a failed batch");
                    return;
                }
            }
            tokio::task::yield_now().await;
        }
    });
}

/// AppState::open also runs outside a Tokio runtime during restore checks.
pub(crate) fn prebuild(state: &AppState) {
    // A fresh process owns no live builder, so a stored running phase belongs
    // to a previous process and a stored cancellation does not outlive it.
    if Handle::try_current().is_ok()
        && let Ok(db) = state.connection.lock()
    {
        let _ = super::status::recover(&db);
    }
    kick(state);
}

fn kick(state: &AppState) {
    let Ok(runtime) = Handle::try_current() else {
        return;
    };
    let state = state.clone();
    runtime.spawn(async move {
        let large_queue = state
            .db_read(|db| large(db, None, &HashSet::from(Kind::ALL)))
            .await;
        if matches!(large_queue, Ok(true)) {
            schedule(&state, None, HashSet::from(Kind::ALL), false);
        }
    });
}

/// Debounce a burst of file publications. The import itself does no
/// indexing, no SQL preflight and no waiting for the worker.
pub(crate) fn after_import(state: &AppState) {
    let Ok(runtime) = Handle::try_current() else {
        return;
    };
    if state.lexical_wakeup.fetch_add(1, Ordering::AcqRel) != 0 {
        return;
    }
    let state = state.clone();
    runtime.spawn(async move {
        loop {
            let seen = state.lexical_wakeup.load(Ordering::Acquire);
            tokio::time::sleep(Duration::from_millis(600)).await;
            // An in-flight scoped pass has a bounded budget and may not
            // cover the records just imported. Keep this wake-up pending.
            if state.lexical_build.load(Ordering::Acquire) {
                continue;
            }
            if state
                .lexical_wakeup
                .compare_exchange(seen, 0, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                kick(&state);
                return;
            }
        }
    });
}
