//! Not-shipped device pairing and offline-queue policy (see
//! docs/decisions/ADR-0003). Test builds only: no route, table or network.
//!
//! The rules: one paired notebook per device binding; items are de-duplicated by
//! (device, client_request_id); a wrong target or a revoked pairing is refused
//! and never delivered; an offline item stays queued and is delivered exactly
//! once after reconnect.
#![allow(dead_code)]

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct QueueItem {
    pub(crate) device: String,
    pub(crate) client_request_id: String,
    pub(crate) notebook_id: String,
    pub(crate) payload_digest: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Delivery {
    Delivered,
    Refused(&'static str),
    Deferred,
}

/// Returns false when the (device, client_request_id) pair is already queued or
/// was already delivered in this session, so a resend never duplicates work.
pub(crate) fn enqueue(queue: &mut Vec<QueueItem>, delivered: &mut Vec<String>, item: QueueItem) -> bool {
    let key = format!("{}|{}", item.device, item.client_request_id);
    if delivered.contains(&key) || queue.iter().any(|existing| format!("{}|{}", existing.device, existing.client_request_id) == key) {
        return false;
    }
    queue.push(item);
    true
}

pub(crate) fn deliver(item: &QueueItem, paired_notebook: &str, authorized: bool, online: bool) -> Delivery {
    if !authorized {
        return Delivery::Refused("revoked");
    }
    if !online {
        return Delivery::Deferred;
    }
    if item.notebook_id != paired_notebook {
        return Delivery::Refused("wrong target");
    }
    Delivery::Delivered
}

/// Drain the queue once. Delivered and refused items leave the queue; deferred
/// items stay for the next reconnect. A revoked pairing delivers nothing.
pub(crate) fn drain(
    queue: Vec<QueueItem>,
    paired_notebook: &str,
    authorized: bool,
    online: bool,
) -> (Vec<QueueItem>, Vec<Delivery>, Vec<String>) {
    let mut pending = Vec::new();
    let mut outcomes = Vec::new();
    let mut delivered_keys = Vec::new();
    for item in queue {
        match deliver(&item, paired_notebook, authorized, online) {
            Delivery::Deferred => pending.push(item),
            outcome => {
                if outcome == Delivery::Delivered {
                    delivered_keys.push(format!("{}|{}", item.device, item.client_request_id));
                }
                outcomes.push(outcome);
            }
        }
    }
    (pending, outcomes, delivered_keys)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(device: &str, request: &str, notebook: &str) -> QueueItem {
        QueueItem {
            device: device.into(),
            client_request_id: request.into(),
            notebook_id: notebook.into(),
            payload_digest: "digest".into(),
        }
    }

    #[test]
    fn resending_the_same_client_request_never_queues_twice() {
        let mut queue = Vec::new();
        let mut delivered = Vec::new();
        assert!(enqueue(&mut queue, &mut delivered, item("phone", "r1", "book-a")));
        assert!(!enqueue(&mut queue, &mut delivered, item("phone", "r1", "book-a")));
        assert!(enqueue(&mut queue, &mut delivered, item("phone", "r2", "book-a")));
        assert_eq!(queue.len(), 2);
        delivered.push("phone|r1".into());
        assert!(!enqueue(&mut queue, &mut delivered, item("phone", "r1", "book-a")));
    }

    #[test]
    fn wrong_target_is_refused_and_never_delivered() {
        let value = item("phone", "r1", "book-b");
        assert_eq!(deliver(&value, "book-a", true, true), Delivery::Refused("wrong target"));
        let (pending, outcomes, delivered) = drain(vec![value], "book-a", true, true);
        assert!(pending.is_empty());
        assert_eq!(outcomes, vec![Delivery::Refused("wrong target")]);
        assert!(delivered.is_empty());
    }

    #[test]
    fn offline_items_stay_queued_and_deliver_once_after_reconnect() {
        let value = item("phone", "r1", "book-a");
        assert_eq!(deliver(&value, "book-a", true, false), Delivery::Deferred);
        let (pending, outcomes, delivered) = drain(vec![value.clone()], "book-a", true, false);
        assert_eq!(pending.len(), 1);
        assert!(outcomes.is_empty());
        assert!(delivered.is_empty());
        let (pending, outcomes, delivered_keys) = drain(pending, "book-a", true, true);
        assert!(pending.is_empty());
        assert_eq!(outcomes, vec![Delivery::Delivered]);
        assert_eq!(delivered_keys, vec!["phone|r1".to_owned()]);
    }

    #[test]
    fn a_revoked_pairing_delivers_nothing_after_reconnect() {
        let value = item("phone", "r1", "book-a");
        assert_eq!(deliver(&value, "book-a", false, true), Delivery::Refused("revoked"));
        assert_eq!(deliver(&value, "book-a", false, false), Delivery::Refused("revoked"));
        let (pending, outcomes, delivered) = drain(vec![value], "book-a", false, true);
        assert!(pending.is_empty());
        assert_eq!(outcomes, vec![Delivery::Refused("revoked")]);
        assert!(delivered.is_empty());
    }
}
