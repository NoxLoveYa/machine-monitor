//! The controller: what the engine said last, what is chosen, and the window that shows both. Every part of the window
//! has a file here that writes its global (`refresh_...`) and answers its callbacks. A change of anything ends in
//! [`App::refresh`], which writes only what is different.

mod alerts;
mod clock;
mod figures;
mod input;
mod job;
mod jobs;
mod keys;
mod link;
mod log;
mod machine;
mod menu;
mod motion;
mod mute;
mod notice;
mod now;
mod palette;
mod problem;
mod settings;
mod shell;
mod stage;
mod words;

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::{Rc, Weak},
    time::Duration,
};

use slint::{ComponentHandle, Model, Timer, VecModel};

use crate::{
    MainWindow, Screen,
    draw::hues::Hues,
    host::Host,
    prefs::Prefs,
    protocol::{Detail, Job, Machine, Message, Problem, Request, View},
};

pub use notice::Notices;

/// The way to the engine.
pub trait Wire {
    fn send(&self, request: &Request);
    /// Starts it again after it ended or could not work.
    fn restart(&self);
}

/// What the first screen is about.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) enum Focus {
    #[default]
    All,
    Machine(String),
    Job(String),
}

pub(crate) struct State {
    view: Option<View>,
    /// When it came, on the clock of the host.
    got: Duration,
    problem: Option<Problem>,
    link: link::LinkState,
    hues: Hues,
    screen: Screen,
    focus: Focus,
    /// The job of the job page, and the screen it was opened from.
    page: Option<(String, Screen)>,
    /// The job a menu is open for.
    asked: Option<String>,
    /// What the engine was told to keep sending.
    opened: Option<String>,
    details: HashMap<String, Detail>,
    window_visible: bool,
    shell: shell::ShellState,
    menu: menu::MenuState,
    now: now::NowState,
    stage: stage::StageState,
    machine: machine::MachineState,
    jobs: jobs::JobsState,
    log: log::LogState,
    alerts: alerts::AlertsState,
    mute: mute::MuteState,
    notice: notice::NoticeState,
    figures: figures::FiguresState,
    settings: settings::SettingsState,
    config: problem::ProblemState,
    palette: palette::PaletteState,
    input: input::InputState,
    keys: keys::KeysState,
    models: Models,
}

/// The lists of the window that are not in the state of one part.
#[derive(Default)]
struct Models {
    job: job::JobModels,
}

impl State {
    pub(crate) fn job(&self, id: &str) -> Option<&Job> {
        let of_view = self.view.iter().flat_map(|v| &v.jobs).find(|j| j.id == id);
        // One that is open stays known after it left the view.
        let open = || self.details.get(id).filter(|d| d.more.found);
        of_view.or_else(|| open().map(|d| &d.job))
    }

    pub(crate) fn machine(&self, id: &str) -> Option<&Machine> {
        self.machines().iter().find(|m| m.id == id)
    }

    pub(crate) fn machines(&self) -> &[Machine] {
        self.view.as_ref().map_or(&[], |v| &v.machines)
    }

    fn machine_name<'a>(&'a self, id: Option<&'a str>) -> &'a str {
        id.map_or("", |id| self.machine(id).map_or(id, |m| &m.name))
    }

    fn project_name<'a>(&'a self, id: &'a str) -> &'a str {
        let projects = self.view.iter().flat_map(|v| &v.projects);
        projects.into_iter().find(|p| p.id == id).map_or(
            // The engine names a project it does not know "name:<name>".
            id.strip_prefix("name:").unwrap_or(id),
            |p| &p.name,
        )
    }
}

pub struct App {
    me: Weak<App>,
    window: slint::Weak<MainWindow>,
    wire: Rc<dyn Wire>,
    host: Rc<dyn Host>,
    prefs: RefCell<Rc<dyn Prefs>>,
    notices: RefCell<Option<Rc<dyn Notices>>>,
    /// Seconds since midnight where the user is.
    clock: Cell<fn() -> u32>,
    state: RefCell<State>,
    toast_timer: Timer,
    link_timer: Timer,
    /// Rewrites ages and elapsed times.
    clock_timer: Timer,
    motion_timer: Timer,
    last_tick: Cell<Duration>,
    /// How long the light has moved, without its pauses.
    moved: Cell<Duration>,
}

/// Answers one callback of a Slint global: `on!(app, global, on_picked, |a, i| a.picked(i));`. `a` is the `App`.
macro_rules! on {
    ($app:expr, $global:expr, $register:ident, |$a:ident $(, $arg:ident)*| $body:expr) => {{
        let weak = $app.me.clone();
        $global.$register(move |$($arg),*| {
            if let Some($a) = weak.upgrade() {
                $body
            }
        });
    }};
}
pub(crate) use on;

/// Makes `model` hold `rows`, touching only the ones that differ, so that a control keeps its focus and its state.
pub(crate) fn sync_model<T: Clone + PartialEq + 'static>(model: &VecModel<T>, rows: Vec<T>) {
    let kept = model.row_count().min(rows.len());
    for _ in rows.len()..model.row_count() {
        model.remove(model.row_count() - 1);
    }
    for (i, row) in rows.into_iter().enumerate() {
        if i >= kept {
            model.push(row);
        } else if model.row_data(i).as_ref() != Some(&row) {
            model.set_row_data(i, row);
        }
    }
}

