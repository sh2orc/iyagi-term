//! PTY wrapper over portable-pty 0.9 (spec `02-runner.md` §2–3).
//!
//! Ownership rules enforced here:
//! * the master stays alive for the whole session (dropping it closes the
//!   pty), and it is never handed to UI objects;
//! * the writer is acquired exactly ONCE (`take_writer`) and kept for the
//!   session lifetime — attach/detach never drops it because dropping the
//!   portable-pty writer sends EOF to the child. Consumers clone the guard
//!   per write via [`PtyHandle::write_input`], never the writer itself;
//! * readers are obtained per consumer through `try_clone_reader`;
//! * `argv` is the FULL argv vector including `argv[0]` (matches
//!   `GateTarget`); the element after the program is forwarded as arguments.
//!
//! This crate is sync-thread based (one reader thread + one writer thread per
//! session); no blocking PTY I/O happens on any async runtime.

use std::collections::BTreeMap;
use std::io::{Read, Write};
#[cfg(unix)]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

use portable_pty::{native_pty_system, Child, CommandBuilder, ExitStatus, MasterPty, PtySize};
use term_contracts::session::limits::{TERMINAL_MAX_DIM, TERMINAL_MIN_DIM};

use crate::input::GuardRefusal;

#[path = "spawn_order.rs"]
mod spawn_order;

#[derive(Debug, thiserror::Error)]
pub enum PtyError {
    #[error("pty open failed: {0}")]
    Open(String),
    #[error("spawning the first pty child failed: {0}")]
    Spawn(String),
    #[error("invalid terminal size {cols}x{rows}: each dimension must be {min}..={max}")]
    InvalidSize {
        cols: u16,
        rows: u16,
        min: u16,
        max: u16,
    },
    #[error("terminal resize failed: {0}")]
    Resize(String),
    #[error("polling child exit failed: {0}")]
    Wait(String),
    #[error("killing child failed: {0}")]
    Kill(String),
    #[error("obtaining pty reader failed: {0}")]
    Reader(String),
    #[error("pty I/O failed: {0}")]
    Io(String),
    /// The first child could not be created because the host ran out of
    /// process slots, file descriptors or memory (EAGAIN/EMFILE/ENFILE/ENOMEM)
    /// — not something another program would avoid.
    #[error("spawning the first pty child failed — host resources exhausted: {0}")]
    SpawnExhausted(String),
}

impl PtyError {
    /// Whether this spawn failure is the host's, not the program's: no pty
    /// device could be opened, or the OS refused the new process for lack of
    /// resources. Any other program would fail the same way, so a caller
    /// should not retry with a different shell.
    pub fn is_host_exhausted(&self) -> bool {
        matches!(self, PtyError::Open(_) | PtyError::SpawnExhausted(_))
    }
}

fn spawn_error(error: anyhow::Error) -> PtyError {
    launch_error(error, PtyError::Spawn)
}

fn writer_error(error: anyhow::Error) -> PtyError {
    launch_error(error, PtyError::Io)
}

/// Both writer setup and child stdio creation duplicate descriptors.
/// portable-pty can wrap the OS error in filedescriptor::Error::Dup.
fn launch_error(error: anyhow::Error, fallback: fn(String) -> PtyError) -> PtyError {
    let errno = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<std::io::Error>()?.raw_os_error());
    #[cfg(unix)]
    let exhausted = errno.is_some_and(|code| {
        matches!(
            code,
            libc::EAGAIN | libc::EMFILE | libc::ENFILE | libc::ENOMEM
        )
    });
    #[cfg(not(unix))]
    let exhausted = {
        let _ = errno;
        false
    };
    if exhausted {
        PtyError::SpawnExhausted(error.to_string())
    } else {
        fallback(error.to_string())
    }
}

/// `openpty` attempts before its failure is reported, and the wait after the
/// first one (doubled each time: 10, 20, 40, 80 ms). macOS fails a rare call
/// with errno -6 when ptys are opened concurrently; the next call works. A host
/// that is really out of ptys only answers 150 ms later. portable-pty returns
/// the errno as text, so every failure is retried.
const OPEN_ATTEMPTS: u32 = 5;
const OPEN_RETRY_MIN: std::time::Duration = std::time::Duration::from_millis(10);

fn open_with_retry<T>(
    mut open: impl FnMut() -> anyhow::Result<T>,
    mut sleep: impl FnMut(std::time::Duration),
) -> Result<T, PtyError> {
    let mut wait = OPEN_RETRY_MIN;
    let mut attempt = 1;
    loop {
        match open() {
            Ok(pty) => return Ok(pty),
            Err(error) if attempt < OPEN_ATTEMPTS => {
                tracing::warn!(%error, attempt, "pty open failed; retrying");
                sleep(wait);
                wait *= 2;
                attempt += 1;
            }
            Err(error) => {
                return Err(PtyError::Open(format!("{error} ({attempt} attempts)")));
            }
        }
    }
}

/// Locale variables that decide the child's charset, in POSIX precedence
/// order (LC_ALL > LC_CTYPE > LANG).
const LOCALE_VARS: [&str; 3] = ["LC_ALL", "LC_CTYPE", "LANG"];

/// Validate terminal dimensions (spec `02-runner.md` §6: 0x0 and values
/// outside the supported range are rejected before anything is applied).
pub fn validate_size(cols: u16, rows: u16) -> Result<(), PtyError> {
    let in_range = |v: u16| (TERMINAL_MIN_DIM..=TERMINAL_MAX_DIM).contains(&v);
    if in_range(cols) && in_range(rows) {
        Ok(())
    } else {
        Err(PtyError::InvalidSize {
            cols,
            rows,
            min: TERMINAL_MIN_DIM,
            max: TERMINAL_MAX_DIM,
        })
    }
}

/// `true` when a locale value selects a UTF-8 charset ("C.UTF-8",
/// "ko_KR.UTF-8", "utf-8", ...). Punctuation-insensitive so every spelling
/// the platform libraries accept is recognized.
fn value_selects_utf8(value: &str) -> bool {
    value
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect::<String>()
        .contains("UTF8")
}

/// Locale variables the child will see: launch overrides win over the
/// daemon's inherited environment, one value per variable.
fn effective_locale_vars(env_overrides: &BTreeMap<String, String>) -> [Option<String>; 3] {
    let mut vars = [None, None, None];
    for (slot, name) in vars.iter_mut().zip(LOCALE_VARS) {
        *slot = env_overrides
            .get(name)
            .cloned()
            .or_else(|| std::env::var(name).ok());
    }
    vars
}

