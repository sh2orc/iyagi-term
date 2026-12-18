//! Input path: bounded queue, idempotency dedup ring, resize coalescer
//! (spec `02-runner.md` §6).
//!
//! * UI input queue raw cap 64 KiB, max 4 KiB per single write chunk, one
//!   outstanding write at a time (the session's writer thread is the only
//!   consumer and pulls one chunk per PTY write).
//! * Paste > 1 MiB is rejected with "use file transfer" guidance; smaller
//!   pastes are fed as 4 KiB chunks as queue space allows. Byte-level UTF-8
//!   splitting is allowed on the terminal stream, but callers must encode a
//!   whole string to UTF-8 first and hand the bytes here — encoding is
//!   therefore applied consistently to the whole string.
//! * `InputDedup` remembers the last 256 `input_id -> outcome` entries per
//!   ring. Ordinary keystrokes and process/review writes rotate separately.
//!   Summary drafts retain their results for the session in a separate
//!   bounded table that never evicts an id. A duplicate id replays
//!   the remembered outcome instead of writing twice. A write that errors
//!   mid-way is recorded as `Unknown`.
//! * `ResizeCoalescer` applies the first resize immediately, then merges
//!   requests until the next 16 ms boundary, last one
//!   wins; identical dimensions are skipped.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use term_contracts::session::limits::{
    INPUT_CHUNK_BYTES, INPUT_DEDUP_ENTRIES, INPUT_QUEUE_BYTES, PASTE_BYTES, RESIZE_COALESCE_MS,
    TERMINAL_MAX_DIM, TERMINAL_MIN_DIM,
};

// ---------------------------------------------------------------------------
// Clock

/// Monotonic millisecond clock, injectable for tests.
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> u64;
}

/// Real monotonic clock (millis since an arbitrary fixed point).
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        static START: OnceLock<Instant> = OnceLock::new();
        START.get_or_init(Instant::now).elapsed().as_millis() as u64
    }
}

/// Manual clock for deterministic tests; `advance` moves time forward.
/// Cheap to clone: clones share the same virtual time.
#[derive(Debug, Clone, Default)]
pub struct ManualClock(Arc<ManualState>);

#[derive(Debug, Default)]
struct ManualState {
    ms: AtomicU64,
}

impl ManualClock {
    pub fn new(start_ms: u64) -> Self {
        let inner = Arc::new(ManualState::default());
        inner.ms.store(start_ms, Ordering::SeqCst);
        Self(inner)
    }

    pub fn advance(&self, ms: u64) {
        self.0.ms.fetch_add(ms, Ordering::SeqCst);
    }

    pub fn set(&self, ms: u64) {
        self.0.ms.store(ms, Ordering::SeqCst);
    }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> u64 {
        self.0.ms.load(Ordering::SeqCst)
    }
}

// ---------------------------------------------------------------------------
// Input queue

pub const MAX_CHUNK_BYTES: usize = INPUT_CHUNK_BYTES;
pub const MAX_QUEUE_BYTES: usize = INPUT_QUEUE_BYTES;
pub const MAX_PASTE_BYTES: usize = PASTE_BYTES;

/// xterm bracketed-paste markers (spec §6: the convention is preserved on
/// the wire while the paste string is chunked).
pub const BRACKETED_PASTE_OPEN: &[u8] = b"\x1b[200~";
pub const BRACKETED_PASTE_CLOSE: &[u8] = b"\x1b[201~";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum InputQueueError {
    #[error("draft history full for this terminal; nothing was sent")]
    DraftHistoryFull,
    #[error("another input was queued after the prompt was read")]
    InputChanged,
    #[error("input chunk of {len} bytes exceeds the {max} byte single-write limit")]
    ChunkTooLarge { len: usize, max: usize },
    #[error("input queue full ({used}/{max} bytes); writer must drain first")]
    QueueFull { used: usize, max: usize },
    #[error("paste of {len} bytes exceeds the {max} byte limit; use file transfer instead")]
    PasteTooLarge { len: usize, max: usize },
    #[error("input queue is shutting down")]
    ShuttingDown,
}

/// One queued write: the idempotency id it belongs to plus the raw bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputChunk {
    pub input_id: String,
    pub bytes: Vec<u8>,
    /// Automated command: write the final CR separately after this pause.
    /// Keeping both writes in one queue entry prevents input interleaving.
    pub submit_delay: Option<Duration>,
    /// Review-gated input: written only if this still holds at the write.
    pub guard: Option<ChunkGuard>,
}

/// Why review-gated input was refused. In every case no byte reached the PTY.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardRefusal {
    /// Output newer than the reviewed sequence exists: journaled, read but
    /// not journaled yet, or still waiting in the kernel for the reader.
    OutputChanged,
    /// The caller's condition (input ownership) no longer held at the write.
    NotAllowed,
    /// The program did not accept input before the deadline, or the caller
    /// gave up before the writer reached the chunk.
    Expired,
    /// The PTY cannot fence output against the write (non-Unix, a blocking
    /// master) or is closing.
    Unavailable,
}

const GUARD_PENDING: u8 = 0;
const GUARD_CLAIMED: u8 = 1;
const GUARD_ABANDONED: u8 = 2;

/// Precondition of a review-gated chunk. The writer thread evaluates it right
/// before the write while output intake is fenced
/// ([`crate::pty::PtyHandle::try_guarded_write`]).
#[derive(Clone)]
pub struct ChunkGuard(Arc<GuardState>);

struct GuardState {
    /// Newest output record seq the reviewer saw; any later output refuses.
    expected_output_seq: u64,
    process_only: bool,
    allowed: Box<dyn Fn(usize) -> bool + Send + Sync>,
    deadline: Instant,
    claim: AtomicU8,
}

impl ChunkGuard {
    pub fn new(
        expected_output_seq: u64,
        allowed: impl Fn() -> bool + Send + Sync + 'static,
        deadline: Instant,
    ) -> Self {
        Self::with_condition(Some(expected_output_seq), move |_| allowed(), deadline)
    }

