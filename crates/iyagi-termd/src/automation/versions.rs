//! An unpublished rule has no scheduler entry. Publication commits the immutable
//! snapshot and the executable spec together before replacing the runtime.
pub(super) mod rollout;
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use term_contracts::automation::{
    AutomationAiSetParams, AutomationPolicy, AutomationPublication, AutomationThreshold,
    AutomationVersionAction as Action, AutomationVersionRequest, AutomationVersionStage as Stage,
    AutomationVersions,
};

const KEEP: usize = 20;
// Serializes book transitions with edits made through the original rule API.
static CHANGES: Mutex<()> = Mutex::new(());
pub(super) fn changes() -> MutexGuard<'static, ()> {
    CHANGES.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Serialize, Deserialize)]
struct Draft {
    spec: AutomationSpec,
    base: String,
    stage: Stage,
    approved_at_ms: Option<u64>,
    rollback_from: Option<u32>,
}

#[derive(Serialize, Deserialize)]
struct Snapshot {
    meta: AutomationPublication,
    spec: AutomationSpec,
}

#[derive(Default, Serialize, Deserialize)]
struct Book {
    token: String,
    #[serde(default)]
    active_version: Option<u32>,
    #[serde(default)]
    rollout: Option<term_contracts::automation::AutomationRollout>,
    #[serde(default)]
    last_operation: Option<String>,
    draft: Option<Draft>,
    history: Vec<Snapshot>,
}

fn conflict() -> RpcError {
    rejected(
        ErrorCode::RequestConflict,
        "reload automation versions",
        "version_conflict",
    )
}

fn issue(reason: &str) -> RpcError {
    rejected(
        ErrorCode::InvalidArgument,
        "invalid automation version",
        reason,
    )
}

fn sensitive(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Object(map) => map.values().any(sensitive),
        serde_json::Value::Array(items) => items.iter().any(sensitive),
        serde_json::Value::String(text) => history::sensitive(text) || text.contains("[redacted]"),
        _ => false,
    }
}

// Reject detected secrets before any draft, comparison or snapshot is stored.
// Credentials remain in the connection store, never in the version book.
fn safe(spec: &AutomationSpec) -> Result<(), RpcError> {
    if json_len(spec) > 20_000 || spec.steps.is_some() || !spec.text.is_empty() {
        return Err(issue("version_rule"));
    }
    let config = spec
        .writer
        .as_ref()
        .and_then(|w| w.policy.as_ref())
        .ok_or_else(|| issue("version_provider"))?;
    if config.safety.is_some_and(|p| !p.valid()) {
        return Err(issue("version_safety"));
    }
    if sensitive(&serde_json::to_value(spec).map_err(unavailable)?)
        || config
            .fallback
            .as_ref()
            .is_some_and(|f| f.base_url.contains(['@', '?', '#']))
        || config.base_url.contains(['@', '?', '#'])
    {
        return Err(issue("version_sensitive"));
    }
    Ok(())
}

fn validate(spec: &AutomationSpec, live: &[Live]) -> Result<(), RpcError> {
    safe(spec)?;
    if spec.protected != Some(true) {
        return Err(issue("version_protection"));
    }
    spec.validate().map_err(|_| issue("version_rule"))?;
    check_end_time(spec, wall_now_ms()).map_err(|_| issue("version_rule"))?;
    check_targets(spec, live).map_err(|_| issue("version_target"))?;
    let p = spec.writer.as_ref().unwrap().policy.as_ref().unwrap();
    if p.timeout_secs.is_some_and(|n| !(1..=120).contains(&n)) {
        return Err(issue("version_provider"));
    }
    let primary = validate_provider(&p.base_url, &p.model)?;
    if let Some(f) = &p.fallback {
        let fallback = validate_provider(&f.base_url, &f.model)?;
        if fallback == primary && f.model == p.model {
            return Err(issue("version_provider"));
        }
    }
    Ok(())
}

fn validate_provider(base_url: &str, model: &str) -> Result<reqwest::Url, RpcError> {
    AutomationAiSetParams {
        base_url: base_url.to_owned(),
        model: model.to_owned(),
        api_key: None,
        label: None,
        mode: None,
    }
    .validate()
    .map_err(|_| issue("version_provider"))?;
    let url = reqwest::Url::parse(base_url).map_err(|_| issue("version_provider"))?;
    if !url.username().is_empty()
        || url.password().is_some()
        || writer::normalize_base_url(base_url).is_err()
    {
        return Err(issue("version_provider"));
    }
    Ok(url)
}

