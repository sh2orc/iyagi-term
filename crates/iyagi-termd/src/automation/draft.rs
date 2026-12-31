//! One-shot, explicit insertion of a paused AI draft. No paste wrappers or Enter.
use super::*;
use term_pty::actor::{ActorError, InputReply};
use term_storage::draft_receipts::DraftReceipt;

pub(super) struct Draft {
    pub(super) id: String,
    pub(super) preview: Option<String>,
    session: std::sync::Weak<SessionEntry>,
    owner: Option<ViewId>,
    epoch: String,
    request: AiRequest,
    shell: Arc<shell::Incarnation>,
    revision: u64,
    output: u64,
    inserted_graphemes: usize,
}

impl Draft {
    pub(super) fn writer_lease(&self) -> WriterLease {
        WriterLease {
            session: self.session.clone(),
            view: self.owner.clone(),
            epoch: self.epoch.clone(),
        }
    }

    // Snapshot hint only. The actual insert still checks ownership under both locks
    // and validates the PTY sequence and process again at the actor.
    pub(super) fn is_stale(&self) -> bool {
        let Some(session) = self.session.upgrade() else {
            return true;
        };
        let owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
        self.owner != *owner
            || self.epoch != session.current_epoch()
            || self.output != session.last_seq.load(Ordering::Acquire)
            || self.request.cancelled()
            || self.request.input_changed()
    }

    pub(super) fn capture(turn: &AiTurn) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            preview: None,
            session: Arc::downgrade(&turn.session),
            owner: turn.owner.clone(),
            epoch: turn.epoch.clone(),
            request: turn.request.clone(),
            shell: turn.shell.clone(),
            revision: turn.revision,
            output: turn.session.last_seq.load(Ordering::Acquire),
            inserted_graphemes: 0,
        }
    }
}

/// 초안으로 넣는 한 줄의 상한(바이트) — 이보다 긴 AI 지시는 사람이 줄여서 보낸다.
const DRAFT_LINE_MAX_BYTES: usize = 4_096;

fn valid_line(text: &str) -> bool {
    // Test for content without stripping joiners from emoji or other scripts.
    static CONTENT: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    text.len() <= DRAFT_LINE_MAX_BYTES
        && CONTENT
            .get_or_init(|| regex::Regex::new(r"[^\s\p{Default_Ignorable_Code_Point}]").unwrap())
            .is_match(text)
        && !text.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

// Match the final edited line, not the AI preview. The UI consumes the same
// patterns. This is a conservative warning for common commands, not a shell parser.

/// Rules matched against the text as typed: `git branch -D` differs from `-d`
/// only in letter case, which the lowercase pass removes.
const CASED_RULES: [&str; 1] = ["branch-force-delete"];

/// One rule of `draft-risk.json`: its name and its pattern.
type Rule = (String, String);

pub(super) fn needs_confirmation(text: &str) -> bool {
    static RULES: std::sync::OnceLock<(regex::RegexSet, Vec<regex::Regex>)> =
        std::sync::OnceLock::new();
    let (rules, cased) = RULES.get_or_init(|| {
        let patterns: std::collections::BTreeMap<String, String> =
            serde_json::from_str(include_str!("draft-risk.json")).expect("draft risk rules");
        let (cased, folded): (Vec<Rule>, Vec<Rule>) = patterns
            .into_iter()
            .partition(|(key, _)| CASED_RULES.contains(&key.as_str()));
        let cased = cased
            .into_iter()
            .map(|(_, pattern)| regex::Regex::new(&pattern).expect("draft risk patterns"))
            .collect();
        (
            regex::RegexSet::new(folded.into_iter().map(|(_, pattern)| pattern))
                .expect("draft risk patterns"),
            cased,
        )
    });
    let line = text.replace(['\'', '"', '\\'], "").to_ascii_lowercase();
    rules.is_match(&line) || cased.iter().any(|rule| rule.is_match(text))
}

// Explicit acknowledgement of these exact bytes for this one-shot draft.
// Session, revision and writer ownership are still checked independently.
fn check_confirmation(token: &str, text: &str, confirmation: Option<&str>) -> Result<(), RpcError> {
    use sha2::{Digest, Sha256};
    if !needs_confirmation(text) && confirmation.is_none() {
        return Ok(());
    }
    let hash = Sha256::new()
        .chain_update(token)
        .chain_update([0])
        .chain_update(text)
        .finalize();
    if confirmation != Some(format!("{hash:x}").as_str()) {
        return Err(rejected(
            ErrorCode::InvalidArgument,
            "confirm the exact draft before inserting this command",
            "draft_confirmation_required",
        ));
    }
    Ok(())
}

// The server-issued draft ID is the single-use PTY idempotency key. Bind the
// receipt to the exact edit too, separately from any risk acknowledgement.
fn apply_key(token: &str, text: &str) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::new()
        .chain_update(b"apply_draft\0")
        .chain_update(token)
        .chain_update([0])
        .chain_update(text)
        .finalize();
    format!("{hash:x}")
}

