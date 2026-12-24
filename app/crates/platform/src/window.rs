//! Pop the app window up with keyboard focus, and put it away again.
//!
//! All functions take the window handle as a number (`HWND as isize`) and may be called from any thread of the
//! process. With a toolkit that tracks visibility (Slint, winit), call these first and then the toolkit's
//! `show()` or `hide()`, so that its state follows.

use std::{
    mem, ptr,
    sync::atomic::{AtomicIsize, Ordering},
};

use windows_sys::Win32::{
    Foundation::{HWND, POINT, RECT},
    Graphics::{
        Dwm::{DWMWA_CLOAK, DwmSetWindowAttribute},
        Gdi::{
            GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromPoint,
            MonitorFromRect, MonitorFromWindow,
        },
    },
    UI::WindowsAndMessaging::{
        GA_ROOTOWNER, GetAncestor, GetClassNameW, GetCursorPos, GetForegroundWindow, GetWindowRect,
        GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, IsZoomed, SW_HIDE,
        SW_MAXIMIZE, SW_RESTORE, SW_SHOW, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
        SetForegroundWindow, SetWindowPos, ShowWindow,
    },
};

use crate::settings::Bounds;

/// The window that had the focus before the last [`show`].
// shortcut: recorded on show only; if focus moves to and from our window without a show, hiding returns to the
// older one. Track EVENT_SYSTEM_FOREGROUND if that bothers.
static PREVIOUS: AtomicIsize = AtomicIsize::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Toggle {
    Show,
    Hide,
}

/// What the global key does: hidden, minimised or behind others: show; in front: hide.
pub fn toggle_action(visible: bool, minimised: bool, in_front: bool) -> Toggle {
    if visible && !minimised && in_front {
        Toggle::Hide
    } else {
        Toggle::Show
    }
}

/// Whether the window, or a dialog of it, has the keyboard.
pub fn is_in_front(window: isize) -> bool {
    in_front(window as HWND)
}

/// Shown, though maybe behind others or minimised.
pub fn is_visible(window: isize) -> bool {
    // SAFETY: takes any handle value.
    unsafe { IsWindowVisible(window as HWND) != 0 }
}

/// A cloaked window is there for Windows (it can be drawn into and has the keyboard) and is not on the screen.
/// For the moment between [`show`] and the first picture of a window that was never drawn.
pub fn cloak(window: isize, on: bool) {
    let on = i32::from(on);
    // SAFETY: the attribute takes a BOOL, which outlives the call; a dead handle fails harmlessly.
    unsafe {
        DwmSetWindowAttribute(
            window as HWND,
            DWMWA_CLOAK as u32,
            (&raw const on).cast(),
            mem::size_of::<i32>() as u32,
        );
    }
}

/// Where the window is, to be remembered. `None` while it is minimised or maximised: that is no size of its own.
pub fn bounds(window: isize) -> Option<Bounds> {
    let window = window as HWND;
    // SAFETY: `rect` is a valid out pointer; a dead handle fails.
    unsafe {
        let mut rect: RECT = mem::zeroed();
        if IsIconic(window) != 0 || IsZoomed(window) != 0 || GetWindowRect(window, &mut rect) == 0 {
            return None;
        }
        Some(Bounds {
            x: rect.left,
            y: rect.top,
            width: u32::try_from(rect.right - rect.left).ok()?,
            height: u32::try_from(rect.bottom - rect.top).ok()?,
        })
    }
}

