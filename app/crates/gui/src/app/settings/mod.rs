//! The settings page: every change applies at once, and is kept by [`Prefs`]. The key has a file of its own.

mod key;
mod licences;
mod memory;

use std::{path::PathBuf, rc::Rc};

use platform::settings::Theme;
use slint::{ComponentHandle, ModelRc, VecModel};

pub use memory::InMemory;

use super::{App, on};
use crate::{
    LicenceLine, MainWindow, Screen, SettingsUi, Tokens,
    prefs::{Prefs, Settings, Trouble, TroubleKind},
};

#[derive(Default)]
pub(crate) struct SettingsState {
    /// Windows shows its apps dark.
    system_dark: bool,
    /// Started light, whatever the setting says, until a theme is picked.
    light: bool,
    key: key::KeyState,
    /// What went wrong at the start and was not closed yet.
    troubles: Vec<Trouble>,
}

const THEMES: [Theme; 3] = [Theme::System, Theme::Dark, Theme::Light];

/// What helps against a trouble of the start. The key can be another one; a file can only be looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fix {
    Key,
    Folder,
}

impl Fix {
    fn of(kind: TroubleKind) -> Option<Self> {
        match kind {
            TroubleKind::Key => Some(Self::Key),
            TroubleKind::File => Some(Self::Folder),
            TroubleKind::Other => None,
        }
    }

    fn words(self) -> &'static str {
        match self {
            Self::Key => "Choose a key",
            Self::Folder => "Open its folder",
        }
    }
}

impl App {
    pub(super) fn wire_settings(&self, window: &MainWindow) {
        // Until Windows says what it wants, the theme the window was started with.
        let dark = window.global::<Tokens<'_>>().get_dark();
        self.state.borrow_mut().settings.system_dark = dark;

        let ui = window.global::<SettingsUi<'_>>();
        ui.set_version(env!("CARGO_PKG_VERSION").into());
        on!(self, ui, on_theme_picked, |a, i| {
            let theme = usize::try_from(i).ok().and_then(|i| THEMES.get(i));
            a.pick_theme(theme.copied().unwrap_or_default());
        });
        on!(self, ui, on_autostart_toggled, |a, on| {
            a.change(|s| s.start_with_windows = on);
        });
        on!(self, ui, on_notices_toggled, |a, on| {
            a.change(|s| s.notices = on);
        });
        on!(self, ui, on_single_keys_toggled, |a, on| {
            a.change(|s| s.single_keys = on);
        });
        on!(self, ui, on_open_config_folder, |a| a.open_config_folder());
        on!(self, ui, on_open_licences, |a| a.open_licences());
        on!(self, ui, on_trouble_clicked, |a| a.fix_trouble());
        on!(self, ui, on_trouble_closed, |a| a.close_trouble());
        self.wire_key(&ui);
    }

    pub(super) fn prefs(&self) -> Rc<dyn Prefs> {
        self.prefs.borrow().clone()
    }

    /// The settings of the app. Call it before the window shows: the theme is applied, and what went wrong at the
    /// start is told in a band.
    pub fn set_prefs(&self, prefs: Rc<dyn Prefs>) {
        let troubles = prefs.troubles();
        *self.prefs.borrow_mut() = prefs;
        self.state.borrow_mut().settings.troubles = troubles;
        self.apply_theme();
        self.refresh();
    }

    /// Windows shows its apps dark, or light: told at the start and at every change.
    pub fn set_system_dark(&self, dark: bool) {
        self.state.borrow_mut().settings.system_dark = dark;
        self.apply_theme();
    }

    /// Light, whatever the setting says, until a theme is picked (`--light`).
    pub fn start_light(&self) {
        self.state.borrow_mut().settings.light = true;
        self.apply_theme();
    }

    pub(super) fn pick_theme(&self, theme: Theme) {
        self.state.borrow_mut().settings.light = false;
        self.change(|s| s.theme = theme);
        self.apply_theme();
    }

