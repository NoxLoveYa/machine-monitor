//! The page with everything that needed a look, and where an alert leads.

use std::rc::Rc;

use slint::{ComponentHandle, Model, ModelRc, VecModel};

use super::{
    App, State,
    menu::{Act, row},
    on, sync_model, words,
};
use crate::{
    AlertRow, AlertsUi, FocusMode, Glyphs, Icons, MainWindow, MenuRow, Screen,
    protocol::{Alert, Request, Target, Tone},
};

#[derive(Default)]
pub(crate) struct AlertsState {
    ids: Vec<String>,
    rows: Rc<VecModel<AlertRow>>,
}

impl AlertsState {
    pub fn id(&self, i: i32) -> Option<&String> {
        self.ids.get(usize::try_from(i).ok()?)
    }
}

impl Alert {
    /// Nobody read it, and it is one that counts: the engine leaves the quiet ones out of `counts.unread`.
    pub(super) fn calls(&self) -> bool {
        self.unread && self.tone != Tone::Quiet
    }
}

/// "02:13 AM": the engine puts the time of a failure there, which the row says as an age.
fn is_clock(text: &str) -> bool {
    let time = text.trim_end_matches(" AM").trim_end_matches(" PM");
    !time.is_empty() && time.chars().all(|c| c.is_ascii_digit() || c == ':')
}

impl State {
    pub(super) fn alert(&self, id: &str) -> Option<&Alert> {
        let mut all = self.view.iter().flat_map(|v| &v.alerts);
        all.find(|a| a.id == id)
    }

    /// The ones not read first, and in both parts the newest first.
    pub(super) fn sorted_alerts(&self) -> Vec<&Alert> {
        let mut all: Vec<&Alert> = self.view.iter().flat_map(|v| &v.alerts).collect();
        all.sort_by(|a, b| {
            let unread = b.calls().cmp(&a.calls());
            unread.then(b.at.total_cmp(&a.at))
        });
        all
    }

    /// What it is about beyond its title: the project, and why it failed.
    pub(super) fn about(&self, alert: &Alert) -> String {
        let text = if is_clock(&alert.text) {
            ""
        } else {
            alert.text.as_str()
        };
        let job = match alert.target.kind.as_str() {
            "job" => self.job(&alert.target.id),
            _ => None,
        };
        match job {
            Some(job) => {
                let project = match job.project.as_str() {
                    "" => "",
                    id => self.project_name(id),
                };
                // The title says already that it failed.
                let how = match words::reason(job) {
                    _ if job.fixed => "a later run passed",
                    _ if !job.is_broken() => "",
                    "" => job
                        .words
                        .trim_start_matches("Failed")
                        .trim_start_matches(", "),
                    why => why,
                };
                // What it says already is not said again.
                let how = if text == how { "" } else { how };
                words::join(&[project, text, how])
            }
            None => text.to_owned(),
        }
    }
}

impl App {
    pub(super) fn wire_alerts(&self, window: &MainWindow) {
        let ui = window.global::<AlertsUi<'_>>();
        ui.set_rows(ModelRc::from(self.state.borrow().alerts.rows.clone()));
        on!(self, ui, on_row_clicked, |a, i| {
            let id = a.state.borrow().alerts.id(i).cloned();
            if let Some(id) = id {
                a.open_alert(&id);
            }
        });
        on!(self, ui, on_read_all, |a| a.read_all());
        on!(self, ui, on_lift, |a| {
            a.lift_mutes();
            a.focus_is_lost();
        });
        on!(self, ui, on_entered, |a| {
            if let Some(window) = a.window.upgrade() {
                let ui = window.global::<AlertsUi<'_>>();
                if ui.get_rows().row_count() > 0 {
                    ui.set_called(ui.get_stop());
                }
            }
        });
    }

    /// Marks one as read, or `all`.
    fn read(&self, id: &str) {
        self.wire.send(&Request::Read { id: id.to_owned() });
        {
            // Shown at once; the next view of the engine says the same.
            let mut s = self.state.borrow_mut();
            if let Some(view) = &mut s.view {
                for alert in &mut view.alerts {
                    if id == "all" || alert.id == id {
                        view.counts.unread -= u32::from(alert.calls()).min(view.counts.unread);
                        alert.unread = false;
                    }
                }
                if id == "all" {
                    view.counts.unread = 0;
                }
            }
        }
        self.refresh();
    }

    pub(super) fn read_all(&self) {
        self.read("all");
        // The button went with what it was for.
        self.focus_is_lost();
    }

    /// Marks the one the keys are at as read. They stay in their place, where the next one is then.
    pub(super) fn read_here(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let ui = window.global::<AlertsUi<'_>>();
        let i = ui.get_stop();
        let id = self.state.borrow().alerts.id(i).cloned();
        if let Some(id) = id {
            self.read(&id);
            // It is seen which one is next.
            window.global::<FocusMode<'_>>().set_keyboard(true);
            ui.set_called(i);
        }
    }

