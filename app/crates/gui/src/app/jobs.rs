//! The page with every job: its filters, the search and the list.

use std::rc::Rc;

use slint::{ComponentHandle, Image, Model, ModelRc, VecModel};

use super::{App, State, on, sync_model, words};
use crate::{
    Choice, JobRow, JobsUi, MainWindow, MenuRow, Screen,
    draw::{material::PLATE, row::Row, scene},
    protocol::{Job, JobState},
};

/// The keys on a line, in logical pixels (`ui/jobs/mark.slint`).
pub(super) const MARK: (f32, f32) = (60.0, 12.0);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum Filter {
    #[default]
    All,
    Running,
    Waiting,
    Failed,
    Finished,
}

const FILTERS: [(Filter, &str); 5] = [
    (Filter::All, "All"),
    (Filter::Running, "Running"),
    (Filter::Waiting, "Waiting"),
    (Filter::Failed, "Failed"),
    (Filter::Finished, "Finished"),
];

impl Filter {
    fn takes(self, job: &Job) -> bool {
        match self {
            Self::All => true,
            Self::Running => job.state == JobState::Running,
            Self::Waiting => job.state == JobState::Waiting,
            Self::Failed => job.state == JobState::Failed,
            Self::Finished => !matches!(
                job.state,
                JobState::Running | JobState::Waiting | JobState::Failed
            ),
        }
    }
}

#[derive(Default)]
pub(crate) struct JobsState {
    filter: Filter,
    /// The id of a project; none is all of them.
    project: Option<String>,
    search: String,
    ids: Vec<String>,
    /// The projects behind the rows of the menu, after "All projects".
    projects: Vec<String>,
    drawn: Vec<(Row, u32)>,
    rows: Rc<VecModel<JobRow>>,
    marks: Rc<VecModel<Image>>,
    states: Rc<VecModel<Choice>>,
    project_rows: Rc<VecModel<MenuRow>>,
}

impl JobsState {
    pub fn job(&self, i: i32) -> Option<&String> {
        self.ids.get(usize::try_from(i).ok()?)
    }
}

impl State {
    /// Every word of the search is somewhere in what a line says.
    fn found(&self, job: &Job, search: &str) -> bool {
        let text = [
            &job.title,
            &job.sub,
            &job.words,
            &job.worktree,
            self.project_name(&job.project),
            self.machine_name(job.machine.as_deref()),
        ]
        .join("\n")
        .to_lowercase();
        search.split_whitespace().all(|word| text.contains(word))
    }

    /// The projects that have a job, in the engine's order.
    fn projects_with_jobs(&self) -> Vec<String> {
        let mut ids: Vec<String> = Vec::new();
        let jobs = self.view.iter().flat_map(|v| &v.jobs);
        let known = self.view.iter().flat_map(|v| &v.projects).map(|p| &p.id);
        let used: Vec<&String> = jobs.map(|j| &j.project).filter(|p| !p.is_empty()).collect();
        for id in known
            .filter(|id| used.contains(id))
            .chain(used.iter().copied())
        {
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        ids
    }
}

impl App {
    pub(super) fn wire_jobs(&self, window: &MainWindow) {
        let ui = window.global::<JobsUi<'_>>();
        {
            let s = self.state.borrow();
            ui.set_rows(ModelRc::from(s.jobs.rows.clone()));
            ui.set_marks(ModelRc::from(s.jobs.marks.clone()));
            ui.set_states(ModelRc::from(s.jobs.states.clone()));
            ui.set_projects(ModelRc::from(s.jobs.project_rows.clone()));
        }
        on!(self, ui, on_state_picked, |a, i| {
            let filter = usize::try_from(i).ok().and_then(|i| FILTERS.get(i));
            a.filter(|jobs| jobs.filter = filter.map_or(Filter::All, |f| f.0));
        });
        on!(self, ui, on_project_picked, |a, i| {
            a.filter(|jobs| {
                let i = usize::try_from(i - 1).ok();
                jobs.project = i.and_then(|i| jobs.projects.get(i)).cloned();
            });
        });
        on!(self, ui, on_searched, |a, text| {
            a.filter(|jobs| jobs.search = text.trim().to_lowercase());
        });
        on!(self, ui, on_show_all, |a| {
            if let Some(window) = a.window.upgrade() {
                window.global::<JobsUi<'_>>().set_search("".into());
            }
            a.filter(|jobs| {
                jobs.filter = Filter::All;
                jobs.project = None;
                jobs.search.clear();
            });
            // The button went with what it was for.
            a.focus_is_lost();
        });
        on!(self, ui, on_row_clicked, |a, i| {
            let id = a.state.borrow().jobs.job(i).cloned();
            if let Some(id) = id {
                a.open_page(&id);
            }
        });
        on!(self, ui, on_entered, |a| {
            if let Some(window) = a.window.upgrade() {
                let ui = window.global::<JobsUi<'_>>();
                if ui.get_rows().row_count() > 0 {
                    ui.set_called(ui.get_stop());
                }
            }
        });
    }

    /// Every job of a project.
    pub(super) fn show_project(&self, id: &str) {
        if let Some(window) = self.window.upgrade() {
            window.global::<JobsUi<'_>>().set_search("".into());
        }
        self.filter(|jobs| {
            jobs.filter = Filter::All;
            jobs.project = Some(id.to_owned());
            jobs.search.clear();
        });
        self.go(Screen::Jobs);
    }

    /// Another filter starts at the top.
    fn filter(&self, change: impl FnOnce(&mut super::jobs::JobsState)) {
        change(&mut self.state.borrow_mut().jobs);
        self.close_card_menu();
        self.refresh_jobs();
        if let Some(window) = self.window.upgrade() {
            let ui = window.global::<JobsUi<'_>>();
            ui.set_place(0.0);
            ui.set_stop(0);
        }
    }

