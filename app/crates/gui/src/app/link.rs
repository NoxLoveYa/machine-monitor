//! What the window says while the engine starts, cannot work or is gone, and the tries to start it again.

use std::{path::Path, time::Duration};

use slint::{ComponentHandle, TimerMode};

use super::{App, on};
use crate::{AppUi, MainWindow, protocol::Request};

/// The pauses before the engine is started again; after the last one the reader decides.
const TRIES: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(4),
    Duration::from_secs(10),
];

#[derive(Default)]
pub(crate) struct LinkState {
    /// The engine is gone, with its last words.
    ended: Option<String>,
    /// Starts since it worked last.
    tries: usize,
}

impl LinkState {
    /// It said something of use.
    pub fn works(&mut self) {
        *self = Self::default();
    }

    fn gave_up(&self) -> bool {
        self.ended.is_some() && self.tries >= TRIES.len()
    }
}

const TRY_AGAIN: &str = "Try again";
const BEGIN: &str = "Begin with this computer";

impl App {
    pub(super) fn wire_link(&self, window: &MainWindow) {
        let ui = window.global::<AppUi<'_>>();
        on!(self, ui, on_start_main_clicked, |a| {
            // Only an engine that is there can write a config.
            let first = a.problem_is(|p| p.starter) && a.state.borrow().link.ended.is_none();
            if first {
                a.wire.send(&Request::Starter);
            } else {
                a.start_again();
            }
        });
        on!(self, ui, on_trouble_clicked, |a| a.start_again());
        on!(self, ui, on_start_other_clicked, |a| a.open_config_folder());
    }

    /// The engine ended or could not be started; `words` is the last it said.
    pub fn engine_ended(&self, words: &str) {
        log::warn!("the engine ended: {words}");
        let pause = {
            let mut s = self.state.borrow_mut();
            s.link.ended = Some(words.to_owned());
            // It said why it cannot work: trying again by itself would change nothing.
            let pause = TRIES.get(s.link.tries).filter(|_| s.problem.is_none());
            s.link.tries += usize::from(pause.is_some());
            pause
        };
        if let Some(pause) = pause {
            let weak = self.me.clone();
            self.link_timer
                .start(TimerMode::SingleShot, *pause, move || {
                    if let Some(app) = weak.upgrade() {
                        app.wire.restart();
                        app.link_is_new();
                    }
                });
        }
        self.refresh();
    }

    /// The button: at once, and with all tries again.
    fn start_again(&self) {
        self.link_timer.stop();
        {
            let mut s = self.state.borrow_mut();
            s.link = Default::default();
            s.problem = None;
        }
        self.wire.restart();
        self.link_is_new();
        self.refresh();
    }

    /// A new engine knows nothing of what the old one was told.
    fn link_is_new(&self) {
        let hidden = {
            let mut s = self.state.borrow_mut();
            s.opened = None;
            !s.window_visible
        };
        if hidden {
            let request = Request::Visible { on: false };
            self.wire.send(&request);
        }
        self.refresh_open();
    }

    pub(super) fn open_config_folder(&self) {
        if let Some(folder) = self.config_folder() {
            self.open_folder(&folder);
        }
    }

    pub(crate) fn open_folder(&self, folder: &Path) {
        if let Err(e) = self.host.open_folder(folder) {
            log::warn!("cannot open {}: {e}", folder.display());
            self.show_error("The folder could not be opened. It may have been removed.");
        }
    }

    pub(super) fn refresh_link(&self, window: &MainWindow) {
        let ui = window.global::<AppUi<'_>>();
        let s = self.state.borrow();
        let last = s.link.ended.as_deref().unwrap_or_default();
        let (title, text, main, other) = if let Some(problem) = &s.problem {
            let folder = Path::new(&problem.path).parent();
            let has_folder = folder.is_some_and(|f| self.host.has_folder(f));
            let text = match problem.path.as_str() {
                "" => problem.text.clone(),
                path => format!("{}\n{path}", problem.text),
            };
            let other = if has_folder { "Open its folder" } else { "" };
            let begins = problem.starter && s.link.ended.is_none();
            let main = if begins { BEGIN } else { TRY_AGAIN };
            (problem.title.clone(), text, main, other)
        } else if s.link.gave_up() {
            let text = match last {
                "" => "It ended without a word.".to_owned(),
                words => format!("The last it said: {words}"),
            };
            ("The engine does not start".into(), text, TRY_AGAIN, "")
        } else if s.link.ended.is_some() {
            let text = "It ended, and is started again in a moment.".into();
            ("Starting the engine again".into(), text, "", "")
        } else {
            let text = "Asking them what they do. This takes a few seconds.".into();
            ("Looking for your machines".into(), text, "", "")
        };
        ui.set_start_title(title.into());
        ui.set_start_text(text.into());
        ui.set_start_main(main.into());
        ui.set_start_other(other.into());

        let (trouble, action) = if s.view.is_none() || s.link.ended.is_none() {
            ("", "")
        } else if s.link.gave_up() {
            (
                "The engine stopped and does not start. What you see is the last it said.",
                TRY_AGAIN,
            )
        } else {
            (
                "Reconnecting. The engine stopped, and what you see is the last it said.",
                "",
            )
        };
        ui.set_trouble(trouble.into());
        ui.set_trouble_action(action.into());
    }
}
