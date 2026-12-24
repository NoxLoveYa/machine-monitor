#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! The desktop app. It starts the engine and shows what it says.
//!
//! `--replay <file.jsonl>` plays a file instead. `--engine <script>` names the engine's script, `--demo` and
//! `--config <file>` are handed on to it. `--light` starts in the light theme, `--tray` without a window.

mod logger;

use std::{
    path::{Path, PathBuf},
    process::ExitCode,
};

use gui::{Launch, source::Engine};

fn main() -> ExitCode {
    logger::start();
    let launch = match launch(std::env::args().skip(1)) {
        Ok(launch) => launch,
        Err(e) => {
            log::error!("{e}");
            return ExitCode::from(2);
        }
    };
    match gui::run(launch) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            log::error!("{e}");
            ExitCode::FAILURE
        }
    }
}

/// `bin/machine-monitor.mjs`: in the `engine` folder next to the exe (installed), else in one of the folders above the
/// exe or the working folder (the repository).
fn find_script(exe: Option<PathBuf>, cwd: Option<PathBuf>) -> PathBuf {
    let script = PathBuf::from("bin").join("machine-monitor.mjs");
    let installed = exe
        .as_deref()
        .and_then(Path::parent)
        .map(|dir| dir.join("engine").join(&script))
        .filter(|path| path.is_file());
    if let Some(path) = installed {
        return path;
    }
    [exe, cwd]
        .iter()
        .flatten()
        .flat_map(|path| path.ancestors())
        .map(|dir| dir.join(&script))
        .find(|path| path.is_file())
        .unwrap_or(script)
}

fn launch(mut args: impl Iterator<Item = String>) -> Result<Launch, String> {
    let mut launch = Launch::default();
    let mut script = None;
    let mut rest = Vec::new();
    while let Some(arg) = args.next() {
        let mut value = |name: &str| args.next().ok_or(format!("{name} needs a value"));
        match arg.as_str() {
            "--replay" => launch.replay = Some(value("--replay")?.into()),
            "--engine" => script = Some(PathBuf::from(value("--engine")?)),
            "--config" => rest.extend([arg.clone(), value("--config")?]),
            "--demo" => rest.push(arg),
            "--light" => launch.light = true,
            gui::TRAY_ARG => launch.tray = true,
            _ => return Err(format!("unknown option {arg}")),
        }
    }
    if launch.replay.is_none() {
        let script = script.unwrap_or_else(|| {
            find_script(std::env::current_exe().ok(), std::env::current_dir().ok())
        });
        let mut args = vec![script.to_string_lossy().into_owned(), "engine".into()];
        args.extend(rest);
        launch.engine = Some(Engine {
            program: "node".into(),
            args,
        });
    }
    Ok(launch)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of(args: &[&str]) -> Result<Launch, String> {
        launch(args.iter().map(|a| (*a).to_owned()))
    }

    #[test]
    fn a_file_is_played_without_an_engine() {
        let launch = of(&["--replay", "busy.jsonl", "--light"]).unwrap();
        assert_eq!(launch.replay, Some("busy.jsonl".into()));
        assert!(launch.light && launch.engine.is_none());
    }

    #[test]
    fn the_engine_next_to_the_exe_comes_before_the_repository() {
        let dir = std::env::temp_dir().join(format!("mm-find-{}", std::process::id()));
        let script = Path::new("bin").join("machine-monitor.mjs");
        let exe = dir.join("app").join("machine-monitor.exe");
        for root in [dir.clone(), dir.join("app").join("engine")] {
            let found = find_script(Some(exe.clone()), None);
            std::fs::create_dir_all(root.join("bin")).unwrap();
            std::fs::write(root.join(&script), "").unwrap();
            assert_ne!(found, root.join(&script));
            assert_eq!(find_script(Some(exe.clone()), None), root.join(&script));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_start_into_the_tray_is_told() {
        assert!(of(&["--tray", "--demo"]).unwrap().tray);
        assert!(!of(&["--demo"]).unwrap().tray);
    }

    #[test]
    fn the_engine_gets_its_options() {
        let engine = of(&["--engine", "x.mjs", "--demo", "--config", "c.json"]);
        let engine = engine.unwrap().engine.unwrap();
        assert_eq!(
            engine.args,
            ["x.mjs", "engine", "--demo", "--config", "c.json"]
        );
        assert!(of(&["--replay"]).is_err());
        assert!(of(&["--what"]).is_err());
    }
}
