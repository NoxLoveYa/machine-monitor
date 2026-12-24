//! A job object that ends its processes when the last handle closes, so the engine never outlives the app, even
//! one that crashed or was killed.

use std::{
    io, mem,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::Child,
    ptr,
};

use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};

/// Dropping it ends the process and everything that process started.
pub(super) struct Job(#[allow(dead_code)] OwnedHandle);

impl Job {
    // shortcut: assigned right after the start, so a grandchild started in that instant would escape. Node takes
    // far longer to start anything; use PROC_THREAD_ATTRIBUTE_JOB_LIST if a faster program is ever run.
    pub fn around(child: &Child) -> io::Result<Self> {
        // SAFETY: null attributes and name: a private job, not inherited by children.
        let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the handle was just opened and nothing else owns it.
        let job = unsafe { OwnedHandle::from_raw_handle(job) };
        // SAFETY: plain data; all-zero means no limit.
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the structure and its size match the information class.
        let set = unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                ptr::from_ref(&limits).cast(),
                mem::size_of_val(&limits) as u32,
            )
        };
        if set == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: both handles are open for the duration of the call.
        if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(job))
    }
}
