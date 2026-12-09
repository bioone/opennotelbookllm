//! Visual history and deduplicated evidence bytes. Source unlink preserves the snapshot.
use crate::{ApiError, Result, id, now, store};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

const MAX_ANSWERS: i64 = 50;
const MAX_ARCHIVE_BYTES: i64 = 128 * 1024 * 1024;

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS visual_answer_images(
            sha256 TEXT PRIMARY KEY,
            mime_type TEXT NOT NULL CHECK(mime_type IN ('image/png','image/jpeg')),
            width INTEGER NOT NULL CHECK(width>0),
            height INTEGER NOT NULL CHECK(height>0),
            image BLOB NOT NULL CHECK(length(image) BETWEEN 1 AND 8388608)
         );
         CREATE TABLE IF NOT EXISTS visual_answers(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            source_id TEXT NOT NULL,
            source_title TEXT NOT NULL,
            question TEXT NOT NULL,
            answer TEXT NOT NULL,
            outcome TEXT NOT NULL CHECK(outcome IN ('answered','insufficient')),
            kind TEXT NOT NULL CHECK(kind IN ('image','pdf')),
            page INTEGER,
            region_json TEXT,
            original_sha256 TEXT NOT NULL,
            image_sha256 TEXT NOT NULL REFERENCES visual_answer_images(sha256),
            link_revision TEXT NOT NULL,
            source_revision TEXT NOT NULL,
            version_id TEXT,
            created_at TEXT NOT NULL,
            CHECK((kind='image' AND page IS NULL AND region_json IS NULL) OR
                  (kind='pdf' AND page IS NOT NULL AND page>0))
         );
         CREATE INDEX IF NOT EXISTS idx_visual_answers_notebook
             ON visual_answers(notebook_id,created_at,id);
         CREATE INDEX IF NOT EXISTS idx_visual_answers_image ON visual_answers(image_sha256);
         CREATE TRIGGER IF NOT EXISTS gc_visual_answer_image AFTER DELETE ON visual_answers
         BEGIN
            DELETE FROM visual_answer_images WHERE sha256=OLD.image_sha256
            AND NOT EXISTS(SELECT 1 FROM visual_answers WHERE image_sha256=OLD.image_sha256);
         END;
         UPDATE schema_meta SET version=36;",
    )?;
    Ok(())
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Image,
    Pdf,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Pdf => "pdf",
        }
    }
    fn from_db(value: &str) -> rusqlite::Result<Self> {
        match value {
            "image" => Ok(Self::Image),
            "pdf" => Ok(Self::Pdf),
            _ => Err(rusqlite::Error::InvalidQuery),
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Region {
    pub(super) x: f64,
    pub(super) y: f64,
    pub(super) width: f64,
    pub(super) height: f64,
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Scope {
    pub(super) source_id: String,
    pub(super) source_title: String,
    pub(super) kind: String,
    pub(super) identity: String,
    pub(super) link_revision: String,
    pub(super) source_revision: String,
    pub(super) version_id: Option<String>,
}

pub(super) fn scope(db: &Connection, notebook: &str, source: &str) -> Result<Scope> {
    db.query_row(
        "SELECT s.id,s.title,s.kind,s.identity_key,ns.chat_revision,s.evidence_revision,s.version_id
         FROM sources s JOIN notebook_sources ns ON ns.source_id=s.id
         WHERE ns.notebook_id=?1 AND s.id=?2 AND s.status='ready'",
        params![notebook,source],
        |row|Ok(Scope{
            source_id:row.get(0)?,source_title:row.get(1)?,kind:row.get(2)?,
            identity:row.get(3)?,link_revision:row.get(4)?,source_revision:row.get(5)?,version_id:row.get(6)?,
        })
    ).optional()?.ok_or_else(||ApiError::missing("当前笔记本中的资料"))
}

pub(super) fn has_page(db: &Connection, source: &str, page: i64) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sources s JOIN json_each(s.pages) p
         WHERE s.id=?1 AND json_extract(p.value,'$.page')=?2)",
        params![source, page],
        |row| row.get(0),
    )?)
}

pub(super) struct Image {
    pub(super) sha256: String,
    pub(super) mime_type: String,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) bytes: Vec<u8>,
}

#[derive(Serialize)]
pub(crate) struct Summary {
    pub(super) id: String,
    pub(super) source_id: String,
    pub(super) source_title: String,
    pub(super) question: String,
    pub(super) outcome: String,
    pub(super) kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) page: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) region: Option<Region>,
    pub(super) created_at: String,
}
#[derive(Serialize)]
pub(super) struct Detail {
    #[serde(flatten)]
    pub(super) summary: Summary,
    pub(super) answer: String,
}

const SUMMARY: &str = "id,source_id,source_title,question,outcome,kind,page,region_json,created_at";
fn read_summary(row: &Row<'_>) -> rusqlite::Result<Summary> {
    let kind: String = row.get(5)?;
    let region: Option<String> = row.get(7)?;
    let region = region
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, Box::new(err))
        })?;
    Ok(Summary {
        id: row.get(0)?,
        source_id: row.get(1)?,
        source_title: row.get(2)?,
        question: row.get(3)?,
        outcome: row.get(4)?,
        kind: Kind::from_db(&kind)?,
        page: row.get(6)?,
        region,
        created_at: row.get(8)?,
    })
}

pub(crate) fn list_for_notebook(db: &Connection, notebook: &str) -> Result<Vec<Summary>> {
    list(db, notebook, None)
}

