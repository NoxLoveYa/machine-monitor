//! What an engine said: the fixtures of the engine's tests (`test/fixtures/app`, from its demo, all names invented),
//! and what those lack, made from them after docs/app-protocol.md.

pub use gui::protocol::View;
use gui::protocol::{self, ConfigError, Detail, Job, JobState, MachineState, Message, Problem};

/// The folder of the logs that is on this computer.
pub const LOGS: &str = "/srv/logs/runs";

/// A running and a waiting job that the engine sent in full.
pub const RUNNING: &str = "run:workstation/job-journal/demo-run";
pub const WAITING: &str = "run:workstation/job-journal/demo-wait";
/// A failure of a test run, with a command and a log file.
pub const TESTS_FAILED: &str = "run:workstation/job-journal/demo-web-failed";

const BUSY: &str = include_str!("../../../../../../test/fixtures/app/busy.jsonl");
const IDLE: &str = include_str!("../../../../../../test/fixtures/app/idle.jsonl");
const AWAY: &str = include_str!("../../../../../../test/fixtures/app/away.jsonl");

fn view(lines: &str) -> View {
    let mut all = lines.lines().filter_map(protocol::read);
    all.find_map(|m| match m {
        Message::View(view) => Some(*view),
        _ => None,
    })
    .expect("a view")
}

/// Five projects at once on three machines.
pub fn busy() -> View {
    view(BUSY)
}

pub fn idle() -> View {
    view(IDLE)
}

pub fn away() -> View {
    view(AWAY)
}

/// Nothing runs, and nothing failed lately.
pub fn quiet() -> View {
    let mut view = idle();
    view.jobs.retain(|j| j.state != JobState::Failed);
    view.counts.failed = 0;
    view
}

/// The same without an alert.
pub fn calm() -> View {
    let mut view = quiet();
    view.alerts.clear();
    view.counts.unread = 0;
    view
}

/// What the engine says of a config with ten errors.
pub fn broken_config() -> Problem {
    let errors = [
        (
            "steering.desktopWaitMinutes",
            "a number of minutes from 1 to 1440",
        ),
        (
            "projects[0].id",
            "use lowercase letters, digits, \"-\" or \"_\" (max 32)",
        ),
        (
            "projects[1].presets.rust-crago",
            "unknown preset (known: rust-cargo, step-log)",
        ),
        ("machines[1].ssh", "use \"[user@]host\""),
        (
            "machines[3] (mac).projects.web",
            "unknown project (known: shop, api)",
        ),
        (
            "machines[0].os",
            "must be \"windows\", \"macos\" or \"linux\"",
        ),
        ("machines[1].intervalMs", "at least 5000 for ssh machines"),
        ("machines[2].id", "\"build-box\" is used twice"),
        ("machines[3].persistent", "true or false"),
        (
            "machines[3] (mac), entry \"helth\"",
            "unknown collector \"helth\" (known: cargo-tests, dotnet, ghidra, health, job-journal, msbuild, processes, top, xcode)",
        ),
    ];
    let errors = errors.map(|(place, text)| ConfigError {
        place: place.into(),
        text: text.into(),
    });
    Problem {
        title: "The config file has 10 errors".into(),
        text: "The monitor starts by itself once the file is good.".into(),
        path: format!("{LOGS}/config.json"),
        errors: errors.into(),
        starter: false,
    }
}

pub fn no_config() -> Problem {
    Problem {
        title: "No machines yet".into(),
        text: "There is no config file, which lists the machines. Begin with this computer, and add the others to the file later.".into(),
        path: format!("{LOGS}/config.json"),
        starter: true,
        ..Problem::default()
    }
}

/// The monitor runs on with the config it had.
pub fn busy_with_broken_config() -> View {
    let problem = Problem {
        text: "The last good one is still in use.".into(),
        ..broken_config()
    };
    View {
        problem: Some(problem),
        ..busy()
    }
}

pub fn all_away() -> View {
    let mut view = quiet();
    let words = [
        "Not answering since 09:12",
        "Disabled: no jobs before Friday",
        "In maintenance: new disk",
    ];
    let states = [
        MachineState::Offline,
        MachineState::Disabled,
        MachineState::Maintenance,
    ];
    for (machine, (state, words)) in view.machines.iter_mut().zip(states.into_iter().zip(words)) {
        machine.state = state;
        machine.words = words.into();
        machine.cpu = None;
    }
    view.sentence = "No machine is free.".into();
    view
}

/// `count` jobs, the first ones as they are.
pub fn many(count: usize) -> View {
    let mut view = busy();
    let end = view.at;
    let words = ["check", "test", "build --release", "clippy", "doc"];
    while view.jobs.len() < count {
        let i = view.jobs.len();
        let project = view.projects[i % view.projects.len()].id.clone();
        let failed = i % 9 == 4;
        view.jobs.push(Job {
            id: format!("run:old/{i}"),
            title: format!("cargo {} part-{i}", words[i % words.len()]),
            sub: "Build Box, fastest free".into(),
            project,
            machine: Some("build-box".into()),
            state: if failed {
                JobState::Failed
            } else {
                JobState::Passed
            },
            words: if failed { "Failed, exit 101" } else { "Done" }.into(),
            started: Some(end - 7200.0 - i as f64 * 240.0),
            ended: Some(end - 7000.0 - i as f64 * 240.0),
            ..Job::default()
        });
    }
    view
}

