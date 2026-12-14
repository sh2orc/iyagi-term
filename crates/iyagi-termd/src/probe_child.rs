//! Own short-lived probes separately from the daemon's persistent workloads.
use std::io;
use std::process::{Child, ChildStderr, ChildStdout, Command, ExitStatus};

/// Kill the probe group and reap its leader on every exit path, including
/// early returns while reading its output or cancelling the caller.
pub(crate) struct ProbeChild {
    child: Child,
    reaped: bool,
    #[cfg(windows)]
    job: windows::Win32::Foundation::HANDLE,
}

impl ProbeChild {
    pub(crate) fn spawn(command: &mut Command) -> io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let child = command.spawn()?;
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::{
                Foundation::{CloseHandle, HANDLE},
                System::JobObjects::*,
            };
            let mut child = child;
            let job = match unsafe { CreateJobObjectW(None, None) } {
                Ok(job) => job,
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(io::Error::other(error));
                }
            };
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let attached = unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const _,
                    std::mem::size_of_val(&limits) as u32,
                )
                .and_then(|_| AssignProcessToJobObject(job, HANDLE(child.as_raw_handle())))
            };
            if let Err(error) = attached {
                let _ = child.kill();
                let _ = child.wait();
                unsafe {
                    let _ = CloseHandle(job);
                }
                return Err(io::Error::other(error));
            }
            Ok(Self {
                child,
                reaped: false,
                job,
            })
        }
        #[cfg(not(windows))]
        Ok(Self {
            child,
            reaped: false,
        })
    }

    pub(crate) fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }

    pub(crate) fn take_stderr(&mut self) -> Option<ChildStderr> {
        self.child.stderr.take()
    }

    pub(crate) fn exited(&mut self) -> io::Result<bool> {
        #[cfg(unix)]
        {
            // WNOWAIT keeps the root waitable: its PID/group cannot be reused
            // before cleanup, even when descendants still own the output pipes.
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    self.child.id(),
                    &mut info,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            };
            if result == -1 {
                let error = io::Error::last_os_error();
                // Without a waitable child the PID is no longer pinned.
                if error.raw_os_error() == Some(libc::ECHILD) {
                    self.reaped = true;
                }
                return Err(error);
            }
            Ok(unsafe { info.si_pid() } != 0)
        }
        #[cfg(not(unix))]
        {
            Ok(self.child.try_wait()?.is_some())
        }
    }

    pub(crate) fn finish(&mut self) -> io::Result<ExitStatus> {
        #[cfg(unix)]
        {
            let pid = i32::try_from(self.child.id()).map_err(io::Error::other)?;
            if pid > 1 && !self.reaped && unsafe { libc::kill(-pid, libc::SIGKILL) } == -1 {
                // Still terminate the direct child if the group is gone.
                let _ = self.child.kill();
            }
        }
        #[cfg(windows)]
        unsafe {
            let _ = windows::Win32::System::JobObjects::TerminateJobObject(self.job, 1);
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = self.child.kill();
        }
        let status = self.child.wait()?;
        self.reaped = true;
        Ok(status)
    }
}

impl Drop for ProbeChild {
    fn drop(&mut self) {
        if !self.reaped {
            let _ = self.finish();
        }
        #[cfg(windows)]
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.job);
        }
    }
}