/// The LC_CTYPE default to layer onto the child, if any:
/// - nonempty `LC_ALL` or explicit `LC_CTYPE` → `None` (a caller who pinned
///   the charset, UTF-8 or not, is respected — same policy as color overrides);
///   An empty `LC_ALL` does not override `LC_CTYPE` in POSIX locale selection.
/// - `LANG` already UTF-8 → `None`;
/// - no locale variables at all (GUI launch) or a non-UTF-8 `LANG` such as
///   `C`/`ko_KR.EUC-KR` → the platform UTF-8 default (POSIX: LC_CTYPE beats
///   LANG, so this upgrades without fighting the inherited value).
pub(crate) fn utf8_ctype_default(
    vars: &[Option<String>; 3],
    platform_default: Option<&str>,
) -> Option<String> {
    let platform_default = platform_default?;
    let [lc_all, lc_ctype, lang] = vars;
    if lc_all.as_ref().is_some_and(|value| !value.is_empty()) || lc_ctype.is_some() {
        return None;
    }
    match lang {
        Some(value) if value_selects_utf8(value) => None,
        _ => Some(platform_default.to_string()),
    }
}

/// Platform's UTF-8 LC_CTYPE default. Windows returns `None`: ConPTY
/// negotiates charsets internally (UTF-16 pipe) and locale variables are not
/// part of that contract.
fn platform_utf8_ctype() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        Some(macos_utf8_ctype())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Some("C.UTF-8".to_string())
    }
    #[cfg(windows)]
    {
        None
    }
}

/// macOS: the user's region preference (`AppleLocale` `ko_KR` →
/// `ko_KR.UTF-8`), validated against `locale -a` — an unknown value would
/// silently fall back to the C locale again. Cached: spawn latency pays for
/// the two helper processes once per daemon.
#[cfg(target_os = "macos")]
fn macos_utf8_ctype() -> String {
    static DEFAULT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    DEFAULT
        .get_or_init(|| {
            let preference = std::process::Command::new("defaults")
                .args(["read", "-g", "AppleLocale"])
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .and_then(|locale| locale.split('@').next().map(str::to_string))
                .filter(|base| !base.is_empty());
            let mut candidates: Vec<String> = preference
                .map(|base| format!("{base}.UTF-8"))
                .into_iter()
                .collect();
            candidates.push("en_US.UTF-8".to_string());
            candidates.push("C.UTF-8".to_string());
            let available = std::process::Command::new("locale")
                .arg("-a")
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| {
                    String::from_utf8_lossy(&o.stdout)
                        .lines()
                        .map(|line| line.trim().to_string())
                        .collect::<std::collections::HashSet<_>>()
                });
            let chosen = match available {
                Some(set) => candidates.into_iter().find(|c| set.contains(c)),
                None => candidates.first().cloned(),
            };
            // Unreachable in practice: macOS always lists en_US.UTF-8/C.UTF-8.
            chosen.unwrap_or_else(|| {
                tracing::debug!("locale -a listed no known UTF-8 locale; using C.UTF-8");
                "C.UTF-8".to_string()
            })
        })
        .clone()
}

/// Guarantee the child a UTF-8 charset. The frontend speaks UTF-8 end to end
/// (xterm rendering, base64 transport), so a PTY child in the C locale's
/// single-byte mode mangles multibyte input — Hangul commits byte-wise and
/// backspace/arrows act on bytes. GUI launches inherit no LANG/LC_* at all
/// (the same gap as TERM above), so default LC_CTYPE when nothing explicit
/// pins the charset. Message language (LANG) is deliberately left alone.
fn apply_utf8_ctype_default(cmd: &mut CommandBuilder, env_overrides: &BTreeMap<String, String>) {
    let vars = effective_locale_vars(env_overrides);
    if let Some(value) = utf8_ctype_default(&vars, platform_utf8_ctype().as_deref()) {
        cmd.env("LC_CTYPE", value);
    }
}

/// A session-owned PTY: master + once-acquired writer + first child handle.
/// [`PtyHandle::input_side`]: who reads the terminal's input right now.
#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InputSide {
    pub foreground_group: u32,
    /// Line-buffered input (a shell running a command, `read`); full-screen
    /// and prompt UIs (AI CLIs, line editors) switch it off.
    pub canonical: bool,
    /// Input bytes written to the terminal that no program has read yet.
    pub pending: usize,
}

pub struct PtyHandle {
    /// `None` after [`PtyHandle::close`]: the master is the pty's lifetime
    /// owner. On Windows taking+dropping it runs `ClosePseudoConsole`, which
    /// unblocks a reader blocked in `read()` — killing the child alone does
    /// NOT do that on ConPTY. On Unix the reader owns its own dup of the
    /// master fd, so closing here alone would not wake it; the
    /// [`PollingReader`] stop signal does (see [`PtyHandle::close`]).
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    /// Shared so the Windows ConPTY query responder (see [`PtyHandle::reader`])
    /// can reply to conhost while the writer thread owns input writes.
    /// `None` after [`PtyHandle::close`]: the writer holds its own dup of
    /// the master, and the pty only hangs up once every master fd is gone.
    writer: std::sync::Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    pid: Option<u32>,
    /// Unix: tells [`PollingReader`]s to return EOF (waking any blocked in
    /// `poll`), and the non-blocking input writer to give up its pending
    /// chunk.
    #[cfg(unix)]
    reader_stop: std::sync::Arc<ReaderStop>,
    /// Monotonic ms (+1, so 0 means "not blocked") since which the current
    /// input write has made no progress because the tty input queue is full
    /// — the foreground program is not reading (hung, busy, stopped). See
    /// [`PtyHandle::input_blocked_marker`].
    input_blocked_since: std::sync::Arc<AtomicU64>,
    /// Shared with every [`PollingReader`]; see [`PtyHandle::try_guarded_write`].
    #[cfg(unix)]
    intake: std::sync::Arc<IntakeFence>,
    /// The master took O_NONBLOCK, so no write can block while the intake
    /// fence is held.
    #[cfg(unix)]
    nonblocking: bool,
}

/// One [`PtyHandle::try_guarded_write`] attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardedAttempt {
    /// `n` (≥ 1) bytes reached the PTY: the input is committed.
    Written(usize),
    /// The tty input queue is full; nothing was written.
    WouldBlock,
    /// Pending output, a failed check or an unusable PTY; nothing was written.
    Refused(GuardRefusal),
}

/// Unix output-intake fence. A [`PollingReader`] holds `lock` around each
/// non-blocking read of the master and counts what it took; a guarded write
/// holds it while it proves no output is pending and writes, so the reader
/// cannot consume output between that proof and the write.
#[cfg(unix)]
#[derive(Default)]
struct IntakeFence {
    lock: Mutex<()>,
    bytes_read: AtomicU64,
}

/// Monotonic millisecond clock shared by the input-stall marker.
fn monotonic_ms() -> u64 {
    // input.rs의 SystemClock과 같은 원천(프로세스 단 하나의 epoch)을 쓴다 —
    // 사본을 두면 스톨 마커와 actor의 시간 판정이 서로 다른 시계를 읽게 된다.
    use crate::input::Clock as _;
    crate::input::SystemClock.now_ms()
}

