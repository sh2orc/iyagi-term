//! Mission preparation, running processes and short-lived calls share the
//! same lock and admission math as terminals, without inventing PTY IDs.
use super::meter::History;
use super::*;
use crate::admission::AdmissionInput;
use std::collections::{BTreeMap, VecDeque};

/// A priority level above 0 that has been refused on capacity for this long
/// stops losing the capacity its request needs to requests that waited less.
pub const STARVATION_AFTER_MS: u64 = 15_000;

/// … until the level is served, or this long passes without a refusal from
/// it. Longer than Auto Input's 5 s between a deferral and its next attempt.
pub const STARVATION_IDLE_MS: u64 = 10_000;

pub(super) struct Live {
    request: AdmissionRequest,
    pub(super) meter: Meter,
}
struct Waiting {
    id: u64,
    /// First refusal of this waiter: when its turn began.
    since_ms: u64,
    request: AdmissionRequest,
    priority: term_contracts::launch::Priority,
}

/// The request a level above 0 was last refused on capacity, and since when
/// that level keeps being refused.
#[derive(Clone, Copy)]
struct Starving {
    since_ms: u64,
    refused_ms: u64,
    request: AdmissionRequest,
}

#[derive(Default)]
pub(super) struct Resources {
    next: u64,
    pub(super) live: HashMap<u64, Live>,
    pub(super) history: History,
    queue: VecDeque<Waiting>,
    /// Keyed by the priority level's number.
    starving: BTreeMap<u8, Starving>,
    recovering: bool,
}

impl Resources {
    fn id(&mut self) -> u64 {
        self.next = self.next.checked_add(1).expect("reservation ID exhausted");
        self.next
    }
}
fn unsampled(request: AdmissionRequest) -> ActiveWorkload {
    ActiveWorkload {
        reservation_bytes: request.reservation_bytes,
        resident_bytes: None,
        cpu_slots: request.cpu_slots,
    }
}
impl LedgerState {
    pub(super) fn active(&self, except: Option<u64>) -> Vec<ActiveWorkload> {
        self.slots
            .values()
            .map(ReservedSlot::active)
            .chain(
                self.resources
                    .live
                    .iter()
                    .filter(|(id, _)| Some(**id) != except)
                    .map(|(_, r)| r.meter.active(r.request)),
            )
            .collect()
    }

    pub(super) fn update_wait(
        &mut self,
        ticket: Option<(u64, ReservationOptions)>,
        request: AdmissionRequest,
        reason: QueueReason,
        now: u64,
    ) {
        let Some((id, options)) = ticket else { return };
        let level = options.priority.0;
        {
            let queue = &mut self.resources.queue;
            if matches!(
                reason,
                QueueReason::Admit | QueueReason::ResourceUnschedulable
            ) {
                queue.retain(|entry| entry.id != id);
            } else if let Some(entry) = queue.iter_mut().find(|entry| entry.id == id) {
                entry.request = request;
                entry.priority = options.priority;
            } else {
                queue.push_back(Waiting {
                    id,
                    since_ms: now,
                    request,
                    priority: options.priority,
                });
            }
        }
        // Capacity waits start or continue a level's starvation; serving it
        // ends one. The top level never starves: nothing is served before it.
        let starving = &mut self.resources.starving;
        if level == 0 {
            return;
        }
        match reason {
            QueueReason::Admit => {
                starving.remove(&level);
            }
            QueueReason::WaitConcurrency
            | QueueReason::WaitCpuSlots
            | QueueReason::WaitReservationBudget
            | QueueReason::WaitMemoryHeadroom => {
                let since_ms = starving
                    .get(&level)
                    .filter(|starved| now.saturating_sub(starved.refused_ms) < STARVATION_IDLE_MS)
                    .map_or(now, |starved| starved.since_ms);
                starving.insert(
                    level,
                    Starving {
                        since_ms,
                        refused_ms: now,
                        request,
                    },
                );
            }
            _ => {}
        }
    }
}

/// Retain between retries. Cancellation drops the queue entry.
pub struct ResourceWaiter {
    failover: bool,
    arrival_ms: Option<u64>,
    options: ReservationOptions,
    ledger: ReservationLedger,
    id: u64,
}

/// Move the same non-cloneable lease from prepare to spawn to exit.
#[must_use]
pub struct ResourceLease {
    pub(super) ledger: ReservationLedger,
    pub(super) id: u64,
}

