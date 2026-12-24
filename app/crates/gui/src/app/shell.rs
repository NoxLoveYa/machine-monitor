//! The shell of the window: the screens, back and Esc, the machines in the bar, the one message at the bottom, and
//! whether anybody looks.

use std::{rc::Rc, time::Duration};

use slint::{ComponentHandle, ModelRc, TimerMode, VecModel};

use super::{App, Focus, on, sync_model};
use crate::{
    AppUi, FocusMode, Glyphs, MainWindow, MenuRow, Screen, Shell, Tokens, protocol::Request,
};

/// How long a message stays; an error and one with a button longer, so there is time for it.
const TOAST_TIME: Duration = Duration::from_secs(5);
const TOAST_LONG: Duration = Duration::from_secs(8);

#[derive(Default)]
pub(crate) struct ShellState {
    /// A dialog is open.
    pub veiled: bool,
    pub reduced_motion: bool,
    machines: Rc<VecModel<MenuRow>>,
}

impl App {
    pub(super) fn wire_shell(&self, window: &MainWindow) {
        let shell = window.global::<Shell<'_>>();
        on!(self, shell, on_back, |a| a.back());
        on!(self, shell, on_escape, |a| a.back());
        on!(self, shell, on_veiled, |a, on| {
            a.state.borrow_mut().shell.veiled = on;
            a.update_motion();
        });
        on!(self, shell, on_theme_changed, |a| a.theme_changed());
        on!(self, shell, on_toast_clicked, |a| {
            a.end_toast();
            a.open_noticed();
        });

        let ui = window.global::<AppUi<'_>>();
        ui.set_machines(ModelRc::from(self.state.borrow().shell.machines.clone()));
        on!(self, ui, on_go, |a, i| {
            a.go(match i {
                0 => Screen::Now,
                1 => Screen::Jobs,
                _ => Screen::Figures,
            });
        });
        on!(self, ui, on_open_alerts, |a| a.go(Screen::Alerts));
        on!(self, ui, on_open_settings, |a| a.go(Screen::Settings));
        on!(self, ui, on_machine_picked, |a, i| a.pick_machine(i));
    }

    // ---- Screens ----

    /// Shows a place of the bar.
    pub fn go(&self, screen: Screen) {
        let from = {
            let mut s = self.state.borrow_mut();
            if screen != Screen::Job {
                s.page = None;
            }
            std::mem::replace(&mut s.screen, screen)
        };
        if from != screen {
            self.close_card_menu();
            self.cancel_record();
        }
        // First what it shows, then the screen itself: it opens with its content.
        self.refresh();
        if let Some(window) = self.window.upgrade() {
            window.global::<AppUi<'_>>().set_screen(screen);
        }
    }

    /// Opens the page of a job.
    pub fn open_page(&self, id: &str) {
        {
            let mut s = self.state.borrow_mut();
            let from = match &s.page {
                Some((_, from)) => *from,
                None => s.screen,
            };
            s.page = Some((id.to_owned(), from));
            s.log.forget();
        }
        self.go(Screen::Job);
    }

    /// The back button and Esc: out of the page of a job to where it was opened, out of the jobs to the first screen,
    /// there from what is chosen to all machines, and then out of sight.
    pub fn back(&self) {
        let (screen, focus, page) = {
            let s = self.state.borrow();
            (s.screen, s.focus.clone(), s.page.clone())
        };
        match (screen, focus) {
            (Screen::Job, _) => self.go(page.map_or(Screen::Now, |(_, from)| from)),
            (Screen::Licences, _) => self.go(Screen::Settings),
            // A key that is recorded ends first.
            (Screen::Settings, _) if self.is_recording() => self.cancel_record(),
            (Screen::Jobs | Screen::Alerts | Screen::Figures | Screen::Settings, _) => {
                self.go(Screen::Now);
            }
            (Screen::Now, Focus::All) => {
                self.close_card_menu();
                self.host.put_away();
            }
            (Screen::Now, _) => self.look_at(Focus::All),
        }
    }

    /// Row 0 of the menu in the bar is all machines.
    pub(crate) fn pick_machine(&self, row: i32) {
        let focus = {
            let s = self.state.borrow();
            let i = usize::try_from(row - 1).ok();
            i.and_then(|i| s.machines().get(i))
                .map_or(Focus::All, |m| Focus::Machine(m.id.clone()))
        };
        self.look_at(focus);
        self.go(Screen::Now);
    }

