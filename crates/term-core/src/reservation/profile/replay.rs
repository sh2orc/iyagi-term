//! Deterministic FIFO counterfactual. Only completed calls may train a
//! prediction. Service times are fixed; no provider requests are sent.
use super::*;

#[derive(Debug, Default, Serialize)]
pub struct ReplayMetrics {
    pub admitted: usize,
    pub rejected: usize,
    pub mean_absolute_error_bytes: u64,
    pub underestimated: usize,
    pub wait_p95_ms: u64,
    pub calls_per_second: f64,
}

#[derive(Debug, Serialize, Default)]
pub struct ReplayReport {
    pub analysis: signals::cohort::Analysis,
    pub exact_bucket_v1: ReplayMetrics,
    pub revision_aware_v2: ReplayMetrics,
    pub calibrated_v3: ReplayMetrics,
    pub routing: RoutingReport,
}

struct Running {
    finish: u64,
    cost: AdmissionRequest,
    row: Observation,
}

impl ModelHistory {
    pub fn replay(&self, budget: AdmissionRequest, concurrency: usize) -> Option<ReplayReport> {
        if !self.is_valid()
            || (self.rows.is_empty() && self.attempts.is_empty())
            || budget.cpu_slots == 0
            || concurrency == 0
        {
            return None;
        }
        let mut trace: Vec<_> = self.rows.iter().collect();
        trace.sort_by_key(|row| row.arrival_ms);
        Some(ReplayReport {
            analysis: signals::cohort::analyze(self),
            exact_bucket_v1: simulate(&trace, budget, concurrency, Mode::Exact),
            revision_aware_v2: simulate(&trace, budget, concurrency, Mode::Revision),
            calibrated_v3: simulate(&trace, budget, concurrency, Mode::Calibrated),
            routing: self.report(self.attempts.back().map_or(0, |a| a.at)),
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Exact,
    Revision,
    Calibrated,
}

fn simulate(
    trace: &[&Observation],
    budget: AdmissionRequest,
    concurrency: usize,
    mode: Mode,
) -> ReplayMetrics {
    if trace.is_empty() {
        return ReplayMetrics::default();
    }
    let v2 = mode != Mode::Exact;
    let calibrate = mode == Mode::Calibrated;
    let mut history = ModelHistory::default();
    let mut running: Vec<Running> = Vec::new();
    let mut now = trace[0].arrival_ms;
    let mut end = now;
    let mut waits = Vec::new();
    let mut error = 0u128;
    let mut underestimated = 0;
    for (i, &input) in trace.iter().enumerate() {
        now = now.max(input.arrival_ms);
        let mut key = input.key;
        // The response may have used a different transport. Admission
        // can see only the request flag. Train on the actual transport.
        key.streaming = v2 && input.requested_streaming;
        loop {
            running.sort_by_key(|call| call.finish);
            let done = running.partition_point(|call| call.finish <= now);
            for call in running.drain(..done) {
                if v2 {
                    history.update(call.row, calibrate);
                } else {
                    history.append(call.row);
                }
            }
            let cost = if v2 {
                history.predict(input.class, key, budget.cpu_slots, true, now, calibrate)
            } else {
                let mut evidence = Evidence::default();
                for row in &history.rows {
                    if row.key == key && row.class == input.class {
                        evidence.observe(row);
                    }
                }
                let mut old = evidence.conservative();
                if evidence.count >= MIN_SAMPLES {
                    old = evidence.forecast.estimate.unwrap_or(old);
                }
                old.cpu_slots = old.cpu_slots.min(budget.cpu_slots);
                old
            };
            if cost.reservation_bytes > budget.reservation_bytes {
                break;
            }
            let bytes: u64 = running.iter().map(|c| c.cost.reservation_bytes).sum();
            let slots: u64 = running.iter().map(|c| u64::from(c.cost.cpu_slots)).sum();
            if running.len() >= concurrency
                || bytes + cost.reservation_bytes > budget.reservation_bytes
                || slots + u64::from(cost.cpu_slots) > u64::from(budget.cpu_slots)
            {
                now = running[0].finish;
                continue;
            }
            waits.push(now - input.arrival_ms);
            error += u128::from(cost.reservation_bytes.abs_diff(input.peak));
            underestimated += usize::from(cost.reservation_bytes < input.peak);
            let finish = now.saturating_add(input.wall_ms.max(1));
            end = end.max(finish);
            let mut row = input.clone();
            row.key.streaming = v2 && input.key.streaming;
            row.retired = false;
            row.order = i as u64 + 1;
            row.completed_ms = finish;
            row.reserved = cost.reservation_bytes;
            if !v2 {
                row.revision = ModelRevision::default();
            }
            running.push(Running { finish, cost, row });
            break;
        }
    }
    waits.sort_unstable();
    let admitted = waits.len();
    ReplayMetrics {
        admitted,
        rejected: trace.len() - admitted,
        mean_absolute_error_bytes: (error / admitted.max(1) as u128) as u64,
        underestimated,
        wait_p95_ms: waits
            .get((admitted * 95).div_ceil(100).saturating_sub(1))
            .copied()
            .unwrap_or(0),
        calls_per_second: admitted as f64 * 1000.0 / (end - trace[0].arrival_ms).max(1) as f64,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_cannot_predict_using_a_future_transport_change() {
        let mut history = ModelHistory::default();
        for i in 0..4 {
            history.insert(Observation {
                key: ModelKey::route([1; 16], [2; 32], true, 100),
                requested_streaming: i != 3,
                class: ResourceClass::Gateway,
                revision: ModelRevision::default(),
                retired: false,
                arrival_ms: i * 20,
                completed_ms: i * 20 + 10,
                order: i,
                cost_usd_micros: None,
                reserved: COLD_CALL_BYTES,
                peak: 4 << 20,
                cpu_ms: 1,
                wall_ms: 10,
            });
        }
        let limits = AdmissionRequest {
            reservation_bytes: 64 << 20,
            cpu_slots: 2,
        };
        let result = history.replay(limits, 2).unwrap();
        assert_eq!(result.revision_aware_v2.mean_absolute_error_bytes, 28 << 20);
        assert!(result.exact_bucket_v1.mean_absolute_error_bytes < 28 << 20);
    }

    #[test]
    fn calibrated_replay_reduces_sparse_cost_and_queueing_and_detects_silent_shifts() {
        let mut history = ModelHistory::default();
        let key = ModelKey::new([9; 32], 50);
        let class = ResourceClass::Writer;
        for i in 0..5 {
            history.insert(Observation {
                key,
                requested_streaming: false,
                class,
                revision: ModelRevision::default(),
                retired: false,
                arrival_ms: if i == 0 { 0 } else { 10 },
                completed_ms: 10 + i * 10,
                order: i + 1,
                cost_usd_micros: None,
                reserved: COLD_CALL_BYTES,
                peak: 4 << 20,
                cpu_ms: 1,
                wall_ms: 10,
            });
        }
        let report = history
            .replay(
                AdmissionRequest {
                    reservation_bytes: COLD_CALL_BYTES,
                    cpu_slots: 4,
                },
                4,
            )
            .unwrap();
        let (before, after) = (report.revision_aware_v2, report.calibrated_v3);
        assert_eq!(before.admitted, after.admitted);
        assert!(after.mean_absolute_error_bytes < before.mean_absolute_error_bytes);
        assert!(after.calls_per_second > before.calls_per_second);
        assert!(after.wait_p95_ms < before.wait_p95_ms);
        assert_eq!(after.underestimated, 0);
        for i in 0..3 {
            let mut row = history.rows.back().unwrap().clone();
            row.peak = 48 << 20;
            row.order += 1;
            row.completed_ms += 10;
            history.insert(row);
            assert_eq!(
                history.rows.iter().filter(|r| r.retired).count(),
                if i == 2 { 5 } else { 0 }
            );
        }
        assert!(
            history
                .predict(class, key, 4, true, 100, true)
                .reservation_bytes
                >= 48 << 20
        );
    }

    #[test]
    fn replay_waits_for_completion_before_training_and_counts_rejections() {
        let mut history = ModelHistory::default();
        for order in 1..=5 {
            history.insert(Observation {
                key: ModelKey::new([1; 32], 100),
                class: ResourceClass::Writer,
                revision: ModelRevision::default(),
                requested_streaming: false,
                retired: false,
                arrival_ms: 100,
                completed_ms: 110,
                order,
                cost_usd_micros: None,
                reserved: COLD_CALL_BYTES,
                peak: 4 << 20,
                cpu_ms: 1,
                wall_ms: 10,
            });
        }
        let limits = AdmissionRequest {
            reservation_bytes: 64 << 20,
            cpu_slots: 4,
        };
        let measured = history.replay(limits, 4).unwrap().revision_aware_v2;
        assert_eq!(measured.wait_p95_ms, 20);
        assert_eq!(measured.admitted, 5);
        assert_eq!(measured.rejected, 0);
        assert_eq!(measured.calls_per_second, 5000.0 / 30.0);
        // Four simultaneous or second-wave admissions see fewer than three completions.
        assert_eq!(
            measured.mean_absolute_error_bytes,
            // Decay leaves 616 KiB headroom after four 4 MiB peaks.
            (((4 * 28) << 20) + (616 << 10)) / 5
        );
        let tiny = AdmissionRequest {
            reservation_bytes: 4 << 20,
            ..limits
        };
        assert_eq!(
            history.replay(tiny, 4).unwrap().revision_aware_v2.rejected,
            5
        );
    }
}
