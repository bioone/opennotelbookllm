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
/// Render products, one directory per render the database knows about. Like
/// `assets/podcasts` this is a container inside `assets`, so the flat scan never
/// walks into it: what a backup carries from it is decided by the render's own
/// database row rather than by whatever the directory happens to hold.
const RENDER_ROOT: &str = "assets/videos";
/// The scratch area the desktop stages narration audio in, beside the render
/// directories. Nothing in the database points at it, and its keys are the bare
/// `uuid.wav` / `uuid.mp3` names the desktop wrote.
const NARRATION_STAGING: &str = "assets/videos/narration-staging";
/// The per-scene clips and the join list handed to the encoder.
const CLIP_DIR: &str = "clips";
const CLIP_LIST: &str = "concat.txt";
const RENDER_PACKAGE: &str = "storyboard.pkg";
const RENDER_SIDECAR: &str = "final.vtt";
const RENDER_RECORD: &str = "encode.json";
const RENDER_FILM: &str = "final.mp4";
/// Mirrors `video::NARRATION_EXTENSIONS` and `video::MAX_NARRATION_BYTES`: a
/// scene's copy holds the same bytes the core accepted as a narration key, so a
/// copy can never be bigger than what it was copied from.
const NARRATION_EXTENSIONS: [&str; 2] = ["wav", "mp3"];
const MAX_NARRATION_COPY: u64 = 50 * MIB;
/// One encoded picture file. `video::` draws a solid colour with a caption at
/// 1280x720 crf 20 and adds a 128 kbps audio track, so one scene's clip should
/// stay well inside this and 64 MiB is also half of `MAX_TOTAL`. The number is a
/// sizing decision rather than a measurement: no long render was measured to
/// choose it, and a render that does not fit the total is refused loudly rather
/// than trimmed.
const MAX_RENDER_FILM: u64 = 64 * MIB;
/// Packages, sidecars and records: caption text in a container, bounded by the
/// per-scene limits `video::check_line` enforces (1 000 characters of narration
/// and 2 000 of subtitle for each scene).
const MAX_RENDER_TEXT: u64 = 8 * MIB;

#[derive(Serialize, Deserialize)]
struct Manifest {
    format: String,
    version: u32,
    files: BTreeSet<String>,
}

/// A canonical lowercase UUID: the only shape this application gives a
/// directory it created itself.
fn canonical_uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok_and(|uuid| uuid.to_string() == value)
}

/// A scene position the way `video::` writes it: decimal digits, nothing else.
fn decimal(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())
}

/// `scene-<position>.pkg`: one scene's own package, which is what
/// `video_scenes.segment_sha256` describes.
fn scene_package(leaf: &str) -> bool {
    leaf.strip_prefix("scene-")
        .and_then(|rest| rest.strip_suffix(".pkg"))
        .is_some_and(decimal)
}

/// `caption-<position>.txt`: the text handed to the encoder's drawtext filter
/// and deleted again when a run finishes. A run that was killed leaves them
/// behind, so they are carried here: nothing this module writes is allowed to
/// stop a backup, and nothing is dropped in silence either.
fn caption_text(leaf: &str) -> bool {
    leaf.strip_prefix("caption-")
        .and_then(|rest| rest.strip_suffix(".txt"))
        .is_some_and(decimal)
}

/// `narration-<position>.wav` / `.mp3`: the copy kept beside a scene's segment,
/// and the bytes every later read measures that scene's duration from.
fn narration_copy_limit(leaf: &str) -> Option<u64> {
    let (position, extension) = leaf.strip_prefix("narration-")?.split_once('.')?;
    (decimal(position) && NARRATION_EXTENSIONS.contains(&extension)).then_some(MAX_NARRATION_COPY)
}

/// `clips/scene-<position>-<key>.mp4`, plus the join list beside them. The key
/// is the first 16 hexadecimal characters of the digest of the clip's inputs
/// (`video::clip_key`), lowercase, which is what makes a clip's name a claim
/// about its bytes instead of a label.
fn clip_limit(leaf: &str) -> Option<u64> {
    if leaf == CLIP_LIST {
        return Some(MAX_RENDER_TEXT);
    }
    let (position, rest) = leaf.strip_prefix("scene-")?.split_once('-')?;
    let key = rest.strip_suffix(".mp4")?;
    let hexadecimal = key
        .bytes()
        .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'));
    (decimal(position) && key.len() == 16 && hexadecimal).then_some(MAX_RENDER_FILM)
}

