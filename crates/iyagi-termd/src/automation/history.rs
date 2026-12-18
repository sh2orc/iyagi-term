//! The same sanitized event is stored, listed and broadcast. Never save the
//! one-use review credential, the writer prompt or the terminal context here.
use super::*;
use term_contracts::automation::{AutomationAudit, AutomationHistoryPage};

pub(super) fn proposal(rule: &AutomationRule, job: &FireJob) -> AutomationAudit {
    let trigger = if job.writer.as_ref().is_some_and(|ai| ai.forced) {
        "manual"
    } else {
        match rule.spec.trigger {
            AutomationTrigger::Every { .. } => "every",
            AutomationTrigger::Idle { .. } => "idle",
            AutomationTrigger::Output { .. } => "output",
            AutomationTrigger::AgentDone => "agent_done",
            AutomationTrigger::ManualContext => "manual",
        }
    };
    AutomationAudit {
        fields: None,
        safety: None,
        proposal_id: job.correlation_id.to_string(),
        submit: job.submit,
        trigger: trigger.into(),
        feedback: None,
        duplicate: None,
    }
}

// A rule can be deleted or its targets replaced between the PTY write and
// completion. The approved job still owns its original audit identity.
pub(super) fn link_result(
    job: &FireJob,
    result: Result<(), &'static str>,
    events: &mut Vec<AutomationChangedPayload>,
) {
    let Some(audit) = &job.audit else {
        // Unreviewed work has no proposal yet. Link its first outcome to
        // diagnostics without adding command text or a new history index.
        if let Some(event) = events
            .iter_mut()
            .find(|e| e.session_id.as_ref() == Some(&job.session_id) && e.audit.is_none())
        {
            event.event_id = Some(job.correlation_id.to_string());
        }
        return;
    };
    let mut recorded = false;
    for event in events
        .iter_mut()
        .filter(|e| e.session_id.as_ref() == Some(&job.session_id))
    {
        event.audit = Some(audit.clone());
        recorded |= matches!(
            event.change,
            AutomationChange::Fired | AutomationChange::Failed
        );
    }
    if recorded {
        return;
    }
    let (change, reason) = match result {
        Ok(()) => (AutomationChange::Fired, None),
        Err(DEFERRED) => (AutomationChange::Failed, Some("approval-interrupted")),
        Err(reason) => (AutomationChange::Failed, Some(reason)),
    };
    let mut event = AutomationChangedPayload {
        config_version: None,
        event_id: None,
        audit: Some(audit.clone()),
        rule_id: job.rule_id.clone(),
        change,
        session_id: Some(job.session_id.clone()),
        reason_code: reason.map(str::to_owned),
        name: None,
        text: Some(job.text.clone()),
        detail: None,
        at_ms: wall_now_ms(),
    };
    normalize(&mut event);
    events.push(event);
}

// Mask the entire field, including continuations and escaped quoted values.
// The prompt scrubber intentionally permits prose and short values. Audit
// storage is more conservative with assignments, CLI flags and auth headers.
pub(crate) fn sensitive(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let markers = [
        "password",
        "passwd",
        "passphrase",
        "token",
        "secret",
        "api_key",
        "api-key",
        "apikey",
        "access_key",
        "access-key",
        "private_key",
        "private-key",
        "secret_key",
        "secret-key",
        "credentials",
        "api key",
        "authorization",
        "cookie",
        "credential",
        "bearer",
        "basic",
        "비밀번호",
        "암호",
        "토큰",
        "api 키",
    ];
    markers.iter().any(|key| {
        lower.match_indices(key).any(|(at, _)| {
            let suffix = &lower[at + key.len()..];
            // Preserve the writer's sanitized authentication diagnostic.
            if *key == "api key" && suffix.trim_end() == " provided: ***" {
                return false;
            }
            let suffix = suffix.trim_start_matches(['"', '\'']);
            suffix.starts_with([':', '=', ' ', '\t', '\n', '\r'])
        })
    }) || value
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .filter(|word| word.len() >= 11)
        .any(|word| {
            writer::TOKEN_PREFIXES.iter().any(|(prefix, _)| {
                word.strip_prefix(prefix)
                    .is_some_and(|rest| rest.len() >= 8)
            })
        })
        || mask_secrets(value) != value
}

