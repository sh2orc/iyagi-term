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
    Some(decide(
        policy, risk, successes, misses, threshold, duplicate,
    ))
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
}
