//! The daemon's mission pump. Adapters are polled independently; a quiet
//! provider never prevents another mission from making progress.
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use term_contracts::mission::{types::*, MissionErrorCode, MissionRpcError};
use term_storage::mission::types::{OutboxOperation, OutboxState, OutboxUpdate};

use super::{execution::PatchCapture, service::MissionService, workflow};
use crate::agent_runtime::{
    AdapterEvent, AgentAdapter, CancelReceipt, DeliveryReceipt, EventStream, RunProbe, RunStart,
};

#[path = "delivery.rs"]
mod delivery;

struct DeliveryWorker {
    intent: term_storage::mission::types::StoredOutbox,
    handle: std::thread::JoinHandle<DeliveryReceipt>,
}

pub type AdapterFactory =
    Arc<dyn Fn(&RunStart) -> std::io::Result<Arc<dyn AgentAdapter>> + Send + Sync>;

enum StartFailure {
    Preflight(MissionRpcError),
    Provider(std::io::Error),
}

struct LiveRun {
    mission_id: Id,
    workspace: Workspace,
    adapter: Arc<dyn AgentAdapter>,
    stream: EventStream,
    pending: Option<AdapterEvent>,
    closed: bool,
    waiting: bool,
    interrupted: Option<Instant>,
    token: u64,
    starting: Option<std::thread::JoinHandle<Result<(), StartFailure>>>,
    activity: RunActivity,
    capture: PatchCapture,
    /// Passes in a row whose event lost the revision race.
    conflicts: u32,
    /// Passes that asked the adapter to stop and got no confirmation.
    unclosed: u32,
}

impl LiveRun {
    fn stop_unconfirmed(&mut self, run_id: &Id) {
        self.unclosed += 1;
        if self.unclosed == UNCLOSED_WARN_PASSES {
            tracing::warn!(
                %run_id,
                mission_id = %self.mission_id,
                passes = self.unclosed,
                "the run's process stop is still unconfirmed; the run stays live until it is"
            );
        }
    }
}

/// A lost revision race is retried on the next pass without a word, which is
/// right for one race. This many in a row is a commit that cannot win (a
/// finished Run stayed `running` for hours that way): say so once.
const CONFLICT_WARN_PASSES: u32 = 20;

// Each worker reads Git blobs from a different leased worktree. Bound disk
// contention even when many provider processes finish in the same tick.
const MAX_CAPTURES: usize = 2;

/// A stop is confirmed within seconds. After this many passes (a minute or
/// more) the Run is still shown as running with nothing in the log: say so once.
const UNCLOSED_WARN_PASSES: u32 = 600;

/// Coalesced display output for one live run (audit F1): per-token text
/// deltas accumulate here in memory, and one flush applies them through the
/// fenced activity path as a single bounded tail rewrite. Serialized by the
/// single actor thread — no process-global lock is involved.
#[derive(Default)]
struct RunActivity {
    pending: String,
    /// When the oldest unflushed byte was buffered (flush-window anchor).
    since: Option<Instant>,
    /// Passes a terminal event already waited for a failed final flush.
    terminal_deferrals: u32,
}

/// Flush a run's buffered display text once the oldest byte is this old.
/// Paired with the 250 ms scheduler tick: bounded latency, bounded rate.
const ACTIVITY_FLUSH_WINDOW: Duration = Duration::from_millis(400);
/// Memory bound for unflushed display text. The durable tail itself keeps
/// only the newest 1 MiB, so older buffered text is already droppable.
const ACTIVITY_BUFFER_BYTES: usize = 1024 * 1024;
/// Own-run Activity events buffered per actor pass. Buffering is O(1) and
/// memory-capped, so these do not spend the per-pass event budget; the
/// bound only guarantees a pass ends against a producer that bypasses the
/// adapters' bounded fan-out.
const ACTIVITY_DRAIN_EVENTS: usize = 4096;
/// Passes a terminal event waits for a failed final display flush before
/// it is applied anyway: display text must never hold a run's outcome, or
/// its execution slot, hostage to a persistent storage fault.
const ACTIVITY_TERMINAL_DEFERRALS: u32 = 8;

/// Display text a live run buffers itself: Activity for exactly this run
/// AND fencing token. Tokens repeat across missions (`revision + 1`), so a
/// token match alone could buffer another run's text into this run's tail;
/// anything else takes the fenced apply path, which routes by run id.
fn own_activity<'a>(event: &'a AdapterEvent, run_id: &Id, token: u64) -> Option<&'a str> {
    match event {
        AdapterEvent::Activity {
            run_id: owner,
            fencing_token,
            chunk,
        } if owner == run_id && *fencing_token == token => Some(chunk.as_str()),
        _ => None,
    }
}

impl RunActivity {
    /// Whether a terminal event should wait one more pass because the final
    /// display window failed to flush (text is still buffered). Applying it
    /// now would remove the run and discard that text while
    /// `mission.activity` already reports the tail complete. Bounded by
    /// [`ACTIVITY_TERMINAL_DEFERRALS`].
    fn defer_terminal(&mut self) -> bool {
        if self.pending.is_empty() {
            return false;
        }
        if self.terminal_deferrals >= ACTIVITY_TERMINAL_DEFERRALS {
            tracing::warn!(
                bytes = self.pending.len(),
                "mission activity flush kept failing; terminal event applied without it"
            );
            return false;
        }
        self.terminal_deferrals += 1;
        true
    }

    fn buffer(&mut self, chunk: &str) {
        if self.since.is_none() {
            self.since = Some(Instant::now());
        }
        self.pending.push_str(chunk);
        if self.pending.len() > ACTIVITY_BUFFER_BYTES {
            let mut drop = self.pending.len() - ACTIVITY_BUFFER_BYTES;
            while !self.pending.is_char_boundary(drop) {
                drop += 1;
            }
            self.pending.drain(..drop);
        }
    }
}

struct CommandWorker<T> {
    mission_id: Id,
    workspace: Workspace,
    token: u64,
    cancel: Arc<AtomicBool>,
    handle: std::thread::JoinHandle<Result<T, MissionRpcError>>,
}

fn before_submission(id: Id, token: u64, error: MissionRpcError) -> AdapterEvent {
    AdapterEvent::FailedBeforeSubmission {
        run_id: id,
        fencing_token: token,
        code: error.code,
        message: error.message,
        observed_at_unix_ms: crate::agent_runtime::rate_limits::unix_millis(),
        retry_after_unix_ms: None,
    }
}

fn deterministic_failure(id: Id, token: u64, error: MissionRpcError) -> AdapterEvent {
    if super::verification_exec::never_launched(&error) {
        before_submission(id, token, error)
    } else {
        AdapterEvent::Failed {
            run_id: id,
            fencing_token: token,
            code: error.code,
            message: error.message,
        }
    }
}

impl<T> CommandWorker<T> {
    fn finish(self, id: Id) -> Option<PendingCompletion> {
        let event = match self.handle.join() {
            Ok(Ok(_)) => return None,
            Ok(Err(error)) => deterministic_failure(id, self.token, error),
            // A panic does not prove that a native process or its descendants
            // ended. Retain uncertain ownership for explicit reconciliation.
            Err(_) => AdapterEvent::Disconnected {
                run_id: id,
                fencing_token: self.token,
            },
        };
        Some(PendingCompletion {
            mission_id: self.mission_id,
            workspace: self.workspace,
            event,
            capture: PatchCapture::default(),
        })
    }
}

pub(super) struct PendingCompletion {
    pub(super) mission_id: Id,
    pub(super) workspace: Workspace,
    pub(super) event: AdapterEvent,
    pub(super) capture: PatchCapture,
}

