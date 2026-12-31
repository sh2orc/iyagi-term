use term_contracts::defaults::load_spec_defaults;
use term_contracts::metrics::PressureLevel;
use term_core::reservation::{
    ModelKey, ModelRevision, ReservationOptions, ResourceClass, ResourceLease, UsageSample,
    COLD_CALL_BYTES, MODEL_TTL_MS,
};
use term_core::{AdmissionConfig, AdmissionHost, Clock, FakeClock, ReservationLedger};

const CLASS: ResourceClass = ResourceClass::Writer;

fn ledger(clock: &FakeClock) -> ReservationLedger {
    let time = clock.clone();
    ReservationLedger::with_model_time(
        AdmissionConfig {
            managed_concurrency: 2,
            ..AdmissionConfig::from_defaults(&load_spec_defaults().unwrap(), 16)
        },
        move || time.now_ms(),
    )
}

fn route(provider: u8, endpoint: u8, streaming: bool, size: usize) -> ModelKey {
    ModelKey::route([provider; 16], [endpoint; 32], streaming, size)
}

fn start(
    ledger: &ReservationLedger,
    key: ModelKey,
    provider: u8,
    model: u8,
    bytes: u64,
) -> ResourceLease {
    let lease = ledger
        .waiter()
        .with_options(ReservationOptions {
            class: CLASS,
            ..Default::default()
        })
        .acquire_model(key, true, || AdmissionHost {
            total_bytes: 16 << 30,
            available_bytes: Some(12 << 30),
            sample_age_ms: 0,
            reconciliation_required: false,
            pressure: PressureLevel::Normal,
        })
        .unwrap();
    lease.model_response(
        ModelRevision {
            provider: Some([provider; 16]),
            model: Some([model; 16]),
        },
        false,
    );
    lease.record(Some(UsageSample {
        cpu_ms: 1,
        resident_bytes: bytes,
    }));
    lease
}

#[test]
fn revisions_retire_all_related_buckets_without_rollback_from_concurrent_calls() {
    let clock = FakeClock::new();
    let l = ledger(&clock);
    let key = route(1, 1, false, 512);
    let other = route(1, 2, false, 512);
    let cost = |key| l.estimate_model(CLASS, key).reservation_bytes;
    for _ in 0..3 {
        drop(start(&l, key, 1, 1, 5 << 20));
        drop(start(&l, other, 1, 1, 7 << 20));
    }
    assert!(cost(key) < COLD_CALL_BYTES && cost(other) < COLD_CALL_BYTES);
    assert_eq!(cost(route(2, 1, false, 512)), COLD_CALL_BYTES);
    assert_eq!(cost(route(1, 1, true, 512)), COLD_CALL_BYTES);
    let slow = start(&l, key, 1, 1, 120 << 20);
    std::thread::scope(|scope| {
        scope.spawn(|| drop(start(&l, key, 1, 2, 6 << 20)));
    });
    drop(slow);
    assert_eq!(cost(key), 16 << 20);
    assert!(cost(other) < COLD_CALL_BYTES);
    drop(start(&l, key, 1, 1, 5 << 20));
    assert_eq!(cost(key), 16 << 20);
    drop(start(&l, key, 2, 1, 5 << 20));
    assert_eq!(cost(other), COLD_CALL_BYTES);
    assert_eq!(l.active_count(), 0);
    let restored = ledger(&clock);
    assert!(restored.restore_model_history(l.model_history()));
    assert_eq!(
        restored.estimate_model(CLASS, key).reservation_bytes,
        16 << 20
    );
}

#[test]
fn sparse_fallback_needs_more_evidence_at_distance_and_expires_at_ttl() {
    let clock = FakeClock::new();
    let l = ledger(&clock);
    let key = route(1, 1, false, 1024);
    let cost = |size| {
        l.estimate_model(CLASS, route(1, 1, false, size))
            .reservation_bytes
    };
    drop(start(&l, key, 1, 1, 48 << 20));
    assert_eq!(cost(1025), COLD_CALL_BYTES);
    drop(start(&l, key, 1, 1, 48 << 20));
    assert!(cost(1025) > cost(1024));
    assert_eq!(cost(8193), COLD_CALL_BYTES);
    for _ in 0..2 {
        drop(start(&l, key, 1, 1, 48 << 20));
    }
    assert!(cost(8193) > cost(1025));
    assert_eq!(cost(65537), COLD_CALL_BYTES);
    let snapshot = l.model_history();
    clock.advance(MODEL_TTL_MS - 1);
    assert!(cost(1024) > COLD_CALL_BYTES);
    clock.advance(1);
    assert_eq!(cost(1024), COLD_CALL_BYTES);
    assert_eq!(cost(1025), COLD_CALL_BYTES);
    let after = ledger(&clock);
    assert!(after.restore_model_history(snapshot));
    assert_eq!(
        after.estimate_model(CLASS, key).reservation_bytes,
        COLD_CALL_BYTES
    );
}

#[test]
fn dispatch_slo_denies_unknown_price_and_slow_model_before_reserving_or_resizing() {
    use term_core::reservation::{DispatchPolicy, Quote};
    let mut policy = DispatchPolicy::default();
    policy.http.max_cost_usd_micros = Some(50);
    policy.http.min_calls_per_minute = Some(60);
    let fast = route(1, 1, false, 100);
    let slow = route(1, 2, false, 100);
    let unknown = route(2, 1, false, 100);
    policy.quote(
        fast,
        Quote {
            cost_usd_micros: Some(50),
            bootstrap_ms: Some(1000),
        },
    );
    policy.quote(
        slow,
        Quote {
            cost_usd_micros: Some(10),
            bootstrap_ms: Some(1001),
        },
    );
    let l = ledger(&FakeClock::new()).with_dispatch_policy(policy);
    let mut waiter = l.waiter().with_options(ReservationOptions {
        class: CLASS,
        ..Default::default()
    });
    let host = || AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        sample_age_ms: 0,
        reconciliation_required: false,
        pressure: PressureLevel::Normal,
    };
    for key in [slow, unknown] {
        assert!(waiter.acquire_model(key, true, host).is_err());
        assert_eq!(l.active_count(), 0);
    }
    let lease = waiter.acquire_model(fast, true, host).unwrap();
    assert!(lease.revalidate_model(slow, 100, host).is_err());
    lease.model_cost(51);
    lease.record(Some(UsageSample {
        cpu_ms: 1,
        resident_bytes: 4 << 20,
    }));
    assert_eq!(l.active_count(), 1);
    drop(lease);
    assert_eq!(l.model_offer(CLASS, fast).cost_usd_micros, Some(51));
    assert!(waiter.acquire_model(fast, true, host).is_err());
    assert_eq!(l.active_count(), 0);
}

