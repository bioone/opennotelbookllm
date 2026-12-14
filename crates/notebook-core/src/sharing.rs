//! Not-shipped collaboration policy evaluator (see docs/decisions/ADR-0001).
//!
//! This module exists only in test builds (`#[cfg(test)] mod sharing;`): no
//! route, table or public API uses it. It encodes the ADR's rules so the local,
//! reversible validation can refuse unauthorized, revoked and expired shares,
//! detect offline conflicts, and prove a share snapshot carries only the
//! selected sources without credentials or the whole library.
#![allow(dead_code)]

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Role {
    Owner,
    Editor,
    Viewer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Visibility {
    Private,
    Public,
}

#[derive(Clone, Debug)]
pub(crate) struct Share {
    pub(crate) id: String,
    pub(crate) visibility: Visibility,
    pub(crate) grants: Vec<(String, Role)>,
    pub(crate) expires_at_ms: Option<i64>,
    pub(crate) revoked_at_ms: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Decision {
    Allow(Role),
    Deny(&'static str),
}

/// Access is a pure function of the share, the actor and the clock. Expiry is
/// exclusive: at exactly `expires_at_ms` the share is already expired.
pub(crate) fn evaluate(share: &Share, user: &str, now_ms: i64) -> Decision {
    if share.revoked_at_ms.is_some_and(|revoked| now_ms >= revoked) {
        return Decision::Deny("revoked");
    }
    if share.expires_at_ms.is_some_and(|expires| now_ms >= expires) {
        return Decision::Deny("expired");
    }
    match share.grants.iter().find(|(granted, _)| granted == user) {
        Some((_, role)) => Decision::Allow(*role),
        None => Decision::Deny("not granted"),
    }
}

/// The snapshot a share may carry: only the explicitly selected source ids,
/// never credentials, and never the whole library unless every source was
/// selected. Public and private shares use the same rule.
pub(crate) fn build_snapshot(
    visibility: Visibility,
    selected: &[String],
    all_sources: &[String],
    credentials: &[String],
) -> Result<Vec<String>, &'static str> {
    let _ = visibility; // both visibilities obey the same composition rule
    let unselected: Vec<&String> = all_sources.iter().filter(|source| !selected.contains(source)).collect();
    if selected.is_empty() {
        return Err("empty selection");
    }
    if selected.len() == all_sources.len() && all_sources.len() > 1 {
        return Err("whole library selected; require an explicit subset");
    }
    if !credentials.is_empty() {
        return Err("credentials must never travel in a share snapshot");
    }
    if !unselected.is_empty() && selected.iter().any(|source| !all_sources.contains(source)) {
        return Err("selection contains unknown sources");
    }
    Ok(selected.to_vec())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Merge {
    Take(String),
    Conflict,
}

/// Two devices edited the same share while offline. A conflict is reported when
/// both sides moved away from the base revision; otherwise the newer side wins.
pub(crate) fn resolve_offline(base: &str, local: &str, remote: &str) -> Merge {
    if local == remote {
        return Merge::Take(local.to_owned());
    }
    if local == base {
        return Merge::Take(remote.to_owned());
    }
    if remote == base {
        return Merge::Take(local.to_owned());
    }
    Merge::Conflict
}

#[cfg(test)]
mod tests {
    use super::*;

    fn share(grants: &[(&str, Role)], expires: Option<i64>, revoked: Option<i64>) -> Share {
        Share {
            id: "share-1".into(),
            visibility: Visibility::Private,
            grants: grants.iter().map(|(user, role)| ((*user).to_owned(), *role)).collect(),
            expires_at_ms: expires,
            revoked_at_ms: revoked,
        }
    }

    #[test]
    fn unauthorized_users_are_refused() {
        let value = share(&[("alice", Role::Viewer)], None, None);
        assert_eq!(evaluate(&value, "alice", 0), Decision::Allow(Role::Viewer));
        assert_eq!(evaluate(&value, "bob", 0), Decision::Deny("not granted"));
        assert_eq!(evaluate(&value, "", 0), Decision::Deny("not granted"));
    }

    #[test]
    fn revocation_beats_grants_and_expiry() {
        let value = share(&[("alice", Role::Owner)], Some(1_000), Some(500));
        assert_eq!(evaluate(&value, "alice", 499), Decision::Allow(Role::Owner));
        assert_eq!(evaluate(&value, "alice", 500), Decision::Deny("revoked"));
        assert_eq!(evaluate(&value, "alice", 5_000), Decision::Deny("revoked"));
    }

    #[test]
    fn expiry_boundary_is_exclusive() {
        let value = share(&[("alice", Role::Editor)], Some(10_000), None);
        assert_eq!(evaluate(&value, "alice", 9_999), Decision::Allow(Role::Editor));
        assert_eq!(evaluate(&value, "alice", 10_000), Decision::Deny("expired"));
    }

    #[test]
    fn snapshot_carries_only_the_selected_sources() {
        let all = vec!["s1".to_owned(), "s2".to_owned(), "s3".to_owned()];
        let selected = vec!["s1".to_owned(), "s3".to_owned()];
        assert_eq!(build_snapshot(Visibility::Private, &selected, &all, &[]), Ok(selected.clone()));
        assert_eq!(build_snapshot(Visibility::Public, &selected, &all, &[]), Ok(selected.clone()));
        assert_eq!(build_snapshot(Visibility::Public, &[], &all, &[]), Err("empty selection"));
        assert_eq!(
            build_snapshot(Visibility::Public, &all, &all, &[]),
            Err("whole library selected; require an explicit subset")
        );
        assert_eq!(
            build_snapshot(Visibility::Public, &selected, &all, &["token".to_owned()]),
            Err("credentials must never travel in a share snapshot")
        );
        assert_eq!(
            build_snapshot(Visibility::Private, &["ghost".to_owned()], &all, &[]),
            Err("selection contains unknown sources")
        );
    }

    #[test]
    fn offline_conflicts_are_detected() {
        assert_eq!(resolve_offline("base", "base", "base"), Merge::Take("base".into()));
        assert_eq!(resolve_offline("base", "base", "remote"), Merge::Take("remote".into()));
        assert_eq!(resolve_offline("base", "local", "base"), Merge::Take("local".into()));
        assert_eq!(resolve_offline("base", "local", "remote"), Merge::Conflict);
    }
}
