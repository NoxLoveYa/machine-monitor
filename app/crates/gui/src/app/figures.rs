//! The page with the figures: how the machines were used. The engine counts and has the words; here they lose what only
//! a person who wrote the engine reads ("p90 1m, n=4"), and what a sentence says already. A figure this app does not
//! know is shown as it comes.

use std::rc::Rc;

use slint::{ComponentHandle, Image, ModelRc, VecModel};

use super::{App, State, on, words};
use crate::{
    FigureBlock, FigureLine, FigureTally, FiguresUi, MainWindow, Tokens,
    draw::tally,
    protocol::{Figure, RowJobs, Tone},
};

#[derive(Default)]
pub(crate) struct FiguresState {
    /// The room of a row of keys, in pixels.
    size: (i32, i32),
    shown: Shown,
    models: [Rc<VecModel<FigureBlock>>; 4],
}

/// The blocks of every part of the page, and what the keys in them were drawn for: their size and a dark theme.
type Shown = ([Vec<Block>; 4], (i32, i32), bool);

#[derive(Debug, Clone, Default, PartialEq)]
struct Block {
    title: String,
    sentence: String,
    strong: bool,
    caption: String,
    tallies: Vec<Tally>,
    lines: Vec<Line>,
}

#[derive(Debug, Clone, PartialEq)]
struct Line {
    label: String,
    value: String,
    strong: bool,
}

/// A line that stands for jobs.
#[derive(Debug, Clone, PartialEq)]
struct Tally {
    name: String,
    value: String,
    note: String,
    jobs: RowJobs,
}

/// How to read the keys of a figure, as far as it has them.
fn legend(tallies: &[Tally], other: &str, none: &str) -> String {
    let has = |of: fn(&RowJobs) -> u32| tallies.iter().any(|t| of(&t.jobs) > 0);
    let other = if has(|j| j.other) { other } else { "" };
    let none = if has(|j| j.none) { none } else { "" };
    format!("{}.", words::join(&["A key is a job", other, none]))
}
/// What the engine writes for another reader: about the journal, not about the machines.
const NOT_FOR_US: [&str; 1] = ["gaps"];
/// Beside the split, which is on top of the page.
const BESIDE: [&str; 2] = ["kinds", "broken"];
/// The left column, in this order; everything else goes to the right one.
const LEFT: [&str; 3] = ["idle", "wait", "desktop"];

/// "21m in all, p90 1m, n=4, 0 over 5m" as "21m in all, 9 of 10 within 1m, 4 jobs".
fn waits(text: &str) -> String {
    let (text, rest) = match text.split_once(" (") {
        Some((text, rest)) => (text, rest.trim_end_matches(')')),
        None => (text, ""),
    };
    let parts = text.split(", ").filter_map(|part| {
        if let Some(most) = part.strip_prefix("p90 ") {
            return Some(format!("9 of 10 within {most}"));
        }
        if let Some(n) = part.strip_prefix("n=").and_then(|n| n.parse().ok()) {
            return Some(words::count(n, "job", "jobs"));
        }
        match part.split_once(" over ") {
            Some(("0", _)) => None,
            _ => Some(part.to_owned()),
        }
    });
    let rest = Some(rest.to_owned()).filter(|r| !r.is_empty());
    parts.chain(rest).collect::<Vec<_>>().join(", ")
}

/// "03:01:12" as "03:01": nobody plans by the second.
fn without_seconds(text: &str) -> String {
    let word = |word: &str| match word.as_bytes() {
        [_, _, b':', _, _, b':', _, _] => word[..5].to_owned(),
        _ => word.to_owned(),
    };
    text.split(' ').map(word).collect::<Vec<_>>().join(" ")
}

impl State {
    /// The engine names a machine by its id in some reasons.
    fn with_names(&self, text: &str) -> String {
        let machines = self.machines().iter();
        machines.fold(text.to_owned(), |text, m| match m.id.as_str() {
            "" => text,
            id => text.replace(id, &m.name),
        })
    }

