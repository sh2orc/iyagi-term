//! Reservation ledger: admission decision + reservation in one critical
//! section (spec `03-resources.md` §3 step 9: "reservation을 같은 scheduler
//! critical section 안에서 할당하고 STARTING으로 변경").
//!
//! STARTING counts as active, so a reserved workload is visible to every
//! later admission pass immediately. The [`ReservationGuard`] is plain info:
//! dropping it does NOT release — the daemon owns the lifecycle and calls
//! [`ReservationLedger::release`] explicitly (exit, cancel, interrupt).

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

mod canary;
pub use canary::{Canary, CanaryCounts, CanaryPolicy, CanaryReport, CanarySnapshot};
mod heap;
mod lease;
mod meter;
mod policy;
mod profile;
mod quality;
pub use quality::{OutcomeLabels, QualityScore};
mod signals;
pub use heap::{HeapCounters, HeapUsage, COLD_CALL_BYTES};
pub use lease::{ResourceLease, ResourceWaiter};
use meter::Meter;
pub use meter::{PredictionStats, ReservationOptions, ResourceClass, UsageSample, UsageSnapshot};
pub use policy::{
    p90, DispatchPolicy, DispatchSlo, Offer, Preference, ProofGate, Quote, SloViolation,
};
pub use profile::{
    ModelHistory, ModelKey, ModelRevision, ReplayMetrics, ReplayReport, MODEL_TTL_MS,
};
pub use signals::cohort::{
    Analysis, Calibration, Cohort, Distribution, Exposure, Metrics as ReplayOutcomes, Shadow,
    Thresholds, ANALYSIS_VERSION,
};
pub use signals::propensity::{
    Assignment, Bootstrap, Coverage, Evidence, Interval, Propensity, SessionEstimate, StudySample,
    QUALITY_POLICY,
};
use signals::RouteDecision;
pub use signals::{
    CallOutcome, ModelQuality, ProviderReport, ProviderStats, Ranking, RoutingReport,
};

use term_contracts::ids::WorkloadId;
use term_contracts::snapshot::QueueReason;

use crate::admission::{ActiveWorkload, AdmissionConfig, AdmissionHost, AdmissionRequest};
use crate::error::CoreError;

/// Live reservations for the active (STARTING/RUNNING/STOPPING/DRAINING)
/// managed set. All methods take `&self`; the state hides behind one mutex.
#[derive(Clone)]
pub struct ReservationLedger {
    config: AdmissionConfig,
    policy: Arc<DispatchPolicy>,
    state: Arc<Mutex<LedgerState>>,
    model_time: Arc<dyn Fn() -> u64 + Send + Sync + std::panic::RefUnwindSafe>,
}

#[derive(Default)]
struct LedgerState {
    slots: HashMap<WorkloadId, ReservedSlot>,
    resources: lease::Resources,
}

#[derive(Debug)]
struct ReservedSlot {
    meter: Meter,
    reservation_bytes: u64,
    cpu_slots: u32,
    gpu_device: Option<String>,
    disk: Option<DiskReservation>,
}

