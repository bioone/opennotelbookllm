use crate::{
    ApiError, Result, epub_chapters::{self, Chapter}, evidence::ScopeStamp, id, notebook_chat::settings::ChatSettings, now, record_index::Kind, retrieval,
    transformations,
};
use rusqlite::{Connection, OptionalExtension, Row, StatementStatus, params};
use serde_json::{Value, json};
use std::collections::HashSet;

mod schema_v51;
mod schema_v52;
mod schema_v53;

/// The schema version this build writes, and the newest one it will open. A
/// database that records anything newer is refused rather than downgraded, so
/// an upgrade that fails leaves the user's data to the newer build.
pub const SCHEMA_VERSION: i64 = 53;

/// The oldest recorded version `initialize` knows how to migrate from. A copy
/// below this floor (or with no readable `schema_meta`) cannot be opened; the
/// restore drill reports it as too old and verifies it read-only.
pub const OLDEST_MIGRATABLE_SCHEMA: i64 = 1;

pub fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
    let tx = db.unchecked_transaction()?;
    tx.execute_batch(r#"
CREATE TABLE IF NOT EXISTS schema_meta(version INTEGER NOT NULL);
INSERT INTO schema_meta(version) SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM schema_meta);
CREATE TABLE IF NOT EXISTS notebooks(id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,title TEXT NOT NULL,kind TEXT NOT NULL,url TEXT,content TEXT NOT NULL,pages TEXT NOT NULL,content_hash TEXT NOT NULL UNIQUE,status TEXT NOT NULL DEFAULT 'ready',created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notebook_sources(notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,PRIMARY KEY(notebook_id,source_id));
CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,content TEXT NOT NULL,page INTEGER,ordinal INTEGER NOT NULL,start_char INTEGER NOT NULL,end_char INTEGER NOT NULL,content_hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_chunks_source ON chunks(source_id,ordinal);
CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY,notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,title TEXT NOT NULL,content TEXT NOT NULL,kind TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,title TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,role TEXT NOT NULL,content TEXT NOT NULL,citations TEXT NOT NULL DEFAULT '[]',created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id,seq);
CREATE TABLE IF NOT EXISTS providers(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,base_url TEXT NOT NULL,chat_model TEXT NOT NULL,embedding_model TEXT NOT NULL DEFAULT '',is_default INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS one_default_provider ON providers(is_default) WHERE is_default=1;
CREATE TABLE IF NOT EXISTS transformations(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,prompt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,status TEXT NOT NULL,error TEXT,source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,notebook_id TEXT REFERENCES notebooks(id) ON DELETE SET NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS embeddings(chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,fingerprint TEXT NOT NULL,dimensions INTEGER NOT NULL,vector TEXT NOT NULL,PRIMARY KEY(chunk_id,fingerprint));
CREATE INDEX IF NOT EXISTS idx_embeddings_fingerprint ON embeddings(fingerprint);
CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS speaker_profiles(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,role TEXT NOT NULL,voice TEXT NOT NULL,style TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS podcast_episodes(id TEXT PRIMARY KEY,notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,title TEXT NOT NULL,briefing TEXT NOT NULL,speaker_ids TEXT NOT NULL,outline TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'draft',audio_name TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_podcast_episodes_notebook ON podcast_episodes(notebook_id,created_at);
"#)?;
    let version: i64 = tx.query_row("SELECT version FROM schema_meta", [], |r| r.get(0))?;
    match version {
        1 => tx.execute_batch(
            "ALTER TABLE messages ADD COLUMN evidence_scope TEXT;
            CREATE INDEX IF NOT EXISTS idx_notes_notebook ON notes(notebook_id);",
        )?,
        2..=SCHEMA_VERSION => {}
        _ => {
            return Err(ApiError::validation(
                "此数据库由不兼容的应用版本创建；请先备份，再使用兼容版本打开",
            ));
        }
    }
    if version < 3 {
        tx.execute_batch("CREATE TABLE source_insights(id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,title TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL);
            CREATE INDEX idx_insights_source ON source_insights(source_id,created_at);
            UPDATE schema_meta SET version=3;")?;
    }
    if version < 4 {
        // A relink must not revive history from an earlier membership, even if its
        // source ID and contents are unchanged. SQLite rowids may be reused.
        tx.execute_batch(
            "ALTER TABLE notebook_sources ADD COLUMN chat_revision TEXT NOT NULL DEFAULT '';
            UPDATE notebook_sources SET chat_revision=lower(hex(randomblob(16)));
            CREATE TRIGGER set_chat_link_revision AFTER INSERT ON notebook_sources
            WHEN NEW.chat_revision='' BEGIN
                UPDATE notebook_sources SET chat_revision=lower(hex(randomblob(16)))
                WHERE notebook_id=NEW.notebook_id AND source_id=NEW.source_id;
            END;
            UPDATE schema_meta SET version=4;",
        )?;
    }
    if version < 5 {
        crate::source_chat::migrate(&tx)?;
    }
    if version < 6 {
        transformations::migrate(&tx)?;
    }
    if version < 7 {
        crate::source_library::migrate(&tx)?;
    }
    if version < 8 {
        crate::jobs::migrate(&tx)?;
    }
    if version < 9 {
        crate::source_imports::migrate(&tx)?;
    }
    if version < 10 {
        crate::record_index::migrate(&tx)?;
    }
    if version < 11 {
        migrate_identity_key(&tx)?;
    }
    if version < 12 {
        migrate_note_origins(&tx)?;
    }
    if version < 13 {
        migrate_web_provenance(&tx)?;
    }
    if version < 14 {
        migrate_source_versions(&tx)?;
    }
    if version < 15 {
        migrate_media_kind(&tx)?;
    }
    if version < 16 {
        migrate_page_geometry(&tx)?;
    }
    if version < 17 {
        crate::job_steps::migrate(&tx)?;
    }
    if version < 18 {
        crate::artifacts::migrate(&tx)?;
    }
    if version < 19 {
        crate::research_candidates::migrate(&tx)?;
    }
    if version < 20 {
        migrate_source_cells(&tx)?;
    }
    if version < 21 {
        crate::podcast::migrate_lines(&tx)?;
    }
    if version < 22 {
        crate::slides::migrate(&tx)?;
    }
    if version < 23 {
        crate::video::migrate(&tx)?;
    }
    if version < 24 {
        crate::learning::migrate(&tx)?;
    }
    if version < 25 {
        crate::podcast_playback::migrate(&tx)?;
    }
    if version < 26 {
        migrate_doc_blocks(&tx)?;
    }
    if version < 27 {
        tx.execute_batch(
            "ALTER TABLE note_origins ADD COLUMN saved_body_hash TEXT;
             UPDATE schema_meta SET version=27;",
        )?;
    }
    if version < 28 {
        crate::data_tables::migrate(&tx)?;
    }
    if version < 29 {
        crate::mind_maps::migrate(&tx)?;
    }
    if version < 30 {
        crate::quizzes::migrate(&tx)?;
    }
    if version < 31 {
        crate::learning_overviews::migrate(&tx)?;
    }
    if version < 32 {
        crate::podcast::timeline::migrate(&tx)?;
        crate::podcast_playback::migrate_voice(&tx)?;
        tx.execute("UPDATE schema_meta SET version=32", [])?;
    }
    if version < 33 {
        crate::video::shorts::migrate(&tx)?;
    }
    if version < 34 {
        crate::infographics::migrate(&tx)?;
    }
    if version < 35 {
        crate::video::cinematic::migrate(&tx)?;
    }
    if version < 36 {
        crate::visual_answers::migrate(&tx)?;
    }
    if version < 37 {
        for (table, alter) in [
            ("messages", "ALTER TABLE messages ADD COLUMN answer_outcome TEXT"),
            ("source_chat_turns", "ALTER TABLE source_chat_turns ADD COLUMN answer_outcome TEXT"),
        ] {
            let present: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name='answer_outcome')",
                [table],
                |row| row.get(0),
            )?;
            if !present {
                tx.execute(alter, [])?;
            }
        }
        tx.execute("UPDATE schema_meta SET version=37", [])?;
    }
    if version < 38 {
        for (table, alter) in [
            ("notebooks", "ALTER TABLE notebooks ADD COLUMN chat_settings TEXT"),
            (
                "messages",
                "ALTER TABLE messages ADD COLUMN chat_settings TEXT
                 CHECK(chat_settings IS NULL OR role='assistant')",
            ),
        ] {
            let present: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name='chat_settings')",
                [table],
                |row| row.get(0),
            )?;
            if !present {
                tx.execute(alter, [])?;
            }
        }
        tx.execute("UPDATE schema_meta SET version=38", [])?;
    }
    if version < 39 {
        crate::job_notifications::migrate(&tx)?;
    }
    if version < 40 {
        epub_chapters::migrate(&tx)?;
    }
    if version < 41 {
        crate::source_tags::migrate(&tx)?;
    }
    if version < 42 {
        crate::note_revisions::migrate(&tx)?;
    }
    if version < 43 {
        crate::slides::migrate_outline(&tx)?;
    }
    if version < 44 {
        crate::source_guide::migrate(&tx)?;
    }
    if version < 45 {
        migrate_media_note(&tx)?;
    }
    if version < 46 {
        crate::research_reports::migrate(&tx)?;
    }
    if version < 47 {
        crate::video::migrate_explainer(&tx)?;
    }
    if version < 48 {
        crate::connected_apps::migrate(&tx)?;
    }
    if version < 49 {
        crate::research_reports::migrate_recovery(&tx)?;
    }
    if version < 50 {
        crate::research_candidates::migrate_report_candidates(&tx)?;
    }
    if version < 51 {
        schema_v51::upgrade(&tx)?;
    } else {
        // Restore missing derived tables before any trigger can fire.
        retrieval::lexical_index::install(&tx)?;
    }
    if version < 52 {
        schema_v52::upgrade(&tx)?;
    }
    if version < 53 {
        schema_v53::upgrade(&tx)?;
    }
    crate::video::cinematic::reconcile(&tx)?;
    crate::video::shorts::reconcile(&tx)?;
    crate::podcast_playback::reconcile_voice_on_startup(&tx)?;
    crate::job_steps::reconcile_on_startup(&tx)?;
    crate::studio_jobs::reconcile_on_startup(&tx)?;
    crate::research_reports::reconcile_on_startup(&tx)?;
    tx.execute("UPDATE jobs SET status='failed',error=CASE WHEN kind='index_rebuild' AND phase='provider' THEN '应用上次退出时重建未完成；模型可能已收到请求，未自动重试' WHEN kind='source_import' OR (phase IN ('provider','publish') AND kind IN ('embed','insight','classify')) THEN '应用上次退出时任务尚未发布；模型可能已收到请求，未自动重试' WHEN recipe IS NULL THEN '应用上次退出时旧任务尚未完成；请重新提交' ELSE '应用上次退出时任务尚未完成；未自动重试' END,updated_at=?1 WHERE status IN ('queued','running') AND NOT (status='queued' AND phase='scheduled' AND not_before IS NOT NULL)", [now()])?;
    crate::podcast::seed(&tx)?;
    crate::learning::install_objectives(&tx)?;
    crate::learning::install_review_queue(&tx)?;
    crate::learning::install_review_events(&tx)?;
    crate::data_tables::install_analysis(&tx)?;
    crate::interactive::install(&tx)?;
    crate::outbound_tools::install(&tx)?;
    tx.commit()?;
    Ok(())
}

/// v10 → v11. `content_hash` keeps its public "kind + parsed pages" meaning and
/// loses its UNIQUE constraint; `identity_key` becomes the internal dedup key.
/// The old UNIQUE was a table-constraint auto index, so it follows the rename.
fn migrate_identity_key(tx: &Connection) -> Result<()> {
    let has_identity: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sources') WHERE name='identity_key')",
        [],
        |r| r.get(0),
    )?;
    if !has_identity {
        tx.execute_batch(
            "ALTER TABLE sources RENAME COLUMN content_hash TO identity_key;
             ALTER TABLE sources ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
             UPDATE sources SET content_hash = identity_key;",
        )?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_sources_content_hash_v11 ON sources(content_hash);
         CREATE TABLE IF NOT EXISTS source_identity_backfill(
            source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
            state TEXT NOT NULL CHECK(state IN ('pending','verified','missing','alias')),
            canonical_id TEXT
         );
         INSERT OR IGNORE INTO source_identity_backfill(source_id,state)
            SELECT id,'pending' FROM sources
            WHERE kind='pdf' AND identity_key NOT LIKE 'pdf-bytes-v1:%';
         UPDATE schema_meta SET version=11;",
    )?;
    Ok(())
}

