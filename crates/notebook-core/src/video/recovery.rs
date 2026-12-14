//! A short, durable intent bridges the two filesystem renames and SQLite COMMIT.
//! A committed render clears its intent in the same transaction. On restart,
//! inspect only database-declared temporary siblings, never a directory glob.
use super::*;
use rusqlite::Connection;
use std::{fs, io};

const PREFIX: &str = "video.pending.v1:";

#[derive(serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Intent {
    area: String,
    old_sha: Option<String>,
    old_tree: Option<String>,
    next_tree: String,
}

fn invalid() -> io::Error {
    io::Error::other("unrecognized render recovery path or digest")
}

fn regular(path: &FsPath, dir: bool) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    let name = path.file_name().ok_or_else(invalid)?;
    let expected = path
        .parent()
        .ok_or_else(invalid)?
        .canonicalize()?
        .join(name);
    if (if dir { !meta.is_dir() } else { !meta.is_file() })
        || meta.is_symlink()
        || path.canonicalize()? != expected
    {
        return Err(invalid());
    }
    Ok(())
}

fn file_hash(path: &FsPath) -> io::Result<String> {
    regular(path, false)?;
    let mut handle = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    io::copy(&mut handle, &mut hasher)?;
    Ok(format!("{:x}", hasher.finalize()))
}

fn collect(path: &FsPath, prefix: &str, rows: &mut Vec<(String, String)>) -> io::Result<()> {
    regular(path, true)?;
    for item in fs::read_dir(path)? {
        let entry = item?;
        let leaf = entry.file_name().into_string().map_err(|_| invalid())?;
        if prefix.is_empty() && leaf == CLIP_DIR {
            collect(&entry.path(), "clips/", rows)?;
        } else {
            rows.push((format!("{prefix}{leaf}"), file_hash(&entry.path())?));
        }
    }
    Ok(())
}

fn tree(path: &FsPath) -> io::Result<String> {
    let mut rows = Vec::new();
    collect(path, "", &mut rows)?;
    rows.sort_unstable();
    Ok(digest(
        &serde_json::to_vec(&rows).map_err(io::Error::other)?,
    ))
}

fn exists(path: &FsPath) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn db_sha(db: &Connection, render: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT final_sha256 FROM video_renders WHERE id=?1",
            [render],
            |row| row.get(0),
        )
        .optional()?)
}

impl Intent {
    pub(super) fn snapshot(staging: &FsPath, live: &FsPath, replace: bool) -> Result<Self> {
        let compute = || -> io::Result<Self> {
            let area = staging.parent().ok_or_else(invalid)?;
            regular(area, true)?;
            if replace != exists(live)? {
                return Err(invalid());
            }
            let old_tree = replace.then(|| tree(live)).transpose()?;
            let old_sha = replace
                .then(|| file_hash(&live.join("storyboard.pkg")))
                .transpose()?;
            Ok(Self {
                area: area
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or_else(invalid)?
                    .to_owned(),
                old_sha,
                old_tree,
                next_tree: tree(staging)?,
            })
        };
        compute().map_err(|_| ApiError::internal("无法核验待发布的视频版本，已保留原文件"))
    }

    pub(super) fn arm(&self, db: &Connection, render: &str) -> Result<()> {
        if db_sha(db, render)? != self.old_sha {
            return Err(crate::jobs::conflict("原视频已变化，拒绝覆盖"));
        }
        let changed = db.execute(
            "INSERT OR IGNORE INTO app_settings(key,value) VALUES(?1,?2)",
            params![format!("{PREFIX}{render}"), serde_json::to_string(self)?],
        )?;
        if changed != 1 {
            return Err(crate::jobs::conflict(
                "上一次视频换版尚未恢复，请重启后检查原文件",
            ));
        }
        Ok(())
    }

    fn restore(&self, assets: &FsPath, render: &str) -> io::Result<()> {
        let token = self.area.strip_prefix(".on-render-").ok_or_else(invalid)?;
        if token.len() != 24
            || !token.bytes().all(|b| b.is_ascii_alphanumeric())
            || self.old_sha.is_some() != self.old_tree.is_some()
        {
            return Err(invalid());
        }
        let area = assets.parent().ok_or_else(invalid)?.join(&self.area);
        let videos = assets.join(RENDER_DIR);
        for path in [assets, videos.as_path()] {
            if exists(path)? {
                regular(path, true)?;
            }
        }
        let live = videos.join(render);
        let has_live = exists(&live)?;
        let live_tree = has_live.then(|| tree(&live)).transpose()?;
        if live_tree == self.old_tree {
            // A crash before the first rename, or an ordinary RAII rollback.
            return Ok(());
        }
        regular(&area, true)?;
        let previous = area.join("previous");
        let prepared = area.join("prepared");
        if let (Some(sha), Some(expected)) = (&self.old_sha, &self.old_tree) {
            if tree(&previous)? != *expected || file_hash(&previous.join("storyboard.pkg"))? != *sha
            {
                return Err(invalid());
            }
        }
        if has_live {
            if live_tree.as_ref() != Some(&self.next_tree) || exists(&prepared)? {
                return Err(invalid());
            }
            // Quarantine the uncommitted version; never erase directory contents.
            super::render_files::rename_render(&live, &prepared)?;
        }
        if self.old_tree.is_some() {
            super::render_files::rename_render(&previous, &live)?;
        }
        Ok(())
    }
}

pub(super) fn clear(db: &Connection, render: &str) -> Result<()> {
    let changed = db.execute(
        "DELETE FROM app_settings WHERE key=?1",
        [format!("{PREFIX}{render}")],
    )?;
    if changed != 1 {
        return Err(crate::jobs::conflict("视频恢复记录已变化，未切换版本"));
    }
    Ok(())
}

pub(super) fn recover(db: &Connection, assets: &FsPath, render: &str) -> Result<()> {
    if !uuid::Uuid::parse_str(render).is_ok_and(|uuid| uuid.to_string() == render) {
        return Ok(());
    }
    let key = format!("{PREFIX}{render}");
    let Some(raw) = crate::store::get_setting(db, &key)? else {
        return Ok(());
    };
    let Ok(intent) = serde_json::from_str::<Intent>(&raw) else {
        return Ok(());
    };
    if db_sha(db, render)? == intent.old_sha && intent.restore(assets, render).is_ok() {
        clear(db, render)?;
    } else {
        eprintln!("video {render} requires manual recovery; preserved unverified paths");
    }
    Ok(())
}

pub(crate) fn recover_publications(db: &Connection, assets: &FsPath) -> Result<()> {
    // Serialize restart reconciliation with a still-running publisher. A stale
    // read must never move the files of a newly committed generation.
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    let keys = tx
        .prepare("SELECT key FROM app_settings WHERE key GLOB 'video.pending.v1:*'")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for key in keys {
        if let Some(render) = key.strip_prefix(PREFIX) {
            recover(&tx, assets, render)?;
        }
    }
    tx.commit()?;
    Ok(())
}