pub(super) fn normalize(event: &mut AutomationChangedPayload) {
    event
        .event_id
        .get_or_insert_with(|| uuid::Uuid::new_v4().to_string());
    let secret_prompt = event.reason_code.as_deref() == Some("secret-prompt");
    for value in [&mut event.name, &mut event.text, &mut event.detail]
        .into_iter()
        .flatten()
    {
        if secret_prompt || sensitive(value) {
            *value = "[redacted]".into();
        }
    }
    event.text = event.text.as_deref().map(clip_for_event);
    event.detail = event.detail.as_deref().map(clip_detail);
}

pub(super) fn page(
    events: &VecDeque<AutomationChangedPayload>,
    before: Option<&str>,
    pending_save: bool,
) -> Result<AutomationHistoryPage, RpcError> {
    let start = match before {
        None => 0,
        Some(id) => {
            events
                .iter()
                .position(|e| e.event_id.as_deref() == Some(id))
                .ok_or_else(|| invalid("history cursor expired"))?
                + 1
        }
    };
    let mut room = LIST_FRAME_BUDGET;
    let mut history = Vec::new();
    for event in events.iter().skip(start).take(100) {
        let Some(left) = room.checked_sub(json_len(event) + 1) else {
            break;
        };
        room = left;
        history.push(event.clone());
    }
    let next_before = if start + history.len() < events.len() {
        Some(
            history
                .last()
                .and_then(|e| e.event_id.clone())
                .ok_or_else(|| unavailable("history entry exceeds frame budget"))?,
        )
    } else {
        None
    };
    Ok(AutomationHistoryPage {
        history,
        next_before,
        pending_save,
    })
}

use term_contracts::automation::{
    AutomationHistoryManage, AutomationHistoryQuery, AutomationHistorySlice,
};

fn status(e: &AutomationChangedPayload) -> &str {
    use AutomationChange::*;
    match (e.change, e.reason_code.as_deref()) {
        (Paused, Some(AI_APPROVAL)) => "pending",
        (Updated, Some(code @ ("approved" | "rejected" | "undone"))) => code,
        (Updated, _) => "updated",
        (Paused, _) => "paused",
        (Failed, _) => "failed",
        (Fired, _) => "fired",
        (Held, _) => "held",
        (Created, _) => "created",
        (Deleted, _) => "deleted",
        (TargetDone, _) => "target_done",
        (Ended, _) => "ended",
    }
}

fn search_key(value: &str) -> String {
    // A prefix can end in final sigma (ς) where the full word uses σ.
    let lower = value.to_lowercase();
    if lower.contains('ς') {
        lower.replace('ς', "σ")
    } else {
        lower
    }
}

fn matches_query(e: &AutomationChangedPayload, q: &AutomationHistoryQuery, needle: &str) -> bool {
    let session = e.session_id.as_ref().map(SessionId::as_str);
    let proposal = e.audit.as_ref().map(|a| a.proposal_id.as_str());
    if q.rule_id
        .as_deref()
        .is_some_and(|id| id != e.rule_id.as_str())
        || q.session_id
            .as_deref()
            .is_some_and(|id| Some(id) != session)
        || q.proposal_id
            .as_deref()
            .is_some_and(|id| Some(id) != proposal)
        || q.status.as_deref().is_some_and(|s| s != status(e))
    {
        return false;
    }
    needle.is_empty()
        || [
            e.name.as_deref(),
            e.text.as_deref(),
            e.detail.as_deref(),
            Some(e.rule_id.as_str()),
            session,
            proposal,
            e.event_id.as_deref(),
            Some(status(e)),
            e.reason_code.as_deref(),
        ]
        .into_iter()
        .flatten()
        .any(|v| search_key(v).contains(needle))
}

