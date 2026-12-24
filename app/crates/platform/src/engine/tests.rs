//! The child of these tests is this test binary running `child`, told what to do by a `mode:` argument.

use std::{
    io::{BufRead, Read},
    path::Path,
    sync::mpsc::{Receiver, channel},
};

use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE};

use super::*;

const PATIENCE: Duration = Duration::from_secs(30);

#[test]
#[ignore = "the child process of the other tests"]
fn child() {
    let Some(mode) = std::env::args().find_map(|a| a.strip_prefix("mode:").map(str::to_owned))
    else {
        return;
    };
    // The test harness leaves its own text on the first line.
    println!("\nready");
    match mode.as_str() {
        "echo" => {
            for line in std::io::stdin().lock().lines() {
                println!("echo {}", line.unwrap());
            }
            eprintln!("stdin closed");
        }
        "crash" => std::process::exit(3),
        // Ignores a closed stdin, and starts a process of its own.
        "hang" => {
            let mut grandchild = Command::new("ping")
                .args(["-n", "120", "127.0.0.1"])
                .stdout(Stdio::null())
                .spawn()
                .unwrap();
            println!("grandchild {}", grandchild.id());
            let _ = std::io::stdin().read_to_end(&mut Vec::new());
            grandchild.wait().unwrap();
        }
        _ => panic!("unknown mode"),
    }
    std::process::exit(0);
}

fn config(mode: &str, log: &Path) -> EngineConfig {
    let test = concat!(module_path!(), "::child");
    // Test names have no crate part.
    let test = test.split_once("::").unwrap().1;
    EngineConfig {
        program: std::env::current_exe().unwrap(),
        args: [
            test,
            "--exact",
            "--ignored",
            "--nocapture",
            &format!("mode:{mode}"),
        ]
        .into_iter()
        .map(Into::into)
        .collect(),
        log: log.to_owned(),
    }
}

fn start(config: EngineConfig) -> (Engine, Receiver<EngineEvent>) {
    let (events, received) = channel();
    let events = Mutex::new(events);
    let engine = Engine::start(config, move |event| {
        let _ = events.lock().unwrap().send(event);
    })
    .unwrap();
    (engine, received)
}

/// The next event that `want` accepts.
fn wait_for<T>(events: &Receiver<EngineEvent>, want: impl Fn(&EngineEvent) -> Option<T>) -> T {
    loop {
        let event = events.recv_timeout(PATIENCE).expect("the event came");
        if let Some(found) = want(&event) {
            return found;
        }
    }
}

fn line(events: &Receiver<EngineEvent>, prefix: &str) -> String {
    wait_for(events, |e| match e {
        EngineEvent::Line(line) => line.strip_prefix(prefix).map(str::to_owned),
        EngineEvent::State(_) => None,
    })
}

fn state(events: &Receiver<EngineEvent>) -> EngineState {
    wait_for(events, |e| match e {
        EngineEvent::State(state) => Some(state.clone()),
        EngineEvent::Line(_) => None,
    })
}

/// A handle to wait on a process by, taken while it lives.
fn watch(pid: u32) -> OwnedHandle {
    // SAFETY: a null result is checked below.
    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    assert!(!handle.is_null(), "{}", io::Error::last_os_error());
    // SAFETY: just opened, owned by nothing else.
    unsafe { OwnedHandle::from_raw_handle(handle) }
}

fn ended(process: &OwnedHandle) -> bool {
    // SAFETY: the handle is open.
    let result = unsafe { WaitForSingleObject(process.as_raw_handle(), 30_000) };
    result == WAIT_OBJECT_0
}

#[test]
fn lines_go_both_ways_and_a_drop_closes_stdin() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("engine.log");
    let (engine, events) = start(config("echo", &log));
    assert_eq!(state(&events), EngineState::Starting);
    assert_eq!(state(&events), EngineState::Running);
    engine.send("one").unwrap();
    engine.send("deux é").unwrap();
    assert_eq!(line(&events, "echo "), "one");
    assert_eq!(line(&events, "echo "), "deux é");
    drop(engine);
    // It ended by itself and was not restarted.
    assert_eq!(
        std::fs::read_to_string(&log).unwrap().trim(),
        "stdin closed"
    );
    assert!(
        events
            .try_iter()
            .all(|e| !matches!(e, EngineEvent::State(_)))
    );
}

#[test]
fn a_crash_is_followed_by_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, events) = start(config("crash", &dir.path().join("engine.log")));
    for _ in 0..2 {
        assert_eq!(state(&events), EngineState::Starting);
        assert_eq!(state(&events), EngineState::Running);
        assert_eq!(
            state(&events),
            EngineState::Stopped(StopReason::Exited(Some(3), String::new()))
        );
    }
    drop(engine); // in the middle of a wait
}

#[test]
fn a_missing_program_is_its_own_reason() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = config("echo", &dir.path().join("engine.log"));
    config.program = "no-such-program-machine-monitor".into();
    let (engine, events) = start(config);
    assert_eq!(state(&events), EngineState::Starting);
    assert_eq!(state(&events), EngineState::Stopped(StopReason::NotFound));
    assert!(engine.send("x").is_err());
}

#[test]
fn a_drop_ends_a_hanging_engine_and_what_it_started() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, events) = start(config("hang", &dir.path().join("engine.log")));
    let grandchild = watch(line(&events, "grandchild ").parse().unwrap());
    drop(engine);
    assert!(ended(&grandchild));
}

#[test]
fn closing_the_job_kills_the_child() {
    let mut child = Command::new("ping")
        .args(["-n", "120", "127.0.0.1"])
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let job = job::Job::around(&child).unwrap();
    assert!(child.try_wait().unwrap().is_none());
    let process = watch(child.id());
    drop(job);
    assert!(ended(&process));
    child.wait().unwrap();
}

#[test]
fn the_wait_grows_from_one_to_thirty_seconds() {
    let crash = Duration::from_secs(2);
    let mut wait = Duration::ZERO;
    let waits: Vec<u64> = (0..7)
        .map(|_| {
            wait = next_wait(wait, crash);
            wait.as_secs()
        })
        .collect();
    assert_eq!(waits, [1, 2, 4, 8, 16, 30, 30]);
    assert_eq!(next_wait(wait, STABLE), FIRST_WAIT);
}
