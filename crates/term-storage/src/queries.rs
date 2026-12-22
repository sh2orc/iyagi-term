//! Read-only queries, executed on the read pool against the latest committed
//! WAL snapshot.

use rusqlite::types::Type;
use rusqlite::{params, Connection, OptionalExtension, Row};
use term_contracts::agent_session::{AgentSessionRecord, AgentSessionSource};
use term_contracts::automation::{AutomationChangedPayload, AutomationRule, AutomationSpec};
use term_contracts::ids::{AutomationId, RequestId, ScheduleId, SessionId, U64String, WorkloadId};
use term_contracts::launch::Priority;
use term_contracts::schedule::ScheduledCommand;
use term_contracts::state::WorkloadState;
use term_contracts::workload::WorkloadRecord;

use crate::enums::*;
use crate::error::{StorageError, StorageResult};
use crate::types::{
    InputOrigin, InputSource, InputSourceTotal, QueuedWorkload, RequestOutcome, RequestResolution,
    ScheduledCommandCursor, SessionRecord,
};

/// Counted minutes of terminal input from `since_ms` on, oldest first.
pub(crate) fn list_input_sources(
    conn: &Connection,
    since_ms: u64,
    limit: u32,
) -> StorageResult<Vec<InputSource>> {
    let mut stmt = conn.prepare(
        "SELECT minute_ms, session_id, workload_id, origin, device_id, inputs, bytes
         FROM input_sources
         WHERE minute_ms >= ?1
         ORDER BY minute_ms, id
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![since_ms as i64, limit], |row| {
        Ok(InputSourceRow {
            minute_ms: row.get(0)?,
            session_id: row.get(1)?,
            workload_id: row.get(2)?,
            origin: row.get(3)?,
            device_id: row.get(4)?,
            inputs: row.get(5)?,
            bytes: row.get(6)?,
        })
    })?;
    let mut sources = Vec::new();
    for row in rows {
        let row = row?;
        let (session_id, workload_id) = (row.session_id, row.workload_id);
        let origin = match row.origin.as_str() {
            "local" => InputOrigin::Local,
            "remote" => InputOrigin::Remote,
            other => {
                return Err(StorageError::corrupt(format!("bad input origin {other:?}")));
            }
        };
        sources.push(InputSource {
            minute_ms: u64::try_from(row.minute_ms)
                .map_err(|_| StorageError::corrupt("negative input minute"))?,
            session_id: SessionId::parse(&session_id)
                .map_err(|_| StorageError::corrupt(format!("bad session id {session_id:?}")))?,
            workload_id: WorkloadId::parse(&workload_id)
                .map_err(|_| StorageError::corrupt(format!("bad workload id {workload_id:?}")))?,
            origin,
            device_id: row.device_id,
            inputs: u32::try_from(row.inputs)
                .map_err(|_| StorageError::corrupt("bad input count"))?,
            bytes: u64::try_from(row.bytes)
                .map_err(|_| StorageError::corrupt("bad input byte count"))?,
        });
    }
    Ok(sources)
}

struct InputSourceRow {
    minute_ms: i64,
    session_id: String,
    workload_id: String,
    origin: String,
    device_id: Option<String>,
    inputs: i64,
    bytes: i64,
}

/// Input per source since `since_ms`: how much arrived and when. This computer comes
/// first (`local` sorts before `remote`), then the paired devices by device id.
pub(crate) fn input_source_totals(
    conn: &Connection,
    since_ms: u64,
) -> StorageResult<Vec<InputSourceTotal>> {
    let mut stmt = conn.prepare(
        "SELECT origin, device_id, SUM(inputs), SUM(bytes), MIN(minute_ms), MAX(minute_ms)
         FROM input_sources
         WHERE minute_ms >= ?1
         GROUP BY origin, device_id
         ORDER BY origin, device_id",
    )?;
    let rows = stmt.query_map(params![since_ms as i64], input_source_total)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn input_source_total(row: &Row) -> rusqlite::Result<InputSourceTotal> {
    let origin: String = row.get(0)?;
    let origin = match origin.as_str() {
        "local" => InputOrigin::Local,
        "remote" => InputOrigin::Remote,
        _ => {
            return Err(rusqlite::Error::InvalidColumnType(
                0,
                "origin".into(),
                Type::Text,
            ));
        }
    };
    let count = |index: usize| -> rusqlite::Result<u64> {
        u64::try_from(row.get::<_, i64>(index)?).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(index, Type::Integer, Box::new(error))
        })
    };
    Ok(InputSourceTotal {
        origin,
        device_id: row.get(1)?,
        inputs: count(2)?,
        bytes: count(3)?,
        first_minute_ms: count(4)?,
        last_minute_ms: count(5)?,
    })
}