#[test]
fn concurrent_ranked_admission_selects_and_observes_one_route_per_lease() {
    use term_core::reservation::{CallOutcome, DispatchPolicy, Preference, Quote};
    let clock = FakeClock::new();
    let routes = [1, 2].map(|p| (route(p, p, false, 500), true));
    let mut policy = DispatchPolicy::default();
    policy.http.prefer = Preference::Balanced;
    policy.http.max_cost_usd_micros = Some(100);
    for (key, _) in routes {
        policy.quote(
            key,
            Quote {
                cost_usd_micros: Some(10),
                bootstrap_ms: Some(1000),
            },
        );
    }
    let ledger = ledger(&clock).with_dispatch_policy(policy);
    let waiter = || {
        ledger.waiter().with_options(ReservationOptions {
            class: CLASS,
            ..Default::default()
        })
    };
    let host = || AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        sample_age_ms: 0,
        reconciliation_required: false,
        pressure: PressureLevel::Normal,
    };
    let barrier = std::sync::Barrier::new(2);
    let acquire = || {
        barrier.wait();
        waiter().acquire_ranked(routes, true, host).unwrap()
    };
    let mut active = std::thread::scope(|scope| {
        let workers = [scope.spawn(acquire), scope.spawn(acquire)];
        workers.map(|worker| worker.join().unwrap())
    });
    active.sort_by_key(|(_, i)| *i);
    assert_eq!((active[0].1, active[1].1), (0, 1));
    assert_eq!(ledger.active_count(), 2);
    assert!(waiter().acquire_ranked(routes, true, host).is_err());
    assert!(ledger.routing_report().providers.is_empty());
    active[0].0.call_outcome(CallOutcome::Invalid);
    active[1].0.call_outcome(CallOutcome::Valid);
    active[1].0.model_cost(10);
    drop(active);
    assert_eq!(ledger.active_count(), 0);
    for outcome in [
        CallOutcome::Timeout,
        CallOutcome::Failed,
        CallOutcome::Invalid,
        CallOutcome::NotSent,
        CallOutcome::Cancelled,
    ] {
        let lease = waiter().acquire_model(routes[0].0, true, host).unwrap();
        lease.call_outcome(outcome);
    }
    assert!(waiter()
        .with_failover(true)
        .acquire_model(routes[0].0, true, host)
        .is_err());
    let (lease, index) = waiter().acquire_ranked(routes, true, host).unwrap();
    assert_eq!(index, 1);
    lease.call_outcome(CallOutcome::Valid);
    drop(lease);
    assert_eq!(ledger.active_count(), 0);
    let capture = ledger.model_history();
    let report = capture
        .replay(
            term_core::AdmissionRequest {
                reservation_bytes: COLD_CALL_BYTES,
                cpu_slots: 2,
            },
            2,
        )
        .unwrap();
    assert_eq!(report.calibrated_v3.admitted, 0);
    let routing = report.routing;
    assert_eq!(routing.providers.len(), 2);
    let bad = routing.providers[0].stats;
    assert_eq!(
        (bad.reservations, bad.failures, bad.not_sent, bad.cancelled),
        (6, 4, 1, 1)
    );
    assert_eq!(
        (bad.quality_bps, bad.failure_bps, bad.violation_bps),
        (Some(0), Some(10000), Some(10000))
    );
    let good = routing.providers[1].stats;
    assert_eq!(
        (
            good.completed,
            good.unmeasured,
            good.slo_unknown,
            good.backup_attempts
        ),
        (2, 2, 1, 2)
    );
    assert_eq!(routing.rankings.len(), 3);
    for r in &routing.rankings {
        assert_eq!(r.order[0], r.selected);
        assert_eq!(r.baseline_order, [0, 1]);
    }
    let last = routing.rankings.last().unwrap();
    assert_eq!(last.order, [1, 0]);
    assert!(!last.fallback_allowed);
    assert_eq!(last.prior_stats[1].completed, 1);
    clock.advance(MODEL_TTL_MS);
    assert!(ledger.routing_report().providers.is_empty());
    assert!(!ledger
        .model_offer(CLASS, routes[0].0)
        .stats
        .avoid_fallback());
}

#[test]
fn deadline_overrides_late_success_but_not_an_unsent_reservation() {
    use std::time::Duration;
    use term_core::reservation::CallOutcome;
    let ledger = ledger(&FakeClock::new());
    let key = route(1, 1, false, 100);
    for outcome in [CallOutcome::Valid, CallOutcome::NotSent] {
        let lease = start(&ledger, key, 1, 1, 8 << 20);
        lease.begin_execution(Some(Duration::from_secs(1)));
        lease.call_outcome(outcome);
        lease.restore_elapsed(Duration::from_secs(2));
        assert!(lease.usage().expired);
    }
    assert_eq!(ledger.active_count(), 0);
    assert_eq!(ledger.prediction_stats(CLASS).samples, 0);
    let stats = ledger.routing_report().providers[0].stats;
    assert_eq!(
        (
            stats.reservations,
            stats.not_sent,
            stats.completed,
            stats.timeouts
        ),
        (2, 1, 1, 1)
    );
    assert_eq!(stats.failure_bps, Some(10000));
    assert_eq!(stats.quality_bps, None);
    assert!(stats.latency_p95_ms.unwrap() >= 2000);
}

