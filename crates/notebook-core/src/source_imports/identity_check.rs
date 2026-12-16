//! Cross-parse binding checks for derived content (R4-T02).
//!
//! An insight is generated from one extracted body, but the store keeps one
//! canonical source per original: the digest of a file's bytes, its address,
//! or (for legacy kinds) the extracted text itself. A later import of the same
//! original whose extractor produced different text would otherwise publish
//! its insight against the first body, and search would offer it as if it had
//! come from that text.
//!
//! This module names a parse — the identity that deduplicates the source plus
//! the digest of the text extracted from it — decides before any provider call
//! whether the import may enrich the canonical source, and re-verifies that
//! decision inside the publishing transaction. The recipe that selected a
//! transformation is deliberately not part of the name: it decides *what* is
//! derived, not *which text* the result may be attached to.

use crate::{
    ApiError, Result,
    store::{self, ImageFormat, SourceIdentity},
};
use rusqlite::{Connection, OptionalExtension};

/// One parse of one original. Two imports share a `ParseKey` only when they
/// deduplicate to the same source *and* the extracted body is the same.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParseKey {
    pub(crate) identity_key: String,
    pub(crate) body_hash: String,
}

/// The stored generation an incoming parse has to match before derived content
/// may be attached to it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredParse {
    pub(crate) source_id: String,
    pub(crate) identity_key: String,
    pub(crate) body_hash: String,
    pub(crate) version_id: Option<String>,
}

/// The decision taken before any provider call.
pub(crate) enum Admission {
    /// No source with this identity exists yet; the import will create one.
    New,
    /// The identity already holds exactly this body; derived content may reuse
    /// the canonical source.
    SameVersion,
    /// The identity already holds a different body. Publishing this
    /// derivation would bind it to text it was never generated from.
    Divergent(StoredParse),
}

/// Builds the internal identity key the way the store builds it, for every
/// identity the import path can produce. Keeping this definition beside the
/// admission check means a pre-flight lookup can find the row the publish
/// transaction will deduplicate to.
pub(crate) fn identity_key(identity: &SourceIdentity, body_hash: &str) -> Result<String> {
    Ok(match identity {
        SourceIdentity::LegacyContent => body_hash.to_owned(),
        SourceIdentity::VerifiedPdf { digest } => format!("{}{digest}", store::PDF_BYTES_PREFIX),
        SourceIdentity::VerifiedImage { format, digest } => {
            let tag = match format {
                ImageFormat::Png => "png",
                ImageFormat::Jpeg => "jpeg",
            };
            format!("{}{tag}:{digest}", store::IMAGE_BYTES_PREFIX)
        }
        SourceIdentity::VerifiedEpub { digest } => format!("{}{digest}", store::EPUB_BYTES_PREFIX),
        SourceIdentity::WebUrl { digest } => format!("{}{digest}", store::WEB_URL_PREFIX),
        // The remaining identities only exist for restored or independent
        // copies, which never travel through an import run.
        _ => return Err(ApiError::internal("导入的来源身份无法用于解析版本检查")),
    })
}

/// Names the parse an import is about to publish, before any paid work starts.
pub(crate) fn parse_key(identity: &SourceIdentity, body_hash: &str) -> Result<ParseKey> {
    Ok(ParseKey {
        identity_key: identity_key(identity, body_hash)?,
        body_hash: body_hash.to_owned(),
    })
}

fn parse_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredParse> {
    Ok(StoredParse {
        source_id: row.get(0)?,
        identity_key: row.get(1)?,
        body_hash: row.get(2)?,
        version_id: row.get(3)?,
    })
}

fn stored_parse(db: &Connection, source_id: &str) -> Result<Option<StoredParse>> {
    Ok(db
        .query_row(
            "SELECT id,identity_key,content_hash,version_id FROM sources WHERE id=?1",
            [source_id],
            parse_row,
        )
        .optional()?)
}

