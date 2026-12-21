//! Local feedback uses the review audit. The ledger receives only a proposal
//! digest and outcome flags, never commands, credentials or terminal output.
use super::*;
use term_contracts::automation::{
    AutomationFeedback as Feedback, AutomationQuality as Quality, AutomationQualityPage,
};

const HOUR: u64 = 3_600_000;

pub(super) fn repeated(
    events: &VecDeque<AutomationChangedPayload>,
    job: &FireJob,
    text: &str,
    now: u64,
) -> bool {
    hold_ms(events, job, text, now).is_some()
}

fn comparable(text: &str) -> bool {
    !text.is_empty()
        && !text.contains("[redacted")
        && !text.ends_with('…')
        && !history::sensitive(text)
}

/// 새 후보는 잘린 기록이 아니다 — `…`로 끝나도 비교할 수 있다. 잘림 표식은 기록 쪽에만
/// 쓴다(후보에까지 쓰면 `…`로 끝나는 긴 지시문 전체가 중복 판정에서 빠진다).
fn comparable_candidate(text: &str) -> bool {
    !text.is_empty() && !text.contains("[redacted") && !history::sensitive(text)
}

// Only committed review events are evidence. An automatic send, an expired
// review token or a transport retry tells us nothing about user adoption.
pub(super) fn observe_review(
    ledger: &term_core::ReservationLedger,
    event: &AutomationChangedPayload,
) {
    use term_core::reservation::OutcomeLabels;
    let Some(audit) = &event.audit else { return };
    if event.change != AutomationChange::Updated {
        return;
    }
    let labels = match event.reason_code.as_deref() {
        Some("approved") => OutcomeLabels {
            adopted: Some(true),
            reworked: Some(audit.fields.as_ref().is_some_and(|fields| {
                fields
                    .iter()
                    .any(|f| *f != term_contracts::automation::AutomationFieldDecision::Accepted)
            })),
            verified: None,
        },
        Some("rejected") => OutcomeLabels {
            adopted: Some(false),
            ..Default::default()
        },
        Some("regenerated") => OutcomeLabels {
            reworked: Some(true),
            ..Default::default()
        },
        _ => return,
    };
    ledger.label_proposal(
        crate::model_history::proposal_token(&audit.proposal_id),
        labels,
    );
}

pub(super) fn hold_ms(
    events: &VecDeque<AutomationChangedPayload>,
    job: &FireJob,
    text: &str,
    now: u64,
) -> Option<u64> {
    // Only inspect the proposal when there is a decision to compare it with.
    let comparable_text = std::cell::LazyCell::new(|| comparable_candidate(text));
    let prose = std::cell::LazyCell::new(|| writer::review_key(text));
    // The latest matching decision wins. A deliberate approval supersedes
    // an earlier rejection. Preserve case and whitespace in terminal commands.
    for e in events {
        if e.change != AutomationChange::Updated
            || e.rule_id != job.rule_id
            || e.session_id.as_ref() != Some(&job.session_id)
            || !matches!(e.reason_code.as_deref(), Some("approved" | "rejected"))
        {
            continue;
        }
        let Some(audit) = &e.audit else { continue };
        if audit.submit != job.submit {
            continue;
        }
        let Some(prior) = e.text.as_deref() else {
            continue;
        };
        if !*comparable_text {
            return None;
        }
        if !history::same_text(prior, text)
            && !prose.as_ref().is_some_and(|key| {
                writer::review_key(prior).as_ref() == Some(key) && comparable(prior)
            })
        {
            continue;
        }
        match e.reason_code.as_deref() {
            Some("approved") => return None,
            Some("rejected") => {
                let window = match audit.feedback {
                    None => HOUR / 6,
                    Some(Feedback::WrongContext) => HOUR,
                    Some(Feedback::AlreadyDone | Feedback::Duplicate | Feedback::Unsafe) => {
                        24 * HOUR
                    }
                };
                let age = now.checked_sub(e.at_ms)?;
                return (age < window).then(|| window - age);
            }
            _ => {}
        }
    }
    None
}

#[derive(Default)]
struct Proposal {
    approved: Option<bool>,
    feedback: Option<Feedback>,
    outcome: Option<bool>,
    duplicate: bool,
    suppressed: bool,
    sent: u32,
    failed: u32,
}

fn percent(n: u32, total: u32) -> Option<u32> {
    (total > 0).then(|| (100 * n + total / 2) / total)
}

