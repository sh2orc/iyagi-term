//! Review-gated input (`write_input_guarded_await`, `summary.draft_send`):
//! nothing reaches the PTY unless, at the write itself, the terminal has
//! produced no output past the reviewed seq and the caller's condition holds.
#![cfg(unix)]

use std::collections::BTreeMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use term_contracts::ids::SessionId;
use term_contracts::session::limits::INPUT_DEDUP_ENTRIES;
use term_pty::actor::{
    start, ActorError, InputReply, JournalSink, MemJournal, MemRecordKind, SessionActorConfig,
    SessionActorHandle,
};
use term_pty::input::{GuardRefusal, InputOutcome};
use term_pty::pty::{GuardedAttempt, PtyHandle};

const WINDOW: Duration = Duration::from_millis(750);

/// Journal whose output appends can be held shut, so output stays read but
/// unjournaled (the actor blocks inside the append).
#[derive(Clone, Default)]
struct GateJournal {
    inner: Arc<Mutex<MemJournal>>,
    closed: Arc<(Mutex<bool>, Condvar)>,
}

impl GateJournal {
    fn set_closed(&self, closed: bool) {
        let (lock, cv) = &*self.closed;
        *lock.lock().unwrap() = closed;
        cv.notify_all();
    }

    fn text(&self) -> String {
        let output: Vec<u8> = self
            .inner
            .lock()
            .unwrap()
            .records
            .iter()
            .filter_map(|r| match &r.kind {
                MemRecordKind::Output(bytes) => Some(bytes.clone()),
                MemRecordKind::Resize { .. } => None,
            })
            .flatten()
            .collect();
        String::from_utf8_lossy(&output).into_owned()
    }

    fn last_output_seq(&self) -> u64 {
        self.inner
            .lock()
            .unwrap()
            .records
            .iter()
            .filter(|r| matches!(r.kind, MemRecordKind::Output(_)))
            .map(|r| r.seq)
            .max()
            .unwrap_or(0)
    }

