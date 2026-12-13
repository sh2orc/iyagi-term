//! Attribute Rust allocations to a synchronous call or a single Future poll.
//! A bounded side table preserves System's layout and tracks a block until
//! free, even if it moves to another thread or outlives its reservation.
use std::sync::Arc;
use term_core::reservation::HeapCounters;

pub(crate) fn rss() -> Option<u64> {
    read_rss(|| {
        term_platform::native_proc::pid_usage(std::process::id()).map(|usage| usage.resident_bytes)
    })
}

// Keep unwind handling outside allocator callbacks and ledger locks.
pub(crate) fn read_rss(read: impl FnOnce() -> Option<u64> + std::panic::UnwindSafe) -> Option<u64> {
    std::panic::catch_unwind(read)
        .ok()
        .flatten()
        .filter(|bytes| *bytes > 0)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn scope<T>(heap: &Arc<HeapCounters>, f: impl FnOnce() -> T) -> T {
    heap.invalidate();
    f()
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) use supported::scope;

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod supported {
    use super::*;
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;
    use std::ptr;
    use std::sync::atomic::{
        AtomicPtr, AtomicUsize,
        Ordering::{Acquire, Relaxed, Release},
    };

    // Const, destructor-free TLS. Allocator callbacks must not initialize
    // allocating TLS, lock a mutex, log, panic or call the OS sampler.
    thread_local! {
        static CURRENT: Cell<*const Arc<HeapCounters>> = const { Cell::new(ptr::null()) };
    }

    pub(crate) fn scope<T>(heap: &Arc<HeapCounters>, f: impl FnOnce() -> T) -> T {
        struct Reset<'a>(&'a Cell<*const Arc<HeapCounters>>, *const Arc<HeapCounters>);
        impl Drop for Reset<'_> {
            fn drop(&mut self) {
                self.0.set(self.1);
            }
        }
        CURRENT.with(|slot| {
            let _reset = Reset(slot, slot.replace(ptr::from_ref(heap)));
            f()
        })
    }

    fn current() -> Option<Arc<HeapCounters>> {
        CURRENT
            .try_with(|slot| {
                // SAFETY: scope borrows the Arc through this synchronous
                // invocation and restores the previous pointer on unwind.
                unsafe { slot.get().as_ref() }.cloned()
            })
            .ok()
            .flatten()
    }

    struct Entry {
        address: AtomicUsize,
        owner: AtomicPtr<HeapCounters>,
    }
    const SIZE: usize = 1 << 17;
    const PROBES: usize = 16;
    static TABLE: [Entry; SIZE] = [const {
        Entry {
            address: AtomicUsize::new(0),
            owner: AtomicPtr::new(ptr::null_mut()),
        }
    }; SIZE];
    // Avoid a table walk for unrelated frees. The index uses the same
    // hash as the probe sequence, including when a collision spills over.
    static POPULATION: [AtomicUsize; 4096] = [const { AtomicUsize::new(0) }; 4096];

    fn hash(address: usize) -> usize {
        ((address as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15) >> (64 - SIZE.ilog2())) as usize
    }

    fn insert(address: usize, owner: Arc<HeapCounters>) {
        let first = hash(address);
        for offset in 0..PROBES {
            let slot = &TABLE[(first + offset) & (SIZE - 1)];
            if slot
                .address
                .compare_exchange(0, address, Acquire, Relaxed)
                .is_ok()
            {
                slot.owner.store(Arc::into_raw(owner).cast_mut(), Release);
                POPULATION[first % POPULATION.len()].fetch_add(1, Relaxed);
                return;
            }
        }
        // Never fail or block an allocation on telemetry exhaustion.
        owner.invalidate();
    }

    fn remove(address: usize) -> Option<Arc<HeapCounters>> {
        let first = hash(address);
        let count = &POPULATION[first % POPULATION.len()];
        if count.load(Relaxed) == 0 {
            return None;
        }
        for offset in 0..PROBES {
            let slot = &TABLE[(first + offset) & (SIZE - 1)];
            if slot.address.load(Relaxed) == address
                && slot
                    .address
                    .compare_exchange(address, usize::MAX, Acquire, Relaxed)
                    .is_ok()
            {
                let owner = slot.owner.swap(ptr::null_mut(), Acquire);
                slot.address.store(0, Release);
                count.fetch_sub(1, Relaxed);
                // SAFETY: only the unique owner of this live allocation
                // can free/realloc it. The System block is still live and
                // cannot have been reused. Each insert transfers one Arc.
                if !owner.is_null() {
                    return Some(unsafe { Arc::from_raw(owner) });
                }
                return None;
            }
        }
        None
    }

    fn account(block: *mut u8, bytes: usize) {
        if !block.is_null() {
            if let Some(owner) = current() {
                owner.allocated(bytes);
                insert(block.addr(), owner);
            }
        }
    }

    struct TrackedSystem;

    #[global_allocator]
    static ALLOCATOR: TrackedSystem = TrackedSystem;

    // SAFETY: System always receives the caller's original pointer, layout
    // and new size. No pointer arithmetic or instrumentation in user blocks.
    unsafe impl GlobalAlloc for TrackedSystem {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let block = unsafe { System.alloc(layout) };
            account(block, layout.size());
            block
        }
        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            let block = unsafe { System.alloc_zeroed(layout) };
            account(block, layout.size());
            block
        }
        unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
            if let Some(owner) = remove(block.addr()) {
                owner.freed(layout.size());
            }
            unsafe { System.dealloc(block, layout) };
        }
        unsafe fn realloc(&self, block: *mut u8, layout: Layout, size: usize) -> *mut u8 {
            // Detach before System can reuse the old address. A failed
            // realloc leaves both the block and the charge intact.
            let old = block.addr();
            let owner = remove(old);
            let next = unsafe { System.realloc(block, layout, size) };
            if let Some(owner) = owner {
                if next.is_null() {
                    insert(old, owner);
                } else {
                    if size > layout.size() {
                        owner.allocated(size - layout.size());
                    } else {
                        owner.freed(layout.size() - size);
                    }
                    insert(next.addr(), owner);
                }
            } else {
                account(next, size);
            }
            next
        }
    }

    #[test]
    fn realloc_nested_poll_and_cross_thread_free_keep_the_original_owner() {
        let a = Arc::new(HeapCounters::default());
        let b = Arc::new(HeapCounters::default());
        let block = scope(&a, || {
            let mut block = vec![0_u8; 4096];
            scope(&b, || {
                block.reserve_exact(4096);
                let inner = vec![7_u8; 1024];
                std::hint::black_box(&inner);
                assert_eq!(b.bytes(), Some((1024, 1024)));
            });
            block
        });
        assert_eq!(a.bytes(), Some((8192, 8192)));
        assert_eq!(b.bytes(), Some((0, 1024)));
        std::thread::spawn(move || drop(block)).join().unwrap();
        assert_eq!(a.bytes(), Some((0, 8192)));
    }

    #[test]
    fn live_blocks_do_not_move_between_parallel_calls() {
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|threads| {
            for index in 1..=4 {
                let barrier = &barrier;
                threads.spawn(move || {
                    let heap = Arc::new(HeapCounters::default());
                    let bytes = 1024 * index;
                    let data = scope(&heap, || vec![0u8; bytes]);
                    barrier.wait();
                    let live = heap.bytes();
                    drop(data);
                    assert_eq!(live, Some((bytes as u64, bytes as u64)));
                    assert_eq!(heap.bytes(), Some((0, bytes as u64)));
                });
            }
        });
    }

    #[test]
    fn unwinding_restores_the_previous_allocation_scope() {
        let heap = Arc::new(HeapCounters::default());
        assert!(std::panic::catch_unwind(|| scope(&heap, || panic!("worker failure"))).is_err());
        assert!(current().is_none());
    }
}
