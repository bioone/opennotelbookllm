//! The single injection guard for personalization (R4-T11).
//!
//! Every send entry point asks this module whether an item may be used. The
//! answer is computed from three independent sources, so one missing check
//! cannot leak a revoked item:
//!
//! * the stored item state (`isolated` from a revoked basis, `restored` from an
//!   unacknowledged backup, `disputed` from a slot conflict);
//! * the revocation ledger, which holds the random UUID of every removed item.
//!   A dependency walk follows the stored edges and terminates on a cycle, so a
//!   dependent of a removed basis can never become eligible again through a
//!   paraphrase or a summary;
//! * the live key groups, so a slot with contradictory values is never sent.
//!
//! The guard never deletes anything. It returns a reason per refused item, which
//! the profile and the panel show as the explanation.
use crate::personalization::repo;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// The answer one request must obey. `read_ok` mirrors the notebook's explicit
/// opt-in; `write_ok`/`remote_ok` are the declared scope.
#[derive(Debug)]
pub(crate) struct Gate {
    pub read_ok: bool,
    pub write_ok: bool,
    pub remote_ok: bool,
    pub epoch: i64,
    /// Item id -> the reason it must not be injected.
    pub refused: BTreeMap<String, &'static str>,
    pub restored: usize,
}

impl Gate {
    pub(crate) fn reason(&self, id: &str) -> Option<&'static str> {
        self.refused.get(id).copied()
    }
}

fn reason_for(state: &str) -> Option<&'static str> {
    match state {
        repo::STATE_ISOLATED => Some(repo::REASON_BASIS_REVOKED),
        repo::STATE_RESTORED => Some(repo::REASON_RESTORE_UNVERIFIED),
        repo::STATE_DISPUTED => Some(repo::REASON_CONFLICT),
        repo::STATE_SUPERSEDED => Some(repo::REASON_DUPLICATE),
        _ => None,
    }
}

/// Whether any basis behind this item is revoked or isolated. The walk uses the
/// stored edges, the ledger and the resolved ancestor states, and the visited
/// set makes a dependency cycle terminate.
fn depends_on_unavailable(
    doc: &repo::Doc,
    resolved: &BTreeMap<String, repo::Resolved>,
    revoked: &BTreeSet<&str>,
    id: &str,
) -> bool {
    let mut direct: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for edge in &doc.deps {
        direct
            .entry(edge.object_id.as_str())
            .or_default()
            .push(edge.parent_id.as_str());
    }
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    queue.push_back(id.to_owned());
    while let Some(current) = queue.pop_front() {
        if !seen.insert(current.clone()) {
            continue;
        }
        let Some(parents) = direct.get(current.as_str()) else {
            continue;
        };
        for parent in parents {
            if revoked.contains(parent) {
                return true;
            }
            if resolved
                .get(*parent)
                .is_some_and(|entry| entry.state == repo::STATE_ISOLATED)
            {
                return true;
            }
            if !seen.contains(*parent) {
                queue.push_back((*parent).to_owned());
            }
        }
    }
    false
}