pub(super) fn list(db: &Connection, notebook: &str, source: Option<&str>) -> Result<Vec<Summary>> {
    store::notebook(db, notebook)?;
    let mut statement = db.prepare(&format!(
        "SELECT {SUMMARY} FROM visual_answers WHERE notebook_id=?1 AND (?2 IS NULL OR source_id=?2)
         ORDER BY created_at DESC,id"
    ))?;
    Ok(statement
        .query_map(params![notebook, source], read_summary)?
        .collect::<std::result::Result<_, _>>()?)
}

pub(super) fn detail(db: &Connection, notebook: &str, answer: &str) -> Result<Detail> {
    db.query_row(
        &format!("SELECT {SUMMARY},answer FROM visual_answers WHERE notebook_id=?1 AND id=?2"),
        params![notebook, answer],
        |row| {
            Ok(Detail {
                summary: read_summary(row)?,
                answer: row.get(9)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("图像问答"))
}

pub(super) struct SavedEvidence {
    pub(super) summary: Summary,
    pub(super) image: Image,
    pub(super) original_sha256: String,
    pub(super) link_revision: String,
    pub(super) source_revision: String,
    pub(super) version_id: Option<String>,
}

pub(super) fn evidence(db: &Connection, notebook: &str, answer: &str) -> Result<SavedEvidence> {
    db.query_row(
        &format!(
            "SELECT {SUMMARY},i.sha256,i.mime_type,i.width,i.height,i.image,
            a.original_sha256,a.link_revision,a.source_revision,a.version_id
            FROM visual_answers a JOIN visual_answer_images i ON i.sha256=a.image_sha256
            WHERE a.notebook_id=?1 AND a.id=?2"
        ),
        params![notebook, answer],
        |row| {
            Ok(SavedEvidence {
                summary: read_summary(row)?,
                image: Image {
                    sha256: row.get(9)?,
                    mime_type: row.get(10)?,
                    width: row.get(11)?,
                    height: row.get(12)?,
                    bytes: row.get(13)?,
                },
                original_sha256: row.get(14)?,
                link_revision: row.get(15)?,
                source_revision: row.get(16)?,
                version_id: row.get(17)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("图像问答证据"))
}

pub(super) fn ensure_capacity(db: &Connection, notebook: &str, image: &Image) -> Result<()> {
    let count: i64 = db.query_row(
        "SELECT count(*) FROM visual_answers WHERE notebook_id=?1",
        [notebook],
        |row| row.get(0),
    )?;
    if count >= MAX_ANSWERS {
        return Err(ApiError::validation("这个笔记本已达到 50 条图像问答"));
    }
    let (found, bytes): (bool, i64) = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM visual_answer_images WHERE sha256=?1),
            (SELECT COALESCE(sum(length(image)),0) FROM visual_answer_images)",
        [&image.sha256],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if !found && bytes.saturating_add(image.bytes.len() as i64) > MAX_ARCHIVE_BYTES {
        return Err(ApiError::validation("工作区的图像证据已达到 128 MB"));
    }
    Ok(())
}

pub(super) struct Capture {
    pub(super) kind: Kind,
    pub(super) page: Option<i64>,
    pub(super) region: Option<Region>,
    pub(super) original_sha256: String,
    pub(super) image: Image,
}

pub(super) fn save(
    db: &Connection,
    notebook: &str,
    scope: &Scope,
    question: String,
    reply: super::provider::VisualReply,
    capture: Capture,
) -> Result<Detail> {
    ensure_capacity(db, notebook, &capture.image)?;
    let previous: Option<(String, u32, u32, Vec<u8>)> = db
        .query_row(
            "SELECT mime_type,width,height,image FROM visual_answer_images WHERE sha256=?1",
            [&capture.image.sha256],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    match previous {
        Some((mime, width, height, bytes)) => {
            if mime != capture.image.mime_type
                || width != capture.image.width
                || height != capture.image.height
                || bytes != capture.image.bytes
            {
                return Err(ApiError::internal("保存的图像证据与摘要不一致"));
            }
        }
        None => {
            db.execute(
                "INSERT INTO visual_answer_images(sha256,mime_type,width,height,image) VALUES(?1,?2,?3,?4,?5)",
                params![capture.image.sha256,capture.image.mime_type,capture.image.width,capture.image.height,capture.image.bytes],
            )?;
        }
    }
    let answer_id = id();
    let timestamp = now();
    let region = capture
        .region
        .map(|region| serde_json::to_string(&region))
        .transpose()?;
    db.execute(
        "INSERT INTO visual_answers(id,notebook_id,source_id,source_title,question,answer,outcome,kind,page,region_json,
           original_sha256,image_sha256,link_revision,source_revision,version_id,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
        params![answer_id,notebook,scope.source_id,scope.source_title,question,reply.answer,reply.outcome,
            capture.kind.as_str(),capture.page,region,capture.original_sha256,capture.image.sha256,
            scope.link_revision,scope.source_revision,scope.version_id,timestamp],
    )?;
    store::touch(db, notebook)?;
    Ok(Detail {
        summary: Summary {
            id: answer_id,
            source_id: scope.source_id.clone(),
            source_title: scope.source_title.clone(),
            question,
            outcome: reply.outcome.into(),
            kind: capture.kind,
            page: capture.page,
            region: capture.region,
            created_at: timestamp,
        },
        answer: reply.answer,
    })
}
