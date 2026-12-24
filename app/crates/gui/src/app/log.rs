//! The log of the job on show: its lines cut to the width of the view, the part that is marked, and copying it.

use std::{ops::Range, path::Path, rc::Rc};

use slint::{ComponentHandle, ModelRc, VecModel};

use super::{App, on, sync_model, words};
use crate::{
    LogRow, LogUi, MainWindow, Mono,
    protocol::{Detail, Job, JobState},
};

/// A place in the text: the row, and the letter in it.
type Spot = (usize, usize);

#[derive(Default)]
pub(crate) struct LogState {
    /// The job it belongs to.
    id: String,
    lines: Vec<String>,
    columns: usize,
    /// The line every row is a part of.
    rows: Vec<Cut>,
    /// Where marking began, and where it is now.
    marked: Option<(Spot, Spot)>,
    model: Rc<VecModel<LogRow>>,
}

#[derive(Debug, Clone, PartialEq)]
struct Cut {
    line: usize,
    text: String,
    strong: bool,
}

impl LogState {
    /// Another job is opened: nothing of the last one stays.
    pub fn forget(&mut self) {
        self.id.clear();
        self.lines.clear();
        self.rows.clear();
        self.marked = None;
    }

    fn range(&self) -> Option<Range<Spot>> {
        let (a, b) = self.marked?;
        (a != b).then(|| a.min(b)..a.max(b))
    }

    /// The marked text. Rows that are one line of the log are one line again.
    fn text(&self) -> String {
        let Some(Range { start, end }) = self.range() else {
            return self.lines.join("\n");
        };
        let mut text = String::new();
        let rows = self.rows.iter().enumerate();
        let mut last = None;
        for (i, row) in rows.take(end.0 + 1).skip(start.0) {
            if last.is_some_and(|line| line != row.line) {
                text.push('\n');
            }
            last = Some(row.line);
            let from = if i == start.0 { start.1 } else { 0 };
            let to = if i == end.0 { end.1 } else { usize::MAX };
            text.extend(row.text.chars().take(to).skip(from));
        }
        text
    }

    /// Rows that went away at the top because the engine keeps only the end of a log.
    fn dropped(&self, new: &[String]) -> usize {
        let Some(first) = new.first() else {
            return 0;
        };
        let starts = (0..self.lines.len()).filter(|i| self.lines[*i] == *first);
        let gone = starts
            .into_iter()
            .find(|i| new.starts_with(&self.lines[*i..]))
            .unwrap_or(0);
        self.rows.iter().take_while(|r| r.line < gone).count()
    }
}

/// A line as it is to be read: without colours and other orders for a terminal, tabs as spaces.
pub(crate) fn clean(line: &str) -> String {
    let mut text = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => skip_order(&mut chars),
            '\t' => {
                let to = text.chars().count() / 4 * 4 + 4;
                while text.chars().count() < to {
                    text.push(' ');
                }
            }
            // A progress bar that writes over itself: the last state counts.
            '\r' if chars.peek().is_some() => text.clear(),
            c if c.is_control() => {}
            c => text.push(c),
        }
    }
    text
}

/// After an escape: a CSI order goes up to a letter, an OSC one up to a bell or `ESC \`, any other is one letter.
fn skip_order(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    match chars.next() {
        Some('[') => {
            chars.find(|c| ('@'..='~').contains(c));
        }
        Some(']') if chars.find(|c| matches!(c, '\u{7}' | '\u{1b}')) == Some('\u{1b}') => {
            chars.next();
        }
        _ => {}
    }
}

/// It tells of trouble.
fn is_trouble(line: &str) -> bool {
    let line = line.to_lowercase();
    ["error", "failed", "panicked", "fatal"].iter().any(|word| {
        line.match_indices(word).any(|(at, _)| {
            let before = line[..at].trim_end();
            // "0 failed", "no errors".
            !(before.ends_with(" 0") || before == "0" || before.ends_with("no"))
        })
    })
}

fn cut(lines: &[String], columns: usize) -> Vec<Cut> {
    let mut rows = Vec::with_capacity(lines.len());
    for (line, text) in lines.iter().enumerate() {
        let strong = is_trouble(text);
        let mut left = text.as_str();
        loop {
            let end = left.char_indices().nth(columns).map_or(left.len(), |c| c.0);
            // At a space when there is one not far from the end.
            let end = match left[..end].rfind(' ') {
                Some(space) if end < left.len() && space > end * 2 / 3 => space + 1,
                _ => end,
            };
            rows.push(Cut {
                line,
                text: left[..end].to_owned(),
                strong,
            });
            left = &left[end..];
            if left.is_empty() {
                break;
            }
        }
    }
    rows
}

