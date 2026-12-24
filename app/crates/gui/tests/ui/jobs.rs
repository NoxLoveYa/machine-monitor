//! The page with every job.

use std::time::Instant;

use gui::{JobsUi, Screen};
use slint::{ComponentHandle, Model, platform::Key};

use crate::support::{
    Ctx, choose, click, press, press_text, render, samples, settle,
    spoken::{
        AccessibleRole::{Button, List, ListItem, RadioButton, TextInput},
        focused, spoken,
    },
    wheel,
};

fn page(count: usize) -> Ctx {
    let c = Ctx::with(samples::many(count));
    c.app.go(Screen::Jobs);
    settle();
    c
}

#[test]
fn the_states_filter_and_count() {
    let c = page(200);
    assert_eq!(c.app.listed(), Some(200));
    c.click_on(RadioButton, "Running 7");
    assert_eq!(c.app.listed(), Some(7));
    c.click_on(RadioButton, "Failed ");
    let ui = c.window.global::<JobsUi<'_>>();
    let rows: Vec<_> = ui.get_rows().iter().collect();
    assert!(
        rows.len() > 3 && rows.iter().all(|r| r.words.starts_with("Failed")),
        "{rows:#?}"
    );
    c.click_on(RadioButton, "All 200");
    assert_eq!(c.app.listed(), Some(200));
}

#[test]
fn a_project_and_a_search_narrow_the_list() {
    let c = page(200);
    c.click_on(Button, "All projects");
    press(&c, &[Key::DownArrow, Key::Return]);
    let ui = c.window.global::<JobsUi<'_>>();
    assert_eq!(ui.get_project(), "Workspace");
    let of_project = c.app.listed().unwrap();
    assert!((1..200).contains(&of_project), "{of_project}");
    c.click_on(TextInput, "Search jobs");
    press_text(&c, "API-server retry");
    assert_eq!(c.app.listed(), Some(1), "{}", ui.get_sub());
    assert_eq!(ui.get_sub(), "1 of 200 jobs, running ones first");
    press_text(&c, "zzz");
    assert_eq!(c.app.listed(), Some(0));
    c.click_on(Button, "Show all jobs");
    assert_eq!(c.app.listed(), Some(200));
    assert_eq!(ui.get_search(), "");
    assert!(
        focused(&c.window).starts_with("Ghidra, sample-app"),
        "{}",
        focused(&c.window)
    );
}

#[test]
fn two_hundred_jobs_only_make_the_lines_in_view() {
    let c = page(200);
    let lines = || {
        spoken(&c.window)
            .iter()
            .filter(|s| s.role == ListItem)
            .count()
    };
    render();
    assert!((8..16).contains(&lines()), "{}", lines());
    let list = c.named(List, "Jobs").middle().0;
    wheel(&c, (list, 400.0), -4000.0);
    render();
    assert!((8..16).contains(&lines()), "{}", lines());
    // The pictures of the lines were drawn when the page opened: a scroll draws text and copies them. In a debug build
    // on a busy machine this leaves room for far more than it takes.
    let start = Instant::now();
    for _ in 0..10 {
        wheel(&c, (list, 400.0), 58.0);
        render();
    }
    assert!(start.elapsed().as_millis() < 5000, "{:?}", start.elapsed());
}

#[test]
fn the_arrows_walk_the_list_and_take_it_along() {
    let c = page(200);
    press(&c, &[Key::Tab]);
    let place = || c.window.global::<JobsUi<'_>>().get_place();
    c.window.global::<JobsUi<'_>>().set_called(0);
    settle();
    let titles: Vec<_> = {
        let rows = c.window.global::<JobsUi<'_>>().get_rows();
        rows.iter().map(|r| r.title.to_string()).collect()
    };
    for title in &titles[1..30] {
        press(&c, &[Key::DownArrow]);
        render();
        let now = focused(&c.window);
        assert!(now.starts_with(title.as_str()), "{now} is not {title}");
    }
    assert!(place() < -800.0, "{}", place());
    press(&c, &[Key::End]);
    render();
    assert!(focused(&c.window).starts_with(titles[199].as_str()));
    press(&c, &[Key::Return]);
    assert_eq!(c.screen(), Screen::Job);
    press(&c, &[Key::Escape]);
    render();
    settle();
    assert_eq!(c.screen(), Screen::Jobs);
    assert!(
        focused(&c.window).starts_with(titles[199].as_str()),
        "back where it was"
    );
}

#[test]
fn the_line_with_the_focus_stays_the_same_job() {
    let c = page(60);
    c.window.global::<JobsUi<'_>>().set_called(3);
    settle();
    let before = focused(&c.window);
    let mut view = samples::many(60);
    view.jobs.remove(0);
    c.show(view);
    let ui = c.window.global::<JobsUi<'_>>();
    let stop = ui.get_rows().row_data(ui.get_stop() as usize).unwrap();
    assert!(
        before.starts_with(stop.title.as_str()),
        "{before}: {}",
        stop.title
    );
}

#[test]
fn a_line_has_the_menu_of_its_job() {
    let c = page(41);
    c.click_on(TextInput, "Search jobs");
    press_text(&c, "--ci");
    let at = c.named(ListItem, "npm test -- --ci").middle();
    crate::support::right_click(&c, at);
    c.answer();
    choose(&c, "Copy command");
    assert_eq!(
        crate::support::clipboard(),
        "npm test -- --ci --reporter dot --shard 2/4"
    );
    click(&c, at);
    assert_eq!(c.screen(), Screen::Job);
}
