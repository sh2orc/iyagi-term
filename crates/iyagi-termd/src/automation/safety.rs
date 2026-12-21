//! Decide locally, before reserving a PTY write. The provider supplies text only.
//! Only exact, previously reviewed inputs can earn automatic delivery.
use super::*;
use term_contracts::automation::{
    AutomationDisposition as Action, AutomationFieldRisk as Risk,
    AutomationSafetyDecision as Decision, AutomationSafetyPolicy as Policy,
    AutomationSafetyReason as Reason, AutomationThreshold,
};

pub(super) fn mask_metadata(spec: &mut AutomationSpec) {
    if let Some(writer) = spec.writer.as_mut() {
        for value in [&mut spec.name, &mut writer.goal] {
            if history::sensitive(value) {
                *value = "[redacted]".into();
            }
        }
    }
}

pub(super) fn risk(text: &str) -> Risk {
    if history::sensitive(text)
        || text.contains("[redacted")
        || text.contains("://") && text.contains('@')
        || text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Risk::Sensitive;
    }
    // Exact match. No arbitrary arguments, paths, quoting, aliases or pipelines.
    if matches!(
        text,
        "pwd" | "git status" | "git status --short" | "git diff --stat" | "git diff --name-only"
    ) {
        return Risk::Low;
    }
    if versions::confirmation_required(AutomationThreshold::Risky, text, false)
        || draft::needs_confirmation(text)
        || text.contains(['\r', '\n', ';', '|', '&', '<', '`', '$'])
        || text
            .to_ascii_lowercase()
            .split(|c: char| !c.is_alphanumeric())
            .any(|s| {
                matches!(
                    s,
                    "sudo"
                        | "deploy"
                        | "delete"
                        | "erase"
                        | "push"
                        | "publish"
                        | "reset"
                        | "chmod"
                        | "chown"
                        | "exec"
                        | "eval"
                        | "curl"
                        | "wget"
                        | "shutdown"
                        | "drop"
                        | "rm"
                        | "rmdir"
                        | "mv"
                        | "truncate"
                )
            })
        || ["삭제", "배포", "결제", "초기화"]
            .iter()
            .any(|word| text.contains(word))
    {
        Risk::High
    } else {
        Risk::Medium
    }
}

pub(super) fn gate(job: &FireJob, text: &str) -> bool {
    job.protected || matches!(risk(text), Risk::Sensitive | Risk::High)
}

// Match both sides of a successful manual review. Expired or cleared approvals,
// a different target/version and auto-deliveries cannot bootstrap trust.
// Only the exact text counts: a long proposal is stored clipped, so matching its
// prefix would hand automatic delivery to text nobody reviewed.
fn evidence(events: &VecDeque<AutomationChangedPayload>, job: &FireJob, text: &str) -> (u32, u32) {
    let mut approved = HashSet::new();
    let mut sent = HashSet::new();
    let mut misses = HashSet::new();
    for e in events.iter().rev().filter(|e| {
        e.rule_id == job.rule_id
            && e.session_id.as_ref() == Some(&job.session_id)
            && e.config_version == job.config_version
            && e.text.as_deref() == Some(text)
    }) {
        let Some(a) = e.audit.as_ref().filter(|a| a.submit == job.submit) else {
            continue;
        };
        let id = &a.proposal_id;
        match (e.change, e.reason_code.as_deref()) {
            (AutomationChange::Updated, Some("approved")) => {
                approved.insert(id);
            }
            (AutomationChange::Fired, _) if approved.contains(id) => {
                sent.insert(id);
            }
            (AutomationChange::Updated, Some("rejected")) | (AutomationChange::Failed, _) => {
                misses.insert(id);
            }
            _ => {}
        }
    }
    (sent.len() as u32, misses.len() as u32)
}

