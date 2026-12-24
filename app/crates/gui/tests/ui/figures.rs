//! The figures: the words of the engine as sentences for a person.

use gui::{FigureBlock, FiguresUi, Screen, SettingsUi};
use slint::{
    ComponentHandle, Model, ModelRc, Rgb8Pixel,
    platform::Key::{Escape, PageDown, Tab},
};

use crate::support::{
    Ctx, press, render, resize, samples, settle,
    spoken::{
        AccessibleRole::{Region, Text},
        focused,
    },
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
    let parts = [
        ui.get_split(),
        ui.get_beside(),
        ui.get_left(),
        ui.get_right(),
    ];
    let all = parts.iter().flat_map(blocks);
    let all: Vec<String> = all.map(|b| b.1).collect();
    assert_eq!(
        all,
        [
            "Workstation ran 9 of 71 jobs, the other machines 62",
            "51 of 71 jobs ran on the machine their kind prefers",
            "6m lost when a machine or its connection failed",
            "No machine is idle now while jobs wait",
            "Jobs waited 1h 47m in all",
            "9 jobs ran on Workstation",
            "14m went into runs that came to nothing",
            "No branch had more than 3 in a day",
        ]
    );
    assert_eq!(blocks(&parts[3])[1].2, 0, "the sentence says it all");
    // What only the author of the engine reads is in none of them.
    for block in parts.iter().flat_map(ModelRc::iter) {
        for line in block.lines.iter() {
            for jargon in ["p90", "n=", "fallback", "build-box"] {
                assert!(!line.value.contains(jargon), "{}", line.value);
            }
        }
    }
}

#[test]
fn the_split_is_drawn_and_said_for_one_to_six_machines() {
    let c = on_figures();
    let ui = c.window.global::<FiguresUi<'_>>();
    for (width, height) in [(1100, 720), (760, 520)] {
        resize(width, height);
        for count in 1..=6 {
            c.show(samples::split(count));
            let block = ui.get_split().row_data(0).unwrap();
            assert_eq!(block.tallies.row_count(), count + 1, "and on no machine");
            // A row of keys has the width of its column, and a machine without a job has none.
            let column = if width == 1100 { 478 } else { 696 };
            for tally in block.tallies.iter() {
                assert_eq!(tally.any, tally.value != "No job", "{}", tally.name);
                assert_eq!(tally.keys.size().width, column);
            }
            // One text for a machine, with what its keys say.
            let said = c.named(Text, "Build Box, ").name;
            let jobs = if count == 1 {
                "95 jobs, 100 %"
            } else {
                "32 jobs, 45 %"
            };
            assert_eq!(said, format!("Build Box, {jobs}, 1h 51m busy"));
        }
    }
    let said = c.named(Text, "Workstation, ").name;
    assert_eq!(
        said,
        "Workstation, 9 jobs, 13 %, 32m busy, 7 as a fallback, 2 asked for there"
    );
    resize(760, 1000);
    settle();
    let [left, _, right, _] = c.named(Text, "The old laptop").place;
    assert!(left >= 32.0 && right <= 728.0, "a long name stays inside");
}

#[test]
fn an_empty_journal_says_so() {
    let c = Ctx::with(samples::no_jobs());
    c.app.go(Screen::Figures);
    settle();
    let split = c.window.global::<FiguresUi<'_>>().get_split();
    let block = split.row_data(0).unwrap();
    assert_eq!(block.sentence, "No job recorded yet");
    assert!(!block.caption.contains("key"), "{}", block.caption);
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
