//! Reads of the app's own cache folder. The fs plugin resolves every path its permissions name on
//! each call, about 24 ms on macOS, which the many small reads of opening a document add up to.

use std::io;
use std::path::{Component, Path};

use tauri::Manager;

const CACHE_FOLDER: &str = "cache";

/// The bytes of the cache file at `path`, relative to the app's local data folder as the frontend
/// names it (`cachePath` in `src/app/cache`).
#[tauri::command]
pub async fn read_cache_file(
    app: tauri::AppHandle,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || read_inside_cache(&root, Path::new(&path)))
        .await
        .map_err(|error| error.to_string())?
        .map(tauri::ipc::Response::new)
        .map_err(|error| error.to_string())
}

/// Reads a file of the cache folder in `root`, and nothing a `..` or a symlink leads to outside it.
fn read_inside_cache(root: &Path, path: &Path) -> io::Result<Vec<u8>> {
    let outside = || io::Error::new(io::ErrorKind::PermissionDenied, "not a cache file");
    if !path
        .components()
        .all(|part| matches!(part, Component::Normal(_)))
    {
        return Err(outside());
    }
    let cache = root.join(CACHE_FOLDER).canonicalize()?;
    let file = root.join(path).canonicalize()?;
    if !file.starts_with(&cache) {
        return Err(outside());
    }
    std::fs::read(file)
}

#[cfg(test)]
mod tests {
    use std::io::ErrorKind;
    use std::path::Path;

    use super::read_inside_cache;

    fn data_folder() -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("cache/v1")).unwrap();
        std::fs::write(root.path().join("cache/v1/font"), b"font").unwrap();
        std::fs::write(root.path().join("secret"), b"secret").unwrap();
        root
    }

    fn error_kind(root: &Path, path: &str) -> ErrorKind {
        read_inside_cache(root, Path::new(path)).unwrap_err().kind()
    }

    #[test]
    fn reads_a_cache_file() {
        let root = data_folder();
        let read = read_inside_cache(root.path(), Path::new("cache/v1/font")).unwrap();
        assert_eq!(read, b"font");
        assert_eq!(
            error_kind(root.path(), "cache/v1/missing"),
            ErrorKind::NotFound
        );
    }

    #[test]
    fn refuses_files_outside_the_cache_folder() {
        let root = data_folder();
        let absolute = root.path().join("secret");
        for path in [
            "secret",
            "cache/../secret",
            "cache/v1/../../secret",
            absolute.to_str().unwrap(),
        ] {
            assert_eq!(
                error_kind(root.path(), path),
                ErrorKind::PermissionDenied,
                "{path}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlink_that_leaves_the_cache_folder() {
        let root = data_folder();
        std::os::unix::fs::symlink(
            root.path().join("secret"),
            root.path().join("cache/v1/link"),
        )
        .unwrap();
        assert_eq!(
            error_kind(root.path(), "cache/v1/link"),
            ErrorKind::PermissionDenied
        );
    }
}
