//! One read-only mission projection. Distinguish shared result attribution
//! from measured per-run spend. IDs are local to this capture.
use super::capture::invalid;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    io,
    path::Path,
};
use term_contracts::mission::types::{
    Entity, Id, InputIntegrity, RunState, UsageCostSource, VerificationStatus,
};

const MAX: usize = 512;
const UNIT: u32 = 1_000_000;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Contributor {
    pub run: u32,
    pub provider: u32,
    pub model: u32,
    pub observed_model: bool,
    pub binding: u32,
    pub binding_revision: u64,
    pub runtime_version: Option<u32>,
    pub cost_usd_micros: Option<u64>,
    pub active_ms: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ResultRevision {
    pub candidate: u32,
    pub revision: u32,
    pub supersedes: Option<u32>,
    pub contributors: Vec<u32>,
    /// Number of distinct verified requirements linked to each source task.
    /// In contributor order. No requirement or task identifiers leave storage.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub coverage: Vec<u32>,
    pub unresolved: u32,
    pub passed: u32,
    pub failed: u32,
    pub accepted: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MissionTrace {
    pub contributors: Vec<Contributor>,
    pub results: Vec<ResultRevision>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Credit {
    pub run: u32,
    pub total_ppm: u64,
    pub verified_ppm: u64,
    pub passed_ppm: u64,
    pub accepted_ppm: u64,
}

#[derive(Debug, Serialize)]
pub struct Attribution {
    pub policy: &'static str,
    pub equal: Comparison,
    pub half: Comparison,
    pub verification_weighted: Comparison,
    pub trace: MissionTrace,
    pub credits: Vec<Credit>,
    pub unresolved_ppm: u64,
    pub measured_cost_usd_micros: u64,
    pub measured_runs: usize,
    pub total_active_ms: u64,
}

fn alias<T: Ord>(map: &mut BTreeMap<T, u32>, key: T) -> u32 {
    let next = map.len() as u32 + 1;
    *map.entry(key).or_insert(next)
}

pub(super) fn read(path: &Path, mission_id: &Id) -> io::Result<MissionTrace> {
    use rusqlite::{Connection, OpenFlags};
    let mut conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| invalid())?;
    let tx = conn.transaction().map_err(|_| invalid())?;
    let snapshot = term_storage::mission::queries::materialize(&tx, mission_id)
        .map_err(|_| invalid())?
        .ok_or_else(invalid)?;
    drop(tx);
    let mut runs = BTreeMap::new();
    let mut candidates = Vec::new();
    let mut checks = BTreeMap::<String, (u32, u32)>::new();
    let mut requirements = BTreeMap::new();
    let mut checked = BTreeMap::<String, BTreeSet<String>>::new();
    let mut accepted = None;
    for e in snapshot.entities {
        match e {
            Entity::Mission(m) if m.accepted_at.is_some() => accepted = m.candidate_id,
            Entity::Run(r) if r.state == RunState::Succeeded && r.binding_snapshot.is_some() => {
                runs.insert(r.id.to_string(), r);
            }
            Entity::Task(t) => {
                requirements.insert(
                    t.id.to_string(),
                    t.contract
                        .requirement_ids
                        .iter()
                        .map(Id::to_string)
                        .collect::<BTreeSet<_>>(),
                );
            }
            Entity::Candidate(c) => candidates.push(c),
            Entity::Verification(v) if v.input_integrity != InputIntegrity::Unknown => {
                let count = checks.entry(v.candidate_id.to_string()).or_default();
                match v.status {
                    VerificationStatus::Passed => count.0 += 1,
                    VerificationStatus::Failed => count.1 += 1,
                    _ => continue,
                }
                checked
                    .entry(v.candidate_id.to_string())
                    .or_default()
                    .extend(v.requirement_ids.iter().map(Id::to_string));
            }
            _ => (),
        }
    }
    candidates.sort_by(|a, b| (a.revision, a.id.as_str()).cmp(&(b.revision, b.id.as_str())));
    let mut providers = BTreeMap::new();
    let mut models = BTreeMap::new();
    let mut versions = BTreeMap::new();
    let mut bindings = BTreeMap::new();
    let mut run_ids = BTreeMap::new();
    let mut candidate_ids = BTreeMap::new();
    let mut contributors = vec![];
    let mut results = vec![];
    for c in candidates {
        let mut members = vec![];
        let mut unresolved = 0;
        for id in c
            .source_run_ids
            .iter()
            .map(Id::as_str)
            .collect::<BTreeSet<_>>()
        {
            let Some(run) = runs.get(id) else {
                unresolved += 1;
                continue;
            };
            let b = run.binding_snapshot.as_ref().ok_or_else(invalid)?;
            let number = alias(&mut run_ids, id.to_owned());
            let coverage = requirements
                .get(run.task_id.as_str())
                .zip(checked.get(c.id.as_str()))
                .map_or(0, |(a, b)| a.intersection(b).count() as u32);
            members.push((number, coverage));
            if number as usize <= contributors.len() {
                continue;
            }
            let provider = alias(&mut providers, &b.provider_id);
            let model = run.observed_model.as_ref().unwrap_or(&b.model_id);
            contributors.push(Contributor {
                run: number,
                provider,
                model: alias(&mut models, (provider, model)),
                observed_model: run.observed_model.is_some(),
                binding: alias(&mut bindings, b.id.as_str()),
                binding_revision: b.revision.get(),
                runtime_version: b.runtime_version.as_ref().map(|v| alias(&mut versions, v)),
                cost_usd_micros: run
                    .usage
                    .cost_usd_micros
                    .as_ref()
                    .filter(|_| run.usage.cost_source == UsageCostSource::Provider)
                    .map(|v| v.get()),
                active_ms: run.active_time_ms.get(),
            });
        }
        members.sort_unstable();
        let (members, coverage) = members.into_iter().unzip();
        let (passed, failed) = checks.get(c.id.as_str()).copied().unwrap_or_default();
        let supersedes = c
            .supersedes_id
            .as_ref()
            .map(|id| candidate_ids.get(id.as_str()).copied().ok_or_else(invalid))
            .transpose()?;
        let candidate = alias(&mut candidate_ids, c.id.to_string());
        results.push(ResultRevision {
            candidate,
            revision: c.revision,
            supersedes,
            contributors: members,
            coverage,
            unresolved,
            passed,
            failed,
            accepted: accepted.as_ref() == Some(&c.id),
        });
    }
    let trace = MissionTrace {
        contributors,
        results,
    };
    if !trace.valid() {
        return Err(invalid());
    }
    Ok(trace)
}

#[derive(Clone, Copy)]
enum Allocation {
    Equal,
    Half,
    Coverage,
}

impl MissionTrace {
    pub(super) fn valid(&self) -> bool {
        let n = self.contributors.len();
        let mut seen = BTreeSet::new();
        !self.results.is_empty()
            && self.results.len() <= MAX
            && n <= MAX
            && self.contributors.iter().enumerate().all(|(i, r)| {
                r.run as usize == i + 1
                    && [r.provider, r.model, r.binding]
                        .into_iter()
                        .all(|v| (1..=n).contains(&(v as usize)))
                    && r.runtime_version
                        .is_none_or(|v| (1..=n).contains(&(v as usize)))
            })
            && self.results.iter().filter(|r| r.accepted).count() <= 1
            && self.results.iter().enumerate().all(|(i, r)| {
                seen.extend(r.contributors.iter().copied());
                r.candidate as usize == i + 1
                    && r.contributors.len() <= MAX
                    && (r.coverage.is_empty()
                        || (r.coverage.len() == r.contributors.len()
                            && r.coverage
                                .iter()
                                .all(|v| *v <= 65535 && (*v == 0 || r.passed > 0 || r.failed > 0))))
                    && r.unresolved as usize <= MAX - r.contributors.len()
                    && r.contributors.windows(2).all(|p| p[0] < p[1])
                    && r.contributors
                        .iter()
                        .all(|v| (1..=n).contains(&(*v as usize)))
                    && r.supersedes.is_none_or(|v| {
                        v > 0
                            && v < r.candidate
                            && self.results[v as usize - 1].revision < r.revision
                    })
            })
            && seen.len() == n
    }

    fn allocate(&self, strategy: Allocation) -> (Vec<Credit>, u64) {
        let mut credits: Vec<_> = self
            .contributors
            .iter()
            .map(|r| Credit {
                run: r.run,
                ..Default::default()
            })
            .collect();
        let mut unresolved_ppm = 0;
        for r in &self.results {
            // The midpoint is the mean of the two *normalized* shares.
            // Scale to a common denominator before integer rounding.
            let count = (r.contributors.len() + r.unresolved as usize) as u64;
            let sum = count + r.coverage.iter().map(|&n| u64::from(n)).sum::<u64>();
            let weights: Vec<u64> = (0..count as usize)
                .map(|i| {
                    let w = 1 + u64::from(r.coverage.get(i).copied().unwrap_or(0));
                    match strategy {
                        Allocation::Equal => 1,
                        Allocation::Half => sum + count * w,
                        Allocation::Coverage => w,
                    }
                })
                .collect();
            let n = weights.iter().sum::<u64>().max(1);
            let mut remaining = UNIT;
            // Floor the quotas, then give leftover ppm to the largest
            // fractional parts. Stable run order breaks ties; unknowns last.
            let mut quotas: Vec<_> = weights.into_iter().map(|w| u64::from(UNIT) * w).collect();
            let residual = u64::from(UNIT) - quotas.iter().map(|q| q / n).sum::<u64>();
            let mut order: Vec<_> = (0..quotas.len()).collect();
            order.sort_by_key(|&i| std::cmp::Reverse(quotas[i] % n));
            for i in order.into_iter().take(residual as usize) {
                quotas[i] += n;
            }
            for (i, run) in r.contributors.iter().enumerate() {
                let amount = (quotas[i] / n) as u32;
                remaining -= amount;
                let row = &mut credits[*run as usize - 1];
                row.total_ppm += u64::from(amount);
                if r.passed > 0 || r.failed > 0 {
                    row.verified_ppm += u64::from(amount);
                }
                if r.passed > 0 && r.failed == 0 {
                    row.passed_ppm += u64::from(amount);
                }
                if r.accepted {
                    row.accepted_ppm += u64::from(amount);
                }
            }
            unresolved_ppm += u64::from(remaining);
        }
        (credits, unresolved_ppm)
    }

    pub(super) fn attribution(self) -> Attribution {
        let (credits, unresolved_ppm) = self.allocate(Allocation::Equal);
        let (weighted, unknown) = self.allocate(Allocation::Coverage);
        let (half, half_unknown) = self.allocate(Allocation::Half);
        Attribution {
            half: self.compare(&half, half_unknown),
            policy: "equal_v1",
            equal: self.compare(&credits, unresolved_ppm),
            verification_weighted: self.compare(&weighted, unknown),
            measured_runs: self
                .contributors
                .iter()
                .filter(|r| r.cost_usd_micros.is_some())
                .count(),
            measured_cost_usd_micros: self
                .contributors
                .iter()
                .filter_map(|r| r.cost_usd_micros)
                .fold(0, u64::saturating_add),
            total_active_ms: self
                .contributors
                .iter()
                .map(|r| r.active_ms)
                .fold(0, u64::saturating_add),
            trace: self,
            credits,
            unresolved_ppm,
        }
    }
}

/// Credit-weighted service metrics. Physical spend and run counts remain
/// invariant. A shared run may contribute to several distinct revisions.
#[derive(Debug, Serialize)]
pub struct Comparison {
    pub credits: Vec<Credit>,
    pub unresolved_ppm: u64,
    pub measured_ppm: u64,
    pub mean_cost_usd_micros: Option<u64>,
    pub mean_active_ms: Option<u64>,
    pub p95_active_ms: Option<u64>,
    pub service_milli_runs_per_second: Option<u64>,
    pub quality_bps: Option<u32>,
    pub verification_pass_bps: Option<u32>,
    pub by_run: Vec<RunRates>,
}

#[derive(Debug, Serialize)]
pub struct RunRates {
    pub run: u32,
    pub quality_bps: Option<u32>,
    pub verification_pass_bps: Option<u32>,
}

impl MissionTrace {
    fn compare(&self, credits: &[Credit], unresolved_ppm: u64) -> Comparison {
        let mut measured_ppm = 0;
        let mut cost = 0u128;
        let mut time = 0u128;
        let mut times = vec![];
        let mut total = 0;
        let mut passed = 0;
        let mut verified = 0;
        let mut accepted = 0;
        let mut by_run = vec![];
        // With no accepted result yet, absence of adoption is unknown.
        let reviewed = self.results.iter().any(|r| r.accepted);
        let rate = |v: u64, n: u64| (v * 10000).checked_div(n).map(|x| x as u32);
        let quality = |ok, checks, adopted, n| {
            if reviewed {
                rate(ok + adopted, checks + n)
            } else {
                rate(ok, checks)
            }
        };
        for (r, c) in self.contributors.iter().zip(credits) {
            let w = c.total_ppm;
            total += w;
            if let Some(price) = r.cost_usd_micros {
                measured_ppm += w;
                cost += u128::from(w) * u128::from(price);
            }
            time += u128::from(w) * u128::from(r.active_ms);
            times.push((r.active_ms, w));
            accepted += c.accepted_ppm;
            passed += c.passed_ppm;
            verified += c.verified_ppm;
            by_run.push(RunRates {
                run: r.run,
                quality_bps: quality(c.passed_ppm, c.verified_ppm, c.accepted_ppm, w),
                verification_pass_bps: rate(c.passed_ppm, c.verified_ppm),
            });
        }
        times.sort_unstable();
        let mut cumulative = 0;
        let p95_active_ms = times.into_iter().find_map(|(ms, w)| {
            cumulative += w;
            (total > 0 && cumulative * 100 >= total * 95).then_some(ms)
        });
        Comparison {
            credits: credits.to_vec(),
            unresolved_ppm,
            measured_ppm,
            mean_cost_usd_micros: cost.checked_div(u128::from(measured_ppm)).map(|v| v as u64),
            mean_active_ms: time.checked_div(u128::from(total)).map(|v| v as u64),
            p95_active_ms,
            service_milli_runs_per_second: (u128::from(total) * 1_000_000)
                .checked_div(time)
                .map(|v| v as u64),
            quality_bps: quality(passed, verified, accepted, total),
            verification_pass_bps: rate(passed, verified),
            by_run,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unknown_contributors_keep_their_share_and_cycles_are_invalid() {
        let mut trace = MissionTrace {
            contributors: vec![Contributor {
                run: 1,
                provider: 1,
                model: 1,
                binding: 1,
                binding_revision: 9,
                runtime_version: None,
                observed_model: false,
                cost_usd_micros: None,
                active_ms: 4,
            }],
            results: vec![ResultRevision {
                candidate: 1,
                revision: 1,
                supersedes: None,
                contributors: vec![1],
                coverage: vec![],
                unresolved: 2,
                passed: 1,
                failed: 1,
                accepted: false,
            }],
        };
        assert!(trace.valid());
        let replay = trace.clone().attribution();
        assert_eq!(replay.unresolved_ppm, 666666);
        assert_eq!(replay.credits[0].verified_ppm, 333334);
        assert_eq!(replay.credits[0].passed_ppm, 0);
        trace.results[0].supersedes = Some(1);
        assert!(!trace.valid());
        trace.results[0].supersedes = None;
        trace.results[0].contributors.push(1);
        assert!(!trace.valid());
    }
}