pub struct MissionActor {
    service: Arc<MissionService>,
    root: PathBuf,
    factory: AdapterFactory,
    live: HashMap<Id, LiveRun>,
    verifications: HashMap<Id, CommandWorker<workflow::VerificationRunResult>>,
    integrations: HashMap<Id, CommandWorker<()>>,
    deliveries: HashMap<Id, (term_storage::mission::types::StoredOutbox, DeliveryReceipt)>,
    delivering: HashMap<Id, DeliveryWorker>,
    completions: HashMap<Id, PendingCompletion>,
    dispatch_permitted: bool,
    host_admission: Option<super::engine::HostAdmission>,
    verification_executor: Option<super::verification_exec::Executor>,
    integration_executor: Option<super::verification_exec::Executor>,
}

/// What the actor loop needs to know to skip a pass safely (see [`IdleBackoff`]).
#[derive(Default)]
pub(super) struct IdleHints {
    /// Bumped after every RPC and every meaningful (non-housekeeping) commit, from any thread.
    epoch: std::sync::atomic::AtomicU64,
    /// Bumped by each completed dispatch pass, so a tick that never reached it is not idle.
    passes: std::sync::atomic::AtomicU64,
    /// The last dispatch pass saw work that can move on its own (engine.rs `dispatch_tick`).
    waiting: AtomicBool,
    /// Earliest `dispatch_after` of a running mission's parked task, passed or not (u64::MAX: none).
    next_deadline_ms: std::sync::atomic::AtomicU64,
}

impl IdleHints {
    pub(super) fn wake(&self) {
        self.epoch.fetch_add(1, Ordering::AcqRel);
    }

    pub(super) fn record_dispatch_pass(&self, waiting: bool, next_deadline_ms: u64) {
        self.waiting.store(waiting, Ordering::Release);
        self.next_deadline_ms
            .store(next_deadline_ms, Ordering::Release);
        self.passes.fetch_add(1, Ordering::AcqRel);
    }

    fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    fn passes(&self) -> u64 {
        self.passes.load(Ordering::Acquire)
    }
}

/// At most this many 250 ms loop turns are skipped in a row: anything the wake signals miss
/// (a transient read failure retried on the next pass) is delayed by at most 2 s.
const IDLE_SKIP_LIMIT: u32 = 7;

/// (dispatch permitted, recovery failed, recovered exec count) — a change runs a pass at once.
pub type IdleGate = (bool, bool, Option<usize>);

/// Skips full actor passes while nothing can change: no RPC or meaningful commit since the
/// last quiet pass, the same recovery gate, and no parked retry/reset deadline reached.
#[derive(Default)]
pub struct IdleBackoff {
    quiet: Option<(u64, IdleGate, u64, u32)>,
}

impl IdleBackoff {
    fn due(&mut self, epoch: u64, gate: IdleGate, now_ms: u64) -> bool {
        if let Some((quiet_epoch, quiet_gate, deadline_ms, skipped)) = self.quiet.as_mut() {
            if *quiet_epoch == epoch
                && *quiet_gate == gate
                && now_ms < *deadline_ms
                && *skipped < IDLE_SKIP_LIMIT
            {
                *skipped += 1;
                return false;
            }
        }
        self.quiet = None;
        true
    }

    /// `Some((epoch, gate, next deadline))` when the pass just run found nothing to do.
    fn settle(&mut self, quiet: Option<(u64, IdleGate, u64)>) {
        self.quiet = quiet.map(|(epoch, gate, deadline_ms)| (epoch, gate, deadline_ms, 0));
    }
}

/// True when no pending outbox row is owed a pass. Restart recovery parks an interrupted send
/// as `unknown` for good (it is never resent and nothing moves it on), and a queued message's
/// `route` row waits for a run that only a commit or an RPC can give it (both wake the actor).
/// Every other prepared or sending row keeps an idle actor ticking.
pub fn outbox_settled(pending: &[term_storage::mission::types::StoredOutbox]) -> bool {
    pending.iter().all(|intent| {
        intent.state == OutboxState::Unknown
            || (intent.state == OutboxState::Prepared
                && intent.operation == OutboxOperation::Message
                && intent.payload["mode"] == "route")
    })
}

impl MissionActor {
    /// One actor-loop turn: a full pass unless the idle backoff skips it. True when a pass ran.
    pub fn turn(&mut self, backoff: &mut IdleBackoff, gate: IdleGate, now_ms: u64) -> bool {
        let service = self.service.clone();
        if !backoff.due(service.idle.epoch(), gate, now_ms) {
            return false;
        }
        let (epoch, passes) = (service.idle.epoch(), service.idle.passes());
        let ticked = self.tick();
        if let Err(error) = &ticked {
            tracing::warn!(code=?error.code, message=%error.message, "mission tick failed");
        }
        let quiet = ticked.is_ok()
            && gate.0
            && self.is_idle()
            && service.idle.epoch() == epoch
            && service.idle.passes() != passes
            && !service.idle.waiting.load(Ordering::Acquire)
            && service
                .storage
                .mission_outbox()
                .is_ok_and(|pending| outbox_settled(&pending));
        let deadline_ms = service.idle.next_deadline_ms.load(Ordering::Acquire);
        backoff.settle(quiet.then_some((epoch, gate, deadline_ms)));
        true
    }

    /// No in-memory work: adapters, deliveries, completions and workers all report back here.
    fn is_idle(&self) -> bool {
        self.live.is_empty()
            && self.verifications.is_empty()
            && self.integrations.is_empty()
            && self.deliveries.is_empty()
            && self.delivering.is_empty()
            && self.completions.is_empty()
    }

    pub fn new(service: Arc<MissionService>, root: PathBuf, factory: AdapterFactory) -> Self {
        let completions = service.saves.take_recovered();
        Self {
            service,
            root,
            factory,
            live: HashMap::new(),
            verifications: HashMap::new(),
            integrations: HashMap::new(),
            deliveries: HashMap::new(),
            delivering: HashMap::new(),
            completions,
            dispatch_permitted: true,
            host_admission: None,
            verification_executor: None,
            integration_executor: None,
        }
    }

    /// Production wiring: ask the shared exec ledger before each start, so work
    /// the host cannot take yet waits as ready instead of failing at spawn. Rigs
    /// whose scripted providers never reserve an exec leave this off.
    pub fn with_host_admission(mut self, supervisor: Arc<crate::exec::ExecSupervisor>) -> Self {
        self.host_admission = Some(super::engine::HostAdmission::new(supervisor));
        self
    }

    /// With host admission on, also wait while the workspace disk is short
    /// ([`super::engine::HostAdmission::with_disk`]).
    pub fn with_workspace_disk(
        mut self,
        probe: impl Fn() -> Option<(u64, u64)> + Send + Sync + 'static,
    ) -> Self {
        self.host_admission = self.host_admission.map(|host| host.with_disk(probe));
        self
    }

    pub fn with_verification_exec(
        mut self,
        supervisor: Arc<crate::exec::ExecSupervisor>,
        runtime: tokio::runtime::Handle,
    ) -> Self {
        self.verification_executor = Some(super::verification_exec::Executor {
            supervisor,
            runtime,
        });
        self
    }

    /// Production wiring: all deterministic commands share native ownership.
    pub fn with_deterministic_exec(
        mut self,
        supervisor: Arc<crate::exec::ExecSupervisor>,
        runtime: tokio::runtime::Handle,
    ) -> Self {
        let executor = super::verification_exec::Executor {
            supervisor,
            runtime,
        };
        self.integration_executor = Some(executor.clone());
        self.verification_executor = Some(executor);
        self
    }

    pub fn live_count(&self) -> usize {
        self.live.len() + self.verifications.len() + self.integrations.len()
    }

    /// Admission recovery can block new work while existing providers,
    /// cancellation, terminal persistence, and control settlement still run.
    pub fn set_dispatch_permitted(&mut self, permitted: bool) {
        self.dispatch_permitted = permitted;
    }