#[test]
fn quality_labels_merge_once_and_invalidate_on_revision_and_ttl() {
    use term_core::reservation::OutcomeLabels;
    let clock = FakeClock::new();
    let l = ledger(&clock);
    let key = route(1, 1, false, 200);
    let other = route(1, 2, false, 200);
    let token = [28; 16];
    let sample = |key, provider, model, id| {
        let call = start(&l, key, provider, model, 4 << 20);
        call.bind_proposal(id);
    };
    sample(key, 1, 1, token);
    let labels = OutcomeLabels::default();
    let updates = [
        OutcomeLabels {
            adopted: Some(true),
            ..labels
        },
        OutcomeLabels {
            reworked: Some(false),
            ..labels
        },
        OutcomeLabels {
            verified: Some(true),
            ..labels
        },
    ];
    let barrier = std::sync::Barrier::new(4);
    std::thread::scope(|scope| {
        for label in updates.into_iter().chain([updates[0]]) {
            let l = &l;
            let barrier = &barrier;
            scope.spawn(move || {
                barrier.wait();
                l.label_proposal(token, label)
            });
        }
    });
    assert_eq!(l.model_history().generation(), 4);
    assert!(!l.label_proposal(
        token,
        OutcomeLabels {
            verified: Some(false),
            ..labels
        }
    ));
    let stats = |key| l.model_offer(CLASS, key).stats.quality;
    let q = stats(key);
    assert_eq!(
        (q.samples, q.reviews, q.rework_checks, q.passed),
        (1, 1, 1, 1)
    );
    assert_eq!(stats(other).samples, 0);
    sample(other, 1, 1, [3; 16]);
    assert!(l.label_proposal([3; 16], updates[1]));
    let old = start(&l, key, 1, 1, 4 << 20);
    old.bind_proposal([5; 16]);
    sample(key, 1, 2, [4; 16]);
    drop(old);
    assert_eq!((stats(key).samples, stats(other).samples), (0, 1));
    assert!(!l.label_proposal(token, updates[1]));
    assert!(!l.label_proposal([5; 16], updates[1]));
    assert!(l.label_proposal([4; 16], updates[1]));
    sample(other, 2, 1, [6; 16]);
    assert_eq!((stats(key).samples, stats(other).samples), (0, 0));
    assert!(l.label_proposal([6; 16], updates[1]));
    let restored = ledger(&clock);
    assert!(restored.restore_model_history(l.model_history()));
    assert_eq!(restored.model_offer(CLASS, other).stats.quality.samples, 1);
    clock.advance(MODEL_TTL_MS);
    assert_eq!(restored.model_offer(CLASS, other).stats.quality.samples, 0);
    assert!(!restored.label_proposal([6; 16], updates[0]));
    assert_eq!(l.active_count(), 0);
}

#[test]
fn quality_gates_admission_and_reorders_models_without_label_lookahead() {
    use term_core::reservation::{
        CallOutcome, DispatchPolicy, ModelRevision, OutcomeLabels, Preference,
    };
    let clock = FakeClock::new();
    let mut policy = DispatchPolicy::default();
    policy.http.prefer = Preference::Balanced;
    let l = ledger(&clock).with_dispatch_policy(policy);
    let poor = route(1, 1, false, 400);
    let good = route(1, 2, false, 400);
    let cold = route(2, 3, false, 400);
    let host = || AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        pressure: PressureLevel::Normal,
        sample_age_ms: 0,
        reconciliation_required: false,
    };
    let waiter = |ledger: &ReservationLedger| {
        ledger.waiter().with_options(ReservationOptions {
            class: CLASS,
            ..Default::default()
        })
    };
    for i in 0..4 {
        for (key, id, ok) in [(poor, 10 + i, false), (good, 20 + i, true)] {
            let call = start(&l, key, 1, 1, 4 << 20);
            call.bind_proposal([id; 16]);
            drop(call);
            assert!(l.label_proposal(
                [id; 16],
                OutcomeLabels {
                    adopted: Some(ok),
                    verified: Some(ok),
                    reworked: Some(!ok)
                }
            ));
        }
    }
    let (lease, index) = waiter(&l)
        .acquire_ranked([(poor, true), (good, true)], true, host)
        .unwrap();
    assert_eq!(index, 1);
    lease.call_outcome(CallOutcome::Valid);
    lease.model_response(
        ModelRevision {
            provider: Some([1; 16]),
            model: Some([1; 16]),
        },
        false,
    );
    lease.bind_proposal([44; 16]);
    drop(lease);
    assert!(l.label_proposal(
        [44; 16],
        OutcomeLabels {
            adopted: Some(false),
            ..Default::default()
        }
    ));
    assert!(!l.routing_report().rankings[0].fallback_allowed);
    assert!(waiter(&l)
        .acquire_ranked([(good, false), (poor, true)], true, host)
        .is_err());
    assert_eq!(l.active_count(), 0);
    assert!(waiter(&l)
        .with_failover(true)
        .acquire_model(poor, true, host)
        .is_err());
    let isolated = route(2, 4, false, 400);
    let single = start(&l, isolated, 1, 1, 4 << 20);
    single.bind_proposal([81; 16]);
    drop(single);
    assert!(l.label_proposal(
        [81; 16],
        OutcomeLabels {
            verified: Some(true),
            ..Default::default()
        }
    ));
    let mut strict = DispatchPolicy::default();
    strict.http.min_quality_bps = Some(3700);
    let gated = ledger(&clock).with_dispatch_policy(strict);
    assert!(gated.restore_model_history(l.model_history()));
    for key in [poor, cold, isolated] {
        assert!(waiter(&gated).acquire_model(key, true, host).is_err());
    }
    let (selected, index) = waiter(&gated)
        .acquire_ranked([(cold, true), (good, true)], true, host)
        .unwrap();
    assert_eq!(index, 1);
    drop(selected);
    let trace = l.model_history().deidentified().unwrap();
    let replay = trace
        .replay(
            term_core::AdmissionRequest {
                reservation_bytes: 1 << 30,
                cpu_slots: 2,
            },
            2,
        )
        .unwrap();
    let choice = &replay.routing.rankings[0];
    assert_eq!(choice.order, [1, 0]);
    assert_eq!(choice.prior_stats[1].quality.samples, 4);
    assert_eq!(choice.prior_stats[1].quality.score_bps, Some(7000));
    assert_ne!(choice.models[0], choice.models[1]);
    assert_eq!(l.model_offer(CLASS, good).stats.quality.samples, 5);
    clock.advance(MODEL_TTL_MS);
    assert!(waiter(&gated).acquire_model(good, true, host).is_err());
    assert_eq!(gated.active_count(), 0);
}