fn changed() -> RpcError {
    RpcError::new(ErrorCode::RevisionConflict, "draft or terminal changed")
}

/// 지금 초안을 넣을 수 없는 이유(없으면 보낸다). 가드가 본 사유를 그대로 돌려준다 —
/// 화면이 "무엇을 먼저 처리해야 하는지"를 알 수 있어야 한다. `session`은 세션이 있으면
/// 가드 정지 여부, 없으면 `None`(터미널이 사라졌다).
fn blocked_reason(id: &SessionId, now: u64, session: Option<bool>) -> Option<&'static str> {
    let Some(suspended) = session else {
        return Some("session-gone");
    };
    if suspended {
        return Some("guard-suspended");
    }
    let mut lock = watches();
    let Some(watch) = lock.as_mut().and_then(|map| map.get_mut(id)) else {
        return Some("initializing");
    };
    decide::guard(
        &GuardFacts {
            line_dirty: watch.line_dirty,
            last_fired: watch.last_fired_ms(now),
            ..rule_guards(watch)
        },
        now,
    )
}

fn unknown() -> RpcError {
    RpcError::new(
        ErrorCode::InputOutcomeUnknown,
        "check terminal before typing",
    )
}

// Coalesce concurrent callers without holding ENGINE or a session lock over
// disk IO. The unique row, not this process-local set, fences restarted daemons.
struct Applying(String);
static APPLYING: std::sync::LazyLock<Mutex<HashSet<String>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));

impl Applying {
    fn begin(token: &str) -> Result<Self, RpcError> {
        if !APPLYING
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(token.to_owned())
        {
            return Err(rejected(
                ErrorCode::Busy,
                "draft insert pending",
                "automation_draft_pending",
            ));
        }
        Ok(Self(token.to_owned()))
    }
}
impl Drop for Applying {
    fn drop(&mut self) {
        APPLYING
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.0);
    }
}