/// Internal dedup key. Two imports collapse into one source only when their
/// identity keys match, so same text from different PDFs stays two sources.
pub enum SourceIdentity {
    /// Deduplicate by parsed text, as before. Never binds a physical original,
    /// so a pages-only `kind=pdf` request cannot impersonate a verified PDF.
    LegacyContent,
    /// A PDF whose managed bytes were hashed by this core. Only core code can
    /// build one, because only core code can read the staged copy.
    VerifiedPdf { digest: String },
    /// A PNG or JPEG bound to the validated bytes of its managed original.
    VerifiedImage { format: ImageFormat, digest: String },
    /// A locally imported EPUB with confirmed whole-file bytes and chapter offsets.
    VerifiedEpub { digest: String },
    /// A PDF snapshot restored from a single-notebook JSON bundle, which carries
    /// no bytes. Each restored old ID gets its own key.
    PortablePdf { snapshot_key: String },
    /// A portable notebook entry keeps the OCR snapshot without original pixels.
    PortableImage { snapshot_key: String },
    /// A portable EPUB keeps its chapters and text independently of the original.
    PortableEpub { snapshot_key: String },
    /// A web snapshot restored from a bundle. Two bundles may name the same
    /// address with different bodies; the snapshot keeps the body it arrived with
    /// instead of overwriting the workspace's current text for that address, and
    /// re-importing the same snapshot still resolves to one source.
    PortableWeb { url_digest: String },
    /// A portable clone owns its text, metadata and conversations. Even an
    /// identical source in this workspace must remain a different record.
    IndependentCopy { snapshot_key: String },
    /// A web source identified by its provenance, not its text. Two addresses
    /// that happen to serve the same words stay two sources, and refreshing one
    /// address keeps that source's ID.
    WebUrl { digest: String },
}

pub const PDF_BYTES_PREFIX: &str = "pdf-bytes-v1:";
pub const PORTABLE_PDF_PREFIX: &str = "portable-pdf-v1:";
pub const IMAGE_BYTES_PREFIX: &str = "image-bytes-v1:";
pub const PORTABLE_IMAGE_PREFIX: &str = "portable-image-v1:";
pub const EPUB_BYTES_PREFIX: &str = "epub-bytes-v1:";
pub const PORTABLE_EPUB_PREFIX: &str = "portable-epub-v1:";
pub const WEB_URL_PREFIX: &str = "web-url-v1:";
pub const PORTABLE_WEB_PREFIX: &str = "portable-web-v1:";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImageFormat {
    Png,
    Jpeg,
}

impl ImageFormat {
    pub(crate) fn from_extension(extension: &str) -> Option<Self> {
        match extension {
            "png" => Some(Self::Png),
            "jpg" | "jpeg" => Some(Self::Jpeg),
            _ => None,
        }
    }

    fn tag(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpeg",
        }
    }

    pub(crate) fn mime_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
        }
    }

    pub(crate) fn extensions(self) -> &'static [&'static str] {
        match self {
            Self::Png => &["png"],
            Self::Jpeg => &["jpg", "jpeg"],
        }
    }
}

pub(crate) fn parse_image_identity(key: &str) -> Option<(ImageFormat, &str)> {
    let (tag, digest) = key.strip_prefix(IMAGE_BYTES_PREFIX)?.split_once(':')?;
    let format = ImageFormat::from_extension(tag)?;
    (tag == format.tag()
        && digest.len() == 64
        && digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
        .then_some((format, digest))
}

/// The canonical form used to decide whether two web addresses are the same
/// provenance. Only the parts that cannot change what a fetch returns are
/// folded: scheme and host case, a default port, and the fragment. The path,
/// the query and a trailing slash are all significant and are left alone.
pub fn normalize_web_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::validation("请输入网页 URL"));
    }
    let mut url = url::Url::parse(trimmed).map_err(|_| ApiError::validation("网页 URL 无效"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(ApiError::validation("仅支持 http 与 https 网页"));
    }
    if url.host_str().is_none() {
        return Err(ApiError::validation("网页 URL 缺少主机名"));
    }
    // Credentials in an address would end up stored as the source's provenance.
    // Reject them here too, not only at fetch time, so an identity can never be
    // built from one.
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ApiError::validation("网页 URL 不能包含用户名或密码"));
    }
    url.set_fragment(None);
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    url.set_host(Some(&host))
        .map_err(|_| ApiError::validation("网页 URL 无效"))?;
    if matches!((url.scheme(), url.port()), ("http", Some(80)) | ("https", Some(443))) {
        let _ = url.set_port(None);
    }
    if url.path().is_empty() {
        url.set_path("/");
    }
    Ok(url.to_string())
}

impl SourceIdentity {
    pub fn verified_pdf(digest: String) -> Result<Self> {
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(ApiError::internal("原件字节摘要无效"));
        }
        Ok(Self::VerifiedPdf {
            digest: digest.to_ascii_lowercase(),
        })
    }

    pub fn portable_pdf() -> Self {
        Self::PortablePdf {
            snapshot_key: crate::id(),
        }
    }

    pub(crate) fn verified_image(format: ImageFormat, digest: String) -> Result<Self> {
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(ApiError::internal("图片原件字节摘要无效"));
        }
        Ok(Self::VerifiedImage {
            format,
            digest: digest.to_ascii_lowercase(),
        })
    }

    pub(crate) fn portable_image() -> Self {
        Self::PortableImage {
            snapshot_key: crate::id(),
        }
    }

    pub(crate) fn verified_epub(digest: String) -> Result<Self> {
        if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(ApiError::internal("EPUB 原件字节摘要无效"));
        }
        Ok(Self::VerifiedEpub { digest: digest.to_ascii_lowercase() })
    }

    pub(crate) fn portable_epub() -> Self {
        Self::PortableEpub { snapshot_key: crate::id() }
    }

    /// Identity for a web source. The digest covers the normalized address, so
    /// the same provenance resolves to the same key across refreshes.
    pub fn web_url(raw: &str) -> Result<Self> {
        Ok(Self::WebUrl {
            digest: web_url_digest(raw)?,
        })
    }

    /// The identity of a web snapshot restored from a bundle: the same address,
    /// but keyed together with the body it carried. A changed body under an
    /// address the workspace already has becomes its own traceable source, and
    /// re-importing that snapshot still resolves to one source.
    pub(crate) fn portable_web(url_digest: String) -> Result<Self> {
        if url_digest.len() != 64 || !url_digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(ApiError::internal("网页地址摘要无效"));
        }
        Ok(Self::PortableWeb {
            url_digest: url_digest.to_ascii_lowercase(),
        })
    }

    fn key(&self, content_hash: &str) -> String {
        match self {
            Self::LegacyContent => content_hash.to_owned(),
            Self::IndependentCopy { snapshot_key } => format!("independent-copy-v1:{snapshot_key}"),
            Self::VerifiedPdf { digest } => format!("{PDF_BYTES_PREFIX}{digest}"),
            Self::VerifiedImage { format, digest } => {
                format!("{IMAGE_BYTES_PREFIX}{}:{digest}", format.tag())
            }
            Self::PortablePdf { snapshot_key } => format!("{PORTABLE_PDF_PREFIX}{snapshot_key}"),
            Self::PortableImage { snapshot_key } => format!("{PORTABLE_IMAGE_PREFIX}{snapshot_key}"),
            Self::VerifiedEpub { digest } => format!("{EPUB_BYTES_PREFIX}{digest}"),
            Self::PortableEpub { snapshot_key } => format!("{PORTABLE_EPUB_PREFIX}{snapshot_key}"),
            Self::PortableWeb { url_digest } => {
                format!("{PORTABLE_WEB_PREFIX}{url_digest}:{content_hash}")
            }
            Self::WebUrl { digest } => format!("{WEB_URL_PREFIX}{digest}"),
        }
    }
}

/// The canonical address digest that identifies a web source. One definition,
/// shared by the live entry points and the portable exchange.
pub(crate) fn web_url_digest(raw: &str) -> Result<String> {
    Ok(retrieval::hash(&normalize_web_url(raw)?))
}

/// The content version a source insert records: the kind plus the serialized
/// pages. One definition, so a caller that must compare an incoming body with
/// the stored one cannot drift from the writer.
pub(crate) fn content_version_hash(kind: &str, pages: &[Page]) -> Result<String> {
    Ok(retrieval::hash(&format!(
        "{kind}\n{}",
        serde_json::to_string(pages)?
    )))
}

/// v15 → v16. Per-page glyph boxes, kept separately from the parsed text so an
/// anchor can be computed later without re-reading the original.
fn migrate_page_geometry(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS source_page_geometry(
            source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
            page INTEGER NOT NULL,
            geometry TEXT NOT NULL,
            PRIMARY KEY(source_id,page)
         );
         UPDATE schema_meta SET version=16;",
    )?;
    Ok(())
}

/// v25 → v26. Block level structure: one row per block a PDF's text layer
/// supports, with a normalized in-page locator and its reading order. The
/// derivation is heuristic and is kept as derived data, so it can be recomputed
/// from the glyph boxes (`source_page_geometry`) at any time.
///
/// A workspace that already stored glyph boxes gets its blocks here instead of
/// waiting for a re-import; a page whose boxes cannot be read is skipped rather
/// than failing the upgrade.
fn migrate_doc_blocks(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS doc_blocks(
            id TEXT PRIMARY KEY,
            source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
            version_id TEXT,
            page INTEGER NOT NULL,
            ordinal INTEGER NOT NULL,
            kind TEXT NOT NULL,
            text TEXT NOT NULL,
            locator TEXT NOT NULL,
            quality TEXT NOT NULL,
            line_count INTEGER NOT NULL,
            column_depth INTEGER NOT NULL,
            column_index INTEGER NOT NULL,
            created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_doc_blocks_source_page ON doc_blocks(source_id,page,ordinal);
         UPDATE schema_meta SET version=26;",
    )?;
    let sources = {
        let mut statement =
            tx.prepare("SELECT DISTINCT source_id FROM source_page_geometry")?;
        statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?
    };
    for source_id in sources {
        rebuild_doc_blocks(tx, &source_id)?;
    }
    Ok(())
}

/// v14 → v15. A public video can yield a timed caption track or only its
/// description. The reader has to say which, and only a caption track may offer
/// per-sentence time jumping, so the distinction is stored rather than inferred
/// from the text.
fn migrate_media_kind(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE sources ADD COLUMN media_kind TEXT;
         ALTER TABLE sources ADD COLUMN media_cues TEXT;
         UPDATE schema_meta SET version=15;",
    )?;
    Ok(())
}

/// v44 → v45. A video's fallback needs an explanation of its own: a caption
/// track that could not be downloaded or parsed, or a video whose page text
/// stands in for a transcript. Stored next to the media kind it qualifies.
fn migrate_media_note(tx: &Connection) -> Result<()> {
    // Guarded: a workspace rewound to an older version by a test fixture that
    // predates this column may still carry it, and adding it twice must not fail
    // the whole migration.
    let present: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sources') WHERE name='media_note')",
        [],
        |row| row.get(0),
    )?;
    if !present {
        tx.execute("ALTER TABLE sources ADD COLUMN media_note TEXT", [])?;
    }
    tx.execute("UPDATE schema_meta SET version=45", [])?;
    Ok(())
}

/// v13 → v14. Every parse of a source becomes an immutable version, so a
/// citation written against an earlier parse can be read back exactly instead of
/// being compared against whatever the source looks like now.
///
/// `chunks` deliberately stays the current version's fast path for search. The
/// historical chunk sets live inside `source_versions.chunks` as an immutable
/// snapshot, which keeps the hot read path unchanged and makes an old version
/// self-contained.
fn migrate_source_versions(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS source_versions(
            id TEXT PRIMARY KEY,
            source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            pages TEXT NOT NULL,
            chunks TEXT NOT NULL,
            created_at TEXT NOT NULL
         );
         CREATE UNIQUE INDEX IF NOT EXISTS idx_source_versions_unique
            ON source_versions(source_id,kind,content_hash);
         CREATE INDEX IF NOT EXISTS idx_source_versions_source ON source_versions(source_id);
         ALTER TABLE sources ADD COLUMN version_id TEXT;
         UPDATE schema_meta SET version=14;",
    )?;
    Ok(())
}

