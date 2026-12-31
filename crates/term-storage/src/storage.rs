//! The [`Storage`] handle: open/migrate/reconcile, one serialized writer
//! thread, and a small read pool. The API is synchronous by design — callers
//! wrap it in `spawn_blocking` on the async side.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Condvar, Mutex};
use std::thread::JoinHandle;

use rusqlite::{Connection, OpenFlags};
use term_contracts::agent_session::AgentSessionRecord;
use term_contracts::automation::{AutomationChangedPayload, AutomationRule};
use term_contracts::ids::{AutomationId, RequestId, ScheduleId, SessionId, WorkloadId};
use term_contracts::mission::types::{Id as MissionId, Mission};
use term_contracts::schedule::{ScheduledCommand, ScheduledCommandStatus};
use term_contracts::snapshot::QueueReason;
use term_contracts::state::WorkloadState;
use term_contracts::workload::{ProcessOwnership, WorkloadRecord};

use crate::error::{StorageError, StorageResult};
use crate::migration;
use crate::mission::types::{
    AppliedTransition, ApplyMissionTransition, MissionListCursor, MissionSnapshotData,
    MissionStoreError, MissionStoreResult, OutboxState, StoredEvent, StoredOutbox, StoredRequest,
};
use crate::ops;
use crate::queries;
use crate::types::{
    AgentSessionUpsert, InputSource, InputSourceTotal, LaunchIntent, LaunchIntentOutcome,
    QueuedWorkload, ReconciledWorkload, RequestResolution, ScheduledCommandCursor, SessionRecord,
};
use crate::writer::{self, Flag, ReplySender, WriterCommand};

/// Read pool depth: enough for concurrent snapshot reads without contention.
const READ_POOL_SIZE: usize = 4;
/// After a claim finds nothing due, the store assumes nothing is due for this long.
/// A new or rescheduled row moves the time earlier at once; this only bounds how
/// late a row written by a path that bypasses [`Storage`] would be noticed.
const SCHEDULED_RECHECK_MS: u64 = 60_000;

pub struct Storage {
    commands: Sender<WriterCommand>,
    writer_thread: Option<JoinHandle<()>>,
    reads: ReadPool,
    reconciliation: Mutex<Option<Vec<ReconciledWorkload>>>,
    /// Wall-clock ms before which no scheduled command can be due, as far as this
    /// process has observed; `0` while unknown.
    scheduled_due_ms: AtomicU64,
    /// Bumped whenever a scheduled command gets a due time, so a claim that found
    /// nothing can tell whether one arrived while it ran.
    scheduled_changes: AtomicU64,
}

/// The database holds terminal titles, commands and automation history. A
/// file an older build left 0644 is closed before SQLite opens it, together
/// with the `-wal` and `-shm` side files it left beside the database (SQLite
/// keeps a side file that already exists, and gives a new one the database's
/// mode). Best effort: a file that cannot be changed is opened as before.
#[cfg(unix)]
fn close_database_file(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    let side = |suffix: &str| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        PathBuf::from(name)
    };
    for file in [path.to_path_buf(), side("-wal"), side("-shm")] {
        let Ok(meta) = std::fs::metadata(&file) else {
            continue;
        };
        let mut perms = meta.permissions();
        if perms.mode() & 0o077 != 0 {
            perms.set_mode(0o600);
            let _ = std::fs::set_permissions(&file, perms);
        }
    }
}

#[cfg(not(unix))]
fn close_database_file(_path: &Path) {}

impl Storage {
    /// Open (creating if needed), migrate to the latest schema version, and
    /// run crash reconciliation: every workload left in a non-terminal state
    /// by a previous process is marked INTERRUPTED with a `DAEMON_RESTART`
    /// lifecycle event, and the report is retrievable once via
    /// [`Storage::take_reconciliation_report`] (spec §6).
    pub fn open(path: impl AsRef<Path>) -> StorageResult<Storage> {
        close_database_file(path.as_ref());
        let mut conn = Connection::open(path.as_ref())?;
        migration::check_supported_version(&conn)?;
        configure_write_connection(&conn)?;

        migration::migrate(&mut conn)?;
        let report = ops::reconcile_crashed_workloads(&mut conn)?;

        let (tx, rx) = mpsc::channel::<WriterCommand>();
        let writer_thread = writer::spawn(conn, rx);
        let reads = ReadPool::open(path.as_ref(), READ_POOL_SIZE)?;

        Ok(Storage {
            commands: tx,
            writer_thread: Some(writer_thread),
            reads,
            reconciliation: Mutex::new(Some(report)),
            scheduled_due_ms: AtomicU64::new(0),
            scheduled_changes: AtomicU64::new(0),
        })
    }

    /// Durably record a launch intent (single transaction, duplicate-safe).
    /// Re-playing the same request id + fingerprint returns the existing
    /// workload's current state; a different fingerprint under the same id is
    /// `REQUEST_CONFLICT` (spec §6).
    pub fn record_launch_intent(&self, intent: LaunchIntent) -> StorageResult<LaunchIntentOutcome> {
        self.exec(|reply| WriterCommand::RecordLaunchIntent {
            intent: Box::new(intent),
            reply,
        })
    }

    /// Read-only request id lookup for retry paths: was this request id seen,
    /// with which fingerprint equivalence? (spec §7 `DAEMON_UNAVAILABLE`).
    pub fn resolve_request(
        &self,
        request_id: &RequestId,
        fingerprint: &str,
    ) -> StorageResult<RequestResolution> {
        self.read(|conn| queries::resolve_request(conn, request_id, fingerprint))
    }

