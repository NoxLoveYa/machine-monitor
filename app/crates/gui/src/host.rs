//! What the app asks of the OS beyond its window. Behind a trait so that tests and off-screen pictures open nothing and
//! have a clock of their own.

use std::{io, path::Path};

pub trait Host {
    fn open_folder(&self, dir: &Path) -> io::Result<()>;
    /// Whether this computer has that folder: a log can lie on another machine.
    fn has_folder(&self, dir: &Path) -> bool;
    /// Esc on the first screen: the window goes out of sight and the app goes on.
    fn put_away(&self);
    /// The OS asks for no animation (Windows "Show animations in Windows" off).
    fn reduced_motion(&self) -> bool;
    /// Milliseconds on a steady clock.
    fn monotonic_ms(&self) -> u64 {
        static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        let start = START.get_or_init(std::time::Instant::now);
        start.elapsed().as_millis() as u64
    }
}

/// The real thing.
pub struct Native {
    pub window: slint::Weak<crate::MainWindow>,
}

impl Host for Native {
    fn open_folder(&self, dir: &Path) -> io::Result<()> {
        os::open_folder(dir)
    }

    fn has_folder(&self, dir: &Path) -> bool {
        // Asking for a folder in the network can take seconds; opening it tells soon enough.
        let far = dir.to_string_lossy().starts_with(r"\\");
        !dir.as_os_str().is_empty() && (far || dir.is_dir())
    }

    fn put_away(&self) {
        // shortcut: minimises, because a hidden window needs the tray icon to come back; hide it once the platform
        // crate is in.
        if let Some(window) = self.window.upgrade() {
            slint::ComponentHandle::window(&window).set_minimized(true);
        }
    }

    fn reduced_motion(&self) -> bool {
        os::reduced_motion()
    }
}

#[cfg(windows)]
mod os {
    use std::{io, os::windows::ffi::OsStrExt, path::Path, ptr};

    use windows_sys::Win32::UI::{
        Shell::ShellExecuteW,
        WindowsAndMessaging::{SPI_GETCLIENTAREAANIMATION, SW_SHOWNORMAL, SystemParametersInfoW},
    };

    /// An answer the OS refuses to give counts as "animate".
    pub fn reduced_motion() -> bool {
        let mut animations: i32 = 1;
        // SAFETY: SPI_GETCLIENTAREAANIMATION writes one BOOL (an i32) through the pointer, which outlives the call.
        let ok = unsafe {
            SystemParametersInfoW(
                SPI_GETCLIENTAREAANIMATION,
                0,
                (&raw mut animations).cast(),
                0,
            )
        };
        ok != 0 && animations == 0
    }

    pub fn open_folder(dir: &Path) -> io::Result<()> {
        // The path comes from the engine's data: only a folder is opened, never a file it could run.
        if !dir.is_dir() {
            return Err(io::ErrorKind::NotFound.into());
        }
        let wide = |s: &std::ffi::OsStr| -> Vec<u16> { s.encode_wide().chain([0]).collect() };
        let (verb, dir) = (wide("explore".as_ref()), wide(dir.as_os_str()));
        // SAFETY: both strings end in NUL and outlive the call.
        let result = unsafe {
            ShellExecuteW(
                ptr::null_mut(),
                verb.as_ptr(),
                dir.as_ptr(),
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
}

#[cfg(not(windows))]
mod os {
    use std::{io, path::Path};

    pub fn reduced_motion() -> bool {
        false
    }

    pub fn open_folder(_: &Path) -> io::Result<()> {
        Err(io::ErrorKind::Unsupported.into())
    }
}