    fn wait_for(&self, needle: &str) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !self.text().contains(needle) {
            assert!(
                Instant::now() < deadline,
                "never saw {needle:?} in {:?}",
                self.text()
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Wait until no new output record arrived for `quiet`.
    fn settle(&self, quiet: Duration) -> u64 {
        let mut last = self.last_output_seq();
        let mut since = Instant::now();
        while since.elapsed() < quiet {
            std::thread::sleep(Duration::from_millis(10));
            let now = self.last_output_seq();
            if now != last {
                last = now;
                since = Instant::now();
            }
        }
        last
    }
}

impl JournalSink for GateJournal {
    fn append_output(&mut self, data: &[u8]) -> std::io::Result<u64> {
        let (lock, cv) = &*self.closed;
        let mut closed = lock.lock().unwrap();
        while *closed {
            closed = cv.wait(closed).unwrap();
        }
        drop(closed);
        self.inner.lock().unwrap().append_output(data)
    }

    fn append_resize(&mut self, cols: u16, rows: u16) -> std::io::Result<u64> {
        self.inner.lock().unwrap().append_resize(cols, rows)
    }
}

fn shell(
    script: &str,
) -> (
    SessionActorHandle,
    GateJournal,
    std::thread::JoinHandle<term_pty::actor::SessionStatus>,
) {
    let argv = vec!["/bin/sh".to_string(), "-c".to_string(), script.to_string()];
    let pty = Arc::new(
        PtyHandle::spawn(80, 24, "/bin/sh", &argv, &BTreeMap::new(), &[], None).expect("spawn sh"),
    );
    let journal = GateJournal::default();
    let mut config = SessionActorConfig::new(SessionId::generate(), 80, 24, pty);
    config.journal = Box::new(journal.clone());
    config.exit_poll_interval = Duration::from_millis(50);
    let (handle, join) = start(config);
    (handle, journal, join)
}

fn finish(
    handle: SessionActorHandle,
    journal: &GateJournal,
    join: std::thread::JoinHandle<term_pty::actor::SessionStatus>,
) {
    journal.set_closed(false);
    handle.cancel();
    assert!(handle.wait_finalized(Duration::from_secs(8)).is_some());
    let _ = join.join();
}

/// The shell echoes nothing itself (`-echo`), so the only output after
/// READY is what the script prints for the line it read.
const READ_ONE_LINE: &str = "stty -echo; echo READY; read line; echo \"GOT:$line\"; sleep 30";

#[test]
fn guarded_input_is_written_once_when_nothing_changed_since_review() {
    let (handle, journal, join) = shell(READ_ONE_LINE);
    journal.wait_for("READY");
    let reviewed = journal.settle(Duration::from_millis(200));

    let reply = handle
        .write_input_guarded_await("draft-1", b"hello\r", reviewed, || true, WINDOW)
        .expect("quiet terminal accepts the reviewed draft");
    assert_eq!(reply, InputReply::Written { bytes: 6 });
    journal.wait_for("GOT:hello");

    // The same request again (an ambiguous response retried) writes nothing.
    let replay = handle
        .write_input_guarded_await("draft-1", b"hello\r", reviewed, || true, WINDOW)
        .expect("duplicate id replays");
    assert_eq!(
        replay,
        InputReply::Replayed {
            outcome: InputOutcome::Accepted(6)
        }
    );
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(journal.text().matches("GOT:").count(), 1);
    finish(handle, &journal, join);
}

#[test]
fn guarded_input_is_refused_after_newer_output_and_never_reaches_the_program() {
    let (handle, journal, join) = shell(
        "stty -echo; echo READY; sleep 0.3; echo LATER; read line; echo \"GOT:$line\"; sleep 30",
    );
    journal.wait_for("READY");
    let reviewed = journal.last_output_seq();
    journal.wait_for("LATER");

    let refused =
        handle.write_input_guarded_await("draft-1", b"rm -rf x\r", reviewed, || true, WINDOW);
    assert_eq!(
        refused,
        Err(ActorError::Refused(GuardRefusal::OutputChanged))
    );
    // A retry of the same request replays the refusal; it is never written.
    assert_eq!(
        handle.write_input_guarded_await("draft-1", b"rm -rf x\r", u64::MAX, || true, WINDOW),
        Ok(InputReply::Replayed {
            outcome: InputOutcome::Refused(GuardRefusal::OutputChanged)
        })
    );

    // The program's next line is the person's own input, not the draft.
    handle
        .write_input_await("person", b"check\r", WINDOW)
        .expect("ordinary input still works");
    journal.wait_for("GOT:check");
    assert!(!journal.text().contains("rm -rf"));
    finish(handle, &journal, join);
}

#[test]
fn guarded_input_is_refused_while_read_output_is_not_journaled_yet() {
    let (handle, journal, join) = shell("stty -echo; echo READY; read line; echo \"GOT:$line\"; read next; echo \"NEXT:$next\"; sleep 30");
    journal.wait_for("READY");
    // Hold the journal shut, then make the program print: the actor takes
    // the bytes from the reader but cannot give them a seq.
    journal.set_closed(true);
    handle
        .write_input_await("person", b"first\r", WINDOW)
        .expect("person input");
    std::thread::sleep(Duration::from_millis(300));

    // Even a reviewer claiming to have seen every seq is refused: the
    // output exists, it just has no seq yet.
    assert_eq!(
        handle.write_input_guarded_await("draft-1", b"second\r", u64::MAX, || true, WINDOW),
        Err(ActorError::Refused(GuardRefusal::OutputChanged))
    );

    journal.set_closed(false);
    journal.wait_for("GOT:first");
    let reviewed = journal.settle(Duration::from_millis(200));
    assert_eq!(
        handle.write_input_guarded_await("draft-2", b"second\r", reviewed, || true, WINDOW),
        Ok(InputReply::Written { bytes: 7 })
    );
    journal.wait_for("NEXT:second");
    finish(handle, &journal, join);
}

#[test]
fn guarded_input_is_refused_when_the_caller_condition_fails() {
    let (handle, journal, join) = shell(READ_ONE_LINE);
    journal.wait_for("READY");
    let reviewed = journal.settle(Duration::from_millis(200));
    let owner = Arc::new(AtomicBool::new(false));
    let check = Arc::clone(&owner);
    assert_eq!(
        handle.write_input_guarded_await(
            "draft-1",
            b"draft\r",
            reviewed,
            move || check.load(Ordering::Acquire),
            WINDOW
        ),
        Err(ActorError::Refused(GuardRefusal::NotAllowed))
    );
    handle
        .write_input_await("person", b"check\r", WINDOW)
        .expect("person input");
    journal.wait_for("GOT:check");
    assert!(!journal.text().contains("GOT:draft"));
    finish(handle, &journal, join);
}

/// A program that stopped reading: the guarded chunk gets a definite
/// refusal by its deadline — both when it reaches the PTY and finds the tty
/// input queue full, and when it never gets past earlier stalled input.
#[test]
fn guarded_input_expires_instead_of_waiting_on_a_program_that_does_not_read() {
    let script = "stty raw -echo; echo READY; exec sleep 30";
    let argv = vec!["/bin/sh".to_string(), "-c".to_string(), script.to_string()];
    let pty = Arc::new(
        PtyHandle::spawn(80, 24, "/bin/sh", &argv, &BTreeMap::new(), &[], None).expect("spawn sh"),
    );
    let journal = GateJournal::default();
    let mut config = SessionActorConfig::new(SessionId::generate(), 80, 24, Arc::clone(&pty));
    config.journal = Box::new(journal.clone());
    let (handle, join) = start(config);
    journal.wait_for("READY");
    let reviewed = journal.settle(Duration::from_millis(200));

    // Fill the tty input queue from outside the writer thread. Linux buffers
    // more than 64 KiB before the PTY pushes back; macOS stops much earlier.
    let filler_pty = Arc::clone(&pty);
    let filler = std::thread::spawn(move || filler_pty.write_input(&vec![b'x'; 256 * 1024]));
    let deadline = Instant::now() + Duration::from_secs(3);
    while handle.input_blocked_for().is_none() {
        assert!(Instant::now() < deadline, "tty input queue never filled");
        std::thread::sleep(Duration::from_millis(10));
    }
    let started = Instant::now();
    assert_eq!(
        handle.write_input_guarded_await(
            "draft-head",
            b"y",
            reviewed,
            || true,
            Duration::from_millis(300)
        ),
        Err(ActorError::Refused(GuardRefusal::Expired))
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "refusal took {:?}",
        started.elapsed()
    );

    // Now park the writer thread itself behind a stalled chunk: the guarded
    // chunk is abandoned while queued and never written later.
    handle.write_input("stuck", &[b'z'; 1024]).expect("queued");
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(
        handle.write_input_guarded_await(
            "draft-queued",
            b"y",
            reviewed,
            || true,
            Duration::from_millis(300)
        ),
        Err(ActorError::Refused(GuardRefusal::Expired))
    );
    assert_eq!(
        handle.write_input_guarded_await(
            "draft-queued",
            b"y",
            reviewed,
            || true,
            Duration::from_millis(300)
        ),
        Ok(InputReply::Replayed {
            outcome: InputOutcome::Refused(GuardRefusal::Expired)
        })
    );

    handle.cancel();
    assert!(handle.wait_finalized(Duration::from_secs(8)).is_some());
    let _ = join.join();
    assert!(
        filler.join().expect("filler thread").is_err(),
        "close aborts the stalled filler"
    );
}

/// The kernel-pending half of the fence: output nobody has read yet refuses
/// the write even though the caller's check would pass.
#[test]
fn guarded_write_sees_output_still_waiting_in_the_kernel() {
    let argv = vec![
        "/bin/sh".to_string(),
        "-c".to_string(),
        "stty -echo; echo PENDING; sleep 30".to_string(),
    ];
    let pty =
        PtyHandle::spawn(80, 24, "/bin/sh", &argv, &BTreeMap::new(), &[], None).expect("spawn sh");
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(
        pty.try_guarded_write(b"y", |_| Ok(())),
        GuardedAttempt::Refused(GuardRefusal::OutputChanged)
    );

    // Drain it through a reader; the fence counts what the reader took.
    let mut reader = pty.reader().expect("reader");
    let mut seen = Vec::new();
    let mut buf = [0u8; 256];
    while !String::from_utf8_lossy(&seen).contains("PENDING") {
        let n = reader.read(&mut buf).expect("read");
        assert!(n > 0, "eof before output");
        seen.extend_from_slice(&buf[..n]);
    }
    std::thread::sleep(Duration::from_millis(100));
    let mut counted = 0;
    assert_eq!(
        pty.try_guarded_write(b"y", |intake| {
            counted = intake;
            Ok(())
        }),
        GuardedAttempt::Written(1)
    );
    assert_eq!(counted as usize, seen.len());
    assert_eq!(
        pty.try_guarded_write(b"y", |_| Err(GuardRefusal::NotAllowed)),
        GuardedAttempt::Refused(GuardRefusal::NotAllowed)
    );
    pty.close();
}

/// A retried reviewed send must replay even after the person kept typing:
/// ordinary input rotates in its own ring and cannot evict the draft's id, so
/// an ambiguous answer (connection drop, `INPUT_OUTCOME_UNKNOWN`) can never
/// turn a retry into a second write (R5).
#[test]
fn a_retried_draft_replays_after_ordinary_typing() {
    let (handle, journal, join) =
        shell("stty -echo; echo READY; while read line; do echo \"GOT:$line\"; done");
    journal.wait_for("READY");
    let reviewed = journal.settle(Duration::from_millis(200));

    let reply = handle
        .write_input_guarded_await("draft-1", b"hello\r", reviewed, || true, WINDOW)
        .expect("quiet terminal accepts the reviewed draft");
    assert_eq!(reply, InputReply::Written { bytes: 6 });
    journal.wait_for("GOT:hello");

    // The person keeps typing: twice the ids the ring remembers.
    for i in 0..(INPUT_DEDUP_ENTRIES * 2) {
        handle
            .write_input_await(&format!("key-{i}"), b"x", WINDOW)
            .expect("ordinary input");
    }

    // Even enough later draft requests to wrap the old guarded ring must
    // leave the original result intact. Refuse each one before any write.
    for i in 0..INPUT_DEDUP_ENTRIES {
        assert!(matches!(
            handle.write_input_guarded_await(
                &format!("later-{i}"),
                b"x",
                u64::MAX,
                || false,
                WINDOW,
            ),
            Err(ActorError::Refused(GuardRefusal::NotAllowed))
        ));
    }

    // The answer never arrived and the client sends the same id again.
    let replay = handle
        .write_input_guarded_await("draft-1", b"hello\r", u64::MAX, || true, WINDOW)
        .expect("duplicate id replays");
    assert_eq!(
        replay,
        InputReply::Replayed {
            outcome: InputOutcome::Accepted(6)
        }
    );
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(
        journal.text().matches("GOT:hello").count(),
        1,
        "a retried draft is never written twice: {:?}",
        journal.text()
    );
    finish(handle, &journal, join);
}