impl ReservationLedger {
    /// First-refusal order for a subset of this ledger's waiters. This is
    /// queue position, not a forecast: admission also checks priority and fit.
    pub fn queued_keys<'a, K>(&self, waiters: &'a HashMap<K, ResourceWaiter>) -> Vec<&'a K> {
        if waiters.is_empty() {
            return Vec::new();
        }
        let keys: HashMap<_, _> = waiters
            .iter()
            .filter(|(_, waiter)| Arc::ptr_eq(&self.state, &waiter.ledger.state))
            .map(|(key, waiter)| (waiter.id, key))
            .collect();
        self.lock()
            .resources
            .queue
            .iter()
            .filter_map(|entry| keys.get(&entry.id).copied())
            .collect()
    }

    pub fn waiter(&self) -> ResourceWaiter {
        ResourceWaiter {
            failover: false,
            arrival_ms: None,
            options: Default::default(),
            ledger: self.clone(),
            id: self.lock().resources.id(),
        }
    }

    /// Fail closed until the durable exec inventory is validated.
    pub fn set_recovering(&self, recovering: bool) {
        self.lock().resources.recovering = recovering;
    }

    fn insert_lease(
        &self,
        state: &mut LedgerState,
        request: AdmissionRequest,
        options: ReservationOptions,
    ) -> ResourceLease {
        let id = state.resources.id();
        let mut meter = Meter::new(options);
        meter.admitted_after = state.resources.history.models.generation();
        state.resources.live.insert(id, Live { request, meter });
        ResourceLease {
            ledger: self.clone(),
            id,
        }
    }

    /// Already running processes count even above today's limits.
    pub fn restore_lease(&self, request: AdmissionRequest) -> ResourceLease {
        self.insert_lease(&mut self.lock(), request, Default::default())
    }

    pub fn preview(
        &self,
        host: AdmissionHost,
        request: AdmissionRequest,
        pending: &[AdmissionRequest],
    ) -> QueueReason {
        let state = self.lock();
        let mut active = state.active(None);
        active.extend(pending.iter().copied().map(unsampled));
        self.verdict(&state, &host.into_input(active, request), None)
    }

    pub(super) fn verdict(
        &self,
        state: &LedgerState,
        input: &AdmissionInput,
        ticket: Option<(u64, ReservationOptions)>,
    ) -> QueueReason {
        let (id, options) = ticket.unwrap_or_default();
        if options
            .max_duration
            .is_some_and(|duration| duration.is_zero())
        {
            return QueueReason::ResourceUnschedulable;
        }
        if state.resources.recovering {
            return QueueReason::WaitTelemetry;
        }
        let reason = self.config.decide(input);
        if reason != QueueReason::Admit {
            return reason;
        }
        let now = (self.model_time)();
        let starving = &state.resources.starving;
        let level = options.priority.0;
        let (waited_ms, starved) = turn(
            starving,
            level,
            state
                .resources
                .queue
                .iter()
                .find(|entry| entry.id == id)
                .map_or(now, |entry| entry.since_ms),
            now,
        );
        // Queue order is the time of first refusal, independent of ticket
        // allocation. Later peers can pass only when strictly higher priority,
        // and nobody passes a request whose level has starved since before
        // their own turn began, whatever either priority is.
        let mut before = true;
        for waiting in &state.resources.queue {
            if waiting.id == id {
                before = false;
                continue;
            }
            let (since_ms, waiting_starved) =
                turn(starving, waiting.priority.0, waiting.since_ms, now);
            let goes_first = waiting_starved && (since_ms, waiting.priority.0) < (waited_ms, level);
            let keeps_turn = starved && (waited_ms, level) < (since_ms, waiting.priority.0);
            if !goes_first
                && (keeps_turn
                    || waiting.priority > options.priority
                    || (!before && waiting.priority == options.priority))
            {
                continue;
            }
            let mut earlier = input.clone();
            earlier.request = waiting.request;
            if self.config.decide(&earlier) == QueueReason::Admit {
                return QueueReason::WaitConcurrency;
            }
        }
        self.yields_to_starved(state, input, level, waited_ms, now)
    }

    /// Bounded waiting for a level whose requests are not waiting right now
    /// (Auto Input defers for 5 s between attempts): a request whose turn
    /// began later may not take what would shut the starved level's last
    /// request out. Running work is never preempted and a request that
    /// leaves it admissible starts as before.
    fn yields_to_starved(
        &self,
        state: &LedgerState,
        input: &AdmissionInput,
        level: u8,
        waited_ms: u64,
        now: u64,
    ) -> QueueReason {
        let newcomer = unsampled(input.request);
        let mut trial = input.clone();
        for (&starved_level, starved) in &state.resources.starving {
            if starved_level == level
                || (waited_ms, level) < (starved.since_ms, starved_level)
                || now.saturating_sub(starved.since_ms) < STARVATION_AFTER_MS
                || now.saturating_sub(starved.refused_ms) >= STARVATION_IDLE_MS
            {
                continue;
            }
            trial.request = starved.request;
            let alone = self.config.decide(&trial) == QueueReason::Admit;
            trial.active.push(newcomer);
            let shut_out = self.config.decide(&trial) != QueueReason::Admit;
            trial.active.pop();
            if alone && shut_out {
                return QueueReason::WaitConcurrency;
            }
        }
        QueueReason::Admit
    }
}