/// Records an immutable parse of a source and makes it current. Re-recording the
/// same content for the same source reuses the existing row, so a no-op refresh
/// never creates a second version.
pub fn record_version(
    db: &Connection,
    source_id: &str,
    kind: &str,
    content_hash: &str,
    pages: &str,
    chunks: &[retrieval::Chunk],
) -> Result<String> {
    let existing: Option<String> = db
        .query_row(
            "SELECT id FROM source_versions WHERE source_id=?1 AND kind=?2 AND content_hash=?3",
            params![source_id, kind, content_hash],
            |r| r.get(0),
        )
        .optional()?;
    let version_id = match existing {
        Some(id) => id,
        None => {
            let id = id();
            let serialized = serde_json::to_string(
                &chunks
                    .iter()
                    .map(|c| {
                        json!({
                            "id": c.id, "source_id": c.source_id, "source_title": c.source_title,
                            "content": c.content, "page": c.page, "ordinal": c.ordinal,
                            "start_char": c.start_char, "end_char": c.end_char,
                            "content_hash": c.content_hash,
                        })
                    })
                    .collect::<Vec<_>>(),
            )?;
            db.execute(
                "INSERT INTO source_versions(id,source_id,kind,content_hash,pages,chunks,created_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![id, source_id, kind, content_hash, pages, serialized, now()],
            )?;
            id
        }
    };
    db.execute(
        "UPDATE sources SET version_id=?1 WHERE id=?2",
        params![version_id, source_id],
    )?;
    Ok(version_id)
}

/// The current immutable version of every source, keyed by source ID.
pub fn current_versions(db: &Connection) -> Result<std::collections::HashMap<String, String>> {
    let mut statement =
        db.prepare("SELECT id,version_id FROM sources WHERE version_id IS NOT NULL")?;
    Ok(statement
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<std::result::Result<_, _>>()?)
}

/// One immutable version, with its chunk set.
pub fn source_version(db: &Connection, version_id: &str) -> Result<Option<Value>> {
    let row: Option<(String, String, String, String, String, String)> = db
        .query_row(
            "SELECT id,source_id,kind,content_hash,pages,chunks FROM source_versions WHERE id=?1",
            [version_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()?;
    Ok(row.map(|(id, source_id, kind, content_hash, pages, chunks)| {
        json!({
            "id": id,
            "source_id": source_id,
            "kind": kind,
            "content_hash": content_hash,
            "pages": serde_json::from_str::<Value>(&pages).unwrap_or(Value::Null),
            "chunks": serde_json::from_str::<Value>(&chunks).unwrap_or(Value::Array(vec![])),
        })
    }))
}

/// Reclaims versions nobody can still read: not the source's current version, and
/// not named by any stored citation. A citation that names a missing version
/// still keeps its own excerpt, so reclaiming can never lose readable evidence.
/// Artifact evidence counts as a naming: the excerpt it keeps is a snapshot, but
/// its `source_version_id` is the pointer a reader would follow back to the parse.
/// Completed Ask receipts can keep a citation until the result is saved as a note.
///
/// A saved comparison names its source versions twice (the result payload and
/// the revision ledger), and deleting a version a saved comparison points at
/// would turn a readable jump-back into a 404.
///
/// The scan is keyset-paginated. A cited version is skipped but never blocks the
/// ones behind it: the cursor resumes after the last examined candidate on the
/// next start instead of re-reading the same first page forever.
pub fn reclaim_versions(db: &Connection, limit: usize) -> Result<usize> {
    if limit == 0 {
        return Ok(0);
    }
    let mut after = get_setting(db, VERSION_RECLAIM_CURSOR)?
        .and_then(|raw| raw.split_once('\u{1f}').map(|(at, id)| (at.to_owned(), id.to_owned())));
    let mut removed = 0usize;
    let mut examined = 0usize;
    // Bound the work of one start even when a long run of cited versions sits
    // in front of the reclaimable ones.
    let max_examined = limit.saturating_mul(10).max(RECLAIM_BATCH);
    while removed < limit && examined < max_examined {
        let candidates = match &after {
            Some((created_at, id)) => {
                let mut statement = db.prepare(
                    "SELECT id,created_at FROM source_versions
                     WHERE id NOT IN (SELECT version_id FROM sources WHERE version_id IS NOT NULL)
                     AND (created_at,id) > (?1,?2)
                     ORDER BY created_at,id LIMIT ?3",
                )?;
                statement
                    .query_map(params![created_at, id, RECLAIM_BATCH as i64], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect::<std::result::Result<Vec<_>, _>>()?
            }
            None => {
                let mut statement = db.prepare(
                    "SELECT id,created_at FROM source_versions
                     WHERE id NOT IN (SELECT version_id FROM sources WHERE version_id IS NOT NULL)
                     ORDER BY created_at,id LIMIT ?1",
                )?;
                statement
                    .query_map([RECLAIM_BATCH as i64], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect::<std::result::Result<Vec<_>, _>>()?
            }
        };
        if candidates.is_empty() {
            // Exhausted: the next start begins from the oldest candidate again.
            if after.is_some() {
                after = None;
                continue;
            }
            break;
        }
        let full_page = candidates.len() == RECLAIM_BATCH;
        for (version_id, created_at) in candidates {
            examined += 1;
            after = Some((created_at, version_id.clone()));
            if cited_version(db, &version_id)? {
                continue;
            }
            removed += db.execute("DELETE FROM source_versions WHERE id=?1", [&version_id])?;
            if removed >= limit {
                break;
            }
        }
        if !full_page {
            after = None;
            break;
        }
    }
    match after {
        Some((created_at, id)) if removed > 0 || examined > 0 => {
            set_setting(db, VERSION_RECLAIM_CURSOR, &format!("{created_at}\u{1f}{id}"))?
        }
        _ => {
            db.execute("DELETE FROM app_settings WHERE key=?1", [VERSION_RECLAIM_CURSOR])?;
        }
    }
    Ok(removed)
}

/// The keyset position of the last examined candidate, so the next start never
/// rescans the same cited prefix.
const VERSION_RECLAIM_CURSOR: &str = "source_version_reclaim_cursor";
/// One page of candidates per scan step.
const RECLAIM_BATCH: usize = 200;

/// True when any stored artifact root still names this version.
fn cited_version(db: &Connection, version_id: &str) -> Result<bool> {
    let pattern = format!("%\"{version_id}\"%");
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM messages WHERE citations LIKE ?1)
             OR EXISTS(SELECT 1 FROM note_origins WHERE snapshots LIKE ?1)
             OR EXISTS(SELECT 1 FROM source_chat_turns WHERE citations LIKE ?1)
             OR EXISTS(SELECT 1 FROM jobs WHERE kind='ask' AND status='completed' AND result LIKE ?1)
             OR EXISTS(SELECT 1 FROM learning_cards WHERE source_version_id=?2)
             OR EXISTS(SELECT 1 FROM learning_card_revisions WHERE source_version_id=?2)
             OR EXISTS(SELECT 1 FROM artifact_evidence WHERE source_version_id=?2)
             OR EXISTS(SELECT 1 FROM mind_maps WHERE tree_json LIKE ?1)
             OR EXISTS(SELECT 1 FROM quiz_revisions WHERE questions_json LIKE ?1)
             OR EXISTS(SELECT 1 FROM learning_overviews WHERE chapters_json LIKE ?1)
             OR EXISTS(SELECT 1 FROM short_videos WHERE scenes_json LIKE ?1)
             OR EXISTS(SELECT 1 FROM infographic_revisions WHERE cards_json LIKE ?1)
             OR EXISTS(SELECT 1 FROM cinematic_videos WHERE scenes_json LIKE ?1)
             OR EXISTS(SELECT 1 FROM comparison_result_revisions WHERE result_json LIKE ?1)",
        params![pattern, version_id],
        |r| r.get(0),
    )?)
}

/// v12 → v13. A web source records where the fetch actually landed, next to the
/// address the user asked for. `url` stays the requested address because that is
/// the provenance that decides identity and that a refresh replays; `final_url`
/// is what a reviewer needs to see where the content really came from.
fn migrate_web_provenance(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "ALTER TABLE sources ADD COLUMN final_url TEXT;
         UPDATE schema_meta SET version=13;",
    )?;
    Ok(())
}

/// v11 → v12. A note saved from a committed answer keeps the original answer
/// and the evidence snapshots that answer actually carried, so the citation can
/// still be checked after the chat, the source or the whole notebook moves.
///
/// `origin_message_id` deliberately has no foreign key: deleting the original
/// chat must not cascade away a note the user explicitly saved. Callers null it
/// when the message or its session is deleted.
fn migrate_note_origins(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS note_origins(
            note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
            origin_message_id TEXT,
            original_answer TEXT NOT NULL,
            original_answer_hash TEXT NOT NULL,
            snapshots TEXT NOT NULL DEFAULT '[]',
            save_request_id TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_note_origins_message ON note_origins(origin_message_id);
         UPDATE schema_meta SET version=12;",
    )?;
    Ok(())
}

/// Public entry point for callers outside this crate, such as integration tests
/// that need to exercise a specific identity without going through an import.
pub fn insert_library_source_with_identity(
    db: &Connection,
    notebook_id: Option<&str>,
    title: &str,
    kind: &str,
    pages: Vec<Page>,
    url: Option<String>,
    identity: SourceIdentity,
) -> Result<(Value, bool)> {
    insert_library_source_with_id(db, notebook_id, title, kind, pages, url, None, identity)
}

pub fn get_setting(db: &Connection, key: &str) -> Result<Option<String>> {
    Ok(db
        .query_row("SELECT value FROM app_settings WHERE key=?1", [key], |r| {
            r.get(0)
        })
        .optional()?)
}

pub fn set_setting(db: &Connection, key: &str, value: &str) -> Result<()> {
    db.execute(
        "INSERT INTO app_settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    )?;
    Ok(())
}

fn chat_settings_from_row(row: &Row<'_>, column: usize) -> rusqlite::Result<Option<ChatSettings>> {
    row.get::<_, Option<String>>(column)?
        .map(|encoded| {
            let decode = || -> Result<ChatSettings> {
                ChatSettings::parse(&serde_json::from_str(&encoded)?)
            };
            decode().map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    column, rusqlite::types::Type::Text, Box::new(error),
                )
            })
        })
        .transpose()
}

fn notebook_row(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut notebook = json!({
        "id": row.get::<_, String>(0)?, "name": row.get::<_, String>(1)?,
        "description": row.get::<_, String>(2)?, "archived": row.get::<_, bool>(3)?,
        "created_at": row.get::<_, String>(4)?, "updated_at": row.get::<_, String>(5)?,
        "source_count": row.get::<_, i64>(6)?, "note_count": row.get::<_, i64>(7)?,
    });
    if let Some(settings) = chat_settings_from_row(row, 8)? {
        notebook["chat_settings"] = json!(settings);
    }
    Ok(notebook)
}
const NOTEBOOK_SELECT: &str = "SELECT n.id,n.name,n.description,n.archived,n.created_at,n.updated_at,
    (SELECT COUNT(*) FROM notebook_sources WHERE notebook_id=n.id),
    (SELECT COUNT(*) FROM notes WHERE notebook_id=n.id),n.chat_settings FROM notebooks n";
