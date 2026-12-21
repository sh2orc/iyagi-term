//! Write operations. Every function here runs on the single serialized writer
//! thread (or during `Storage::open` before the thread takes over the
//! connection), inside one transaction per operation where the operation spans
//! multiple statements (spec `01-contracts.md` §7: DB 쓰기는 전용 worker 하나에서
//! 직렬화).

use rusqlite::{params, Connection, OptionalExtension};
use term_contracts::agent_session::AgentSessionRecord;
use term_contracts::automation::{AutomationChangedPayload, AutomationRule};
use term_contracts::ids::{AutomationId, RequestId, ScheduleId, SessionId, WorkloadId};
use term_contracts::schedule::{ScheduledCommand, ScheduledCommandStatus};
use term_contracts::state::WorkloadState;
use term_contracts::workload::ProcessOwnership;

use crate::enums::*;
use crate::error::{StorageError, StorageResult};
use crate::queries;
use crate::time::now_iso8601;
use crate::types::{
    AgentSessionUpsert, InputOrigin, InputSource, LaunchIntent, LaunchIntentOutcome,
    ProcessOwnershipRow, ReconciledWorkload, RequestOutcome,
};

/// Reason code recorded for daemon-restart reconciliation events (spec §6).
pub(crate) const REASON_DAEMON_RESTART: &str = "DAEMON_RESTART";

/// `agent_sessions.end_reason`을 데몬 재시작 정리가 쓰는 값(§8). 워크로드
/// 쪽 `DAEMON_RESTART`와 달리 소문자 코드다 — 이 열은 계약
/// [`AgentSessionRecord::end_reason`]의 코드 집합을 따른다.
pub(crate) const AGENT_END_DAEMON_RESTART: &str = "daemon_restart";

/// Record one launch intent as a single transaction: tasks + attempts (managed
/// only) + workloads(QUEUED) + sessions + requests(accepted) + the initial
/// lifecycle event (spec §6: request_id와 fingerprint를 같은 transaction에서 저장).
///
/// Race-free duplicate handling: the requests row is checked inside the same
/// transaction that would insert it. Same id + same fingerprint returns the
/// existing workload's *current* state without writing anything; same id +
/// different fingerprint is [`StorageError::RequestConflict`].
pub(crate) fn record_launch_intent(
    conn: &mut Connection,
    intent: &LaunchIntent,
) -> StorageResult<LaunchIntentOutcome> {
    intent.validate()?;
    let now = now_iso8601();
    let tx = conn.transaction()?;

    let existing = tx
        .query_row(
            "SELECT fingerprint, outcome, workload_id FROM requests WHERE id = ?1",
            params![intent.request_id.as_str()],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;

    if let Some((stored_fingerprint, outcome_str, workload_id_str)) = existing {
        if stored_fingerprint != intent.fingerprint {
            return Err(StorageError::RequestConflict {
                request_id: intent.request_id.to_string(),
            });
        }
        let (outcome, workload_id, state) =
            queries::request_state_parts(&tx, &outcome_str, &workload_id_str)?;
        return Ok(LaunchIntentOutcome::Existing {
            outcome,
            workload_id,
            state,
        });
    }

    if let (Some(task_id), Some(attempt_id)) = (&intent.task_id, &intent.attempt_id) {
        tx.execute(
            "INSERT INTO tasks(id, title, created_at) VALUES (?1, ?2, ?3)",
            params![task_id.as_str(), intent.title, now],
        )?;
        tx.execute(
            "INSERT INTO attempts(id, task_id, ordinal, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![
                attempt_id.as_str(),
                task_id.as_str(),
                intent.attempt_ordinal,
                now
            ],
        )?;
    }

    let effective_policy_json = serde_json::to_string(&intent.policy)
        .map_err(|e| StorageError::corrupt(format!("policy serialization failed: {e}")))?;
    tx.execute(
        "INSERT INTO workloads (
            id, attempt_id, mode, state, priority,
            reservation_bytes, cpu_slots, enforcement,
            memory_max_bytes, cpu_max_cores, pids_max,
            effective_policy_json, queue_reason,
            cancel_requested, root_exited,
            created_at
        ) VALUES (?1, ?2, ?3, 'QUEUED', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, 0, 0, ?12)",
        params![
            intent.workload_id.as_str(),
            intent.attempt_id.as_ref().map(|a| a.as_str()),
            launch_mode_to_str(intent.mode),
            intent.priority.0,
            intent.policy.reservation_bytes.get() as i64,
            intent.policy.cpu_slots,
            enforcement_to_str(intent.policy.enforcement),
            intent
                .policy
                .memory_max_bytes
                .as_ref()
                .map(|v| v.get() as i64),
            intent.policy.cpu_max_cores,
            intent.policy.pids_max,
            effective_policy_json,
            now,
        ],
    )?;
    tx.execute(
        "INSERT INTO sessions (
            id, workload_id, initial_cols, initial_rows,
            journal_relative_path, journal_limit_bytes, journal_bytes, last_seq,
            created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, ?7)",
        params![
            intent.session_id.as_str(),
            intent.workload_id.as_str(),
            intent.cols,
            intent.rows,
            intent.journal_relative_path,
            intent.journal_limit_bytes as i64,
            now,
        ],
    )?;
    tx.execute(
        "INSERT INTO requests(id, method, fingerprint, workload_id, outcome, created_at)
         VALUES (?1, ?2, ?3, ?4, 'accepted', ?5)",
        params![
            intent.request_id.as_str(),
            intent.method.as_str(),
            intent.fingerprint,
            intent.workload_id.as_str(),
            now,
        ],
    )?;
    tx.execute(
        "INSERT INTO lifecycle_events(workload_id, from_state, to_state, reason_code, created_at)
         VALUES (?1, NULL, 'QUEUED', NULL, ?2)",
        params![intent.workload_id.as_str(), now],
    )?;

    tx.commit()?;
    Ok(LaunchIntentOutcome::Created {
        workload_id: intent.workload_id.clone(),
        session_id: intent.session_id.clone(),
        state: WorkloadState::Queued,
    })
}

