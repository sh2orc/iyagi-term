//! The daemon owns the observation window. Opening or closing the UI does not
//! affect the decision, and a comparison never uses pre-rollout activity.
use super::*;
use term_contracts::automation::{
    AutomationRolloutDecision as Decision, AutomationRolloutPolicy as Policy,
    AutomationRolloutReason as Reason,
};

pub(super) fn valid(policy: Policy) -> bool {
    (1..=1000).contains(&policy.min_samples)
        && [
            policy.min_approval_pct,
            policy.max_error_pct,
            policy.max_rejection_pct,
            policy.max_approval_drop_pp,
            policy.max_error_increase_pp,
            policy.max_rejection_increase_pp,
        ]
        .into_iter()
        .all(|n| n <= 100)
}

// Compare unrounded proportions with an inclusive percentage-point tolerance.
// u128 covers both products of two u32 counts and the percent scale.
#[derive(Clone, Copy)]
struct Rate(u128, u128);

impl Rate {
    fn of(count: u32, other: u32) -> Self {
        Self(count.into(), u128::from(count) + u128::from(other))
    }

    fn exceeds(self, baseline: Self, margin: u32) -> bool {
        100 * self.0 * baseline.1
            > 100 * baseline.0 * self.1 + u128::from(margin) * self.1 * baseline.1
    }

    fn above(self, percent: u32) -> bool {
        100 * self.0 > u128::from(percent) * self.1
    }
}

fn compare(policy: Policy, pilot: &Metrics, control: &Metrics) -> Reason {
    let approvals = |m: &Metrics| Rate::of(m.approved, m.rejected);
    let rejections = |m: &Metrics| Rate::of(m.rejected, m.approved);
    let errors = |m: &Metrics| Rate::of(m.errors, m.executed);
    let minimum = u128::from(policy.min_samples);
    if approvals(pilot).1 < minimum || approvals(control).1 < minimum {
        return Reason::Samples;
    }
    if rejections(pilot).above(100 - policy.min_approval_pct) {
        return Reason::Approval;
    }
    if errors(pilot).above(policy.max_error_pct) {
        return Reason::Error;
    }
    if rejections(pilot).above(policy.max_rejection_pct) {
        return Reason::Rejection;
    }
    if approvals(control).exceeds(approvals(pilot), policy.max_approval_drop_pp) {
        return Reason::ControlApproval;
    }
    if rejections(pilot).exceeds(rejections(control), policy.max_rejection_increase_pp) {
        return Reason::ControlRejection;
    }
    if errors(control).1 == 0 || errors(pilot).1 == 0 {
        return Reason::Outcomes;
    }
    if errors(pilot).exceeds(errors(control), policy.max_error_increase_pp) {
        return Reason::ControlError;
    }
    if pilot.executed == 0 {
        return Reason::Outcomes;
    }
    Reason::Passed
}

fn idle(rt: &RuleRt) -> bool {
    !rt.targets.iter().chain(&rt.parked).any(|t| {
        t.in_flight()
            || t.handoff_claimed
            || t.pending.is_some()
            || t.fire_now
            || t.partial.is_some()
    })
}

fn audit_ready() -> bool {
    !HISTORY_PENDING.load(Ordering::Acquire)
        && HISTORY_QUEUE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
}

fn violates(reason: Reason) -> bool {
    matches!(
        reason,
        Reason::Errors
            | Reason::Rejections
            | Reason::Approval
            | Reason::Error
            | Reason::Rejection
            | Reason::ControlApproval
            | Reason::ControlError
            | Reason::ControlRejection
    )
}

impl Route {
    fn assess(&self, rt: &RuleRt) -> Option<Reason> {
        let pilot = self.pilot.as_ref()?;
        let policy = pilot.plan.auto?;
        if self
            .retry_after
            .is_some_and(|t| t > std::time::Instant::now())
        {
            return Some(Reason::Retry);
        }
        if let Some(reason) = self.breach {
            return Some(reason);
        }
        if !self.running() {
            return None;
        }
        if rt.rule.status != AutomationStatus::Active {
            return Some(Reason::Paused);
        }
        if self.since.elapsed().as_secs() < u64::from(pilot.plan.observe_seconds) {
            return Some(Reason::Observing);
        }
        if !idle(rt) || !audit_ready() {
            return Some(Reason::Pending);
        }
        Some(compare(policy, &self.observed, &self.control))
    }

