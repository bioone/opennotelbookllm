use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read, Write},
    path::Path,
};
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};
// The one place these names are written down. A render's directory holds them,
// so `video::` owns them and this module asks rather than keeping a second copy
// that could drift.
use crate::{
    podcast::timeline::{self, Timeline},
    video::{CLIP_DIR, CLIP_LIST, MAX_NARRATION_BYTES, NARRATION_EXTENSIONS, cinematic, shorts},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const DATABASE: &str = "notebook.sqlite3";
const MANIFEST: &str = "manifest.json";
const FORMAT: &str = "open-notebook-rust-workspace";
const MIB: u64 = 1024 * 1024;
const MAX_TOTAL: u64 = 128 * 1024 * MIB;
const MAX_ENTRIES: usize = 100_000;
const MAX_MANIFEST: u64 = 16 * MIB;
const PODCAST_AUDIO_LIMIT: u64 = timeline::MAX_AUDIO_BYTES as u64;
const SHORT_VIDEO_ROOT: &str = "assets/short-videos";
const SHORT_VIDEO_LIMIT: u64 = shorts::MAX_MEDIA_BYTES;
const CINEMATIC_ROOT: &str = "assets/cinematic-videos";
const CINEMATIC_LIMIT: u64 = cinematic::MAX_MEDIA_BYTES;
/// Render products, one directory per render the database knows about. Like
/// `assets/podcasts` this is a container inside `assets`, so the flat scan never
/// walks into it: what a backup carries from it is decided by the render's own
/// database row rather than by whatever the directory happens to hold.
const RENDER_ROOT: &str = "assets/videos";
/// The scratch area the desktop stages narration audio in, beside the render
/// directories. Nothing in the database points at it, and its keys are the bare
/// `uuid.wav` / `uuid.mp3` names the desktop wrote.
const NARRATION_STAGING: &str = "assets/videos/narration-staging";
/// The render leaves `video::` writes next to a scene. `CLIP_DIR`, `CLIP_LIST`,
/// `NARRATION_EXTENSIONS` and `MAX_NARRATION_BYTES` are imported from there: a
/// scene's narration copy holds the same bytes the core accepted as a narration
/// key, so a copy can never be bigger than what it was copied from, and the clip
/// directory and join list are names `video::` owns.
const RENDER_PACKAGE: &str = "storyboard.pkg";
const RENDER_SIDECAR: &str = "final.vtt";
const RENDER_RECORD: &str = "encode.json";
const RENDER_FILM: &str = "final.mp4";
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
    /// Files this application wrote into the workspace and deliberately did not
    /// carry, each with the reason it may be left out. A backup that drops
    /// something says so here rather than dropping it without a word, and a
    /// restore refuses a manifest that lists a drop without a reason.
    #[serde(default)]
    left_behind: BTreeMap<String, String>,
}

/// What a backup does with one workspace name.
#[derive(Debug, PartialEq, Eq)]
enum Disposition {
    /// Carried, with the ceiling the file is allowed to reach.
    Carried(u64),
    /// Written by this application, never referenced by a committed row, and
    /// left out of a backup on purpose. The reason is a fact a person can check,
    /// and `export` records it in the manifest instead of dropping the file
    /// silently.
    LeftBehind { reason: &'static str },
}

/// Why an interrupted import's private copy is not carried.
///
/// `source_imports::assets` states the property this reason rests on: the copy is
/// written while hashing a staged file, it is never referenced by a committed
/// row, and `reconcile` deletes it the next time the workspace opens. Its bytes
/// are the staged file's, and the writer removes that staged file only after the
/// transaction that publishes the original has committed — so whenever the copy
/// outlives the staged file, the original it was published into belongs to a
/// committed row and is what a backup carries. Leaving the copy out therefore
/// loses nothing, and carrying it would put a file into a restore that the
/// application itself deletes the next time it opens.
const IMPORT_SNAPSHOT_LEFT_BEHIND: &str =
    "导入中断留下的私有副本：没有任何已提交行引用它，工作区下次打开时 source_imports::reconcile 会删除它";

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
    (decimal(position) && NARRATION_EXTENSIONS.contains(&extension)).then_some(MAX_NARRATION_BYTES)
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
    (canonical_uuid(id) && NARRATION_EXTENSIONS.contains(&extension)).then_some(MAX_NARRATION_BYTES)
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

/// The staging directory a picked file is read from, and the suffix the importer
/// appends to the private copy it makes of that file while hashing it
/// (`source_imports::assets`). They are literals here because that module cannot
/// be reached from this one, and the declaration that module publishes to the
/// guard test at the bottom of this file is built from its own constants: if
/// either name changes there, the declaration changes and the guard fails,
/// instead of a person's backup failing.
const IMPORT_STAGING: &str = "import-staging";
const IMPORT_SNAPSHOT_SUFFIX: &str = ".snapshot";

/// `import-staging/<uuid>.<ext>.snapshot`: the private copy the importer makes of
/// a staged file while hashing it. Its own guard removes that copy when an import
/// ends, so only a killed import leaves one behind.
///
/// The rule is narrow in every part: the prefix is the staging directory, the
/// suffix is the one suffix the writer appends, and between them has to be
/// exactly a name the importer reads — a canonical uuid and an extension it
/// accepts, which is the bounded set `original_extensions` states. There is no
/// byte ceiling because the file is never copied: what this rule decides is that
/// the name is the writer's own leftover and not something else wearing it.
fn interrupted_import_copy(name: &str) -> bool {
    let Some(leaf) = name
        .strip_prefix(IMPORT_STAGING)
        .and_then(|rest| rest.strip_prefix('/'))
    else {
        return false;
    };
    let Some(staged) = leaf.strip_suffix(IMPORT_SNAPSHOT_SUFFIX) else {
        return false;
    };
    staged.split_once('.').is_some_and(|(id, extension)| {
        canonical_uuid(id)
            && crate::source_imports::original_extensions().any(|supported| supported == extension)
    })
}

/// What a backup does with one name inside the workspace. `None` is the answer
/// for a name nothing here recognises, and an export stops on it rather than
/// writing a backup that a restore would refuse.
fn disposition(name: &str) -> Option<Disposition> {
    if name == DATABASE {
        return Some(Disposition::Carried(MAX_TOTAL));
    }
    if name == "providers.secrets.json" {
        return Some(Disposition::Carried(8 * MIB));
    }
    if short_video_media_id(name).is_some() {
        return Some(Disposition::Carried(SHORT_VIDEO_LIMIT));
    }
    if cinematic_media_id(name).is_some() {
        return Some(Disposition::Carried(CINEMATIC_LIMIT));
    }
    // Both are containers one level below the flat `assets/<uuid>.<ext>` shape,
    // so their own rules are matched before it.
    if let Some(limit) = narration_staging_limit(name).or_else(|| render_limit(name)) {
        return Some(Disposition::Carried(limit));
    }
    if interrupted_import_copy(name) {
        return Some(Disposition::LeftBehind {
            reason: IMPORT_SNAPSHOT_LEFT_BEHIND,
        });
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
        matches!(extension, "mp3" | "wav")
            .then_some(PODCAST_AUDIO_LIMIT)
            .map(Disposition::Carried)
    } else {
        crate::source_imports::original_extensions()
            .any(|supported| supported == extension)
            .then_some(50 * MIB)
            .map(Disposition::Carried)
    }
}

/// The ceiling a carried name is copied under. A name this returns `None` for is
/// never copied: either it was left behind on purpose, or it is unknown.
fn file_limit(name: &str) -> Option<u64> {
    match disposition(name) {
        Some(Disposition::Carried(limit)) => Some(limit),
        _ => None,
    }
}

fn short_video_media_id(name: &str) -> Option<&str> {
    let id = mp4_media_id(name, SHORT_VIDEO_ROOT)?;
    shorts::valid_media_id(id).then_some(id)
}

fn cinematic_media_id(name: &str) -> Option<&str> {
    let id = mp4_media_id(name, CINEMATIC_ROOT)?;
    cinematic::valid_media_id(id).then_some(id)
}

fn mp4_media_id<'a>(name: &'a str, root: &str) -> Option<&'a str> {
    name.strip_prefix(root)?
        .strip_prefix('/')?
        .strip_suffix(".mp4")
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
    left_behind: &mut BTreeMap<String, &'static str>,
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
        if matches!(
            name.as_str(),
            "assets/podcasts" | RENDER_ROOT | SHORT_VIDEO_ROOT | CINEMATIC_ROOT
        ) {
            continue;
        }
        match disposition(&name) {
            Some(Disposition::Carried(_)) => {}
            // Left out on purpose, with the reason the manifest will carry. It is
            // still a decision this module made, not a name it failed to read.
            Some(Disposition::LeftBehind { reason }) => {
                left_behind.insert(name, reason);
                continue;
            }
            None => return Err(format!("工作区资料目录含无法备份的文件：{name}").into()),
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

struct VerifiedOriginal {
    title: String,
    digest: String,
    label: &'static str,
}

impl VerifiedOriginal {
    fn unreadable(&self, name: &str) -> String {
        format!(
            "工作区备份缺少或无法读取已核验的 {}“{}”（{name}）。",
            self.label, self.title
        )
    }

    fn verify_digest(&self, name: &str, actual: &str) -> Result<()> {
        if actual != self.digest {
            return Err(format!(
                "{}“{}”（{name}）的 SHA-256 与资料记录不一致。",
                self.label, self.title
            )
            .into());
        }
        Ok(())
    }
}

/// The byte identity belongs to the source. Its immutable parsed versions
/// carry text snapshots rather than independent PDF files.
fn verified_pdf_originals(db: &Connection) -> Result<BTreeMap<String, VerifiedOriginal>> {
    let mut originals = BTreeMap::new();
    let predates_byte_identity: bool =
        db.query_row("SELECT version < 11 FROM schema_meta", [], |row| row.get(0))?;
    if predates_byte_identity {
        return Ok(originals);
    }
    let mut statement = db.prepare(
        "SELECT s.id, s.title, s.identity_key, canonical.identity_key
         FROM sources AS s
         LEFT JOIN source_identity_backfill AS backfill
           ON backfill.source_id=s.id AND backfill.state='alias'
         LEFT JOIN sources AS canonical
           ON canonical.id=backfill.canonical_id AND canonical.kind='pdf'
         WHERE s.kind='pdf'",
    )?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let identity: String = row.get(2)?;
        let canonical: Option<String> = row.get(3)?;
        // A legacy duplicate has its own managed file. Its expected digest
        // remains available while its canonical source still exists.
        let Some(digest) = identity.strip_prefix(crate::store::PDF_BYTES_PREFIX).or_else(|| {
            canonical
                .as_deref()?
                .strip_prefix(crate::store::PDF_BYTES_PREFIX)
        })
        else {
            continue;
        };
        let id: String = row.get(0)?;
        let title: String = row.get(1)?;
        if !canonical_uuid(&id) {
            return Err(format!("PDF 原件“{title}”的资料编号无效。").into());
        }
        originals.insert(
            format!("assets/{id}.pdf"),
            VerifiedOriginal {
                title,
                digest: digest.to_owned(),
                label: "PDF 原件",
            },
        );
    }
    Ok(originals)
}