/// Validated state transition (spec §5 via `WorkloadState::can_transition`).
/// Appends a lifecycle event; entering STARTING stamps `started_at`, entering
/// a terminal state stamps `finished_at`/`exit_code` and upgrades the request
/// outcome. Illegal transitions error and write nothing.
pub(crate) fn transition_workload(
    conn: &mut Connection,
    workload_id: &WorkloadId,
    to: WorkloadState,
    exit_code: Option<i32>,
    reason_code: Option<&str>,
    expected_from: Option<WorkloadState>,
) -> StorageResult<()> {
    let now = now_iso8601();
    let tx = conn.transaction()?;

    let from_str: Option<String> = tx
        .query_row(
            "SELECT state FROM workloads WHERE id = ?1",
            params![workload_id.as_str()],
            |row| row.get(0),
        )
        .optional()?;
    let from =
        workload_state_from_str(from_str.as_deref().ok_or(StorageError::WorkloadNotFound {
            workload_id: workload_id.to_string(),
        })?)
        .ok_or_else(|| {
            StorageError::corrupt(format!(
                "unknown state {from_str:?} for workload {workload_id}"
            ))
        })?;

    if expected_from.is_some_and(|expected| expected != from) || !from.can_transition(to) {
        return Err(StorageError::InvalidState {
            workload_id: workload_id.to_string(),
            from,
            to,
        });
    }

    let to_str = workload_state_to_str(to);
    if to == WorkloadState::Starting {
        tx.execute(
            "UPDATE workloads SET state = ?2, started_at = COALESCE(started_at, ?3) WHERE id = ?1",
            params![workload_id.as_str(), to_str, now],
        )?;
    } else if to.is_terminal() {
        tx.execute(
            "UPDATE workloads
             SET state = ?2, exit_code = ?3, last_error_code = ?4, finished_at = ?5
             WHERE id = ?1",
            params![workload_id.as_str(), to_str, exit_code, reason_code, now],
        )?;
    } else {
        tx.execute(
            "UPDATE workloads SET state = ?2 WHERE id = ?1",
            params![workload_id.as_str(), to_str],
        )?;
    }

    tx.execute(
        "INSERT INTO lifecycle_events(workload_id, from_state, to_state, reason_code, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            workload_id.as_str(),
            workload_state_to_str(from),
            to_str,
            reason_code,
            now,
        ],
    )?;

    if to.is_terminal() {
        // Request outcome upgrade on completion: SUCCEEDED/CANCELLED ->
        // completed, FAILED -> failed, INTERRUPTED -> unknown (daemon restart
        // or ambiguous gate release leaves the outcome undetermined, §6).
        let outcome = match to {
            WorkloadState::Succeeded | WorkloadState::Cancelled => RequestOutcome::Completed,
            WorkloadState::Failed => RequestOutcome::Failed,
            WorkloadState::Interrupted => RequestOutcome::Unknown,
            _ => unreachable!("terminal set checked above"),
        };
        tx.execute(
            "UPDATE requests SET outcome = ?2 WHERE workload_id = ?1 AND outcome = 'accepted'",
            params![workload_id.as_str(), request_outcome_to_str(outcome)],
        )?;
    }

    tx.commit()?;
    Ok(())
}

