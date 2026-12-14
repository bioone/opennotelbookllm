//! Not-shipped external-sync policy evaluator (see docs/decisions/ADR-0002).
//!
//! This module exists only in test builds (`#[cfg(test)] mod sync_policy;`):
//! no route, table or network call uses it. It encodes the ADR's rules so the
//! local, reversible validation can show same-revision no-ops, one-way import
//! of a direct child revision, divergent-history conflicts, revoked or disabled
//! bindings, identity collisions, idempotent offline retries and per-scope
//! recording.
#![allow(dead_code)]

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SyncAction {
    Noop,
    ImportNewRevision,
    Conflict,
    Refused(&'static str),
}

#[derive(Clone, Debug)]
pub(crate) struct Binding {
    pub(crate) account: String,
    pub(crate) remote_id: String,
    pub(crate) remote_revision: i64,
    pub(crate) local_source_id: String,
    pub(crate) local_version_id: String,
}

#[derive(Clone, Debug)]
pub(crate) struct RemoteState {
    pub(crate) account: String,
    pub(crate) revision: i64,
    /// The revision this remote state descends from; `None` means the remote
    /// history starts here.
    pub(crate) parent_revision: Option<i64>,
}

/// One-way decision for a manual refresh. Only a direct child of the bound
/// revision imports; divergent history is a conflict and is never overwritten.
pub(crate) fn plan(binding: &Binding, remote: &RemoteState, enabled: bool, authorized: bool) -> SyncAction {
    if !enabled {
        return SyncAction::Refused("disabled");
    }
    if !authorized {
        return SyncAction::Refused("revoked");
    }
    if remote.account != binding.account {
        return SyncAction::Refused("identity collision");
    }
    if remote.revision == binding.remote_revision {
        return SyncAction::Noop;
    }
    if remote.revision > binding.remote_revision && remote.parent_revision == Some(binding.remote_revision) {
        return SyncAction::ImportNewRevision;
    }
    SyncAction::Conflict
}

/// A retry is idempotent: once a revision was imported, the same revision (or
/// an older one) becomes a no-op, so an offline resend cannot import twice.
pub(crate) fn retry(binding: &Binding, remote: &RemoteState, imported_revision: Option<i64>) -> SyncAction {
    if imported_revision.is_some_and(|imported| remote.revision <= imported) {
        return SyncAction::Noop;
    }
    plan(binding, remote, true, true)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ScopeReport {
    pub(crate) sources: usize,
    pub(crate) chats: usize,
    pub(crate) artifacts: usize,
}

/// Each scope is recorded separately; a disabled scope contributes nothing and
/// is never silently folded into another one.
pub(crate) fn scopes(sources: bool, chats: bool, artifacts: bool, counts: (usize, usize, usize)) -> ScopeReport {
    ScopeReport {
        sources: if sources { counts.0 } else { 0 },
        chats: if chats { counts.1 } else { 0 },
        artifacts: if artifacts { counts.2 } else { 0 },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn binding() -> Binding {
        Binding {
            account: "alice@example".into(),
            remote_id: "drive-file-1".into(),
            remote_revision: 7,
            local_source_id: "source-1".into(),
            local_version_id: "version-1".into(),
        }
    }

    fn remote(revision: i64, parent: Option<i64>) -> RemoteState {
        RemoteState { account: "alice@example".into(), revision, parent_revision: parent }
    }

    #[test]
    fn same_revision_is_a_noop() {
        assert_eq!(plan(&binding(), &remote(7, Some(6)), true, true), SyncAction::Noop);
    }

    #[test]
    fn a_direct_child_imports_and_divergent_history_conflicts() {
        assert_eq!(plan(&binding(), &remote(8, Some(7)), true, true), SyncAction::ImportNewRevision);
        assert_eq!(plan(&binding(), &remote(8, Some(4)), true, true), SyncAction::Conflict, "no silent overwrite");
        assert_eq!(plan(&binding(), &remote(6, Some(5)), true, true), SyncAction::Conflict);
    }

    #[test]
    fn disabled_and_revoked_bindings_send_nothing() {
        assert_eq!(plan(&binding(), &remote(8, Some(7)), false, true), SyncAction::Refused("disabled"));
        assert_eq!(plan(&binding(), &remote(8, Some(7)), true, false), SyncAction::Refused("revoked"));
        assert_eq!(plan(&binding(), &remote(8, Some(7)), false, false), SyncAction::Refused("disabled"));
    }

    #[test]
    fn a_different_account_is_an_identity_collision() {
        let mut other = remote(8, Some(7));
        other.account = "bob@example".into();
        assert_eq!(plan(&binding(), &other, true, true), SyncAction::Refused("identity collision"));
    }

    #[test]
    fn offline_retries_never_import_the_same_revision_twice() {
        assert_eq!(retry(&binding(), &remote(8, Some(7)), None), SyncAction::ImportNewRevision);
        assert_eq!(retry(&binding(), &remote(8, Some(7)), Some(8)), SyncAction::Noop);
        assert_eq!(retry(&binding(), &remote(7, Some(6)), Some(8)), SyncAction::Noop);
    }

    #[test]
    fn scopes_are_recorded_separately() {
        assert_eq!(scopes(true, false, true, (3, 5, 2)), ScopeReport { sources: 3, chats: 0, artifacts: 2 });
        assert_eq!(scopes(false, false, false, (3, 5, 2)), ScopeReport::default());
    }
}