/// Build the gate. `items` and `resolved` must come from the same document, so
/// the key groups and the states agree.
pub(crate) fn gate(
    enabled: bool,
    doc: &repo::Doc,
    resolved: &BTreeMap<String, repo::Resolved>,
    items: &[repo::Item<'_>],
    ledger: &[repo::Revoked],
) -> Gate {
    let revoked = repo::revoked_set(ledger);
    let mut refused: BTreeMap<String, &'static str> = BTreeMap::new();
    let mut restored = 0;
    for item in items {
        let Some(entry) = resolved.get(item.id) else {
            // An item the projection never saw is not eligible either.
            refused.insert(item.id.to_owned(), repo::REASON_BASIS_REVOKED);
            continue;
        };
        if entry.state == repo::STATE_RESTORED {
            restored += 1;
        }
        if let Some(reason) = reason_for(&entry.state) {
            refused.insert(item.id.to_owned(), reason);
        } else if revoked.contains(item.id) {
            // A resurrected row that carries a tombstoned UUID (an old backup
            // merged without the ledger) is refused even if its state says
            // active. This is the "old copy cannot revive" case.
            refused.insert(item.id.to_owned(), repo::REASON_BASIS_REVOKED);
        } else if !entry.confirmed && depends_on_unavailable(doc, resolved, &revoked, item.id) {
            refused.insert(item.id.to_owned(), repo::REASON_BASIS_REVOKED);
        }
    }
    Gate {
        read_ok: enabled,
        write_ok: doc.scope.write_ok,
        remote_ok: doc.scope.remote_ok,
        epoch: doc.scope.epoch,
        refused,
        restored,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::personalization::repo::{self, Doc, Item, KeyHints};

    fn item<'a>(id: &'a str, kind: &'a str, text: &'a str) -> Item<'a> {
        Item {
            id,
            kind,
            text,
            provenance: "user_entered",
            hints: KeyHints::default(),
        }
    }

    fn gate_for(doc: &mut Doc, items: &[Item<'_>]) -> Gate {
        let mut ledger = Vec::new();
        repo::revoke_object(&mut ledger, "root", doc.scope.epoch, "deleted");
        let resolved = repo::bookkeep(doc, items).unwrap();
        gate(true, doc, &resolved, items, &ledger)
    }
    #[test]
    fn a_summary_that_depends_on_a_revoked_basis_is_refused_and_a_cycle_terminates() {
        let mut doc = Doc::default();
        repo::set_dep(&mut doc, "summary", &["root".into()]);
        repo::set_dep(&mut doc, "child", &["summary".into()]);
        repo::set_dep(&mut doc, "root", &["child".into()]); // cycle root -> child -> summary -> root
        let items = [
            item("root", "preference", "prefer short units"),
            item("summary", "fact", "the short-units rule"),
            item("child", "goal", "apply it to reports"),
        ];
        let decision = gate_for(&mut doc, &items);
        assert_eq!(decision.refused.get("root"), Some(&repo::REASON_BASIS_REVOKED));
        assert_eq!(
            decision.refused.get("summary"),
            Some(&repo::REASON_BASIS_REVOKED)
        );
        assert_eq!(
            decision.refused.get("child"),
            Some(&repo::REASON_BASIS_REVOKED)
        );
    }

    #[test]
    fn a_restored_entry_is_refused_until_the_scope_is_acknowledged() {
        let mut doc = Doc::default();
        let items = [item("e1", "preference", "prefer short units")];
        repo::seal(&mut doc, "marker", 1, &["e1".into()]);
        let resolved = repo::bookkeep(&mut doc, &items).unwrap();
        let decision = gate(true, &doc, &resolved, &items, &[]);
        assert_eq!(
            decision.refused.get("e1"),
            Some(&repo::REASON_RESTORE_UNVERIFIED)
        );
        assert_eq!(decision.restored, 1);
        // Acknowledging the restore generation is the explicit act that
        // releases the sealed entries.
        repo::acknowledge_restore(&mut doc);
        let resolved = repo::bookkeep(&mut doc, &items).unwrap();
        let decision = gate(true, &doc, &resolved, &items, &[]);
        assert_eq!(decision.refused.get("e1"), None);
        assert_eq!(decision.restored, 0);

        // Read permission is the explicit opt-in, default off.
        let decision = gate(false, &doc, &resolved, &items, &[]);
        assert!(!decision.read_ok);
    }

    #[test]
    fn contradictory_values_in_one_slot_are_refused() {
        let mut doc = Doc::default();
        // Force the same slot for both: an explicit slot is part of the key.
        let hints = KeyHints {
            slot: Some("closing"),
            ..KeyHints::default()
        };
        let items = [
            Item { hints, ..item("a", "preference", "close with one sentence") },
            Item { hints, ..item("b", "preference", "close with a checklist") },
        ];
        let resolved = repo::bookkeep(&mut doc, &items).unwrap();
        let decision = gate(true, &doc, &resolved, &items, &[]);
        assert_eq!(decision.refused.get("a"), Some(&repo::REASON_CONFLICT));
        assert_eq!(decision.refused.get("b"), Some(&repo::REASON_CONFLICT));
    }
}