/// When a request's turn began, and whether its level has starved. A level
/// refused on capacity is one voice: each of its requests shares the level's
/// turn, so one that starts later is not overtaken either.
fn turn(starving: &BTreeMap<u8, Starving>, level: u8, since_ms: u64, now: u64) -> (u64, bool) {
    match starving
        .get(&level)
        .filter(|starved| now.saturating_sub(starved.refused_ms) < STARVATION_IDLE_MS)
    {
        Some(starved) => (
            starved.since_ms,
            now.saturating_sub(starved.since_ms) >= STARVATION_AFTER_MS,
        ),
        None => (since_ms, false),
    }
}

impl ResourceWaiter {
    /// A transport failover may lose eligibility while waiting for capacity.
    pub fn with_failover(mut self, failover: bool) -> Self {
        self.failover = failover;
        self
    }

    pub fn set_options(&mut self, options: ReservationOptions) {
        self.options = options;
    }
    pub fn with_options(mut self, options: ReservationOptions) -> Self {
        self.set_options(options);
        self
    }
    pub fn options(&self) -> ReservationOptions {
        self.options
    }

    pub fn acquire(
        &mut self,
        request: AdmissionRequest,
        sample: impl FnOnce() -> AdmissionHost,
    ) -> Result<ResourceLease, QueueReason> {
        self.acquire_with(|_, _| request, sample, None)
    }

    pub fn acquire_model(
        &mut self,
        key: ModelKey,
        rss_available: bool,
        sample: impl FnOnce() -> AdmissionHost,
    ) -> Result<ResourceLease, QueueReason> {
        let class = self.options.class;
        let capacity = self.ledger.config.cpu_slot_capacity();
        self.acquire_with(
            |state, now| {
                state
                    .resources
                    .history
                    .model_request(class, key, capacity, rss_available, now)
            },
            sample,
            Some(key),
        )
    }