pub fn list_notebooks(db: &Connection) -> Result<Vec<Value>> {
    let mut statement = db.prepare(&format!(
        "{NOTEBOOK_SELECT} ORDER BY n.updated_at DESC,n.id"
    ))?;
    Ok(statement
        .query_map([], notebook_row)?
        .collect::<std::result::Result<_, _>>()?)
}
pub fn notebook(db: &Connection, notebook_id: &str) -> Result<Value> {
    db.query_row(
        &format!("{NOTEBOOK_SELECT} WHERE n.id=?1"),
        [notebook_id],
        notebook_row,
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("笔记本"))
}
pub(crate) fn notebook_chat_settings(
    db: &Connection,
    notebook_id: &str,
) -> Result<Option<ChatSettings>> {
    db.query_row(
        "SELECT chat_settings FROM notebooks WHERE id=?1",
        [notebook_id],
        |row| chat_settings_from_row(row, 0),
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("笔记本"))
}
pub fn create_notebook(db: &Connection, name: &str, description: &str) -> Result<Value> {
    let notebook_id = id();
    let timestamp = now();
    db.execute(
        "INSERT INTO notebooks(id,name,description,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)",
        params![notebook_id, name, description, timestamp],
    )?;
    notebook(db, &notebook_id)
}
pub fn touch(db: &Connection, notebook_id: &str) -> Result<()> {
    db.execute(
        "UPDATE notebooks SET updated_at=?1 WHERE id=?2",
        params![now(), notebook_id],
    )?;
    Ok(())
}
pub(crate) fn source_row(row: &Row<'_>) -> rusqlite::Result<Value> {
    let identity: String = row.get(15)?;
    let mut source = json!({"id":row.get::<_,String>(0)?,"title":row.get::<_,String>(1)?,"kind":row.get::<_,String>(2)?,"url":row.get::<_,Option<String>>(3)?,"status":row.get::<_,String>(4)?,"content_hash":row.get::<_,String>(5)?,"created_at":row.get::<_,String>(6)?,"chunk_count":row.get::<_,i64>(7)?,"insight_count":row.get::<_,i64>(8)?,"updated_at":row.get::<_,String>(9)?,"topics":source_json(row,10)?,"notebook_ids":source_json(row,11)?,"final_url":row.get::<_,Option<String>>(12)?,
        "media_kind":row.get::<_,Option<String>>(13)?,"media_cues":source_json_or_null(row,14)?,"media_note":row.get::<_,Option<String>>(16)?});
    if let Some((format, _)) = parse_image_identity(&identity) {
        source["image_mime"] = json!(format.mime_type());
    } else if identity.starts_with(PORTABLE_IMAGE_PREFIX) {
        source["image_snapshot_only"] = json!(true);
    }
    Ok(source)
}
fn source_json_or_null(row: &Row<'_>, column: usize) -> rusqlite::Result<Value> {
    let raw: Option<String> = row.get(column)?;
    Ok(raw
        .and_then(|value| serde_json::from_str::<Value>(&value).ok())
        .unwrap_or(Value::Null))
}
fn source_json(row: &Row<'_>, column: usize) -> rusqlite::Result<Value> {
    serde_json::from_str(&row.get::<_, String>(column)?).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}
pub(crate) const SOURCE_SELECT: &str = "SELECT s.id,s.title,s.kind,s.url,s.status,s.content_hash,s.created_at,
    (SELECT COUNT(*) FROM chunks WHERE source_id=s.id),
    (SELECT COUNT(*) FROM source_insights WHERE source_id=s.id),
    s.updated_at,s.topics,
    (SELECT json_group_array(notebook_id) FROM (SELECT notebook_id FROM notebook_sources WHERE source_id=s.id ORDER BY notebook_id)),
    s.final_url,s.media_kind,s.media_cues,s.identity_key,s.media_note
    FROM sources s";
