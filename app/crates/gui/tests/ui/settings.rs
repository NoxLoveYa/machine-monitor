//! The settings: the recorder of the key, the theme, and what is kept.

use gui::{
    Screen, SettingsUi, Tokens,
    prefs::{Settings, Trouble, TroubleKind},
};
use platform::settings::Theme;
use slint::{
    ComponentHandle,
    platform::Key::{Escape, PageDown, Return, Tab},
};

use crate::support::{
    Ctx, press, render, samples,
    settings::{ALT, CTRL, ESC, F9, Kept, SHIFT, WIN, hold, key_note, key_text, letter, release},
    settle,
    spoken::{
        AccessibleRole::{Button, RadioButton, Switch},
        focused,
    },
};

fn on_settings(c: &Ctx) {
    c.app.go(Screen::Settings);
    settle();
}

fn is_recording(c: &Ctx) -> bool {
    c.window.global::<SettingsUi<'_>>().get_recording()
}

fn record(c: &Ctx) {
    c.click_on(Button, "Key for this window");
    assert!(is_recording(c));
}

fn is_dark(c: &Ctx) -> bool {
    c.window.global::<Tokens<'_>>().get_dark()
}

#[test]
fn a_new_key_is_recorded_as_it_is_pressed() {
    let c = Ctx::with(samples::busy());
    let kept = Kept::default().given_to(&c);
    on_settings(&c);
    assert_eq!(key_text(&c), "Ctrl+Alt+M");
    assert!(key_note(&c).contains("AltGr") && key_note(&c).contains("euro"));

    record(&c);
    assert!(kept.recording.get(), "the old key must reach the window");
    assert_eq!(
        (key_text(&c), key_note(&c)),
        ("Press the keys".into(), String::new())
    );
    hold(&c, &[CTRL, SHIFT]);
    assert_eq!(key_text(&c), "Ctrl+Shift+");
    release(&c, &[SHIFT]);
    assert_eq!(key_text(&c), "Ctrl+");
    hold(&c, &[SHIFT, letter('K')]);
    assert!(!is_recording(&c) && !kept.recording.get());
    assert_eq!(key_text(&c), "Ctrl+Shift+K");
    assert_eq!(
        kept.settings.borrow().hotkey,
        "Ctrl+Shift+K".parse().unwrap()
    );
    assert_eq!(key_note(&c), "", "Shift is no AltGr");
    // What is let go of afterwards is not for the recorder.
    assert!(!c.app.key_event(letter('K'), false, false));
}

#[test]
fn esc_a_click_and_leaving_keep_the_old_key() {
    let c = Ctx::with(samples::busy());
    let kept = Kept::default().given_to(&c);
    on_settings(&c);
    let was = kept.settings.borrow().hotkey;
    let ends: [fn(&Ctx); 4] = [
        |c| hold(c, &[ESC]),
        |c| c.click_on(Button, "Press the keys"),
        |c| c.app.go(Screen::Now),
        |c| c.click_on(Switch, "Start with Windows"),
    ];
    for (i, end) in ends.iter().enumerate() {
        on_settings(&c);
        record(&c);
        end(&c);
        settle();
        assert!(!is_recording(&c) && !kept.recording.get(), "{i}");
        assert_eq!(kept.settings.borrow().hotkey, was);
    }
    // Esc order: first the recorder, then the page.
    on_settings(&c);
    record(&c);
    c.app.back();
    assert!(!is_recording(&c));
    assert_eq!(c.screen(), Screen::Settings);
    c.app.back();
    assert_eq!(c.screen(), Screen::Now);
}