    pub(super) fn decision(&self, rt: &RuleRt) -> Option<Decision> {
        let p = self.pilot.as_ref()?;
        let reason = self.breach.or_else(|| self.assess(rt))?;
        Some(Decision {
            policy: p.plan.auto?,
            observe_seconds: p.plan.observe_seconds,
            max_errors: p.plan.max_errors,
            max_rejections: p.plan.max_rejections,
            elapsed_seconds: self.since.elapsed().as_secs().min(u64::from(u32::MAX)) as u32,
            candidate: Metrics {
                version: p.candidate,
                ..self.observed.clone()
            },
            control: Metrics {
                version: p.stable,
                ..self.control.clone()
            },
            reason,
            phase: p.phase,
            at_ms: wall_now_ms(),
        })
    }
}

// Recheck under the engine lock immediately before reserving the rule for
// publication. Approval or delivery may have completed during SQLite reads.
pub(in crate::automation::versions) fn still_valid(e: &Engine, rt: &RuleRt, book: &Book) -> bool {
    let Some(p) = &book.rollout else {
        return false;
    };
    if p.plan.auto.is_none() {
        return true;
    }
    let Some(route) = e.routes.get(&rt.rule.rule_id) else {
        return false;
    };
    let Some(live) = route.decision(rt) else {
        return false;
    };
    live.reason == Reason::Passed
        && book
            .history
            .last()
            .and_then(|s| s.meta.decision.as_ref())
            .is_some_and(|d| {
                d.reason == Reason::Passed
                    && d.candidate == live.candidate
                    && d.control == live.control
            })
}

impl Book {
    pub(super) fn initial_decision(&mut self) {
        let Some(p) = self.rollout.as_ref() else {
            return;
        };
        let Some(policy) = p.plan.auto else {
            return;
        };
        if let Some(entry) = self.history.last_mut() {
            entry.meta.decision = Some(Decision {
                policy,
                observe_seconds: p.plan.observe_seconds,
                elapsed_seconds: 0,
                max_errors: p.plan.max_errors,
                max_rejections: p.plan.max_rejections,
                candidate: Metrics {
                    version: p.candidate,
                    ..Metrics::default()
                },
                control: Metrics {
                    version: p.stable,
                    ..Metrics::default()
                },
                reason: Reason::Observing,
                phase: p.phase,
                at_ms: p.started_at_ms,
            });
        }
    }
    pub(super) fn finish_decision(&mut self, manual: Option<Reason>) {
        let Some(p) = &self.rollout else {
            return;
        };
        if let Some(d) = self
            .history
            .last_mut()
            .and_then(|s| s.meta.decision.as_mut())
        {
            // A subsequent manual rollback must not erase the automatic promotion.
            if d.phase == Phase::Promoted || d.phase == Phase::RolledBack {
                return;
            }
            d.phase = p.phase;
            d.at_ms = p.changed_at_ms;
            if let Some(reason) = manual {
                d.reason = reason;
            }
        }
    }
}

pub(crate) fn drive(state: &Arc<DaemonState>) {
    let due: Vec<_> = {
        let guard = engine();
        let Some(e) = guard.as_ref() else {
            return;
        };
        e.rules
            .iter()
            .filter_map(|rt| {
                let id = &rt.rule.rule_id;
                let route = e.routes.get(id)?;
                let reason = route.assess(rt)?;
                (reason == Reason::Passed || violates(reason))
                    .then_some((id.clone(), route.pilot.as_ref()?.candidate))
            })
            .collect()
    };
    for (id, candidate) in due {
        let _changes = changes();
        let (rule, action) = {
            let mut guard = engine();
            let Some(e) = guard.as_mut() else {
                continue;
            };
            let Some(rt) = e.rules.iter().find(|rt| rt.rule.rule_id == id) else {
                continue;
            };
            let Some(route) = e.routes.get_mut(&id) else {
                continue;
            };
            let Some(reason) = route.assess(rt) else {
                continue;
            };
            let Some(p) = route.pilot.as_mut().filter(|p| p.candidate == candidate) else {
                continue;
            };
            let rule = rt.rule.clone();
            if violates(reason) {
                // Latch the failure before I/O. Even a failed rollback cannot
                // allow an old review or another pilot write through.
                if p.phase == Phase::Observing {
                    route.breach = Some(reason);
                    stop(p, "policy");
                    let sessions = p.plan.sessions.clone();
                    cancel(e, &id, &sessions, true);
                }
                (rule, Action::Revert)
            } else if reason == Reason::Passed {
                (rule, Action::Promote)
            } else {
                continue;
            }
        };
        if apply(state, rule, candidate, action).is_err() {
            if let Some(route) = engine().as_mut().and_then(|e| e.routes.get_mut(&id)) {
                route.retry_after = Some(std::time::Instant::now() + Duration::from_secs(5));
            }
        }
    }
}

