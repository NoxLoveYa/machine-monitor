//! The stage: which machines stand on it with which of their jobs, and the drawing of them (`src/draw/scene.rs`).

use std::rc::Rc;

use slint::{ComponentHandle, Image, Model, ModelRc, VecModel};

use super::{App, Focus, State, on, sync_model, words};
use crate::{
    Lane, MainWindow, More, Screen, Spot, StageFocus, StageUi, Tokens,
    draw::{
        canvas::Rect,
        machine::Form,
        scene::{self, Look, Placed, Room, RowArt},
    },
    protocol::{Detail, Job, JobState, Machine},
};

/// Under every machine: its name and two lines, in logical pixels.
const WORDS: f32 = 66.0;
/// Left and right of the machines.
const SIDE: f32 = 40.0;
/// Waves of light per second along a row: a key takes about ten seconds from one crest to the next.
const PACE: f32 = 0.10;

#[derive(Default)]
pub(crate) struct StageState {
    /// Width, height, and top and bottom of where machines may stand, in pixels.
    size: [i32; 4],
    drawn: Option<Drawn>,
    art: Vec<RowArt>,
    /// The ids behind the spots and the lanes.
    machines: Vec<String>,
    jobs: Vec<String>,
    spots: Rc<VecModel<Spot>>,
    lanes: Rc<VecModel<Lane>>,
    rows: Rc<VecModel<Image>>,
    more: Rc<VecModel<More>>,
}

impl StageState {
    pub fn machine(&self, i: i32) -> Option<&String> {
        self.machines.get(usize::try_from(i).ok()?)
    }

    pub fn job(&self, i: i32) -> Option<&String> {
        self.jobs.get(usize::try_from(i).ok()?)
    }
}

/// What the picture was drawn from: the same again needs no drawing.
#[derive(Clone, PartialEq)]
struct Drawn {
    looks: Vec<Look>,
    focus: scene::Focus,
    room: Room,
    dark: bool,
}

/// A machine that is on the stage, and its jobs there.
struct Cast<'a> {
    machine: &'a Machine,
    jobs: Vec<&'a Job>,
}

impl State {
    /// The jobs of a machine as its screen shows them: what runs, what failed there, what waits for it.
    fn jobs_of<'a>(&'a self, machine: &'a Machine) -> Vec<&'a Job> {
        if is_asleep(machine) {
            return Vec::new();
        }
        let named = |ids: &'a [String]| ids.iter().filter_map(|id| self.job(id));
        let all = self.view.iter().flat_map(|v| &v.jobs);
        let failed = all
            .filter(|j| self.is_fresh_failure(j) && j.machine.as_deref() == Some(&machine.id))
            .filter(|j| !machine.jobs.contains(&j.id));
        named(&machine.jobs)
            .chain(failed)
            .chain(named(&machine.waiting))
            .collect()
    }

    /// Where a job is, or would go.
    pub(super) fn machine_of(&self, job: &Job) -> Option<&Machine> {
        let own = job.machine.as_deref().and_then(|id| self.machine(id));
        let meant = || self.machines().iter().find(|m| m.waiting.contains(&job.id));
        own.or_else(meant)
            .or_else(|| self.machines().iter().find(|m| m.controller))
            .or(self.machines().first())
    }

    fn cast(&self) -> Vec<Cast<'_>> {
        match &self.focus {
            Focus::All => {
                let each = self.machines().iter().map(|machine| Cast {
                    machine,
                    jobs: self.jobs_of(machine),
                });
                each.collect()
            }
            Focus::Machine(id) => {
                let each = self.machine(id).into_iter().map(|machine| Cast {
                    machine,
                    jobs: self.jobs_of(machine),
                });
                each.collect()
            }
            Focus::Job(id) => {
                let job = self.job(id);
                let cast = job.and_then(|job| {
                    Some(Cast {
                        machine: self.machine_of(job)?,
                        jobs: vec![job],
                    })
                });
                cast.into_iter().collect()
            }
        }
    }
}

/// Away, and nothing runs there: a dark screen. What failed there or waits for it is in the strip.
fn is_asleep(machine: &Machine) -> bool {
    machine.state.is_away() && machine.jobs.is_empty()
}

fn spoken(cast: &Cast<'_>) -> String {
    let machine = cast.machine;
    let mut all = format!("{}. {}", machine.name, machine.words);
    if let Some(cpu) = machine.cpu {
        all += &format!(". Processor {} %", cpu.round());
    }
    for job in &cast.jobs {
        all += &format!(". {}, {}", job.title, words::progress(job));
    }
    all
}

