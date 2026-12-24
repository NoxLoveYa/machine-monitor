//! The palette (Ctrl+K): one field that finds the pages, machines, projects and jobs, and what the app can do.

mod find;
mod index;

use std::{ops::Range, rc::Rc};

use slint::{ComponentHandle, Image, ModelRc, SharedString, VecModel};

use super::{App, jobs::MARK, menu::Act, on, sync_model};
use crate::{
    MainWindow, PalettePart, PaletteRow, PaletteUi,
    draw::{material::PLATE, row::Row, scene},
};
use index::Entry;

/// More than anybody looks through.
const MOST: usize = 50;

#[derive(Default)]
pub(crate) struct PaletteState {
    open: bool,
    search: String,
    /// What the rows on show do.
    acts: Vec<Act>,
    rows: Rc<VecModel<PaletteRow>>,
    /// The keys of jobs that were drawn since it opened. Most jobs share a picture.
    marks: Vec<(Row, Image)>,
}

/// As much of a title has room in the smallest window, and as much stands before a mark that lies further back.
const ROOM: usize = 44;
const BEFORE: usize = 12;

/// The title cut at its marks. Every part knows the rest of the title from itself on: its place is what that leaves.
fn parts(title: &str, marks: &[Range<usize>]) -> Vec<PalettePart> {
    let mut letters: Vec<char> = title.chars().collect();
    let mut marks = marks.to_vec();
    // A long title begins later when what was found would be cut off.
    let first = marks.first().map_or(0..0, Range::clone);
    if first.end > ROOM && first.start < letters.len() {
        let gone = first.start - BEFORE;
        letters.splice(..gone, ['\u{2026}']);
        for mark in &mut marks {
            *mark = mark.start + 1 - gone..mark.end + 1 - gone;
        }
    }
    let text = |range: Range<usize>| SharedString::from(String::from_iter(&letters[range]));
    let part = |range: Range<usize>, marked| PalettePart {
        rest: text(range.start..letters.len()),
        text: text(range),
        marked,
    };
    let mut parts = Vec::new();
    let mut at = 0;
    // What was found behind the title is not on show.
    for mark in marks.iter().filter(|m| m.start < letters.len()) {
        let end = mark.end.min(letters.len());
        parts.push(part(at..mark.start, false));
        parts.push(part(mark.start..end, true));
        at = end;
    }
    parts.push(part(at..letters.len(), false));
    parts.retain(|p| !p.text.is_empty());
    parts
}

impl App {
    pub(super) fn wire_palette(&self, window: &MainWindow) {
        let ui = window.global::<PaletteUi<'_>>();
        ui.set_rows(ModelRc::from(self.state.borrow().palette.rows.clone()));
        on!(self, ui, on_called, |a| a.open_palette());
        on!(self, ui, on_closed, |a| a.close_palette());
        on!(self, ui, on_searched, |a, text| {
            {
                let palette = &mut a.state.borrow_mut().palette;
                palette.search = text.trim().to_owned();
                palette.acts.clear();
            }
            a.refresh_palette();
        });
        on!(self, ui, on_picked, |a, i| {
            let act = {
                let s = a.state.borrow();
                let i = usize::try_from(i).ok();
                i.and_then(|i| s.palette.acts.get(i)).cloned()
            };
            a.close_palette();
            a.act(act.unwrap_or(Act::Nothing));
        });
    }

    pub fn open_palette(&self) {
        self.close_card_menu();
        {
            let palette = &mut self.state.borrow_mut().palette;
            palette.open = true;
            palette.search.clear();
            palette.acts.clear();
        }
        self.refresh_palette();
        if let Some(window) = self.window.upgrade() {
            let ui = window.global::<PaletteUi<'_>>();
            ui.set_search("".into());
            ui.set_open(true);
        }
    }

    fn close_palette(&self) {
        {
            let palette = &mut self.state.borrow_mut().palette;
            palette.open = false;
            palette.marks.clear();
        }
        if let Some(window) = self.window.upgrade() {
            window.global::<PaletteUi<'_>>().set_open(false);
        }
    }

