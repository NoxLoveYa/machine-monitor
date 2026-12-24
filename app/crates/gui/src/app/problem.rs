//! What is wrong with the config file: on the first screen before there is anything to show, later in a band and a
//! dialog over what the last good config shows.

use std::{path::Path, rc::Rc};

use slint::{ComponentHandle, ModelRc, VecModel};

use super::{App, State, on, sync_model};
use crate::{ErrorRow, MainWindow, ProblemUi, protocol::Problem};

#[derive(Default)]
pub(crate) struct ProblemState {
    /// The dialog is open.
    open: bool,
    errors: Rc<VecModel<ErrorRow>>,
}

impl State {
    /// What is wrong with the config, whether the engine works on or not.
    pub(super) fn any_problem(&self) -> Option<&Problem> {
        let of_view = || self.view.as_ref()?.problem.as_ref();
        self.problem.as_ref().or_else(of_view)
    }
}

/// The errors as text to paste.
fn text_of(problem: &Problem) -> String {
    let errors = problem.errors.iter().map(|e| match e.place.as_str() {
        "" => format!("- {}", e.text),
        place => format!("- {place}: {}", e.text),
    });
    let lines: Vec<String> = std::iter::once(problem.path.clone())
        .chain(errors)
        .collect();
    lines.join("\n")
}

impl App {
    pub(super) fn wire_problem(&self, window: &MainWindow) {
        let ui = window.global::<ProblemUi<'_>>();
        ui.set_errors(ModelRc::from(self.state.borrow().config.errors.clone()));
        on!(self, ui, on_open_folder, |a| a.open_config_folder());
        on!(self, ui, on_copy, |a| {
            let text = a.state.borrow().any_problem().map(text_of);
            if let Some(text) = text {
                a.copy(&text, "Errors copied");
            }
        });
        on!(self, ui, on_closed, |a| a.show_errors(false));
        on!(self, ui, on_band_clicked, |a| {
            if a.problem_is(|p| p.errors.is_empty()) {
                a.open_config_folder();
            } else {
                a.show_errors(true);
            }
        });
    }

    pub(super) fn problem_is(&self, so: impl Fn(&Problem) -> bool) -> bool {
        self.state.borrow().any_problem().is_some_and(so)
    }

    pub(super) fn show_errors(&self, on: bool) {
        self.state.borrow_mut().config.open = on;
        if let Some(window) = self.window.upgrade() {
            self.refresh_problem(&window);
        }
    }

    pub(super) fn refresh_problem(&self, window: &MainWindow) {
        let mut state = self.state.borrow_mut();
        let s = &mut *state;
        let problem = s.any_problem().cloned().unwrap_or_default();
        // The file is good again, or there is nothing of the monitor left to show behind the dialog.
        s.config.open &= s.problem.is_none() && !problem.errors.is_empty();
        let (open, model) = (s.config.open, s.config.errors.clone());
        drop(state);
        let folder = Path::new(&problem.path).parent();
        let ui = window.global::<ProblemUi<'_>>();
        ui.set_title(problem.title.into());
        ui.set_text(problem.text.into());
        ui.set_path(problem.path.as_str().into());
        ui.set_has_folder(folder.is_some_and(|f| self.host.has_folder(f)));
        let rows = problem.errors.into_iter().map(|e| ErrorRow {
            place: e.place.into(),
            text: e.text.into(),
        });
        sync_model(&model, rows.collect());
        ui.set_open(open);
    }
}