/// Parse helper shared with write ops: outcome + workload id strings from the
/// requests ledger plus the workload's current state.
pub(crate) fn request_state_parts(
    conn: &Connection,
    outcome_str: &str,
    workload_id_str: &str,
) -> StorageResult<(RequestOutcome, WorkloadId, WorkloadState)> {
    let outcome = request_outcome_from_str(outcome_str)
        .ok_or_else(|| StorageError::corrupt(format!("bad request outcome {outcome_str:?}")))?;
    let workload_id = WorkloadId::parse(workload_id_str)
        .map_err(|_| StorageError::corrupt(format!("bad workload id {workload_id_str:?}")))?;
    let state_str: String = conn
        .query_row(
            "SELECT state FROM workloads WHERE id = ?1",
            [workload_id_str],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| {
            StorageError::corrupt(format!(
                "request points at missing workload {workload_id_str}"
            ))
        })?;
    let state = workload_state_from_str(&state_str)
        .ok_or_else(|| StorageError::corrupt(format!("bad state {state_str:?}")))?;
    Ok((outcome, workload_id, state))
}

pub(crate) fn resolve_request(
    conn: &Connection,
    request_id: &RequestId,
    fingerprint: &str,
) -> StorageResult<RequestResolution> {
    let row = conn
        .query_row(
            "SELECT fingerprint, outcome, workload_id FROM requests WHERE id = ?1",
            [request_id.as_str()],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    match row {
        None => Ok(RequestResolution::New),
        Some((stored_fingerprint, outcome_str, workload_id_str)) => {
            if stored_fingerprint != fingerprint {
                return Ok(RequestResolution::Conflict);
            }
            let (outcome, workload_id, state) =
                request_state_parts(conn, &outcome_str, &workload_id_str)?;
            Ok(RequestResolution::Existing {
                outcome,
                workload_id,
                state,
            })
        }
    }
}

pub(crate) fn workload_record(
    conn: &Connection,
    workload_id: &WorkloadId,
) -> StorageResult<Option<WorkloadRecord>> {
    let row = conn
        .query_row(
            "SELECT id, mode, state, priority, reservation_bytes, cpu_slots, enforcement,
                    memory_max_bytes, cpu_max_cores, pids_max, queue_reason,
                    cancel_requested, root_exited, exit_code, last_error_code
             FROM workloads WHERE id = ?1",
            [workload_id.as_str()],
            workload_row,
        )
        .optional()?;
    Ok(row)
}

pub(crate) fn active_workloads(conn: &Connection) -> StorageResult<Vec<WorkloadRecord>> {
    // Non-terminal = every state a live daemon can still act on (QUEUED,
    // STARTING, RUNNING, STOPPING, DRAINING).
    let mut stmt = conn.prepare(
        "SELECT id, mode, state, priority, reservation_bytes, cpu_slots, enforcement,
                memory_max_bytes, cpu_max_cores, pids_max, queue_reason,
                cancel_requested, root_exited, exit_code, last_error_code
         FROM workloads
         WHERE state IN ('QUEUED', 'STARTING', 'RUNNING', 'STOPPING', 'DRAINING')
         ORDER BY created_at, id",
    )?;
    let rows = stmt
        .query_map([], workload_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// QUEUED entries ordered priority (0 first) -> created_at -> id, matching the
/// `workloads_queue` index (spec §4 queue snapshot).
pub(crate) fn queue_snapshot(conn: &Connection) -> StorageResult<Vec<QueuedWorkload>> {
    let mut stmt = conn.prepare(
        "SELECT w.id,
                (SELECT r.id FROM requests r WHERE r.workload_id = w.id LIMIT 1) AS request_id,
                w.priority, w.queue_reason, w.created_at
         FROM workloads w
         WHERE w.state = 'QUEUED'
         ORDER BY w.priority ASC, w.created_at ASC, w.id ASC",
    )?;
    let rows = stmt
        .query_map([], |row| {
            let reason_str: Option<String> = row.get("queue_reason")?;
            let request_id_str: Option<String> = row.get("request_id")?;
            Ok((
                row.get::<_, String>("id")?,
                request_id_str,
                row.get::<_, i64>("priority")?,
                reason_str,
                row.get::<_, String>("created_at")?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    rows.into_iter()
        .map(
            |(id_str, request_id_str, priority, reason_str, created_at)| {
                let queue_reason = match &reason_str {
                    None => None,
                    Some(s) => Some(queue_reason_from_str(s).ok_or_else(|| {
                        rusqlite::Error::FromSqlConversionFailure(
                            3,
                            Type::Text,
                            Box::new(StorageError::corrupt(format!("bad queue_reason {s:?}"))),
                        )
                    })?),
                };
                Ok(QueuedWorkload {
                    workload_id: WorkloadId::parse(&id_str).map_err(|_| {
                        StorageError::corrupt(format!("bad workload id {id_str:?}"))
                    })?,
                    request_id: match &request_id_str {
                        None => None,
                        Some(s) => {
                            Some(RequestId::parse(s).map_err(|_| {
                                StorageError::corrupt(format!("bad request id {s:?}"))
                            })?)
                        }
                    },
                    priority: Priority(
                        u8::try_from(priority).map_err(|_| {
                            StorageError::corrupt(format!("bad priority {priority}"))
                        })?,
                    ),
                    queue_reason,
                    created_at,
                })
            },
        )
        .collect()
}

pub(crate) fn session(conn: &Connection, id: &SessionId) -> StorageResult<Option<SessionRecord>> {
    Ok(conn
        .query_row(
            "SELECT id, workload_id, initial_cols, initial_rows, journal_relative_path,
                journal_limit_bytes, journal_bytes, last_seq, replay_status, pinned, created_at
         FROM sessions WHERE id = ?1",
            [id.as_str()],
            session_row,
        )
        .optional()?)
}

pub(crate) fn sessions(conn: &Connection) -> StorageResult<Vec<SessionRecord>> {
    let mut stmt = conn.prepare(
        "SELECT id, workload_id, initial_cols, initial_rows, journal_relative_path,
                journal_limit_bytes, journal_bytes, last_seq, replay_status, pinned, created_at
         FROM sessions ORDER BY created_at, id",
    )?;
    let rows = stmt
        .query_map([], session_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

// -- scheduled commands ------------------------------------------------------

/// 열 순서는 `SELECT id, session_id, command, fire_at_ms, status, attempts,
/// created_at_ms, fired_at_ms, reason_code`다(ops의 클레임/조회와 동일).
pub(crate) fn scheduled_command_row(row: &Row) -> rusqlite::Result<ScheduledCommand> {
    let id: String = row.get(0)?;
    let session_id: String = row.get(1)?;
    let status: String = row.get(4)?;
    let fire_at_ms: i64 = row.get(3)?;
    let attempts: i64 = row.get(5)?;
    let created_at_ms: i64 = row.get(6)?;
    Ok(ScheduledCommand {
        schedule_id: ScheduleId::parse(&id).map_err(from_sql_invalid_id)?,
        session_id: SessionId::parse(&session_id).map_err(from_sql_invalid_id)?,
        command: row.get(2)?,
        fire_at_ms: u64::try_from(fire_at_ms).map_err(|_| bad_shape("fire_at_ms"))?,
        status: scheduled_status_from_str(&status).ok_or_else(|| bad_shape("scheduled status"))?,
        attempts: u32::try_from(attempts).map_err(|_| bad_shape("attempts"))?,
        created_at_ms: u64::try_from(created_at_ms).map_err(|_| bad_shape("created_at_ms"))?,
        fired_at_ms: row
            .get::<_, Option<i64>>(7)?
            .map(u64::try_from)
            .transpose()
            .map_err(|_| bad_shape("fired_at_ms"))?,
        reason_code: row.get(8)?,
    })
}

/// 진행 중인 예약을 실행 시각이 가까운 순으로, 그다음 완료된 예약을 최근
/// 순으로 최대 `limit`건. 프레임 바이트 예산 잘라내기는 데몬 디스패치 몫이다.
pub(crate) fn list_scheduled_commands(
    conn: &Connection,
    session_id: Option<&SessionId>,
    limit: i64,
    cursor: Option<&ScheduledCommandCursor>,
) -> StorageResult<Vec<ScheduledCommand>> {
    let mut stmt = conn.prepare(
        "SELECT id, session_id, command, fire_at_ms, status, attempts, created_at_ms, fired_at_ms, reason_code
         FROM scheduled_commands
         WHERE (?1 IS NULL OR session_id = ?1)
           AND (?3 IS NULL
             OR (?3 = 1 AND (
                  (status IN ('pending', 'firing') AND
                    (fire_at_ms > ?4 OR (fire_at_ms = ?4 AND id > ?5)))
                  OR status NOT IN ('pending', 'firing')))
             OR (?3 = 0 AND status NOT IN ('pending', 'firing') AND
                  (COALESCE(fired_at_ms, fire_at_ms) < ?4 OR
                    (COALESCE(fired_at_ms, fire_at_ms) = ?4 AND id > ?5))))
         ORDER BY CASE WHEN status IN ('pending', 'firing') THEN 0 ELSE 1 END,
                  CASE WHEN status IN ('pending', 'firing') THEN fire_at_ms END ASC,
                  CASE WHEN status NOT IN ('pending', 'firing') THEN COALESCE(fired_at_ms, fire_at_ms) END DESC,
                  id
         LIMIT ?2",
    )?;
    let rows = stmt
        .query_map(
            params![
                session_id.map(|s| s.as_str()),
                limit,
                cursor.map(|c| c.active),
                cursor.map(|c| c.time_ms),
                cursor.map(|c| c.schedule_id.as_str()),
            ],
            scheduled_command_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 저장된 규칙 전부(살아 있는 것 먼저, 그다음 만든 순서). 정의 JSON을
/// 읽지 못하는 행(미래 버전이 쓴 새 조건 종류 등)은 건너뛴다 — 한 행 때문에
/// 목록 전체가 죽지 않게. 그 행은 지우지 않고 남겨 둔다.
pub(crate) fn list_automation_rules(conn: &Connection) -> StorageResult<Vec<AutomationRule>> {
    let mut stmt = conn.prepare(
        "SELECT id, spec_json, status, created_at_ms, updated_at_ms, ended_reason
         FROM automation_rules
         ORDER BY CASE status WHEN 'ended' THEN 1 ELSE 0 END, created_at_ms, id",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut rules = Vec::with_capacity(rows.len());
    for (id, spec_json, status, created, updated, ended_reason) in rows {
        let (Ok(rule_id), Ok(spec), Some(status), Ok(created_at_ms), Ok(updated_at_ms)) = (
            AutomationId::parse(&id),
            serde_json::from_str::<AutomationSpec>(&spec_json),
            automation_status_from_str(&status),
            u64::try_from(created),
            u64::try_from(updated),
        ) else {
            continue;
        };
        rules.push(AutomationRule {
            rule_id,
            spec,
            status,
            created_at_ms,
            updated_at_ms,
            ended_reason,
            targets: Vec::new(),
        });
    }
    Ok(rules)
}

/// Retention candidates (SOTA_GAP_REVIEW W1-2): journals whose workload is
/// terminal, not pinned, and not already deleted. Read-only join — the
/// daemon additionally skips sessions it still holds live.
pub(crate) fn terminal_unpinned_sessions(conn: &Connection) -> StorageResult<Vec<SessionRecord>> {
    let mut stmt = conn.prepare(
        "SELECT s.id, s.workload_id, s.initial_cols, s.initial_rows, s.journal_relative_path,
                s.journal_limit_bytes, s.journal_bytes, s.last_seq, s.replay_status, s.pinned, s.created_at
         FROM sessions s
         JOIN workloads w ON w.id = s.workload_id
         WHERE w.state IN ('SUCCEEDED','FAILED','CANCELLED','INTERRUPTED')
           AND s.pinned = 0
           AND s.replay_status != 'deleted'
         ORDER BY s.created_at, s.id",
    )?;
    let rows = stmt
        .query_map([], session_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 기록된 에이전트 세션 목록(spec `02-runner.md` §8).
///
/// 같은 (agent, agent_session_id)가 여러 워크로드에서 관찰됐으면 가장 최근
/// 것 하나만 돌려준다 — 목록은 "이어서 열 수 있는 대화" 단위지 관찰 이력이
/// 아니다. 동률은 id 내림차순으로 갈라 결과가 틱마다 흔들리지 않게 한다.
/// `active`는 스토리지가 알 수 없으므로 항상 false다 — 살아 있는 워크로드
/// 대조는 데몬이 채운다.
pub(crate) fn list_agent_sessions(
    conn: &Connection,
    limit: u32,
    cwd: Option<&str>,
    workload_id: Option<&WorkloadId>,
    pty_session_id: Option<&SessionId>,
) -> StorageResult<Vec<AgentSessionRecord>> {
    let mut stmt = conn.prepare(
        "SELECT id, workload_id, pty_session_id, agent, agent_session_id, cwd,
                title, program, source, first_seen_at, last_seen_at, ended_at, end_reason
         FROM agent_sessions
         WHERE (?1 IS NULL OR cwd = ?1)
           AND ((?2 IS NULL AND ?3 IS NULL) OR workload_id = ?2 OR pty_session_id = ?3)
         ORDER BY last_seen_at DESC, id DESC",
    )?;
    let mut rows = stmt.query(params![
        cwd,
        workload_id.map(WorkloadId::as_str),
        pty_session_id.map(SessionId::as_str)
    ])?;
    // 최신순으로 각 대화의 첫 관찰만 취한다. 중복을 제외한 뒤 한도에
    // 도달하면 더 오래된 이력은 읽지 않는다.
    let mut seen = std::collections::HashSet::new();
    let mut records = Vec::new();
    while records.len() < limit as usize {
        let Some(row) = rows.next()? else { break };
        let key = (row.get::<_, String>(3)?, row.get::<_, String>(4)?);
        if seen.insert(key) {
            records.push(agent_session_row(row)?);
        }
    }
    Ok(records)
}

/// `agent_sessions` 행 → 계약 레코드. 열 순서는 위 SELECT와 같다.
pub(crate) fn agent_session_row(row: &Row) -> rusqlite::Result<AgentSessionRecord> {
    let workload_id: String = row.get(1)?;
    let pty_session_id: Option<String> = row.get(2)?;
    let source: String = row.get(8)?;
    Ok(AgentSessionRecord {
        id: row.get(0)?,
        workload_id: WorkloadId::parse(&workload_id).map_err(from_sql_invalid_id)?,
        pty_session_id: pty_session_id
            .as_deref()
            .map(SessionId::parse)
            .transpose()
            .map_err(from_sql_invalid_id)?,
        agent: row.get(3)?,
        agent_session_id: row.get(4)?,
        cwd: row.get(5)?,
        title: row.get(6)?,
        program: row.get(7)?,
        source: AgentSessionSource::parse(&source).ok_or_else(|| bad_shape("source"))?,
        first_seen_at: row.get(9)?,
        last_seen_at: row.get(10)?,
        ended_at: row.get(11)?,
        end_reason: row.get(12)?,
        // 살아 있는 워크로드 대조는 데몬의 몫이다.
        active: false,
    })
}

fn session_row(row: &Row) -> rusqlite::Result<SessionRecord> {
    let id: String = row.get(0)?;
    let workload_id: String = row.get(1)?;
    let cols: i64 = row.get(2)?;
    let rows_: i64 = row.get(3)?;
    Ok(SessionRecord {
        id: SessionId::parse(&id).map_err(from_sql_invalid_id)?,
        workload_id: WorkloadId::parse(&workload_id).map_err(from_sql_invalid_id)?,
        initial_cols: u16::try_from(cols).map_err(|_| bad_shape("initial_cols"))?,
        initial_rows: u16::try_from(rows_).map_err(|_| bad_shape("initial_rows"))?,
        journal_relative_path: row.get(4)?,
        journal_limit_bytes: positive_u64(row.get(5)?, "journal_limit_bytes")?,
        journal_bytes: non_negative_u64(row.get(6)?, "journal_bytes")?,
        last_seq: non_negative_u64(row.get(7)?, "last_seq")?,
        replay_status: row.get(8)?,
        pinned: row.get::<_, i64>(9)? != 0,
        created_at: row.get(10)?,
    })
}

fn workload_row(row: &Row) -> rusqlite::Result<WorkloadRecord> {
    let id: String = row.get(0)?;
    let mode: String = row.get(1)?;
    let state: String = row.get(2)?;
    let priority: i64 = row.get(3)?;
    let reservation: i64 = row.get(4)?;
    let cpu_slots: i64 = row.get(5)?;
    let enforcement: String = row.get(6)?;
    let queue_reason: Option<String> = row.get(10)?;
    let exit_code: Option<i64> = row.get(13)?;

    Ok(WorkloadRecord {
        id: WorkloadId::parse(&id).map_err(from_sql_invalid_id)?,
        mode: launch_mode_from_str(&mode).ok_or_else(|| bad_shape("mode"))?,
        state: workload_state_from_str(&state).ok_or_else(|| bad_shape("state"))?,
        priority: Priority(u8::try_from(priority).map_err(|_| bad_shape("priority"))?),
        reservation_bytes: U64String::new(reservation as u64)
            .map_err(|_| bad_shape("reservation_bytes"))?,
        cpu_slots: u32::try_from(cpu_slots).map_err(|_| bad_shape("cpu_slots"))?,
        enforcement: enforcement_from_str(&enforcement).ok_or_else(|| bad_shape("enforcement"))?,
        memory_max_bytes: row
            .get::<_, Option<i64>>(7)?
            .map(|v| U64String::new(v as u64).map_err(|_| bad_shape("memory_max_bytes")))
            .transpose()?,
        cpu_max_cores: row.get(8)?,
        pids_max: row
            .get::<_, Option<i64>>(9)?
            .map(|v| u32::try_from(v).map_err(|_| bad_shape("pids_max")))
            .transpose()?,
        queue_reason: match queue_reason.as_deref() {
            None => None,
            Some(s) => Some(queue_reason_from_str(s).ok_or_else(|| bad_shape("queue_reason"))?),
        },
        cancel_requested: row.get::<_, i64>(11)? != 0,
        root_exited: row.get::<_, i64>(12)? != 0,
        exit_code: exit_code
            .map(|v| i32::try_from(v).map_err(|_| bad_shape("exit_code")))
            .transpose()?,
        last_error_code: row.get(14)?,
    })
}

fn from_sql_invalid_id(e: term_contracts::ids::IdParseError) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, Type::Text, Box::new(e))
}

fn bad_shape(column: &'static str) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        0,
        Type::Text,
        Box::new(StorageError::corrupt(format!(
            "column {column} holds an unexpected value"
        ))),
    )
}

fn positive_u64(v: i64, column: &'static str) -> rusqlite::Result<u64> {
    if v > 0 {
        Ok(v as u64)
    } else {
        Err(bad_shape(column))
    }
}

fn non_negative_u64(v: i64, column: &'static str) -> rusqlite::Result<u64> {
    if v >= 0 {
        Ok(v as u64)
    } else {
        Err(bad_shape(column))
    }
}

/// PRAGMA journal_mode on the given connection (test/diagnostic accessor).
pub(crate) fn journal_mode(conn: &Connection) -> StorageResult<String> {
    Ok(conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))?)
}

pub(crate) fn list_automation_history(
    conn: &Connection,
    limit: usize,
) -> StorageResult<Vec<AutomationChangedPayload>> {
    let mut stmt =
        conn.prepare("SELECT event_json FROM automation_history ORDER BY id DESC LIMIT ?1")?;
    let rows = stmt.query_map(params![limit as i64], |row| row.get::<_, String>(0))?;
    let mut events = Vec::new();
    for row in rows {
        if let Ok(event) = serde_json::from_str(&row?) {
            events.push(event);
        }
    }
    Ok(events)
}
