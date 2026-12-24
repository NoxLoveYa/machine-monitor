//! Where the lines come from: the engine as a child process, or a file that is played back (`--replay`). Both run on
//! threads of their own; what they read is handed to `on_event`.

use std::{
    collections::HashMap,
    fs,
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex,
        mpsc::{self, RecvTimeoutError},
    },
    thread,
    time::Duration,
};

use crate::protocol::{self, Message, Request};

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Message(Box<Message>),
    /// The engine is gone; its last words, if it had any.
    Ended(String),
    /// A file was played to its end: no news is no trouble.
    Played,
}

type OnEvent = Arc<dyn Fn(Event) + Send + Sync>;

/// How to start the engine.
#[derive(Debug, Clone, PartialEq)]
pub struct Engine {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// The folder it starts in.
    pub dir: Option<PathBuf>,
}

/// The other end: takes requests until it is dropped, which ends the engine.
pub enum Link {
    Engine(Running),
    Replay(mpsc::Sender<Request>),
}

impl Link {
    pub fn send(&self, request: &Request) {
        match self {
            Link::Engine(engine) => {
                let mut stdin = engine.stdin.lock().expect("no writer panics");
                if let Some(pipe) = stdin.as_mut()
                    && let Err(e) = pipe
                        .write_all(request.line().as_bytes())
                        .and_then(|()| pipe.flush())
                {
                    log::warn!("the engine takes no more requests: {e}");
                    *stdin = None;
                }
            }
            Link::Replay(sender) => {
                let _ = sender.send(request.clone());
            }
        }
    }
}

pub struct Running {
    child: Child,
    stdin: Mutex<Option<ChildStdin>>,
}

/// The engine ends when its stdin closes; one that does not is ended.
const PATIENCE: Duration = Duration::from_millis(1500);