/// The machines of the sample again under other names.
pub fn machines(count: usize) -> View {
    let mut view = busy();
    let names = ["Render Tower", "Travel Laptop", "Lab Mac"];
    for i in view.machines.len()..count {
        let mut machine = view.machines[i % 3].clone();
        machine.id = format!("extra-{i}");
        machine.name = names[i % 3].into();
        machine.waiting.clear();
        machine.jobs.truncate(1);
        view.machines.push(machine);
    }
    view.machines.truncate(count);
    view
}

/// The jobs split over `count` machines, the last of them with a long name and no job.
pub fn split(count: usize) -> View {
    let mut view = busy();
    let rows = &mut view.figures[0].rows;
    let outside = rows.pop().expect("the jobs on no machine");
    let own = rows.clone();
    rows.truncate(count);
    for i in rows.len()..count {
        let mut row = own[i % 3].clone();
        row.label = format!("Render Tower {i}");
        rows.push(row);
    }
    if count == 1 {
        // A whole window on one machine: its keys are thin.
        rows[0].value = "95 jobs, 100 %".into();
        rows[0].jobs = Some(protocol::RowJobs {
            planned: 86,
            other: 9,
            none: 0,
        });
    }
    if count > 3 {
        let last = rows.last_mut().expect("a machine");
        last.label = "The old laptop in the workshop that only runs the nightly benchmarks and the long renders".into();
        last.value = "No job".into();
        last.note.clear();
        last.jobs = Some(protocol::RowJobs::default());
    }
    rows.push(outside);
    view
}

/// The journal is read, and empty.
pub fn no_jobs() -> View {
    let mut view = idle();
    view.jobs.clear();
    view.figures.truncate(1);
    let split = &mut view.figures[0];
    split.sentence = "No job recorded yet".into();
    split.rows.clear();
    split.facts[0].value =
        "Each machine gets a line here once the scheduler has started a job".into();
    view
}

/// All about a job: the engine's own sample, or one with a command and a log file.
pub fn detail(id: &str) -> Detail {
    let sent = BUSY.lines().filter_map(protocol::read);
    let sent = sent.filter_map(|m| match m {
        Message::Job(detail) => Some(*detail),
        _ => None,
    });
    let own = sent.into_iter().find(|d| d.job.id == id);
    let job = busy().jobs.into_iter().find(|j| j.id == id);
    match (own, job) {
        (Some(own), _) => own,
        (None, None) => Detail {
            job: Job {
                id: id.into(),
                ..Job::default()
            },
            ..Detail::default()
        },
        (None, Some(job)) => made_up(job),
    }
}

fn made_up(job: Job) -> Detail {
    let mut detail = Detail::default();
    let fact = |label: &str, value: &str| protocol::Fact {
        label: label.into(),
        value: value.into(),
    };
    let step = |at: Option<f64>, title: &str, text: &str, tone| protocol::Moment {
        at,
        title: title.into(),
        text: text.into(),
        tone,
    };
    use protocol::Tone::{Failed, Quiet};
    let start = job.started;
    let more = &mut detail.more;
    more.found = true;
    more.command = "npm test -- --ci --reporter dot --shard 2/4".into();
    more.log.path = format!("{LOGS}/checkout-0417.log");
    more.log.at = job.ended;
    more.facts = vec![
        fact("Machine", "Studio Mac"),
        fact("Placement", "fastest free: Studio Mac before Build Box"),
        fact("Passed over", "Workstation slot taken"),
        fact("Exit code", "1"),
        fact("Peak memory", "1.4 GB"),
    ];
    more.timeline = vec![
        step(start.map(|t| t - 14.0), "Requested", "", Quiet),
        step(
            start,
            "Started on Studio Mac",
            "checkout copied in 9 s",
            Quiet,
        ),
    ];
    if job.state == JobState::Failed {
        more.failures = vec![
            "checkout/total.test.ts: adds the tax once".into(),
            "  expected 119.00, received 141.61".into(),
            "checkout/total.test.ts: rounds each line, not the sum".into(),
            "  expected 20.03, received 20.02".into(),
        ];
        let step = step(job.ended, "Failed", "2 tests failed, exit 1", Failed);
        more.timeline.push(step);
    }
    let files = [
        "cart", "address", "coupon", "shipping", "invoice", "session",
    ];
    let passed = files.iter().enumerate().map(|(i, file)| {
        let (n, ms) = (7 + 3 * i, 210 + 95 * i);
        format!("PASS  checkout/{file}.test.ts ({n} tests) {ms} ms")
    });
    more.log.lines = [
        "> atlas-web@2.4.0 test",
        "> vitest run --ci --reporter dot --shard 2/4",
        "",
    ]
    .map(str::to_owned)
    .into_iter()
    .chain(passed)
    .chain(
        [
            "\u{1b}[31mFAIL\u{1b}[0m  checkout/total.test.ts (9 tests, 2 failed) 488 ms",
            "  Error: adds the tax once",
            "    expected 119.00, received 141.61",
            "    at checkout/total.test.ts:41:23",
            "  Error: rounds each line, not the sum",
            "    expected 20.03, received 20.02",
            "    at checkout/total.test.ts:66:23",
            "",
            "Test files  1 failed, 6 passed (7)",
            "Tests       2 failed, 94 passed (96)",
            "Duration    6.21 s",
        ]
        .map(str::to_owned),
    )
    .collect();
    detail.job = job;
    detail
}

/// The running job with a log of `count` lines.
pub fn long_log(count: usize) -> Detail {
    let mut detail = detail(RUNNING);
    let names = [
        "routes::health",
        "auth::expired",
        "store::atomic",
        "retry::twice",
    ];
    detail.more.log.lines = (0..count)
        .map(|i| format!("{i:05} test {} ... ok", names[i % names.len()]))
        .collect();
    detail
}
