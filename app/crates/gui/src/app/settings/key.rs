//! The key that shows the window: the recorder. While it listens every key goes to it (`src/app/input.rs`), and what is
//! held down stands on its button.

use platform::hotkey::{Modifiers, vk_from_scancode};

use crate::{
    SettingsUi,
    app::{App, on},
    prefs::{Hotkey, HotkeyError, Settings},
};

#[derive(Default)]
pub(crate) struct KeyState {
    recording: bool,
    /// The last key that was seen to go down while it listens.
    pressed: Option<u32>,
    /// Why the last keys cannot be it.
    refused: Option<String>,
}

const ESC: u32 = 0x01;

/// "Ctrl+Alt+": what is down so far.
fn held_words(held: Modifiers) -> String {
    let all = [
        (held.ctrl, "Ctrl+"),
        (held.alt, "Alt+"),
        (held.shift, "Shift+"),
        (held.win, "Win+"),
    ];
    all.iter()
        .filter(|(on, _)| *on)
        .map(|(_, name)| *name)
        .collect()
}

/// Why `key` cannot be it, as a sentence that says what to do.
fn why_not(key: Hotkey, error: &HotkeyError) -> String {
    let name = key.display_name();
    match error {
        HotkeyError::Taken => format!("{name} belongs to another program. Press other keys."),
        HotkeyError::Reserved => {
            format!("Windows keeps {name} for itself. Press other keys.")
        }
        HotkeyError::NotAllowed => {
            format!("{name} is needed for typing. Press it with Ctrl, Alt or the Windows key.")
        }
        HotkeyError::Os(e) => {
            log::warn!("{key} cannot be registered: {e}");
            format!("Windows did not accept {name}. Press other keys.")
        }
    }
}

/// Ctrl and Alt together are AltGr on many keyboards, which types a character with this key.
fn is_alt_gr(key: Hotkey) -> bool {
    let held = key.modifiers();
    // Digits, letters and the keys with punctuation.
    let types = matches!(key.vk(), 0x30..=0x39 | 0x41..=0x5A | 0xBA..=0xC0 | 0xDB..=0xDF | 0xE2);
    held.ctrl && held.alt && !held.win && types
}

impl App {
    pub(super) fn wire_key(&self, ui: &SettingsUi<'_>) {
        on!(self, ui, on_record, |a| a.record());
        on!(self, ui, on_cancel_record, |a| a.cancel_record());
        on!(self, ui, on_clear_key, |a| a.clear_key());
    }

    pub(in crate::app) fn is_recording(&self) -> bool {
        self.state.borrow().settings.key.recording
    }

    /// The next keys are the new one.
    pub(in crate::app) fn record(&self) {
        {
            let key = &mut self.state.borrow_mut().settings.key;
            if key.recording {
                return;
            }
            key.recording = true;
            key.pressed = None;
            key.refused = None;
        }
        // The key in force must come as a plain press.
        self.prefs().record_key(true);
        self.refresh_settings();
    }

    /// The key stays as it was.
    pub(in crate::app) fn cancel_record(&self) {
        if self.end_record() {
            self.refresh_settings();
        }
    }

    /// False: it did not listen.
    fn end_record(&self) -> bool {
        {
            let key = &mut self.state.borrow_mut().settings.key;
            if !std::mem::take(&mut key.recording) {
                return false;
            }
            key.refused = None;
        }
        self.prefs().record_key(false);
        true
    }

    fn clear_key(&self) {
        match self.prefs().set_key(None) {
            Ok(()) => self.state.borrow_mut().settings.key.refused = None,
            Err(e) => {
                log::warn!("the key cannot be cleared: {e}");
                self.show_error("Windows did not let go of the key. Try again.");
            }
        }
        self.refresh_settings();
    }

    /// The recorder hears of every key; `pressed` is false for one that goes up and for a modifier.
    pub(in crate::app) fn recorded(&self, scancode: u32, pressed: bool) {
        let held = self.state.borrow().input.held;
        if pressed && scancode == ESC && held == Modifiers::default() {
            self.cancel_record();
            return;
        }
        // A key that another program holds never goes down here: Windows lets the window hear only that it goes up.
        let swallowed = {
            let state = &mut self.state.borrow_mut().settings.key;
            if pressed {
                state.pressed = Some(scancode);
            }
            state.pressed != Some(scancode) && (held.ctrl || held.alt || held.win)
        };
        let key = vk_from_scancode(scancode).and_then(|vk| Hotkey::from_press(vk, held));
        if let Some(key) = key.filter(|_| pressed || swallowed) {
            self.try_key(key);
        }
        self.refresh_settings();
    }

    fn try_key(&self, key: Hotkey) {
        let prefs = self.prefs();
        let result = key.check().and_then(|()| {
            // The key in force comes back first: it stays when the new one is refused.
            prefs.record_key(false);
            let set = prefs.set_key(Some(key));
            if set.is_err() {
                prefs.record_key(true);
            }
            set
        });
        let state = &mut self.state.borrow_mut().settings.key;
        match result {
            Ok(()) => *state = KeyState::default(),
            Err(e) => state.refused = Some(why_not(key, &e)),
        }
    }

    pub(super) fn refresh_key(&self, ui: &SettingsUi<'_>, settings: &Settings) {
        let s = self.state.borrow();
        let key = &s.settings.key;
        let held = held_words(s.input.held);
        let words = match (key.recording, settings.hotkey_off) {
            (true, _) if held.is_empty() => "Press the keys".into(),
            (true, _) => held,
            (false, true) => "No key".into(),
            (false, false) => settings.hotkey.display_name(),
        };
        let note = match &key.refused {
            Some(why) => why.clone(),
            None if !key.recording && !settings.hotkey_off && is_alt_gr(settings.hotkey) => {
                "Ctrl+Alt is AltGr on many keyboards. A character this key types with AltGr, such as the euro sign, \
                 is then out of reach."
                    .into()
            }
            None => String::new(),
        };
        ui.set_recording(key.recording);
        ui.set_has_key(!settings.hotkey_off);
        ui.set_key(words.into());
        ui.set_key_note(note.into());
        ui.set_key_refused(key.refused.is_some());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_key_that_types_is_in_the_way_of_alt_gr() {
        for (key, is) in [
            ("Ctrl+Alt+E", true),
            ("Ctrl+Alt+Oem102", true),
            ("Ctrl+Alt+F5", false),
            ("Ctrl+Shift+E", false),
            ("Ctrl+Alt+Win+E", false),
        ] {
            assert_eq!(is_alt_gr(key.parse().unwrap()), is, "{key}");
        }
    }
}