/// The byte identity of a verified EPUB. A portable EPUB snapshot carries only
/// text and chapters, so it owns no managed file and must stay restorable.
fn verified_epub_originals(db: &Connection) -> Result<BTreeMap<String, VerifiedOriginal>> {
    let mut originals = BTreeMap::new();
    let predates_byte_identity: bool =
        db.query_row("SELECT version < 11 FROM schema_meta", [], |row| row.get(0))?;
    if predates_byte_identity {
        return Ok(originals);
    }
    let prefix = crate::store::EPUB_BYTES_PREFIX;
    let mut statement = db.prepare(
        "SELECT id,title,identity_key FROM sources WHERE substr(identity_key,1,?1)=?2",
    )?;
    let mut rows = statement.query((prefix.len() as i64, prefix))?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let title: String = row.get(1)?;
        let identity: String = row.get(2)?;
        let digest = identity.strip_prefix(prefix).unwrap_or_default();
        if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(format!("EPUB 原件“{title}”的资料身份无效。").into());
        }
        if !canonical_uuid(&id) {
            return Err(format!("EPUB 原件“{title}”的资料编号无效。").into());
        }
        originals.insert(
            format!("assets/{id}.epub"),
            VerifiedOriginal {
                title,
                digest: digest.to_owned(),
                label: "EPUB 原件",
            },
        );
    }
    Ok(originals)
}

fn verified_managed_originals(
    db: &Connection,
    root: &Path,
) -> Result<BTreeMap<String, VerifiedOriginal>> {
    let mut originals = verified_pdf_originals(db)?;
    originals.extend(verified_epub_originals(db)?);
    let supports_images: bool =
        db.query_row("SELECT version >= 36 FROM schema_meta", [], |row| row.get(0))?;
    if !supports_images {
        return Ok(originals);
    }

    let prefix = crate::store::IMAGE_BYTES_PREFIX;
    let mut statement = db.prepare(
        "SELECT id,title,kind,identity_key FROM sources WHERE substr(identity_key,1,?1)=?2",
    )?;
    let mut rows = statement.query((prefix.len() as i64, prefix))?;
    let assets = root.join("assets");
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let title: String = row.get(1)?;
        let kind: String = row.get(2)?;
        let identity: String = row.get(3)?;
        let (format, digest) = crate::store::parse_image_identity(&identity)
            .filter(|_| kind == "document")
            .ok_or_else(|| format!("图片原件“{title}”的资料身份无效。"))?;
        let original = VerifiedOriginal { title, digest: digest.to_owned(), label: "图片原件" };
        // For JPEG the publisher retains the first importer's .jpg or .jpeg
        // suffix. The source's own resolver requires exactly one candidate.
        let path = crate::source_imports::image_original_path(&assets, &id, format)
            .map_err(|_| original.unreadable(&format!("assets/{id}")))?;
        let leaf = path.file_name().and_then(|name| name.to_str())
            .ok_or_else(|| original.unreadable(&format!("assets/{id}")))?;
        originals.insert(format!("assets/{leaf}"), original);
    }
    Ok(originals)
}

/// Hash the bytes actually copied. A separate read for validation could miss
/// a same-length replacement during export.
fn copy_hashed(mut input: impl Read, mut output: impl Write) -> io::Result<(u64, String)> {
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut written = 0;
    loop {
        let size = match input.read(&mut buffer) {
            Ok(0) => break,
            Ok(size) => size,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        let bytes = &buffer[..size];
        output.write_all(bytes)?;
        hasher.update(bytes);
        written += size as u64;
    }
    Ok((written, format!("{:x}", hasher.finalize())))
}

struct VerifiedVideoFile {
    bytes: u64,
    sha256: String,
}

impl VerifiedVideoFile {
    fn verify(&self, name: &str, bytes: u64, digest: &str) -> Result<()> {
        if bytes != self.bytes || digest != self.sha256 {
            return Err(format!("视频文件大小或 SHA-256 与入库记录不一致：{name}").into());
        }
        Ok(())
    }
}

fn table_exists(db: &Connection, name: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
        [name],
        |row| row.get(0),
    )?)
}

