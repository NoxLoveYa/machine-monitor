//! The first screen: its head, and the strip with the jobs of every project.

use std::rc::Rc;

use slint::{ComponentHandle, Image, Model, ModelRc, VecModel};

use super::{App, Focus, State, on, sync_model, words};
use crate::{
    Covers, Icons, JobCard, MainWindow, MenuRow, NowUi, Part, Screen, StageUi, Tokens,
    draw::{canvas::Rect, row::Row, scene},
    protocol::{Job, JobState},
};

/// How long a failure counts as one to look at: the engine's own limit (`FAILED_FRESH_SEC`), which is not in the
/// contract.
const FRESH: f64 = 3600.0;
/// What ended well stays on the first screen for this long, and no more of them than this in a project.
const JUST_DONE: f64 = 10.0 * 60.0;
const DONE_CARDS: usize = 2;

#[derive(Default)]
pub(crate) struct NowState {
    /// The jobs behind the cards.
    ids: Vec<String>,
    /// The size of their pictures, in pixels.
    size: (i32, i32),
    /// What each picture was drawn from.
    drawn: Vec<(Row, (i32, i32), bool)>,
    cards: Rc<VecModel<JobCard>>,
    covers: Rc<VecModel<Image>>,
    parts: Rc<VecModel<Part>>,
    title_rows: Rc<VecModel<MenuRow>>,
    pub job_rows: Rc<VecModel<MenuRow>>,
}

impl NowState {
    pub fn job(&self, i: i32) -> Option<&String> {
        self.ids.get(usize::try_from(i).ok()?)
    }
}

impl State {
    /// The time of the view: whether something is fresh changes with the views, not between them.
    fn view_time(&self) -> f64 {
        self.view.as_ref().map_or(0.0, |v| v.at)
    }

    pub(super) fn is_fresh_failure(&self, job: &Job) -> bool {
        // The engine counts them, by the same rule: with none there is nothing to look at.
        let any = self.view.as_ref().is_some_and(|v| v.counts.failed > 0);
        any && job.is_broken() && job.ended.is_none_or(|at| self.view_time() - at < FRESH)
    }

    /// The projects with their jobs, in the engine's order; jobs of no project come last.
    fn groups(&self) -> Vec<(String, Vec<&Job>)> {
        let Some(view) = &self.view else {
            return Vec::new();
        };
        let known = view.projects.iter().map(|p| {
            let jobs = p.jobs.iter().filter_map(|id| self.job(id)).collect();
            (p.name.clone(), jobs)
        });
        let mut groups: Vec<(String, Vec<&Job>)> = known.collect();
        let listed = |job: &Job| view.projects.iter().any(|p| p.jobs.contains(&job.id));
        let rest: Vec<&Job> = view.jobs.iter().filter(|j| !listed(j)).collect();
        groups.push(("No project".into(), rest));
        for (_, jobs) in &mut groups {
            let mut done = 0;
            jobs.retain(|job| match job.state {
                JobState::Running | JobState::Waiting => true,
                _ if self.is_fresh_failure(job) => true,
                JobState::Failed => false,
                _ => {
                    done += 1;
                    let fresh = |at: f64| self.view_time() - at < JUST_DONE;
                    done <= DONE_CARDS && job.ended.is_some_and(fresh)
                }
            });
        }
        groups.retain(|(_, jobs)| !jobs.is_empty());
        groups
    }

    /// "npm test failed on Studio Mac 6m ago, and 2 more", with the newest first.
    fn trouble(&self, now: f64) -> Option<String> {
        let jobs = self.view.iter().flat_map(|v| &v.jobs);
        let mut broken: Vec<&Job> = jobs.filter(|j| self.is_fresh_failure(j)).collect();
        broken.sort_by(|a, b| b.ended.unwrap_or(0.0).total_cmp(&a.ended.unwrap_or(0.0)));
        let job = broken.first()?;
        let on = match self.machine_name(job.machine.as_deref()) {
            "" => String::new(),
            name => format!(" on {name}"),
        };
        let ago = job.ended.map(|at| format!(" {}", words::ago(now - at)));
        let more = match broken.len() - 1 {
            0 => String::new(),
            n => format!(", and {n} more"),
        };
        let text = format!("{} failed{on}{}{more}", job.title, ago.unwrap_or_default());
        Some(text)
    }
}

