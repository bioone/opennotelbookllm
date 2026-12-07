//! Only the desktop file picker can stage files for imports. Stored references
//! are workspace-relative UUID + extension keys, never user file paths.
use crate::{ApiError, Result};
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub(super) const STAGING: &str = "import-staging";
const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
const SNAPSHOT_SUFFIX: &str = ".snapshot";

pub(crate) fn original_extensions() -> impl Iterator<Item = &'static str> {
    ["pdf", "txt", "md", "markdown", "vtt", "srt", "wav", "mp3", "png", "jpg", "jpeg"]
        .into_iter()
        .chain(notebook_doc_import::Format::EXTENSIONS.iter().copied())
}

fn file_error() -> ApiError {
    ApiError::validation("导入的本地副本不可用；请检查工作区权限或重新选择文件")
}

/// Bounded streaming SHA-256 of a managed file. Never buffers the whole file.
pub(crate) fn raw_digest(path: &Path) -> io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    let mut total = 0u64;
    loop {
        let read = io::Read::read(&mut file, &mut buffer)?;
        if read == 0 {
            break;
        }
        total += read as u64;
        if total > MAX_FILE_BYTES {
            return Err(io::Error::other("managed file exceeds the size limit"));
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

#[derive(Clone)]
pub(super) struct Asset {
    filename: String,
    pub(super) source_id: String,
    pub(super) kind: &'static str,
}

impl Asset {
    pub(super) fn parse(name: &str) -> Result<Self> {
        let (id, ext) = name.split_once('.').ok_or_else(file_error)?;
        let kind = match ext {
            "pdf" => "pdf",
            "txt" => "text",
            "md" | "markdown" => "markdown",
            "vtt" | "srt" | "png" | "jpg" | "jpeg" => "document",
            "wav" | "mp3" => "audio",
            ext if notebook_doc_import::Format::from_extension(ext).is_some() => "document",
            _ => return Err(file_error()),
        };
        if !uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id) {
            return Err(file_error());
        }
        Ok(Self {
            filename: name.to_owned(),
            source_id: id.to_owned(),
            kind,
        })
    }

    pub(super) fn staged(&self, assets: &Path) -> Result<PathBuf> {
        let directory = managed_dir(&assets.with_file_name(STAGING)).map_err(|_| file_error())?;
        let file = directory.join(&self.filename);
        let metadata = fs::symlink_metadata(&file).map_err(|_| file_error())?;
        if !metadata.file_type().is_file()
            || metadata.len() > MAX_FILE_BYTES
            || file.canonicalize().ok().as_ref() != Some(&file)
        {
            return Err(file_error());
        }
        Ok(file)
    }

    pub(super) fn forget(&self, assets: &Path) {
        if let Ok(directory) = managed_dir(&assets.with_file_name(STAGING)) {
            remove_owned_file(&directory.join(&self.filename));
        }
    }

    /// Copies the staged bytes into a private exclusive snapshot while hashing
    /// them. The digest therefore describes exactly the bytes this import will
    /// publish, even if the user changes the original file afterwards.
    pub(super) fn snapshot(&self, assets: &Path) -> Result<Snapshot> {
        let input = self.staged(assets)?;
        let directory = managed_dir(&assets.with_file_name(STAGING)).map_err(|_| file_error())?;
        let target = directory.join(format!("{}{SNAPSHOT_SUFFIX}", self.filename));
        remove_owned_file(&target);
        let outcome = (|| -> Result<String> {
            let mut reader = fs::File::open(&input).map_err(|_| file_error())?;
            let mut writer = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&target)
                .map_err(|_| file_error())?;
            let mut hasher = Sha256::new();
            let mut buffer = vec![0u8; 256 * 1024];
            let mut total = 0u64;
            loop {
                let read = io::Read::read(&mut reader, &mut buffer).map_err(|_| file_error())?;
                if read == 0 {
                    break;
                }
                total += read as u64;
                if total > MAX_FILE_BYTES {
                    return Err(file_error());
                }
                hasher.update(&buffer[..read]);
                io::Write::write_all(&mut writer, &buffer[..read]).map_err(|_| file_error())?;
            }
            writer.sync_all().map_err(|_| file_error())?;
            Ok(format!("{:x}", hasher.finalize()))
        })();
        match outcome {
            Ok(digest) => Ok(Snapshot {
                path: target,
                digest,
            }),
            Err(error) => {
                remove_owned_file(&target);
                Err(error)
            }
        }
    }

    /// Publishes a previously hashed snapshot as the managed original.
    pub(super) fn publish(&self, assets: &Path, snapshot: &Snapshot) -> Result<Original> {
        match fs::create_dir(assets) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(file_error()),
        }
        let target = managed_dir(assets)
            .map_err(|_| file_error())?
            .join(&self.filename);
        if fs::hard_link(&snapshot.path, &target).is_ok() {
            return Ok(Original(Some(target)));
        }
        let mut input = fs::File::open(&snapshot.path).map_err(|_| file_error())?;
        let mut output = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&target)
            .map_err(|_| file_error())?;
        let guard = Original(Some(target));
        let result = io::copy(
            &mut std::io::Read::take(&mut input, MAX_FILE_BYTES + 1),
            &mut output,
        )
        .and_then(|length| {
            if length > MAX_FILE_BYTES {
                return Err(io::Error::other("staged file changed size"));
            }
            output.sync_all()
        });
        drop(output); // Windows cannot unlink an open output on all filesystems.
        result.map_err(|_| file_error())?;
        Ok(guard)
    }
}