/// How long an input write has been stalled, from a marker returned by
/// [`PtyHandle::input_blocked_marker`]. `None` while input flows.
pub fn input_blocked_for(marker: &AtomicU64) -> Option<std::time::Duration> {
    match marker.load(Ordering::Acquire) {
        0 => None,
        since => Some(std::time::Duration::from_millis(
            monotonic_ms().saturating_sub(since - 1),
        )),
    }
}

/// Backoff bounds while the tty input queue is full (Unix non-blocking
/// writer). Only a stalled session pays these wake-ups.
#[cfg(unix)]
const INPUT_RETRY_MIN_MS: u64 = 5;
#[cfg(unix)]
const INPUT_RETRY_MAX_MS: u64 = 100;

/// Unix stop signal shared by a pty's [`PollingReader`]s and its input
/// writer. The flag is the truth; the self-pipe only wakes readers blocked
/// in `poll`: [`ReaderStop::signal`] writes one byte that is never read, so
/// the read end stays readable for every reader at once (level-triggered)
/// and a reader can poll without a timeout. Without a pipe (descriptors
/// exhausted at spawn) readers fall back to a bounded poll step.
#[cfg(unix)]
struct ReaderStop {
    stopped: AtomicBool,
    wake: Option<(std::io::PipeReader, std::io::PipeWriter)>,
}

#[cfg(unix)]
impl ReaderStop {
    fn new() -> Self {
        let wake = match std::io::pipe() {
            Ok(pair) => Some(pair),
            Err(error) => {
                tracing::warn!(
                    %error,
                    "pty reader stop pipe unavailable; readers poll on a bounded step"
                );
                None
            }
        };
        Self {
            stopped: AtomicBool::new(false),
            wake,
        }
    }

    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    /// Set the flag, then wake every reader. Idempotent: at most one byte
    /// ever goes into the (otherwise empty) pipe, so the write cannot block.
    fn signal(&self) {
        if self.stopped.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Some((_, writer)) = &self.wake {
            let _ = (&*writer).write(&[1]);
        }
    }

    fn wake_fd(&self) -> Option<std::os::unix::io::RawFd> {
        use std::os::unix::io::AsRawFd;
        self.wake.as_ref().map(|(reader, _)| reader.as_raw_fd())
    }
}

/// Unix reader over a private dup of the master fd. portable-pty's
/// `try_clone_reader` also dups the fd, but a blocking `read()` on it only
/// returns when data arrives or EVERY slave fd is closed — a descendant that
/// kept the slave (`sleep 1000 &` from an exited shell) blocks the reader
/// thread, and with it the actor's `join`, for as long as it lives.
/// The reader polls the master together with the [`ReaderStop`] pipe, so
/// [`PtyHandle::close`] ends the thread promptly without the reader waking
/// on a timer (it used to poll in 250 ms steps — 4 wake-ups/s per idle
/// session); the fd is closed on drop so the pty can hang up.
#[cfg(unix)]
struct PollingReader {
    fd: std::os::unix::io::RawFd,
    stop: std::sync::Arc<ReaderStop>,
    intake: std::sync::Arc<IntakeFence>,
    /// The stop pipe misbehaved (readable without the flag set): poll the
    /// master alone on the bounded step from then on.
    step_fallback: bool,
}

/// Poll step for a [`PollingReader`] without a usable stop pipe: bounds how
/// long `close()` waits for the reader thread to notice the stop flag.
#[cfg(unix)]
const READER_POLL_STEP_MS: libc::c_int = 250;

/// PTY 출력 reader — [`Read`]에 시간 제한 읽기를 더한 것. 레코드 병합
/// (`actor.rs`의 reader 스레드)이 "이 시간 안에 더 오는가"를 묻는 데 쓴다.
pub trait PtyRead: Read + Send {
    /// 최대 `timeout`까지 기다려 한 번 읽는다. 그 사이 아무것도 오지 않으면
    /// [`std::io::ErrorKind::WouldBlock`].
    fn read_within(
        &mut self,
        buf: &mut [u8],
        timeout: std::time::Duration,
    ) -> std::io::Result<usize>;
}

#[cfg(unix)]
impl Read for PollingReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.read_until(buf, None)
    }
}

#[cfg(unix)]
impl PtyRead for PollingReader {
    fn read_within(
        &mut self,
        buf: &mut [u8],
        timeout: std::time::Duration,
    ) -> std::io::Result<usize> {
        self.read_until(buf, Some(std::time::Instant::now() + timeout))
    }
}

#[cfg(unix)]
impl PollingReader {
    /// `deadline`까지 아무것도 오지 않으면 `WouldBlock`.
    fn read_until(
        &mut self,
        buf: &mut [u8],
        deadline: Option<std::time::Instant>,
    ) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        loop {
            if self.stop.is_stopped() {
                // Reported as EOF: the actor treats it exactly like a pty
                // hangup (the session is finalizing anyway).
                return Ok(0);
            }
            let wake_fd = self.stop.wake_fd().filter(|_| !self.step_fallback);
            let mut fds = [
                libc::pollfd {
                    fd: self.fd,
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: wake_fd.unwrap_or(-1),
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            let left_ms = deadline.map(|at| {
                at.saturating_duration_since(std::time::Instant::now())
                    .as_millis()
                    .min(i32::MAX as u128) as libc::c_int
            });
            let (nfds, timeout) = match (wake_fd, left_ms) {
                (Some(_), None) => (2, -1),
                (Some(_), Some(ms)) => (2, ms),
                (None, None) => (1, READER_POLL_STEP_MS),
                (None, Some(ms)) => (1, ms.min(READER_POLL_STEP_MS)),
            };
            // SAFETY: `fds` holds `nfds` valid, initialized pollfds for the
            // duration of the call; the master dup is owned by this reader
            // until drop and the pipe by the shared `ReaderStop`.
            let ready = unsafe { libc::poll(fds.as_mut_ptr(), nfds, timeout) };
            if ready < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
            if ready == 0 {
                // Nothing arrived before the deadline.
                if left_ms == Some(0) {
                    return Err(std::io::Error::from(std::io::ErrorKind::WouldBlock));
                }
                continue;
            }
            if fds[0].revents == 0 {
                // Only the stop pipe fired. `signal` sets the flag before it
                // writes, so the check at the top ends the read; a pipe that
                // reports anything without the flag would spin — poll the
                // master alone on the bounded step instead.
                if !self.stop.is_stopped() {
                    self.step_fallback = true;
                }
                continue;
            }
            // Readable, hung up or errored: a read returns at once in all
            // three cases (data / EOF / EIO — the actor maps errors to
            // EOF). `spawn()` sets O_NONBLOCK on the master's open file
            // description, which this reader's dup shares — so a read can
            // still come back WouldBlock (spuriously, right after poll
            // said readable). Treat it like a poll timeout and go around
            // again; the writer side handles the flag symmetrically with
            // its own bounded WouldBlock retry.
            let n = {
                // Read and count under the fence: a guarded write must never
                // see output gone from the kernel but not yet counted.
                let _fence = self.intake.lock.lock().unwrap_or_else(|p| p.into_inner());
                // SAFETY: `buf` is a valid writable slice of `buf.len()` bytes.
                let n = unsafe { libc::read(self.fd, buf.as_mut_ptr().cast(), buf.len()) };
                if n > 0 {
                    self.intake.bytes_read.fetch_add(n as u64, Ordering::AcqRel);
                }
                n
            };
            if n < 0 {
                let err = std::io::Error::last_os_error();
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::Interrupted | std::io::ErrorKind::WouldBlock
                ) {
                    continue;
                }
                return Err(err);
            }
            return Ok(n as usize);
        }
    }
}

