//! The real [`Prefs`]: the settings file, the global key and the start with Windows.

use std::{
    cell::RefCell,
    io,
    path::PathBuf,
    rc::Weak,
    sync::{Arc, Mutex, MutexGuard},
};

use platform::{autostart::Autostart, settings::Bounds, shell::Shell};

use crate::prefs::{Hotkey, HotkeyError, Prefs, Settings, Trouble, TroubleKind};

/// The settings and their file. Shared with the shell's thread, which saves when Windows ends the session.
pub(super) struct Stored {
    /// `None`: nothing is written, or the user's file would be lost.
    path: Option<PathBuf>,
    settings: Settings,
}

pub(super) type Shared = Arc<Mutex<Stored>>;

pub(super) fn lock(stored: &Shared) -> MutexGuard<'_, Stored> {
    stored.lock().unwrap_or_else(|e| e.into_inner())
}

impl Stored {
    /// Reads the file. The second value: what the user should know about it.
    pub fn load(path: Option<PathBuf>) -> (Self, Vec<Trouble>) {
        let mut troubles = Vec::new();
        let (path, settings) = match path {
            Some(path) => match Settings::load(&path) {
                Ok(loaded) => {
                    let file = |words| Trouble::new(TroubleKind::File, words);
                    troubles.extend(loaded.message.map(file));
                    (Some(path), loaded.settings)
                }
                Err(e) => {
                    troubles.push(Trouble::new(
                        TroubleKind::File,
                        format!(
                            "The settings file {} cannot be read ({e}). Changes are not kept.",
                            path.display()
                        ),
                    ));
                    (None, Settings::default())
                }
            },
            None => {
                troubles.push(Trouble::new(
                    TroubleKind::Other,
                    "Windows gives no folder for settings. Changes are not kept.",
                ));
                (None, Settings::default())
            }
        };
        (Self { path, settings }, troubles)
    }

    pub fn window(&self) -> Option<Bounds> {
        self.settings.window
    }

    /// Takes `next` once it is in the file.
    fn keep(&mut self, next: Settings) -> Result<(), String> {
        let path = self
            .path
            .as_ref()
            .ok_or("There is no settings file to keep this in.")?;
        next.save(path)
            .map_err(|e| format!("The settings could not be saved: {e}."))?;
        self.settings = next;
        Ok(())
    }

    /// Keeps where the window is.
    pub fn remember(&mut self, window: Bounds) {
        if self.settings.window == Some(window) {
            return;
        }
        let next = Settings {
            window: Some(window),
            ..self.settings.clone()
        };
        if let Err(e) = self.keep(next) {
            log::warn!("the place of the window is not kept: {e}");
        }
    }
}

/// What the settings do to Windows. A trait so that the tests touch neither the key nor the registry.
pub(super) trait System {
    fn set_hotkey(&self, key: Option<Hotkey>) -> Result<(), HotkeyError>;
    fn suspend_hotkey(&self);
    fn resume_hotkey(&self) -> Result<(), HotkeyError>;
    /// Whether the app starts with Windows. An entry that is on is written again with this exe.
    fn autostart(&self) -> io::Result<bool>;
    fn set_autostart(&self, on: bool) -> io::Result<()>;
}

pub(super) struct Windows {
    /// Weak: the tray icon goes when the desktop ends, though the window still holds the settings.
    pub shell: Weak<Shell>,
    pub autostart: Option<Autostart>,
}

impl System for Windows {
    fn set_hotkey(&self, key: Option<Hotkey>) -> Result<(), HotkeyError> {
        let shell = self.shell.upgrade();
        shell.map_or(Ok(()), |shell| shell.set_hotkey(key))
    }

    fn suspend_hotkey(&self) {
        if let Some(shell) = self.shell.upgrade() {
            shell.suspend_hotkey();
        }
    }

    fn resume_hotkey(&self) -> Result<(), HotkeyError> {
        let shell = self.shell.upgrade();
        shell.map_or(Ok(()), |shell| shell.resume_hotkey())
    }

    fn autostart(&self) -> io::Result<bool> {
        self.autostart
            .as_ref()
            .map_or(Ok(false), Autostart::refresh)
    }

    fn set_autostart(&self, on: bool) -> io::Result<()> {
        let autostart = self.autostart.as_ref();
        let autostart =
            autostart.ok_or_else(|| io::Error::other("the program's path is unknown"))?;
        autostart.set_enabled(on)
    }
}

/// The key that is to be registered.
fn key_of(settings: &Settings) -> Option<Hotkey> {
    (!settings.hotkey_off).then_some(settings.hotkey)
}

pub(super) struct Store {
    stored: Shared,
    system: Box<dyn System>,
    troubles: RefCell<Vec<Trouble>>,
    /// Told after every change.
    changed: Box<dyn Fn(&Settings)>,
}