/// A hashed private copy of one import's bytes. Dropping it removes the copy,
/// so an interrupted import never leaves an orphan behind.
pub(super) struct Snapshot {
    path: PathBuf,
    pub(super) digest: String,
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        remove_owned_file(&self.path);
    }
}

fn managed_dir(directory: &Path) -> io::Result<PathBuf> {
    let metadata = fs::symlink_metadata(directory)?;
    let actual = directory.canonicalize()?;
    let expected = directory
        .parent()
        .ok_or_else(|| io::Error::other("missing parent"))?
        .canonicalize()?
        .join(
            directory
                .file_name()
                .ok_or_else(|| io::Error::other("missing directory name"))?,
        );
    if metadata.file_type().is_dir() && actual == expected {
        Ok(actual)
    } else {
        Err(io::Error::other("redirected workspace directory"))
    }
}

fn remove_owned_file(file: &Path) {
    if fs::symlink_metadata(file).is_ok_and(|m| m.file_type().is_file()) {
        let _ = fs::remove_file(file);
    }
}

/// An install preceding a failed SQLite commit is rolled back on the normal
/// error path. A process interruption is reconciled at open using the stage.
pub(super) struct Original(Option<PathBuf>);
impl Original {
    pub(super) fn commit(mut self) {
        self.0.take();
    }
}
impl Drop for Original {
    fn drop(&mut self) {
        if let Some(file) = &self.0 {
            remove_owned_file(file);
        }
    }
}

pub(crate) fn reconcile(db: &Connection, assets: &Path) -> Result<()> {
    let Ok(staging) = managed_dir(&assets.with_file_name(STAGING)) else {
        return Ok(());
    };
    let Ok(entries) = fs::read_dir(staging) else {
        return Ok(());
    };
    let destination = managed_dir(assets).ok();
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let filename = entry.file_name();
        let Some(filename) = filename.to_str() else {
            continue;
        };
        // An interrupted import can leave its hashed private copy behind. It is
        // never referenced by a committed row, so it is always safe to drop.
        if let Some(base) = filename.strip_suffix(SNAPSHOT_SUFFIX) {
            if Asset::parse(base).is_ok() {
                remove_owned_file(&entry.path());
            }
            continue;
        }
        let Ok(asset) = Asset::parse(filename) else {
            continue;
        };
        let (live, retained): (bool, bool) = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sources WHERE id=?1),
                    EXISTS(SELECT 1 FROM source_imports WHERE asset_name=?2 AND input IS NOT NULL)",
            [&asset.source_id, filename],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if !live && let Some(dir) = &destination {
            remove_owned_file(&dir.join(filename));
        }
        if !retained {
            remove_owned_file(&entry.path());
        }
    }
    Ok(())
}

/// A v10 PDF row cannot be identified by its page hash. Verify its managed
/// bytes instead, one bounded batch at a time, so a resumable checklist
/// upgrades old identities without ever inventing one.
///
/// `read` is called with the source ID and must return the raw digest of the
/// readable original, or `None` when the file provably does not exist. A
/// transient I/O failure must return `Err`, which leaves the row `pending` so a
/// later run retries it rather than permanently recording "no original".
pub(crate) fn verify_legacy_identities<F>(
    db: &Connection,
    mut read: F,
) -> Result<usize>
where
    F: FnMut(&str) -> std::io::Result<Option<String>>,
{
    let pending: Vec<(String, String)> = db
        .prepare(
            "SELECT b.source_id,s.identity_key FROM source_identity_backfill b
             JOIN sources s ON s.id=b.source_id WHERE b.state='pending'
             ORDER BY s.created_at,s.id LIMIT 64",
        )?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut processed = 0usize;
    for (source_id, expected_key) in pending {
        let Ok(digest) = read(&source_id) else {
            continue; // Transient failure: stay pending and retry next run.
        };
        let tx = db.unchecked_transaction()?;
        // Re-check under the write lock: the row may have been deleted, or its
        // identity may already have been replaced by a concurrent import.
        let current: Option<String> = tx
            .query_row(
                "SELECT s.identity_key FROM source_identity_backfill b
                 JOIN sources s ON s.id=b.source_id
                 WHERE b.source_id=?1 AND b.state='pending'",
                [&source_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(current) = current else {
            tx.commit()?;
            continue;
        };
        if current != expected_key {
            tx.execute(
                "UPDATE source_identity_backfill SET state='verified' WHERE source_id=?1",
                [&source_id],
            )?;
            tx.commit()?;
            continue;
        }
        match digest {
            Some(digest) => {
                let key = format!("{}{digest}", crate::store::PDF_BYTES_PREFIX);
                // Another old row may already own these bytes. Keep both rows,
                // their originals and their citations; only new imports reuse
                // the canonical one.
                let canonical: Option<String> = tx
                    .query_row(
                        "SELECT id FROM sources WHERE identity_key=?1 AND id<>?2
                         ORDER BY created_at,id LIMIT 1",
                        [&key, &source_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                match canonical {
                    Some(canonical) => {
                        tx.execute(
                            "UPDATE source_identity_backfill SET state='alias',canonical_id=?2 WHERE source_id=?1",
                            [&source_id, &canonical],
                        )?;
                    }
                    None => {
                        tx.execute(
                            "UPDATE sources SET identity_key=?2 WHERE id=?1",
                            [&source_id, &key],
                        )?;
                        tx.execute(
                            "UPDATE source_identity_backfill SET state='verified' WHERE source_id=?1",
                            [&source_id],
                        )?;
                    }
                }
            }
            None => {
                tx.execute(
                    "UPDATE source_identity_backfill SET state='missing' WHERE source_id=?1",
                    [&source_id],
                )?;
            }
        };
        tx.commit()?;
        processed += 1;
    }
    Ok(processed)
}
