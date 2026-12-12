//! Reservation ledger: admission decision + reservation in one critical
//! section (spec `03-resources.md` §3 step 9: "reservation을 같은 scheduler
//! critical section 안에서 할당하고 STARTING으로 변경").
//!
//! STARTING counts as active, so a reserved workload is visible to every
//! later admission pass immediately. The [`ReservationGuard`] is plain info:
//! dropping it does NOT release — the daemon owns the lifecycle and calls
//! [`ReservationLedger::release`] explicitly (exit, cancel, interrupt).

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, MutexGuard};

use term_contracts::ids::WorkloadId;
use term_contracts::snapshot::QueueReason;

use crate::admission::{ActiveWorkload, AdmissionConfig, AdmissionHost, AdmissionRequest};
use crate::error::CoreError;

/// Live reservations for the active (STARTING/RUNNING/STOPPING/DRAINING)
/// managed set. All methods take `&self`; the state hides behind one mutex.
pub struct ReservationLedger {
    config: AdmissionConfig,
    state: Mutex<LedgerState>,
}

#[derive(Default)]
struct LedgerState {
    slots: HashMap<WorkloadId, ReservedSlot>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReservedSlot {
    reservation_bytes: u64,
    cpu_slots: u32,
    gpu_device: Option<String>,
    disk: Option<DiskReservation>,
    /// Last observed resident estimate `M_i`; `None` until first sample.
    resident_bytes: Option<u64>,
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
        .filter(|reservation| reservation.mount == disk.mount)
        .fold(0u64, |sum, reservation| {
            sum.saturating_add(reservation.bytes)
        });
    disk.free_bytes
        .saturating_sub(disk.floor_bytes)
        .saturating_sub(committed)
}

impl ReservationLedger {
    pub fn new(config: AdmissionConfig) -> Self {
        Self {
            config,
            state: Mutex::new(LedgerState::default()),
        }
    }

    pub fn config(&self) -> &AdmissionConfig {
        &self.config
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
        let mut state = self.lock();
        if state.slots.contains_key(&workload_id) {
            return Err(CoreError::DuplicateReservation { workload_id });
        }
        let host = revalidate().ok_or(CoreError::AdmissionDenied {
            reason: QueueReason::WaitTelemetry,
        })?;
        let active: Vec<ActiveWorkload> = state
            .slots
            .values()
            .map(|slot| ActiveWorkload {
                reservation_bytes: slot.reservation_bytes,
                resident_bytes: slot.resident_bytes,
                cpu_slots: slot.cpu_slots,
            })
            .collect();
        let input = host.into_input(active, request);
        match self.config.decide(&input) {
            QueueReason::Admit => {
                let guard = ReservationGuard {
                    reservation_bytes: input.request.reservation_bytes,
                    cpu_slots: input.request.cpu_slots,
                    workload_id: workload_id.clone(),
                };
                state.slots.insert(
                    workload_id,
                    ReservedSlot {
                        reservation_bytes: guard.reservation_bytes,
                        cpu_slots: guard.cpu_slots,
                        gpu_device: None,
                        disk: None,
                        resident_bytes: None,
                    },
                );
                Ok(guard)
            }
            reason => Err(CoreError::AdmissionDenied { reason }),
        }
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
        let active = state
            .slots
            .values()
            .map(|slot| ActiveWorkload {
                reservation_bytes: slot.reservation_bytes,
                resident_bytes: slot.resident_bytes,
                cpu_slots: slot.cpu_slots,
            })
            .collect();
        let input = host.into_input(active, request);
        let reason = self.config.decide(&input);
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
        let reason = self.config.decide(&fresh_input);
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
                reservation_bytes: reservation.reservation_bytes,
                cpu_slots: reservation.cpu_slots,
                gpu_device: Some(device_id.clone()),
                disk: None,
                resident_bytes: None,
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
        let active = state
            .slots
            .values()
            .map(|slot| ActiveWorkload {
                reservation_bytes: slot.reservation_bytes,
                resident_bytes: slot.resident_bytes,
                cpu_slots: slot.cpu_slots,
            })
            .collect();
        let input = host.into_input(active, request);
        let reason = self.config.decide(&input);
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
        let reason = self.config.decide(&fresh_input);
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
                reservation_bytes: reservation.reservation_bytes,
                cpu_slots: reservation.cpu_slots,
                gpu_device: gpu_device.clone(),
                disk: Some(disk.clone()),
                resident_bytes: None,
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
                reservation_bytes,
                cpu_slots,
                gpu_device: None,
                disk: None,
                resident_bytes: None,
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
        self.lock().slots.remove(workload_id).is_some()
    }

    /// Update the last observed resident estimate `M_i` for a live
    /// reservation (spec `03-resources.md` §3: unknown/stale → `None` → the
    /// whole reservation stays pending in `P`). Returns `false` for an
    /// unknown workload id.
    pub fn update_resident(&self, workload_id: &WorkloadId, resident_bytes: Option<u64>) -> bool {
        let mut state = self.lock();
        match state.slots.get_mut(workload_id) {
            Some(slot) => {
                slot.resident_bytes = resident_bytes;
                true
            }
            None => false,
        }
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
        self.lock().slots.len()
    }

    /// Active set exactly as admission math sees it (order unspecified).
    pub fn active_workloads(&self) -> Vec<ActiveWorkload> {
        self.lock()
            .slots
            .values()
            .map(|slot| ActiveWorkload {
                reservation_bytes: slot.reservation_bytes,
                resident_bytes: slot.resident_bytes,
                cpu_slots: slot.cpu_slots,
            })
            .collect()
    }

    /// Live reservations with ids, for snapshots/UI.
    pub fn reservations(&self) -> Vec<(WorkloadId, ActiveWorkload)> {
        self.lock()
            .slots
            .iter()
            .map(|(id, slot)| {
                (
                    id.clone(),
                    ActiveWorkload {
                        reservation_bytes: slot.reservation_bytes,
                        resident_bytes: slot.resident_bytes,
                        cpu_slots: slot.cpu_slots,
                    },
                )
            })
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
    fn admit_reserves_counts_and_reports_guard_info() {
        let ledger = ReservationLedger::new(config(8));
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
        assert_eq!(
            ledger.try_admit_and_reserve_disk(
                &host,
                id(2),
                request(),
                2 * GIB,
                || Some(disk.clone()),
                None::<fn() -> Option<Vec<String>>>
            ),
            Err(DiskPlacementError::InsufficientDisk)
        );
        assert_eq!(ledger.active_count(), 1);
        assert!(ledger.release(&id(1)));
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
        let ledger = ReservationLedger::new(config(8));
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
}