/// Insert or refresh the process_ownership row for a workload (spec §1: pid +
/// start_token + boot_id, all three compared before any signal).
pub(crate) fn set_reserved_descendants(
    conn: &mut Connection,
    workload_id: &term_contracts::ids::WorkloadId,
    identities: &[term_contracts::ids::ProcessIdentity],
) -> StorageResult<()> {
    let tx = conn.transaction()?;
    tx.execute(
        "DELETE FROM reserved_shell_descendants WHERE workload_id = ?1",
        [workload_id.as_str()],
    )?;
    for identity in identities {
        tx.execute("INSERT INTO reserved_shell_descendants(workload_id, pid, start_token, boot_id) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![workload_id.as_str(), identity.pid, identity.start_token, identity.boot_id])?;
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn save_group_identity(
    conn: &mut Connection,
    ownership: &ProcessOwnership,
) -> StorageResult<()> {
    if ownership.identity.pid == 0 {
        return Err(StorageError::InvalidArgument("pid must be > 0"));
    }
    let now = now_iso8601();
    let tx = conn.transaction()?;
    let exists = tx
        .query_row(
            "SELECT 1 FROM workloads WHERE id = ?1",
            params![ownership.workload_id.as_str()],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !exists {
        return Err(StorageError::WorkloadNotFound {
            workload_id: ownership.workload_id.to_string(),
        });
    }
    tx.execute(
        "INSERT INTO process_ownership (
            workload_id, pid, start_token, boot_id, group_kind, group_reference, coverage, recorded_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        ON CONFLICT(workload_id) DO UPDATE SET
            pid = excluded.pid,
            start_token = excluded.start_token,
            boot_id = excluded.boot_id,
            group_kind = excluded.group_kind,
            group_reference = excluded.group_reference,
            coverage = excluded.coverage,
            recorded_at = excluded.recorded_at",
        params![
            ownership.workload_id.as_str(),
            ownership.identity.pid,
            ownership.identity.start_token,
            ownership.identity.boot_id,
            group_kind_to_str(ownership.group_kind),
            ownership.group_reference,
            usage_coverage_to_str(ownership.coverage),
            now,
        ],
    )?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn set_queue_reason(
    conn: &mut Connection,
    workload_id: &WorkloadId,
    reason: Option<term_contracts::snapshot::QueueReason>,
) -> StorageResult<()> {
    set_optional_text_column(
        conn,
        workload_id,
        "queue_reason",
        reason.map(queue_reason_to_str),
    )
}

pub(crate) fn set_bool_flag(
    conn: &mut Connection,
    workload_id: &WorkloadId,
    column: &'static str,
    value: bool,
) -> StorageResult<()> {
    debug_assert!(matches!(column, "cancel_requested" | "root_exited"));
    let changed = conn.execute(
        &format!("UPDATE workloads SET {column} = ?2 WHERE id = ?1"),
        params![workload_id.as_str(), value as i64],
    )?;
    if changed == 0 {
        return Err(StorageError::WorkloadNotFound {
            workload_id: workload_id.to_string(),
        });
    }
    Ok(())
}

fn set_optional_text_column(
    conn: &mut Connection,
    workload_id: &WorkloadId,
    column: &'static str,
    value: Option<&str>,
) -> StorageResult<()> {
    debug_assert_eq!(column, "queue_reason");
    let changed = conn.execute(
        &format!("UPDATE workloads SET {column} = ?2 WHERE id = ?1"),
        params![workload_id.as_str(), value],
    )?;
    if changed == 0 {
        return Err(StorageError::WorkloadNotFound {
            workload_id: workload_id.to_string(),
        });
    }
    Ok(())
}

/// Session journal progress. `last_seq` is monotonic and both values must fit
/// the SQLite signed-INTEGER bound — at the cap the caller gets an explicit
/// lifecycle_events 정리(W2): 가장 최근 `keep_recent`개만 남긴다.
/// 무한 증가 방지가 목적이라 전역 상한으로 충분하다(감사는 최근 이력이면
/// 충분하다 — I03 남은 위험).
pub(crate) fn prune_lifecycle_events(conn: &mut Connection, keep_recent: i64) -> StorageResult<()> {
    if keep_recent < 0 {
        return Err(StorageError::InvalidArgument("keep_recent must be >= 0"));
    }
    conn.execute(
        "DELETE FROM lifecycle_events WHERE id <= (SELECT COALESCE(MAX(id), 0) - ?1 FROM lifecycle_events)",
        params![keep_recent],
    )?;
    Ok(())
}

/// Mark a session's journal deleted by retention (W1-2). Zeroes the byte
/// accounting and flags `replay_status='deleted'`; a pinned session is left
/// untouched (the WHERE clause makes it a no-op, not an error).
pub(crate) fn mark_journal_deleted(
    conn: &mut Connection,
    session_id: &SessionId,
) -> StorageResult<()> {
    conn.execute(
        "UPDATE sessions SET replay_status = 'deleted', journal_bytes = 0
         WHERE id = ?1 AND pinned = 0 AND replay_status != 'deleted'",
        params![session_id.as_str()],
    )?;
    Ok(())
}

/// error and the stored row is never wrapped (spec §1: seq가 상한에 도달하면
/// 명시적 오류). `journal_bytes` may shrink (retention truncation).
pub(crate) fn update_session_progress(
    conn: &mut Connection,
    session_id: &SessionId,
    last_seq: u64,
    journal_bytes: u64,
) -> StorageResult<()> {
    if last_seq > i64::MAX as u64 {
        return Err(StorageError::SeqOverflow {
            session_id: session_id.to_string(),
            attempted: last_seq,
        });
    }
    if journal_bytes > i64::MAX as u64 {
        return Err(StorageError::JournalBytesOverflow {
            session_id: session_id.to_string(),
            attempted: journal_bytes,
        });
    }
    let tx = conn.transaction()?;
    let stored: Option<(i64, i64)> = tx
        .query_row(
            "SELECT last_seq, journal_bytes FROM sessions WHERE id = ?1",
            params![session_id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (stored_seq, _) = stored.ok_or(StorageError::SessionNotFound {
        session_id: session_id.to_string(),
    })?;
    if last_seq < stored_seq as u64 {
        return Err(StorageError::SeqRegression {
            session_id: session_id.to_string(),
            stored: stored_seq as u64,
            attempted: last_seq,
        });
    }
    tx.execute(
        "UPDATE sessions SET last_seq = ?2, journal_bytes = ?3 WHERE id = ?1",
        params![session_id.as_str(), last_seq as i64, journal_bytes as i64],
    )?;
    tx.commit()?;
    Ok(())
}

/// Crash reconciliation on open (spec §6: daemon 재시작 시 이전 작업을 재실행하지
/// 않는다). Every non-terminal workload becomes INTERRUPTED with one
/// `DAEMON_RESTART` lifecycle event; its request outcome becomes `unknown`.
/// process_ownership rows survive so the daemon can surface
/// `reconciliation_required` with identity information (and never kill by pid
/// alone).
pub(crate) fn reconcile_crashed_workloads(
    conn: &mut Connection,
) -> StorageResult<Vec<ReconciledWorkload>> {
    let now = now_iso8601();
    let tx = conn.transaction()?;

    let mut stmt = tx.prepare(
        "SELECT id, state FROM workloads
         WHERE state IN ('QUEUED', 'STARTING', 'RUNNING', 'STOPPING', 'DRAINING')
         ORDER BY created_at, id",
    )?;
    let rows: Vec<(String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    drop(stmt);

    let mut reconciled = Vec::with_capacity(rows.len());
    for (id_str, state_str) in rows {
        let workload_id = WorkloadId::parse(&id_str)
            .map_err(|_| StorageError::corrupt(format!("bad id {id_str:?}")))?;
        let previous_state = workload_state_from_str(&state_str).ok_or_else(|| {
            StorageError::corrupt(format!("unknown state {state_str:?} for workload {id_str}"))
        })?;
        if !previous_state.can_transition(WorkloadState::Interrupted) {
            return Err(StorageError::corrupt(format!(
                "workload {id_str} in state {state_str} cannot be reconciled"
            )));
        }
        tx.execute(
            "UPDATE workloads
             SET state = 'INTERRUPTED', last_error_code = ?2, finished_at = ?3
             WHERE id = ?1",
            params![id_str, REASON_DAEMON_RESTART, now],
        )?;
        tx.execute(
            "INSERT INTO lifecycle_events(workload_id, from_state, to_state, reason_code, created_at)
             VALUES (?1, ?2, 'INTERRUPTED', ?3, ?4)",
            params![
                id_str,
                workload_state_to_str(previous_state),
                REASON_DAEMON_RESTART,
                now,
            ],
        )?;
        tx.execute(
            "UPDATE requests SET outcome = 'unknown' WHERE workload_id = ?1 AND outcome = 'accepted'",
            params![id_str],
        )?;
        let ownership = load_ownership(&tx, &workload_id)?;
        reconciled.push(ReconciledWorkload {
            workload_id,
            previous_state,
            ownership,
        });
    }

    // 에이전트 세션도 같은 트랜잭션에서 닫는다(§8): 이전 프로세스가 남긴
    // 열린 행은 PTY가 끊긴 순간 이미 끝난 것이다. 워크로드와 달리 행 자체는
    // 남긴다 — 사용자가 "이어서 열기"로 복구할 목록이 그것이다.
    tx.execute(
        "UPDATE agent_sessions SET ended_at = ?1, end_reason = ?2 WHERE ended_at IS NULL",
        params![now, AGENT_END_DAEMON_RESTART],
    )?;

    tx.commit()?;
    Ok(reconciled)
}

// ---------------------------------------------------------------------------
// agent_sessions (spec `02-runner.md` §8)

/// 관찰한 에이전트 세션을 upsert한다. 같은 (workload, agent, session id)를
/// 다시 보면 새 행이 아니라 `last_seen_at` 갱신이다 — 그러면서 종료 표시
/// (`ended_at`/`end_reason`)를 지운다: 다시 관찰됐다는 것은 살아 있다는 뜻
/// 이므로, 데몬 재시작 정리가 닫아 둔 행이 되살아난다.
///
/// 새 워크로드에서 제목 없이 재개하면 같은 폴더의 같은 대화에서 마지막으로 알려진
/// 제목을 이어받는다. 목록은 대화별 최신 행만 보여 주므로 이전 제목도 검색할 수 있어야 한다.
/// `title`/`program`/`pty_session_id`는 `COALESCE(new, old)`다 — 늦게
/// 도착한 hook 보고(제목을 모른다)가 프로세스 관찰이 채운 제목을 지우지
/// 않게 한다. `cwd`는 최초 관찰값을 유지한다.
pub(crate) fn upsert_agent_session(
    conn: &mut Connection,
    upsert: &AgentSessionUpsert,
) -> StorageResult<AgentSessionRecord> {
    if upsert.agent.trim().is_empty() {
        return Err(StorageError::InvalidArgument("agent must not be empty"));
    }
    if !term_contracts::agent_session::valid_session_id(&upsert.agent_session_id) {
        return Err(StorageError::InvalidArgument(
            "agent_session_id must be 1..=128 identifier chars",
        ));
    }
    let now = now_iso8601();
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO agent_sessions (
            id, workload_id, pty_session_id, agent, agent_session_id, cwd,
            title, program, source, first_seen_at, last_seen_at, ended_at, end_reason
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, COALESCE(?7, (
            SELECT title FROM agent_sessions
            WHERE agent = ?4 AND agent_session_id = ?5 AND cwd = ?6 AND title IS NOT NULL
            ORDER BY last_seen_at DESC, id DESC LIMIT 1
         )), ?8, ?9, ?10, ?10, NULL, NULL)
         ON CONFLICT(workload_id, agent, agent_session_id) DO UPDATE SET
            last_seen_at = excluded.last_seen_at,
            title = COALESCE(?7, agent_sessions.title),
            program = COALESCE(excluded.program, agent_sessions.program),
            source = excluded.source,
            pty_session_id = COALESCE(excluded.pty_session_id, agent_sessions.pty_session_id),
            ended_at = NULL,
            end_reason = NULL",
        params![
            uuid::Uuid::new_v4().to_string(),
            upsert.workload_id.as_str(),
            upsert.pty_session_id.as_ref().map(|s| s.as_str()),
            upsert.agent,
            upsert.agent_session_id,
            upsert.cwd,
            upsert.title,
            upsert.program,
            upsert.source.as_str(),
            now,
        ],
    )?;
    let record = tx
        .query_row(
            "SELECT id, workload_id, pty_session_id, agent, agent_session_id, cwd,
                    title, program, source, first_seen_at, last_seen_at, ended_at, end_reason
             FROM agent_sessions
             WHERE workload_id = ?1 AND agent = ?2 AND agent_session_id = ?3",
            params![
                upsert.workload_id.as_str(),
                upsert.agent,
                upsert.agent_session_id
            ],
            queries::agent_session_row,
        )
        .optional()?
        .ok_or_else(|| StorageError::corrupt("agent session vanished right after upsert"))?;
    tx.commit()?;
    Ok(record)
}

/// 이 워크로드에서 아직 열려 있는 에이전트 세션을 모두 닫는다(pane 종료).
pub(crate) fn end_agent_sessions_for_workload(
    conn: &mut Connection,
    workload_id: &WorkloadId,
    reason: &str,
) -> StorageResult<usize> {
    let now = now_iso8601();
    let changed = conn.execute(
        "UPDATE agent_sessions SET ended_at = ?2, end_reason = ?3
         WHERE workload_id = ?1 AND ended_at IS NULL",
        params![workload_id.as_str(), now, reason],
    )?;
    Ok(changed)
}

/// 한 건만 닫는다(세션 교체·hook `SessionEnd`). 이미 닫혀 있으면 false.
pub(crate) fn end_agent_session(
    conn: &mut Connection,
    workload_id: &WorkloadId,
    agent: &str,
    agent_session_id: &str,
    reason: &str,
) -> StorageResult<bool> {
    let now = now_iso8601();
    let changed = conn.execute(
        "UPDATE agent_sessions SET ended_at = ?4, end_reason = ?5
         WHERE workload_id = ?1 AND agent = ?2 AND agent_session_id = ?3
           AND ended_at IS NULL",
        params![workload_id.as_str(), agent, agent_session_id, now, reason],
    )?;
    Ok(changed > 0)
}

/// 목록에서 한 건을 영구히 지운다(사용자 동작). 파일은 건드리지 않는다 —
/// 이 테이블은 에이전트 자신의 기록이 아니라 우리 쪽 색인일 뿐이다.
pub(crate) fn forget_agent_session(conn: &mut Connection, id: &str) -> StorageResult<bool> {
    let changed = conn.execute("DELETE FROM agent_sessions WHERE id = ?1", params![id])?;
    Ok(changed > 0)
}

/// 보존 정리: (1) 이미 종료됐고 `max_age_days`보다 오래 관찰되지 않은 행,
/// (2) 이미 종료됐고 최신 `keep_at_most`개 밖으로 밀려난 행을 지운다.
///
/// **아직 열려 있는 행(`ended_at IS NULL`)은 둘 중 어느 기준으로도 지우지
/// 않는다.** 지금 붙어 있는 대화가 목록에서 사라지면 "이어서 열기"가
/// 불가능해진다 — 개수 상한은 이력을 자르는 장치지 살아 있는 세션을 버리는
/// 장치가 아니다. 열린 행은 종료될 때(`end_reason`) 비로소 정리 대상이 된다.
pub(crate) fn prune_agent_sessions(
    conn: &mut Connection,
    max_age_days: u32,
    keep_at_most: u32,
) -> StorageResult<usize> {
    let cutoff = crate::time::iso8601_days_ago(max_age_days);
    let tx = conn.transaction()?;
    let aged = tx.execute(
        "DELETE FROM agent_sessions WHERE ended_at IS NOT NULL AND last_seen_at < ?1",
        params![cutoff],
    )?;
    // 정렬·LIMIT은 열린 행까지 포함해 센다(최신 N건 = 목록이 보여 주는
    // 그것). 지우는 것만 종료된 행으로 제한한다.
    let overflow = tx.execute(
        "DELETE FROM agent_sessions WHERE ended_at IS NOT NULL AND id NOT IN (
            SELECT id FROM agent_sessions ORDER BY last_seen_at DESC, id DESC LIMIT ?1
         )",
        params![keep_at_most],
    )?;
    tx.commit()?;
    Ok(aged + overflow)
}

pub(crate) fn load_ownership(
    conn: &Connection,
    workload_id: &WorkloadId,
) -> StorageResult<Option<ProcessOwnershipRow>> {
    let row = conn
        .query_row(
            "SELECT workload_id, pid, start_token, boot_id, group_kind, group_reference, coverage, recorded_at
             FROM process_ownership WHERE workload_id = ?1",
            params![workload_id.as_str()],
            |row| {
                Ok(ProcessOwnershipRaw {
                    workload_id: row.get(0)?,
                    pid: row.get(1)?,
                    start_token: row.get(2)?,
                    boot_id: row.get(3)?,
                    group_kind: row.get(4)?,
                    group_reference: row.get(5)?,
                    coverage: row.get(6)?,
                    recorded_at: row.get(7)?,
                })
            },
        )
        .optional()?;
    let raw = match row {
        Some(raw) => raw,
        None => return Ok(None),
    };
    Ok(Some(ProcessOwnershipRow {
        workload_id: WorkloadId::parse(&raw.workload_id)
            .map_err(|_| StorageError::corrupt(format!("bad workload id {:?}", raw.workload_id)))?,
        identity: term_contracts::ids::ProcessIdentity {
            pid: u32::try_from(raw.pid)
                .map_err(|_| StorageError::corrupt(format!("pid {} out of u32 range", raw.pid)))?,
            start_token: raw.start_token,
            boot_id: raw.boot_id,
        },
        group_kind: group_kind_from_str(&raw.group_kind)
            .ok_or_else(|| StorageError::corrupt(format!("bad group_kind {:?}", raw.group_kind)))?,
        group_reference: raw.group_reference,
        coverage: usage_coverage_from_str(&raw.coverage)
            .ok_or_else(|| StorageError::corrupt(format!("bad coverage {:?}", raw.coverage)))?,
        recorded_at: raw.recorded_at,
    }))
}

struct ProcessOwnershipRaw {
    workload_id: String,
    pid: i64,
    start_token: String,
    boot_id: String,
    group_kind: String,
    group_reference: Option<String>,
    coverage: String,
    recorded_at: String,
}

// -- scheduled commands ------------------------------------------------------

/// 새 예약을 저장한다. 상태는 항상 `pending`으로 시작한다(호출자가
/// [`ScheduledCommand`]를 pending으로 만들어 넘긴다).
pub(crate) fn insert_scheduled_command(
    conn: &mut Connection,
    record: &ScheduledCommand,
) -> StorageResult<()> {
    conn.execute(
        "INSERT INTO scheduled_commands
            (id, session_id, command, fire_at_ms, status, attempts, created_at_ms, fired_at_ms, reason_code)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            record.schedule_id.as_str(),
            record.session_id.as_str(),
            record.command,
            record.fire_at_ms as i64,
            scheduled_status_to_str(ScheduledCommandStatus::Pending),
            record.attempts as i64,
            record.created_at_ms as i64,
            record.fired_at_ms.map(|v| v as i64),
            record.reason_code,
        ],
    )?;
    Ok(())
}

// -- input sources -----------------------------------------------------------

/// How long a counted minute of terminal input is kept.
pub(crate) const INPUT_SOURCE_RETENTION_MS: i64 = 30 * 86_400_000;

/// Save one counted minute of terminal input, and in the same write drop the
/// minutes that are past the retention.
pub(crate) fn record_input_source(
    conn: &mut Connection,
    source: &InputSource,
) -> StorageResult<()> {
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO input_sources
            (minute_ms, session_id, workload_id, origin, device_id, inputs, bytes)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            source.minute_ms as i64,
            source.session_id.as_str(),
            source.workload_id.as_str(),
            match source.origin {
                InputOrigin::Local => "local",
                InputOrigin::Remote => "remote",
            },
            source.device_id,
            source.inputs,
            source.bytes as i64,
        ],
    )?;
    tx.execute(
        "DELETE FROM input_sources WHERE minute_ms <= ?1",
        params![source.minute_ms as i64 - INPUT_SOURCE_RETENTION_MS],
    )?;
    tx.commit()?;
    Ok(())
}

/// 만료된 pending을 원자적으로 클레임한다: 하나의 트랜잭션에서 후보를
/// 읽고 행마다 `pending→firing` 전환을 시도해, **실제로 뒤집힌 행만**
/// 돌려준다(시도 횟수 `attempts`도 여기서 하나 올린다). 같은 세션에서는 원래 예약 시각과
/// 삽입 순서의 첫 대기 행만 고른다 — 재시도를 뒤 예약이 앞지르지 않는다. 취소는 pending만
/// 건드리므로 같은 행을 두고 다툴 수 없고, 이미 `firing`인 행은 이 연산이
/// 다시 집어 오지도 않는다.
pub(crate) fn claim_due_scheduled_commands(
    conn: &mut Connection,
    now_ms: u64,
    limit: Option<u32>,
) -> StorageResult<Vec<ScheduledCommand>> {
    let tx = conn.transaction()?;
    let mut stmt = tx.prepare(
        "SELECT id, session_id, command, fire_at_ms, status, attempts, created_at_ms, fired_at_ms, reason_code
         FROM scheduled_commands
         WHERE status = 'pending'
           AND fire_at_ms <= ?1
           AND COALESCE(retry_at_ms, fire_at_ms) <= ?1
           AND NOT EXISTS (
             SELECT 1 FROM scheduled_commands earlier
             WHERE earlier.session_id = scheduled_commands.session_id
               AND (
                 earlier.status = 'firing'
                 OR (
                   earlier.status = 'pending'
                   AND (
                     earlier.fire_at_ms < scheduled_commands.fire_at_ms
                     OR (
                       earlier.fire_at_ms = scheduled_commands.fire_at_ms
                       AND earlier.rowid < scheduled_commands.rowid
                     )
                   )
                 )
               )
           )
         ORDER BY fire_at_ms, rowid
         LIMIT COALESCE(?2, -1)",
    )?;
    let candidates = stmt
        .query_map(
            params![now_ms as i64, limit],
            queries::scheduled_command_row,
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let mut claimed = Vec::with_capacity(candidates.len());
    for mut row in candidates {
        let changed = tx.execute(
            "UPDATE scheduled_commands
             SET status = 'firing', attempts = attempts + 1
             WHERE id = ?1 AND status = 'pending'",
            params![row.schedule_id.as_str()],
        )?;
        if changed > 0 {
            row.status = ScheduledCommandStatus::Firing;
            row.attempts += 1;
            claimed.push(row);
        }
    }
    tx.commit()?;
    Ok(claimed)
}

/// 재시도: 클레임한 행을 `pending`으로 되돌리고 재시도 시각을 기록한다.
/// 원래 `fire_at_ms`는 바꾸지 않아 같은 세션의 예약 순서가 유지된다.
/// `firing`이 아닌 행(부팅 스윕 등으로 이미 종착한 행)은 조용히 놔둔다.
pub(crate) fn reschedule_scheduled_attempt(
    conn: &mut Connection,
    id: &ScheduleId,
    next_fire_at_ms: u64,
) -> StorageResult<()> {
    conn.execute(
        "UPDATE scheduled_commands
         SET status = 'pending', retry_at_ms = ?2
         WHERE id = ?1 AND status = 'firing'",
        params![id.as_str(), next_fire_at_ms as i64],
    )?;
    Ok(())
}

/// 클레임한 행을 종착시킨다(fired/failed/skipped). `ended_at_ms`가
/// `fired_at_ms` 열로 간다 — 종착에 도달한 시각이라는 뜻에서다.
pub(crate) fn finish_scheduled_command(
    conn: &mut Connection,
    id: &ScheduleId,
    status: ScheduledCommandStatus,
    ended_at_ms: u64,
    reason_code: Option<&str>,
) -> StorageResult<()> {
    conn.execute(
        "UPDATE scheduled_commands
         SET status = ?2, fired_at_ms = ?3, reason_code = ?4
         WHERE id = ?1 AND status = 'firing'",
        params![
            id.as_str(),
            scheduled_status_to_str(status),
            ended_at_ms as i64,
            reason_code,
        ],
    )?;
    Ok(())
}

/// 사용자 취소 — pending일 때만 성공한다. 이미 발사했거나 클레임 중이면
/// false(에러가 아니다).
pub(crate) fn cancel_scheduled_command(
    conn: &mut Connection,
    id: &ScheduleId,
    now_ms: u64,
) -> StorageResult<bool> {
    let changed = conn.execute(
        "UPDATE scheduled_commands
         SET status = 'cancelled', fired_at_ms = ?2, reason_code = NULL
         WHERE id = ?1 AND status = 'pending'",
        params![id.as_str(), now_ms as i64],
    )?;
    Ok(changed > 0)
}

/// 세션이 끝났을 때 그 세션을 향한 pending을 모두 건너뛰고 **건너뛴 행**
/// 을 돌려준다(호출자가 `schedule.fired`로 방송한다). 클레임 중(`firing`)
/// 인 행은 건드리지 않는다 — 그 시도는 스스로 종착한다(죽는 PTY에 쓰다
/// 실패해 skip/failed가 된다).
pub(crate) fn skip_pending_schedules_for_session(
    conn: &mut Connection,
    session_id: &SessionId,
    now_ms: u64,
    reason: &str,
) -> StorageResult<Vec<ScheduledCommand>> {
    let tx = conn.transaction()?;
    let mut stmt = tx.prepare(
        "SELECT id, session_id, command, fire_at_ms, status, attempts, created_at_ms, fired_at_ms, reason_code
         FROM scheduled_commands
         WHERE session_id = ?1 AND status = 'pending'",
    )?;
    let candidates = stmt
        .query_map([session_id.as_str()], queries::scheduled_command_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    let mut skipped = Vec::with_capacity(candidates.len());
    for mut row in candidates {
        let changed = tx.execute(
            "UPDATE scheduled_commands
             SET status = 'skipped', fired_at_ms = ?2, reason_code = ?3
             WHERE id = ?1 AND status = 'pending'",
            params![row.schedule_id.as_str(), now_ms as i64, reason],
        )?;
        if changed > 0 {
            row.status = ScheduledCommandStatus::Skipped;
            row.fired_at_ms = Some(now_ms);
            row.reason_code = Some(reason.to_string());
            skipped.push(row);
        }
    }
    tx.commit()?;
    Ok(skipped)
}

/// 부팅 스윕: 이 데몬이 시작되기 전(`created_at_ms < cutoff`)에 만들어진
/// pending/firing은 전부 건너뛴다. 데몬 재시작은 PTY를 죽이므로 그 세션은
/// 이 데몬에 없다 — 결과 불명인 자동 재실행 대신 정직하게 skip 처리한다.
pub(crate) fn skip_stale_scheduled_commands(
    conn: &mut Connection,
    created_before_ms: u64,
    now_ms: u64,
) -> StorageResult<usize> {
    let changed = conn.execute(
        "UPDATE scheduled_commands
         SET status = 'skipped', fired_at_ms = ?2, reason_code = 'daemon-restart'
         WHERE created_at_ms < ?1 AND status IN ('pending','firing')",
        params![created_before_ms as i64, now_ms as i64],
    )?;
    Ok(changed)
}

// -- automation rules --------------------------------------------------------

// Publish the rule and its provenance together. A failed journal write must
// roll back the definition, including the first insert of a new rule.
pub(crate) fn save_automation_versions(
    conn: &mut Connection,
    id: Option<&AutomationId>,
    book: &str,
    publish: Option<&AutomationRule>,
) -> StorageResult<()> {
    let tx = conn.transaction()?;
    let mut key = id.map(AutomationId::as_str);
    if let Some(rule) = publish {
        if let Some(existing) = id {
            if existing != &rule.rule_id || !update_automation_rule(&tx, rule)? {
                return Err(StorageError::InvalidArgument(
                    "automation version target changed",
                ));
            }
        } else {
            insert_automation_rule(&tx, rule)?;
            tx.execute("DELETE FROM automation_versions WHERE slot='new'", [])?;
            key = Some(rule.rule_id.as_str());
        }
    }
    tx.execute(
        "INSERT INTO automation_versions(slot,rule_id,book) VALUES(?1,?2,?3)
        ON CONFLICT(slot) DO UPDATE SET book=excluded.book",
        params![key.unwrap_or("new"), key, book],
    )?;
    tx.commit()?;
    Ok(())
}

fn automation_spec_json(rule: &AutomationRule) -> StorageResult<String> {
    // 순수 데이터 구조체라 실패하지 않지만, 실패해도 패닉 대신 거절한다.
    serde_json::to_string(&rule.spec).map_err(|_| {
        crate::error::StorageError::InvalidArgument("automation spec is not serializable")
    })
}

/// A single autocommit statement on the FULL synchronous writer. A duplicate
/// must never replace a claim, even if the caller supplies a new rule version.
pub(crate) fn claim_automation_fire(
    conn: &Connection,
    request: &str,
    rule: &AutomationId,
) -> StorageResult<bool> {
    Ok(conn.execute(
        "INSERT INTO automation_fire_requests(request_id, rule_id)
         SELECT ?1, id FROM automation_rules WHERE id = ?2
         ON CONFLICT(request_id) DO NOTHING",
        params![request, rule.as_str()],
    )? == 1)
}

pub(crate) fn release_automation_fire(
    conn: &Connection,
    request: &RequestId,
    rule: &AutomationId,
) -> StorageResult<()> {
    conn.execute(
        "DELETE FROM automation_fire_requests WHERE request_id = ?1 AND rule_id = ?2",
        params![request.as_str(), rule.as_str()],
    )?;
    Ok(())
}

/// 새 규칙을 저장한다(대상별 진행 상황은 저장하지 않는다).
pub(crate) fn insert_automation_rule(
    conn: &Connection,
    rule: &AutomationRule,
) -> StorageResult<()> {
    conn.execute(
        "INSERT INTO automation_rules
            (id, spec_json, status, created_at_ms, updated_at_ms, ended_reason)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            rule.rule_id.as_str(),
            automation_spec_json(rule)?,
            automation_status_to_str(rule.status),
            rule.created_at_ms as i64,
            rule.updated_at_ms as i64,
            rule.ended_reason,
        ],
    )?;
    Ok(())
}

/// 정의·상태를 통째로 덮어쓴다. 없는 규칙이면 false(에러가 아니다).
pub(crate) fn update_automation_rule(
    conn: &Connection,
    rule: &AutomationRule,
) -> StorageResult<bool> {
    let changed = conn.execute(
        "UPDATE automation_rules
         SET spec_json = ?2, status = ?3, updated_at_ms = ?4, ended_reason = ?5
         WHERE id = ?1",
        params![
            rule.rule_id.as_str(),
            automation_spec_json(rule)?,
            automation_status_to_str(rule.status),
            rule.updated_at_ms as i64,
            rule.ended_reason,
        ],
    )?;
    Ok(changed > 0)
}

/// 규칙을 지운다. 이미 없으면 false.
pub(crate) fn delete_automation_rule(
    conn: &mut Connection,
    id: &AutomationId,
) -> StorageResult<bool> {
    let changed = conn.execute(
        "DELETE FROM automation_rules WHERE id = ?1",
        params![id.as_str()],
    )?;
    Ok(changed > 0)
}

/// 끝난 규칙은 최근 `keep`개만 남기고 지운다. 지운 수를 돌려준다.
pub(crate) fn prune_ended_automation_rules(
    conn: &mut Connection,
    keep: usize,
) -> StorageResult<usize> {
    let changed = conn.execute(
        "DELETE FROM automation_rules
         WHERE status = 'ended'
           AND id NOT IN (
             SELECT id FROM automation_rules
             WHERE status = 'ended'
             ORDER BY updated_at_ms DESC, id DESC
             LIMIT ?1
           )",
        params![keep as i64],
    )?;
    Ok(changed)
}

/// Keep policy changes and their immediate removal of expired rows atomic.
pub(crate) fn manage_automation_history(
    conn: &mut Connection,
    days: Option<u32>,
    cutoff: u64,
    clear: bool,
) -> StorageResult<usize> {
    let tx = conn.transaction()?;
    if let Some(days) = days {
        tx.execute(
            "UPDATE automation_history_policy SET days = ?1 WHERE id = 1",
            [days],
        )?;
    }
    let removed = if clear {
        tx.execute("DELETE FROM automation_history", [])?
    } else if cutoff > 0 {
        tx.execute(
            "DELETE FROM automation_history WHERE CASE WHEN json_valid(event_json)
                    THEN json_extract(event_json, '$.at_ms') < ?1 ELSE 1 END",
            [cutoff],
        )?
    } else {
        0
    };
    tx.commit()?;
    Ok(removed)
}

/// Backfill legacy JSON without deleting and reinserting the retained history.
pub(crate) fn restore_automation_history(
    conn: &mut Connection,
    limit: usize,
    upgrade: fn(&mut AutomationChangedPayload),
) -> StorageResult<Vec<AutomationChangedPayload>> {
    let tx = conn.transaction()?;
    // Also enforce the count limit for upgraded or imported databases.
    tx.execute("DELETE FROM automation_history WHERE id NOT IN (SELECT id FROM automation_history ORDER BY id DESC LIMIT ?1)", params![limit as i64])?;
    let mut events = Vec::new();
    let mut changes = Vec::new();
    {
        let mut query =
            tx.prepare("SELECT id, event_json FROM automation_history ORDER BY id DESC LIMIT ?1")?;
        let mut rows = query.query(params![limit as i64])?;
        while let Some(row) = rows.next()? {
            let json: String = row.get(1)?;
            let Ok(mut event) = serde_json::from_str::<AutomationChangedPayload>(&json) else {
                continue;
            };
            // Masking rules can evolve even after IDs were introduced.
            let original = event.clone();
            upgrade(&mut event);
            if event != original {
                let masked = serde_json::to_string(&event)
                    .map_err(|_| StorageError::InvalidArgument("invalid automation event"))?;
                changes.push((row.get::<_, i64>(0)?, masked));
            }
            events.push(event);
        }
    }
    for (id, json) in changes {
        tx.execute(
            "UPDATE automation_history SET event_json = ?1 WHERE id = ?2",
            params![json, id],
        )?;
    }
    tx.commit()?;
    Ok(events)
}

/// Append in commit order and enforce retention in the same transaction.
pub(crate) fn append_automation_history(
    conn: &mut Connection,
    events: &[AutomationChangedPayload],
    keep: usize,
) -> StorageResult<()> {
    let tx = conn.transaction()?;
    for event in events {
        let json = serde_json::to_string(event)
            .map_err(|_| StorageError::InvalidArgument("automation event is not serializable"))?;
        tx.execute(
            "INSERT INTO automation_history (event_json) VALUES (?1)",
            params![json],
        )?;
        // The audit and its compact recovery state commit together. A result
        // arriving after another proposal cannot overwrite its decision.
        let Some(audit) = &event.audit else { continue };
        use term_contracts::automation::AutomationChange;
        let outcome = match (event.change, event.reason_code.as_deref()) {
            (AutomationChange::Paused, Some("ai-approval")) => "expired",
            (AutomationChange::Updated, Some("approved" | "auto-authorized")) => "unconfirmed",
            (AutomationChange::Updated, Some("rejected")) => "rejected",
            (AutomationChange::Fired, _) => {
                tx.execute(
                    "UPDATE automation_recovery SET outcome=?3
                     WHERE rule_id=?1 AND proposal_id=?2 AND outcome='unconfirmed'",
                    params![
                        event.rule_id.as_str(),
                        audit.proposal_id,
                        if audit.submit {
                            "submitted"
                        } else {
                            "inserted"
                        }
                    ],
                )?;
                continue;
            }
            _ => continue,
        };
        tx.execute(
            "INSERT INTO automation_recovery(rule_id, proposal_id, outcome)
             SELECT id, ?2, ?3 FROM automation_rules WHERE id=?1
             ON CONFLICT(rule_id) DO UPDATE SET
               proposal_id=excluded.proposal_id, outcome=excluded.outcome
             WHERE automation_recovery.proposal_id<>excluded.proposal_id
                OR automation_recovery.outcome='expired'",
            params![event.rule_id.as_str(), audit.proposal_id, outcome],
        )?;
    }
    tx.execute("DELETE FROM automation_history WHERE id NOT IN (SELECT id FROM automation_history ORDER BY id DESC LIMIT ?1)", params![keep as i64])?;
    tx.commit()?;
    Ok(())
}