fn validated_short_video_assets(
    db: &Connection,
    root: &Path,
) -> Result<BTreeMap<String, VerifiedVideoFile>> {
    let mut files = BTreeMap::new();
    if !table_exists(db, "short_videos")? {
        return Ok(files);
    }
    let mut statement = db.prepare(
        "SELECT id,revision,render_media_id,render_json FROM short_videos
         WHERE render_media_id IS NOT NULL OR render_json IS NOT NULL",
    )?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let revision: i64 = row.get(1)?;
        let media_id: Option<String> = row.get(2)?;
        let render: Option<String> = row.get(3)?;
        let invalid = || format!("短片 {id} 的渲染记录无效。");
        let (media_id, bytes, sha256) = shorts::backup_media(media_id, render, revision)
            .map_err(|_| invalid())?
            .ok_or_else(invalid)?;
        let name = format!("{SHORT_VIDEO_ROOT}/{media_id}.mp4");
        if short_video_media_id(&name).is_none() {
            return Err(invalid().into());
        }
        let length = regular_file(&root.join(&name))
            .map_err(|_| format!("工作区备份缺少已渲染的短片：{name}"))?
            .len();
        if length != bytes {
            return Err(format!("短片的文件大小与渲染记录不一致：{name}").into());
        }
        if files.insert(name, VerifiedVideoFile { bytes, sha256 }).is_some() {
            return Err(invalid().into());
        }
    }
    Ok(files)
}

fn validated_cinematic_assets(
    db: &Connection,
    root: &Path,
) -> Result<BTreeMap<String, VerifiedVideoFile>> {
    let mut files = BTreeMap::new();
    if !table_exists(db, "cinematic_videos")? {
        return Ok(files);
    }
    for (media_id, bytes, sha256) in cinematic::backup_media(db)? {
        let name = format!("{CINEMATIC_ROOT}/{media_id}.mp4");
        if cinematic_media_id(&name).is_none() || !(1..=CINEMATIC_LIMIT).contains(&bytes) {
            return Err(format!("电影式视频的媒体验收记录无效：{name}").into());
        }
        let length = regular_file(&root.join(&name))
            .map_err(|_| format!("工作区备份缺少电影式视频媒体：{name}"))?
            .len();
        if length != bytes {
            return Err(format!("电影式视频的文件大小与入库记录不一致：{name}").into());
        }
        if files.insert(name, VerifiedVideoFile { bytes, sha256 }).is_some() {
            return Err("同一电影式视频媒体不能有多个归属。".into());
        }
    }
    Ok(files)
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
    let mut left_behind = BTreeMap::new();
    let snapshot_db = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let podcasts = validated_podcast_assets(&snapshot_db, &root)?;
    files.extend(podcasts.keys().cloned());
    let mut verified_videos = validated_short_video_assets(&snapshot_db, &root)?;
    verified_videos.extend(validated_cinematic_assets(&snapshot_db, &root)?);
    files.extend(verified_videos.keys().cloned());
    files.extend(validated_render_assets(&snapshot_db, &root)?);
    let originals = verified_managed_originals(&snapshot_db, &root)?;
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
    collect(&root, "assets", Some(&source_ids), &mut files, &mut left_behind)?;
    if let Some((name, original)) = originals.iter().find(|(name, _)| !files.contains(*name)) {
        return Err(original.unreadable(name).into());
    }
    collect_narration_staging(&root, &mut files)?;
    collect(
        &root,
        "import-staging",
        None,
        &mut files,
        &mut left_behind,
    )?;
    if files.len() >= MAX_ENTRIES {
        return Err("工作区文件数量超过备份上限。".into());
    }
    let manifest = Manifest {
        format: FORMAT.into(),
        version: 1,
        files,
        left_behind: left_behind
            .into_iter()
            .map(|(name, reason)| (name, reason.to_owned()))
            .collect(),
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
        let original = originals.get(name);
        let length = regular_file(&source)
            .map_err(|error| original.map_or(error, |original| original.unreadable(name).into()))?
            .len();
        total = total
            .checked_add(length)
            .ok_or("工作区备份超过大小上限。")?;
        if length > file_limit(name).unwrap_or(0) || total > MAX_TOTAL {
            return Err("工作区备份超过大小上限。".into());
        }
        writer.start_file(name, options.large_file(length >= u32::MAX as u64))?;
        let mut input = File::open(&source)
            .map_err(|error| -> Box<dyn std::error::Error> {
                original.map_or_else(|| error.into(), |original| original.unreadable(name).into())
            })?
            .take(length + 1);
        let written = if let Some(original) = original {
            let (written, digest) = copy_hashed(input, &mut writer)?;
            original.verify_digest(name, &digest)?;
            written
        } else if let Some(media) = verified_videos.get(name) {
            let (written, digest) = copy_hashed(input, &mut writer)?;
            media.verify(name, written, &digest)?;
            written
        } else if let Some(measurement) = podcasts.get(name).and_then(Option::as_ref) {
            // Hash and inspect the same bounded buffer the ZIP receives.
            let audio = read_verified_podcast_wave(name, measurement, input)?;
            writer.write_all(&audio)?;
            audio.len() as u64
        } else {
            io::copy(&mut input, &mut writer)?
        };
        if written != length {
            return Err("备份期间工作区文件发生变化，请重试。".into());
        }
    }
    writer.finish()?.sync_all()?;
    output.persist(outside.join(archive.file_name().ok_or("备份路径无效。")?))?;
    Ok(())
}