impl App {
    pub(super) fn wire_now(&self, window: &MainWindow) {
        let ui = window.global::<NowUi<'_>>();
        {
            let now = &self.state.borrow().now;
            ui.set_cards(ModelRc::from(now.cards.clone()));
            ui.set_covers(ModelRc::from(now.covers.clone()));
            ui.set_parts(ModelRc::from(now.parts.clone()));
            ui.set_rows(ModelRc::from(now.title_rows.clone()));
            ui.set_job_rows(ModelRc::from(now.job_rows.clone()));
        }
        on!(self, ui, on_title_picked, |a, i| a.pick_machine(i));
        on!(self, ui, on_sub_clicked, |a| {
            // It names the newest one only: all of them are there.
            a.go(Screen::Alerts);
        });
        on!(self, ui, on_details, |a| {
            let focus = a.state.borrow().focus.clone();
            if let Focus::Job(id) = focus {
                a.open_page(&id);
            }
        });
        on!(self, ui, on_job_picked, |a, i| {
            let focus = a.state.borrow().focus.clone();
            if let (Focus::Job(id), Ok(i)) = (focus, usize::try_from(i))
                && let Some((act, _)) = a.job_menu(&id).into_iter().nth(i)
            {
                a.act(act);
            }
        });
        on!(self, ui, on_all_clicked, |a| a.go(Screen::Jobs));
        on!(self, ui, on_card_clicked, |a, i| {
            let (id, chosen) = {
                let s = a.state.borrow();
                let id = s.now.job(i).cloned();
                let chosen = matches!((&s.focus, &id), (Focus::Job(a), Some(b)) if a == b);
                (id, chosen)
            };
            // Chosen already: the next thing to want is all about it.
            match id {
                Some(id) if chosen => a.open_page(&id),
                Some(id) => a.look_at(Focus::Job(id)),
                None => {}
            }
        });
        on!(self, ui, on_entered, |a| a.now_entered());

        let covers = window.global::<Covers<'_>>();
        on!(self, covers, on_sized, |a, group, width, height| {
            if group == "cards" {
                a.state.borrow_mut().now.size = (width, height);
                a.draw_covers();
            }
        });
    }

    /// Puts all machines, one machine or one job on the stage.
    pub(crate) fn look_at(&self, focus: Focus) {
        let from = {
            let mut s = self.state.borrow_mut();
            std::mem::replace(&mut s.focus, focus.clone())
        };
        if from == focus {
            return;
        }
        self.close_card_menu();
        self.refresh();
        // The dock of a machine takes the place of the strip, and the other way round.
        let swaps = matches!(from, Focus::Machine(_)) != matches!(focus, Focus::Machine(_));
        if swaps && self.state.borrow().screen == Screen::Now {
            self.focus_is_lost();
        }
    }

    /// Goes to a machine or a job on the first screen, as the target of an alert would.
    pub fn show_machine(&self, id: &str) {
        self.look_at(Focus::Machine(id.to_owned()));
        self.go(Screen::Now);
    }

    pub fn show_job(&self, id: &str) {
        self.look_at(Focus::Job(id.to_owned()));
        self.go(Screen::Now);
    }

    /// The first focus of the screen: the card that is chosen, the machine that is, or the first of the strip.
    fn now_entered(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let machine = matches!(self.state.borrow().focus, Focus::Machine(_));
        if machine {
            window.global::<StageUi<'_>>().set_called(0);
        } else {
            let ui = window.global::<NowUi<'_>>();
            ui.set_called(ui.get_chosen().max(0));
        }
    }

    pub(super) fn refresh_now(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let time = self.time();
        self.refresh_head(&window, time);
        self.refresh_strip(&window, time);
    }

    fn refresh_head(&self, window: &MainWindow, time: f64) {
        let ui = window.global::<NowUi<'_>>();
        let icons = window.global::<Icons<'_>>();
        let machine_rows = self.machine_rows();
        let job_rows = match &self.state.borrow().focus {
            Focus::Job(id) => Some(id.clone()),
            _ => None,
        }
        .map(|id| self.job_menu(&id));
        let s = self.state.borrow();
        let Some(view) = &s.view else {
            return;
        };
        let mut rows = Vec::new();
        let strong;
        let mut leads = false;
        let (title, sub) = match &s.focus {
            Focus::All => {
                let notes = view.notes.join(" ");
                let trouble = s.trouble(time);
                strong = trouble.is_some() || !view.notes.is_empty();
                leads = trouble.is_some();
                let sub = match trouble {
                    Some(text) if notes.is_empty() => text,
                    Some(text) => format!("{notes} {text}"),
                    None if notes.is_empty() => overview(&s),
                    None => notes,
                };
                (view.sentence.clone(), sub)
            }
            Focus::Machine(id) => {
                rows = machine_rows;
                let machine = s.machine(id).cloned().unwrap_or_default();
                strong = machine.state.is_away();
                let since = machine
                    .since
                    .map(|at| format!(", for {}", words::span(time - at)));
                let sub = format!("{}{}", machine.words, since.unwrap_or_default());
                (machine.name, sub)
            }
            Focus::Job(id) => {
                let job = s.job(id).cloned().unwrap_or_default();
                strong = job.is_broken();
                (job.title.clone(), job_line(&s, &job, time))
            }
        };
        ui.set_title(title.into());
        ui.set_sub(sub.into());
        ui.set_sub_strong(strong);
        ui.set_sub_leads(leads);
        ui.set_sub_icon(if strong { icons.get_alert() } else { "".into() });
        ui.set_back(s.focus != Focus::All);
        ui.set_back_tip("All machines".into());
        ui.set_has_job(matches!(s.focus, Focus::Job(_)));
        sync_model(&s.now.title_rows, rows);
        let job_rows = job_rows.unwrap_or_default().into_iter().map(|(_, r)| r);
        sync_model(&s.now.job_rows, job_rows.collect());
    }