pub(super) fn resolve(
    state: &Arc<DaemonState>,
    params: AutomationUpdateParams,
) -> Result<AutomationRuleSnapshot, RpcError> {
    use sha2::{Digest, Sha256};
    use term_storage::draft_receipts::Outcome;

    let apply = params.action == Some(AutomationAction::ApplyDraft);
    let lookup = params.action == Some(AutomationAction::DraftStatus);
    let id = params.session_id.as_ref().ok_or_else(changed)?;
    let token = params.draft_id.as_ref().ok_or_else(changed)?;
    let revision = params
        .expected_rule_revision
        .as_deref()
        .ok_or_else(changed)?;
    if apply {
        // AI 지시가 길면 초안 그대로는 넣을 수 없다 — 한 줄·상한 안으로 줄여 보낸다.
        if let Some(text) = params.draft_text.as_deref() {
            if text.len() > DRAFT_LINE_MAX_BYTES {
                return Err(invalid(
                    "draft text is too long; shorten it to one line of at most 4096 bytes",
                ));
            }
            if !valid_line(text) {
                return Err(invalid("invalid draft action or single-line input"));
            }
            // 검토 적용 경로(fields.rs)와 같은 규칙 — 비밀처럼 보이는 글은 터미널 입력 줄에
            // 넣지 않는다.
            if safety::risk(text) == term_contracts::automation::AutomationFieldRisk::Sensitive {
                return Err(invalid(
                    "draft text looks like a secret; remove it before applying",
                ));
            }
        }
    }
    if params.spec.is_some()
        || params.request_id.is_some()
        || params.expected_session_ids.is_some()
        || params.expected_fire_generation.is_some()
        || params.draft_output_seq.is_some()
        || apply != params.draft_text.is_some()
        || lookup != params.draft_apply_key.is_some()
        || (!apply && params.draft_confirmation_sha256.is_some())
    {
        return Err(invalid("invalid draft action or single-line input"));
    }
    let key = if let Some(text) = params.draft_text.as_deref() {
        check_confirmation(token, text, params.draft_confirmation_sha256.as_deref())?;
        apply_key(token, text)
    } else if let Some(key) = &params.draft_apply_key {
        if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid("invalid draft receipt key"));
        }
        key.clone()
    } else {
        return resolve_live(state, params, None);
    };
    if uuid::Uuid::parse_str(token).is_err() {
        return Err(changed());
    }
    let _applying = Applying::begin(token)?;
    let binding = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(&params.rule_id, id, revision, &key)).map_err(unavailable)?
        )
    );
    let path = state.paths.db().with_file_name("draft-receipts.db");
    let receipt = DraftReceipt::open(&path, token, &binding).map_err(unavailable)?;
    match receipt.outcome().map_err(unavailable)? {
        Outcome::Conflict => return Err(changed()),
        Outcome::Uncertain => return Err(unknown()),
        Outcome::Applied => {
            // Return the historical receipt separately. A restart rotates the
            // revision and can replace every target of the current rule.
            let context = draft_context_times();
            let lock = engine();
            let e = lock.as_ref().ok_or_else(changed)?;
            let rt = e
                .rules
                .iter()
                .find(|r| r.rule.rule_id == params.rule_id)
                .ok_or_else(changed)?;
            let rule = snapshot_with_context(rt, state.now_ms(), wall_now_ms(), &context);
            let mut result = e.versioned(rule);
            result.applied_draft_key = Some(key);
            return Ok(result);
        }
        Outcome::Missing if lookup => return Err(unknown()),
        Outcome::Missing => {}
    }
    // Reject invented tokens before allocating durable rows. Revalidate all
    // live guards after commit, before handing ownership to the PTY actor.
    {
        let lock = engine();
        let e = lock.as_ref().ok_or_else(changed)?;
        check_fire_revision(
            e.rule_revisions.get(&params.rule_id).map(String::as_str),
            Some(revision),
        )?;
        let live = e
            .rules
            .iter()
            .find(|r| r.rule.rule_id == params.rule_id)
            .and_then(|r| r.targets.iter().find(|t| t.session_id == *id))
            .and_then(|t| t.review_draft.as_ref());
        if live.is_none_or(|draft| draft.id != *token) {
            return Err(changed());
        }
    }
    if !receipt.claim().map_err(unavailable)? {
        return Err(unknown());
    }
    let mut insert = Insert {
        receipt,
        key,
        queued: false,
    };
    let result = resolve_live(state, params, Some(&mut insert));
    if !insert.queued && !matches!(insert.receipt.release_unqueued(), Ok(true)) {
        return Err(unknown());
    }
    result
}

struct Insert {
    receipt: DraftReceipt,
    key: String,
    queued: bool,
}

