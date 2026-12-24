//! No notices about a job, a machine or a project for a while: the question, and the mutes in force.

use std::rc::Rc;

use slint::{ComponentHandle, ModelRc, VecModel};

use super::{
    App, State,
    clock::{self, DAY},
    on, sync_model,
};
use crate::{
    Choice, MainWindow, MuteUi,
    protocol::{Mute, Request, Target},
};

/// "Until tomorrow" ends in the morning, not in the middle of the night.
const MORNING: u32 = 8 * 3600;

#[derive(Default)]
pub(crate) struct MuteState {
    /// What the open question can be about.
    targets: Vec<Target>,
    thing: usize,
    time: usize,
    things: Rc<VecModel<Choice>>,
}

/// How many seconds a choice of the question lasts, `today` seconds after midnight.
// shortcut: on the two days a year when the clocks change, "tomorrow" is an hour off.
fn lasts(choice: usize, today: u32) -> u64 {
    match choice {
        0 => 3600,
        1 => 8 * 3600,
        _ => u64::from(DAY - today + MORNING),
    }
}

impl State {
    /// A job, its machine and its project, as far as they are known.
    pub(super) fn mutes_of_job(&self, id: &str) -> Vec<Target> {
        let of = |kind: &str, id: &str| Target {
            kind: kind.into(),
            id: id.into(),
        };
        let mut all = vec![of("job", id)];
        if let Some(job) = self.job(id) {
            all.extend(job.machine.iter().map(|id| of("machine", id)));
            if !job.project.is_empty() {
                all.push(of("project", &job.project));
            }
        }
        all
    }

    /// How a sentence names it.
    fn muted_name(&self, target: &Target) -> String {
        match target.kind.as_str() {
            "job" => self
                .job(&target.id)
                .map_or_else(|| "this job".into(), |j| j.title.clone()),
            "machine" => self.machine_name(Some(&target.id)).to_owned(),
            "project" => self.project_name(&target.id).to_owned(),
            _ => "this alert".into(),
        }
    }
}

impl App {
    pub(super) fn wire_mute(&self, window: &MainWindow) {
        let ui = window.global::<MuteUi<'_>>();
        ui.set_things(ModelRc::from(self.state.borrow().mute.things.clone()));
        on!(self, ui, on_thing_picked, |a, i| {
            a.state.borrow_mut().mute.thing = usize::try_from(i).unwrap_or(0);
            a.refresh_mute();
        });
        on!(self, ui, on_time_picked, |a, i| {
            a.state.borrow_mut().mute.time = usize::try_from(i).unwrap_or(0);
            a.refresh_mute();
        });
        on!(self, ui, on_accepted, |a| a.mute());
        on!(self, ui, on_cancelled, |a| a.end_mute());
    }

    /// Opens the question. It is about the first of `targets` until another one is picked.
    pub(super) fn ask_mute(&self, targets: Vec<Target>) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let things = targets.iter().map(|t| Choice {
            text: match t.kind.as_str() {
                "job" => "This job",
                "machine" => "Its machine",
                "project" => "Its project",
                _ => "This alert",
            }
            .into(),
            ..Choice::default()
        });
        let things = things.collect();
        let model = {
            let mute = &mut self.state.borrow_mut().mute;
            mute.targets = targets;
            mute.thing = 0;
            mute.time = 0;
            mute.things.clone()
        };
        sync_model(&model, things);
        self.refresh_mute();
        window.global::<MuteUi<'_>>().set_open(true);
    }

    fn refresh_mute(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let today = self.clock.get()();
        let s = self.state.borrow();
        let mute = &s.mute;
        let Some(target) = mute.targets.get(mute.thing) else {
            return;
        };
        let until = until(today, lasts(mute.time, today));
        let ui = window.global::<MuteUi<'_>>();
        ui.set_title("Mute notices".into());
        ui.set_line(format!("No notices about {} until {until}.", s.muted_name(target)).into());
        ui.set_thing(mute.thing as i32);
        ui.set_time(mute.time as i32);
    }

    fn end_mute(&self) {
        if let Some(window) = self.window.upgrade() {
            window.global::<MuteUi<'_>>().set_open(false);
        }
    }

    fn mute(&self) {
        self.end_mute();
        let today = self.clock.get()();
        let (target, until) = {
            let s = self.state.borrow();
            let Some(target) = s.mute.targets.get(s.mute.thing) else {
                return;
            };
            let until = self.time() + lasts(s.mute.time, today) as f64;
            (target.clone(), until.ceil())
        };
        self.wire.send(&Request::Mute {
            target: target.clone(),
            until: until as u64,
        });
        let name = {
            let s = &mut *self.state.borrow_mut();
            // On show at once; the next view says the same.
            if let Some(view) = &mut s.view {
                view.mutes.retain(|m| m.target != target);
                view.mutes.push(Mute {
                    target: target.clone(),
                    until,
                });
            }
            s.muted_name(&target)
        };
        self.toast(&format!("No notices about {name} for now"));
        self.refresh();
    }

    /// Every mute in force ends.
    pub(super) fn lift_mutes(&self) {
        let lifted = {
            let view = &mut self.state.borrow_mut().view;
            view.as_mut().map(|v| std::mem::take(&mut v.mutes))
        };
        for mute in lifted.unwrap_or_default() {
            self.wire.send(&Request::Mute {
                target: mute.target,
                until: 0,
            });
        }
        self.toast("Notices are shown again");
        self.refresh();
    }

    /// The mutes in force as a sentence, and what to do about them.
    pub(super) fn mutes_in_force(&self) -> (String, &'static str) {
        let (time, today) = (self.time(), self.clock.get()());
        let s = self.state.borrow();
        let mutes = s.view.iter().flat_map(|v| &v.mutes);
        let active: Vec<&Mute> = mutes.filter(|m| m.until > time).collect();
        let ends = |m: &Mute| until(today, (m.until - time) as u64);
        match active.as_slice() {
            [] => (String::new(), ""),
            [one] => (
                format!(
                    "No notices about {} until {}.",
                    s.muted_name(&one.target),
                    ends(one)
                ),
                "Unmute",
            ),
            all => {
                let names: Vec<String> = all.iter().map(|m| s.muted_name(&m.target)).collect();
                let (last, first) = names.split_last().expect("more than one");
                (
                    format!("No notices about {} and {last}.", first.join(", ")),
                    "Unmute all",
                )
            }
        }
    }
}

/// "14:20", or "08:00 tomorrow".
fn until(today: u32, later: u64) -> String {
    let at = clock::of_day(today, later);
    if u64::from(today) + later < u64::from(DAY) {
        at
    } else {
        format!("{at} tomorrow")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_end_of_a_mute_is_a_time_of_day() {
        let evening = 22 * 3600 + 20 * 60;
        let ends = |choice| until(evening, lasts(choice, evening));
        assert_eq!(ends(0), "23:20");
        assert_eq!(ends(1), "06:20 tomorrow");
        assert_eq!(ends(2), "08:00 tomorrow");
        assert_eq!(until(0, lasts(2, 0)), "08:00 tomorrow");
    }
}