    pub fn tick(&mut self) -> Result<(), MissionRpcError> {
        match self.tick_inner() {
            // User control and verification workers legitimately win CAS
            // races. Recompute on the next pass; never stop the actor.
            Err(error) if error.code == MissionErrorCode::RevisionConflict => Ok(()),
            result => result,
        }
    }

    fn tick_inner(&mut self) -> Result<(), MissionRpcError> {
        // Process ownership can end before a concurrent user mutation wins
        // CAS. Keep the terminal evidence until its projection is committed.
        for id in self.completions.keys().cloned().collect::<Vec<_>>() {
            if self.service.saves.waiting(&id) {
                continue;
            }
            let completion = self.completions.get_mut(&id).expect("pending completion");
            match self.service.apply_adapter_event_outcome(
                &completion.mission_id,
                &completion.event,
                Some(&completion.workspace),
                Some(&mut completion.capture),
            ) {
                Ok(outcome) => {
                    // Only once the projection is committed (11 §7): a lost
                    // CAS above must not leave an observation of a transition
                    // that never happened.
                    if let Some(update) = &outcome.run_evidence {
                        self.service.record_run_evidence(update);
                    }
                    self.service.saves.clear(&id);
                    self.completions.remove(&id);
                }
                Err(e)
                    if matches!(
                        e.code,
                        MissionErrorCode::RevisionConflict | MissionErrorCode::StorageUnavailable
                    ) =>
                {
                    let failures = self.service.saves.postpone(
                        &completion.mission_id,
                        &id,
                        e.code,
                        completion.capture.save_stage(),
                    );
                    if failures.is_power_of_two() {
                        tracing::warn!(run_id = %id, failures, code = ?e.code,
                            "retrying retained result without launching an adapter");
                    }
                }
                Err(e)
                    if completion.capture.journaled()
                        && matches!(&completion.event, AdapterEvent::Result { .. }) =>
                {
                    // Evidence changed before publication. Never publish it or
                    // leave the actor blocked behind an invalid result.
                    self.service.saves.clear(&id);
                    completion.event = AdapterEvent::Failed {
                        run_id: id.clone(),
                        fencing_token: completion.event.fencing_token(),
                        code: e.code,
                        message: e.message,
                    };
                }
                Err(e) => return Err(e),
            }
        }
        self.service.checkpoint_time()?;
        self.collect_deliveries();
        let delivery_ids: Vec<_> = self.deliveries.keys().cloned().collect();
        for id in delivery_ids {
            let (intent, receipt) = &self.deliveries[&id];
            match self.service.record_delivery(intent, receipt) {
                Ok(()) => {
                    self.deliveries.remove(&id);
                }
                Err(e) if e.code == MissionErrorCode::RevisionConflict => {}
                Err(e) => return Err(e),
            }
        }
        self.service.reconcile_unknown_runs()?;
        // Reconcile twice around provider events, but retry a failed question
        // write only on the next tick.
        let mut deferred_questions = HashSet::new();
        self.service
            .reconcile_task_failures(&mut deferred_questions)?;
        self.service.route_messages()?;
        self.dispatch_deliveries()?;
        // Consume a bounded number per actor pass. Pending events stay in
        // memory until their DB commit succeeds, including CAS conflicts.
        let ids: Vec<Id> = self.live.keys().cloned().collect();
        let mut capturing = self.live.values().filter(|run| run.capture.busy()).count();
        for id in ids {
            let mut remove = false;
            if let Some(live) = self.live.get_mut(&id) {
                if live.capture.busy() || self.service.saves.waiting(&id) {
                    continue;
                }
                live.capture.collect();
                if live
                    .starting
                    .as_ref()
                    .is_some_and(|worker| worker.is_finished())
                {
                    let result = live.starting.take().expect("finished starter").join();
                    match result {
                        Ok(Ok(())) => {
                            // Cancellation can arrive before the adapter has
                            // registered its process. Reissue it now that
                            // start completed; the durable gate also rejects
                            // a release after the Run was cancelled.
                            if live.interrupted.is_some() {
                                let _ = live.adapter.interrupt(&id);
                            }
                        }
                        Ok(Err(StartFailure::Preflight(error))) => {
                            // No provider start was attempted. The local CLI
                            // version helper has already completed cleanup.
                            live.closed = true;
                            live.pending = Some(before_submission(id.clone(), live.token, error));
                        }
                        Ok(Err(StartFailure::Provider(error))) => {
                            live.closed = matches!(live.adapter.inspect(&id), RunProbe::Absent)
                                || matches!(
                                    live.adapter.close(&id),
                                    CancelReceipt::Confirmed { .. }
                                );
                            live.pending = Some(if live.closed {
                                if crate::agent_runtime::retry::has_submission_proof(&error) {
                                    crate::agent_runtime::retry::failure(
                                        id.clone(),
                                        live.token,
                                        MissionErrorCode::ProviderUnavailable,
                                        "provider failed before the task request was submitted"
                                            .into(),
                                    )
                                } else {
                                    AdapterEvent::Failed {
                                    run_id: id.clone(),
                                    fencing_token: live.token,
                                    code: match error.kind() {
                                        std::io::ErrorKind::PermissionDenied => {
                                            MissionErrorCode::AuthRequired
                                        }
                                        std::io::ErrorKind::InvalidInput => {
                                            MissionErrorCode::PolicyDenied
                                        }
                                        _ => MissionErrorCode::ProviderUnavailable,
                                    },
                                    message:
                                        "provider could not start with the selected configuration"
                                            .into(),
                                }
                                }
                            } else {
                                AdapterEvent::Disconnected {
                                    run_id: id.clone(),
                                    fencing_token: live.token,
                                }
                            });
                        }
                        Err(_) => {
                            // A panic is not absence evidence. Keep ownership
                            // until close confirms what happened externally.
                            live.pending = Some(AdapterEvent::Disconnected {
                                run_id: id.clone(),
                                fencing_token: live.token,
                            });
                        }
                    }
                }
                // Own-run Activity only appends to the memory-capped buffer,
                // so it does not spend this pass's event budget: a burst of
                // deltas cannot starve the approval or terminal event queued
                // behind it, nor leave the subscriber queue growing.
                let mut budget = if live.starting.is_none() { 64 } else { 0 };
                let mut activity_budget = ACTIVITY_DRAIN_EVENTS;
                let mut deferred_terminal = false;
                while budget > 0 {
                    if live.pending.is_none() {
                        live.pending = live.stream.try_next();
                    }
                    let Some(event) = live.pending.take() else {
                        break;
                    };
                    // Display deltas buffer in memory and are applied once
                    // per flush window; they carry no state transition, so
                    // the mission snapshot is not materialized per token.
                    if let Some(chunk) = own_activity(&event, &id, live.token) {
                        if activity_budget == 0 {
                            live.pending = Some(event);
                            break;
                        }
                        activity_budget -= 1;
                        live.activity.buffer(chunk);
                        continue;
                    }
                    budget -= 1;
                    // Any non-Activity event (notably a terminal one) orders
                    // the buffered display text ahead of the state change it
                    // observes, so the durable tail is complete before the
                    // run's final projection commits. A failed final flush
                    // holds the terminal event for a bounded number of passes
                    // rather than discarding the retained text on removal.
                    MissionActor::flush_activity(&self.service, live, &id);
                    let terminal = event.is_terminal();
                    if terminal && live.activity.defer_terminal() {
                        deferred_terminal = true;
                        live.pending = Some(event);
                        break;
                    }
                    if terminal && !live.closed {
                        if matches!(live.adapter.close(&id), CancelReceipt::Confirmed { .. }) {
                            live.closed = true;
                        } else {
                            live.stop_unconfirmed(&id);
                            live.pending = Some(event);
                            break;
                        }
                    }
                    let patch = matches!(
                        &event,
                        AdapterEvent::Result {
                            result: ProviderResult::Patch { .. },
                            ..
                        }
                    );
                    // A claimed stop consumes no capture slot: the service
                    // projects cancellation before entering the Git path.
                    if patch
                        && live.interrupted.is_none()
                        && !live.capture.started()
                        && capturing >= MAX_CAPTURES
                    {
                        live.pending = Some(event);
                        break;
                    }
                    match self.service.apply_adapter_event_outcome(
                        &live.mission_id,
                        &event,
                        Some(&live.workspace),
                        Some(&mut live.capture),
                    ) {
                        Ok(outcome) if outcome.capture_pending => {
                            capturing += 1;
                            live.pending = Some(event);
                            break;
                        }
                        Ok(outcome) => {
                            live.conflicts = 0;
                            if matches!(event, AdapterEvent::ApprovalRequested { .. }) {
                                live.waiting = true;
                                if let Some(host) = &self.host_admission {
                                    host.supervisor.pause_run_clock(&id, true);
                                }
                            }
                            // What this Run proved about the installed CLI,
                            // recorded outside the transaction that just
                            // committed and never able to fail it (11 §7).
                            if let Some(update) = &outcome.run_evidence {
                                self.service.record_run_evidence(update);
                            }
                            if terminal {
                                remove = true;
                                break;
                            }
                        }
                        Err(error) if error.code == MissionErrorCode::RevisionConflict => {
                            live.conflicts = live.conflicts.saturating_add(1);
                            if terminal {
                                self.service.saves.postpone(
                                    &live.mission_id,
                                    &id,
                                    error.code,
                                    live.capture.save_stage(),
                                );
                            }
                            // Report persistent save conflicts early and then
                            // sparsely, without logging any provider content.
                            if (terminal && live.conflicts >= 4 && live.conflicts.is_power_of_two())
                                || (!terminal && live.conflicts == CONFLICT_WARN_PASSES)
                            {
                                tracing::warn!(run_id = %id, mission_id = %live.mission_id, terminal,
                                    passes = live.conflicts,
                                    current_revision = ?error.details.current_revision,
                                    patch_captured = live.capture.candidate().is_some(),
                                    "adapter event keeps losing the mission revision race; still retrying");
                            }
                            live.pending = Some(event);
                            break;
                        }
                        Err(error)
                            if terminal && error.code != MissionErrorCode::StorageUnavailable =>
                        {
                            // Invalid model output is a recorded failure; never
                            // silently adopt a partially validated result.
                            live.pending = Some(
                                if error.details.reason_code.as_deref()
                                    == Some(super::plan_repair::FORMAT_REJECTED)
                                    && matches!(event, AdapterEvent::Result { .. })
                                {
                                    let AdapterEvent::Result { result, .. } = event else {
                                        unreachable!()
                                    };
                                    AdapterEvent::InvalidResult {
                                        run_id: id.clone(),
                                        fencing_token: live.token,
                                        code: error.code,
                                        message: error.message,
                                        rejected_result: Some(
                                            serde_json::to_string(&result)
                                                .expect("provider result"),
                                        ),
                                    }
                                } else {
                                    AdapterEvent::Failed {
                                        run_id: id.clone(),
                                        fencing_token: live.token,
                                        code: error.code,
                                        message: error.message,
                                    }
                                },
                            );
                            break;
                        }
                        Err(error) if terminal => {
                            // A storage outage for one completed run must not
                            // starve the remaining teams or start a new run.
                            let failures = self.service.saves.postpone(
                                &live.mission_id,
                                &id,
                                error.code,
                                live.capture.save_stage(),
                            );
                            if failures.is_power_of_two() {
                                tracing::warn!(run_id = %id, mission_id = %live.mission_id,
                                    attempts = failures, code = ?error.code,
                                    "run result still pending; retrying without relaunch");
                            }
                            live.pending = Some(event);
                            break;
                        }
                        Err(error) => {
                            // Keep nonterminal events such as approval requests
                            // in order. The adapter will not resend them.
                            live.pending = Some(event);
                            return Err(error);
                        }
                    }
                }
                // A terminal event held this pass for its final display flush
                // is real provider evidence; never replace it with the
                // cancellation fallback.
                if !remove
                    && !deferred_terminal
                    && !live.closed
                    && live
                        .interrupted
                        .is_some_and(|at| at.elapsed() >= Duration::from_secs(10))
                {
                    if matches!(live.adapter.close(&id), CancelReceipt::Confirmed { .. }) {
                        live.closed = true;
                        live.pending = Some(AdapterEvent::Failed {
                            run_id: id.clone(),
                            fencing_token: live.token,
                            code: MissionErrorCode::InvalidState,
                            message: "run was cancelled".into(),
                        });
                    } else {
                        live.stop_unconfirmed(&id);
                    }
                }
                // A run that went quiet flushes its last partial window on a
                // later tick; an active stream flushes at most once per
                // window (audit F1).
                if live
                    .activity
                    .since
                    .is_some_and(|at| at.elapsed() >= ACTIVITY_FLUSH_WINDOW)
                {
                    MissionActor::flush_activity(&self.service, live, &id);
                }
            }
            if remove {
                self.service.saves.clear(&id);
                self.live.remove(&id);
            } else if self.live.get(&id).is_some_and(|live| {
                live.closed
                    && live.capture.journaled()
                    && matches!(&live.pending, Some(AdapterEvent::Result { .. }))
            }) {
                // A validated, journaled result needs no adapter. Give it
                // the same priority as one restored on startup, before
                // unrelated timing, messaging and scheduling work.
                let mut live = self.live.remove(&id).expect("closed writer");
                self.completions.insert(
                    id,
                    PendingCompletion {
                        mission_id: live.mission_id,
                        workspace: live.workspace,
                        event: live.pending.take().expect("pending result"),
                        capture: live.capture,
                    },
                );
            }
        }

        // Deterministic commands run outside the pump. Polling a quiet
        // verifier must not block provider events or mission control.
        let finished: Vec<Id> = self
            .verifications
            .iter()
            .filter(|(_, w)| w.handle.is_finished())
            .map(|(id, _)| id.clone())
            .collect();
        for id in finished {
            let worker = self.verifications.remove(&id).expect("finished worker");
            if let Some(completion) = worker.finish(id.clone()) {
                self.completions.insert(id, completion);
            }
        }
        let finished: Vec<_> = self
            .integrations
            .iter()
            .filter(|(_, worker)| worker.handle.is_finished())
            .map(|(id, _)| id.clone())
            .collect();
        for id in finished {
            let worker = self
                .integrations
                .remove(&id)
                .expect("finished integration worker");
            if let Some(completion) = worker.finish(id.clone()) {
                self.completions.insert(id, completion);
            }
        }
        for intent in self
            .service
            .storage
            .mission_outbox()
            .map_err(MissionService::store_error)?
        {
            if intent.operation != OutboxOperation::Cancel || intent.state != OutboxState::Prepared
            {
                continue;
            }
            let Some(run_id) = &intent.run_id else {
                continue;
            };
            if !self.live.contains_key(run_id)
                && !self.verifications.contains_key(run_id)
                && !self.integrations.contains_key(run_id)
                && !self.completions.contains_key(run_id)
            {
                continue;
            }
            let mission = self.service.read_mission(&intent.mission_id)?;
            self.service.commit_actor(
                mission,
                "engine.claim_cancel",
                vec![],
                vec![OutboxUpdate {
                    id: intent.id,
                    expected_state: OutboxState::Prepared,
                    state: OutboxState::Sending,
                    fencing_token: intent.fencing_token,
                }],
            )?;
            self.service.saves.clear(run_id);
            if let Some(live) = self.live.get_mut(run_id) {
                if live.interrupted.is_none() {
                    if !live.closed {
                        let _ = live.adapter.interrupt(run_id);
                    }
                    live.interrupted = Some(Instant::now());
                }
            }
            if let Some(worker) = self.verifications.get(run_id) {
                worker.cancel.store(true, Ordering::Release);
            }
            if let Some(worker) = self.integrations.get(run_id) {
                worker.cancel.store(true, Ordering::Release);
            }
        }
        self.settle_controls()?;
        self.service
            .reconcile_task_failures(&mut deferred_questions)?;
        self.service.route_messages()?;
        if !self.dispatch_permitted || self.service.shutting_down() {
            return Ok(());
        }
        self.service
            .advance_workflows(&self.root, self.integration_executor.is_some())?;
        self.service
            .dispatch_tick_with(self.host_admission.as_mut())?;
        let intents = self
            .service
            .storage
            .mission_outbox()
            .map_err(MissionService::store_error)?;
        for intent in intents {
            if self.service.shutting_down() {
                break;
            }
            if intent.state != OutboxState::Prepared {
                continue;
            }
            if self.host_admission.as_ref().is_some_and(|host| {
                intent
                    .run_id
                    .as_ref()
                    .is_some_and(|run| host.deferred_runs.contains(run))
            }) && matches!(
                intent.operation,
                OutboxOperation::Verify | OutboxOperation::Start
            ) {
                continue;
            }
            if intent.operation == OutboxOperation::Verify {
                let job = match self.service.prepare_verification(
                    &intent,
                    &self.root,
                    self.verification_executor.is_some(),
                ) {
                    Ok(Some(job)) => job,
                    Ok(None) => continue,
                    Err(e) if e.code == MissionErrorCode::RevisionConflict => continue,
                    Err(e) if e.code == MissionErrorCode::StorageUnavailable => return Err(e),
                    Err(e) => {
                        self.fail_unsent(&intent, &e)?;
                        continue;
                    }
                };
                let cancel = Arc::new(AtomicBool::new(false));
                let worker_cancel = cancel.clone();
                let service = self.service.clone();
                let mission_id = job.mission_id.clone();
                let workspace = job.workspace.clone();
                let id = job.run_id.clone();
                let token = job.token;
                let executor = self.verification_executor.clone();
                let handle = std::thread::spawn(move || {
                    let path = std::path::Path::new(&job.workspace.path);
                    std::fs::create_dir_all(path.parent().expect("workspaces parent")).map_err(
                        |e| MissionRpcError::new(MissionErrorCode::Internal, e.to_string()),
                    )?;
                    workflow::run_verification_cancellable(
                        &service,
                        &service.artifacts,
                        &workflow::VerificationRequest {
                            mission_id: &job.mission_id,
                            command: &job.command,
                            candidate_id: &job.candidate_id,
                            repository: &job.repository,
                            worktree: path,
                            verify_task_id: &job.task_id,
                            verify_run_id: &job.run_id,
                            requirement_ids: job.requirement_ids,
                        },
                        &worker_cancel,
                        executor.as_ref(),
                    )
                });
                self.verifications.insert(
                    id,
                    CommandWorker {
                        mission_id,
                        workspace,
                        token,
                        cancel,
                        handle,
                    },
                );
                continue;
            }
            if intent.operation != OutboxOperation::Start {
                continue;
            }
            if let Some(executor) = self.integration_executor.clone() {
                match self
                    .service
                    .prepare_integration(&intent, &self.root, &executor)
                {
                    Ok(Some(job)) => {
                        let id = job.run_id().clone();
                        let mission_id = job.workspace.mission_id.clone();
                        let workspace = job.workspace.clone();
                        let token = job.token;
                        let cancel = Arc::new(AtomicBool::new(false));
                        let worker_cancel = cancel.clone();
                        let service = self.service.clone();
                        let handle = std::thread::spawn(move || {
                            job.execute(&service, &executor, &worker_cancel)
                        });
                        self.integrations.insert(
                            id,
                            CommandWorker {
                                mission_id,
                                workspace,
                                token,
                                cancel,
                                handle,
                            },
                        );
                        continue;
                    }
                    Ok(None) => {}
                    Err(e) if e.code == MissionErrorCode::RevisionConflict => continue,
                    Err(e) if e.code == MissionErrorCode::StorageUnavailable => return Err(e),
                    Err(e) => {
                        self.fail_unsent(&intent, &e)?;
                        continue;
                    }
                }
            }
            if intent
                .run_id
                .as_ref()
                .is_some_and(|id| self.live.contains_key(id))
            {
                continue;
            }
            let prepared = match self.service.prepare_run(&intent, &self.root) {
                Ok(Some(prepared)) => prepared,
                Ok(None) => continue,
                Err(error) if error.code == MissionErrorCode::RevisionConflict => continue,
                Err(error) if error.code == MissionErrorCode::StorageUnavailable => {
                    return Err(error)
                }
                Err(error) => {
                    self.fail_unsent(&intent, &error)?;
                    continue;
                }
            };
            let id = prepared.start.run_id.clone();
            let adapter = match (self.factory)(&prepared.start) {
                Ok(adapter) => adapter,
                Err(error) => {
                    self.completions.insert(
                        id.clone(),
                        PendingCompletion {
                            mission_id: prepared.mission_id,
                            workspace: prepared.workspace,
                            capture: PatchCapture::default(),
                            event: AdapterEvent::Failed {
                                run_id: id,
                                fencing_token: prepared.start.fencing_token,
                                code: MissionErrorCode::CapabilityUnsupported,
                                message: error.to_string(),
                            },
                        },
                    );
                    continue;
                }
            };
            let stream = adapter.subscribe();
            let token = prepared.start.fencing_token;
            let starter = adapter.clone();
            let start_service = self.service.clone();
            let worker = std::thread::Builder::new()
                .name(format!("mission-start-{id}"))
                .spawn(move || {
                    // A claim can commit just before shutdown. Only this
                    // worker knows whether adapter.start was ever called.
                    start_service
                        .check_launch(&prepared.start.mission_id)
                        .map_err(StartFailure::Preflight)?;
                    start_service
                        .validate_runtime_before_start(&prepared.start)
                        .map_err(StartFailure::Preflight)?;
                    start_service
                        .check_launch(&prepared.start.mission_id)
                        .map_err(StartFailure::Preflight)?;
                    starter
                        .start(prepared.start)
                        .map_err(StartFailure::Provider)
                });
            let (starting, pending, closed) = match worker {
                Ok(worker) => (Some(worker), None, false),
                Err(_) => (
                    None,
                    Some(AdapterEvent::Failed {
                        run_id: id.clone(),
                        fencing_token: token,
                        code: MissionErrorCode::ProviderUnavailable,
                        message: "provider start worker could not be created".into(),
                    }),
                    true,
                ),
            };
            self.live.insert(
                id.clone(),
                LiveRun {
                    mission_id: prepared.mission_id,
                    workspace: prepared.workspace,
                    adapter,
                    stream,
                    pending,
                    closed,
                    waiting: false,
                    interrupted: None,
                    token,
                    starting,
                    activity: RunActivity::default(),
                    capture: PatchCapture::default(),
                    conflicts: 0,
                    unclosed: 0,
                },
            );
        }
        Ok(())
    }

