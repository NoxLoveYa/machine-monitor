//! Pictures of every screen for the eye, into the folder `MM_SHOTS` names. Without it they check that the screens draw.

use gui::{
    FocusMode, NowUi, PaletteUi, Screen,
    protocol::{Message, Notice, Problem, Tone},
};
use slint::{
    ComponentHandle,
    platform::{
        Key::{self, Return, Tab},
        WindowEvent::PointerExited,
    },
};

use crate::support::{
    Ctx, choose, press, press_text, resize, right_click, samples,
    settings::{ALT, CTRL, Kept, hold, letter, release},
    settle, shot,
    spoken::{
        AccessibleRole::{self, Button, ListItem, Tab as Place},
        focused,
    },
};

/// A picture of a window that is used with the mouse: no focus ring and no message is left from what was before.
fn page(c: &Ctx, name: &str) {
    let keyboard = c.window.global::<FocusMode<'_>>().get_keyboard();
    assert!(!keyboard, "{name}: a key moved the focus last");
    assert_eq!(c.toast(), "", "{name}: a message is left");
    shot(name);
}

fn both(c: &Ctx, name: &str) {
    page(c, &format!("{name}-dark"));
    c.dark(false);
    page(c, &format!("{name}-light"));
    c.dark(true);
}

/// Goes to a page with a click in the bar; the pointer leaves the window then.
fn open(c: &Ctx, role: AccessibleRole, name: &str) {
    c.click_on(role, name);
    c.window.window().dispatch_event(PointerExited);
    settle();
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
fn alerts() {
    let c = Ctx::with(samples::busy());
    open(&c, Button, "Alerts");
    both(&c, "alerts");
    c.show(samples::calm());
    page(&c, "alerts-empty-dark");
    c.show(samples::busy());
    right_click(&c, c.named(ListItem, "Not read. npm test").middle());
    choose(&c, "Mute notices");
    // The arrow keys chose it here, a click would have too.
    c.window.global::<FocusMode<'_>>().set_keyboard(false);
    both(&c, "mute");
    press(&c, &[Key::Escape]);
    c.app.set_in_front(true);
    c.app.message(Message::Notice(Notice {
        id: "n".into(),
        title: "cargo test api-server failed on Build Box".into(),
        tone: Tone::Failed,
        target: samples::busy().alerts[0].target.clone(),
        ..Notice::default()
    }));
    shot("notice-dark");
}

#[test]
fn figures() {
    let c = Ctx::with(samples::busy());
    open(&c, Place, "Figures");
    both(&c, "figures");
    resize(760, 520);
    settle();
    page(&c, "figures-760x520-dark");
    c.show(samples::split(6));
    page(&c, "figures-six-760x520-dark");
    resize(1100, 720);
    settle();
    both(&c, "figures-six");
    c.show(samples::split(1));
    page(&c, "figures-one-dark");
    c.show(samples::no_jobs());
    page(&c, "figures-no-job-dark");
}

/// The pages as the keys reach them, at both sizes.
#[test]
fn focus() {
    let c = Ctx::with(samples::busy());
    Kept::default().given_to(&c);
    for (width, height, size) in [(1100, 720, ""), (760, 520, "-760x520")] {
        for (from, stop, name) in [
            (Screen::Now, "Figures", "figures"),
            (Screen::Now, "Alerts, ", "alerts"),
            (Screen::Now, "Settings", "settings"),
            (Screen::Settings, "Read them", "licences"),
        ] {
            resize(width, height);
            c.app.go(from);
            settle();
            let there = (0..20).any(|_| {
                press(&c, &[Tab]);
                focused(&c.window).starts_with(stop)
            });
            assert!(there, "{stop}");
            press(&c, &[Return]);
            assert_ne!(c.screen(), from);
            shot(&format!("{name}-focus{size}-dark"));
        }
    }
}

#[test]
fn settings() {
    let c = Ctx::with(samples::busy());
    let kept = Kept::default().given_to(&c);
    open(&c, Button, "Settings");
    both(&c, "settings");
    c.click_on(Button, "Key for this window");
    shot("settings-recording-empty-dark");
    hold(&c, &[CTRL, ALT]);
    shot("settings-recording-dark");
    *kept.taken.borrow_mut() = Some("Ctrl+Alt+M".parse().unwrap());
    hold(&c, &[letter('M')]);
    release(&c, &[CTRL, ALT, letter('M')]);
    both(&c, "settings-key-taken");
    c.app.back();
    resize(760, 520);
    settle();
    open(&c, Button, "Settings");
    page(&c, "small-settings-760x520-dark");
    open(&c, Button, "Alerts");
    page(&c, "small-alerts-dark");
    resize(1100, 720);
    settle();
    open(&c, Button, "Settings");
    open(&c, Button, "Read them");
    both(&c, "licences");
    resize(760, 520);
    settle();
    page(&c, "small-licences-dark");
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
fn config_errors() {
    let c = Ctx::silent();
    c.app.message(Message::Problem(samples::broken_config()));
    both(&c, "config-errors");
    resize(760, 520);
    settle();
    page(&c, "config-errors-760x520-dark");
    resize(1100, 720);
    c.show(samples::busy_with_broken_config());
    both(&c, "config-errors-band");
    c.click_on(Button, "Show them");
    both(&c, "config-errors-dialog");
    resize(760, 520);
    settle();
    page(&c, "config-errors-dialog-760x520-dark");
}

#[test]
fn palette() {
    let mut view = samples::busy();
    view.jobs[0].title = "cargo test --workspace --all-features --no-fail-fast -- --nocapture --test-threads=1 the_long_way_round".into();
    let c = Ctx::with(view);
    c.app.open_palette();
    settle();
    both(&c, "palette-empty");
    for (search, name) in [
        ("cargo", "cargo"),
        ("ct api", "letters"),
        ("zzz", "nothing"),
        ("threads", "long"),
        ("alerts", "page"),
    ] {
        c.window.global::<PaletteUi<'_>>().set_search("".into());
        press_text(&c, search);
        both(&c, &format!("palette-{name}"));
        c.app.open_palette();
    }
    resize(760, 520);
    settle();
    page(&c, "palette-760x520-dark");
    press_text(&c, "cargo test");
    page(&c, "palette-cargo-760x520-dark");
}

#[test]
fn keys() {
    let c = Ctx::with(samples::busy());
    let kept = Kept::default().given_to(&c);
    press_text(&c, "?");
    both(&c, "shortcuts");
    resize(760, 520);
    settle();
    page(&c, "shortcuts-760x520-dark");
    press(&c, &[Key::Escape]);
    kept.settings.borrow_mut().single_keys = false;
    resize(1100, 720);
    settle();
    open(&c, Button, "Settings");
    both(&c, "settings-single-keys-off");
    open(&c, Button, "See all");
    both(&c, "shortcuts-single-keys-off");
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
        ..Problem::default()
    }));
    both(&c, "problem");
    c.app.message(Message::Problem(samples::no_config()));
    both(&c, "no-config");
    c.show(samples::busy());
    c.app.engine_ended("");
    settle();
    shot("reconnecting-dark");
}