    /// Rank a published pair and reserve the winner in one critical section.
    /// A waiting pair keeps one ticket and never holds both destinations.
    pub fn acquire_ranked(
        &mut self,
        routes: [(ModelKey, bool); 2],
        rss_available: bool,
        sample: impl FnOnce() -> AdmissionHost,
    ) -> Result<(ResourceLease, usize), QueueReason> {
        let ledger = &self.ledger;
        let mut state = ledger.lock();
        let now = (ledger.model_time)();
        let arrival = *self.arrival_ms.get_or_insert(now);
        let host = sample();
        let class = self.options.class;
        let ticket = Some((self.id, self.options));
        let slo = ledger.policy.http;
        let offers = routes.map(|(key, _)| {
            let demand = state.resources.history.model_request(
                class,
                key,
                ledger.config.cpu_slot_capacity(),
                rss_available,
                now,
            );
            ledger.offer(&state, class, key, demand, now)
        });
        let reasons = offers.map(|offer| {
            ledger.verdict(
                &state,
                &host.into_input(state.active(None), offer.demand),
                ticket,
            )
        });
        let mut candidates = [0, 1].map(|i| {
            let (key, available) = routes[i];
            let offer = offers[i];
            let in_flight = state
                .resources
                .live
                .values()
                .filter(|live| live.meter.model.is_some_and(|k| k.provider == key.provider))
                .count() as u32;
            signals::Candidate {
                propensity: None,
                provider: key.provider,
                model: Some(key.fingerprint),
                known_revision: state.resources.history.models.latest_revision(key, now),
                cost: offer.cost_usd_micros,
                duration: offer.duration_ms,
                in_flight,
                waiting: reasons[i] != QueueReason::Admit,
                stats: offer.stats,
                eligible: available
                    && reasons[i] != QueueReason::ResourceUnschedulable
                    && slo.rank(offer).is_ok()
                    && ledger
                        .policy
                        .canary(key)
                        .is_none_or(|g| g.allows(now, self.id, i == 1)),
            }
        });
        // A primary breaker may already be open before any send. Such a
        // switch must respect the same health gate as a post-send failover.
        if !candidates[0].eligible && candidates[1].stats.avoid_fallback() {
            candidates[1].eligible = false;
        }
        let mut decision = RouteDecision {
            candidates,
            slo,
            selected: 0,
        };
        let Some(winner) = decision.winner() else {
            for (key, _) in routes {
                if let Some(g) = ledger.policy.canary(key) {
                    g.rejected(false);
                }
            }
            state.update_wait(
                ticket,
                offers[0].demand,
                QueueReason::ResourceUnschedulable,
                now,
            );
            return Err(QueueReason::ResourceUnschedulable);
        };
        let request = offers[winner].demand;
        let reason = reasons[winner];
        state.update_wait(ticket, request, reason, now);
        if reason != QueueReason::Admit {
            return Err(reason);
        }
        let ready = decision.candidates.map(|c| c.ready());
        for (i, (c, (key, _))) in decision.candidates.iter_mut().zip(routes).enumerate() {
            c.propensity = Some(state.resources.history.models.propensity(
                key,
                class,
                c.known_revision,
                ready[1 - i],
                now,
            ));
        }
        decision.selected = winner;
        let lease = ledger.insert_lease(&mut state, request, self.options);
        let meter = &mut state
            .resources
            .live
            .get_mut(&lease.id)
            .expect("just acquired")
            .meter;
        meter.model = Some(routes[winner].0);
        meter.order = lease.id;
        meter.arrival_ms = arrival;
        meter.backup = winner == 1;
        if let Some(g) = ledger.policy.canary(routes[winner].0) {
            meter.canary_fallback = meter.backup;
            g.admitted(meter.backup);
        }
        if let Some(g) = ledger.policy.canary(routes[1 - winner].0) {
            g.rejected(winner == 1);
        }
        meter.decision = Some(Box::new(decision));
        self.arrival_ms = None;
        Ok((lease, winner))
    }

    fn acquire_with(
        &mut self,
        estimate: impl FnOnce(&LedgerState, u64) -> AdmissionRequest,
        sample: impl FnOnce() -> AdmissionHost,
        model: Option<ModelKey>,
    ) -> Result<ResourceLease, QueueReason> {
        let mut state = self.ledger.lock();
        let now = if model.is_some() || self.options.class == ResourceClass::Gateway {
            (self.ledger.model_time)()
        } else {
            0
        };
        let arrival = *self.arrival_ms.get_or_insert(now);
        let request = estimate(&state, now);
        if let Some(key) = model {
            let ledger = &self.ledger;
            let slo = ledger.policy.http;
            if slo.configured() || self.failover || ledger.policy.checks(key, self.options.class) {
                let offer = ledger.offer(&state, self.options.class, key, request, now);
                if slo.rank(offer).is_err()
                    || (self.failover && offer.stats.avoid_fallback())
                    || ledger
                        .policy
                        .canary(key)
                        .is_some_and(|g| !g.allows(now, self.id, self.failover))
                {
                    if let Some(g) = ledger.policy.canary(key) {
                        g.rejected(false);
                    }
                    state.update_wait(
                        Some((self.id, self.options)),
                        request,
                        QueueReason::ResourceUnschedulable,
                        (self.ledger.model_time)(),
                    );
                    return Err(QueueReason::ResourceUnschedulable);
                }
            }
        }
        let input = sample().into_input(state.active(None), request);
        let reason = self
            .ledger
            .verdict(&state, &input, Some((self.id, self.options)));
        state.update_wait(
            Some((self.id, self.options)),
            request,
            reason,
            (self.ledger.model_time)(),
        );
        if reason != QueueReason::Admit {
            return Err(reason);
        }
        let lease = self.ledger.insert_lease(&mut state, request, self.options);
        if let Some(live) = state.resources.live.get_mut(&lease.id) {
            if let Some(g) = model.and_then(|k| self.ledger.policy.canary(k)) {
                live.meter.canary_fallback = self.failover;
                g.admitted(self.failover);
            }
            live.meter.model = model;
            live.meter.failover = self.failover;
            live.meter.arrival_ms = arrival;
            live.meter.order = lease.id;
        }
        self.arrival_ms = None;
        Ok(lease)
    }
    pub fn acquire_terminal(
        &mut self,
        workload: WorkloadId,
        request: AdmissionRequest,
        sample: impl FnOnce() -> AdmissionHost,
    ) -> Result<ReservationGuard, CoreError> {
        self.ledger.acquire_terminal(
            workload,
            request,
            || Some(sample()),
            Some((self.id, self.options)),
        )
    }
}