    pub(crate) fn with_condition(
        reviewed: Option<u64>,
        allowed: impl Fn(usize) -> bool + Send + Sync + 'static,
        deadline: Instant,
    ) -> Self {
        Self(Arc::new(GuardState {
            expected_output_seq: reviewed.unwrap_or_default(),
            process_only: reviewed.is_none(),
            allowed: Box::new(allowed),
            deadline,
            claim: AtomicU8::new(GUARD_PENDING),
        }))
    }

    pub fn expected_output_seq(&self) -> u64 {
        self.0.expected_output_seq
    }

    pub(crate) fn process_only(&self) -> bool {
        self.0.process_only
    }

    pub fn allowed(&self) -> bool {
        self.allowed_at(0)
    }

    pub(crate) fn allowed_at(&self, written: usize) -> bool {
        (self.0.allowed)(written)
    }

    pub fn deadline(&self) -> Instant {
        self.0.deadline
    }

    /// Writer side: `false` when the caller already abandoned the chunk.
    pub fn claim(&self) -> bool {
        self.0
            .claim
            .compare_exchange(
                GUARD_PENDING,
                GUARD_CLAIMED,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }

    /// Caller side: `true` when the writer had not started, so the chunk will
    /// never be written.
    pub fn abandon(&self) -> bool {
        self.0
            .claim
            .compare_exchange(
                GUARD_PENDING,
                GUARD_ABANDONED,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }
}

impl PartialEq for ChunkGuard {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for ChunkGuard {}

impl std::fmt::Debug for ChunkGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChunkGuard")
            .field("expected_output_seq", &self.0.expected_output_seq)
            .finish_non_exhaustive()
    }
}

struct QueueState {
    // Monotonic across drains, including edits that restore the same visible line.
    revision: u64,
    chunks: VecDeque<InputChunk>,
    total_bytes: usize,
}

/// Bounded FIFO of pending input writes (spec §6 limits). Thread-safe;
/// producers may enqueue non-blockingly (`try` semantics) or wait for space.
pub struct InputQueue {
    state: Mutex<QueueState>,
    /// Signalled when bytes leave the queue (space opened) or on shutdown.
    space: Condvar,
    /// Signalled when a chunk arrives or on shutdown.
    items: Condvar,
    shutdown: AtomicBool,
}

impl InputQueue {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(QueueState {
                revision: 0,
                chunks: VecDeque::new(),
                total_bytes: 0,
            }),
            space: Condvar::new(),
            items: Condvar::new(),
            shutdown: AtomicBool::new(false),
        }
    }

    fn validate_chunk(bytes: &[u8]) -> Result<(), InputQueueError> {
        if bytes.len() > MAX_CHUNK_BYTES {
            return Err(InputQueueError::ChunkTooLarge {
                len: bytes.len(),
                max: MAX_CHUNK_BYTES,
            });
        }
        Ok(())
    }

    fn lock(&self) -> MutexGuard<'_, QueueState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Enqueue one chunk (≤ 4 KiB). Non-blocking: `QueueFull` when the 64 KiB
    /// raw budget is exhausted, so callers can surface `BUSY`.
    pub fn try_enqueue(&self, input_id: &str, bytes: &[u8]) -> Result<(), InputQueueError> {
        self.try_enqueue_with_submit_delay(input_id, bytes, None)
    }

    pub(crate) fn try_enqueue_with_submit_delay(
        &self,
        input_id: &str,
        bytes: &[u8],
        submit_delay: Option<Duration>,
    ) -> Result<(), InputQueueError> {
        self.try_enqueue_chunk(input_id, bytes, submit_delay, None, None)
    }

    /// Enqueue one review-gated chunk; see [`ChunkGuard`].
    pub fn try_enqueue_guarded(
        &self,
        input_id: &str,
        bytes: &[u8],
        guard: ChunkGuard,
    ) -> Result<(), InputQueueError> {
        self.try_enqueue_chunk(input_id, bytes, None, Some(guard), None)
    }

    pub(crate) fn revision(&self) -> u64 {
        self.lock().revision
    }

    pub(crate) fn try_enqueue_chunk(
        &self,
        input_id: &str,
        bytes: &[u8],
        submit_delay: Option<Duration>,
        guard: Option<ChunkGuard>,
        expected_revision: Option<u64>,
    ) -> Result<(), InputQueueError> {
        Self::validate_chunk(bytes)?;
        let mut state = self.lock();
        if self.shutdown.load(Ordering::Acquire) {
            return Err(InputQueueError::ShuttingDown);
        }
        // Compare and enqueue under one lock. A competing producer must land
        // entirely before this check or after this chunk in FIFO order.
        if expected_revision.is_some_and(|expected| expected != state.revision) {
            return Err(InputQueueError::InputChanged);
        }
        if state.total_bytes + bytes.len() > MAX_QUEUE_BYTES {
            return Err(InputQueueError::QueueFull {
                used: state.total_bytes,
                max: MAX_QUEUE_BYTES,
            });
        }
        state.chunks.push_back(InputChunk {
            input_id: input_id.to_string(),
            bytes: bytes.to_vec(),
            submit_delay,
            guard,
        });
        state.revision = state.revision.wrapping_add(1);
        state.total_bytes += bytes.len();
        drop(state);
        self.items.notify_all();
        Ok(())
    }

    /// Enqueue one chunk, waiting on the condvar until the writer drained
    /// enough space. Wakes immediately on shutdown with an error.
    pub fn enqueue_blocking(&self, input_id: &str, bytes: &[u8]) -> Result<(), InputQueueError> {
        Self::validate_chunk(bytes)?;
        let mut state = self.lock();
        loop {
            if self.shutdown.load(Ordering::Acquire) {
                return Err(InputQueueError::ShuttingDown);
            }
            if state.total_bytes + bytes.len() <= MAX_QUEUE_BYTES {
                state.chunks.push_back(InputChunk {
                    input_id: input_id.to_string(),
                    bytes: bytes.to_vec(),
                    submit_delay: None,
                    guard: None,
                });
                state.revision = state.revision.wrapping_add(1);
                state.total_bytes += bytes.len();
                drop(state);
                self.items.notify_all();
                return Ok(());
            }
            state = self.space.wait(state).unwrap_or_else(|p| p.into_inner());
        }
    }

    /// Feed a paste. Rejects > 1 MiB (with file-transfer guidance); otherwise
    /// splits into 4 KiB chunks, queueing only as many as fit. Returns the
    /// number of bytes actually queued. Non-blocking variant.
    ///
    /// Partial acceptance is BEST-EFFORT only: when the queue fills mid-paste
    /// the tail (including a bracketed close marker) is not queued, and the
    /// dedup outcome records the last chunk's byte count. The daemon does not
    /// use this path (`write_input_await` carries paste chunks one by one);
    /// callers that need all-or-nothing must use `feed_paste_blocking`.
    pub fn feed_paste(
        &self,
        input_id: &str,
        data: &[u8],
        bracketed: bool,
    ) -> Result<usize, InputQueueError> {
        let overhead = if bracketed {
            BRACKETED_PASTE_OPEN.len() + BRACKETED_PASTE_CLOSE.len()
        } else {
            0
        };
        let total = data.len() + overhead;
        if total > MAX_PASTE_BYTES {
            return Err(InputQueueError::PasteTooLarge {
                len: total,
                max: MAX_PASTE_BYTES,
            });
        }
        let mut stream = Vec::with_capacity(total);
        if bracketed {
            stream.extend_from_slice(BRACKETED_PASTE_OPEN);
        }
        stream.extend_from_slice(data);
        if bracketed {
            stream.extend_from_slice(BRACKETED_PASTE_CLOSE);
        }
        let mut queued = 0usize;
        for chunk in stream.chunks(MAX_CHUNK_BYTES) {
            match self.try_enqueue(input_id, chunk) {
                Ok(()) => queued += chunk.len(),
                Err(InputQueueError::QueueFull { .. }) => break,
                Err(e) => return Err(e),
            }
        }
        Ok(queued)
    }

    /// Blocking paste feed: waits for queue space per chunk until everything
    /// is queued or the queue shuts down.
    pub fn feed_paste_blocking(
        &self,
        input_id: &str,
        data: &[u8],
        bracketed: bool,
    ) -> Result<usize, InputQueueError> {
        let overhead = if bracketed {
            BRACKETED_PASTE_OPEN.len() + BRACKETED_PASTE_CLOSE.len()
        } else {
            0
        };
        let total = data.len() + overhead;
        if total > MAX_PASTE_BYTES {
            return Err(InputQueueError::PasteTooLarge {
                len: total,
                max: MAX_PASTE_BYTES,
            });
        }
        let mut stream = Vec::with_capacity(total);
        if bracketed {
            stream.extend_from_slice(BRACKETED_PASTE_OPEN);
        }
        stream.extend_from_slice(data);
        if bracketed {
            stream.extend_from_slice(BRACKETED_PASTE_CLOSE);
        }
        let mut queued = 0usize;
        for chunk in stream.chunks(MAX_CHUNK_BYTES) {
            match self.enqueue_blocking(input_id, chunk) {
                Ok(()) => queued += chunk.len(),
                Err(e) => return Err(e),
            }
        }
        Ok(queued)
    }

    /// Pull the next chunk without waiting (writer/test path).
    pub fn pop(&self) -> Option<InputChunk> {
        let mut state = self.lock();
        let chunk = state.chunks.pop_front()?;
        state.total_bytes -= chunk.bytes.len();
        drop(state);
        self.space.notify_all();
        Some(chunk)
    }

    /// Pull the next chunk, sleeping until one arrives or the queue shuts
    /// down. The single writer thread is the only caller, which keeps the
    /// "one outstanding write at a time" invariant.
    pub fn wait_pop(&self) -> Option<InputChunk> {
        let mut state = self.lock();
        loop {
            if let Some(chunk) = state.chunks.pop_front() {
                state.total_bytes -= chunk.bytes.len();
                drop(state);
                self.space.notify_all();
                return Some(chunk);
            }
            if self.shutdown.load(Ordering::Acquire) {
                return None;
            }
            state = self.items.wait(state).unwrap_or_else(|p| p.into_inner());
        }
    }

    /// Wake all waiters and refuse further input (session finalize path).
    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::Release);
        // Notify through the mutex so condvar waiters in both pools wake.
        let _guard = self.lock();
        self.items.notify_all();
        self.space.notify_all();
        drop(_guard);
    }

    pub fn is_shutdown(&self) -> bool {
        self.shutdown.load(Ordering::Acquire)
    }

    /// Bytes currently waiting in the queue.
    pub fn total_bytes(&self) -> usize {
        self.lock().total_bytes
    }
}