impl Drop for Running {
    fn drop(&mut self) {
        if let Ok(stdin) = self.stdin.get_mut() {
            stdin.take();
        }
        let step = Duration::from_millis(25);
        for _ in 0..PATIENCE.as_millis() / step.as_millis() {
            match self.child.try_wait() {
                Ok(Some(_)) | Err(_) => return,
                Ok(None) => thread::sleep(step),
            }
        }
        log::warn!("the engine did not end by itself");
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Starts the engine without a window of its own.
pub fn start(
    engine: &Engine,
    on_event: impl Fn(Event) + Send + Sync + 'static,
) -> io::Result<Link> {
    let on_event: OnEvent = Arc::new(on_event);
    let mut command = Command::new(&engine.program);
    command
        .args(&engine.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = &engine.dir {
        command.current_dir(dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn()?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().expect("piped");
    let stderr = child.stderr.take().expect("piped");

    let said = thread::Builder::new()
        .name("engine-log".into())
        .spawn(move || {
            let mut last = String::new();
            for line in lines(stderr) {
                log::info!("engine: {line}");
                if !line.trim().is_empty() {
                    last = line;
                }
            }
            last
        })?;
    thread::Builder::new()
        .name("engine-lines".into())
        .spawn(move || {
            for line in lines(stdout) {
                if let Some(message) = protocol::read(&line) {
                    on_event(Event::Message(Box::new(message)));
                }
            }
            on_event(Event::Ended(said.join().unwrap_or_default()));
        })?;
    Ok(Link::Engine(Running {
        child,
        stdin: Mutex::new(stdin),
    }))
}

/// Lines of a pipe, also ones that are not UTF-8.
fn lines(pipe: impl io::Read) -> impl Iterator<Item = String> {
    let mut reader = BufReader::new(pipe);
    std::iter::from_fn(move || {
        let mut line = Vec::new();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => None,
            Ok(_) => Some(String::from_utf8_lossy(&line).trim_end().to_owned()),
        }
    })
}

/// The longest pause between two views of a file.
const LONGEST_PAUSE: f64 = 3.0;

/// Plays the lines of a file: the views in the pace they were made, a `job` when it is asked for.
pub fn replay(path: &Path, on_event: impl Fn(Event) + Send + Sync + 'static) -> io::Result<Link> {
    let text = fs::read_to_string(path)?;
    let (sender, requests) = mpsc::channel();
    thread::Builder::new()
        .name("replay".into())
        .spawn(move || play(&text, &requests, &on_event))?;
    Ok(Link::Replay(sender))
}

fn play(text: &str, requests: &mpsc::Receiver<Request>, on_event: &dyn Fn(Event)) {
    let mut details = HashMap::new();
    let mut open: Option<String> = None;
    let mut last_at: Option<f64> = None;
    let say = |message: Message| on_event(Event::Message(Box::new(message)));
    // The details are known from the start: a job can be opened before its line was played.
    for message in text.lines().rev().filter_map(protocol::read) {
        if let Message::Job(detail) = message {
            details.insert(detail.job.id.clone(), detail);
        }
    }
    let answer = |id: &str| {
        let detail = details.get(id).cloned().unwrap_or_else(|| {
            let mut none = protocol::Detail::default();
            none.job.id = id.to_owned();
            Box::new(none)
        });
        say(Message::Job(detail));
    };
    for message in text.lines().filter_map(protocol::read) {
        if let Message::View(view) = &message {
            let pause = last_at.map_or(0.0, |at| (view.at - at).clamp(0.0, LONGEST_PAUSE));
            last_at = Some(view.at);
            let until = std::time::Instant::now() + Duration::from_secs_f64(pause);
            loop {
                let left = until.saturating_duration_since(std::time::Instant::now());
                match requests.recv_timeout(left) {
                    Ok(Request::Open { id }) => {
                        answer(&id);
                        open = Some(id);
                    }
                    Ok(Request::Close) => open = None,
                    Ok(_) => {}
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        }
        match message {
            Message::Job(detail) if open.as_ref() != Some(&detail.job.id) => {}
            message => say(message),
        }
    }
    on_event(Event::Played);
    for request in requests {
        if let Request::Open { id } = request {
            answer(&id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_is_played_and_answers_what_is_opened() {
        let text = concat!(
            r#"{"type":"hello","protocol":1}"#,
            "\nnot json\n",
            r#"{"type":"view","at":10,"sentence":"one"}"#,
            "\n",
            r#"{"type":"job","id":"j","found":true,"command":"npm test"}"#,
            "\n",
            r#"{"type":"view","at":10,"sentence":"two"}"#,
        );
        let (sender, requests) = mpsc::channel();
        for id in ["j", "gone"] {
            sender.send(Request::Open { id: id.into() }).unwrap();
        }
        drop(sender);
        let seen = Mutex::new(Vec::new());
        play(text, &requests, &|event| seen.lock().unwrap().push(event));
        let seen = seen.into_inner().unwrap();
        let of = |f: &dyn Fn(&Message) -> Option<String>| -> Vec<String> {
            let messages = seen.iter().filter_map(|e| match e {
                Event::Message(m) => f(m),
                _ => None,
            });
            messages.collect()
        };
        let jobs = of(&|m| match m {
            Message::Job(d) => Some(format!("{} {}", d.job.id, d.more.found)),
            _ => None,
        });
        assert_eq!(jobs[..2], ["j true", "gone false"]);
        assert!(
            seen.iter()
                .any(|e| matches!(e, Event::Message(m) if matches!(**m, Message::Hello(_))))
        );
    }

    #[test]
    fn the_engine_is_a_child_that_ends_with_its_stdin() {
        // Any program that reads lines and answers will do: cargo runs where the tests run, and prints one line.
        let engine = Engine {
            program: std::env::var_os("CARGO")
                .unwrap_or_else(|| "cargo".into())
                .into(),
            args: vec!["--version".into()],
            dir: None,
        };
        let (sender, events) = mpsc::channel();
        let link = start(&engine, move |event| sender.send(event).unwrap()).unwrap();
        let ended = events.recv_timeout(Duration::from_secs(20)).unwrap();
        assert!(matches!(ended, Event::Ended(_)), "{ended:?}");
        link.send(&Request::Quit);
    }
}
