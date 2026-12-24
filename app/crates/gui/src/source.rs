//! Where the lines come from: the engine as a child process, or a file that is played back (`--replay`). Both run on
//! threads of their own; what they read is handed to `on_event`.

use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        mpsc::{self, RecvTimeoutError},
    },
    thread,
    time::Duration,
};

use platform::engine::{EngineConfig, EngineEvent, EngineState, StopReason};
use serde::Deserialize;

use crate::protocol::{self, Counts, Message, Problem, Request};

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Message(Box<Message>),
    /// What the tray shows, while the window is hidden and gets no views.
    Status {
        sentence: String,
        counts: Counts,
    },
    /// A new engine process runs: it knows nothing yet ([`Link::resend`]).
    Started,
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
}

/// The other end: takes requests until it is dropped, which ends the engine.
pub enum Link {
    Engine(Running),
    Replay(mpsc::Sender<Request>),
}

impl Link {
    pub fn send(&self, request: &Request) {
        match self {
            Link::Engine(running) => {
                running.kept.lock().expect("no writer panics").note(request);
                running.write(request);
            }
            Link::Replay(sender) => {
                let _ = sender.send(request.clone());
            }
        }
    }

    /// Tells an engine that was started again what the one before it knew.
    pub fn resend(&self) {
        if let Link::Engine(running) = self {
            let kept = running.kept.lock().expect("no writer panics");
            for request in kept.requests() {
                running.write(&request);
            }
        }
    }
}

pub struct Running {
    engine: platform::engine::Engine,
    kept: Mutex<Kept>,
}

impl Running {
    fn write(&self, request: &Request) {
        // Not running: it is told when it is ([`Link::resend`]).
        if let Err(e) = self.engine.send(request.line().trim_end()) {
            log::debug!("the engine takes no request now: {e}");
        }
    }
}

/// Whether the engine that was gone was started again by the supervisor. The window tries to start it again too, a
/// little later ([`crate::app`]), and must not end the new one then.
#[derive(Debug, Default)]
pub struct Revival {
    ended: bool,
    revived: bool,
}

impl Revival {
    pub fn heard(&mut self, event: &Event) {
        match event {
            Event::Ended(_) => {
                self.ended = true;
                self.revived = false;
            }
            Event::Started => self.revived |= std::mem::take(&mut self.ended),
            // It says it cannot work: "Try again" is a new start.
            Event::Message(message) if matches!(**message, Message::Problem(_)) => {
                self.revived = false;
            }
            _ => {}
        }
    }

    pub fn revived(&self) -> bool {
        self.revived
    }
}

/// What a new engine has to be told again.
#[derive(Default)]
struct Kept {
    hidden: bool,
    open: Option<String>,
}

impl Kept {
    fn note(&mut self, request: &Request) {
        match request {
            Request::Visible { on } => self.hidden = !on,
            Request::Open { id } => self.open = Some(id.clone()),
            Request::Close => self.open = None,
            // The engine keeps what was read and the mutes in a file of its own.
            Request::Read { .. } | Request::Mute { .. } | Request::Starter | Request::Quit => {}
        }
    }

    fn requests(&self) -> impl Iterator<Item = Request> {
        let hidden = self.hidden.then_some(Request::Visible { on: false });
        let open = self.open.clone().map(|id| Request::Open { id });
        hidden.into_iter().chain(open)
    }
}

/// Said when there is no program to run.
const NO_NODE: &str = "Machine monitor needs Node.js 22 or newer, and found none. Get it from https://nodejs.org, \
                       then start Machine monitor again.";

/// Starts the engine, which is started again whenever it ends ([`platform::engine`]). Its stderr goes into `log`.
pub fn start(
    engine: &Engine,
    log: PathBuf,
    on_event: impl Fn(Event) + Send + Sync + 'static,
) -> io::Result<Link> {
    let config = EngineConfig {
        program: engine.program.clone(),
        args: engine.args.iter().map(Into::into).collect(),
        log,
    };
    let on_event: OnEvent = Arc::new(on_event);
    let engine = platform::engine::Engine::start(config, move |event| heard(event, &*on_event))?;
    Ok(Link::Engine(Running {
        engine,
        kept: Mutex::default(),
    }))
}

/// What the process did, as the window understands it.
fn heard(event: EngineEvent, say: &dyn Fn(Event)) {
    match event {
        EngineEvent::Line(line) => {
            let message = protocol::read(&line).map(|m| Event::Message(Box::new(m)));
            if let Some(event) = message.or_else(|| status(&line)) {
                say(event);
            }
        }
        EngineEvent::State(EngineState::Starting) => {}
        EngineEvent::State(EngineState::Running) => say(Event::Started),
        EngineEvent::State(EngineState::Stopped(reason)) => say(Event::Ended(match reason {
            StopReason::NotFound => {
                // Said like the engine's own problems: trying again changes nothing.
                say(Event::Message(Box::new(Message::Problem(Problem {
                    title: "Node.js was not found".into(),
                    text: NO_NODE.into(),
                    ..Problem::default()
                }))));
                NO_NODE.into()
            }
            StopReason::Failed(why) => format!("it could not be started: {why}"),
            StopReason::Exited(code, last) => {
                log::info!("the engine's exit code: {code:?}");
                last
            }
        })),
    }
}