fn summarize(events: &VecDeque<AutomationChangedPayload>) -> Vec<Quality> {
    let mut proposals = HashMap::new();
    let mut rules = HashMap::new();
    for e in events.iter().rev() {
        let Some(audit) = &e.audit else { continue };
        let key = (&e.rule_id, &e.session_id, &audit.proposal_id);
        let suppressed =
            e.change == AutomationChange::Held && e.reason_code.as_deref() == Some("ai-duplicate");
        if suppressed
            || (e.change == AutomationChange::Paused
                && e.reason_code.as_deref() == Some(AI_APPROVAL))
        {
            proposals.entry(key).or_insert_with(|| Proposal {
                duplicate: suppressed || audit.duplicate == Some(true),
                suppressed,
                ..Default::default()
            });
            let row = rules.entry(&e.rule_id).or_insert_with(|| Quality {
                rule_id: e.rule_id.as_str().into(),
                ..Default::default()
            });
            row.name.clone_from(&e.name);
            continue;
        }
        // A partially expired proposal is not a complete observation.
        let Some(p) = proposals.get_mut(&key) else {
            continue;
        };
        if p.suppressed {
            continue;
        }
        match (e.change, e.reason_code.as_deref()) {
            (AutomationChange::Updated, Some(decision @ ("approved" | "rejected"))) => {
                p.approved = Some(decision == "approved");
                p.feedback = audit.feedback;
                p.outcome = None;
            }
            (AutomationChange::Fired | AutomationChange::Failed, _)
                if p.approved == Some(true) && p.outcome.is_none() =>
            {
                let sent = e.change == AutomationChange::Fired;
                p.outcome = Some(sent);
                if sent {
                    p.sent += 1;
                } else {
                    p.failed += 1;
                }
            }
            _ => {}
        }
    }
    for ((rule, _, _), p) in proposals {
        let row = rules.get_mut(rule).expect("proposal registered its rule");
        row.duplicates += u32::from(p.duplicate);
        if p.suppressed {
            row.suppressed += 1;
            continue;
        }
        row.proposed += 1;
        row.sent += p.sent;
        row.failed += p.failed;
        match p.approved {
            None => {}
            Some(true) => {
                row.approved += 1;
                row.unresolved += u32::from(p.outcome.is_none());
                row.delivered += u32::from(p.outcome == Some(true));
            }
            Some(false) => {
                row.rejected += 1;
                if let Some(reason) = p.feedback {
                    row.false_positives += 1;
                    match reason {
                        Feedback::WrongContext => row.wrong_context += 1,
                        Feedback::AlreadyDone => row.already_done += 1,
                        Feedback::Duplicate => row.duplicate_reports += 1,
                        Feedback::Unsafe => row.unsafe_reports += 1,
                    }
                }
            }
        }
    }
    let mut rows: Vec<_> = rules.into_values().collect();
    for row in &mut rows {
        let reviewed = row.approved + row.rejected;
        row.approval_rate = percent(row.approved, reviewed);
        row.rejection_rate = percent(row.rejected, reviewed);
        row.failure_rate = percent(row.failed, row.failed + row.sent);
        row.false_positive_rate = percent(row.false_positives, reviewed);
        // One success and one miss as a prior. Do not rank an unobserved rule.
        let evaluated = row.delivered + row.rejected + row.failed;
        if evaluated > 0 {
            row.score = percent(
                row.delivered + 1,
                evaluated + row.false_positives + row.duplicates + 2,
            );
        }
    }
    rows.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| b.delivered.cmp(&a.delivered))
            .then_with(|| a.rule_id.cmp(&b.rule_id))
    });
    rows
}

