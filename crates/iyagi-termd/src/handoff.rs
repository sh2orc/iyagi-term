//! Read an explicit snapshot of one terminal. Only the small initial excerpt
//! crosses IPC. The receiving CLI can read older ranges directly from the
//! retained journal without creating another plaintext archive.
pub(crate) mod brief;

use std::path::Path;
use std::sync::atomic::Ordering;

use serde::Deserialize;
use serde_json::{json, Value};
use term_contracts::{error::ErrorCode, ids::SessionId, RpcError, U64String};
use term_pty::journal::{JournalReader, HEADER_LEN};

use crate::automation::{mask_secrets, screen_digest, Stripper};
use crate::state::DaemonState;

const PAGE_RECORDS: u64 = 128;

fn unavailable() -> RpcError {
    RpcError::new(
        ErrorCode::ReplayUnavailable,
        "journal range is no longer available",
    )
}

/// Endpoints are inclusive. Segments are visited newest first so a request
/// for the tail does not scan older segments. Decode in chronological order
/// with one stripper so a split escape or UTF-8 character survives rotation.
pub fn read_page(path: &Path, from: u64, through: u64) -> Result<String, RpcError> {
    if from == 0 || through < from || through - from >= PAGE_RECORDS {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "expected 1 to 128 consecutive journal records",
        ));
    }
    let mut pages = Vec::new();
    let mut end = through;
    for file in term_pty::segments::journal_files(path).into_iter().rev() {
        let read = |first, last, count| {
            JournalReader::scan_window(&file, HEADER_LEN as u64, first, last, count)
                .map_err(|_| unavailable())
        };
        let header = read(1, u64::MAX, 1)?;
        let Some((record, _)) = header.first() else {
            continue;
        };
        if record.seq > end {
            continue;
        }
        let start = from.max(record.seq);
        let batch = read(start, end, (end - start + 1) as usize)?;
        if batch.first().map(|(r, _)| r.seq) != Some(start)
            || batch.last().map(|(r, _)| r.seq) != Some(end)
        {
            return Err(unavailable());
        }
        pages.push(batch);
        if start == from {
            break;
        }
        end = start - 1;
    }
    if pages
        .last()
        .and_then(|page| page.first())
        .map(|(record, _)| record.seq)
        != Some(from)
    {
        return Err(unavailable());
    }
    let mut text = String::new();
    let mut stripper = Stripper::default();
    for (record, _) in pages.into_iter().rev().flatten() {
        if let Some(bytes) = record.output_bytes() {
            stripper.feed(bytes, &mut text);
        }
    }
    Ok(mask_secrets(&text))
}

#[derive(Deserialize)]
struct Params {
    session_id: SessionId,
    after_seq: U64String,
    summary_for: Option<Preview>,
}

/// The second read must never send output that arrived after the user previewed the log.
#[derive(Deserialize)]
struct Preview {
    first_seq: U64String,
    last_seq: U64String,
    source_pid: Option<u32>,
    cwd: Option<String>,
    language: brief::Language,
}

impl Preview {
    fn retained(&self, first: u64, through: u64) -> bool {
        self.first_seq.get() == first && (first..=through).contains(&self.last_seq.get())
    }
}

pub(crate) fn reader_argv(state: &DaemonState, id: &SessionId) -> Result<Value, RpcError> {
    let program = std::env::current_exe().map_err(|_| unavailable())?;
    let root = std::path::absolute(state.paths.root()).map_err(|_| unavailable())?;
    Ok(json!([
        program,
        "--data-dir",
        root,
        "handoff-history",
        "--session",
        id
    ]))
}

pub(crate) fn prepare(state: &DaemonState, params: Value) -> Result<Value, RpcError> {
    let params: Params = serde_json::from_value(params)
        .map_err(|_| RpcError::new(ErrorCode::InvalidArgument, "invalid handoff parameters"))?;
    let session = state.session(&params.session_id).ok_or_else(unavailable)?;
    let through = session.last_seq.load(Ordering::Acquire);
    let writer = session
        .journal_inner
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(writer) = writer {
        writer.lock().unwrap_or_else(|e| e.into_inner()).flush_now();
    }
    let head = session.journal_segments.snapshot();
    let first = head.first_seq.max(params.after_seq.get() + 1);
    if first > through {
        return Err(unavailable());
    }
    let preview = params.summary_for.filter(|p| p.retained(first, through));
    let through = preview.as_ref().map_or(through, |p| p.last_seq.get());
    let from = first.max(through.saturating_sub(PAGE_RECORDS - 1));
    // The delivery pump already indexes the live journal. Read its bounded
    // windows from the nearest checkpoint, including across segment rotation.
    let mut next = from;
    let mut text = String::new();
    let mut stripper = Stripper::default();
    while next <= through {
        let records = crate::sessions::read_journal_range(
            &session.journal_path,
            &head,
            next,
            through,
            &session.journal_offsets,
        )
        .map_err(|_| unavailable())?;
        if records.first().map(|r| r.seq) != Some(next) {
            return Err(unavailable());
        }
        for record in records {
            next = record.seq + 1;
            if let Some(bytes) = record.output_bytes() {
                stripper.feed(bytes, &mut text);
            }
        }
    }
    let page = mask_secrets(&text);
    let mut tail = page.len().saturating_sub(48 * 1024);
    while !page.is_char_boundary(tail) {
        tail += 1;
    }
    let source = || {
        let pid = if session.actor_finalized.load(Ordering::Acquire) {
            None
        } else {
            state
                .workload_entry(&session.workload_id)
                .and_then(|entry| entry.lock().ok()?.agent.as_ref().map(|agent| agent.pid))
        };
        (pid, pid.and_then(term_platform::proc_scan::process_cwd))
    };
    let (pid, cwd) = source();
    let recent = screen_digest(&page[tail..], 3500);
    let brief = if let Some(p) = preview.filter(|p| p.source_pid == pid && p.cwd == cwd) {
        let note = brief::generate(state, p.language, &recent, None);
        // The source may have exited, moved or lost its retained range during the call.
        if source() != (pid, p.cwd) || session.journal_segments.snapshot().first_seq > first {
            return Err(unavailable());
        }
        note
    } else {
        None
    };
    let children = pid.and_then(process_children);
    Ok(json!({
        "recent": recent,
        "brief": brief,
        "summary_available": crate::automation::writer::configured(state),
        "first_seq": first.to_string(),
        "last_seq": through.to_string(),
        "source_pid": pid,
        "cwd": cwd,
        "children": children,
        "reader_argv": reader_argv(state, &params.session_id)?,
    }))
}

