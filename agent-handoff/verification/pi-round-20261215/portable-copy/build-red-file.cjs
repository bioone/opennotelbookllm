// Reconstruct the pre-fix working file: HEAD plus the previous round's
// learning-progress omission (the version this task started from).
const fs = require('fs')
const dir = __dirname
let src = fs.readFileSync(`${dir}/portable-copy-head.rs`, 'utf8')
const anchor = '    }\n    let omitted = [\n'
if (!src.includes(anchor)) throw new Error('omitted anchor not found')
const progress = `    // Personal learning progress (objectives, their evidence and the review
    // history) stays behind even though quiz attempts themselves travel with
    // the bundle. Say how much is left behind so a share copy never reads as a
    // full migration; the reason names the whole-workspace backup as the way
    // to move it. Counts come from the live database, not from the bundle.
    let notebook_id = bundle["notebook"]["id"].as_str().unwrap_or_default();
    let count = |sql: &str| -> Result<i64> {
        let value = db
            .query_row(sql, [notebook_id], |row| row.get::<_, i64>(0))
            .optional()?;
        Ok(value.unwrap_or(0))
    };
    let learning_progress = json!({
        "objectives": count("SELECT count(*) FROM learning_objectives WHERE notebook_id=?1")?,
        "objective_revisions": count("SELECT count(*) FROM learning_objective_revisions r JOIN learning_objectives o ON o.id=r.objective_id WHERE o.notebook_id=?1")?,
        "evidence": count("SELECT count(*) FROM objective_evidence WHERE notebook_id=?1")?,
        "review_decisions": count("SELECT count(*) FROM review_decisions WHERE notebook_id=?1")?,
        "review_actions": count("SELECT count(*) FROM review_actions WHERE notebook_id=?1")?,
    });
    let mut omitted = [\n`
src = src.replace(anchor, progress)
const tail = '    .collect::<Vec<_>>();\n    Ok(json!({\n        "format": PORTABLE_FORMAT,'
if (!src.includes(tail)) throw new Error('tail anchor not found')
src = src.replace(tail, `    .collect::<Vec<_>>();\n    omitted.push(json!({\n        "kind": "learning_progress",\n        "reason": "学习目标、关联作答证据与复习记录属于个人学习进度，不随单本分享携带；测验作答本身随复制保留，换机迁移请使用整库备份",\n        "counts": learning_progress,\n    }));\n    Ok(json!({\n        "format": PORTABLE_FORMAT,`)
fs.writeFileSync(`${dir}/portable-copy-red.rs`, src)
console.log('red file written, lines:', src.split('\n').length)
