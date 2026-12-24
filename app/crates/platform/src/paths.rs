//! Where the app keeps its files.

use std::path::PathBuf;

const APP_DIR: &str = "machine-monitor";

fn under(variable: &str, file: &str) -> Option<PathBuf> {
    let base = std::env::var_os(variable).filter(|v| !v.is_empty())?;
    Some(PathBuf::from(base).join(APP_DIR).join(file))
}

/// `%APPDATA%\machine-monitor\app.json`. `None` if the OS gives no such folder.
pub fn settings_file() -> Option<PathBuf> {
    under("APPDATA", "app.json")
}

/// `%LOCALAPPDATA%\machine-monitor\engine.log`, the engine's stderr.
pub fn engine_log() -> Option<PathBuf> {
    under("LOCALAPPDATA", "engine.log")
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn files_are_in_the_app_folder() {
        let settings = settings_file().expect("a test host has APPDATA");
        assert!(settings.ends_with(Path::new("machine-monitor").join("app.json")));
        let log = engine_log().expect("a test host has LOCALAPPDATA");
        assert!(log.ends_with(Path::new("machine-monitor").join("engine.log")));
    }
}
