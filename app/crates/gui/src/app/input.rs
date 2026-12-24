//! What the window hears from the OS and Slint does not pass on: whether it is in front, the theme of Windows, and keys
//! by their place on the keyboard, for the recorder on the settings page.

use slint::winit_030::winit::{
    event::{ElementState, WindowEvent},
    platform::scancode::PhysicalKeyExtScancode,
    window::Theme,
};

use platform::hotkey::Modifiers;

use super::App;

#[derive(Default)]
pub(crate) struct InputState {
    /// What is held down now.
    pub held: Modifiers,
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
                self.key_event(scancode, down, event.repeat)
            }
            _ => false,
        }
    }

    /// A key goes down or up; `scancode` is that of Windows, with `0xE0` before the ones of the extended keys. True:
    /// it was for the recorder. `repeat` is the word of winit, which also says it of the release of a key whose press
    /// never came.
    pub fn key_event(&self, scancode: u32, down: bool, repeat: bool) -> bool {
        let is_modifier = {
            let held = &mut self.state.borrow_mut().input.held;
            modifier(held, scancode).map(|on| *on = down).is_some()
        };
        if !self.is_recording() {
            return false;
        }
        // A key that is held is one press.
        if !(down && repeat) {
            self.recorded(scancode, down && !is_modifier);
        }
        true
    }
}
