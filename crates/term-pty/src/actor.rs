//! SessionActor: per-session state serializer owning one PTY
//! (spec `02-runner.md` §2, §6, §7).
//!
//! Thread model (sync threads, no async runtime in the hot path):
//! * one READER thread: reads up to 16 KiB from the pty master into a
//!   bounded channel (~4 chunks) toward the actor loop — backpressure is
//!   applied by the OS pipe plus the channel cap, never by RAM growth;
//! * one WRITER thread: the only writer, pulls one ≤ 4 KiB chunk at a time
//!   from the [`InputQueue`] (one outstanding write), records dedup
//!   outcomes (partial-write errors => `INPUT_OUTCOME_UNKNOWN`);
//! * one ACTOR loop thread: owns journal appends, resize coalescing, epoch,
//!   exit polling and lifecycle transitions. The control mailbox is bounded
//!   (128); when full, ordinary requests fail with `Busy` while cancel
//!   travels over an independent [`AtomicBool`] that works even then.
//!
//! Output order contract: every output/resize passes the journal FIRST, then
//! the sink (`can_send`); when the sink is blocked the journal keeps moving
//! and only the emit cursor lags — bytes are never dropped. The in-memory
//! pending buffer is capped at `OUTPUT_HIGH_BYTES`; past that the actor stops
//! draining the reader channel (the reader thread blocks on its bounded
//! channel and the pty itself applies backpressure). I07 replaces this
//! buffer with journal replay.
//!
//! journal/flow (ticket I07) are wired through the local traits below; when
//! their real types land, adapters replace them without touching this loop.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{SyncSender, TryRecvError, TrySendError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use term_contracts::ids::SessionId;
use term_contracts::session::limits::OUTPUT_HIGH_BYTES;

use crate::input::{
    ChunkGuard, Clock, DedupBegin, GuardRefusal, InputChunk, InputDedup, InputOutcome, InputQueue,
    InputQueueError, ResizeCoalescer, SystemClock,
};
use crate::pty::{validate_size, GuardedAttempt, PtyHandle};

/// Control mailbox capacity (spec §2: 128 control slots per actor).
pub const CONTROL_MAILBOX: usize = 128;
/// Reader→actor channel capacity, counted in ≤16 KiB chunks.
pub const READER_CHANNEL_CHUNKS: usize = 4;
/// Drain timeout after root exit + EOF while owned descendants are still
/// alive (spec §7; injectable via config for tests).
pub const DEFAULT_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
/// 레코드 병합 창(소유자 선택, 2026-12-20). 쉬어 있던 뒤의 첫 조각은 지연 없이
/// 나가고, 이어지는 조각은 이 창마다 하나의 레코드가 된다 — TUI 다시 그리기의
/// 뒤쪽 조각이 최대 이만큼 늦어진다.
pub const DEFAULT_COALESCE_WINDOW: Duration = Duration::from_millis(4);
/// After the finalize SIGHUP, how long the direct child may take to exit
/// before it is SIGKILLed (Unix shell sessions; groups escalate separately).
#[cfg(unix)]
const DIRECT_CHILD_KILL_GRACE: Duration = Duration::from_millis(1_500);

/// HUP → grace → KILL on the pty's direct child. The child is our own,
/// unreaped until `poll_exit` reports it, so its pid cannot have been
/// recycled by the time the kill is sent (ownership is proven by the
/// parent relationship, never by pid alone).
#[cfg(unix)]
fn escalate_direct_child(pty: &PtyHandle) {
    let deadline = std::time::Instant::now() + DIRECT_CHILD_KILL_GRACE;
    loop {
        match pty.poll_exit() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => {}
        }
        if std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let Some(pid) = pty.pid().filter(|p| *p > 0) else {
        return;
    };
    tracing::debug!(pid, "direct child ignored SIGHUP; escalating to SIGKILL");
    // SAFETY: plain kill(2) on our own unreaped child.
    let _ = unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
    let deadline = std::time::Instant::now() + Duration::from_secs(1);
    while std::time::Instant::now() < deadline {
        if !matches!(pty.poll_exit(), Ok(None)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// Default child exit poll interval (spec §2: periodic try_wait, no
/// permanent per-session wait thread).
pub const DEFAULT_EXIT_POLL_INTERVAL: Duration = Duration::from_millis(100);
/// Exit polls relax to this cadence once the session has been quiet for
/// [`EXIT_POLL_RELAX_AFTER_MS`]. A root exit that closes the pty is still
/// seen at once (the reader's EOF triggers an immediate poll); only a root
/// that exits while a descendant keeps the slave open waits for the slower
/// cadence.
const IDLE_EXIT_POLL_MS: u64 = 250;
const EXIT_POLL_RELAX_AFTER_MS: u64 = 2_000;
/// Longest actor park. Reader output, control messages and cancel unpark
/// the actor at once, so the park only bounds timer work (exit poll,
/// journal upkeep): an idle session wakes 4×/s instead of polling at
/// 100 Hz (06-verification §5 idle target ≤0.02 cores).
const MAX_PARK_MS: u64 = 250;
/// Re-check step while a blocked sink holds a backlog: `OutputSink` has no
/// wake of its own (the daemon's sink never blocks).
const BLOCKED_SINK_POLL_MS: u64 = 10;
/// Output quiescence window used to approximate "pty drained": ConPTY never
/// delivers EOF while the master is open, so after the root exits the actor
/// waits for this much silence (bounded by `drain_timeout` regardless).
const DRAIN_QUIESCENCE_MS: u64 = 250;
/// Degraded-journal retry bounds (transient I/O or disk-full): first retry
/// after 100 ms, doubling up to 10 s while the failure persists.
const JOURNAL_RETRY_MIN_MS: u64 = 100;
const JOURNAL_RETRY_MAX_MS: u64 = 10_000;
/// Unsavable-output stash bound while the journal is degraded. The newest
/// records survive (recovery replays them in order); the oldest are dropped
/// and counted, and the status message reports the loss.
const JOURNAL_STASH_LIMIT_BYTES: usize = 1024 * 1024;

/// A journal record waiting for a degraded journal to recover. Keeps output
/// and resize records in one order so the flush cannot reorder the journal.
enum StashItem {
    Output(Vec<u8>),
    Resize { cols: u16, rows: u16 },
}

fn stash_item_len(item: &StashItem) -> usize {
    match item {
        StashItem::Output(bytes) => bytes.len(),
        StashItem::Resize { .. } => 4,
    }
}

/// Bounded, drop-oldest push. The stash holds the newest records; dropped
/// bytes are lost from the journal (seq stays contiguous — seqs are assigned
/// only by successful appends).
fn journal_stash_push(
    stash: &mut VecDeque<StashItem>,
    stash_bytes: &mut usize,
    dropped_bytes: &mut u64,
    item: StashItem,
    shared: &Shared,
) {
    let mut len = stash_item_len(&item);
    *stash_bytes += len;
    stash.push_back(item);
    while *stash_bytes > JOURNAL_STASH_LIMIT_BYTES {
        match stash.pop_front() {
            Some(front) => {
                len = stash_item_len(&front);
                *stash_bytes -= len;
                *dropped_bytes += len as u64;
                if let StashItem::Output(bytes) = &front {
                    shared.note_output_lost(bytes.len());
                }
            }
            None => break,
        }
    }
}

/// Session-cap and payload failures are deterministic for this session —
/// retrying would spin forever. Everything else on the write path can
/// clear on its own: I/O and disk full, and the global budget, which frees
/// as live writers trim to their fair share and retention deletes finished
/// journals (a young session with nothing of its own to trim used to stop
/// reading its PTY for good on `GlobalCap`). The [`JournalSink`] trait
/// carries `io::Error`, so the classification downcasts back to the
/// wrapped flow error; a bare `io::Error` (test doubles) counts as
/// transient.
fn journal_error_is_fatal(error: &std::io::Error) -> bool {
    error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<crate::journal::JournalFlowError>())
        .is_some_and(|flow| {
            matches!(
                flow,
                crate::journal::JournalFlowError::SessionCap { .. }
                    | crate::journal::JournalFlowError::PayloadTooLarge { .. }
            )
        })
}

// ---------------------------------------------------------------------------
// Local wiring traits (I07 adapters replace these)

/// Journal sink. Seq numbers start at 1 and cover outputs AND resizes in one
/// order (spec §5).
pub trait JournalSink: Send {
    /// Append raw output bytes (≤ 16 KiB per call); returns the record seq.
    fn append_output(&mut self, data: &[u8]) -> std::io::Result<u64>;
    /// Append a resize record; returns the record seq.
    fn append_resize(&mut self, cols: u16, rows: u16) -> std::io::Result<u64>;
    /// Upkeep on the actor's clock, called once per loop round (the 250 ms
    /// flush cadence, so a final partial burst reaches the file even after
    /// output stops; budget housekeeping). Returns when the next call is due
    /// on the same clock while buffered records wait for the cadence — the
    /// actor parks until then — and `None` when nothing is buffered. The
    /// default buffers nothing.
    fn tick(&mut self, now_ms: u64) -> Option<u64> {
        let _ = now_ms;
        None
    }
}

/// In-memory journal used by tests and as the pre-I07 default. The first
/// record of a session is the initial size (spec §5).
#[derive(Debug, Default)]
pub struct MemJournal {
    next_seq: u64,
    /// Append-only record list (seq, kind).
    pub records: Vec<MemRecord>,
}

/// One [`MemJournal`] record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemRecord {
    pub seq: u64,
    pub kind: MemRecordKind,
}

/// Record kinds stored by [`MemJournal`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MemRecordKind {
    Output(Vec<u8>),
    Resize { cols: u16, rows: u16 },
}

impl MemJournal {
    pub fn new() -> Self {
        Self::default()
    }
}

impl JournalSink for MemJournal {
    fn append_output(&mut self, data: &[u8]) -> std::io::Result<u64> {
        self.next_seq += 1;
        let seq = self.next_seq;
        self.records.push(MemRecord {
            seq,
            kind: MemRecordKind::Output(data.to_vec()),
        });
        Ok(seq)
    }

    fn append_resize(&mut self, cols: u16, rows: u16) -> std::io::Result<u64> {
        self.next_seq += 1;
        let seq = self.next_seq;
        self.records.push(MemRecord {
            seq,
            kind: MemRecordKind::Resize { cols, rows },
        });
        Ok(seq)
    }
}

/// One ordered event toward a consumer (sink). Carries the same order the
/// journal saw, including the epoch that was current when it was emitted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActorEvent {
    pub seq: u64,
    pub epoch: String,
    pub kind: ActorEventKind,
}

/// Event payload of [`ActorEvent`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ActorEventKind {
    Output(Vec<u8>),
    Resize { cols: u16, rows: u16 },
}