impl Default for InputQueue {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------
// Dedup ring

/// Outcome of one `input_id` write. `Unknown` is recorded when the write
/// errored part-way (or the connection died mid-write): the bridge never
/// re-sends automatically (spec §6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputOutcome {
    /// `begin` was called, the writer has not reported yet.
    InFlight,
    /// Fully written; carries the accepted byte count.
    Accepted(u32),
    /// Write failed part-way or the transport died: outcome unknown.
    Unknown,
    /// Review-gated input refused before any byte was written.
    Refused(GuardRefusal),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DedupBegin {
    /// First sight of this id; the caller proceeds.
    New,
    /// Duplicate id: replay the remembered outcome, do not write again.
    Replay(InputOutcome),
}

/// One ring of the last [`INPUT_DEDUP_ENTRIES`] `input_id -> outcome` pairs.
/// Entries still `InFlight` when the ring wraps are evicted like any other
/// (their completion is then dropped — acceptable, the ring is a bounded
/// replay cache, not a durability log).
#[derive(Debug, Default)]
struct DedupRing {
    map: HashMap<String, InputOutcome>,
    order: VecDeque<String>,
}

impl DedupRing {
    fn get(&self, input_id: &str) -> Option<InputOutcome> {
        self.map.get(input_id).copied()
    }

