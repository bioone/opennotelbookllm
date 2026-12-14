//! Render into a request-private sibling of assets, never into a published
//! directory. Swap under the same critical section as the SQLite commit.
use super::*;
use std::fs;

pub(super) struct RenderFiles {
    area: Option<tempfile::TempDir>,
    pub(super) prepared: PathBuf,
    live: PathBuf,
    previous: PathBuf,
    backed_up: bool,
    installed: bool,
}

// A short-lived Windows handle on an encoded clip can prevent its
// directory from being moved. Only retry the rename, never a provider
// call or the enclosing publication. All other errors propagate immediately.
pub(super) fn rename_render(from: &FsPath, to: &FsPath) -> std::io::Result<()> {
    retry_sharing_conflict(|| fs::rename(from, to))
}

fn retry_sharing_conflict(mut rename: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    for ms in [10, 25, 50, 100] {
        match rename() {
            Err(e) if cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33)) => {
                std::thread::sleep(std::time::Duration::from_millis(ms));
            }
            result => return result,
        }
    }
    rename()
}

fn io_error(error: std::io::Error) -> ApiError {
    eprintln!("video staging: {error}");
    ApiError::internal("无法准备视频版本，旧版本已保留")
}

fn carry_inputs(from: &FsPath, to: &FsPath, clips: bool) -> std::io::Result<()> {
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let name = entry.file_name();
        let target = to.join(&name);
        let file_type = entry.file_type()?;
        if !clips && file_type.is_dir() && name == CLIP_DIR {
            fs::create_dir(&target)?;
            carry_inputs(&entry.path(), &target, true)?;
        } else if file_type.is_file() {
            // The joined film is always recreated; do not copy that large output.
            if !clips && name == "final.mp4" {
                continue;
            }
            fs::copy(entry.path(), &target)?;
            let times = fs::FileTimes::new().set_modified(entry.metadata()?.modified()?);
            fs::File::options()
                .write(true)
                .open(target)?
                .set_times(times)?;
        } else {
            return Err(std::io::Error::other(
                "unexpected entry in render directory",
            ));
        }
    }
    Ok(())
}

impl RenderFiles {
    pub(super) fn prepare(state: &AppState, render: &str, replace: bool) -> Result<Self> {
        let live = video_dir(state, render);
        let workspace = state
            .assets
            .parent()
            .ok_or_else(|| ApiError::internal("工作区目录无效"))?;
        let area = tempfile::Builder::new()
            .prefix(".on-render-")
            .rand_bytes(24)
            .tempdir_in(workspace)
            .map_err(io_error)?;
        let prepared = area.path().join("prepared");
        let previous = area.path().join("previous");
        fs::create_dir(&prepared).map_err(io_error)?;
        if replace {
            if !fs::symlink_metadata(&live)
                .map_err(io_error)?
                .file_type()
                .is_dir()
            {
                return Err(ApiError::validation("原视频目录无效"));
            }
            carry_inputs(&live, &prepared, false).map_err(io_error)?;
        }
        Ok(Self {
            area: Some(area),
            prepared,
            live,
            previous,
            backed_up: false,
            installed: false,
        })
    }

    pub(super) fn intent(&self, replace: bool) -> Result<recovery::Intent> {
        recovery::Intent::snapshot(&self.prepared, &self.live, replace)
    }

    pub(super) fn install(&mut self, replace: bool) -> Result<()> {
        let parent = self
            .live
            .parent()
            .ok_or_else(|| ApiError::internal("视频目录无效"))?;
        fs::create_dir_all(parent).map_err(io_error)?;
        if replace {
            rename_render(&self.live, &self.previous).map_err(io_error)?;
            self.backed_up = true;
        }
        rename_render(&self.prepared, &self.live).map_err(io_error)?;
        self.installed = true;
        Ok(())
    }

    pub(super) fn committed(mut self) {
        self.installed = false;
        self.backed_up = false;
    }
}

impl Drop for RenderFiles {
    fn drop(&mut self) {
        let failed = (self.installed && rename_render(&self.live, &self.prepared).is_err())
            || (self.backed_up && rename_render(&self.previous, &self.live).is_err());
        if failed && let Some(area) = self.area.take() {
            // If the OS refuses rollback (e.g. a subsequently locked file on
            // Windows), never let TempDir delete the only copy of the old film.
            eprintln!("video rollback pending in {}", area.keep().display());
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::retry_sharing_conflict;

    #[test]
    fn sharing_conflict_retries_only_the_move_and_leaves_permanent_failures_visible() {
        let mut calls = 0;
        retry_sharing_conflict(|| {
            calls += 1;
            if calls == 1 {
                Err(std::io::Error::from_raw_os_error(32))
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(calls, 2);
        let mut calls = 0;
        let error = retry_sharing_conflict(|| {
            calls += 1;
            Err(std::io::Error::from_raw_os_error(3))
        })
        .unwrap_err();
        assert_eq!(calls, 1);
        assert_eq!(error.raw_os_error(), Some(3));
    }
}