fn query(
    events: &VecDeque<AutomationChangedPayload>,
    q: AutomationHistoryQuery,
    revision: String,
    days: u32,
) -> Result<AutomationHistorySlice, RpcError> {
    if q.revision.as_ref().is_some_and(|r| r != &revision) {
        return Err(invalid("history changed; reload before continuing"));
    }
    let search = q.search.as_deref().unwrap_or("").trim();
    if search.chars().count() > 200 {
        return Err(invalid("search too long"));
    }
    let needle = search_key(search);
    let mut filtered: Vec<_> = events
        .iter()
        .filter(|e| matches_query(e, &q, &needle))
        .collect();
    // Stable order for equal millisecond timestamps, including retries.
    filtered.sort_by_key(|e| std::cmp::Reverse(e.at_ms));
    if q.oldest_first.unwrap_or(false) {
        filtered.reverse();
    }
    let start = match q.before.as_deref() {
        None => 0,
        Some(id) => {
            filtered
                .iter()
                .position(|e| e.event_id.as_deref() == Some(id))
                .ok_or_else(|| invalid("history cursor expired"))?
                + 1
        }
    };
    let mut page = AutomationHistorySlice {
        history: Vec::new(),
        next_before: None,
        total: events.len() as u32,
        matched: filtered.len() as u32,
        pending_save: HISTORY_PENDING.load(Ordering::Acquire),
        retention_days: days,
        revision,
        catalog: Vec::new(),
        catalog_next: None,
    };
    let mut room = LIST_FRAME_BUDGET - 1024;
    // Names and IDs only. A pathological number of distinct targets may need
    // a second metadata frame, never a read of every command and diagnostic.
    if let Some(offset) = q.catalog_offset {
        let mut rules = HashSet::new();
        let mut targets = HashSet::new();
        for (idx, event) in events.iter().enumerate() {
            let rule = event.rule_id.as_str();
            let target = event.session_id.as_ref().map_or("", SessionId::as_str);
            let new_rule = rules.insert(rule);
            let new_target = !target.is_empty() && targets.insert(target);
            if idx < offset as usize || (!new_rule && !new_target) {
                continue;
            }
            let item = (
                if new_rule { rule.into() } else { String::new() },
                if new_rule {
                    event.name.clone().unwrap_or_default()
                } else {
                    String::new()
                },
                if new_target {
                    target.into()
                } else {
                    String::new()
                },
            );
            let cost = json_len(&item) + 1;
            if cost > room.saturating_sub(LIST_FRAME_BUDGET / 2) {
                if page.catalog.is_empty() {
                    return Err(unavailable("oversized history label"));
                }
                page.catalog_next = Some(idx as u32);
                break;
            }
            room -= cost;
            page.catalog.push(item);
        }
        if offset > 0 {
            return Ok(page);
        }
    }
    for event in filtered.iter().skip(start).take(50) {
        let Some(left) = room.checked_sub(json_len(event) + 1) else {
            break;
        };
        room = left;
        page.history.push((*event).clone());
    }
    if start + page.history.len() < filtered.len() {
        page.next_before = Some(
            page.history
                .last()
                .and_then(|e| e.event_id.clone())
                .ok_or_else(|| unavailable("oversized history event"))?,
        );
    }
    Ok(page)
}

pub fn query_history(
    state: &Arc<DaemonState>,
    q: AutomationHistoryQuery,
) -> Result<AutomationHistorySlice, RpcError> {
    ensure_loaded(state)?;
    let (snapshot, revision, days) = {
        let guard = engine();
        let e = guard
            .as_ref()
            .ok_or_else(|| unavailable("history unavailable"))?;
        (
            Arc::clone(&e.history),
            e.history_revision.clone(),
            e.history_days,
        )
    };
    query(&snapshot, q, revision, days)
}

pub(super) fn cutoff(days: u32) -> u64 {
    if days == 0 {
        0
    } else {
        wall_now_ms().saturating_sub(u64::from(days) * 86_400_000)
    }
}