pub fn unpack(archive: &Path, stage: &Path) -> Result<()> {
    if !archive.is_absolute() || !stage.is_absolute() {
        return Err("恢复需要空的暂存目录和绝对路径。".into());
    }
    let canonical = stage.canonicalize()?;
    if !fs::symlink_metadata(stage)?.is_dir() {
        return Err("恢复暂存目录无效。".into());
    }
    // The desktop may leave one file behind: the current workspace's deletion
    // ledger, copied row for row out of `app_settings`. It is consumed here, so
    // the staged directory holds exactly the workspace afterwards.
    let handoff = match read_handoff(&canonical)? {
        Some(bytes) => parse_handoff(&bytes),
        None => HandoffState::Absent,
    };
    let artifact_hash = file_digest(archive)?;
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
    // Leaving a file out is only allowed as a stated decision: a manifest that
    // drops a name without a reason, or that both carries and drops one, is not
    // one this version writes.
    if manifest
        .left_behind
        .values()
        .any(|reason| reason.trim().is_empty())
    {
        return Err("工作区备份没有说明为什么可以不带其中某些文件。".into());
    }
    if manifest
        .left_behind
        .keys()
        .any(|name| manifest.files.contains(name))
    {
        return Err("工作区备份的清单自相矛盾：同一文件既被带上又被留下。".into());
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
    let (report, verdict) = run_drill(&canonical, &restored, handoff, &manifest, artifact_hash)?;
    // The drill's manifest is the replayable record: one JSON line on stdout,
    // the same for the same archive and handoff, whether the restore was applied
    // or only read.
    println!("{}", serde_json::to_string(&report)?);
    match verdict {
        Verdict::Verified => Ok(()),
        Verdict::ReadOnly(reason) => Err(read_only_message(reason).into()),
        Verdict::Failed(reason) => Err(failure_message(reason, &report).into()),
    }
}

/// The one file the desktop may leave in the staging directory before the
/// worker runs. Anything else means the stage is not a fresh temporary
/// directory, and the restore is refused.
const HANDOFF_FILE: &str = "restore-ledger.json";
const HANDOFF_FORMAT: &str = "open-notebook-rust-revocation-handoff";
const HANDOFF_VERSION: u32 = 1;
const HANDOFF_LIMIT: u64 = 16 * MIB;
/// The merged ledger is bounded exactly like a live one: the oldest tombstones
/// fall out first. The writer's `personalization::repo::REVOKED_LIMIT` is
/// private, so the number is repeated here; `a_merged_ledger_stays_within_the_live_bound`
/// in the module tests pins the observable shape.
const LEDGER_LIMIT: usize = 4096;
const DRILL_FORMAT: &str = "open-notebook-rust-restore-drill";
const DRILL_VERSION: u32 = 1;
/// Rows a restore may never lose. These tables exist from the first schema and
/// no migration rewrites them; index and derived tables are rebuilt and only
/// grow.
const CONTENT_TABLES: [&str; 9] = [
    "notebooks",
    "sources",
    "notes",
    "notebook_sources",
    "sessions",
    "messages",
    "jobs",
    "podcast_episodes",
    "source_insights",
];

#[derive(Deserialize)]
struct RevocationHandoff {
    format: String,
    version: u32,
    #[serde(default)]
    ledgers: Vec<RevocationLedger>,
    /// The desktop could not read the current workspace's ledger; that is not
    /// the same as having none, so the worker refuses the restore.
    #[serde(default)]
    error: Option<String>,
}

#[derive(Deserialize)]
struct RevocationLedger {
    notebook_id: String,
    value: String,
}

/// The handoff after its shape and every embedded ledger have been parsed,
/// before the staged database is touched.
struct ParsedHandoff {
    ledgers: Vec<(String, Vec<crate::personalization::repo::Revoked>)>,
}

/// What the desktop handed over. `Unreadable` is not the same as `Absent`: an
/// absent ledger (a new machine) means the restore may proceed with every entry
/// sealed, while a ledger that cannot be read must stop the restore because the
/// deletions it holds cannot be merged.
enum HandoffState {
    Absent,
    Parsed(ParsedHandoff),
    Unreadable,
}

#[derive(Serialize)]
struct DrillCheck {
    name: &'static str,
    outcome: &'static str,
    detail: Option<String>,
}

#[derive(Serialize)]
struct DrillSchema {
    found: Option<i64>,
    app: i64,
    status: &'static str,
    reason: Option<&'static str>,
}

#[derive(Serialize, Default)]
struct DrillTables {
    before: BTreeMap<String, i64>,
    after: BTreeMap<String, i64>,
}

#[derive(Serialize, Default)]
struct DrillForeignKeys {
    checked: bool,
    violations: usize,
    tables: Vec<String>,
}

#[derive(Serialize, Default)]
struct DrillMedia {
    checked: bool,
    originals: usize,
    podcasts: usize,
    short_videos: usize,
    cinematic: usize,
    render_files: usize,
    assets: usize,
}

#[derive(Serialize)]
struct DrillOmittedItem {
    name: String,
    reason: String,
}

#[derive(Serialize)]
struct DrillOmitted {
    count: usize,
    items: Vec<DrillOmittedItem>,
}

#[derive(Serialize)]
struct DrillRestore {
    status: &'static str,
    reason: Option<&'static str>,
    files: usize,
    tables: DrillTables,
    foreign_keys: DrillForeignKeys,
    media: DrillMedia,
    omitted: DrillOmitted,
}

#[derive(Serialize)]
struct DrillPrivacy {
    source: &'static str,
    merge: &'static str,
    merged: usize,
    skipped: usize,
    /// Dependents of the newly merged tombstones, isolated in the restored copy
    /// so a paraphrase cannot come back through the acknowledged generation.
    isolated: usize,
    tombstones: usize,
    sealed: usize,
}

#[derive(Serialize)]
struct DrillManifest {
    format: &'static str,
    version: u32,
    artifact_hash: String,
    platform: &'static str,
    schema: DrillSchema,
    restore: DrillRestore,
    privacy: DrillPrivacy,
    checks: Vec<DrillCheck>,
}

/// What the drill decided about the copy.
enum Verdict {
    Verified,
    /// Opened read-only: the copy is not this build's to migrate. The reason is
    /// one of `schema_too_old` / `schema_too_new`.
    ReadOnly(&'static str),
    Failed(&'static str),
}

fn check(name: &'static str, outcome: &'static str, detail: Option<String>) -> DrillCheck {
    DrillCheck { name, outcome, detail }
}

fn blocked(
    mut manifest: DrillManifest,
    checks: Vec<DrillCheck>,
    reason: &'static str,
) -> (DrillManifest, Verdict) {
    manifest.restore.status = "failed";
    manifest.restore.reason = Some(reason);
    manifest.checks = checks;
    (manifest, Verdict::Failed(reason))
}

fn file_digest(path: &Path) -> Result<String> {
    let (_, digest) = copy_hashed(File::open(path)?, io::sink())?;
    Ok(digest)
}

fn table_counts(db: &Connection, tables: &[&str]) -> Result<BTreeMap<String, i64>> {
    let mut counts = BTreeMap::new();
    for table in tables {
        if table_exists(db, table)? {
            let count: i64 =
                db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))?;
            counts.insert((*table).to_owned(), count);
        }
    }
    Ok(counts)
}

/// The tables with a dangling reference, each named once. `foreign_key_check`
/// reports a row per violation; the manifest names tables, not rows, so the
/// answer is the same however many orphans a damaged copy holds.
fn foreign_key_violations(db: &Connection) -> Result<Vec<String>> {
    let mut statement = db.prepare("PRAGMA foreign_key_check")?;
    let mut rows = statement.query([])?;
    let mut tables = BTreeSet::new();
    while let Some(row) = rows.next()? {
        tables.insert(row.get::<_, String>(0)?);
    }
    Ok(tables.into_iter().collect())
}

fn read_handoff(stage: &Path) -> Result<Option<Vec<u8>>> {
    let mut handoff = None;
    for entry in fs::read_dir(stage)? {
        let entry = entry?;
        let leaf = entry.file_name();
        let leaf = leaf.to_str().ok_or("工作区文件名编码无效。")?;
        if leaf != HANDOFF_FILE || handoff.is_some() {
            return Err("恢复需要空的暂存目录和绝对路径。".into());
        }
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)?;
        if !metadata.is_file() || path.canonicalize()? != path || metadata.len() > HANDOFF_LIMIT {
            return Err("恢复暂存目录中的删除账本交接文件无效。".into());
        }
        handoff = Some(fs::read(&path)?);
        // Consumed, never restored: the stage must hold the workspace and
        // nothing else once this returns.
        fs::remove_file(&path)?;
    }
    Ok(handoff)
}

/// Parse the handoff without touching the staged database. The desktop copies
/// raw `app_settings` values; every interpretation (the entry shape, the bound,
/// the notebook id) happens here, so a broken value is refused before the first
/// write.
fn parse_handoff(bytes: &[u8]) -> HandoffState {
    let Ok(handoff) = serde_json::from_slice::<RevocationHandoff>(bytes) else {
        return HandoffState::Unreadable;
    };
    if handoff.error.is_some()
        || handoff.format != HANDOFF_FORMAT
        || handoff.version != HANDOFF_VERSION
        || handoff.ledgers.len() > MAX_ENTRIES
    {
        return HandoffState::Unreadable;
    }
    let mut ledgers = Vec::new();
    for ledger in handoff.ledgers {
        if ledger.notebook_id.is_empty()
            || ledger.notebook_id.chars().count() > 160
            || ledger.notebook_id.chars().any(char::is_control)
        {
            return HandoffState::Unreadable;
        }
        let Ok(entries) = serde_json::from_str::<Vec<crate::personalization::repo::Revoked>>(
            &ledger.value,
        ) else {
            return HandoffState::Unreadable;
        };
        ledgers.push((ledger.notebook_id, entries));
    }
    HandoffState::Parsed(ParsedHandoff { ledgers })
}