#[test]
fn a_key_that_cannot_be_it_says_why_and_the_next_one_can() {
    let c = Ctx::with(samples::busy());
    let kept = Kept::default().given_to(&c);
    *kept.taken.borrow_mut() = Some("Ctrl+Alt+K".parse().unwrap());
    on_settings(&c);
    record(&c);
    for (keys, words) in [
        (
            vec![CTRL, ALT, letter('K')],
            "Ctrl+Alt+K belongs to another program.",
        ),
        (vec![WIN, letter('L')], "Windows keeps Win+L for itself."),
        (vec![letter('A')], "A is needed for typing."),
    ] {
        hold(&c, &keys);
        assert!(key_note(&c).starts_with(words), "{}", key_note(&c));
        assert!(c.window.global::<SettingsUi<'_>>().get_key_refused());
        assert!(is_recording(&c) && kept.recording.get(), "it still listens");
        release(&c, &keys);
        assert_eq!(key_text(&c), "Press the keys");
    }
    // Windows keeps the press of a key that another program holds: only its release arrives.
    *kept.taken.borrow_mut() = Some("Ctrl+F9".parse().unwrap());
    hold(&c, &[CTRL]);
    c.app.key_event(F9, false, true);
    assert!(
        key_note(&c).starts_with("Ctrl+F9 belongs to another program."),
        "{}",
        key_note(&c)
    );
    release(&c, &[CTRL]);
    *kept.taken.borrow_mut() = None;
    hold(&c, &[CTRL, F9]);
    assert_eq!(
        (key_text(&c), key_note(&c)),
        ("Ctrl+F9".into(), String::new())
    );
}

#[test]
fn a_key_can_be_cleared_and_recorded_again() {
    let c = Ctx::with(samples::busy());
    let kept = Kept::default().given_to(&c);
    on_settings(&c);
    c.click_on(Button, "Use no key");
    assert_eq!(key_text(&c), "No key");
    assert!(!kept.has_key.get());
    assert_eq!(key_note(&c), "");
    assert_eq!(
        focused(&c.window),
        "Key for this window: No key",
        "the focus is not lost"
    );
    record(&c);
    hold(&c, &[CTRL, F9]);
    assert!(kept.has_key.get());
    assert_eq!(key_text(&c), "Ctrl+F9");

    // No key at the start, as it was left, is said.
    let off = Settings {
        hotkey_off: true,
        ..Settings::default()
    };
    Kept {
        settings: off.into(),
        ..Kept::default()
    }
    .given_to(&c);
    assert_eq!(key_text(&c), "No key");
}

#[test]
fn a_light_start_stays_light_until_a_theme_is_picked() {
    let c = Ctx::with(samples::busy());
    c.app.start_light();
    Kept::default().given_to(&c);
    on_settings(&c);
    c.app.set_system_dark(true);
    assert!(!is_dark(&c));
    c.click_on(RadioButton, "Dark");
    c.click_on(RadioButton, "System");
    assert!(is_dark(&c));
}

#[test]
fn the_theme_follows_windows_until_one_is_chosen() {
    let c = Ctx::with(samples::busy());
    let kept = Kept::default().given_to(&c);
    on_settings(&c);
    assert!(is_dark(&c));
    c.app.set_system_dark(false);
    assert!(!is_dark(&c), "live");
    c.click_on(RadioButton, "Dark");
    assert!(is_dark(&c));
    assert_eq!(kept.settings.borrow().theme, Theme::Dark);
    c.app.set_system_dark(true);
    c.click_on(RadioButton, "Light");
    assert!(!is_dark(&c), "whatever Windows shows");
    c.click_on(RadioButton, "System");
    assert!(is_dark(&c));

    // The one that was kept is there from the start.
    let light = Settings {
        theme: Theme::Light,
        ..Settings::default()
    };
    Kept {
        settings: light.into(),
        ..Kept::default()
    }
    .given_to(&c);
    assert!(!is_dark(&c));
}

#[test]
fn a_change_that_cannot_be_kept_goes_back_and_says_why() {
    let c = Ctx::with(samples::busy());
    let kept = Kept::default().given_to(&c);
    on_settings(&c);
    c.click_on(Switch, "Tell me when something needs a look");
    assert!(!kept.settings.borrow().notices);
    kept.broken.set(true);
    c.click_on(Switch, "Start with Windows");
    let ui = c.window.global::<SettingsUi<'_>>();
    assert!(!ui.get_autostart());
    assert_eq!(
        c.toast(),
        "The settings could not be saved. The disk may be full."
    );
    c.click_on(RadioButton, "Light");
    assert!(is_dark(&c));
}

#[test]
fn trouble_of_the_start_is_told_one_by_one_and_can_be_fixed() {
    let c = Ctx::with(samples::busy());
    Kept {
        troubles: vec![
            Trouble::new(TroubleKind::Key, "Ctrl+Alt+M belongs to another program."),
            Trouble::new(TroubleKind::File, "The settings file is broken."),
            Trouble::new(TroubleKind::Other, "No key can be read."),
        ],
        ..Kept::default()
    }
    .given_to(&c);
    let trouble = |c: &Ctx| {
        c.window
            .global::<SettingsUi<'_>>()
            .get_trouble()
            .to_string()
    };
    assert!(trouble(&c).starts_with("Ctrl+Alt+M"));
    c.click_on(Button, "Choose a key");
    assert_eq!(c.screen(), Screen::Settings);
    assert!(focused(&c.window).starts_with("Key for this window"));
    assert!(trouble(&c).starts_with("The settings file"));
    c.click_on(Button, "Open its folder");
    assert_eq!(c.host.opened.borrow().len(), 1);
    // Nothing helps against the last one, whatever its words: no button.
    assert_eq!(trouble(&c), "No key can be read.");
    let ui = c.window.global::<SettingsUi<'_>>();
    assert_eq!(ui.get_trouble_action(), "");
}

#[test]
fn settings_and_licences_go_with_the_keys_alone() {
    let c = Ctx::with(samples::busy());
    Kept::default().given_to(&c);
    c.host.reduced_motion.set(true);
    c.app.refresh_reduced_motion();
    on_settings(&c);
    assert_eq!(focused(&c.window), "System", "the theme that is chosen");
    let mut seen = Vec::new();
    for _ in 0..14 {
        press(&c, &[Tab]);
        seen.push(focused(&c.window));
    }
    for name in [
        "Use no key",
        "Key for this window: Ctrl+Alt+M",
        "Start with Windows",
        "Tell me when something needs a look",
        "Open folder",
        "Read them",
        "Alerts, 4 not read",
    ] {
        assert!(seen.iter().any(|s| s == name), "{name}: {seen:?}");
    }
    while focused(&c.window) != "Read them" {
        press(&c, &[Tab]);
    }
    press(&c, &[Return]);
    assert_eq!(c.screen(), Screen::Licences);
    assert_eq!(
        focused(&c.window),
        "Back to Settings",
        "its head has the focus, not a frame around the text"
    );
    let before = render();
    press(&c, &[PageDown]);
    assert!(
        render().as_bytes() != before.as_bytes(),
        "the keys scroll it from there"
    );
    assert_eq!(focused(&c.window), "Back to Settings");
    press(&c, &[Escape]);
    assert_eq!(c.screen(), Screen::Settings);
    assert_eq!(focused(&c.window), "Read them");
}

#[test]
fn settings_are_there_without_an_engine() {
    let c = Ctx::silent();
    c.click_on(Button, "Settings");
    assert_eq!(c.screen(), Screen::Settings);
    c.named(Button, "Open folder");
}
