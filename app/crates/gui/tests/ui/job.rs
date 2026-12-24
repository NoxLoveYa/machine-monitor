//! The page of a job, its log above all.

use gui::{
    JobUi, LogUi, Mono, Screen,
    protocol::{Detail, Message},
};
use slint::{ComponentHandle, Model, platform::Key};

use crate::support::{
    Ctx, clipboard, ctrl, drag, press, render, samples, settle,
    spoken::AccessibleRole::{Button, Text},
    wheel,
};

/// The middle of the log.
const LOG: (f32, f32) = (700.0, 500.0);

fn tell(c: &Ctx, detail: Detail) {
    c.app.message(Message::Job(Box::new(detail)));
    render();
    settle();
}

fn page(detail: Detail) -> Ctx {
    let c = Ctx::with(samples::busy());
    c.app.open_page(&detail.job.id);
    tell(&c, detail);
    c
}

/// Lines between the top of the log and the end of the view.
fn below(c: &Ctx) -> i32 {
    let line = c.window.global::<Mono<'_>>().get_line();
    let ui = c.window.global::<LogUi<'_>>();
    ui.get_rows().row_count() as i32 + (ui.get_place() / line).round() as i32
}

#[test]
fn a_log_follows_its_end_until_the_reader_scrolls_up() {
    let c = page(samples::long_log(5000));
    let ui = c.window.global::<LogUi<'_>>();
    let room = below(&c);
    assert!(
        ui.get_following() && room < 40,
        "{room} lines below the top"
    );
    tell(&c, samples::long_log(5200));
    assert!(ui.get_following());
    assert_eq!(below(&c), room, "still at the end");

    wheel(&c, LOG, 600.0);
    assert!(!ui.get_following());
    let place = ui.get_place();
    tell(&c, samples::long_log(5400));
    assert!(!ui.get_following());
    assert_eq!(ui.get_place(), place, "what is read stays");
    c.click_on(Button, "Follow the end");
    assert!(ui.get_following());
    assert_eq!(below(&c), room);
}

#[test]
fn a_log_that_loses_its_top_keeps_the_lines_that_are_read() {
    let c = page(samples::long_log(5000));
    wheel(&c, LOG, 6000.0);
    let ui = c.window.global::<LogUi<'_>>();
    let line = c.window.global::<Mono<'_>>().get_line();
    let top = || {
        let first = (-ui.get_place() / line).round() as usize;
        ui.get_rows().row_data(first).unwrap().text
    };
    let before = top();
    let mut detail = samples::long_log(5100);
    detail.more.log.lines.drain(..100);
    tell(&c, detail);
    assert_eq!(top(), before);
}

#[test]
fn lines_are_marked_and_copied() {
    let c = page(samples::long_log(5000));
    // From the start of a line over the next to its end.
    let line = c.window.global::<Mono<'_>>().get_line();
    drag(&c, (391.0, 400.0), (1000.0, 400.0 + line));
    settle();
    ctrl(&c, "c");
    let copied = clipboard();
    let lines: Vec<_> = copied.lines().collect();
    assert_eq!(lines.len(), 2, "{copied}");
    assert!(
        lines
            .iter()
            .all(|l| l.ends_with("... ok") && l.contains(" test ")),
        "{copied}"
    );
    assert_eq!(c.toast(), "Marked lines copied");
    ctrl(&c, "a");
    c.click_on(Button, "Copy the marked lines");
    assert_eq!(clipboard().lines().count(), 5000);
}

#[test]
fn the_keys_read_a_log() {
    let c = page(samples::long_log(5000));
    c.click_on(Text, "Log. 5000 lines");
    let ui = c.window.global::<LogUi<'_>>();
    press(&c, &[Key::Home]);
    assert_eq!(ui.get_place(), 0.0);
    press(&c, &[Key::PageDown]);
    assert!(ui.get_place() < -200.0);
    press(&c, &[Key::End]);
    assert!(ui.get_following());
}

#[test]
fn a_failure_says_what_failed_first() {
    let c = Ctx::with(samples::busy());
    c.app.open_page(samples::TESTS_FAILED);
    c.answer();
    let ui = c.window.global::<JobUi<'_>>();
    assert!(
        ui.get_failures()
            .starts_with("checkout/total.test.ts: adds the tax once\n")
    );
    c.click_on(Button, "Copy the command");
    assert_eq!(clipboard(), "npm test -- --ci --reporter dot --shard 2/4");
    c.click_on(Button, "Open the log's folder");
    let opened = c.host.opened.borrow();
    assert_eq!(opened.as_slice(), [std::path::Path::new(samples::LOGS)]);
}

#[test]
fn a_job_without_a_log_says_so_and_one_that_waits_says_why() {
    let c = Ctx::with(samples::busy());
    let ui = c.window.global::<LogUi<'_>>();
    c.app.open_page(samples::RUNNING);
    settle();
    assert_eq!(ui.get_none(), "Asking the engine for the log.");
    let mut bare = samples::detail(samples::RUNNING);
    bare.more.log.lines.clear();
    tell(&c, bare);
    assert!(ui.get_none().starts_with("No log of this one."));
    c.app.open_page(samples::WAITING);
    c.answer();
    assert!(
        ui.get_none().starts_with("It has not started"),
        "{}",
        ui.get_none()
    );
}

#[test]
fn back_leads_to_where_the_page_was_opened() {
    let c = Ctx::with(samples::busy());
    for from in [Screen::Now, Screen::Jobs] {
        c.app.go(from);
        c.app.open_page(samples::RUNNING);
        // One job after another is still one step.
        c.app.open_page(samples::WAITING);
        c.app.back();
        assert_eq!(c.screen(), from);
    }
}