impl Store {
    /// Registers the key and reads whether the app starts with Windows (the installer may have set that).
    pub fn new(
        stored: Shared,
        system: Box<dyn System>,
        mut troubles: Vec<Trouble>,
        changed: Box<dyn Fn(&Settings)>,
    ) -> Self {
        let key = {
            let mut stored = lock(&stored);
            match system.autostart() {
                Ok(on) => stored.settings.start_with_windows = on,
                Err(e) => troubles.push(Trouble::new(
                    TroubleKind::Other,
                    format!("Start with Windows cannot be read: {e}."),
                )),
            }
            key_of(&stored.settings)
        };
        if let Some(key) = key
            && let Err(e) = system.set_hotkey(Some(key))
        {
            troubles.push(Trouble::new(
                TroubleKind::Key,
                format!("The key {} cannot be used: {e}.", key.display_name()),
            ));
        }
        for trouble in &troubles {
            log::warn!("{}", trouble.words);
        }
        Self {
            stored,
            system,
            troubles: RefCell::new(troubles),
            changed,
        }
    }
}

impl Prefs for Store {
    fn settings(&self) -> Settings {
        lock(&self.stored).settings.clone()
    }

    fn set(&self, settings: &Settings) -> Result<(), String> {
        let old = self.settings();
        let next = Settings {
            theme: settings.theme,
            notices: settings.notices,
            single_keys: settings.single_keys,
            start_with_windows: settings.start_with_windows,
            ..old.clone()
        };
        if next == old {
            return Ok(());
        }
        let autostart = next.start_with_windows != old.start_with_windows;
        if autostart {
            self.system
                .set_autostart(next.start_with_windows)
                .map_err(|e| format!("Start with Windows could not be changed: {e}."))?;
        }
        let kept = lock(&self.stored).keep(next.clone());
        if let Err(e) = kept {
            if autostart && let Err(back) = self.system.set_autostart(old.start_with_windows) {
                log::warn!("cannot undo the change of autostart: {back}");
            }
            return Err(e);
        }
        (self.changed)(&next);
        Ok(())
    }

    fn set_key(&self, key: Option<Hotkey>) -> Result<(), HotkeyError> {
        let old = self.settings();
        self.system.set_hotkey(key)?;
        let next = Settings {
            hotkey: key.unwrap_or(old.hotkey),
            hotkey_off: key.is_none(),
            ..old.clone()
        };
        let kept = lock(&self.stored).keep(next.clone());
        if let Err(e) = kept {
            if let Err(back) = self.system.set_hotkey(key_of(&old)) {
                log::warn!("cannot take the old key back: {back}");
            }
            return Err(HotkeyError::Os(io::Error::other(e)));
        }
        (self.changed)(&next);
        Ok(())
    }

    fn record_key(&self, on: bool) {
        if on {
            self.system.suspend_hotkey();
        } else if let Err(e) = self.system.resume_hotkey() {
            log::warn!("cannot take the key back: {e}");
            let words = format!("The key cannot be used any more: {e}.");
            let trouble = Trouble::new(TroubleKind::Key, words);
            self.troubles.borrow_mut().push(trouble);
        }
    }

    fn troubles(&self) -> Vec<Trouble> {
        self.troubles.borrow().clone()
    }
}

#[cfg(test)]
mod tests {
    use std::{cell::Cell, rc::Rc};

    use platform::settings::Theme;

    use super::*;

    /// What was done to it, and whether it says no.
    #[derive(Default)]
    struct Fake {
        key: Cell<Option<Hotkey>>,
        autostart: Cell<bool>,
        taken: Cell<bool>,
        denied: Cell<bool>,
        suspended: Cell<bool>,
    }

    impl System for Rc<Fake> {
        fn set_hotkey(&self, key: Option<Hotkey>) -> Result<(), HotkeyError> {
            if self.taken.get() {
                return Err(HotkeyError::Taken);
            }
            self.key.set(key);
            Ok(())
        }
        fn suspend_hotkey(&self) {
            self.suspended.set(true);
        }
        fn resume_hotkey(&self) -> Result<(), HotkeyError> {
            self.suspended.set(false);
            if self.taken.get() {
                return Err(HotkeyError::Taken);
            }
            Ok(())
        }
        fn autostart(&self) -> io::Result<bool> {
            Ok(self.autostart.get())
        }
        fn set_autostart(&self, on: bool) -> io::Result<()> {
            if self.denied.get() {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            self.autostart.set(on);
            Ok(())
        }
    }

    fn store(path: Option<PathBuf>, fake: &Rc<Fake>) -> Store {
        let (stored, troubles) = Stored::load(path);
        Store::new(
            Arc::new(Mutex::new(stored)),
            Box::new(fake.clone()),
            troubles,
            Box::new(|_| {}),
        )
    }