pub fn source(db: &Connection, source_id: &str) -> Result<Value> {
    db.query_row(
        &format!("{SOURCE_SELECT} WHERE s.id=?1"),
        [source_id],
        source_row,
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("资料"))
}
pub fn list_sources(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(
        "SELECT source_id FROM notebook_sources WHERE notebook_id=?1 ORDER BY rowid DESC",
    )?;
    let ids = statement
        .query_map([notebook_id], |r| r.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    ids.iter().map(|id| source(db, id)).collect()
}
pub fn source_detail(db: &Connection, source_id: &str) -> Result<Value> {
    let mut item = source(db, source_id)?;
    let content: String = db.query_row(
        "SELECT content FROM sources WHERE id=?1",
        [source_id],
        |r| r.get(0),
    )?;
    let chunks = source_chunks(db, source_id)?;
    let version_id: Option<String> = db.query_row(
        "SELECT version_id FROM sources WHERE id=?1",
        [source_id],
        |r| r.get(0),
    )?;
    item["version_id"] = json!(version_id);
    // Chapters belong to one parse, so a reader is always shown the outline
    // of the text it is reading.
    let chapters = match &version_id {
        Some(version_id) => epub_chapters::list(db, version_id)?,
        None => Vec::new(),
    };
    Ok(json!({"source":item,"content":content,"chunks":chunks,"chapters":chapters}))
}
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Page {
    pub page: Option<i64>,
    pub text: String,
}
pub fn insert_source(
    db: &mut Connection,
    notebook_id: &str,
    title: &str,
    kind: &str,
    pages: Vec<Page>,
    url: Option<String>,
) -> Result<Value> {
    let tx = db.transaction()?;
    let (result, _) = insert_library_source(&tx, Some(notebook_id), title, kind, pages, url)?;
    tx.commit()?;
    Ok(result)
}
pub(crate) fn insert_library_source(
    db: &Connection,
    notebook_id: Option<&str>,
    title: &str,
    kind: &str,
    pages: Vec<Page>,
    url: Option<String>,
) -> Result<(Value, bool)> {
    insert_library_source_with_id(
        db,
        notebook_id,
        title,
        kind,
        pages,
        url,
        None,
        SourceIdentity::LegacyContent,
    )
}
pub(crate) fn insert_library_source_with_id(
    db: &Connection,
    notebook_id: Option<&str>,
    title: &str,
    kind: &str,
    pages: Vec<Page>,
    url: Option<String>,
    new_id: Option<String>,
    identity: SourceIdentity,
) -> Result<(Value, bool)> {
    if let Some(notebook_id) = notebook_id {
        notebook(db, notebook_id)?;
    }
    let image = matches!(&identity, SourceIdentity::VerifiedImage {..} | SourceIdentity::PortableImage {..});
    if image {
        if kind != "document" {
            return Err(ApiError::validation("图片资料必须使用文档类型"));
        }
        crate::source_imports::validate_image_pages(&pages)?;
    }
    let encoded = serde_json::to_string(&pages)?;
    let hash = content_version_hash(kind, &pages)?;
    let identity_key = identity.key(&hash);
    let existing = db
        .query_row(
            "SELECT id FROM sources WHERE identity_key=?1",
            [&identity_key],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    if let Some(source_id) = existing {
        if let Some(notebook_id) = notebook_id {
            attach_source(db, notebook_id, &source_id)?;
        }
        return Ok((source(db, &source_id)?, false));
    }
    let content = pages
        .iter()
        .map(|p| p.text.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let source_id = new_id.unwrap_or_else(id);
    let timestamp = now();
    let chunks = retrieval::chunk_pages(&source_id, title, &pages);
    if chunks.is_empty() && !image {
        return Err(ApiError::validation(
            "资料中没有可检索的文字；扫描版 PDF 需要先进行 OCR",
        ));
    }
    db.execute("INSERT INTO sources(id,title,kind,url,content,pages,identity_key,content_hash,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)",params![source_id,title,kind,url,content,encoded,identity_key,hash,timestamp])?;
    // The parse becomes an immutable version before its chunks are published, so
    // a citation can always be read back against the parse it was written for.
    record_version(db, &source_id, "parse", &hash, &encoded, &chunks)?;
    insert_chunks(db, chunks)?;
    if let Some(notebook_id) = notebook_id {
        attach_source(db, notebook_id, &source_id)?;
    }
    Ok((source(db, &source_id)?, true))
}

/// An EPUB is one document whose text is split into the chapters its directory
/// names. The chapters are stored with the parse, so every later read of the
/// text can place a position in a chapter of that same parse.
pub(crate) fn insert_epub_source_with_id(
    db: &Connection,
    notebook_id: Option<&str>,
    title: &str,
    pages: Vec<Page>,
    new_id: Option<String>,
    identity: SourceIdentity,
    chapters: &[Chapter],
) -> Result<(Value, bool)> {
    if let Some(notebook_id) = notebook_id {
        notebook(db, notebook_id)?;
    }
    if !matches!(
        &identity,
        SourceIdentity::VerifiedEpub { .. } | SourceIdentity::PortableEpub { .. }
    ) {
        return Err(ApiError::internal("EPUB 资料的原件身份无效"));
    }
    let [page] = pages.as_slice() else {
        return Err(ApiError::validation("EPUB 只能带一个无页码的文字快照"));
    };
    if page.page.is_some() {
        return Err(ApiError::validation("EPUB 的文字快照不能带虚构的页码"));
    }
    epub_chapters::validate(&page.text, chapters)?;
    let encoded = serde_json::to_string(&pages)?;
    let hash = retrieval::hash(&format!("document\n{encoded}"));
    let identity_key = identity.key(&hash);
    let existing = db
        .query_row(
            "SELECT id FROM sources WHERE identity_key=?1",
            [&identity_key],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    if let Some(source_id) = existing {
        if let Some(notebook_id) = notebook_id {
            attach_source(db, notebook_id, &source_id)?;
        }
        return Ok((source(db, &source_id)?, false));
    }
    let source_id = new_id.unwrap_or_else(id);
    let timestamp = now();
    let chunks = epub_chapters::chunk_book(&source_id, title, &page.text, chapters)?;
    if chunks.is_empty() {
        return Err(ApiError::validation("EPUB 中没有可检索的文字"));
    }
    db.execute("INSERT INTO sources(id,title,kind,url,content,pages,identity_key,content_hash,created_at,updated_at) VALUES(?1,?2,'document',NULL,?3,?4,?5,?6,?7,?7)",params![source_id,title,page.text,encoded,identity_key,hash,timestamp])?;
    // The parse becomes an immutable version before its chunks are published, so
    // a citation can always be read back against the parse it was written for.
    let version_id = record_version(db, &source_id, "parse", &hash, &encoded, &chunks)?;
    epub_chapters::save(db, &version_id, chapters)?;
    insert_chunks(db, chunks)?;
    if let Some(notebook_id) = notebook_id {
        attach_source(db, notebook_id, &source_id)?;
    }
    Ok((source(db, &source_id)?, true))
}
pub(crate) fn attach_source(db: &Connection, notebook_id: &str, source_id: &str) -> Result<()> {
    if db.execute(
        "INSERT OR IGNORE INTO notebook_sources(notebook_id,source_id) VALUES(?1,?2)",
        params![notebook_id, source_id],
    )? > 0
    {
        touch(db, notebook_id)?;
    }
    Ok(())
}
/// Replaces the stored glyph boxes for a source. Each entry is the geometry of
/// one page, keyed by its page number.
///
/// Block structure is derived from the same boxes, so it is rebuilt here: an
/// import lands text, glyph boxes and blocks in one transaction, and a source
/// can never hold blocks that disagree with the geometry they came from.
pub fn replace_page_geometry(
    db: &Connection,
    source_id: &str,
    pages: &[(i64, Value)],
) -> Result<()> {
    db.execute("DELETE FROM source_page_geometry WHERE source_id=?1", [source_id])?;
    let mut statement = db.prepare(
        "INSERT INTO source_page_geometry(source_id,page,geometry) VALUES(?1,?2,?3)",
    )?;
    for (number, geometry) in pages {
        statement.execute(params![source_id, number, serde_json::to_string(geometry)?])?;
    }
    rebuild_doc_blocks(db, source_id)?;
    Ok(())
}

/// What a block locator is worth. Only the text layer can place a box today;
/// this is stored so a reader can tell an absent box from an approximate one.
pub const BLOCK_QUALITY_TEXT_LAYER: &str = "text_layer";

/// Replaces the stored blocks of a source with the ones its current glyph boxes
/// imply, and reports how many blocks were written. Deterministic: the same
/// geometry always produces the same rows, so a no-op re-import is a no-op here
/// too. A source without geometry ends with no blocks, which is the honest
/// answer for a scanned page.
pub fn rebuild_doc_blocks(db: &Connection, source_id: &str) -> Result<usize> {
    let (version, encoded): (Option<String>, Option<String>) = db
        .query_row(
            "SELECT s.version_id,v.pages FROM sources s
             LEFT JOIN source_versions v ON v.id=s.version_id AND v.source_id=s.id AND v.content_hash=s.content_hash
             WHERE s.id=?1",
            [source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .unwrap_or_default();
    let texts: std::collections::HashMap<_, _> = encoded
        .and_then(|raw| serde_json::from_str::<Vec<Page>>(&raw).ok())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|page| Some((page.page?, page.text)))
        .collect();
    // Stream geometry one page at a time. Pages can contain many glyphs.
    let mut statement = db.prepare(
        "SELECT page,geometry FROM source_page_geometry WHERE source_id=?1 ORDER BY page",
    )?;
    let pages = statement.query_map([source_id], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut derived = Vec::new();
    for entry in pages {
        let (page, raw) = entry?;
        // Blocks are derived data. A page whose boxes cannot be parsed is
        // reported as having none instead of blocking the whole source.
        let Ok(geometry) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if let Ok(blocks) = crate::anchors::page_blocks(page, &geometry, texts.get(&page).map(String::as_str)) {
            derived.push(blocks);
        }
    }
    crate::anchors::link_continuations(&mut derived);
    replace_doc_blocks(db, source_id, version.as_deref(), &derived)
}

/// Replaces every block row of one source. `blocks` are in reading order per
/// page; their `page` and `ordinal` are already final.
pub(crate) fn replace_doc_blocks(
    db: &Connection,
    source_id: &str,
    version_id: Option<&str>,
    blocks: &[Vec<crate::anchors::Block>],
) -> Result<usize> {
    db.execute("DELETE FROM doc_blocks WHERE source_id=?1", [source_id])?;
    let timestamp = now();
    let mut written = 0usize;
    let mut statement = db.prepare(
        "INSERT INTO doc_blocks(id,source_id,version_id,page,ordinal,kind,text,locator,quality,
            line_count,column_depth,column_index,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
    )?;
    for page in blocks {
        for block in page {
            let locator = serde_json::to_string(&json!({
                "x": block.x, "y": block.y, "width": block.width, "height": block.height,
                "layout_version": 2,
                "text_ranges": block.text_ranges,
                "includes_ocr": block.includes_ocr,
                "table": block.table,
            }))?;
            statement.execute(params![
                id(),
                source_id,
                version_id,
                block.page,
                block.ordinal as i64,
                block.kind.as_str(),
                block.text,
                locator,
                BLOCK_QUALITY_TEXT_LAYER,
                block.line_count as i64,
                block.column as i64,
                block.column_index,
                timestamp,
            ])?;
            written += 1;
        }
    }
    Ok(written)
}

/// The blocks of a source in reading order, page by page. An empty list means
/// the source has no text layer to derive blocks from, not that it has none.
pub fn doc_blocks(db: &Connection, source_id: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(
        "SELECT id,page,ordinal,kind,text,locator,quality,line_count,column_depth,column_index,version_id
         FROM doc_blocks WHERE source_id=?1 ORDER BY page,ordinal",
    )?;
    let rows = statement
        .query_map([source_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, i64>(7)?,
                row.get::<_, i64>(8)?,
                row.get::<_, i64>(9)?,
                row.get::<_, Option<String>>(10)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .map(|(id, page, ordinal, kind, text, locator, quality, line_count, column, column_index, version_id)| {
            // The locator is stored as one JSON object so its coordinate space
            // can be documented next to the numbers.
            let locator: Value =
                serde_json::from_str(&locator).unwrap_or_else(|_| json!({}));
            json!({
                "id": id,
                "version_id": version_id,
                "page": page,
                "ordinal": ordinal,
                "inferred_role": matches!(kind.as_str(), "caption" | "table_row" | "equation"),
                "layout_version": locator["layout_version"],
                "text_ranges": locator["text_ranges"],
                "includes_ocr": locator["includes_ocr"].as_bool().unwrap_or(false),
                "table": locator["table"],
                "kind": kind,
                "text": text,
                "quality": quality,
                "line_count": line_count,
                "column": column,
                "column_index": column_index,
                "x": locator["x"],
                "y": locator["y"],
                "width": locator["width"],
                "height": locator["height"],
            })
        })
        .collect())
}

/// The stored glyph boxes of one page.
pub fn page_geometry(
    db: &Connection,
    source_id: &str,
    page: i64,
) -> Result<Option<Value>> {
    let raw: Option<String> = db
        .query_row(
            "SELECT geometry FROM source_page_geometry WHERE source_id=?1 AND page=?2",
            params![source_id, page],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw.and_then(|value| serde_json::from_str::<Value>(&value).ok()))
}

pub(crate) fn insert_chunks(db: &Connection, chunks: Vec<retrieval::Chunk>) -> Result<()> {
    let mut statement = db.prepare("INSERT INTO chunks(id,source_id,content,page,ordinal,start_char,end_char,content_hash) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)")?;
    for c in chunks {
        statement.execute(params![
            c.id,
            c.source_id,
            c.content,
            c.page,
            c.ordinal,
            c.start_char,
            c.end_char,
            c.content_hash
        ])?;
    }
    Ok(())
}
pub(crate) fn chunk_row(row: &Row<'_>) -> rusqlite::Result<retrieval::Chunk> {
    Ok(retrieval::Chunk {
        id: row.get(0)?,
        source_id: row.get(1)?,
        source_title: row.get(2)?,
        content: row.get(3)?,
        page: row.get(4)?,
        ordinal: row.get(5)?,
        start_char: row.get(6)?,
        end_char: row.get(7)?,
        content_hash: row.get(8)?,
        score: None,
    })
}
pub(crate) const CHUNK_SELECT: &str = "SELECT c.id,c.source_id,s.title,c.content,c.page,c.ordinal,c.start_char,c.end_char,c.content_hash FROM chunks c JOIN sources s ON s.id=c.source_id";
pub fn source_chunks(db: &Connection, source_id: &str) -> Result<Vec<retrieval::Chunk>> {
    let mut stmt = db.prepare(&format!(
        "{CHUNK_SELECT} WHERE c.source_id=?1 ORDER BY c.ordinal"
    ))?;
    Ok(stmt
        .query_map([source_id], chunk_row)?
        .collect::<std::result::Result<_, _>>()?)
}
pub fn scoped_chunks(
    db: &Connection,
    notebook_id: &str,
    selection: Option<&[String]>,
) -> Result<Vec<retrieval::Chunk>> {
    notebook(db, notebook_id)?;
    let mut member_stmt =
        db.prepare("SELECT source_id FROM notebook_sources WHERE notebook_id=?1")?;
    let members = member_stmt
        .query_map([notebook_id], |r| r.get::<_, String>(0))?
        .collect::<std::result::Result<HashSet<_>, _>>()?;
    if let Some(selected) = selection {
        if selected.iter().any(|id| !members.contains(id)) {
            return Err(ApiError::validation(
                "所选资料不属于当前笔记本，请刷新资料列表",
            ));
        }
        if selected.is_empty() {
            return Ok(vec![]);
        }
    }
    // The source filter is applied inside SQL, so selecting one source reads only
    // that source's chunks instead of the whole notebook and discarding them
    // afterwards. Ordering is unchanged, so results stay identical.
    let sql = scoped_chunks_sql(selection.map(<[String]>::len));
    let mut stmt = db.prepare(&sql)?;
    let rows = match selection {
        Some(ids) if !ids.is_empty() => {
            let params = std::iter::once(notebook_id.to_owned())
                .chain(ids.iter().cloned())
                .collect::<Vec<_>>();
            stmt.query_map(rusqlite::params_from_iter(params.iter()), chunk_row)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        }
        _ => stmt
            .query_map([notebook_id], chunk_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?,
    };
    Ok(rows)
}

/// The statement `scoped_chunks` runs. Exposed so the filter can be checked to
/// really be in the query rather than applied afterwards.
pub fn scoped_chunks_sql(selected: Option<usize>) -> String {
    let base = format!(
        "{CHUNK_SELECT} JOIN notebook_sources ns ON ns.source_id=s.id WHERE ns.notebook_id=?1"
    );
    match selected {
        Some(0) => format!("{base} AND 1=0 ORDER BY s.created_at,c.ordinal"),
        Some(count) => {
            let placeholders = std::iter::repeat_n("?", count)
                .collect::<Vec<_>>()
                .join(",");
            format!("{base} AND s.id IN ({placeholders}) ORDER BY s.created_at,c.ordinal")
        }
        None => format!("{base} ORDER BY s.created_at,c.ordinal"),
    }
}
/// One in-scope embedding row: the record it belongs to and its vector. No
/// candidate text is read with it, so a caller that already ranked the scoped
/// text does not pay for it twice.
pub(crate) struct VectorRow {
    pub key: VectorKey,
    pub vector: Vec<f64>,
}

/// How an embedding row is addressed. A source vector belongs to one chunk; a
/// note or insight vector belongs to one passage of a record.
pub(crate) enum VectorKey {
    Chunk(String),
    Record { record_id: String, ordinal: i64 },
}

/// What one scoped vector read returned, and what SQLite charged for it.
pub(crate) struct ScopedVectors {
    pub rows: Vec<VectorRow>,
    /// A stored row whose encoded vector disagrees with its `dimensions`.
    /// Reported instead of hidden, because the caller has to fall back to text.
    pub dimension_mismatch: bool,
    pub vm_steps: i64,
    pub statement_runs: i64,
}

/// The statement `scoped_vectors` runs. Exposed for the same reason
/// `scoped_chunks_sql` is: the filter can then be checked to be *in* the query
/// rather than applied after the rows were read. `?1` is the notebook scope (a
/// JSON array of notebook ids, or NULL for every notebook), `?2` the embedding
/// fingerprint, then the selected record ids.
pub(crate) fn scoped_vectors_sql(kind: Kind, selected: Option<usize>) -> String {
    let projection = match kind {
        Kind::Source => "c.id,NULL,e.vector,e.dimensions",
        Kind::Note | Kind::Insight => "e.record_id,e.ordinal,e.vector,e.dimensions",
    };
    let filter = match selected {
        None => String::new(),
        Some(0) => " AND 1=0".to_owned(),
        Some(count) => {
            let placeholders = std::iter::repeat_n("?", count)
                .collect::<Vec<_>>()
                .join(",");
            format!(" AND {} IN ({placeholders})", record_column(kind))
        }
    };
    let order = match kind {
        Kind::Source => "c.source_id,c.ordinal",
        Kind::Note | Kind::Insight => "e.record_id,e.ordinal",
    };
    format!(
        "SELECT {projection} {}{filter} ORDER BY {order}",
        kind.indexed_from()
    )
}

/// The column a selected id is matched against: the source of a chunk, or the
/// record itself for a note or an insight.
fn record_column(kind: Kind) -> &'static str {
    match kind {
        Kind::Source => "s.id",
        Kind::Note => "n.id",
        Kind::Insight => "i.id",
    }
}

/// [`scoped_vectors_sql`] by [`Kind::name`], so a caller outside the crate can
/// check the filter is in the statement rather than applied afterwards, the same
/// way `scoped_chunks_sql` is checked. `None` for an unknown kind name.
pub fn scoped_vectors_statement(kind: &str, selected: Option<usize>) -> Option<String> {
    Kind::parse(kind).map(|kind| scoped_vectors_sql(kind, selected))
}

/// The vectors one scoped retrieval is allowed to see: the notebook (and, where
/// given, the selected records) filter is inside the statement, so a row outside
/// the scope is never read back and then discarded. This is the vector-path
/// counterpart of `scoped_chunks`.
pub(crate) fn scoped_vectors(
    db: &Connection,
    kind: Kind,
    scope: Option<&str>,
    selected: Option<&[String]>,
    fingerprint: &str,
) -> Result<ScopedVectors> {
    let sql = scoped_vectors_sql(kind, selected.map(<[String]>::len));
    let mut stmt = db.prepare(&sql)?;
    let vm_before = i64::from(stmt.get_status(StatementStatus::VmStep));
    let runs_before = i64::from(stmt.get_status(StatementStatus::Run));
    let params = std::iter::once(scope)
        .chain(std::iter::once(Some(fingerprint)))
        .chain(selected.into_iter().flatten().map(|id| Some(id.as_str())))
        .collect::<Vec<_>>();
    let mut rows = Vec::new();
    let mut dimension_mismatch = false;
    {
        let mut statement_rows = stmt.query(rusqlite::params_from_iter(params.iter()))?;
        while let Some(row) = statement_rows.next()? {
            let key = match kind {
                Kind::Source => VectorKey::Chunk(row.get(0)?),
                Kind::Note | Kind::Insight => VectorKey::Record {
                    record_id: row.get(0)?,
                    ordinal: row.get(1)?,
                },
            };
            let raw: String = row.get(2)?;
            let dimensions: i64 = row.get(3)?;
            let Ok(vector) = retrieval::decode_vector(&raw) else {
                dimension_mismatch = true;
                continue;
            };
            if vector.len() as i64 != dimensions {
                dimension_mismatch = true;
                continue;
            }
            rows.push(VectorRow { key, vector });
        }
    }
    Ok(ScopedVectors {
        rows,
        dimension_mismatch,
        vm_steps: i64::from(stmt.get_status(StatementStatus::VmStep)) - vm_before,
        statement_runs: i64::from(stmt.get_status(StatementStatus::Run)) - runs_before,
    })
}

pub(crate) struct NoteDocument {
    pub id: String,
    pub title: String,
    pub content: String,
}

pub(crate) fn scoped_notes(
    db: &Connection,
    notebook_id: &str,
    selection: Option<&[String]>,
) -> Result<Vec<NoteDocument>> {
    fn row(r: &Row<'_>) -> rusqlite::Result<NoteDocument> {
        Ok(NoteDocument {
            id: r.get(0)?,
            title: r.get(1)?,
            content: r.get(2)?,
        })
    }
    if let Some(ids) = selection {
        let mut query =
            db.prepare("SELECT id,title,content FROM notes WHERE notebook_id=?1 AND id=?2")?;
        let mut seen = HashSet::new();
        let mut notes = Vec::new();
        for id in ids.iter().filter(|id| seen.insert(*id)) {
            let note = query
                .query_row(params![notebook_id, id], row)
                .optional()?
                .ok_or_else(|| {
                    ApiError::validation("所选笔记不属于当前笔记本或已删除，请刷新列表")
                })?;
            notes.push(note);
        }
        return Ok(notes);
    }
    let mut query =
        db.prepare("SELECT id,title,content FROM notes WHERE notebook_id=?1 ORDER BY id")?;
    Ok(query
        .query_map([notebook_id], row)?
        .collect::<std::result::Result<_, _>>()?)
}

fn note_row(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":row.get::<_,String>(0)?,"notebook_id":row.get::<_,String>(1)?,"title":row.get::<_,String>(2)?,"content":row.get::<_,String>(3)?,"kind":row.get::<_,String>(4)?,"created_at":row.get::<_,String>(5)?,"updated_at":row.get::<_,String>(6)?,"has_origin":row.get::<_,bool>(7)?,"current_revision_id":row.get::<_,Option<String>>(8)?}),
    )
}
/// The list carries only `has_origin`; the provenance itself is fetched by note
/// ID so a workspace listing never pulls every stored excerpt.
const NOTE_SELECT: &str = "SELECT n.id,n.notebook_id,n.title,n.content,n.kind,n.created_at,n.updated_at,
    (SELECT EXISTS(SELECT 1 FROM note_origins o WHERE o.note_id=n.id)),
    (SELECT r.id FROM note_revisions r WHERE r.note_id=n.id AND r.revision=n.current_revision)
    FROM notes n";
pub fn note(db: &Connection, note_id: &str) -> Result<Value> {
    db.query_row(
        &format!("{NOTE_SELECT} WHERE n.id=?1"),
        [note_id],
        note_row,
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("笔记"))
}
pub fn list_notes(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(&format!(
        "{NOTE_SELECT} WHERE n.notebook_id=?1 ORDER BY n.updated_at DESC,n.id"
    ))?;
    Ok(stmt
        .query_map([notebook_id], note_row)?
        .collect::<std::result::Result<_, _>>()?)
}

/// The saved provenance of a note, or `None` for a hand-written note.
///
/// `origin_message_id` is reported as `null` when that message no longer
/// exists, which is the normal case after the user deletes the original chat.
pub fn note_origin(db: &Connection, note_id: &str) -> Result<Option<Value>> {
    let row = db
        .query_row(
            "SELECT o.origin_message_id,o.original_answer,o.original_answer_hash,o.snapshots,
                    o.save_request_id,o.saved_body_hash,n.content
             FROM note_origins o JOIN notes n ON n.id=o.note_id WHERE o.note_id=?1",
            [note_id],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, String>(6)?,
                ))
            },
        )
        .optional()?;
    let Some((message_id, original_answer, original_answer_hash, snapshots, save_request_id, saved_body_hash, body)) = row
    else {
        return Ok(None);
    };
    let live = message_id.as_ref().is_some_and(|id| {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE id=?1)",
            [id],
            |r| r.get::<_, bool>(0),
        )
        .unwrap_or(false)
    });
    let body_hash = retrieval::hash(&body);
    let mut origin = json!({
        "origin_message_id": if live { message_id } else { None },
        "original_answer": original_answer,
        "original_answer_hash": original_answer_hash,
        // True only while the note body still is the committed answer. Once the
        // user edits it, the original answer and its citations stay readable as
        // their own record instead of being hung under rewritten facts.
        "body_matches_original": original_answer_hash == body_hash,
        "save_request_id": save_request_id,
        "snapshots": serde_json::from_str::<Value>(&snapshots)?,
    });
    if let Some(saved) = saved_body_hash {
        origin["body_matches_saved"] = json!(saved == body_hash);
        origin["saved_body_hash"] = json!(saved);
    }
    Ok(Some(origin))
}

/// Note detail plus its provenance. `GET /api/notes/{id}` returns this.
pub fn note_detail(db: &Connection, note_id: &str) -> Result<Value> {
    let mut item = note(db, note_id)?;
    item["origin"] = note_origin(db, note_id)?.unwrap_or(Value::Null);
    Ok(item)
}
pub fn create_note(
    db: &Connection,
    notebook_id: &str,
    title: &str,
    content: &str,
    kind: &str,
) -> Result<Value> {
    notebook(db, notebook_id)?;
    let note_id = id();
    let timestamp = now();
    db.execute("INSERT INTO notes(id,notebook_id,title,content,kind,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?6)",params![note_id,notebook_id,title,content,kind,timestamp])?;
    // The new note's first revision. A title-only note has no body to version,
    // and this app has always allowed one; it simply has no revision until it
    // has text.
    crate::note_revisions::record(db, &note_id)?;
    touch(db, notebook_id)?;
    // A created note comes back in the same shape as a fetched one.
    note_detail(db, &note_id)
}
fn session_row(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":row.get::<_,String>(0)?,"notebook_id":row.get::<_,String>(1)?,"title":row.get::<_,String>(2)?,"created_at":row.get::<_,String>(3)?,"updated_at":row.get::<_,String>(4)?}),
    )
}
pub fn session(db: &Connection, session_id: &str) -> Result<Value> {
    db.query_row(
        "SELECT id,notebook_id,title,created_at,updated_at FROM sessions WHERE id=?1",
        [session_id],
        session_row,
    )
    .optional()?
    .ok_or_else(|| ApiError::missing("对话"))
}
pub fn list_sessions(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut stmt=db.prepare("SELECT id,notebook_id,title,created_at,updated_at FROM sessions WHERE notebook_id=?1 ORDER BY updated_at DESC,id")?;
    Ok(stmt
        .query_map([notebook_id], session_row)?
        .collect::<std::result::Result<_, _>>()?)
}
pub fn create_session(db: &Connection, notebook_id: &str, title: &str) -> Result<Value> {
    notebook(db, notebook_id)?;
    let session_id = id();
    let timestamp = now();
    db.execute(
        "INSERT INTO sessions(id,notebook_id,title,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)",
        params![session_id, notebook_id, title, timestamp],
    )?;
    session(db, &session_id)
}
pub fn messages(db: &Connection, session_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT id,session_id,role,content,citations,created_at,answer_outcome,chat_settings
         FROM messages WHERE session_id=?1 ORDER BY seq",
    )?;
    Ok(stmt.query_map([session_id], |r| {
        let citations: String = r.get(4)?;
        let mut message = json!({
            "id":r.get::<_,String>(0)?,"session_id":r.get::<_,String>(1)?,
            "role":r.get::<_,String>(2)?,"content":r.get::<_,String>(3)?,
            "citations":serde_json::from_str::<Value>(&citations).unwrap_or(json!([])),
            "created_at":r.get::<_,String>(5)?,
        });
        if let Some(encoded) = r.get::<_, Option<String>>(6)? {
            let outcome: crate::evidence::AnswerOutcome = serde_json::from_str(&encoded)
                .map_err(|error| rusqlite::Error::FromSqlConversionFailure(
                    6, rusqlite::types::Type::Text, Box::new(error),
                ))?;
            message["answer_outcome"] = outcome.json();
        }
        if let Some(settings) = chat_settings_from_row(r, 7)? {
            if message["role"] != "assistant" {
                return Err(rusqlite::Error::FromSqlConversionFailure(
                    7, rusqlite::types::Type::Text,
                    Box::new(ApiError::internal("聊天设置快照必须属于助手回答")),
                ));
            }
            message["chat_settings"] = json!(settings);
        }
        Ok(message)
    })?.collect::<std::result::Result<_,_>>()?)
}
#[derive(Clone)]
pub(crate) struct PromptMessage {
    pub role: String,
    pub content: String,
    pub scope: Option<ScopeStamp>,
}

