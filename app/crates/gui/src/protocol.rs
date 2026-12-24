//! What the engine says and what it is told (docs/app-protocol.md): one JSON object per line. Everything is optional
//! here: a field that is missing, null or unknown never costs the rest of the line.

use serde::{Deserialize, Deserializer, Serialize};

/// Null is the same as missing.
fn or_default<'de, D: Deserializer<'de>, T: Deserialize<'de> + Default>(
    d: D,
) -> Result<T, D::Error> {
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

/// A struct whose fields may all be missing or null.
macro_rules! lenient {
    ($(#[$meta:meta])* pub struct $name:ident { $($(#[$field_meta:meta])* pub $field:ident: $ty:ty,)* }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Default, PartialEq, Deserialize)]
        #[serde(default, rename_all = "camelCase")]
        pub struct $name {
            $($(#[$field_meta])* #[serde(deserialize_with = "or_default")] pub $field: $ty,)*
        }
    };
}

/// One line of the engine.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Message {
    Hello(Hello),
    View(Box<View>),
    Job(Box<Detail>),
    Notice(Notice),
    Problem(Problem),
    /// A type of a newer engine.
    #[serde(other)]
    Unknown,
}

lenient! {
    pub struct Hello {
        pub protocol: u32,
        pub version: String,
        pub demo: bool,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tone {
    Running,
    Waiting,
    Failed,
    Done,
    Warn,
    #[default]
    #[serde(other)]
    Quiet,
}

/// What an alert or a mute is about: `job`, `machine`, `project` or `alerts`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Target {
    #[serde(deserialize_with = "or_default")]
    pub kind: String,
    #[serde(deserialize_with = "or_default")]
    pub id: String,
}

lenient! {
    pub struct Fact {
        pub label: String,
        pub value: String,
    }
}

lenient! {
    /// No notices about `target` until `until`.
    pub struct Mute {
        pub target: Target,
        pub until: f64,
    }
}

lenient! {
    pub struct View {
        pub at: f64,
        pub sentence: String,
        pub notes: Vec<String>,
        pub counts: Counts,
        pub machines: Vec<Machine>,
        pub projects: Vec<Project>,
        pub jobs: Vec<Job>,
        pub alerts: Vec<Alert>,
        pub figures: Vec<Figure>,
        pub mutes: Vec<Mute>,
        /// The config file is wrong now; everything else is from the last good one.
        pub problem: Option<Problem>,
    }
}

lenient! {
    pub struct Counts {
        pub running: u32,
        pub waiting: u32,
        pub failed: u32,
        pub unread: u32,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MachineState {
    Busy,
    Offline,
    Disabled,
    Maintenance,
    #[default]
    #[serde(other)]
    Idle,
}

impl MachineState {
    /// Nothing can run there now.
    pub fn is_away(self) -> bool {
        matches!(self, Self::Offline | Self::Disabled | Self::Maintenance)
    }
}

lenient! {
    pub struct Machine {
        pub id: String,
        pub name: String,
        pub os: String,
        pub form: String,
        pub controller: bool,
        pub state: MachineState,
        pub words: String,
        pub since: Option<f64>,
        pub cpu: Option<f64>,
        pub memory: Option<f64>,
        pub gpu: Option<f64>,
        pub cores: Option<f64>,
        pub memory_gb: Option<f64>,
        pub memory_used_gb: Option<f64>,
        pub disk_free_gb: Option<f64>,
        pub disk_gb: Option<f64>,
        pub power: Option<String>,
        pub battery: Option<f64>,
        pub history: History,
        pub jobs: Vec<String>,
        pub waiting: Vec<String>,
        pub facts: Vec<Fact>,
    }
}

lenient! {
    pub struct History {
        pub cpu: Vec<Option<f64>>,
        pub memory: Vec<Option<f64>>,
        pub gpu: Vec<Option<f64>>,
    }
}

lenient! {
    pub struct Project {
        pub id: String,
        pub name: String,
        pub known: bool,
        pub sentence: String,
        pub running: u32,
        pub waiting: u32,
        pub failed: u32,
        pub jobs: Vec<String>,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobState {
    Running,
    Waiting,
    Failed,
    Passed,
    Cancelled,
    #[default]
    #[serde(other)]
    Stale,
}

lenient! {
    pub struct Job {
        pub id: String,
        pub title: String,
        pub sub: String,
        pub kind: String,
        pub project: String,
        pub worktree: String,
        pub machine: Option<String>,
        pub state: JobState,
        pub tone: Tone,
        pub words: String,
        pub why: String,
        pub started: Option<f64>,
        pub queued: Option<f64>,
        pub ended: Option<f64>,
        pub percent: Option<f64>,
        pub fixed: bool,
    }
}

impl Job {
    /// Failed, and nothing has repaired it since.
    pub fn is_broken(&self) -> bool {
        self.state == JobState::Failed && !self.fixed
    }
}

lenient! {
    pub struct Alert {
        pub id: String,
        pub tone: Tone,
        pub title: String,
        pub text: String,
        pub at: f64,
        pub unread: bool,
        pub target: Target,
    }
}

lenient! {
    pub struct Figure {
        pub id: String,
        pub title: String,
        pub sentence: String,
        pub facts: Vec<Fact>,
        pub rows: Vec<FigureRow>,
    }
}

lenient! {
    pub struct FigureRow {
        pub label: String,
        pub value: String,
        pub tone: Tone,
        /// A second line about it.
        pub note: String,
        /// The jobs it stands for, when it stands for jobs.
        pub jobs: Option<RowJobs>,
    }
}

lenient! {
    /// How many jobs went where they were meant to, how many somewhere else, and how many are on no machine.
    #[derive(Copy)]
    pub struct RowJobs {
        pub planned: u32,
        pub other: u32,
        pub none: u32,
    }
}

/// A job that is open: its fields of the view again, and all there is to know about it.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct Detail {
    #[serde(flatten)]
    pub job: Job,
    #[serde(flatten)]
    pub more: More,
}

lenient! {
    pub struct More {
        pub found: bool,
        pub command: String,
        pub facts: Vec<Fact>,
        pub timeline: Vec<Moment>,
        pub failures: Vec<String>,
        pub log: Log,
        pub notes: Vec<String>,
    }
}

lenient! {
    pub struct Moment {
        pub at: Option<f64>,
        pub title: String,
        pub text: String,
        pub tone: Tone,
    }
}

lenient! {
    pub struct Log {
        pub lines: Vec<String>,
        pub path: String,
        pub at: Option<f64>,
    }
}

lenient! {
    pub struct Notice {
        pub id: String,
        pub tone: Tone,
        pub title: String,
        pub text: String,
        pub target: Target,
    }
}

lenient! {
    pub struct Problem {
        pub title: String,
        pub text: String,
        pub path: String,
        pub errors: Vec<ConfigError>,
        /// There is no config, and the engine can write a first one (`Request::Starter`).
        pub starter: bool,
    }
}

lenient! {
    pub struct ConfigError {
        /// Where it is in the file, or nothing.
        pub place: String,
        pub text: String,
    }
}

/// Reads one line. `None`: it says nothing this app understands, which is logged and never an error.
pub fn read(line: &str) -> Option<Message> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    match serde_json::from_str(line) {
        Ok(Message::Unknown) => None,
        Ok(message) => Some(message),
        Err(e) => {
            log::warn!("a line of the engine was not understood: {e}");
            None
        }
    }
}

/// What the app tells the engine.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Request {
    Open {
        id: String,
    },
    Close,
    Visible {
        on: bool,
    },
    /// The id of an alert, or `all`.
    Read {
        id: String,
    },
    /// No notice for what `target` covers before `until` (Unix seconds); a past time lifts it.
    Mute {
        target: Target,
        until: u64,
    },
    /// Write a first config with only this computer.
    Starter,
    Quit,
}

impl Request {
    pub fn line(&self) -> String {
        let mut line = serde_json::to_string(self).expect("plain strings and flags");
        line.push('\n');
        line
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_fields_and_types_and_bad_lines_cost_nothing() {
        let line = r#"{"type":"view","at":5,"moon":{"phase":1},"machines":[{"id":"a","state":"sleepwalking","cpu":null,"new":[1]}],"jobs":null}"#;
        let Some(Message::View(view)) = read(line) else {
            panic!("a view");
        };
        assert_eq!(view.machines[0].state, MachineState::Idle);
        assert_eq!(view.machines[0].cpu, None);
        assert!(view.jobs.is_empty());
        for nothing in [
            "",
            "   ",
            "{",
            "[1]",
            "null",
            r#"{"type":"weather","x":1}"#,
            r#"{"at":5}"#,
            r#"{"type":"view","jobs":7}"#,
        ] {
            assert_eq!(read(nothing), None, "{nothing}");
        }
    }

    #[test]
    fn a_job_that_is_open_has_the_fields_of_the_view_and_more() {
        let line = r#"{"type":"job","id":"j","found":true,"title":"npm test","state":"failed","fixed":false,"failures":["a","b"],"log":{"lines":["x"],"path":"/tmp/x.log","at":null},"timeline":[{"at":4,"title":"Started"}]}"#;
        let Some(Message::Job(detail)) = read(line) else {
            panic!("a job");
        };
        assert!(detail.more.found && detail.job.is_broken());
        assert_eq!(detail.more.failures.len(), 2);
        assert_eq!(detail.more.timeline[0].at, Some(4.0));
        assert_eq!(detail.more.log.lines, ["x"]);
    }

    #[test]
    fn requests_are_one_line_each() {
        let open = Request::Open { id: "a\nb".into() };
        assert_eq!(open.line(), "{\"type\":\"open\",\"id\":\"a\\nb\"}\n");
        assert_eq!(Request::Close.line(), "{\"type\":\"close\"}\n");
        let hidden = Request::Visible { on: false };
        assert_eq!(hidden.line(), "{\"type\":\"visible\",\"on\":false}\n");
        let mute = Request::Mute {
            target: Target {
                kind: "machine".into(),
                id: "build-box".into(),
            },
            until: 1_798_078_675,
        };
        assert_eq!(
            mute.line(),
            "{\"type\":\"mute\",\"target\":{\"kind\":\"machine\",\"id\":\"build-box\"},\"until\":1798078675}\n"
        );
    }
}
