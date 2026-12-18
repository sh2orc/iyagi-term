//! Edit the one-use review, never the PTY. Only the ordinary guarded approval
//! path can consume the resulting draft and schedule a write.
use super::*;
use term_contracts::automation::{
    AutomationFieldAction as Action, AutomationFieldChoice as Choice,
    AutomationFieldDecision as Decision, AutomationFieldIssue as Issue,
    AutomationFieldReport as Report, AutomationFieldRequest as Request,
    AutomationFieldResult as Row, AutomationFieldRisk,
};

fn parts(text: &str) -> Vec<&str> {
    // Keep unusually long instructions intact instead of silently dropping lines.
    if text.split('\n').count() > 32 {
        vec![text]
    } else {
        text.split('\n').collect()
    }
}

fn check(text: &str, edit: bool, avoid: &[String]) -> Option<Issue> {
    if text.len() > limits::TEXT_MAX_BYTES {
        Some(Issue::Length)
    } else if text.chars().any(|c| {
        c.is_control() && (edit || c != '\n')
            || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    }) {
        Some(Issue::Format)
    } else if edit && text.trim().is_empty() {
        Some(Issue::Empty)
    } else if safety::risk(text) == AutomationFieldRisk::Sensitive {
        Some(Issue::Sensitive)
    } else if avoid.iter().any(|p| contains_ignore_ascii_case(text, p)) {
        Some(Issue::Trigger)
    } else {
        None
    }
}

// Match the original proposal to its last human verdict. Edits are misses for
// the proposed value. Apply/undo, retries and automatic sends add no evidence.
fn calibrate(events: &VecDeque<AutomationChangedPayload>, job: &FireJob, rows: &mut [Row]) {
    let lines = parts(&job.text);
    let mut verdicts = HashMap::new();
    for event in events.iter().filter(|e| {
        e.rule_id == job.rule_id
            && e.session_id.as_ref() == Some(&job.session_id)
            && e.config_version == job.config_version
    }) {
        let Some(a) = &event.audit else { continue };
        let id = &a.proposal_id;
        match (event.change, event.reason_code.as_deref()) {
            (AutomationChange::Updated, Some(reason @ ("approved" | "rejected"))) => {
                verdicts
                    .entry(id)
                    .or_insert((reason == "approved", a.fields.as_deref()));
            }
            (AutomationChange::Paused, Some(AI_APPROVAL)) if a.submit == job.submit => {
                let Some((approved, fields)) = verdicts.remove(id) else {
                    continue;
                };
                let Some(text) = event.text.as_deref() else {
                    continue;
                };
                for (i, value) in parts(text).into_iter().enumerate() {
                    if lines.get(i) != Some(&value) {
                        continue;
                    }
                    if approved && fields.is_none_or(|f| f.get(i) == Some(&Decision::Accepted)) {
                        rows[i].accepted += 1;
                    } else {
                        rows[i].misses += 1;
                    }
                }
            }
            _ => {}
        }
    }
    for r in rows {
        r.confidence = (100 * (r.accepted + 1) / (r.accepted + r.misses + 2)) as u8;
    }
}

fn validate(
    original: &str,
    choices: &[Choice],
    submit: bool,
    allowed: bool,
    avoid: &[String],
) -> Result<(Report, Vec<Decision>), RpcError> {
    let lines = parts(original);
    if choices.len() != lines.len() {
        return Err(invalid("expected one choice per field"));
    }
    let mut retained = Vec::new();
    let mut rows = Vec::new();
    let mut decisions = Vec::new();
    for (choice, line) in choices.iter().zip(lines) {
        let (value, decision) = match choice {
            Choice::Accept {} => (line, Decision::Accepted),
            Choice::Edit { text } => (text.as_str(), Decision::Edited),
            Choice::Reject {} => ("", Decision::Rejected),
        };
        if decision != Decision::Rejected {
            retained.push(value);
        }
        rows.push(Row {
            bytes: value.len() as u32,
            issue: check(value, decision == Decision::Edited, avoid),
            accepted: 0,
            misses: 0,
            confidence: 50,
        });
        decisions.push(decision);
    }
    let text = retained.join("\n");
    let issue = rows
        .iter()
        .find_map(|r| r.issue)
        .or_else(|| check(&text, false, avoid))
        .or_else(|| text.trim().is_empty().then_some(Issue::Empty))
        .or_else(|| (submit && !allowed).then_some(Issue::Submit));
    Ok((
        Report {
            rows,
            bytes: text.len() as u32,
            limit: limits::TEXT_MAX_BYTES as u32,
            text: issue.is_none().then_some(text),
            submit,
            issue,
            confirmation: false,
        },
        decisions,
    ))
}

