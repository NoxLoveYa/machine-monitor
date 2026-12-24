//! A global key combination: modifiers and one virtual key.
//!
//! The stored text ([`Display`](fmt::Display) and [`FromStr`]) does not depend on the keyboard layout
//! (`Ctrl+Alt+M`, `F13`, `Oem102`); [`Hotkey::display_name`] is what the current layout prints on the key.
//! Registering it is [`crate::shell::Shell::set_hotkey`].

mod names;

use std::{fmt, io, str::FromStr};

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    MAPVK_VK_TO_CHAR, MAPVK_VSC_TO_VK_EX, MapVirtualKeyW,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Modifiers {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub win: bool,
}

/// One key with its modifiers. The key is never a modifier or a mouse button.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hotkey {
    mods: Modifiers,
    vk: u16,
}

/// Why a combination can not be used.
#[derive(Debug)]
pub enum HotkeyError {
    /// Another program registered it.
    Taken,
    /// Windows keeps it for itself.
    Reserved,
    /// It would break typing or editing.
    NotAllowed,
    Os(io::Error),
}

impl fmt::Display for HotkeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Taken => f.write_str("another program uses this key"),
            Self::Reserved => f.write_str("Windows keeps this key for itself"),
            Self::NotAllowed => {
                f.write_str("this key is needed for typing: add Ctrl, Alt or the Windows key")
            }
            Self::Os(e) => write!(f, "cannot register the key: {e}"),
        }
    }
}

impl std::error::Error for HotkeyError {}

/// The text is not a key combination.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError(String);

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?} is not a key combination", self.0)
    }
}

impl std::error::Error for ParseError {}

const VK_F4: u16 = 0x73;
const VK_F12: u16 = 0x7B;
const VK_TAB: u16 = 0x09;
const VK_ESC: u16 = 0x1B;
const VK_DELETE: u16 = 0x2E;

/// Mouse buttons, modifiers and the codes that stand for no real key.
fn is_key(vk: u16) -> bool {
    !matches!(vk, 0..=7 | 0x10..=0x12 | 0x5B | 0x5C | 0xA0..=0xA5 | 0xE5 | 0xE7 | 0xFF..)
}

/// Keys that type and edit nothing, so they may be used without Ctrl, Alt or Win.
fn allowed_alone(vk: u16) -> bool {
    // F1..F24, Pause, Scroll Lock, browser, volume, media and launch keys.
    matches!(vk, 0x70..=0x87 | 0x13 | 0x91 | 0xA6..=0xB7)
}

impl Hotkey {
    /// `Ctrl+Alt+M`.
    pub const DEFAULT: Self = Self {
        mods: Modifiers {
            ctrl: true,
            alt: true,
            shift: false,
            win: false,
        },
        vk: b'M' as u16,
    };

    /// From a key press, for the settings page's recorder: the virtual key and the modifiers held. `None` while
    /// only modifiers are down. See [`vk_from_scancode`] for toolkits that give no virtual key. Whether the
    /// result may be used is [`check`](Self::check).
    pub fn from_press(vk: u16, mods: Modifiers) -> Option<Self> {
        is_key(vk).then_some(Self { mods, vk })
    }

    pub fn modifiers(&self) -> Modifiers {
        self.mods
    }

    /// The Windows virtual key code.
    pub fn vk(&self) -> u16 {
        self.vk
    }

    /// The rules that need no registration: [`HotkeyError::NotAllowed`] and the known [`HotkeyError::Reserved`].
    pub fn check(&self) -> Result<(), HotkeyError> {
        let Modifiers {
            ctrl,
            alt,
            shift,
            win,
        } = self.mods;
        if !(ctrl || alt || win || allowed_alone(self.vk)) {
            return Err(HotkeyError::NotAllowed);
        }
        let reserved = match self.vk {
            // The debugger's key.
            VK_F12 => !(ctrl || alt || win),
            VK_DELETE => ctrl && alt,
            VK_TAB => alt && !win,
            VK_ESC => alt || ctrl,
            VK_F4 => alt && !ctrl && !win && !shift,
            // Win+L locks the session before any program sees it.
            0x4C => win && !ctrl && !alt && !shift,
            _ => false,
        };
        if reserved {
            return Err(HotkeyError::Reserved);
        }
        Ok(())
    }