impl App {
    pub fn new(window: &MainWindow, wire: Rc<dyn Wire>, host: Rc<dyn Host>) -> Rc<Self> {
        let app = Rc::new_cyclic(|me| Self {
            me: me.clone(),
            window: window.as_weak(),
            wire,
            host,
            prefs: RefCell::new(Rc::new(settings::InMemory::default())),
            notices: RefCell::new(None),
            clock: Cell::new(clock::seconds_today),
            state: RefCell::new(State {
                view: None,
                got: Duration::ZERO,
                problem: None,
                link: link::LinkState::default(),
                hues: Hues::default(),
                screen: Screen::Now,
                focus: Focus::All,
                page: None,
                asked: None,
                opened: None,
                details: HashMap::new(),
                window_visible: true,
                shell: shell::ShellState::default(),
                menu: menu::MenuState::default(),
                now: now::NowState::default(),
                stage: stage::StageState::default(),
                machine: machine::MachineState::default(),
                jobs: jobs::JobsState::default(),
                log: log::LogState::default(),
                alerts: alerts::AlertsState::default(),
                mute: mute::MuteState::default(),
                notice: notice::NoticeState::default(),
                figures: figures::FiguresState::default(),
                settings: settings::SettingsState::default(),
                config: problem::ProblemState::default(),
                palette: palette::PaletteState::default(),
                input: input::InputState::default(),
                keys: keys::KeysState::default(),
                models: Models::default(),
            }),
            toast_timer: Timer::default(),
            link_timer: Timer::default(),
            clock_timer: Timer::default(),
            motion_timer: Timer::default(),
            last_tick: Cell::default(),
            moved: Cell::default(),
        });
        app.wire_shell(window);
        app.wire_link(window);
        app.wire_problem(window);
        app.wire_menu(window);
        app.wire_now(window);
        app.wire_stage(window);
        app.wire_machine(window);
        app.wire_jobs(window);
        app.wire_job(window);
        app.wire_log(window);
        app.wire_alerts(window);
        app.wire_mute(window);
        app.wire_figures(window);
        app.wire_settings(window);
        app.wire_palette(window);
        app.wire_keys(window);
        app.refresh_reduced_motion();
        app.refresh();
        app
    }

    /// A line of the engine.
    pub fn message(&self, message: Message) {
        match message {
            Message::Hello(hello) => {
                ::log::info!(
                    "engine {} speaks protocol {}{}",
                    hello.version,
                    hello.protocol,
                    if hello.demo { ", demo" } else { "" }
                );
                return;
            }
            Message::View(view) => {
                let mut s = self.state.borrow_mut();
                if s.view.is_none() {
                    ::log::info!(
                        "the first view: {} machines, {} jobs",
                        view.machines.len(),
                        view.jobs.len()
                    );
                }
                s.got = self.now();
                s.problem = None;
                s.link.works();
                s.hues.meet(view.projects.iter().map(|p| p.id.as_str()));
                s.view = Some(*view);
            }
            Message::Job(detail) => {
                let mut s = self.state.borrow_mut();
                s.details.insert(detail.job.id.clone(), *detail);
            }
            Message::Problem(problem) => {
                let mut s = self.state.borrow_mut();
                s.link.works();
                s.problem = Some(problem);
            }
            Message::Notice(notice) => {
                self.notice(notice);
                return;
            }
            Message::Unknown => return,
        }
        self.refresh();
    }

    /// Another clock on the wall, for tests: seconds since midnight.
    pub fn set_clock(&self, clock: fn() -> u32) {
        self.clock.set(clock);
    }

    /// The time of the engine, for tests.
    pub fn seconds(&self) -> f64 {
        self.time()
    }

    /// The time of the engine, which can run on another clock: `at` of the last view and what passed since.
    pub(crate) fn time(&self) -> f64 {
        let s = self.state.borrow();
        let at = s.view.as_ref().map_or(0.0, |v| v.at);
        at + self.now().saturating_sub(s.got).as_secs_f64()
    }

    /// Writes everything on show again. Out of sight nothing is written: coming back does it.
    pub(crate) fn refresh(&self) {
        self.drop_what_is_gone();
        self.refresh_open();
        if !self.state.borrow().window_visible {
            return;
        }
        self.refresh_shell();
        let screen = self.state.borrow().screen;
        match screen {
            Screen::Now => {
                self.refresh_now();
                self.refresh_machine();
            }
            Screen::Jobs => self.refresh_jobs(),
            Screen::Job => {
                self.refresh_job();
                self.refresh_log();
            }
            Screen::Alerts => self.refresh_alerts(),
            Screen::Figures => self.refresh_figures(),
            Screen::Settings => self.refresh_settings(),
            Screen::Licences => {}
        }
        self.refresh_stage();
        self.refresh_menu();
        self.refresh_palette();
        self.update_clock();
    }

    /// A machine or a job that nobody knows any more is not chosen either.
    fn drop_what_is_gone(&self) {
        let mut s = self.state.borrow_mut();
        if s.view.is_none() {
            return;
        }
        let gone = match &s.focus {
            Focus::All => false,
            Focus::Machine(id) => s.machine(id).is_none(),
            Focus::Job(id) => s.job(id).is_none(),
        };
        if gone {
            s.focus = Focus::All;
        }
    }

    /// Tells the engine which job to keep sending: the one of the menu, else the one on show.
    fn refresh_open(&self) {
        let request = {
            let mut s = self.state.borrow_mut();
            let shown = match (s.screen, &s.focus, &s.page) {
                (Screen::Job, _, Some((id, _))) | (Screen::Now, Focus::Job(id), _) => {
                    Some(id.clone())
                }
                _ => None,
            };
            let wanted = s.asked.clone().or_else(|| shown.clone());
            let kept: Vec<String> = wanted.iter().chain(&shown).cloned().collect();
            s.details.retain(|id, _| kept.contains(id));
            if s.opened == wanted {
                return;
            }
            s.opened.clone_from(&wanted);
            wanted.map_or(Request::Close, |id| Request::Open { id })
        };
        self.wire.send(&request);
    }
}
