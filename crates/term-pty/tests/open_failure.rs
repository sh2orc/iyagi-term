//! A host that cannot open a pty: `PtyHandle::spawn` retries, then reports it.
//! Alone in this file because it lowers the process-wide descriptor limit.
#![cfg(unix)]

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use term_pty::pty::{PtyError, PtyHandle};

fn spawn_true() -> Result<PtyHandle, PtyError> {
    let argv = ["/bin/sh", "-c", "true"].map(String::from);
    PtyHandle::spawn(80, 24, "/bin/sh", &argv, &BTreeMap::new(), &[], None)
}

fn set_descriptor_limit(limit: libc::rlimit) {
    // SAFETY: setrlimit reads one initialized struct.
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) }, 0);
}

#[test]
fn spawn_reports_a_host_without_ptys_and_works_again_afterwards() {
    let mut original = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: getrlimit fills the struct it is given.
    assert_eq!(
        unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut original) },
        0
    );

    // stdin, stdout and stderr are open already: no pty fits.
    set_descriptor_limit(libc::rlimit {
        rlim_cur: 3,
        ..original
    });
    let started = Instant::now();
    let failed = spawn_true();
    let waited = started.elapsed();
    set_descriptor_limit(original);

    let error = failed.err().expect("no pty can be opened");
    assert!(matches!(error, PtyError::Open(_)), "{error}");
    assert!(error.is_host_exhausted());
    assert!(error.to_string().contains("(5 attempts)"), "{error}");
    assert!(waited >= Duration::from_millis(150), "{waited:?}");
    assert!(waited < Duration::from_secs(5), "{waited:?}");

    let pty = spawn_true().expect("ptys are available again");
    let deadline = Instant::now() + Duration::from_secs(10);
    while pty.poll_exit().expect("poll").is_none() {
        assert!(Instant::now() < deadline, "the shell never exited");
        std::thread::sleep(Duration::from_millis(10));
    }
}