    fn block(&self, figure: &Figure) -> Block {
        let tallies: Vec<Tally> = figure
            .rows
            .iter()
            .filter_map(|r| {
                Some(Tally {
                    name: r.label.clone(),
                    value: r.value.clone(),
                    note: r.note.clone(),
                    jobs: r.jobs?,
                })
            })
            .collect();
        let mut caption = String::new();
        let mut lines: Vec<Line> = figure
            .rows
            .iter()
            .filter(|r| r.jobs.is_none())
            .map(|r| Line {
                label: r.label.clone(),
                value: r.value.clone(),
                strong: matches!(r.tone, Tone::Warn | Tone::Failed),
            })
            .collect();
        let mut title = figure.title.clone();
        let mut sentence = figure.sentence.clone();
        let mut facts: Vec<Line> = figure
            .facts
            .iter()
            .map(|f| Line {
                label: f.label.clone(),
                value: f.value.clone(),
                strong: false,
            })
            .collect();
        match figure.id.as_str() {
            "split" => {
                let window = facts.drain(..).map(|f| format!("{}.", f.value));
                caption = window.collect::<Vec<_>>().join(" ");
                if !tallies.is_empty() {
                    let keys = legend(&tallies, "a short one a fallback or asked for there", "");
                    caption = format!("{caption} {keys}");
                }
            }
            "kinds" => {
                let other = "a short one ran on another machine";
                caption = legend(&tallies, other, "a low one never ran");
            }
            "idle" => {
                title = "Idle machines".into();
                // The sentence is about now, the lines are about the hours before.
                if sentence == "No machine is idle while jobs wait" {
                    sentence = "No machine is idle now while jobs wait".into();
                }
                for line in &mut lines {
                    if let Some((time, _)) = line
                        .value
                        .strip_prefix("idle ")
                        .and_then(|v| v.split_once(" while a job"))
                    {
                        line.value = format!("{time} earlier, while a job waited");
                    }
                }
            }
            "wait" => {
                title = "Waiting for a machine".into();
                for line in &mut lines {
                    line.value = waits(&line.value);
                }
                if let Some(all) = sentence.strip_prefix("All jobs: ").map(waits) {
                    let (time, rest) = all.split_once(", ").unwrap_or((&all, ""));
                    sentence = format!("Jobs waited {time}");
                    if !rest.is_empty() {
                        let all = Line {
                            label: "All machines".into(),
                            value: rest.to_owned(),
                            strong: false,
                        };
                        lines.insert(0, all);
                    }
                }
            }
            "lost" => {
                if let Some(time) = sentence.strip_suffix(" lost in this window") {
                    sentence = format!("{time} went into runs that came to nothing");
                }
                // The group of a line is in the facts; one group alone is no news.
                for line in &mut lines {
                    for fact in &facts {
                        if let Some(rest) = line.value.strip_prefix(&format!("{}, ", fact.label)) {
                            line.value = rest.to_owned();
                        }
                    }
                }
                if facts.len() == 1 {
                    facts.clear();
                }
            }
            "gates-per-day" => {
                // The sentence says it when no branch is over the limit.
                lines.retain(|line| line.strong);
                let most = sentence.strip_prefix("None over ");
                if let Some(most) = most.and_then(|m| m.strip_suffix(" in a day")) {
                    sentence = format!("No branch had more than {most} in a day");
                }
            }
            "desktop" => {
                let own = self.machines().iter().find(|m| m.controller);
                let own = own.map_or("the dispatching machine", |m| &m.name);
                title = "Not sent to another machine".into();
                sentence = sentence.replace("the dispatching machine", own);
                for line in &mut lines {
                    let why = line.value.strip_prefix("fallback: ");
                    let why = self.with_names(why.unwrap_or(&line.value));
                    line.value =
                        without_seconds(&why.replace("unreachable since", "not reachable since"));
                }
                facts.retain(|f| f.value != "0" && f.label != "No estimate");
            }
            _ => {}
        }
        facts.extend(lines);
        Block {
            title,
            sentence,
            strong: facts.iter().any(|l| l.strong),
            caption,
            tallies,
            lines: facts,
        }
    }