#[test]
fn cohort_replay_is_repeatable_and_excludes_late_labels_and_other_revisions() {
    use term_core::reservation::{CallOutcome, DispatchPolicy, OutcomeLabels, Preference};
    let clock = FakeClock::new();
    let mut policy = DispatchPolicy::default();
    policy.http.prefer = Preference::Balanced;
    let l = ledger(&clock).with_dispatch_policy(policy);
    let key = route(1, 2, false, 500);
    let other = route(2, 3, false, 500);
    let yes = OutcomeLabels {
        verified: Some(true),
        ..Default::default()
    };
    for id in 0..14 {
        let call = start(&l, key, 1, 1, 5 << 20);
        call.model_cost(25);
        call.bind_proposal([id; 16]);
        drop(call);
        if id != 0 {
            assert!(l.label_proposal([id; 16], yes));
        }
        clock.advance(5);
    }
    let host = || AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        sample_age_ms: 0,
        reconciliation_required: false,
        pressure: PressureLevel::Normal,
    };
    for i in 0..4 {
        let (lease, index) = l
            .waiter()
            .with_options(ReservationOptions {
                class: CLASS,
                ..Default::default()
            })
            .acquire_ranked([(key, true), (other, i > 0)], true, host)
            .unwrap();
        assert_eq!(index, 0);
        lease.call_outcome(CallOutcome::Valid);
        lease.model_response(
            ModelRevision {
                provider: Some([1; 16]),
                model: Some([1; 16]),
            },
            false,
        );
        lease.model_cost(25);
        lease.bind_proposal([100 + i; 16]);
        drop(lease);
        if i == 0 {
            assert!(l.label_proposal([100; 16], yes));
        }
    }
    assert!(l.label_proposal(
        [0; 16],
        OutcomeLabels {
            verified: Some(false),
            ..Default::default()
        }
    ));
    drop(start(&l, key, 1, 2, 5 << 20));
    drop(start(&l, route(1, 2, true, 8192), 1, 2, 5 << 20));
    drop(start(&l, route(1, 2, true, 8193), 1, 2, 5 << 20));
    let captured = l.model_history().deidentified().unwrap();
    let replay = || {
        captured
            .replay(
                term_core::AdmissionRequest {
                    reservation_bytes: 32 << 20,
                    cpu_slots: 2,
                },
                2,
            )
            .unwrap()
    };
    let first = replay();
    clock.advance(MODEL_TTL_MS);
    assert_eq!(
        serde_json::to_vec(&first).unwrap(),
        serde_json::to_vec(&replay()).unwrap()
    );
    let analysis = first.analysis;
    assert_eq!(analysis.version, 4);
    assert_eq!(analysis.cohorts.len(), 4);
    assert_eq!(analysis.observed.stats.total_cost_usd_micros, 450);
    let fit = analysis.cohorts.iter().find(|fit| fit.fitted).unwrap();
    assert_eq!(
        (fit.train_labels, fit.delayed_labels, fit.holdout_labels),
        (12, 2, 1)
    );
    assert_eq!(fit.baseline_holdout_mae_bps, Some(1500));
    assert_eq!(fit.calibrated_holdout_mae_bps, Some(1250));
    assert_eq!(analysis.both_ready, 3);
    assert_eq!(analysis.recorded_holdout.stats.total_cost_usd_micros, 100);
    assert_eq!((analysis.paired_decisions, analysis.both_eligible), (4, 3));
    assert_eq!(analysis.shadow.len(), 4);
    assert!(analysis.shadow.iter().all(|s| s.adjusted == [true, false]));
    assert_eq!(analysis.models.len(), 2);
    let unchosen = analysis
        .models
        .iter()
        .find(|m| m.counts.selected == 0)
        .unwrap();
    assert_eq!((unchosen.counts.offered, unchosen.counts.eligible), (4, 3));
    assert_eq!(unchosen.counts.selection_gap_bps, Some(-4285));
    assert_eq!(unchosen.counts.competitive_slots, 3);
    assert_eq!(unchosen.counts.competitive_wins, 0);
    assert_eq!(unchosen.counts.observed.raw_quality_bps, None);
}