/// Merge the current workspace's tombstones into the staged ledger. An entry
/// already present stays exactly as it is; new entries are appended and the
/// union is re-sorted by `at_ms`, which is the order the writer's own cap
/// assumes. A notebook the archive does not hold is skipped, not invented.
///
/// A newly merged tombstone also isolates its dependents here, before the
/// restore seal runs: the archived copy predates the deletion, so nothing in it
/// could have been confirmed against that deletion, and the seal must not turn
/// a paraphrase of deleted content back on when the user accepts the restore.
fn merge_handoff(
    db: &Connection,
    handoff: &ParsedHandoff,
) -> std::result::Result<(usize, usize, usize), &'static str> {
    let mut merged = 0;
    let mut skipped = 0;
    let mut isolated = 0;
    for (notebook_id, entries) in &handoff.ledgers {
        let exists: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM notebooks WHERE id=?1)",
                [notebook_id],
                |row| row.get(0),
            )
            .map_err(|_| "ledger_unreadable")?;
        if !exists {
            skipped += 1;
            continue;
        }
        let mut ledger = crate::personalization::repo::load_ledger(db, notebook_id)
            .map_err(|_| "ledger_unreadable")?;
        let mut newly = BTreeSet::new();
        for entry in entries {
            if ledger
                .iter()
                .any(|held| held.object_uuid == entry.object_uuid)
            {
                continue;
            }
            ledger.push(entry.clone());
            newly.insert(entry.object_uuid.clone());
            merged += 1;
        }
        ledger.sort_by(|a, b| a.at_ms.cmp(&b.at_ms));
        if ledger.len() > LEDGER_LIMIT {
            let excess = ledger.len() - LEDGER_LIMIT;
            ledger.drain(0..excess);
        }
        crate::personalization::repo::save_ledger(db, notebook_id, &ledger)
            .map_err(|_| "ledger_unreadable")?;
        if !newly.is_empty() {
            let mut doc = crate::personalization::repo::load(db, notebook_id)
                .map_err(|_| "ledger_unreadable")?;
            let dependents = crate::personalization::repo::dependents(&doc, &newly);
            if !dependents.is_empty() {
                isolated += crate::personalization::repo::isolate(&mut doc, &dependents);
                crate::personalization::repo::save(db, notebook_id, &mut doc)
                    .map_err(|_| "ledger_unreadable")?;
            }
        }
    }
    Ok((merged, skipped, isolated))
}

fn ledger_tombstones(db: &Connection) -> Result<usize> {
    let mut statement = db.prepare("SELECT id FROM notebooks")?;
    let notebooks = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(statement);
    let mut total = 0;
    for notebook_id in notebooks {
        total += crate::personalization::repo::load_ledger(db, &notebook_id)
            .map_err(|error| -> Box<dyn std::error::Error> { error.to_string().into() })?
            .len();
    }
    Ok(total)
}

/// The read-only half of the drill: counts, foreign keys and the tombstone
/// count, asked of the copy without writing a byte. The tombstone count is best
/// effort — a copy so old it predates the settings table has none to report
/// rather than a reason to refuse.
fn read_only_diagnostics(
    database: &Path,
) -> Result<(BTreeMap<String, i64>, DrillForeignKeys, usize)> {
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.execute_batch("PRAGMA trusted_schema=OFF;")?;
    let counts = table_counts(&db, &CONTENT_TABLES)?;
    let tables = foreign_key_violations(&db)?;
    let tombstones = ledger_tombstones(&db).unwrap_or_default();
    Ok((
        counts,
        DrillForeignKeys { checked: true, violations: tables.len(), tables },
        tombstones,
    ))
}

/// Every media file the database references has to be present, and the media a
/// committed row describes has to match its recorded digest: podcast audio
/// against its timeline, videos against their render record, originals against
/// their byte identity. Read-only; the caller decides what a failure means.
fn validate_media(db: &Connection, stage: &Path, restored: &BTreeSet<String>) -> Result<DrillMedia> {
    let podcasts = validated_podcast_assets(db, stage)?;
    if restored.iter().any(|name| {
        name.starts_with("assets/podcasts/") && name.ends_with(".wav") && !podcasts.contains_key(name)
    }) {
        return Err("工作区备份包含未关联时间线的播客 WAV。".into());
    }
    for (name, measurement) in &podcasts {
        if let Some(measurement) = measurement {
            if !restored.contains(name) {
                return Err(format!("工作区备份缺少已保存的播客音频：{name}").into());
            }
            read_verified_podcast_wave(name, measurement, File::open(stage.join(name))?)?;
        }
    }
    let short_videos = validated_short_video_assets(db, stage)?;
    if restored
        .iter()
        .any(|name| short_video_media_id(name).is_some() && !short_videos.contains_key(name))
    {
        return Err("工作区备份包含未关联渲染记录的短片。".into());
    }
    let cinematic_media = validated_cinematic_assets(db, stage)?;
    if restored
        .iter()
        .any(|name| cinematic_media_id(name).is_some() && !cinematic_media.contains_key(name))
    {
        return Err("工作区备份包含未关联电影项目的媒体。".into());
    }
    for (name, media) in short_videos.iter().chain(cinematic_media.iter()) {
        if !restored.contains(name) {
            return Err(format!("工作区备份缺少已入库的视频文件：{name}").into());
        }
        let input = File::open(stage.join(name))?.take(media.bytes + 1);
        let (bytes, digest) = copy_hashed(input, io::sink())?;
        media.verify(name, bytes, &digest)?;
    }
    let render_files = validated_render_assets(db, stage)?.len();
    let originals = verified_managed_originals(db, stage)?;
    for (name, original) in &originals {
        if !restored.contains(name) {
            return Err(original.unreadable(name).into());
        }
        let path = stage.join(name);
        regular_file(&path).map_err(|_| original.unreadable(name))?;
        let digest =
            crate::source_imports::raw_digest(&path).map_err(|_| original.unreadable(name))?;
        original.verify_digest(name, &digest)?;
    }
    Ok(DrillMedia {
        checked: true,
        originals: originals.len(),
        podcasts: podcasts.len(),
        short_videos: short_videos.len(),
        cinematic: cinematic_media.len(),
        render_files,
        assets: restored.iter().filter(|name| name.starts_with("assets/")).count(),
    })
}

fn read_only_message(reason: &str) -> String {
    match reason {
        "schema_too_old" => {
            "工作区数据库过旧，无法安全升级；已只读校验，未写入任何内容，当前工作区保持不变。"
                .to_owned()
        }
        "schema_too_new" => {
            "工作区数据库由更新版本的应用创建；已只读校验，未写入任何内容，当前工作区保持不变，请先升级应用。"
                .to_owned()
        }
        _ => format!(
            "工作区数据库无法升级（{reason}）；已只读校验，未写入任何内容，当前工作区保持不变。"
        ),
    }
}

fn failure_message(reason: &str, manifest: &DrillManifest) -> String {
    let detail = manifest
        .checks
        .iter()
        .find(|item| item.outcome == "fail")
        .map(|item| format!("{}：{}", item.name, item.detail.clone().unwrap_or_default()))
        .unwrap_or_else(|| reason.to_owned());
    format!("工作区恢复校验未通过（{detail}）；当前工作区保持不变。")
}

