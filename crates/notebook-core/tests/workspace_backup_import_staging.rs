//! What a workspace backup does with an import that was interrupted.
//!
//! `source_imports::assets::Asset::snapshot` copies the staged file into
//! `import-staging/<uuid>.<ext>.snapshot` while hashing it, and `Snapshot`'s drop
//! removes that copy, so only a killed import leaves one behind. The staging
//! scan used to read `<uuid>.<ext>.snapshot` as the extension `pdf.snapshot`,
//! find no rule for it, and stop the whole backup — the same defect class as the
//! render directory `assets/videos`.
//!
//! This file pins the decision that was made instead: the leftover copy is left
//! out of a backup on purpose, the staged original it was copied from is
//! carried, and a name in the staging area that is none of those shapes is still
//! refused loudly rather than tolerated.
use open_notebook_core::{store, workspace_backup};
use rusqlite::Connection;
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
};

/// One workspace the desktop could have left behind after a killed import: the
/// staged original the picker wrote, and the hashed private copy the import made
/// of it before the process died.
struct Fixture {
    area: tempfile::TempDir,
    data: PathBuf,
    staged: String,
    snapshot: String,
}

impl Fixture {
    fn new() -> Self {
        let area = tempfile::tempdir().unwrap();
        let data = area.path().join("workspace");
        fs::create_dir(&data).unwrap();
        let db = Connection::open(data.join("notebook.sqlite3")).unwrap();
        store::initialize(&db).unwrap();
        drop(db);
        let id = uuid::Uuid::new_v4().to_string();
        let staged = format!("import-staging/{id}.pdf");
        let snapshot = format!("{staged}.snapshot");
        fs::create_dir_all(data.join("import-staging")).unwrap();
        // Identical bytes: the copy is a byte-for-byte copy of the staged file,
        // which is what makes leaving it out of a backup cost nothing.
        fs::write(data.join(&staged), b"%PDF-1.7\nstaged original").unwrap();
        fs::write(data.join(&snapshot), b"%PDF-1.7\nstaged original").unwrap();
        Self {
            area,
            data,
            staged,
            snapshot,
        }
    }

