//! Start with the user's session: HKCU Run key (no admin), via `auto-launch`.

use std::{io, path::Path};

use auto_launch::{AutoLaunch, AutoLaunchBuilder, WindowsEnableMode};

/// The argument of a start at sign-in: the app stays hidden in the tray.
pub const TRAY_ARG: &str = "--tray";
const APP_NAME: &str = "machine-monitor";

pub struct Autostart(AutoLaunch);

impl Autostart {
    /// `exe` is the program Windows runs at sign-in, normally `current_exe()`.
    pub fn new(exe: &Path) -> io::Result<Self> {
        Self::with_name(APP_NAME, exe)
    }

    /// Like [`Autostart::new`] under another entry name, so tests never touch the real entry.
    pub fn with_name(app_name: &str, exe: &Path) -> io::Result<Self> {
        let exe = exe
            .to_str()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "exe path is not UTF-8"))?;
        AutoLaunchBuilder::new()
            .set_app_name(app_name)
            .set_app_path(exe)
            .set_args(&[TRAY_ARG])
            // The default tries HKLM first.
            .set_windows_enable_mode(WindowsEnableMode::CurrentUser)
            .build()
            .map(Self)
            .map_err(io::Error::other)
    }

    /// False also when the user turned the entry off in Task Manager.
    pub fn is_enabled(&self) -> io::Result<bool> {
        self.0.is_enabled().map_err(io::Error::other)
    }

    pub fn set_enabled(&self, enabled: bool) -> io::Result<()> {
        let result = if enabled {
            self.0.enable()
        } else {
            self.0.disable()
        };
        result.map_err(io::Error::other)
    }

    /// Call at start-up: when autostart is on, writes the entry again with this exe path, so a moved exe keeps
    /// starting. Returns whether autostart is on. An entry turned off in Task Manager stays off.
    pub fn refresh(&self) -> io::Result<bool> {
        let enabled = self.is_enabled()?;
        if enabled {
            self.set_enabled(true)?;
        }
        Ok(enabled)
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;

    /// Removes the test entry even when an assert fails.
    struct Cleanup(Autostart, String);

    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = self.0.set_enabled(false);
            // auto-launch also writes Task Manager's on/off mark and never removes it.
            let _ = Command::new("reg")
                .args([
                    "delete",
                    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run",
                    "/v",
                    &self.1,
                    "/f",
                ])
                .output();
        }
    }

    fn run_key_value(name: &str) -> String {
        let out = Command::new("reg")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                name,
            ])
            .output()
            .unwrap();
        // Empty (apart from blank lines) when the value does not exist.
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn test_name() -> String {
        format!("machine-monitor-test-{}", std::process::id())
    }

    #[test]
    fn enable_then_disable_round_trip() {
        let name = test_name();
        let exe = Path::new(r"C:\mm test\machine-monitor.exe");
        let auto = Cleanup(Autostart::with_name(&name, exe).unwrap(), name.clone());
        assert!(!auto.0.is_enabled().unwrap());

        auto.0.set_enabled(true).unwrap();
        assert!(auto.0.is_enabled().unwrap());
        let value = run_key_value(&name);
        // A path with a space must be quoted.
        assert!(
            value.contains(r#""C:\mm test\machine-monitor.exe""#),
            "{value}"
        );
        assert!(value.contains("--tray"), "{value}");

        auto.0.set_enabled(false).unwrap();
        assert!(!auto.0.is_enabled().unwrap());
        assert!(run_key_value(&name).is_empty(), "entry is gone");
    }

    #[test]
    fn refresh_rewrites_a_stale_path_and_leaves_off_alone() {
        let name = test_name() + "-refresh";
        let stale = Path::new(r"C:\old-place\machine-monitor.exe");
        let moved = Path::new(r"C:\new-place\machine-monitor.exe");
        let cleanup = Cleanup(Autostart::with_name(&name, stale).unwrap(), name.clone());

        assert!(!cleanup.0.refresh().unwrap(), "off stays off");
        assert_eq!(run_key_value(&name), "", "no entry was written");

        cleanup.0.set_enabled(true).unwrap();
        assert!(run_key_value(&name).contains("old-place"));

        let now = Autostart::with_name(&name, moved).unwrap();
        assert!(now.refresh().unwrap());
        let value = run_key_value(&name);
        assert!(value.contains("new-place"), "{value}");
        assert!(!value.contains("old-place"), "{value}");
    }
}
