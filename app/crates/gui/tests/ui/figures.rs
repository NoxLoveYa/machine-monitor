//! The figures: the words of the engine as sentences for a person.

use gui::{FigureBlock, FiguresUi, Screen, SettingsUi};
use slint::{
    ComponentHandle, Model, ModelRc, Rgb8Pixel,
    platform::Key::{Escape, PageDown, Tab},
};

use crate::support::{
    Ctx, press, render, resize, samples, settle,
    spoken::{AccessibleRole::Region, focused},
};

fn blocks(rows: &ModelRc<FigureBlock>) -> Vec<(String, String, usize)> {
    let of = |b: FigureBlock| (b.title.into(), b.sentence.into(), b.lines.row_count());
    rows.iter().map(of).collect()
}

fn on_figures() -> Ctx {
    let c = Ctx::with(samples::busy());
    c.app.go(Screen::Figures);
    settle();
    c
}

#[test]
fn a_figure_is_a_sentence_and_the_lines_behind_it() {
    let c = on_figures();
    let ui = c.window.global::<FiguresUi<'_>>();
    let (left, right) = (blocks(&ui.get_left()), blocks(&ui.get_right()));
    let all: Vec<&str> = left.iter().chain(&right).map(|b| b.1.as_str()).collect();
    assert_eq!(
        all,
        [
            "No machine is idle now while jobs wait",
            "Jobs waited 49m in all",
            "4 jobs ran on Workstation",
            "14m went into runs that came to nothing",
            "No branch had more than 3 in a day",
        ]
    );
    assert_eq!(right[1].2, 0, "the sentence says it all");
    // What only the author of the engine reads is in none of them.
    let rows = [ui.get_left(), ui.get_right()];
    for block in rows.iter().flat_map(ModelRc::iter) {
        for line in block.lines.iter() {
            for jargon in ["p90", "n=", "fallback", "build-box"] {
                assert!(!line.value.contains(jargon), "{}", line.value);
            }
        }
    }
}

#[test]
fn a_figure_of_a_newer_engine_is_shown_as_it_comes() {
    let mut view = samples::busy();
    view.figures.truncate(1);
    view.figures[0].id = "runs".into();
    view.figures[0].title = "Runs per class".into();
    view.figures[0].sentence = "12 gates, 31 checks".into();
    let c = Ctx::with(view);
    c.app.go(Screen::Figures);
    settle();
    let left = blocks(&c.window.global::<FiguresUi<'_>>().get_left());
    assert_eq!(
        (left[0].0.as_str(), left[0].1.as_str()),
        ("Runs per class", "12 gates, 31 checks")
    );
}

#[test]
fn figures_are_read_with_the_keys_alone() {
    let c = on_figures();
    resize(760, 520);
    settle();
    let ui = c.window.global::<FiguresUi<'_>>();
    assert_eq!(focused(&c.window), "Figures");
    press(&c, &[PageDown]);
    assert!(ui.get_place() < 0.0, "it scrolls");
    // The ring is on the head: not around the page, and not scrolled away.
    let [_, top, _, bottom] = c.named(Region, "Figures").place;
    assert!(top >= 52.0 && bottom < 132.0, "{top} to {bottom}");
    press(&c, &[Tab, Tab, Tab]);
    assert_eq!(focused(&c.window), "Figures", "its place in the bar");
    press(&c, &[Escape]);
    assert_eq!(c.screen(), Screen::Now);
}

/// The first row of the window under the head of the page that has something on it.
fn first_line(head: u32) -> u32 {
    let picture = render();
    let width = picture.width() as usize;
    // The frame of the window is at its edges.
    let empty = |row: &[Rgb8Pixel]| row[8..width - 8].iter().all(|p| *p == row[8]);
    let mut rows = picture.as_slice().chunks(width).skip(head as usize);
    head + u32::try_from(rows.position(|row| !empty(row)).unwrap()).unwrap()
}

#[test]
fn the_first_line_has_the_room_it_has_on_the_settings() {
    let c = on_figures();
    // The text of the licences is there from the first visit on.
    c.window.global::<SettingsUi<'_>>().invoke_open_licences();
    for (width, height, head) in [(1100, 720, 148), (760, 520, 132)] {
        resize(width, height);
        c.app.go(Screen::Settings);
        settle();
        let settings = first_line(head);
        for page in [Screen::Figures, Screen::Licences] {
            c.app.go(page);
            settle();
            assert_eq!(first_line(head), settings, "{page:?} {width}x{height}");
        }
    }
}
