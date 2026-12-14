"""Source-checked control-flow/SQL projections; NOT a Rust/API execution.

Exit 0 means the stated counterexamples were reproduced in the projection.
It is NOT an acceptance gate. Production API probes are separate.
"""
from pathlib import Path
import hashlib
import json
import re
import sqlite3

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "source/opennotelbookllm-main"
OUT = Path(__file__).with_name("offline_projection_receipt.json")
read = lambda path: (SOURCE / path).read_text()
measurements = read("crates/notebook-core/src/grounded_reply/measurements.rs")
reports = read("crates/notebook-core/src/research_reports.rs")
store = read("crates/notebook-core/src/store.rs")
candidates = read("crates/notebook-core/src/research_candidates.rs")
app = read("crates/notebook-core/src/lib.rs")

assert "refs.extend(pair[1].refs.iter().copied());" in measurements
assert 'if read == 0 {\n            break "no_hits";' in reports
assert "crate::research_candidates::store_report_candidates(db, &report_id, &report_evidence)?;" in reports
publish = reports[reports.index("    // The pages this report read join the inbox"):reports.index("#[cfg(test)]")]
assert "transaction" not in publish[publish.index("state\n"):]
assert "f(&mut connection)" in app

results = []

# Restricted to integer ms, with the same group boundaries / union as verify.
# The wider Rust quantity parser is deliberately not claimed to be executed.
def projected_ms_check(answer, by_ref):
    groups = [(m.start(), m.end(), [int(m[1])]) for m in re.finditer(r"\[(\d+)\]", answer)]
    checks = [(answer[:groups[0][0]], groups[0][2])]
    for left, right in zip(groups, groups[1:]):
        checks.append((answer[left[1]:right[0]], left[2] + right[2]))
    checks.append((answer[groups[-1][1]:], groups[-1][2]))
    return all(all(int(value) in set().union(*(by_ref[r] for r in refs))
                   for value in re.findall(r"(\d+)\s*ms", text))
               for text, refs in checks)

answer = "Record A: 42 ms [1]. Record B: 42 ms [2]."
accepted = projected_ms_check(answer, {1: {42}, 2: {900}})
assert accepted
assert not projected_ms_check("Record A: 900 ms [1]. Record B: 42 ms [2].", {1: {42}, 2: {900}})
results.append({"id": "CORE-NUMERIC-REF-UNION", "level": "source_checked_control_flow_projection",
                "answer": answer, "evidence": {"1": "42 ms", "2": "900 ms"},
                "observed": "accepted_by_union", "wanted": "reject_the_42_ms_claim_bound_only_to_ref_2"})

# The current loop keeps B pending, but no_hits exits after A.
gaps, attempts, rounds = ["A", "B"], set(), []
for _ in range(2):
    next_gap = next((g for g in gaps if g not in attempts), None)
    if next_gap is None:
        reason = "all_gaps_attempted"; break
    attempts.add(next_gap); rounds.append(next_gap)
    read_count = 0 if next_gap == "A" else 1
    if read_count == 0:
        reason = "no_hits"; break
assert rounds == ["A"] and "B" not in attempts
results.append({"id": "CORE-GAP-NO-HITS", "level": "source_checked_control_flow_projection",
                "budget": 2, "gaps": gaps, "searched": rounds, "stop": reason,
                "unsearched_with_available_budget": ["B"]})

# AppState::db does not open a transaction. Use the production INSERT and UPDATE
# statements extracted verbatim, with a trigger to inject a final-write failure.
insert = re.search(r'"(INSERT OR IGNORE INTO research_candidates\(id, run_id, report_id, round, position, canonical_url, title, excerpt, page_text, state\).*?)"', candidates, re.S).group(1)
update = re.search(r'"(UPDATE research_reports SET budget=\?1, searches_used=\?2, rounds=\?3, stop_reason=\?4,.*?WHERE id=\?7)"', publish, re.S).group(1)
db = sqlite3.connect(":memory:", isolation_level=None)
db.executescript("""
CREATE TABLE research_reports(id TEXT PRIMARY KEY, budget INT, searches_used INT, rounds INT,
 stop_reason TEXT, report_json TEXT, status TEXT, error TEXT, updated_at TEXT);
CREATE TABLE research_candidates(id TEXT PRIMARY KEY, run_id TEXT, report_id TEXT, round INT,
 position INT, canonical_url TEXT, title TEXT, excerpt TEXT, page_text TEXT, state TEXT,
 UNIQUE(report_id,canonical_url));
INSERT INTO research_reports VALUES('report',1,0,0,'','{}','running',NULL,'before');
CREATE TRIGGER fail_report_publish BEFORE UPDATE ON research_reports
 WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT,'injected final-write failure'); END;
""")
db.execute(insert, ["candidate", "report", 1, 0, "https://example.org/one", "One", "Evidence"])
try:
    db.execute(update, [1, 1, 1, "gaps_resolved", "{}", "now", "report"])
    raise AssertionError("fault was not injected")