/// The desktop's narration keys. They are the person's own recording, so they
/// are carried by their key shape the way `import-staging` is, and a name that
/// is not a bare `uuid.wav` / `uuid.mp3` is refused rather than guessed at.
fn narration_staging_limit(name: &str) -> Option<u64> {
    let leaf = name.strip_prefix(NARRATION_STAGING)?.strip_prefix('/')?;
    let (id, extension) = leaf.split_once('.')?;
    (canonical_uuid(id) && NARRATION_EXTENSIONS.contains(&extension)).then_some(MAX_NARRATION_COPY)
}

/// `assets/videos/<render id>/<leaf>`, plus the files under `clips/`. Only a
/// render id this application could have created is looked at, and only the
/// leaves `video::` writes are admitted: a render directory is a whitelist of
/// its own, not a hole in this one.
fn render_limit(name: &str) -> Option<u64> {
    let (render, leaf) = name
        .strip_prefix(RENDER_ROOT)?
        .strip_prefix('/')?
        .split_once('/')?;
    if !canonical_uuid(render) {
        return None;
    }
    if let Some(leaf) = leaf.strip_prefix("clips/") {
        return clip_limit(leaf);
    }
    match leaf {
        RENDER_FILM => Some(MAX_RENDER_FILM),
        RENDER_PACKAGE | RENDER_SIDECAR | RENDER_RECORD | "final.srt" => Some(MAX_RENDER_TEXT),
        leaf if scene_package(leaf) || caption_text(leaf) => Some(MAX_RENDER_TEXT),
        leaf => narration_copy_limit(leaf),
    }
}