    /// Remember a first-seen id as `InFlight`, evicting the oldest entry
    /// once the ring is full.
    fn insert_new(&mut self, input_id: &str) {
        self.map
            .insert(input_id.to_string(), InputOutcome::InFlight);
        self.order.push_back(input_id.to_string());
        while self.order.len() > INPUT_DEDUP_ENTRIES {
            if let Some(evicted) = self.order.pop_front() {
                self.map.remove(&evicted);
            }
        }
    }

    fn complete(&mut self, input_id: &str, accepted_bytes: u32) {
        if let Some(outcome) = self.map.get_mut(input_id) {
            *outcome = InputOutcome::Accepted(accepted_bytes);
        }
    }

    fn unknown(&mut self, input_id: &str) {
        if let Some(outcome) = self.map.get_mut(input_id) {
            *outcome = InputOutcome::Unknown;
        }
    }

    fn refused(&mut self, input_id: &str, refusal: GuardRefusal) {
        if let Some(outcome) = self.map.get_mut(input_id) {
            *outcome = InputOutcome::Refused(refusal);
        }
    }

    fn abort(&mut self, input_id: &str) {
        self.map.remove(input_id);
        self.order.retain(|id| id != input_id);
    }

    fn len(&self) -> usize {
        self.order.len()
    }

    fn is_empty(&self) -> bool {
        self.order.is_empty()
    }
}

// Charge for both the id bytes and a fixed allowance for each entry, so even
// very short ids cannot grow the table without bound. No draft text is stored.
const DRAFT_HISTORY_BUDGET: usize = 1024 * 1024;
const DRAFT_ENTRY_COST: usize = 64;

/// Ordinary and process/review input rotate independently. A summary draft
/// may be retried after an ambiguous result even after both rings wrap.
/// Preserve its exact outcome until the session ends, across all input paths.
#[derive(Debug, Default)]
pub struct InputDedup {
    ordinary: DedupRing,
    guarded: DedupRing,
    drafts: HashMap<Box<str>, InputOutcome>,
    draft_charge: usize,
}

impl InputDedup {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register an ordinary write attempt. Duplicate ids return the
    /// remembered outcome.
    pub fn begin(&mut self, input_id: &str) -> DedupBegin {
        if let Some(outcome) = self.get(input_id) {
            return DedupBegin::Replay(outcome);
        }
        self.ordinary.insert_new(input_id);
        DedupBegin::New
    }

    /// Register a review-gated write attempt. Ordinary input never evicts
    /// these ids, so a retried reviewed send replays instead of writing
    /// twice.
    pub fn begin_guarded(&mut self, input_id: &str) -> DedupBegin {
        if let Some(outcome) = self.get(input_id) {
            return DedupBegin::Replay(outcome);
        }
        self.guarded.insert_new(input_id);
        DedupBegin::New
    }

    pub(crate) fn begin_draft(&mut self, id: &str) -> Result<DedupBegin, InputQueueError> {
        if let Some(outcome) = self.get(id) {
            return Ok(DedupBegin::Replay(outcome));
        }
        let charge = id.len().saturating_add(DRAFT_ENTRY_COST);
        if charge > DRAFT_HISTORY_BUDGET - self.draft_charge {
            return Err(InputQueueError::DraftHistoryFull);
        }
        self.drafts.insert(id.into(), InputOutcome::InFlight);
        self.draft_charge += charge;
        Ok(DedupBegin::New)
    }

    fn finish_guarded(&mut self, id: &str, result: InputOutcome) {
        if let Some(slot) = self.drafts.get_mut(id) {
            *slot = result;
        } else if let Some(slot) = self.guarded.map.get_mut(id) {
            *slot = result;
        }
    }

    /// Record a completed write (last report wins, so multi-chunk pastes
    /// under one id record the final chunk's result).
    ///
    /// Update-only: an id the ring already evicted (or never saw) is NOT
    /// re-inserted. Inserting here would bypass `order` and the entry could
    /// never be evicted again — a slow leak of one map entry per write on a
    /// busy session.
    pub fn complete(&mut self, input_id: &str, accepted_bytes: u32) {
        self.ordinary.complete(input_id, accepted_bytes);
    }

    /// [`InputDedup::complete`] for a review-gated id.
    pub fn complete_guarded(&mut self, input_id: &str, accepted_bytes: u32) {
        self.finish_guarded(input_id, InputOutcome::Accepted(accepted_bytes));
    }

    /// Record `INPUT_OUTCOME_UNKNOWN` (write error mid-way). Update-only for
    /// the same reason as [`InputDedup::complete`].
    pub fn unknown(&mut self, input_id: &str) {
        self.ordinary.unknown(input_id);
    }

    /// [`InputDedup::unknown`] for a review-gated id.
    pub fn unknown_guarded(&mut self, input_id: &str) {
        self.finish_guarded(input_id, InputOutcome::Unknown);
    }

    /// Record a refused review-gated write (nothing written), so a duplicate
    /// id replays the refusal instead of writing. Update-only.
    pub fn refused(&mut self, input_id: &str, refusal: GuardRefusal) {
        self.ordinary.refused(input_id, refusal);
    }

    /// [`InputDedup::refused`] for a review-gated id.
    pub fn refused_guarded(&mut self, input_id: &str, refusal: GuardRefusal) {
        self.finish_guarded(input_id, InputOutcome::Refused(refusal));
    }

    /// Forget an id (used when enqueue failed and the write never reached
    /// the writer: a retry should be treated as fresh).
    pub fn abort(&mut self, input_id: &str) {
        self.ordinary.abort(input_id);
    }

