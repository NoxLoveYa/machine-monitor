//! The app's settings file (`app.json`, see [`crate::paths::settings_file`]).

use std::{
    fs,
    io::{self, Write},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

use crate::hotkey::Hotkey;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    System,
    Dark,
    Light,
}

/// Window position and size, in physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub hotkey: Hotkey,
    /// The user wants no global key; [`Self::hotkey`] is then not registered.
    pub hotkey_off: bool,
    pub theme: Theme,
    pub start_with_windows: bool,
    /// `None` until the window was moved or sized.
    pub window: Option<Bounds>,
    pub notices: bool,
    /// `1`, `/`, `?` and the other keys without Ctrl do something.
    pub single_keys: bool,
    /// Fields this version does not know; written back as they were.
    #[serde(flatten)]
    pub unknown: serde_json::Map<String, serde_json::Value>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            hotkey: Hotkey::DEFAULT,
            hotkey_off: false,
            theme: Theme::System,
            start_with_windows: false,
            window: None,
            notices: true,
            single_keys: true,
            unknown: serde_json::Map::new(),
        }
    }
}

/// What [`Settings::load`] found.
#[derive(Debug)]
pub struct Loaded {
    pub settings: Settings,
    /// Set when the file was broken and set aside, or its key was not one: text for the user.
    pub message: Option<String>,
}

impl Settings {
    /// A missing file gives the defaults. A file that is not valid settings is renamed to `*.broken-<time>`, and
    /// the defaults come back with a message. A key that is not one costs only the key: the default takes its place.
    ///
    /// An error means the file is there but could not be read or set aside: use the defaults and do not
    /// [`save`](Self::save), or the user's file is lost.
    pub fn load(path: &Path) -> io::Result<Loaded> {
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Ok(Loaded {
                    settings: Self::default(),
                    message: None,
                });
            }
            Err(e) => return Err(e),
        };
        // Notepad may put a byte order mark in front.
        let text = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
        match parse(text) {
            Ok((settings, message)) => Ok(Loaded { settings, message }),
            Err(error) => {
                let seconds = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |d| d.as_secs());
                let mut aside = path.as_os_str().to_owned();
                aside.push(format!(".broken-{seconds}"));
                fs::rename(path, &aside)?;
                Ok(Loaded {
                    settings: Self::default(),
                    message: Some(format!(
                        "The settings file could not be read ({error}). It was kept as {} and the default \
                         settings are used.",
                        Path::new(&aside).display()
                    )),
                })
            }
        }
    }

    /// Writes through a temporary file and a rename, so a crash leaves the old file or the new one.
    pub fn save(&self, path: &Path) -> io::Result<()> {
        if let Some(folder) = path.parent() {
            fs::create_dir_all(folder)?;
        }
        let text = serde_json::to_vec_pretty(self)?;
        let temporary = path.with_extension("json.tmp");
        let mut file = fs::File::create(&temporary)?;
        file.write_all(&text)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)
    }
}

/// The settings of a file, and what was wrong with its key.
fn parse(text: &[u8]) -> serde_json::Result<(Settings, Option<String>)> {
    let mut value: serde_json::Value = serde_json::from_slice(text)?;
    let mut message = None;
    if let Some(object) = value.as_object_mut()
        && let Some(key) = object.get("hotkey")
        && key
            .as_str()
            .and_then(|k| k.parse::<Hotkey>().ok())
            .is_none()
    {
        message = Some(format!(
            "The settings file has no usable key ({key}). The key is {} again.",
            Hotkey::DEFAULT
        ));
        object.remove("hotkey");
    }
    Ok((serde_json::from_value(value)?, message))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_file_gives_the_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let loaded = Settings::load(&dir.path().join("app.json")).unwrap();
        assert_eq!(loaded.settings, Settings::default());
        assert_eq!(loaded.settings.hotkey.to_string(), "Ctrl+Alt+M");
        assert!(loaded.message.is_none());
    }

    #[test]
    fn round_trip_keeps_values_and_unknown_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sub").join("app.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            "\u{feff}{\"hotkey\":\"Win+Shift+F13\",\"later\":{\"a\":1}}",
        )
        .unwrap();

        let mut settings = Settings::load(&path).unwrap().settings;
        assert_eq!(settings.hotkey.to_string(), "Shift+Win+F13");
        assert!(settings.notices, "a missing field has its default");
        settings.theme = Theme::Dark;
        settings.window = Some(Bounds {
            x: -10,
            y: 20,
            width: 800,
            height: 600,
        });
        settings.save(&path).unwrap();
        settings.save(&path).unwrap();

        let again = Settings::load(&path).unwrap().settings;
        assert_eq!(again, settings);
        assert_eq!(again.unknown["later"]["a"], 1);
        assert!(!path.with_extension("json.tmp").exists());
    }

    #[test]
    fn a_broken_file_is_set_aside() {
        for broken in ["not json", "{\"theme\":\"pink\"}", "[]"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("app.json");
            fs::write(&path, broken).unwrap();

            let loaded = Settings::load(&path).unwrap();
            assert_eq!(loaded.settings, Settings::default(), "{broken}");
            assert!(loaded.message.unwrap().contains("app.json.broken-"));
            assert!(!path.exists());
            let kept = fs::read_dir(dir.path()).unwrap().next().unwrap().unwrap();
            assert_eq!(fs::read_to_string(kept.path()).unwrap(), broken);
        }
    }

    #[test]
    fn a_key_that_is_not_one_costs_only_the_key() {
        for key in ["\"Ctrl+Nothing\"", "7", "null"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("app.json");
            let text = format!("{{\"hotkey\":{key},\"theme\":\"dark\",\"hotkeyOff\":true}}");
            fs::write(&path, &text).unwrap();

            let loaded = Settings::load(&path).unwrap();
            assert_eq!(loaded.settings.hotkey, Hotkey::DEFAULT, "{key}");
            assert_eq!(loaded.settings.theme, Theme::Dark);
            assert!(loaded.settings.hotkey_off);
            assert!(loaded.message.unwrap().contains("Ctrl+Alt+M"));
            assert_eq!(fs::read_to_string(&path).unwrap(), text, "left in place");
        }
    }

    #[test]
    fn an_unreadable_file_is_an_error_not_defaults() {
        let dir = tempfile::tempdir().unwrap();
        // A folder where the file should be: it exists and can not be read.
        assert!(Settings::load(dir.path()).is_err());
    }
}