    fn write(&self, relative: &str, bytes: &[u8]) {
        let path = self.data.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn export(&self, name: &str) -> std::result::Result<PathBuf, String> {
        let bundle = self.area.path().join(name);
        workspace_backup::export(&self.data, &bundle)
            .map(|()| bundle)
            .map_err(|error| error.to_string())
    }

    fn restore(&self, bundle: &Path, name: &str) -> std::result::Result<PathBuf, String> {
        let staging = self.area.path().join(name);
        fs::create_dir(&staging).unwrap();
        workspace_backup::unpack(bundle, &staging)
            .map(|()| staging)
            .map_err(|error| error.to_string())
    }
}

/// The manifest as the archive itself writes it, so a test can say which files a
/// backup claims to carry instead of inferring it from the disk.
fn manifest_of(bundle: &Path) -> Vec<String> {
    let mut archive = zip::ZipArchive::new(fs::File::open(bundle).unwrap()).unwrap();
    let manifest: Value = serde_json::from_reader(archive.by_name("manifest.json").unwrap()).unwrap();
    manifest["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|name| name.as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn a_leftover_import_snapshot_does_not_stop_a_backup() {
    let fixture = Fixture::new();
    let bundle = fixture
        .export("中断的导入.onworkspace")
        .expect("a leftover import snapshot must not stop a workspace backup");
    let files = manifest_of(&bundle);
    assert!(
        files.contains(&fixture.staged),
        "the staged original the person picked is part of the workspace, and a retry needs it: {files:?}"
    );
    assert!(
        !files.contains(&fixture.snapshot),
        "the private copy is left out on purpose, so a backup must not claim to carry it: {files:?}"
    );
    // Leaving it out is a stated decision, not a silent drop: the manifest names
    // the file it did not carry and says why.
    let left: Value = {
        let mut archive = zip::ZipArchive::new(fs::File::open(&bundle).unwrap()).unwrap();
        serde_json::from_reader(archive.by_name("manifest.json").unwrap()).unwrap()
    };
    let why = left["left_behind"][&fixture.snapshot]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    assert!(
        !why.trim().is_empty(),
        "the backup has to say why the copy may be left out: {left}"
    );
}

#[test]
fn the_leftover_copy_is_left_out_of_the_restored_workspace() {
    let fixture = Fixture::new();
    let bundle = fixture.export("中断的导入.onworkspace").unwrap();
    let staging = fixture.restore(&bundle, "restore").unwrap();
    assert_eq!(
        fs::read(staging.join(&fixture.staged)).unwrap(),
        b"%PDF-1.7\nstaged original",
        "the staged original survives the round trip"
    );
    assert!(
        !staging.join(&fixture.snapshot).exists(),
        "the private copy is not part of what a backup restores"
    );
}

/// The reason the copy can be left out has to be a property, not a hope: the
/// bytes it holds are the bytes of the staged original, and that file is the one
/// a backup carries. Without this, leaving the copy out would be a silent drop.
#[test]
fn the_leftover_copy_holds_nothing_the_backup_does_not_already_carry() {
    let fixture = Fixture::new();
    let bundle = fixture.export("中断的导入.onworkspace").unwrap();
    let staging = fixture.restore(&bundle, "restore").unwrap();
    assert_eq!(
        fs::read(staging.join(&fixture.staged)).unwrap(),
        fs::read(fixture.data.join(&fixture.snapshot)).unwrap(),
        "every byte the left-behind copy holds is carried under the staged name"
    );
}

/// A name in the staging area that is not a staged original and not a leftover
/// copy is still refused: the new rule is a shape, not a hole in the whitelist.
#[test]
fn a_staging_name_that_is_neither_shape_is_still_refused() {
    for unknown in [
        "import-staging/notes.txt".to_owned(),
        // A snapshot only ever belongs to a staged original the importer could
        // have read: a canonical uuid and an extension it accepts.
        format!("import-staging/{}.pdf.snapshot.bak", uuid::Uuid::new_v4()),
        "import-staging/not-a-uuid.pdf.snapshot".to_owned(),
        format!("import-staging/{}.ogg.snapshot", uuid::Uuid::new_v4()),
        format!(
            "import-staging/{}.pdf.snapshot",
            uuid::Uuid::new_v4().to_string().to_uppercase()
        ),
    ] {
        let fixture = Fixture::new();
        fixture.write(&unknown, b"a name no importer writes");
        let error = fixture
            .export("未知名字.onworkspace")
            .expect_err("the staging whitelist must not widen to any name at all");
        assert!(
            error.contains(&unknown),
            "the refusal has to name the file it refused: {error}"
        );
    }
}

/// Left out means left out, and said out loud: an archive that carries the
/// private copy anyway, or that drops it without a reason, is refused. Leaving a
/// file out is only allowed as a stated decision, and the statement is checked on
/// the way back in rather than trusted.
#[test]
fn an_archive_whose_manifest_contradicts_itself_is_refused() {
    let fixture = Fixture::new();
    let bundle = fixture.export("中断的导入.onworkspace").unwrap();
    let carried_copy = |manifest: &mut Value| {
        manifest["files"]
            .as_array_mut()
            .unwrap()
            .push(Value::String(fixture.snapshot.clone()));
    };

    // Carried *and* recorded as left behind: the manifest contradicts itself.
    let contradictory = fixture.area.path().join("矛盾.onworkspace");
    rewrite(&bundle, &contradictory, Some(&fixture.snapshot), carried_copy);
    let error = fixture
        .restore(&contradictory, "restore-contradictory")
        .expect_err("a backup cannot both carry a file and claim to have left it out");
    assert!(error.contains("自相矛盾"), "{error}");

    // Carried while the record says it was not. No export of this version writes
    // the copy into a backup, so a restore refuses it instead of inventing it.
    let inscribed = fixture.area.path().join("带上副本.onworkspace");
    rewrite(&bundle, &inscribed, Some(&fixture.snapshot), |manifest| {
        carried_copy(manifest);
        manifest["left_behind"]
            .as_object_mut()
            .unwrap()
            .remove(&fixture.snapshot);
    });
    let error = fixture
        .restore(&inscribed, "restore-inscribed")
        .expect_err("a left-behind name is not one this version carries");
    assert!(error.contains("未经支持的路径"), "{error}");

    // Dropped without a reason: the claim itself is what is refused.
    let unexplained = fixture.area.path().join("没有理由.onworkspace");
    rewrite(&bundle, &unexplained, None, |manifest| {
        manifest["left_behind"][&fixture.snapshot] = Value::String(String::new());
    });
    let error = fixture
        .restore(&unexplained, "restore-unexplained")
        .expect_err("a backup that drops a file has to say why");
    assert!(error.contains("没有说明为什么"), "{error}");
}

/// Rewrites a manifest and, when `extra` names one, adds that entry to the
/// archive as well, so the archive stays internally consistent and only what the
/// closure changes is questionable.
fn rewrite(bundle: &Path, target: &Path, extra: Option<&str>, mutate: impl FnOnce(&mut Value)) {
    use std::io::{Read, Write};
    let mut source = zip::ZipArchive::new(fs::File::open(bundle).unwrap()).unwrap();
    let mut manifest: Value =
        serde_json::from_reader(source.by_name("manifest.json").unwrap()).unwrap();
    mutate(&mut manifest);
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let mut writer = zip::ZipWriter::new(fs::File::create(target).unwrap());
    writer.start_file("manifest.json", options).unwrap();
    writer
        .write_all(&serde_json::to_vec(&manifest).unwrap())
        .unwrap();
    let mut bytes = Vec::new();
    for index in 0..source.len() {
        let mut entry = source.by_index(index).unwrap();
        let name = entry.name().unwrap().into_owned();
        if name == "manifest.json" {
            continue;
        }
        bytes.clear();
        entry.read_to_end(&mut bytes).unwrap();
        writer.start_file(name, options).unwrap();
        writer.write_all(&bytes).unwrap();
    }
    if let Some(extra) = extra {
        writer.start_file(extra, options).unwrap();
        writer.write_all(b"%PDF-1.7\nstaged original").unwrap();
    }
    writer.finish().unwrap();
}
