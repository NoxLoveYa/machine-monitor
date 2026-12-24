//! What the settings page reads and changes. Behind a trait so that the tests of the window touch neither the tray, the
//! global key nor the settings file.

pub use platform::{
    hotkey::{Hotkey, HotkeyError},
    settings::Settings,
};

/// What went wrong, and what kind of thing: the kind decides what helps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Trouble {
    pub kind: TroubleKind,
    /// A sentence for the user.
    pub words: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TroubleKind {
    /// The global key is taken or cannot be used: another one can be chosen.
    Key,
    /// The settings file is broken or cannot be read: it can be looked at.
    File,
    Other,
}

impl Trouble {
    pub fn new(kind: TroubleKind, words: impl Into<String>) -> Self {
        Self {
            kind,
            words: words.into(),
        }
    }
}

pub trait Prefs {
    /// The settings in force.
    fn settings(&self) -> Settings;
    /// Takes the new settings and keeps them: theme, notices, start with Windows. The key has its own call.
    /// An error is a sentence for the user; the settings in force are then the old ones.
    fn set(&self, settings: &Settings) -> Result<(), String>;
    /// Makes `key` the one that pops the window up (`None`: no key). The old one stays when this fails.
    fn set_key(&self, key: Option<Hotkey>) -> Result<(), HotkeyError>;
    /// While a new key is recorded the old one must reach the window as a plain key press.
    fn record_key(&self, on: bool);
    /// What went wrong when the app started (the key is taken, a broken settings file), for a band.
    fn troubles(&self) -> Vec<Trouble>;
}