/// Puts the window where it was remembered, inside the work area of the nearest monitor that is still there.
pub fn place(window: isize, bounds: Bounds) {
    let window = window as HWND;
    let to = |at: i32, by: u32| at.saturating_add(by.min(i32::MAX as u32) as i32);
    let rect = RECT {
        left: bounds.x,
        top: bounds.y,
        right: to(bounds.x, bounds.width),
        bottom: to(bounds.y, bounds.height),
    };
    // SAFETY: every pointer is a valid in or out pointer of the right type; a dead handle fails.
    unsafe {
        let monitor = MonitorFromRect(&rect, MONITOR_DEFAULTTONEAREST);
        let mut info: MONITORINFO = mem::zeroed();
        info.cbSize = mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(monitor, &mut info) == 0 {
            return;
        }
        let at = fit(rect, info.rcWork, true);
        let flags = SWP_NOZORDER | SWP_NOACTIVATE;
        // Twice: a DPI aware window that changes its monitor resizes itself on the way.
        for _ in 0..2 {
            SetWindowPos(
                window,
                ptr::null_mut(),
                at.left,
                at.top,
                at.right - at.left,
                at.bottom - at.top,
                flags,
            );
        }
    }
}

fn in_front(window: HWND) -> bool {
    // SAFETY: both calls take any handle value. A dialog the window owns counts as the window.
    unsafe {
        let foreground = GetForegroundWindow();
        !foreground.is_null() && GetAncestor(foreground, GA_ROOTOWNER) == window
    }
}

/// [`show`] or [`hide`], as [`toggle_action`] says. Returns what it did.
pub fn toggle(window: isize) -> Toggle {
    let hwnd = window as HWND;
    // SAFETY: both calls take any handle value.
    let (visible, minimised) = unsafe { (IsWindowVisible(hwnd) != 0, IsIconic(hwnd) != 0) };
    let action = toggle_action(visible, minimised, in_front(hwnd));
    match action {
        Toggle::Show => {
            show(window);
        }
        Toggle::Hide => hide(window),
    }
    action
}

/// Brings the window to the front with keyboard focus, restoring it when minimised. A hidden window comes up on
/// the monitor where the mouse is. False when Windows kept the focus elsewhere (the taskbar button then
/// flashes): it allows the change to a process that just got the global key, a tray click or a second start.
pub fn show(window: isize) -> bool {
    let window = window as HWND;
    // SAFETY: every call below takes any handle value and fails harmlessly on a dead one.
    unsafe {
        if IsWindow(window) == 0 {
            return false;
        }
        remember_previous();
        if IsWindowVisible(window) == 0 {
            place_at_cursor(window);
        }
        let command = if IsIconic(window) != 0 {
            SW_RESTORE
        } else {
            SW_SHOW
        };
        ShowWindow(window, command);
        // The first ShowWindow of a process obeys how the launcher asked to start it, not the argument.
        if IsWindowVisible(window) == 0 {
            ShowWindow(window, command);
        }
        let taken = SetForegroundWindow(window) != 0;
        if !taken {
            // Input after the key, the click or the second start takes the right away again.
            log::warn!("Windows kept the focus elsewhere");
        }
        taken
    }
}

/// Hides the window. When it was in front, the focus goes back to where it was.
pub fn hide(window: isize) {
    let window = window as HWND;
    let previous = PREVIOUS.swap(0, Ordering::Relaxed) as HWND;
    // SAFETY: every call takes any handle value. Focus moves first, while this process may still move it.
    unsafe {
        if in_front(window)
            && !previous.is_null()
            && IsWindowVisible(previous) != 0
            && IsIconic(previous) == 0
        {
            SetForegroundWindow(previous);
        }
        ShowWindow(window, SW_HIDE);
    }
}

fn remember_previous() {
    // SAFETY: plain calls; `pid` and `class` are valid out buffers of the sizes given.
    let previous = unsafe {
        let foreground = GetForegroundWindow();
        let mut pid = 0;
        GetWindowThreadProcessId(foreground, &mut pid);
        // Our own window or menu: keep what we had.
        if pid == std::process::id() {
            return;
        }
        let mut class = [0u16; 64];
        let length = GetClassNameW(foreground, class.as_mut_ptr(), class.len() as i32);
        let class = String::from_utf16_lossy(&class[..length.max(0) as usize]);
        // A tray click: the taskbar is no place to give the focus back to.
        if matches!(
            class.as_str(),
            "Shell_TrayWnd" | "NotifyIconOverflowWindow" | "TopLevelWindowForOverflowXamlIsland"
        ) {
            ptr::null_mut()
        } else {
            foreground
        }
    };
    PREVIOUS.store(previous as isize, Ordering::Relaxed);
}

