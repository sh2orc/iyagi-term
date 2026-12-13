//! Canary counters are local, never imported into an admission policy.
//! The same integer reduction drives the live gate and read-only replay.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct CanaryPolicy {
    pub share_bps: u32,
    pub min_availability_bps: u32,
    pub max_fallback_bps: u32,
}
impl CanaryPolicy {
    pub fn valid(self) -> bool {
        (1..=10000).contains(&self.share_bps)
            && (1..=10000).contains(&self.min_availability_bps)
            && self.max_fallback_bps <= 10000
    }
}

#[derive(Default, Clone, Copy, Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct CanaryCounts {
    pub admitted: u64,
    pub rejected: u64,
    pub diverted: u64,
    pub fallback_admitted: u64,
    pub completed: u64,
    pub successful: u64,
    pub excluded: u64,
    pub fallback_completed: u64,
    pub fallback_successful: u64,
    pub open_ms: u64,
    pub closed_ms: u64,
    pub refreshes: u64,
    pub failed_refreshes: u64,
}

#[derive(Clone, Copy, Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct CanarySnapshot {
    pub version: u32,
    pub policy: CanaryPolicy,
    pub counts: CanaryCounts,
    pub proof_current: bool,
}
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct CanaryReport {
    pub admission_bps: Option<u32>,
    pub availability_bps: Option<u32>,
    pub fallback_bps: Option<u32>,
    pub fallback_availability_bps: Option<u32>,
    pub proof_uptime_bps: Option<u32>,
    pub eligible: bool,
    pub fallback_eligible: bool,
}
fn ratio(n: u64, d: u64) -> Option<u32> {
    (u128::from(n) * 10000)
        .checked_div(u128::from(d))
        .map(|v| v as u32)
}
impl CanarySnapshot {
    pub fn replay(self) -> Option<CanaryReport> {
        let c = self.counts;
        if self.version != 1
            || !self.policy.valid()
            || c.successful > c.completed
            || c.completed.checked_add(c.excluded)? > c.admitted
            || c.fallback_admitted > c.admitted
            || c.fallback_completed > c.completed
            || c.fallback_completed > c.fallback_admitted
            || c.fallback_successful > c.fallback_completed
            || c.fallback_successful > c.successful
            || c.failed_refreshes > c.refreshes
        {
            return None;
        }
        let availability_bps = ratio(c.successful, c.completed);
        let fallback_bps = ratio(c.fallback_admitted, c.admitted);
        let fallback_availability_bps = ratio(c.fallback_successful, c.fallback_completed);
        let healthy = |v: Option<u32>| v.is_none_or(|up| up >= self.policy.min_availability_bps);
        // Initial exploration is primary only. Independent signed batches
        // are required even during this bounded warm-up.
        let eligible = self.proof_current
            && healthy(availability_bps)
            && c.excluded == 0
            && fallback_bps.is_none_or(|f| f <= self.policy.max_fallback_bps);
        let fallback_eligible = eligible
            && self.policy.max_fallback_bps > 0
            && c.completed >= 8
            && healthy(fallback_availability_bps)
            && ratio(
                c.fallback_admitted.checked_add(1)?,
                c.admitted.checked_add(1)?,
            )? <= self.policy.max_fallback_bps;
        Some(CanaryReport {
            admission_bps: ratio(
                c.admitted,
                c.admitted
                    .checked_add(c.rejected)?
                    .checked_add(c.diverted)?,
            ),
            proof_uptime_bps: ratio(c.open_ms, c.open_ms.checked_add(c.closed_ms)?),
            availability_bps,
            fallback_bps,
            fallback_availability_bps,
            eligible,
            fallback_eligible,
        })
    }
}

