//! The page of alerts, muting, and notices: what they show, where they lead, and what the engine is told.

use std::{cell::RefCell, rc::Rc};

use gui::{
    AlertsUi, FocusMode, Screen,
    app::Notices,
    protocol::{self, Message, Mute, Notice, Request, Target, Tone},
};
use slint::{
    ComponentHandle, Model,
    platform::Key::{DownArrow, Escape, Return, RightArrow, Space, Tab},
};

use crate::support::{
    Ctx, choose, menu_rows, press, render, right_click, samples,
    settings::Kept,
    settle,
    spoken::{
        AccessibleRole::{Button, ListItem},
        focused,
    },
};

fn titles(c: &Ctx) -> Vec<String> {
    let rows = c.window.global::<AlertsUi<'_>>().get_rows();
    rows.iter().map(|r| r.title.to_string()).collect()
}

fn unread(c: &Ctx) -> usize {
    let rows = c.window.global::<AlertsUi<'_>>().get_rows();
    rows.iter().filter(|r| r.unread).count()
}

fn on_alerts() -> Ctx {
    let c = Ctx::with(samples::busy());
    c.app.go(Screen::Alerts);
    settle();
    c.told();
    c
}

fn read(id: &str) -> Request {
    Request::Read { id: id.into() }
}

fn mute(kind: &str, id: &str, until: u64) -> Request {
    Request::Mute {
        target: Target {
            kind: kind.into(),
            id: id.into(),
        },
        until,
    }
}

fn notice(id: &str, kind: &str, target: &str) -> Notice {
    Notice {
        id: id.into(),
        title: "cargo test failed on Build Box".into(),
        tone: Tone::Failed,
        target: Target {
            kind: kind.into(),
            id: target.into(),
        },
        ..Notice::default()
    }
}

/// The place of the first alert about a job, and that alert.
fn about_a_job(c: &Ctx) -> (i32, protocol::Alert) {
    let view = samples::busy();
    let titles = titles(c);
    let of = |title: &String| view.alerts.iter().find(|a| a.title == *title).cloned();
    let mut all = titles.iter().filter_map(of).enumerate();
    let (i, alert) = all.find(|(_, a)| a.target.kind == "job").unwrap();
    (i as i32, alert)
}

#[test]
fn what_nobody_read_comes_first_and_reading_tells_the_engine() {
    let c = Ctx::with(samples::busy());
    c.told();
    c.click_on(Button, "Alerts, 4 not read");
    assert_eq!(c.screen(), Screen::Alerts);
    let ui = c.window.global::<AlertsUi<'_>>();
    let rows: Vec<bool> = ui.get_rows().iter().map(|r| r.unread).collect();
    assert_eq!(rows[..4], [true; 4]);
    assert!(rows.len() > 4 && !rows[4..].contains(&true));

    let (i, alert) = about_a_job(&c);
    right_click(
        &c,
        c.named(ListItem, &format!("Not read. {}", alert.title))
            .middle(),
    );
    let texts: Vec<_> = menu_rows(&c).iter().map(|r| r.text.to_string()).collect();
    assert_eq!(texts, ["Open the job", "Mark as read", "Mute notices"]);
    choose(&c, "Mark as read");
    assert_eq!(c.told(), [read(&alert.id)]);
    assert_eq!(unread(&c), 3, "shown at once");
    assert_ne!(
        titles(&c)[i as usize],
        alert.title,
        "it is under the others now"
    );
    c.named(Button, "Alerts, 3 not read");

    c.click_on(Button, "Mark all read");
    assert_eq!(c.told(), [read("all")]);
    assert_eq!((unread(&c), ui.get_any_unread()), (0, false));
    assert_eq!(ui.get_sub(), "All of them are read.");
    c.named(Button, "Alerts");
}