pub(crate) fn recent_prompt_history(
    db: &Connection,
    session_id: &str,
) -> Result<Vec<PromptMessage>> {
    let mut stmt = db.prepare("SELECT role,content,evidence_scope FROM messages WHERE session_id=?1 ORDER BY seq DESC LIMIT 12")?;
    let mut result = stmt
        .query_map([session_id], |r| {
            let raw: Option<String> = r.get(2)?;
            Ok(PromptMessage {
                role: r.get(0)?,
                content: r.get(1)?,
                scope: raw.as_deref().and_then(|v| serde_json::from_str(v).ok()),
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    result.reverse();
    Ok(result)
}

pub fn save_turn(
    db: &mut Connection,
    session_id: &str,
    question: &str,
    answer: &str,
    citations: &Value,
) -> Result<Value> {
    save_scoped_turn(db, session_id, question, answer, citations, None, id(), None, None)
}

pub(crate) fn save_scoped_turn(
    db: &mut Connection,
    session_id: &str,
    question: &str,
    answer: &str,
    citations: &Value,
    scope: Option<&ScopeStamp>,
    answer_id: String,
    answer_outcome: Option<&crate::evidence::AnswerOutcome>,
    chat_settings: Option<&ChatSettings>,
) -> Result<Value> {
    if let Some(outcome) = answer_outcome {
        crate::evidence::validate_saved_outcome(outcome, citations)?;
    }
    let chat = session(db, session_id)?;
    let timestamp = now();
    let question_id = id();
    let tx = db.transaction()?;
    tx.execute("INSERT INTO messages(id,session_id,role,content,citations,created_at) VALUES(?1,?2,'user',?3,'[]',?4)",params![question_id,session_id,question,timestamp])?;
    let scope = scope.map(serde_json::to_string).transpose()?;
    let encoded_outcome = answer_outcome.map(serde_json::to_string).transpose()?;
    let encoded_settings = chat_settings.map(serde_json::to_string).transpose()?;
    tx.execute(
        "INSERT INTO messages(id,session_id,role,content,citations,created_at,evidence_scope,answer_outcome,chat_settings)
         VALUES(?1,?2,'assistant',?3,?4,?5,?6,?7,?8)",
        params![answer_id,session_id,answer,serde_json::to_string(citations)?,timestamp,scope,encoded_outcome,encoded_settings],
    )?;
    let new_title = if chat["title"] == "新对话" {
        question.chars().take(40).collect::<String>()
    } else {
        chat["title"].as_str().unwrap_or("对话").to_owned()
    };
    tx.execute(
        "UPDATE sessions SET updated_at=?1,title=?2 WHERE id=?3",
        params![timestamp, new_title, session_id],
    )?;
    touch(&tx, chat["notebook_id"].as_str().unwrap_or_default())?;
    tx.commit()?;
    let mut message =
        json!({"id":answer_id,"session_id":session_id,"role":"assistant","content":answer,"citations":citations,"created_at":timestamp});
    if let Some(outcome) = answer_outcome {
        message["answer_outcome"] = outcome.json();
    }
    if let Some(settings) = chat_settings {
        message["chat_settings"] = json!(settings);
    }
    Ok(message)
}
fn provider_row(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,"kind":row.get::<_,String>(2)?,"base_url":row.get::<_,String>(3)?,"chat_model":row.get::<_,String>(4)?,"embedding_model":row.get::<_,String>(5)?,"is_default":row.get::<_,bool>(6)?,"source_chat_context_tokens":row.get::<_,Option<u32>>(7)?,"has_key":false}),
    )
}
const PROVIDER_SELECT: &str = "SELECT id,name,kind,base_url,chat_model,embedding_model,is_default,source_chat_context_tokens FROM providers";
pub fn provider(db: &Connection, provider_id: Option<&str>) -> Result<Value> {
    let result = match provider_id {
        Some(id) => db
            .query_row(
                &format!("{PROVIDER_SELECT} WHERE id=?1"),
                [id],
                provider_row,
            )
            .optional()?,
        None => db
            .query_row(
                &format!("{PROVIDER_SELECT} ORDER BY is_default DESC,rowid LIMIT 1"),
                [],
                provider_row,
            )
            .optional()?,
    };
    result.ok_or_else(|| ApiError::validation("请先在模型设置中添加并配置模型服务"))
}
pub fn list_providers(db: &Connection) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(&format!("{PROVIDER_SELECT} ORDER BY is_default DESC,rowid"))?;
    Ok(stmt
        .query_map([], provider_row)?
        .collect::<std::result::Result<_, _>>()?)
}
fn job_row(row: &Row<'_>) -> rusqlite::Result<Value> {
    let result = row
        .get::<_, Option<String>>(13)?
        .map(|_| source_json(row, 13))
        .transpose()?;
    let mut item = json!({"id":row.get::<_,String>(0)?,"kind":row.get::<_,String>(1)?,"status":row.get::<_,String>(2)?,"error":row.get::<_,Option<String>>(3)?,"source_id":row.get::<_,Option<String>>(4)?,"notebook_id":row.get::<_,Option<String>>(5)?,"created_at":row.get::<_,String>(6)?,"updated_at":row.get::<_,String>(7)?,"phase":row.get::<_,String>(8)?,"progress":{"done":row.get::<_,u32>(9)?,"total":row.get::<_,u32>(10)?},"retry_of":row.get::<_,Option<String>>(11)?,"retryable":row.get::<_,bool>(12)?,"result":result,"resumable":row.get::<_,bool>(17)?,"remote_state":row.get::<_,String>(18)?,"not_before":row.get::<_,Option<String>>(19)?});
    if let Some(batch) = row.get::<_, Option<String>>(14)? {
        item["batch_id"] = json!(batch);
        item["position"] = json!(row.get::<_, i64>(15)?);
        item["label"] = json!(row.get::<_, String>(16)?);
    }
    Ok(item)
}
const JOB_SELECT: &str = "SELECT id,kind,status,error,source_id,notebook_id,created_at,updated_at,phase,progress_done,progress_total,retry_of,
    status='failed' AND CASE WHEN kind='source_import' THEN si.input IS NOT NULL
    WHEN kind='index_rebuild' THEN recipe IS NOT NULL
    WHEN kind='notebook_digest' THEN recipe IS NOT NULL AND notebook_id IS NOT NULL
    WHEN kind='podcast_speech' THEN remote_state<>'unknown' AND recipe IS NOT NULL AND EXISTS (
        SELECT 1 FROM podcast_episodes p WHERE p.id=jobs.scope AND p.notebook_id=jobs.notebook_id)
    ELSE recipe IS NOT NULL AND scope IS NOT NULL AND source_id IS NOT NULL AND (kind IN ('refresh','classify') OR notebook_id IS NOT NULL) END,result,
    si.batch_id,si.position,si.label,resumable,remote_state,not_before FROM jobs LEFT JOIN source_imports si ON si.job_id=jobs.id";
