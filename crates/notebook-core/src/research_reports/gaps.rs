//! Bounded per-question search. Search outcomes and the overall stop reason
//! are separate, so a single empty result cannot stop other pending work.
use super::{
    MAX_READ_PER_ROUND, MAX_ROUNDS, MAX_WEB_CHARS, RunInput, clip, publication,
    search::{Source, search},
    steps::{self, Step},
    synthesis::{SynthesisStage, synthesize},
};
use crate::{AppState, Result, now, retrieval};
use rusqlite::params;
use serde_json::{Value, json};
use std::collections::HashSet;

fn reconcile(mut previous: Vec<Value>, next: Vec<Value>, rounds: &[Value]) -> Vec<Value> {
    // Preserve the question order across rounds, including a searched but
    // unanswered question the synthesizer is still reporting.
    previous.retain(|gap| {
        next.iter().any(|open| open["text"] == gap["text"])
            || !rounds
                .iter()
                .any(|r| r["gap"] == gap["text"] && r["outcome"] == "added_evidence")
    });
    for gap in next {
        if let Some(open) = previous.iter_mut().find(|open| open["text"] == gap["text"]) {
            *open = gap;
        } else {
            previous.push(gap);
        }
    }
    previous
}

pub(super) async fn execute_report(state: &AppState, input: RunInput) -> Result<()> {
    let RunInput {
        report_id,
        notebook_id,
        question,
        budget,
        provider,
        mut source,
        mut evidence,
        library_evidence,
        expected_stamp,
    } = input;
    let stage = SynthesisStage::new(&provider, &question);
    let (mut blocks, mut gaps, first_sent) = synthesize(
        state, &report_id, 0, &provider, &stage, &question, &evidence,
    )
    .await?;
    let mut sent_refs: std::collections::BTreeSet<usize> = first_sent.iter().copied().collect();
    let mut rounds = Vec::new();

    // Attempts per gap text: a gap that is still open after being searched
    // must not block the ones behind it, and must not be searched again.
    let mut attempted = HashSet::new();
    let mut seen_urls: HashSet<String> = evidence
        .iter()
        .filter_map(|item| item["url"].as_str().map(str::to_owned))
        .collect();

    let stop_reason = loop {
        if gaps.is_empty() {
            break if rounds.is_empty() {
                "library_sufficient"
            } else {
                "gaps_resolved"
            };
        }
        let Some(index) = gaps
            .iter()
            .position(|gap| !attempted.contains(gap["text"].as_str().unwrap_or_default()))
        else {
            // Every named gap was searched; the open list is not new work.
            break "all_gaps_attempted";
        };
        if rounds.len() >= budget as usize {
            break "budget_exhausted";
        }
        if rounds.len() >= MAX_ROUNDS {
            break "rounds_exhausted";
        }
        let gap = gaps[index]["text"].as_str().unwrap_or_default().to_owned();
        attempted.insert(gap.clone());
        let round = rounds.len() + 1;
        let replay = matches!(&source, Source::Replay { .. });
        let (found, origin, provider_name) = match steps::run(
            state,
            &report_id,
            Step::Search { round, replay },
            search(state, &mut source, round, &gap),
        )
        .await
        {
            Err(error) if error.code == "usage_budget_exhausted" => break "usage_budget_exhausted",
            other => other?,
        };

        let mut read = 0usize;
        let found_view = found
            .iter()
            .map(|page| json!({ "title": page.title, "url": page.url, "readable": page.readable, "excerpt": clip(&page.excerpt, 300) }))
            .collect::<Vec<_>>();
        for page in &found {
            if !page.readable || read >= MAX_READ_PER_ROUND || !seen_urls.insert(page.url.clone()) {
                continue;
            }
            let ref_number = evidence.len() + 1;
            let excerpt = clip(&page.text, MAX_WEB_CHARS);
            evidence.push(json!({
                "ref": ref_number,
                "kind": "web",
                "url": page.url,
                "title": page.title,
                "excerpt": excerpt,
                "hash": retrieval::hash(&page.text),
                "round": round,
            }));
            read += 1;
        }
        // What this one attempt produced. A gap that found nothing is exhausted
        // by its own attempt; it must not end the walk for the gaps behind it.
        let outcome = if read > 0 {
            "added_evidence"
        } else if found.is_empty() {
            "no_hits"
        } else if !found.iter().any(|page| page.readable) {
            "unreadable"
        } else {
            "duplicate_only"
        };
        rounds.push(json!({
            "round": round,
            "gap": gap,
            "gap_id": retrieval::hash(&gap),
            "search_count": 1,
            "query": gap,
            "origin": origin,
            "provider": provider_name,
            "found": found_view,
            "read": read,
            "outcome": outcome,
        }));
        // The running entry shows how far the walk got before it stopped.
        state
            .db({
                let report_id = report_id.clone();

                let count = rounds.len() as i64;
                move |db| {
                    db.execute(
                        "UPDATE research_reports SET searches_used=?1, rounds=?1, updated_at=?2 WHERE id=?3 AND status='running'",
                        params![count, now(), report_id],
                    )?;
                    Ok(())
                }
            })
            .await?;
        if read == 0 {
            // The attempt is recorded; this gap is exhausted. Do not call
            // synthesis without new material — the next pending gap still gets
            // its turn while the global budget and round caps allow.
            continue;
        }
        let (next_blocks, next_gaps, sent) = match synthesize(
            state, &report_id, round, &provider, &stage, &question, &evidence,
        )
        .await
        {
            Err(error) if error.code == "usage_budget_exhausted" => {
                if let Some(last) = rounds.last_mut() {
                    last["sent_refs"] = json!([]);
                    last["synthesis_status"] = json!("usage_budget_exhausted");
                }
                break "usage_budget_exhausted";
            }
            other => other?,
        };
        sent_refs.extend(sent.iter().copied());
        if let Some(last) = rounds.last_mut() {
            last["sent_refs"] = json!(sent);
        }
        blocks = next_blocks;
        // Keep pending work and exhausted questions without evidence. A
        // later synthesis may omit an earlier gap even if it never saw an
        // answer. Only a search with evidence can clear that question.
        gaps = reconcile(gaps, next_gaps, &rounds);
    };

    // Every round carries the reason the walk ended, alongside its gap id and
    // attempt count; older reports without these fields stay readable.
    for round in rounds.iter_mut() {
        round["stop_reason"] = json!(stop_reason);
    }

    // The stored material is exactly what the model was shown: an item that
    // never fit must not read as if it had been read.
    let sent_refs: Vec<usize> = sent_refs.into_iter().collect();
    let sent_set: HashSet<usize> = sent_refs.iter().copied().collect();
    let excluded_refs: Vec<usize> = evidence
        .iter()
        .filter_map(|item| item["ref"].as_u64().map(|n| n as usize))
        .filter(|reference| !sent_set.contains(reference))
        .collect();
    let evidence: Vec<Value> = evidence
        .into_iter()
        .filter(|item| {
            item["ref"]
                .as_u64()
                .is_some_and(|n| sent_set.contains(&(n as usize)))
        })
        .collect();
    let report = json!({
        "blocks": blocks,
        "evidence": evidence,
        "rounds": rounds,
        "unresolved": gaps,
        "context_budget": stage.budget(),
        "sent_refs": sent_refs,
        "excluded_refs": excluded_refs,
        "model": { "connection_id": provider["id"], "chat_model": provider["chat_model"] },
    });
    // The model may never see some retrieved records. Revalidate only
    // material that reached a synthesis, preserving the acquisition order.
    let (records, stamps): (Vec<_>, Vec<_>) = library_evidence
        .into_iter()
        .zip(expected_stamp)
        .filter(|(item, _)| {
            item["ref"]
                .as_u64()
                .is_some_and(|n| sent_set.contains(&(n as usize)))
        })
        .unzip();
    state
        .db(move |db| {
            publication::publish(
                db,
                &report_id,
                &notebook_id,
                &records,
                &stamps,
                &report,
                stop_reason,
            )
        })
        .await
}