#[test]
fn synthetic_ipw_tracks_original_assignment_and_guards_live_routing() {
    use term_core::reservation::{CallOutcome, DispatchPolicy, OutcomeLabels, Preference};
    // A disposable, synthetic ledger. No import or policy publication.
    let clock = FakeClock::new();
    let l = ledger(&clock);
    let a = route(1, 1, false, 500);
    let b = route(2, 2, false, 500);
    let host = || AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        pressure: PressureLevel::Normal,
        sample_age_ms: 0,
        reconciliation_required: false,
    };
    let waiter = |ledger: &ReservationLedger| {
        ledger.waiter().with_options(ReservationOptions {
            class: CLASS,
            ..Default::default()
        })
    };
    for key in [a, b] {
        drop(start(&l, key, 1, 1, 4 << 20));
    }
    let emit = |primary, id: Option<u8>, outcome| {
        let (lease, i) = waiter(&l)
            .acquire_ranked([(a, primary), (b, true)], true, host)
            .unwrap();
        assert_eq!(i, usize::from(!primary));
        if let Some(id) = id {
            lease.bind_proposal([id; 16]);
        }
        if outcome == CallOutcome::Valid {
            lease.model_response(
                ModelRevision {
                    provider: Some([1; 16]),
                    model: Some([1; 16]),
                },
                false,
            );
        }
        lease.call_outcome(outcome);
    };
    // Four competitive and eight forced choices. A's first recorded
    // labelled call must see only that prefix, even with delayed votes.
    for i in 0..12 {
        emit(i < 4, None, CallOutcome::Valid);
    }
    for i in 0..8 {
        emit(true, Some(i), CallOutcome::Valid);
    }
    let before = l.routing_report();
    let first = before.rankings[12].propensities[0].unwrap();
    assert_eq!(
        (
            first.offered,
            first.exposed,
            first.comparable,
            first.selected
        ),
        (12, 4, 4, 4)
    );
    assert_eq!(
        (first.exposure_bps, first.selection_bps, first.joint_bps),
        (Some(3333), Some(10000), Some(3333))
    );
    assert_eq!(
        before.rankings[12].propensities[1].unwrap().joint_bps,
        Some(0)
    );
    assert_eq!(l.model_offer(CLASS, a).stats.decision_quality(), None);
    let barrier = std::sync::Barrier::new(3);
    std::thread::scope(|scope| {
        for field in 0..3 {
            let barrier = &barrier;
            let l = &l;
            scope.spawn(move || {
                barrier.wait();
                for i in 0..8 {
                    let yes = i >= 2;
                    let v = OutcomeLabels {
                        adopted: (field == 0).then_some(yes),
                        reworked: (field == 1).then_some(!yes),
                        verified: (field == 2).then_some(yes),
                    };
                    assert!(l.label_proposal([i; 16], v));
                    assert!(!l.label_proposal([i; 16], v));
                }
            });
        }
    });
    let stats = l.model_offer(CLASS, a).stats;
    let evidence = stats.evidence.unwrap();
    assert_eq!(evidence.samples, 8);
    assert!(evidence.uses_ipw());
    assert_eq!(evidence.observed.unwrap().mean_bps, 7500);
    assert!(evidence.observed.unwrap().lower_bps > 3500);
    assert_eq!(evidence.ipw.unwrap().mean_bps, 6799);
    let ci = evidence.ipw.unwrap();
    assert_eq!(ci.lower_bps, 3447);
    assert!(ci.bootstrap.unwrap().lower_bps < ci.lower_bps);
    assert_eq!(
        stats.decision_quality(),
        Some(ci.bootstrap.unwrap().lower_bps)
    );
    assert!(stats.avoid_fallback());
    assert!(waiter(&l)
        .with_failover(true)
        .acquire_model(a, true, host)
        .is_err());
    assert_eq!(
        l.model_offer(CLASS, route(1, 1, true, 500))
            .stats
            .quality
            .samples,
        0
    );
    assert_eq!(
        l.model_offer(CLASS, route(1, 1, false, 4096))
            .stats
            .quality
            .samples,
        0
    );
    let mut strict = DispatchPolicy::default();
    strict.http.min_quality_bps = Some(3500);
    let gated = ledger(&clock).with_dispatch_policy(strict);
    assert!(gated.restore_model_history(l.model_history()));
    assert!(waiter(&gated).acquire_model(a, true, host).is_err());
    assert_eq!(gated.active_count(), 0);
    let mut ranked = DispatchPolicy::default();
    ranked.http.prefer = Preference::Balanced;
    let balanced = ledger(&clock).with_dispatch_policy(ranked);
    assert!(balanced.restore_model_history(l.model_history()));
    let (lease, i) = waiter(&balanced)
        .acquire_ranked([(a, true), (b, true)], true, host)
        .unwrap();
    assert_eq!(i, 1);
    drop(lease);
    assert!(
        !balanced
            .routing_report()
            .rankings
            .last()
            .unwrap()
            .fallback_allowed
    );

    let choice = balanced
        .routing_report()
        .rankings
        .last()
        .unwrap()
        .propensities[0]
        .unwrap();
    assert_eq!(choice.selection_bps, Some(10000));
    // The first loss while both were ready must change conditional choice,
    // independently from the exposure denominator.
    let (next, _) = waiter(&balanced)
        .acquire_ranked([(a, true), (b, true)], true, host)
        .unwrap();
    drop(next);
    let after = balanced
        .routing_report()
        .rankings
        .last()
        .unwrap()
        .propensities[0]
        .unwrap();
    assert_eq!(after.selection_bps, Some(9230));
    assert_eq!(after.exposure_bps, Some(6190));
    assert_eq!(after.joint_bps, Some(5713));
    emit(true, None, CallOutcome::Timeout);
    emit(true, None, CallOutcome::Cancelled);
    emit(true, None, CallOutcome::NotSent);
    let other = waiter(&l)
        .with_failover(true)
        .acquire_model(b, true, host)
        .unwrap();
    other.call_outcome(CallOutcome::Valid);
    drop(other);
    let trace = l.model_history().deidentified().unwrap();
    let replay = || {
        trace
            .replay(
                term_core::AdmissionRequest {
                    reservation_bytes: 32 << 20,
                    cpu_slots: 2,
                },
                2,
            )
            .unwrap()
    };
    let report = replay();
    assert_eq!(report.routing.rankings[12].propensities[0], Some(first));
    let assigned = report
        .analysis
        .itt
        .iter()
        .find(|s| s.assigned == 15)
        .unwrap();
    assert_eq!(
        (
            assigned.failures,
            assigned.cancelled_or_unsent,
            assigned.missing
        ),
        (1, 2, 6)
    );
    assert_eq!(
        (assigned.worst_bps, assigned.best_bps),
        (Some(4000), Some(8000))
    );
    assert_eq!(
        report.analysis.itt.iter().map(|s| s.assigned).sum::<u32>(),
        23
    );
    assert_eq!(report.analysis.observed.stats.failover_attempts, 1);
    let calibrated = report
        .analysis
        .cohorts
        .iter()
        .find(|c| c.evidence.samples == 8)
        .unwrap();
    assert_eq!(calibrated.evidence, evidence);
    drop(start(&l, a, 1, 2, 4 << 20));
    assert_eq!(l.model_offer(CLASS, a).stats.decision_quality(), None);
    emit(true, None, CallOutcome::NotSent);
    assert_eq!(
        l.routing_report().rankings.last().unwrap().propensities[0]
            .unwrap()
            .offered,
        0
    );
    clock.advance(MODEL_TTL_MS);
    assert_eq!(
        gated.model_offer(CLASS, a).stats.evidence.unwrap().samples,
        0
    );
    emit(true, None, CallOutcome::NotSent);
    assert_eq!(
        l.routing_report().rankings[0].propensities[0]
            .unwrap()
            .joint_bps,
        None
    );
    assert_eq!(
        serde_json::to_vec(&report).unwrap(),
        serde_json::to_vec(&replay()).unwrap()
    );
    assert_eq!(l.active_count(), 0);
}

