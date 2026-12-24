//! Writes the log to stderr, with the milliseconds since the start. `MM_LOG=debug` says more.

use std::{sync::OnceLock, time::Instant};

use log::{LevelFilter, Log, Metadata, Record};

static START: OnceLock<Instant> = OnceLock::new();

struct Stderr;

impl Log for Stderr {
    fn enabled(&self, of: &Metadata<'_>) -> bool {
        // The crates below only when something is wrong.
        let own = ["gui", "machine_monitor"]
            .iter()
            .any(|name| of.target().starts_with(name));
        own || of.level() <= LevelFilter::Warn
    }

    fn log(&self, record: &Record<'_>) {
        if self.enabled(record.metadata()) {
            let ms = START.get_or_init(Instant::now).elapsed().as_millis();
            eprintln!("{ms:>7} ms {:<5} {}", record.level(), record.args());
        }
    }

    fn flush(&self) {}
}

pub fn start() {
    START.get_or_init(Instant::now);
    let wanted = std::env::var("MM_LOG").ok();
    let level = wanted
        .and_then(|level| level.parse().ok())
        .unwrap_or(LevelFilter::Info);
    if log::set_logger(&Stderr).is_ok() {
        log::set_max_level(level);
    }
}
