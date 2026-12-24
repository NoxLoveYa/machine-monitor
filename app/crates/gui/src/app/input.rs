//! What the window hears from the OS and Slint does not pass on: whether it is in front, the theme of Windows, and keys
//! by their place on the keyboard, for the recorder on the settings page.

use slint::winit_030::{
    WinitWindowAccessor,
    winit::{
        event::{ElementState, WindowEvent},
        platform::scancode::PhysicalKeyExtScancode,
        window::Theme,
    },
};

use platform::hotkey::Modifiers;

use super::App;

#[derive(Default)]
pub(crate) struct InputState {
    /// What is held down now.
    pub held: Modifiers,
    /// The theme of Windows was asked for once: later it tells of a change by itself.
    asked: bool,
}

/// The modifier of a scan code.
fn modifier(held: &mut Modifiers, scancode: u32) -> Option<&mut bool> {
    match scancode {
        0x1D | 0xE01D => Some(&mut held.ctrl),
        0x38 | 0xE038 => Some(&mut held.alt),
        0x2A | 0x36 => Some(&mut held.shift),
        0xE05B | 0xE05C => Some(&mut held.win),
        _ => None,
    }
}

impl App {
    /// Every event of the window comes here before Slint sees it. True: it was for the recorder, and Slint must not
    /// see it (`EventResult::PreventDefault`).
    pub fn window_event(&self, event: &WindowEvent) -> bool {
        self.ask_theme();
        match event {
            WindowEvent::Focused(on) => {
                self.set_in_front(*on);
                if !on {
                    // Nobody tells of a key that goes up elsewhere.
                    self.state.borrow_mut().input.held = Modifiers::default();
                    self.cancel_record();
                }
                false
            }
            WindowEvent::ThemeChanged(theme) => {
                self.set_system_dark(*theme == Theme::Dark);
                false
            }
            WindowEvent::KeyboardInput { event, .. } => {
                let Some(scancode) = event.physical_key.to_scancode() else {
                    return self.is_recording();
                };
                let down = event.state == ElementState::Pressed;
                // A key that is held is one press.
                (event.repeat && self.is_recording()) || self.key_event(scancode, down)
            }
            _ => false,
        }
    }

    /// A key goes down or up; `scancode` is that of Windows, with `0xE0` before the ones of the extended keys. True:
    /// it was for the recorder.
    pub fn key_event(&self, scancode: u32, down: bool) -> bool {
        let is_modifier = {
            let held = &mut self.state.borrow_mut().input.held;
            modifier(held, scancode).map(|on| *on = down).is_some()
        };
        if !self.is_recording() {
            return false;
        }
        self.recorded(scancode, down && !is_modifier);
        true
    }

    /// Once, when the window is there. `--light` stays light until Windows changes.
    fn ask_theme(&self) {
        if std::mem::replace(&mut self.state.borrow_mut().input.asked, true) {
            return;
        }
        if let Some(window) = self.window.upgrade() {
            use slint::ComponentHandle;
            let theme = window.window().with_winit_window(|w| w.theme()).flatten();
            if theme == Some(Theme::Light) {
                self.set_system_dark(false);
            }
        }
    }
}