/// Live output consumer (I07: the flow/credit ledger). `can_send` gating
/// keeps the emit cursor behind journal progress when a view is slow.
pub trait OutputSink: Send {
    fn can_send(&self) -> bool;
    fn emit(&mut self, event: ActorEvent);
}

/// Sink that accepts everything (pre-UI default; never blocks the journal).
#[derive(Debug, Clone, Copy, Default)]
pub struct DiscardSink;

impl OutputSink for DiscardSink {
    fn can_send(&self) -> bool {
        true
    }
    fn emit(&mut self, _event: ActorEvent) {}
}

/// Root+descendants aliveness, polled by the actor loop (I06's platform
/// group provides the real implementation; the default sees no owned
/// descendants).
pub trait DescendantWatch: Send + Sync {
    fn owned_alive(&self) -> usize {
        0
    }

    /// Fallible variant: `None` when the platform could not answer (a
    /// transient process-table error). The actor keeps its last known
    /// count then — "unknown" is never read as "no descendants" (spec
    /// 03-resources: unknown measurements are reported, not zeroed).
    fn try_owned_alive(&self) -> Option<usize> {
        Some(self.owned_alive())
    }
}

/// No-descendants default [`DescendantWatch`].
#[derive(Debug, Clone, Copy, Default)]
pub struct NoDescendants;

impl DescendantWatch for NoDescendants {}

/// Teardown information handed to [`SessionCleanup::teardown`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeardownInfo {
    pub session_id: SessionId,
    pub cancelled: bool,
    pub exit_code: Option<i32>,
    pub descendants_remaining: bool,
}

/// Teardown hook invoked exactly once per session, right before PTY teardown
/// (cancel-during-starting included). The daemon wires platform group
/// teardown here (spec §7: recheck identity, use the owned OS group first).
pub trait SessionCleanup: Send + Sync {
    fn teardown(&self, info: &TeardownInfo);
}

/// No-op default [`SessionCleanup`].
#[derive(Debug, Clone, Copy, Default)]
pub struct NoopCleanup;

impl SessionCleanup for NoopCleanup {
    fn teardown(&self, _info: &TeardownInfo) {}
}

// ---------------------------------------------------------------------------
// Public state

/// Lifecycle of one session actor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionLifecycle {
    Starting,
    Running,
    Draining,
    Finalized,
}

/// Consistent snapshot of actor-visible state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionStatus {
    pub session_id: SessionId,
    pub lifecycle: SessionLifecycle,
    pub epoch: String,
    pub exit_code: Option<i32>,
    pub cancelled: bool,
    pub descendants_remaining: bool,
    /// Root process exited (mid-flight signal: the workload may still be
    /// RUNNING with owned descendants alive — spec 02-runner §5).
    pub root_exited: bool,
    pub last_seq: u64,
    pub journal_error: Option<String>,
}

/// Handle-side errors.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ActorError {
    #[error("control mailbox full ({CONTROL_MAILBOX}); retry later")]
    Busy,
    #[error("invalid resize dimensions {cols}x{rows}")]
    InvalidDimensions { cols: u16, rows: u16 },
    #[error(transparent)]
    Input(#[from] InputQueueError),
    #[error("session is shutting down")]
    ShuttingDown,
    #[error("terminal input write outcome is unknown; do not automatically retry")]
    InputOutcomeUnknown,
    /// The foreground program has not read its tty input for `blocked_ms`
    /// (queue full in raw mode: hung, busy or stopped). New input is refused
    /// instead of piling up behind the stalled write (it would otherwise be
    /// acknowledged as queued and land, all at once, much later).
    #[error("terminal input stalled for {blocked_ms} ms: the program is not reading input")]
    InputStalled { blocked_ms: u64 },
    /// Review-gated input refused; no byte of it was written.
    #[error("review-gated input refused before any byte was written: {0:?}")]
    Refused(GuardRefusal),
}

/// How long the RPC side waits past a guarded chunk's deadline before it
/// abandons the chunk (the writer may be busy with earlier input).
const GUARDED_REPLY_GRACE: Duration = Duration::from_millis(250);
/// Wait for the tail of a guarded chunk whose first bytes are committed.
const GUARDED_TAIL_WAIT: Duration = Duration::from_secs(2);
/// Backoff while a guarded chunk waits for room in the tty input queue.
const GUARDED_RETRY_MIN_MS: u64 = 5;
const GUARDED_RETRY_MAX_MS: u64 = 50;

/// A write stalled this long (tty input queue full, no progress) makes the
/// handle refuse new input with [`ActorError::InputStalled`].
pub const INPUT_STALL_REJECT: Duration = Duration::from_millis(2_000);

/// Result of an input write request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputReply {
    /// Queued for the writer thread.
    Queued { bytes: u32 },
    /// The PTY write **completed** before the reply (W2: ADR-5 해소) —
    /// `bytes`는 실제 기록 바이트 수.
    Written { bytes: u32 },
    /// Duplicate input_id: nothing new written, remembered outcome returned.
    Replayed { outcome: InputOutcome },
}

/// Writes a review-gated chunk (writer thread). Nothing is written unless, at
/// the write itself, every byte the reader took from the PTY carries a journal
/// seq, none of those records is newer than the reviewed seq, no output waits
/// in the kernel, and the caller's condition holds. Once the first byte is in,
/// the rest of the same reviewed input follows like normal input.
fn write_guarded_chunk(
    pty: &PtyHandle,
    shared: &Shared,
    chunk: &InputChunk,
    guard: &ChunkGuard,
) -> InputOutcome {
    if !guard.claim() {
        return InputOutcome::Refused(GuardRefusal::Expired);
    }
    // Process ownership does not require quiet output. Recheck on the
    // writer thread, not just before placing the chunk on the queue.
    if guard.process_only() {
        return match pty.write_input_while(&chunk.bytes, |written| {
            Instant::now() < guard.deadline() && guard.allowed_at(written)
        }) {
            Ok(n) if n == chunk.bytes.len() => InputOutcome::Accepted(n as u32),
            Ok(0) if Instant::now() >= guard.deadline() => {
                InputOutcome::Refused(GuardRefusal::Expired)
            }
            Ok(0) => InputOutcome::Refused(GuardRefusal::NotAllowed),
            _ => InputOutcome::Unknown,
        };
    }
    let mut backoff_ms = GUARDED_RETRY_MIN_MS;
    loop {
        let now = Instant::now();
        if now >= guard.deadline() {
            return InputOutcome::Refused(GuardRefusal::Expired);
        }
        let attempt = pty.try_guarded_write(&chunk.bytes, |intake_bytes| {
            // `journaled_bytes` is published after `last_output_seq`, so once
            // it matches the intake count the seq load sees the newest record.
            if shared.journaled_bytes.load(Ordering::Acquire) != intake_bytes
                || shared.last_output_seq.load(Ordering::Acquire) > guard.expected_output_seq()
            {
                return Err(GuardRefusal::OutputChanged);
            }
            if guard.allowed() {
                Ok(())
            } else {
                Err(GuardRefusal::NotAllowed)
            }
        });
        match attempt {
            GuardedAttempt::Written(n) if n >= chunk.bytes.len() => {
                return InputOutcome::Accepted(n as u32)
            }
            GuardedAttempt::Written(n) => {
                return match pty.write_input(&chunk.bytes[n..]) {
                    Ok(rest) => InputOutcome::Accepted((n + rest) as u32),
                    Err(_) => InputOutcome::Unknown,
                };
            }
            GuardedAttempt::WouldBlock => {
                let left = guard.deadline().saturating_duration_since(now);
                std::thread::sleep(Duration::from_millis(backoff_ms).min(left));
                backoff_ms = (backoff_ms * 2).min(GUARDED_RETRY_MAX_MS);
            }
            GuardedAttempt::Refused(refusal) => return InputOutcome::Refused(refusal),
        }
    }
}

/// Runs a queued command as text, a pause, and Enter without allowing another
/// queued write to run between those steps. Normal input stays a single write.
fn write_queued_input<E>(
    chunk: &InputChunk,
    mut write: impl FnMut(&[u8]) -> Result<usize, E>,
    pause: impl FnOnce(Duration),
) -> Result<usize, E> {
    if let Some(delay) = chunk.submit_delay {
        if chunk.bytes.last() == Some(&b'\r') {
            let (text, enter) = chunk.bytes.split_at(chunk.bytes.len() - 1);
            let written = if text.is_empty() { 0 } else { write(text)? };
            if !text.is_empty() {
                pause(delay);
            }
            return write(enter).map(|n| written + n);
        }
    }
    write(&chunk.bytes)
}

/// input_id별 쓰기 완료 대기자(W2: `session.input` 완료 응답).
/// writer 스레드가 결과를 알리는 순간 fan-out한다. 대기자가 이미 떠난
/// send 실패는 조용히 무시된다(수신기 drop).
pub struct WriteCompletions {
    waiters: Mutex<std::collections::HashMap<String, Vec<std::sync::mpsc::Sender<InputOutcome>>>>,
}

impl WriteCompletions {
    pub fn new() -> Self {
        Self {
            waiters: Mutex::new(std::collections::HashMap::new()),
        }
    }

    /// 대기자 등록 — enqueue **전에** 호출해야 완료를 놓치지 않는다.
    fn register(&self, input_id: &str) -> std::sync::mpsc::Receiver<InputOutcome> {
        let (tx, rx) = std::sync::mpsc::channel();
        self.waiters
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .entry(input_id.to_string())
            .or_default()
            .push(tx);
        rx
    }

    /// 대기자 해제 — enqueue가 실패했거나 대기가 타임아웃해 완료 통지가
    /// 영영 오지 않는 경로에서 호출한다. 이걸 빼면 거부된 입력마다 맵에
    /// 항목이 하나씩 쌓여 세션 수명 내내 남는다(입력 큐가 가득 찼거나
    /// 큐가 shutdown된 뒤의 입력이 전부 여기에 해당한다).
    ///
    /// 한 input_id의 동시 대기자는 최대 하나다 — `InputDedup::begin`이
    /// 중복 id를 `Replay`로 돌려보내므로 두 번째 등록 자체가 없다. 따라서
    /// 항목 전체를 지워도 남의 대기자를 잃지 않는다.
    fn unregister(&self, input_id: &str) {
        self.waiters
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(input_id);
    }

    /// writer가 완료를 알린다.
    fn complete(&self, input_id: &str, outcome: InputOutcome) {
        let senders = self
            .waiters
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(input_id);
        if let Some(senders) = senders {
            for tx in senders {
                let _ = tx.send(outcome);
            }
        }
    }
}

