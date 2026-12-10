//! `PtyHandle::input_side`: the foreground process group, the line mode and the
//! input nobody has read yet — what an automatic writer checks so it never
//! types into a program that is not reading (a CLI that is exiting or
//! suspended leaves its input to the shell).
#![cfg(unix)]

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use term_pty::pty::{InputSide, PtyHandle};

fn spawn(script: &str) -> PtyHandle {
    let argv = vec!["/bin/sh".to_string(), "-c".to_string(), script.to_string()];
    PtyHandle::spawn(80, 24, "/bin/sh", &argv, &BTreeMap::new(), &[], None).unwrap()
}

fn wait_for(pty: &PtyHandle, what: &str, ok: impl Fn(&InputSide) -> bool) -> InputSide {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(side) = pty.input_side().filter(|side| ok(side)) {
            return side;
        }
        assert!(
            Instant::now() < deadline,
            "{what}: last {:?}",
            pty.input_side()
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_program_that_does_not_read_leaves_typed_bytes_pending() {
    // 키 단위 모드로 바꾸고 읽지 않는다 — 끝나는 중인 AI CLI처럼.
    let pty = spawn("stty -icanon -echo; sleep 30");
    let group = pty.pid().unwrap();
    let side = wait_for(&pty, "key-at-a-time mode", |side| !side.canonical);
    assert_eq!(side.foreground_group, group, "the shell leads the session");
    assert_eq!(side.pending, 0);
    pty.write_input(b"abc").unwrap();
    let side = wait_for(&pty, "unread bytes", |side| side.pending > 0);
    assert_eq!(side.pending, 3);
    pty.kill().unwrap();
}

#[test]
fn a_shell_running_a_command_is_line_buffered() {
    let pty = spawn("sleep 30");
    let side = wait_for(&pty, "started", |_| true);
    assert!(side.canonical, "{side:?}");
    assert_eq!(side.foreground_group, pty.pid().unwrap());
    pty.kill().unwrap();
}
