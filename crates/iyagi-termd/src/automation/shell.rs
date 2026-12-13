//! AI 요청을 시작할 때 PTY의 앞 프로세스에 묶는다. exec는 같은 PID와
//! 시작 시각으로 새 셸을 띄우므로 프로세스 신원과 실행 이미지 둘 다 본다.
use std::sync::Arc;
use term_contracts::ids::ProcessIdentity;
use term_platform::identity::process_identity;
use term_pty::actor::SessionActorHandle;

#[cfg_attr(test, derive(Default))]
pub(super) struct Incarnation {
    #[cfg(unix)]
    actor: std::sync::Weak<SessionActorHandle>,
    #[cfg(unix)]
    canonical: bool,
    group: u32,
    images: Vec<Image>,
}

impl Incarnation {
    pub(super) fn capture(actor: &Arc<SessionActorHandle>) -> Option<Self> {
        let group = actor.input_process()?;
        #[cfg(unix)]
        let side = actor
            .input_side()
            .filter(|side| side.foreground_group == group)?;
        let images = members(group)?
            .into_iter()
            .map(Image::capture)
            .collect::<Option<_>>()?;
        Some(Self {
            group,
            images,
            #[cfg(unix)]
            actor: Arc::downgrade(actor),
            #[cfg(unix)]
            canonical: side.canonical,
        })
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
            && self.same_mode()
    }

    // 본문과 Enter 각각 PTY 쓰기 잠금 안에서 최종 확인한다. 본문 자체가
    // 읽히기 전일 수도 있어 대기 바이트 수는 소유권에 포함하지 않는다.
    fn same_mode(&self) -> bool {
        #[cfg(unix)]
        {
            self.actor
                .upgrade()
                .and_then(|actor| actor.input_side())
                .is_some_and(|side| {
                    side.foreground_group == self.group && side.canonical == self.canonical
                })
        }
        #[cfg(not(unix))]
        true
    }
}

// 잡 제어가 없는 셸은 REPL·편집기를 띄워도 앞 그룹이 같다.
// 기존 셸 신원과 함께 같은 그룹에서 터미널 입력을 받는 자식도 고정한다.
fn members(group: u32) -> Option<Vec<u32>> {
    let mut ids = vec![group];
    let mut add = |pid: u32, name: &str| {
        if pid == group {
            return;
        }
        let shell = matches!(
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
        );
        #[cfg(unix)]
        {
            // SAFETY: getpgid only reads the process table.
            if unsafe { libc::getpgid(pid as libc::pid_t) } != group as libc::pid_t {
                return;
            }
            if !shell && term_platform::proc_fds::terminal_stdin(pid) == Some(false) {
                return;
            }
        }
        #[cfg(not(unix))]
        if !shell {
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
    fn foreground_guard_refuses_a_new_reader_or_mode_in_the_same_group() {
        use std::time::{Duration, Instant};
        use term_contracts::ids::SessionId;
        use term_pty::actor::{start, ActorError, SessionActorConfig};
        use term_pty::input::GuardRefusal;
        use term_pty::pty::PtyHandle;

        for command in ["cat >/dev/null; :", "stty -icanon min 1; read next"] {
            let args = vec![
                "/bin/sh".into(),
                "-c".into(),
                format!("echo ready; read line; {command}"),
            ];
            let pty =
                PtyHandle::spawn(80, 24, "/bin/sh", &args, &Default::default(), &[], None).unwrap();
            let (handle, join) = start(SessionActorConfig::new(
                SessionId::generate(),
                80,
                24,
                Arc::new(pty),
            ));
            let actor = Arc::new(handle);
            let timeout = Duration::from_secs(3);
            // 첫 레코드는 크기다. 셸이 exec를 마치고 출력할 때까지 기다린다.
            actor
                .wait_status(timeout, |s| s.last_seq > 1)
                .expect("shell ready");
            let original = Incarnation::capture(&actor).unwrap();
            let group = original.group;
            assert!(original.owns(group));
            actor
                .write_input_await("launch", b"start\r", timeout)
                .unwrap();
            let deadline = Instant::now() + timeout;
            while Instant::now() < deadline {
                if command.starts_with("cat") {
                    if members(group).is_some_and(|ids| ids.len() > 1) {
                        break;
                    }
                } else if !original.same_mode() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(actor.input_process(), Some(group));
            assert_eq!(original.same_mode(), command.starts_with("cat"));
            // 입력줄 버전은 일부러 최신 값을 써서 프로세스 보호만 검증한다.
            let result = actor.write_process_input_await(
                "late",
                b"late\r",
                actor.input_revision(),
                timeout,
                (),
                move |pid| original.owns(pid),
            );
            actor.cancel();
            let _ = join.join();
            assert_eq!(result, Err(ActorError::Refused(GuardRefusal::NotAllowed)));
        }
    }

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