    /// Searches again. What is chosen stays chosen when the engine tells something new.
    pub(super) fn refresh_palette(&self) {
        let (true, Some(window)) = (self.state.borrow().palette.open, self.window.upgrade()) else {
            return;
        };
        let mut index = self.palette_index(&window);
        let ui = window.global::<PaletteUi<'_>>();
        let scale = window.window().scale_factor();
        let mut state = self.state.borrow_mut();
        let palette = &mut state.palette;
        let found: Vec<(Entry, Vec<Range<usize>>)> = if palette.search.is_empty() {
            index.retain(|entry| entry.group.is_some());
            index.into_iter().map(|entry| (entry, vec![])).collect()
        } else {
            let hits = find::ranked(
                &palette.search,
                index
                    .iter()
                    .map(|e| (e.text.as_str(), e.title.chars().count())),
            );
            let hits = hits.into_iter().take(MOST);
            hits.map(|(i, hit)| (index[i].clone(), hit.marks)).collect()
        };

        let mut group = "";
        let mut groups = 0;
        let mut rows = Vec::with_capacity(found.len());
        for (entry, marks) in &found {
            let own = entry.group.filter(|_| palette.search.is_empty());
            let begins = own.is_some_and(|own| own != group);
            group = own.unwrap_or(group);
            groups += i32::from(begins);
            let mark = entry.mark.map(|row| {
                let known = palette.marks.iter().find(|(r, _)| *r == row);
                known.map(|(_, image)| image.clone()).unwrap_or_else(|| {
                    let px = |v: f32| (v * scale).round() as usize;
                    let image = scene::mark(&row, px(MARK.0), px(MARK.1), PLATE);
                    palette.marks.push((row, image.clone()));
                    image
                })
            });
            rows.push(PaletteRow {
                group: if begins { group.into() } else { "".into() },
                groups,
                parts: ModelRc::new(VecModel::from(parts(&entry.title, marks))),
                title: entry.title.as_str().into(),
                sub: entry.sub.as_str().into(),
                kind: entry.kind.into(),
                icon: entry.icon.clone(),
                keys: entry.keys.as_str().into(),
                has_mark: mark.is_some(),
                mark: mark.unwrap_or_default(),
            });
        }
        let acts: Vec<Act> = found.into_iter().map(|(entry, _)| entry.act).collect();
        let chosen = usize::try_from(ui.get_current()).ok();
        let chosen = chosen.and_then(|i| palette.acts.get(i));
        let chosen = chosen.and_then(|act| acts.iter().position(|a| a == act));
        palette.acts = acts;
        let model = palette.rows.clone();
        drop(state);
        sync_model(&model, rows);
        ui.set_current(chosen.unwrap_or(0) as i32);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_is_cut_at_its_marks() {
        let cut = |title, marks: &[Range<usize>]| -> Vec<(String, String, bool)> {
            let parts = parts(title, marks).into_iter();
            parts
                .map(|p| (p.text.into(), p.rest.into(), p.marked))
                .collect()
        };
        let of = |text: &str, rest: &str, marked| (text.to_owned(), rest.to_owned(), marked);
        assert_eq!(cut("été", &[]), [of("été", "été", false)]);
        assert_eq!(
            // The last one goes on behind the title, and one lies wholly there.
            cut("cargo tést", &[0..5, 7..14, 20..22]),
            [
                of("cargo", "cargo tést", true),
                of(" t", " tést", false),
                of("ést", "ést", true),
            ]
        );
        let long = format!("{}{}", "a".repeat(50), "found");
        assert_eq!(
            cut(&long, &[50..53, 53..55]),
            [
                of("…aaaaaaaaaaaa", "…aaaaaaaaaaaafound", false),
                of("fou", "found", true),
                of("nd", "nd", true),
            ]
        );
    }
}