except sqlite3.IntegrityError:
    pass
count = db.execute("SELECT COUNT(*) FROM research_candidates").fetchone()[0]
assert count == 1
results.append({"id": "CORE-REPORT-NONATOMIC-PUBLISH", "level": "production_SQL_fault_injection_projection",
                "injected_fault": "abort_final_report_UPDATE", "candidates_left": count,
                "report_state": db.execute("SELECT status FROM research_reports").fetchone()[0],
                "wanted": "rollback_all_candidate_inserts"})

# The evidence read and the expected stamp are separate awaited DB operations.
stamp_sql = re.search(r'"(SELECT s.content_hash,\s+EXISTS\(SELECT 1 FROM notebook_sources ns.*?FROM sources s WHERE s.id=\?1)"', reports, re.S).group(1)
db.executescript("""
CREATE TABLE sources(id TEXT PRIMARY KEY, content_hash TEXT, content TEXT);
CREATE TABLE notebook_sources(notebook_id TEXT, source_id TEXT);
INSERT INTO sources VALUES('s','oldhash','old evidence');
INSERT INTO notebook_sources VALUES('n','s');
""")
evidence = db.execute("SELECT content FROM sources WHERE id='s'").fetchone()[0]
db.execute("DELETE FROM notebook_sources WHERE notebook_id='n'")
expected = db.execute(stamp_sql, ["s", "n"]).fetchone()
live = db.execute(stamp_sql, ["s", "n"]).fetchone()
assert expected == live and expected[1] == 0
results.append({"id": "CORE-REPORT-READ-STAMP-RACE", "level": "production_SQL_interleaving_projection",
                "interleaving": ["read old evidence", "unlink source", "capture expected stamp", "publish compares same stamp"],
                "evidence": evidence, "expected_stamp": list(expected), "publish_stamp": list(live),
                "equality_gate_allows_publish": expected == live})

# The production dedup branch returns an existing source without comparing body.
assert 'let (source, _created) = store::insert_library_source_with_identity(' in candidates
assert 'return Ok((source(db, &source_id)?, false));' in store
db.execute("UPDATE sources SET content='old page',content_hash='old' WHERE id='s'")
candidate_page = "new fetched page"
returned = db.execute("SELECT id,content FROM sources WHERE id='s'").fetchone()
results.append({"id": "CORE-CANDIDATE-SAME-URL-NEW-BODY", "level": "source_checked_SQL_projection",
                "approved_page_text": candidate_page, "dedup_return": list(returned),
                "body_matches_approved_read": returned[1] == candidate_page})

receipt = {"scope": "Independent source-checked projections, not full Rust or desktop execution",
           "source_zip_sha256": "66ef48d48c44127b765f653cc2b93b466d220cd77f9d569b0bb001e17048c0e0",
           "exit_zero_means": "counterexamples observed; not product acceptance",
           "production_api": "Not Run here; see production_core_probes.mjs",
           "results": results,
           "source_hashes": {p: hashlib.sha256((SOURCE/p).read_bytes()).hexdigest() for p in [
               "crates/notebook-core/src/grounded_reply/measurements.rs", "crates/notebook-core/src/research_reports.rs",
               "crates/notebook-core/src/research_candidates.rs", "crates/notebook-core/src/store.rs", "crates/notebook-core/src/lib.rs"]}}
OUT.write_text(json.dumps(receipt, ensure_ascii=False, indent=2))
print(json.dumps({"receipt": str(OUT), "counterexamples": len(results), "full_app_executed": False}))