/// Opens the alert about a job, which is in the list of jobs or not any more.
fn open_the_alert(listed: bool) {
    let c = on_alerts();
    let (_, alert) = about_a_job(&c);
    if !listed {
        let mut view = samples::busy();
        view.jobs.retain(|j| j.id != alert.target.id);
        c.show(view);
    }
    c.click_on(ListItem, &format!("Not read. {}", alert.title));
    assert_eq!(c.screen(), Screen::Job);
    let open = Request::Open {
        id: alert.target.id.clone(),
    };
    assert_eq!(c.told(), [open, read(&alert.id)]);
    // Before anything about the job is there: Esc works.
    press(&c, &[Escape]);
    assert_eq!(c.screen(), Screen::Alerts, "back to where it was opened");
}

#[test]
fn an_alert_opens_its_job() {
    open_the_alert(true);
}

#[test]
fn an_alert_opens_a_job_that_is_no_longer_listed() {
    open_the_alert(false);
}

#[test]
fn an_alert_leads_to_a_machine_and_to_a_project() {
    let c = Ctx::with(samples::away());
    c.app.go(Screen::Alerts);
    settle();
    let view = samples::away();
    let alert = view.alerts.iter().find(|a| a.target.kind == "machine");
    c.app.notice_clicked(&alert.unwrap().id);
    settle();
    assert_eq!((c.screen(), c.title().as_str()), (Screen::Now, "Build Box"));

    let project = samples::busy().projects[2].clone();
    c.show(samples::busy());
    c.app
        .message(Message::Notice(notice("n", "project", &project.id)));
    c.app.notice_clicked("n");
    settle();
    assert_eq!(c.screen(), Screen::Jobs);
    assert_eq!(c.app.listed(), Some(project.jobs.len()));
}

#[test]
fn muting_asks_what_and_for_how_long() {
    let c = on_alerts();
    let view = samples::busy();
    let (_, alert) = about_a_job(&c);
    let job = view.jobs.iter().find(|j| j.id == alert.target.id).unwrap();
    let machine = job.machine.clone().unwrap();
    c.app.set_clock(|| 13 * 3600 + 20 * 60);
    let ask = || {
        render();
        right_click(
            &c,
            c.named(ListItem, &format!("Not read. {}", alert.title))
                .middle(),
        );
        choose(&c, "Mute notices");
        settle();
    };
    ask();
    press(&c, &[Escape]);
    assert_eq!(c.told(), [], "Esc asks nothing of the engine");
    assert_eq!(c.screen(), Screen::Alerts, "Esc closes only the dialog");

    ask();
    let line = |c: &Ctx| c.window.global::<gui::MuteUi<'_>>().get_line().to_string();
    assert!(line(&c).ends_with(" until 14:20."), "{}", line(&c));
    press(&c, &[Return]);
    let now = c.app.seconds();
    let told = c.told();
    let [Request::Mute { target, until }] = told.as_slice() else {
        panic!("{told:?}");
    };
    assert_eq!(target.id, alert.target.id);
    assert!((until.abs_diff(now as u64)) >= 3595 && until.abs_diff(now as u64) <= 3601);

    // The same for its machine until tomorrow, with the keys alone.
    ask();
    press(
        &c,
        &[Tab, RightArrow, Space, Tab, RightArrow, RightArrow, Space],
    );
    assert_eq!(
        line(&c),
        "No notices about Studio Mac until 08:00 tomorrow."
    );
    press(&c, &[Tab, Tab, Return]);
    let told = c.told();
    assert!(
        matches!(&told[..], [Request::Mute { target, .. }] if target.kind == "machine" && target.id == machine),
        "{told:?}"
    );

    // Both are seen, and end together.
    let ui = c.window.global::<AlertsUi<'_>>();
    assert!(ui.get_mutes().contains("Studio Mac"), "{}", ui.get_mutes());
    c.click_on(Button, "Unmute all");
    assert_eq!(
        c.told(),
        [
            mute("job", &alert.target.id, 0),
            mute("machine", &machine, 0)
        ]
    );
    assert_eq!(ui.get_mutes(), "");
}

