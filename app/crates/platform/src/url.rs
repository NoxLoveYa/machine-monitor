//! Open a web link in the user's default browser.

use std::{io, ptr};

use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

use crate::wide;

/// Only `https://` links are opened: the argument goes to the shell, which would run a program path.
pub fn open(url: &str) -> io::Result<()> {
    if !url.starts_with("https://") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "only https links can be opened",
        ));
    }
    let (verb, url) = (wide("open"), wide(url));
    // SAFETY: both strings are NUL-terminated and outlive the call.
    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            verb.as_ptr(),
            url.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // Values above 32 mean success.
    if result as usize > 32 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn refuses_non_https() {
        for url in [
            "http://x",
            "file:///c:/windows/system32/calc.exe",
            "calc.exe",
            "",
        ] {
            assert_eq!(
                super::open(url).unwrap_err().kind(),
                std::io::ErrorKind::InvalidInput,
                "{url}"
            );
        }
    }
}