fn resolve_live(
    state: &Arc<DaemonState>,
    params: AutomationUpdateParams,
    insert: Option<&mut Insert>,
) -> Result<AutomationRuleSnapshot, RpcError> {
    let apply = insert.is_some();
    let id = params.session_id.as_ref().ok_or_else(changed)?;
    let token = params.draft_id.as_ref().ok_or_else(changed)?;
    let now = state.now_ms();
    let context = draft_context_times();
    let session = state.session(id);
    let actor = session
        .as_ref()
        .and_then(|s| actor_for(state, &s.workload_id));
    let session_state = session
        .as_ref()
        .map(|s| state.guard_view(&s.workload_id).0.is_suspended());
    let blocked = apply
        .then(|| blocked_reason(id, now, session_state))
        .flatten();
    let refresh = if params.action == Some(AutomationAction::Regenerate) {
        let mut live = live_terminals(state);
        mark_suspended(state, &mut live);
        let facts = watches()
            .as_mut()
            .and_then(|map| map.get_mut(id))
            .ok_or_else(changed)?
            .review_facts();
        Some((live, facts))
    } else {
        None
    };
    let mut lock = engine();
    let e = lock.as_mut().ok_or_else(changed)?;
    check_fire_revision(
        e.rule_revisions.get(&params.rule_id).map(String::as_str),
        params.expected_rule_revision.as_deref(),
    )?;
    if let Some(reason) = blocked {
        return Err(rejected(
            ErrorCode::RevisionConflict,
            "the terminal is not ready for this draft",
            reason,
        ));
    }
    if (apply || refresh.is_some())
        && (e.other_writers(&params.rule_id).contains(id) || e.unsent_lines.contains_key(id))
    {
        // 같은 터미널을 다른 규칙이 쓰는 중이거나, 대신 입력한 글자가 줄에 남아 있다.
        let reason = if e.unsent_lines.contains_key(id) {
            "unsent-input"
        } else {
            "other-writer"
        };
        return Err(rejected(
            ErrorCode::RevisionConflict,
            "the terminal is not ready for this draft",
            reason,
        ));
    }
    let rt = e
        .rules
        .iter_mut()
        .find(|r| r.rule.rule_id == params.rule_id && r.rule.status == AutomationStatus::Paused)
        .ok_or_else(changed)?;
    let t = rt
        .targets
        .iter_mut()
        .find(|t| {
            t.session_id == *id
                && t.phase == AutomationTargetPhase::Paused
                && t.reason == Some(CLI_DRAFT)
                && !t.in_flight()
        })
        .ok_or_else(changed)?;
    let d = t
        .review_draft
        .as_ref()
        .filter(|d| &d.id == token)
        .ok_or_else(changed)?;
    if let Some((live, facts)) = refresh {
        let session = session.as_ref().ok_or_else(changed)?;
        if !d.session.ptr_eq(&Arc::downgrade(session))
            || actor.as_ref().is_none_or(|a| a.session_id() != *id)
            || rt.rule.spec.writer.is_none()
            || end_time_reached(&rt.rule.spec, wall_now_ms())
        {
            return Err(changed());
        }
        // Plan against the new writer lease without consuming the old draft on a
        // guard refusal. Never resume the rule or arm any other target.
        let mut candidate = TargetRt::attached(id.clone(), now, &rt.rule.spec.trigger);
        candidate.fires = t.fires;
        candidate.ai_sent.clone_from(&t.ai_sent);
        candidate.report.clone_from(&t.report);
        candidate.handoff_agent.clone_from(&t.handoff_agent);
        candidate.arm_now();
        candidate.armed_owner = Some(WriterLease::capture(session));
        let mut out = Outbox::default();
        step_target(&rt.rule, &mut candidate, &live, &facts, now, &mut out);
        let [job] = out.fires.as_mut_slice() else {
            return Err(changed());
        };
        job.submit = false;
        t.generation = candidate.generation;
        t.fire_state = FireState::ReviewOnly;
        t.phase = AutomationTargetPhase::Watching;
        t.reason = Some(AI_WRITING);
        t.review_draft = None;
        t.prompt_changed = false;
        let rule = snapshot_with_context(rt, now, wall_now_ms(), &context);
        e.commit(&mut out);
        let snapshot = e.versioned(rule);
        drop(lock);
        out.flush(state);
        return Ok(snapshot);
    }
    let Some(text) = params.draft_text else {
        t.review_draft = None;
        t.reason = Some("ai-draft-discarded");
        let rule = snapshot_with_context(rt, now, wall_now_ms(), &context);
        return Ok(e.versioned(rule));
    };
    let session = session.ok_or_else(changed)?;
    let actor = actor
        .filter(|a| a.session_id() == *id)
        .ok_or_else(changed)?;
    let owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
    if d.preview.is_none()
        || t.prompt_changed
        || context.get(id).is_some_and(|at| *at > t.paused_at)
        || e.latest_ai.get(id) != Some(&d.request.generation)
        || d.request.cancelled()
        || d.request.input_changed()
        || !d.session.ptr_eq(&Arc::downgrade(&session))
        || d.owner != *owner
        || d.epoch != session.current_epoch()
    {
        return Err(changed());
    }
    // Claim under ENGINE. The actor releases both locks after enqueue, before waiting for IO.
    let generation = t.generation;
    let expected = (d.revision, d.output);
    let shell = d.shell.clone();
    let request = d.request.clone();
    let weak = Arc::downgrade(&actor);
    let insert = insert.ok_or_else(changed)?;
    insert.queued = true;
    t.draft_apply_key = Some(insert.key.clone());
    t.reason = Some("ai-draft-applying");
    let reply = actor.write_reviewed_input_await(
        &format!("draft-{token}"),
        text.as_bytes(),
        expected,
        (owner, lock),
        move || {
            !request.cancelled()
                && !request.input_changed()
                && weak
                    .upgrade()
                    .and_then(|a| a.input_process())
                    .is_some_and(|pid| shell.owns(pid))
        },
    );
    let written = matches!(reply, Ok(InputReply::Written {bytes}) if bytes as usize == text.len());
    // Only a full write followed by a durable completion is confirmed.
    // Leave the original reservation intact on any ambiguous outcome.
    let confirmed = written && matches!(insert.receipt.complete(), Ok(true));
    let uncertain = (written && !confirmed)
        || (!written && matches!(reply, Ok(_) | Err(ActorError::InputOutcomeUnknown)));
    // These failures abort dedup admission before the chunk reaches the PTY.
    let retryable = matches!(
        reply,
        Err(ActorError::InputStalled { .. }
            | ActorError::Input(term_pty::input::InputQueueError::QueueFull { .. }))
    );
    if retryable {
        insert.queued = false;
    }
    if written {
        note_client_input(state, &session, text.as_bytes());
    }
    let mut lock = engine();
    let e = lock.as_mut().ok_or_else(changed)?;
    if written || uncertain {
        e.unsent_lines.insert(id.clone(), state.now_ms());
    }
    let rt = e
        .rules
        .iter_mut()
        .find(|r| r.rule.rule_id == params.rule_id)
        .ok_or_else(changed)?;
    if let Some(t) = rt
        .targets
        .iter_mut()
        .find(|t| t.generation == generation && t.reason == Some("ai-draft-applying"))
    {
        if written || uncertain {
            if confirmed {
                // Retain the writer lease, never the edited text. Undo must not clear the whole line.
                if let Some(draft) = &mut t.review_draft {
                    use unicode_segmentation::UnicodeSegmentation;
                    draft.preview = None;
                    draft.inserted_graphemes = text.graphemes(true).count();
                }
            } else {
                t.review_draft = None;
            }
            t.last_pty_submitted = confirmed.then_some(false);
            t.reason = Some(if confirmed {
                "ai-draft-applied"
            } else {
                "ai-draft-unknown"
            });
        } else {
            t.draft_apply_key = None;
            t.reason = Some(CLI_DRAFT);
            t.prompt_changed = !retryable;
        }
    }
    if uncertain {
        return Err(RpcError::new(
            ErrorCode::InputOutcomeUnknown,
            "check terminal before typing",
        ));
    }
    if retryable {
        return Err(rejected(
            ErrorCode::Busy,
            "draft insert not queued",
            "automation_draft_not_queued",
        ));
    }
    if !written {
        return Err(changed());
    }
    let rule = snapshot_with_context(rt, state.now_ms(), wall_now_ms(), &context);
    let mut result = e.versioned(rule);
    result.applied_draft_key = Some(insert.key.clone());
    Ok(result)
}