#[test]
fn validation_ceiling_requires_local_evidence_and_expires_by_revision_and_time() {
    use term_core::reservation::{DispatchPolicy, DispatchSlo, OutcomeLabels, SloViolation};
    let clock = FakeClock::new();
    clock.advance(10_000);
    let key = route(7, 9, false, 256);
    let revision = ModelRevision {
        provider: Some([1; 16]),
        model: Some([1; 16]),
    };
    let mut policy = DispatchPolicy::default();
    // Local policy fixture only. No imported observations are installed.
    assert!(policy.cap_quality(key, CLASS, revision, 9_000, 2900));
    let l = ledger(&clock).with_dispatch_policy(policy);
    let gate = DispatchSlo {
        min_quality_bps: Some(3500),
        ..Default::default()
    };
    let offer = || l.model_offer(CLASS, key);
    assert_eq!(offer().stats.decision_quality(), None);
    let train = |rev| {
        for i in 1..=8 {
            let lease = start(&l, key, 1, rev, 4 << 20);
            let token = [rev * 10 + i; 16];
            lease.bind_proposal(token);
            drop(lease);
            assert!(l.label_proposal(
                token,
                OutcomeLabels {
                    verified: Some(true),
                    ..Default::default()
                }
            ));
        }
    };
    train(1);
    assert_eq!(offer().stats.decision_quality(), Some(2900));
    assert_eq!(gate.rank(offer()), Err(SloViolation::Quality));
    assert!(offer().stats.avoid_fallback());
    let snapshot = l.model_history();
    let mut other = DispatchPolicy::default();
    assert!(other.cap_quality(key, CLASS, revision, 10_000, 10000));
    let relaxed = ledger(&clock).with_dispatch_policy(other);
    assert!(relaxed.restore_model_history(snapshot));
    let uncapped = relaxed.model_offer(CLASS, key).stats;
    assert_eq!(
        uncapped.decision_quality(),
        Some(uncapped.evidence.unwrap().observed.unwrap().lower_bps)
    );
    assert!(uncapped.decision_quality().unwrap() < 10000);
    clock.advance(MODEL_TTL_MS - 1001);
    assert!(offer().stats.avoid_fallback());
    clock.advance(1);
    assert!(gate.rank(offer()).is_ok());
    assert_eq!(offer().stats.evidence.unwrap().validation_cap_bps, None);
    train(2);
    assert_eq!(offer().stats.quality.samples, 8);
    assert!(gate.rank(offer()).is_ok());
    let mut replacement = DispatchPolicy::default();
    assert!(replacement.cap_quality(key, CLASS, revision, clock.now_ms(), 1000));
    let restarted = ledger(&clock).with_dispatch_policy(replacement);
    assert!(restarted.restore_model_history(l.model_history()));
    let next = restarted.model_offer(CLASS, key);
    assert_eq!(next.stats.evidence.unwrap().validation_cap_bps, None);
    assert!(gate.rank(next).is_ok());
    assert_eq!(l.active_count(), 0);
}

#[test]
fn session_clusters_bound_confidence_on_admission_ranking_and_failover() {
    use term_core::reservation::{DispatchPolicy, OutcomeLabels, Preference};
    let clock = FakeClock::new();
    let mut policy = DispatchPolicy::default();
    policy.http.prefer = Preference::Balanced;
    let l = ledger(&clock).with_dispatch_policy(policy);
    let a = route(1, 10, false, 500);
    let b = route(1, 11, false, 500);
    let host = || AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        pressure: PressureLevel::Normal,
        sample_age_ms: 0,
        reconciliation_required: false,
    };
    let waiter = |l: &ReservationLedger| {
        l.waiter().with_options(ReservationOptions {
            class: CLASS,
            ..Default::default()
        })
    };
    for i in 0..12 {
        for (key, token, session) in [(a, i, 90), (b, i + 20, i + 100)] {
            let call = start(&l, key, 1, 1, 4 << 20);
            call.bind_session([session; 16]);
            call.bind_proposal([token; 16]);
            drop(call);
            assert!(l.label_proposal(
                [token; 16],
                OutcomeLabels {
                    verified: Some(true),
                    ..Default::default()
                }
            ));
        }
    }
    let first = l.model_offer(CLASS, a).stats;
    let second = l.model_offer(CLASS, b).stats;
    assert_eq!(first.quality, second.quality);
    let repeated = first.evidence.unwrap().cluster.unwrap();
    assert_eq!((repeated.sessions, repeated.tagged), (1, 12));
    assert!(!repeated.independent(12));
    assert!(first.avoid_fallback() && !second.avoid_fallback());
    assert!(first.decision_quality() < second.decision_quality());
    assert!(waiter(&l)
        .with_failover(true)
        .acquire_model(a, true, host)
        .is_err());
    let (chosen, index) = waiter(&l)
        .acquire_ranked([(a, true), (b, true)], true, host)
        .unwrap();
    assert_eq!(index, 1);
    chosen.bind_session([100; 16]);
    drop(chosen);
    assert!(!l.routing_report().rankings[0].fallback_allowed);
    let mut strict = DispatchPolicy::default();
    strict.http.min_quality_bps = Some(1);
    let gated = ledger(&clock).with_dispatch_policy(strict);
    assert!(gated.restore_model_history(l.model_history()));
    assert!(waiter(&gated).acquire_model(a, true, host).is_err());
    drop(waiter(&gated).acquire_model(b, true, host).unwrap());
    let trace = l.model_history().deidentified().unwrap();
    let replay = || {
        trace
            .replay(
                term_core::AdmissionRequest {
                    reservation_bytes: 32 << 20,
                    cpu_slots: 2,
                },
                2,
            )
            .unwrap()
    };
    let r = replay();
    assert!(r
        .analysis
        .cohorts
        .iter()
        .any(|c| c.evidence.cluster == Some(repeated)));
    drop(start(&l, a, 1, 2, 4 << 20));
    assert!(l
        .model_offer(CLASS, a)
        .stats
        .evidence
        .unwrap()
        .cluster
        .is_none());
    clock.advance(MODEL_TTL_MS);
    assert!(l
        .model_offer(CLASS, b)
        .stats
        .evidence
        .unwrap()
        .cluster
        .is_none());
    assert_eq!(
        serde_json::to_vec(&r).unwrap(),
        serde_json::to_vec(&replay()).unwrap()
    );
    assert_eq!(l.active_count(), 0);
    assert_eq!(gated.active_count(), 0);
}

