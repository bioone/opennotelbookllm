use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const DATABASE: &str = "notebook.sqlite3";
const MANIFEST: &str = "manifest.json";
const FORMAT: &str = "open-notebook-rust-workspace";
const MIB: u64 = 1024 * 1024;
const MAX_TOTAL: u64 = 128 * 1024 * MIB;
const MAX_ENTRIES: usize = 100_000;
const MAX_MANIFEST: u64 = 16 * MIB;

#[derive(Serialize, Deserialize)]
struct Manifest {
    format: String,
    version: u32,
    files: BTreeSet<String>,
}

fn file_limit(name: &str) -> Option<u64> {
    if name == DATABASE {
        return Some(MAX_TOTAL);
    }
    if name == "providers.secrets.json" {
        return Some(8 * MIB);
    }
    let (leaf, podcast) = if let Some(leaf) = name.strip_prefix("assets/podcasts/") {
        (leaf, true)
    } else {
        (
            name.strip_prefix("assets/")
                .or_else(|| name.strip_prefix("import-staging/"))?,
            false,
        )
    };
    let (id, extension) = leaf.split_once('.')?;
    if !uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id) {
        return None;
    }
    if podcast {
        (extension == "mp3").then_some(24 * MIB)
    } else {
        crate::source_imports::original_extensions()
            .any(|supported| supported == extension)
            .then_some(50 * MIB)
    }
}

fn regular_file(path: &Path) -> Result<fs::Metadata> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_file() || path.canonicalize()? != path {
        return Err("工作区备份只接受工作区内的普通文件。".into());
    }
    Ok(metadata)
}

fn collect(
    root: &Path,
    directory: &str,
    source_ids: Option<&BTreeSet<String>>,
    files: &mut BTreeSet<String>,
) -> Result<()> {
    let path = root.join(directory);
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Ok(metadata) if metadata.is_dir() && path.canonicalize()? == path => {}
        _ => return Err("工作区资料目录不可用。".into()),
    }
    for entry in fs::read_dir(path)? {
        let leaf = entry?.file_name();
        let leaf = leaf.to_str().ok_or("工作区文件名编码无效。")?;
        // Ignore filesystem metadata that does not belong to the workspace.
        if matches!(leaf, ".DS_Store" | "Thumbs.db" | "desktop.ini") {
            continue;
        }
        let name = format!("{directory}/{leaf}");
        if name == "assets/podcasts" {
            continue; // Select podcast audio by database reference.
        }
        if file_limit(&name).is_none() {
            return Err(format!("工作区资料目录含无法备份的文件：{name}").into());
        }
        if let Some(source_ids) = source_ids
            && !leaf.split_once('.').is_some_and(|(id, _)| source_ids.contains(id))
        {
            continue;
        }
        files.insert(name);
        if files.len() >= MAX_ENTRIES {
            return Err("工作区文件数量超过备份上限。".into());
        }
    }
    Ok(())
}

pub fn export(directory: &Path, archive: &Path) -> Result<()> {
    if !directory.is_absolute() || !archive.is_absolute() {
        return Err("工作区和备份必须使用绝对路径。".into());
    }
    let root = directory.canonicalize()?;
    let outside = archive.parent().ok_or("备份路径无效。")?.canonicalize()?;
    if outside.starts_with(&root) {
        return Err("请将备份保存到工作区目录之外。".into());
    }
    let database = root.join(DATABASE);
    regular_file(&database)?;
    let snapshot = tempfile::tempdir_in(&outside)?;
    let copy = snapshot.path().join(DATABASE);
    // VACUUM INTO includes committed WAL data and produces a standalone SQLite file.
    let db = Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.execute(
        "VACUUM INTO ?1",
        [copy.to_str().ok_or("备份路径编码无效。")?],
    )?;
    drop(db);

    let mut files = BTreeSet::from([DATABASE.to_owned()]);
    let snapshot_db = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    files.extend(validated_podcast_assets(&snapshot_db, &root)?);
    let source_ids = snapshot_db
        .prepare("SELECT id FROM sources")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<BTreeSet<_>>>()?;
    drop(snapshot_db);
    if root
        .join("providers.secrets.json")
        .symlink_metadata()
        .is_ok()
    {
        files.insert("providers.secrets.json".into());
    }
    collect(&root, "assets", Some(&source_ids), &mut files)?;
    collect(&root, "import-staging", None, &mut files)?;
    if files.len() >= MAX_ENTRIES {
        return Err("工作区文件数量超过备份上限。".into());
    }
    let manifest = Manifest {
        format: FORMAT.into(),
        version: 1,
        files,
    };
    let mut output = tempfile::NamedTempFile::new_in(&outside)?;
    let mut writer = ZipWriter::new(output.as_file_mut());
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    writer.start_file(MANIFEST, options)?;
    writer.write_all(&serde_json::to_vec(&manifest)?)?;
    let mut total = 0u64;
    for name in &manifest.files {
        let source = if name == DATABASE {
            copy.clone()
        } else {
            root.join(name)
        };
        let length = regular_file(&source)?.len();
        total = total
            .checked_add(length)
            .ok_or("工作区备份超过大小上限。")?;
        if length > file_limit(name).unwrap_or(0) || total > MAX_TOTAL {
            return Err("工作区备份超过大小上限。".into());
        }
        writer.start_file(name, options.large_file(length >= u32::MAX as u64))?;
        let written = io::copy(&mut File::open(&source)?.take(length + 1), &mut writer)?;
        if written != length {
            return Err("备份期间工作区文件发生变化，请重试。".into());
        }
    }
    writer.finish()?.sync_all()?;
    output.persist(outside.join(archive.file_name().ok_or("备份路径无效。")?))?;
    Ok(())
}