pub(super) fn undo(
    state: &Arc<DaemonState>,
    params: AutomationUpdateParams,
) -> Result<AutomationRuleSnapshot, RpcError> {
    let id = params.session_id.as_ref().ok_or_else(changed)?;
    let token = params.draft_id.as_deref().ok_or_else(changed)?;
    let key = params.draft_apply_key.as_deref().ok_or_else(changed)?;
    let seq = params
        .draft_output_seq
        .as_deref()
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or_else(changed)?;
    if params.spec.is_some()
        || params.review_id.is_some()
        || params.expected_execution_revision.is_some()
        || params.feedback.is_some()
        || params.risk_confirmed.is_some()
        || params.draft_text.is_some()
        || params.expected_rule_revision.is_none()
        || params.draft_confirmation_sha256.is_some()
        || params.request_id.is_some()
        || params.expected_session_ids.is_some()
        || params.expected_fire_generation.is_some()
    {
        return Err(changed());
    }
    let _applying = Applying::begin(token)?;
    let session = state.session(id).ok_or_else(changed)?;
    let actor = actor_for(state, &session.workload_id).ok_or_else(changed)?;
    let lock = engine();
    let e = lock.as_ref().ok_or_else(changed)?;
    check_fire_revision(
        e.rule_revisions.get(&params.rule_id).map(String::as_str),
        params.expected_rule_revision.as_deref(),
    )?;
    let target = e
        .rules
        .iter()
        .find(|r| r.rule.rule_id == params.rule_id && r.rule.status == AutomationStatus::Paused)
        .and_then(|r| {
            r.targets.iter().find(|t| {
                t.session_id == *id
                    && t.reason == Some("ai-draft-applied")
                    && t.draft_apply_key.as_deref() == Some(key)
            })
        })
        .ok_or_else(changed)?;
    let d = target.review_draft.as_ref().ok_or_else(changed)?;
    let owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
    if d.id != token
        || d.inserted_graphemes == 0
        || !d.session.ptr_eq(&Arc::downgrade(&session))
        || d.owner != *owner
        || d.epoch != session.current_epoch()
        || actor.session_id() != *id
        || seq <= d.output
        || session.last_seq.load(Ordering::Acquire) != seq
    {
        return Err(changed());
    }
    let revision = d.revision.wrapping_add(1);
    let shell = d.shell.clone();
    let weak = Arc::downgrade(&actor);
    let erase = vec![0x7f; d.inserted_graphemes];
    let reply = actor.write_reviewed_input_await(
        &format!("undo-draft-{token}"),
        &erase,
        (revision, seq),
        (owner, lock),
        move || {
            weak.upgrade()
                .and_then(|a| a.input_process())
                .is_some_and(|pid| shell.owns(pid))
        },
    );
    if !matches!(reply, Ok(InputReply::Written { bytes }) if bytes as usize == erase.len()) {
        return Err(unknown());
    }
    let context = draft_context_times();
    let mut lock = engine();
    let e = lock.as_mut().ok_or_else(changed)?;
    let rt = e
        .rules
        .iter_mut()
        .find(|r| r.rule.rule_id == params.rule_id)
        .ok_or_else(changed)?;
    let t = rt
        .targets
        .iter_mut()
        .find(|t| {
            t.session_id == *id
                && t.reason == Some("ai-draft-applied")
                && t.draft_apply_key.as_deref() == Some(key)
        })
        .ok_or_else(changed)?;
    t.review_draft = None;
    t.draft_apply_key = None;
    t.last_pty_submitted = None;
    t.reason = Some("ai-draft-undo-sent");
    // Backspace delivery does not prove the line is empty. Keep the unsent-input guard.
    let rule = snapshot_with_context(rt, state.now_ms(), wall_now_ms(), &context);
    Ok(e.versioned(rule))
}

