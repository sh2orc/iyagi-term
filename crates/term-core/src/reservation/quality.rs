//! Downstream evidence is independent of syntactic validity. A proposal with
//! three labels still contributes only one observation to the confidence.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutcomeLabels {
    pub adopted: Option<bool>,
    pub reworked: Option<bool>,
    pub verified: Option<bool>,
}

impl OutcomeLabels {
    pub(super) fn vote(self) -> Option<u32> {
        let mut n = 0;
        let mut good = 0u32;
        for value in [self.adopted, self.reworked.map(|v| !v), self.verified]
            .into_iter()
            .flatten()
        {
            good += u32::from(value);
            n += 1;
        }
        (good * 10_000).checked_div(n)
    }

    pub(super) fn merge(&mut self, update: Self) -> bool {
        let mut next = *self;
        for (slot, value) in [
            (&mut next.adopted, update.adopted),
            (&mut next.reworked, update.reworked),
            (&mut next.verified, update.verified),
        ] {
            if value.is_some() {
                if slot.is_some() && *slot != value {
                    return false;
                }
                *slot = value;
            }
        }
        if next == *self {
            return false;
        }
        *self = next;
        true
    }
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QualityScore {
    pub samples: u32,
    pub reviews: u32,
    pub adopted: u32,
    pub rework_checks: u32,
    pub reworked: u32,
    pub checks: u32,
    pub passed: u32,
    pub verification_bps: Option<u32>,
    pub confidence_bps: u32,
    pub score_bps: Option<u32>,
}

impl QualityScore {
    pub const MIN_SAMPLES: u32 = 4;
    pub(super) const PRIOR: u32 = 4000;
    pub(super) const FALLBACK: u32 = 3500;

    pub fn from_labels(labels: impl IntoIterator<Item = OutcomeLabels>) -> Self {
        let mut q = Self::default();
        let mut sum = 0;
        for label in labels.into_iter().take(512) {
            if let Some(adopted) = label.adopted {
                q.reviews += 1;
                q.adopted += u32::from(adopted);
            }
            if let Some(reworked) = label.reworked {
                q.rework_checks += 1;
                q.reworked += u32::from(reworked);
            }
            if let Some(passed) = label.verified {
                q.checks += 1;
                q.passed += u32::from(passed);
            }
            if let Some(vote) = label.vote() {
                sum += vote;
                q.samples += 1;
            }
        }
        q.verification_bps = (q.passed * 10_000).checked_div(q.checks);
        q.confidence_bps = q.samples * 10_000 / (q.samples + Self::MIN_SAMPLES);
        if q.samples > 0 {
            let score = (sum + Self::PRIOR * Self::MIN_SAMPLES) / (q.samples + Self::MIN_SAMPLES);
            q.score_bps = Some(if q.samples < Self::MIN_SAMPLES {
                score.min(Self::PRIOR)
            } else {
                score
            });
        }
        q
    }

    pub(super) fn valid(&self) -> bool {
        let n = self.samples;
        n <= 64
            && self.adopted <= self.reviews
            && self.reviews <= n
            && self.reworked <= self.rework_checks
            && self.rework_checks <= n
            && self.passed <= self.checks
            && self.checks <= n
            && self.reviews + self.rework_checks + self.checks >= n
            && self.verification_bps == (self.passed * 10_000).checked_div(self.checks)
            && self.confidence_bps == n * 10_000 / (n + Self::MIN_SAMPLES)
            && self.score_bps.is_some() == (n != 0)
            && self.score_bps.is_none_or(|v| {
                v <= if n < Self::MIN_SAMPLES {
                    Self::PRIOR
                } else {
                    10_000
                }
            })
    }

    pub(super) fn empty(&self) -> bool {
        *self == Self::default()
    }

    pub(super) fn penalty(self) -> u64 {
        4 * u64::from(10_000u32.saturating_sub(self.score_bps.unwrap_or(Self::PRIOR)))
    }

    pub(super) fn meets(self, minimum: u32) -> bool {
        self.samples >= Self::MIN_SAMPLES && self.score_bps.is_some_and(|v| v >= minimum)
    }
}

impl ResourceLease {
    /// A local session digest. Never export the stable value.
    pub fn bind_session(&self, digest: [u8; 16]) {
        self.with_meter(|m| m.session = Some(digest));
    }

    /// A local, opaque join key, never the raw proposal ID.
    pub fn bind_proposal(&self, token: [u8; 16]) {
        self.with_meter(|m| m.proposal = Some(token));
    }
}

impl ReservationLedger {
    /// Attach a delayed decision to the last successful response of this
    /// proposal. No backdating, conflicting replacements or duplicate votes.
    pub fn label_proposal(&self, token: [u8; 16], labels: OutcomeLabels) -> bool {
        let mut state = self.lock();
        let history = &mut state.resources.history;
        if !history.models.label(token, labels, (self.model_time)()) {
            return false;
        }
        history.models.bump_generation();
        if let Some(dirty) = &history.dirty {
            let _ = dirty.try_send(());
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_outcomes_do_not_vote_or_multiply_confidence() {
        let unknown = OutcomeLabels::default();
        let positive = OutcomeLabels {
            adopted: Some(true),
            reworked: Some(false),
            verified: Some(true),
        };
        let negative = OutcomeLabels {
            adopted: Some(false),
            reworked: Some(true),
            verified: Some(false),
        };
        let sparse = QualityScore::from_labels([positive, unknown, unknown]);
        assert_eq!(
            (sparse.samples, sparse.score_bps, sparse.confidence_bps),
            (1, Some(4000), 2000)
        );
        assert!(!sparse.meets(1));
        let full = QualityScore::from_labels([positive; 4]);
        assert_eq!((full.score_bps, full.confidence_bps), (Some(7000), 5000));
        assert!(full.meets(7000));
        let mixed = QualityScore::from_labels([
            positive,
            negative,
            positive,
            OutcomeLabels {
                adopted: Some(true),
                ..unknown
            },
        ]);
        assert_eq!(
            (
                mixed.samples,
                mixed.adopted,
                mixed.reworked,
                mixed.checks,
                mixed.verification_bps
            ),
            (4, 3, 1, 3, Some(6666))
        );
        assert_eq!(mixed.score_bps, Some(5750));
        assert!(QualityScore::from_labels([negative; 4]).penalty() > mixed.penalty());
        assert_eq!(QualityScore::from_labels([unknown]).score_bps, None);
    }
}
