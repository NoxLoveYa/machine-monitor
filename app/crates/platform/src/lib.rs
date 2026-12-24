//! Windows services of the tray app.
//!
//! - [`shell`]: the crate's message thread with the tray icon, notices and the global key.
//! - [`hotkey`]: the key combination, its text forms and rules.
//! - [`window`]: pop the app window up and put it away.
//! - [`single_instance`], [`autostart`], [`settings`], [`paths`].
//! - [`engine`]: the hidden engine process.
#![cfg(windows)]

pub mod autostart;
pub mod dialog;
pub mod engine;
pub mod hotkey;
pub mod paths;
pub mod settings;
pub mod shell;
pub mod single_instance;
pub mod url;
pub mod window;

/// `text` as a NUL-terminated UTF-16 string for Win32.
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}