    /// Shell launches commit STARTING (and started_at) before spawning the PTY.
    /// Only this reconciled state proves a committed intent never ran.
    pub fn shell_interrupted_before_spawn(&self, workload_id: &WorkloadId) -> StorageResult<bool> {
        self.read(|conn| Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM workloads WHERE id=?1 AND mode='shell' AND state='INTERRUPTED'
             AND last_error_code=?2 AND started_at IS NULL AND cancel_requested=0)",
            rusqlite::params![workload_id.as_str(), ops::REASON_DAEMON_RESTART], |row| row.get(0),
        )?))
    }

    /// Recorded roots of interrupted reserved shells, including workloads
    /// reconciled by an earlier daemon restart. Callers must recheck native
    /// identity before treating any row as live.
    pub fn interrupted_reserved_shell_identities(
        &self,
    ) -> StorageResult<Vec<term_contracts::ids::ProcessIdentity>> {
        self.read(|conn| {
            let mut statement = conn.prepare(
                "SELECT p.pid, p.start_token, p.boot_id FROM process_ownership p \
                 JOIN workloads w ON w.id = p.workload_id \
                 WHERE w.mode = 'shell' AND w.state = 'INTERRUPTED' \
                 AND w.last_error_code = ?1 AND p.group_reference = ?2",
            )?;
            let rows = statement.query_map(
                rusqlite::params![
                    ops::REASON_DAEMON_RESTART,
                    crate::RESERVED_SHELL_OWNERSHIP_MARKER
                ],
                |row| {
                    Ok(term_contracts::ids::ProcessIdentity {
                        pid: row.get(0)?,
                        start_token: row.get(1)?,
                        boot_id: row.get(2)?,
                    })
                },
            )?;
            let mut identities = rows.collect::<Result<Vec<_>, _>>()?;
            let mut children = conn.prepare(
                "SELECT d.pid, d.start_token, d.boot_id FROM reserved_shell_descendants d \
                 JOIN workloads w ON w.id = d.workload_id \
                 WHERE w.mode = 'shell' AND w.state = 'INTERRUPTED' AND w.last_error_code = ?1",
            )?;
            identities.extend(
                children
                    .query_map([ops::REASON_DAEMON_RESTART], |row| {
                        Ok(term_contracts::ids::ProcessIdentity {
                            pid: row.get(0)?,
                            start_token: row.get(1)?,
                            boot_id: row.get(2)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?,
            );
            Ok(identities)
        })
    }

    pub fn set_reserved_descendants(
        &self,
        workload_id: &WorkloadId,
        identities: Vec<term_contracts::ids::ProcessIdentity>,
    ) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::SetReservedDescendants {
            workload_id: workload_id.clone(),
            identities,
            reply,
        })
    }

    /// QUEUED -> STARTING. Stamps `started_at`.
    pub fn mark_starting(&self, workload_id: &WorkloadId) -> StorageResult<()> {
        self.transition(workload_id.clone(), WorkloadState::Starting)
    }

    /// STARTING -> RUNNING.
    pub fn mark_running(&self, workload_id: &WorkloadId) -> StorageResult<()> {
        self.transition(workload_id.clone(), WorkloadState::Running)
    }

    /// Any legal non-terminal transition (e.g. RUNNING -> STOPPING,
    /// STOPPING/RUNNING -> DRAINING), validated by `WorkloadState::can_transition`.
    /// Terminal targets belong to [`Storage::mark_terminal`].
    pub fn transition_to(&self, workload_id: &WorkloadId, to: WorkloadState) -> StorageResult<()> {
        if to.is_terminal() {
            return Err(StorageError::InvalidArgument(
                "terminal targets must go through mark_terminal",
            ));
        }
        self.transition(workload_id.clone(), to)
    }

    /// Terminal transition into SUCCEEDED/FAILED/CANCELLED/INTERRUPTED with
    /// exit code and reason; also upgrades the request outcome
    /// (SUCCEEDED/CANCELLED -> completed, FAILED -> failed, INTERRUPTED ->
    /// unknown).
    pub fn mark_terminal(
        &self,
        workload_id: &WorkloadId,
        to: WorkloadState,
        exit_code: Option<i32>,
        reason_code: Option<String>,
    ) -> StorageResult<()> {
        if !to.is_terminal() {
            return Err(StorageError::InvalidArgument(
                "mark_terminal requires a terminal state",
            ));
        }
        self.exec(|reply| WriterCommand::Transition {
            workload_id: workload_id.clone(),
            to,
            exit_code,
            reason_code,
            expected_from: None,
            reply,
        })
    }

    /// Cancel only if the persisted state is still QUEUED. The writer checks
    /// the precondition in the same transaction as the terminal transition.
    pub fn cancel_queued(&self, workload_id: &WorkloadId) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::Transition {
            workload_id: workload_id.clone(),
            to: WorkloadState::Cancelled,
            exit_code: None,
            reason_code: None,
            expected_from: Some(WorkloadState::Queued),
            reply,
        })
    }

    /// Interrupt an unstarted intent only while it remains durably queued.
    pub fn interrupt_unstarted_queued(
        &self,
        workload_id: &WorkloadId,
        reason_code: String,
    ) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::Transition {
            workload_id: workload_id.clone(),
            to: WorkloadState::Interrupted,
            exit_code: None,
            reason_code: Some(reason_code),
            expected_from: Some(WorkloadState::Queued),
            reply,
        })
    }

    /// Record an unstarted cancelled workload as interrupted only while the
    /// durable state is still STOPPING. Preserve any competing terminal state.
    pub fn interrupt_unstarted_stopping(
        &self,
        workload_id: &WorkloadId,
        reason_code: String,
    ) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::Transition {
            workload_id: workload_id.clone(),
            to: WorkloadState::Interrupted,
            exit_code: None,
            reason_code: Some(reason_code),
            expected_from: Some(WorkloadState::Stopping),
            reply,
        })
    }

    /// Persist the process ownership row (pid + start_token + boot_id and the
    /// group reference) for a workload (spec §1/§6).
    pub fn save_group_identity(&self, ownership: ProcessOwnership) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::SaveGroupIdentity { ownership, reply })
    }

    /// Overwrite (or clear) the scheduler's wait reason for a workload.
    pub fn set_queue_reason(
        &self,
        workload_id: &WorkloadId,
        reason: Option<QueueReason>,
    ) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::SetQueueReason {
            workload_id: workload_id.clone(),
            reason,
            reply,
        })
    }

    pub fn set_cancel_requested(&self, workload_id: &WorkloadId, value: bool) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::SetFlag {
            workload_id: workload_id.clone(),
            flag: Flag::CancelRequested,
            value,
            reply,
        })
    }

    pub fn set_root_exited(&self, workload_id: &WorkloadId, value: bool) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::SetFlag {
            workload_id: workload_id.clone(),
            flag: Flag::RootExited,
            value,
            reply,
        })
    }

    pub fn workload_record(
        &self,
        workload_id: &WorkloadId,
    ) -> StorageResult<Option<WorkloadRecord>> {
        self.read(|conn| queries::workload_record(conn, workload_id))
    }

    /// QUEUED entries ordered priority -> created_at -> id.
    pub fn queue_snapshot(&self) -> StorageResult<Vec<QueuedWorkload>> {
        self.read(queries::queue_snapshot)
    }

    /// Every workload in a non-terminal state.
    pub fn active_workloads(&self) -> StorageResult<Vec<WorkloadRecord>> {
        self.read(queries::active_workloads)
    }

    pub fn sessions(&self) -> StorageResult<Vec<SessionRecord>> {
        self.read(queries::sessions)
    }

    pub fn session(&self, id: &SessionId) -> StorageResult<Option<SessionRecord>> {
        self.read(|conn| queries::session(conn, id))
    }

    /// Session journal progress with checked arithmetic: values beyond the
    /// SQLite signed-INTEGER bound and backwards sequences are explicit
    /// errors; the stored row never wraps (spec §1).
    pub fn update_session_progress(
        &self,
        session_id: &SessionId,
        last_seq: u64,
        journal_bytes: u64,
    ) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::UpdateSessionProgress {
            session_id: session_id.clone(),
            last_seq,
            journal_bytes,
            reply,
        })
    }

    /// Retention candidates (W1-2): journals of terminal, unpinned,
    /// not-yet-deleted sessions. The daemon skips any session it still holds.
    pub fn terminal_unpinned_sessions(&self) -> StorageResult<Vec<SessionRecord>> {
        self.read(queries::terminal_unpinned_sessions)
    }

    /// lifecycle_events를 최근 `keep_recent`개로 정리한다(W2).
    pub fn prune_lifecycle_events(&self, keep_recent: i64) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::PruneLifecycleEvents { keep_recent, reply })
    }

    /// Mark a session's journal deleted by retention (W1-2). Pinned rows are
    /// a silent no-op — retention never overrides a user pin.
    pub fn mark_journal_deleted(&self, session_id: &SessionId) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::MarkJournalDeleted {
            session_id: session_id.clone(),
            reply,
        })
    }

    // -- agent sessions (spec `02-runner.md` §8) ----------------------------

    /// 관찰한 에이전트 세션을 기록/갱신하고 그 행을 돌려준다. 재관찰은
    /// `last_seen_at` 갱신이며 종료 표시를 지운다. 돌려주는 레코드의
    /// `active`는 항상 false다 — 살아 있는 워크로드 대조는 데몬의 몫이다.
    pub fn upsert_agent_session(
        &self,
        upsert: AgentSessionUpsert,
    ) -> StorageResult<AgentSessionRecord> {
        self.exec(|reply| WriterCommand::UpsertAgentSession {
            upsert: Box::new(upsert),
            reply,
        })
    }

    /// 이 워크로드에서 아직 열려 있는 에이전트 세션을 모두 닫는다(pane
    /// 종료). 닫은 행 수를 돌려준다.
    pub fn end_agent_sessions_for_workload(
        &self,
        workload_id: &WorkloadId,
        reason: &str,
    ) -> StorageResult<usize> {
        self.exec(|reply| WriterCommand::EndAgentSessionsForWorkload {
            workload_id: workload_id.clone(),
            reason: reason.to_string(),
            reply,
        })
    }

    /// 한 건만 닫는다(세션 교체 `replaced`, hook `hook_end`). 이미 닫혀
    /// 있거나 없는 행이면 false.
    pub fn end_agent_session(
        &self,
        workload_id: &WorkloadId,
        agent: &str,
        agent_session_id: &str,
        reason: &str,
    ) -> StorageResult<bool> {
        self.exec(|reply| WriterCommand::EndAgentSession {
            workload_id: workload_id.clone(),
            agent: agent.to_string(),
            agent_session_id: agent_session_id.to_string(),
            reason: reason.to_string(),
            reply,
        })
    }

    /// 복구 후보 목록: (agent, agent_session_id)별 최신 한 건씩,
    /// `last_seen_at` 내림차순 `limit`개. `cwd`를 주면 그 폴더만.
    pub fn list_agent_sessions(
        &self,
        limit: u32,
        cwd: Option<&str>,
    ) -> StorageResult<Vec<AgentSessionRecord>> {
        self.list_agent_sessions_filtered(limit, cwd, None, None)
    }

    /// Apply recovery identity filters before deduplication and the response limit.
    pub fn list_agent_sessions_filtered(
        &self,
        limit: u32,
        cwd: Option<&str>,
        workload_id: Option<&WorkloadId>,
        pty_session_id: Option<&SessionId>,
    ) -> StorageResult<Vec<AgentSessionRecord>> {
        self.read(|conn| {
            queries::list_agent_sessions(conn, limit, cwd, workload_id, pty_session_id)
        })
    }

    /// 목록에서 한 건을 영구히 지운다(사용자 동작).
    pub fn forget_agent_session(&self, id: &str) -> StorageResult<bool> {
        self.exec(|reply| WriterCommand::ForgetAgentSession {
            id: id.to_string(),
            reply,
        })
    }

    /// 보존 정리: 종료됐고 오래된 행 + 최신 `keep_at_most`개 밖의 행.
    pub fn prune_agent_sessions(
        &self,
        max_age_days: u32,
        keep_at_most: u32,
    ) -> StorageResult<usize> {
        self.exec(|reply| WriterCommand::PruneAgentSessions {
            max_age_days,
            keep_at_most,
            reply,
        })
    }

    /// Save one counted minute of terminal input — where it came from and how much,
    /// never the text. Minutes past the retention are dropped in the same write.
    pub fn record_input_source(&self, source: InputSource) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::RecordInputSource {
            source: Box::new(source),
            reply,
        })
    }

    /// Counted minutes of terminal input from `since_ms` on, oldest first.
    pub fn list_input_sources(&self, since_ms: u64, limit: u32) -> StorageResult<Vec<InputSource>> {
        self.read(|conn| queries::list_input_sources(conn, since_ms, limit))
    }

    /// Input per source since `since_ms`: how much arrived and when, never the text.
    pub fn input_source_totals(&self, since_ms: u64) -> StorageResult<Vec<InputSourceTotal>> {
        self.read(|conn| queries::input_source_totals(conn, since_ms))
    }

    // -- scheduled commands ---------------------------------------------------

    /// 새 예약을 저장한다. 레코드는 pending 상태로 만들어 넘겨야 한다.
    pub fn insert_scheduled_command(&self, record: ScheduledCommand) -> StorageResult<()> {
        let fire_at_ms = record.fire_at_ms;
        self.exec(|reply| WriterCommand::InsertScheduledCommand {
            record: Box::new(record),
            reply,
        })?;
        self.note_scheduled_due(fire_at_ms);
        Ok(())
    }

    /// 만료된 pending을 클레임한다(`pending→firing` 원자 전환). 취소는
    /// pending만 건드리므로 같은 행을 두고 다투지 않는다.
    pub fn claim_due_scheduled_commands(
        &self,
        now_ms: u64,
    ) -> StorageResult<Vec<ScheduledCommand>> {
        self.exec(|reply| WriterCommand::ClaimDueScheduledCommands {
            now_ms,
            limit: None,
            reply,
        })
    }

    /// Claim only the command the worker can dispatch now. Other due commands remain cancellable.
    /// When nothing is due, the store also remembers that nothing needs claiming
    /// for a while (see [`Storage::scheduled_due_ms`]).
    pub fn claim_next_due_scheduled_command(
        &self,
        now_ms: u64,
    ) -> StorageResult<Option<ScheduledCommand>> {
        let changes = self.scheduled_changes.load(Ordering::Acquire);
        let mut rows = self.exec(|reply| WriterCommand::ClaimDueScheduledCommands {
            now_ms,
            limit: Some(1),
            reply,
        })?;
        if rows.is_empty() && changes == self.scheduled_changes.load(Ordering::Acquire) {
            let recheck = now_ms.saturating_add(SCHEDULED_RECHECK_MS);
            // A lost race only means another thread just set the hint; either value is safe.
            let _ =
                self.scheduled_due_ms
                    .fetch_update(Ordering::AcqRel, Ordering::Acquire, |due| {
                        Some(if due > now_ms {
                            due.min(recheck)
                        } else {
                            recheck
                        })
                    });
        }
        Ok(rows.pop())
    }

    /// Wall-clock ms before which no scheduled command can be due, as far as this
    /// process has observed; `0` while unknown.
    pub fn scheduled_due_ms(&self) -> u64 {
        self.scheduled_due_ms.load(Ordering::Acquire)
    }

    fn note_scheduled_due(&self, fire_at_ms: u64) {
        self.scheduled_due_ms
            .fetch_min(fire_at_ms, Ordering::AcqRel);
        self.scheduled_changes.fetch_add(1, Ordering::AcqRel);
    }

    /// 재시도: 클레임한 행을 pending으로 되돌리고 재시도 시각을 기록한다(원래 예약 시각은 유지).
    pub fn reschedule_scheduled_attempt(
        &self,
        id: &ScheduleId,
        next_fire_at_ms: u64,
    ) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::RescheduleScheduledAttempt {
            id: id.clone(),
            next_fire_at_ms,
            reply,
        })?;
        self.note_scheduled_due(next_fire_at_ms);
        Ok(())
    }

    /// 클레임한 행을 종착시킨다(fired/failed/skipped).
    pub fn finish_scheduled_command(
        &self,
        id: &ScheduleId,
        status: ScheduledCommandStatus,
        ended_at_ms: u64,
        reason_code: Option<&str>,
    ) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::FinishScheduledCommand {
            id: id.clone(),
            status,
            ended_at_ms,
            reason_code: reason_code.map(str::to_string),
            reply,
        })
    }

    /// 사용자 취소 — pending일 때만 취소된다.
    pub fn cancel_scheduled_command(&self, id: &ScheduleId, now_ms: u64) -> StorageResult<bool> {
        self.exec(|reply| WriterCommand::CancelScheduledCommand {
            id: id.clone(),
            now_ms,
            reply,
        })
    }

    /// 세션 종료 훅: 그 세션의 pending을 모두 건너뛰고 건너뛴 행을 돌려준다.
    pub fn skip_pending_schedules_for_session(
        &self,
        session_id: &SessionId,
        now_ms: u64,
        reason: &str,
    ) -> StorageResult<Vec<ScheduledCommand>> {
        self.exec(|reply| WriterCommand::SkipPendingSchedulesForSession {
            session_id: session_id.clone(),
            now_ms,
            reason: reason.to_string(),
            reply,
        })
    }

    /// 부팅 스윕: 데몬 시작 전에 만들어진 pending/firing을 건너뛴다.
    pub fn skip_stale_scheduled_commands(
        &self,
        created_before_ms: u64,
        now_ms: u64,
    ) -> StorageResult<usize> {
        self.exec(|reply| WriterCommand::SkipStaleScheduledCommands {
            created_before_ms,
            now_ms,
            reply,
        })
    }

    // -- automation rules -----------------------------------------------------

    /// Reserve a durable generation before accepting any automation requests.
    pub fn begin_automation_epoch(&self) -> StorageResult<u64> {
        self.exec(|reply| WriterCommand::BeginAutomationEpoch { reply })
    }

    pub fn recovered_approvals(
        &self,
    ) -> StorageResult<
        std::collections::HashMap<AutomationId, term_contracts::automation::AutomationRecovery>,
    > {
        use term_contracts::automation::AutomationRecovery;
        self.read(|conn| {
            let mut stmt = conn.prepare("SELECT rule_id, outcome FROM automation_recovery")?;
            let mut rows = stmt.query([])?;
            let mut outcomes = std::collections::HashMap::new();
            while let Some(row) = rows.next()? {
                let id = AutomationId::parse(&row.get::<_, String>(0)?)
                    .map_err(|_| StorageError::InvalidArgument("invalid recovery rule"))?;
                let outcome = match row.get::<_, String>(1)?.as_str() {
                    "expired" => AutomationRecovery::Expired,
                    "rejected" => AutomationRecovery::Rejected,
                    "submitted" => AutomationRecovery::Submitted,
                    "inserted" => AutomationRecovery::Inserted,
                    "unconfirmed" => AutomationRecovery::Unconfirmed,
                    _ => return Err(StorageError::InvalidArgument("invalid recovery outcome")),
                };
                outcomes.insert(id, outcome);
            }
            Ok(outcomes)
        })
    }

    /// An approved delivery has a separate namespace from client-issued fire_now IDs.
    pub fn claim_automation_delivery(
        &self,
        proposal: &RequestId,
        rule: &AutomationId,
    ) -> StorageResult<bool> {
        self.exec(|reply| WriterCommand::ClaimAutomationFire {
            request: format!("delivery:{}", proposal.as_str()),
            rule: rule.clone(),
            reply,
        })
    }

    /// True only for the first claim of this ID against an existing rule.
    pub fn claim_automation_fire(
        &self,
        request: &RequestId,
        rule: &AutomationId,
    ) -> StorageResult<bool> {
        self.exec(|reply| WriterCommand::ClaimAutomationFire {
            request: request.as_str().to_owned(),
            rule: rule.clone(),
            reply,
        })
    }

    /// Release only a newly claimed request rejected before it was armed.
    pub fn release_automation_fire(
        &self,
        request: &RequestId,
        rule: &AutomationId,
    ) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::ReleaseAutomationFire {
            request: request.clone(),
            rule: rule.clone(),
            reply,
        })
    }

    /// 새 자동 입력 규칙을 저장한다(대상별 진행 상황은 저장하지 않는다).
    pub fn insert_automation_rule(&self, rule: AutomationRule) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::InsertAutomationRule {
            rule: Box::new(rule),
            reply,
        })
    }

    /// 규칙의 정의·상태를 덮어쓴다. 없는 규칙이면 false.
    pub fn update_automation_rule(&self, rule: AutomationRule) -> StorageResult<bool> {
        self.exec(|reply| WriterCommand::UpdateAutomationRule {
            rule: Box::new(rule),
            reply,
        })
    }

    /// 규칙을 지운다. 이미 없으면 false.
    pub fn delete_automation_rule(&self, id: &AutomationId) -> StorageResult<bool> {
        self.exec(|reply| WriterCommand::DeleteAutomationRule {
            id: id.clone(),
            reply,
        })
    }

    /// 끝난 규칙을 최근 `keep`개만 남기고 지운다.
    pub fn prune_ended_automation_rules(&self, keep: usize) -> StorageResult<usize> {
        self.exec(|reply| WriterCommand::PruneEndedAutomationRules { keep, reply })
    }

    /// 저장된 규칙 전부(살아 있는 것 먼저). 읽지 못하는 행은 건너뛴다.
    pub fn list_automation_rules(&self) -> StorageResult<Vec<AutomationRule>> {
        self.read(queries::list_automation_rules)
    }

    pub fn automation_versions(&self, id: Option<&AutomationId>) -> StorageResult<Option<String>> {
        use rusqlite::OptionalExtension;
        self.read(|conn| {
            Ok(conn
                .query_row(
                    "SELECT book FROM automation_versions WHERE slot=?1",
                    [id.map_or("new", AutomationId::as_str)],
                    |row| row.get(0),
                )
                .optional()?)
        })
    }

    pub fn save_automation_versions(
        &self,
        id: Option<AutomationId>,
        book: String,
        publish: Option<AutomationRule>,
    ) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::SaveAutomationVersions {
            id,
            book,
            publish: publish.map(Box::new),
            reply,
        })
    }

    pub fn automation_history_days(&self) -> StorageResult<u32> {
        self.read(|conn| {
            Ok(conn.query_row(
                "SELECT days FROM automation_history_policy WHERE id = 1",
                [],
                |row| row.get(0),
            )?)
        })
    }

    pub fn manage_automation_history(
        &self,
        days: Option<u32>,
        cutoff: u64,
        clear: bool,
    ) -> StorageResult<usize> {
        self.exec(|reply| WriterCommand::ManageAutomationHistory {
            days,
            cutoff,
            clear,
            reply,
        })
    }

    /// Normalize legacy audit rows in place, preserving insertion order and row IDs.
    pub fn restore_automation_history(
        &self,
        limit: usize,
        upgrade: fn(&mut AutomationChangedPayload),
    ) -> StorageResult<Vec<AutomationChangedPayload>> {
        self.exec(|reply| WriterCommand::RestoreAutomationHistory {
            limit,
            upgrade,
            reply,
        })
    }

    pub fn append_automation_history(
        &self,
        events: Vec<AutomationChangedPayload>,
        keep: usize,
    ) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::AppendAutomationHistory {
            events,
            keep,
            reply,
        })
    }

    pub fn list_automation_history(
        &self,
        limit: usize,
    ) -> StorageResult<Vec<AutomationChangedPayload>> {
        self.read(|conn| queries::list_automation_history(conn, limit))
    }

    /// 실행이 가까운 진행 중 예약 우선, 그다음 최근 완료 순(상한 `limit`건).
    pub fn list_scheduled_commands(
        &self,
        session_id: Option<&SessionId>,
        limit: i64,
    ) -> StorageResult<Vec<ScheduledCommand>> {
        self.list_scheduled_commands_after(session_id, limit, None)
    }

    /// The same ordering, strictly after a previously returned position.
    pub fn list_scheduled_commands_after(
        &self,
        session_id: Option<&SessionId>,
        limit: i64,
        cursor: Option<&ScheduledCommandCursor>,
    ) -> StorageResult<Vec<ScheduledCommand>> {
        self.read(|conn| queries::list_scheduled_commands(conn, session_id, limit, cursor))
    }

    /// The reconciliation report from this open (first caller wins; None on
    /// later calls or when the previous process shut down cleanly).
    pub fn take_reconciliation_report(&self) -> Option<Vec<ReconciledWorkload>> {
        self.reconciliation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    /// Current journal mode as reported by a read connection (diagnostics;
    /// tests assert "wal").
    pub fn journal_mode(&self) -> StorageResult<String> {
        self.read(queries::journal_mode)
    }

    // ---- O1 mission API (ticket O03) ------------------------------------

    /// One atomic mission transaction (projections + event + outbox +
    /// request row + revision). Duplicate request ids replay the stored
    /// first response; a different payload is `RequestConflict`.
    pub fn apply_mission_transition(
        &self,
        transition: ApplyMissionTransition,
    ) -> MissionStoreResult<AppliedTransition> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionApply {
                transition: Box::new(transition),
                reply: reply_tx,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        reply_rx
            .recv()
            .map_err(|_| MissionStoreError::WriterClosed)?
    }

    /// Retention pass: prune housekeeping events outside each mission's
    /// recent tail and dedupe requests past their window (bounded database).
    pub fn prune_mission_retention(
        &self,
        event_tail_per_mission: i64,
        request_retention_days: u32,
    ) -> MissionStoreResult<crate::mission::ops::PrunedRows> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionPruneRetention {
                event_tail_per_mission,
                request_retention_days,
                reply: reply_tx,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        reply_rx
            .recv()
            .map_err(|_| MissionStoreError::WriterClosed)?
    }

    /// Rebuild the database file, returning freed pages to the OS. Runs on
    /// the writer connection (autocommit); a busy reader makes it fail rather
    /// than wait — callers treat failure as "try again next sweep".
    pub fn vacuum(&self) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::Vacuum { reply })
    }

    /// Materialize one mission's current entities (no artifact bodies).
    pub fn mission_snapshot(
        &self,
        mission_id: &MissionId,
    ) -> MissionStoreResult<Option<MissionSnapshotData>> {
        self.read_mission(|conn| crate::mission::queries::materialize(conn, mission_id))
    }

    /// Only the stored revision of one mission, for a CAS that changes nothing
    /// but elapsed time and need not load the entities first.
    pub fn mission_revision(&self, mission_id: &MissionId) -> MissionStoreResult<Option<u64>> {
        self.read_mission(|conn| crate::mission::queries::mission_revision(conn, mission_id))
    }

    /// Committed events strictly after `after_seq`, plus the high watermark.
    pub fn mission_events(
        &self,
        mission_id: &MissionId,
        after_seq: u64,
        limit: u32,
    ) -> MissionStoreResult<(Vec<StoredEvent>, u64)> {
        self.read_mission(|conn| {
            crate::mission::queries::events_after(conn, mission_id, after_seq, limit)
        })
    }

    /// Stored request dedupe lookup.
    pub fn mission_request(
        &self,
        request_id: &MissionId,
    ) -> MissionStoreResult<Option<StoredRequest>> {
        self.read_mission(|conn| crate::mission::queries::get_request(conn, request_id))
    }

    /// mission.list keyset page (updated_at DESC, id DESC).
    pub fn mission_list(
        &self,
        cursor: Option<MissionListCursor>,
        limit: u32,
        archived: bool,
    ) -> MissionStoreResult<(Vec<Mission>, Option<MissionListCursor>)> {
        self.read_mission(|conn| {
            crate::mission::queries::list_missions(conn, cursor.as_ref(), limit, archived)
        })
    }

    pub fn mission_ids_with_workspaces(&self) -> MissionStoreResult<Vec<MissionId>> {
        self.read_mission(crate::mission::queries::mission_ids_with_workspaces)
    }

    /// CAS save for `orch_bindings` (request-deduped, mission-less scope).
    pub fn save_mission_binding(
        &self,
        request_id: MissionId,
        method: &str,
        fingerprint: &str,
        expected_revision: u64,
        document: serde_json::Value,
        created_at: String,
    ) -> MissionStoreResult<crate::mission::ops::SavedConfig> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionSaveBinding {
                request_id,
                method: method.to_string(),
                fingerprint: fingerprint.to_string(),
                expected_revision,
                document,
                created_at,
                reply: reply_tx,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        reply_rx
            .recv()
            .map_err(|_| MissionStoreError::WriterClosed)?
    }

    /// CAS save for `orch_config` rows (template | verification | repository).
    /// Thin parameter forwarding over the writer channel; the storage-side
    /// `SaveConfig` bundle keeps the transaction builder under the arity
    /// lint, this facade mirrors the writer command shape 1:1.
    #[allow(clippy::too_many_arguments)]
    pub fn save_mission_config(
        &self,
        request_id: MissionId,
        method: &str,
        fingerprint: &str,
        kind: &str,
        expected_revision: u64,
        document: serde_json::Value,
        created_at: String,
    ) -> MissionStoreResult<crate::mission::ops::SavedConfig> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionSaveConfig {
                request_id,
                method: method.to_string(),
                fingerprint: fingerprint.to_string(),
                kind: kind.to_string(),
                expected_revision,
                document,
                created_at,
                reply: reply_tx,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        reply_rx
            .recv()
            .map_err(|_| MissionStoreError::WriterClosed)?
    }

    /// All stored bindings (read pool).
    pub fn mission_bindings(&self) -> MissionStoreResult<Vec<serde_json::Value>> {
        self.read_mission(crate::mission::queries::list_bindings)
    }

    pub fn mission_rate_limit_runs(
        &self,
        now_ms: u64,
    ) -> MissionStoreResult<Vec<term_contracts::mission::types::Run>> {
        self.read_mission(|conn| crate::mission::queries::rate_limit_runs(conn, now_ms))
    }

    pub fn mission_exec_recovery_records(
        &self,
        current_owner: &term_contracts::mission::types::Id,
        previous: &[term_contracts::mission::types::Id],
    ) -> MissionStoreResult<Vec<term_contracts::mission::types::ExecRecord>> {
        self.read_mission(|conn| {
            crate::mission::queries::exec_recovery_records(conn, current_owner, previous)
        })
    }

    /// All stored config documents of one kind (read pool).
    pub fn mission_configs(&self, kind: &str) -> MissionStoreResult<Vec<serde_json::Value>> {
        self.read_mission(|conn| crate::mission::queries::list_configs(conn, kind))
    }

    pub fn remember_mission_patch(
        &self,
        run_id: MissionId,
        token: u64,
        document: String,
    ) -> MissionStoreResult<()> {
        let (reply, result) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionPendingPatch {
                run_id,
                token,
                document,
                reply,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        result.recv().map_err(|_| MissionStoreError::WriterClosed)?
    }

    pub fn pending_mission_patch(&self, run: &MissionId) -> MissionStoreResult<Option<String>> {
        self.read_mission(|conn| crate::mission::ops::pending_patch(conn, run))
    }

    /// Record a new artifact upload row.
    pub fn mission_upload_insert(
        &self,
        upload: crate::mission::artifacts::UploadRow,
    ) -> MissionStoreResult<()> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionArtifactUpload {
                op: crate::mission::artifacts::UploadOp::Insert(upload),
                reply: reply_tx,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        reply_rx
            .recv()
            .map_err(|_| MissionStoreError::WriterClosed)?
    }

    /// Advance an upload's append cursor.
    pub fn mission_upload_advance(
        &self,
        id: MissionId,
        from_offset: i64,
        to_offset: i64,
    ) -> MissionStoreResult<()> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionArtifactUpload {
                op: crate::mission::artifacts::UploadOp::Advance {
                    id,
                    from_offset,
                    to_offset,
                },
                reply: reply_tx,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        reply_rx
            .recv()
            .map_err(|_| MissionStoreError::WriterClosed)?
    }

    /// Atomically register a committed artifact and link its upload.
    pub fn mission_artifact_commit(
        &self,
        upload_id: MissionId,
        artifact: crate::mission::artifacts::ArtifactRow,
    ) -> MissionStoreResult<crate::mission::artifacts::ArtifactRow> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionArtifactCommit {
                upload_id,
                artifact,
                reply: reply_tx,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        reply_rx
            .recv()
            .map_err(|_| MissionStoreError::WriterClosed)?
    }

    /// Prevent a late commit while retaining the expired upload for cleanup retries.
    pub fn mission_upload_claim_expired(&self, id: MissionId) -> MissionStoreResult<()> {
        self.upload_cleanup_op(crate::mission::artifacts::UploadOp::ClaimExpired(id))
    }

    /// Drop a claimed upload after its files are gone.
    pub fn mission_upload_drop(&self, id: MissionId) -> MissionStoreResult<()> {
        self.upload_cleanup_op(crate::mission::artifacts::UploadOp::Drop(id))
    }

    /// Mark artifacts expired after their files were removed.
    pub fn mission_artifacts_expire(&self, ids: Vec<MissionId>) -> MissionStoreResult<()> {
        self.upload_cleanup_op(crate::mission::artifacts::UploadOp::Expire(ids))
    }

    /// Mark an ended mission's old bodies expired before their files go.
    pub fn mission_bodies_close(
        &self,
        mission: MissionId,
        cutoff_iso: String,
    ) -> MissionStoreResult<()> {
        self.upload_cleanup_op(crate::mission::artifacts::UploadOp::Close {
            mission,
            cutoff_iso,
        })
    }

    fn upload_cleanup_op(&self, op: crate::mission::artifacts::UploadOp) -> MissionStoreResult<()> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionArtifactUpload {
                op,
                reply: reply_tx,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        reply_rx
            .recv()
            .map_err(|_| MissionStoreError::WriterClosed)?
    }

    /// Mark a display body expired after its file was removed.
    pub fn mission_display_expire(&self, id: MissionId) -> MissionStoreResult<()> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionArtifactUpload {
                op: crate::mission::artifacts::UploadOp::ExpireDisplay(id),
                reply: reply_tx,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        reply_rx
            .recv()
            .map_err(|_| MissionStoreError::WriterClosed)?
    }

    /// Upload row lookup.
    pub fn mission_upload(
        &self,
        id: &MissionId,
    ) -> MissionStoreResult<Option<crate::mission::artifacts::UploadRow>> {
        self.read_mission(|conn| crate::mission::artifacts::get_upload(conn, id))
    }

    /// Artifact row lookup.
    pub fn mission_artifact(
        &self,
        id: &MissionId,
    ) -> MissionStoreResult<Option<crate::mission::artifacts::ArtifactRow>> {
        self.read_mission(|conn| crate::mission::artifacts::get_artifact(conn, id))
    }

    /// Expired uncommitted uploads (sweep input).
    pub fn mission_expired_uploads(
        &self,
        now_iso: &str,
    ) -> MissionStoreResult<Vec<(MissionId, String)>> {
        self.read_mission(|conn| crate::mission::artifacts::expired_uploads(conn, now_iso))
    }

    /// Display bodies created before `cutoff_iso` (sweep input).
    pub fn mission_stale_display_bodies(
        &self,
        cutoff_iso: &str,
    ) -> MissionStoreResult<Vec<(MissionId, String)>> {
        self.read_mission(|conn| crate::mission::artifacts::stale_display_bodies(conn, cutoff_iso))
    }

    /// Non-terminal outbox rows (recovery scan).
    pub fn mission_outbox(&self) -> MissionStoreResult<Vec<StoredOutbox>> {
        self.read_mission(crate::mission::queries::pending_outbox)
    }

    /// Advance an outbox row's state (writer thread).
    pub fn set_mission_outbox_state(
        &self,
        id: MissionId,
        state: OutboxState,
        updated_at: String,
    ) -> MissionStoreResult<()> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(WriterCommand::MissionOutboxState {
                id,
                state,
                updated_at,
                reply: reply_tx,
            })
            .map_err(|_| MissionStoreError::WriterClosed)?;
        reply_rx
            .recv()
            .map_err(|_| MissionStoreError::WriterClosed)?
    }

    /// Keep all statements in one mission read on the same committed WAL
    /// snapshot. A leased connection alone does not pin a read transaction.
    pub fn read_mission<T>(
        &self,
        run: impl FnOnce(&Connection) -> MissionStoreResult<T>,
    ) -> MissionStoreResult<T> {
        self.reads.with_read_raw(|conn| {
            let transaction = conn.unchecked_transaction()?;
            let result = run(&transaction)?;
            transaction.commit()?;
            Ok(result)
        })
    }

    fn transition(&self, workload_id: WorkloadId, to: WorkloadState) -> StorageResult<()> {
        self.exec(|reply| WriterCommand::Transition {
            workload_id,
            to,
            exit_code: None,
            reason_code: None,
            expected_from: None,
            reply,
        })
    }

    fn exec<T>(
        &self,
        build_command: impl FnOnce(ReplySender<T>) -> WriterCommand,
    ) -> StorageResult<T> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.commands
            .send(build_command(reply_tx))
            .map_err(|_| StorageError::WriterClosed)?;
        reply_rx.recv().map_err(|_| StorageError::WriterClosed)?
    }

    fn read<T>(&self, run: impl FnOnce(&Connection) -> StorageResult<T>) -> StorageResult<T> {
        self.reads.with_read(run)
    }
}

