//! What a job or a machine can do: the menu of its card (a right click, the Menu key or Shift+F10) and the "..." of the
//! job that is chosen. Every menu of a job has the same rows.

use std::{path::Path, rc::Rc};

use platform::settings::Theme;
use slint::{ComponentHandle, ModelRc, VecModel};

use super::{App, Focus, on, sync_model};
use crate::{AppUi, CardMenu, Glyphs, Icons, MainWindow, MenuRow, Screen, protocol::Target};

/// What a row does.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Act {
    /// The page of a job.
    Details(String),
    /// A machine or a job alone on the stage.
    Look(Focus),
    Copy {
        text: String,
        said: &'static str,
    },
    Folder(String),
    /// What an alert is about; it is read then.
    OpenAlert(String),
    ReadAlert(String),
    /// Asks what of these to mute.
    Mute(Vec<Target>),
    // These are only in the palette.
    Go(Screen),
    /// Every job of a project.
    Project(String),
    LiftMutes,
    /// The errors of the config.
    Errors,
    ConfigFolder,
    Theme(Theme),
    /// The list of the keys.
    Keys,
    Hide,
    Quit,
    Nothing,
}

/// What a menu is about.
#[derive(Debug, Clone, PartialEq)]
enum About {
    Card(Focus),
    Alert(String),
}

#[derive(Default)]
pub(crate) struct MenuState {
    rows: Rc<VecModel<MenuRow>>,
    acts: Vec<Act>,
    open: Option<Open>,
}

/// The menu that is open: which card it hangs on, and what that stands for. Cards change their places, and the menu
/// must not pass to another one.
#[derive(Clone)]
struct Open {
    group: String,
    index: i32,
    target: About,
}

pub(super) fn row(text: &str, icon: slint::SharedString) -> MenuRow {
    MenuRow {
        text: text.into(),
        icon,
        ..MenuRow::default()
    }
}

/// Off, with the reason, when there is `none`.
fn if_any(mut row: MenuRow, none: Option<&str>) -> MenuRow {
    row.disabled = none.is_some();
    row.tip = none.unwrap_or_default().into();
    row
}

impl App {
    pub(super) fn wire_menu(&self, window: &MainWindow) {
        let ui = window.global::<CardMenu<'_>>();
        ui.set_rows(ModelRc::from(self.state.borrow().menu.rows.clone()));
        let weak = self.me.clone();
        ui.on_asked(move |group, i| weak.upgrade().is_some_and(|a| a.open_card_menu(&group, i)));
        on!(self, ui, on_picked, |a, row| {
            let act = a.picked(row);
            a.end_card_menu();
            a.act(act);
        });
        let ui = window.global::<AppUi<'_>>();
        on!(self, ui, on_menu_closed, |a| a.end_card_menu());
    }

    fn picked(&self, row: i32) -> Act {
        let s = self.state.borrow();
        let act = usize::try_from(row).ok().and_then(|i| s.menu.acts.get(i));
        act.cloned().unwrap_or(Act::Nothing)
    }

    fn target(&self, group: &str, i: i32) -> Option<About> {
        let s = self.state.borrow();
        let id = match group {
            "machines" => {
                let id = s.stage.machine(i).cloned()?;
                return Some(About::Card(Focus::Machine(id)));
            }
            "alerts" => return s.alerts.id(i).cloned().map(About::Alert),
            "lanes" => s.stage.job(i),
            "cards" => s.now.job(i),
            "jobs" => s.jobs.job(i),
            _ => None,
        };
        id.cloned().map(|id| About::Card(Focus::Job(id)))
    }

    /// Fills the menu for card `index` of `group`. False: it has none.
    fn open_card_menu(&self, group: &str, index: i32) -> bool {
        let Some(target) = self.target(group, index) else {
            return false;
        };
        {
            let mut s = self.state.borrow_mut();
            // The engine tells the command and the log of a job only while it is open.
            s.asked = match &target {
                About::Card(Focus::Job(id)) => Some(id.clone()),
                _ => None,
            };
            s.menu.open = Some(Open {
                group: group.to_owned(),
                index,
                target,
            });
        }
        self.refresh_open();
        self.refresh_menu();
        true
    }

    /// Writes the rows of the menu that is open, or closes it when its card is gone or is another one now.
    pub(super) fn refresh_menu(&self) {
        let Some(open) = self.state.borrow().menu.open.clone() else {
            return;
        };
        if self.target(&open.group, open.index).as_ref() != Some(&open.target) {
            self.close_card_menu();
            return;
        }
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let (name, rows) = match &open.target {
            About::Card(Focus::All) => return,
            About::Alert(id) => {
                let name = self.state.borrow().alert(id).map(|a| a.title.clone());
                (name.unwrap_or_default(), self.alert_menu(id))
            }
            About::Card(Focus::Machine(id)) => {
                let name = self.state.borrow().machine_name(Some(id)).to_owned();
                (name, self.machine_menu(id))
            }
            About::Card(Focus::Job(id)) => {
                let s = self.state.borrow();
                let name = s.job(id).map(|j| j.title.clone()).unwrap_or_default();
                drop(s);
                (name, self.job_menu(id))
            }
        };
        let (acts, rows): (Vec<Act>, Vec<MenuRow>) = rows.into_iter().unzip();
        let model = {
            let menu = &mut self.state.borrow_mut().menu;
            menu.acts = acts;
            menu.rows.clone()
        };
        sync_model(&model, rows);
        let ui = window.global::<CardMenu<'_>>();
        ui.set_name(format!("More for {name}").into());
    }

