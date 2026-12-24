//! Pictures of every screen for the eye, into the folder `MM_SHOTS` names. Without it they check that the screens draw.

use gui::{
    NowUi, Screen,
    protocol::{Message, Problem},
};
use slint::ComponentHandle;

use crate::support::{Ctx, resize, samples, settle, shot};

/// Leaves the keyboard ring out: a window that is used with the mouse.
fn both(c: &Ctx, name: &str) {
    shot(&format!("{name}-dark"));
    c.dark(false);
    shot(&format!("{name}-light"));
    c.dark(true);
}

#[test]
fn now() {
    let c = Ctx::with(samples::busy());
    both(&c, "now-busy");
    c.app.show_machine("build-box");
    both(&c, "machine");
    c.app.show_job(samples::RUNNING);
    c.answer();
    both(&c, "now-job");
    c.app.show_job(samples::TESTS_FAILED);
    c.answer();
    both(&c, "now-job-failed");
}

#[test]
fn quiet_and_away() {
    let c = Ctx::with(samples::quiet());
    both(&c, "now-idle");
    c.show(samples::idle());
    shot("now-idle-with-failures-dark");
    c.show(samples::away());
    both(&c, "now-away");
    c.app.show_machine("build-box");
    shot("machine-away-dark");
    c.app.back();
    c.show(samples::all_away());
    both(&c, "all-away");
}

#[test]
fn jobs() {
    let c = Ctx::with(samples::many(200));
    c.app.go(Screen::Jobs);
    settle();
    both(&c, "jobs");
}

#[test]
fn job() {
    let c = Ctx::with(samples::busy());
    for (id, name) in [
        (samples::RUNNING, "job-running-log"),
        (samples::TESTS_FAILED, "job-failed"),
        (samples::WAITING, "job-waiting"),
    ] {
        c.app.open_page(id);
        c.answer();
        both(&c, name);
    }
}

#[test]
fn sizes() {
    let c = Ctx::with(samples::busy());
    resize(760, 520);
    shot("small-760x520-dark");
    c.app.show_machine("build-box");
    shot("small-machine-dark");
    c.app.go(Screen::Jobs);
    shot("small-jobs-dark");
    c.app.open_page(samples::TESTS_FAILED);
    c.answer();
    shot("small-job-dark");
    c.app.go(Screen::Now);
    c.app.back();
    resize(2560, 1440);
    shot("large-2560x1440-dark");
    c.app.show_job(samples::RUNNING);
    c.answer();
    shot("large-job-dark");
    resize(1100, 720);
    c.app.back();
    for count in [1, 2, 4, 6] {
        c.show(samples::machines(count));
        shot(&format!("machines-{count}-dark"));
    }
    assert!(!c.window.global::<NowUi<'_>>().get_title().is_empty());
}

#[test]
fn beginnings() {
    let c = Ctx::silent();
    both(&c, "start");
    c.app.message(Message::Problem(Problem {
        title: "The config has a mistake".into(),
        text: "machines[1].host is missing. Write the name or the address of the machine there."
            .into(),
        path: "/srv/logs/runs/config.json".into(),
    }));
    both(&c, "problem");
    c.show(samples::busy());
    c.app.engine_ended("");
    settle();
    shot("reconnecting-dark");
}