#[cfg(unix)]
impl Drop for PollingReader {
    fn drop(&mut self) {
        // SAFETY: the fd was created by F_DUPFD_CLOEXEC in `PtyHandle::reader`
        // and is owned exclusively by this reader.
        unsafe {
            libc::close(self.fd);
        }
    }
}

impl PtyHandle {
    /// Open a pty at `cols`x`rows` and spawn `program` as its FIRST child
    /// (the launch-helper in the gate flow; a plain CLI for direct tests).
    ///
    /// Environment layering, in order: the daemon's inherited environment,
    /// the PTY baseline (TERM/COLORTERM/TERM_PROGRAM, UTF-8 LC_CTYPE
    /// default), then every name in `env_remove` is dropped, then
    /// `env_overrides` are applied. `env_remove` neutralizes inherited
    /// provider/auth variables (e.g. `ANTHROPIC_API_KEY` for a routed Claude
    /// launch) without the caller having to know the daemon's environment;
    /// an override of a removed name still wins because it is applied last.
    /// Names that are not present are ignored.
    pub fn spawn(
        cols: u16,
        rows: u16,
        program: &str,
        argv: &[String],
        env_overrides: &BTreeMap<String, String>,
        env_remove: &[String],
        cwd: Option<&str>,
    ) -> Result<Self, PtyError> {
        validate_size(cols, rows)?;
        let size = PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        };
        let pair = open_with_retry(|| native_pty_system().openpty(size), std::thread::sleep)?;
        let mut cmd = CommandBuilder::new(program);
        for arg in argv.iter().skip(1) {
            cmd.arg(arg);
        }
        // An inherited size can mask this PTY's actual dimensions in child
        // programs, even after resize. Explicit launch overrides still apply below.
        cmd.env_remove("COLUMNS");
        cmd.env_remove("LINES");
        // Advertise our xterm renderer, independent of the daemon's parent
        // terminal (GUI launches may have no TERM, agents may pass TERM=dumb).
        // Color policy from an IDE/agent belongs to its captured output, not
        // this interactive PTY. Explicit launch overrides below still win.
        for key in ["NO_COLOR", "FORCE_COLOR", "CLICOLOR", "CLICOLOR_FORCE"] {
            cmd.env_remove(key);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "iyagi");
        apply_utf8_ctype_default(&mut cmd, env_overrides);
        // Caller-requested removals come AFTER the baseline and BEFORE the
        // overrides: the child must not see the daemon's inherited copy of
        // these names, but an explicit override for the same name is the
        // launch's decision and is re-added below.
        for key in env_remove {
            cmd.env_remove(key);
        }
        for (key, value) in env_overrides {
            cmd.env(key, value);
        }
        if let Some(dir) = cwd.filter(|d| !d.is_empty()) {
            cmd.cwd(dir);
        }
        // Acquire the fallible writer before creating a child: otherwise a
        // writer error can leave an untracked process after returning Err.
        let (writer, child) = spawn_order::writer_before_spawn(
            || pair.master.take_writer().map_err(writer_error),
            || pair.slave.spawn_command(cmd).map_err(spawn_error),
        )?;
        // The first child now owns the slave side; keeping our slave open
        // would prevent EOF semantics, so drop it immediately after spawn.
        drop(pair.slave);
        // Unix: the master's open file description goes non-blocking. A
        // blocking write into a full tty input queue (a raw-mode TUI that
        // stopped reading: hung, busy, SIGSTOPped) never returns — it held
        // the writer lock forever, so every later key queued behind it and
        // `close()` (plus portable-pty's EOF-on-drop write) wedged the
        // session finalize, leaving its processes alive. The flag is shared
        // by the writer and reader dups: `write_input` retries WouldBlock
        // with a bounded backoff, and `PollingReader` already polls first
        // and treats WouldBlock as "poll again". Failure to set it keeps
        // the old blocking behaviour.
        #[cfg(unix)]
        let nonblocking = match pair.master.as_raw_fd() {
            Some(fd) => {
                // SAFETY: fcntl on a valid descriptor owned by the master.
                let ok = unsafe {
                    let flags = libc::fcntl(fd, libc::F_GETFL);
                    flags >= 0 && libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) == 0
                };
                if !ok {
                    tracing::warn!(
                        error = %std::io::Error::last_os_error(),
                        "pty master could not be made non-blocking; input writes may block"
                    );
                }
                ok
            }
            None => false,
        };
        let pid = child.process_id();
        Ok(Self {
            master: Mutex::new(Some(pair.master)),
            writer: std::sync::Arc::new(Mutex::new(Some(writer))),
            child: Mutex::new(child),
            pid,
            input_blocked_since: std::sync::Arc::new(AtomicU64::new(0)),
            #[cfg(unix)]
            reader_stop: std::sync::Arc::new(ReaderStop::new()),
            #[cfg(unix)]
            intake: std::sync::Arc::new(IntakeFence::default()),
            #[cfg(unix)]
            nonblocking,
        })
    }

    /// Close the master and the writer, and (Unix) stop every reader
    /// obtained from [`PtyHandle::reader`]. Readers return EOF at once (the
    /// stop pipe wakes their `poll`), so a session's reader thread can
    /// always be joined even while a descendant still holds the slave; once
    /// the reader's dup is gone too, no master fd remains and the pty hangs
    /// up. Windows: `ClosePseudoConsole` unblocks the reader. Further IO
    /// fails. Idempotent.
    pub fn close(&self) {
        #[cfg(unix)]
        self.reader_stop.signal();
        let taken = self.master.lock().unwrap_or_else(|p| p.into_inner()).take();
        drop(taken);
        let writer = self.lock_writer().take();
        drop(writer);
    }

    pub fn is_closed(&self) -> bool {
        self.master
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_none()
    }

    /// A fresh readable end (output of the child side). Each consumer gets
    /// its own clone via `try_clone_reader`.
    ///
    /// On Windows the clone is wrapped in a [`ConPtyQueryResponder`]:
    /// conhost sends a cursor-position request (`ESC[6n`) when a ConPTY
    /// starts (and after resizes, due to the resize quirk) and delays
    /// passing the child's output through until it gets a response. A real
    /// terminal emulator answers; the daemon is a transport, so the reader
    /// path answers on its behalf. The query bytes are still delivered to
    /// the consumer unchanged — the journal stays byte-exact.
    ///
    /// On Unix the reader is a [`PollingReader`] over a private
    /// close-on-exec dup of the master fd, stoppable by [`PtyHandle::close`].
    pub fn reader(&self) -> Result<Box<dyn PtyRead>, PtyError> {
        let master = self.master.lock().unwrap_or_else(|p| p.into_inner());
        let master_ref = master
            .as_ref()
            .ok_or_else(|| PtyError::Reader("pty closed".into()))?;
        #[cfg(windows)]
        {
            let raw: Box<dyn Read + Send> = master_ref
                .try_clone_reader()
                .map_err(|e| PtyError::Reader(e.to_string()))?;
            drop(master);
            Ok(Box::new(ConPtyQueryResponder::new(
                raw,
                std::sync::Arc::clone(&self.writer),
            )))
        }
        #[cfg(unix)]
        {
            let fd = master_ref
                .as_raw_fd()
                .ok_or_else(|| PtyError::Reader("pty master has no fd".into()))?;
            // SAFETY: `fd` is a valid open descriptor owned by the master for
            // the duration of this call (the lock is held).
            let dup = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
            drop(master);
            if dup < 0 {
                return Err(PtyError::Reader(
                    std::io::Error::last_os_error().to_string(),
                ));
            }
            Ok(Box::new(PollingReader {
                fd: dup,
                stop: std::sync::Arc::clone(&self.reader_stop),
                intake: std::sync::Arc::clone(&self.intake),
                step_fallback: false,
            }))
        }
    }

    /// Write raw input to the child (writer thread path). One outstanding
    /// write at a time is guaranteed by the single writer thread that owns
    /// all calls to this method.
    ///
    /// Unix: the master is non-blocking (see [`PtyHandle::spawn`]). While
    /// the tty input queue is full the write retries with a bounded backoff,
    /// holding the writer lock only for each attempt, so [`PtyHandle::close`]
    /// is never blocked behind it; the stall is published through
    /// [`PtyHandle::input_blocked_marker`] and `close()` aborts the chunk.
    pub fn write_input(&self, bytes: &[u8]) -> Result<usize, PtyError> {
        self.write_input_while(bytes, |_| true)
    }

    /// A short count means ownership was lost. Check again on every retry,
    /// including after backpressure and between partial writes. Pass the number
    /// of bytes already written, which stays zero on a blocked first write.
    pub(crate) fn write_input_while(
        &self,
        bytes: &[u8],
        allowed: impl Fn(usize) -> bool,
    ) -> Result<usize, PtyError> {
        let result = self.write_input_inner(bytes, allowed);
        self.input_blocked_since.store(0, Ordering::Release);
        result
    }

    #[cfg(not(unix))]
    fn write_input_inner(
        &self,
        bytes: &[u8],
        allowed: impl Fn(usize) -> bool,
    ) -> Result<usize, PtyError> {
        let mut writer = self.lock_writer();
        if !allowed(0) {
            return Ok(0);
        }
        writer
            .as_mut()
            .ok_or_else(|| PtyError::Io("pty closed".into()))?
            .write_all(bytes)
            .map(|_| bytes.len())
            .map_err(|e| PtyError::Io(e.to_string()))
    }

    #[cfg(unix)]
    fn write_input_inner(
        &self,
        bytes: &[u8],
        allowed: impl Fn(usize) -> bool,
    ) -> Result<usize, PtyError> {
        let mut written = 0usize;
        let mut backoff_ms = INPUT_RETRY_MIN_MS;
        while written < bytes.len() {
            if self.reader_stop.is_stopped() {
                return Err(PtyError::Io("pty closed".into()));
            }
            let attempt = {
                let mut writer = self.lock_writer();
                if !allowed(written) {
                    return Ok(written);
                }
                match writer.as_mut() {
                    Some(w) => w.write(&bytes[written..]),
                    None => return Err(PtyError::Io("pty closed".into())),
                }
            };
            match attempt {
                Ok(0) => return Err(PtyError::Io("pty accepted no bytes".into())),
                Ok(n) => {
                    written += n;
                    backoff_ms = INPUT_RETRY_MIN_MS;
                    self.input_blocked_since.store(0, Ordering::Release);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {
                    // EINTR 자체는 드물지만 시그널이 촘촘한 순간(SIGCHLD·타이머)
                    // 에는 잠금을 쥔 스핀이 된다 — 최소 한 박자 양보한다(진행이
                    // 아니므로 막힘 시계는 그대로).
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    let _ = self.input_blocked_since.compare_exchange(
                        0,
                        monotonic_ms() + 1,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    );
                    std::thread::sleep(std::time::Duration::from_millis(backoff_ms));
                    backoff_ms = (backoff_ms * 2).min(INPUT_RETRY_MAX_MS);
                }
                Err(e) => return Err(PtyError::Io(e.to_string())),
            }
        }
        Ok(bytes.len())
    }

    /// One review-gated write attempt (writer thread only). Under the intake
    /// fence it refuses if the kernel holds unread output, then lets `check`
    /// judge the count of bytes the reader has taken, then makes a single
    /// non-blocking write — no output can be consumed between the check and
    /// the write. Nothing is written unless the result is `Written`.
    #[cfg(unix)]
    pub fn try_guarded_write(
        &self,
        bytes: &[u8],
        check: impl FnOnce(u64) -> Result<(), GuardRefusal>,
    ) -> GuardedAttempt {
        if !self.nonblocking || bytes.is_empty() || self.reader_stop.is_stopped() {
            return GuardedAttempt::Refused(GuardRefusal::Unavailable);
        }
        let _fence = self.intake.lock.lock().unwrap_or_else(|p| p.into_inner());
        let revents = {
            let master = self.master.lock().unwrap_or_else(|p| p.into_inner());
            let Some(fd) = master.as_ref().and_then(|m| m.as_raw_fd()) else {
                return GuardedAttempt::Refused(GuardRefusal::Unavailable);
            };
            let mut pending = libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: one initialized pollfd; the master lock keeps `fd` open.
            if unsafe { libc::poll(&mut pending, 1, 0) } < 0 {
                return GuardedAttempt::Refused(GuardRefusal::Unavailable);
            }
            pending.revents
        };
        if revents & libc::POLLIN != 0 {
            return GuardedAttempt::Refused(GuardRefusal::OutputChanged);
        }
        if revents != 0 {
            // Hang-up or error: the session is ending.
            return GuardedAttempt::Refused(GuardRefusal::Unavailable);
        }
        if let Err(refusal) = check(self.intake.bytes_read.load(Ordering::Acquire)) {
            return GuardedAttempt::Refused(refusal);
        }
        let attempt = {
            let mut writer = self.lock_writer();
            match writer.as_mut() {
                Some(writer) => writer.write(bytes),
                None => return GuardedAttempt::Refused(GuardRefusal::Unavailable),
            }
        };
        match attempt {
            Ok(0) => GuardedAttempt::WouldBlock,
            Ok(n) => GuardedAttempt::Written(n),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) =>
            {
                GuardedAttempt::WouldBlock
            }
            // write(2) fails only when it transferred nothing.
            Err(_) => GuardedAttempt::Refused(GuardRefusal::Unavailable),
        }
    }

    /// ConPTY readers block inside ReadFile, so output intake cannot be
    /// fenced against a write: review-gated input is unavailable.
    #[cfg(not(unix))]
    pub fn try_guarded_write(
        &self,
        _bytes: &[u8],
        _check: impl FnOnce(u64) -> Result<(), GuardRefusal>,
    ) -> GuardedAttempt {
        GuardedAttempt::Refused(GuardRefusal::Unavailable)
    }

    /// Shared marker of the current input stall (read it with
    /// [`input_blocked_for`]). Non-zero only while a write is waiting on a
    /// full tty input queue.
    pub fn input_blocked_marker(&self) -> std::sync::Arc<AtomicU64> {
        std::sync::Arc::clone(&self.input_blocked_since)
    }

    /// Apply a new size. Validates `2..=1000` on each dimension first; the
    /// pty keeps its previous size when validation fails.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), PtyError> {
        validate_size(cols, rows)?;
        let master = self.master.lock().unwrap_or_else(|p| p.into_inner());
        match master.as_ref() {
            Some(m) => m
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| PtyError::Resize(e.to_string())),
            None => Err(PtyError::Resize("pty closed".into())),
        }
    }

    /// Current kernel-known size as `(cols, rows)`.
    pub fn size(&self) -> Result<(u16, u16), PtyError> {
        let master = self.master.lock().unwrap_or_else(|p| p.into_inner());
        match master.as_ref() {
            Some(m) => {
                let size = m.get_size().map_err(|e| PtyError::Resize(e.to_string()))?;
                Ok((size.cols, size.rows))
            }
            None => Err(PtyError::Resize("pty closed".into())),
        }
    }

    /// Non-blocking exit poll (`try_wait`): `None` while the child runs.
    pub fn poll_exit(&self) -> Result<Option<ExitStatus>, PtyError> {
        self.child
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .try_wait()
            .map_err(|e| PtyError::Wait(e.to_string()))
    }

    /// Terminate the first child (cancel path; group teardown of descendants
    /// is the platform layer's job, not the pty's).
    pub fn kill(&self) -> Result<(), PtyError> {
        self.child
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .kill()
            .map_err(|e| PtyError::Kill(e.to_string()))
    }

    /// Pid of the first child, if the platform reports one.
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// Foreground group leader on Unix, root process on ConPTY.
    pub(crate) fn input_process(&self) -> Option<u32> {
        #[cfg(unix)]
        {
            let master = self.master.lock().unwrap_or_else(|p| p.into_inner());
            u32::try_from(master.as_ref()?.process_group_leader()?)
                .ok()
                .filter(|p| *p != 0)
        }
        #[cfg(not(unix))]
        {
            self.pid()
        }
    }

    /// Who takes the terminal's input right now, for a writer that must not
    /// type into the wrong program: the foreground process group, whether
    /// input is line-buffered (canonical) and how many input bytes nobody has
    /// read yet. `None` when the pty is closed or the kernel would not say.
    #[cfg(unix)]
    pub fn input_side(&self) -> Option<InputSide> {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;
        let (foreground_group, slave) = {
            let master = self.master.lock().unwrap_or_else(|p| p.into_inner());
            let master = master.as_ref()?;
            (master.process_group_leader()?, master.tty_name()?)
        };
        let foreground_group = u32::try_from(foreground_group).ok()?;
        // The line mode and unread input are the slave side's: open it only to
        // look, never as a controlling tty, and close it right away.
        let slave = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
            .open(slave)
            .ok()?;
        // SAFETY: tcgetattr fills the zeroed struct from an open tty fd.
        let mut mode: libc::termios = unsafe { std::mem::zeroed() };
        if unsafe { libc::tcgetattr(slave.as_raw_fd(), &mut mode) } != 0 {
            return None;
        }
        let mut pending: libc::c_int = 0;
        // SAFETY: FIONREAD stores one int for an open tty fd.
        if unsafe { libc::ioctl(slave.as_raw_fd(), libc::FIONREAD, &mut pending) } != 0 {
            return None;
        }
        Some(InputSide {
            foreground_group,
            canonical: mode.c_lflag & libc::ICANON != 0,
            pending: usize::try_from(pending).ok()?,
        })
    }

    fn lock_writer(&self) -> MutexGuard<'_, Option<Box<dyn Write + Send>>> {
        self.writer.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// conhost's cursor-position request. It carries no parameters.