    fn apply_theme(&self) {
        let theme = self.prefs().settings().theme;
        let (system_dark, light) = {
            let settings = &self.state.borrow().settings;
            (settings.system_dark, settings.light)
        };
        let dark = !light
            && match theme {
                Theme::System => system_dark,
                Theme::Dark => true,
                Theme::Light => false,
            };
        if let Some(window) = self.window.upgrade() {
            // The window tells when it changed: `theme_changed`.
            window.global::<Tokens<'_>>().set_dark(dark);
        }
    }

    /// Changes the settings and keeps them. What cannot be done stays as it was, with the reason.
    fn change(&self, change: impl FnOnce(&mut Settings)) {
        let prefs = self.prefs();
        let mut settings = prefs.settings();
        change(&mut settings);
        if let Err(why) = prefs.set(&settings) {
            self.show_error(&why);
        }
        self.refresh_settings();
    }

    // ---- Trouble of the start ----

    fn fix_trouble(&self) {
        let trouble = self.state.borrow().settings.troubles.first().cloned();
        let Some(fix) = trouble.and_then(|trouble| Fix::of(trouble.kind)) else {
            return;
        };
        self.close_trouble();
        match fix {
            Fix::Key => {
                if let Some(window) = self.window.upgrade() {
                    window.global::<SettingsUi<'_>>().set_to_key(true);
                }
                self.go(Screen::Settings);
            }
            Fix::Folder => {
                let folder = platform::paths::settings_file();
                if let Some(folder) = folder.as_deref().and_then(|f| f.parent()) {
                    self.open_folder(folder);
                }
            }
        }
    }

    fn close_trouble(&self) {
        {
            let troubles = &mut self.state.borrow_mut().settings.troubles;
            if !troubles.is_empty() {
                troubles.remove(0);
            }
        }
        self.refresh_trouble();
    }

    /// The first trouble, on every screen; the next one once it is closed.
    pub(super) fn refresh_trouble(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let trouble = self.state.borrow().settings.troubles.first().cloned();
        let action = trouble.as_ref().and_then(|t| Fix::of(t.kind));
        let action = action.map_or("", Fix::words);
        let ui = window.global::<SettingsUi<'_>>();
        ui.set_trouble(trouble.map(|t| t.words).unwrap_or_default().into());
        ui.set_trouble_action(action.into());
    }

    // ---- Folders and licences ----

    /// Where the config with the machines is: the engine says it when it cannot read it, else it is in its usual place.
    pub(super) fn config_folder(&self) -> Option<PathBuf> {
        let s = self.state.borrow();
        let told = s.any_problem().map(|p| PathBuf::from(&p.path));
        // shortcut: a config elsewhere (`--config`) is not known here; `hello` could carry its path.
        let file = told
            .filter(|p| !p.as_os_str().is_empty())
            .or_else(platform::paths::settings_file)?;
        file.parent().map(PathBuf::from)
    }

    fn open_licences(&self) {
        if let Some(window) = self.window.upgrade() {
            let lines = licences::lines(licences::NOTICES).into_iter();
            let lines: Vec<LicenceLine> = lines
                .map(|line| LicenceLine {
                    text: line.text.into(),
                    heading: line.heading,
                })
                .collect();
            let ui = window.global::<SettingsUi<'_>>();
            ui.set_licence_lines(ModelRc::new(VecModel::from(lines)));
        }
        self.go(Screen::Licences);
    }

    pub(super) fn refresh_settings(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let settings = self.prefs().settings();
        let folder = self.config_folder().unwrap_or_default();
        let ui = window.global::<SettingsUi<'_>>();
        let theme = THEMES.iter().position(|t| *t == settings.theme);
        ui.set_theme(theme.unwrap_or(0) as i32);
        ui.set_autostart(settings.start_with_windows);
        ui.set_notices(settings.notices);
        ui.set_single_keys(settings.single_keys);
        ui.set_config_folder(folder.to_string_lossy().as_ref().into());
        self.refresh_key(&ui, &settings);
    }
}