fn effective(state: &DaemonState, mut spec: AutomationSpec) -> Result<AutomationSpec, RpcError> {
    let writer = spec.writer.as_mut().ok_or_else(|| issue("version_rule"))?;
    if writer.policy.is_none() {
        let config = writer::get(state)?
            .config
            .ok_or_else(|| issue("version_provider"))?;
        writer.policy = Some(AutomationPolicy {
            base_url: config.base_url,
            model: config.model,
            threshold: AutomationThreshold::Risky,
            safety: None,
            timeout_secs: None,
            fallback: None,
        });
    }
    safe(&spec)?;
    Ok(spec)
}

fn fingerprint(current: &Option<AutomationSpec>) -> String {
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(current).expect("serializable spec"))
    )
}

fn revision(book: &Book, current: &Option<AutomationSpec>) -> String {
    format!("{}.{}", book.token, fingerprint(current))
}

fn view(
    book: Book,
    rule_id: Option<AutomationId>,
    current: Option<AutomationSpec>,
) -> AutomationVersions {
    AutomationVersions {
        active_version: book.active(),
        metrics: rollout::metrics(rule_id.as_ref(), &book.history),
        candidate_policy: book
            .rollout
            .as_ref()
            .and_then(|p| book.snapshot(p.candidate))
            .filter(|spec| safe(spec).is_ok())
            .and_then(|spec| spec.writer.as_ref()?.policy.clone()),
        rollout: book.rollout.clone(),
        revision: revision(&book, &current),
        stale: book
            .draft
            .as_ref()
            .is_some_and(|d| d.base != fingerprint(&current)),
        stage: book.draft.as_ref().map(|d| d.stage),
        rollback_from: book.draft.as_ref().and_then(|d| d.rollback_from),
        draft: book.draft.map(|d| d.spec),
        current,
        rule_id,
        history: book.history.into_iter().rev().map(|s| s.meta).collect(),
    }
}

fn advance(draft: &mut Draft, action: Action, now: u64) -> Result<(), RpcError> {
    draft.stage = match (draft.stage, action) {
        (Stage::Draft, Action::Validate) => Stage::Validated,
        (Stage::Validated, Action::Compare) => Stage::Compared,
        (Stage::Compared, Action::Approve) => {
            draft.approved_at_ms = Some(now);
            Stage::Approved
        }
        _ => return Err(conflict()),
    };
    Ok(())
}

