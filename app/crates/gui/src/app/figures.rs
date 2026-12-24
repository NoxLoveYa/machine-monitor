//! The page with the figures: how the machines were used. The engine counts and has the words; here they lose what only
//! a person who wrote the engine reads ("p90 1m, n=4"), and what a sentence says already. A figure this app does not
//! know is shown as it comes.

use std::rc::Rc;

use slint::{ComponentHandle, ModelRc, VecModel};

use super::{App, State, words};
use crate::{
    FigureBlock, FigureLine, FiguresUi, MainWindow,
    protocol::{Figure, Tone},
};

#[derive(Default)]
pub(crate) struct FiguresState {
    shown: [Vec<Block>; 2],
    left: Rc<VecModel<FigureBlock>>,
    right: Rc<VecModel<FigureBlock>>,
}

#[derive(Debug, Clone, Default, PartialEq)]
struct Block {
    title: String,
    sentence: String,
    strong: bool,
    lines: Vec<Line>,
}

#[derive(Debug, Clone, PartialEq)]
struct Line {
    label: String,
    value: String,
    strong: bool,
}

/// What the engine writes for another reader: about the journal, not about the machines.
const NOT_FOR_US: [&str; 1] = ["gaps"];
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
        let mut lines: Vec<Line> = figure
            .rows
            .iter()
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
            lines: facts,
        }
    }

    fn blocks(&self) -> [Vec<Block>; 2] {
        let figures: Vec<&Figure> = self
            .view
            .iter()
            .flat_map(|v| &v.figures)
            .filter(|f| !NOT_FOR_US.contains(&f.id.as_str()))
            .collect();
        let named = |id: &&str| figures.iter().find(|f| f.id == *id);
        let left = LEFT.iter().filter_map(named).map(|f| self.block(f));
        let right = figures.iter().filter(|f| !LEFT.contains(&f.id.as_str()));
        let (mut left, mut right): (Vec<_>, Vec<_>) =
            (left.collect(), right.map(|f| self.block(f)).collect());
        if left.is_empty() {
            std::mem::swap(&mut left, &mut right);
        }
        [left, right]
    }
}

impl App {
    pub(super) fn wire_figures(&self, window: &MainWindow) {
        let ui = window.global::<FiguresUi<'_>>();
        let s = self.state.borrow();
        ui.set_left(ModelRc::from(s.figures.left.clone()));
        ui.set_right(ModelRc::from(s.figures.right.clone()));
    }

    pub(super) fn refresh_figures(&self) {
        let blocks = self.state.borrow().blocks();
        let (left, right) = {
            let figures = &mut self.state.borrow_mut().figures;
            if figures.shown == blocks {
                return;
            }
            figures.shown.clone_from(&blocks);
            (figures.left.clone(), figures.right.clone())
        };
        let shown = |blocks: &[Block]| -> Vec<FigureBlock> {
            let each = blocks.iter().map(|block| FigureBlock {
                title: block.title.as_str().into(),
                sentence: block.sentence.as_str().into(),
                strong: block.strong,
                lines: ModelRc::new(VecModel::from_iter(block.lines.iter().map(|line| {
                    FigureLine {
                        label: line.label.as_str().into(),
                        value: line.value.as_str().into(),
                        strong: line.strong,
                    }
                }))),
            });
            each.collect()
        };
        left.set_vec(shown(&blocks[0]));
        right.set_vec(shown(&blocks[1]));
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
