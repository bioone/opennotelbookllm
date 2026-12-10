//! Only the desktop file picker can stage files for imports. Stored references
//! are workspace-relative UUID + extension keys, never user file paths.
use crate::{ApiError, Result, store::{ImageFormat, parse_image_identity}};
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::{
    fs, io::{self, Read},
    path::{Path, PathBuf},
};

pub(super) const STAGING: &str = "import-staging";
pub(super) const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
const SNAPSHOT_SUFFIX: &str = ".snapshot";

/// Resolves the staging directory, creating it when the core is the one
/// staging bytes.
///
/// The desktop picker normally creates this directory before it hands a file
/// over. A PDF fetched from an address is the one case where the core writes a
/// staged copy itself, and the file handoff that extracts its pages reads from
/// exactly this directory.
pub(super) fn staging_dir(assets: &Path) -> Result<PathBuf> {
    let directory = assets.with_file_name(STAGING);
    match fs::symlink_metadata(&directory) {
        Ok(_) => {}
        Err(_) => {
            fs::DirBuilder::new()
                .create(&directory)
                .map_err(|_| file_error())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&directory, fs::Permissions::from_mode(0o700));
            }
        }
    }
    managed_dir(&directory).map_err(|_| file_error())
}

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

    pub(super) fn image_format(&self) -> Option<ImageFormat> {
        self.filename.rsplit_once('.').and_then(|(_, extension)| ImageFormat::from_extension(extension))
    }

    pub(super) fn is_epub(&self) -> bool {
        self.filename.ends_with(".epub")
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

impl Snapshot {
    /// The isolated desktop decoder reports the digest of the bytes it
    /// actually opened. An intervening file change cannot attach the previous
    /// OCR result to a different image.
    pub(super) fn verify_image(&self, format: ImageFormat, decoded_digest: &str) -> Result<()> {
        if self.digest != decoded_digest {
            return Err(ApiError::validation("图片副本在解析后已改变，请重新选择"));
        }
        let bytes = read_bounded(&self.path, MAX_FILE_BYTES)?;
        if format!("{:x}", Sha256::digest(&bytes)) != self.digest {
            return Err(ApiError::validation("图片副本在校验时已改变，请重新选择"));
        }
        validate_image(format, &bytes)
    }
}

pub(crate) struct VerifiedImage {
    pub(crate) bytes: Vec<u8>,
    pub(crate) mime_type: &'static str,
    pub(crate) source_id: String,
    pub(crate) title: String,
    pub(crate) digest: String,
    pub(crate) version_id: Option<String>,
}

fn bad_image() -> ApiError {
    ApiError::validation("图片原件缺失、损坏或格式与记录不一致，请重新导入")
}

/// Resolves the one regular file owned by a verified image row. Its caller
/// checks the digest of the actual bytes it will use or put into a backup.
pub(crate) fn image_original_path(
    assets: &Path,
    source_id: &str,
    format: ImageFormat,
) -> Result<PathBuf> {
    if !uuid::Uuid::parse_str(source_id).is_ok_and(|uuid| uuid.to_string() == source_id) {
        return Err(bad_image());
    }
    let directory = managed_dir(assets).map_err(|_| bad_image())?;
    let mut original = None;
    for extension in format.extensions() {
        let file = directory.join(format!("{source_id}.{extension}"));
        match fs::symlink_metadata(&file) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Ok(metadata) if metadata.file_type().is_file()
                && (1..=MAX_FILE_BYTES).contains(&metadata.len())
                && file.canonicalize().ok().as_ref() == Some(&file)
                && original.is_none() => { original = Some(file); }
            _ => return Err(bad_image()),
        }
    }
    original.ok_or_else(bad_image)
}