impl Drop for Storage {
    fn drop(&mut self) {
        if let Some(handle) = self.writer_thread.take() {
            let (tx, rx) = mpsc::channel();
            if self
                .commands
                .send(WriterCommand::Shutdown { reply: tx })
                .is_ok()
            {
                let _ = rx.recv();
            }
            let _ = handle.join();
        }
    }
}

/// Connection policy per spec §7: every connection gets foreign_keys=ON and
/// busy_timeout=5000; the database runs in WAL; the dedicated writer
/// additionally runs synchronous=FULL — a conservative standing choice: the
/// pre-gate-release launch-intent writes must survive power loss, and WAL +
/// FULL costs one fsync per write transaction, which the serialized writer
/// already bounds.
fn configure_write_connection(conn: &Connection) -> StorageResult<()> {
    conn.execute_batch("PRAGMA busy_timeout = 5000;")?;
    let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(StorageError::corrupt(format!(
            "journal_mode is {mode:?}, expected WAL"
        )));
    }
    conn.execute_batch("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;")?;
    Ok(())
}

/// Pool of read-only connections. WAL is a persistent database property set by
/// the writer at open; readers verify (a read PRAGMA) instead of trying to
/// write it on a read-only handle.
struct ReadPool {
    connections: Mutex<Vec<Connection>>,
    available: Condvar,
}

