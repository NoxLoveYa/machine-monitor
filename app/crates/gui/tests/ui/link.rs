//! What the window says while the engine starts, cannot work, or is gone.

use gui::{
    AppUi,
    protocol::{self, Message, Problem, Request},
};
use slint::ComponentHandle;

use crate::support::{Ctx, advance, samples, settle, spoken::AccessibleRole::Button};

fn trouble(c: &Ctx) -> String {
    c.window.global::<AppUi<'_>>().get_trouble().into()
}

fn start(c: &Ctx) -> String {
    c.window.global::<AppUi<'_>>().get_start_title().into()
}

/// The clock goes on by whole pauses, not only by what [`settle`] takes.
fn wait(ms: u64) {
    advance(ms);
    settle();
}

#[test]
fn an_engine_that_ends_is_started_again_and_what_is_known_stays() {
    let c = Ctx::with(samples::busy());
    c.app.show_job(samples::RUNNING);
    c.told();
    c.app.engine_ended("");
    assert!(trouble(&c).starts_with("Reconnecting."));
    assert_eq!(c.title(), "cargo test api-server");
    assert_eq!(c.engine.starts.get(), 0);
    wait(1000);
    assert_eq!(c.engine.starts.get(), 1);
    // The new one does not know what is open.
    let open = Request::Open {
        id: samples::RUNNING.into(),
    };
    assert_eq!(c.told(), [open]);
    c.show(samples::busy());
    assert_eq!(trouble(&c), "");
}

#[test]
fn after_three_tries_the_reader_decides() {
    let c = Ctx::with(samples::busy());
    for (pause, starts) in [(1000, 1), (4000, 2), (10_000, 3)] {
        c.app.engine_ended("no such file");
        wait(pause);
        assert_eq!(c.engine.starts.get(), starts);
    }
    c.app.engine_ended("no such file");
    wait(60_000);
    assert_eq!(c.engine.starts.get(), 3);
    assert!(trouble(&c).contains("does not start"), "{}", trouble(&c));
    c.click_on(Button, "Try again");
    assert_eq!(c.engine.starts.get(), 4);
}

#[test]
fn a_problem_says_what_to_do_and_is_not_tried_again_by_itself() {
    let c = Ctx::silent();
    assert_eq!(start(&c), "Looking for your machines");
    c.app.message(Message::Problem(Problem {
        title: "The config has a mistake".into(),
        text: "machines[1].host is missing.".into(),
        path: format!("{}/config.json", samples::LOGS),
    }));
    c.app.engine_ended("");
    wait(60_000);
    assert_eq!(start(&c), "The config has a mistake");
    assert_eq!(c.engine.starts.get(), 0);
    c.click_on(Button, "Open its folder");
    assert_eq!(c.host.opened.borrow().len(), 1);
    c.click_on(Button, "Try again");
    assert_eq!(c.engine.starts.get(), 1);
    assert_eq!(start(&c), "Looking for your machines");
}

#[test]
fn lines_nobody_knows_change_nothing() {
    let c = Ctx::with(samples::busy());
    let title = c.title();
    for line in [
        "",
        "not json",
        "{\"type\":\"view\"",
        "[1,2]",
        "{\"type\":\"weather\",\"rain\":true}",
        "{\"no\":\"type\"}",
    ] {
        if let Some(message) = protocol::read(line) {
            c.app.message(message);
        }
    }
    settle();
    assert_eq!(c.title(), title);
    // A field from a later engine does not stop the rest.
    let line = r#"{"type":"view","at":5,"sentence":"One running.","moon":{"full":true},"machines":[{"id":"a","name":"A","state":"working","colour":"red"}]}"#;
    c.app.message(protocol::read(line).expect("a view"));
    settle();
    assert_eq!(c.title(), "One running.");
}
