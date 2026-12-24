//! The two timers of the window: the light of the running jobs, which stops with them, and the clock that rewrites ages.

use std::time::Duration;

use slint::TimerMode;

use super::{App, Focus};
use crate::{Screen, protocol::JobState};

/// The light creeps: more frames than this would show nothing more.
pub(crate) const TICK: Duration = Duration::from_millis(66);
/// After a pause (a menu that held the event loop) the light goes on where it was instead of jumping.
const LONGEST: Duration = Duration::from_millis(200);

/// Seconds matter on one job; on cards and lists they are minutes.
const FINE: Duration = Duration::from_secs(1);
const COARSE: Duration = Duration::from_secs(15);

impl App {
    /// A steady clock; tests have their own.
    pub(super) fn now(&self) -> Duration {
        Duration::from_millis(self.host.monotonic_ms())
    }

    /// False while everything rests: the window is out of sight, a dialog lies over it, or the OS asks for no motion.
    fn may_move(&self) -> bool {
        let s = self.state.borrow();
        s.window_visible && !s.shell.veiled && !s.shell.reduced_motion
    }

    /// Starts or stops the light. Call it when something begins or ends to move.
    pub(crate) fn update_motion(&self) {
        if !(self.may_move() && self.stage_moves()) {
            self.motion_timer.stop();
            return;
        }
        if self.motion_timer.running() {
            return;
        }
        self.last_tick.set(self.now());
        let weak = self.me.clone();
        self.motion_timer.start(TimerMode::Repeated, TICK, move || {
            if let Some(app) = weak.upgrade() {
                app.tick();
            }
        });
    }

    fn tick(&self) {
        let now = self.now();
        let passed = now.saturating_sub(self.last_tick.replace(now));
        self.moved.set(self.moved.get() + passed.min(LONGEST));
        self.draw_rows();
    }

    /// Nothing runs and nothing is on screen that ages: no clock.
    pub(super) fn update_clock(&self) {
        let pace = {
            let s = self.state.borrow();
            let shown = match (s.screen, &s.focus, &s.page) {
                (Screen::Job, _, Some((id, _))) | (Screen::Now, Focus::Job(id), _) => s.job(id),
                _ => None,
            };
            let lives =
                shown.is_some_and(|job| matches!(job.state, JobState::Running | JobState::Waiting));
            match (s.window_visible && s.view.is_some(), lives) {
                (false, _) => None,
                (true, true) => Some(FINE),
                (true, false) => Some(COARSE),
            }
        };
        let Some(pace) = pace else {
            self.clock_timer.stop();
            return;
        };
        if self.clock_timer.running() && self.clock_timer.interval() == pace {
            return;
        }
        let weak = self.me.clone();
        self.clock_timer.start(TimerMode::Repeated, pace, move || {
            if let Some(app) = weak.upgrade() {
                app.refresh();
            }
        });
    }

    /// For tests: the light moves.
    #[doc(hidden)]
    pub fn is_moving(&self) -> bool {
        self.motion_timer.running()
    }
}
