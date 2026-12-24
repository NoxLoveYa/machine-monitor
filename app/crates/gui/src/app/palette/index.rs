//! What the palette can find now, in the order of equals.

use platform::settings::Theme;
use slint::{ComponentHandle, SharedString};

use super::super::{App, Focus, menu::Act, words};
use crate::{
    Glyphs, Icons, MainWindow, Screen,
    draw::row::Row,
    protocol::{JobState, Target},
};

/// As many alerts stand above the pages; the page of alerts has them all.
const ALERTS: usize = 3;

#[derive(Clone)]
pub(super) struct Entry {
    pub act: Act,
    pub kind: &'static str,
    pub title: String,
    pub sub: String,
    pub icon: SharedString,
    /// The keys that do the same from here.
    pub keys: String,
    /// The keys of a job, lit as on the page of jobs.
    pub mark: Option<Row>,
    /// Its heading while nothing is searched; without one it is only found.
    pub group: Option<&'static str>,
    /// What is searched: the title first, then what is on show beside it, then other words for it.
    pub text: String,
}

impl Entry {
    fn new(act: Act, kind: &'static str, title: &str, sub: &str, icon: SharedString) -> Self {
        Self {
            act,
            kind,
            title: title.into(),
            sub: sub.into(),
            icon,
            keys: String::new(),
            mark: None,
            group: None,
            text: format!("{title} {sub} {kind}"),
        }
    }

    fn keys(mut self, keys: &str) -> Self {
        self.keys = keys.into();
        self
    }

    fn under(mut self, group: &'static str) -> Self {
        self.group = Some(group);
        self
    }

    fn also(mut self, words: &str) -> Self {
        self.text = format!("{} {words}", self.text);
        self
    }
}

impl App {
    pub(super) fn palette_index(&self, window: &MainWindow) -> Vec<Entry> {
        let mut all = self.places(window);
        all.extend(self.actions(window));
        all.extend(self.things(window));
        all
    }

    /// The alerts nobody read, and the pages.
    fn places(&self, window: &MainWindow) -> Vec<Entry> {
        let (icons, glyphs) = (window.global::<Icons<'_>>(), window.global::<Glyphs<'_>>());
        let time = self.time();
        let s = self.state.borrow();
        let alerts = s.sorted_alerts().into_iter().filter(|a| a.calls());
        let alerts = alerts.enumerate().map(|(i, alert)| {
            let sub = words::join(&[&s.about(alert), &words::ago(time - alert.at)]);
            let act = Act::OpenAlert(alert.id.clone());
            let entry = Entry::new(act, "Alert", &alert.title, &sub, icons.get_alert());
            match i < ALERTS {
                true => entry.under("Needs a look"),
                false => entry,
            }
        });
        let mut all: Vec<Entry> = alerts.collect();
        let unread = s.view.as_ref().map_or(0, |v| v.counts.unread);
        let unread = match unread {
            0 => "All of them are read".to_owned(),
            n => format!("{n} not read"),
        };
        let single = self.prefs().settings().single_keys;
        let key = |key| if single { key } else { "" };
        let page = |screen, title, sub: &str, icon| {
            Entry::new(Act::Go(screen), "Page", title, sub, icon).under("Go to")
        };
        if s.view.is_some() && s.problem.is_none() {
            let now = page(
                Screen::Now,
                "Now",
                "Every machine with its jobs",
                glyphs.get_machines(),
            );
            let jobs = page(
                Screen::Jobs,
                "Jobs",
                "All of them, to filter",
                glyphs.get_list(),
            );
            let figures = page(
                Screen::Figures,
                "Figures",
                "How long jobs waited, and what was lost",
                icons.get_clock(),
            );
            let alerts = page(Screen::Alerts, "Alerts", &unread, glyphs.get_bell());
            all.extend([
                now.also("home start").keys(key("1")),
                jobs.also("history").keys(key("2")),
                figures.also("statistics").keys(key("3")),
                alerts.also("notices").keys(key("N")),
            ]);
        }
        let settings = page(
            Screen::Settings,
            "Settings",
            "Theme, keys, notices",
            icons.get_gear(),
        );
        all.push(settings.also("options preferences"));
        all
    }