pub(crate) fn request(
    state: &Arc<DaemonState>,
    req: AutomationVersionRequest,
) -> Result<AutomationVersions, RpcError> {
    ensure_loaded(state)?;
    let _changes = changes();
    let id = req.rule_id;
    let rule = if let Some(id) = &id {
        Some(
            engine()
                .as_ref()
                .and_then(|e| e.rules.iter().find(|r| r.rule.rule_id == *id))
                .map(|rt| rt.rule.clone())
                .ok_or_else(conflict)?,
        )
    } else {
        None
    };
    let current = rule
        .as_ref()
        .map(|r| effective(state, r.spec.clone()))
        .transpose()?;
    let mut book: Book = state
        .storage
        .automation_versions(id.as_ref())
        .map_err(unavailable)?
        .map(|text| serde_json::from_str(&text))
        .transpose()
        .map_err(unavailable)?
        .unwrap_or_default();
    if let Some(d) = &book.draft {
        safe(&d.spec)?;
    }
    if let Some(id) = &id {
        book.sync(id);
    }
    if req.action == Action::Read {
        return Ok(view(book, id, current));
    }
    if req.plan.is_some() != (req.action == Action::Canary)
        || req.spec.is_some() != (req.action == Action::Save)
        || req.version.is_some() != (req.action == Action::Rollback)
    {
        return Err(conflict());
    }
    let operation = matches!(
        req.action,
        Action::Canary | Action::Stop | Action::Promote | Action::Revert
    )
    .then(|| {
        format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(&req.revision, req.action, &req.plan))
                    .expect("serializable rollout")
            )
        )
    });
    if operation.is_some() && operation == book.last_operation {
        return Ok(view(book, id, current));
    }
    if req.revision.as_deref() != Some(&revision(&book, &current)) {
        return Err(conflict());
    }
    book.last_operation = operation;
    book.token = uuid::Uuid::new_v4().to_string();
    if matches!(req.action, Action::Stop | Action::Promote | Action::Revert) {
        if book.draft.is_some() {
            return Err(conflict());
        }
        return rollout::transition(state, book, rule.ok_or_else(conflict)?, req.action, false);
    }
    use term_contracts::automation::AutomationRolloutPhase as Phase;
    if book
        .rollout
        .as_ref()
        .is_some_and(|p| matches!(p.phase, Phase::Observing | Phase::Stopped))
    {
        return Err(issue("rollout_active"));
    }
    let base = fingerprint(&current);
    match req.action {
        Action::Save | Action::Rollback => {
            let mut spec = if let Some(version) = req.version {
                if book.draft.is_some() || book.active() == Some(version) {
                    return Err(conflict());
                }
                book.history
                    .iter()
                    .find(|s| s.meta.version == version)
                    .ok_or_else(conflict)?
                    .spec
                    .clone()
            } else {
                req.spec.ok_or_else(conflict)?
            };
            safe(&spec)?;
            if let Some(policy) = spec.writer.as_mut().and_then(|w| w.policy.as_mut()) {
                policy.model = policy.model.trim().into();
                if let Some(f) = &mut policy.fallback {
                    f.model = f.model.trim().into();
                    if let Ok(url) = writer::normalize_base_url(&f.base_url) {
                        f.base_url = url;
                    }
                }
                if let Ok(url) = writer::normalize_base_url(&policy.base_url) {
                    policy.base_url = url;
                }
            }
            book.draft = Some(Draft {
                spec,
                base,
                stage: Stage::Draft,
                approved_at_ms: None,
                rollback_from: req.version,
            });
        }
        Action::Discard => {
            book.draft.take().ok_or_else(conflict)?;
        }
        action => {
            let draft = book.draft.as_mut().ok_or_else(conflict)?;
            if draft.base != base {
                return Err(conflict());
            }
            let live = live_terminals(state);
            if !writer::configured(state) {
                return Err(issue("version_provider"));
            }
            validate(&draft.spec, &live)?;
            if matches!(action, Action::Publish | Action::Canary) {
                if draft.stage != Stage::Approved || draft.approved_at_ms.is_none() {
                    return Err(conflict());
                }
                let draft = book.draft.take().unwrap();
                if current.as_ref() == Some(&draft.spec)
                    && rule.as_ref().is_some_and(|r| managed(&r.spec))
                {
                    return Err(issue("version_unchanged"));
                }
                if book.history.is_empty() {
                    if let (Some(rule), Some(spec)) = (&rule, current) {
                        if spec.protected == Some(true) {
                            book.history.push(Snapshot {
                                spec,
                                meta: AutomationPublication {
                                    decision: None,
                                    version: 0,
                                    published_at_ms: rule.updated_at_ms,
                                    approved_at_ms: None,
                                    rollback_from: None,
                                },
                            });
                        }
                    }
                }
                let now = wall_now_ms();
                let version = book.history.last().map_or(1, |s| s.meta.version + 1);
                book.active_version = book.active();
                book.history.push(Snapshot {
                    spec: draft.spec.clone(),
                    meta: AutomationPublication {
                        decision: None,
                        version,
                        published_at_ms: now,
                        approved_at_ms: draft.approved_at_ms,
                        rollback_from: draft.rollback_from,
                    },
                });
                let spec = if let Some(plan) = req.plan {
                    let previous = rule.as_ref().ok_or_else(|| issue("rollout_scope"))?;
                    rollout::start(&mut book, previous, version, plan, &live)?;
                    previous.spec.clone()
                } else {
                    book.active_version = Some(version);
                    book.rollout = None;
                    draft.spec
                };
                if book.history.len() > KEEP {
                    let remove =
                        usize::from(book.active_version == Some(book.history[0].meta.version));
                    book.history.remove(remove);
                }
                let saved = publish(state, rule, spec, &book, &live, action)?;
                book.sync(&saved.rule_id);
                return Ok(view(book, Some(saved.rule_id), Some(saved.spec)));
            }
            advance(draft, action, wall_now_ms())?;
        }
    }
    state
        .storage
        .save_automation_versions(
            id.clone(),
            serde_json::to_string(&book).map_err(unavailable)?,
            None,
        )
        .map_err(unavailable)?;
    Ok(view(book, id, current))
}