    fn refresh_strip(&self, window: &MainWindow, time: f64) {
        let mut state = self.state.borrow_mut();
        let s = &mut *state;
        let mut cards = Vec::new();
        let mut parts = Vec::new();
        let mut ids = Vec::new();
        for (i, (name, jobs)) in s.groups().into_iter().enumerate() {
            parts.push(Part {
                name: name.into(),
                first: cards.len() as i32,
                count: jobs.len() as i32,
            });
            for job in jobs {
                cards.push(card_of(s, job, i, time));
                ids.push(job.id.clone());
            }
        }
        let chosen = match &s.focus {
            Focus::Job(id) => ids.iter().position(|i| i == id),
            _ => None,
        };
        let all = s.view.as_ref().map_or(0, |v| v.jobs.len());
        s.now.ids = ids;
        let models = (s.now.cards.clone(), s.now.parts.clone());
        drop(state);
        self.draw_covers();
        let ui = window.global::<NowUi<'_>>();
        ui.set_all_text("All jobs".into());
        ui.set_all_line(words::count(all, "job", "jobs").into());
        sync_model(&models.1, parts);
        sync_model(&models.0, cards);
        ui.set_chosen(chosen.map_or(-1, |i| i as i32));
    }

    /// Draws the picture of every card whose job looks different now.
    fn draw_covers(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let dark = window.global::<Tokens<'_>>().get_dark();
        let scale = window.window().scale_factor();
        let mut state = self.state.borrow_mut();
        let s = &mut *state;
        let size @ (width, height) = s.now.size;
        if width <= 0 || height <= 0 {
            return;
        }
        let rows: Vec<Row> = s
            .now
            .ids
            .iter()
            .filter_map(|id| s.job(id))
            .map(|job| words::row(job, &s.hues))
            .collect();
        let covers = s.now.covers.clone();
        while covers.row_count() > rows.len() {
            covers.remove(covers.row_count() - 1);
        }
        s.now.drawn.truncate(covers.row_count());
        // Between the word at the top and the place at the bottom.
        let middle = (27.0 * scale + height as f32 - 24.0 * scale) / 2.0;
        let on = Rect {
            x0: 14.0 * scale,
            y0: middle - 8.0 * scale,
            x1: width as f32 - 14.0 * scale,
            y1: middle + 8.0 * scale,
        };
        for (i, row) in rows.into_iter().enumerate() {
            let key = (row, size, dark);
            if s.now.drawn.get(i) == Some(&key) {
                continue;
            }
            // One that moved to another place needs no drawing either.
            let same = s.now.drawn.iter().position(|d| *d == key);
            let image = same.and_then(|at| covers.row_data(at)).unwrap_or_else(|| {
                scene::card(
                    &row,
                    width as usize,
                    height as usize,
                    scale,
                    dark,
                    on.whole(),
                )
            });
            if i < covers.row_count() {
                covers.set_row_data(i, image);
                s.now.drawn[i] = key;
            } else {
                covers.push(image);
                s.now.drawn.push(key);
            }
        }
    }
}

/// With nothing to tell: what there is.
fn overview(s: &State) -> String {
    let machines = s.machines();
    let away: Vec<&str> = machines
        .iter()
        .filter(|m| m.state.is_away())
        .map(|m| m.name.as_str())
        .collect();
    let all = words::count(machines.len(), "machine", "machines");
    match away.len() {
        0 if machines.is_empty() => "The engine watches no machine yet.".into(),
        0 => format!("{all} ready, nothing failed lately"),
        n if n == machines.len() => "None of them can take a job now".into(),
        _ => format!("{all}, without {}", away.join(" and ")),
    }
}

/// The line under the name of a job: how it is, for how long, and where.
pub(super) fn job_line(s: &State, job: &Job, time: f64) -> String {
    let on = s.machine_name(job.machine.as_deref());
    let place = match on {
        "" => String::new(),
        name => format!("on {name}"),
    };
    words::join(&[
        &job.words,
        words::reason(job),
        &place,
        &words::time_sentence(job, time),
    ])
}

fn card_of(s: &State, job: &Job, part: usize, time: f64) -> JobCard {
    let word = words::progress(job);
    let place = match job.state {
        JobState::Waiting if !job.why.is_empty() => job.why.clone(),
        JobState::Waiting => "No machine yet".into(),
        _ => s.machine_name(job.machine.as_deref()).to_owned(),
    };
    JobCard {
        title: job.title.as_str().into(),
        // The words of a waiting job say what it waits for.
        spoken: words::join(&[
            s.project_name(&job.project),
            &job.words,
            if job.state == JobState::Waiting {
                ""
            } else {
                &place
            },
        ])
        .into(),
        word: word.into(),
        time: words::time(job, time).into(),
        place: place.into(),
        part: part as i32,
        failed: job.is_broken(),
    }
}
