//! A window with nothing to tell rests: no timer of the light, no picture drawn again.

use gui::{Screen, protocol::Request};
use slint::platform::software_renderer::PremultipliedRgbaColor;

use crate::support::{Ctx, HEIGHT, WIDTH, advance, redraw_into, samples, settle};

/// How many pictures were drawn in `seconds`, asked 20 times a second.
fn drawn(seconds: u64) -> usize {
    let mut pixels = vec![PremultipliedRgbaColor::default(); (WIDTH * HEIGHT) as usize];
    redraw_into(&mut pixels);
    let mut count = 0;
    for _ in 0..seconds * 20 {
        advance(50);
        slint::platform::update_timers_and_animations();
        count += usize::from(redraw_into(&mut pixels));
    }
    count
}

#[test]
fn the_light_moves_only_while_something_runs_and_somebody_looks() {
    let c = Ctx::with(samples::busy());
    assert!(c.app.is_moving());
    assert!(drawn(2) > 10, "it moves");

    c.told();
    c.app.set_window_visible(false);
    assert!(!c.app.is_moving());
    assert_eq!(c.told(), [Request::Visible { on: false }]);
    // What comes while nobody looks is not drawn, and is there when somebody does.
    settle();
    c.show(samples::quiet());
    assert_eq!(drawn(60), 0, "hidden");
    c.app.set_window_visible(true);
    settle();
    assert_eq!(c.title(), "All quiet.");

    c.show(samples::busy());
    c.host.reduced_motion.set(true);
    c.app.refresh_reduced_motion();
    assert!(!c.app.is_moving(), "no motion is asked for");
}

#[test]
fn the_new_pages_rest() {
    let c = Ctx::with(samples::calm());
    for screen in [Screen::Alerts, Screen::Figures, Screen::Settings] {
        c.app.go(screen);
        settle();
        assert!(!c.app.is_moving());
        // The ages are looked at again once in a minute.
        let count = drawn(60);
        assert!(count <= 1, "{screen:?}: {count} pictures in a minute");
    }
}

#[test]
fn an_idle_window_draws_nothing_but_its_ages() {
    let c = Ctx::with(samples::quiet());
    assert!(!c.app.is_moving());
    settle();
    // "8m ago" becomes "9m ago" once in a minute, on each of two cards.
    let count = drawn(60);
    assert!(count <= 4, "{count} pictures in a minute");
}
