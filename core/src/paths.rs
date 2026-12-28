use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Resolve the Cargo workspace/repository root when `exe_dir` resides inside a `target/`
/// build directory (e.g., `target/release`, `target/debug`, or `target/<triple>/release`).
pub fn resolve_repo_root(exe_dir: &Path) -> Option<PathBuf> {
    for ancestor in exe_dir.ancestors() {
        if ancestor.file_name().and_then(|n| n.to_str()) == Some("target")
            && let Some(parent) = ancestor.parent()
            && (parent.join("Cargo.toml").exists()
                || parent.join("data").exists()
                || parent.join("models").exists())
        {
            return Some(parent.to_path_buf());
        }
    }
    None
}

/// Resolve an application runtime directory (`data` or `models`) with the following priority:
/// 1. Explicit environment variable override (e.g. `LPS_DATA_DIR` / `LPS_MODELS_DIR`).
/// 2. Sibling directory next to the executable (`exe_dir/<folder_name>`), for standalone installs.
/// 3. Repository root (`<repo>/<folder_name>`) when invoked from a Cargo `target/` directory.
/// 4. Fallback to `exe_dir/<folder_name>`.
pub fn resolve_app_dir(env_var: &str, folder_name: &str, exe_dir: &Path) -> PathBuf {
    resolve_app_dir_with_override(std::env::var_os(env_var), folder_name, exe_dir)
}

fn resolve_app_dir_with_override(
    env_override: Option<OsString>,
    folder_name: &str,
    exe_dir: &Path,
) -> PathBuf {
    if let Some(val) = env_override
        && !val.is_empty()
    {
        return PathBuf::from(val);
    }

    let standalone = exe_dir.join(folder_name);
    if standalone.exists() {
        return standalone;
    }

    if let Some(repo_root) = resolve_repo_root(exe_dir) {
        return repo_root.join(folder_name);
    }

    standalone
}

/// Collect deduplicated candidate directories for locating runtime shared libraries
/// (`pdfium.dll`, `onnxruntime.dll`) across standalone and Cargo `target/` layouts.
pub fn collect_library_search_dirs(models_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push_unique = |dir: PathBuf| {
        if !dirs.iter().any(|existing: &PathBuf| existing == &dir) {
            dirs.push(dir);
        }
    };

    if let Some(dir) = models_dir {
        push_unique(dir.to_path_buf());
    }

    if let Ok(exe_path) = std::env::current_exe()
        && let Some(exe_dir) = exe_path.parent()
    {
        push_unique(exe_dir.to_path_buf());
        if let Some(repo_root) = resolve_repo_root(exe_dir) {
            push_unique(repo_root);
        }
    }

    push_unique(PathBuf::from("."));
    dirs
}

/// Initialize (or reuse) a single process-wide ONNX Runtime environment without panicking if
/// `onnxruntime` is absent. Searches `ORT_DYLIB_PATH`, `model_dirs`, `exe_dir`, `repo_root`,
/// CWD, and finally the OS loader. Sharing one `OnceLock` prevents `ort::init_from` conflicts
/// when both GLiNER and PaddleOCR load in the same host process.
pub(crate) fn init_ort_environment(
    app_name: &str,
    model_dirs: &[&Path],
) -> Result<ort::environment::Environment, String> {
    use std::sync::OnceLock;

    static SHARED_ORT_ENV: OnceLock<ort::environment::Environment> = OnceLock::new();
    if let Some(env) = SHARED_ORT_ENV.get() {
        return Ok(env.clone());
    }

    let dll_name = format!(
        "{}onnxruntime{}",
        std::env::consts::DLL_PREFIX,
        std::env::consts::DLL_SUFFIX
    );

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(explicit) = std::env::var_os("ORT_DYLIB_PATH")
        && !explicit.is_empty()
    {
        candidates.push(PathBuf::from(explicit));
    }

    for dir in model_dirs {
        let candidate = dir.join(&dll_name);
        if candidate.exists() && !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    }

    for dir in collect_library_search_dirs(None) {
        let candidate = dir.join(&dll_name);
        if candidate.exists() && !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    }

    // Final fallback delegates to the OS dynamic library search path without panicking.
    let bare = PathBuf::from(&dll_name);
    if !candidates.contains(&bare) {
        candidates.push(bare);
    }

    let mut last_err = String::from("ONNX Runtime shared library not found");
    for candidate in candidates {
        match ort::init_from(&candidate) {
            Ok(builder) => {
                let env = builder
                    .with_name(app_name)
                    .with_telemetry(false)
                    .build()
                    .map_err(|e| format!("Failed to initialize ORT environment: {e}"))?;
                let _ = SHARED_ORT_ENV.set(env.clone());
                return Ok(SHARED_ORT_ENV.get().cloned().unwrap_or(env));
            }
            Err(err) => {
                last_err = format!(
                    "Failed loading ONNX Runtime from {}: {err}",
                    candidate.display()
                );
            }
        }
    }

    Err(last_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn resolves_repo_root_dirs_from_cargo_target_release() {
        let root = tempdir().expect("tempdir");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("write Cargo.toml");
        let exe_dir = root.path().join("target").join("release");
        std::fs::create_dir_all(&exe_dir).expect("create target/release");

        let data = resolve_app_dir_with_override(None, "data", &exe_dir);
        let models = resolve_app_dir_with_override(None, "models", &exe_dir);
        assert_eq!(data, root.path().join("data"));
        assert_eq!(models, root.path().join("models"));
    }

    #[test]
    fn resolves_repo_root_dirs_from_nested_target_triple_dir() {
        let root = tempdir().expect("tempdir");
        std::fs::create_dir_all(root.path().join("data")).expect("create data");
        let exe_dir = root
            .path()
            .join("target")
            .join("x86_64-pc-windows-msvc")
            .join("release");
        std::fs::create_dir_all(&exe_dir).expect("create target/triple/release");

        let data = resolve_app_dir_with_override(None, "data", &exe_dir);
        assert_eq!(data, root.path().join("data"));
    }

    #[test]
    fn prefers_standalone_sibling_dir_when_present_or_outside_target() {
        let standalone = tempdir().expect("tempdir");
        std::fs::create_dir_all(standalone.path().join("data")).expect("create data");

        assert_eq!(
            resolve_app_dir_with_override(None, "data", standalone.path()),
            standalone.path().join("data")
        );
        // Even if models/ does not exist yet in standalone dir, stays beside exe.
        assert_eq!(
            resolve_app_dir_with_override(None, "models", standalone.path()),
            standalone.path().join("models")
        );
    }

    #[test]
    fn env_override_takes_precedence() {
        let dir = tempdir().expect("tempdir");
        let custom = dir.path().join("custom_data");
        let resolved = resolve_app_dir_with_override(
            Some(custom.as_os_str().to_os_string()),
            "data",
            dir.path(),
        );
        assert_eq!(resolved, custom);
    }
}