/// Open the staged copy, check it, and — only when every check holds — migrate,
/// merge the handed-over deletion ledger and seal the restored personalization.
/// The manifest it returns is the record the desktop and the release drill act
/// on, and it is deterministic: no clock, no random id, only what the input
/// says.
fn run_drill(
    stage: &Path,
    restored: &BTreeSet<String>,
    handoff: HandoffState,
    backup: &Manifest,
    artifact_hash: String,
) -> Result<(DrillManifest, Verdict)> {
    let database = stage.join(DATABASE);
    let mut checks = vec![check("archive_format", "pass", None)];
    let mut manifest = DrillManifest {
        format: DRILL_FORMAT,
        version: DRILL_VERSION,
        artifact_hash,
        platform: std::env::consts::OS,
        schema: DrillSchema {
            found: None,
            app: crate::store::SCHEMA_VERSION,
            status: "unreadable",
            reason: None,
        },
        restore: DrillRestore {
            status: "failed",
            reason: None,
            files: restored.len(),
            tables: DrillTables::default(),
            foreign_keys: DrillForeignKeys::default(),
            media: DrillMedia::default(),
            omitted: DrillOmitted {
                count: backup.left_behind.len(),
                items: backup
                    .left_behind
                    .iter()
                    .map(|(name, reason)| DrillOmittedItem {
                        name: name.clone(),
                        reason: reason.clone(),
                    })
                    .collect(),
            },
        },
        privacy: DrillPrivacy {
            source: match &handoff {
                HandoffState::Absent => "archive",
                _ => "handoff",
            },
            merge: "not_applied",
            merged: 0,
            skipped: 0,
            isolated: 0,
            tombstones: 0,
            sealed: 0,
        },
        checks: Vec::new(),
    };

    let quick = {
        let db = Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.execute_batch("PRAGMA trusted_schema=OFF;")?;
        db.query_row("PRAGMA quick_check(1)", [], |row| row.get::<_, String>(0))
    };
    match quick {
        Ok(status) if status == "ok" => checks.push(check("quick_check", "pass", None)),
        Ok(status) => {
            checks.push(check("quick_check", "fail", Some(status)));
            return Ok(blocked(manifest, checks, "database_corrupt"));
        }
        Err(error) => {
            checks.push(check("quick_check", "fail", Some(error.to_string())));
            return Ok(blocked(manifest, checks, "database_corrupt"));
        }
    }

    let found: Option<i64> = {
        let db = Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.execute_batch("PRAGMA trusted_schema=OFF;")?;
        if table_exists(&db, "schema_meta")? {
            db.query_row("SELECT version FROM schema_meta", [], |row| row.get::<_, i64>(0))
                .optional()?
        } else {
            None
        }
    };
    let (status, reason) = match found {
        Some(version)
            if version >= crate::store::OLDEST_MIGRATABLE_SCHEMA
                && version <= crate::store::SCHEMA_VERSION =>
        {
            ("supported", None)
        }
        Some(version) if version > crate::store::SCHEMA_VERSION => {
            ("too_new", Some("schema_too_new"))
        }
        _ => ("too_old", Some("schema_too_old")),
    };
    manifest.schema = DrillSchema {
        found,
        app: crate::store::SCHEMA_VERSION,
        status,
        reason,
    };
    if let Some(reason) = reason {
        let (before, foreign_keys, tombstones) = read_only_diagnostics(&database)?;
        manifest.restore.tables.before = before;
        manifest.restore.foreign_keys = foreign_keys;
        manifest.privacy.tombstones = tombstones;
        checks.push(check("schema_version", "read_only", None));
        checks.push(check(
            "foreign_keys",
            if manifest.restore.foreign_keys.violations == 0 { "pass" } else { "fail" },
            None,
        ));
        checks.push(check("counts", "skip", Some("read_only".into())));
        checks.push(check("media", "skip", Some("read_only".into())));
        checks.push(check("ledger_handoff", "skip", Some("read_only".into())));
        checks.push(check("revocation_seal", "skip", Some("read_only".into())));
        manifest.restore.status = "read_only";
        manifest.restore.reason = Some(reason);
        manifest.checks = checks;
        return Ok((manifest, Verdict::ReadOnly(reason)));
    }
    checks.push(check("schema_version", "pass", None));

    if matches!(handoff, HandoffState::Unreadable) {
        let (before, foreign_keys, tombstones) = read_only_diagnostics(&database)?;
        manifest.restore.tables.before = before;
        manifest.restore.foreign_keys = foreign_keys;
        manifest.privacy.tombstones = tombstones;
        checks.push(check(
            "foreign_keys",
            if manifest.restore.foreign_keys.violations == 0 { "pass" } else { "fail" },
            None,
        ));
        checks.push(check("counts", "skip", Some("ledger_unreadable".into())));
        checks.push(check("media", "skip", Some("ledger_unreadable".into())));
        checks.push(check(
            "ledger_handoff",
            "fail",
            Some("当前工作区的删除账本无法读取，不能与旧副本合并。".into()),
        ));
        checks.push(check("revocation_seal", "skip", Some("ledger_unreadable".into())));
        manifest.privacy.merge = "refused_unreadable";
        return Ok(blocked(manifest, checks, "ledger_unreadable"));
    }

    let (before, _, _) = read_only_diagnostics(&database)?;
    manifest.restore.tables.before = before;
    let db = Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.execute_batch("PRAGMA trusted_schema=OFF;")?;
    let mut failed: Option<&'static str> = None;

    if let Err(error) = crate::store::initialize(&db) {
        checks.push(check("migration", "fail", Some(error.to_string())));
        failed = Some("migration_failed");
    } else {
        manifest.restore.tables.after = table_counts(&db, &CONTENT_TABLES)?;
        let lost: Vec<String> = manifest
            .restore
            .tables
            .after
            .iter()
            .filter(|(name, after)| {
                manifest
                    .restore
                    .tables
                    .before
                    .get(*name)
                    .is_some_and(|before| **after < *before)
            })
            .map(|(name, _)| name.clone())
            .collect();
        if lost.is_empty() {
            checks.push(check("counts", "pass", None));
        } else {
            checks.push(check(
                "counts",
                "fail",
                Some(format!("恢复后行数减少：{}", lost.join("、"))),
            ));
            failed = Some("counts_decreased");
        }
    }

    let violations = foreign_key_violations(&db)?;
    manifest.restore.foreign_keys = DrillForeignKeys {
        checked: true,
        violations: violations.len(),
        tables: violations,
    };
    if manifest.restore.foreign_keys.violations == 0 {
        checks.push(check("foreign_keys", "pass", None));
    } else {
        checks.push(check(
            "foreign_keys",
            "fail",
            Some(format!("{} 张表含悬空引用", manifest.restore.foreign_keys.violations)),
        ));
        if failed.is_none() {
            failed = Some("foreign_keys_violation");
        }
    }

    match validate_media(&db, stage, restored) {
        Ok(media) => {
            manifest.restore.media = media;
            checks.push(check("media", "pass", None));
        }
        Err(error) => {
            checks.push(check("media", "fail", Some(error.to_string())));
            if failed.is_none() {
                failed = Some("media_unreadable");
            }
        }
    }

    if failed.is_none() {
        match &handoff {
            HandoffState::Parsed(parsed) => match merge_handoff(&db, parsed) {
                Ok((merged, skipped, isolated)) => {
                    manifest.privacy.merge = "merged";
                    manifest.privacy.merged = merged;
                    manifest.privacy.skipped = skipped;
                    manifest.privacy.isolated = isolated;
                    checks.push(check("ledger_handoff", "pass", None));
                }
                Err(reason) => {
                    manifest.privacy.merge = "refused_unreadable";
                    checks.push(check(
                        "ledger_handoff",
                        "fail",
                        Some("当前工作区的删除账本无法合并。".into()),
                    ));
                    failed = Some(reason);
                }
            },
            HandoffState::Absent => {
                manifest.privacy.merge = "paused_missing_ledger";
                checks.push(check(
                    "ledger_handoff",
                    "paused",
                    Some("没有当前工作区的删除账本，恢复项默认隔离。".into()),
                ));
            }
            HandoffState::Unreadable => unreachable!("handled before the write path"),
        }

        if failed.is_none() {
            match crate::personalization::seal_after_restore(&db)
                .map_err(|error| error.to_string())
            {
                Ok(sealed) => {
                    manifest.privacy.sealed = sealed;
                    checks.push(check("revocation_seal", "pass", None));
                }
                Err(detail) => {
                    checks.push(check("revocation_seal", "fail", Some(detail)));
                    failed = Some("seal_failed");
                }
            }
            if let Ok(tombstones) = ledger_tombstones(&db) {
                manifest.privacy.tombstones = tombstones;
            } else if failed.is_none() {
                failed = Some("ledger_unreadable");
            }
        }
    }

    if failed.is_none() {
        manifest.restore.status = "verified";
        manifest.checks = checks;
        Ok((manifest, Verdict::Verified))
    } else {
        let reason = failed.unwrap_or("restore_failed");
        if checks.iter().all(|item| item.name != "ledger_handoff") {
            checks.push(check("ledger_handoff", "skip", Some("checks_failed".into())));
        }
        if checks.iter().all(|item| item.name != "revocation_seal") {
            checks.push(check("revocation_seal", "skip", Some("checks_failed".into())));
        }
        Ok(blocked(manifest, checks, reason))
    }
}

