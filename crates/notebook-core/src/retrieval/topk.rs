//! A stable, bounded top-K selection for record-level rankings.
//!
//! Ranking first and fetching bodies by page must not keep every matching
//! record in memory: a broad query over a large library can match every
//! passage. This collection keeps at most the requested window of records,
//! in the exact order the grouped response uses — score descending, then the
//! stable tie key ascending (`insight < note < source`, matching
//! `record_index::Kind`'s derived order, then the record id). A passage whose
//! score is inserted later can never outrank an earlier one at the same score,
//! so the bounded set is the same set a full sort would keep.
use std::cmp::Ordering;

/// One kept record. `key` names the best passage, `score` its relevance and
/// `tie` the stable tie key `(kind rank, record id)` used after the score.
pub(crate) struct Entry<T> {
    pub key: String,
    pub score: f64,
    pub tie: (u8, String),
    pub value: T,
}

impl<T> Entry<T> {
    /// Page order: better entries compare `Less`.
    fn order(&self, other: &Self) -> Ordering {
        other
            .score
            .total_cmp(&self.score)
            .then_with(|| self.tie.cmp(&other.tie))
    }

    /// True when `self` would be evicted before `other`.
    fn is_worse_than(&self, other: &Self) -> bool {
        self.order(other) == Ordering::Greater
    }
}

/// A bounded heap keeping the best entries under [`Entry::order`].
pub(crate) struct TopK<T> {
    limit: usize,
    entries: Vec<Entry<T>>,
}

impl<T> TopK<T> {
    pub(crate) fn new(limit: usize) -> Self {
        Self { limit, entries: Vec::new() }
    }

    /// A bounded max-heap on `Entry::order`: the root is the worst kept
    /// entry, so a candidate only ever has to beat the root.
    pub(crate) fn push(&mut self, entry: Entry<T>) {
        if self.limit == 0 {
            return;
        }
        if self.entries.len() < self.limit {
            self.entries.push(entry);
            self.sift_up(self.entries.len() - 1);
            return;
        }
        // The root is the worst kept entry. A candidate that does not beat it
        // can never enter, because every later candidate scores no higher.
        if self.entries[0].is_worse_than(&entry) {
            self.entries[0] = entry;
            self.sift_down(0);
        }
    }

    fn sift_up(&mut self, mut index: usize) {
        while index > 0 {
            let parent = (index - 1) / 2;
            if self.entries[index].is_worse_than(&self.entries[parent]) {
                self.entries.swap(parent, index);
                index = parent;
            } else {
                break;
            }
        }
    }

    fn sift_down(&mut self, mut index: usize) {
        loop {
            let left = index * 2 + 1;
            let right = left + 1;
            let mut worst = index;
            if left < self.entries.len() && self.entries[left].is_worse_than(&self.entries[worst]) {
                worst = left;
            }
            if right < self.entries.len() && self.entries[right].is_worse_than(&self.entries[worst]) {
                worst = right;
            }
            if worst == index {
                return;
            }
            self.entries.swap(index, worst);
            index = worst;
        }
    }

    /// Consume the collection, best entry first.
    pub(crate) fn into_sorted(mut self) -> Vec<Entry<T>> {
        self.entries.sort_by(|a, b| a.order(b));
        self.entries
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(score: f64, tie: (u8, &str)) -> Entry<usize> {
        Entry { key: tie.1.to_owned(), score, tie: (tie.0, tie.1.to_owned()), value: tie.1.len() }
    }

    fn kept(top: TopK<usize>) -> Vec<(f64, (u8, String))> {
        top.into_sorted().into_iter().map(|entry| (entry.score, entry.tie)).collect()
    }

    #[test]
    fn keeps_the_best_scores_and_sorts_best_first() {
        let mut top = TopK::new(3);
        for (index, score) in [0.5, 2.0, 1.0, 3.0, 0.25].into_iter().enumerate() {
            top.push(entry(score, (2, &format!("s{index}"))));
        }
        let kept = kept(top);
        assert_eq!(kept.len(), 3);
        assert_eq!(kept, [(3.0, (2, "s3".into())), (2.0, (2, "s1".into())), (1.0, (2, "s2".into()))]);
    }

    #[test]
    fn equal_scores_keep_the_smaller_tie_key() {
        let mut top = TopK::new(2);
        top.push(entry(1.0, (1, "note-z")));
        top.push(entry(1.0, (0, "insight-a")));
        top.push(entry(1.0, (2, "source-m")));
        top.push(entry(1.0, (0, "insight-b")));
        assert_eq!(kept(top), [(1.0, (0, "insight-a".into())), (1.0, (0, "insight-b".into()))]);
    }

    #[test]
    fn a_zero_limit_keeps_nothing() {
        let mut top = TopK::new(0);
        top.push(entry(9.0, (2, "source")));
        assert!(top.into_sorted().is_empty());
    }

    #[test]
    fn a_heap_larger_than_the_input_keeps_everything() {
        let mut top = TopK::new(10);
        top.push(entry(1.0, (2, "source-b")));
        top.push(entry(2.0, (2, "source-a")));
        let kept = kept(top);
        assert_eq!(kept.len(), 2);
        assert_eq!(kept, [(2.0, (2, "source-a".into())), (1.0, (2, "source-b".into()))]);
    }

    #[test]
    fn insertion_order_never_changes_the_kept_set() {
        let entries = [(1.0, (2, "c")), (3.0, (2, "a")), (2.0, (2, "b")), (0.5, (0, "d"))];
        for order in 0..entries.len() {
            let mut top = TopK::new(2);
            for step in 0..entries.len() {
                let (score, tie) = entries[(order + step) % entries.len()];
                top.push(entry(score, tie));
            }
            assert_eq!(kept(top), [(3.0, (2, "a".into())), (2.0, (2, "b".into()))]);
        }
    }

    #[test]
    fn the_bounded_heap_matches_a_full_sort() {
        let mut top = TopK::new(7);
        let mut all = Vec::new();
        for index in 0..200 {
            let score = ((index * 37) % 23) as f64 / 3.0;
            let entry = entry(score, (2, &format!("record-{index:03}")));
            top.push(entry);
            all.push((score, (2, format!("record-{index:03}"))));
        }
        all.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        all.truncate(7);
        assert_eq!(kept(top), all);
    }
}