#[cfg(windows)]
const DSR_QUERY: &[u8; 4] = b"\x1b[6n";
/// Minimal valid CPR reply (row 1, column 1). conhost only needs SOME
/// well-formed response before it releases the child's output.
#[cfg(windows)]
const DSR_REPLY: &[u8; 6] = b"\x1b[1;1R";

/// Windows-only transport fix: answers conhost's `ESC[6n` so the ConPTY
/// output path is not stalled at startup (see [`PtyHandle::reader`]).
/// Bytes are passed through unmodified.
#[cfg(windows)]
struct ConPtyQueryResponder {
    inner: Box<dyn Read + Send>,
    writer: std::sync::Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    /// Rolling tail of recently delivered bytes so a query split across
    /// chunk boundaries is still detected.
    tail: Vec<u8>,
}

#[cfg(windows)]
impl ConPtyQueryResponder {
    fn new(
        inner: Box<dyn Read + Send>,
        writer: std::sync::Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    ) -> Self {
        Self {
            inner,
            writer,
            tail: Vec::new(),
        }
    }

    fn maybe_reply(&mut self, chunk: &[u8]) {
        let mut window = self.tail.clone();
        window.extend_from_slice(chunk);
        if window.windows(DSR_QUERY.len()).any(|w| w == DSR_QUERY) {
            // Never block the reader on the writer: try_lock and skip if
            // the writer thread holds it mid-write (conhost re-asks).
            if let Ok(mut writer) = self.writer.try_lock() {
                if let Some(writer) = writer.as_mut() {
                    let _ = writer.write_all(DSR_REPLY);
                    let _ = writer.flush();
                }
            }
        }
        let keep = window.len().min(DSR_QUERY.len() - 1);
        self.tail.clear();
        self.tail.extend_from_slice(&window[window.len() - keep..]);
    }
}