impl Default for WriteCompletions {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------
// Control plane (internal)

enum Control {
    Resize {
        cols: u16,
        rows: u16,
    },
    SetOwner {
        reply: std::sync::mpsc::Sender<String>,
    },
}

struct Shared {
    session_id: SessionId,
    control_tx: SyncSender<Control>,
    actor_thread: OnceLock<std::thread::Thread>,
    cancel: Arc<AtomicBool>,
    status: Mutex<SessionStatus>,
    dedup: Arc<Mutex<InputDedup>>,
    /// input_id별 쓰기 완료 통지(W2: write_input_await).
    completions: Arc<WriteCompletions>,
    /// The pty's input-stall marker ([`PtyHandle::input_blocked_marker`]).
    input_blocked: Arc<std::sync::atomic::AtomicU64>,
    /// For [`SessionActorHandle::input_side`] — weak, so a handle never keeps
    /// the pty open.
    pty: std::sync::Weak<PtyHandle>,
    /// Output bytes accounted for in the journal (guarded writes compare this
    /// with the pty's intake count): journaled, or lost from a degraded
    /// journal's stash ([`Shared::note_output_lost`]).
    journaled_bytes: AtomicU64,
    /// Seq of the newest journaled OUTPUT record (resizes excluded); 0 = none.
    last_output_seq: AtomicU64,
}

impl Shared {
    /// Publish one journaled output record: seq first, byte count second
    /// (the guarded check reads them in the opposite order).
    fn note_output_journaled(&self, seq: u64, len: usize) {
        self.last_output_seq.store(seq, Ordering::Release);
        self.journaled_bytes.fetch_add(len as u64, Ordering::AcqRel);
    }

    /// Output dropped from the degraded-journal stash never gets a seq. It
    /// sits right after the newest assigned seq, so a review at or before that
    /// seq stays refused, while one that saw a later record can still pass.
    fn note_output_lost(&self, len: usize) {
        let next = self
            .status
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .last_seq
            + 1;
        self.last_output_seq.fetch_max(next, Ordering::AcqRel);
        self.journaled_bytes.fetch_add(len as u64, Ordering::AcqRel);
    }

    fn wake_actor(&self) {
        if let Some(thread) = self.actor_thread.get() {
            thread.unpark();
        }
    }

    fn update_status(&self, mutate: impl FnOnce(&mut SessionStatus)) {
        let mut status = self.status.lock().unwrap_or_else(|p| p.into_inner());
        mutate(&mut status);
    }

    fn status_snapshot(&self) -> SessionStatus {
        self.status
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }
}

// ---------------------------------------------------------------------------
// Handle

/// Cloneable driver handle for one session (the daemon holds one per
/// session; the UI bridge only sees RPCs, never this type directly).
pub struct SessionActorHandle {
    shared: Arc<Shared>,
    input: Arc<InputQueue>,
}

impl SessionActorHandle {
    pub fn session_id(&self) -> SessionId {
        self.shared.session_id.clone()
    }

    /// Queue one input write (≤ 4 KiB; the idempotency id is deduplicated
    /// against the last 256 outcomes). Chunk-size/queue-cap violations map
    /// to `ActorError::Input`; a full queue is the input-path `BUSY`.
    pub fn write_input(&self, input_id: &str, data: &[u8]) -> Result<InputReply, ActorError> {
        let mut dedup = self.shared.dedup.lock().unwrap_or_else(|p| p.into_inner());
        // Dedup 재생이 막힘 거절보다 먼저다: INPUT_OUTCOME_UNKNOWN 뒤의 재전송이
        // Stall 거절로 뒤바뀌면 클라이언트는 실제로는 성공한 쓰기를 "안 갔다"고
        // 오판한다(멱등 계약). 거절로 끝나면 dedup 자리를 돌려놓는다 — 재시도가
        // 새 입력으로 보이게(아래 enqueue 실패 경로와 같은 규율).
        if let DedupBegin::Replay(outcome) = dedup.begin(input_id) {
            return Ok(InputReply::Replayed { outcome });
        }
        if let Err(e) = self.refuse_if_stalled() {
            dedup.abort(input_id);
            return Err(e);
        }
        match self.input.try_enqueue(input_id, data) {
            Ok(()) => Ok(InputReply::Queued {
                bytes: data.len() as u32,
            }),
            Err(e) => {
                // Nothing reached the writer: forget the id so a retry is
                // treated as fresh rather than forever InFlight.
                dedup.abort(input_id);
                Err(ActorError::Input(e))
            }
        }
    }

    /// `write_input` + 완료 대기(W2: `session.input` 완료 응답 — ADR-5).
    /// enqueue **전에** 대기자를 등록해 완료 경쟁을 없앤다. `timeout` 안에
    /// PTY 쓰기가 끝나면 `Written`(실제 기록 바이트), 못 끝나면 `Queued`
    /// (정직한 종전 응답), 쓰기 실패는 결과 불명 오류로 표면화한다(입력 경로는
    /// 재전송하지 않는다 — §6).
    pub fn write_input_await(
        &self,
        input_id: &str,
        data: &[u8],
        timeout: std::time::Duration,
    ) -> Result<InputReply, ActorError> {
        self.write_input_await_inner(input_id, data, None, None, timeout, ())
    }

    /// Snapshot this session's input order before composing an AI response.
    pub fn input_revision(&self) -> u64 {
        self.input.revision()
    }

    /// Refuse without queueing if a different input has taken this turn.
    pub fn write_input_at_revision_await(
        &self,
        input_id: &str,
        data: &[u8],
        expected: u64,
        timeout: Duration,
    ) -> Result<InputReply, ActorError> {
        self.write_owned_input_await(input_id, data, expected, timeout, ())
    }

    /// Keep the caller's ownership lock through the revision check and enqueue,
    /// never through the potentially blocking wait for PTY completion.
    pub fn write_owned_input_await<G>(
        &self,
        input_id: &str,
        data: &[u8],
        expected: u64,
        timeout: Duration,
        ownership: G,
    ) -> Result<InputReply, ActorError> {
        self.write_input_await_inner(input_id, data, None, Some(expected), timeout, ownership)
    }

    /// Queue the text and a separate Enter as one indivisible input operation.
    /// The pause starts after the text actually reaches the PTY writer.
    pub fn write_input_then_enter_await(
        &self,
        input_id: &str,
        text: &[u8],
        delay: Duration,
        timeout: Duration,
    ) -> Result<InputReply, ActorError> {
        let len = text.len().saturating_add(1);
        if len > crate::input::MAX_CHUNK_BYTES {
            return Err(ActorError::Input(InputQueueError::ChunkTooLarge {
                len,
                max: crate::input::MAX_CHUNK_BYTES,
            }));
        }
        let mut data = Vec::with_capacity(len);
        data.extend_from_slice(text);
        data.push(b'\r');
        self.write_input_await_inner(input_id, &data, Some(delay), None, timeout, ())
    }

    /// Capture the current terminal input process before starting an AI request.
    pub fn input_process(&self) -> Option<u32> {
        self.shared.pty.upgrade()?.input_process()
    }

    /// Check revision and enqueue under the caller's ownership locks. Even
    /// queued bytes are conditional on the process still owning the PTY.
    pub fn write_process_input_await<G>(
        &self,
        input_id: &str,
        data: &[u8],
        expected: u64,
        window: Duration,
        ownership: G,
        owns_process: impl Fn(u32) -> bool + Send + Sync + 'static,
    ) -> Result<InputReply, ActorError> {
        self.write_process_input_with_progress(
            input_id,
            data,
            expected,
            window,
            ownership,
            move |pid, _| owns_process(pid),
        )
    }

    /// Recheck the foreground process on every write. The second argument to
    /// `allowed` is the byte count already accepted from this chunk.
    pub fn write_process_input_with_progress<G>(
        &self,
        input_id: &str,
        data: &[u8],
        expected: u64,
        window: Duration,
        ownership: G,
        allowed: impl Fn(u32, usize) -> bool + Send + Sync + 'static,
    ) -> Result<InputReply, ActorError> {
        let pty = self.shared.pty.clone();
        let allowed = move |written| {
            let Some(pty) = pty.upgrade() else {
                return false;
            };
            pty.input_process()
                .is_some_and(|pid| allowed(pid, written) && pty.input_process() == Some(pid))
        };
        let guard = ChunkGuard::with_condition(None, allowed, Instant::now() + window);
        self.enqueue_checked(input_id, data, guard, Some(expected), window, ownership)
    }

