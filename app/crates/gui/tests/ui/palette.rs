//! The palette: what it finds, how the keys go through it, and what is taken happens.

use gui::{
    AppUi, MuteUi, PaletteUi, ProblemUi, Screen,
    protocol::{Mute, Request},
};
use platform::settings::Theme;
use slint::{
    ComponentHandle, Model,
    platform::Key::{self, Backtab, DownArrow, Escape, PageDown, Return, Tab, UpArrow},
};

use crate::support::{
    Ctx, click, ctrl, press, press_text, render, samples,
    settings::Kept,
    spoken::{
        AccessibleRole::{Groupbox, ListItem, Text},
        focused,
    },
};

fn ui(c: &Ctx) -> PaletteUi<'_> {
    c.window.global::<PaletteUi<'_>>()
}

fn titles(c: &Ctx) -> Vec<String> {
    ui(c).get_rows().iter().map(|r| r.title.into()).collect()
}

/// What Enter would take.
fn chosen(c: &Ctx) -> String {
    let i = ui(c).get_current() as usize;
    titles(c).swap_remove(i)
}

fn search(c: &Ctx, text: &str) {
    ctrl(c, "k");
    assert!(ui(c).get_open());
    assert_eq!(ui(c).get_search(), "", "it opens empty");
    press_text(c, text);
}

fn take(c: &Ctx, text: &str) {
    search(c, text);
    press(c, &[Return]);
    assert!(!ui(c).get_open());
}

#[test]
fn a_job_is_found_and_opened_with_the_keys() {
    let c = Ctx::with(samples::busy());
    search(&c, "cargo api-s");
    let found = titles(&c);
    assert!(found.iter().all(|t| t.starts_with("cargo")), "{found:?}");
    press(&c, &[DownArrow]);
    assert_eq!(chosen(&c), "cargo test api-server");
    press(&c, &[Return]);
    assert_eq!(c.screen(), Screen::Job);
    press(&c, &[Escape]);
    // Without a choice everything is as it was, also the focus.
    press(&c, &[Key::RightArrow]);
    let was = focused(&c.window);
    search(&c, "zzz");
    assert!(titles(&c).is_empty());
    press(&c, &[Return]);
    assert!(ui(&c).get_open(), "nothing to take");
    press(&c, &[Escape]);
    assert!(!ui(&c).get_open());
    assert_eq!(focused(&c.window), was);
    assert_eq!((c.screen(), c.host.put_away.get()), (Screen::Now, 0));
}

#[test]
fn the_keys_go_around_the_results() {
    let c = Ctx::with(samples::busy());
    ctrl(&c, "k");
    let all = titles(&c);
    assert_eq!(&all[3..8], ["Now", "Jobs", "Figures", "Alerts", "Settings"]);
    let at = |i: usize| assert_eq!(chosen(&c), all[i]);
    at(0);
    press(&c, &[UpArrow]);
    at(all.len() - 1);
    press(&c, &[Tab, Tab]);
    at(1);
    press(&c, &[Backtab, PageDown]);
    at(6);
    // What the engine says meanwhile moves nothing away from under Enter.
    let mut view = samples::busy();
    view.alerts.retain(|a| a.title != all[0]);
    c.show(view);
    assert_eq!(chosen(&c), all[6]);
    ctrl(&c, "k");
    assert!(!ui(&c).get_open(), "the same key closes it");
    ctrl(&c, "k");
    click(&c, (20.0, 400.0));
    assert!(!ui(&c).get_open(), "so does a click beside it");
}

#[test]
fn everything_it_offers_happens() {
    let mut view = samples::busy_with_broken_config();
    view.mutes.push(Mute {
        target: view.alerts[0].target.clone(),
        until: 9e9,
    });
    let c = Ctx::with(view);
    let kept = Kept::default().given_to(&c);
    c.told();
    for (search, screen) in [
        ("figures", Screen::Figures),
        ("alerts", Screen::Alerts),
        ("preferences", Screen::Settings),
        ("jobs", Screen::Jobs),
        ("now", Screen::Now),
    ] {
        take(&c, search);
        assert_eq!(c.screen(), screen, "{search}");
    }
    take(&c, "studio mac");
    assert_eq!(c.title(), "Studio Mac");
    take(&c, "game-tools");
    assert_eq!(c.screen(), Screen::Jobs);
    assert!(c.app.listed().is_some_and(|n| n < 10), "only its jobs");

    take(&c, "light theme");
    assert_eq!(kept.settings.borrow().theme, Theme::Light);
    take(&c, "config folder");
    assert_eq!(c.host.opened.borrow().len(), 1);
    take(&c, "show the errors");
    assert!(c.window.global::<ProblemUi<'_>>().get_open());
    press(&c, &[Escape]);
    take(&c, "mute build box");
    assert!(c.window.global::<MuteUi<'_>>().get_open());
    press(&c, &[Escape]);
    c.told();
    take(&c, "mark all read");
    assert_eq!(c.told(), [Request::Read { id: "all".into() }]);
    assert_eq!(c.window.global::<AppUi<'_>>().get_unread(), 0);
    take(&c, "show all notices");
    assert!(matches!(c.told()[..], [Request::Mute { .. }]));
    take(&c, "hide window");
    assert_eq!(c.host.put_away.get(), 1);
    take(&c, "quit");
    assert!(c.host.quit.get());
    // What would change nothing is not offered.
    search(&c, "theme");
    assert!(!titles(&c).contains(&"Use the light theme".into()));
}

#[test]
fn it_works_before_there_is_an_engine() {
    let c = Ctx::silent();
    take(&c, "settings");
    assert_eq!(c.screen(), Screen::Settings);
    ctrl(&c, "k");
    assert!(!titles(&c).contains(&"Figures".into()), "not there yet");
}

#[test]
fn a_screen_reader_hears_the_results() {
    let c = Ctx::with(samples::busy());
    search(&c, "api-server");
    c.named(Groupbox, "Find and do");
    let job = c.named(
        ListItem,
        "cargo test api-server. Job. 39 %, Testing, 94 of 240 tests, Workstation",
    );
    // What is chosen is said, because the focus stays in the field.
    render();
    assert!(focused(&c.window).starts_with("Find a page"));
    press(&c, &[DownArrow]);
    c.named(Text, &format!("{}. Job", chosen(&c)));
    click(&c, job.middle());
    assert_eq!(c.screen(), Screen::Job);
    press(&c, &[Escape]);
    search(&c, "zzz");
    c.named(Text, "Nothing like");
}