/// Whether derived content generated from this parse may enrich a source.
///
/// This runs before the transformations and the embedding calls, so a
/// re-import of the same original that extracted different text is refused
/// without spending a second derivation call.
pub(crate) fn admission(db: &Connection, key: &ParseKey) -> Result<Admission> {
    let stored = db
        .query_row(
            "SELECT id,identity_key,content_hash,version_id FROM sources WHERE identity_key=?1",
            [&key.identity_key],
            parse_row,
        )
        .optional()?;
    Ok(match stored {
        None => Admission::New,
        Some(stored) if stored.body_hash == key.body_hash => Admission::SameVersion,
        Some(stored) => Admission::Divergent(stored),
    })
}

/// The compare-and-swap taken under the publishing write lock: the row this
/// transaction deduplicated to must still carry the identity the derivation
/// was made under. Whether the extracted body still matches is returned to the
/// caller, which decides if the divergence is fatal: an import that derives
/// nothing is a no-op that keeps the saved parse, while one that would publish
/// derived content is refused.
pub(crate) fn verify_commit(
    db: &Connection,
    key: &ParseKey,
    source_id: &str,
) -> Result<StoredParse> {
    let stored = stored_parse(db, source_id)?.ok_or_else(|| ApiError::missing("资料"))?;
    if stored.identity_key != key.identity_key {
        return Err(ApiError::internal(
            "已保存资料的身份在提交前改变，未保存派生内容",
        ));
    }
    Ok(stored)
}

/// The refusal a cross-parse import is reported with. It names the observable
/// conflict so the desktop can mark the item as not reusable, and it promises
/// what actually happened: the stored text and its existing derivations are
/// untouched.
pub(crate) fn version_conflict(_stored: &StoredParse) -> ApiError {
    crate::jobs::conflict(
        "这份原件已保存了另一版解析：本次提取的正文与已保存的解析版本不同，未生成或绑定任何派生内容，原资料保持原样",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Page, SourceIdentity};

    fn one_page(text: &str) -> Vec<Page> {
        vec![Page {
            page: Some(1),
            text: text.to_owned(),
        }]
    }

    /// The unit contract: the same original bytes with a different extracted
    /// body are two different parses, and the pre-flight key agrees with the
    /// store's own identity key for the row it will deduplicate to.
    #[test]
    fn the_same_bytes_with_a_different_body_is_not_the_same_version() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let digest = "a".repeat(64);
        let identity = SourceIdentity::verified_pdf(digest.clone()).unwrap();
        let body_a = store::content_version_hash("pdf", &one_page("A 版正文")).unwrap();
        let key_a = parse_key(&identity, &body_a).unwrap();
        assert!(matches!(admission(&db, &key_a).unwrap(), Admission::New));

        let (source, created) = store::insert_library_source_with_identity(
            &db,
            None,
            "原件",
            "pdf",
            one_page("A 版正文"),
            None,
            SourceIdentity::verified_pdf(digest).unwrap(),
        )
        .unwrap();
        assert!(created);
        let source_id = source["id"].as_str().unwrap().to_owned();
        let stored_key: String = db
            .query_row(
                "SELECT identity_key FROM sources WHERE id=?1",
                [&source_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            stored_key, key_a.identity_key,
            "the pre-flight identity key must match the store's own key"
        );

        assert!(matches!(
            admission(&db, &key_a).unwrap(),
            Admission::SameVersion
        ));
        let body_b = store::content_version_hash("pdf", &one_page("B 版正文")).unwrap();
        let key_b = parse_key(&identity, &body_b).unwrap();
        match admission(&db, &key_b).unwrap() {
            Admission::Divergent(stored) => assert_eq!(stored.body_hash, body_a),
            _ => panic!("a different body under the same bytes must be divergent"),
        }
        // The same check repeated under the commit lock: the identity still
        // matches, and the caller can see the body has moved and refuse the
        // derivation instead of rebinding it to the stored text.
        let stored = verify_commit(&db, &key_b, &source_id).unwrap();
        assert_eq!(stored.body_hash, body_a);
        assert_ne!(stored.body_hash, key_b.body_hash);
        assert_eq!(
            verify_commit(&db, &key_a, &source_id).unwrap().body_hash,
            body_a
        );
    }
}
