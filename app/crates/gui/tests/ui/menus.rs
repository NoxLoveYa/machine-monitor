//! The menus of the cards: everything a job or a machine can do.

use gui::{
    MenuRow, Screen,
    protocol::{Message, Request},
};

use crate::support::{
    Ctx, choose, clipboard, menu_rows, render, right_click, samples, settle,
    spoken::AccessibleRole::{Button, RadioButton},
};

fn texts(rows: &[MenuRow]) -> Vec<&str> {
    rows.iter().map(|r| r.text.as_str()).collect()
}

#[test]
fn a_card_does_everything_its_job_can() {
    let c = Ctx::with(samples::many(41));
    // It lies far to the right.
    c.app.show_job(samples::TESTS_FAILED);
    c.app.back();
    c.told();
    render();
    // Its place in the window changes: a card that has the focus from the keys is brought into view.
    let open_menu = || {
        render();
        right_click(&c, c.named(RadioButton, "npm test -- --ci. ").middle());
    };
    open_menu();
    // The engine is asked, and until it answers the rows say so.
    let rows = menu_rows(&c);
    let all = [
        "Details",
        "Show on its machine",
        "Copy command",
        "Copy log path",
        "Open the log's folder",
        "Copy what failed",
        "Mute notices",
    ];
    assert_eq!(texts(&rows), all);
    assert!(
        rows[2].disabled && rows[2].tip == "Asking the engine",
        "{:?}",
        rows[2]
    );
    let open = Request::Open {
        id: samples::TESTS_FAILED.into(),
    };
    assert_eq!(*c.engine.told.borrow(), [open]);
    c.answer();
    assert!(menu_rows(&c).iter().all(|r| !r.disabled));
    choose(&c, "Copy log path");
    assert_eq!(clipboard(), format!("{}/checkout-0417.log", samples::LOGS));
    assert_eq!(c.toast(), "Path of the log copied");
    assert_eq!(
        c.told(),
        [Request::Close],
        "with the menu goes the question"
    );

    open_menu();
    c.answer();
    choose(&c, "Copy what failed");
    assert!(clipboard().contains("expected 119.00, received 141.61"));
    open_menu();
    c.answer();
    choose(&c, "Open the log's folder");
    assert_eq!(c.host.opened.borrow().len(), 1);
    open_menu();
    c.answer();
    choose(&c, "Details");
    assert_eq!(c.screen(), Screen::Job);
}

#[test]
fn what_a_job_has_not_is_off_with_the_reason() {
    let c = Ctx::with(samples::busy());
    let at = c.named(RadioButton, "cargo test api-server. ").middle();
    right_click(&c, at);
    // A job without a command and without a log file.
    let id = c.told().iter().find_map(|r| match r {
        Request::Open { id } => Some(id.clone()),
        _ => None,
    });
    let mut bare = samples::detail(&id.expect("the menu asks for the job"));
    bare.more.command.clear();
    bare.more.log.path.clear();
    c.app.message(Message::Job(Box::new(bare)));
    settle();
    let rows = menu_rows(&c);
    let tips: Vec<_> = rows
        .iter()
        .filter(|r| r.disabled)
        .map(|r| r.tip.as_str())
        .collect();
    assert_eq!(
        tips,
        [
            "The engine has no command for this one",
            "This one has no log file",
            "This one has no log file"
        ]
    );
}

#[test]
fn a_machine_leads_to_its_jobs() {
    let c = Ctx::with(samples::busy());
    let machine = c.named(Button, "Build Box. ");
    let under = (machine.middle().0, machine.place[3] - 20.0);
    right_click(&c, under);
    let rows = menu_rows(&c);
    let rows = texts(&rows);
    assert_eq!(
        rows[..3],
        ["Show alone", "Runs here", "cargo bench mesh-packer"]
    );
    assert!(rows.contains(&"Waits for it"), "{rows:?}");
    choose(&c, "Show alone");
    assert_eq!(c.title(), "Build Box");
}

#[test]
fn a_row_on_a_screen_has_the_menu_of_its_job() {
    let c = Ctx::with(samples::busy());
    let lane = c.named(Button, "render turntable, 34 %").middle();
    right_click(&c, lane);
    c.answer();
    choose(&c, "Show on its machine");
    assert_eq!(c.title(), "render turntable");
}