fn validated_podcast_assets(
    db: &Connection,
    root: &Path,
) -> Result<BTreeMap<String, Option<Timeline>>> {
    let has_timeline = table_exists(db, "podcast_audio_timeline")?;
    let mut episodes = db.prepare(if has_timeline {
        "SELECT p.id, p.audio_name FROM podcast_episodes AS p
         LEFT JOIN podcast_audio_timeline AS t ON t.episode_id=p.id
         WHERE p.audio_name <> '' OR t.episode_id IS NOT NULL"
    } else {
        "SELECT id, audio_name FROM podcast_episodes WHERE audio_name <> ''"
    })?;
    let mut files = BTreeMap::new();
    for entry in episodes.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })? {
        let (id, file) = entry?;
        let measurement = if has_timeline {
            timeline::load(db, &id)?
        } else {
            None
        };
        let expected = match &measurement {
            Some(measurement) => measurement.audio_name(),
            None => format!("{id}.mp3"),
        };
        let path = format!("assets/podcasts/{file}");
        if file != expected || file_limit(&path).is_none() {
            return Err(format!("播客 {id} 的音频文件名与数据库记录不一致。").into());
        }
        if regular_file(&root.join(&path)).is_err() {
            return Err(format!("工作区备份缺少已保存的播客音频：{path}").into());
        }
        files.insert(path, measurement);
    }
    Ok(files)
}

fn read_verified_podcast_wave(
    name: &str,
    measurement: &Timeline,
    input: impl Read,
) -> Result<Vec<u8>> {
    let mut audio = Vec::new();
    input.take(PODCAST_AUDIO_LIMIT + 1).read_to_end(&mut audio)?;
    if audio.len() as u64 > PODCAST_AUDIO_LIMIT {
        return Err(format!("播客音频超过工作区备份大小上限：{name}").into());
    }
    measurement
        .validate_audio(&audio)
        .map_err(|_| format!("播客音频与时间线的摘要或时长不一致：{name}"))?;
    Ok(audio)
}

/// One kind of file a module that writes into the workspace can create, as that
/// module states it. The writer owns the statement; `check_written` asks this
/// module's whitelist about every name in it.
///
/// This is a declaration of what a writer *can* write, not proof of what it
/// *did* write. It is what makes the two sides fail together, in a test, instead
/// of failing the person's next export: a new file a writer adds has to be named
/// here, and this module then has to answer for it. A file written by a path
/// nobody declared is not caught here — the sweeps that drive a real writer and
/// then export the workspace (in `video::tests` and
/// `source_imports::assets::tests`) are what catch that, and only for the flows
/// those tests run.
#[cfg(test)]
pub(crate) struct Written {
    /// The module and the kind of file, for the failure message.
    pub(crate) writer: &'static str,
    /// A concrete workspace-relative name in exactly the shape the writer
    /// produces, so the whitelist is asked about a name a real workspace holds.
    pub(crate) name: String,
    /// What the writer says a backup owes this file.
    pub(crate) owed: Owed,
    /// Why. For `Carried` this is the reason the bytes matter to the person; for
    /// `LeftBehind` it is the reason losing them costs nothing.
    pub(crate) why: &'static str,
}

/// What a backup owes one name.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Owed {
    /// A backup must carry it, within the ceiling the whitelist states.
    Carried,
    /// Written into the workspace, deliberately not carried: this module has to
    /// state a reason, and that statement is what the guard checks.
    LeftBehind,
}

#[cfg(test)]
impl Written {
    pub(crate) fn carried(writer: &'static str, name: String, why: &'static str) -> Self {
        Self {
            writer,
            name,
            owed: Owed::Carried,
            why,
        }
    }

    pub(crate) fn left_behind(writer: &'static str, name: String, why: &'static str) -> Self {
        Self {
            writer,
            name,
            owed: Owed::LeftBehind,
            why,
        }
    }
}

/// The guard the writers call from their own tests, with the declaration of the
/// names they can write. Two things are checked, and both are about a person
/// being able to back up a workspace they just used:
///
/// * every declared name has to be one this module answers for — carried within
///   a ceiling, or left behind with a reason;
/// * nothing *wider* than a declared name may be accepted, so the whitelist
///   stays a set of shapes rather than growing a prefix that swallows whatever a
///   later writer happens to put there.
#[cfg(test)]
pub(crate) fn check_written(written: &[Written]) {
    for written in written {
        let answer = disposition(&written.name);
        let agrees = match (written.owed, &answer) {
            (Owed::Carried, Some(Disposition::Carried(limit))) => *limit > 0,
            (Owed::LeftBehind, Some(Disposition::LeftBehind { reason })) => {
                !reason.trim().is_empty()
            }
            _ => false,
        };
        assert!(
            agrees,
            "{} declares it can write {} ({}), but this backup answers {answer:?} for it. \
             A workspace file the backup cannot name stops the next export of the whole \
             workspace: teach `disposition` about this name, or fix the declaration.",
            written.writer, written.name, written.why
        );
        for wider in wider_than(&written.name) {
            assert_eq!(
                disposition(&wider),
                None,
                "{} declares {}, and this backup must not accept {wider} either: a declared \
                 name is a shape, not a prefix.",
                written.writer,
                written.name
            );
        }
    }
}

