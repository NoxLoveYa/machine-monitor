//! The first screen: choosing a machine or a job, and the way back.

use gui::{
    AppUi, NowUi, Screen,
    protocol::{JobState, Request},
};
use slint::{ComponentHandle, Model, platform::Key};

use crate::support::{
    Ctx, click, press, samples,
    spoken::AccessibleRole::{Button, RadioButton},
};

/// The words under a machine: on its screen are its jobs.
fn under(c: &Ctx, machine: &str) -> (f32, f32) {
    let found = c.named(Button, machine);
    (found.middle().0, found.place[3] - 20.0)
}

#[test]
fn a_machine_is_chosen_and_left() {
    let c = Ctx::with(samples::busy());
    let ui = c.window.global::<NowUi<'_>>();
    let bar = || c.window.global::<AppUi<'_>>().get_machine();
    assert_eq!(c.title(), "7 running, 3 waiting.");
    assert_eq!(bar(), "All machines");
    click(&c, under(&c, "Build Box. "));
    assert_eq!(
        (c.title().as_str(), bar().as_str()),
        ("Build Box", "Build Box")
    );
    let gauges: Vec<_> = ui.get_gauges().iter().map(|g| g.name).collect();
    assert_eq!(gauges, ["Processor", "Memory"]);
    assert!(
        ui.get_facts()
            .iter()
            .any(|f| f.label == "System" && f.value == "Linux")
    );
    press(&c, &[Key::Escape]);
    assert_eq!(bar(), "All machines");
}

#[test]
fn a_job_is_chosen_and_then_opened() {
    let c = Ctx::with(samples::busy());
    c.told();
    c.click_on(RadioButton, "cargo test api-server. ");
    assert_eq!(
        (c.title().as_str(), c.screen()),
        ("cargo test api-server", Screen::Now)
    );
    let open = Request::Open {
        id: samples::RUNNING.into(),
    };
    assert_eq!(*c.engine.told.borrow(), [open]);
    c.answer();
    // Once more on the same card.
    c.click_on(RadioButton, "cargo test api-server. ");
    assert_eq!(c.screen(), Screen::Job);
    assert_eq!(c.told(), [], "it is open already");
}

#[test]
fn esc_goes_back_step_by_step_and_then_puts_the_window_away() {
    let c = Ctx::with(samples::busy());
    c.click_on(RadioButton, "cargo build. ");
    c.click_on(Button, "Details");
    assert_eq!(c.screen(), Screen::Job);
    press(&c, &[Key::Escape]);
    assert_eq!(
        (c.screen(), c.title().as_str()),
        (Screen::Now, "cargo build")
    );
    press(&c, &[Key::Escape]);
    assert_eq!(c.title(), "7 running, 3 waiting.");
    assert_eq!(
        c.told().last(),
        Some(&Request::Close),
        "nothing is open any more"
    );
    assert_eq!(c.host.put_away.get(), 0);
    press(&c, &[Key::Escape]);
    assert_eq!(c.host.put_away.get(), 1);
}

#[test]
fn every_project_has_its_group_known_or_not() {
    let c = Ctx::with(samples::busy());
    let ui = c.window.global::<NowUi<'_>>();
    let parts: Vec<_> = ui.get_parts().iter().collect();
    let names: Vec<_> = parts.iter().map(|p| p.name.as_str()).collect();
    for name in [
        "Workspace",
        "app-bundle.exe",
        "atlas-web",
        "game-tools",
        "sample-app.exe",
    ] {
        assert!(names.contains(&name), "{name}: {names:?}");
    }
    // The groups follow each other without a gap.
    let mut next = 0;
    for part in &parts {
        assert_eq!(part.first, next, "{}", part.name);
        next += part.count;
    }
    assert_eq!(next as usize, ui.get_cards().row_count());
}

#[test]
fn failures_of_hours_ago_leave_the_screens_dark() {
    let mut view = samples::busy();
    let c = Ctx::with(view.clone());
    assert!(c.named(Button, "Studio Mac. ").name.contains(", Failed"));
    for job in &mut view.jobs {
        if job.state == JobState::Failed {
            job.ended = job.ended.map(|at| at - 2.0 * 3600.0);
        }
    }
    c.show(view.clone());
    let quiet = |c: &Ctx| {
        ["Workstation. ", "Build Box. ", "Studio Mac. "]
            .iter()
            .all(|m| !c.named(Button, m).name.contains(", Failed"))
    };
    assert!(quiet(&c));
    assert!(!c.window.global::<NowUi<'_>>().get_sub_leads());

    // The engine has the last word: it counts none, whatever the clock says.
    view = samples::busy();
    view.counts.failed = 0;
    c.show(view);
    assert!(quiet(&c));
}

#[test]
fn a_job_that_is_gone_is_not_chosen_any_more() {
    let c = Ctx::with(samples::busy());
    c.click_on(RadioButton, "cargo build. ");
    let mut view = samples::busy();
    view.jobs.retain(|j| j.title != "cargo build");
    c.show(view);
    assert_eq!(c.title(), "7 running, 3 waiting.");
}

#[test]
fn a_machine_that_is_away_shows_no_work_and_says_why() {
    let c = Ctx::with(samples::away());
    let box_ = c.named(Button, "Build Box. ");
    assert!(
        box_.name
            .starts_with("Build Box. Not answering: ssh: connect timed out"),
        "{box_:?}"
    );
    assert!(!box_.name.contains("Failed"), "{box_:?}");
}