#[cfg(windows)]
impl Read for ConPtyQueryResponder {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.maybe_reply(&buf[..n]);
        }
        Ok(n)
    }
}

#[cfg(windows)]
impl PtyRead for ConPtyQueryResponder {
    /// The ConPTY pipe offers no timed read, so this blocks exactly like
    /// [`Read::read`]; the actor does not coalesce records on Windows.
    fn read_within(
        &mut self,
        buf: &mut [u8],
        _timeout: std::time::Duration,
    ) -> std::io::Result<usize> {
        self.read(buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn writer_obtained_before_spawn_still_starts_pty() {
        let argv = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "printf R".to_string(),
        ];
        let pty = PtyHandle::spawn(80, 24, "/bin/sh", &argv, &BTreeMap::new(), &[], None)
            .expect("spawn shell");
        let mut reader = pty.reader().expect("open reader");
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut byte = [0];
            let result = reader.read_exact(&mut byte).map(|_| byte[0]);
            let _ = ready_tx.send(result);
        });
        let result = ready_rx.recv_timeout(std::time::Duration::from_secs(3));
        let _ = pty.kill();
        pty.close();
        assert!(
            matches!(result, Ok(Ok(b'R'))),
            "unexpected PTY output: {result:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn pty_reports_a_shell_exiting_without_input() {
        let argv = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "exit 0".to_string(),
        ];
        let pty = PtyHandle::spawn(80, 24, "/bin/sh", &argv, &BTreeMap::new(), &[], None)
            .expect("spawn shell");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            if let Some(status) = pty.poll_exit().expect("poll shell") {
                pty.close();
                assert!(status.success(), "shell exited unsuccessfully: {status:?}");
                return;
            }
            if std::time::Instant::now() >= deadline {
                let _ = pty.kill();
                pty.close();
                panic!("shell exit was not observed");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    #[cfg(unix)]
    #[test]
    fn writer_obtained_before_spawn_delivers_input_to_ready_shell() {
        let argv = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "stty -echo; printf READY; IFS= read -r line; printf 'ACK:%s' \"$line\"".to_string(),
        ];
        let pty = PtyHandle::spawn(80, 24, "/bin/sh", &argv, &BTreeMap::new(), &[], None)
            .expect("spawn shell");
        let mut reader = pty.reader().expect("open reader");
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut buffer = [0; 128];
            while let Ok(size) = reader.read(&mut buffer) {
                if size == 0 || tx.send(buffer[..size].to_vec()).is_err() {
                    break;
                }
            }
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let mut output = Vec::new();
        let mut sent = false;
        while std::time::Instant::now() < deadline {
            if let Ok(chunk) = rx.recv_timeout(std::time::Duration::from_millis(100)) {
                output.extend_from_slice(&chunk);
                if !sent && output.windows(5).any(|part| part == b"READY") {
                    sent = pty.write_input(b"writer-order-test\n").is_ok();
                }
                if output
                    .windows(21)
                    .any(|part| part == b"ACK:writer-order-test")
                {
                    break;
                }
            }
        }
        let _ = pty.kill();
        pty.close();
        assert!(
            sent,
            "shell never became ready: {:?}",
            String::from_utf8_lossy(&output)
        );
        assert!(
            output
                .windows(21)
                .any(|part| part == b"ACK:writer-order-test"),
            "shell did not acknowledge input: {:?}",
            String::from_utf8_lossy(&output)
        );
    }