#[test]
fn a_mute_of_an_earlier_run_is_shown_and_lifted() {
    let mut view = samples::busy();
    let machine = view.machines[0].id.clone();
    let of = |id: &str, until| Mute {
        target: Target {
            kind: "machine".into(),
            id: id.into(),
        },
        until,
    };
    // The second one is over: not shown.
    view.mutes = vec![of(&machine, view.at + 3600.0), of("gone", view.at - 1.0)];
    let c = Ctx::with(view);
    c.app.go(Screen::Alerts);
    settle();
    c.told();
    let ui = c.window.global::<AlertsUi<'_>>();
    assert!(
        ui.get_mutes().starts_with("No notices about "),
        "{}",
        ui.get_mutes()
    );
    assert!(!ui.get_mutes().contains("gone"), "{}", ui.get_mutes());
    c.click_on(Button, "Unmute");
    assert!(c.told().contains(&mute("machine", &machine, 0)));
    assert_eq!(ui.get_mutes(), "");
}

#[derive(Default)]
struct Tray(RefCell<Vec<String>>);

impl Notices for Tray {
    fn show(&self, notice: &Notice) {
        self.0.borrow_mut().push(notice.id.clone());
    }
}

#[test]
fn a_notice_goes_to_the_window_in_front_or_to_the_tray() {
    let c = Ctx::with(samples::busy());
    let kept = Kept::default().given_to(&c);
    let tray = Rc::new(Tray::default());
    c.app.set_notices(tray.clone());
    let send = |id: &str| {
        let notice = notice(id, "job", samples::TESTS_FAILED);
        c.app.message(Message::Notice(notice));
        settle();
    };
    send("one");
    assert_eq!(
        (tray.0.take(), c.toast()),
        (vec!["one".into()], String::new())
    );
    // The click comes back with the id, and the job is there.
    c.told();
    c.app.notice_clicked("one");
    settle();
    assert_eq!(c.screen(), Screen::Job);
    assert!(c.told().contains(&read("one")));
    c.app.back();

    c.app.set_in_front(true);
    send("two");
    assert!(tray.0.take().is_empty());
    assert_eq!(c.toast(), "cargo test failed on Build Box");
    c.click_on(Button, "Open");
    assert_eq!((c.screen(), c.toast()), (Screen::Job, String::new()));
    c.app.back();

    // Behind other windows and with notices off nothing is said; the alert is in the list.
    c.app.set_in_front(false);
    kept.settings.borrow_mut().notices = false;
    send("three");
    assert!(tray.0.take().is_empty() && c.toast().is_empty());

    // An id nobody knows leads to the list.
    c.app.notice_clicked("gone");
    settle();
    assert_eq!(c.screen(), Screen::Alerts);
}

#[test]
fn the_line_under_the_sentence_leads_to_the_alerts_and_esc_back() {
    let c = Ctx::with(samples::busy());
    c.click_on(Button, "Ghidra, app-bundle-old failed on Studio Mac");
    assert_eq!(c.screen(), Screen::Alerts);
    press(&c, &[Escape]);
    assert_eq!(c.screen(), Screen::Now);
}

#[test]
fn alerts_are_read_with_the_keys_alone() {
    let c = on_alerts();
    c.host.reduced_motion.set(true);
    c.app.refresh_reduced_motion();
    press(&c, &[DownArrow]);
    let second = titles(&c)[1].clone();
    assert!(
        focused(&c.window).contains(&second),
        "{}",
        focused(&c.window)
    );
    assert!(c.window.global::<FocusMode<'_>>().get_keyboard());
    press(&c, &[Return]);
    assert_eq!(c.screen(), Screen::Job);
    press(&c, &[Escape]);
    assert_eq!(c.screen(), Screen::Alerts);
    assert!(
        focused(&c.window).contains(&second),
        "the focus is where it was"
    );

    // Tab leads out of the list, around, and to the button above it.
    let mut seen = Vec::new();
    for _ in 0..12 {
        press(&c, &[Tab]);
        seen.push(focused(&c.window));
    }
    for name in ["Mark all read", "Now", "Alerts, 3 not read", "Settings"] {
        assert!(seen.iter().any(|s| s == name), "{name}: {seen:?}");
    }
}