    fn f(n: u8) -> Hotkey {
        format!("Ctrl+F{n}").parse().unwrap()
    }

    #[test]
    fn the_start_registers_the_key_and_reads_autostart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.json");
        let fake = Rc::<Fake>::default();
        fake.autostart.set(true);
        let settings = store(Some(path.clone()), &fake).settings();
        assert!(settings.start_with_windows);
        assert_eq!(fake.key.get(), Some(Hotkey::DEFAULT));

        let fake = Rc::<Fake>::default();
        fake.taken.set(true);
        let troubles = store(Some(path), &fake).troubles();
        assert_eq!(troubles.len(), 1, "{troubles:?}");
        assert_eq!(troubles[0].kind, TroubleKind::Key);
        assert!(
            troubles[0].words.contains("another program"),
            "{troubles:?}"
        );
    }

    #[test]
    fn a_change_is_saved_and_leaves_key_and_place_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.json");
        let fake = Rc::<Fake>::default();
        let prefs = store(Some(path.clone()), &fake);
        let mut wanted = prefs.settings();
        wanted.theme = Theme::Light;
        wanted.notices = false;
        wanted.single_keys = false;
        wanted.start_with_windows = true;
        wanted.hotkey = f(5);
        prefs.set(&wanted).unwrap();
        assert!(fake.autostart.get());
        let saved = Settings::load(&path).unwrap().settings;
        assert_eq!((saved.theme, saved.notices), (Theme::Light, false));
        assert!(!saved.single_keys);
        assert_eq!(saved.hotkey, Hotkey::DEFAULT, "the key has its own call");
    }

    #[test]
    fn a_change_that_fails_leaves_the_old_settings() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Rc::<Fake>::default();
        let prefs = store(Some(dir.path().join("app.json")), &fake);
        let mut wanted = prefs.settings();
        wanted.start_with_windows = true;
        fake.denied.set(true);
        assert!(
            prefs
                .set(&wanted)
                .unwrap_err()
                .contains("Start with Windows")
        );
        assert!(!prefs.settings().start_with_windows);

        // A folder stands where the file is written first: saving fails.
        fake.denied.set(false);
        std::fs::create_dir(dir.path().join("app.json.tmp")).unwrap();
        assert!(
            prefs
                .set(&wanted)
                .unwrap_err()
                .contains("could not be saved")
        );
        assert!(!prefs.settings().start_with_windows);
        assert!(!fake.autostart.get(), "undone");
        assert!(matches!(prefs.set_key(Some(f(6))), Err(HotkeyError::Os(_))));
        assert_eq!(fake.key.get(), Some(Hotkey::DEFAULT), "the old key is back");
    }

    #[test]
    fn a_key_that_is_refused_changes_nothing_and_no_key_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.json");
        let fake = Rc::<Fake>::default();
        let prefs = store(Some(path.clone()), &fake);
        fake.taken.set(true);
        assert!(matches!(prefs.set_key(Some(f(7))), Err(HotkeyError::Taken)));
        assert_eq!(prefs.settings().hotkey, Hotkey::DEFAULT);
        assert!(!path.exists());

        fake.taken.set(false);
        prefs.set_key(None).unwrap();
        assert!(Settings::load(&path).unwrap().settings.hotkey_off);
        let other = Rc::<Fake>::default();
        store(Some(path.clone()), &other);
        assert_eq!(other.key.get(), None, "no key stays no key");
        prefs.set_key(Some(f(7))).unwrap();
        assert_eq!(fake.key.get(), Some(f(7)));
        assert!(!prefs.settings().hotkey_off);
    }

    #[test]
    fn recording_frees_the_key_and_a_lost_key_is_a_trouble() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Rc::<Fake>::default();
        let prefs = store(Some(dir.path().join("app.json")), &fake);
        prefs.record_key(true);
        assert!(fake.suspended.get());
        prefs.record_key(false);
        assert!(!fake.suspended.get() && prefs.troubles().is_empty());
        fake.taken.set(true);
        prefs.record_key(false);
        assert_eq!(prefs.troubles().len(), 1);
    }

    #[test]
    fn the_place_of_the_window_is_kept_and_an_unreadable_file_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.json");
        let place = Bounds {
            x: 5,
            y: 6,
            width: 800,
            height: 600,
        };
        let (mut stored, _) = Stored::load(Some(path.clone()));
        stored.remember(place);
        assert_eq!(Stored::load(Some(path)).0.window(), Some(place));

        // A folder where the file should be: it can not be read.
        let (mut stored, troubles) = Stored::load(Some(dir.path().to_path_buf()));
        assert_eq!(troubles.len(), 1);
        assert_eq!(troubles[0].kind, TroubleKind::File);
        stored.remember(place);
        assert_eq!(stored.window(), None);
    }
}