    /// A reviewed insertion must match both the displayed output and the input
    /// queue (including keys that the terminal never echoed).
    pub fn write_reviewed_input_await<G>(
        &self,
        input_id: &str,
        data: &[u8],
        expected: (u64, u64),
        ownership: G,
        allowed: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Result<InputReply, ActorError> {
        let (input_revision, output_seq) = expected;
        let window = Duration::from_millis(750);
        let guard = ChunkGuard::new(output_seq, allowed, Instant::now() + window);
        self.enqueue_checked(
            input_id,
            data,
            guard,
            Some(input_revision),
            window,
            ownership,
        )
    }

    /// Review-gated input (`summary.draft_send`). `data` (≤ 4 KiB) is written
    /// only if, at the write itself, no output newer than
    /// `expected_output_seq` exists — journaled, read but not yet journaled,
    /// or still pending in the kernel — and `allowed` holds; the writer checks
    /// both while output intake is fenced, so new output cannot slip between
    /// the check and the write. `window` bounds how long the program may take
    /// to accept the first byte. The answer is definite: `Written`,
    /// [`ActorError::Refused`] or another refusal (nothing written), or
    /// [`ActorError::InputOutcomeUnknown`] (the tail of a committed chunk
    /// failed or is still pending). A duplicate id replays its outcome.
    pub fn write_input_guarded_await(
        &self,
        input_id: &str,
        data: &[u8],
        expected_output_seq: u64,
        allowed: impl Fn() -> bool + Send + Sync + 'static,
        window: Duration,
    ) -> Result<InputReply, ActorError> {
        let guard = ChunkGuard::new(expected_output_seq, allowed, Instant::now() + window);
        self.enqueue_checked(input_id, data, guard, None, window, ())
    }

    fn enqueue_checked<G>(
        &self,
        input_id: &str,
        data: &[u8],
        guard: ChunkGuard,
        revision: Option<u64>,
        window: Duration,
        ownership: G,
    ) -> Result<InputReply, ActorError> {
        let mut dedup = self.shared.dedup.lock().unwrap_or_else(|p| p.into_inner());
        // Only summary.draft_send uses an output guard without an input
        // revision. Process and reviewed insertions retain their rolling ring.
        let begin = match revision {
            None => dedup.begin_draft(input_id)?,
            Some(_) => dedup.begin_guarded(input_id),
        };
        if let DedupBegin::Replay(outcome) = begin {
            return Ok(InputReply::Replayed { outcome });
        }
        if let Err(e) = self.refuse_if_stalled() {
            dedup.abort_guarded(input_id);
            return Err(e);
        }
        let rx = self.shared.completions.register(input_id);
        if let Err(e) =
            self.input
                .try_enqueue_chunk(input_id, data, None, Some(guard.clone()), revision)
        {
            self.shared.completions.unregister(input_id);
            dedup.abort_guarded(input_id);
            return Err(ActorError::Input(e));
        }
        drop(dedup);
        drop(ownership);
        let finish = |outcome| match outcome {
            InputOutcome::Accepted(bytes) => Ok(InputReply::Written { bytes }),
            InputOutcome::Refused(refusal) => Err(ActorError::Refused(refusal)),
            InputOutcome::Unknown | InputOutcome::InFlight => Err(ActorError::InputOutcomeUnknown),
        };
        if let Ok(outcome) = rx.recv_timeout(window + GUARDED_REPLY_GRACE) {
            return finish(outcome);
        }
        if guard.abandon() {
            // The writer never reached the chunk and now never will write it.
            self.shared.completions.unregister(input_id);
            self.shared
                .dedup
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .refused_guarded(input_id, GuardRefusal::Expired);
            return Err(ActorError::Refused(GuardRefusal::Expired));
        }
        // Claimed: the first attempt ends by the deadline, so only the tail of
        // a committed chunk can still be running.
        let outcome = rx.recv_timeout(GUARDED_TAIL_WAIT);
        self.shared.completions.unregister(input_id);
        match outcome {
            Ok(outcome) => finish(outcome),
            Err(_) => Err(ActorError::InputOutcomeUnknown),
        }
    }

    fn write_input_await_inner<G>(
        &self,
        input_id: &str,
        data: &[u8],
        submit_delay: Option<Duration>,
        expected_revision: Option<u64>,
        timeout: Duration,
        ownership: G,
    ) -> Result<InputReply, ActorError> {
        let mut dedup = self.shared.dedup.lock().unwrap_or_else(|p| p.into_inner());
        // 재생이 막힘 거절보다 먼저다(`write_input`과 같은 이유). 거절로 끝나면
        // dedup 자리를 돌려놓는다.
        if let DedupBegin::Replay(outcome) = dedup.begin(input_id) {
            return Ok(InputReply::Replayed { outcome });
        }
        if let Err(e) = self.refuse_if_stalled() {
            dedup.abort(input_id);
            return Err(e);
        }
        // 등록 → enqueue 순서가 경쟁을 없앤다: writer가 그새 끝내도
        // channel에 이미 쌓여 있어 recv로 받는다.
        let rx = self.shared.completions.register(input_id);
        match self
            .input
            .try_enqueue_chunk(input_id, data, submit_delay, None, expected_revision)
        {
            Ok(()) => {}
            Err(e) => {
                // 아무것도 writer에 닿지 않았다: 완료 통지가 올 리 없으니
                // 대기자도 같이 거둔다(그러지 않으면 거부 한 번당 항목 하나).
                self.shared.completions.unregister(input_id);
                dedup.abort(input_id);
                return Err(ActorError::Input(e));
            }
        }
        drop(dedup);
        drop(ownership);
        match rx.recv_timeout(timeout) {
            Ok(InputOutcome::Accepted(n)) => Ok(InputReply::Written { bytes: n }),
            Ok(InputOutcome::Unknown) => Err(ActorError::InputOutcomeUnknown),
            Ok(InputOutcome::InFlight) => Ok(InputReply::Queued {
                bytes: data.len() as u32,
            }),
            // Only review-gated chunks are refused; this chunk had no guard.
            Ok(InputOutcome::Refused(refusal)) => Err(ActorError::Refused(refusal)),
            Err(_) => {
                // 타임아웃/송신자 소멸: 큐가 shutdown되면 남은 청크는
                // 영영 `complete()`에 닿지 않는다 — 대기자를 여기서 거둔다.
                self.shared.completions.unregister(input_id);
                Ok(InputReply::Queued {
                    bytes: data.len() as u32,
                })
            }
        }
    }

    /// Feed a paste through the bounded queue (1 MiB cap with file-transfer
    /// guidance, 4 KiB chunk split, bracketed-paste markers optional).
    /// Returns the bytes actually queued (non-blocking variant semantics).
    pub fn feed_paste(
        &self,
        input_id: &str,
        data: &[u8],
        bracketed: bool,
    ) -> Result<usize, ActorError> {
        let mut dedup = self.shared.dedup.lock().unwrap_or_else(|p| p.into_inner());
        // 재생이 막힘 거절보다 먼저다(`write_input`과 같은 이유).
        if let DedupBegin::Replay(outcome) = dedup.begin(input_id) {
            return match outcome {
                InputOutcome::Accepted(bytes) => Ok(bytes as usize),
                _ => Ok(0),
            };
        }
        if let Err(e) = self.refuse_if_stalled() {
            dedup.abort(input_id);
            return Err(e);
        }
        match self.input.feed_paste(input_id, data, bracketed) {
            Ok(queued) => Ok(queued),
            Err(e) => {
                dedup.abort(input_id);
                Err(ActorError::Input(e))
            }
        }
    }

    /// How long the in-progress input write has been stalled on a full tty
    /// input queue (`None` while input flows). Diagnostics and the input
    /// path's fast refusal read this.
    pub fn input_blocked_for(&self) -> Option<Duration> {
        crate::pty::input_blocked_for(&self.shared.input_blocked)
    }

    fn refuse_if_stalled(&self) -> Result<(), ActorError> {
        match self.input_blocked_for() {
            Some(blocked) if blocked >= INPUT_STALL_REJECT => Err(ActorError::InputStalled {
                blocked_ms: blocked.as_millis() as u64,
            }),
            _ => Ok(()),
        }
    }

    /// Request a resize (validated 2..=1000 at the handle; the actor then
    /// applies after idle immediately, coalesces follow-ups within 16 ms).
    /// [`PtyHandle::input_side`]; `None` once the pty is gone.
    #[cfg(unix)]
    pub fn input_side(&self) -> Option<crate::pty::InputSide> {
        self.shared.pty.upgrade()?.input_side()
    }

    /// Ordinary control op: `Busy` when the 128 mailbox slots are taken;
    /// cancel still works in that state.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), ActorError> {
        validate_size(cols, rows).map_err(|_| ActorError::InvalidDimensions { cols, rows })?;
        self.try_send_control(Control::Resize { cols, rows })
    }

    /// Change the input owner (attach/owner change): rotates the epoch UUID
    /// inside the actor loop and returns the new epoch.
    pub fn set_owner(&self, view: &str) -> Result<String, ActorError> {
        let (reply_tx, reply_rx) = std::sync::mpsc::channel();
        self.try_send_control(Control::SetOwner { reply: reply_tx })?;
        let _ = view; // ownership bookkeeping beyond epoch rotation lands with I07 flow ledger
        reply_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| ActorError::ShuttingDown)
    }

    /// Cancel the session. NEVER touches the mailbox: the flag is read every
    /// loop iteration even when control is saturated (spec §2).
    pub fn cancel(&self) {
        self.shared.cancel.store(true, Ordering::Release);
        self.shared.wake_actor();
    }

    pub fn is_cancelled(&self) -> bool {
        self.shared.cancel.load(Ordering::Acquire)
    }

    /// Current epoch UUID (rotates on owner change).
    pub fn epoch(&self) -> String {
        self.shared.status_snapshot().epoch
    }

    /// Current status snapshot.
    pub fn status(&self) -> SessionStatus {
        self.shared.status_snapshot()
    }

