//! The page of one job.

use std::rc::Rc;

use slint::{ComponentHandle, ModelRc, SharedString, VecModel};

use super::{App, on, sync_model, words};
use crate::{
    Fact, Icons, JobUi, MainWindow, MenuRow, Moment, Screen,
    draw::{material::PLATE, scene},
    protocol::{Detail, Job, Tone},
};

#[derive(Default)]
pub(crate) struct JobModels {
    /// The size of the keys that say how far it is, in pixels.
    keys: (i32, i32),
    rows: Rc<VecModel<MenuRow>>,
    notes: Rc<VecModel<SharedString>>,
    facts: Rc<VecModel<Fact>>,
    moments: Rc<VecModel<Moment>>,
}

/// Each step with the time since the first one, because how long something took is what one looks for.
fn moments(detail: &Detail) -> Vec<Moment> {
    let first = detail.more.timeline.iter().find_map(|m| m.at);
    let rows = detail
        .more
        .timeline
        .iter()
        .enumerate()
        .map(|(i, m)| Moment {
            time: match (m.at, first) {
                (Some(at), Some(first)) if at > first => format!("+{}", words::exact(at - first)),
                (Some(_), _) if i == 0 => "Start".into(),
                (Some(_), _) => "Then".into(),
                _ => String::new(),
            }
            .into(),
            title: m.title.as_str().into(),
            text: m.text.as_str().into(),
            failed: m.tone == Tone::Failed,
        });
    rows.collect()
}

/// What the view knows comes first, then what the engine adds.
fn facts(job: &Job, project: &str, machine: &str, detail: Option<&Detail>) -> Vec<Fact> {
    let told = detail.map_or(&[][..], |d| &d.more.facts);
    let has = |label: &str| told.iter().any(|f| f.label == label);
    let own = [
        ("Project", project),
        ("Folder", job.worktree.as_str()),
        ("Machine", machine),
    ];
    let own = own
        .into_iter()
        .filter(|(label, value)| !value.is_empty() && !has(label));
    own.chain(told.iter().map(|f| (f.label.as_str(), f.value.as_str())))
        .map(|(label, value)| Fact {
            label: label.into(),
            value: value.into(),
        })
        .collect()
}

impl App {
    pub(super) fn wire_job(&self, window: &MainWindow) {
        let ui = window.global::<JobUi<'_>>();
        {
            let models = &self.state.borrow().models.job;
            ui.set_rows(ModelRc::from(models.rows.clone()));
            ui.set_notes(ModelRc::from(models.notes.clone()));
            ui.set_facts(ModelRc::from(models.facts.clone()));
            ui.set_moments(ModelRc::from(models.moments.clone()));
        }
        on!(self, ui, on_picked, |a, i| {
            if let (Some(id), Ok(i)) = (a.page_job(), usize::try_from(i))
                && let Some((act, _)) = a.job_menu(&id).into_iter().nth(i)
            {
                a.act(act);
            }
        });
        on!(self, ui, on_keys_sized, |a, width, height| {
            a.state.borrow_mut().models.job.keys = (width, height);
            a.refresh_job();
        });
        on!(self, ui, on_copy_command, |a| {
            let command = {
                let s = a.state.borrow();
                let detail = s.page.as_ref().and_then(|(id, _)| s.details.get(id));
                detail.map(|d| d.more.command.clone())
            };
            if let Some(command) = command {
                a.copy(&command, "Command copied");
            }
        });
    }

    pub(super) fn page_job(&self) -> Option<String> {
        let s = self.state.borrow();
        s.page.as_ref().map(|(id, _)| id.clone())
    }

    pub(super) fn refresh_job(&self) {
        let (Some(window), Some(id)) = (self.window.upgrade(), self.page_job()) else {
            return;
        };
        let time = self.time();
        let rows = self.job_menu(&id).into_iter().map(|(_, row)| row).collect();
        let ui = window.global::<JobUi<'_>>();
        let icons = window.global::<Icons<'_>>();
        let s = self.state.borrow();
        let detail = s.details.get(&id);
        let models = &s.models.job;
        sync_model(&models.rows, rows);
        let from = s.page.as_ref().map(|(_, from)| *from);
        ui.set_back_tip(
            match from {
                Some(Screen::Jobs) => "Jobs",
                Some(Screen::Alerts) => "Alerts",
                _ => "Now",
            }
            .into(),
        );
        let Some(job) = s.job(&id) else {
            // It was there when the page opened, and the engine let it go. Its log stays to read.
            ui.set_sub("The engine does not know this job any more.".into());
            ui.set_sub_strong(true);
            ui.set_sub_icon(icons.get_info());
            return;
        };
        let broken = job.is_broken();
        ui.set_title(job.title.as_str().into());
        ui.set_sub(super::now::job_line(&s, job, time).into());
        ui.set_sub_strong(broken);
        ui.set_sub_icon(if broken { icons.get_alert() } else { "".into() });

        ui.set_percent(words::percent(job).unwrap_or_default().into());
        if let (keys @ (1.., 1..), Some(_)) = (models.keys, words::percent(job)) {
            let row = words::row(job, &s.hues);
            ui.set_keys(scene::mark(&row, keys.0 as usize, keys.1 as usize, PLATE));
        }

        let more = detail.map(|d| &d.more);
        ui.set_command(more.map_or("", |m| m.command.as_str()).into());
        let failures = more.map(|m| m.failures.as_slice()).unwrap_or_default();
        let lines: Vec<String> = failures.iter().map(|l| super::log::clean(l)).collect();
        ui.set_failures(lines.join("\n").into());
        ui.set_failures_title("What failed".into());
        let notes = more.map(|m| m.notes.as_slice()).unwrap_or_default();
        let notes = notes.iter().map(|n| n.as_str().into()).collect();
        sync_model(&models.notes, notes);
        let project = match job.project.as_str() {
            "" => "",
            id => s.project_name(id),
        };
        let machine = s.machine_name(job.machine.as_deref());
        sync_model(&models.facts, facts(job, project, machine, detail));
        sync_model(&models.moments, detail.map(moments).unwrap_or_default());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol;

    #[test]
    fn steps_have_the_time_since_the_first() {
        let step = |at, title: &str| protocol::Moment {
            at,
            title: title.into(),
            ..protocol::Moment::default()
        };
        let mut detail = Detail::default();
        detail.more.timeline = vec![
            step(Some(100.0), "Requested"),
            step(None, "Copied"),
            step(Some(352.0), "Failed"),
        ];
        let times: Vec<String> = moments(&detail)
            .iter()
            .map(|m| m.time.to_string())
            .collect();
        assert_eq!(times, ["Start", "", "+4m 12s"]);
    }

    #[test]
    fn the_engine_has_the_last_word_on_a_fact() {
        let job = Job {
            worktree: "api".into(),
            ..Job::default()
        };
        let mut detail = Detail::default();
        detail.more.facts = vec![protocol::Fact {
            label: "Machine".into(),
            value: "Build Box, slot 2".into(),
        }];
        let of = facts(&job, "Atlas", "Build Box", Some(&detail));
        let lines: Vec<String> = of
            .iter()
            .map(|f| format!("{} {}", f.label, f.value))
            .collect();
        assert_eq!(
            lines,
            ["Project Atlas", "Folder api", "Machine Build Box, slot 2"]
        );
    }
}
