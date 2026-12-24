//! The app by keys alone: what has the focus can always be seen, and it is never lost.

use gui::{FocusMode, Screen};
use slint::{
    ComponentHandle,
    platform::Key::{
        self, Backtab as Back, DownArrow as Down, End, Escape, LeftArrow as Left, Return as Enter,
        RightArrow as Right, Tab,
    },
};

use crate::support::{Ctx, press, press_text, render, resize, samples, settle, spoken::focused};

/// Presses keys and looks for the focus after each.
struct Walk<'a> {
    c: &'a Ctx,
}

impl<'a> Walk<'a> {
    /// With reduced motion, so that two pictures differ only where something happened.
    fn new(c: &'a Ctx) -> Self {
        c.host.reduced_motion.set(true);
        c.app.refresh_reduced_motion();
        settle();
        Self { c }
    }

    /// Presses `keys`; the control with that name has the focus then.
    fn press(&self, keys: &[Key], name: &str) {
        for (i, key) in keys.iter().enumerate() {
            press(self.c, &[*key]);
            render();
            settle();
            assert!(
                self.focus_shows(),
                "no focus on {:?} after key {i} on the way to {name}, {:?} has it",
                self.c.screen(),
                focused(&self.c.window)
            );
        }
        let now = focused(&self.c.window);
        assert!(now.starts_with(name), "{now:?} has the focus, not {name}");
    }

    /// Whether the picture has something that is only there while the keys move the focus.
    fn focus_shows(&self) -> bool {
        let mode = self.c.window.global::<FocusMode<'_>>();
        if mode.get_typing() {
            return true;
        }
        let picture = |keys: bool| {
            mode.set_keyboard(keys);
            settle();
            render()
        };
        assert!(mode.get_keyboard(), "a key moved the focus last");
        let without = picture(false);
        picture(true).as_bytes() != without.as_bytes()
    }
}

#[test]
fn a_job_is_chosen_opened_and_left_with_the_keys() {
    let c = Ctx::with(samples::busy());
    let w = Walk::new(&c);
    w.press(&[Right], "cargo test api-server. ");
    w.press(&[Enter], "cargo test api-server. ");
    assert_eq!(c.title(), "cargo test api-server");
    c.answer();
    w.press(&[Enter], "");
    assert_eq!(c.screen(), Screen::Job);
    w.press(&[Tab], "");
    w.press(&[Escape], "cargo test api-server. ");
    assert_eq!(c.screen(), Screen::Now);
    w.press(&[Escape], "cargo test api-server. ");
    assert_eq!(c.title(), "7 running, 3 waiting.");
    // The end of the strip leads to all jobs.
    w.press(&[End], "All jobs. ");
    w.press(&[Enter], "");
    assert_eq!(c.screen(), Screen::Jobs);
}

#[test]
fn a_machine_is_reached_with_the_keys() {
    let c = Ctx::with(samples::busy());
    let w = Walk::new(&c);
    // The bar comes after the page: its machines open a menu.
    w.press(&[Tab], "Further in the strip");
    w.press(&[Tab], "Now");
    w.press(&[Tab], "Jobs");
    w.press(&[Tab], "Figures");
    w.press(&[Tab], "All machines");
    w.press(&[Enter, Down, Down, Enter], "Build Box");
    assert_eq!(c.title(), "Build Box");
    // And the machines of the stage themselves, around the other way.
    w.press(&[Escape], "");
    assert_eq!(c.title(), "7 running, 3 waiting.");
}

#[test]
fn jobs_are_found_with_the_keys() {
    let c = Ctx::with(samples::many(200));
    c.app.go(Screen::Jobs);
    settle();
    let w = Walk::new(&c);
    w.press(&[Down], "cargo build. ");
    w.press(&[Back], "All projects");
    w.press(&[Back], "All 200");
    w.press(&[Right, Enter], "Running 7");
    assert_eq!(c.app.listed(), Some(7));
    w.press(&[Left, Back], "Search jobs");
    press_text(&c, "turntable");
    w.press(&[Tab, Tab, Tab], "render turntable. ");
    w.press(&[Enter], "");
    assert_eq!(c.screen(), Screen::Job);
    w.press(&[Escape], "render turntable. ");
}

#[test]
fn tab_goes_around_every_screen_at_the_smallest_size() {
    let c = Ctx::with(samples::busy());
    resize(760, 520);
    let w = Walk::new(&c);
    for go in 0..8 {
        match go {
            0 => {}
            1 => c.app.show_machine("build-box"),
            2 => c.app.go(Screen::Jobs),
            3 => c.app.go(Screen::Alerts),
            4 => c.app.go(Screen::Figures),
            5 => c.app.go(Screen::Settings),
            6 => c.app.go(Screen::Licences),
            _ => {
                c.app.open_page(samples::TESTS_FAILED);
                c.answer();
            }
        }
        settle();
        for _ in 0..22 {
            w.press(&[Tab], "");
        }
    }
}
