//! The time of day where the user is. Everything else in the app counts in the seconds of the engine.

pub(super) const DAY: u32 = 86_400;

/// Seconds since midnight.
#[cfg(windows)]
pub fn seconds_today() -> u32 {
    use windows_sys::Win32::{Foundation::SYSTEMTIME, System::SystemInformation::GetLocalTime};

    // SAFETY: SYSTEMTIME is plain numbers, for which zero is valid.
    let mut now: SYSTEMTIME = unsafe { std::mem::zeroed() };
    // SAFETY: writes the struct the pointer leads to, which outlives the call.
    unsafe { GetLocalTime(&raw mut now) };
    u32::from(now.wHour) * 3600 + u32::from(now.wMinute) * 60 + u32::from(now.wSecond)
}

/// In UTC.
#[cfg(not(windows))]
pub fn seconds_today() -> u32 {
    let since = std::time::UNIX_EPOCH.elapsed().unwrap_or_default();
    (since.as_secs() % u64::from(DAY)) as u32
}

/// "14:20", for a time `later` seconds after `today`.
pub fn of_day(today: u32, later: u64) -> String {
    let at = (u64::from(today) + later) % u64::from(DAY);
    format!("{:02}:{:02}", at / 3600, at / 60 % 60)
}