pub(crate) fn verified_image(
    db: &Connection,
    assets: &Path,
    notebook_id: &str,
    source_id: &str,
    max_bytes: u64,
) -> Result<Option<VerifiedImage>> {
    let row: Option<(String, String, Option<String>)> = db.query_row(
        "SELECT s.title,s.identity_key,s.version_id FROM sources s
         JOIN notebook_sources ns ON ns.source_id=s.id
         WHERE ns.notebook_id=?1 AND s.id=?2 AND s.kind='document' AND s.status='ready'",
        [notebook_id, source_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional()?;
    let Some((title, key, version_id)) = row else { return Ok(None); };
    let Some((format, digest)) = parse_image_identity(&key) else { return Ok(None); };
    let file = image_original_path(assets, source_id, format)?;
    let bytes = read_bounded(&file, max_bytes.min(MAX_FILE_BYTES))?;
    if format!("{:x}", Sha256::digest(&bytes)) != digest {
        return Err(bad_image());
    }
    validate_image(format, &bytes)?;
    Ok(Some(VerifiedImage {
        bytes,
        mime_type: format.mime_type(),
        source_id: source_id.to_owned(),
        title,
        digest: digest.to_owned(),
        version_id,
    }))
}

fn read_bounded(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let metadata = fs::symlink_metadata(path).map_err(|_| bad_image())?;
    if !metadata.file_type().is_file() || metadata.len() == 0 {
        return Err(bad_image());
    }
    if metadata.len() > limit {
        return Err(ApiError::validation("图片原件超过允许大小，请缩小后重试"));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    fs::File::open(path).map_err(|_| bad_image())?.take(limit + 1)
        .read_to_end(&mut bytes).map_err(|_| bad_image())?;
    if bytes.len() as u64 != metadata.len() {
        return Err(bad_image());
    }
    Ok(bytes)
}

fn validate_image(format: ImageFormat, bytes: &[u8]) -> Result<()> {
    // The utility process is responsible for decoding pixels. The core also
    // checks the container and its declared dimensions before binding bytes.
    let (width, height) = match format {
        ImageFormat::Png => png_dimensions(bytes),
        ImageFormat::Jpeg => jpeg_dimensions(bytes),
    }.ok_or_else(bad_image)?;
    if width == 0 || height == 0 || width.max(height) > 12_000
        || u64::from(width) * u64::from(height) > 20_000_000
    {
        return Err(ApiError::validation("图片尺寸无效或超过允许上限"));
    }
    Ok(())
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut chunks = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n")?;
    let mut dimensions = None;
    let mut has_data = false;
    loop {
        let length = u32::from_be_bytes(chunks.get(..4)?.try_into().ok()?) as usize;
        let name = chunks.get(4..8)?;
        let data_end = length.checked_add(8)?;
        let chunk_end = data_end.checked_add(4)?;
        let data = chunks.get(8..data_end)?;
        let rest = chunks.get(chunk_end..)?;
        match name {
            b"IHDR" if dimensions.is_none() && length == 13 => {
                let width = u32::from_be_bytes(data[..4].try_into().ok()?);
                let height = u32::from_be_bytes(data[4..8].try_into().ok()?);
                let valid_depth = match data[9] {
                    0 => matches!(data[8], 1 | 2 | 4 | 8 | 16),
                    3 => matches!(data[8], 1 | 2 | 4 | 8),
                    2 | 4 | 6 => matches!(data[8], 8 | 16),
                    _ => false,
                };
                if !valid_depth || data[10] != 0 || data[11] != 0 || data[12] > 1 {
                    return None;
                }
                dimensions = Some((width, height));
            }
            b"IHDR" => return None,
            b"IDAT" if dimensions.is_some() => has_data |= !data.is_empty(),
            b"IEND" if length == 0 && has_data && rest.is_empty() => return dimensions,
            b"IEND" => return None,
            _ if dimensions.is_none() => return None,
            _ => {}
        }
        chunks = rest;
    }
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut segments = bytes.strip_prefix(b"\xff\xd8")?;
    let mut dimensions = None;
    loop {
        segments = segments.strip_prefix(b"\xff")?;
        while let Some(rest) = segments.strip_prefix(b"\xff") { segments = rest; }
        let (&marker, body) = segments.split_first()?;
        if matches!(marker, 0 | 0xd0..=0xd9) { return None; }
        let length = u16::from_be_bytes(body.get(..2)?.try_into().ok()?) as usize;
        let data = body.get(2..length)?;
        segments = body.get(length..)?;
        match marker {
            0xc0..=0xcf if !matches!(marker, 0xc4 | 0xc8 | 0xcc) => {
                let height = u16::from_be_bytes(data.get(1..3)?.try_into().ok()?) as u32;
                let width = u16::from_be_bytes(data.get(3..5)?.try_into().ok()?) as u32;
                if dimensions.is_some() { return None; }
                dimensions = Some((width, height));
            }
            0xda => {
                return if segments.windows(2).any(|pair| pair == b"\xff\xd9") { dimensions } else { None };
            }
            _ => {}
        }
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
/// Every name this module can put into the workspace, in the shape
/// `workspace_backup` has to answer for.
///
/// The two modules cannot read each other's literals, so the backup module is
/// asked about each of these by `workspace_backup::check_written`, which the
/// tests below call: a name added here fails that test until the backup learns
/// it, and the backup cannot quietly grow a rule this module does not write.
/// The three names are built from `STAGING`, `SNAPSHOT_SUFFIX` and
/// `original_extensions`, so the declaration moves with them.
///
/// The hashed copy is declared as left behind on purpose, and the reason is the
/// property `reconcile` states: an interrupted import's copy is never referenced
/// by a committed row and is deleted the next time the workspace opens, while its
/// bytes are the staged original's — which a backup carries.
#[cfg(test)]
pub(crate) fn workspace_names() -> Vec<crate::workspace_backup::Written> {
    use crate::workspace_backup::Written;
    let id = "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";
    let mut names = Vec::new();
    for extension in original_extensions() {
        names.push(Written::carried(
            "source_imports::staged original",
            format!("{STAGING}/{id}.{extension}"),
            "the bytes the person picked, kept until the import publishes them; a retry and a restore both read this file",
        ));
        names.push(Written::carried(
            "source_imports::published original",
            format!("assets/{id}.{extension}"),
            "the managed copy every later read of the source goes to, and what a PDF's identity digest is taken of",
        ));
        names.push(Written::left_behind(
            "source_imports::hashed copy",
            format!("{STAGING}/{id}.{extension}{SNAPSHOT_SUFFIX}"),
            "an interrupted import's private copy of the staged original: no committed row references it, its bytes are the staged file's own, and reconcile deletes it the next time the workspace opens",
        ));
    }
    names
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The guard: every name this module declares is one the backup answers for —
    /// carried within a ceiling, or left behind with a stated reason.
    #[test]
    fn every_name_an_import_writes_is_one_the_backup_answers_for() {
        crate::workspace_backup::check_written(&workspace_names());
    }

    fn carried_files(bundle: &std::path::Path) -> Vec<String> {
        let mut archive = zip::ZipArchive::new(std::fs::File::open(bundle).unwrap()).unwrap();
        let manifest: serde_json::Value =
            serde_json::from_reader(archive.by_name("manifest.json").unwrap()).unwrap();
        manifest["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|name| name.as_str().unwrap().to_owned())
            .collect()
    }

    fn left_behind(bundle: &std::path::Path) -> Vec<(String, String)> {
        let mut archive = zip::ZipArchive::new(std::fs::File::open(bundle).unwrap()).unwrap();
        let manifest: serde_json::Value =
            serde_json::from_reader(archive.by_name("manifest.json").unwrap()).unwrap();
        manifest["left_behind"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(name, reason)| (name.clone(), reason.as_str().unwrap().to_owned()))
            .collect()
    }

    /// A workspace with one committed source, so a published original is one the
    /// database describes. Returns the workspace root, its `assets`, and the id
    /// the source owns — which is the id the staged name has to carry.
    fn workspace() -> (tempfile::TempDir, PathBuf, PathBuf, String) {
        let area = tempfile::tempdir().unwrap();
        let root = area.path().join("workspace");
        let assets = root.join("assets");
        fs::create_dir_all(&assets).unwrap();
        let mut db = Connection::open(root.join("notebook.sqlite3")).unwrap();
        crate::store::initialize(&db).unwrap();
        let notebook =
            crate::store::create_notebook(&db, "导入工作区", "导入之后仍可备份").unwrap();
        let notebook_id = notebook["id"].as_str().unwrap().to_owned();
        let source = crate::store::insert_source(
            &mut db,
            &notebook_id,
            "已导入的 PDF",
            "pdf",
            vec![crate::store::Page {
                page: Some(1),
                text: "正文".into(),
            }],
            None,
        )
        .unwrap();
        let id = source["id"].as_str().unwrap().to_owned();
        (area, root, assets, id)
    }

    /// The sweep: drive the real writer of the copy an interrupted import leaves,
    /// then export the workspace for real. A killed process never runs the guard
    /// that would have removed the copy, and the workspace it left has to be one
    /// the person can still back up.
    #[test]
    fn a_workspace_an_interrupted_import_left_behind_can_be_backed_up() {
        let (area, root, assets, id) = workspace();
        let asset = Asset::parse(&format!("{id}.pdf")).unwrap();
        let staging = assets.with_file_name(STAGING);
        let staged = staging.join(&asset.filename);
        fs::create_dir_all(&staging).unwrap();
        fs::write(&staged, b"%PDF-1.7\npicked bytes").unwrap();
        let snapshot = asset.snapshot(&assets).unwrap();
        assert!(
            snapshot.path.is_file(),
            "the private copy is on disk while an import runs"
        );
        // `Snapshot` removes its copy when it drops; a killed process never gets
        // there, so the copy stays and no row ever described it.
        std::mem::forget(snapshot);

        let bundle = area.path().join("中断的导入.onworkspace");
        crate::workspace_backup::export(&root, &bundle)
            .expect("a leftover import copy must not stop a backup");
        let carried = carried_files(&bundle);
        assert!(
            carried.contains(&format!("{STAGING}/{id}.pdf")),
            "the staged original is the file a retry reads: {carried:?}"
        );
        assert!(
            !carried.iter().any(|name| name.ends_with(SNAPSHOT_SUFFIX)),
            "the private copy is never carried: {carried:?}"
        );
        let dropped = left_behind(&bundle);
        assert!(
            dropped
                .iter()
                .any(|(name, reason)| name.ends_with(SNAPSHOT_SUFFIX) && !reason.trim().is_empty()),
            "the backup has to say in the manifest why the copy can be left out: {dropped:?}"
        );
    }

    /// The other end of the same flow: an import that finishes publishes the
    /// managed original and forgets its staging copy. The published file is the
    /// one every later read goes to, so a backup has to carry it — and nothing is
    /// left behind, because there is no interruption to leave it.
    #[test]
    fn a_workspace_an_import_published_into_can_be_backed_up() {
        let (area, root, assets, id) = workspace();
        let asset = Asset::parse(&format!("{id}.pdf")).unwrap();
        let staging = assets.with_file_name(STAGING);
        let staged = staging.join(&asset.filename);
        fs::create_dir_all(&staging).unwrap();
        fs::write(&staged, b"%PDF-1.7\npicked bytes").unwrap();
        let snapshot = asset.snapshot(&assets).unwrap();
        asset.publish(&assets, &snapshot).unwrap().commit();
        asset.forget(&assets);
        drop(snapshot);

        let bundle = area.path().join("已发布.onworkspace");
        crate::workspace_backup::export(&root, &bundle)
            .expect("a workspace an import published into must be backable-up");
        let carried = carried_files(&bundle);
        assert!(
            carried.contains(&format!("assets/{id}.pdf")),
            "the managed original a committed row points at has to be carried: {carried:?}"
        );
        assert!(
            !staged.exists(),
            "a finished import takes its staging copy away, which is why nothing is left behind"
        );
        assert!(left_behind(&bundle).is_empty(), "{:?}", left_behind(&bundle));
    }
}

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