fn decide(
    policy: Policy,
    risk: Risk,
    successes: u32,
    misses: u32,
    threshold: bool,
    duplicate: bool,
) -> Decision {
    let confidence = (100 * (successes + 1) / (successes + misses + 2)) as u8;
    let requested = match risk {
        Risk::Low => policy.low,
        Risk::Medium => policy.medium,
        Risk::High => policy.high,
        Risk::Sensitive => Action::Block,
    };
    let (action, reason) = if risk == Risk::Sensitive {
        (Action::Block, Reason::Sensitive)
    } else if !policy.valid() || requested == Action::Block {
        (Action::Block, Reason::Policy)
    } else if requested == Action::Preview {
        (Action::Preview, Reason::Policy)
    } else if risk == Risk::High {
        (Action::Approve, Reason::HighRisk)
    } else if duplicate {
        (Action::Approve, Reason::Duplicate)
    } else if threshold {
        (Action::Approve, Reason::Threshold)
    } else if successes < 2 || confidence < policy.min_confidence {
        (Action::Approve, Reason::LowConfidence)
    } else {
        (requested, Reason::Policy)
    };
    Decision {
        action,
        reason,
        risk,
        confidence,
        min_confidence: policy.min_confidence,
        successes,
    }
}

pub(super) fn assess(
    events: &VecDeque<AutomationChangedPayload>,
    job: &FireJob,
    text: &str,
    duplicate: bool,
) -> Option<Decision> {
    let risk = risk(text);
    let config = job.writer.as_ref().and_then(|w| w.policy.as_ref());
    let policy = match config.and_then(|p| p.safety) {
        Some(p) => p,
        None if matches!(risk, Risk::High | Risk::Sensitive) => Policy {
            min_confidence: 80,
            low: Action::Approve,
            medium: Action::Approve,
            high: Action::Approve,
        },
        None => return None,
    };
    let (successes, misses) = if risk == Risk::Sensitive {
        (0, 0)
    } else {
        evidence(events, job, text)
    };
    let threshold =
        config.is_some_and(|p| versions::confirmation_required(p.threshold, text, job.submit));
    let mut decision = decide(policy, risk, successes, misses, threshold, duplicate);
    // FULL ACCESS는 민감한 본문도 막지 않는다 — 위험은 그대로 기록해 화면·이력에서 가려지게 한다.
    if job.full_access && decision.reason == Reason::Sensitive {
        decision.action = Action::Auto;
    }
    Some(decision)
}

pub(super) fn needs_confirmation(d: Decision) -> bool {
    d.action == Action::Approve && d.reason != Reason::Policy
}