    /// The split, what is beside it, and the left and the right column under them.
    fn blocks(&self) -> [Vec<Block>; 4] {
        let figures: Vec<&Figure> = self
            .view
            .iter()
            .flat_map(|v| &v.figures)
            .filter(|f| !NOT_FOR_US.contains(&f.id.as_str()))
            .collect();
        let named = |id: &&str| figures.iter().find(|f| f.id == *id).map(|f| self.block(f));
        let split = ["split"].iter().filter_map(named).collect();
        let beside = BESIDE.iter().filter_map(named).collect();
        let left = LEFT.iter().filter_map(named);
        let placed = [&["split"], &BESIDE[..], &LEFT].concat();
        let right = figures.iter().filter(|f| !placed.contains(&f.id.as_str()));
        let (mut left, mut right): (Vec<_>, Vec<_>) =
            (left.collect(), right.map(|f| self.block(f)).collect());
        if left.is_empty() {
            std::mem::swap(&mut left, &mut right);
        }
        [split, beside, left, right]
    }
}

impl App {
    pub(super) fn wire_figures(&self, window: &MainWindow) {
        let ui = window.global::<FiguresUi<'_>>();
        let [split, beside, left, right] = self.state.borrow().figures.models.clone();
        ui.set_split(ModelRc::from(split));
        ui.set_beside(ModelRc::from(beside));
        ui.set_left(ModelRc::from(left));
        ui.set_right(ModelRc::from(right));
        on!(self, ui, on_keys_sized, |a, width, height| {
            a.state.borrow_mut().figures.size = (width, height);
            a.refresh_figures();
        });
    }

    pub(super) fn refresh_figures(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let dark = window.global::<Tokens<'_>>().get_dark();
        let (now, models) = {
            let mut s = self.state.borrow_mut();
            let now: Shown = (s.blocks(), s.figures.size, dark);
            if s.figures.shown == now {
                return;
            }
            s.figures.shown.clone_from(&now);
            (now, s.figures.models.clone())
        };
        let (parts, (width, height), _) = now;
        // One size of key on the whole page.
        let all = |j: &RowJobs| j.planned + j.other + j.none;
        let tallies = parts.iter().flatten().flat_map(|b| &b.tallies);
        let most = tallies.map(|t| all(&t.jobs)).max().unwrap_or(0);
        let keys = |jobs: RowJobs| match (width, height) {
            (1.., 1..) => tally::draw(jobs, most, width as usize, height as usize, dark),
            _ => Image::default(),
        };
        let tally = |t: &Tally| FigureTally {
            name: t.name.as_str().into(),
            value: t.value.as_str().into(),
            note: t.note.as_str().into(),
            any: all(&t.jobs) > 0,
            keys: keys(t.jobs),
        };
        let line = |line: &Line| FigureLine {
            label: line.label.as_str().into(),
            value: line.value.as_str().into(),
            strong: line.strong,
        };
        let block = |block: &Block| FigureBlock {
            title: block.title.as_str().into(),
            sentence: block.sentence.as_str().into(),
            strong: block.strong,
            caption: block.caption.as_str().into(),
            tallies: ModelRc::new(VecModel::from_iter(block.tallies.iter().map(tally))),
            lines: ModelRc::new(VecModel::from_iter(block.lines.iter().map(line))),
        };
        for (model, blocks) in models.iter().zip(&parts) {
            model.set_vec(blocks.iter().map(block).collect::<Vec<_>>());
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_are_said_in_words() {
        for (engine, app) in [
            (
                "49m in all, p90 1m, 1 over 5m (3 still waiting)",
                "49m in all, 9 of 10 within 1m, 1 over 5m, 3 still waiting",
            ),
            ("3m in all, n=1, 0 over 5m", "3m in all, 1 job"),
            ("something new", "something new"),
            ("", ""),
        ] {
            assert_eq!(waits(engine), app);
        }
        assert_eq!(
            without_seconds("gone since 03:01:12 or so"),
            "gone since 03:01 or so"
        );
    }
}