    pub(super) fn refresh_jobs(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let time = self.time();
        let scale = window.window().scale_factor();
        let ui = window.global::<JobsUi<'_>>();
        let mut state = self.state.borrow_mut();
        let s = &mut *state;
        let Some(view) = &s.view else {
            return;
        };
        let projects = s.projects_with_jobs();
        if let Some(chosen) = &s.jobs.project
            && !projects.contains(chosen)
        {
            s.jobs.project = None;
        }

        // The numbers on the states count what the project and the search leave.
        let within = |job: &&Job| {
            let of_project = s.jobs.project.as_ref().is_none_or(|p| *p == job.project);
            of_project && s.found(job, &s.jobs.search)
        };
        let left: Vec<&Job> = view.jobs.iter().filter(within).collect();
        let states = FILTERS.map(|(filter, name)| {
            let n = left.iter().filter(|j| filter.takes(j)).count();
            Choice {
                text: format!("{name} {n}").into(),
                ..Choice::default()
            }
        });
        let at = FILTERS.iter().position(|f| f.0 == s.jobs.filter);
        let jobs: Vec<&Job> = left
            .into_iter()
            .filter(|j| s.jobs.filter.takes(j))
            .collect();

        let ids: Vec<String> = jobs.iter().map(|j| j.id.clone()).collect();
        let marks: Vec<Row> = jobs.iter().map(|job| words::row(job, &s.hues)).collect();
        let rows: Vec<JobRow> = jobs.iter().map(|job| row_of(job, time)).collect();
        let filtered =
            s.jobs.filter != Filter::All || s.jobs.project.is_some() || !s.jobs.search.is_empty();
        let (none_title, none_text) = if view.jobs.is_empty() {
            (
                "No jobs yet",
                "What your machines build, test and queue shows up here by itself.",
            )
        } else {
            (
                "No job like that",
                "Another word or another state may find it.",
            )
        };
        let sub = format!(
            "{}{}",
            match (filtered, jobs.len(), view.jobs.len()) {
                (true, some, all) => format!("{some} of {all} jobs"),
                (false, _, all) => words::count(all, "job", "jobs"),
            },
            ", running ones first"
        );
        let sub = if view.jobs.is_empty() {
            String::new()
        } else {
            sub
        };
        let name = match &s.jobs.project {
            Some(id) => s.project_name(id).to_owned(),
            None => "All projects".into(),
        };
        let all = MenuRow {
            text: "All projects".into(),
            checked: s.jobs.project.is_none(),
            ..MenuRow::default()
        };
        let each = projects.iter().map(|id| MenuRow {
            text: s.project_name(id).into(),
            checked: s.jobs.project.as_ref() == Some(id),
            ..MenuRow::default()
        });
        let menu: Vec<MenuRow> = std::iter::once(all).chain(each).collect();

        // The line Tab goes to stays the same job when others come and go.
        let stop = s.jobs.job(ui.get_stop());
        let stop = stop.and_then(|id| ids.iter().position(|i| i == id));
        let jobs = &mut s.jobs;
        jobs.ids = ids;
        jobs.projects = projects;
        draw_marks(jobs, marks, scale);
        let models = (
            jobs.rows.clone(),
            jobs.states.clone(),
            jobs.project_rows.clone(),
        );
        drop(state);
        ui.set_sub(sub.into());
        ui.set_state(at.unwrap_or(0) as i32);
        ui.set_project(name.into());
        ui.set_none_title(none_title.into());
        ui.set_none_text(none_text.into());
        ui.set_filtered(filtered);
        ui.set_stop(stop.unwrap_or(0) as i32);
        sync_model(&models.0, rows);
        sync_model(&models.1, states.to_vec());
        sync_model(&models.2, menu);
    }

    /// For tests: the page is on show with this many lines.
    #[doc(hidden)]
    pub fn listed(&self) -> Option<usize> {
        let s = self.state.borrow();
        (s.screen == Screen::Jobs).then(|| s.jobs.ids.len())
    }
}

fn row_of(job: &Job, time: f64) -> JobRow {
    JobRow {
        title: job.title.as_str().into(),
        sub: job.sub.as_str().into(),
        words: words::join(&[
            &words::percent(job).unwrap_or_default(),
            &job.words,
            words::reason(job),
        ])
        .into(),
        time: words::time(job, time).into(),
        failed: job.is_broken(),
        strong: job.is_broken() || job.state == JobState::Running,
    }
}

/// Most lines look like another one: ended, waiting. Those share a picture.
fn draw_marks(jobs: &mut JobsState, rows: Vec<Row>, scale: f32) {
    let model = jobs.marks.clone();
    let mut drawn: Vec<((Row, u32), Image)> = Vec::new();
    for (key, image) in jobs.drawn.iter().zip(model.iter()) {
        if !drawn.iter().any(|(k, _)| k == key) {
            drawn.push((*key, image));
        }
    }
    let before = std::mem::take(&mut jobs.drawn);
    for (i, row) in rows.into_iter().enumerate() {
        let key = (row, scale.to_bits());
        jobs.drawn.push(key);
        if before.get(i) == Some(&key) {
            continue;
        }
        let known = drawn
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, i)| i.clone());
        let image = known.unwrap_or_else(|| {
            let px = |v: f32| (v * scale).round() as usize;
            let image = scene::mark(&row, px(MARK.0), px(MARK.1), PLATE);
            drawn.push((key, image.clone()));
            image
        });
        if i < model.row_count() {
            model.set_row_data(i, image);
        } else {
            model.push(image);
        }
    }
    while model.row_count() > jobs.drawn.len() {
        model.remove(model.row_count() - 1);
    }
}