    /// [`InputDedup::abort`] for a review-gated id.
    pub fn abort_guarded(&mut self, input_id: &str) {
        if self.drafts.remove(input_id).is_some() {
            self.draft_charge -= input_id.len() + DRAFT_ENTRY_COST;
        } else {
            self.guarded.abort(input_id);
        }
    }

    pub fn get(&self, input_id: &str) -> Option<InputOutcome> {
        self.ordinary
            .get(input_id)
            .or_else(|| self.guarded.get(input_id))
            .or_else(|| self.drafts.get(input_id).copied())
    }

    /// Ordinary ids remembered; guarded ids including drafts are counted by
    /// [`InputDedup::len_guarded`].
    pub fn len(&self) -> usize {
        self.ordinary.len()
    }

    pub fn len_guarded(&self) -> usize {
        self.guarded.len() + self.drafts.len()
    }

    pub fn is_empty(&self) -> bool {
        self.ordinary.is_empty() && self.guarded.is_empty() && self.drafts.is_empty()
    }
}

// ---------------------------------------------------------------------------
// Resize coalescer

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResizeSubmit {
    /// Stored; eligible now or at the next coalescing boundary.
    Queued,
    /// Identical to the pending/applied size; nothing to do.
    Skipped,
}

struct PendingResize {
    cols: u16,
    rows: u16,
    /// First submit uses the later of now and the previous apply + window.
    /// Subsequent submissions replace dimensions without extending it, so
    /// a continuous burst cannot postpone application indefinitely.
    fire_at_ms: u64,
}

/// Applies the first resize after idle immediately. Subsequent requests
/// within 16 ms of the last application are coalesced (last wins), without
/// extending the deadline. Identical dimensions are skipped. The actor
/// loop is the only owner.
pub struct ResizeCoalescer {
    window_ms: u64,
    clock: std::sync::Arc<dyn Clock>,
    pending: Option<PendingResize>,
    last_applied: Option<(u16, u16)>,
    next_apply_ms: u64,
}

impl ResizeCoalescer {
    pub fn new(clock: std::sync::Arc<dyn Clock>) -> Self {
        Self {
            window_ms: RESIZE_COALESCE_MS,
            clock,
            pending: None,
            last_applied: None,
            next_apply_ms: 0,
        }
    }

    pub fn with_window(mut self, window: Duration) -> Self {
        self.window_ms = window.as_millis() as u64;
        self
    }

    /// Register a resize request. Dimensions MUST already be validated
    /// (2..=1000) by the caller — asserted here, never silently fixed.
    pub fn submit(&mut self, cols: u16, rows: u16) -> ResizeSubmit {
        assert!(
            (TERMINAL_MIN_DIM..=TERMINAL_MAX_DIM).contains(&cols)
                && (TERMINAL_MIN_DIM..=TERMINAL_MAX_DIM).contains(&rows),
            "ResizeCoalescer received unvalidated dimensions {cols}x{rows}"
        );
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.cols == cols && p.rows == rows)
        {
            return ResizeSubmit::Skipped;
        }
        if self.pending.is_none() && self.last_applied == Some((cols, rows)) {
            return ResizeSubmit::Skipped;
        }
        match self.pending.take() {
            // Last-wins inside the window; keep the original fire deadline.
            Some(old) => {
                self.pending = Some(PendingResize {
                    cols,
                    rows,
                    fire_at_ms: old.fire_at_ms,
                });
            }
            None => {
                self.pending = Some(PendingResize {
                    cols,
                    rows,
                    fire_at_ms: self.clock.now_ms().max(self.next_apply_ms),
                });
            }
        }
        ResizeSubmit::Queued
    }

    /// Take the pending resize once the window elapsed. `None` otherwise.
    pub fn poll(&mut self) -> Option<(u16, u16)> {
        let pending = self.pending.as_ref()?;
        if self.clock.now_ms() < pending.fire_at_ms {
            return None;
        }
        let pending = self.pending.take().expect("checked above");
        self.last_applied = Some((pending.cols, pending.rows));
        self.next_apply_ms = self.clock.now_ms().saturating_add(self.window_ms);
        Some((pending.cols, pending.rows))
    }

    /// Currently pending dimensions, if any.
    pub fn pending_dims(&self) -> Option<(u16, u16)> {
        self.pending.as_ref().map(|p| (p.cols, p.rows))
    }

    /// When the pending resize becomes eligible for [`ResizeCoalescer::poll`]
    /// (`None` with nothing pending). The actor parks until this deadline
    /// instead of polling the coalescer on a fixed step.
    pub fn next_fire_ms(&self) -> Option<u64> {
        self.pending.as_ref().map(|p| p.fire_at_ms)
    }

