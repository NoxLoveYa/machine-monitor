//! The single keys: where they lead, and everywhere they must stay out of the way.

use gui::{AlertsUi, AppUi, CardMenu, KeysUi, PaletteUi, Screen, SettingsUi, protocol::Request};
use slint::{
    ComponentHandle, Model,
    platform::{
        Key::{self, Alt, Control, Escape, Meta, Shift},
        WindowEvent,
    },
};

use crate::support::{
    Ctx, ctrl, holding, press, press_text, right_click, samples,
    settings::Kept,
    settle,
    spoken::{
        AccessibleRole::{Button, ListItem, RadioButton, Switch, TextInput},
        focused,
    },
};

fn on(c: &Ctx, screen: Screen) {
    c.app.go(screen);
    settle();
}

fn finds(c: &Ctx) -> bool {
    c.window.global::<PaletteUi<'_>>().get_open()
}

fn lists(c: &Ctx) -> bool {
    c.window.global::<KeysUi<'_>>().get_open()
}

#[test]
fn a_character_leads_there_wherever_its_key_is() {
    let c = Ctx::with(samples::busy());
    // Shift types the digits and `/` on a French keyboard, and `?` on an American one.
    let ways: [fn(&Ctx, &str); 2] = [press_text, |c, text| holding(c, Shift, text)];
    for way in ways {
        for (text, screen) in [
            ("2", Screen::Jobs),
            ("3", Screen::Figures),
            ("n", Screen::Alerts),
            ("1", Screen::Now),
        ] {
            way(&c, text);
            assert_eq!(c.screen(), screen, "{text}");
        }
        way(&c, "/");
        assert!(finds(&c));
        assert_eq!(c.window.global::<PaletteUi<'_>>().get_search(), "");
        press(&c, &[Escape]);
        way(&c, "?");
        assert!(lists(&c));
        way(&c, "?");
        assert!(!lists(&c), "the same key closes it");
    }
    // The key of the American place says something else on a French keyboard.
    for other in ["&", "\u{e9}", "\"", "!", ":", ","] {
        press_text(&c, other);
        assert!(c.screen() == Screen::Now && !finds(&c) && !lists(&c));
    }
}

#[test]
fn they_stay_out_of_the_way() {
    let c = Ctx::with(samples::busy());
    let kept = Kept::default().given_to(&c);
    for key in [Control, Alt, Meta] {
        for text in ["2", "/", "?", "n"] {
            holding(&c, key, text);
        }
        assert!(
            c.screen() == Screen::Now && !finds(&c) && !lists(&c),
            "{key:?}"
        );
    }
    // A key that is held is one press.
    let text = slint::SharedString::from("2");
    let w = c.window.window();
    w.dispatch_event(WindowEvent::KeyPressRepeated { text });
    settle();
    assert_eq!(c.screen(), Screen::Now);

    // In a menu and a dialog.
    right_click(&c, c.named(RadioButton, "cargo build. ").middle());
    press_text(&c, "2");
    assert_eq!(c.screen(), Screen::Now);
    press(&c, &[Escape]);
    assert!(!c.window.global::<CardMenu<'_>>().get_showing());
    press_text(&c, "?");
    press_text(&c, "2");
    assert!(lists(&c) && c.screen() == Screen::Now);
    press(&c, &[Escape]);

    // In a field, also after the palette lay over it.
    on(&c, Screen::Jobs);
    c.click_on(TextInput, "Search jobs");
    for _ in 0..2 {
        press_text(&c, "1/?n");
        assert!(c.screen() == Screen::Jobs && !finds(&c) && !lists(&c));
        ctrl(&c, "k");
        assert!(finds(&c), "Ctrl+K works there");
        press(&c, &[Escape]);
        assert_eq!(focused(&c.window), "Search jobs");
    }
    // While the settings listen for a key.
    on(&c, Screen::Settings);
    c.click_on(Button, "Key for this window");
    press_text(&c, "1");
    assert!(c.window.global::<SettingsUi<'_>>().get_recording());
    assert_eq!(c.screen(), Screen::Settings);
    c.app.back();

    // Switched off, only the ones that are no single characters are left.
    c.click_on(Switch, "Single keys");
    assert!(!kept.settings.borrow().single_keys);
    for text in ["1", "/", "?", "n"] {
        press_text(&c, text);
        assert!(c.screen() == Screen::Settings && !finds(&c) && !lists(&c));
    }
    c.click_on(Button, "See all");
    assert!(lists(&c));
    c.named(ListItem, "Find and do: Ctrl+K");
    let lines = c.window.global::<KeysUi<'_>>().get_lines();
    assert!(!lines.iter().any(|l| l.text == "Alerts"));
    press(&c, &[Escape]);
    ctrl(&c, "k");
    assert!(finds(&c));
    press(&c, &[Escape, Escape]);
    assert_eq!(c.screen(), Screen::Now);
}

#[test]
fn r_reads_the_alerts_one_after_the_other() {
    let c = Ctx::with(samples::busy());
    let unread = || c.window.global::<AppUi<'_>>().get_unread();
    let all = unread();
    let title = |i: usize| {
        let rows = c.window.global::<AlertsUi<'_>>().get_rows();
        rows.row_data(i).unwrap().title.to_string()
    };
    press_text(&c, "r");
    assert_eq!(unread(), all, "only where the alerts are");
    press_text(&c, "n");
    press(&c, &[Key::DownArrow]);
    c.told();
    let second = title(1);
    let next = title(2);
    press_text(&c, "r");
    assert!(matches!(&c.told()[..], [Request::Read { id }] if id != "all"));
    assert_eq!(unread(), all - 1);
    // The keys stay in their place, where the next one is now.
    assert_ne!(second, next);
    assert!(focused(&c.window).contains(&next));
    press_text(&c, "r");
    assert_eq!(unread(), all - 2);
    // Caps Lock types an R without Shift: that is one, not all.
    press_text(&c, "R");
    assert_eq!(unread(), all - 3);
    c.told();
    holding(&c, Shift, "R");
    assert_eq!(c.told(), [Request::Read { id: "all".into() }]);
    assert_eq!(unread(), 0);
    // There is a focus still.
    press(&c, &[Key::DownArrow]);
    assert_ne!(focused(&c.window), "");
}
