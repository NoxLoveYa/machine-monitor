//! Notice balloons, from a hidden notification icon of the control window so the tray shows no second icon.

use std::{mem, ptr};

use windows_sys::Win32::{
    Foundation::HWND,
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Shell::{
            NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_STATE, NIIF_INFO, NIIF_RESPECT_QUIET_TIME,
            NIM_ADD, NIM_DELETE, NIN_BALLOONHIDE, NIN_BALLOONTIMEOUT, NIN_BALLOONUSERCLICK,
            NIS_HIDDEN, NOTIFYICONDATAW, Shell_NotifyIconW,
        },
        WindowsAndMessaging::LoadIconW,
    },
};

use super::{Event, NOTICE_FOR, WM_NOTICE, emit};

/// `uID` of the notice icon.
const ICON_ID: u32 = 1;
/// The exe's icon resource, the first one that `winresource` writes.
const ICON_RESOURCE: u16 = 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    /// Sent back in [`Event::NoticeClicked`].
    pub id: String,
    pub title: String,
    pub text: String,
}

/// Copies `text` into a fixed UTF-16 field, cut to fit with a closing NUL.
fn fill(field: &mut [u16], text: &str) {
    let room = field.len() - 1;
    for (slot, unit) in field.iter_mut().zip(text.encode_utf16().take(room)) {
        *slot = unit;
    }
}

fn data(window: HWND) -> NOTIFYICONDATAW {
    // SAFETY: NOTIFYICONDATAW is plain data; all-zero is a valid empty value.
    let mut data: NOTIFYICONDATAW = unsafe { mem::zeroed() };
    data.cbSize = mem::size_of::<NOTIFYICONDATAW>() as u32;
    data.hWnd = window;
    data.uID = ICON_ID;
    data
}

pub(super) fn remove(window: HWND) {
    let data = data(window);
    // SAFETY: `data` is initialised; deleting an icon that is not there fails harmlessly.
    unsafe { Shell_NotifyIconW(NIM_DELETE, &data) };
}

pub(super) fn show(window: HWND, notice: &Notice) {
    remove(window);
    let mut data = data(window);
    data.uFlags = NIF_MESSAGE | NIF_STATE | NIF_ICON | NIF_INFO;
    data.uCallbackMessage = WM_NOTICE;
    data.dwState = NIS_HIDDEN;
    data.dwStateMask = NIS_HIDDEN;
    data.dwInfoFlags = NIIF_INFO | NIIF_RESPECT_QUIET_TIME;
    // SAFETY: a null module name gives this exe's handle; the resource id is passed as a pointer value the way
    // `MAKEINTRESOURCE` does. A missing icon leaves a null handle, which the shell accepts.
    data.hIcon = unsafe {
        LoadIconW(
            GetModuleHandleW(ptr::null()),
            usize::from(ICON_RESOURCE) as *const u16,
        )
    };
    fill(&mut data.szInfoTitle, &notice.title);
    fill(&mut data.szInfo, &notice.text);
    // SAFETY: `data` is fully initialised and outlives the call.
    if unsafe { Shell_NotifyIconW(NIM_ADD, &data) } == 0 {
        log::warn!("cannot show the notice {:?}", notice.title);
        return;
    }
    NOTICE_FOR.set(Some(notice.id.clone()));
}

/// The shell's word about the balloon: a click, or its end.
pub(super) fn on_callback(window: HWND, code: u32) {
    if code == NIN_BALLOONUSERCLICK
        && let Some(id) = NOTICE_FOR.take()
    {
        emit(Event::NoticeClicked(id));
    }
    if matches!(
        code,
        NIN_BALLOONUSERCLICK | NIN_BALLOONTIMEOUT | NIN_BALLOONHIDE
    ) {
        remove(window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_text_is_cut_with_a_closing_nul() {
        let mut field = [7u16; 4];
        fill(&mut field[..], "abcdef");
        assert_eq!(&field[..3], [97, 98, 99]);
        // The last slot is never written; the real fields start zeroed.
        assert_eq!(field[3], 7);
    }
}