pub fn quality_page(
    state: &Arc<DaemonState>,
    offset: u32,
    expected: Option<&str>,
) -> Result<AutomationQualityPage, RpcError> {
    ensure_loaded(state)?;
    let (events, revision) = {
        let guard = engine();
        let e = guard
            .as_ref()
            .ok_or_else(|| unavailable("history unavailable"))?;
        (Arc::clone(&e.history), e.history_revision.clone())
    };
    if expected.is_some_and(|r| r != revision) {
        return Err(invalid("history changed; reload quality"));
    }
    let rows = summarize(&events);
    let total = rows.len() as u32;
    Ok(AutomationQualityPage {
        rows: rows.into_iter().skip(offset as usize).take(20).collect(),
        total,
        revision,
        pending_save: HISTORY_PENDING.load(Ordering::Acquire),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(rule: &AutomationId, id: &str, step: &str) -> AutomationChangedPayload {
        let (change, reason) = match step {
            "pending" => (AutomationChange::Paused, Some(AI_APPROVAL)),
            "approved" | "rejected" => (AutomationChange::Updated, Some(step)),
            "failed" => (AutomationChange::Failed, Some("input-blocked")),
            "sent" => (AutomationChange::Fired, None),
            _ => (AutomationChange::Held, Some("ai-duplicate")),
        };
        AutomationChangedPayload {
            config_version: None,
            rule_id: rule.clone(),
            name: None,
            session_id: None,
            event_id: None,
            text: Some("test".into()),
            detail: None,
            change,
            reason_code: reason.map(str::to_owned),
            at_ms: 1,
            audit: Some(AutomationAudit {
                fields: None,
                safety: None,
                proposal_id: id.into(),
                submit: true,
                trigger: "every".into(),
                feedback: None,
                duplicate: None,
            }),
        }
    }

    #[test]
    fn retries_are_one_decision_but_separate_attempts_and_partial_history_is_ignored() {
        let id = AutomationId::generate();
        let mut events = VecDeque::new();
        for step in ["pending", "approved", "failed", "approved", "sent", "sent"] {
            events.push_front(event(&id, "a", step));
        }
        for step in ["pending", "rejected"] {
            events.push_front(event(&id, "b", step));
        }
        events.push_front(event(&id, "c", "pending"));
        events.push_front(event(&id, "d", "pending"));
        events.push_front(event(&id, "d", "approved"));
        events.push_front(event(&id, "expired", "sent"));
        events.push_front(event(&id, "expired", "rejected"));
        let row = summarize(&events).pop().unwrap();
        assert_eq!(
            (row.proposed, row.approved, row.rejected, row.unresolved),
            (4, 2, 1, 1)
        );
        assert_eq!(
            (row.approval_rate, row.rejection_rate, row.failure_rate),
            (Some(67), Some(33), Some(50))
        );
        assert_eq!(
            (row.false_positive_rate, row.sent, row.failed, row.score),
            (Some(0), 1, 1, Some(40))
        );
    }

    #[test]
    fn explicit_reasons_and_suppression_lower_rank_without_inventing_reviews() {
        let (a, b, c) = (
            AutomationId::generate(),
            AutomationId::generate(),
            AutomationId::generate(),
        );
        let mut events = VecDeque::new();
        for id in [&a, &b] {
            events.push_front(event(id, "one", "pending"));
            events.push_front(event(id, "one", "rejected"));
        }
        events[0].audit.as_mut().unwrap().feedback = Some(Feedback::AlreadyDone);
        events.push_front(event(&b, "two", "suppressed"));
        events.push_front(event(&c, "new", "pending"));
        let rows = summarize(&events);
        assert_eq!(rows[0].rule_id, a.as_str());
        assert_eq!(rows[1].rule_id, b.as_str());
        assert_eq!(
            (
                rows[1].duplicates,
                rows[1].suppressed,
                rows[1].already_done,
                rows[1].proposed
            ),
            (1, 1, 1, 1)
        );
        assert_eq!(rows[1].false_positive_rate, Some(100));
        assert_eq!(
            (rows[2].score, rows[2].approval_rate, rows[2].failure_rate),
            (None, None, None)
        );
        assert!(json_len(&rows) < LIST_FRAME_BUDGET);
    }

    #[test]
    fn a_rejected_long_proposal_still_holds_when_its_event_text_was_clipped() {
        let id = AutomationId::generate();
        let session = SessionId::generate();
        let long = "가".repeat(2_000); // 6,000 bytes — 이벤트에는 잘려 남는다
        let mut rejected = event(&id, "a", "rejected");
        rejected.session_id = Some(session.clone());
        rejected.text = Some(clip_for_event(&long));
        let events = VecDeque::from([rejected]);
        let job = FireJob {
            config_version: None,
            correlation_id: uuid::Uuid::new_v4(),
            started: std::time::Instant::now(),
            audit: None,
            rule_id: id,
            generation: 1,
            decided_at: 0,
            session_id: session,
            workload_id: WorkloadId::generate(),
            text: long.clone(),
            submit: true,
            probe: None,
            writer: None,
            agent_pid: None,
            agent_identity: None,
            protected: true,
            approved: true,
            full_access: false,
            approve_only: false,
        };
        assert!(
            repeated(&events, &job, &long, 2),
            "잘린 기록으로도 거절한 긴 글은 다시 보내지 않는다"
        );
        assert!(!repeated(&events, &job, "git status", 2));
    }
}