    /// Apply one run's coalesced display buffer through the fenced activity
    /// path. A CAS conflict with a concurrent user mutation is transient, so
    /// one immediate retry protects a terminal boundary's final window; any
    /// remaining failure retains the buffered text for the next tick —
    /// display output must never abort the actor's pass — and a terminal
    /// event behind it waits a bounded number of passes
    /// ([`RunActivity::defer_terminal`]). `apply_activity`
    /// re-checks the run fence and terminal state, so late text of a
    /// finished run is dropped exactly as per-delta application did before
    /// coalescing.
    fn flush_activity(service: &Arc<MissionService>, live: &mut LiveRun, run_id: &Id) {
        if live.activity.pending.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut live.activity.pending);
        live.activity.since = None;
        let mut conflict_retries = 1;
        loop {
            match service.apply_activity(&live.mission_id, run_id, live.token, &pending) {
                Ok(_) => return,
                Err(error)
                    if error.code == MissionErrorCode::RevisionConflict && conflict_retries > 0 =>
                {
                    conflict_retries -= 1;
                }
                Err(error) => {
                    tracing::warn!(code = ?error.code, run_id = %run_id,
                        "mission activity flush deferred; buffered text retained");
                    live.activity.buffer(&pending);
                    return;
                }
            }
        }
    }

    fn fail_unsent(
        &self,
        intent: &term_storage::mission::types::StoredOutbox,
        error: &MissionRpcError,
    ) -> Result<(), MissionRpcError> {
        let snapshot = workflow::load_entities(&self.service.storage, &intent.mission_id)?;
        let Some(mut run) = snapshot
            .runs
            .iter()
            .find(|r| Some(&r.id) == intent.run_id.as_ref())
            .cloned()
        else {
            return Ok(());
        };
        if run.state != RunState::Prepared || run.dispatch_state != RunDispatchState::Unsent {
            return Ok(());
        }
        let Some(mut task) = snapshot.tasks.iter().find(|t| t.id == run.task_id).cloned() else {
            return Ok(());
        };
        run.state = RunState::Failed;
        run.failure_code = Some(error.code);
        run.ended_at = Some(term_storage::time::now_iso8601());
        // A diagnostic write failure must not leave an unsent run queued for
        // preparation again. The state and lease transition still has to commit.
        run.result_ref = match workflow::store_artifact(
            &self.service.artifacts,
            &intent.mission_id,
            "text/plain",
            error.message.as_bytes(),
        ) {
            Ok(reference) => Some(reference),
            Err(cause) if cause.code == MissionErrorCode::StorageUnavailable => {
                tracing::warn!(run_id = %run.id, failure_code = ?error.code,
                    "could not store unsent run diagnostic");
                None
            }
            Err(cause) => return Err(cause),
        };
        task.state = TaskState::Failed;
        task.active_run_id = None;
        task.blocked_code = Some(match error.details.reason_code.as_deref() {
            Some("planning_base_unavailable") => "planning_base_unavailable".into(),
            Some("workspace_directory_collision") => "workspace_directory_collision".into(),
            Some("git_worktrees_directory_collision") => "git_worktrees_directory_collision".into(),
            Some("git_worktree_creation_failed") => "git_worktree_creation_failed".into(),
            _ => format!("{:?}", error.code),
        });
        let mut entities = Vec::new();
        entities.extend(super::outbox::release_unsent_workspace(
            &run,
            &snapshot.workspaces,
        ));
        entities.insert(0, Entity::Task(Box::new(task)));
        entities.insert(0, Entity::Run(Box::new(run)));
        self.service.commit_actor(
            snapshot.mission,
            "engine.prepare_failed",
            entities,
            vec![OutboxUpdate {
                id: intent.id.clone(),
                expected_state: OutboxState::Prepared,
                state: OutboxState::Failed,
                fencing_token: intent.fencing_token,
            }],
        )
    }

    fn settle_controls(&self) -> Result<(), MissionRpcError> {
        let intents = self
            .service
            .storage
            .mission_outbox()
            .map_err(MissionService::store_error)?;
        let mut cursor = None;
        loop {
            let (missions, next) = self
                .service
                .storage
                .mission_list(cursor, 50, false)
                .map_err(MissionService::store_error)?;
            for mission in missions {
                let snapshot = workflow::load_entities(&self.service.storage, &mission.id)?;
                let mut updates = Vec::new();
                for intent in intents
                    .iter()
                    .filter(|i| i.mission_id == mission.id && i.state == OutboxState::Prepared)
                {
                    let Some(run) = snapshot
                        .runs
                        .iter()
                        .find(|r| Some(&r.id) == intent.run_id.as_ref())
                    else {
                        continue;
                    };
                    if run.holds_execution_slot() {
                        continue;
                    }
                    if matches!(
                        intent.operation,
                        OutboxOperation::Start | OutboxOperation::Verify
                    ) {
                        updates.push(OutboxUpdate {
                            id: intent.id.clone(),
                            expected_state: OutboxState::Prepared,
                            state: OutboxState::Failed,
                            fencing_token: intent.fencing_token,
                        });
                    } else if intent.operation == OutboxOperation::Cancel {
                        for (expected_state, state) in [
                            (OutboxState::Prepared, OutboxState::Sending),
                            (OutboxState::Sending, OutboxState::Acknowledged),
                        ] {
                            updates.push(OutboxUpdate {
                                id: intent.id.clone(),
                                expected_state,
                                state,
                                fencing_token: intent.fencing_token,
                            });
                        }
                    }
                }
                let exec_cleanup_pending = super::failure_repair::exec_cleanup_pending(&snapshot);
                let mut mission = snapshot.mission;
                // A deterministic step commits its result just before its worker
                // returns. Wait until the actor has joined that worker too;
                // otherwise Paused can race the last owned execution frame.
                let workers_owned = self.live.values().any(|r| r.mission_id == mission.id)
                    || self
                        .integrations
                        .values()
                        .any(|r| r.mission_id == mission.id)
                    || self
                        .verifications
                        .values()
                        .any(|r| r.mission_id == mission.id)
                    || self
                        .completions
                        .values()
                        .any(|r| r.mission_id == mission.id);
                let settle = matches!(
                    mission.state,
                    MissionState::Pausing | MissionState::Stopping
                ) && !workers_owned
                    && (mission.state != MissionState::Stopping || !exec_cleanup_pending)
                    && !snapshot.runs.iter().any(|r| {
                        r.holds_execution_slot()
                            && !(mission.state == MissionState::Pausing
                                && r.state == RunState::Prepared
                                && r.dispatch_state == RunDispatchState::Unsent)
                    });
                if settle {
                    mission.state = if mission.state == MissionState::Pausing {
                        MissionState::Paused
                    } else if mission.failure_code.is_some() {
                        MissionState::Failed
                    } else {
                        MissionState::Cancelled
                    };
                }
                if !settle && updates.is_empty() {
                    continue;
                }
                self.service
                    .commit_actor(mission, "engine.control_settled", vec![], updates)?;
            }
            if next.is_none() {
                break;
            }
            cursor = next;
        }
        Ok(())
    }

    // A final result may still be waiting for a capture slot or its DB
    // commit. Reuse the same capture and recheck the run fence on retry.
    fn save_on_shutdown(
        service: &MissionService,
        mission_id: &Id,
        workspace: &Workspace,
        event: &AdapterEvent,
        capture: &mut PatchCapture,
    ) {
        let mut retries = 2;
        loop {
            capture.collect();
            match service.apply_adapter_event_outcome(
                mission_id,
                event,
                Some(workspace),
                Some(&mut *capture),
            ) {
                Ok(outcome) if outcome.capture_pending => continue,
                Ok(outcome) => {
                    if let Some(update) = &outcome.run_evidence {
                        service.record_run_evidence(update);
                    }
                    return;
                }
                Err(error)
                    if retries > 0
                        && matches!(
                            error.code,
                            MissionErrorCode::RevisionConflict
                                | MissionErrorCode::StorageUnavailable
                        ) =>
                {
                    retries -= 1
                }
                Err(error) => {
                    tracing::warn!(run_id = %event.run_id(), code = ?error.code,
                        "shutdown result awaits recovery");
                    return;
                }
            }
        }
    }

    pub fn shutdown(&mut self) {
        for worker in self.verifications.values() {
            worker.cancel.store(true, Ordering::Release);
        }
        for worker in self.integrations.values() {
            worker.cancel.store(true, Ordering::Release);
        }
        // Join existing captures before starting any that were queued.
        for live in self.live.values_mut() {
            live.capture.collect();
        }
        for (id, live) in &mut self.live {
            if let Some(starter) = live.starting.take() {
                let _ = live.adapter.interrupt(id);
                if let Ok(Err(StartFailure::Preflight(error))) = starter.join() {
                    live.closed = true;
                    live.pending = Some(before_submission(id.clone(), live.token, error));
                }
            }
            let confirmed =
                live.closed || matches!(live.adapter.close(id), CancelReceipt::Confirmed { .. });
            MissionActor::flush_activity(&self.service, live, id);
            if confirmed {
                if let Some(event) = live.pending.as_ref().filter(|event| event.is_terminal()) {
                    Self::save_on_shutdown(
                        &self.service,
                        &live.mission_id,
                        &live.workspace,
                        event,
                        &mut live.capture,
                    );
                    continue;
                }
            }
            let event = if confirmed {
                AdapterEvent::Failed {
                    run_id: id.clone(),
                    fencing_token: live.token,
                    code: MissionErrorCode::ProviderUnavailable,
                    message:
                        "daemon shut down during execution; retry requires an explicit decision"
                            .into(),
                }
            } else {
                AdapterEvent::Disconnected {
                    run_id: id.clone(),
                    fencing_token: live.token,
                }
            };
            Self::save_on_shutdown(
                &self.service,
                &live.mission_id,
                &live.workspace,
                &event,
                &mut live.capture,
            );
        }
        self.live.clear();
        for (_, worker) in self.delivering.drain() {
            let receipt = worker.handle.join().unwrap_or(DeliveryReceipt::Unknown {
                reason: "delivery worker ended without a receipt",
            });
            self.deliveries
                .insert(worker.intent.id.clone(), (worker.intent, receipt));
        }
        for (_, (intent, receipt)) in self.deliveries.drain() {
            let _ = self.service.record_delivery(&intent, &receipt);
        }
        for (id, worker) in self.verifications.drain() {
            if let Some(completion) = worker.finish(id.clone()) {
                self.completions.insert(id, completion);
            }
        }
        for (id, worker) in self.integrations.drain() {
            if let Some(completion) = worker.finish(id.clone()) {
                self.completions.insert(id, completion);
            }
        }
        for (_, mut completion) in self.completions.drain() {
            Self::save_on_shutdown(
                &self.service,
                &completion.mission_id,
                &completion.workspace,
                &completion.event,
                &mut completion.capture,
            );
        }
        if let Err(error) = self.service.flush_time() {
            tracing::warn!(code=?error.code,"mission time flush failed during shutdown");
        }
    }
}