/// The end of a log that can fit a screen, or what else there is to say.
fn last_lines(job: &Job, detail: Option<&Detail>) -> String {
    let Some(detail) = detail else {
        return String::new();
    };
    let lines = if job.is_broken() && !detail.more.failures.is_empty() {
        &detail.more.failures
    } else {
        &detail.more.log.lines
    };
    let lines: Vec<String> = lines[lines.len().saturating_sub(80)..]
        .iter()
        .map(|line| super::log::clean(line))
        .collect();
    lines.join("\n")
}

impl App {
    pub(super) fn wire_stage(&self, window: &MainWindow) {
        let ui = window.global::<StageUi<'_>>();
        {
            let s = self.state.borrow();
            ui.set_spots(ModelRc::from(s.stage.spots.clone()));
            ui.set_lanes(ModelRc::from(s.stage.lanes.clone()));
            ui.set_rows(ModelRc::from(s.stage.rows.clone()));
            ui.set_more(ModelRc::from(s.stage.more.clone()));
        }
        on!(self, ui, on_resized, |a, width, height, top, bottom| {
            a.state.borrow_mut().stage.size = [width, height, top, bottom];
            a.refresh_stage();
        });
        on!(self, ui, on_machine_clicked, |a, i| {
            let id = a.state.borrow().stage.machine(i).cloned();
            if let Some(id) = id {
                a.look_at(Focus::Machine(id));
            }
        });
        on!(self, ui, on_lane_clicked, |a, i| {
            let id = a.state.borrow().stage.job(i).cloned();
            if let Some(id) = id {
                a.look_at(Focus::Job(id));
            }
        });
    }

    /// Draws the stage again if it changed, and writes the words on it.
    pub(crate) fn refresh_stage(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        if self.state.borrow().screen != Screen::Now {
            self.update_motion();
            return;
        }
        let time = self.time();
        let ui = window.global::<StageUi<'_>>();
        let scale = window.window().scale_factor();
        let dark = window.global::<Tokens<'_>>().get_dark();
        let mut state = self.state.borrow_mut();
        let s = &mut *state;
        let [width, height, top, bottom] = s.stage.size;
        if width <= 0 || height <= 0 || s.view.is_none() {
            return;
        }
        let (focus, words) = match s.focus {
            Focus::All => (scene::Focus::All, WORDS),
            Focus::Machine(_) => (scene::Focus::Machine, 0.0),
            Focus::Job(_) => (scene::Focus::Job, 0.0),
        };
        let room = Room {
            width: width as usize,
            height: height as usize,
            scale,
            free: Rect {
                x0: SIDE * scale,
                y0: top as f32,
                x1: width as f32 - SIDE * scale,
                y1: bottom as f32,
            },
            words: words * scale,
        };
        let cast = s.cast();
        let looks: Vec<Look> = cast.iter().map(|c| look(c, &s.hues)).collect();
        let placed = scene::place(&looks, focus, &room);

        let px = |v: f32| v.round() as i32;
        let spots = cast.iter().zip(&placed).map(|(cast, place)| {
            let b = place.body.bounds;
            Spot {
                x: px(b.x0),
                y: px(b.y0),
                w: px(b.width()),
                h: px(b.height()),
                name: cast.machine.name.as_str().into(),
                words: cast.machine.words.as_str().into(),
                spoken: spoken(cast).into(),
                asleep: cast.machine.state.is_away(),
            }
        });
        let spots: Vec<Spot> = spots.collect();
        let mut lanes = Vec::new();
        let mut jobs = Vec::new();
        let mut more = Vec::new();
        for (cast, place) in cast.iter().zip(&placed) {
            for (job, lane) in cast.jobs.iter().zip(&place.lanes) {
                lanes.push(lane_of(job, lane, time));
                jobs.push(job.id.clone());
            }
            if place.left_out > 0 && lanes.last().is_some_and(|l| l.text_h > 0) {
                more.push(More {
                    x: px(place.rest.x0),
                    y: px(place.rest.y0),
                    w: px(place.rest.width()),
                    h: px(place.lanes.last().map_or(0.0, |l| l.text.height())),
                    text: format!("{} more", place.left_out).into(),
                });
            }
        }
        let machines: Vec<String> = cast.iter().map(|c| c.machine.id.clone()).collect();
        if let (Focus::Job(id), Some(place)) = (&s.focus, placed.first())
            && let Some(job) = s.job(id)
        {
            let detail = s.details.get(id);
            let log = last_lines(job, detail);
            ui.set_rest_x(px(place.rest.x0));
            ui.set_rest_y(px(place.rest.y0));
            ui.set_rest_w(px(place.rest.width()));
            ui.set_rest_h(px(place.rest.height()));
            ui.set_rest_words(rest_words(job, detail, log.is_empty()).into());
            ui.set_rest_log(log.into());
        }
        let drawn = Drawn {
            looks,
            focus,
            room,
            dark,
        };
        drop(cast);
        if s.stage.drawn.as_ref() != Some(&drawn) {
            let placed: &[Placed] = &placed;
            let (picture, art) = scene::draw(&drawn.looks, placed, &drawn.room, dark);
            ui.set_picture(picture);
            s.stage.art = art.into_iter().flatten().collect();
            s.stage.drawn = Some(drawn);
        }
        s.stage.machines = machines;
        s.stage.jobs = jobs;
        let (spots_model, lanes_model, more_model) = (
            s.stage.spots.clone(),
            s.stage.lanes.clone(),
            s.stage.more.clone(),
        );
        // A row reads its place from its lane.
        let rows_model = s.stage.rows.clone();
        let count = s.stage.art.len();
        drop(state);
        ui.set_focus(match focus {
            scene::Focus::All => StageFocus::All,
            scene::Focus::Machine => StageFocus::Machine,
            scene::Focus::Job => StageFocus::Job,
        });
        while rows_model.row_count() > count {
            rows_model.remove(rows_model.row_count() - 1);
        }
        sync_model(&lanes_model, lanes);
        sync_model(&spots_model, spots);
        sync_model(&more_model, more);
        self.draw_rows();
        self.update_motion();
    }