/// What stands there instead of a log.
fn none(job: Option<&Job>, detail: Option<&Detail>) -> &'static str {
    match (job.map(|j| j.state), detail) {
        (_, None) => "Asking the engine for the log.",
        (Some(JobState::Waiting), _) => "It has not started, so it has said nothing yet.",
        (Some(JobState::Running), _) => {
            "No log of this one. The engine sees that it runs, not what it says."
        }
        _ => "No log of this one was kept.",
    }
}

impl App {
    pub(super) fn wire_log(&self, window: &MainWindow) {
        let ui = window.global::<LogUi<'_>>();
        ui.set_rows(ModelRc::from(self.state.borrow().log.model.clone()));
        on!(self, ui, on_resized, |a, columns| {
            let columns = usize::try_from(columns).unwrap_or(0);
            let changed = {
                let log = &mut a.state.borrow_mut().log;
                std::mem::replace(&mut log.columns, columns) != columns
            };
            if changed {
                a.write_log();
            }
        });
        on!(self, ui, on_marked, |a, row, letter, grows| {
            let spot = (row.max(0) as usize, letter.max(0) as usize);
            a.mark(|log| {
                // Never behind the last letter, or the end of a row would be marked in the empty.
                let most = log.rows.get(spot.0).map_or(0, |r| r.text.chars().count());
                let spot = (spot.0, spot.1.min(most));
                let from = log.marked.filter(|_| grows).map_or(spot, |m| m.0);
                Some((from, spot))
            });
        });
        on!(self, ui, on_mark_line, |a, row| {
            a.mark(|log| {
                let line = log.rows.get(usize::try_from(row).ok()?)?.line;
                let first = log.rows.iter().position(|r| r.line == line)?;
                let last = log.rows.iter().rposition(|r| r.line == line)?;
                let end = log.rows[last].text.chars().count();
                Some(((first, 0), (last, end)))
            });
        });
        on!(self, ui, on_mark_all, |a| {
            a.mark(|log| {
                let end = log.rows.last()?.text.chars().count();
                Some(((0, 0), (log.rows.len() - 1, end)))
            });
        });
        on!(self, ui, on_copy, |a| {
            let (text, some) = {
                let s = a.state.borrow();
                (s.log.text(), s.log.range().is_some())
            };
            a.copy(
                &text,
                if some {
                    "Marked lines copied"
                } else {
                    "Log copied"
                },
            );
        });
        on!(self, ui, on_open_folder, |a| {
            let folder = a.log_folder();
            if let Some(folder) = folder {
                a.open_folder(Path::new(&folder));
            }
        });
    }

    fn log_folder(&self) -> Option<String> {
        let id = self.page_job()?;
        let s = self.state.borrow();
        let folder = Path::new(&s.details.get(&id)?.more.log.path).parent()?;
        let here = self.host.has_folder(folder);
        here.then(|| folder.to_string_lossy().into_owned())
    }

    fn mark(&self, to: impl FnOnce(&LogState) -> Option<(Spot, Spot)>) {
        {
            let log = &mut self.state.borrow_mut().log;
            log.marked = to(log);
        }
        self.write_mark();
    }

    fn write_mark(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let range = self.state.borrow().log.range().unwrap_or_default();
        let ui = window.global::<LogUi<'_>>();
        ui.set_from_row(range.start.0 as i32);
        ui.set_from_letter(range.start.1 as i32);
        ui.set_to_row(range.end.0 as i32);
        ui.set_to_letter(range.end.1 as i32);
    }