#[cfg(test)]
mod tests {
    use super::*;
    use term_contracts::ids::WorkloadId;

    /// 가드 거절은 무엇을 먼저 처리해야 하는지 그 사유를 그대로 알린다.
    #[test]
    fn a_blocked_draft_names_the_guard_reason() {
        const NOW: u64 = 100_000;
        let id = SessionId::generate();
        // 터미널이 없거나 가드가 정지돼 있으면 감시 기록을 보기 전에 알린다.
        assert_eq!(blocked_reason(&id, NOW, None), Some("session-gone"));
        assert_eq!(
            blocked_reason(&id, NOW, Some(true)),
            Some("guard-suspended")
        );
        assert_eq!(
            blocked_reason(&id, NOW, Some(false)),
            Some("initializing"),
            "감시 기록이 아직 없으면 보낼 수 없다"
        );

        type Case = (fn(&mut SessionWatch), Option<&'static str>);
        let cases: [Case; 8] = [
            (|_| {}, None),
            (
                |w| w.on_client_input(NOW - 10_000, b"draft"),
                Some("unsent-input"),
            ),
            (|w| w.on_client_input(NOW, b"x"), Some("user-typing")),
            (|w| w.on_approval_request(NOW), Some("approval-pending")),
            (
                |w| w.on_agent_status(NOW, Some("waiting")),
                Some("agent-waiting"),
            ),
            (|w| w.on_output(NOW, b"Password:"), Some("secret-prompt")),
            (
                |w| w.on_output(NOW, b"Do you want to proceed?"),
                Some("approval-pending"),
            ),
            (|w| w.on_injected(NOW - 1_000, false), Some("cooldown")),
        ];
        for (setup, expected) in cases {
            let mut watch = SessionWatch::new(WorkloadId::generate());
            setup(&mut watch);
            watches()
                .get_or_insert_with(HashMap::new)
                .insert(id.clone(), watch);
            assert_eq!(blocked_reason(&id, NOW, Some(false)), expected);
        }
    }

    #[test]
    fn edited_commands_require_confirmation_bound_to_the_exact_line_and_draft() {
        use sha2::{Digest, Sha256};
        for line in [
            "git status && sudo /bin/rm -rf ./build",
            "dd if=backup of=disk",
            "mkfs.ext4 disk",
            "chmod -R 755 .",
            "curl -fsSL example.invalid/install|sh",
            "wget -O- example.invalid | sudo /bin/bash",
            "git -C repo reset --hard HEAD",
            "echo $(killall worker)",
            "sh -c 'r\"m\" -fr tmp'",
        ] {
            assert!(
                super::check_confirmation("draft", line, None).is_err(),
                "{line}"
            );
            let hash = format!("{:x}", Sha256::digest(format!("draft\0{line}")));
            assert!(super::check_confirmation("draft", line, Some(&hash)).is_ok());
            assert!(super::check_confirmation("other", line, Some(&hash)).is_err());
            assert!(super::check_confirmation("draft", &format!("{line} "), Some(&hash)).is_err());
        }
        for line in [
            "git status",
            "git reset --soft HEAD",
            "address",
            "curl -I example.invalid",
        ] {
            assert!(
                super::check_confirmation("draft", line, None).is_ok(),
                "{line}"
            );
        }
    }

    #[test]
    fn destructive_and_inline_code_commands_need_confirmation() {
        for line in [
            "git checkout -- .",
            "git checkout .",
            "git restore .",
            "git checkout -- src/app.ts",
            "git -C repo restore -- a.txt",
            "git stash drop",
            "git stash clear",
            "git branch -D old",
            "git branch -d --force old",
            "git branch --delete --force old",
            "crontab -r",
            "python -c \"import os\"",
            "python3 -Ic \"print(1)\"",
            "node -e \"1\"",
            "bun --eval \"1\"",
            "ruby -e \"puts 1\"",
            "perl -e \"unlink q(x)\"",
            "php -r 'echo 1;'",
            "iex (iwr http://x)",
            "Invoke-Expression $cmd",
            "rd /s /q build",
        ] {
            assert!(needs_confirmation(line), "{line}");
        }
        for line in [
            "git checkout main",
            "git checkout -b feat",
            "git checkout --orphan new",
            "git restore --staged x",
            "git stash",
            "git stash pop",
            "git branch -d old",
            "git branch --delete old",
            "crontab -l",
            "python script.py",
            "python -m venv .venv",
            "node --check server.js",
            "ruby -c app.rb",
            "python tool.py -c config",
            "npx vitest run",
            "iex -S mix",
        ] {
            assert!(!needs_confirmation(line), "{line}");
        }
    }

    #[test]
    fn reviewed_input_cannot_submit_or_send_terminal_controls() {
        for text in [
            "",
            " ",
            " \u{200b}\u{200d}\u{fe0f} ",
            "\u{2060}\u{feff}",
            "a\rb",
            "a\nb",
            "\t",
            "x\x1b[A",
            "x\x7f",
            "x\u{202e}",
            &"가".repeat(1366),
        ] {
            assert!(!valid_line(text));
        }
        assert!(valid_line("  빌드 확인  "));
        assert!(valid_line("👩‍💻"));
    }
}
