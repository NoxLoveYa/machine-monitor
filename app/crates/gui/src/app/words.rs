//! What the app says about jobs and times. The engine makes the sentences; here are the short words on cards, and the
//! times it leaves to the app.

use crate::{
    draw::{
        hues::Hues,
        row::{Glow, Row},
    },
    protocol::{Job, JobState},
};

/// "42s", "4m", "1h 05m", "3d": short enough for a card.
pub fn span(seconds: f64) -> String {
    let s = seconds.max(0.0) as u64;
    match s {
        0..60 => format!("{s}s"),
        60..3600 => format!("{}m", s / 60),
        3600..86_400 => format!("{}h {:02}m", s / 3600, s / 60 % 60),
        _ => format!("{}d", s / 86_400),
    }
}

/// The same with the seconds: "4m 12s".
pub fn exact(seconds: f64) -> String {
    let s = seconds.max(0.0) as u64;
    if (60..3600).contains(&s) {
        format!("{}m {:02}s", s / 60, s % 60)
    } else {
        span(seconds)
    }
}

pub fn ago(seconds: f64) -> String {
    if seconds < 60.0 {
        "just now".into()
    } else {
        format!("{} ago", span(seconds))
    }
}

pub fn count(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

pub fn state(job: &Job) -> &'static str {
    match job.state {
        JobState::Running => "Running",
        JobState::Waiting => "Waiting",
        JobState::Failed if job.fixed => "Failed, fixed",
        JobState::Failed => "Failed",
        JobState::Passed => "Done",
        JobState::Cancelled => "Stopped",
        JobState::Stale => "Unknown",
    }
}

pub fn percent(job: &Job) -> Option<String> {
    let percent = job.percent.filter(|_| job.state == JobState::Running)?;
    Some(format!("{} %", percent.clamp(0.0, 100.0).round()))
}

/// Why it failed, when its words do not say so already.
pub fn reason(job: &Job) -> &str {
    let news = job.state == JobState::Failed && !job.words.contains(&job.why);
    if news { &job.why } else { "" }
}

/// How far it is, or its state.
pub fn progress(job: &Job) -> String {
    percent(job).unwrap_or_else(|| state(job).into())
}

/// How long it runs or waits, or how long ago it ended. Empty when nobody knows.
pub fn time(job: &Job, now: f64) -> String {
    match job.state {
        JobState::Running => job.started.map(|at| span(now - at)),
        JobState::Waiting => job.queued.map(|at| span(now - at)),
        _ => job.ended.map(|at| ago(now - at)),
    }
    .unwrap_or_default()
}

/// The time as a sentence: "Running for 4m 12s", "Ended 12m ago after 3m 20s".
pub fn time_sentence(job: &Job, now: f64) -> String {
    let took = job
        .started
        .zip(job.ended)
        .map(|(from, to)| exact(to - from));
    match job.state {
        JobState::Running => job.started.map(|at| format!("for {}", exact(now - at))),
        JobState::Waiting => job.queued.map(|at| format!("for {}", exact(now - at))),
        _ => job.ended.map(|at| match took {
            Some(took) => format!("{} after {took}", ago(now - at)),
            None => ago(now - at),
        }),
    }
    .unwrap_or_default()
}

/// Its keys on a screen, a card or a line.
pub fn row(job: &Job, hues: &Hues) -> Row {
    let glow = match job.state {
        JobState::Running => Glow::Running(
            job.percent
                .map(|p| (p.clamp(0.0, 100.0).round() / 100.0) as f32),
        ),
        JobState::Waiting => Glow::Waiting,
        JobState::Failed if !job.fixed => Glow::Failed,
        _ => Glow::Over,
    };
    Row {
        glow,
        hue: hues.of(&job.project),
    }
}

/// Before anything else, then after it: "a, b".
pub fn join(parts: &[&str]) -> String {
    let parts: Vec<&str> = parts.iter().copied().filter(|p| !p.is_empty()).collect();
    parts.join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_are_short() {
        for (seconds, short, long) in [
            (-3.0, "0s", "0s"),
            (59.9, "59s", "59s"),
            (252.0, "4m", "4m 12s"),
            (3900.0, "1h 05m", "1h 05m"),
            (200_000.0, "2d", "2d"),
        ] {
            assert_eq!(
                (span(seconds).as_str(), exact(seconds).as_str()),
                (short, long)
            );
        }
        assert_eq!(ago(5.0), "just now");
        assert_eq!(ago(720.0), "12m ago");
    }

    #[test]
    fn a_job_says_how_far_or_how_it_is() {
        let mut job = Job {
            state: JobState::Running,
            started: Some(100.0),
            percent: Some(54.6),
            ..Job::default()
        };
        assert_eq!(progress(&job), "55 %");
        assert_eq!(time(&job, 352.0), "4m");
        assert_eq!(time_sentence(&job, 352.0), "for 4m 12s");
        job.percent = None;
        assert_eq!(progress(&job), "Running");
        job.state = JobState::Failed;
        job.ended = Some(300.0);
        // A percentage that is left over says nothing once it ended.
        job.percent = Some(80.0);
        assert_eq!(progress(&job), "Failed");
        assert_eq!(time_sentence(&job, 1020.0), "12m ago after 3m 20s");
        job.started = None;
        job.ended = None;
        assert_eq!(time_sentence(&job, 1020.0), "");
    }

    #[test]
    fn a_reason_is_said_once() {
        let failed = |why: &str| Job {
            state: JobState::Failed,
            words: "Failed, exit 101".into(),
            why: why.into(),
            ..Job::default()
        };
        assert_eq!(reason(&failed("exit 101")), "");
        assert_eq!(reason(&failed("2 tests failed")), "2 tests failed");
    }
}