    /// Poll until the predicate holds on the visible status (driver/test
    /// convenience). Returns the matching snapshot or `None` on timeout.
    pub fn wait_status(
        &self,
        timeout: Duration,
        pred: impl Fn(&SessionStatus) -> bool,
    ) -> Option<SessionStatus> {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            let status = self.status();
            if pred(&status) {
                return Some(status);
            }
            if std::time::Instant::now() >= deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Wait until the session finalized.
    pub fn wait_finalized(&self, timeout: Duration) -> Option<SessionStatus> {
        self.wait_status(timeout, |s| s.lifecycle == SessionLifecycle::Finalized)
    }

    fn try_send_control(&self, msg: Control) -> Result<(), ActorError> {
        match self.shared.control_tx.try_send(msg) {
            Ok(()) => {
                self.shared.wake_actor();
                Ok(())
            }
            Err(TrySendError::Full(_)) => Err(ActorError::Busy),
            Err(TrySendError::Disconnected(_)) => Err(ActorError::ShuttingDown),
        }
    }
}

// ---------------------------------------------------------------------------
// Config + start

/// Everything the actor owns for one session. Defaults: MemJournal,
/// DiscardSink, NoopCleanup, NoDescendants, SystemClock, 100 ms exit poll,
/// 2 s drain timeout.
pub struct SessionActorConfig {
    pub session_id: SessionId,
    pub initial_cols: u16,
    pub initial_rows: u16,
    pub pty: Arc<PtyHandle>,
    pub journal: Box<dyn JournalSink>,
    pub sink: Box<dyn OutputSink>,
    pub cleanup: Arc<dyn SessionCleanup>,
    pub descendants: Arc<dyn DescendantWatch>,
    pub clock: Arc<dyn Clock>,
    pub exit_poll_interval: Duration,
    pub drain_timeout: Duration,
    /// 레코드 병합 창. reader는 쉬어 있던 뒤의 첫 조각을 바로 보내고, 이어지는
    /// 조각은 이 창마다 하나의 레코드로 묶는다(스트림이 계속되는 한).
    pub coalesce_window: Duration,
}

impl SessionActorConfig {
    pub fn new(
        session_id: SessionId,
        initial_cols: u16,
        initial_rows: u16,
        pty: Arc<PtyHandle>,
    ) -> Self {
        Self {
            session_id,
            initial_cols,
            initial_rows,
            pty,
            journal: Box::new(MemJournal::new()),
            sink: Box::new(DiscardSink),
            cleanup: Arc::new(NoopCleanup),
            descendants: Arc::new(NoDescendants),
            clock: Arc::new(SystemClock),
            exit_poll_interval: DEFAULT_EXIT_POLL_INTERVAL,
            drain_timeout: DEFAULT_DRAIN_TIMEOUT,
            coalesce_window: DEFAULT_COALESCE_WINDOW,
        }
    }
}

/// Reader→actor payload (16 KiB chunks or the terminal EOF marker).
enum LoopInput {
    Bytes(Vec<u8>),
    Eof,
}

/// Start the session: spawns the reader thread, writer thread and the actor
/// loop. Returns the driver handle plus the actor join handle; the daemon
/// drives one dedicated thread per session and `join()` yields the final
/// status.
pub fn start(
    config: SessionActorConfig,
) -> (SessionActorHandle, std::thread::JoinHandle<SessionStatus>) {
    let SessionActorConfig {
        session_id,
        initial_cols,
        initial_rows,
        pty,
        journal,
        sink,
        cleanup,
        descendants,
        clock,
        exit_poll_interval,
        drain_timeout,
        coalesce_window,
    } = config;

    let (control_tx, control_rx) = std::sync::mpsc::sync_channel::<Control>(CONTROL_MAILBOX);
    let (reader_tx, reader_rx) = std::sync::mpsc::sync_channel::<LoopInput>(READER_CHANNEL_CHUNKS);
    let cancel = Arc::new(AtomicBool::new(false));
    let dedup = Arc::new(Mutex::new(InputDedup::new()));
    let completions = Arc::new(WriteCompletions::new());

    let epoch = uuid::Uuid::new_v4().to_string();
    let shared = Arc::new(Shared {
        session_id: session_id.clone(),
        control_tx,
        actor_thread: OnceLock::new(),
        cancel: Arc::clone(&cancel),
        completions: Arc::clone(&completions),
        input_blocked: pty.input_blocked_marker(),
        pty: Arc::downgrade(&pty),
        status: Mutex::new(SessionStatus {
            session_id: session_id.clone(),
            lifecycle: SessionLifecycle::Starting,
            epoch: epoch.clone(),
            exit_code: None,
            cancelled: false,
            descendants_remaining: false,
            root_exited: false,
            last_seq: 0,
            journal_error: None,
        }),
        dedup: Arc::clone(&dedup),
        journaled_bytes: AtomicU64::new(0),
        last_output_seq: AtomicU64::new(0),
    });

    let input = Arc::new(InputQueue::new());
    let handle = SessionActorHandle {
        shared: Arc::clone(&shared),
        input: Arc::clone(&input),
    };

    // Reader thread: pty master -> bounded chunk channel.
    // Windows has no timed PTY read (see `PtyRead`): a record stays one read.
    let coalesce = cfg!(not(windows)) && !coalesce_window.is_zero();
    let reader_pty = Arc::clone(&pty);
    let reader_cancel = Arc::clone(&cancel);
    let reader_shared = Arc::clone(&shared);
    let reader_thread = std::thread::Builder::new()
        .name(format!("pty-reader-{session_id}"))
        .spawn(move || {
            let send = |event| {
                let sent = reader_tx.send(event).is_ok();
                if sent {
                    // Wake AFTER enqueueing, so a wake just before park is
                    // retained and the actor always sees the new record.
                    reader_shared.wake_actor();
                }
                sent
            };
            let mut reader = match reader_pty.reader() {
                Ok(r) => r,
                Err(_) => {
                    send(LoopInput::Eof);
                    return;
                }
            };
            let mut buf = [0u8; 16 * 1024]; // spec §2: max 16 KiB per read
            loop {
                if reader_cancel.load(Ordering::Acquire) {
                    return;
                }
                match reader.read(&mut buf) {
                    Ok(0) => {
                        send(LoopInput::Eof);
                        return;
                    }
                    Ok(n) => {
                        // Blocking send: the bounded channel plus the OS
                        // buffer provide backpressure; the actor drops its
                        // receiver on finalize, which unblocks us.
                        if !send(LoopInput::Bytes(buf[..n].to_vec())) {
                            return;
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => {
                        // Master closed or terminal destroyed: treat as EOF.
                        send(LoopInput::Eof);
                        return;
                    }
                }
                // The first chunk is out at once. What follows inside the
                // window becomes one record, window after window while the
                // stream stays continuous: a TUI redraw's dozens of tiny
                // writes stop costing a journal record, a frame and an IPC
                // message each (measured: PTY records average 171 bytes).
                if !coalesce {
                    continue;
                }
                loop {
                    let deadline = Instant::now() + coalesce_window;
                    let mut filled = 0usize;
                    let mut eof = false;
                    while filled < buf.len() {
                        let left = deadline.saturating_duration_since(Instant::now());
                        if left.is_zero() {
                            break;
                        }
                        match reader.read_within(&mut buf[filled..], left) {
                            Ok(0) => eof = true,
                            Ok(n) => {
                                filled += n;
                                continue;
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                            // Master closed or terminal destroyed.
                            Err(_) => eof = true,
                        }
                        break;
                    }
                    if filled > 0 && !send(LoopInput::Bytes(buf[..filled].to_vec())) {
                        return;
                    }
                    if eof {
                        send(LoopInput::Eof);
                        return;
                    }
                    if filled == 0 {
                        // The stream paused for a whole window: back to the
                        // blocking read, so the next first chunk goes out at once.
                        break;
                    }
                }
            }
        })
        .expect("spawn pty reader thread");

    // Writer thread: input queue -> pty (single outstanding write).
    let writer_pty = Arc::clone(&pty);
    let writer_dedup = Arc::clone(&dedup);
    let writer_input = Arc::clone(&input);
    let writer_completions = Arc::clone(&completions);
    let writer_shared = Arc::clone(&shared);
    let writer_thread = std::thread::Builder::new()
        .name(format!("pty-writer-{session_id}"))
        .spawn(move || {
            loop {
                let Some(chunk) = writer_input.wait_pop() else {
                    return;
                };
                // One outstanding write at a time: this thread is the only
                // producer of pty writes, and it writes one whole chunk.
                let outcome = match &chunk.guard {
                    Some(guard) => write_guarded_chunk(&writer_pty, &writer_shared, &chunk, guard),
                    None => match write_queued_input(
                        &chunk,
                        |bytes| writer_pty.write_input(bytes),
                        std::thread::sleep,
                    ) {
                        Ok(n) => InputOutcome::Accepted(n as u32),
                        // Write failed after (at most partial) bytes went out:
                        // outcome unknown, bridge never re-sends automatically.
                        Err(_) => InputOutcome::Unknown,
                    },
                };
                let mut dedup = writer_dedup.lock().unwrap_or_else(|p| p.into_inner());
                // Guarded completions update the draft table or the guarded ring.
                match (&chunk.guard, outcome) {
                    (Some(_), InputOutcome::Accepted(n)) => {
                        dedup.complete_guarded(&chunk.input_id, n)
                    }
                    (Some(_), InputOutcome::Unknown) => dedup.unknown_guarded(&chunk.input_id),
                    (Some(_), InputOutcome::Refused(refusal)) => {
                        dedup.refused_guarded(&chunk.input_id, refusal)
                    }
                    (None, InputOutcome::Accepted(n)) => dedup.complete(&chunk.input_id, n),
                    (None, InputOutcome::Unknown) => dedup.unknown(&chunk.input_id),
                    (None, InputOutcome::Refused(refusal)) => {
                        dedup.refused(&chunk.input_id, refusal)
                    }
                    (_, InputOutcome::InFlight) => {
                        unreachable!("writer maps to final outcomes")
                    }
                }
                // 쓰기 완료 대기자에게 fan-out(W2: write_input_await).
                writer_completions.complete(&chunk.input_id, outcome);
            }
        })
        .expect("spawn pty writer thread");

    // Actor loop thread.
    let loop_shared = Arc::clone(&shared);
    let actor_thread = std::thread::Builder::new()
        .name(format!("pty-actor-{session_id}"))
        .spawn(move || {
            let _ = loop_shared.actor_thread.set(std::thread::current());
            let mut journal = journal;
            let mut sink = sink;
            let mut coalescer = ResizeCoalescer::new(Arc::clone(&clock));
            let mut current_epoch = epoch;
            let mut pending: VecDeque<ActorEvent> = VecDeque::new();
            let mut pending_bytes = 0usize;
            let mut reader_eof = false;
            let mut root_exited = false;
            let mut exit_code: Option<i32> = None;
            let mut drain_started_ms: Option<u64> = None;
            let mut next_exit_poll_ms = 0u64;
            let mut cancelled_at_exit = false;
            let mut journal_err: Option<String> = None;
            let mut journal_fatal = false;
            let mut journal_retry_at_ms: u64 = 0;
            let mut journal_backoff_ms: u64 = JOURNAL_RETRY_MIN_MS;
            let mut journal_stash: VecDeque<StashItem> = VecDeque::new();
            let mut journal_stash_bytes: usize = 0;
            let mut journal_dropped_bytes: u64 = 0;
            let mut announced_running = false;
            let reader_rx = reader_rx;
            let mut last_byte_ms = clock.now_ms();
            // Last reader/control activity: exit polls keep the configured
            // cadence while the session is busy and relax when it goes quiet.
            let mut last_activity_ms = last_byte_ms;
            let mut reader_channel_empty = true;
            // Owned-descendant count, refreshed on the exit-poll cadence
            // while draining (a full process-table walk on macOS — polling
            // it every loop step burned a core per draining session).
            // `None` until the platform answered once.
            let mut owned_alive_known: Option<usize> = None;
            let mut next_owned_poll_ms = 0u64;
            let mut warned_unknown_group = false;

            // Spec §5: the first journal record of a session is the initial
            // size, before any output.
            match journal.append_resize(initial_cols, initial_rows) {
                Ok(seq) => {
                    loop_shared.update_status(|s| s.last_seq = seq);
                    pending.push_back(ActorEvent {
                        seq,
                        epoch: current_epoch.clone(),
                        kind: ActorEventKind::Resize {
                            cols: initial_cols,
                            rows: initial_rows,
                        },
                    });
                }
                Err(e) => {
                    // Same degradation rules as the read loop: the session
                    // cap stops intake for good; transient failures (disk
                    // full, the global budget) stash the initial size record
                    // and retry it before any output.
                    if journal_error_is_fatal(&e) {
                        journal_fatal = true;
                    } else {
                        journal_stash_push(
                            &mut journal_stash,
                            &mut journal_stash_bytes,
                            &mut journal_dropped_bytes,
                            StashItem::Resize {
                                cols: initial_cols,
                                rows: initial_rows,
                            },
                            &loop_shared,
                        );
                    }
                    journal_err = Some(e.to_string());
                    journal_retry_at_ms = clock.now_ms() + journal_backoff_ms;
                    loop_shared.update_status(|s| s.journal_error = journal_err.clone());
                }
            }

            loop {
                // 1. Cancel: independent flag, checked first every iteration,
                //    even when the control mailbox is saturated.
                if loop_shared.cancel.load(Ordering::Acquire) {
                    cancelled_at_exit = true;
                    break;
                }

                // 2. Control plane (bounded; drained without blocking).
                let mut control_seen = false;
                while let Ok(msg) = control_rx.try_recv() {
                    control_seen = true;
                    match msg {
                        Control::Resize { cols, rows } => {
                            let _ = coalescer.submit(cols, rows);
                        }
                        Control::SetOwner { reply } => {
                            // Epoch rotates on attach/owner change (spec §4):
                            // in-flight records keep the old epoch, later
                            // records carry the new one.
                            current_epoch = uuid::Uuid::new_v4().to_string();
                            loop_shared.update_status(|s| s.epoch = current_epoch.clone());
                            let _ = reply.send(current_epoch.clone());
                        }
                    }
                }

                // 3. Exit polling (parameterized try_wait; no wait thread).
                //    The configured cadence while the session is busy or
                //    draining; a quiet session relaxes to IDLE_EXIT_POLL_MS.
                let now_ms = clock.now_ms();
                if now_ms >= next_exit_poll_ms {
                    let busy = drain_started_ms.is_some()
                        || now_ms.saturating_sub(last_activity_ms) < EXIT_POLL_RELAX_AFTER_MS;
                    let interval = exit_poll_interval.as_millis().max(1) as u64;
                    let interval = if busy {
                        interval
                    } else {
                        interval.max(IDLE_EXIT_POLL_MS)
                    };
                    next_exit_poll_ms = now_ms + interval;
                    if !root_exited {
                        match pty.poll_exit() {
                            Ok(Some(status)) => {
                                root_exited = true;
                                exit_code = Some(status.exit_code() as i32);
                                loop_shared.update_status(|s| {
                                    s.exit_code = exit_code;
                                    s.root_exited = true;
                                });
                            }
                            Ok(None) => {}
                            Err(_) => {
                                // Child handle broken: treat root as gone;
                                // exit code stays unknown.
                                root_exited = true;
                                loop_shared.update_status(|s| s.root_exited = true);
                            }
                        }
                    }
                }

                // 4. Reader bytes: journal first, then pending emit. Paused
                //    when the pending buffer is over budget (backpressure
                //    chain: actor -> bounded channel -> reader -> pty OS
                //    buffer). A session-cap journal failure stops intake
                //    entirely; a transient one (I/O, disk full, the global
                //    budget) degrades to a bounded stash with retried,
                //    ordered flushes — a disk-full cascade or a full global
                //    budget must not freeze a session permanently
                //    (02-runner §5 keeps the root running).
                if journal_fatal {
                    reader_eof = true;
                }
                let journal_paused =
                    journal_err.is_some() && !journal_fatal && clock.now_ms() < journal_retry_at_ms;
                let mut reader_seen = false;
                while !reader_eof && !journal_paused && pending_bytes < OUTPUT_HIGH_BYTES {
                    match reader_rx.try_recv() {
                        Ok(LoopInput::Bytes(bytes)) => {
                            reader_seen = true;
                            last_byte_ms = clock.now_ms();
                            reader_channel_empty = false;
                            if journal_err.is_none() {
                                match journal.append_output(&bytes) {
                                    Ok(seq) => {
                                        pending_bytes += bytes.len();
                                        loop_shared.note_output_journaled(seq, bytes.len());
                                        loop_shared.update_status(|s| s.last_seq = seq);
                                        pending.push_back(ActorEvent {
                                            seq,
                                            epoch: current_epoch.clone(),
                                            kind: ActorEventKind::Output(bytes),
                                        });
                                    }
                                    Err(e) => {
                                        if journal_error_is_fatal(&e) {
                                            journal_fatal = true;
                                            reader_eof = true;
                                        } else {
                                            journal_stash_push(
                                                &mut journal_stash,
                                                &mut journal_stash_bytes,
                                                &mut journal_dropped_bytes,
                                                StashItem::Output(bytes),
                                                &loop_shared,
                                            );
                                        }
                                        journal_err =
                                            Some(format!("{e} ({journal_stash_bytes} B unsaved)"));
                                        journal_backoff_ms = (journal_backoff_ms * 2)
                                            .clamp(JOURNAL_RETRY_MIN_MS, JOURNAL_RETRY_MAX_MS);
                                        journal_retry_at_ms = clock.now_ms() + journal_backoff_ms;
                                        loop_shared.update_status(|s| {
                                            s.journal_error = journal_err.clone()
                                        });
                                        break;
                                    }
                                }
                            } else {
                                journal_stash_push(
                                    &mut journal_stash,
                                    &mut journal_stash_bytes,
                                    &mut journal_dropped_bytes,
                                    StashItem::Output(bytes),
                                    &loop_shared,
                                );
                            }
                        }
                        Ok(LoopInput::Eof) | Err(TryRecvError::Disconnected) => {
                            reader_eof = true;
                            // The pty hung up — usually the root just exited:
                            // poll for it now rather than at the next (maybe
                            // relaxed) exit-poll slot.
                            next_exit_poll_ms = 0;
                        }
                        Err(TryRecvError::Empty) => {
                            reader_channel_empty = true;
                            break;
                        }
                    }
                }

                // 4b. Degraded-journal retry: attempt an ordered flush of
                //     the stash (output and resize records keep their seq
                //     order). A full flush clears the degradation; a failure
                //     grows the backoff and leaves the remainder stashed.
                if journal_err.is_some() && !journal_fatal && clock.now_ms() >= journal_retry_at_ms
                {
                    let mut recovered = true;
                    while let Some(item) = journal_stash.pop_front() {
                        journal_stash_bytes -= stash_item_len(&item);
                        let appended = match &item {
                            StashItem::Output(bytes) => journal.append_output(bytes),
                            StashItem::Resize { cols, rows } => journal.append_resize(*cols, *rows),
                        };
                        match appended {
                            Ok(seq) => {
                                loop_shared.update_status(|s| s.last_seq = seq);
                                match item {
                                    StashItem::Output(bytes) => {
                                        pending_bytes += bytes.len();
                                        loop_shared.note_output_journaled(seq, bytes.len());
                                        pending.push_back(ActorEvent {
                                            seq,
                                            epoch: current_epoch.clone(),
                                            kind: ActorEventKind::Output(bytes),
                                        });
                                    }
                                    StashItem::Resize { cols, rows } => {
                                        pending.push_back(ActorEvent {
                                            seq,
                                            epoch: current_epoch.clone(),
                                            kind: ActorEventKind::Resize { cols, rows },
                                        });
                                    }
                                }
                            }
                            Err(e) => {
                                // Not saved: back to the front, for the next retry.
                                journal_stash_bytes += stash_item_len(&item);
                                journal_stash.push_front(item);
                                if journal_error_is_fatal(&e) {
                                    journal_fatal = true;
                                }
                                journal_err = Some(format!(
                                    "{e} ({} KiB unsaved so far)",
                                    journal_stash_bytes / 1024
                                ));
                                journal_backoff_ms =
                                    (journal_backoff_ms * 2).min(JOURNAL_RETRY_MAX_MS);
                                journal_retry_at_ms = clock.now_ms() + journal_backoff_ms;
                                loop_shared
                                    .update_status(|s| s.journal_error = journal_err.clone());
                                recovered = false;
                                break;
                            }
                        }
                    }
                    if recovered && journal_err.is_some() {
                        journal_err = None;
                        journal_backoff_ms = JOURNAL_RETRY_MIN_MS;
                        if journal_dropped_bytes > 0 {
                            tracing::warn!(
                                dropped_bytes = journal_dropped_bytes,
                                "journal recovered; oldest degraded output was dropped"
                            );
                        }
                        loop_shared.update_status(|s| s.journal_error = None);
                    }
                }

                // 5. Coalesced resize, applied AFTER the outputs received so
                //    far (spec §5: emit order == journal order == apply
                //    order). While degraded the resize record joins the
                //    stash instead — appending it directly would reorder the
                //    journal around the stashed outputs.
                if let Some((cols, rows)) = coalescer.poll() {
                    if pty.resize(cols, rows).is_ok() {
                        if journal_err.is_none() {
                            if let Ok(seq) = journal.append_resize(cols, rows) {
                                loop_shared.update_status(|s| s.last_seq = seq);
                                pending.push_back(ActorEvent {
                                    seq,
                                    epoch: current_epoch.clone(),
                                    kind: ActorEventKind::Resize { cols, rows },
                                });
                            }
                        } else {
                            journal_stash_push(
                                &mut journal_stash,
                                &mut journal_stash_bytes,
                                &mut journal_dropped_bytes,
                                StashItem::Resize { cols, rows },
                                &loop_shared,
                            );
                        }
                    }
                }

                // 5b. Journal upkeep on the actor clock: the 250 ms flush
                //     cadence (a final partial burst still reaches the file
                //     after output stops) and budget housekeeping. Ahead of
                //     the emit, so the delivery pump usually finds this
                //     round's records on disk already.
                let flush_due = journal.tick(clock.now_ms());

                // 6. Emit as far as the sink allows. The journal already has
                //    every record, so a blocked sink only lags the cursor.
                while sink.can_send() {
                    match pending.pop_front() {
                        Some(event) => {
                            pending_bytes = pending_bytes.saturating_sub(event_output_len(&event));
                            sink.emit(event);
                        }
                        None => break,
                    }
                }

                // 7. Lifecycle transitions (spec §7: root exit alone is not
                //    completion; wait for the pty to drain and owned
                //    descendants to leave, bounded by the drain timeout).
                //    Unix ptys deliver EOF; ConPTY never does while the
                //    master lives, so "drained" there means output has gone
                //    quiet for DRAIN_QUIESCENCE_MS.
                if !announced_running {
                    announced_running = true;
                    loop_shared.update_status(|s| s.lifecycle = SessionLifecycle::Running);
                }
                //    A journal failure (cap / disk full) only stops intake:
                //    the spec surfaces JOURNAL_LIMIT/DISK_FULL and keeps the
                //    root running (02-runner §5). It is NOT a drain trigger
                //    — with no owned group (plain shells) the drain window
                //    would otherwise expire and finalize `kill()` a live
                //    root two seconds after the cap.
                let drain_trigger = root_exited || (reader_eof && journal_err.is_none());
                // Next drain timer (owned-group poll, quiescence, drain
                // timeout), only the ones still ahead — a passed one must
                // not turn the park into a spin.
                let mut drain_wake_at: Option<u64> = None;
                if drain_trigger {
                    let now = clock.now_ms();
                    if drain_started_ms.is_none() {
                        drain_started_ms = Some(now);
                        next_owned_poll_ms = 0;
                        loop_shared.update_status(|s| s.lifecycle = SessionLifecycle::Draining);
                    }
                    if now >= next_owned_poll_ms {
                        // Inside the drain window, or while output still
                        // flows, the configured cadence; a quiet root-exited
                        // session waiting out long-lived descendants
                        // (RUNNING, 02-runner §5) relaxes like the exit poll.
                        let interval = exit_poll_interval.as_millis().max(1) as u64;
                        let waiting_long = now.saturating_sub(drain_started_ms.unwrap_or(now))
                            >= drain_timeout.as_millis() as u64
                            && now.saturating_sub(last_activity_ms) >= EXIT_POLL_RELAX_AFTER_MS;
                        next_owned_poll_ms = now
                            + if waiting_long {
                                interval.max(IDLE_EXIT_POLL_MS)
                            } else {
                                interval
                            };
                        if let Some(count) = descendants.try_owned_alive() {
                            owned_alive_known = Some(count);
                        }
                    }
                    // Unknown (never answered) is not "empty": the loop keeps
                    // waiting rather than closing a pty whose group it cannot
                    // see. Cancel still ends it.
                    let group_empty = owned_alive_known == Some(0);
                    let quiet = now.saturating_sub(last_byte_ms) >= DRAIN_QUIESCENCE_MS;
                    let drained = root_exited
                        && group_empty
                        && reader_channel_empty
                        && pending.is_empty()
                        && (reader_eof || quiet);
                    let timed_out = now.saturating_sub(drain_started_ms.unwrap_or(0))
                        >= drain_timeout.as_millis() as u64;
                    if timed_out && owned_alive_known.is_none() && !warned_unknown_group {
                        warned_unknown_group = true;
                        tracing::warn!(
                            session = %loop_shared.session_id,
                            "owned-descendant count unknown past the drain timeout; \
                             waiting (cancel ends the session)"
                        );
                    }
                    // Spec 02-runner §5: root exit with owned descendants
                    // alive keeps the workload RUNNING (root_exited=true) —
                    // never an automatic success. The drain timeout only
                    // bounds the wait once the owned group is empty; closing
                    // the master here would kill the descendants on ConPTY
                    // (kill-on-close). Stay in the loop until the last
                    // descendant leaves or the caller cancels.
                    if (drained || timed_out) && group_empty {
                        break;
                    }
                    let mut next = next_owned_poll_ms;
                    if !reader_eof && !quiet {
                        next = next.min(last_byte_ms.saturating_add(DRAIN_QUIESCENCE_MS));
                    }
                    if !timed_out {
                        let started = drain_started_ms.unwrap_or(now);
                        next = next.min(started.saturating_add(drain_timeout.as_millis() as u64));
                    }
                    drain_wake_at = Some(next);
                }

                // 8. Park until the next timer. Reader output, control
                //    messages and cancel unpark the actor at once (the park
                //    permit keeps a wake that lands just before this call),
                //    so a long park costs no output latency — it replaces
                //    the old 2/10 ms polling (100 Hz per idle session). Only
                //    timer work needs a deadline: exit poll, coalesced
                //    resize, degraded-journal retry, journal flush cadence,
                //    drain timers, and a blocked sink's backlog.
                let now = clock.now_ms();
                if reader_seen || control_seen {
                    last_activity_ms = now;
                }
                let mut wake_at = now.saturating_add(MAX_PARK_MS);
                if !root_exited {
                    wake_at = wake_at.min(next_exit_poll_ms);
                }
                if let Some(fire_at) = coalescer.next_fire_ms() {
                    wake_at = wake_at.min(fire_at);
                }
                if journal_err.is_some() && !journal_fatal {
                    wake_at = wake_at.min(journal_retry_at_ms);
                }
                if let Some(due) = flush_due {
                    wake_at = wake_at.min(due);
                }
                if let Some(drain_at) = drain_wake_at {
                    wake_at = wake_at.min(drain_at);
                }
                if !pending.is_empty() {
                    wake_at = wake_at.min(now.saturating_add(BLOCKED_SINK_POLL_MS));
                }
                // A round that stopped draining at the pending cap left
                // reader chunks queued; once the sink took the backlog, go
                // around at once instead of trusting the reader's wake.
                let journal_paused_now =
                    journal_err.is_some() && !journal_fatal && now < journal_retry_at_ms;
                if !reader_channel_empty
                    && !reader_eof
                    && !journal_paused_now
                    && pending_bytes < OUTPUT_HIGH_BYTES
                {
                    wake_at = now;
                }
                let park_ms = wake_at.saturating_sub(now);
                if park_ms > 0 {
                    std::thread::park_timeout(Duration::from_millis(park_ms));
                }
            }

            // ------------------------------------------------------------------
            // Finalize sequence (single place; runs for cancel AND natural
            // exit, including cancel-during-starting).
            input.shutdown(); // wake/refuse the writer path
            drop(reader_rx); // unblock a reader stuck on a full channel
            let _ = pty.kill(); // no-op when the child already exited
            #[cfg(unix)]
            if !root_exited {
                // portable-pty's kill() is SIGHUP. A foreground program that
                // ignores it (nohup, `trap '' HUP`) would outlive its
                // cancelled session; 02-runner §7 escalates TERM → grace →
                // KILL for groups, and the direct child gets the same
                // treatment here (shell sessions have no group).
                escalate_direct_child(&pty);
            }
            // Closing the master destroys the pty: a reader blocked inside a
            // ConPTY read is NOT interrupted by the child kill alone, while
            // ClosePseudoConsole tears conhost down and unblocks it.
            pty.close();
            while sink.can_send() {
                match pending.pop_front() {
                    Some(event) => sink.emit(event),
                    None => break,
                }
            }
            // A platform error here keeps the last known count rather than
            // reporting an empty group.
            let owned_alive = descendants
                .try_owned_alive()
                .or(owned_alive_known)
                .unwrap_or(0);
            let info = TeardownInfo {
                session_id: loop_shared.session_id.clone(),
                cancelled: cancelled_at_exit,
                exit_code,
                descendants_remaining: owned_alive > 0,
            };
            cleanup.teardown(&info);
            loop_shared.update_status(|s| {
                s.lifecycle = SessionLifecycle::Finalized;
                s.cancelled = cancelled_at_exit;
                s.exit_code = exit_code;
                s.descendants_remaining = owned_alive > 0;
            });
            tracing::debug!(
                session = %loop_shared.session_id,
                cancelled = cancelled_at_exit,
                exit_code = ?exit_code,
                descendants_remaining = owned_alive > 0,
                "session actor finalized"
            );

            // Reap the session threads so the join handle implies a fully
            // torn-down session.
            let _ = reader_thread.join();
            let _ = writer_thread.join();
            loop_shared.status_snapshot()
        })
        .expect("spawn pty actor thread");

    (handle, actor_thread)
}

fn event_output_len(event: &ActorEvent) -> usize {
    match &event.kind {
        ActorEventKind::Output(bytes) => bytes.len(),
        ActorEventKind::Resize { .. } => 0,
    }
}

#[cfg(test)]
mod completion_tests {
    use super::*;
    use std::cell::RefCell;
    use std::time::Duration;

    #[cfg(unix)]
    #[test]
    fn closed_pty_reports_waiting_write_as_unknown_instead_of_queued() {
        use std::collections::BTreeMap;
        use std::time::Instant;

        struct ReadySink(std::sync::mpsc::Sender<()>);
        impl OutputSink for ReadySink {
            fn can_send(&self) -> bool {
                true
            }
            fn emit(&mut self, event: ActorEvent) {
                if let ActorEventKind::Output(data) = event.kind {
                    if data.windows(5).any(|part| part == b"READY") {
                        let _ = self.0.send(());
                    }
                }
            }
        }

        let args = vec![
            "/bin/sh".into(),
            "-c".into(),
            "stty raw -echo; echo READY; exec sleep 30".into(),
        ];
        let pty = Arc::new(
            PtyHandle::spawn(80, 24, "/bin/sh", &args, &BTreeMap::new(), &[], None).unwrap(),
        );
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let mut config = SessionActorConfig::new(SessionId::generate(), 80, 24, Arc::clone(&pty));
        config.sink = Box::new(ReadySink(ready_tx));
        let (handle, join) = start(config);
        let handle = Arc::new(handle);
        ready_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("raw terminal ready");

        for i in 0..8 {
            handle
                .write_input(&format!("fill-{i}"), &[b'x'; 4096])
                .unwrap();
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while handle.input_blocked_for().is_none() {
            assert!(Instant::now() < deadline, "PTY input did not stall");
            std::thread::sleep(Duration::from_millis(5));
        }
        let pending_handle = Arc::clone(&handle);
        let pending = std::thread::spawn(move || {
            pending_handle.write_input_await("probe", b"later", Duration::from_secs(5))
        });
        while handle.shared.dedup.lock().unwrap().get("probe") != Some(InputOutcome::InFlight) {
            assert!(Instant::now() < deadline, "probe was not queued");
            std::thread::sleep(Duration::from_millis(5));
        }
        pty.close();
        let result = pending.join().unwrap();
        handle.cancel();
        let _ = join.join();
        assert_eq!(result, Err(ActorError::InputOutcomeUnknown));
        assert_eq!(
            handle.write_input("probe", b"later").unwrap(),
            InputReply::Replayed {
                outcome: InputOutcome::Unknown
            }
        );
    }

    #[cfg(unix)]
    #[test]
    fn process_guard_checks_enter_on_the_writer_after_the_body() {
        let args = vec!["/bin/sh".into(), "-c".into(), "read line".into()];
        let pty = Arc::new(
            PtyHandle::spawn(80, 24, "/bin/sh", &args, &Default::default(), &[], None).unwrap(),
        );
        let (handle, join) = start(SessionActorConfig::new(SessionId::generate(), 80, 24, pty));
        let pid = handle.input_process().unwrap();
        let timeout = Duration::from_secs(2);
        let result = handle.write_process_input_await(
            "body",
            b"draft",
            handle.input_revision(),
            timeout,
            (),
            move |actual| actual == pid,
        );
        assert_eq!(result, Ok(InputReply::Written { bytes: 5 }));
        let caller = std::thread::current().id();
        let result = handle.write_process_input_await(
            "enter",
            b"\r",
            handle.input_revision(),
            timeout,
            (),
            move |_| {
                // A caller-only check would still permit the submission.
                std::thread::current().id() == caller
            },
        );
        handle.cancel();
        let _ = join.join();
        assert_eq!(result, Err(ActorError::Refused(GuardRefusal::NotAllowed)));
    }

    #[test]
    fn automated_text_and_enter_are_distinct_ordered_writes() {
        let delay = Duration::from_millis(500);
        let chunk = InputChunk {
            input_id: "automatic".into(),
            bytes: b"prompt\r".to_vec(),
            submit_delay: Some(delay),
            guard: None,
        };
        let events = RefCell::new(Vec::new());
        let count = write_queued_input(
            &chunk,
            |bytes| {
                events
                    .borrow_mut()
                    .push(format!("write:{}", String::from_utf8_lossy(bytes)));
                Ok::<_, ()>(bytes.len())
            },
            |duration| {
                events
                    .borrow_mut()
                    .push(format!("wait:{}", duration.as_millis()))
            },
        )
        .unwrap();
        assert_eq!(count, 7);
        assert_eq!(
            events.into_inner(),
            vec![
                "write:prompt".to_owned(),
                "wait:500".to_owned(),
                "write:\r".to_owned()
            ]
        );
    }

    #[test]
    fn automated_input_does_not_send_enter_if_text_write_fails() {
        let chunk = InputChunk {
            input_id: "automatic".into(),
            bytes: b"prompt\r".to_vec(),
            submit_delay: Some(Duration::from_millis(500)),
            guard: None,
        };
        let writes = RefCell::new(0);
        let result = write_queued_input(
            &chunk,
            |_| {
                *writes.borrow_mut() += 1;
                Err::<usize, _>("write failed")
            },
            |_| panic!("must not wait after a failed text write"),
        );
        assert_eq!(result, Err("write failed"));
        assert_eq!(*writes.borrow(), 1);
    }

    #[test]
    fn ordinary_input_remains_a_single_write() {
        let chunk = InputChunk {
            input_id: "manual".into(),
            bytes: b"prompt\r".to_vec(),
            submit_delay: None,
            guard: None,
        };
        let writes = RefCell::new(Vec::new());
        write_queued_input(
            &chunk,
            |bytes| {
                writes.borrow_mut().push(bytes.to_vec());
                Ok::<_, ()>(bytes.len())
            },
            |_| panic!("ordinary input must not be delayed"),
        )
        .unwrap();
        assert_eq!(writes.into_inner(), [b"prompt\r".to_vec()]);
    }

    #[test]
    fn completions_fan_out_to_registered_waiters() {
        let completions = WriteCompletions::new();
        let rx = completions.register("in-1");
        // 등록 → enqueue 순서 계약: 등록 뒤 언제 완료가 와도 받는다.
        completions.complete("in-1", InputOutcome::Accepted(12));
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(1)),
            Ok(InputOutcome::Accepted(12))
        );
        // 두 번째 완료(중복)는 대기자가 없어 조용히 무시된다.
        completions.complete("in-1", InputOutcome::Accepted(12));
    }

    #[test]
    fn wait_without_completion_times_out() {
        let completions = WriteCompletions::new();
        let rx = completions.register("in-2");
        assert!(rx.recv_timeout(Duration::from_millis(20)).is_err());
    }

    /// L7: 거부된 입력의 대기자는 `unregister`로 즉시 거둬진다 — 그러지
    /// 않으면 세션이 사는 동안 맵이 계속 자란다.
    #[test]
    fn unregister_drops_the_waiter_entry() {
        let completions = WriteCompletions::new();
        let rx = completions.register("in-4");
        assert_eq!(completions.waiters.lock().unwrap().len(), 1);
        completions.unregister("in-4");
        assert!(
            completions.waiters.lock().unwrap().is_empty(),
            "해제 후에는 항목이 남지 않는다"
        );
        // 해제된 대기자에게 오는 뒤늦은 완료는 조용히 버려진다.
        completions.complete("in-4", InputOutcome::Accepted(1));
        assert!(rx.recv_timeout(Duration::from_millis(20)).is_err());
        // 없는 id의 해제는 무해하다(멱등).
        completions.unregister("in-4");
        completions.unregister("never-registered");
        assert!(completions.waiters.lock().unwrap().is_empty());
    }

    #[test]
    fn multiple_waiters_all_receive() {
        let completions = WriteCompletions::new();
        let a = completions.register("in-3");
        let b = completions.register("in-3");
        completions.complete("in-3", InputOutcome::Unknown);
        assert_eq!(
            a.recv_timeout(Duration::from_secs(1)),
            Ok(InputOutcome::Unknown)
        );
        assert_eq!(
            b.recv_timeout(Duration::from_secs(1)),
            Ok(InputOutcome::Unknown)
        );
    }

    #[test]
    fn output_lost_from_the_stash_counts_as_output_right_after_the_newest_seq() {
        let (control_tx, _control_rx) = std::sync::mpsc::sync_channel(1);
        let session_id = SessionId::generate();
        let shared = Shared {
            session_id: session_id.clone(),
            control_tx,
            actor_thread: OnceLock::new(),
            cancel: Arc::new(AtomicBool::new(false)),
            completions: Arc::new(WriteCompletions::new()),
            input_blocked: Arc::new(AtomicU64::new(0)),
            pty: std::sync::Weak::new(),
            status: Mutex::new(SessionStatus {
                session_id,
                lifecycle: SessionLifecycle::Running,
                epoch: "e".into(),
                exit_code: None,
                cancelled: false,
                descendants_remaining: false,
                root_exited: false,
                last_seq: 7,
                journal_error: None,
            }),
            dedup: Arc::new(Mutex::new(InputDedup::new())),
            journaled_bytes: AtomicU64::new(0),
            last_output_seq: AtomicU64::new(5),
        };
        let (mut stash, mut stash_bytes, mut dropped) = (VecDeque::new(), 0usize, 0u64);
        let mut push =
            |item| journal_stash_push(&mut stash, &mut stash_bytes, &mut dropped, item, &shared);
        push(StashItem::Resize { cols: 80, rows: 24 });
        push(StashItem::Output(vec![b'x'; 600 * 1024]));
        assert_eq!(
            shared.journaled_bytes.load(Ordering::Acquire),
            0,
            "nothing lost yet"
        );
        // Overflow drops the resize and the first output (oldest first).
        push(StashItem::Output(vec![b'y'; 600 * 1024]));
        assert_eq!(dropped, 4 + 600 * 1024);
        assert_eq!(
            shared.journaled_bytes.load(Ordering::Acquire),
            600 * 1024,
            "only output bytes were read from the pty"
        );
        assert_eq!(
            shared.last_output_seq.load(Ordering::Acquire),
            8,
            "lost output sits after seq 7"
        );
    }
}

#[cfg(all(test, unix))]
mod coalesce_tests {
    use super::*;

    /// 출력을 모으는 sink.
    struct Collect(std::sync::mpsc::Sender<Vec<u8>>);
    impl OutputSink for Collect {
        fn can_send(&self) -> bool {
            true
        }
        fn emit(&mut self, event: ActorEvent) {
            if let ActorEventKind::Output(bytes) = event.kind {
                let _ = self.0.send(bytes);
            }
        }
    }

    /// raw 모드, 에코 없음. `s` → `solo` 한 조각. `g` → 30 ms 간격의 네 조각
    /// (TUI 다시 그리기). `q` → 종료. 출력은 이것들뿐이다.
    fn session(
        window: Duration,
    ) -> (
        std::sync::Arc<SessionActorHandle>,
        std::thread::JoinHandle<SessionStatus>,
        std::sync::mpsc::Receiver<Vec<u8>>,
    ) {
        let script = "stty raw -echo; printf READY; \
            while k=$(dd bs=1 count=1 2>/dev/null); do case $k in \
            s) printf solo;; \
            g) printf b1; sleep 0.03; printf b2; sleep 0.03; printf b3; sleep 0.03; printf b4;; \
            q) exit 0;; esac; done";
        let args = vec!["/bin/sh".into(), "-c".into(), script.into()];
        let pty = Arc::new(
            PtyHandle::spawn(
                80,
                24,
                "/bin/sh",
                &args,
                &std::collections::BTreeMap::new(),
                &[],
                None,
            )
            .unwrap(),
        );
        let (tx, rx) = std::sync::mpsc::channel();
        let mut config = SessionActorConfig::new(SessionId::generate(), 80, 24, Arc::clone(&pty));
        config.sink = Box::new(Collect(tx));
        config.coalesce_window = window;
        let (handle, join) = start(config);
        let mut ready = Vec::new();
        while !ready.ends_with(b"READY") {
            ready.extend(rx.recv_timeout(Duration::from_secs(10)).expect("READY"));
        }
        (Arc::new(handle), join, rx)
    }

    /// `tail`로 끝날 때까지 레코드를 모은다: (이어 붙인 바이트, 레코드 수).
    fn collect(rx: &std::sync::mpsc::Receiver<Vec<u8>>, tail: &[u8]) -> (Vec<u8>, usize) {
        let (mut all, mut records) = (Vec::new(), 0);
        while !all.ends_with(tail) {
            all.extend_from_slice(&rx.recv_timeout(Duration::from_secs(10)).expect("output"));
            records += 1;
        }
        (all, records)
    }

    /// 쉬어 있던 뒤의 첫 조각은 창을 기다리지 않고, 이어지는 조각은 창마다
    /// 하나의 레코드가 된다.
    #[test]
    fn first_chunk_goes_at_once_and_the_rest_of_a_redraw_is_one_record() {
        // 창은 넉넉해야 한다: 슈트가 병렬로 돌면 자식 셸의 30ms sleep이
        // 늘어나도 창 안에 들어와야 하고(2026-12-22, 만원 기계에서 3레코드로
        // 깨졌다), "첫 조각은 창을 기다리지 않는다"는 상한이 창의 3/4로
        // 그대로 측정된다.
        let window = Duration::from_millis(1200);
        let (handle, join, rx) = session(window);

        // 스트림이 창보다 오래 멈춰 reader가 다시 막힌 읽기로 돌아가게 한다.
        std::thread::sleep(window * 2);
        let sent = Instant::now();
        handle.write_input("s", b"s").unwrap();
        let (solo, solo_records) = collect(&rx, b"solo");
        assert_eq!(solo, b"solo");
        assert_eq!(solo_records, 1);
        assert!(
            sent.elapsed() < window * 3 / 4,
            "첫 조각이 창을 기다렸다: {:?}",
            sent.elapsed()
        );

        std::thread::sleep(window * 2);
        let sent = Instant::now();
        handle.write_input("g", b"g").unwrap();
        let (redraw, records) = collect(&rx, b"b1b2b3b4");
        assert_eq!(redraw, b"b1b2b3b4");
        // 보통 첫 조각 + 창 하나다. 느린 기계에서는 쓰기 사이가 벌어져 창이 더 지나간다.
        let windows = (sent.elapsed().as_millis() / window.as_millis()) as usize;
        assert!(
            records <= 1 + windows,
            "네 번의 쓰기가 레코드 {records}개가 되었다 (첫 조각 + 지나간 창 {windows}개까지다)"
        );
        handle.write_input("q", b"q").unwrap();
        let _ = join.join();
    }

    /// 창이 0이면 읽기 한 번이 레코드 하나다(병합을 끄는 스위치).
    #[test]
    fn a_zero_window_keeps_one_record_per_read() {
        let (handle, join, rx) = session(Duration::ZERO);
        handle.write_input("g", b"g").unwrap();
        let (redraw, records) = collect(&rx, b"b1b2b3b4");
        assert_eq!(redraw, b"b1b2b3b4");
        assert_eq!(records, 4, "30 ms 간격의 네 조각은 그대로 네 레코드다");
        handle.write_input("q", b"q").unwrap();
        let _ = join.join();
    }
}
