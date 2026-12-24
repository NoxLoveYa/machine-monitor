//! The engine: a hidden child process that speaks in lines, restarted when it ends. What the lines say is the
//! caller's business.

mod job;
mod lines;
mod log;

use std::{
    ffi::OsString,
    io::{self, BufReader, Write},
    mem,
    os::windows::{
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    ptr,
    sync::{Arc, Mutex, MutexGuard, mpsc},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use windows_sys::Win32::{
    Foundation::WAIT_OBJECT_0,
    System::Threading::{
        CREATE_NO_WINDOW, CreateEventW, INFINITE, SetEvent, WaitForMultipleObjects,
        WaitForSingleObject,
    },
};

const MAX_LINE: usize = 16 * 1024 * 1024;
const LOG_CAP: u64 = 1024 * 1024;
const FIRST_WAIT: Duration = Duration::from_secs(1);
const LONGEST_WAIT: Duration = Duration::from_secs(30);
/// A run this long was not a crash loop: the next restart is quick again.
const STABLE: Duration = Duration::from_secs(30);
/// How long the engine has to end by itself once its stdin is closed.
const GRACE_MS: u32 = 2000;

#[derive(Debug, Clone)]
pub struct EngineConfig {
    /// Looked up on `PATH` when it is a bare name such as `node`.
    pub program: PathBuf,
    pub args: Vec<OsString>,
    /// Stderr goes here; see [`crate::paths::engine_log`].
    pub log: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineState {
    Starting,
    Running,
    /// A restart follows after a wait of 1 s, doubling to 30 s.
    Stopped(StopReason),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StopReason {
    /// The program is not there (node is not installed).
    NotFound,
    /// It could not be started.
    Failed(String),
    /// It ended on its own, with this exit code and this last line of its stderr (may be empty).
    Exited(Option<i32>, String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineEvent {
    State(EngineState),
    /// One line of stdout, without its end.
    Line(String),
}

struct Shared {
    /// To the writer thread of the running child.
    input: Mutex<Option<mpsc::Sender<String>>>,
    /// Signalled once, by drop.
    stop: OwnedHandle,
}

impl Shared {
    fn input(&self) -> MutexGuard<'_, Option<mpsc::Sender<String>>> {
        self.input.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn stopping(&self, wait: Duration) -> bool {
        // SAFETY: the event is open as long as `self`.
        let result =
            unsafe { WaitForSingleObject(self.stop.as_raw_handle(), wait.as_millis() as u32) };
        result == WAIT_OBJECT_0
    }
}

/// The supervised engine. Dropping it closes the engine's stdin, waits up to 2 s, then ends it.
pub struct Engine {
    shared: Arc<Shared>,
    supervisor: Option<JoinHandle<()>>,
}

impl Engine {
    /// Starts the program. `on_event` runs on the engine's own threads, one call at a time and in order; it must
    /// not wait for the thread that may drop the `Engine`.
    pub fn start(
        config: EngineConfig,
        on_event: impl Fn(EngineEvent) + Send + Sync + 'static,
    ) -> io::Result<Self> {
        // SAFETY: null attributes and name; a manual-reset event, not yet signalled.
        let stop = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
        if stop.is_null() {
            return Err(io::Error::last_os_error());
        }
        let shared = Arc::new(Shared {
            input: Mutex::new(None),
            // SAFETY: the handle was just opened and nothing else owns it.
            stop: unsafe { OwnedHandle::from_raw_handle(stop) },
        });
        let for_thread = Arc::clone(&shared);
        let on_event = Arc::new(on_event);
        let supervisor = thread::Builder::new()
            .name("engine".into())
            .spawn(move || supervise(&config, &for_thread, &on_event))?;
        Ok(Self {
            shared,
            supervisor: Some(supervisor),
        })
    }

    /// Queues one line (the `\n` is added) and returns at once. Fails when no engine is running.
    pub fn send(&self, line: &str) -> io::Result<()> {
        let not_running =
            || io::Error::new(io::ErrorKind::NotConnected, "the engine is not running");
        self.shared
            .input()
            .as_ref()
            .ok_or_else(not_running)?
            .send(format!("{line}\n"))
            .map_err(|_| not_running())
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        // Closing stdin asks the engine to end.
        self.shared.input().take();
        // SAFETY: the event is open as long as `shared`.
        if unsafe { SetEvent(self.shared.stop.as_raw_handle()) } == 0 {
            ::log::error!("cannot stop the engine: {}", io::Error::last_os_error());
            return; // the job object still ends it with the app
        }
        if let Some(supervisor) = self.supervisor.take()
            && supervisor.join().is_err()
        {
            ::log::warn!("the engine thread panicked");
        }
    }
}

fn next_wait(previous: Duration, ran: Duration) -> Duration {
    if ran >= STABLE || previous.is_zero() {
        FIRST_WAIT
    } else {
        (previous * 2).min(LONGEST_WAIT)
    }
}

fn supervise<F: Fn(EngineEvent) + Send + Sync + 'static>(
    config: &EngineConfig,
    shared: &Shared,
    on_event: &Arc<F>,
) {
    let mut wait = Duration::ZERO;
    while !shared.stopping(wait) {
        on_event(EngineEvent::State(EngineState::Starting));
        let started = Instant::now();
        let Some(reason) = run_once(config, shared, on_event) else {
            return;
        };
        on_event(EngineEvent::State(EngineState::Stopped(reason)));
        wait = next_wait(wait, started.elapsed());
    }
}

/// One life of the child. `None` when it ended because the app asked.
fn run_once<F: Fn(EngineEvent) + Send + Sync + 'static>(
    config: &EngineConfig,
    shared: &Shared,
    on_event: &Arc<F>,
) -> Option<StopReason> {
    let failed = |e: io::Error| Some(StopReason::Failed(e.to_string()));
    let spawned = Command::new(&config.program)
        .args(&config.args)
        // Node commits about 8 MB for each thread of its pool; a machine may ask for many, the engine needs few.
        .env("UV_THREADPOOL_SIZE", "4")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Some(StopReason::NotFound),
        Err(e) => return failed(e),
    };
    let job = match job::Job::around(&child) {
        Ok(job) => job,
        Err(e) => {
            // Without the job it could outlive the app: do not run it.
            end(&mut child);
            return failed(e);
        }
    };
    let (Some(stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        end(&mut child);
        return failed(io::Error::other("the engine has no pipes"));
    };

    let (sender, receiver) = mpsc::channel();
    *shared.input() = Some(sender);
    on_event(EngineEvent::State(EngineState::Running));

    let log_path = config.log.clone();
    let said = Arc::new(Mutex::new(String::new()));
    let on_line = Arc::clone(on_event);
    let threads = [
        thread::Builder::new()
            .name("engine-in".into())
            .spawn(move || write_lines(stdin, receiver)),
        thread::Builder::new()
            .name("engine-out".into())
            .spawn(move || {
                lines::read_lines(BufReader::new(stdout), MAX_LINE, |line| {
                    on_line(EngineEvent::Line(line));
                });
            }),
        thread::Builder::new().name("engine-err".into()).spawn({
            let said = Arc::clone(&said);
            move || {
                let last = log::CappedLog::open(&log_path, LOG_CAP).drain(stderr);
                *said.lock().unwrap_or_else(|e| e.into_inner()) = last;
            }
        }),
    ];

    let handles = [child.as_raw_handle(), shared.stop.as_raw_handle()];
    let all_started = threads.iter().all(Result::is_ok);
    // SAFETY: both handles are open for the whole wait.
    let signalled =
        all_started.then(|| unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) });
    let asked = signalled == Some(WAIT_OBJECT_0 + 1);
    // Closes stdin, also when the drop came before the sender was stored.
    shared.input().take();
    if asked {
        // SAFETY: the process handle is open as long as `child`.
        unsafe { WaitForSingleObject(child.as_raw_handle(), GRACE_MS) };
    }
    // Ends what is left, and what the engine started: their copies of the pipes close and the threads end.
    drop(job);
    let status = end(&mut child);
    for thread in threads.into_iter().flatten() {
        if thread.join().is_err() {
            ::log::warn!("an engine pipe thread panicked");
        }
    }
    if asked {
        None
    } else if !all_started {
        failed(io::Error::other("cannot start the pipe threads"))
    } else {
        let last = mem::take(&mut *said.lock().unwrap_or_else(|e| e.into_inner()));
        Some(StopReason::Exited(status, last))
    }
}

/// Kills the child if it still runs and collects its exit code.
fn end(child: &mut Child) -> Option<i32> {
    // Fails when it already ended, which is fine.
    let _ = child.kill();
    match child.wait() {
        Ok(status) => status.code(),
        Err(e) => {
            ::log::warn!("cannot wait for the engine: {e}");
            None
        }
    }
}

/// Writes queued lines until the sender is dropped (which closes stdin) or the engine stops reading.
fn write_lines(mut stdin: ChildStdin, lines: mpsc::Receiver<String>) {
    for line in lines {
        if stdin.write_all(line.as_bytes()).is_err() || stdin.flush().is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests;