    pub(super) fn read_alert(&self, id: &str) {
        self.read(id);
    }

    /// Goes to what an alert is about, and marks it as read.
    pub(super) fn open_alert(&self, id: &str) {
        let (target, unread) = {
            let s = self.state.borrow();
            let Some(alert) = s.alert(id) else {
                return;
            };
            (alert.target.clone(), alert.unread)
        };
        // First where to, so that the list does not move under the pointer.
        self.open_target(&target);
        if unread {
            self.read(id);
        }
    }

    /// Goes to a job, a machine, the jobs of a project, or the list of alerts.
    pub(super) fn open_target(&self, target: &Target) {
        match target.kind.as_str() {
            "job" => self.open_page(&target.id),
            "machine" => self.show_machine(&target.id),
            "project" => self.show_project(&target.id),
            _ => self.go(Screen::Alerts),
        }
    }

    pub(super) fn alert_menu(&self, id: &str) -> Vec<(Act, MenuRow)> {
        let (Some(window), s) = (self.window.upgrade(), self.state.borrow()) else {
            return Vec::new();
        };
        let icons = window.global::<Icons<'_>>();
        let glyphs = window.global::<Glyphs<'_>>();
        let Some(alert) = s.alert(id) else {
            return Vec::new();
        };
        let mut rows = Vec::new();
        let open = match alert.target.kind.as_str() {
            "job" => Some("Open the job"),
            "machine" => Some("Show the machine"),
            "project" => Some("Show its jobs"),
            _ => None,
        };
        if let Some(open) = open {
            rows.push((Act::OpenAlert(id.to_owned()), row(open, icons.get_right())));
        }
        let mut read = row("Mark as read", icons.get_check());
        if !alert.unread {
            read.disabled = true;
            read.tip = "It is read already".into();
        }
        rows.push((Act::ReadAlert(id.to_owned()), read));
        let targets = match alert.target.kind.as_str() {
            "job" => s.mutes_of_job(&alert.target.id),
            _ => vec![alert.target.clone()],
        };
        let mut mute = row("Mute notices", glyphs.get_bell_off());
        mute.gap = true;
        rows.push((Act::Mute(targets), mute));
        rows
    }

    pub(super) fn refresh_alerts(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let time = self.time();
        let icons = window.global::<Icons<'_>>();
        let glyphs = window.global::<Glyphs<'_>>();
        let ui = window.global::<AlertsUi<'_>>();
        let (mutes, action) = self.mutes_in_force();
        let mut s = self.state.borrow_mut();
        let alerts = s.sorted_alerts();
        let rows: Vec<AlertRow> = alerts
            .iter()
            .map(|alert| {
                let about = s.about(alert);
                let ago = words::ago(time - alert.at);
                let unread = alert.calls();
                let machine = alert.target.kind == "machine";
                AlertRow {
                    spoken: format!(
                        "{}{}. {}",
                        if unread { "Not read. " } else { "" },
                        alert.title,
                        words::join(&[&about, &ago])
                    )
                    .into(),
                    title: alert.title.as_str().into(),
                    sub: about.into(),
                    time: ago.into(),
                    icon: match alert.tone {
                        _ if machine
                            && s.machine(&alert.target.id)
                                .is_some_and(|m| m.form == "laptop") =>
                        {
                            glyphs.get_laptop()
                        }
                        _ if machine => glyphs.get_desktop(),
                        Tone::Failed | Tone::Warn => icons.get_alert(),
                        Tone::Done => icons.get_check(),
                        _ => icons.get_info(),
                    },
                    unread,
                }
            })
            .collect();
        let ids: Vec<String> = alerts.iter().map(|a| a.id.clone()).collect();
        let unread = rows.iter().filter(|r| r.unread).count();
        let sub = match (rows.len(), unread) {
            (0, _) => String::new(),
            (_, 0) => "All of them are read.".into(),
            (all, n) if all == n => format!("{n} not read."),
            (all, n) => format!("{n} of {all} not read, those first."),
        };
        // The line Tab goes to stays the same alert when others come.
        let stop = s.alerts.id(ui.get_stop());
        let stop = stop.and_then(|id| ids.iter().position(|i| i == id));
        s.alerts.ids = ids;
        let model = s.alerts.rows.clone();
        drop(s);
        ui.set_sub(sub.into());
        ui.set_any_unread(unread > 0);
        ui.set_mutes(mutes.into());
        ui.set_mutes_action(action.into());
        ui.set_stop(stop.unwrap_or(0) as i32);
        sync_model(&model, rows);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_time_of_day_is_no_news() {
        for clock in ["02:13 AM", "12:00 PM", "14:05"] {
            assert!(is_clock(clock), "{clock}");
        }
        for news in ["", "ssh: connect timed out", "3 failed"] {
            assert!(!is_clock(news), "{news}");
        }
    }
}
