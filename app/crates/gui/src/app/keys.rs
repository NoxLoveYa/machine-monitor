//! The single keys, which work on every screen while nobody types, and the list of all keys. A switch in the settings
//! turns the single ones off (WCAG 2.1.4): who speaks to the computer or hits a key by accident needs that.

use std::rc::Rc;

use slint::{ComponentHandle, ModelRc, SharedString, VecModel};

use super::{App, on, sync_model};
use crate::{CardMenu, FocusMode, KeyLine, KeysUi, MainWindow, Screen};

#[derive(Default)]
pub(crate) struct KeysState {
    lines: Rc<VecModel<KeyLine>>,
}

impl App {
    pub(super) fn wire_keys(&self, window: &MainWindow) {
        let ui = window.global::<KeysUi<'_>>();
        ui.set_lines(ModelRc::from(self.state.borrow().keys.lines.clone()));
        let weak = self.me.clone();
        ui.on_typed(move |text, shift| weak.upgrade().is_some_and(|a| a.typed(&text, shift)));
        on!(self, ui, on_called, |a| a.show_keys());
    }

    /// Whether a character that was typed is a shortcut now. The character counts, not the place of its key: `1` and `?`
    /// need Shift on one keyboard and not on the other.
    fn typed(&self, text: &str, shift: bool) -> bool {
        let Some(window) = self.window.upgrade() else {
            return false;
        };
        let elsewhere = window.global::<FocusMode<'_>>().get_typing()
            || window.global::<CardMenu<'_>>().get_showing()
            || self.is_recording();
        let (screen, ready) = {
            let s = self.state.borrow();
            if elsewhere || s.shell.veiled || s.input.held.win {
                return false;
            }
            (s.screen, s.view.is_some() && s.problem.is_none())
        };
        if !self.prefs().settings().single_keys {
            return false;
        }
        match text.to_lowercase().as_str() {
            "/" => self.open_palette(),
            "?" => self.show_keys(),
            "1" if ready => self.go(Screen::Now),
            "2" if ready => self.go(Screen::Jobs),
            "3" if ready => self.go(Screen::Figures),
            "n" if ready => self.go(Screen::Alerts),
            "r" if ready && screen == Screen::Alerts => match shift {
                true => self.read_all(),
                false => self.read_here(),
            },
            _ => return false,
        }
        true
    }

    /// Opens the list of the keys that work now.
    pub(super) fn show_keys(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let settings = self.prefs().settings();
        let single = settings.single_keys;
        let global = match settings.hotkey_off {
            true => String::new(),
            false => settings.hotkey.display_name(),
        };
        let everywhere = "Everywhere";
        let alerts = "On the alerts page";
        let cards = "On jobs, machines and alerts";
        let lines: [(&str, &[&str], &str, bool); 11] = [
            (
                everywhere,
                if single {
                    &["Ctrl+K", "/"]
                } else {
                    &["Ctrl+K"]
                },
                "Find and do",
                true,
            ),
            (everywhere, &["1", "2", "3"], "Now, Jobs, Figures", single),
            (everywhere, &["N"], "Alerts", single),
            (everywhere, &["Esc"], "Go back, then hide the window", true),
            (
                everywhere,
                &[&global],
                "Show or hide, from any app",
                !global.is_empty(),
            ),
            (everywhere, &["?"], "This list", single),
            (alerts, &["R"], "Mark as read", single),
            (alerts, &["Shift+R"], "Mark all as read", single),
            (cards, &["\u{2190}", "\u{2192}"], "Go to the next", true),
            (cards, &["Enter"], "Open", true),
            (cards, &["Shift+F10"], "Show its menu", true),
        ];
        let mut group = "";
        let lines = lines.into_iter().filter(|(.., works)| *works);
        let lines = lines.map(|(of, keys, text, _)| {
            let begins = std::mem::replace(&mut group, of) != of;
            let keys: Vec<SharedString> = keys.iter().map(|key| (*key).into()).collect();
            KeyLine {
                group: if begins { of.into() } else { "".into() },
                spoken: format!("{text}: {}", keys.join(" or ")).into(),
                keys: ModelRc::new(VecModel::from(keys)),
                text: text.into(),
            }
        });
        let model = self.state.borrow().keys.lines.clone();
        sync_model(&model, lines.collect());
        let ui = window.global::<KeysUi<'_>>();
        ui.set_single(single);
        ui.set_open(true);
    }
}
