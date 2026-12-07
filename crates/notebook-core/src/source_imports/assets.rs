//! Only the desktop file picker can stage files for imports. Stored references
//! are workspace-relative UUID + extension keys, never user file paths.
use crate::{ApiError, Result};
use rusqlite::Connection;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub(super) const STAGING: &str = "import-staging";
const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;

pub(crate) fn original_extensions() -> impl Iterator<Item = &'static str> {
    ["pdf", "txt", "md", "markdown", "vtt", "srt", "wav", "mp3", "png", "jpg", "jpeg"]
        .into_iter()
        .chain(notebook_doc_import::Format::EXTENSIONS.iter().copied())
}

fn file_error() -> ApiError {
    ApiError::validation("导入的本地副本不可用；请检查工作区权限或重新选择文件")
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

    pub(super) fn install(&self, assets: &Path) -> Result<Original> {
        let input = self.staged(assets)?;
        match fs::create_dir(assets) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(file_error()),
        }
        let target = managed_dir(assets)
            .map_err(|_| file_error())?
            .join(&self.filename);
        // Exclusive on both filesystems with and without support for hard links.
        if fs::hard_link(&input, &target).is_ok() {
            return Ok(Original(Some(target)));
        }
        let mut input = fs::File::open(input).map_err(|_| file_error())?;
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