impl ReadPool {
    fn open(path: &Path, size: usize) -> StorageResult<ReadPool> {
        let mut connections = Vec::with_capacity(size);
        for _ in 0..size {
            let conn = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;")?;
            let mode: String = conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
            if !mode.eq_ignore_ascii_case("wal") {
                return Err(StorageError::corrupt(format!(
                    "journal_mode is {mode:?}, expected WAL"
                )));
            }
            connections.push(conn);
        }
        Ok(ReadPool {
            connections: Mutex::new(connections),
            available: Condvar::new(),
        })
    }

    fn with_read<T>(&self, run: impl FnOnce(&Connection) -> StorageResult<T>) -> StorageResult<T> {
        self.with_read_raw(run)
    }

    /// Mission reads keep their own error type; the pool itself never fails
    /// except by panic, which propagates. The lease returns the connection
    /// on every exit path, including a panic inside `run` (a lost connection
    /// would shrink the pool until readers block forever on the condvar).
    fn with_read_raw<T, E>(&self, run: impl FnOnce(&Connection) -> Result<T, E>) -> Result<T, E> {
        let mut guard = self
            .connections
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while guard.is_empty() {
            guard = self
                .available
                .wait(guard)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        let conn = guard.pop().expect("pool signaled a free connection");
        drop(guard);
        let lease = ReadLease {
            pool: self,
            conn: Some(conn),
        };
        run(lease.conn.as_ref().expect("lease holds its connection"))
    }
}

/// Checked-out read connection; hands itself back to the pool on drop.
struct ReadLease<'a> {
    pool: &'a ReadPool,
    conn: Option<Connection>,
}