fn apply(
    state: &Arc<DaemonState>,
    rule: AutomationRule,
    candidate: u32,
    action: Action,
) -> Result<(), RpcError> {
    let raw = state
        .storage
        .automation_versions(Some(&rule.rule_id))
        .map_err(unavailable)?
        .ok_or_else(conflict)?;
    let mut book: Book = serde_json::from_str(&raw).map_err(unavailable)?;
    if book.draft.is_some()
        || !book.rollout.as_ref().is_some_and(|p| {
            p.candidate == candidate
                && p.plan.auto.is_some()
                && book.active() == Some(p.stable)
                && matches!(p.phase, Phase::Observing | Phase::Stopped)
        })
    {
        return Err(conflict());
    }
    book.sync(&rule.rule_id);
    book.token = uuid::Uuid::new_v4().to_string();
    book.last_operation = None;
    transition(state, book, rule, action, true).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> Policy {
        Policy {
            min_samples: 5,
            min_approval_pct: 80,
            max_rejection_pct: 20,
            max_error_pct: 20,
            max_approval_drop_pp: 10,
            max_rejection_increase_pp: 10,
            max_error_increase_pp: 10,
        }
    }

    #[test]
    fn sample_floor_applies_to_both_groups_and_missing_outcomes_never_pass() {
        let p = policy();
        let good = Metrics {
            approved: 5,
            executed: 5,
            ..Metrics::default()
        };
        let sparse = Metrics {
            rejected: 4,
            ..Metrics::default()
        };
        assert_eq!(compare(p, &sparse, &good), Reason::Samples);
        assert_eq!(compare(p, &good, &sparse), Reason::Samples);
        let no_outcome = Metrics {
            approved: 5,
            ..Metrics::default()
        };
        assert_eq!(compare(p, &no_outcome, &good), Reason::Outcomes);
        assert_eq!(compare(p, &good, &no_outcome), Reason::Outcomes);
        assert!(!valid(Policy {
            min_samples: 0,
            ..p
        }));
        assert!(!valid(Policy {
            max_error_increase_pp: 101,
            ..p
        }));
    }

    #[test]
    fn inclusive_exact_thresholds_and_each_regression_are_distinguished() {
        let pilot = Metrics {
            approved: 8,
            rejected: 2,
            executed: 8,
            errors: 2,
            ..Metrics::default()
        };
        let control = Metrics {
            approved: 9,
            rejected: 1,
            executed: 9,
            errors: 1,
            ..Metrics::default()
        };
        let p = policy();
        assert_eq!(compare(p, &pilot, &control), Reason::Passed);
        for (policy, reason) in [
            (
                Policy {
                    min_approval_pct: 81,
                    ..p
                },
                Reason::Approval,
            ),
            (
                Policy {
                    max_rejection_pct: 19,
                    ..p
                },
                Reason::Rejection,
            ),
            (
                Policy {
                    max_error_pct: 19,
                    ..p
                },
                Reason::Error,
            ),
            (
                Policy {
                    max_approval_drop_pp: 9,
                    ..p
                },
                Reason::ControlApproval,
            ),
            (
                Policy {
                    max_error_increase_pp: 9,
                    ..p
                },
                Reason::ControlError,
            ),
            (
                Policy {
                    max_rejection_increase_pp: 9,
                    ..p
                },
                Reason::ControlRejection,
            ),
        ] {
            assert_eq!(compare(policy, &pilot, &control), reason);
        }
        assert!(Rate::of(1, 2).exceeds(Rate::of(0, 1), 33));
        assert!(!Rate::of(u32::MAX, u32::MAX).above(50));
    }
}