    /// What the app can do now. What would change nothing is left out.
    fn actions(&self, window: &MainWindow) -> Vec<Entry> {
        let (icons, glyphs) = (window.global::<Icons<'_>>(), window.global::<Glyphs<'_>>());
        let settings = self.prefs().settings();
        let folder = self.config_folder();
        let (mutes, _) = self.mutes_in_force();
        let s = self.state.borrow();
        let action =
            |act, title: &str, sub: &str, icon| Entry::new(act, "Action", title, sub, icon);
        let mut all = Vec::new();
        let unread = s.view.as_ref().map_or(0, |v| v.counts.unread);
        if unread > 0 {
            let sub = words::count(unread as usize, "alert", "alerts");
            let act = Act::ReadAlert("all".into());
            let read = action(act, "Mark all alerts read", &sub, icons.get_check());
            // The key works only there.
            let key = match settings.single_keys && s.screen == Screen::Alerts {
                true => "Shift+R",
                false => "",
            };
            all.push(read.under("Do").also("clear dismiss").keys(key));
        }
        let shown = match (s.screen, &s.focus, &s.page) {
            (Screen::Job, _, Some((id, _))) | (Screen::Now, Focus::Job(id), _) => Some(id),
            _ => None,
        };
        if let Some(job) = shown.and_then(|id| s.job(id)) {
            let act = Act::Mute(s.mutes_of_job(&job.id));
            let title = format!("Mute notices about {}", job.title);
            let mute = action(act, &title, "The job on show", glyphs.get_bell_off());
            all.push(mute.under("Do"));
        }
        let machines = s.view.iter().flat_map(|v| &v.machines);
        let machines = machines.map(|m| ("machine", &m.id, &m.name, "A machine and its jobs"));
        let projects = s.view.iter().flat_map(|v| &v.projects);
        let projects = projects.map(|p| ("project", &p.id, &p.name, "A project and its jobs"));
        for (kind, id, name, sub) in machines.chain(projects) {
            let act = Act::Mute(vec![Target {
                kind: kind.into(),
                id: id.clone(),
            }]);
            let title = format!("Mute notices about {name}");
            all.push(action(act, &title, sub, glyphs.get_bell_off()));
        }
        if !mutes.is_empty() {
            let title = "Show all notices again";
            let lift = action(Act::LiftMutes, title, &mutes, glyphs.get_bell());
            all.push(lift.under("Do").also("unmute"));
        }
        if s.problem.is_none() && s.any_problem().is_some_and(|p| !p.errors.is_empty()) {
            let title = "Show the errors of the config";
            all.push(action(Act::Errors, title, "", icons.get_alert()).under("Do"));
        }
        if let Some(folder) = folder {
            let (title, folder) = ("Open the config folder", folder.to_string_lossy());
            let open = action(Act::ConfigFolder, title, &folder, glyphs.get_folder());
            all.push(open.under("Do").also("file machines edit"));
        }
        let themes = [
            (Theme::Dark, "Use the dark theme", ""),
            (Theme::Light, "Use the light theme", ""),
            (
                Theme::System,
                "Use the theme of Windows",
                "Dark or light, as Windows is",
            ),
        ];
        // Only the other one of dark and light stands there unasked.
        let dark = window.global::<crate::Tokens<'_>>().get_dark();
        let other = if dark { Theme::Light } else { Theme::Dark };
        for (theme, title, sub) in themes {
            if theme != settings.theme {
                let entry = action(Act::Theme(theme), title, sub, icons.get_mix());
                let entry = entry.also("mode colours");
                all.push(match theme == other {
                    true => entry.under("Do"),
                    false => entry,
                });
            }
        }
        let global = match settings.hotkey_off {
            true => String::new(),
            false => settings.hotkey.display_name(),
        };
        let (title, sub) = ("Keyboard shortcuts", "Every key of this window");
        let keys = action(Act::Keys, title, sub, icons.get_info());
        let key = if settings.single_keys { "?" } else { "" };
        all.push(keys.keys(key).under("Do").also("help hotkeys"));
        let (title, sub) = ("Hide the window", "It goes on in the tray");
        let hide = action(Act::Hide, title, sub, icons.get_minimise());
        all.push(hide.keys(&global).under("Do").also("close tray"));
        let sub = "Ends the app and its notices";
        let quit = action(Act::Quit, "Quit", sub, icons.get_close());
        all.push(quit.under("Do").also("exit end stop"));
        all
    }

    fn things(&self, window: &MainWindow) -> Vec<Entry> {
        let (icons, glyphs) = (window.global::<Icons<'_>>(), window.global::<Glyphs<'_>>());
        let s = self.state.borrow();
        let Some(view) = s.view.as_ref().filter(|_| s.problem.is_none()) else {
            return Vec::new();
        };
        let machines = view.machines.iter().map(|m| {
            let icon = match m.form.as_str() {
                "laptop" => glyphs.get_laptop(),
                _ => glyphs.get_desktop(),
            };
            let act = Act::Look(Focus::Machine(m.id.clone()));
            Entry::new(act, "Machine", &m.name, &m.words, icon).also(&m.os)
        });
        let projects = view.projects.iter().map(|p| {
            let act = Act::Project(p.id.clone());
            Entry::new(act, "Project", &p.name, &p.sentence, icons.get_layers())
        });
        let jobs = view.jobs.iter().map(|job| {
            let icon = match job.state {
                _ if job.is_broken() => icons.get_alert(),
                JobState::Running => icons.get_play(),
                JobState::Waiting => icons.get_clock(),
                JobState::Passed | JobState::Failed => icons.get_check(),
                JobState::Cancelled => icons.get_close(),
                JobState::Stale => icons.get_help(),
            };
            let project = match job.project.as_str() {
                "" => "",
                id => s.project_name(id),
            };
            let sub = words::join(&[
                &words::percent(job).unwrap_or_default(),
                &job.words,
                s.machine_name(job.machine.as_deref()),
                project,
                &job.worktree,
            ]);
            let act = Act::Details(job.id.clone());
            let mut entry = Entry::new(act, "Job", &job.title, &sub, icon);
            entry.mark = Some(words::row(job, &s.hues));
            entry.also(&job.kind)
        });
        machines.chain(projects).chain(jobs).collect()
    }
}