fn prepare(
    events: &VecDeque<AutomationChangedPayload>,
    pending: &PendingReview,
    req: &Request,
) -> Result<(Report, Option<PendingReview>), RpcError> {
    let undo = req.action == Action::Undo;
    if undo != pending.original.is_some() || undo && (!req.choices.is_empty() || req.submit) {
        return Err(changed());
    }
    let source = pending.original.as_deref().unwrap_or(&pending.job);
    let choices = if undo {
        parts(&source.text)
            .iter()
            .map(|_| Choice::Accept {})
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    // Only offer reversible changes. In particular, a legacy draft with
    // non-printing direction controls cannot be restored through this API.
    let (mut report, decisions) = validate(
        &source.text,
        if undo { &choices } else { &req.choices },
        if undo { source.submit } else { req.submit },
        source.submit,
        source.writer.as_ref().map_or(&[], |w| w.avoid.as_slice()),
    )?;
    if !undo && report.issue.is_none() {
        if let Some(issue) = check(&source.text, false, &[]) {
            report.issue = Some(issue);
            report.text = None;
        }
    }
    calibrate(events, source, &mut report.rows);
    let Some(text) = report.text.as_ref() else {
        return Ok((report, None));
    };
    let mut job = source.clone();
    let restricted = |d: AutomationSafetyDecision| {
        matches!(
            d.action,
            AutomationDisposition::Block | AutomationDisposition::Preview
        )
    };
    let original = source.audit.as_ref().ok_or_else(changed)?;
    if !undo {
        job.submit = req.submit;
        job.text.clone_from(text);
        let duplicate = quality::repeated(events, &job, text, wall_now_ms());
        let mut safety = safety::assess(events, &job, text, duplicate);
        if original.safety.is_some_and(restricted) || safety.is_some_and(restricted) {
            report.issue = Some(Issue::Policy);
            report.text = None;
            return Ok((report, None));
        }
        if let Some(d) = &mut safety {
            d.action = AutomationDisposition::Approve;
        }
        let audit = job.audit.as_mut().ok_or_else(changed)?;
        audit.submit = job.submit;
        audit.duplicate = duplicate.then_some(true);
        audit.safety = safety;
        if let Some(previous) = &mut audit.fields {
            // After interrupted delivery only retained lines are shown again.
            // History and confidence still refer to the original proposal.
            let retained = previous.iter_mut().filter(|d| **d != Decision::Rejected);
            for (prior, decision) in retained.zip(decisions) {
                if decision != Decision::Accepted {
                    *prior = decision;
                }
            }
        } else {
            audit.fields = Some(decisions);
        }
    }
    report.confirmation = versions::needs_confirmation(&job);
    let next = (req.action != Action::Preview).then(|| PendingReview {
        id: uuid::Uuid::new_v4().to_string(),
        job,
        original: (!undo).then(|| Box::new(source.clone())),
    });
    Ok((report, next))
}

fn changed() -> RpcError {
    rejected(
        ErrorCode::InvalidState,
        "refresh pending review",
        "automation_review_changed",
    )
}

pub(crate) fn request(state: &Arc<DaemonState>, req: Request) -> Result<Report, RpcError> {
    ensure_loaded(state)?;
    let mutation = req.action != Action::Preview;
    let _changes = mutation.then(versions::changes);
    let _writer = mutation.then(|| PERSIST_WRITER.lock().unwrap_or_else(|p| p.into_inner()));
    let context = draft_context_times();
    let mut out = Outbox::default();
    let (report, next) = {
        let mut guard = engine();
        let e = guard.as_mut().ok_or_else(changed)?;
        if e.publishing.as_ref() == Some(&req.rule_id)
            || e.editing_fields.as_ref() == Some(&req.rule_id)
            || e.paused && req.action == Action::Apply
        {
            return Err(changed());
        }
        let rt = e
            .rules
            .iter()
            .find(|r| r.rule.rule_id == req.rule_id && r.rule.status == AutomationStatus::Active)
            .ok_or_else(changed)?;
        let t = rt
            .targets
            .iter()
            .find(|t| {
                t.session_id == req.session_id
                    && t.reason == Some(AI_APPROVAL)
                    && t.phase == AutomationTargetPhase::Paused
                    && !t.in_flight()
            })
            .ok_or_else(changed)?;
        let pending = t
            .pending
            .as_ref()
            .filter(|p| p.id == req.review_id)
            .ok_or_else(changed)?;
        if req.action != Action::Undo && t.draft_stale(&context) {
            return Err(changed());
        }
        let (report, next) = prepare(&e.history, pending, &req)?;
        let Some(next) = next else { return Ok(report) };
        if !HISTORY_QUEUE
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty()
        {
            return Err(rejected(
                ErrorCode::Busy,
                "pending history",
                "automation_history_unavailable",
            ));
        }
        let reason = if req.action == Action::Undo {
            "fields-undone"
        } else {
            "fields-applied"
        };
        out.event(
            &rt.rule,
            AutomationChange::Updated,
            Some(&req.session_id),
            Some(reason),
            None,
        );
        let event = out.events.last_mut().unwrap();
        event.config_version = next.job.config_version;
        event.audit = next.job.audit.clone();
        // Reserve the rule across SQLite I/O. Approval and ticks honor this
        // reservation. Leave the old review and its token intact on failure.
        e.editing_fields = Some(req.rule_id.clone());
        (report, next)
    };
    let saved = state
        .storage
        .append_automation_history(out.events.clone(), limits::HISTORY_RETAINED);
    {
        let mut guard = engine();
        let e = guard.as_mut().ok_or_else(changed)?;
        e.editing_fields = None;
        saved.map_err(unavailable)?;
        let t = e
            .rules
            .iter_mut()
            .find(|r| r.rule.rule_id == req.rule_id)
            .and_then(|r| {
                r.targets
                    .iter_mut()
                    .find(|t| t.session_id == req.session_id)
            })
            .ok_or_else(changed)?;
        t.safety = next.job.audit.as_ref().and_then(|a| a.safety);
        t.pending = Some(next);
        e.record(&out.events);
    }
    drop(_writer);
    drop(_changes);
    for event in out.events {
        if let Ok(value) = serde_json::to_value(event) {
            state.broadcast_control(RpcEventKind::AutomationChanged, value);
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn edit(text: &str) -> Choice {
        Choice::Edit {
            text: text.to_owned(),
        }
    }

    #[test]
    fn reapplying_after_interrupted_delivery_keeps_original_field_positions() {
        let job = FireJob {
            config_version: None,
            correlation_id: uuid::Uuid::new_v4(),
            started: std::time::Instant::now(),
            audit: Some(AutomationAudit {
                fields: None,
                safety: None,
                proposal_id: "proposal".into(),
                submit: false,
                trigger: "manual".into(),
                feedback: None,
                duplicate: None,
            }),
            rule_id: AutomationId::generate(),
            generation: 1,
            decided_at: 0,
            session_id: SessionId::generate(),
            workload_id: WorkloadId::generate(),
            text: "one\ntwo\nthree".into(),
            submit: false,
            probe: None,
            writer: None,
            agent_pid: None,
            agent_identity: None,
            protected: true,
            approved: true,
            full_access: false,
            approve_only: false,
        };
        let apply = |job: FireJob, choices| {
            let req = Request {
                rule_id: job.rule_id.clone(),
                session_id: job.session_id.clone(),
                review_id: "review".into(),
                action: Action::Apply,
                choices,
                submit: false,
            };
            let pending = PendingReview {
                id: req.review_id.clone(),
                original: None,
                job,
            };
            prepare(&VecDeque::new(), &pending, &req)
                .unwrap()
                .1
                .unwrap()
                .job
        };
        let first = apply(job, vec![Choice::Reject {}, edit("new"), Choice::Accept {}]);
        let retry = apply(
            safety::interrupted(&first),
            vec![Choice::Accept {}, edit("last")],
        );
        assert_eq!(retry.text, "new\nlast");
        assert_eq!(
            retry.audit.unwrap().fields.unwrap(),
            vec![Decision::Rejected, Decision::Edited, Decision::Edited]
        );
    }

    #[test]
    fn validate_whole_selection_without_echoing_invalid_values() {
        for (value, issue) in [
            (" ", Issue::Empty),
            ("a\nb", Issue::Format),
            ("a\tb", Issue::Format),
            ("\u{1b}A", Issue::Format),
            ("token=hidden123456", Issue::Sensitive),
            ("finished", Issue::Trigger),
        ] {
            let (report, _) =
                validate("one", &[edit(value)], false, true, &["FINISHED".into()]).unwrap();
            assert_eq!(report.issue, Some(issue));
            assert_eq!(report.rows[0].issue, Some(issue));
            assert!(report.text.is_none());
        }
        let long = "가".repeat(1333);
        let check = |c: &[Choice]| validate("one\ntwo", c, true, true, &[]).unwrap().0;
        assert_eq!(check(&[edit(&long), edit("x")]).issue, Some(Issue::Length));
        assert_eq!(check(&[edit(&long), Choice::Reject {}]).bytes, 3999);
        assert_eq!(
            check(&[Choice::Reject {}, Choice::Reject {}]).issue,
            Some(Issue::Empty)
        );
        assert_eq!(
            validate("one", &[Choice::Accept {}], true, false, &[])
                .unwrap()
                .0
                .issue,
            Some(Issue::Submit)
        );
        assert!(validate("one", &[], false, false, &[]).is_err());
    }
    #[test]
    fn preserve_blank_lines_and_block_combined_secrets() {
        let approve = Choice::Accept {};
        let (result, decisions) = validate(
            "a\n\nb\nc",
            &[edit("x"), approve, Choice::Reject {}, Choice::Accept {}],
            false,
            true,
            &[],
        )
        .unwrap();
        assert_eq!(result.text.as_deref(), Some("x\n\nc"));
        assert_eq!(
            decisions,
            vec![
                Decision::Edited,
                Decision::Accepted,
                Decision::Rejected,
                Decision::Accepted
            ]
        );
        let result = validate(
            "a\nb",
            &[edit("password"), edit("hidden")],
            false,
            false,
            &[],
        )
        .unwrap()
        .0;
        assert_eq!(result.issue, Some(Issue::Sensitive));
        assert!(result.text.is_none());
    }
}