    pub(super) fn refresh_log(&self) {
        let (Some(window), Some(id)) = (self.window.upgrade(), self.page_job()) else {
            return;
        };
        let time = self.time();
        let folder = self.log_folder();
        let ui = window.global::<LogUi<'_>>();
        let (new, gone) = {
            let mut state = self.state.borrow_mut();
            let s = &mut *state;
            let detail = s.details.get(&id);
            let new = s.log.id != id;
            let lines = detail.map(|d| d.more.log.lines.as_slice());
            let lines: Vec<String> = lines.unwrap_or_default().iter().map(|l| clean(l)).collect();
            let at = detail.and_then(|d| d.more.log.at);
            let line = match (lines.len(), at) {
                (0, _) => String::new(),
                (n, Some(at)) => {
                    format!(
                        "{}, read {}",
                        words::count(n, "line", "lines"),
                        words::ago(time - at)
                    )
                }
                (n, None) => words::count(n, "line", "lines"),
            };
            let live = s.job(&id).is_some_and(|j| j.state == JobState::Running);
            ui.set_to_end(if live { "Follow the end" } else { "To the end" }.into());
            ui.set_title("Log".into());
            ui.set_line(line.into());
            ui.set_none(none(s.job(&id), detail).into());
            ui.set_folder_tip("Open the log's folder".into());
            ui.set_has_folder(folder.is_some());
            if !new && lines == s.log.lines {
                return;
            }
            let gone = if new { 0 } else { s.log.dropped(&lines) };
            if new {
                s.log.forget();
                s.log.id = id;
            }
            s.log.lines = lines;
            // The mark goes up with its lines.
            let up = |(row, letter): Spot| (row >= gone).then(|| (row - gone, letter));
            let marked = s.log.marked;
            s.log.marked = marked.and_then(|(a, b)| Some((up(a)?, up(b)?)));
            (new, gone)
        };
        if new {
            ui.set_following(true);
            ui.set_place(0.0);
        } else if gone > 0 && !ui.get_following() {
            // Who reads further up keeps the lines before the eyes.
            let line = window.global::<Mono<'_>>().get_line();
            ui.set_place((ui.get_place() + gone as f32 * line).min(0.0));
        }
        self.write_log();
        self.write_mark();
    }

    /// Cuts the lines again and hands them over.
    fn write_log(&self) {
        let (model, rows) = {
            let log = &mut self.state.borrow_mut().log;
            if log.columns == 0 {
                return;
            }
            log.rows = cut(&log.lines, log.columns);
            let rows = log.rows.iter().map(|row| LogRow {
                text: row.text.as_str().into(),
                strong: row.strong,
            });
            (log.model.clone(), rows.collect())
        };
        sync_model(&model, rows);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log(lines: &[&str], columns: usize) -> LogState {
        let lines: Vec<String> = lines.iter().map(|l| (*l).to_owned()).collect();
        LogState {
            rows: cut(&lines, columns),
            lines,
            columns,
            ..LogState::default()
        }
    }

    #[test]
    fn orders_for_a_terminal_are_not_text() {
        for (raw, text) in [
            ("\u{1b}[1;31merror\u{1b}[0m: no", "error: no"),
            ("\u{1b}]0;title\u{7}ok", "ok"),
            ("a\tb", "a   b"),
            ("10 %\r20 %\r", "20 %"),
            ("\u{1b}", ""),
            ("\u{1b}[", ""),
        ] {
            assert_eq!(clean(raw), text, "{raw:?}");
        }
    }

    #[test]
    fn trouble_is_told_from_no_trouble() {
        for line in [
            "error[E0308]: mismatched",
            "2 passed, 1 FAILED",
            "thread panicked at",
        ] {
            assert!(is_trouble(line), "{line}");
        }
        for line in ["12 passed; 0 failed", "0 errors", "found no errors", "ok"] {
            assert!(!is_trouble(line), "{line}");
        }
    }

    #[test]
    fn long_lines_are_cut_at_spaces_and_copied_whole() {
        let mut log = log(&["one two three four", "", "äöüäöüäöüäöü"], 10);
        let rows: Vec<&str> = log.rows.iter().map(|r| r.text.as_str()).collect();
        assert_eq!(rows, ["one two ", "three four", "", "äöüäöüäöüä", "öü"]);
        assert_eq!(log.text(), "one two three four\n\näöüäöüäöüäöü");
        // From "two" to the second letter of the last line, marked backwards.
        log.marked = Some(((3, 2), (0, 4)));
        assert_eq!(log.text(), "two three four\n\näö");
    }

    #[test]
    fn a_log_that_loses_its_first_lines_knows_how_many() {
        let log = log(&["a", "b b b b b b", "c", "d"], 6);
        let new = |lines: &[&str]| lines.iter().map(|l| (*l).to_owned()).collect::<Vec<_>>();
        assert_eq!(log.rows.len(), 5);
        assert_eq!(log.dropped(&new(&["c", "d", "e"])), 3);
        assert_eq!(log.dropped(&new(&["a", "b b b b b b", "c", "d", "e"])), 0);
        assert_eq!(log.dropped(&new(&["x", "y"])), 0);
        assert_eq!(log.dropped(&[]), 0);
    }
}