pub(crate) fn process_children(pid: u32) -> Option<Vec<String>> {
    let mut trees = term_platform::proc_scan::scan_process_trees(&[pid]);
    let tree = trees.remove(&pid).filter(|tree| !tree.is_empty())?;
    Some(
        tree.iter()
            .filter(|p| p.pid != pid)
            .take(32)
            .map(|p| {
                let name: String = p
                    .name
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(80)
                    .collect();
                format!("{name} (PID {})", p.pid)
            })
            .collect::<Vec<_>>(),
    )
}

/// Confirm the actual Claude executable's billing route in this working
/// directory. Never submit a task or log the account response.
pub(crate) fn check_claude_login(
    request: &term_contracts::launch::LaunchRequest,
    cwd: &Path,
) -> Result<(), RpcError> {
    let invalid = || {
        RpcError::new(
            ErrorCode::CapabilityUnavailable,
            "Claude subscription login could not be confirmed",
        )
        .with_details(json!({"reason_code": "handoff_subscription_required"}))
    };
    let prefix = if Path::new(&request.program)
        .file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("node"))
    {
        request.argv.get(..1).ok_or_else(invalid)?
    } else {
        &[]
    };
    if !request.env_overrides.is_empty()
        || crate::agent_watch::detect_agent_in_command(&request.program, prefix) != Some("claude")
    {
        return Err(invalid());
    }
    let mut args: Vec<&str> = prefix.iter().map(String::as_str).collect();
    args.extend(["auth", "status", "--json"]);
    let account = crate::agent_runtime::installation::capture_stdout_at(
        &request.program,
        &args,
        8192,
        std::time::Duration::from_secs(4),
        Some(cwd),
    )
    .ok()
    .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    if account.is_some_and(|a| {
        a["loggedIn"] == true
            && a["authMethod"] == "claude.ai"
            && a["apiProvider"] == "firstParty"
            && a["apiKeySource"].is_null()
            && matches!(
                a["subscriptionType"].as_str(),
                Some("pro" | "max" | "team" | "enterprise" | "ultra")
            )
    }) {
        return Ok(());
    }
    Err(invalid())
}

#[cfg(test)]
mod tests {
    use super::*;
    use term_pty::journal::JournalWriter;

    #[test]
    fn summary_stays_within_the_preview_even_if_new_output_arrives() {
        let preview: Preview = serde_json::from_value(json!({
            "first_seq": "7", "last_seq": "28", "source_pid": 42,
            "cwd": "/work", "language": "ko"
        }))
        .unwrap();
        assert!(preview.retained(7, 35));
        assert!(!preview.retained(8, 35));
        assert!(!preview.retained(7, 27));
        let plain: Params = serde_json::from_value(json!({
            "session_id": SessionId::generate(), "after_seq": "0"
        }))
        .unwrap();
        assert!(plain.summary_for.is_none());
    }

    #[test]
    fn reads_only_the_requested_records_and_decodes_split_utf8_and_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("example.mtj");
        let mut writer = JournalWriter::open(&path, uuid::Uuid::new_v4()).unwrap();
        writer.append_resize(80, 24).unwrap();
        writer.append_output(b"earlier output").unwrap();
        writer.append_output(b"\x1b[3").unwrap();
        writer.append_output(b"1m\xed").unwrap();
        writer.append_output(b"\x95\x9c\x1b[0m").unwrap();
        writer.append_output(b"later output").unwrap();
        writer.flush_now().unwrap();
        assert_eq!(read_page(&path, 3, 5).unwrap(), "한");
        assert!(read_page(&path, 6, 7).is_err());
        assert!(read_page(&path, 1, 129).is_err());
    }
}