/// Names just past a declared one, none of which any writer declares: the same
/// name with a suffix appended, and the same name with its last path segment
/// shouted. Appending `x` is deliberately *not* among them: `doc` plus `x` is
/// `docx`, a real extension, and a guard that trips over a legal name would be a
/// worse guard than no guard.
#[cfg(test)]
fn wider_than(name: &str) -> [String; 2] {
    let shouted = match name.rsplit_once('/') {
        Some((directory, leaf)) => format!("{directory}/{}", leaf.to_uppercase()),
        None => name.to_uppercase(),
    };
    [format!("{name}.bak"), shouted]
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

    /// The private copy an interrupted import leaves in the staging area is
    /// *decided*, not unknown: it is never carried, and this module says in words
    /// why it may be left out. Every extension the importer reads is covered, so
    /// the answer does not depend on which file was interrupted.
    #[test]
    fn an_interrupted_imports_private_copy_is_named_as_left_behind() {
        let id = "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";
        let mut checked = 0;
        for extension in crate::source_imports::original_extensions() {
            let name = format!("import-staging/{id}.{extension}.snapshot");
            assert_eq!(file_limit(&name), None, "{name} must never be carried");
            match disposition(&name) {
                Some(Disposition::LeftBehind { reason }) => {
                    assert!(!reason.trim().is_empty(), "{name} has to say why")
                }
                other => panic!("the importer's own leftover has to be decided, not unknown: {name} -> {other:?}"),
            }
            checked += 1;
        }
        assert!(checked >= 11, "the importer reads at least its own eleven extensions: {checked}");
    }

    /// All three parts of the rule have to hold: the staging directory, the one
    /// suffix its writer appends, and a base that is exactly a name the importer
    /// reads. Anything else is unknown, and unknown stops the export.
    #[test]
    fn only_the_importers_own_leftover_is_left_behind() {
        let id = "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";
        for name in [
            format!("import-staging/{id}.pdf.snapshot.bak"),
            format!("import-staging/{id}.pdf.snapshotx"),
            format!("import-staging/{id}.pdf.snapshot.snapshot"),
            format!("import-staging/{}.pdf.snapshot", id.to_uppercase()),
            format!("import-staging/not-a-uuid.pdf.snapshot"),
            format!("import-staging/{id}.ogg.snapshot"),
            "import-staging/sub/dir.snapshot".to_owned(),
            format!("assets/{id}.pdf.snapshot"),
            format!("{id}.pdf.snapshot"),
            "assets/videos/narration-staging/2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7.wav.snapshot".to_owned(),
        ] {
            assert_eq!(
                disposition(&name),
                None,
                "{name} is not the importer's own leftover and must stay unknown"
            );
        }
    }

    /// `video::` owns where a render and its staging area live and this module
    /// scans those paths, so the two have to compose into the same name. Pinned
    /// here rather than both sides keeping a literal of the whole path.
    #[test]
    fn the_render_layout_this_module_scans_is_the_one_video_builds() {
        assert_eq!(format!("assets/{}", crate::video::RENDER_DIR), RENDER_ROOT);
        assert_eq!(
            format!("{RENDER_ROOT}/{}", crate::video::NARRATION_STAGING),
            NARRATION_STAGING
        );
    }

    #[test]
    fn short_render_layout_admits_only_the_owners_canonical_media_name() {
        let id = "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";
        assert_eq!(SHORT_VIDEO_ROOT, format!("assets/{}", shorts::MEDIA_ROOT));
        assert_eq!(file_limit(&format!("{SHORT_VIDEO_ROOT}/{id}.mp4")), Some(24 * MIB));
        for path in [
            SHORT_VIDEO_ROOT.to_owned(),
            format!("{SHORT_VIDEO_ROOT}/{id}.MP4"),
            format!("{SHORT_VIDEO_ROOT}/old/{id}.mp4"),
            format!("{SHORT_VIDEO_ROOT}/{}.mp4", id.to_uppercase()),
            format!("{SHORT_VIDEO_ROOT}/{}.mp4", uuid::Uuid::nil()),
        ] {
            assert_eq!(file_limit(&path), None, "{path}");
        }
    }

    #[test]
    fn cinematic_layout_admits_only_the_owners_canonical_media_name() {
        let id = "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";
        assert_eq!(CINEMATIC_ROOT, format!("assets/{}", cinematic::MEDIA_ROOT));
        assert_eq!(file_limit(&format!("{CINEMATIC_ROOT}/{id}.mp4")), Some(24 * MIB));
        for path in [
            CINEMATIC_ROOT.to_owned(),
            format!("{CINEMATIC_ROOT}/{id}.MP4"),
            format!("{CINEMATIC_ROOT}/staging/{id}.mp4"),
            format!("{CINEMATIC_ROOT}/{id}.wav"),
            format!("{CINEMATIC_ROOT}/{}.mp4", id.to_uppercase()),
        ] {
            assert_eq!(file_limit(&path), None, "{path}");
        }
    }

    /// Flat source and podcast files are still capped and containers are never entries.
    #[test]
    fn the_rules_that_came_before_are_unchanged() {
        let id = "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7";
        assert_eq!(file_limit(DATABASE), Some(MAX_TOTAL));
        assert_eq!(file_limit("providers.secrets.json"), Some(8 * MIB));
        assert_eq!(file_limit(&format!("assets/{id}.pdf")), Some(50 * MIB));
        assert_eq!(file_limit(&format!("import-staging/{id}.docx")), Some(50 * MIB));
        assert_eq!(file_limit(&format!("assets/podcasts/{id}.mp3")), Some(24 * MIB));
        assert_eq!(file_limit(&format!("assets/podcasts/{id}.wav")), Some(24 * MIB));
        // The containers themselves are never files in a backup: their contents
        // are selected by database reference.
        assert_eq!(file_limit("assets/videos"), None);
        assert_eq!(file_limit("assets/podcasts"), None);
    }

    /// The desktop's handoff is a carry-only envelope: the worker owns every
    /// interpretation, and a broken value is refused before the first write.
    #[test]
    fn a_ledger_handoff_is_parsed_but_a_broken_one_is_refused() {
        let value = serde_json::json!([{
            "object_uuid": "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a8",
            "at_ms": 7, "epoch": 1, "reason": "deleted"
        }])
        .to_string();
        let good = serde_json::json!({
            "format": HANDOFF_FORMAT, "version": 1,
            "ledgers": [{ "notebook_id": "2f1c9e0a-6f4b-4c1a-9c0d-2ba1e6d3f5a7", "value": value }],
        });
        match parse_handoff(good.to_string().as_bytes()) {
            HandoffState::Parsed(parsed) => {
                assert_eq!(parsed.ledgers.len(), 1);
                assert_eq!(parsed.ledgers[0].1.len(), 1);
            }
            _ => panic!("the desktop's own envelope must parse"),
        }
        for broken in [
            serde_json::json!({ "format": HANDOFF_FORMAT, "version": 2, "ledgers": [] }),
            serde_json::json!({ "format": HANDOFF_FORMAT, "version": 1, "error": "busy", "ledgers": [] }),
            serde_json::json!({ "format": HANDOFF_FORMAT, "version": 1, "ledgers": [{ "notebook_id": "", "value": "[]" }] }),
            serde_json::json!({ "format": HANDOFF_FORMAT, "version": 1, "ledgers": [{ "notebook_id": "book", "value": "not json" }] }),
        ] {
            assert!(
                matches!(parse_handoff(broken.to_string().as_bytes()), HandoffState::Unreadable),
                "{broken}"
            );
        }
        assert!(matches!(parse_handoff(b"{"), HandoffState::Unreadable));
    }

    /// The one file the desktop may stage is consumed, and anything else in the
    /// staging directory stops the restore.
    #[test]
    fn the_handoff_file_is_the_only_name_an_empty_stage_may_hold() {
        let area = tempfile::tempdir().unwrap();
        let stage = area.path().canonicalize().unwrap();
        let stage = stage.as_path();
        let handoff = serde_json::json!({ "format": HANDOFF_FORMAT, "version": 1, "ledgers": [] });
        fs::write(stage.join(HANDOFF_FILE), handoff.to_string()).unwrap();
        assert!(read_handoff(stage).unwrap().is_some());
        assert!(
            !stage.join(HANDOFF_FILE).exists(),
            "the handoff is consumed, never restored"
        );
        fs::write(stage.join("notes.txt"), "x").unwrap();
        assert!(
            read_handoff(stage).is_err(),
            "an unknown name means the stage is not fresh"
        );
    }

    /// A merge never grows the ledger past the live bound: the oldest tombstones
    /// fall out exactly like they do on a delete.
    #[test]
    fn a_merged_ledger_stays_within_the_live_bound() {
        let db = Connection::open_in_memory().unwrap();
        crate::store::initialize(&db).unwrap();
        let book = crate::store::create_notebook(&db, "handoff", "").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let entries = (0..LEDGER_LIMIT + 3)
            .map(|index| crate::personalization::repo::Revoked {
                object_uuid: format!("uuid-{index}"),
                at_ms: index as i64,
                epoch: 1,
                reason: "deleted".into(),
            })
            .collect::<Vec<_>>();
        let parsed = ParsedHandoff { ledgers: vec![(book.clone(), entries)] };
        let (merged, skipped, isolated) = merge_handoff(&db, &parsed).unwrap();
        assert_eq!((merged, skipped, isolated), (LEDGER_LIMIT + 3, 0, 0));
        let ledger = crate::personalization::repo::load_ledger(&db, &book).unwrap();
        assert_eq!(ledger.len(), LEDGER_LIMIT);
        assert_eq!(
            ledger[0].object_uuid, "uuid-3",
            "the oldest tombstones are the ones that fall out"
        );
    }
}