pub fn job(db: &Connection, job_id: &str) -> Result<Value> {
    db.query_row(&format!("{JOB_SELECT} WHERE id=?1"), [job_id], job_row)
        .optional()?
        .ok_or_else(|| ApiError::missing("任务"))
}
pub fn list_jobs(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut stmt=db.prepare(&format!("{JOB_SELECT} WHERE notebook_id=?1 ORDER BY status IN ('queued','running') DESC, jobs.rowid DESC LIMIT 100"))?;
    Ok(stmt
        .query_map([notebook_id], job_row)?
        .collect::<std::result::Result<_, _>>()?)
}
pub(crate) fn list_import_jobs(db: &Connection) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(&format!(
        "{JOB_SELECT} WHERE kind='source_import'
        AND NOT EXISTS (SELECT 1 FROM jobs successor WHERE successor.retry_of=jobs.id)
        ORDER BY status IN ('queued','running') DESC, si.input IS NOT NULL DESC, jobs.rowid DESC LIMIT 150"
    ))?;
    Ok(stmt
        .query_map([], job_row)?
        .collect::<std::result::Result<_, _>>()?)
}

pub fn set_job(db: &Connection, job_id: &str, status: &str, error: Option<&str>) -> Result<()> {
    db.execute(
        "UPDATE jobs SET status=?1,error=?2,updated_at=?3 WHERE id=?4 AND status IN ('queued','running')",
        params![status, error, now(), job_id],
    )?;
    Ok(())
}

fn valid_coordinate(value: &str) -> bool {
    let letters = value.bytes().take_while(u8::is_ascii_uppercase).count();
    (1..=3).contains(&letters)
        && letters < value.len()
        && value[letters..].bytes().all(|byte| byte.is_ascii_digit())
        && !value[letters..].starts_with('0')
}

fn migrate_source_cells(tx: &Connection) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS source_cells(
            source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
            sheet TEXT NOT NULL,
            coordinate TEXT NOT NULL,
            raw_value TEXT NOT NULL,
            unit TEXT,
            missing INTEGER NOT NULL,
            ordinal INTEGER NOT NULL,
            PRIMARY KEY(source_id, sheet, coordinate)
         );
         UPDATE schema_meta SET version=20;",
    )?;
    Ok(())
}

pub(crate) const MAX_SOURCE_CELLS: usize = 2_000;

#[derive(Clone, Debug, serde::Deserialize)]
pub struct ImportedCell {
    pub sheet: String,
    pub coordinate: String,
    pub raw: String,
    pub unit: Option<String>,
    pub missing: bool,
}

pub(crate) fn validate_source_cells(cells: &[ImportedCell]) -> Result<()> {
    if cells.len() > MAX_SOURCE_CELLS {
        return Err(ApiError::validation("表格超过 2000 个单元格，请拆分后导入"));
    }
    let mut seen = HashSet::new();
    for cell in cells {
        if cell.sheet.trim().is_empty() || cell.sheet.chars().count() > 200 || cell.raw.chars().count() > 4_000 {
            return Err(ApiError::validation("表格工作表名或单元格内容超出限制"));
        }
        if !valid_coordinate(&cell.coordinate) {
            return Err(ApiError::validation("表格单元格坐标无效"));
        }
        if cell.unit.as_ref().is_some_and(|unit| unit.is_empty() || unit.chars().count() > 32) {
            return Err(ApiError::validation("单元格单位无效"));
        }
        if cell.missing && (!cell.raw.is_empty() || cell.unit.is_some()) {
            return Err(ApiError::validation("空单元格不能带有原值或单位"));
        }
        if !seen.insert((cell.sheet.clone(), cell.coordinate.clone())) {
            return Err(ApiError::validation("表格里有重复的单元格坐标"));
        }
    }
    Ok(())
}

pub fn replace_source_cells(db: &Connection, source_id: &str, cells: &[ImportedCell]) -> Result<()> {
    validate_source_cells(cells)?;
    db.execute("DELETE FROM source_cells WHERE source_id=?1", [source_id])?;
    let mut insert = db.prepare("INSERT INTO source_cells(source_id, sheet, coordinate, raw_value, unit, missing, ordinal) VALUES(?1,?2,?3,?4,?5,?6,?7)")?;
    for (ordinal, cell) in cells.iter().enumerate() {
        insert.execute(params![source_id, cell.sheet, cell.coordinate, cell.raw, cell.unit, cell.missing, ordinal as i64])?;
    }
    drop(insert);
    // The table was reprocessed: every slide deck built from it re-checks the
    // numbers it recorded, so a page whose cell moved is flagged here instead of
    // waiting to be discovered while a deck is read.
    crate::slides::reconcile_source(db, source_id)?;
    Ok(())
}

pub fn list_source_cells(db: &Connection, source_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare("SELECT sheet, coordinate, raw_value, unit, missing FROM source_cells WHERE source_id=?1 ORDER BY ordinal")?;
    Ok(stmt.query_map([source_id], |row| {
        Ok(json!({
            "sheet": row.get::<_, String>(0)?,
            "coordinate": row.get::<_, String>(1)?,
            "raw": row.get::<_, String>(2)?,
            "unit": row.get::<_, Option<String>>(3)?,
            "missing": row.get::<_, bool>(4)?,
        }))
    })?.collect::<std::result::Result<Vec<_>, _>>()?)
}

#[cfg(test)]
mod scoped_tests {
    use super::*;