pub(super) fn managed(spec: &AutomationSpec) -> bool {
    spec.writer.as_ref().is_some_and(|w| w.policy.is_some())
}

fn publish(
    state: &Arc<DaemonState>,
    before: Option<AutomationRule>,
    spec: AutomationSpec,
    book: &Book,
    live: &[Live],
    action: Action,
) -> Result<AutomationRule, RpcError> {
    let raw = serde_json::to_string(book).map_err(unavailable)?;
    let writer = PERSIST_WRITER.lock().unwrap_or_else(|p| p.into_inner());
    let now = wall_now_ms();
    let id = before.as_ref().map(|r| r.rule_id.clone());
    let mut rule = before.clone().unwrap_or_else(|| AutomationRule {
        rule_id: AutomationId::generate(),
        spec: spec.clone(),
        status: AutomationStatus::Paused,
        created_at_ms: now,
        updated_at_ms: now,
        ended_reason: None,
        targets: Vec::new(),
    });
    let emergency = matches!(action, Action::Stop | Action::Revert) && rule.spec == spec;
    rule.spec = spec;
    if !emergency {
        rule.updated_at_ms = now;
    }
    {
        let mut lock = engine();
        let e = lock.as_mut().ok_or_else(conflict)?;
        // 정의를 바꾸면 살아 있는 규칙 전체가 목록 한 프레임에 들어가야 한다 — 넘치는 정의를
        // 저장하면 목록 조회가 통째로 실패해 다른 규칙까지 멈춘다.
        let mono = state.now_ms();
        let context = draft_context_times();
        let candidate = match e.rules.iter().find(|rt| rt.rule.rule_id == rule.rule_id) {
            Some(rt) => {
                let mut snapshot = snapshot_with_context(rt, mono, now, &context);
                snapshot.spec = rule.spec.clone();
                snapshot.status = rule.status;
                snapshot
            }
            None => {
                let mut trial = RuleRt {
                    rule: rule.clone(),
                    targets: vec![],
                    parked: vec![],
                };
                sync_targets(&mut trial, live, mono, &mut Outbox::default());
                snapshot_with_context(&trial, mono, now, &context)
            }
        };
        if change_overflows_list_frame(e, mono, now, &context, (&rule.rule_id, candidate)) {
            return Err(rejected(
                ErrorCode::InvalidState,
                "the automation rules would not fit one list frame",
                "automation_rules_too_large",
            ));
        }
        if let Some(old) = &before {
            let rt = e
                .rules
                .iter()
                .find(|rt| rt.rule == *old)
                .ok_or_else(conflict)?;
            if action == Action::Promote
                && !e
                    .routes
                    .get(&old.rule_id)
                    .is_some_and(rollout::Route::running)
            {
                return Err(conflict());
            }
            if action == Action::Promote && !rollout::still_valid(e, rt, book) {
                return Err(issue("rollout_wait"));
            }
            if action == Action::Canary
                && book.rollout.as_ref().is_some_and(|p| {
                    rt.rule.status == AutomationStatus::Ended
                        || rt
                            .targets
                            .iter()
                            .filter(|t| t.phase != AutomationTargetPhase::Done)
                            .count()
                            <= p.plan.sessions.len()
                        || p.plan.sessions.iter().any(|id| {
                            !rt.targets.iter().any(|t| {
                                t.session_id == *id && t.phase != AutomationTargetPhase::Done
                            })
                        })
                })
            {
                return Err(issue("rollout_plan"));
            }
            if !emergency
                && (rt.targets.iter().chain(&rt.parked).any(|t| {
                    t.in_flight()
                        || t.handoff_claimed
                        || t.partial.is_some()
                        || (action != Action::Revert && (t.pending.is_some() || t.fire_now))
                }) || PERSIST_QUEUE
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .iter()
                    .any(|item| item.rule.rule_id == old.rule_id))
            {
                return Err(issue("version_busy"));
            }
            // Skip only this rule while SQLite commits. Never hold ENGINE over I/O.
            e.publishing = id.clone();
        } else if e.live_rules() >= limits::MAX_LIVE_RULES {
            return Err(too_many_rules());
        }
    }
    let saved =
        state
            .storage
            .save_automation_versions(id.clone(), raw, (!emergency).then(|| rule.clone()));
    let mut out = Outbox::default();
    {
        let mut lock = engine();
        let e = lock.as_mut().ok_or_else(conflict)?;
        e.publishing = None;
        if let Err(error) = saved {
            // Losing the durable stop must never re-arm an unsafe pilot. A
            // restart also stops any pilot whose stored state is observing.
            if action == Action::Stop {
                rollout::install(e, &rule.rule_id, book, action);
                return Err(rejected(
                    ErrorCode::DaemonUnavailable,
                    "rollout stopped in memory",
                    "rollout_stop_unsaved",
                ));
            }
            return Err(unavailable(error));
        }
        rollout::install(e, &rule.rule_id, book, action);
        // A context approval may never cross a publication or cohort change — 그 규칙만 새
        // 리비전으로 돌린다. 나머지 writer 규칙은 `create`처럼 `0`을 받는다: 리비전이 없으면
        // `request_id` 실행·검토 전환·초안 적용이 모두 거절되고, `0`이면 버전을 생략한 기존
        // 클라이언트의 `fire_now`가 그대로 통과한다.
        if rule.spec.writer.is_some() {
            let revision = if rule.spec.trigger == AutomationTrigger::ManualContext {
                uuid::Uuid::new_v4().to_string()
            } else {
                "0".to_string()
            };
            e.rule_revisions.insert(rule.rule_id.clone(), revision);
        }
        let change = if action != Action::Publish {
            // A cohort change must not reset terminal progress or arm another send.
            let rt = e
                .rules
                .iter_mut()
                .find(|r| r.rule.rule_id == rule.rule_id)
                .expect("reserved rule");
            if !emergency {
                rt.rule = rule.clone();
            }
            AutomationChange::Updated
        } else {
            let mut rt = RuleRt {
                rule: rule.clone(),
                targets: vec![],
                parked: vec![],
            };
            sync_targets(&mut rt, live, state.now_ms(), &mut out);
            if id.is_some() {
                let existing = e
                    .rules
                    .iter_mut()
                    .find(|r| r.rule.rule_id == rule.rule_id)
                    .expect("reserved rule");
                *existing = rt;
                e.drafted.retain(|_, (owner, _)| *owner != rule.rule_id);
                AutomationChange::Updated
            } else {
                e.rules.push(rt);
                AutomationChange::Created
            }
        };
        let reason = match action {
            Action::Canary => "rollout-started",
            Action::Stop => "rollout-stopped",
            Action::Revert => "rollout-reverted",
            Action::Promote => "rollout-promoted",
            _ => "version-published",
        };
        out.event(&rule, change, None, Some(reason), None);
        e.commit(&mut out);
        prune_memory(e);
    }
    drop(writer);
    // 버전 관리 경로로 만든 규칙도 같은 상한을 지킨다 — `create`만 정리하면 이 경로에서 끝난
    // 규칙이 끝없이 쌓인다.
    if state
        .storage
        .prune_ended_automation_rules(limits::KEEP_ENDED_RULES)
        .is_err()
    {
        state
            .automation_monitor
            .storage_error(state.now_ms(), "prune");
    }
    out.flush(state);
    Ok(rule)
}

