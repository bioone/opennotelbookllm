//! Additional read-only fields for the notebook's Studio library. The workspace
//! already has summaries for the other editors. Never fetch per-item details,
//! podcast scripts, report bodies or media to populate a list.
use crate::Result;
use rusqlite::Connection;
use serde_json::{Value, json};

pub(crate) fn summaries(db: &Connection, notebook: &str) -> Result<Value> {
    let mut reports = db.prepare(
        "SELECT id,question,status,stop_reason,searches_used,updated_at
         FROM research_reports WHERE notebook_id=?1 ORDER BY updated_at DESC,id",
    )?;
    let reports = reports
        .query_map([notebook], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "question": row.get::<_, String>(1)?,
                "status": row.get::<_, String>(2)?,
                "stop_reason": row.get::<_, String>(3)?,
                "searches_used": row.get::<_, i64>(4)?,
                "updated_at": row.get::<_, String>(5)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut podcasts = db.prepare(
        "SELECT p.id,p.title,p.status,p.updated_at,t.timeline_id
         FROM podcast_episodes p LEFT JOIN podcast_audio_timeline t ON t.episode_id=p.id
         WHERE p.notebook_id=?1 ORDER BY p.updated_at DESC,p.id",
    )?;
    let podcasts = podcasts
        .query_map([notebook], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "status": row.get::<_, String>(2)?,
                "updated_at": row.get::<_, String>(3)?,
                "timeline_id": row.get::<_, Option<String>>(4)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    Ok(json!({
        "notebook_id": notebook,
        "reports": reports,
        "podcasts": podcasts,
        "sources": source_summaries(db, notebook)?,
    }))
}

// Only inspect source references in indexed records and v51 coverage receipts.
// Version equality alone does not prove a claim, so a matching version gets
// no "verified" badge. Never look up a title outside the current notebook.
fn source_summaries(db: &Connection, notebook: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "WITH plans(kind,id,receipt) AS (
            SELECT 'mind-map',id,context_plan_json FROM mind_maps WHERE notebook_id=?1
            UNION ALL
            SELECT 'learning-overview',id,context_plan_json FROM learning_overviews WHERE notebook_id=?1
            UNION ALL
            SELECT 'quiz',q.id,r.context_plan_json FROM quizzes q
            JOIN quiz_revisions r ON r.quiz_id=q.id AND r.revision=q.current_revision
            WHERE q.notebook_id=?1
        ), refs(kind,id,source_id,version_id,changed) AS (
            SELECT p.kind,p.id,json_extract(j.value,'$.source_id'),json_extract(j.value,'$.version_id'),0
            FROM plans p, json_each(CASE WHEN json_valid(p.receipt) THEN p.receipt END,'$.sources') j
            WHERE j.type='object'
            UNION ALL
            SELECT 'artifact',a.id,e.source_id,e.source_version_id,0 FROM artifacts a
            JOIN artifact_evidence e ON e.revision_id=a.current_revision_id AND e.artifact_id=a.id
            WHERE a.notebook_id=?1
            UNION ALL
            SELECT 'study',d.id,c.source_id,c.source_version_id,0 FROM learning_decks d
            JOIN learning_cards c ON c.deck_id=d.id WHERE d.notebook_id=?1
            UNION ALL
            SELECT 'visual-answer',id,source_id,version_id,0 FROM visual_answers WHERE notebook_id=?1
            UNION ALL
            SELECT 'slides',d.id,d.source_id,NULL,p.review_state='needs_review' FROM slide_decks d
            JOIN slide_pages p ON p.deck_id=d.id WHERE d.notebook_id=?1
        )
        SELECT r.kind,r.id,COUNT(DISTINCT r.source_id),MIN(s.title),
            MAX(CASE WHEN r.source_id IS NULL OR s.id IS NULL OR s.status!='ready' THEN 3
                     WHEN r.changed OR (r.version_id IS NOT NULL AND r.version_id IS NOT s.version_id) THEN 2
                     WHEN r.version_id IS NULL AND r.kind!='slides' THEN 1
                     ELSE 0 END)
        FROM refs r
        LEFT JOIN notebook_sources n ON n.notebook_id=?1 AND n.source_id=r.source_id
        LEFT JOIN sources s ON s.id=n.source_id
        GROUP BY r.kind,r.id",
    )?;
    let rows = stmt
        .query_map([notebook], |row| {
            let warning = match row.get::<_, i64>(4)? {
                3 => Some("unavailable"),
                2 => Some("changed"),
                1 => Some("snapshot"),
                _ => None,
            };
            Ok(json!({
                "kind": row.get::<_, String>(0)?,
                "id": row.get::<_, String>(1)?,
                "count": row.get::<_, i64>(2)?,
                "title": row.get::<_, Option<String>>(3)?,
                "warning": warning,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;
    use rusqlite::params;

    #[test]
    fn snapshots_are_scoped_and_the_catalog_does_not_read_bodies_into_the_response() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let a = store::create_notebook(&db, "A", "").unwrap();
        let b = store::create_notebook(&db, "B", "").unwrap();
        let a = a["id"].as_str().unwrap();
        let b = b["id"].as_str().unwrap();
        let (source, _) = store::insert_library_source_with_identity(
            &db,
            Some(a),
            "采样记录",
            "text",
            vec![store::Page {
                page: None,
                text: "private-body".into(),
            }],
            None,
            store::SourceIdentity::LegacyContent,
        )
        .unwrap();
        let source_id = source["id"].as_str().unwrap();
        db.execute(
            "INSERT INTO podcast_episodes(id,notebook_id,title,briefing,speaker_ids,created_at,updated_at)
             VALUES('episode',?1,'简报','private-body','[]','now','now')", [a],
        ).unwrap();
        db.execute(
            "INSERT INTO research_reports(id,notebook_id,question,budget,searches_used,rounds,stop_reason,report_json,created_at,updated_at)
             VALUES('report',?1,'问题',1,1,1,'budget','private-body','now','now')", [a],
        ).unwrap();
        db.execute(
            "INSERT INTO learning_decks(id,notebook_id,title,position,created_at,updated_at)
             VALUES('deck',?1,'卡片',1,'now','now')",
            [a],
        )
        .unwrap();
        db.execute(
            "INSERT INTO learning_cards(id,deck_id,position,prompt,answer,citation,source_id,source_version_id,revision)
             VALUES('card','deck',1,'question','answer','private-body',?1,?2,1)",
            params![source_id, "old-version"],
        ).unwrap();

        let summary = summaries(&db, a).unwrap();
        assert_eq!(summary["reports"][0]["id"], "report");
        assert_eq!(summary["podcasts"][0]["id"], "episode");
        assert_eq!(summary["sources"][0]["warning"], "changed");
        assert_eq!(summary["sources"][0]["title"], "采样记录");
        assert!(!summary.to_string().contains("private-body"));
        let other = summaries(&db, b).unwrap();
        for key in ["reports", "podcasts", "sources"] {
            assert_eq!(other[key], json!([]));
        }

        db.execute("UPDATE learning_cards SET source_version_id=NULL", [])
            .unwrap();
        assert_eq!(source_summaries(&db, a).unwrap()[0]["warning"], "snapshot");
        let receipt = json!({"sources":[{"source_id":source_id,"version_id":"old-version"}]});
        db.execute(
            "INSERT INTO mind_maps(id,notebook_id,title,revision,node_count,tree_json,updated_at,context_plan_json)
             VALUES('map',?1,'概览',1,1,'{}','now',?2)",
            params![a, receipt.to_string()],
        ).unwrap();
        let covered = source_summaries(&db, a).unwrap();
        let map = covered
            .iter()
            .find(|row| row["kind"] == "mind-map")
            .unwrap();
        assert_eq!(map["warning"], "changed");
        assert_eq!(map["title"], "采样记录");
        db.execute("DELETE FROM notebook_sources WHERE notebook_id=?1", [a])
            .unwrap();
        let missing = source_summaries(&db, a).unwrap();
        assert_eq!(missing.len(), 2);
        assert!(
            missing
                .iter()
                .all(|row| row["warning"] == "unavailable" && row["title"].is_null())
        );
    }
}