/// Use the same runtime selection and supervised launch path for daemon and IPC fixtures.
pub fn cli_adapter_factory(
    state: &crate::state::DaemonState,
    shared_exec: Arc<crate::exec::ExecSupervisor>,
    connections: std::io::Result<Arc<crate::connections::ConnectionStore>>,
) -> AdapterFactory {
    let runtime = state.runtime.clone();
    let claude_configs = state.paths.missions_dir().join("runtime/claude");
    let codex_configs = state.paths.missions_dir().join("runtime/codex");
    let opencode_configs = state.paths.missions_dir().join("runtime/opencode");
    let data_root = state.paths.root().to_path_buf();
    Arc::new(move |run| {
        if !matches!(
            run.binding.runtime,
            RuntimeKind::Opencode | RuntimeKind::Codex | RuntimeKind::Claude
        ) && (run.binding.credential_ref.is_some() || run.binding.endpoint_ref.is_some())
        {
            return Err(std::io::Error::other(
                "binding credential/endpoint reference has no daemon resolver",
            ));
        }
        match run.binding.runtime {
            RuntimeKind::Gemini => Ok(crate::agent_runtime::gemini::adapter(
                shared_exec.clone(),
                runtime.clone(),
            )),
            RuntimeKind::Kimi => Ok(crate::agent_runtime::claude::ClaudePrintAdapter::kimi(
                shared_exec.clone(),
                runtime.clone(),
            )),
            RuntimeKind::Codex => Ok(crate::agent_runtime::codex::CodexAdapter::authenticated(
                shared_exec.clone(),
                runtime.clone(),
                connections.as_ref().ok().cloned(),
                codex_configs.clone(),
            )),
            RuntimeKind::Claude => Ok(
                crate::agent_runtime::claude::ClaudePrintAdapter::authenticated(
                    shared_exec.clone(),
                    runtime.clone(),
                    claude_configs.clone(),
                    Some(data_root.clone()),
                    connections.as_ref().ok().cloned(),
                ),
            ),
            RuntimeKind::Fake => Err(std::io::Error::other(
                "fake runtime requires an explicitly injected test adapter",
            )),
            RuntimeKind::Opencode => Ok(
                crate::agent_runtime::opencode::runtime::OpenCodeRuntimeAdapter::supervised(
                    shared_exec.clone(),
                    runtime.clone(),
                    connections
                        .as_ref()
                        .map_err(|_| std::io::Error::other("connection store is unavailable"))?
                        .clone(),
                    opencode_configs.clone(),
                ),
            ),
        }
    })
}