    /// Two sources in one notebook, so selecting one must read fewer chunks.
    fn fixture() -> (Connection, String, String, String) {
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let book = create_notebook(&db, "Book", "").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let make = |title: &str, text: &str| {
            insert_library_source_with_identity(
                &db,
                Some(&book),
                title,
                "text",
                vec![Page {
                    page: None,
                    text: text.into(),
                }],
                None,
                SourceIdentity::LegacyContent,
            )
            .unwrap()
            .0["id"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let a = make("A", "潮位计在正午报告读数。");
        let b = make("B", "潮位计在午夜报告读数。");
        (db, book, a, b)
    }

    #[test]
    fn selecting_one_source_reads_only_that_source() {
        let (db, book, a, _b) = fixture();
        let all = scoped_chunks(&db, &book, None).unwrap();
        let only_a = scoped_chunks(&db, &book, Some(&[a.clone()])).unwrap();
        assert!(only_a.len() < all.len(), "the filter must reduce what is read");
        assert!(only_a.iter().all(|chunk| chunk.source_id == a));
    }

    #[test]
    fn the_filtered_result_matches_the_old_filter_after_read() {
        let (db, book, a, _b) = fixture();
        // The previous implementation read the whole notebook, then filtered.
        let baseline = scoped_chunks(&db, &book, None)
            .unwrap()
            .into_iter()
            .filter(|chunk| chunk.source_id == a)
            .collect::<Vec<_>>();
        let pushed_down = scoped_chunks(&db, &book, Some(&[a.clone()])).unwrap();
        // Identical IDs in identical order, not merely the same set.
        assert_eq!(
            baseline.iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
            pushed_down.iter().map(|c| c.id.clone()).collect::<Vec<_>>()
        );
        for (want, got) in baseline.iter().zip(&pushed_down) {
            assert_eq!(want.content, got.content);
            assert_eq!(want.ordinal, got.ordinal);
        }
    }

    #[test]
    fn the_source_filter_really_is_in_the_statement() {
        let with = scoped_chunks_sql(Some(1));
        assert!(with.contains("AND s.id IN (?)"), "{with}");
        let with_two = scoped_chunks_sql(Some(2));
        assert!(with_two.contains("AND s.id IN (?,?)"), "{with_two}");
        let without = scoped_chunks_sql(None);
        assert!(!without.contains("s.id IN"), "{without}");
        // Every variant keeps the same ordering.
        for sql in [&with, &with_two, &without] {
            assert!(sql.ends_with("ORDER BY s.created_at,c.ordinal"), "{sql}");
        }
    }

    #[test]
    fn an_empty_selection_reads_nothing() {
        let (db, book, _a, _b) = fixture();
        assert!(scoped_chunks(&db, &book, Some(&[])).unwrap().is_empty());
    }

    #[test]
    fn a_source_from_another_notebook_is_still_refused() {
        let (db, book, _a, _b) = fixture();
        let other = create_notebook(&db, "Other", "").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let foreign = insert_library_source_with_identity(
            &db,
            Some(&other),
            "Foreign",
            "text",
            vec![Page {
                page: None,
                text: "别的笔记本。".into(),
            }],
            None,
            SourceIdentity::LegacyContent,
        )
        .unwrap()
        .0["id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(scoped_chunks(&db, &book, Some(&[foreign])).is_err());
    }

    #[test]
    fn selecting_both_sources_matches_reading_everything() {
        let (db, book, a, b) = fixture();
        let all = scoped_chunks(&db, &book, None).unwrap();
        let both = scoped_chunks(&db, &book, Some(&[a, b])).unwrap();
        assert_eq!(
            all.iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
            both.iter().map(|c| c.id.clone()).collect::<Vec<_>>()
        );
    }

    // ---- the vector path: the same scope pushdown, ids and vectors only ----

    /// This is about which rows are read, not about models, so one fingerprint
    /// and one two-dimensional vector describe every row.
    const FINGERPRINT: &str = "fp-scope-test";

    fn vector_of(row: f64) -> Vec<f64> {
        vec![row, 1.0 - row]
    }

    fn add_source_vectors(db: &Connection, source_id: &str, offset: f64) {
        for (index, chunk) in source_chunks(db, source_id).unwrap().iter().enumerate() {
            db.execute(
                "INSERT INTO embeddings(chunk_id,fingerprint,dimensions,vector) VALUES(?1,?2,?3,?4)",
                params![
                    &chunk.id,
                    FINGERPRINT,
                    vector_of(offset).len() as i64,
                    retrieval::encode_vector(&vector_of(offset + index as f64)).unwrap()
                ],
            )
            .unwrap();
        }
    }

    /// Writes the rows an embed job writes for one note, through the production
    /// writer, so the revision join is exercised rather than bypassed.
    fn add_note(db: &Connection, book: &str, title: &str, text: &str) -> String {
        let note = create_note(db, book, title, text, "manual").unwrap();
        let note_id = note["id"].as_str().unwrap().to_owned();
        publish_record(db, Kind::Note, &note_id);
        note_id
    }

    fn add_insight(db: &Connection, source_id: &str, title: &str, text: &str) -> String {
        let insight_id = id();
        db.execute(
            "INSERT INTO source_insights(id,source_id,title,content,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![&insight_id, source_id, title, text, now()],
        )
        .unwrap();
        publish_record(db, Kind::Insight, &insight_id);
        insight_id
    }

    fn publish_record(db: &Connection, kind: Kind, record_id: &str) {
        let table = match kind {
            Kind::Note => "notes",
            Kind::Insight => "source_insights",
            Kind::Source => unreachable!(),
        };
        let (title, content, revision): (String, String, String) = db
            .query_row(
                &format!("SELECT title,content,index_revision FROM {table} WHERE id=?1"),
                [record_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        let chunks = crate::record_index::passages(kind, record_id, &title, content);
        let vectors = (0..chunks.len())
            .map(|index| vector_of(0.2 + index as f64 / 10.0))
            .collect::<Vec<_>>();
        crate::record_index::publish(db, kind, &revision, FINGERPRINT, &chunks, vectors).unwrap();
    }

    /// The notebook scope the search endpoint builds: a JSON array of ids, or
    /// `None` for every notebook.
    fn scope(books: &[&str]) -> String {
        serde_json::to_string(books).unwrap()
    }

    struct VectorFixture {
        db: Connection,
        book: String,
        sources: Vec<String>,
        notes: Vec<String>,
        insights: Vec<String>,
    }

    /// Two sources, two notes and two insights, each with vectors: enough that
    /// selecting one record has to read strictly fewer rows than reading all of
    /// them and discarding afterwards.
    fn vector_fixture() -> VectorFixture {
        let (db, book, a, b) = fixture();
        add_source_vectors(&db, &a, 0.1);
        add_source_vectors(&db, &b, 0.4);
        let notes = vec![
            add_note(&db, &book, "First", "潮位计在正午报告读数。"),
            add_note(&db, &book, "Second", "潮位计在午夜报告读数。"),
        ];
        let insights = vec![
            add_insight(&db, &a, "Insight one", "正午读数偏高。"),
            add_insight(&db, &b, "Insight two", "午夜读数偏低。"),
        ];
        VectorFixture {
            db,
            book,
            sources: vec![a, b],
            notes,
            insights,
        }
    }

    impl VectorFixture {
        fn records(&self, kind: Kind) -> &[String] {
            match kind {
                Kind::Source => &self.sources,
                Kind::Note => &self.notes,
                Kind::Insight => &self.insights,
            }
        }

        /// Reads every row for the fingerprint with no filter at all, then
        /// filters in Rust: the implementation this replaces. Keys come back in
        /// the same shape `vector_keys` produces, so the two can be compared row
        /// for row.
        fn unfiltered_baseline(&self, kind: Kind) -> Vec<(String, Vec<f64>)> {
            let (sql, ordinal_column) = match kind {
                Kind::Source => (
                    "SELECT c.id,e.vector,e.dimensions FROM embeddings e
                     JOIN chunks c ON c.id=e.chunk_id JOIN sources s ON s.id=c.source_id
                     WHERE e.fingerprint=?1 ORDER BY c.source_id,c.ordinal",
                    None,
                ),
                Kind::Note => (
                    "SELECT e.record_id,e.ordinal,e.vector,e.dimensions FROM record_embeddings e
                     JOIN notes n ON n.id=e.note_id AND n.index_revision=e.revision
                     WHERE e.kind='note' AND e.fingerprint=?1 ORDER BY e.record_id,e.ordinal",
                    Some(1usize),
                ),
                Kind::Insight => (
                    "SELECT e.record_id,e.ordinal,e.vector,e.dimensions FROM record_embeddings e
                     JOIN source_insights i ON i.id=e.insight_id AND i.index_revision=e.revision
                     WHERE e.kind='insight' AND e.fingerprint=?1 ORDER BY e.record_id,e.ordinal",
                    Some(1usize),
                ),
            };
            let vector_column = if ordinal_column.is_some() { 2 } else { 1 };
            let mut statement = self.db.prepare(sql).unwrap();
            let mut rows = statement.query([FINGERPRINT]).unwrap();
            let mut out = Vec::new();
            while let Some(row) = rows.next().unwrap() {
                let id: String = row.get(0).unwrap();
                let key = match ordinal_column {
                    Some(index) => format!("{id}:{}", row.get::<_, i64>(index).unwrap()),
                    None => id,
                };
                let raw: String = row.get(vector_column).unwrap();
                out.push((key, retrieval::decode_vector(&raw).unwrap()));
            }
            out
        }
    }

    /// The key of one row, in the shape the unfiltered baseline uses.
    fn vector_keys(rows: &[VectorRow]) -> Vec<String> {
        rows.iter()
            .map(|row| match &row.key {
                VectorKey::Chunk(chunk_id) => chunk_id.clone(),
                VectorKey::Record { record_id, ordinal } => format!("{record_id}:{ordinal}"),
            })
            .collect()
    }

    #[test]
    fn the_vector_scope_really_is_in_the_statement() {
        let scoped = scoped_vectors_sql(Kind::Source, None);
        assert!(
            scoped.contains("WHERE s.status='ready' AND (?1 IS NULL OR s.id IN ("),
            "{scoped}"
        );
        assert!(scoped.contains("e.fingerprint=?2"), "{scoped}");
        assert!(scoped.ends_with("ORDER BY c.source_id,c.ordinal"), "{scoped}");
        // Ids and vectors only: the candidate text is read once, by the text half.
        assert!(!scoped.contains("c.content"), "{scoped}");
        let selected = scoped_vectors_sql(Kind::Source, Some(2));
        assert!(selected.contains("AND s.id IN (?,?)"), "{selected}");
        let notes = scoped_vectors_sql(Kind::Note, Some(1));
        assert!(notes.contains("AND n.id IN (?)"), "{notes}");
        assert!(!notes.contains("e.content"), "{notes}");
        let insights = scoped_vectors_sql(Kind::Insight, Some(1));
        assert!(insights.contains("AND i.id IN (?)"), "{insights}");
        assert!(!insights.contains("e.content"), "{insights}");
        assert_eq!(
            scoped_vectors_sql(Kind::Note, None).matches(" IN (").count(),
            1,
            "an unscoped note read keeps only the notebook filter"
        );
        assert!(scoped_vectors_sql(Kind::Source, Some(0)).contains("AND 1=0"));
    }

    #[test]
    fn the_scoped_vector_read_matches_reading_everything_then_filtering() {
        let fixture = vector_fixture();
        let all = scope(&[&fixture.book]);
        for kind in [Kind::Source, Kind::Note, Kind::Insight] {
            let name = kind.name();
            let selected = vec![fixture.records(kind)[0].clone()];
            let pushed_down =
                scoped_vectors(&fixture.db, kind, Some(&all), Some(&selected), FINGERPRINT).unwrap();
            assert_eq!(pushed_down.rows.len(), 1, "{name}: one selected record");
            assert!(
                !pushed_down.dimension_mismatch,
                "a consistent fixture cannot report a mismatch"
            );
            assert!(pushed_down.vm_steps > 0, "SQLite did the work: {name}");
            assert!(pushed_down.statement_runs >= 1);

            let baseline = fixture.unfiltered_baseline(kind);
            let wanted = vector_keys(&pushed_down.rows);
            let from_baseline = baseline
                .iter()
                .filter(|(key, _)| wanted.contains(key))
                .collect::<Vec<_>>();
            assert_eq!(from_baseline.len(), 1, "{name}: the baseline finds the same row");
            // Identical keys and identical vectors, not merely the same count.
            assert_eq!(from_baseline[0].0, wanted[0], "{name}");
            assert_eq!(&pushed_down.rows[0].vector, &from_baseline[0].1, "{name}");

            // The pushed-down read sees exactly the fingerprint's rows, and reads
            // strictly less than reading all of them.
            let everything = scoped_vectors(&fixture.db, kind, None, None, FINGERPRINT).unwrap();
            assert_eq!(everything.rows.len(), baseline.len(), "{name}");
            assert!(
                everything.rows.len() > pushed_down.rows.len(),
                "{name}: the filter must reduce what is read"
            );
        }
    }

    #[test]
    fn an_out_of_scope_notebook_reads_no_vectors_at_all() {
        let fixture = vector_fixture();
        let other = create_notebook(&fixture.db, "Other", "").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        for kind in [Kind::Source, Kind::Note, Kind::Insight] {
            let name = kind.name();
            let inside = scoped_vectors(
                &fixture.db,
                kind,
                Some(&scope(&[&fixture.book])),
                None,
                FINGERPRINT,
            )
            .unwrap();
            assert!(!inside.rows.is_empty(), "{name} has rows in scope");
            let outside =
                scoped_vectors(&fixture.db, kind, Some(&scope(&[&other])), None, FINGERPRINT)
                    .unwrap();
            assert!(outside.rows.is_empty(), "{name} must not leak across notebooks");
            let everywhere = scoped_vectors(&fixture.db, kind, None, None, FINGERPRINT).unwrap();
            assert_eq!(everywhere.rows.len(), inside.rows.len(), "{name}");
        }
    }

    #[test]
    fn an_empty_vector_selection_reads_nothing() {
        let fixture = vector_fixture();
        let all = scope(&[&fixture.book]);
        let empty =
            scoped_vectors(&fixture.db, Kind::Source, Some(&all), Some(&[]), FINGERPRINT).unwrap();
        assert!(empty.rows.is_empty());
        assert!(
            empty.statement_runs >= 1,
            "the statement still runs once for an empty selection"
        );
        let one = scoped_vectors(
            &fixture.db,
            Kind::Source,
            Some(&all),
            Some(std::slice::from_ref(&fixture.sources[0])),
            FINGERPRINT,
        )
        .unwrap();
        let both = scoped_vectors(
            &fixture.db,
            Kind::Source,
            Some(&all),
            Some(&fixture.sources),
            FINGERPRINT,
        )
        .unwrap();
        assert!(one.rows.len() < both.rows.len());
        // A selection is still a selection without a notebook scope, which is the
        // shape the notebook chat needs.
        let unscoped =
            scoped_vectors(&fixture.db, Kind::Source, None, Some(&fixture.sources), FINGERPRINT)
                .unwrap();
        assert_eq!(unscoped.rows.len(), both.rows.len());
    }

    #[test]
    fn a_stale_fingerprint_reads_no_vectors() {
        let fixture = vector_fixture();
        for kind in [Kind::Source, Kind::Note, Kind::Insight] {
            let name = kind.name();
            let stale = scoped_vectors(
                &fixture.db,
                kind,
                Some(&scope(&[&fixture.book])),
                None,
                "another-model",
            )
            .unwrap();
            assert!(stale.rows.is_empty(), "{name} must not rank another model's vectors");
        }
    }
}

#[cfg(test)]
mod version_window_tests {
    use super::*;

    #[test]
    fn the_supported_window_is_exactly_what_the_migrations_accept() {
        assert_eq!(SCHEMA_VERSION, 53, "bump this together with the next migration");
        assert_eq!(OLDEST_MIGRATABLE_SCHEMA, 1);
        let current = Connection::open_in_memory().unwrap();
        initialize(&current).unwrap();
        let newer = Connection::open_in_memory().unwrap();
        initialize(&newer).unwrap();
        newer
            .execute("UPDATE schema_meta SET version=?1", [SCHEMA_VERSION + 1])
            .unwrap();
        assert!(
            initialize(&newer).is_err(),
            "a version newer than this build is refused, not downgraded"
        );
    }
}
