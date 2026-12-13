//! Per-call heap counters. Allocator callbacks only touch atomics. They
//! never acquire the ledger lock or extend a lease's lifetime.
use super::*;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::time::{Duration, Instant};

pub const COLD_CALL_BYTES: u64 = 32 << 20;

#[derive(Debug, Default)]
pub struct HeapCounters {
    current: AtomicU64,
    peak: AtomicU64,
    invalid: AtomicBool,
}

impl HeapCounters {
    pub fn allocated(&self, bytes: usize) {
        let bytes = bytes as u64;
        let before = self.current.fetch_add(bytes, Relaxed);
        if let Some(current) = before.checked_add(bytes) {
            self.peak.fetch_max(current, Relaxed);
        } else {
            self.invalidate();
        }
    }

    pub fn freed(&self, bytes: usize) {
        if self.current.fetch_sub(bytes as u64, Relaxed) < bytes as u64 {
            self.invalidate();
        }
    }

    pub fn invalidate(&self) {
        self.invalid.store(true, Relaxed);
    }

    pub fn bytes(&self) -> Option<(u64, u64)> {
        let current = self.current.load(Relaxed);
        let peak = self.peak.load(Relaxed).max(current);
        (!self.invalid.load(Relaxed)).then_some((current, peak))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HeapUsage {
    /// Live and high-water requested Rust allocation sizes for this call.
    pub current_bytes: Option<u64>,
    pub peak_bytes: Option<u64>,
    /// Process-wide observations. Never add them across calls.
    pub process_rss_bytes: Option<u64>,
    pub peak_process_rss_bytes: Option<u64>,
    pub resident_credit: Option<u64>,
    pub fallback: bool,
}

#[derive(Debug)]
pub(super) struct HeapMeter {
    counters: Arc<HeapCounters>,
    baseline: Option<u64>,
    rss: Option<(Instant, u64)>,
    peak_rss: Option<u64>,
    overlap: bool,
    failed: bool,
}

impl HeapMeter {
    pub(super) fn observe(&mut self, rss: Option<u64>) {
        self.rss = rss.filter(|bytes| *bytes > 0).map(|bytes| {
            self.peak_rss = Some(bytes.max(self.peak_rss.unwrap_or_default()));
            (Instant::now(), bytes)
        });
        self.failed |= self.rss.is_none();
    }

    pub(super) fn snapshot(&self) -> HeapUsage {
        let allocation = self.counters.bytes();
        let rss = self
            .rss
            .filter(|(at, _)| at.elapsed() <= Duration::from_secs(3))
            .map(|(_, bytes)| bytes);
        let fallback = self.failed || rss.is_none() || allocation.is_none();
        let current = allocation.map(|pair| pair.0);
        let credit = if fallback || self.overlap {
            None
        } else {
            self.baseline
                .zip(rss)
                .zip(current)
                .map(|((start, now), live)| now.saturating_sub(start).min(live))
        };
        HeapUsage {
            current_bytes: current,
            peak_bytes: allocation.map(|pair| pair.1),
            process_rss_bytes: rss,
            peak_process_rss_bytes: self.peak_rss,
            resident_credit: credit,
            fallback,
        }
    }
}

impl ReservationLedger {
    /// Read RSS once per telemetry tick, outside the ledger lock.
    pub fn sample_call_rss(&self, read: impl FnOnce() -> Option<u64>) {
        if !self
            .lock()
            .resources
            .live
            .values()
            .any(|live| live.meter.heap.is_some())
        {
            return;
        }
        let rss = read();
        for live in self.lock().resources.live.values_mut() {
            if let Some(heap) = &mut live.meter.heap {
                heap.observe(rss);
            }
        }
    }
}

impl ResourceLease {
    pub fn track_heap(&self, counters: Arc<HeapCounters>, rss: Option<u64>) {
        let mut state = self.ledger.lock();
        let mut overlap = false;
        for live in state.resources.live.values_mut() {
            if let Some(heap) = &mut live.meter.heap {
                heap.overlap = true;
                overlap = true;
            }
        }
        let mut heap = HeapMeter {
            counters,
            baseline: rss,
            rss: None,
            peak_rss: None,
            overlap,
            failed: false,
        };
        heap.observe(rss);
        if let Some(live) = state.resources.live.get_mut(&self.id) {
            live.meter.heap = Some(heap);
        }
    }

    pub fn observe_rss(&self, rss: Option<u64>) {
        self.with_meter(|meter| {
            if let Some(heap) = &mut meter.heap {
                heap.observe(rss);
            }
        });
    }
}