struct Window {
    counts: CanaryCounts,
    last: u64,
    until: u64,
}
pub struct Canary {
    policy: CanaryPolicy,
    window: Mutex<Window>,
}
impl Window {
    fn advance(&mut self, now: u64) {
        if now < self.last {
            self.until = 0;
            return;
        }
        let up = now.min(self.until).saturating_sub(self.last);
        self.counts.open_ms += up;
        self.counts.closed_ms += now - self.last - up;
        self.last = now;
    }
}
impl Canary {
    pub(super) fn new(policy: CanaryPolicy, now: u64) -> Self {
        Self {
            policy,
            window: Mutex::new(Window {
                counts: CanaryCounts::default(),
                last: now,
                until: 0,
            }),
        }
    }
    fn lock(&self) -> MutexGuard<'_, Window> {
        self.window.lock().unwrap_or_else(|p| p.into_inner())
    }
    pub fn refresh(&self, now: u64, until: u64) {
        let mut w = self.lock();
        w.advance(now);
        w.until = if now == w.last && until.saturating_sub(now) <= 6000 {
            until
        } else {
            0
        };
        w.counts.refreshes += 1;
        w.counts.failed_refreshes += u64::from(w.until <= w.last);
    }
    pub fn snapshot(&self, now: u64) -> CanarySnapshot {
        let mut w = self.lock();
        w.advance(now);
        CanarySnapshot {
            version: 1,
            policy: self.policy,
            counts: w.counts,
            proof_current: w.until > w.last,
        }
    }
    pub(super) fn allows(&self, now: u64, ticket: u64, fallback: bool) -> bool {
        // Stable across retries of a waiting ticket. Sequential tickets
        // spread across all ten thousand buckets.
        let mut n = ticket.wrapping_add(0x9e3779b97f4a7c15);
        n = (n ^ (n >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        n = (n ^ (n >> 27)).wrapping_mul(0x94d049bb133111eb);
        (n ^ (n >> 31)) % 10000 < u64::from(self.policy.share_bps)
            && self.snapshot(now).replay().is_some_and(|r| {
                if fallback {
                    r.fallback_eligible
                } else {
                    r.eligible
                }
            })
    }
    pub(super) fn rejected(&self, diverted: bool) {
        let mut w = self.lock();
        if diverted {
            w.counts.diverted += 1;
        } else {
            w.counts.rejected += 1;
        }
    }
    pub(super) fn admitted(&self, fallback: bool) {
        let mut w = self.lock();
        w.counts.admitted += 1;
        w.counts.fallback_admitted += u64::from(fallback);
    }
    // A gateway key retry uses the existing reservation. Count it once
    // and test the budget without incrementing the admission denominator.
    pub(super) fn retry(&self, now: u64) -> bool {
        let mut w = self.lock();
        w.advance(now);
        let prospective = CanarySnapshot {
            version: 1,
            policy: self.policy,
            proof_current: w.until > w.last,
            counts: CanaryCounts {
                fallback_admitted: w.counts.fallback_admitted.saturating_add(1),
                ..w.counts
            },
        };
        if self.policy.max_fallback_bps == 0
            || w.counts.completed < 8
            || prospective.replay().is_none_or(|r| {
                !r.eligible
                    || r.fallback_availability_bps
                        .is_some_and(|up| up < self.policy.min_availability_bps)
            })
        {
            return false;
        }
        w.counts.fallback_admitted += 1;
        true
    }

    pub(super) fn complete(&self, meter: &Meter) {
        let mut w = self.lock();
        let c = &mut w.counts;
        let outcome = meter.outcome(meter.snapshot());
        if meter.external_peer == Some(false)
            || (meter.external_peer.is_none() && outcome.success())
            || outcome == CallOutcome::NotSent
        {
            c.excluded += 1;
            return;
        }
        let ok = u64::from(outcome.success());
        c.completed += 1;
        c.successful += ok;
        if meter.canary_fallback {
            c.fallback_completed += 1;
            c.fallback_successful += ok;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Canary {
        Canary::new(
            CanaryPolicy {
                share_bps: 500,
                min_availability_bps: 9000,
                max_fallback_bps: 2000,
            },
            0,
        )
    }
    #[test]
    fn synthetic_tickets_are_stable_and_retries_cannot_expand_the_budget() {
        let gate = fixture();
        gate.refresh(0, 1000);
        let accepted = || {
            (1..10001)
                .filter(|&id| gate.allows(1, id, false))
                .collect::<Vec<_>>()
        };
        let tickets = accepted();
        assert!((400..600).contains(&tickets.len()));
        assert_eq!(tickets, accepted());
        assert!(!gate.retry(1));
        {
            let mut window = gate.lock();
            window.counts.admitted = 9;
            window.counts.completed = 8;
            window.counts.successful = 8;
        }
        assert!(gate.retry(1));
        assert!(!gate.retry(1));
        gate.refresh(10, 0);
        assert!(!gate.allows(10, tickets[0], false));
        let snapshot = gate.snapshot(20);
        assert_eq!(snapshot.counts.fallback_admitted, 1);
        assert_eq!(snapshot.replay().unwrap().proof_uptime_bps, Some(5000));
    }

    #[test]
    fn zero_fallback_stays_closed_even_when_ratios_round_to_zero() {
        let mut gate = fixture();
        gate.policy.max_fallback_bps = 0;
        gate.refresh(0, 1000);
        {
            let mut w = gate.lock();
            w.counts.admitted = 20000;
            w.counts.completed = 20000;
            w.counts.successful = 20000;
        }
        let report = gate.snapshot(1).replay().unwrap();
        assert!(report.eligible && !report.fallback_eligible);
        assert!(!gate.retry(1));
    }
}