impl Drop for ReadLease<'_> {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            self.pool
                .connections
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(conn);
            self.pool.available.notify_one();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A panic inside a read closure must hand the connection back: after
    /// `READ_POOL_SIZE + 1` lost connections every later reader would block
    /// forever on the condvar.
    #[test]
    fn read_connection_returns_to_pool_after_panic() {
        let dir = tempfile::tempdir().expect("tempdir");
        let storage = Storage::open(dir.path().join("panic.sqlite")).expect("open");
        for _ in 0..(READ_POOL_SIZE + 1) {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                storage.read(|_| -> StorageResult<()> { panic!("reader panic") })
            }));
            assert!(outcome.is_err(), "the closure panics");
        }
        let mode = storage.journal_mode().expect("pool still serves reads");
        assert!(mode.eq_ignore_ascii_case("wal"));
    }

    /// A file an older build left world-readable is closed on the next open,
    /// and the side files SQLite creates afterwards are private as well.
    #[test]
    #[cfg(unix)]
    fn open_closes_a_world_readable_database_and_its_side_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("history.sqlite");
        drop(Storage::open(&path).expect("first open"));
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("chmod");
        let storage = Storage::open(&path).expect("second open");
        for name in ["history.sqlite", "history.sqlite-wal", "history.sqlite-shm"] {
            let Ok(meta) = std::fs::metadata(dir.path().join(name)) else {
                assert_ne!(name, "history.sqlite", "the database file exists");
                continue;
            };
            assert_eq!(meta.permissions().mode() & 0o077, 0, "{name}");
        }
        drop(storage);
    }

    /// The dispatcher skips its database poll until the due hint: an idle claim
    /// moves it forward, a new row moves it back, and a row that is not due yet
    /// keeps its own time.
    #[test]
    fn scheduled_due_hint_skips_idle_polls_but_keeps_the_next_due_row() {
        let dir = tempfile::tempdir().expect("tempdir");
        let storage = Storage::open(dir.path().join("schedule.sqlite")).expect("open");
        assert_eq!(
            storage.scheduled_due_ms(),
            0,
            "unknown until the first claim"
        );
        assert!(storage
            .claim_next_due_scheduled_command(1_000)
            .unwrap()
            .is_none());
        assert_eq!(storage.scheduled_due_ms(), 61_000);

        let scheduled = |fire_at_ms| ScheduledCommand {
            schedule_id: ScheduleId::generate(),
            session_id: SessionId::generate(),
            command: "echo".into(),
            fire_at_ms,
            status: ScheduledCommandStatus::Pending,
            attempts: 0,
            created_at_ms: 1,
            fired_at_ms: None,
            reason_code: None,
        };
        storage
            .insert_scheduled_command(scheduled(3_600_000))
            .unwrap();
        assert_eq!(
            storage.scheduled_due_ms(),
            61_000,
            "a later row changes nothing"
        );
        storage.insert_scheduled_command(scheduled(5_000)).unwrap();
        assert_eq!(
            storage.scheduled_due_ms(),
            5_000,
            "an earlier row moves the hint"
        );

        assert!(storage
            .claim_next_due_scheduled_command(4_000)
            .unwrap()
            .is_none());
        assert_eq!(
            storage.scheduled_due_ms(),
            5_000,
            "not due yet: keep its time"
        );
        let row = storage
            .claim_next_due_scheduled_command(5_000)
            .unwrap()
            .unwrap();
        assert_eq!(row.fire_at_ms, 5_000);
    }
}
