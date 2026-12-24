//! Settings that last as long as the window, until the real ones are given with [`super::App::set_prefs`].

use std::cell::RefCell;

use crate::prefs::{Hotkey, HotkeyError, Prefs, Settings, Trouble};

#[derive(Default)]
pub struct InMemory(RefCell<Settings>);

impl Prefs for InMemory {
    fn settings(&self) -> Settings {
        self.0.borrow().clone()
    }

    fn set(&self, settings: &Settings) -> Result<(), String> {
        self.0.borrow_mut().clone_from(settings);
        Ok(())
    }

    fn set_key(&self, key: Option<Hotkey>) -> Result<(), HotkeyError> {
        if let Some(key) = key {
            key.check()?;
            self.0.borrow_mut().hotkey = key;
        }
        self.0.borrow_mut().hotkey_off = key.is_none();
        Ok(())
    }

    fn record_key(&self, _: bool) {}

    fn troubles(&self) -> Vec<Trouble> {
        Vec::new()
    }
}
