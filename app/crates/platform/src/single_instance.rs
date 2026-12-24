//! One app per user session: a named mutex. A second start tells the first one to show its window.

use std::{
    io,
    os::windows::io::{FromRawHandle, OwnedHandle},
    ptr, thread,
    time::{Duration, Instant},
};

use windows_sys::Win32::{
    Foundation::{ERROR_ALREADY_EXISTS, GetLastError},
    System::Threading::CreateMutexW,
    UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, FindWindowW, GetWindowThreadProcessId, PostMessageW,
    },
};

use crate::{
    shell::{WM_SHOW, class_name},
    wide,
};

/// Holds the instance lock until dropped.
#[derive(Debug)]
pub struct InstanceGuard(#[allow(dead_code)] OwnedHandle);

/// `Some`: this is the only instance; keep the guard while the app runs. `None`: another one runs, and the
/// caller exits. With `show_other` (not for a `--tray` start) the other one gets [`crate::shell::Event::Open`].
///
/// `name` is the app's name, the same as given to [`crate::shell::Shell::start`].
pub fn acquire(name: &str, show_other: bool) -> io::Result<Option<InstanceGuard>> {
    let mutex = wide(&format!("Local\\{name}"));
    // SAFETY: `mutex` is NUL-terminated; null security attributes mean the default.
    let handle = unsafe { CreateMutexW(ptr::null(), 0, mutex.as_ptr()) };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: reads the thread's last error, set by CreateMutexW just above.
    let exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    // SAFETY: the handle was just opened and nothing else owns it.
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    if !exists {
        return Ok(Some(InstanceGuard(handle)));
    }
    if show_other && !ask_to_show(name, Duration::from_secs(5)) {
        log::warn!("the running instance did not answer");
    }
    Ok(None)
}

/// Finds the first instance's shell window, which may still be starting, and asks it to show.
fn ask_to_show(name: &str, patience: Duration) -> bool {
    let class = wide(&class_name(name));
    let deadline = Instant::now() + patience;
    loop {
        // SAFETY: `class` is NUL-terminated; a null title matches any.
        let window = unsafe { FindWindowW(class.as_ptr(), ptr::null()) };
        if !window.is_null() {
            let mut pid = 0;
            // SAFETY: `pid` is a valid out pointer. This start was asked for by the user, so it may hand the
            // right to take the foreground to the first instance.
            unsafe {
                GetWindowThreadProcessId(window, &mut pid);
                AllowSetForegroundWindow(pid);
                return PostMessageW(window, WM_SHOW, 0, 0) != 0;
            }
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell::{Event, tests::headless};

    #[test]
    fn a_second_start_is_refused_and_opens_the_first() {
        let name = format!("mm-test-instance-{}", std::process::id());
        let (_shell, events) = headless(&name);
        let first = acquire(&name, true).unwrap();
        assert!(first.is_some());

        assert!(acquire(&name, false).unwrap().is_none());
        assert!(events.try_recv().is_err(), "a tray start shows nothing");
        assert!(acquire(&name, true).unwrap().is_none());
        assert_eq!(
            events.recv_timeout(Duration::from_secs(10)).unwrap(),
            Event::Open
        );

        drop(first);
        assert!(acquire(&name, true).unwrap().is_some());
    }

    #[test]
    fn no_running_window_is_noticed() {
        assert!(!ask_to_show("mm-test-nobody", Duration::ZERO));
    }
}
