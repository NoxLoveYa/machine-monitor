//! Settings that a test can look into: which keys other programs have, what the start said, and what was asked for.

use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

use gui::prefs::{Hotkey, HotkeyError, Prefs, Settings, Trouble};
use slint::ComponentHandle;

use super::{Ctx, settle};

#[derive(Default)]
pub struct Kept {
    pub settings: RefCell<Settings>,
    pub has_key: Cell<bool>,
    /// The key of the app rests, because the window listens.
    pub recording: Cell<bool>,
    /// Another program has this one.
    pub taken: RefCell<Option<Hotkey>>,
    /// Nothing can be written.
    pub broken: Cell<bool>,
    pub troubles: Vec<Trouble>,
}

impl Kept {
    pub fn given_to(self, c: &Ctx) -> Rc<Self> {
        self.has_key.set(true);
        let kept = Rc::new(self);
        c.app.set_prefs(kept.clone());
        settle();
        kept
    }
}

impl Prefs for Kept {
    fn settings(&self) -> Settings {
        self.settings.borrow().clone()
    }

    fn set(&self, settings: &Settings) -> Result<(), String> {
        if self.broken.get() {
            return Err("The settings could not be saved. The disk may be full.".into());
        }
        self.settings.borrow_mut().clone_from(settings);
        Ok(())
    }

    fn set_key(&self, key: Option<Hotkey>) -> Result<(), HotkeyError> {
        assert!(
            !self.recording.get(),
            "the old key is back before a new one is set"
        );
        self.settings.borrow_mut().hotkey_off = key.is_none();
        let Some(key) = key else {
            self.has_key.set(false);
            return Ok(());
        };
        key.check()?;
        if *self.taken.borrow() == Some(key) {
            return Err(HotkeyError::Taken);
        }
        self.settings.borrow_mut().hotkey = key;
        self.has_key.set(true);
        Ok(())
    }

    fn record_key(&self, on: bool) {
        assert_ne!(self.recording.replace(on), on, "told once");
    }

    fn troubles(&self) -> Vec<Trouble> {
        self.troubles.clone()
    }
}

// ---- Keys by their place on the keyboard ----

pub const ESC: u32 = 0x01;
pub const CTRL: u32 = 0x1D;
pub const SHIFT: u32 = 0x2A;
pub const ALT: u32 = 0x38;
pub const WIN: u32 = 0xE05B;
pub const F9: u32 = 0x43;

/// The scan code of a letter on a keyboard with the US layout.
pub fn letter(letter: char) -> u32 {
    let rows = [(0x10, "QWERTYUIOP"), (0x1E, "ASDFGHJKL"), (0x2C, "ZXCVBNM")];
    let of_row = |(first, row): &(u32, &str)| row.find(letter).map(|i| first + i as u32);
    rows.iter().find_map(of_row).expect("a letter")
}

/// Holds all of `keys` down.
pub fn hold(c: &Ctx, keys: &[u32]) {
    for key in keys {
        assert!(
            c.app.key_event(*key, true, false),
            "only the recorder hears it"
        );
    }
    settle();
}

/// Lets go of them, the last one first.
pub fn release(c: &Ctx, keys: &[u32]) {
    for key in keys.iter().rev() {
        c.app.key_event(*key, false, false);
    }
    settle();
}

pub fn key_text(c: &Ctx) -> String {
    c.window.global::<gui::SettingsUi<'_>>().get_key().into()
}

pub fn key_note(c: &Ctx) -> String {
    c.window
        .global::<gui::SettingsUi<'_>>()
        .get_key_note()
        .into()
}