/// Where a window of size `window` goes in the work area `work`: cut to fit, then centred on another monitor or
/// kept where it is (moved inside) on the same one.
fn fit(window: RECT, work: RECT, same_monitor: bool) -> RECT {
    let width = (window.right - window.left).min(work.right - work.left);
    let height = (window.bottom - window.top).min(work.bottom - work.top);
    let (left, top) = if same_monitor {
        (
            window.left.clamp(work.left, work.right - width),
            window.top.clamp(work.top, work.bottom - height),
        )
    } else {
        (
            work.left + (work.right - work.left - width) / 2,
            work.top + (work.bottom - work.top - height) / 2,
        )
    };
    RECT {
        left,
        top,
        right: left + width,
        bottom: top + height,
    }
}

fn place_at_cursor(window: HWND) {
    // SAFETY: every pointer is a valid out or in pointer of the right type; handles may be stale, which fails.
    unsafe {
        let mut cursor = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut cursor) == 0 {
            return;
        }
        let target = MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST);
        let same = MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST) == target;
        let mut info: MONITORINFO = mem::zeroed();
        info.cbSize = mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(target, &mut info) == 0 {
            return;
        }
        let maximised = IsZoomed(window) != 0;
        if maximised && same {
            return;
        }
        if maximised || IsIconic(window) != 0 {
            ShowWindow(window, SW_RESTORE);
        }
        let work = info.rcWork;
        let flags = SWP_NOZORDER | SWP_NOACTIVATE;
        if !same {
            // Move first: a DPI aware window resizes itself to the new monitor's scale, and is fitted after.
            SetWindowPos(
                window,
                ptr::null_mut(),
                work.left,
                work.top,
                0,
                0,
                flags | SWP_NOSIZE,
            );
        }
        let mut rect: RECT = mem::zeroed();
        if GetWindowRect(window, &mut rect) != 0 {
            let to = fit(rect, work, same);
            SetWindowPos(
                window,
                ptr::null_mut(),
                to.left,
                to.top,
                to.right - to.left,
                to.bottom - to.top,
                flags,
            );
        }
        if maximised {
            ShowWindow(window, SW_MAXIMIZE);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toggle_hides_only_a_window_in_front() {
        assert_eq!(toggle_action(true, false, true), Toggle::Hide);
        assert_eq!(toggle_action(true, false, false), Toggle::Show);
        assert_eq!(toggle_action(false, false, false), Toggle::Show);
        assert_eq!(toggle_action(false, false, true), Toggle::Show);
        assert_eq!(toggle_action(true, true, true), Toggle::Show);
    }

    fn rect(left: i32, top: i32, width: i32, height: i32) -> RECT {
        RECT {
            left,
            top,
            right: left + width,
            bottom: top + height,
        }
    }

    fn values(r: RECT) -> [i32; 4] {
        [r.left, r.top, r.right - r.left, r.bottom - r.top]
    }

    #[test]
    fn a_window_on_the_mouse_monitor_keeps_its_place_inside_the_work_area() {
        let work = rect(0, 0, 1920, 1040);
        assert_eq!(
            values(fit(rect(100, 100, 800, 600), work, true)),
            [100, 100, 800, 600]
        );
        assert_eq!(
            values(fit(rect(1800, -50, 800, 600), work, true)),
            [1120, 0, 800, 600]
        );
    }

    #[test]
    fn a_window_from_another_monitor_is_centred_and_cut_to_fit() {
        // A monitor left of the main one has negative coordinates.
        let work = rect(-1280, 40, 1280, 680);
        assert_eq!(
            values(fit(rect(100, 100, 800, 600), work, false)),
            [-1040, 80, 800, 600]
        );
        assert_eq!(
            values(fit(rect(100, 100, 2000, 900), work, false)),
            [-1280, 40, 1280, 680]
        );
    }
}