    /// The combination as the current keyboard layout names it, for the screen. Only punctuation keys differ
    /// from the stored text: letters and digits are already the layout's.
    pub fn display_name(&self) -> String {
        let mut text = modifier_text(self.mods);
        let layout = if names::is_punctuation(self.vk) {
            // SAFETY: takes plain values. The high bit marks a dead key.
            let code =
                unsafe { MapVirtualKeyW(u32::from(self.vk), MAPVK_VK_TO_CHAR) } & 0x7FFF_FFFF;
            char::from_u32(code).filter(|c| !c.is_control() && !c.is_whitespace())
        } else {
            None
        };
        match layout {
            Some(c) => text.extend(c.to_uppercase()),
            None => text.push_str(&names::name(self.vk)),
        }
        text
    }
}

fn modifier_text(mods: Modifiers) -> String {
    [
        (mods.ctrl, "Ctrl+"),
        (mods.alt, "Alt+"),
        (mods.shift, "Shift+"),
        (mods.win, "Win+"),
    ]
    .iter()
    .filter(|(on, _)| *on)
    .map(|(_, text)| *text)
    .collect()
}

impl fmt::Display for Hotkey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}{}", modifier_text(self.mods), names::name(self.vk))
    }
}

impl FromStr for Hotkey {
    type Err = ParseError;

    fn from_str(text: &str) -> Result<Self, ParseError> {
        let error = || ParseError(text.to_owned());
        let mut mods = Modifiers::default();
        let mut parts = text.split('+').map(str::trim);
        let key = parts.next_back().ok_or_else(error)?;
        for part in parts {
            let flag = match part.to_ascii_lowercase().as_str() {
                "ctrl" | "control" => &mut mods.ctrl,
                "alt" => &mut mods.alt,
                "shift" => &mut mods.shift,
                "win" | "windows" => &mut mods.win,
                _ => return Err(error()),
            };
            if std::mem::replace(flag, true) {
                return Err(error());
            }
        }
        names::vk(key)
            .and_then(|vk| Self::from_press(vk, mods))
            .ok_or_else(error)
    }
}

impl Serialize for Hotkey {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Hotkey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer)?
            .parse()
            .map_err(serde::de::Error::custom)
    }
}