    /// A pipe standing in for the pty master, plus a [`PollingReader`] over
    /// a dup of its read end (the reader closes the dup on drop).
    #[cfg(unix)]
    fn fake_master(
        stop: &std::sync::Arc<ReaderStop>,
    ) -> (PollingReader, std::io::PipeWriter, std::io::PipeReader) {
        use std::os::unix::io::AsRawFd;
        let (master_rx, master_tx) = std::io::pipe().expect("pipe");
        // SAFETY: dup of a valid descriptor; the reader owns the copy.
        let fd = unsafe { libc::fcntl(master_rx.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
        assert!(fd >= 0, "dup failed");
        let reader = PollingReader {
            fd,
            stop: std::sync::Arc::clone(stop),
            intake: std::sync::Arc::default(),
            step_fallback: false,
        };
        (reader, master_tx, master_rx)
    }

    /// Read on a side thread; the result arrives on the returned channel.
    #[cfg(unix)]
    fn read_in_background(
        mut reader: PollingReader,
    ) -> std::sync::mpsc::Receiver<Result<usize, std::io::ErrorKind>> {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = [0u8; 16];
            let _ = tx.send(reader.read(&mut buf).map_err(|e| e.kind()));
        });
        rx
    }

    /// The reader polls without a timer (an idle session's reader thread
    /// used to wake every 250 ms): data is read as usual, an idle read
    /// stays parked in `poll`, and `close()`'s stop signal ends it as EOF
    /// through the self-pipe.
    #[cfg(unix)]
    #[test]
    fn polling_reader_parks_until_data_or_the_stop_pipe() {
        let stop = std::sync::Arc::new(ReaderStop::new());
        assert!(stop.wake_fd().is_some(), "the stop pipe opened");
        let (mut reader, mut master_tx, _master_rx) = fake_master(&stop);
        master_tx.write_all(b"hello").expect("write");
        let mut buf = [0u8; 16];
        assert_eq!(reader.read(&mut buf).expect("read"), 5);
        assert_eq!(&buf[..5], b"hello");

        let done = read_in_background(reader);
        assert!(
            done.recv_timeout(std::time::Duration::from_millis(300))
                .is_err(),
            "nothing to read: the reader stays parked"
        );
        stop.signal();
        assert_eq!(
            done.recv_timeout(std::time::Duration::from_secs(2)),
            Ok(Ok(0)),
            "the stop pipe wakes the parked reader with EOF"
        );
        stop.signal(); // idempotent
        assert!(stop.is_stopped());
    }

    /// Without a stop pipe (descriptors exhausted at spawn) — or with one
    /// that turns readable without the flag — the reader neither hangs nor
    /// spins: it polls the master on the bounded step and still sees the
    /// flag.
    #[cfg(unix)]
    #[test]
    fn polling_reader_without_a_usable_pipe_falls_back_to_the_step() {
        let no_pipe = std::sync::Arc::new(ReaderStop {
            stopped: AtomicBool::new(false),
            wake: None,
        });
        let (reader, _tx, _rx) = fake_master(&no_pipe);
        let done = read_in_background(reader);
        no_pipe.signal();
        assert_eq!(
            done.recv_timeout(std::time::Duration::from_secs(2)),
            Ok(Ok(0))
        );

        let stray = std::sync::Arc::new(ReaderStop::new());
        let (reader, _tx, _rx) = fake_master(&stray);
        let done = read_in_background(reader);
        // A byte in the stop pipe without the flag: the reader must not
        // treat it as data nor spin on it.
        let (_, writer) = stray.wake.as_ref().expect("pipe");
        (&*writer).write_all(&[1]).expect("stray byte");
        assert!(
            done.recv_timeout(std::time::Duration::from_millis(300))
                .is_err(),
            "a stray wake is not EOF"
        );
        stray.stopped.store(true, Ordering::Release);
        assert_eq!(
            done.recv_timeout(std::time::Duration::from_secs(2)),
            Ok(Ok(0)),
            "the flag still ends the read on the bounded step"
        );
    }

