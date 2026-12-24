//! What the settings page reads and changes. Behind a trait so that the tests of the window touch neither the tray, the
//! global key nor the settings file.

pub use platform::{
    hotkey::{Hotkey, HotkeyError},
    settings::Settings,
};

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
    /// What went wrong when the app started (the key is taken, a broken settings file), as sentences for a band.
    fn troubles(&self) -> Vec<String>;
}