    pub(super) fn machine_rows(&self) -> Vec<MenuRow> {
        let Some(window) = self.window.upgrade() else {
            return Vec::new();
        };
        let glyphs = window.global::<Glyphs<'_>>();
        let s = self.state.borrow();
        let on_stage = match &s.focus {
            Focus::All => None,
            Focus::Machine(id) => Some(id),
            Focus::Job(id) => s.job(id).and_then(|j| s.machine_of(j)).map(|m| &m.id),
        };
        let all = MenuRow {
            text: "All machines".into(),
            icon: glyphs.get_machines(),
            checked: on_stage.is_none(),
            ..MenuRow::default()
        };
        let each = s.machines().iter().map(|m| MenuRow {
            text: m.name.as_str().into(),
            sub: m.words.as_str().into(),
            icon: if m.form == "laptop" {
                glyphs.get_laptop()
            } else {
                glyphs.get_desktop()
            },
            checked: on_stage == Some(&m.id),
            ..MenuRow::default()
        });
        std::iter::once(all).chain(each).collect()
    }

    pub(super) fn refresh_shell(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let rows = self.machine_rows();
        let ui = window.global::<AppUi<'_>>();
        let s = self.state.borrow();
        let chosen = rows.iter().find(|r| r.checked).cloned().unwrap_or_default();
        let shown = match (s.screen, &s.page) {
            (Screen::Job, Some((_, from))) => *from,
            (screen, _) => screen,
        };
        let place = match shown {
            Screen::Now => 0,
            Screen::Jobs | Screen::Job => 1,
            Screen::Figures => 2,
            Screen::Alerts | Screen::Settings | Screen::Licences => -1,
        };
        ui.set_unread(s.view.as_ref().map_or(0, |v| v.counts.unread as i32));
        ui.set_place(place);
        ui.set_machine(chosen.text);
        ui.set_machine_icon(chosen.icon);
        ui.set_ready(s.view.is_some() && s.problem.is_none());
        sync_model(&s.shell.machines, rows);
        drop(s);
        self.refresh_link(&window);
        self.refresh_problem(&window);
        self.refresh_trouble();
    }

    // ---- Who looks ----

    /// The window was hidden, minimised or shown again. A window nobody sees needs no frames, and the engine polls
    /// slower for it.
    pub fn set_window_visible(&self, visible: bool) {
        if std::mem::replace(&mut self.state.borrow_mut().window_visible, visible) == visible {
            return;
        }
        log::debug!("window visible: {visible}");
        self.wire.send(&Request::Visible { on: visible });
        if visible {
            self.refresh();
        } else {
            self.close_card_menu();
            self.update_clock();
        }
        self.update_motion();
    }

    /// The OS setting for animations can change while the app runs: the window reads it again when it gets focus.
    pub fn refresh_reduced_motion(&self) {
        let reduced = self.host.reduced_motion();
        if let Some(window) = self.window.upgrade() {
            window.global::<Tokens<'_>>().set_reduced_motion(reduced);
        }
        self.state.borrow_mut().shell.reduced_motion = reduced;
        self.update_motion();
    }

    /// Every picture has colours of the theme.
    fn theme_changed(&self) {
        self.refresh();
    }

    /// The control with the focus is gone: the screen takes it, and gives it to what is there now.
    pub(super) fn focus_is_lost(&self) {
        if let Some(window) = self.window.upgrade() {
            let mode = window.global::<FocusMode<'_>>();
            mode.set_lost(mode.get_lost().wrapping_add(1));
        }
    }

    // ---- The message at the bottom ----

    /// Says that something is done.
    pub(crate) fn toast(&self, text: &str) {
        self.show_toast(text, "", false);
    }

    /// Says calmly what went wrong.
    pub(crate) fn show_error(&self, text: &str) {
        self.show_toast(text, "", true);
    }

    /// `action` is the text of its button; without one it has none.
    pub(super) fn show_toast(&self, text: &str, action: &str, error: bool) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let shell = window.global::<Shell<'_>>();
        shell.set_toast_text(text.into());
        shell.set_toast_action(action.into());
        shell.set_toast_error(error);
        shell.set_toast_open(true);
        if action.is_empty() {
            self.state.borrow_mut().notice.shown = None;
        }
        let weak = self.me.clone();
        let time = if error || !action.is_empty() {
            TOAST_LONG
        } else {
            TOAST_TIME
        };
        self.toast_timer
            .start(TimerMode::SingleShot, time, move || {
                if let Some(app) = weak.upgrade() {
                    app.end_toast();
                }
            });
    }

    fn end_toast(&self) {
        self.toast_timer.stop();
        if let Some(window) = self.window.upgrade() {
            // Its text stays while it fades.
            window.global::<Shell<'_>>().set_toast_open(false);
        }
    }

    /// Puts text into the clipboard and says so.
    pub(crate) fn copy(&self, text: &str, said: &str) {
        if let Some(window) = self.window.upgrade() {
            window.invoke_copy_text(text.into());
            self.toast(said);
        }
    }
}