/// The virtual key of a physical key under the current layout, for a toolkit that gives scan codes (winit:
/// `physical_key.to_scancode()`, extended keys prefixed `0xE0`). `None` when the layout has none.
pub fn vk_from_scancode(scancode: u32) -> Option<u16> {
    let vk = match scancode {
        // MapVirtualKeyW gives the keypad's Num-Lock-off meaning, and mixes up Pause, Num Lock, Print Screen.
        0x52 => 0x60,
        0x4F => 0x61,
        0x50 => 0x62,
        0x51 => 0x63,
        0x4B => 0x64,
        0x4C => 0x65,
        0x4D => 0x66,
        0x47 => 0x67,
        0x48 => 0x68,
        0x49 => 0x69,
        0x53 => 0x6E,
        0x45 | 0xE046 => 0x13,
        0xE045 => 0x90,
        0x54 | 0xE037 => 0x2C,
        // SAFETY: takes plain values.
        _ => unsafe { MapVirtualKeyW(scancode, MAPVK_VSC_TO_VK_EX) },
    };
    u16::try_from(vk).ok().filter(|&vk| vk != 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(text: &str) -> Hotkey {
        text.parse().unwrap()
    }

    #[test]
    fn text_round_trips_for_every_key_and_modifier_set() {
        for vk in 0..=0xFF {
            for bits in 0..16 {
                let mods = Modifiers {
                    ctrl: bits & 1 != 0,
                    alt: bits & 2 != 0,
                    shift: bits & 4 != 0,
                    win: bits & 8 != 0,
                };
                if let Some(hotkey) = Hotkey::from_press(vk, mods) {
                    assert_eq!(key(&hotkey.to_string()), hotkey, "{hotkey}");
                }
            }
        }
    }

    #[test]
    fn parses_loosely_and_prints_one_way() {
        assert_eq!(key("alt + CONTROL + m").to_string(), "Ctrl+Alt+M");
        assert_eq!(key("Ctrl+Alt+M"), Hotkey::DEFAULT);
        assert_eq!(key("f13").to_string(), "F13");
        assert_eq!(key("pause").vk(), 0x13);
        assert_eq!(key("Ctrl+1").vk(), 0x31);
        for bad in [
            "",
            "Ctrl+",
            "Ctrl",
            "Ctrl+Ctrl+A",
            "Hyper+A",
            "A+B",
            "F25",
            "F0",
            "Vk0x10",
        ] {
            assert!(bad.parse::<Hotkey>().is_err(), "{bad}");
        }
    }

    #[test]
    fn typing_keys_need_ctrl_alt_or_win() {
        for bad in [
            "A",
            "7",
            "Space",
            "Enter",
            "Tab",
            "Esc",
            "Backspace",
            "Left",
            "Delete",
            "Num0",
            "Oem102",
            "Shift+A",
            "Shift+1",
            "Shift+Left",
            "Shift+Oem1",
        ] {
            assert!(
                matches!(key(bad).check(), Err(HotkeyError::NotAllowed)),
                "{bad}"
            );
        }
        for good in [
            "F1",
            "F13",
            "F24",
            "Shift+F5",
            "Pause",
            "ScrollLock",
            "MediaPlayPause",
            "BrowserBack",
            "VolumeUp",
            "Ctrl+A",
            "Alt+Space",
            "Win+Shift+1",
            "Ctrl+Shift+Left",
            "Ctrl+F12",
        ] {
            key(good).check().unwrap_or_else(|e| panic!("{good}: {e}"));
        }
    }

    #[test]
    fn windows_keys_are_reserved() {
        for reserved in [
            "F12",
            "Shift+F12",
            "Ctrl+Alt+Delete",
            "Alt+Tab",
            "Alt+Shift+Tab",
            "Alt+Esc",
            "Ctrl+Esc",
            "Ctrl+Shift+Esc",
            "Alt+F4",
            "Win+L",
        ] {
            assert!(
                matches!(key(reserved).check(), Err(HotkeyError::Reserved)),
                "{reserved}"
            );
        }
    }

    #[test]
    fn a_press_of_modifiers_alone_is_no_key() {
        let mods = Modifiers {
            ctrl: true,
            ..Modifiers::default()
        };
        for vk in [0, 1, 0x10, 0x11, 0x12, 0x5B, 0xA2, 0xE7, 0x141] {
            assert_eq!(Hotkey::from_press(vk, mods), None, "{vk:#x}");
        }
    }

    #[test]
    fn scan_codes_give_virtual_keys() {
        // Keys that no layout moves.
        assert_eq!(vk_from_scancode(0x39), Some(0x20));
        assert_eq!(vk_from_scancode(0x3B), Some(0x70));
        assert_eq!(vk_from_scancode(0x45), Some(0x13));
        assert_eq!(vk_from_scancode(0xE045), Some(0x90));
        assert_eq!(vk_from_scancode(0x52), Some(0x60));
        assert_eq!(vk_from_scancode(0), None);
    }

    #[test]
    fn display_names_use_the_layout_for_punctuation_only() {
        assert_eq!(key("Ctrl+Alt+M").display_name(), "Ctrl+Alt+M");
        assert_eq!(key("Ctrl+1").display_name(), "Ctrl+1");
        assert_eq!(key("Ctrl+Space").display_name(), "Ctrl+Space");
        // Whatever this layout prints on the key, it is not the stored name.
        let comma = key("Ctrl+OemComma").display_name();
        assert!(
            comma.starts_with("Ctrl+") && !comma.contains("Oem"),
            "{comma}"
        );
    }
}