#[test]
fn restricted_study_rechecks_admission_fallback_ranking_and_expiry() {
    use term_core::reservation::{DispatchPolicy, DispatchSlo, Preference, SloViolation};
    let clock = FakeClock::new();
    clock.advance(1000);
    let a = route(1, 1, false, 200);
    let b = route(2, 2, false, 200);
    let mut policy = DispatchPolicy::default();
    policy.http.prefer = Preference::Balanced;
    let revision = ModelRevision {
        provider: Some([1; 16]),
        model: Some([1; 16]),
    };
    // Local policy fixture only, no imported votes.
    assert!(policy.cap_quality_window(a, CLASS, revision, 900..1200, 9000));
    let witness = policy.validation_guard(a, CLASS).unwrap();
    let l = ledger(&clock).with_dispatch_policy(policy);
    let host = || AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        pressure: PressureLevel::Normal,
        sample_age_ms: 0,
        reconciliation_required: false,
    };
    let waiter = || {
        l.waiter().with_options(ReservationOptions {
            class: CLASS,
            ..Default::default()
        })
    };
    for k in [a, b] {
        drop(start(&l, k, 1, 1, 4 << 20));
    }
    let offer = || l.model_offer(CLASS, a);
    assert_eq!(
        offer().stats.evidence.unwrap().validation_cap_bps,
        Some(9000)
    );
    assert!(!offer().stats.avoid_fallback());
    witness.store(false, std::sync::atomic::Ordering::Release);
    assert_eq!(offer().stats.decision_quality(), Some(0));
    assert_eq!(
        DispatchSlo {
            min_quality_bps: Some(1),
            ..Default::default()
        }
        .rank(offer()),
        Err(SloViolation::Quality)
    );
    assert!(waiter()
        .with_failover(true)
        .acquire_model(a, true, host)
        .is_err());
    let (lease, index) = waiter()
        .acquire_ranked([(a, true), (b, true)], true, host)
        .unwrap();
    assert_eq!(index, 1);
    drop(lease);
    assert!(!l.routing_report().rankings[0].fallback_allowed);
    clock.advance(200);
    assert_eq!(offer().stats.evidence.unwrap().validation_cap_bps, None);
    drop(
        waiter()
            .with_failover(true)
            .acquire_model(a, true, host)
            .unwrap(),
    );
    assert_eq!(l.active_count(), 0);
}

#[test]
fn mandatory_proof_blocks_default_and_fallback_until_fresh_even_before_send() {
    use term_core::reservation::DispatchPolicy;
    let clock = FakeClock::new();
    clock.advance(1000);
    let a = route(1, 1, false, 200);
    let b = route(2, 2, false, 200);
    let initial = ledger(&clock);
    drop(start(&initial, a, 1, 1, 4 << 20));
    let mut policy = DispatchPolicy::default();
    let rev = ModelRevision {
        provider: Some([1; 16]),
        model: Some([1; 16]),
    };
    assert!(policy.cap_quality_window(a, CLASS, rev, 900..2000, 8500));
    let guard = policy.require_proof(a, CLASS).unwrap();
    let l = ledger(&clock).with_dispatch_policy(policy);
    assert!(l.restore_model_history(initial.model_history()));
    let host = || AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        pressure: PressureLevel::Normal,
        sample_age_ms: 0,
        reconciliation_required: false,
    };
    let waiter = || {
        l.waiter().with_options(ReservationOptions {
            class: CLASS,
            ..Default::default()
        })
    };
    assert!(waiter().acquire_model(a, true, host).is_err());
    let (lease, index) = waiter()
        .acquire_ranked([(a, true), (b, true)], true, host)
        .unwrap();
    assert_eq!(index, 1);
    drop(lease);
    guard.renew(1000, 1500, 8000);
    assert!(waiter()
        .acquire_model(route(1, 1, true, 200), true, host)
        .is_err());
    let active = waiter().acquire_model(a, true, host).unwrap();
    assert!(active.proof_allows_send(false));
    guard.close();
    assert!(!active.proof_allows_send(false));
    assert!(active.revalidate_model(a, 200, host).is_err());
    drop(active);
    guard.renew(1000, 1500, 3000);
    assert!(waiter()
        .with_failover(true)
        .acquire_model(a, true, host)
        .is_err());
    clock.advance(500);
    assert!(waiter().acquire_model(a, true, host).is_err());
    guard.renew(1500, 3000, 8000);
    drop(start(&l, a, 1, 2, 4 << 20));
    assert!(waiter().acquire_model(a, true, host).is_err());
    clock.advance(501);
    assert!(waiter().acquire_model(a, true, host).is_err());
    assert_eq!(l.active_count(), 0);
}