    /// Last applied dimensions (None before the first fire).
    pub fn last_applied(&self) -> Option<(u16, u16)> {
        self.last_applied
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    // -- queue -------------------------------------------------------------

    #[test]
    fn enqueue_rejects_chunks_over_4kib() {
        let q = InputQueue::new();
        assert!(q.try_enqueue("i1", &[0u8; 4096]).is_ok());
        let err = q.try_enqueue("i2", &[0u8; 4097]).unwrap_err();
        assert_eq!(
            err,
            InputQueueError::ChunkTooLarge {
                len: 4097,
                max: 4096
            }
        );
    }

    #[test]
    fn queue_fills_at_64kib_and_reports_busy_style_error() {
        let q = InputQueue::new();
        for i in 0..16 {
            q.try_enqueue(&format!("i{i}"), &[7u8; 4096]).expect("fits");
        }
        assert_eq!(q.total_bytes(), 65_536);
        let err = q.try_enqueue("overflow", b"x").unwrap_err();
        assert_eq!(
            err,
            InputQueueError::QueueFull {
                used: 65_536,
                max: 65_536
            }
        );
        // Popping one chunk opens space again.
        q.pop();
        assert!(q.try_enqueue("after-drain", b"x").is_ok());
    }

    #[test]
    fn enqueue_blocking_waits_until_space_opens() {
        let q = Arc::new(InputQueue::new());
        for i in 0..16 {
            q.try_enqueue(&format!("i{i}"), &[1u8; 4096]).unwrap();
        }
        let producer = Arc::clone(&q);
        let blocked =
            std::thread::spawn(move || producer.enqueue_blocking("blocked", &[2u8; 4096]).is_ok());
        std::thread::sleep(Duration::from_millis(100));
        assert!(!blocked.is_finished(), "must still be waiting for space");
        q.pop(); // open 4 KiB
        assert!(blocked.join().expect("thread"));
    }

    #[test]
    fn input_revision_guards_both_the_reply_and_the_later_enter() {
        let q = InputQueue::new();
        let prompt = q.revision();
        q.try_enqueue("user", b"next\r").unwrap();
        q.pop().unwrap();
        assert_eq!(
            q.try_enqueue_chunk("old", b"old", None, None, Some(prompt)),
            Err(InputQueueError::InputChanged)
        );
        let next = q.revision();
        q.try_enqueue_chunk("ai", b"reply", None, None, Some(next))
            .unwrap();
        q.enqueue_blocking("edit", b"\x15my draft").unwrap();
        assert_eq!(
            q.try_enqueue_chunk("enter", b"\r", None, None, Some(next + 1)),
            Err(InputQueueError::InputChanged)
        );
        assert_eq!(q.pop().unwrap().bytes, b"reply");
        assert_eq!(q.pop().unwrap().bytes, b"\x15my draft");
        assert!(q.pop().is_none());
    }

    #[test]
    fn delayed_submit_stays_one_fifo_item_and_counts_its_enter() {
        let q = InputQueue::new();
        q.try_enqueue_with_submit_delay("auto", b"prompt\r", Some(Duration::from_millis(500)))
            .unwrap();
        q.try_enqueue("manual", b"x").unwrap();
        assert_eq!(q.total_bytes(), 8);
        let first = q.pop().unwrap();
        assert_eq!(first.bytes.as_slice(), b"prompt\r");
        assert_eq!(first.submit_delay, Some(Duration::from_millis(500)));
        let second = q.pop().unwrap();
        assert_eq!(second.bytes.as_slice(), b"x");
        assert_eq!(second.submit_delay, None);
        assert_eq!(q.total_bytes(), 0);
    }

    #[test]
    fn paste_over_1mib_is_rejected_with_file_transfer_guidance() {
        let q = InputQueue::new();
        let big = vec![b'p'; 2 * 1024 * 1024];
        let err = q.feed_paste("p1", &big, false).unwrap_err();
        assert!(matches!(err, InputQueueError::PasteTooLarge { .. }));
        assert!(err.to_string().contains("use file transfer"));
        assert_eq!(q.total_bytes(), 0, "nothing queued for oversized paste");
    }

    #[test]
    fn paste_splits_into_4kib_chunks_as_space_allows() {
        let q = InputQueue::new();
        let data = vec![b'z'; 10 * 1024]; // 10 KiB -> 3 chunks
        let queued = q.feed_paste("p1", &data, false).expect("under limit");
        assert_eq!(queued, 10 * 1024);
        assert_eq!(q.total_bytes(), 10 * 1024);
        let mut chunks = Vec::new();
        while let Some(c) = q.pop() {
            chunks.push(c);
        }
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].bytes.len(), 4096);
        assert_eq!(chunks[2].bytes.len(), 2 * 1024);
        assert!(chunks.iter().all(|c| c.input_id == "p1"));
    }

    #[test]
    fn paste_stops_when_queue_fills_nonblocking() {
        let q = InputQueue::new();
        // Pre-fill with 15 chunks so exactly one 4 KiB chunk of space is left.
        for i in 0..15 {
            q.try_enqueue(&format!("fill-{i}"), &[3u8; 4096]).unwrap();
        }
        let data = vec![b'q'; 8 * 1024]; // would need 2 chunks
        let queued = q.feed_paste("p1", &data, false).expect("under limit");
        assert_eq!(queued, 4096, "only one chunk fit");
    }

    #[test]
    fn bracketed_paste_wraps_markers_and_counts_them_toward_the_limit() {
        let q = InputQueue::new();
        let data = vec![b'a'; 5000]; // 5012 bytes with markers -> 2 chunks
        let queued = q.feed_paste("p1", &data, true).expect("under limit");
        assert_eq!(
            queued,
            5000 + BRACKETED_PASTE_OPEN.len() + BRACKETED_PASTE_CLOSE.len()
        );
        let first = q.pop().expect("head chunk");
        assert!(first.bytes.starts_with(BRACKETED_PASTE_OPEN));
        let last = {
            let mut last = None;
            while let Some(c) = q.pop() {
                last = Some(c);
            }
            last.expect("tail chunk")
        };
        assert!(last.bytes.ends_with(BRACKETED_PASTE_CLOSE));
    }

    #[test]
    fn shutdown_wakes_wait_pop_and_refuses_input() {
        let q = Arc::new(InputQueue::new());
        let sleeper = Arc::clone(&q);
        let task = std::thread::spawn(move || sleeper.wait_pop());
        std::thread::sleep(Duration::from_millis(50));
        q.shutdown();
        assert!(task.join().expect("thread").is_none());
        assert_eq!(
            q.try_enqueue("late", b"x"),
            Err(InputQueueError::ShuttingDown)
        );
    }

    // -- dedup -------------------------------------------------------------

    #[test]
    fn dedup_replays_remembered_outcome() {
        let mut d = InputDedup::new();
        assert_eq!(d.begin("a"), DedupBegin::New);
        d.complete("a", 128);
        assert_eq!(
            d.begin("a"),
            DedupBegin::Replay(InputOutcome::Accepted(128))
        );
        // unknown outcome is replayed too
        assert_eq!(d.begin("b"), DedupBegin::New);
        d.unknown("b");
        assert_eq!(d.begin("b"), DedupBegin::Replay(InputOutcome::Unknown));
        // in-flight duplicate reports InFlight
        assert_eq!(d.begin("c"), DedupBegin::New);
        assert_eq!(d.begin("c"), DedupBegin::Replay(InputOutcome::InFlight));
    }

    #[test]
    fn dedup_ring_evicts_oldest_beyond_256() {
        let mut d = InputDedup::new();
        for i in 0..INPUT_DEDUP_ENTRIES {
            d.begin(&format!("id-{i}"));
        }
        assert_eq!(d.len(), INPUT_DEDUP_ENTRIES);
        assert_eq!(d.begin("id-0"), DedupBegin::Replay(InputOutcome::InFlight));
        d.begin("id-new"); // evicts id-0 (the oldest)
        assert_eq!(d.len(), INPUT_DEDUP_ENTRIES);
        assert_eq!(
            d.begin("id-1"),
            DedupBegin::Replay(InputOutcome::InFlight),
            "id-1 still remembered"
        );
        assert_eq!(d.begin("id-0"), DedupBegin::New, "oldest was evicted");
    }

    /// L8: `complete`/`unknown`은 갱신 전용이다 — `begin` 없이 들어온 id를
    /// 새로 넣으면 `order` 링을 우회해 영영 축출되지 않는 항목이 된다.
    #[test]
    fn dedup_complete_and_unknown_never_insert_new_entries() {
        let mut d = InputDedup::new();
        d.complete("ghost", 7);
        d.unknown("ghost-2");
        assert_eq!(d.len(), 0, "링에 들어가지 않은 id는 기록하지 않는다");
        assert_eq!(d.get("ghost"), None);
        assert_eq!(d.get("ghost-2"), None);
        assert_eq!(d.begin("ghost"), DedupBegin::New, "여전히 처음 보는 id다");

        // 링이 가득 차 축출된 id의 뒤늦은 완료도 되살리지 않는다.
        let mut d = InputDedup::new();
        d.begin("first");
        for i in 0..INPUT_DEDUP_ENTRIES {
            d.begin(&format!("id-{i}"));
        }
        assert_eq!(d.get("first"), None, "축출되었다");
        d.complete("first", 42);
        assert_eq!(d.get("first"), None, "되살아나지 않는다");
        assert_eq!(d.len(), INPUT_DEDUP_ENTRIES, "링 상한을 넘지 않는다");
        assert_eq!(
            d.ordinary.map.len(),
            INPUT_DEDUP_ENTRIES,
            "맵도 링과 같은 크기다"
        );
    }

    #[test]
    fn dedup_abort_makes_retry_fresh() {
        let mut d = InputDedup::new();
        d.begin("x");
        d.abort("x");
        assert_eq!(d.len(), 0);
        assert_eq!(d.begin("x"), DedupBegin::New);
    }

    /// R5: 타이핑이 초안 `input_id`를 축출하면, 응답을 못 받은 재요청이
    /// "처음 보는 요청"이 되어 초안이 두 번 쓰인다. 초안은 별도로 보관한다.
    #[test]
    fn ordinary_input_never_evicts_a_reviewed_send() {
        let mut d = InputDedup::new();
        assert_eq!(d.begin_draft("draft"), Ok(DedupBegin::New));
        d.complete_guarded("draft", 6);
        for i in 0..(INPUT_DEDUP_ENTRIES * 2) {
            d.begin(&format!("key-{i}"));
        }
        assert_eq!(
            d.begin_draft("draft"),
            Ok(DedupBegin::Replay(InputOutcome::Accepted(6))),
            "일반 입력이 링을 두 번 돌려도 초안은 재생된다"
        );
    }

    /// 같은 id는 어느 경로로 다시 와도 쓰지 않는다(멱등은 경로와 무관하다).
    #[test]
    fn a_duplicate_id_replays_from_either_ring() {
        let mut d = InputDedup::new();
        assert_eq!(d.begin_guarded("draft"), DedupBegin::New);
        d.refused_guarded("draft", GuardRefusal::OutputChanged);
        assert_eq!(
            d.begin("draft"),
            DedupBegin::Replay(InputOutcome::Refused(GuardRefusal::OutputChanged)),
            "일반 입력 경로로 와도 거절을 재생한다"
        );
        assert_eq!(
            d.begin_guarded("draft"),
            DedupBegin::Replay(InputOutcome::Refused(GuardRefusal::OutputChanged))
        );

        let mut d = InputDedup::new();
        assert_eq!(d.begin("key"), DedupBegin::New);
        d.complete("key", 1);
        assert_eq!(
            d.begin_guarded("key"),
            DedupBegin::Replay(InputOutcome::Accepted(1)),
            "검토된 경로로 와도 완료된 쓰기를 재생한다"
        );
    }

    #[test]
    fn draft_results_survive_other_drafts_and_both_rings_wrapping() {
        let mut d = InputDedup::new();
        for id in ["written", "partial", "stale", "pending"] {
            assert_eq!(d.begin_draft(id), Ok(DedupBegin::New));
        }
        d.complete_guarded("written", 7);
        d.unknown_guarded("partial");
        d.refused_guarded("stale", GuardRefusal::OutputChanged);
        for i in 0..=INPUT_DEDUP_ENTRIES {
            d.begin(&format!("key-{i}"));
            d.begin_guarded(&format!("process-{i}"));
            let id = format!("draft-{i}");
            assert_eq!(d.begin_draft(&id), Ok(DedupBegin::New));
            d.complete_guarded(&id, 1);
        }
        for (id, outcome) in [
            ("written", InputOutcome::Accepted(7)),
            ("partial", InputOutcome::Unknown),
            ("stale", InputOutcome::Refused(GuardRefusal::OutputChanged)),
            ("pending", InputOutcome::InFlight),
        ] {
            let replay = DedupBegin::Replay(outcome);
            assert_eq!(d.begin_draft(id), Ok(replay));
            assert_eq!(d.begin(id), replay);
            assert_eq!(d.begin_guarded(id), replay);
        }
    }

    #[test]
    fn draft_limit_preserves_replays_and_failed_enqueue_returns_space() {
        let mut d = InputDedup::new();
        d.begin_draft("first").unwrap();
        d.complete_guarded("first", 3);
        let id = "x".repeat(DRAFT_HISTORY_BUDGET - d.draft_charge - DRAFT_ENTRY_COST);
        assert_eq!(d.begin_draft(&id), Ok(DedupBegin::New));
        assert_eq!(
            d.begin_draft("next"),
            Err(InputQueueError::DraftHistoryFull)
        );
        assert_eq!(
            d.begin_draft("first"),
            Ok(DedupBegin::Replay(InputOutcome::Accepted(3)))
        );
        assert_eq!(d.begin("key"), DedupBegin::New);
        assert_eq!(d.begin_guarded("process"), DedupBegin::New);
        d.abort_guarded(&id);
        assert_eq!(d.begin_draft("next"), Ok(DedupBegin::New));
    }

    #[test]
    fn the_reviewed_ring_evicts_only_reviewed_ids() {
        let mut d = InputDedup::new();
        assert_eq!(d.begin("key"), DedupBegin::New);
        for i in 0..(INPUT_DEDUP_ENTRIES + 1) {
            d.begin_guarded(&format!("process-{i}"));
        }
        assert_eq!(
            d.len_guarded(),
            INPUT_DEDUP_ENTRIES,
            "검토 링도 상한이 있다"
        );
        assert_eq!(
            d.begin_guarded("process-0"),
            DedupBegin::New,
            "가장 오래된 프로세스 입력은 축출된다"
        );
        assert_eq!(
            d.begin("key"),
            DedupBegin::Replay(InputOutcome::InFlight),
            "일반 입력은 초문 그대로 남는다"
        );
    }

    #[test]
    fn chunk_guard_is_either_claimed_by_the_writer_or_abandoned_never_both() {
        let deadline = Instant::now();
        let claimed = ChunkGuard::new(7, || true, deadline);
        assert!(claimed.claim());
        assert!(
            !claimed.abandon(),
            "a claimed chunk can no longer be abandoned"
        );
        let abandoned = ChunkGuard::new(7, || true, deadline);
        assert!(abandoned.abandon());
        assert!(!abandoned.claim(), "an abandoned chunk is never written");

        let mut d = InputDedup::new();
        d.begin("draft");
        d.refused("draft", GuardRefusal::OutputChanged);
        assert_eq!(
            d.begin("draft"),
            DedupBegin::Replay(InputOutcome::Refused(GuardRefusal::OutputChanged))
        );
        d.refused("never-seen", GuardRefusal::Expired);
        assert_eq!(
            d.get("never-seen"),
            None,
            "update-only like complete/unknown"
        );
    }

    // -- resize coalescer ---------------------------------------------------

    #[test]
    fn resize_after_idle_is_immediate_and_drag_keeps_only_the_latest() {
        let clock = Arc::new(ManualClock::new(0));
        let mut c = ResizeCoalescer::new(clock.clone());
        c.submit(80, 24);
        c.submit(100, 30);
        assert_eq!(c.poll(), Some((100, 30)), "first actor turn needs no timer");
        clock.advance(1);
        c.submit(110, 35);
        clock.advance(14);
        c.submit(120, 40);
        assert_eq!(c.poll(), None, "drag stays bounded to one apply per window");
        clock.advance(1);
        assert_eq!(
            c.poll(),
            Some((120, 40)),
            "later requests do not extend the deadline"
        );
        clock.advance(100);
        c.submit(140, 50);
        assert_eq!(c.poll(), Some((140, 50)), "idle resize is immediate again");
    }

    #[test]
    fn resize_identical_dims_are_skipped() {
        let clock = Arc::new(ManualClock::new(0));
        let mut c = ResizeCoalescer::new(Arc::clone(&clock) as Arc<dyn Clock>);
        c.submit(80, 24);
        clock.advance(16);
        assert_eq!(c.poll(), Some((80, 24)));
        // Same as applied -> skipped entirely.
        assert_eq!(c.submit(80, 24), ResizeSubmit::Skipped);
        assert_eq!(c.poll(), None);
        // Pending duplicate -> skipped.
        assert_eq!(c.submit(90, 30), ResizeSubmit::Queued);
        assert_eq!(c.submit(90, 30), ResizeSubmit::Skipped);
    }

    /// The actor parks until `next_fire_ms` instead of polling on a fixed
    /// step: the deadline is the window boundary a coalesced follow-up waits
    /// for, and it disappears once the resize was taken.
    #[test]
    fn next_fire_ms_reports_the_coalescing_deadline() {
        let clock = Arc::new(ManualClock::new(1_000));
        let mut c = ResizeCoalescer::new(clock.clone());
        assert_eq!(c.next_fire_ms(), None, "nothing pending");
        c.submit(80, 24);
        assert_eq!(c.next_fire_ms(), Some(1_000), "after idle: due at once");
        assert_eq!(c.poll(), Some((80, 24)));
        assert_eq!(c.next_fire_ms(), None);
        clock.advance(4);
        c.submit(100, 30);
        assert_eq!(
            c.next_fire_ms(),
            Some(1_016),
            "a follow-up waits for the window boundary"
        );
        clock.advance(12);
        assert_eq!(c.poll(), Some((100, 30)));
        assert_eq!(c.next_fire_ms(), None);
    }

    #[test]
    #[should_panic(expected = "unvalidated dimensions")]
    fn resize_rejects_unvalidated_dimensions() {
        let mut c = ResizeCoalescer::new(Arc::new(ManualClock::new(0)));
        c.submit(0, 0);
    }

    #[test]
    fn manual_and_system_clocks_advance() {
        let manual = ManualClock::new(100);
        assert_eq!(manual.now_ms(), 100);
        manual.advance(16);
        assert_eq!(manual.now_ms(), 116);
        let sys = SystemClock;
        let a = sys.now_ms();
        std::thread::sleep(Duration::from_millis(5));
        assert!(sys.now_ms() >= a);
    }
}
