//! AI 요청을 시작할 때 PTY의 앞 프로세스에 묶는다. exec는 같은 PID와
//! 시작 시각으로 새 셸을 띄우므로 프로세스 신원과 실행 이미지 둘 다 본다.
use term_contracts::ids::ProcessIdentity;
use term_platform::identity::process_identity;

pub(super) struct Incarnation {
    group: u32,
    images: Vec<Image>,
}

impl Incarnation {
    pub(super) fn capture(group: u32) -> Option<Self> {
        let images = members(group)?
            .into_iter()
            .map(Image::capture)
            .collect::<Option<_>>()?;
        Some(Self { group, images })
    }

    pub(super) fn owns(&self, group: u32) -> bool {
        group == self.group
            && members(group).is_some_and(|current| {
                current.len() == self.images.len()
                    && current
                        .into_iter()
                        .zip(&self.images)
                        .all(|(pid, image)| image.owns(pid))
            })
    }
}

// 잡 제어 없는 부모가 자식 셸만 다시 띄우면 앞 그룹의 PID는 그대로다.
// sleep 같은 도우미가 끝나는 것은 셸 교체로 보지 않는다.
fn members(group: u32) -> Option<Vec<u32>> {
    let mut ids = vec![group];
    let mut add = |pid: u32, name: &str| {
        if pid == group
            || !matches!(
                name,
                "sh" | "bash"
                    | "zsh"
                    | "fish"
                    | "dash"
                    | "ksh"
                    | "tcsh"
                    | "csh"
                    | "nu"
                    | "elvish"
                    | "pwsh"
                    | "pwsh.exe"
                    | "powershell.exe"
                    | "cmd.exe"
            )
        {
            return;
        }
        #[cfg(unix)]
        // SAFETY: getpgid only reads the process table.
        if unsafe { libc::getpgid(pid as libc::pid_t) } != group as libc::pid_t {
            return;
        }
        ids.push(pid);
    };
    #[cfg(unix)]
    {
        let snapshot = term_platform::native_proc::snapshot(std::time::Duration::ZERO)?;
        snapshot.get(group)?;
        for pid in snapshot.descendants(group) {
            add(pid, &snapshot.get(pid)?.name);
        }
    }
    #[cfg(not(unix))]
    {
        let tree = term_platform::proc_scan::scan_process_trees(&[group]).remove(&group)?;
        for p in tree {
            add(p.pid, &p.name.to_ascii_lowercase());
        }
    }
    ids.sort_unstable();
    Some(ids)
}

struct Image {
    identity: ProcessIdentity,
    #[cfg(target_os = "macos")]
    events: std::os::fd::OwnedFd,
    #[cfg(target_os = "linux")]
    maps: std::fs::File,
}

impl Image {
    fn capture(pid: u32) -> Option<Self> {
        let shell = Self {
            identity: process_identity(pid)?,
            #[cfg(target_os = "macos")]
            events: watch_exec(pid)?,
            #[cfg(target_os = "linux")]
            maps: std::fs::File::open(format!("/proc/{pid}/maps")).ok()?,
        };
        shell.owns(pid).then_some(shell)
    }

    fn owns(&self, pid: u32) -> bool {
        if pid != self.identity.pid
            || !process_identity(pid).is_some_and(|p| p.same_process(&self.identity))
        {
            return false;
        }
        #[cfg(target_os = "macos")]
        {
            use std::os::fd::AsRawFd;
            // 이벤트를 꺼내지 않는다. 한 번이라도 교체됐으면 이후 모든 쓰기를 막는다.
            let mut poll = libc::pollfd {
                fd: self.events.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: a single initialized entry and a live, owned descriptor.
            unsafe { libc::poll(&mut poll, 1, 0) == 0 }
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::FileExt;
            // 열린 maps는 원래 주소 공간에 묶인다. exec 뒤에는 그 파일이 EOF가 된다.
            matches!(self.maps.read_at(&mut [0], 0), Ok(1))
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            true
        }
    }
}

#[cfg(target_os = "macos")]
fn watch_exec(pid: u32) -> Option<std::os::fd::OwnedFd> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    // SAFETY: kqueue takes no arguments and returns a fresh descriptor on success.
    let fd = unsafe { libc::kqueue() };
    if fd < 0 {
        return None;
    }
    // SAFETY: transfer the only reference to the newly created descriptor.
    let queue = unsafe { OwnedFd::from_raw_fd(fd) };
    let event = libc::kevent {
        ident: pid as usize,
        filter: libc::EVFILT_PROC,
        flags: libc::EV_ADD,
        fflags: libc::NOTE_EXEC | libc::NOTE_EXIT,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    // SAFETY: one change, no output buffer. Registration is synchronous.
    let rc = unsafe {
        libc::kevent(
            queue.as_raw_fd(),
            &event,
            1,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
        )
    };
    (rc == 0).then_some(queue)
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};

    #[test]
    fn exec_of_the_same_shell_revokes_the_old_image_even_with_the_same_pid() {
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                "echo ready; read line; exec /bin/sh -c 'echo replaced; read line'",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
        assert_eq!(output.next().unwrap().unwrap(), "ready");
        let pid = child.id();
        let original = Image::capture(pid).unwrap();
        assert!(original.owns(pid));
        writeln!(child.stdin.as_mut().unwrap(), "restart").unwrap();
        assert_eq!(output.next().unwrap().unwrap(), "replaced");
        assert!(!original.owns(pid));
        assert!(!original.owns(pid));
        assert!(Image::capture(pid).unwrap().owns(pid));
        writeln!(child.stdin.take().unwrap(), "exit").unwrap();
        assert!(child.wait().unwrap().success());
    }
}
