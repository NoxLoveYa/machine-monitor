//! The registered global key, owned by the shell thread. Requests and answers travel as plain numbers in a
//! window message, so no pointer crosses it.

use std::io;

use windows_sys::Win32::{
    Foundation::{ERROR_HOTKEY_ALREADY_REGISTERED, HWND, LPARAM, LRESULT, WPARAM},
    UI::Input::KeyboardAndMouse::{
        MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, MOD_WIN, RegisterHotKey, UnregisterHotKey,
    },
};

use crate::hotkey::{Hotkey, HotkeyError, Modifiers};

pub(super) enum Request {
    Set(Option<Hotkey>),
    Suspend,
    Resume,
}

impl Request {
    pub fn encode(&self) -> (WPARAM, LPARAM) {
        match self {
            Self::Set(None) => (0, 0),
            Self::Set(Some(key)) => {
                let m = key.modifiers();
                let bits = u32::from(m.ctrl)
                    | u32::from(m.alt) << 1
                    | u32::from(m.shift) << 2
                    | u32::from(m.win) << 3;
                (0, (bits << 16 | u32::from(key.vk())) as LPARAM)
            }
            Self::Suspend => (1, 0),
            Self::Resume => (2, 0),
        }
    }

    fn decode(op: WPARAM, key: LPARAM) -> Option<Self> {
        match op {
            0 => {
                let bits = (key as u32) >> 16;
                let mods = Modifiers {
                    ctrl: bits & 1 != 0,
                    alt: bits & 2 != 0,
                    shift: bits & 4 != 0,
                    win: bits & 8 != 0,
                };
                Some(Self::Set(Hotkey::from_press(key as u16, mods)))
            }
            1 => Some(Self::Suspend),
            2 => Some(Self::Resume),
            _ => None,
        }
    }
}

const OK: LRESULT = 1;
const TAKEN: LRESULT = 2;
const RESERVED: LRESULT = 3;
const NOT_ALLOWED: LRESULT = 4;
/// Added to a Win32 error code.
const OS: LRESULT = 0x1_0000;

fn encode_answer(result: Result<(), HotkeyError>) -> LRESULT {
    match result {
        Ok(()) => OK,
        Err(HotkeyError::Taken) => TAKEN,
        Err(HotkeyError::Reserved) => RESERVED,
        Err(HotkeyError::NotAllowed) => NOT_ALLOWED,
        Err(HotkeyError::Os(e)) => OS + e.raw_os_error().unwrap_or(0) as LRESULT,
    }
}

pub(super) fn decode_answer(answer: LRESULT) -> Result<(), HotkeyError> {
    match answer {
        OK => Ok(()),
        TAKEN => Err(HotkeyError::Taken),
        RESERVED => Err(HotkeyError::Reserved),
        NOT_ALLOWED => Err(HotkeyError::NotAllowed),
        code if code >= OS => Err(HotkeyError::Os(io::Error::from_raw_os_error(
            (code - OS) as i32,
        ))),
        _ => Err(HotkeyError::Os(io::Error::other(
            "the shell thread is gone",
        ))),
    }
}

pub(super) struct Hotkeys {
    window: HWND,
    /// The key and the id it is (or, suspended, was) registered under.
    current: Option<(Hotkey, i32)>,
    suspended: bool,
}

impl Hotkeys {
    pub fn new(window: HWND) -> Self {
        Self {
            window,
            current: None,
            suspended: false,
        }
    }

    pub fn handle(&mut self, op: WPARAM, key: LPARAM) -> LRESULT {
        match Request::decode(op, key) {
            Some(Request::Set(key)) => encode_answer(self.set(key)),
            Some(Request::Suspend) => {
                self.suspend();
                OK
            }
            Some(Request::Resume) => encode_answer(self.resume()),
            None => 0,
        }
    }

    fn set(&mut self, key: Option<Hotkey>) -> Result<(), HotkeyError> {
        let Some(key) = key else {
            self.suspend();
            self.current = None;
            self.suspended = false;
            return Ok(());
        };
        key.check()?;
        if !self.suspended && self.current.is_some_and(|(current, _)| current == key) {
            return Ok(());
        }
        // Two ids in turn: the new key is registered while the old one is still held.
        let id = match self.current {
            Some((_, 1)) => 2,
            _ => 1,
        };
        self.register(id, key)?;
        self.suspend();
        self.current = Some((key, id));
        self.suspended = false;
        Ok(())
    }

    fn suspend(&mut self) {
        if !self.suspended
            && let Some((_, id)) = self.current
        {
            // SAFETY: our window and an id this thread registered.
            if unsafe { UnregisterHotKey(self.window, id) } == 0 {
                log::warn!("cannot free the global key: {}", io::Error::last_os_error());
            }
        }
        self.suspended = true;
    }

    fn resume(&mut self) -> Result<(), HotkeyError> {
        if self.suspended
            && let Some((key, id)) = self.current
        {
            self.register(id, key)?;
        }
        self.suspended = false;
        Ok(())
    }

    fn register(&self, id: i32, key: Hotkey) -> Result<(), HotkeyError> {
        let m = key.modifiers();
        let mut flags = MOD_NOREPEAT;
        for (on, flag) in [
            (m.ctrl, MOD_CONTROL),
            (m.alt, MOD_ALT),
            (m.shift, MOD_SHIFT),
            (m.win, MOD_WIN),
        ] {
            if on {
                flags |= flag;
            }
        }
        // SAFETY: our window, on its thread, with plain values.
        if unsafe { RegisterHotKey(self.window, id, flags, u32::from(key.vk())) } != 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        Err(classify(
            m.win,
            error.raw_os_error() == Some(ERROR_HOTKEY_ALREADY_REGISTERED as i32),
            error,
        ))
    }
}

/// Windows answers "already registered" for its own Win shortcuts and for another program's keys alike; the
/// Windows key is reserved for the system, so a refused Win combination is Windows'.
fn classify(win: bool, already_registered: bool, error: io::Error) -> HotkeyError {
    match (already_registered, win) {
        (true, true) => HotkeyError::Reserved,
        (true, false) => HotkeyError::Taken,
        (false, _) => HotkeyError::Os(error),
    }
}

impl Drop for Hotkeys {
    fn drop(&mut self) {
        self.suspend();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_and_answers_survive_the_message() {
        let key: Hotkey = "Ctrl+Shift+Win+F24".parse().unwrap();
        let (op, value) = Request::Set(Some(key)).encode();
        assert!(matches!(Request::decode(op, value), Some(Request::Set(Some(k))) if k == key));
        let (op, value) = Request::Set(None).encode();
        assert!(matches!(
            Request::decode(op, value),
            Some(Request::Set(None))
        ));
        assert!(decode_answer(encode_answer(Ok(()))).is_ok());
        let os = HotkeyError::Os(io::Error::from_raw_os_error(5));
        assert!(matches!(
            decode_answer(encode_answer(Err(os))),
            Err(HotkeyError::Os(e)) if e.raw_os_error() == Some(5)
        ));
        assert!(decode_answer(0).is_err(), "no window is not success");
    }

    #[test]
    fn a_refusal_is_sorted_by_who_holds_the_key() {
        let error = || io::Error::other("x");
        assert!(matches!(classify(false, true, error()), HotkeyError::Taken));
        assert!(matches!(
            classify(true, true, error()),
            HotkeyError::Reserved
        ));
        assert!(matches!(classify(true, false, error()), HotkeyError::Os(_)));
    }
}