fn file_limit(name: &str) -> Option<u64> {
    if name == DATABASE {
        return Some(MAX_TOTAL);
    }
    if name == "providers.secrets.json" {
        return Some(8 * MIB);
    }
    // Both are containers one level below the flat `assets/<uuid>.<ext>` shape,
    // so their own rules are matched before it.
    if let Some(limit) = narration_staging_limit(name).or_else(|| render_limit(name)) {
        return Some(limit);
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
    if !canonical_uuid(id) {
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
        // Containers inside `assets`: their contents are selected by database
        // reference instead of by this flat scan.
        if matches!(name.as_str(), "assets/podcasts" | RENDER_ROOT) {
            continue;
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

/// Collects the files one render directory holds, under its workspace-relative
/// `directory`. Only the leaves `video::` writes are admitted; anything else
/// stops the export, which is what keeps this from becoming a second, wider
/// whitelist.
fn collect_render_directory(
    root: &Path,
    directory: &str,
    files: &mut BTreeSet<String>,
) -> Result<()> {
    let path = root.join(directory);
    for entry in fs::read_dir(&path)? {
        let entry = entry?;
        let leaf = entry.file_name();
        let leaf = leaf.to_str().ok_or("工作区文件名编码无效。")?;
        if leaf == CLIP_DIR && entry.file_type()?.is_dir() {
            let clips = format!("{directory}/{CLIP_DIR}");
            for entry in fs::read_dir(path.join(CLIP_DIR))? {
                let entry = entry?;
                let leaf = entry.file_name();
                let leaf = leaf.to_str().ok_or("工作区文件名编码无效。")?;
                collect_render_leaf(&entry, leaf, &clips, files)?;
            }
            continue;
        }
        collect_render_leaf(&entry, leaf, directory, files)?;
    }
    Ok(())
}

fn collect_render_leaf(
    entry: &fs::DirEntry,
    leaf: &str,
    directory: &str,
    files: &mut BTreeSet<String>,
) -> Result<()> {
    let name = format!("{directory}/{leaf}");
    if !entry.file_type()?.is_file() || file_limit(&name).is_none() {
        return Err(format!("工作区资料目录含无法备份的文件：{name}").into());
    }
    files.insert(name);
    Ok(())
}

/// The artifacts the database says one render owns, plus everything else its
/// directory holds. Used on both sides of a backup, the way the podcast audio
/// is: an export cannot produce a backup that a restore would refuse, and a
/// restore of a backup whose database references a file that is not in it is
/// refused rather than accepted quietly.
///
/// What has to be there is what the database describes — the render directory
/// and the storyboard package `video_renders.final_sha256` is the digest of,
/// one package for every `video_scenes` row, the caption sidecar and the
/// encoder's record that every publish writes — plus `final.mp4` when the
/// render's own record claims a film was produced.
fn validated_render_assets(db: &Connection, root: &Path) -> Result<BTreeSet<String>> {
    let mut renders = db.prepare("SELECT id FROM video_renders")?;
    let ids = renders
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(renders);
    let mut files = BTreeSet::new();
    for render in ids {
        let directory = format!("{RENDER_ROOT}/{render}");
        let path = root.join(&directory);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_dir() && path.canonicalize()? == path => {}
            _ => return Err(format!("工作区备份缺少已保存的渲染产物：{directory}").into()),
        }
        let mut required = [RENDER_PACKAGE, RENDER_SIDECAR, RENDER_RECORD]
            .iter()
            .map(|leaf| format!("{directory}/{leaf}"))
            .collect::<Vec<_>>();
        let mut scenes = db.prepare("SELECT position FROM video_scenes WHERE render_id=?1")?;
        for position in scenes.query_map([&render], |row| row.get::<_, i64>(0))? {
            required.push(format!("{directory}/scene-{}.pkg", position?));
        }
        drop(scenes);
        // `video::encode_video` deletes `final.mp4` whenever the encoder did not
        // produce one, so a record that says it did is a claim the file has to
        // still answer.
        if render_produced(&path) {
            required.push(format!("{directory}/{RENDER_FILM}"));
        }
        for name in required {
            if regular_file(&root.join(&name)).is_err() {
                return Err(format!("工作区备份缺少已保存的渲染产物：{name}").into());
            }
            files.insert(name);
        }
        collect_render_directory(root, &directory, &mut files)?;
    }
    Ok(files)
}

/// Whether the render's own record claims a film was produced. A record that
/// cannot be read makes no claim: it is carried as a file, never interpreted.
fn render_produced(directory: &Path) -> bool {
    fs::read_to_string(directory.join(RENDER_RECORD))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .is_some_and(|record| record["produced"] == true)
}

/// The narration keys the desktop staged and has not tied to a scene yet.
/// Nothing in the database points at them, so no row can say whether they are
/// still wanted; they are the person's own recording and are carried by their
/// key shape, the way the import staging area is.
fn collect_narration_staging(root: &Path, files: &mut BTreeSet<String>) -> Result<()> {
    let entries = match fs::read_dir(root.join(NARRATION_STAGING)) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        entries => entries?,
    };
    for entry in entries {
        let entry = entry?;
        let leaf = entry.file_name();
        let leaf = leaf.to_str().ok_or("工作区文件名编码无效。")?;
        collect_render_leaf(&entry, leaf, NARRATION_STAGING, files)?;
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
    files.extend(validated_render_assets(&snapshot_db, &root)?);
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
    collect_narration_staging(&root, &mut files)?;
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
    validated_render_assets(&db, stage)?;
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

#[cfg(test)]
mod tests {
    use super::*;

    /// A canonical render id: the only name `video::` creates a render
    /// directory under.
    const RENDER: &str = "assets/videos/2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";

    /// The ceilings are written out rather than read from the constants: a test
    /// that reads the constant it is checking cannot notice a change to it.
    #[test]
    fn a_render_directory_admits_exactly_the_files_video_writes() {
        assert_eq!(
            file_limit(&format!("{RENDER}/final.mp4")),
            Some(64 * MIB),
            "the encoded film"
        );
        assert_eq!(file_limit(&format!("{RENDER}/storyboard.pkg")), Some(8 * MIB));
        assert_eq!(file_limit(&format!("{RENDER}/final.vtt")), Some(8 * MIB));
        assert_eq!(file_limit(&format!("{RENDER}/final.srt")), Some(8 * MIB));
        assert_eq!(file_limit(&format!("{RENDER}/encode.json")), Some(8 * MIB));
        assert_eq!(file_limit(&format!("{RENDER}/scene-7.pkg")), Some(8 * MIB));
        assert_eq!(file_limit(&format!("{RENDER}/caption-7.txt")), Some(8 * MIB));
        assert_eq!(
            file_limit(&format!("{RENDER}/narration-7.wav")),
            Some(50 * MIB),
            "the copy a scene's measured timeline is read from"
        );
        assert_eq!(file_limit(&format!("{RENDER}/narration-7.mp3")), Some(50 * MIB));
        assert_eq!(
            file_limit(&format!("{RENDER}/clips/scene-1-0123456789abcdef.mp4")),
            Some(64 * MIB)
        );
        assert_eq!(file_limit(&format!("{RENDER}/clips/concat.txt")), Some(8 * MIB));
    }

    /// The whitelist stays narrow: a name `video::` never writes is refused, and
    /// so is a render id that is not one this application could have created.
    #[test]
    fn a_name_video_never_writes_is_refused() {
        for name in [
            format!("{RENDER}/notes.txt"),
            format!("{RENDER}/final.mp4.bak"),
            // The layout before `storyboard.pkg` existed named the segments
            // `.mp4`; it is not supported here, and refusing it is loud.
            format!("{RENDER}/scene-1.mp4"),
            format!("{RENDER}/narration-1.ogg"),
            format!("{RENDER}/clips/scene-1-0123456789ABCDEF.mp4"),
            format!("{RENDER}/clips/scene-1-0123456789abcde.mp4"),
            format!("{RENDER}/clips/scene-1-0123456789abcdef.mp3"),
            format!("{RENDER}/clips/scene-0123456789abcdef.mp4"),
            "assets/videos/clips/scene-1-0123456789abcdef.mp4".to_owned(),
            "assets/videos/final.mp4".to_owned(),
            "assets/videos/not-a-render-id/final.mp4".to_owned(),
            "assets/videos/2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7/FINAL.MP4".to_owned(),
        ] {
            assert_eq!(file_limit(&name), None, "{name} must not enter a backup");
        }
    }

    /// The desktop stages narration audio as a bare `uuid.wav` / `uuid.mp3` key.
    /// It is carried by that key shape, the way `import-staging` is, because
    /// nothing in the database points at it.
    #[test]
    fn the_staging_key_shape_is_a_bare_uuid_and_an_extension_video_accepts() {
        let key = "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";
        for extension in ["wav", "mp3"] {
            assert_eq!(
                file_limit(&format!("assets/videos/narration-staging/{key}.{extension}")),
                Some(50 * MIB)
            );
        }
        for name in [
            format!("assets/videos/narration-staging/{}.wav", key.to_uppercase()),
            format!("assets/videos/narration-staging/{key}.WAV"),
            format!("assets/videos/narration-staging/{key}.ogg"),
            format!("assets/videos/narration-staging/first.wav"),
            format!("assets/videos/narration-staging/{key}.wav.snapshot"),
            "assets/videos/narration-staging/subdirectory/key.wav".to_owned(),
        ] {
            assert_eq!(file_limit(&name), None, "{name} must not enter a backup");
        }
    }

    /// The rules that were already there keep their meaning.
    #[test]
    fn the_rules_that_came_before_are_unchanged() {
        let id = "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";
        assert_eq!(file_limit(DATABASE), Some(MAX_TOTAL));
        assert_eq!(file_limit("providers.secrets.json"), Some(8 * MIB));
        assert_eq!(file_limit(&format!("assets/{id}.pdf")), Some(50 * MIB));
        assert_eq!(file_limit(&format!("import-staging/{id}.docx")), Some(50 * MIB));
        assert_eq!(file_limit(&format!("assets/podcasts/{id}.mp3")), Some(24 * MIB));
        assert_eq!(file_limit(&format!("assets/podcasts/{id}.wav")), None);
        // The containers themselves are never files in a backup: their contents
        // are selected by database reference.
        assert_eq!(file_limit("assets/videos"), None);
        assert_eq!(file_limit("assets/podcasts"), None);
    }
}