/// Start the mission actor with the daemon. Provider execution lives on
/// its own thread, separate from terminal admission and telemetry.
pub fn spawn(state: Arc<crate::state::DaemonState>) -> Option<std::thread::JoinHandle<()>> {
    let service = state.missions.clone()?;
    let supervisor = Arc::new(crate::exec::ExecSupervisor::persistent_shared(
        state.ledger.clone(),
        service.exec_persistence(),
        state.admission_host(),
        crate::exec::gated::GateConfig {
            helper_program: std::env::current_exe().expect("running daemon executable"),
            directory: state.paths.socket_dir().to_path_buf(),
            platform: state.platform.clone(),
            timeout: state.config.gate_timeout(),
        },
        Some(Arc::downgrade(&state)),
    ));
    // Constructing this store does not read keys. Resolution happens on the
    // adapter worker, outside the mission actor and all DB transactions.
    let connections =
        crate::connections::ConnectionStore::production(state.paths.root()).map(Arc::new);
    let factory = cli_adapter_factory(&state, supervisor.clone(), connections);
    Some(std::thread::Builder::new().name("mission-actor".into()).spawn(move || {
        let mut actor=MissionActor::new(service.clone(),state.paths.missions_dir(),factory).with_deterministic_exec(supervisor.clone(), state.runtime.clone()).with_host_admission(supervisor.clone()).with_workspace_disk({
            let state = state.clone();
            move || crate::retention::disk_headroom_short(&state, &state.paths.missions_dir())
        });
        let shutdown=state.shutdown.subscribe();
        // Git preparation/integration can occupy this actor for longer than a
        // checkpoint interval. Keep time persistence independent of that work.
        let clock_shutdown = state.shutdown.subscribe();
        let clock_service = service.clone();
        let clock_worker = std::thread::Builder::new().name("mission-clock".into()).spawn(move || {
            while !*clock_shutdown.borrow() {
                if let Err(error) = clock_service.checkpoint_time() {
                    tracing::warn!(code=?error.code,"mission time checkpoint failed");
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }).expect("mission clock thread");
        let recovery_shutdown = state.shutdown.subscribe();
        let recovery_supervisor = supervisor.clone();
        let recovery_worker = std::thread::Builder::new().name("mission-native-recovery".into()).spawn(move || {
            let mut failures: HashMap<Id, (String, Instant)> = HashMap::new();
            while !*recovery_shutdown.borrow() {
                // Keep errors across rotating batches, including directory
                // cleanup after the reservation is already released.
                failures.retain(|_, (_, seen)| seen.elapsed() < Duration::from_secs(300));
                for (id, error) in recovery_supervisor.reconcile_native_recovery() {
                    let message = error.to_string();
                    if failures.get(&id).map(|(message, _)| message) != Some(&message) {
                        tracing::warn!(exec_id=%id, %error, "native execution recovery remains unresolved");
                    }
                    failures.insert(id, (message, Instant::now()));
                }
                std::thread::sleep(Duration::from_millis(250));
            }
        }).expect("mission native recovery thread");
        let mut seen=HashMap::new();
        let mut recovery_failed = false;
        let mut recovered_count = None;
        let mut backoff = IdleBackoff::default();
        let mut notified_epoch = 0;
        while !*shutdown.borrow() {
            match supervisor.refresh_recovery() {
                Ok(count) => {
                    if recovery_failed || recovered_count != Some(count) {
                        tracing::info!(restored_execs=count,"mission execution reservations reconciled");
                    }
                    recovery_failed = false;
                    recovered_count = Some(count);
                }
                Err(error) => {
                    if !recovery_failed {
                        tracing::warn!(%error,"mission execution reservation recovery failed; new dispatch held");
                    }
                    recovery_failed = true;
                }
            }
            let permitted = supervisor.ledger().recovery_ready();
            actor.set_dispatch_permitted(permitted);
            let gate = (permitted, recovery_failed, recovered_count);
            let now_ms = crate::agent_runtime::rate_limits::unix_millis();
            let ran = actor.turn(&mut backoff, gate, now_ms);
            // The idle watcher (lifecycle.rs) counts terminal workloads only. Live mission work
            // must hold the daemon too: an idle exit would close these Runs as failed.
            if !actor.is_idle() {
                state.touch_activity();
            }
            // Notifications carry only a revision hint, never result bodies. Only a pass or
            // a wake from another thread can move a revision, and an idle actor skips passes:
            // listing every mission on each 250 ms loop was a constant cost of an idle daemon.
            let epoch = service.idle.epoch();
            if *shutdown.borrow() {
                break;
            }
            if ran || epoch != notified_epoch {
                notified_epoch = epoch;
                let mut cursor=None;
                loop {
                    let Ok((missions,next))=service.storage.mission_list(cursor,50,false) else {break;};
                    for mission in missions {
                        if seen.insert(mission.id.clone(),mission.revision.get()) != Some(mission.revision.get()) {
                            state.broadcast_control(term_contracts::rpc::RpcEventKind::MissionChanged,serde_json::json!({"mission_id":mission.id,"latest_seq":mission.revision}));
                        }
                    }
                    if next.is_none(){break;}cursor=next;
                }
            }
            std::thread::sleep(state.config.scheduler_interval);
        }
        actor.shutdown();
        let _ = recovery_worker.join();
        let _ = clock_worker.join();
    }).expect("mission actor thread"))
}

#[cfg(test)]
mod idle_backoff_tests {
    use super::*;

    const GATE: IdleGate = (true, false, Some(0));

    fn quiet(deadline_ms: u64) -> IdleBackoff {
        let mut backoff = IdleBackoff::default();
        assert!(backoff.due(1, GATE, 0), "no quiet pass yet: always run");
        backoff.settle(Some((1, GATE, deadline_ms)));
        backoff
    }

    #[test]
    fn a_quiet_actor_runs_a_full_pass_at_least_every_eighth_turn() {
        let mut backoff = quiet(u64::MAX);
        for turn in 0..IDLE_SKIP_LIMIT {
            assert!(!backoff.due(1, GATE, 0), "turn {turn} is skipped");
        }
        assert!(backoff.due(1, GATE, 0), "the bound forces a pass");
        assert!(
            backoff.due(1, GATE, 0),
            "until a pass is quiet again, every turn runs"
        );
    }

    #[test]
    fn rpc_commit_gate_or_deadline_runs_the_next_turn() {
        let mut backoff = quiet(5_000);
        assert!(backoff.due(2, GATE, 0), "an RPC or a meaningful commit");
        let mut backoff = quiet(5_000);
        assert!(
            backoff.due(1, (false, false, Some(0)), 0),
            "dispatch permission changed"
        );
        let mut backoff = quiet(5_000);
        assert!(
            backoff.due(1, (true, false, Some(1)), 0),
            "recovery count changed"
        );
        let mut backoff = quiet(5_000);
        assert!(!backoff.due(1, GATE, 4_999));
        assert!(
            backoff.due(1, GATE, 5_000),
            "a parked retry or reset is due"
        );
    }

    #[test]
    fn a_busy_pass_never_starts_a_backoff() {
        let mut backoff = quiet(u64::MAX);
        assert!(!backoff.due(1, GATE, 0));
        backoff.settle(None);
        for _ in 0..3 {
            assert!(backoff.due(1, GATE, 0));
        }
    }

    #[test]
    fn hints_count_wakes_and_dispatch_passes() {
        let hints = IdleHints::default();
        hints.wake();
        hints.record_dispatch_pass(true, 42);
        assert_eq!((hints.epoch(), hints.passes()), (1, 1));
        assert!(hints.waiting.load(Ordering::Acquire));
        assert_eq!(hints.next_deadline_ms.load(Ordering::Acquire), 42);
    }
}

#[cfg(test)]
mod activity_buffer_tests {
    use super::*;

    #[test]
    fn only_this_runs_activity_is_buffered_even_when_tokens_collide() {
        let run = Id::generate();
        let other = Id::generate();
        let activity = |run_id: &Id, fencing_token| AdapterEvent::Activity {
            run_id: run_id.clone(),
            fencing_token,
            chunk: "text".into(),
        };
        assert_eq!(own_activity(&activity(&run, 3), &run, 3), Some("text"));
        // Tokens are `revision + 1` per mission, so another mission's run
        // can share this token; its text must not land in this run's tail.
        assert_eq!(own_activity(&activity(&other, 3), &run, 3), None);
        assert_eq!(own_activity(&activity(&run, 4), &run, 3), None);
        let disconnected = AdapterEvent::Disconnected {
            run_id: run.clone(),
            fencing_token: 3,
        };
        assert_eq!(own_activity(&disconnected, &run, 3), None);
    }

    #[test]
    fn terminal_waits_a_bounded_number_of_passes_for_a_failed_final_flush() {
        let mut activity = RunActivity::default();
        assert!(!activity.defer_terminal(), "nothing buffered");
        // A failed flush re-buffers its text; the terminal event waits.
        activity.buffer("final window");
        for _ in 0..ACTIVITY_TERMINAL_DEFERRALS {
            assert!(activity.defer_terminal());
        }
        assert!(
            !activity.defer_terminal(),
            "a persistent storage fault cannot hold the run's outcome"
        );
    }

    #[test]
    fn buffered_display_text_keeps_only_the_newest_window_bytes() {
        let mut activity = RunActivity::default();
        assert!(activity.pending.is_empty());
        activity.buffer(&"x".repeat(512));
        assert_eq!(activity.pending.len(), 512);
        assert!(
            activity.since.is_some(),
            "first byte anchors the flush window"
        );
        activity.buffer(&"y".repeat(ACTIVITY_BUFFER_BYTES + 8));
        // Oldest bytes drop on a char boundary; the cap is never exceeded.
        assert_eq!(activity.pending.len(), ACTIVITY_BUFFER_BYTES);
        assert!(activity.pending.ends_with('y'));
        assert!(
            !activity.pending.contains('x'),
            "dropped bytes are the oldest"
        );
    }
}