impl ReservedSlot {
    fn active(&self) -> ActiveWorkload {
        self.meter.active(AdmissionRequest {
            reservation_bytes: self.reservation_bytes,
            cpu_slots: self.cpu_slots,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiskObservation {
    pub mount: String,
    pub free_bytes: u64,
    pub floor_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiskReservation {
    pub mount: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiskPlacementGuard {
    pub reservation: ReservationGuard,
    pub disk: DiskReservation,
    pub gpu_device: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiskPlacementError {
    Admission(CoreError),
    DiskUnavailable,
    InsufficientDisk,
    Gpu(GpuReservationError),
}

/// Info about a live reservation. Returned **by value**; dropping it does not
/// release the reservation (explicit release only).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReservationGuard {
    pub workload_id: WorkloadId,
    pub reservation_bytes: u64,
    pub cpu_slots: u32,
}

/// One device reserved along with the usual CPU and memory admission.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GpuReservationGuard {
    pub reservation: ReservationGuard,
    pub device_id: String,
}

/// Advisory capacity for candidate selection. Admission must re-read the
/// inventory under the ledger lock because other requests can reserve it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GpuAvailability {
    pub total: usize,
    pub available: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GpuReservationError {
    Admission(CoreError),
    /// The provider could not supply a reliable list of unique device IDs.
    InventoryUnavailable,
    /// A reliable inventory was supplied, but every device is reserved.
    InsufficientDevices,
}

fn validated_gpu_inventory<F>(inventory: F) -> Result<Vec<String>, GpuReservationError>
where
    F: FnOnce() -> Option<Vec<String>>,
{
    let devices = inventory().ok_or(GpuReservationError::InventoryUnavailable)?;
    let mut unique = HashSet::new();
    if devices.iter().any(|id| id.is_empty() || !unique.insert(id)) {
        return Err(GpuReservationError::InventoryUnavailable);
    }
    Ok(devices)
}

fn gpu_is_available(state: &LedgerState, device: &str) -> bool {
    !state
        .slots
        .values()
        .any(|slot| slot.gpu_device.as_deref() == Some(device))
}

fn disk_available(state: &LedgerState, disk: &DiskObservation) -> u64 {
    let committed = state
        .slots
        .values()
        .filter_map(|slot| slot.disk.as_ref())
        // Match the daemon's path semantics even if a later sample adds a trailing slash.
        .filter(|reservation| Path::new(&reservation.mount) == Path::new(&disk.mount))
        .fold(0u64, |sum, reservation| {
            sum.saturating_add(reservation.bytes)
        });
    disk.free_bytes
        .saturating_sub(disk.floor_bytes)
        .saturating_sub(committed)
}

impl ReservationLedger {
    pub fn new(config: AdmissionConfig) -> Self {
        Self::with_model_time(config, || {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64
        })
    }

    /// Unix milliseconds for persisted observations only. Execution deadlines
    /// keep using the monotonic meter, independent of wall-clock adjustments.
    pub fn with_model_time(
        config: AdmissionConfig,
        now: impl Fn() -> u64 + Send + Sync + std::panic::RefUnwindSafe + 'static,
    ) -> Self {
        Self {
            config,
            policy: Arc::default(),
            model_time: Arc::new(now),
            state: Arc::default(),
        }
    }

    pub fn config(&self) -> &AdmissionConfig {
        &self.config
    }

    /// Replace the static admission policy. A test gives a CI runner the CPU slots
    /// of a developer machine this way; swapping in a new ledger instead would
    /// drop the dispatch policy and the model history bound to this one.
    pub fn set_config(&mut self, config: AdmissionConfig) {
        self.config = config;
    }

    fn lock(&self) -> MutexGuard<'_, LedgerState> {
        // Every ledger mutation is a single HashMap op performed after the
        // admission read, so a panicked owner cannot leave half-written
        // state; recover the lock instead of poisoning the daemon.
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Snapshot for candidate selection. It is advisory: only a later
    /// `try_admit_and_reserve_gpu` call can grant a reservation. The provider
    /// runs under the ledger lock and must not re-enter the ledger.
    pub fn gpu_availability<F>(&self, inventory: F) -> Result<GpuAvailability, GpuReservationError>
    where
        F: FnOnce() -> Option<Vec<String>>,
    {
        let state = self.lock();
        let devices = validated_gpu_inventory(inventory)?;
        Ok(GpuAvailability {
            total: devices.len(),
            available: devices
                .iter()
                .filter(|device| gpu_is_available(&state, device))
                .count(),
        })
    }

    pub fn disk_availability(&self, disk: &DiskObservation) -> Option<u64> {
        self.disk_availability_with(|| Some(disk.clone()))
            .map(|(_, available)| available)
    }

    /// Obtain the disk observation after waiting for the ledger lock, so the
    /// advertised headroom cannot use a sample captured before contention.
    /// The callback must not re-enter the ledger.
    pub fn disk_availability_with<F>(&self, observe: F) -> Option<(String, u64)>
    where
        F: FnOnce() -> Option<DiskObservation>,
    {
        let state = self.lock();
        let disk = observe()?;
        if disk.mount.is_empty() || disk.free_bytes < disk.floor_bytes {
            return None;
        }
        let available = disk_available(&state, &disk);
        Some((disk.mount, available))
    }

    /// Atomic decide + reserve: builds the active set from ledger state and
    /// runs [`AdmissionConfig::decide`] inside the same critical section that
    /// inserts the reservation. Returns the guard on `ADMIT`, the first
    /// failing [`QueueReason`] otherwise (nothing is reserved on denial).
    pub fn try_admit_and_reserve(
        &self,
        host: &AdmissionHost,
        workload_id: WorkloadId,
        request: AdmissionRequest,
    ) -> Result<ReservationGuard, CoreError> {
        self.try_admit_and_reserve_revalidated(workload_id, request, || Some(*host))
    }

    /// Read telemetry under the ledger lock immediately before admission.
    /// The callback must not re-enter the ledger.
    pub fn try_admit_and_reserve_revalidated<F>(
        &self,
        workload_id: WorkloadId,
        request: AdmissionRequest,
        revalidate: F,
    ) -> Result<ReservationGuard, CoreError>
    where
        F: FnOnce() -> Option<AdmissionHost>,
    {
        self.acquire_terminal(workload_id, request, revalidate, None)
    }

    fn acquire_terminal(
        &self,
        workload_id: WorkloadId,
        request: AdmissionRequest,
        revalidate: impl FnOnce() -> Option<AdmissionHost>,
        ticket: Option<(u64, ReservationOptions)>,
    ) -> Result<ReservationGuard, CoreError> {
        let mut state = self.lock();
        if state.slots.contains_key(&workload_id) {
            return Err(CoreError::DuplicateReservation { workload_id });
        }
        let host = revalidate().ok_or(CoreError::AdmissionDenied {
            reason: QueueReason::WaitTelemetry,
        })?;
        let input = host.into_input(state.active(None), request);
        let reason = self.verdict(&state, &input, ticket);
        state.update_wait(ticket, request, reason, (self.model_time)());
        if reason != QueueReason::Admit {
            return Err(CoreError::AdmissionDenied { reason });
        }
        state.slots.insert(
            workload_id.clone(),
            ReservedSlot {
                meter: Meter::terminal(ticket.map(|(_, opts)| opts).unwrap_or_default()),
                reservation_bytes: request.reservation_bytes,
                cpu_slots: request.cpu_slots,
                gpu_device: None,
                disk: None,
            },
        );
        Ok(ReservationGuard {
            workload_id,
            reservation_bytes: request.reservation_bytes,
            cpu_slots: request.cpu_slots,
        })
    }

    /// Reserve one GPU together with CPU and memory under the same ledger
    /// lock. The caller supplies a fresh inventory of stable, unique device
    /// identifiers while the lock is held; `None` means unavailable, not an
    /// empty host. The provider must not re-enter the ledger. This is
    /// cooperative accounting, not OS-level isolation.
    pub fn try_admit_and_reserve_gpu<F>(
        &self,
        host: &AdmissionHost,
        workload_id: WorkloadId,
        request: AdmissionRequest,
        inventory: F,
    ) -> Result<GpuReservationGuard, GpuReservationError>
    where
        F: FnOnce() -> Option<Vec<String>>,
    {
        self.try_admit_and_reserve_gpu_revalidated(host, workload_id, request, inventory, || {
            Some(*host)
        })
    }

    /// Recheck host telemetry after inventory discovery, before inserting the slot.
    /// Both callbacks run under the ledger lock and must not re-enter it.
    pub fn try_admit_and_reserve_gpu_revalidated<F, H>(
        &self,
        host: &AdmissionHost,
        workload_id: WorkloadId,
        request: AdmissionRequest,
        inventory: F,
        revalidate: H,
    ) -> Result<GpuReservationGuard, GpuReservationError>
    where
        F: FnOnce() -> Option<Vec<String>>,
        H: FnOnce() -> Option<AdmissionHost>,
    {
        let mut state = self.lock();
        if state.slots.contains_key(&workload_id) {
            return Err(GpuReservationError::Admission(
                CoreError::DuplicateReservation { workload_id },
            ));
        }
        let active = state.active(None);
        let input = host.into_input(active, request);
        let reason = self.verdict(&state, &input, None);
        if reason != QueueReason::Admit {
            return Err(GpuReservationError::Admission(CoreError::AdmissionDenied {
                reason,
            }));
        }
        let devices = validated_gpu_inventory(inventory)?;
        let device_id = devices
            .into_iter()
            .find(|device| gpu_is_available(&state, device))
            .ok_or(GpuReservationError::InsufficientDevices)?;
        let fresh =
            revalidate().ok_or(GpuReservationError::Admission(CoreError::AdmissionDenied {
                reason: QueueReason::WaitTelemetry,
            }))?;
        let fresh_input = fresh.into_input(input.active.clone(), request);
        let reason = self.verdict(&state, &fresh_input, None);
        if reason != QueueReason::Admit {
            return Err(GpuReservationError::Admission(CoreError::AdmissionDenied {
                reason,
            }));
        }
        let reservation = ReservationGuard {
            workload_id: workload_id.clone(),
            reservation_bytes: input.request.reservation_bytes,
            cpu_slots: input.request.cpu_slots,
        };
        state.slots.insert(
            workload_id,
            ReservedSlot {
                meter: Meter::terminal(Default::default()),
                reservation_bytes: reservation.reservation_bytes,
                cpu_slots: reservation.cpu_slots,
                gpu_device: Some(device_id.clone()),
                disk: None,
            },
        );
        Ok(GpuReservationGuard {
            reservation,
            device_id,
        })
    }

    /// Atomically admit CPU, memory, journal-volume bytes and optionally a GPU.
    /// Disk availability is cooperative accounting, not a filesystem quota.
    pub fn try_admit_and_reserve_disk<F, G>(
        &self,
        host: &AdmissionHost,
        workload_id: WorkloadId,
        request: AdmissionRequest,
        disk_bytes: u64,
        disk_inventory: F,
        gpu_inventory: Option<G>,
    ) -> Result<DiskPlacementGuard, DiskPlacementError>
    where
        F: FnOnce() -> Option<DiskObservation>,
        G: FnOnce() -> Option<Vec<String>>,
    {
        self.try_admit_and_reserve_disk_revalidated(
            host,
            workload_id,
            request,
            disk_bytes,
            disk_inventory,
            gpu_inventory,
            || Some(*host),
        )
    }

    /// Recheck host telemetry after GPU discovery, then read disk headroom
    /// immediately before inserting the combined reservation.
    /// Callbacks run under the ledger lock and must not re-enter it.
    #[allow(clippy::too_many_arguments)]
    pub fn try_admit_and_reserve_disk_revalidated<F, G, H>(
        &self,
        host: &AdmissionHost,
        workload_id: WorkloadId,
        request: AdmissionRequest,
        disk_bytes: u64,
        disk_inventory: F,
        gpu_inventory: Option<G>,
        revalidate: H,
    ) -> Result<DiskPlacementGuard, DiskPlacementError>
    where
        F: FnOnce() -> Option<DiskObservation>,
        G: FnOnce() -> Option<Vec<String>>,
        H: FnOnce() -> Option<AdmissionHost>,
    {
        let mut state = self.lock();
        if state.slots.contains_key(&workload_id) {
            return Err(DiskPlacementError::Admission(
                CoreError::DuplicateReservation { workload_id },
            ));
        }
        let active = state.active(None);
        let input = host.into_input(active, request);
        let reason = self.verdict(&state, &input, None);
        if reason != QueueReason::Admit {
            return Err(DiskPlacementError::Admission(CoreError::AdmissionDenied {
                reason,
            }));
        }
        let gpu_device = match gpu_inventory {
            None => None,
            Some(inventory) => Some(
                validated_gpu_inventory(inventory)
                    .map_err(DiskPlacementError::Gpu)?
                    .into_iter()
                    .find(|device| gpu_is_available(&state, device))
                    .ok_or(DiskPlacementError::Gpu(
                        GpuReservationError::InsufficientDevices,
                    ))?,
            ),
        };
        let fresh =
            revalidate().ok_or(DiskPlacementError::Admission(CoreError::AdmissionDenied {
                reason: QueueReason::WaitTelemetry,
            }))?;
        let fresh_input = fresh.into_input(input.active.clone(), request);
        let reason = self.verdict(&state, &fresh_input, None);
        if reason != QueueReason::Admit {
            return Err(DiskPlacementError::Admission(CoreError::AdmissionDenied {
                reason,
            }));
        }
        // Revalidation may run long enough for the journal sample to change.
        // Read it afterwards while the reservation ledger is still locked.
        let disk = disk_inventory()
            .filter(|disk| !disk.mount.is_empty() && disk.free_bytes >= disk.floor_bytes)
            .ok_or(DiskPlacementError::DiskUnavailable)?;
        if disk_bytes == 0 || disk_available(&state, &disk) < disk_bytes {
            return Err(DiskPlacementError::InsufficientDisk);
        }
        let reservation = ReservationGuard {
            workload_id: workload_id.clone(),
            reservation_bytes: input.request.reservation_bytes,
            cpu_slots: input.request.cpu_slots,
        };
        let disk = DiskReservation {
            mount: disk.mount,
            bytes: disk_bytes,
        };
        state.slots.insert(
            workload_id,
            ReservedSlot {
                meter: Meter::terminal(Default::default()),
                reservation_bytes: reservation.reservation_bytes,
                cpu_slots: reservation.cpu_slots,
                gpu_device: gpu_device.clone(),
                disk: Some(disk.clone()),
            },
        );
        Ok(DiskPlacementGuard {
            reservation,
            disk,
            gpu_device,
        })
    }

    /// Reserve without an admission check. Only for callers that already
    /// hold a decision made against this exact ledger state (the daemon's
    /// normal path is [`Self::try_admit_and_reserve`]).
    pub fn reserve(
        &self,
        workload_id: WorkloadId,
        reservation_bytes: u64,
        cpu_slots: u32,
    ) -> Result<ReservationGuard, CoreError> {
        let mut state = self.lock();
        if state.slots.contains_key(&workload_id) {
            return Err(CoreError::DuplicateReservation { workload_id });
        }
        state.slots.insert(
            workload_id.clone(),
            ReservedSlot {
                meter: Meter::terminal(Default::default()),
                reservation_bytes,
                cpu_slots,
                gpu_device: None,
                disk: None,
            },
        );
        Ok(ReservationGuard {
            workload_id,
            reservation_bytes,
            cpu_slots,
        })
    }

    /// Explicit release. Returns `true` exactly once per reservation:
    /// a double release returns `false` and reserves nothing.
    pub fn release(&self, workload_id: &WorkloadId) -> bool {
        let mut state = self.lock();
        let Some(slot) = state.slots.remove(workload_id) else {
            return false;
        };
        state.resources.history.finish(
            slot.meter,
            slot.reservation_bytes,
            0,
            DispatchSlo::default(),
        );
        true
    }

    /// Update the last observed resident estimate `M_i` for a live
    /// reservation (spec `03-resources.md` §3: unknown/stale → `None` → the
    /// whole reservation stays pending in `P`). Returns `false` for an
    /// unknown workload id.
    pub fn update_resident(&self, workload_id: &WorkloadId, resident_bytes: Option<u64>) -> bool {
        self.record_terminal(workload_id, resident_bytes, None)
    }

    pub fn is_active(&self, workload_id: &WorkloadId) -> bool {
        self.lock().slots.contains_key(workload_id)
    }

    pub fn gpu_device_for(&self, workload_id: &WorkloadId) -> Option<String> {
        self.lock().slots.get(workload_id)?.gpu_device.clone()
    }

    pub fn disk_for(&self, workload_id: &WorkloadId) -> Option<DiskReservation> {
        self.lock().slots.get(workload_id)?.disk.clone()
    }

    /// Number of live reservations (STARTING included).
    pub fn active_count(&self) -> usize {
        let state = self.lock();
        state.slots.len() + state.resources.live.len()
    }

    /// All owners, including unspawned mission runs and in-flight model calls.
    pub fn active_workloads(&self) -> Vec<ActiveWorkload> {
        self.lock().active(None)
    }

    /// Live reservations with ids, for snapshots/UI.
    pub fn reservations(&self) -> Vec<(WorkloadId, ActiveWorkload)> {
        self.lock()
            .slots
            .iter()
            .map(|(id, slot)| (id.clone(), slot.active()))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::admission::AdmissionConfig;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread;

    use term_contracts::defaults::load_spec_defaults;
    use term_contracts::metrics::PressureLevel;

    const GIB: u64 = 1 << 30;

    fn config(logical_cpus: u32) -> AdmissionConfig {
        AdmissionConfig::from_defaults(&load_spec_defaults().expect("spec defaults"), logical_cpus)
    }

    fn healthy_host(total: u64, available: u64) -> AdmissionHost {
        AdmissionHost {
            total_bytes: total,
            available_bytes: Some(available),
            sample_age_ms: 0,
            reconciliation_required: false,
            pressure: PressureLevel::Normal,
        }
    }

    fn request() -> AdmissionRequest {
        AdmissionRequest {
            reservation_bytes: 2 * GIB,
            cpu_slots: 1,
        }
    }

    fn id(n: u64) -> WorkloadId {
        WorkloadId::parse(&format!("00000000-0000-4000-8000-{n:012x}")).expect("valid v4 id")
    }

    #[test]
    fn priority_then_fifo_and_cancellation_even_if_tickets_were_created_in_reverse() {
        use term_contracts::launch::Priority;
        let ledger = ReservationLedger::new(AdmissionConfig {
            managed_concurrency: 1,
            ..config(8)
        });
        let host = || healthy_host(16 * GIB, 10 * GIB);
        let ticket = |priority| {
            ledger.waiter().with_options(ReservationOptions {
                priority: Priority(priority),
                ..Default::default()
            })
        };
        let mut last = ticket(0);
        let mut first = ticket(0);
        let mut normal = ticket(1);
        let mut low = ticket(2);
        let running = ticket(1).acquire(request(), host).unwrap();
        for w in [&mut low, &mut normal, &mut first, &mut last] {
            assert_eq!(
                w.acquire(request(), host).err(),
                Some(QueueReason::WaitConcurrency)
            );
        }
        drop(running);
        assert!(normal.acquire(request(), host).is_err());
        assert!(last.acquire(request(), host).is_err());
        let winner = first.acquire(request(), host).unwrap();
        assert_eq!(winner.usage().options.priority, Priority(0));
        drop(winner);
        assert!(low.acquire(request(), host).is_err());
        drop(last);
        assert!(normal.acquire(request(), host).is_ok());
        assert!(low.acquire(request(), host).is_ok());
    }

    #[test]
    fn measured_residency_reopens_headroom_and_lost_sample_revokes_credit() {
        let ledger = ReservationLedger::new(config(8));
        let host = || healthy_host(16 * GIB, 5 * GIB);
        let owner = ledger.waiter().acquire(request(), host).unwrap();
        let mut other = ledger.waiter();
        assert_eq!(
            other.acquire(request(), host).err(),
            Some(QueueReason::WaitMemoryHeadroom)
        );
        owner.record(Some(UsageSample {
            cpu_ms: 2,
            resident_bytes: 2 * GIB,
        }));
        assert!(other.acquire(request(), host).is_ok());
        owner.record(None);
        assert_eq!(
            other.acquire(request(), host).err(),
            Some(QueueReason::WaitMemoryHeadroom)
        );
        drop(owner);
        assert!(other.acquire(request(), host).is_ok());
        assert_eq!(ledger.active_count(), 0);
    }

    #[test]
    fn observations_train_only_their_class_and_errors_always_release() {
        let ledger = ReservationLedger::new(config(8));
        let host = || healthy_host(16 * GIB, 10 * GIB);
        let class = ResourceClass::Writer;
        let baseline = ledger.estimate(class);
        let options = ReservationOptions {
            class,
            ..Default::default()
        };
        let acquire = || {
            ledger
                .waiter()
                .with_options(options)
                .acquire(ledger.estimate(class), host)
                .unwrap()
        };
        let owner = acquire();
        owner.record(Some(UsageSample {
            cpu_ms: 12,
            resident_bytes: 64 << 20,
        }));
        assert_eq!(owner.usage().last.unwrap().cpu_ms, 12);
        drop(owner);
        assert_eq!(ledger.estimate(class).reservation_bytes, 80 << 20);
        assert_eq!(ledger.estimate(ResourceClass::Gateway), baseline);
        let owner = acquire();
        owner.record(None);
        drop(owner);
        let failed = std::panic::catch_unwind(|| {
            let _lease = acquire();
            panic!("sampling worker failed");
        });
        assert!(failed.is_err());
        assert_eq!(ledger.estimate(class).reservation_bytes, 80 << 20);
        assert_eq!(ledger.active_count(), 0);
    }

    #[test]
    fn restored_time_survives_spawn_and_never_renews_or_double_charges() {
        use std::time::Duration;
        let ledger = ReservationLedger::new(config(8));
        let owner = ledger
            .waiter()
            .with_options(ReservationOptions {
                max_duration: Some(Duration::from_secs(10)),
                ..Default::default()
            })
            .acquire(request(), || healthy_host(16 * GIB, 10 * GIB))
            .unwrap();
        for _ in 0..2 {
            owner.restore_elapsed(Duration::from_secs(8));
        }
        owner.begin_execution(Some(Duration::from_secs(4)));
        let usage = owner.usage();
        assert_eq!(usage.options.max_duration, Some(Duration::from_secs(10)));
        assert!(usage.wall_time >= Duration::from_secs(8) && !usage.expired);
        owner.restore_elapsed(Duration::from_secs(10));
        assert!(owner.usage().expired);
        drop(owner);
        assert_eq!(ledger.active_count(), 0);
    }

    #[test]
    fn model_history_replays_only_matching_calls_and_keeps_sparse_estimates_conservative() {
        let ledger = ReservationLedger::new(config(8));
        let class = ResourceClass::Writer;
        let key = ModelKey::new([1; 32], 1024);
        let estimate = |l: &ReservationLedger| l.estimate_model(class, key).reservation_bytes;
        let finish = |l: &ReservationLedger, bytes| {
            let lease = l
                .waiter()
                .with_options(ReservationOptions {
                    class,
                    ..Default::default()
                })
                .acquire_model(key, true, || healthy_host(16 * GIB, 10 * GIB))
                .unwrap();
            lease.record(Some(UsageSample {
                cpu_ms: 1,
                resident_bytes: bytes,
            }));
        };
        assert_eq!(estimate(&ledger), COLD_CALL_BYTES);
        for _ in 0..2 {
            finish(&ledger, 6 << 20);
            assert!((12 << 20..=16 << 20).contains(&estimate(&ledger)));
        }
        let restored = ReservationLedger::new(config(8));
        assert!(restored.restore_model_history(ledger.model_history()));
        finish(&restored, 6 << 20);
        assert!(estimate(&restored) < COLD_CALL_BYTES);
        assert!(!restored.restore_model_history(ledger.model_history()));
        for other in [ModelKey::new([2; 32], 1024), ModelKey::new([1; 32], 1025)] {
            assert_eq!(
                restored.estimate_model(class, other).reservation_bytes,
                COLD_CALL_BYTES
            );
        }
        assert_eq!(
            restored
                .estimate_model(ResourceClass::Summary, key)
                .reservation_bytes,
            COLD_CALL_BYTES
        );
        finish(&restored, 80 << 20);
        assert!(estimate(&restored) > 80 << 20);
        let sparse = ReservationLedger::new(config(8));
        finish(&sparse, 80 << 20);
        finish(&sparse, 4 << 20);
        assert_eq!(estimate(&sparse), 100 << 20);
    }

    #[test]
    fn model_history_excludes_invalid_calls_and_failed_gateway_resize() {
        let ledger = ReservationLedger::new(config(8));
        let class = ResourceClass::Gateway;
        let key = ModelKey::new([3; 32], 10);
        let host = || healthy_host(16 * GIB, 10 * GIB);
        let mut waiter = ledger.waiter().with_options(ReservationOptions {
            class,
            ..Default::default()
        });
        let lease = waiter.acquire(ledger.estimate(class), host).unwrap();
        lease.record(Some(UsageSample {
            cpu_ms: 1,
            resident_bytes: 8 << 20,
        }));
        assert!(lease.revalidate_model(key, 16 * GIB, host).is_err());
        assert_eq!(ledger.active_count(), 1);
        drop(lease);
        let lease = waiter.acquire_model(key, true, host).unwrap();
        lease.record(None);
        drop(lease);
        let lease = waiter.acquire_model(key, true, host).unwrap();
        lease.track_heap(Arc::new(HeapCounters::default()), None);
        lease.record(Some(UsageSample {
            cpu_ms: 2,
            resident_bytes: 6 << 20,
        }));
        drop(lease);
        assert_eq!(ledger.model_history().generation(), 2);
        assert_eq!(ledger.routing_report().providers[0].stats.reservations, 2);
        assert_eq!(
            ledger.estimate_model(class, key).reservation_bytes,
            COLD_CALL_BYTES
        );
        assert_eq!(ledger.active_count(), 0);
    }

    fn measured_call(
        ledger: &ReservationLedger,
        rss: Option<u64>,
    ) -> (ResourceLease, Arc<HeapCounters>) {
        let class = ResourceClass::Writer;
        let lease = ledger
            .waiter()
            .with_options(ReservationOptions {
                class,
                ..Default::default()
            })
            .acquire(ledger.estimate(class), || healthy_host(16 * GIB, 10 * GIB))
            .unwrap();
        let counters = Arc::new(HeapCounters::default());
        lease.track_heap(counters.clone(), rss);
        lease.record(Some(UsageSample {
            cpu_ms: 1,
            resident_bytes: 1024,
        }));
        (lease, counters)
    }

    #[test]
    fn peak_survives_free_and_rss_credit_is_exclusive_and_bounded() {
        let ledger = ReservationLedger::new(config(8));
        let (one, heap) = measured_call(&ledger, Some(GIB));
        heap.allocated(64 << 20);
        one.observe_rss(Some(GIB + (48 << 20)));
        let active = ledger.active_workloads()[0];
        assert_eq!(active.reservation_bytes, 64 << 20);
        assert_eq!(active.resident_bytes, Some(48 << 20));
        heap.freed(60 << 20);
        assert_eq!(ledger.active_workloads()[0].resident_bytes, Some(4 << 20));
        let (two, other) = measured_call(&ledger, Some(GIB));
        other.allocated(5 << 20);
        ledger.sample_call_rss(|| Some(GIB + (16 << 20)));
        assert!(ledger
            .active_workloads()
            .iter()
            .all(|w| w.resident_bytes.is_none()));
        let usage = one.usage().heap.unwrap();
        assert_eq!(usage.current_bytes, Some(4 << 20));
        assert_eq!(usage.peak_bytes, Some(64 << 20));
        assert_eq!(usage.peak_process_rss_bytes, Some(GIB + (48 << 20)));
        assert_eq!(two.usage().heap.unwrap().peak_bytes, Some(5 << 20));
        drop(one);
        drop(two);
        let stats = ledger.prediction_stats(ResourceClass::Writer);
        assert_eq!(stats.samples, 2);
        assert_eq!(stats.last_reserved_bytes, COLD_CALL_BYTES);
        assert_eq!(stats.underestimates, 1);
        assert_eq!(stats.mean_absolute_error_bytes, (32 + 27) << 19);
        assert_eq!(ledger.active_count(), 0);
    }

    #[test]
    fn steady_heap_prediction_beats_buffer_only_and_fixed_margin() {
        let ledger = ReservationLedger::new(config(8));
        let class = ResourceClass::Writer;
        let actual = 48_u64 << 20;
        for _ in 0..12 {
            let (lease, heap) = measured_call(&ledger, Some(GIB));
            heap.allocated(actual as usize);
            heap.freed(actual as usize);
            drop(lease);
        }
        let stats = ledger.prediction_stats(class);
        assert_eq!(stats.samples, 12);
        assert_eq!(stats.underestimates, 1);
        assert_eq!(stats.last_observed_bytes, actual);
        assert!(stats.mean_absolute_error_bytes < actual / 4);
        assert!(stats.mean_absolute_error_bytes < actual.abs_diff(4 << 20));
        assert!(stats.last_reserved_bytes >= actual);
        assert!(stats.last_reserved_bytes <= actual + actual / 8);
        assert_eq!(
            ledger.estimate(ResourceClass::Gateway).reservation_bytes,
            COLD_CALL_BYTES
        );
    }

    #[test]
    fn missing_rss_or_invalid_allocator_keeps_the_conservative_floor_and_releases() {
        let ledger = ReservationLedger::new(config(8));
        let class = ResourceClass::Writer;
        let (lease, heap) = measured_call(&ledger, Some(GIB));
        heap.allocated(8 << 20);
        drop(lease);
        assert_eq!(ledger.estimate(class).reservation_bytes, 10 << 20);
        for missing_rss in [true, false] {
            let (lease, heap) = measured_call(&ledger, Some(GIB));
            if missing_rss {
                lease.observe_rss(None);
            } else {
                heap.invalidate();
            }
            let usage = lease.usage().heap.unwrap();
            assert!(usage.fallback);
            assert_eq!(usage.resident_credit, None);
            assert!(ledger.active_workloads()[0].reservation_bytes >= COLD_CALL_BYTES);
            drop(lease);
            assert_eq!(ledger.estimate(class).reservation_bytes, COLD_CALL_BYTES);
            assert_eq!(ledger.prediction_stats(class).samples, 1);
            assert_eq!(ledger.active_count(), 0);
        }
    }

    #[test]
    fn concurrent_calls_record_and_release_independent_usage() {
        let ledger = ReservationLedger::new(config(8));
        let class = ResourceClass::Writer;
        let acquire = || {
            ledger
                .waiter()
                .with_options(ReservationOptions {
                    class,
                    ..Default::default()
                })
                .acquire(ledger.estimate(class), || healthy_host(16 * GIB, 10 * GIB))
                .unwrap()
        };
        let first = acquire();
        let second = acquire();
        first.record(Some(UsageSample {
            cpu_ms: 10,
            resident_bytes: 64 << 20,
        }));
        second.record(Some(UsageSample {
            cpu_ms: 25,
            resident_bytes: 8 << 20,
        }));
        assert_eq!(ledger.active_count(), 2);
        assert_eq!(
            ledger
                .active_workloads()
                .iter()
                .map(|w| w.cpu_slots)
                .sum::<u32>(),
            2
        );
        assert_eq!(first.usage().last.unwrap().cpu_ms, 10);
        assert_eq!(second.usage().peak_bytes, 8 << 20);
        first.record(None);
        drop(first);
        assert_eq!(ledger.active_count(), 1);
        assert_eq!(second.usage().last.unwrap().cpu_ms, 25);
        drop(second);
        assert_eq!(ledger.estimate(class).reservation_bytes, 10 << 20);
        assert_eq!(ledger.active_count(), 0);
    }

    #[test]
    fn invalid_deadline_cannot_take_capacity_or_block_the_queue() {
        let ledger = ReservationLedger::new(config(8));
        let host = || healthy_host(16 * GIB, 10 * GIB);
        let options = ReservationOptions {
            max_duration: Some(std::time::Duration::ZERO),
            ..Default::default()
        };
        let mut waiter = ledger.waiter().with_options(options);
        assert_eq!(
            waiter.acquire(request(), host).err(),
            Some(QueueReason::ResourceUnschedulable)
        );
        assert!(ledger.waiter().acquire(request(), host).is_ok());
    }
    #[test]
    fn competing_exec_and_terminal_cannot_both_take_the_last_slot() {
        use std::sync::Barrier;
        let ledger = ReservationLedger::new(AdmissionConfig {
            managed_concurrency: 1,
            ..config(8)
        });
        let host = healthy_host(16 * GIB, 10 * GIB);
        let start = Barrier::new(2);
        let (terminal, model) = thread::scope(|scope| {
            let other = scope.spawn(|| {
                let mut ticket = ledger.waiter();
                start.wait();
                ticket.acquire(request(), || host)
            });
            start.wait();
            let terminal = ledger.try_admit_and_reserve(&host, id(1), request());
            (terminal, other.join().unwrap())
        });
        assert_ne!(terminal.is_ok(), model.is_ok());
        assert_eq!(ledger.active_count(), 1);
        drop(model);
        if terminal.is_ok() {
            assert!(ledger.release(&id(1)));
        }
        assert_eq!(ledger.active_count(), 0);
    }

    #[test]
    fn eligible_waiters_keep_fifo_against_direct_arrivals_and_cancel_on_drop() {
        let ledger = ReservationLedger::new(AdmissionConfig {
            managed_concurrency: 1,
            ..config(8)
        });
        let host = healthy_host(16 * GIB, 10 * GIB);
        let mut first = ledger.waiter();
        let mut next = ledger.waiter();
        let mut last = ledger.waiter();
        let running = ledger.waiter().acquire(request(), || host).unwrap();
        assert!(first.acquire(request(), || host).is_err());
        assert!(next.acquire_terminal(id(1), request(), || host).is_err());
        assert!(last.acquire(request(), || host).is_err());
        drop(running);
        assert!(ledger
            .try_admit_and_reserve(&host, id(2), request())
            .is_err());
        assert!(next.acquire_terminal(id(1), request(), || host).is_err());
        drop(first);
        assert!(last.acquire(request(), || host).is_err());
        next.acquire_terminal(id(1), request(), || host).unwrap();
        assert!(ledger.release(&id(1)));
        assert!(last.acquire(request(), || host).is_ok());
        assert_eq!(ledger.active_count(), 0);
    }

    #[test]
    fn memory_and_cpu_are_shared_with_gpu_and_disk_placement() {
        let ledger = ReservationLedger::new(config(4));
        let host = healthy_host(16 * GIB, 10 * GIB);
        let running = ledger
            .waiter()
            .acquire(
                AdmissionRequest {
                    reservation_bytes: 7 * GIB,
                    cpu_slots: 1,
                },
                || host,
            )
            .unwrap();
        let reason = ledger
            .try_admit_and_reserve_gpu(&host, id(1), request(), || Some(vec!["gpu".into()]))
            .unwrap_err();
        assert_eq!(
            reason,
            GpuReservationError::Admission(CoreError::AdmissionDenied {
                reason: QueueReason::WaitReservationBudget
            })
        );
        let cpu = AdmissionRequest {
            reservation_bytes: 1,
            cpu_slots: 2,
        };
        let reason = ledger
            .try_admit_and_reserve_disk(
                &host,
                id(2),
                cpu,
                1,
                || None,
                None::<fn() -> Option<Vec<String>>>,
            )
            .unwrap_err();
        assert_eq!(
            reason,
            DiskPlacementError::Admission(CoreError::AdmissionDenied {
                reason: QueueReason::WaitCpuSlots
            })
        );
        assert_eq!(ledger.active_count(), 1);
        drop(running);
        assert!(ledger
            .try_admit_and_reserve_gpu(&host, id(1), request(), || Some(vec!["gpu".into()]))
            .is_ok());
    }

    #[test]
    fn a_large_waiter_does_not_block_a_fit_or_lose_its_place() {
        let ledger = ReservationLedger::new(config(8));
        let low = healthy_host(16 * GIB, 3 * GIB);
        let mut head = ledger.waiter();
        assert_eq!(
            head.acquire(request(), || low).err(),
            Some(QueueReason::WaitMemoryHeadroom)
        );
        let small = AdmissionRequest {
            reservation_bytes: 1,
            cpu_slots: 1,
        };
        let mut other = ledger.waiter();
        assert!(other.acquire(small, || low).is_ok());
        let good = healthy_host(16 * GIB, 10 * GIB);
        assert_eq!(
            other.acquire(small, || good).err(),
            Some(QueueReason::WaitConcurrency)
        );
        let mut lease = head.acquire(request(), || good).unwrap();
        assert_eq!(
            lease.revalidate(request(), || low),
            Err(QueueReason::WaitMemoryHeadroom)
        );
        assert_eq!(ledger.active_count(), 1);
        drop(lease);
        assert!(other.acquire(small, || low).is_ok());
    }
    #[test]
    fn admit_reserves_counts_and_reports_guard_info() {
        let ledger = ReservationLedger::new(AdmissionConfig {
            managed_concurrency: 2,
            ..config(8)
        });
        let guard = ledger
            .try_admit_and_reserve(&healthy_host(16 * GIB, 10 * GIB), id(1), request())
            .expect("empty host admits");
        assert_eq!(guard.workload_id, id(1));
        assert_eq!(guard.reservation_bytes, 2 * GIB);
        assert_eq!(guard.cpu_slots, 1);
        assert_eq!(ledger.active_count(), 1);
        assert!(ledger.is_active(&id(1)));
        // Cap is 2: a second concurrent launch still admits...
        ledger
            .try_admit_and_reserve(&healthy_host(16 * GIB, 10 * GIB), id(2), request())
            .expect("second launch admits within the cap");
        // ...and once STARTING counts as active, the third waits on
        // concurrency even though memory math would still pass.
        assert_eq!(ledger.active_count(), 2);
        let denied = ledger
            .try_admit_and_reserve(&healthy_host(16 * GIB, 10 * GIB), id(3), request())
            .unwrap_err();
        assert_eq!(
            denied,
            CoreError::AdmissionDenied {
                reason: QueueReason::WaitConcurrency
            }
        );
        assert_eq!(ledger.active_count(), 2);
    }

    #[test]
    fn cpu_memory_reservation_rechecks_telemetry_after_ledger_contention() {
        use std::sync::atomic::AtomicU64;
        use std::sync::{mpsc, Arc};

        let ledger = Arc::new(ReservationLedger::new(config(8)));
        let available = Arc::new(AtomicU64::new(10 * GIB));
        let held = ledger.lock();
        let (started, waiting) = mpsc::channel();
        let worker_ledger = Arc::clone(&ledger);
        let worker_available = Arc::clone(&available);
        let worker = thread::spawn(move || {
            started.send(()).unwrap();
            worker_ledger.try_admit_and_reserve_revalidated(id(20), request(), || {
                Some(healthy_host(
                    16 * GIB,
                    worker_available.load(Ordering::SeqCst),
                ))
            })
        });
        waiting.recv().unwrap();
        available.store(GIB, Ordering::SeqCst);
        drop(held);
        assert_eq!(
            worker.join().unwrap().unwrap_err(),
            CoreError::AdmissionDenied {
                reason: QueueReason::WaitMemoryHeadroom
            }
        );
        assert!(!ledger.is_active(&id(20)));
        assert_eq!(
            ledger
                .try_admit_and_reserve_revalidated(id(21), request(), || None)
                .unwrap_err(),
            CoreError::AdmissionDenied {
                reason: QueueReason::WaitTelemetry
            }
        );
        assert!(!ledger.is_active(&id(21)));
        let guard = ledger
            .try_admit_and_reserve_revalidated(id(22), request(), || {
                Some(healthy_host(16 * GIB, 10 * GIB))
            })
            .expect("recovered telemetry allows a reservation");
        assert_eq!(guard.workload_id, id(22));
        assert!(ledger.release(&id(22)));
    }

    #[test]
    fn mock_gpu_inventory_reserves_with_cpu_memory_and_releases_together() {
        let ledger = ReservationLedger::new(config(8));
        let host = healthy_host(16 * GIB, 10 * GIB);
        let inventory = || Some(vec!["mock-gpu-0".to_string()]);
        let candidate = ledger.gpu_availability(inventory).unwrap();
        assert_eq!(
            candidate,
            GpuAvailability {
                total: 1,
                available: 1
            }
        );
        let first = ledger
            .try_admit_and_reserve_gpu(&host, id(1), request(), inventory)
            .unwrap();
        assert_eq!(first.device_id, "mock-gpu-0");
        assert_eq!(first.reservation.cpu_slots, 1);
        assert_eq!(first.reservation.reservation_bytes, 2 * GIB);
        assert_eq!(ledger.gpu_availability(inventory).unwrap().available, 0);
        // A previously eligible snapshot does not grant a second reservation.
        assert_eq!(
            ledger.try_admit_and_reserve_gpu(&host, id(2), request(), inventory),
            Err(GpuReservationError::InsufficientDevices)
        );
        assert_eq!(ledger.active_count(), 1);
        assert!(ledger.release(&id(1)));
        assert_eq!(ledger.gpu_availability(inventory).unwrap().available, 1);
        assert_eq!(
            ledger
                .try_admit_and_reserve_gpu(&host, id(2), request(), inventory)
                .unwrap()
                .device_id,
            "mock-gpu-0"
        );
    }

    #[test]
    fn mock_gpu_inventory_is_validated_before_any_reservation() {
        let ledger = ReservationLedger::new(config(8));
        let host = healthy_host(16 * GIB, 10 * GIB);
        for inventory in [
            None,
            Some(vec![String::new()]),
            Some(vec!["same".into(), "same".into()]),
        ] {
            assert_eq!(
                ledger.try_admit_and_reserve_gpu(&host, id(1), request(), || inventory),
                Err(GpuReservationError::InventoryUnavailable)
            );
            assert_eq!(ledger.active_count(), 0);
        }
        assert_eq!(
            ledger.gpu_availability(|| None),
            Err(GpuReservationError::InventoryUnavailable)
        );
        assert_eq!(
            ledger.gpu_availability(|| Some(vec![])).unwrap(),
            GpuAvailability {
                total: 0,
                available: 0
            }
        );
        assert_eq!(
            ledger.try_admit_and_reserve_gpu(&host, id(1), request(), || Some(vec![])),
            Err(GpuReservationError::InsufficientDevices)
        );
        assert_eq!(ledger.active_count(), 0);
    }

    #[test]
    fn simultaneous_mock_gpu_reservations_cannot_share_the_last_device() {
        let ledger = std::sync::Arc::new(ReservationLedger::new(config(8)));
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
        let workers: Vec<_> = (1..=2)
            .map(|n| {
                let ledger = ledger.clone();
                let barrier = barrier.clone();
                thread::spawn(move || {
                    barrier.wait();
                    ledger.try_admit_and_reserve_gpu(
                        &healthy_host(16 * GIB, 10 * GIB),
                        id(n),
                        request(),
                        || Some(vec!["gpu-0".into()]),
                    )
                })
            })
            .collect();
        barrier.wait();
        let results: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert_eq!(
            results
                .iter()
                .filter(|result| **result == Err(GpuReservationError::InsufficientDevices))
                .count(),
            1
        );
        assert_eq!(ledger.active_count(), 1);
    }

    #[test]
    fn denied_admission_reserves_nothing() {
        let ledger = ReservationLedger::new(config(8));
        let mut stale = healthy_host(16 * GIB, 10 * GIB);
        stale.sample_age_ms = 3_001;
        let err = ledger
            .try_admit_and_reserve(&stale, id(7), request())
            .unwrap_err();
        assert_eq!(
            err,
            CoreError::AdmissionDenied {
                reason: QueueReason::WaitTelemetry
            }
        );
        assert_eq!(ledger.active_count(), 0);
        assert!(ledger.reservations().is_empty());
    }

    #[test]
    fn inconsistent_memory_sample_never_partially_reserves_combined_resources() {
        let ledger = ReservationLedger::new(config(8));
        let invalid = healthy_host(16 * GIB, 17 * GIB);
        let healthy = healthy_host(16 * GIB, 12 * GIB);
        let expected = CoreError::AdmissionDenied {
            reason: QueueReason::WaitTelemetry,
        };
        assert_eq!(
            ledger.try_admit_and_reserve(&invalid, id(1), request()),
            Err(expected.clone())
        );
        assert_eq!(ledger.active_count(), 0);

        let disk = DiskObservation {
            mount: "/journal".into(),
            free_bytes: 5 * GIB,
            floor_bytes: 2 * GIB,
        };
        let disk_reads = AtomicUsize::new(0);
        let result = ledger.try_admit_and_reserve_disk_revalidated(
            &healthy,
            id(1),
            request(),
            GIB,
            || {
                disk_reads.fetch_add(1, Ordering::SeqCst);
                Some(disk.clone())
            },
            Some(|| Some(vec!["mock-gpu".to_string()])),
            || Some(invalid),
        );
        assert_eq!(result, Err(DiskPlacementError::Admission(expected)));
        assert_eq!(disk_reads.load(Ordering::SeqCst), 0);
        assert!(ledger.reservations().is_empty());
        assert_eq!(ledger.disk_for(&id(1)), None);
        assert_eq!(ledger.gpu_device_for(&id(1)), None);

        let accepted = ledger
            .try_admit_and_reserve_disk(
                &healthy,
                id(1),
                request(),
                GIB,
                || Some(disk),
                Some(|| Some(vec!["mock-gpu".to_string()])),
            )
            .unwrap();
        assert_eq!(accepted.gpu_device.as_deref(), Some("mock-gpu"));
        assert!(ledger.release(&id(1)));
    }

    #[test]
    fn multi_slot_memory_reservation_respects_remaining_headroom() {
        let ledger = ReservationLedger::new(config(8));
        let host = healthy_host(16 * GIB, 8 * GIB);
        let request = AdmissionRequest {
            reservation_bytes: 4 * GIB,
            cpu_slots: 2,
        };
        let first = ledger
            .try_admit_and_reserve(&host, id(1), request)
            .expect("the first four-GiB request fits");
        assert_eq!(first.reservation_bytes, 4 * GIB);
        assert_eq!(first.cpu_slots, 2);
        assert_eq!(
            ledger.try_admit_and_reserve(&host, id(2), request),
            Err(CoreError::AdmissionDenied {
                reason: QueueReason::WaitMemoryHeadroom,
            })
        );
        assert_eq!(ledger.active_count(), 1);
        assert!(ledger.release(&id(1)));
        assert!(ledger.try_admit_and_reserve(&host, id(2), request).is_ok());
    }

    #[test]
    fn disk_inventory_reserves_headroom_atomically_and_releases_it() {
        let ledger = ReservationLedger::new(config(8));
        let host = healthy_host(16 * GIB, 12 * GIB);
        let disk = DiskObservation {
            mount: "/journal".into(),
            free_bytes: 5 * GIB,
            floor_bytes: 2 * GIB,
        };
        assert_eq!(ledger.disk_availability(&disk), Some(3 * GIB));
        let first = ledger
            .try_admit_and_reserve_disk(
                &host,
                id(1),
                request(),
                2 * GIB,
                || Some(disk.clone()),
                None::<fn() -> Option<Vec<String>>>,
            )
            .unwrap();
        assert_eq!(first.disk.bytes, 2 * GIB);
        assert_eq!(ledger.disk_availability(&disk), Some(GIB));
        let observed = |mount: &str| DiskObservation {
            mount: mount.into(),
            ..disk.clone()
        };
        let same_volume = observed("/journal/");
        for sample in [&disk, &same_volume] {
            assert_eq!(
                ledger.try_admit_and_reserve_disk(
                    &host,
                    id(2),
                    request(),
                    2 * GIB,
                    || Some(sample.clone()),
                    None::<fn() -> Option<Vec<String>>>
                ),
                Err(DiskPlacementError::InsufficientDisk)
            );
            assert_eq!(ledger.disk_availability(sample), Some(GIB));
        }
        assert_eq!(
            ledger.disk_availability(&observed("/journal2")),
            Some(3 * GIB)
        );
        assert_eq!(ledger.active_count(), 1);
        assert!(ledger.release(&id(1)));
        assert_eq!(ledger.disk_availability(&same_volume), Some(3 * GIB));
        assert!(ledger
            .try_admit_and_reserve_disk(
                &host,
                id(2),
                request(),
                2 * GIB,
                || Some(disk.clone()),
                None::<fn() -> Option<Vec<String>>>
            )
            .is_ok());
    }

    #[test]
    fn disk_availability_uses_observation_after_waiting_for_ledger() {
        use std::sync::atomic::AtomicU64;
        use std::sync::{mpsc, Arc};

        let ledger = Arc::new(ReservationLedger::new(config(8)));
        let host = healthy_host(16 * GIB, 12 * GIB);
        let disk = |free_bytes| DiskObservation {
            mount: "/journal".into(),
            free_bytes,
            floor_bytes: 2 * GIB,
        };
        ledger
            .try_admit_and_reserve_disk(
                &host,
                id(1),
                request(),
                2 * GIB,
                || Some(disk(8 * GIB)),
                None::<fn() -> Option<Vec<String>>>,
            )
            .unwrap();
        let free = Arc::new(AtomicU64::new(8 * GIB));
        let held = ledger.lock();
        let (started, waiting) = mpsc::channel();
        let worker_ledger = Arc::clone(&ledger);
        let worker_free = Arc::clone(&free);
        let worker = thread::spawn(move || {
            started.send(()).unwrap();
            worker_ledger.disk_availability_with(|| Some(disk(worker_free.load(Ordering::SeqCst))))
        });
        waiting.recv().unwrap();
        free.store(3 * GIB, Ordering::SeqCst);
        drop(held);
        assert_eq!(worker.join().unwrap(), Some(("/journal".into(), 0)));
        assert_eq!(ledger.disk_availability_with(|| None), None);
        assert!(ledger.release(&id(1)));
        assert_eq!(
            ledger.disk_availability_with(|| Some(disk(3 * GIB))),
            Some(("/journal".into(), GIB))
        );
    }

    #[test]
    fn disk_changes_during_host_revalidation_do_not_create_partial_reservations() {
        use std::cell::Cell;

        let ledger = ReservationLedger::new(config(8));
        let host = healthy_host(16 * GIB, 12 * GIB);
        let free = Cell::new(Some(8 * GIB));
        let disk = || {
            free.get().map(|bytes| DiskObservation {
                mount: "/journal".into(),
                free_bytes: bytes,
                floor_bytes: 2 * GIB,
            })
        };
        let gpu = || Some(vec!["mock-gpu".to_string()]);
        for (changed, expected) in [
            (Some(2 * GIB), DiskPlacementError::InsufficientDisk),
            (None, DiskPlacementError::DiskUnavailable),
        ] {
            free.set(Some(8 * GIB));
            let result = ledger.try_admit_and_reserve_disk_revalidated(
                &host,
                id(30),
                request(),
                GIB,
                disk,
                Some(gpu),
                || {
                    free.set(changed);
                    Some(host)
                },
            );
            assert_eq!(result, Err(expected));
            assert_eq!(ledger.active_count(), 0);
            assert_eq!(ledger.gpu_availability(gpu).unwrap().available, 1);
        }
        free.set(Some(8 * GIB));
        let guard = ledger
            .try_admit_and_reserve_disk_revalidated(
                &host,
                id(30),
                request(),
                GIB,
                disk,
                Some(gpu),
                || Some(host),
            )
            .expect("recovered disk and GPU can be reserved together");
        assert_eq!(guard.disk.bytes, GIB);
        assert_eq!(ledger.gpu_availability(gpu).unwrap().available, 0);
        assert!(ledger.release(&id(30)));
        assert_eq!(ledger.gpu_availability(gpu).unwrap().available, 1);
        assert_eq!(ledger.disk_availability(&disk().unwrap()), Some(6 * GIB));
    }

    #[test]
    fn simultaneous_disk_reservations_cannot_overbook() {
        let ledger = std::sync::Arc::new(ReservationLedger::new(config(8)));
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
        let workers: Vec<_> = (1..=2)
            .map(|n| {
                let ledger = ledger.clone();
                let barrier = barrier.clone();
                thread::spawn(move || {
                    barrier.wait();
                    ledger.try_admit_and_reserve_disk(
                        &healthy_host(16 * GIB, 12 * GIB),
                        id(n),
                        request(),
                        2 * GIB,
                        || {
                            Some(DiskObservation {
                                mount: "/journal".into(),
                                free_bytes: 5 * GIB,
                                floor_bytes: 2 * GIB,
                            })
                        },
                        None::<fn() -> Option<Vec<String>>>,
                    )
                })
            })
            .collect();
        barrier.wait();
        let results: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert_eq!(
            results
                .iter()
                .filter(|result| **result == Err(DiskPlacementError::InsufficientDisk))
                .count(),
            1
        );
    }

    #[test]
    fn disk_lookup_failure_preserves_existing_memory_and_disk_reservation() {
        let ledger = ReservationLedger::new(config(8));
        let host = healthy_host(16 * GIB, 12 * GIB);
        let disk = |free_bytes| DiskObservation {
            mount: "/journal".into(),
            free_bytes,
            floor_bytes: 2 * GIB,
        };
        ledger
            .try_admit_and_reserve_disk(
                &host,
                id(1),
                request(),
                2 * GIB,
                || Some(disk(8 * GIB)),
                None::<fn() -> Option<Vec<String>>>,
            )
            .unwrap();
        let before = ledger.reservations();
        let before_disk = ledger.disk_for(&id(1));
        let available = ledger.disk_availability(&disk(8 * GIB));

        for (observation, expected) in [
            (None, DiskPlacementError::DiskUnavailable),
            (Some(disk(4 * GIB)), DiskPlacementError::InsufficientDisk),
        ] {
            let result = ledger.try_admit_and_reserve_disk_revalidated(
                &host,
                id(2),
                request(),
                GIB,
                || observation,
                None::<fn() -> Option<Vec<String>>>,
                || Some(host),
            );
            assert_eq!(result, Err(expected));
            assert!(!ledger.is_active(&id(2)));
            assert_eq!(ledger.disk_for(&id(2)), None);
            assert_eq!(ledger.reservations(), before);
            assert_eq!(ledger.disk_for(&id(1)), before_disk);
            assert_eq!(ledger.disk_availability(&disk(8 * GIB)), available);
        }

        ledger
            .try_admit_and_reserve_disk(
                &host,
                id(2),
                request(),
                GIB,
                || Some(disk(8 * GIB)),
                None::<fn() -> Option<Vec<String>>>,
            )
            .expect("disk lookup recovers");
        assert!(ledger.release(&id(2)));
        assert_eq!(ledger.reservations(), before);
        assert_eq!(ledger.disk_for(&id(1)), before_disk);
        assert_eq!(ledger.disk_availability(&disk(8 * GIB)), available);
    }

    #[test]
    fn missing_disk_or_gpu_inventory_does_not_reserve_any_resource() {
        let ledger = ReservationLedger::new(config(8));
        let host = healthy_host(16 * GIB, 12 * GIB);
        assert_eq!(
            ledger.try_admit_and_reserve_disk(
                &host,
                id(1),
                request(),
                GIB,
                || None,
                None::<fn() -> Option<Vec<String>>>,
            ),
            Err(DiskPlacementError::DiskUnavailable)
        );
        assert_eq!(
            ledger.try_admit_and_reserve_disk(
                &host,
                id(1),
                request(),
                GIB,
                || Some(DiskObservation {
                    mount: "/journal".into(),
                    free_bytes: 5 * GIB,
                    floor_bytes: 2 * GIB
                }),
                Some(|| None),
            ),
            Err(DiskPlacementError::Gpu(
                GpuReservationError::InventoryUnavailable
            ))
        );
        assert_eq!(ledger.active_count(), 0);
    }

    #[test]
    fn combined_reservation_is_all_or_nothing_under_contention() {
        let ledger = std::sync::Arc::new(ReservationLedger::new(config(8)));
        let host = healthy_host(16 * GIB, 12 * GIB);
        let disk = DiskObservation {
            mount: "/journal".into(),
            free_bytes: 5 * GIB,
            floor_bytes: 2 * GIB,
        };
        let inventory = || Some(vec!["gpu-0".to_string()]);

        for rejected in [
            AdmissionRequest {
                reservation_bytes: request().reservation_bytes,
                cpu_slots: u32::MAX,
            },
            AdmissionRequest {
                reservation_bytes: 16 * GIB,
                cpu_slots: request().cpu_slots,
            },
        ] {
            assert!(matches!(
                ledger.try_admit_and_reserve_disk(
                    &host,
                    id(1),
                    rejected,
                    GIB,
                    || Some(disk.clone()),
                    Some(inventory)
                ),
                Err(DiskPlacementError::Admission(_))
            ));
        }
        assert_eq!(
            ledger.try_admit_and_reserve_disk(
                &host,
                id(1),
                request(),
                GIB,
                || Some(disk.clone()),
                Some(|| Some(vec![]))
            ),
            Err(DiskPlacementError::Gpu(
                GpuReservationError::InsufficientDevices
            ))
        );
        assert_eq!(
            ledger.try_admit_and_reserve_disk(
                &host,
                id(1),
                request(),
                GIB,
                || None,
                Some(inventory)
            ),
            Err(DiskPlacementError::DiskUnavailable)
        );
        // A late disk rejection must not consume CPU, memory or the selected GPU.
        assert_eq!(
            ledger.try_admit_and_reserve_disk(
                &host,
                id(1),
                request(),
                4 * GIB,
                || Some(disk.clone()),
                Some(inventory)
            ),
            Err(DiskPlacementError::InsufficientDisk)
        );
        assert_eq!(ledger.active_count(), 0);
        assert_eq!(ledger.disk_availability(&disk), Some(3 * GIB));
        assert_eq!(ledger.gpu_availability(inventory).unwrap().available, 1);

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
        let workers: Vec<_> = (1..=2)
            .map(|n| {
                let ledger = ledger.clone();
                let barrier = barrier.clone();
                let disk = disk.clone();
                thread::spawn(move || {
                    barrier.wait();
                    ledger.try_admit_and_reserve_disk(
                        &host,
                        id(n),
                        request(),
                        2 * GIB,
                        || Some(disk),
                        Some(|| Some(vec!["gpu-0".into()])),
                    )
                })
            })
            .collect();
        barrier.wait();
        let results: Vec<_> = workers.into_iter().map(|w| w.join().unwrap()).collect();
        let winner = results
            .iter()
            .find_map(|result| result.as_ref().ok())
            .unwrap();
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert_eq!(ledger.active_count(), 1);
        assert_eq!(
            winner.reservation.reservation_bytes,
            request().reservation_bytes
        );
        assert_eq!(winner.reservation.cpu_slots, request().cpu_slots);
        assert_eq!(winner.disk.bytes, 2 * GIB);
        assert_eq!(winner.gpu_device.as_deref(), Some("gpu-0"));
        assert_eq!(ledger.disk_availability(&disk), Some(GIB));
        assert_eq!(ledger.gpu_availability(inventory).unwrap().available, 0);
        assert!(ledger.release(&winner.reservation.workload_id));
        assert_eq!(ledger.active_count(), 0);
        assert_eq!(ledger.disk_availability(&disk), Some(3 * GIB));
        assert_eq!(ledger.gpu_availability(inventory).unwrap().available, 1);
        assert!(ledger
            .try_admit_and_reserve_disk(
                &host,
                id(3),
                request(),
                2 * GIB,
                || Some(disk),
                Some(inventory)
            )
            .is_ok());
    }

    #[test]
    fn double_release_returns_true_exactly_once() {
        let ledger = ReservationLedger::new(config(8));
        ledger
            .try_admit_and_reserve(&healthy_host(16 * GIB, 10 * GIB), id(3), request())
            .expect("admits");
        assert!(ledger.release(&id(3)));
        assert!(!ledger.release(&id(3)));
        assert!(!ledger.release(&id(4)));
        assert_eq!(ledger.active_count(), 0);
        // Slot is reusable after release.
        ledger
            .try_admit_and_reserve(&healthy_host(16 * GIB, 10 * GIB), id(3), request())
            .expect("re-admits after release");
    }

    #[test]
    fn duplicate_reservation_for_a_live_workload_is_rejected() {
        let ledger = ReservationLedger::new(config(8));
        ledger
            .try_admit_and_reserve(&healthy_host(16 * GIB, 10 * GIB), id(5), request())
            .expect("admits");
        let err = ledger
            .try_admit_and_reserve(&healthy_host(16 * GIB, 10 * GIB), id(5), request())
            .unwrap_err();
        assert_eq!(err, CoreError::DuplicateReservation { workload_id: id(5) });
        assert_eq!(ledger.active_count(), 1);
        // The raw reserve primitive enforces the same invariant.
        assert_eq!(
            ledger.reserve(id(5), GIB, 1).unwrap_err(),
            CoreError::DuplicateReservation { workload_id: id(5) }
        );
    }

    #[test]
    fn dropping_the_guard_does_not_release() {
        let ledger = ReservationLedger::new(config(8));
        {
            let _guard = ledger
                .try_admit_and_reserve(&healthy_host(16 * GIB, 10 * GIB), id(6), request())
                .expect("admits");
        }
        assert_eq!(ledger.active_count(), 1, "guard drop must not release");
        assert!(ledger.release(&id(6)));
    }

    #[test]
    fn resident_over_reservation_unlocks_headroom_through_the_ledger() {
        // Fixture `resident-over-reservation` via the ledger: exact-headroom
        // host where the first workload's unknown resident blocks the second
        // until an above-reservation resident zeroes its pending share.
        let ledger = ReservationLedger::new(config(8));
        let host = healthy_host(16 * GIB, 4_724_464_026);
        ledger
            .try_admit_and_reserve(&host, id(1), request())
            .expect("first admits");
        // P = 2 GiB (no resident sample yet) -> A - S - P = 0 < R_new.
        let blocked = ledger
            .try_admit_and_reserve(&host, id(2), request())
            .unwrap_err();
        assert_eq!(
            blocked,
            CoreError::AdmissionDenied {
                reason: QueueReason::WaitMemoryHeadroom
            }
        );
        assert!(ledger.update_resident(&id(1), Some(3 * GIB)));
        assert!(!ledger.update_resident(&id(42), Some(GIB)));
        // P clamps at 0 -> headroom is A - S = 2 GiB exactly -> admit.
        ledger
            .try_admit_and_reserve(&host, id(2), request())
            .expect("resident over reservation admits the next launch");
        // A stale (None) resident makes the ledger conservative again.
        assert!(ledger.update_resident(&id(2), None));
        let active = ledger.active_workloads();
        assert!(active.contains(&ActiveWorkload {
            reservation_bytes: 2 * GIB,
            resident_bytes: None,
            cpu_slots: 1,
        }));
    }

    #[test]
    fn concurrent_two_slot_requests_cannot_overbook_cpu() {
        let ledger = ReservationLedger::new(config(4));
        let host = healthy_host(16 * GIB, 12 * GIB);
        let barrier = std::sync::Barrier::new(2);
        let admits = AtomicUsize::new(0);
        let denials = Mutex::new(Vec::new());
        thread::scope(|scope| {
            for n in 0..2 {
                let (ledger, host, barrier, admits, denials) =
                    (&ledger, &host, &barrier, &admits, &denials);
                scope.spawn(move || {
                    barrier.wait();
                    match ledger.try_admit_and_reserve(
                        host,
                        id(n),
                        AdmissionRequest {
                            reservation_bytes: 2 * GIB,
                            cpu_slots: 2,
                        },
                    ) {
                        Ok(guard) => {
                            assert_eq!(guard.cpu_slots, 2);
                            admits.fetch_add(1, Ordering::SeqCst);
                        }
                        Err(CoreError::AdmissionDenied { reason }) => {
                            denials.lock().unwrap().push(reason)
                        }
                        Err(error) => panic!("unexpected admission error: {error}"),
                    }
                });
            }
        });
        assert_eq!(admits.load(Ordering::SeqCst), 1);
        assert_eq!(*denials.lock().unwrap(), vec![QueueReason::WaitCpuSlots]);
        assert_eq!(ledger.active_count(), 1);
    }

    #[test]
    fn hundred_racing_launches_hit_the_concurrency_cap_exactly() {
        let ledger = ReservationLedger::new(AdmissionConfig {
            managed_concurrency: 2,
            ..config(8)
        });
        let host = healthy_host(16 * GIB, 10 * GIB);
        let admits = AtomicUsize::new(0);
        let denials: Mutex<Vec<QueueReason>> = Mutex::new(Vec::new());

        thread::scope(|scope| {
            for n in 0..100u64 {
                let ledger = &ledger;
                let host = &host;
                let admits = &admits;
                let denials = &denials;
                scope.spawn(
                    move || match ledger.try_admit_and_reserve(host, id(n), request()) {
                        Ok(guard) => {
                            admits.fetch_add(1, Ordering::SeqCst);
                            assert_eq!(guard.reservation_bytes, 2 * GIB);
                        }
                        Err(CoreError::AdmissionDenied { reason }) => {
                            denials.lock().expect("denial sink").push(reason);
                        }
                        Err(other) => panic!("unexpected ledger error: {other}"),
                    },
                );
            }
        });

        assert_eq!(admits.load(Ordering::SeqCst), 2, "exactly the cap admits");
        let denials = denials.into_inner().expect("denial sink");
        assert_eq!(denials.len(), 98);
        assert!(
            denials.iter().all(|r| *r == QueueReason::WaitConcurrency),
            "every denial must be WAIT_CONCURRENCY, got {denials:?}"
        );
        assert_eq!(ledger.active_count(), 2);
        let reserved: u64 = ledger
            .active_workloads()
            .iter()
            .map(|w| w.reservation_bytes)
            .sum();
        assert_eq!(reserved, 4 * GIB, "no cap breach: budget is 8 GiB");
    }

    #[test]
    fn hundred_racing_launches_never_exceed_the_budget_boundary() {
        // Concurrency raised so the byte budget binds instead: 8 GiB host ->
        // B = 4 GiB, R_new = 2 GiB: the third launch must fail on budget.
        // Headroom is exactly tight for two (A - S - P == R_new), proving the
        // boundary is held atomically, never exceeded by a byte.
        let cfg = AdmissionConfig {
            managed_concurrency: 64,
            ..config(8)
        };
        let ledger = ReservationLedger::new(cfg);
        let host = healthy_host(8 * GIB, 6 * GIB);
        let admits = AtomicUsize::new(0);
        let denials: Mutex<Vec<QueueReason>> = Mutex::new(Vec::new());

        thread::scope(|scope| {
            for n in 0..100u64 {
                let ledger = &ledger;
                let host = &host;
                let admits = &admits;
                let denials = &denials;
                scope.spawn(
                    move || match ledger.try_admit_and_reserve(host, id(n), request()) {
                        Ok(_) => {
                            admits.fetch_add(1, Ordering::SeqCst);
                        }
                        Err(CoreError::AdmissionDenied { reason }) => {
                            denials.lock().expect("denial sink").push(reason)
                        }
                        Err(other) => panic!("unexpected ledger error: {other}"),
                    },
                );
            }
        });

        assert_eq!(admits.load(Ordering::SeqCst), 2, "budget fits exactly two");
        let denials = denials.into_inner().expect("denial sink");
        assert_eq!(denials.len(), 98);
        assert!(
            denials
                .iter()
                .all(|r| *r == QueueReason::WaitReservationBudget),
            "every denial must be WAIT_RESERVATION_BUDGET, got {denials:?}"
        );
        let reserved: u64 = ledger
            .active_workloads()
            .iter()
            .map(|w| w.reservation_bytes)
            .sum();
        assert_eq!(reserved, 4 * GIB, "sum equals B exactly, never over");
    }

    /// Auto Input's and the gateway's cadence in the daemon
    /// (`automation/writer.rs`, `gateway.rs`).
    const POLL_MS: u64 = 50;
    const CALL_WAIT_MS: u64 = 2_000;
    const CALL_RETRY_MS: u64 = 5_000;
    const STREAM_MS: u64 = 3_000;
    const STAGGER_MS: u64 = 1_500;
    use super::lease::{STARVATION_AFTER_MS, STARVATION_IDLE_MS};
    use std::sync::atomic::AtomicU64;

    /// A ledger on a wall clock the test moves, and that clock.
    fn shared_ledger() -> (ReservationLedger, Arc<AtomicU64>) {
        let now = Arc::new(AtomicU64::new(1_000_000));
        let ledger = ReservationLedger::with_model_time(
            AdmissionConfig {
                managed_concurrency: 2,
                ..config(8)
            },
            {
                let now = Arc::clone(&now);
                move || now.load(Ordering::SeqCst)
            },
        );
        (ledger, now)
    }

    fn caller(priority: u8, class: ResourceClass) -> ReservationOptions {
        ReservationOptions {
            priority: term_contracts::launch::Priority(priority),
            max_duration: None,
            class,
        }
    }

    /// One gateway request against `host`, without waiting.
    fn urgent(
        ledger: &ReservationLedger,
        host: AdmissionHost,
    ) -> Result<ResourceLease, QueueReason> {
        ledger
            .waiter()
            .with_options(caller(0, ResourceClass::Gateway))
            .acquire(request(), || host)
    }

    /// Move the clock forward by `duration_ms`, refusing `waiter` every 5 s
    /// on the way: a caller that keeps retrying never leaves a longer gap.
    fn starve_for(
        waiter: &mut ResourceWaiter,
        request: AdmissionRequest,
        host: AdmissionHost,
        now: &AtomicU64,
        duration_ms: u64,
    ) {
        for _ in 0..duration_ms / CALL_RETRY_MS {
            now.fetch_add(CALL_RETRY_MS, Ordering::SeqCst);
            assert!(waiter.acquire(request, || host).is_err());
        }
    }

    /// What a lower-priority caller went through while urgent requests kept
    /// arriving.
    #[derive(Debug)]
    struct Sustained {
        /// When the caller got its lease, in ms after its first refusal.
        served_after_ms: Option<u64>,
        /// Urgent requests admitted while the caller was waiting.
        urgent_admitted: u64,
        /// Urgent requests refused although a slot was free.
        urgent_refused: u64,
    }

    /// Auto Input (priority 1) polls every 50 ms for 2 s and defers for 5 s.
    /// A gateway request (priority 0) takes a slot the moment one is free,
    /// before anything else runs, and holds it for `STREAM_MS`; two streams
    /// are kept staggered so a slot keeps freeing.
    fn auto_input_under_gateway_inflow(horizon_ms: u64) -> Sustained {
        let (ledger, now) = shared_ledger();
        let host = healthy_host(16 * GIB, 10 * GIB);
        let mut streams: Vec<(ResourceLease, u64)> = Vec::new();
        let mut attempt: Option<(ResourceWaiter, u64)> = None;
        let mut next_call_at = 0;
        let (mut first_refusal, mut served) = (None, None);
        let (mut urgent_admitted, mut urgent_refused) = (0, 0);
        let start = now.load(Ordering::SeqCst);
        for step in 0..horizon_ms / POLL_MS {
            let at = start + step * POLL_MS;
            now.store(at, Ordering::SeqCst);
            streams.retain(|(_, ends_at)| *ends_at > at);
            while ledger.active_count() < 2 {
                match ledger
                    .waiter()
                    .with_options(caller(0, ResourceClass::Gateway))
                    .acquire(request(), || host)
                {
                    Ok(lease) => {
                        urgent_admitted += 1;
                        let ends_at =
                            at + STREAM_MS + if streams.is_empty() { 0 } else { STAGGER_MS };
                        streams.push((lease, ends_at));
                    }
                    Err(reason) => {
                        assert_eq!(
                            reason,
                            QueueReason::WaitConcurrency,
                            "an urgent request is refused only for the waiting caller"
                        );
                        urgent_refused += 1;
                        break;
                    }
                }
            }
            if attempt.is_none() && at >= next_call_at {
                attempt = Some((
                    ledger
                        .waiter()
                        .with_options(caller(1, ResourceClass::Writer)),
                    at,
                ));
            }
            if let Some((waiter, started_at)) = &mut attempt {
                match waiter.acquire(request(), || host) {
                    Ok(lease) => {
                        served = Some(at - first_refusal.unwrap_or(at));
                        drop(lease);
                        break;
                    }
                    Err(reason) => {
                        assert_eq!(
                            reason,
                            QueueReason::WaitConcurrency,
                            "a slot is never free when the caller is refused"
                        );
                        first_refusal.get_or_insert(at);
                        if at - *started_at >= CALL_WAIT_MS {
                            attempt = None;
                            next_call_at = at + CALL_RETRY_MS;
                        }
                    }
                }
            }
        }
        Sustained {
            served_after_ms: served,
            urgent_admitted,
            urgent_refused,
        }
    }

    /// Sustained priority-0 inflow cannot starve a priority-1 caller: from
    /// `STARVATION_AFTER_MS` on, the next slot it can use is kept for it.
    #[test]
    fn sustained_urgent_inflow_cannot_starve_a_lower_level_past_the_bound() {
        let run = auto_input_under_gateway_inflow(120_000);
        let served_after_ms = run.served_after_ms.expect("the caller is served");
        // The turn begins at the bound; then a stream has to end (3 s) and, if
        // the caller has just deferred, it has to come back (5 s).
        assert!(served_after_ms >= STARVATION_AFTER_MS, "{run:?}");
        assert!(
            served_after_ms <= STARVATION_AFTER_MS + STREAM_MS + CALL_RETRY_MS,
            "{run:?}"
        );
        // Urgent requests took every free slot until the bound …
        assert!(
            run.urgent_admitted >= STARVATION_AFTER_MS / (STREAM_MS + STAGGER_MS),
            "{run:?}"
        );
        // … and gave up only the polls until the caller took its slot.
        assert!(
            run.urgent_refused <= (STARVATION_IDLE_MS + STREAM_MS) / POLL_MS,
            "{run:?}"
        );
    }

    #[test]
    fn urgent_requests_lose_only_the_last_slot_a_starved_caller_needs() {
        let (ledger, now) = shared_ledger();
        let host = healthy_host(16 * GIB, 10 * GIB);
        let running: Vec<_> = (0..2).map(|_| urgent(&ledger, host).unwrap()).collect();
        let mut waiting = ledger
            .waiter()
            .with_options(caller(1, ResourceClass::Writer));
        assert_eq!(
            waiting.acquire(request(), || host).err(),
            Some(QueueReason::WaitConcurrency)
        );
        // Running work is never preempted: both leases stay and the caller waits.
        starve_for(&mut waiting, request(), host, &now, STARVATION_AFTER_MS);
        drop(running);
        // The starved caller is asked before any urgent request …
        assert_eq!(
            urgent(&ledger, host).err(),
            Some(QueueReason::WaitConcurrency)
        );
        let served = waiting.acquire(request(), || host).unwrap();
        // … and the slot it leaves is the urgent requests' again.
        drop(urgent(&ledger, host).unwrap());
        drop(served);
        drop(urgent(&ledger, host).unwrap());
    }

    #[test]
    fn a_turn_nobody_asks_for_any_more_ends() {
        let (ledger, now) = shared_ledger();
        let host = healthy_host(16 * GIB, 10 * GIB);
        let running: Vec<_> = (0..2).map(|_| urgent(&ledger, host).unwrap()).collect();
        let mut waiting = ledger
            .waiter()
            .with_options(caller(1, ResourceClass::Writer));
        assert!(waiting.acquire(request(), || host).is_err());
        starve_for(&mut waiting, request(), host, &now, STARVATION_AFTER_MS);
        drop(running);
        drop(waiting);
        // Between two attempts (5 s) the turn still holds: a request that
        // leaves room starts, one that would take the last slot the caller
        // needs waits.
        let spare = urgent(&ledger, host).unwrap();
        assert_eq!(
            urgent(&ledger, host).err(),
            Some(QueueReason::WaitConcurrency)
        );
        now.fetch_add(STARVATION_IDLE_MS - 1, Ordering::SeqCst);
        assert_eq!(
            urgent(&ledger, host).err(),
            Some(QueueReason::WaitConcurrency)
        );
        // A level that stopped asking holds nothing.
        now.fetch_add(2, Ordering::SeqCst);
        drop(urgent(&ledger, host).unwrap());
        drop(spare);
    }

    /// Two starved levels whose requests each fit alone but not together
    /// cannot hold each other up: the turn that began first goes, whichever
    /// level is the more urgent.
    #[test]
    fn the_oldest_starvation_goes_first() {
        let big = AdmissionRequest {
            reservation_bytes: 5 * GIB,
            cpu_slots: 1,
        };
        let blocker = AdmissionRequest {
            reservation_bytes: 4 * GIB,
            cpu_slots: 1,
        };
        let host = healthy_host(16 * GIB, 10 * GIB);
        for (older, younger) in [(1, 2), (2, 1)] {
            let (ledger, now) = shared_ledger();
            let running = ledger
                .waiter()
                .with_options(caller(0, ResourceClass::Gateway))
                .acquire(blocker, || host)
                .unwrap();
            let mut first = ledger
                .waiter()
                .with_options(caller(older, ResourceClass::Exec));
            assert!(first.acquire(big, || host).is_err());
            now.fetch_add(1, Ordering::SeqCst);
            let mut second = ledger
                .waiter()
                .with_options(caller(younger, ResourceClass::Exec));
            assert!(second.acquire(big, || host).is_err());
            for _ in 0..STARVATION_AFTER_MS / CALL_RETRY_MS {
                now.fetch_add(CALL_RETRY_MS, Ordering::SeqCst);
                assert!(first.acquire(big, || host).is_err());
                assert!(second.acquire(big, || host).is_err());
            }
            drop(running);
            let served = first.acquire(big, || host).unwrap_or_else(|reason| {
                panic!("the older turn (level {older}) is served first: {reason:?}")
            });
            // The younger turn then waits for an ordinary reason: both do not fit.
            assert_eq!(
                second.acquire(big, || host).err(),
                Some(QueueReason::WaitReservationBudget)
            );
            drop(served);
            drop(second.acquire(big, || host).unwrap());
        }
    }

    /// A request that waited longer than a starved level's turn keeps its own
    /// turn, even where it would shut the starved request out.
    #[test]
    fn an_older_urgent_waiter_keeps_its_turn() {
        let big = AdmissionRequest {
            reservation_bytes: 5 * GIB,
            cpu_slots: 1,
        };
        let blocker = AdmissionRequest {
            reservation_bytes: 4 * GIB,
            cpu_slots: 1,
        };
        let (ledger, now) = shared_ledger();
        let host = healthy_host(16 * GIB, 10 * GIB);
        let running = ledger
            .waiter()
            .with_options(caller(0, ResourceClass::Gateway))
            .acquire(blocker, || host)
            .unwrap();
        let mut older = ledger
            .waiter()
            .with_options(caller(0, ResourceClass::Gateway));
        assert!(older.acquire(big, || host).is_err());
        now.fetch_add(1, Ordering::SeqCst);
        let mut waiting = ledger
            .waiter()
            .with_options(caller(1, ResourceClass::Writer));
        assert!(waiting.acquire(big, || host).is_err());
        for _ in 0..STARVATION_AFTER_MS / CALL_RETRY_MS {
            now.fetch_add(CALL_RETRY_MS, Ordering::SeqCst);
            assert!(older.acquire(big, || host).is_err());
            assert!(waiting.acquire(big, || host).is_err());
        }
        drop(running);
        // It would shut the starved request out, but it waited first.
        drop(older.acquire(big, || host).unwrap());
    }

    #[test]
    fn refusals_that_are_not_about_capacity_start_no_turn() {
        let (ledger, now) = shared_ledger();
        let mut pressured = healthy_host(16 * GIB, 10 * GIB);
        pressured.pressure = PressureLevel::Critical;
        let mut waiting = ledger
            .waiter()
            .with_options(caller(1, ResourceClass::Writer));
        assert_eq!(
            waiting.acquire(request(), || pressured).err(),
            Some(QueueReason::WaitHostPressure)
        );
        starve_for(
            &mut waiting,
            request(),
            pressured,
            &now,
            STARVATION_AFTER_MS,
        );
        // No capacity was ever denied to the level, so nothing is held for it.
        drop(waiting);
        drop(urgent(&ledger, healthy_host(16 * GIB, 10 * GIB)).unwrap());
    }
}