    fn end_card_menu(&self) {
        {
            let mut s = self.state.borrow_mut();
            if s.menu.open.take().is_none() {
                return;
            }
            s.asked = None;
        }
        self.refresh_open();
    }

    pub(crate) fn close_card_menu(&self) {
        let open = self.state.borrow().menu.open.is_some();
        if let (true, Some(window)) = (open, self.window.upgrade()) {
            self.end_card_menu();
            window.invoke_close_card_menu();
        }
    }

    pub(super) fn act(&self, act: Act) {
        match act {
            Act::Details(id) => self.open_page(&id),
            Act::Look(focus) => {
                self.look_at(focus);
                self.go(Screen::Now);
            }
            Act::Copy { text, said } => self.copy(&text, said),
            Act::Folder(path) => self.open_folder(Path::new(&path)),
            Act::OpenAlert(id) => self.open_alert(&id),
            Act::ReadAlert(id) => self.read_alert(&id),
            Act::Mute(targets) => self.ask_mute(targets),
            Act::Go(screen) => self.go(screen),
            Act::Project(id) => self.show_project(&id),
            Act::LiftMutes => self.lift_mutes(),
            Act::Errors => self.show_errors(true),
            Act::ConfigFolder => self.open_config_folder(),
            Act::Theme(theme) => self.pick_theme(theme),
            Act::Keys => self.show_keys(),
            Act::Hide => self.host.put_away(),
            Act::Quit => self.host.quit(),
            Act::Nothing => {}
        }
    }

    /// All a job can do, without what is on show already.
    pub(super) fn job_menu(&self, id: &str) -> Vec<(Act, MenuRow)> {
        let (Some(window), s) = (self.window.upgrade(), self.state.borrow()) else {
            return Vec::new();
        };
        let icons = window.global::<Icons<'_>>();
        let glyphs = window.global::<Glyphs<'_>>();
        let Some(job) = s.job(id) else {
            return Vec::new();
        };
        let mut rows = Vec::new();
        if s.screen != Screen::Job {
            rows.push((
                Act::Details(id.to_owned()),
                row("Details", icons.get_info()),
            ));
        }
        let focus = Focus::Job(id.to_owned());
        if s.screen != Screen::Now || s.focus != focus {
            rows.push((
                Act::Look(focus),
                row("Show on its machine", glyphs.get_desktop()),
            ));
        }

        let detail = s.details.get(id);
        let wait = detail.is_none().then_some("Asking the engine");
        let text_of = |text: &str| detail.is_some() && text.is_empty();
        let (command, path) = detail.map_or(("", ""), |d| (&d.more.command, &d.more.log.path));
        let no_command = text_of(command).then_some("The engine has no command for this one");
        let no_path = text_of(path).then_some("This one has no log file");
        let mut copy = row("Copy command", icons.get_copy());
        copy.gap = !rows.is_empty();
        rows.push((
            Act::Copy {
                text: command.to_owned(),
                said: "Command copied",
            },
            if_any(copy, wait.or(no_command)),
        ));
        rows.push((
            Act::Copy {
                text: path.to_owned(),
                said: "Path of the log copied",
            },
            if_any(row("Copy log path", icons.get_copy()), wait.or(no_path)),
        ));
        let folder = Path::new(path).parent().unwrap_or(Path::new(""));
        let far = (!self.host.has_folder(folder)).then_some("That folder is not on this computer");
        rows.push((
            Act::Folder(folder.to_string_lossy().into_owned()),
            if_any(
                row("Open the log's folder", glyphs.get_folder()),
                wait.or(no_path).or(far),
            ),
        ));
        if job.is_broken() {
            let why = match detail {
                Some(d) if !d.more.failures.is_empty() => d.more.failures.join("\n"),
                _ => job.words.clone(),
            };
            rows.push((
                Act::Copy {
                    text: why,
                    said: "Failure copied",
                },
                row("Copy what failed", icons.get_copy()),
            ));
        }
        let mut mute = row("Mute notices", glyphs.get_bell_off());
        mute.gap = true;
        rows.push((Act::Mute(s.mutes_of_job(id)), mute));
        rows
    }

    /// A machine alone or all of them, and the jobs it runs.
    fn machine_menu(&self, id: &str) -> Vec<(Act, MenuRow)> {
        let (Some(window), s) = (self.window.upgrade(), self.state.borrow()) else {
            return Vec::new();
        };
        let glyphs = window.global::<Glyphs<'_>>();
        let Some(machine) = s.machine(id) else {
            return Vec::new();
        };
        let focus = Focus::Machine(id.to_owned());
        let mut rows = vec![if s.focus == focus {
            (
                Act::Look(Focus::All),
                row("Show all machines", glyphs.get_machines()),
            )
        } else {
            (Act::Look(focus), row("Show alone", glyphs.get_desktop()))
        }];
        for (heading, ids) in [
            ("Runs here", &machine.jobs),
            ("Waits for it", &machine.waiting),
        ] {
            let jobs: Vec<_> = ids.iter().filter_map(|id| s.job(id)).collect();
            if jobs.is_empty() {
                continue;
            }
            rows.push((
                Act::Nothing,
                MenuRow {
                    text: heading.into(),
                    heading: true,
                    gap: true,
                    ..MenuRow::default()
                },
            ));
            rows.extend(jobs.into_iter().map(|job| {
                let mut row = row(&job.title, slint::SharedString::default());
                row.sub = job.words.as_str().into();
                (Act::Details(job.id.clone()), row)
            }));
        }
        let mut mute = row("Mute notices", glyphs.get_bell_off());
        mute.gap = true;
        let target = Target {
            kind: "machine".into(),
            id: id.to_owned(),
        };
        rows.push((Act::Mute(vec![target]), mute));
        rows
    }
}