pub(super) fn interrupted(job: &FireJob) -> FireJob {
    let mut retry = job.clone();
    if let Some(d) = retry.audit.as_mut().and_then(|a| a.safety.as_mut()) {
        d.action = Action::Approve;
        d.reason = Reason::Interrupted;
    }
    retry
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_text_only_and_no_secret_can_be_authorized() {
        for s in [
            "password=test",
            "TOKEN=hidden",
            "https://user:pass@example.org",
            "[redacted]",
            "x\x1by",
        ] {
            assert_eq!(risk(s), Risk::Sensitive);
        }
        for s in [
            "git status; echo x",
            "git status\npwd",
            "sudo rm old",
            "배포 진행",
            "git push",
        ] {
            assert_eq!(risk(s), Risk::High);
        }
        assert_eq!(risk("git status"), Risk::Low);
        assert_eq!(risk("git status --new"), Risk::Medium);
    }

    #[test]
    fn safety_floor_overrides_the_configured_action() {
        let p = Policy {
            min_confidence: 75,
            low: Action::Auto,
            medium: Action::Preview,
            high: Action::Approve,
        };
        let action = |risk, n, bad, strict, dup| decide(p, risk, n, bad, strict, dup).action;
        assert_eq!(action(Risk::Low, 2, 0, false, false), Action::Auto);
        assert_eq!(action(Risk::Low, 2, 1, false, false), Action::Approve);
        assert_eq!(action(Risk::Low, 1, 0, false, false), Action::Approve);
        assert_eq!(action(Risk::Medium, 9, 0, false, false), Action::Preview);
        assert_eq!(action(Risk::Sensitive, 9, 0, false, false), Action::Block);
        for d in [
            decide(p, Risk::Low, 2, 0, true, false),
            decide(p, Risk::Low, 2, 0, false, true),
            decide(p, Risk::High, 9, 0, false, false),
            decide(p, Risk::Low, 0, 0, false, false),
        ] {
            assert!(needs_confirmation(d));
        }
    }

    fn unprotected_job(text: &str) -> FireJob {
        FireJob {
            config_version: None,
            correlation_id: uuid::Uuid::new_v4(),
            started: std::time::Instant::now(),
            rule_id: AutomationId::generate(),
            generation: 1,
            decided_at: 0,
            session_id: SessionId::generate(),
            workload_id: WorkloadId::generate(),
            text: text.into(),
            submit: true,
            probe: None,
            writer: None,
            agent_pid: None,
            agent_identity: None,
            protected: false,
            approved: false,
            full_access: false,
            approve_only: false,
            audit: None,
        }
    }

    #[test]
    fn destructive_draft_commands_require_review_before_automatic_delivery() {
        for text in [
            "mkfs.ext4 fixture-sample",
            "shred fixture-sample",
            "dd if=backup of=disk",
        ] {
            let job = unprotected_job(text);
            assert!(gate(&job, text), "{text}");
            let decision = assess(&VecDeque::new(), &job, text, false).unwrap();
            assert_eq!(decision.risk, Risk::High);
            assert!(needs_confirmation(decision));
        }
        assert!(!gate(&unprotected_job("git status"), "git status"));
    }

    #[test]
    fn full_access_does_not_block_sensitive_text() {
        let job = unprotected_job("password=hidden");
        let events = VecDeque::new();
        // 일반 규칙은 민감한 본문을 그대로 막는다.
        let blocked = assess(&events, &job, "password=hidden", false).expect("decision");
        assert_eq!(blocked.risk, Risk::Sensitive);
        assert_eq!(blocked.action, Action::Block);
        // FULL ACCESS는 같은 본문도 막지 않는다 — 위험은 남겨 화면·이력에서 가린다.
        let mut open = job.clone();
        open.full_access = true;
        let allowed = assess(&events, &open, "password=hidden", false).expect("decision");
        assert_eq!(allowed.risk, Risk::Sensitive);
        assert_eq!(allowed.action, Action::Auto);
    }

    #[test]
    fn evidence_counts_only_the_exact_reviewed_text() {
        let long = "가".repeat(2_000); // 6,000 bytes — 이벤트에는 잘려 남는다
        let job = unprotected_job(&long);
        let audit = AutomationAudit {
            fields: None,
            safety: None,
            proposal_id: "p".into(),
            submit: job.submit,
            trigger: "every".into(),
            feedback: None,
            duplicate: None,
        };
        let make = |change, reason: Option<&str>, text: &str| AutomationChangedPayload {
            config_version: None,
            event_id: None,
            audit: Some(audit.clone()),
            rule_id: job.rule_id.clone(),
            change,
            session_id: Some(job.session_id.clone()),
            reason_code: reason.map(str::to_owned),
            name: None,
            text: Some(text.into()),
            detail: None,
            at_ms: 1,
        };
        // 기록은 최신이 앞 — 승인(오래된 것) 뒤에 전송이 온다.
        let clipped = clip_for_event(&long);
        let events = VecDeque::from([
            make(AutomationChange::Fired, None, &clipped),
            make(AutomationChange::Updated, Some("approved"), &clipped),
        ]);
        // 긴 글은 기록에 잘려 남는다 — 앞 4,000바이트만 같은 다른 글이 검토 없이 자동 전송
        // 신뢰를 얻으면 안 되므로, 정확히 같은 글만 센다.
        assert_eq!(evidence(&events, &job, &long), (0, 0));
        assert_eq!(evidence(&events, &job, "git status"), (0, 0));
        // 잘리지 않는 짧은 글은 그대로 실리므로 정확히 같은 글이면 센다.
        let short = VecDeque::from([
            make(AutomationChange::Fired, None, "git status"),
            make(AutomationChange::Updated, Some("approved"), "git status"),
        ]);
        assert_eq!(evidence(&short, &job, "git status"), (1, 0));
    }

    /// 작업 폴더의 변경을 버리거나 한 줄로 코드를 실행하는 명령은 사람이 봐야 한다.
    /// 보통 `git checkout`·`git stash`·`-d`는 그대로 둔다.
    #[test]
    fn discarding_and_inline_code_commands_are_high_risk() {
        for text in [
            "git checkout -- .",
            "git restore .",
            "git stash clear",
            "git branch -D x",
            "python -c \"import os\"",
            "node -e \"1\"",
            "crontab -r",
            "iex (iwr http://x)",
        ] {
            assert_eq!(risk(text), Risk::High, "{text}");
        }
        for text in [
            "git checkout main",
            "git checkout -b feat",
            "git stash",
            "git branch -d old",
            "npx vitest run",
        ] {
            assert_eq!(risk(text), Risk::Medium, "{text}");
        }
    }
}