#[test]
fn synthetic_peer_trace_rejects_mixed_routes_and_counts_outages_per_session() {
    use term_core::reservation::CallOutcome;
    let clock = FakeClock::new();
    let l = ledger(&clock);
    let keys = [route(1, 1, false, 200), route(2, 2, false, 200)];
    for key in keys {
        let call = start(&l, key, 1, 1, 1 << 20);
        call.note_external_peer(true);
    }
    let host = || AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        pressure: PressureLevel::Normal,
        sample_age_ms: 0,
        reconciliation_required: false,
    };
    for i in 0..10 {
        let (call, index) = l
            .waiter()
            .with_options(ReservationOptions {
                class: CLASS,
                ..Default::default()
            })
            .acquire_ranked([(keys[0], true), (keys[1], true)], true, host)
            .unwrap();
        assert_eq!(index, 0);
        call.bind_session([i.max(1); 16]);
        if i == 0 {
            call.call_outcome(CallOutcome::Timeout);
        } else {
            call.note_external_peer(true);
            call.model_response(
                ModelRevision {
                    provider: Some([1; 16]),
                    model: Some([1; 16]),
                },
                false,
            );
            call.call_outcome(CallOutcome::Valid);
        }
    }
    let history = l.model_history();
    assert!(history.external_window(&keys));
    assert!(!history.external_window(&keys[..1]));
    let availability = history.study_sample(2).unwrap().availability.unwrap();
    assert_eq!(availability.effective_milli, 9000);
    assert!(availability.lower_bps < availability.mean_bps && availability.mean_bps < 9000);
    let redacted = history.deidentified().unwrap();
    assert_eq!(
        redacted.study_sample(2).unwrap().availability,
        Some(availability)
    );
    assert!(!serde_json::to_string(&redacted)
        .unwrap()
        .contains("external_peer"));
    let call = start(&l, keys[0], 1, 1, 1 << 20);
    call.note_external_peer(false);
    call.note_external_peer(true);
    drop(call);
    assert!(!l.model_history().external_window(&keys));
}

#[test]
fn synthetic_canary_counts_concurrent_admissions_diversion_and_fail_closed_replay() {
    use term_core::reservation::{CallOutcome, CanaryPolicy, DispatchPolicy};
    let clock = FakeClock::new();
    clock.advance(1000);
    let key = route(1, 1, false, 200);
    let backup = route(2, 2, false, 200);
    let hs = ledger(&clock);
    drop(start(&hs, key, 1, 1, 1 << 20));
    let mut policy = DispatchPolicy::default();
    let rev = ModelRevision {
        provider: Some([1; 16]),
        model: Some([1; 16]),
    };
    assert!(policy.cap_quality_window(key, CLASS, rev, 900..6000, 9500));
    let proof = policy.require_proof(key, CLASS).unwrap();
    let canary = policy
        .protect_canary(
            key,
            CanaryPolicy {
                share_bps: 10000,
                min_availability_bps: 9800,
                max_fallback_bps: 2500,
            },
            1000,
        )
        .unwrap();
    let l = ledger(&clock).with_dispatch_policy(policy);
    assert!(l.restore_model_history(hs.model_history()));
    let host = || AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(12 << 30),
        pressure: PressureLevel::Normal,
        sample_age_ms: 0,
        reconciliation_required: false,
    };
    let waiter = || {
        l.waiter().with_options(ReservationOptions {
            class: CLASS,
            ..Default::default()
        })
    };
    assert!(waiter().acquire_model(key, true, host).is_err());
    let (call, i) = waiter()
        .acquire_ranked([(key, true), (backup, true)], true, host)
        .unwrap();
    assert_eq!(i, 1);
    drop(call);
    clock.advance(200);
    proof.renew(1200, 4000, 9000);
    canary.refresh(1200, 4000);
    assert!(waiter()
        .with_failover(true)
        .acquire_model(key, true, host)
        .is_err());
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                for _ in 0..3 {
                    let mut w = waiter();
                    let call = (0..500)
                        .find_map(|_| match w.acquire_model(key, true, host) {
                            Ok(l) => Some(l),
                            Err(term_contracts::snapshot::QueueReason::WaitConcurrency) => {
                                std::thread::sleep(std::time::Duration::from_millis(1));
                                None
                            }
                            Err(e) => panic!("unexpected refusal {e:?}"),
                        })
                        .unwrap();
                    call.model_response(rev, false);
                    call.note_external_peer(true);
                    call.call_outcome(CallOutcome::Valid);
                }
            });
        }
    });
    let call = waiter()
        .with_failover(true)
        .acquire_model(key, true, host)
        .unwrap();
    call.note_external_peer(true);
    call.call_outcome(CallOutcome::Failed);
    drop(call);
    assert!(waiter().acquire_model(key, true, host).is_err());
    let trace = canary.snapshot(4500);
    assert_eq!(
        (
            trace.counts.admitted,
            trace.counts.successful,
            trace.counts.diverted
        ),
        (13, 12, 1)
    );
    assert_eq!((trace.counts.open_ms, trace.counts.closed_ms), (2800, 700));
    let report = trace.replay().unwrap();
    assert_eq!(report.fallback_availability_bps, Some(0));
    assert!(!report.eligible);
    let bytes = serde_json::to_vec(&trace).unwrap();
    assert_eq!(
        serde_json::from_slice::<term_core::reservation::CanarySnapshot>(&bytes)
            .unwrap()
            .replay(),
        Some(report)
    );
    assert_eq!(l.active_count(), 0);
}
