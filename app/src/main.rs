#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! The desktop app. It starts the engine and shows what it says.
//!
//! `--replay <file.jsonl>` plays a file instead. `--engine <script>` names the engine's script, `--demo` and
//! `--config <file>` are handed on to it. `--light` starts in the light theme.

mod logger;

use std::{path::PathBuf, process::ExitCode};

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

/// `bin/machine-monitor.mjs` in one of the folders above the exe or the working folder.
fn find_script() -> PathBuf {
    let script = PathBuf::from("bin").join("machine-monitor.mjs");
    let exe = std::env::current_exe().ok();
    let start = [exe, std::env::current_dir().ok()];
    start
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
            _ => return Err(format!("unknown option {arg}")),
        }
    }
    if launch.replay.is_none() {
        let script = script.unwrap_or_else(find_script);
        let mut args = vec![script.to_string_lossy().into_owned(), "engine".into()];
        args.extend(rest);
        launch.engine = Some(Engine {
            program: "node".into(),
            args,
            dir: None,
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