fn status(line: &str) -> Option<Event> {
    #[derive(Deserialize)]
    #[serde(tag = "type", rename_all = "lowercase")]
    enum Line {
        Status {
            #[serde(default)]
            sentence: String,
            #[serde(default)]
            counts: Counts,
        },
    }
    let Line::Status { sentence, counts } = serde_json::from_str(line.trim()).ok()?;
    Some(Event::Status { sentence, counts })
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

    /// The events of one start of `program`, up to the first [`Event::Ended`].
    fn events_of(program: PathBuf, test: &str) -> Vec<Event> {
        let engine = Engine {
            program,
            args: vec!["--version".into()],
        };
        let log = std::env::temp_dir().join(format!("mm-gui-{test}-{}.log", std::process::id()));
        let (sender, events) = mpsc::channel();
        let link = start(&engine, log.clone(), move |event| {
            let _ = sender.send(event);
        })
        .unwrap();
        let mut seen = Vec::new();
        while !matches!(seen.last(), Some(Event::Ended(_))) {
            seen.push(events.recv_timeout(Duration::from_secs(60)).unwrap());
        }
        link.send(&Request::Quit);
        link.resend();
        drop(link);
        let _ = fs::remove_file(log);
        seen
    }

    #[test]
    fn the_engine_is_a_child_whose_start_and_end_are_told() {
        // Any program that ends will do: cargo runs where the tests run.
        let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
        let seen = events_of(cargo.into(), "ends");
        assert_eq!(seen.first(), Some(&Event::Started), "{seen:?}");
    }

    #[test]
    fn a_missing_node_is_a_problem_that_says_what_to_get() {
        let seen = events_of("mm-no-such-program".into(), "missing");
        let Some(Event::Message(message)) = seen.first() else {
            panic!("{seen:?}");
        };
        let Message::Problem(problem) = &**message else {
            panic!("{seen:?}");
        };
        assert!(problem.text.contains("Node.js 22 or newer"));
        assert!(problem.text.contains("https://nodejs.org"));
    }

    #[test]
    fn a_line_becomes_a_message_or_a_status() {
        let (sender, events) = mpsc::channel();
        let say = move |event| sender.send(event).unwrap();
        for line in [
            r#"{"type":"status","sentence":"Quiet"}"#,
            r#"{"type":"view"}"#,
            r#"{"type":"of-a-newer-engine"}"#,
        ] {
            heard(EngineEvent::Line(line.into()), &say);
        }
        assert!(matches!(events.try_recv(), Ok(Event::Status { .. })));
        assert!(
            matches!(events.try_recv(), Ok(Event::Message(m)) if matches!(*m, Message::View(_)))
        );
        assert!(events.try_recv().is_err());
    }

    #[test]
    fn only_an_engine_that_came_back_is_left_running() {
        let problem = Event::Message(Box::new(Message::Problem(Problem::default())));
        let ended = Event::Ended(String::new());
        let mut revival = Revival::default();
        for (event, revived) in [
            (&Event::Started, false),
            (&ended, false),
            (&Event::Started, true),
            (&Event::Played, true),
            (&ended, false),
            (&Event::Started, true),
            (&problem, false),
        ] {
            revival.heard(event);
            assert_eq!(revival.revived(), revived, "{event:?}");
        }
    }

    #[test]
    fn a_status_line_is_understood_and_other_lines_are_not_taken_for_one() {
        let line = r#"{"type":"status","at":5,"sentence":"Quiet","counts":{"unread":2}}"#;
        let Some(Event::Status { sentence, counts }) = status(line) else {
            panic!("a status");
        };
        assert_eq!(
            (sentence.as_str(), counts.unread, counts.running),
            ("Quiet", 2, 0)
        );
        for other in [r#"{"type":"view","at":5}"#, "not json", ""] {
            assert_eq!(status(other), None, "{other}");
        }
    }

    #[test]
    fn a_new_engine_is_told_that_nobody_looks_and_what_is_open() {
        let mut kept = Kept::default();
        assert_eq!(kept.requests().count(), 0);
        for request in [
            Request::Visible { on: false },
            Request::Open { id: "j".into() },
            Request::Read { id: "all".into() },
        ] {
            kept.note(&request);
        }
        assert_eq!(
            kept.requests().collect::<Vec<_>>(),
            [
                Request::Visible { on: false },
                Request::Open { id: "j".into() }
            ]
        );
        kept.note(&Request::Visible { on: true });
        kept.note(&Request::Close);
        assert_eq!(kept.requests().count(), 0);
    }
}