    #[cfg(unix)]
    #[test]
    fn descriptor_duplication_preserves_host_exhaustion_through_a_wrapped_errno() {
        // Like filedescriptor::Error::Dup, the wrapper does not print the errno.
        #[derive(Debug, thiserror::Error)]
        #[error("dup of fd 7 failed")]
        struct DupError(#[source] std::io::Error);

        for errno in [libc::EMFILE, libc::ENFILE, libc::EACCES] {
            for classify in [spawn_error, writer_error] {
                let error = DupError(std::io::Error::from_raw_os_error(errno));
                assert_eq!(
                    classify(error.into()).is_host_exhausted(),
                    errno != libc::EACCES,
                    "errno {errno}"
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn spawn_failures_from_exhausted_os_resources_are_the_hosts() {
        for errno in [libc::EAGAIN, libc::EMFILE, libc::ENFILE, libc::ENOMEM] {
            let error = spawn_error(std::io::Error::from_raw_os_error(errno).into());
            assert!(error.is_host_exhausted(), "errno {errno}: {error}");
        }
        // The program's own problems keep the shell fallback possible.
        for error in [
            spawn_error(std::io::Error::from_raw_os_error(libc::ENOENT).into()),
            spawn_error(std::io::Error::from_raw_os_error(libc::EACCES).into()),
            spawn_error(anyhow::anyhow!(
                "Unable to spawn fish because it doesn't exist"
            )),
        ] {
            assert!(!error.is_host_exhausted(), "{error}");
        }
        assert!(PtyError::Open("out of ptys".into()).is_host_exhausted());
    }

    /// Opens after `failures` failed calls; returns the result and the waits.
    fn open_after(failures: usize) -> (Result<usize, PtyError>, Vec<u128>) {
        let (mut calls, mut waits) = (0, Vec::new());
        let result = open_with_retry(
            || {
                calls += 1;
                anyhow::ensure!(calls > failures, "errno -6 in call {calls}");
                Ok(calls)
            },
            |wait| waits.push(wait.as_millis()),
        );
        (result, waits)
    }

    #[test]
    fn a_passing_open_failure_is_retried_with_growing_waits() {
        for (failures, expected) in [(0, vec![]), (1, vec![10]), (4, vec![10, 20, 40, 80])] {
            let (result, waits) = open_after(failures);
            assert_eq!(result.unwrap(), failures + 1);
            assert_eq!(waits, expected);
        }
    }

    #[test]
    fn a_lasting_open_failure_is_reported_after_the_last_attempt() {
        let (result, waits) = open_after(usize::MAX);
        let error = result.unwrap_err();
        assert!(error.is_host_exhausted());
        assert_eq!(
            error.to_string(),
            "pty open failed: errno -6 in call 5 (5 attempts)"
        );
        assert_eq!(waits, [10, 20, 40, 80]);
    }

    const DEFAULT: Option<&str> = Some("ko_KR.UTF-8");

    fn vars(
        lc_all: Option<&str>,
        lc_ctype: Option<&str>,
        lang: Option<&str>,
    ) -> [Option<String>; 3] {
        [lc_all, lc_ctype, lang].map(|v| v.map(str::to_string))
    }

    #[test]
    fn ctype_defaults_when_no_locale_vars_exist() {
        // GUI launch: nothing in the daemon env or overrides.
        assert_eq!(
            utf8_ctype_default(&vars(None, None, None), DEFAULT),
            Some("ko_KR.UTF-8".to_string())
        );
    }

    #[test]
    fn empty_lc_all_does_not_block_utf8_ctype_default() {
        assert_eq!(
            utf8_ctype_default(&vars(Some(""), None, Some("C")), DEFAULT),
            Some("ko_KR.UTF-8".to_string())
        );
        assert_eq!(
            utf8_ctype_default(&vars(Some(""), None, Some("C.UTF-8")), DEFAULT),
            None
        );
        assert_eq!(
            utf8_ctype_default(&vars(Some(""), Some("C"), Some("C.UTF-8")), DEFAULT),
            None
        );
    }

    #[test]
    fn ctype_skipped_when_lang_already_utf8() {
        for lang in ["C.UTF-8", "ko_KR.UTF-8", "c.utf-8", "UTF-8"] {
            assert_eq!(
                utf8_ctype_default(&vars(None, None, Some(lang)), DEFAULT),
                None
            );
        }
    }

    #[test]
    fn ctype_upgrades_non_utf8_lang() {
        // `LANG=C`/POSIX/EUC-KR children edit text byte-wise; LC_CTYPE
        // layers a UTF-8 charset on top without touching LANG.
        for lang in ["C", "POSIX", "ko_KR.EUC-KR"] {
            assert_eq!(
                utf8_ctype_default(&vars(None, None, Some(lang)), DEFAULT),
                Some("ko_KR.UTF-8".to_string())
            );
        }
    }

    #[test]
    fn explicit_ctype_or_lc_all_is_respected_verbatim() {
        // A pinned charset — even non-UTF-8 — is the caller's choice.
        assert_eq!(
            utf8_ctype_default(&vars(Some("C"), None, Some("C.UTF-8")), DEFAULT),
            None
        );
        assert_eq!(
            utf8_ctype_default(&vars(None, Some("en_US.ISO-8859-1"), None), DEFAULT),
            None
        );
        // An UTF-8 LC_CTYPE needs no default either.
        assert_eq!(
            utf8_ctype_default(&vars(None, Some("ko_KR.UTF-8"), Some("C")), DEFAULT),
            None
        );
    }

    #[test]
    fn overrides_win_over_inherited_env_per_variable() {
        let vars =
            effective_locale_vars(&BTreeMap::from([("LC_CTYPE".to_string(), "1".to_string())]));
        // LC_CTYPE comes from the override; the others mirror this test
        // process's environment, so only the override slot is asserted.
        assert_eq!(vars[1].as_deref(), Some("1"));
    }

    #[test]
    fn no_platform_default_means_no_layering() {
        // Windows: ConPTY negotiates charsets internally.
        assert_eq!(utf8_ctype_default(&vars(None, None, None), None), None);
    }
}
