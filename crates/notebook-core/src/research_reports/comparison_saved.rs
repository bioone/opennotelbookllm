//! Saved, versioned comparison results: persistence apart from the comparison
//! computation. One append-only chain of immutable JSON snapshots, addressed by
//! a stable id and a revision number, with an optimistic base check. The tables
//! themselves are installed by schema v53, so every opened workspace has them.
use super::comparison::SaveRequest;
use crate::{ApiError, Result, id, jobs, now, store};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

const MAX_SAVED_COMPARISONS: i64 = 100;
const MAX_SAVED_REVISIONS: i64 = 50;

/// Saved comparison results reuse the project's revision discipline: one
/// append-only chain of immutable JSON snapshots, addressed by a stable id and
/// a revision number, with an optimistic base check. The tables themselves are
/// installed by schema v53, so every opened workspace has them.
fn saved_tables_present(db: &Connection) -> Result<bool> {
    let count: i64 = db.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='comparison_results'",
        [],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

pub(super) fn saved_summaries(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    if !saved_tables_present(db)? {
        return Ok(Vec::new());
    }
    let mut stmt = db.prepare(
        "SELECT c.id, c.title, c.current_revision_id, c.created_at, c.updated_at,
                COALESCE(r.revision_number, 0)
         FROM comparison_results c
         LEFT JOIN comparison_result_revisions r ON r.id=c.current_revision_id
         WHERE c.notebook_id=?1 ORDER BY c.updated_at DESC, c.id",
    )?;
    let rows = stmt
        .query_map([notebook_id], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "current_revision_id": row.get::<_, Option<String>>(2)?,
                "created_at": row.get::<_, String>(3)?,
                "updated_at": row.get::<_, String>(4)?,
                "revision_number": row.get::<_, i64>(5)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub(super) fn load_saved(
    db: &Connection,
    notebook_id: &str,
    comparison_id: &str,
    revision_id: Option<&str>,
) -> Result<Value> {
    if !saved_tables_present(db)? {
        return Err(ApiError::missing("比较结果"));
    }
    let (title, current_revision_id, created_at): (String, Option<String>, String) = db
        .query_row(
            "SELECT title, current_revision_id, created_at FROM comparison_results WHERE id=?1 AND notebook_id=?2",
            params![comparison_id, notebook_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("比较结果"))?;
    let target = revision_id
        .map(str::to_owned)
        .or_else(|| current_revision_id.clone())
        .ok_or_else(|| ApiError::missing("比较结果修订"))?;
    let (revision_number, origin, result_json, revision_at): (i64, String, String, String) = db
        .query_row(
            "SELECT revision_number, origin, result_json, created_at FROM comparison_result_revisions
             WHERE id=?1 AND comparison_id=?2",
            params![target, comparison_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("比较结果修订"))?;
    let payload: Value = serde_json::from_str(&result_json).unwrap_or_else(|_| json!({}));
    let mut stmt = db.prepare(
        "SELECT id, revision_number, origin, created_at FROM comparison_result_revisions
         WHERE comparison_id=?1 ORDER BY revision_number DESC",
    )?;
    let revisions = stmt
        .query_map([comparison_id], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "revision_number": row.get::<_, i64>(1)?,
                "origin": row.get::<_, String>(2)?,
                "created_at": row.get::<_, String>(3)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({
        "comparison": {
            "id": comparison_id,
            "notebook_id": notebook_id,
            "title": title,
            "current_revision_id": current_revision_id,
            "created_at": created_at,
        },
        "revision": {
            "id": target,
            "revision_number": revision_number,
            "origin": origin,
            "created_at": revision_at,
        },
        "revisions": revisions,
        "comparisons": payload.get("comparisons").cloned().unwrap_or_else(|| json!([])),
    }))
}

pub(super) fn save_result(
    db: &mut Connection,
    notebook_id: &str,
    request: &SaveRequest,
    comparisons: &[Value],
) -> Result<Value> {
    store::notebook(db, notebook_id)?;
    let requested_title = request
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_owned);
    if requested_title
        .as_deref()
        .is_some_and(|title| title.chars().count() > 200)
    {
        return Err(ApiError::validation("比较结果标题过长"));
    }
    let payload = json!({ "comparisons": comparisons }).to_string();
    let ts = now();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (comparison_id, revision_number, revision_id, title) =
        if let Some(existing) = request.comparison_id.as_deref() {
            let (owner, current_revision_id, max_number, existing_title): (
                String,
                Option<String>,
                i64,
                String,
            ) = tx
                .query_row(
                    "SELECT c.notebook_id, c.current_revision_id,
                            COALESCE((SELECT MAX(revision_number) FROM comparison_result_revisions WHERE comparison_id=c.id), 0),
                            c.title
                     FROM comparison_results c WHERE c.id=?1",
                    [existing],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()?
                .ok_or_else(|| ApiError::missing("比较结果"))?;
            if owner != notebook_id {
                return Err(ApiError::missing("比较结果"));
            }
            if let Some(base) = request.base_revision_id.as_deref()
                && current_revision_id.as_deref() != Some(base)
            {
                return Err(jobs::conflict("比较结果已有新修订，请刷新后再保存"));
            }
            if max_number >= MAX_SAVED_REVISIONS {
                return Err(ApiError::validation("比较结果已达到 50 个修订"));
            }
            let title = requested_title.unwrap_or(existing_title);
            let revision_id = id();
            tx.execute(
                "INSERT INTO comparison_result_revisions(id, comparison_id, revision_number, origin, result_json, created_at)
                 VALUES(?1, ?2, ?3, 'manual_edit', ?4, ?5)",
                params![revision_id, existing, max_number + 1, payload, ts],
            )?;
            tx.execute(
                "UPDATE comparison_results SET title=?1, current_revision_id=?2, updated_at=?3 WHERE id=?4",
                params![title, revision_id, ts, existing],
            )?;
            (existing.to_owned(), max_number + 1, revision_id, title)
        } else {
            let count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM comparison_results WHERE notebook_id=?1",
                [notebook_id],
                |row| row.get(0),
            )?;
            if count >= MAX_SAVED_COMPARISONS {
                return Err(ApiError::validation("这个笔记本已达到 100 个比较结果"));
            }
            let title = requested_title.unwrap_or_else(|| {
                comparisons
                    .first()
                    .and_then(|row| row["metric"].as_str())
                    .unwrap_or("跨资料比较")
                    .to_owned()
            });
            let comparison_id = id();
            let revision_id = id();
            tx.execute(
                "INSERT INTO comparison_results(id, notebook_id, title, current_revision_id, created_at, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?5)",
                params![comparison_id, notebook_id, title, revision_id, ts],
            )?;
            tx.execute(
                "INSERT INTO comparison_result_revisions(id, comparison_id, revision_number, origin, result_json, created_at)
                 VALUES(?1, ?2, 1, 'generated', ?3, ?4)",
                params![revision_id, comparison_id, payload, ts],
            )?;
            (comparison_id, 1, revision_id, title)
        };
    tx.commit()?;
    Ok(json!({
        "id": comparison_id,
        "revision_id": revision_id,
        "revision_number": revision_number,
        "title": title,
        "created_at": ts,
    }))
}