pub fn manage_history(
    state: &Arc<DaemonState>,
    action: AutomationHistoryManage,
) -> Result<usize, RpcError> {
    ensure_loaded(state)?;
    if !action.confirm || action.revision.is_empty() {
        return Err(invalid("confirmation required"));
    }
    let days = match (action.action.as_str(), action.days) {
        ("clear", None) => None,
        ("retention", Some(days @ 0..=3650)) => Some(days),
        _ => return Err(invalid("invalid history operation")),
    };
    prune(state, Some(&action.revision), days)
}

// Serialize with outbox writes. Never lose events created while SQLite is
// committing and never let a pending retry repopulate a cleared archive.
fn prune(
    state: &Arc<DaemonState>,
    expected: Option<&str>,
    days: Option<u32>,
) -> Result<usize, RpcError> {
    let _writer = PERSIST_WRITER.lock().unwrap_or_else(|p| p.into_inner());
    let clear = expected.is_some() && days.is_none();
    let (boundary, ids) = {
        let guard = engine();
        let e = guard
            .as_ref()
            .ok_or_else(|| unavailable("history unavailable"))?;
        if expected.is_some_and(|r| r != e.history_revision) {
            return Err(invalid("history changed; confirm again"));
        }
        if !HISTORY_QUEUE
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty()
        {
            return Err(unavailable("history writes pending"));
        }
        let boundary = cutoff(days.unwrap_or(e.history_days));
        let ids: HashSet<_> = e
            .history
            .iter()
            .filter(|item| clear || item.at_ms < boundary)
            .filter_map(|item| item.event_id.clone())
            .collect();
        if expected.is_none() && ids.is_empty() {
            return Ok(0);
        }
        (boundary, ids)
    };
    let removed = state
        .storage
        .manage_automation_history(days, boundary, clear)
        .map_err(unavailable)?;
    if clear {
        state.ledger.clear_proposal_labels();
    }
    let mut guard = engine();
    let e = guard
        .as_mut()
        .ok_or_else(|| unavailable("history unavailable"))?;
    if let Some(days) = days {
        e.history_days = days;
    }
    if removed > 0 || clear {
        for rule in &mut e.rules {
            for target in rule.targets.iter_mut().chain(&mut rule.parked) {
                target.duplicate_until = 0;
                if clear {
                    target.ai_sent.clear();
                    target.report = None;
                }
            }
        }
    }
    Arc::make_mut(&mut e.history)
        .retain(|item| !item.event_id.as_ref().is_some_and(|id| ids.contains(id)));
    e.history_revision = uuid::Uuid::new_v4().to_string();
    Ok(removed)
}