pub(super) fn needs_confirmation(job: &FireJob) -> bool {
    if let Some(d) = job.audit.as_ref().and_then(|a| a.safety) {
        return safety::needs_confirmation(d);
    }
    let Some(policy) = job.writer.as_ref().and_then(|ai| ai.policy.as_ref()) else {
        return false;
    };
    confirmation_required(policy.threshold, &job.text, job.submit)
}

// Review signals, not a shell parser. Match whole words so ordinary text like
// "confirm changes" or "terraform plan" does not match the rm command.
pub(super) fn confirmation_required(
    threshold: AutomationThreshold,
    text: &str,
    submit: bool,
) -> bool {
    if threshold == AutomationThreshold::Always
        || threshold == AutomationThreshold::Submit && (submit || text.contains(['\r', '\n']))
        || text.contains('>')
    {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    let mut words = lower
        .split(|c: char| c.is_whitespace() || ";&|(`'\"".contains(c))
        .filter(|word| !word.is_empty())
        .peekable();
    while let Some(word) = words.next() {
        let next = words.peek().copied().unwrap_or_default();
        if matches!(
            (word, next),
            ("rm" | "remove-item" | "ri" | "deploy", _)
                | ("git", "push" | "clean" | "reset")
                | ("docker", "push")
                | ("vercel", "--prod")
                | ("kubectl", "apply" | "delete" | "replace")
                | ("terraform", "apply" | "destroy")
                | ("pulumi", "up")
                | ("helm", "upgrade" | "install")
                | ("drop" | "truncate", "table")
                | ("delete", "from")
        ) || word == "sed" && lower.contains("-i")
            || word == "perl" && lower.contains("-pi")
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thresholds_add_checks_without_losing_risky_command_review() {
        use AutomationThreshold::*;
        for tier in [Risky, Submit, Always] {
            for risky in [
                "git  PUSH origin",
                "sudo rm -rf dir",
                "kubectl\treplace -f manifest",
                "vercel --prod",
            ] {
                assert!(confirmation_required(tier, risky, false));
            }
        }
        assert!(!confirmation_required(
            Risky,
            "confirm terraform plan",
            true
        ));
        assert!(!confirmation_required(Submit, "git status", false));
        assert!(confirmation_required(Submit, "git status", true));
        assert!(confirmation_required(Submit, "first\nsecond", false));
        assert!(confirmation_required(Always, "git status", false));
    }

    fn spec() -> AutomationSpec {
        serde_json::from_value(serde_json::json!({
            "target":{"kind":"all"}, "trigger":{"kind":"agent_done"},
            "text":"","protected":true,"submit":false,"writer":{"goal":"Review changes",
              "policy":{"threshold":"always","base_url":"https://example.org/v1","model":"demo"}}
        }))
        .unwrap()
    }

    #[test]
    fn approval_is_ordered_and_bound_to_the_reviewed_settings() {
        let mut d = Draft {
            spec: spec(),
            base: String::new(),
            stage: Stage::Draft,
            approved_at_ms: None,
            rollback_from: Some(2),
        };
        assert!(advance(&mut d, Action::Approve, 1).is_err());
        advance(&mut d, Action::Validate, 1).unwrap();
        assert!(advance(&mut d, Action::Approve, 2).is_err());
        advance(&mut d, Action::Compare, 3).unwrap();
        advance(&mut d, Action::Approve, 4).unwrap();
        assert_eq!(d.approved_at_ms, Some(4));
        assert!(advance(&mut d, Action::Approve, 5).is_err());
        let mut changed = spec();
        changed.submit = true;
        assert_ne!(fingerprint(&Some(spec())), fingerprint(&Some(changed)));
    }

    #[test]
    fn rejects_equivalent_fallback_for_the_same_model() {
        for (url, model, duplicate) in [
            ("https://EXAMPLE.org/v1", "demo", true),
            ("https://example.org:443/v1", "demo", true),
            ("https://example.org/v1", "other", false),
            ("https://example.org/V1", "demo", false),
        ] {
            let mut s = spec();
            s.writer.as_mut().unwrap().policy.as_mut().unwrap().fallback =
                Some(term_contracts::automation::AutomationFallback {
                    base_url: url.into(),
                    model: model.into(),
                });
            let result = validate(&s, &[]);
            if duplicate {
                let err = result.unwrap_err();
                assert_eq!(err.details.unwrap()["reason_code"], "version_provider");
            } else {
                result.unwrap();
            }
        }
    }

    #[test]
    fn rejects_sensitive_inputs_and_unsafe_publications() {
        let mut s = spec();
        validate(&s, &[]).unwrap();
        s.writer.as_mut().unwrap().goal = "API_KEY=private".into();
        assert!(safe(&s).is_err());
        let mut s = spec();
        s.writer.as_mut().unwrap().policy.as_mut().unwrap().base_url =
            "https://user:pass@host/v1".into();
        assert!(safe(&s).is_err());
        let mut s = spec();
        s.protected = Some(false);
        assert!(validate(&s, &[]).is_err());
        let mut s = spec();
        s.writer.as_mut().unwrap().goal.clear();
        assert!(safe(&s).is_ok());
        assert!(validate(&s, &[]).is_err());
    }
}