    /// Draws the keys of the jobs with their light as far along as it is now.
    pub(super) fn draw_rows(&self) {
        let s = self.state.borrow();
        let phase = if s.shell.reduced_motion {
            0.25
        } else {
            self.moved.get().as_secs_f32() * PACE
        };
        for (i, art) in s.stage.art.iter().enumerate() {
            if i >= s.stage.rows.row_count() {
                s.stage.rows.push(art.image(phase));
            } else {
                s.stage.rows.set_row_data(i, art.image(phase));
            }
        }
    }

    pub(super) fn stage_moves(&self) -> bool {
        let s = self.state.borrow();
        s.screen == Screen::Now && s.view.is_some() && s.stage.art.iter().any(|a| a.row.moves())
    }
}

fn look(cast: &Cast<'_>, hues: &crate::draw::hues::Hues) -> Look {
    let machine = cast.machine;
    // Steps of 5 %, so that a breath of load does not draw everything again.
    let load = machine.cpu.unwrap_or(0.0).clamp(0.0, 100.0);
    Look {
        form: Form::of(&machine.form, &machine.os),
        asleep: is_asleep(machine),
        rows: cast.jobs.iter().map(|job| words::row(job, hues)).collect(),
        load: ((load / 5.0).round() / 20.0) as f32,
    }
}

fn lane_of(job: &Job, lane: &scene::Lane, time: f64) -> Lane {
    let value = match job.state {
        JobState::Running => {
            words::percent(job).unwrap_or_else(|| match words::time(job, time).as_str() {
                "" => "Running".into(),
                time => time.into(),
            })
        }
        _ => words::state(job).into(),
    };
    let px = |v: f32| v.round() as i32;
    Lane {
        x: px(lane.keys.x0),
        y: px(lane.keys.y0),
        w: px(lane.keys.width()),
        h: px(lane.keys.height()),
        text_y: px(lane.text.y0),
        text_h: px(lane.text.height()),
        name: job.title.as_str().into(),
        spoken: format!("{}, {value}. {}", job.title, job.words).into(),
        value: value.into(),
        strong: matches!(job.state, JobState::Running) || job.is_broken(),
    }
}

/// The sentence over the log on the screen of a job: why it failed or waits, or what it belongs to and why it is there.
fn rest_words(job: &Job, detail: Option<&Detail>, no_log: bool) -> String {
    let said = match job.state {
        JobState::Waiting if !job.why.is_empty() => return format!("Not started: {}", job.why),
        JobState::Failed if !job.why.is_empty() => &job.why,
        _ if job.sub.is_empty() => &job.words,
        _ => &job.sub,
    };
    if no_log && detail.is_some() {
        return format!("{said}. No log of this one.");
    }
    said.clone()
}