impl Drop for ResourceWaiter {
    fn drop(&mut self) {
        self.ledger
            .lock()
            .resources
            .queue
            .retain(|entry| entry.id != self.id);
    }
}

impl ResourceLease {
    /// Re-read proof and revision immediately before each HTTP attempt.
    pub fn proof_allows_send(&self, retry: bool) -> bool {
        let ledger = &self.ledger;
        if !ledger.policy.has_protected_routes() {
            return true;
        }
        let mut state = ledger.lock();
        let live = &state.resources.live[&self.id];
        let meter = &live.meter;
        let Some(key) = meter.model else {
            return true;
        };
        if !ledger.policy.checks(key, meter.options.class) {
            return true;
        }
        let offer = ledger.offer(
            &state,
            meter.options.class,
            key,
            live.request,
            (ledger.model_time)(),
        );
        let fallback = retry || meter.failover || meter.backup;
        if ledger.policy.http.rank(offer).is_err() || (fallback && offer.stats.avoid_fallback()) {
            return false;
        }
        if fallback && !meter.canary_fallback {
            if let Some(gate) = ledger.policy.canary(key) {
                if !gate.retry((ledger.model_time)()) {
                    return false;
                }
                state
                    .resources
                    .live
                    .get_mut(&self.id)
                    .expect("owned lease")
                    .meter
                    .canary_fallback = true;
            }
        }
        true
    }

    pub(super) fn with_meter<T>(&self, f: impl FnOnce(&mut Meter) -> T) -> T {
        let mut state = self.ledger.lock();
        f(&mut state
            .resources
            .live
            .get_mut(&self.id)
            .expect("owned lease")
            .meter)
    }
    /// Bind response metadata to this attempt. Only a successful release
    /// can publish a revision change; use the actual response transport.
    pub fn model_response(&self, revision: ModelRevision, streaming: bool) {
        self.with_meter(|meter| {
            meter.revision = revision;
            meter.response_streaming = Some(streaming);
        });
    }

    /// Only a boolean survives. A local response on any retry taints the call.
    pub fn note_external_peer(&self, external: bool) {
        self.with_meter(|m| m.external_peer = Some(m.external_peer.unwrap_or(true) && external));
    }

    pub fn call_outcome(&self, outcome: CallOutcome) {
        self.with_meter(|meter| meter.outcome = Some(outcome));
    }

    pub fn mark_backup(&self, backup: bool) {
        self.with_meter(|meter| meter.backup = backup);
    }

    pub fn model_cost(&self, micros: u64) {
        self.with_meter(|meter| meter.cost_usd_micros = Some(micros));
    }

    pub fn usage(&self) -> UsageSnapshot {
        self.with_meter(|meter| meter.snapshot())
    }
    pub fn pause_deadline(&self, paused: bool) {
        self.with_meter(|meter| meter.pause(paused));
    }
    pub fn record(&self, sample: Option<UsageSample>) {
        self.with_meter(|meter| meter.record(sample));
    }
    /// Preparation is reserved but does not spend the execution budget.
    pub fn begin_execution(&self, limit: Option<std::time::Duration>) {
        self.with_meter(|meter| {
            let mut options = meter.options;
            let carried = meter.carried;
            if let Some(limit) = limit {
                let limit = limit.saturating_add(carried);
                options.max_duration =
                    Some(options.max_duration.map_or(limit, |max| max.min(limit)));
            }
            meter.begin_execution(options);
        });
    }
    /// Only durable, already-consumed execution time is carried across
    /// attempts. Reapplying the same checkpoint cannot double charge it.
    pub fn restore_elapsed(&self, spent: std::time::Duration) {
        self.with_meter(|meter| meter.carried = meter.carried.max(spent));
    }