pub fn unpack(archive: &Path, stage: &Path) -> Result<()> {
    if !archive.is_absolute() || !stage.is_absolute() || stage.read_dir()?.next().is_some() {
        return Err("恢复需要空的暂存目录和绝对路径。".into());
    }
    let canonical = stage.canonicalize()?;
    if !fs::symlink_metadata(stage)?.is_dir() {
        return Err("恢复暂存目录无效。".into());
    }
    let mut zip = ZipArchive::new(File::open(archive)?)?;
    if zip.len() > MAX_ENTRIES + 1 {
        return Err("工作区备份文件数量超过上限。".into());
    }
    let manifest: Manifest = {
        let entry = zip.by_name(MANIFEST)?;
        if !entry.is_file()
            || entry.compression() != CompressionMethod::Stored
            || entry.size() > MAX_MANIFEST
        {
            return Err("工作区备份清单无效。".into());
        }
        serde_json::from_reader(entry.take(MAX_MANIFEST + 1))?
    };
    if manifest.format != FORMAT
        || manifest.version != 1
        || !manifest.files.contains(DATABASE)
        || zip.len() != manifest.files.len() + 1
    {
        return Err("工作区备份格式不受支持，或有文件缺失。".into());
    }
    let mut restored = BTreeSet::new();
    let mut total = 0u64;
    for index in 0..zip.len() {
        let entry = zip.by_index(index)?;
        let name = entry.name()?.into_owned();
        if name == MANIFEST {
            continue;
        }
        let limit = file_limit(&name).ok_or("工作区备份含未经支持的路径。")?;
        let length = entry.size();
        total = total
            .checked_add(length)
            .ok_or("工作区备份超过大小上限。")?;
        if !entry.is_file()
            || entry.compression() != CompressionMethod::Stored
            || length > limit
            || total > MAX_TOTAL
            || !manifest.files.contains(&name)
            || !restored.insert(name.clone())
        {
            return Err("工作区备份包含无效文件或重复条目。".into());
        }
        let path = canonical.join(&name);
        fs::create_dir_all(path.parent().ok_or("工作区备份路径无效。")?)?;
        let mut output = File::create_new(&path)?;
        if io::copy(&mut entry.take(length + 1), &mut output)? != length {
            return Err("工作区备份文件不完整。".into());
        }
        output.sync_all()?;
    }
    if restored != manifest.files {
        return Err("工作区备份有文件缺失。".into());
    }
    validate_staged_database(&canonical)
}

fn validate_staged_database(stage: &Path) -> Result<()> {
    let path: PathBuf = stage.join(DATABASE);
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.execute_batch("PRAGMA trusted_schema=OFF;")?;
    let status: String = db.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
    let version: i64 = db.query_row("SELECT version FROM schema_meta", [], |row| row.get(0))?;
    if status != "ok" || version < 1 {
        return Err("工作区数据库校验失败。".into());
    }
    crate::store::initialize(&db)?;
    validated_podcast_assets(&db, stage)?;
    Ok(())
}

fn validated_podcast_assets(db: &Connection, stage: &Path) -> Result<BTreeSet<String>> {
    let mut episodes =
        db.prepare("SELECT id, audio_name FROM podcast_episodes WHERE audio_name <> ''")?;
    let mut files = BTreeSet::new();
    for entry in episodes.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })? {
        let (id, file) = entry?;
        let path = format!("assets/podcasts/{file}");
        if file != format!("{id}.mp3") || file_limit(&path).is_none() || !stage.join(&path).is_file()
        {
            return Err("工作区备份缺少已保存的播客音频。".into());
        }
        files.insert(path);
    }
    Ok(files)
}