pub(super) fn expire(state: &Arc<DaemonState>, now: u64) {
    {
        let mut guard = engine();
        let Some(e) = guard.as_mut() else { return };
        if e.history_days == 0 || now < e.next_history_sweep {
            return;
        }
        e.next_history_sweep = now.saturating_add(60_000);
    }
    if prune(state, None, None).is_err() {
        state.automation_monitor.storage_error(now, "prune");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(text: &str) -> AutomationChangedPayload {
        AutomationChangedPayload {
            config_version: None,
            event_id: None,
            audit: None,
            rule_id: AutomationId::generate(),
            change: AutomationChange::Fired,
            session_id: None,
            reason_code: None,
            name: None,
            text: Some(text.into()),
            detail: None,
            at_ms: 10,
        }
    }

    #[test]
    fn masks_before_truncating_or_broadcasting() {
        for raw in [
            "curl --token abc",
            "password=abc",
            "Authorization: Bearer abc",
            "postgres://a:p@localhost/db",
            "API_KEY=abc",
            "echo sk-shortvalue",
            "Incorrect API key provided: live-value",
            "curl --access-key abc",
            "-----BEGIN PRIVATE KEY-----\nabc",
        ] {
            let mut e = event(&format!("{} {raw}", "a".repeat(limits::EVENT_TEXT_MAX)));
            e.name = Some(raw.into());
            e.detail = Some(raw.into());
            normalize(&mut e);
            for field in [e.name, e.text, e.detail] {
                assert_eq!(field.as_deref(), Some("[redacted]"));
            }
        }
        let mut safe = event("run the tests");
        normalize(&mut safe);
        assert_eq!(safe.text.as_deref(), Some("run the tests"));
    }

    #[test]
    fn cursor_handles_equal_times_and_new_entries_across_frame_boundaries() {
        let mut events: VecDeque<_> = (0..120)
            .map(|_| {
                let mut e = event(&"x".repeat(4000));
                normalize(&mut e);
                e
            })
            .collect();
        let original: Vec<_> = events.iter().cloned().collect();
        let first = page(&events, None, false).unwrap();
        assert!(first.history.len() < 100);
        let mut seen = first.history;
        let mut next = first.next_before;
        let mut new = event("just added");
        normalize(&mut new);
        events.push_front(new);
        while let Some(id) = next {
            let response = page(&events, Some(&id), false).unwrap();
            assert!(json_len(&response) < term_contracts::rpc::MAX_FRAME_BYTES);
            seen.extend(response.history);
            next = response.next_before;
        }
        assert_eq!(seen, original);
        assert!(page(&events, Some("expired"), false).is_err());
    }

    #[test]
    fn rule_prefix_search_matches_sigma_inside_a_word_with_status_filter() {
        let mut fired = event("build");
        fired.name = Some("ΔΟΣΗ".into());
        normalize(&mut fired);
        let mut failed = fired.clone();
        failed.change = AutomationChange::Failed;
        failed.event_id = None;
        normalize(&mut failed);
        let events = VecDeque::from([fired.clone(), failed]);
        for prefix in [" ΔΟΣ ", "δοσ", "δος"] {
            let q = AutomationHistoryQuery {
                search: Some(prefix.into()),
                status: Some("fired".into()),
                ..Default::default()
            };
            let page = query(&events, q, "a".into(), 30).unwrap();
            assert_eq!(page.matched, 1, "prefix {prefix:?}");
            assert_eq!(page.history, [fired.clone()]);
        }
    }

    #[test]
    fn search_and_catalog_are_bounded_and_do_not_search_masked_values() {
        let events: VecDeque<_> = (0..1000)
            .map(|i| {
                let mut e = event(if i == 999 { "password=hidden" } else { "Hello" });
                e.session_id = Some(SessionId::generate());
                e.name = Some("한글 이름".repeat(8));
                e.at_ms = 1000 - i;
                normalize(&mut e);
                e
            })
            .collect();
        let mut q = AutomationHistoryQuery {
            catalog_offset: Some(0),
            oldest_first: Some(true),
            search: Some("HELLO".into()),
            ..Default::default()
        };
        let first = query(&events, q.clone(), "a".into(), 30).unwrap();
        assert_eq!(
            (first.total, first.matched, first.history.len()),
            (1000, 999, 50)
        );
        assert_eq!(first.history[0].at_ms, 2);
        assert!(json_len(&first) < term_contracts::rpc::MAX_FRAME_BYTES);
        let mut count = first.catalog.len();
        let mut more = first.catalog_next;
        while more.is_some() {
            q.catalog_offset = more;
            let part = query(&events, q.clone(), "a".into(), 30).unwrap();
            assert!(part.history.is_empty());
            count += part.catalog.len();
            more = part.catalog_next;
        }
        assert_eq!(count, 1000);
        q.catalog_offset = None;
        q.before = first.next_before;
        let second = query(&events, q.clone(), "a".into(), 30).unwrap();
        assert_eq!(second.history[0].at_ms, 52);
        q.before = None;
        q.search = Some("hidden".into());
        assert_eq!(
            query(&events, q.clone(), "a".into(), 30).unwrap().matched,
            0
        );
        q.revision = Some("stale".into());
        assert!(query(&events, q, "a".into(), 30).is_err());
    }
}