    /// Recheck fresh telemetry and the final manifest without releasing the
    /// claim. Later waiters do not preempt an existing owner.
    pub fn revalidate(
        &mut self,
        request: AdmissionRequest,
        sample: impl FnOnce() -> AdmissionHost,
    ) -> Result<(), QueueReason> {
        self.revalidate_with(None, |_| request, sample)
    }

    /// The gateway learns the model only after reading the bounded request.
    /// Keep the original lease, meter and deadline through this second check.
    pub fn revalidate_model(
        &self,
        key: ModelKey,
        input_bytes: u64,
        sample: impl FnOnce() -> AdmissionHost,
    ) -> Result<(), QueueReason> {
        self.revalidate_with(
            Some(key),
            |state| {
                let meter = &state.resources.live[&self.id].meter;
                let usage = meter.snapshot();
                let mut request = state.resources.history.model_request(
                    usage.options.class,
                    key,
                    self.ledger.config.cpu_slot_capacity(),
                    usage.heap.is_some_and(|h| !h.fallback),
                    (self.ledger.model_time)(),
                );
                request.reservation_bytes = request
                    .reservation_bytes
                    .max(input_bytes)
                    .max(usage.peak_bytes);
                request
            },
            sample,
        )
    }

    fn revalidate_with(
        &self,
        key: Option<ModelKey>,
        estimate: impl FnOnce(&LedgerState) -> AdmissionRequest,
        sample: impl FnOnce() -> AdmissionHost,
    ) -> Result<(), QueueReason> {
        let mut state = self.ledger.lock();
        let request = estimate(&state);
        if state.resources.recovering {
            return Err(QueueReason::WaitTelemetry);
        }
        if let Some(key) = key {
            let ledger = &self.ledger;
            let meter = &state.resources.live[&self.id].meter;
            if ledger.policy.http.configured()
                || meter.failover
                || ledger.policy.checks(key, meter.options.class)
            {
                let offer = ledger.offer(
                    &state,
                    meter.options.class,
                    key,
                    request,
                    (ledger.model_time)(),
                );
                let new = meter.model.and_then(|k| ledger.policy.canary(k)).is_none();
                if new
                    && ledger
                        .policy
                        .canary(key)
                        .is_some_and(|g| !g.allows((ledger.model_time)(), self.id, meter.failover))
                    || ledger.policy.http.rank(offer).is_err()
                    || (meter.failover && offer.stats.avoid_fallback())
                {
                    if new {
                        if let Some(g) = ledger.policy.canary(key) {
                            g.rejected(false);
                        }
                    }
                    return Err(QueueReason::ResourceUnschedulable);
                }
            }
        }
        let input = sample().into_input(state.active(Some(self.id)), request);
        let reason = self.ledger.config.decide(&input);
        if reason != QueueReason::Admit {
            return Err(reason);
        }
        let live = state.resources.live.get_mut(&self.id).expect("owned lease");
        let policy = &self.ledger.policy;
        if let Some(old) = live.meter.model.and_then(|k| policy.canary(k)) {
            if key
                .and_then(|k| policy.canary(k))
                .is_none_or(|g| !std::ptr::eq(g, old))
            {
                return Err(QueueReason::ResourceUnschedulable);
            }
        } else if let Some(g) = key.and_then(|k| policy.canary(k)) {
            live.meter.canary_fallback = live.meter.failover;
            g.admitted(live.meter.failover);
        }
        live.request = request;
        live.meter.model = key;
        Ok(())
    }
}
impl Drop for ResourceLease {
    fn drop(&mut self) {
        let mut state = self.ledger.lock();
        if let Some(live) = state.resources.live.remove(&self.id) {
            let now = if live.meter.model.is_some() {
                (self.ledger.model_time)()
            } else {
                0
            };
            if let Some(g) = live.meter.model.and_then(|k| self.ledger.policy.canary(k)) {
                g.complete(&live.meter);
            }
            state.resources.history.finish(
                live.meter,
                live.request.reservation_bytes,
                now,
                self.ledger.policy.http,
            );
        }
    }
}
