//! Conservative observation of a reserved PTY session and descendants seen
//! while an identity-verified ancestor is still observable. Sampling is not
//! OS-enforced containment: short-lived unobserved forks may still escape.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use term_contracts::ids::{ProcessIdentity, WorkloadId};

#[cfg(unix)]
pub(crate) fn is_session_leader(identity: &ProcessIdentity) -> bool {
    let Ok(pid) = i32::try_from(identity.pid) else {
        return false;
    };
    pid > 0 && unsafe { libc::getsid(pid) } == pid
}

#[cfg(not(unix))]
pub(crate) fn is_session_leader(_identity: &ProcessIdentity) -> bool {
    false
}

/// `None` is uncertainty, never evidence that a session is empty.
#[cfg(unix)]
pub(crate) fn live_session_members(root: &ProcessIdentity) -> Option<usize> {
    if term_platform::identity::boot_id() != root.boot_id {
        return Some(0);
    }
    let snapshot = term_platform::native_proc::snapshot(Duration::ZERO)?;
    session_members_in_snapshot(root, &snapshot)
}

#[cfg(unix)]
fn session_members_in_snapshot(
    root: &ProcessIdentity,
    snapshot: &term_platform::native_proc::Snapshot,
) -> Option<usize> {
    let session = i32::try_from(root.pid).ok().filter(|pid| *pid > 0)?;
    let mut count = 0usize;
    for entry in snapshot.entries() {
        let pid = i32::try_from(entry.pid).ok()?;
        let sid = unsafe { libc::getsid(pid) };
        if sid < 0 {
            if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                continue;
            }
            return None;
        }
        if sid == session {
            #[cfg(target_os = "macos")]
            match term_platform::identity::process_identity_checked(entry.pid) {
                Ok(Some(_)) => count += 1,
                Ok(None) => {}
                Err(_) => return None,
            }
            #[cfg(not(target_os = "macos"))]
            {
                if term_platform::identity::process_identity(entry.pid).is_some() {
                    count += 1;
                } else {
                    // Distinguish a Linux zombie from an unreadable live PID.
                    let stat = std::fs::read_to_string(format!("/proc/{}/stat", entry.pid)).ok()?;
                    let state = stat.rsplit_once(')')?.1.split_whitespace().next()?;
                    if !matches!(state, "Z" | "X" | "x") {
                        return None;
                    }
                }
            }
        }
    }
    Some(count)
}

#[cfg(not(unix))]
pub(crate) fn live_session_members(_root: &ProcessIdentity) -> Option<usize> {
    None
}

struct TrackerState {
    observed: BTreeMap<u32, ProcessIdentity>,
    persisted: Vec<ProcessIdentity>,
}

#[cfg(all(unix, target_os = "macos"))]
fn may_be_alive_unverified(pid: u32) -> bool {
    !matches!(
        term_platform::identity::process_identity_checked(pid),
        Ok(None)
    )
}

#[cfg(all(unix, not(target_os = "macos")))]
fn may_be_alive_unverified(pid: u32) -> bool {
    if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        return !stat
            .rsplit_once(')')
            .and_then(|(_, tail)| tail.split_whitespace().next())
            .is_some_and(|state| matches!(state, "Z" | "X" | "x"));
    }
    let Ok(pid) = i32::try_from(pid) else {
        return true;
    };
    if unsafe { libc::kill(pid, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

/// This is advisory process-tree observation, not a containment boundary.
pub(crate) struct ReservedSessionWatch {
    root: ProcessIdentity,
    workload_id: WorkloadId,
    storage: Arc<term_storage::Storage>,
    tracked: Mutex<TrackerState>,
    cache: Mutex<Option<(Instant, Option<usize>)>>,
    observer_failed: AtomicBool,
}

pub(crate) struct UnknownReservedSession;
impl term_pty::actor::DescendantWatch for UnknownReservedSession {
    fn try_owned_alive(&self) -> Option<usize> {
        Some(1)
    }
}

impl ReservedSessionWatch {
    pub(crate) fn new(
        root: ProcessIdentity,
        workload_id: WorkloadId,
        storage: Arc<term_storage::Storage>,
    ) -> Arc<Self> {
        let watcher = Arc::new(Self {
            root,
            workload_id,
            storage,
            tracked: Mutex::new(TrackerState {
                observed: BTreeMap::new(),
                persisted: Vec::new(),
            }),
            cache: Mutex::new(None),
            observer_failed: AtomicBool::new(false),
        });
        let weak = Arc::downgrade(&watcher);
        if std::thread::Builder::new()
            .name("reserved-descendants".into())
            .spawn(move || {
                while let Some(watcher) = weak.upgrade() {
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| watcher.refresh()))
                        .is_err()
                    {
                        watcher.observer_failed.store(true, Ordering::Release);
                        return;
                    }
                    drop(watcher);
                    std::thread::sleep(Duration::from_millis(500));
                }
            })
            .is_err()
        {
            watcher.observer_failed.store(true, Ordering::Release);
        }
        watcher
    }

    /// Verify all anchors against both inventory and native process identity.
    /// Persist observed members before they can count as releasable, including
    /// same-session children that could detach after a daemon restart.
    #[cfg(unix)]
    pub(crate) fn refresh(&self) -> Option<usize> {
        if self.observer_failed.load(Ordering::Acquire) {
            return None;
        }
        if term_platform::identity::boot_id() != self.root.boot_id {
            return Some(0);
        }
        let mut tracked = self.tracked.lock().unwrap_or_else(|p| p.into_inner());
        let snapshot = term_platform::native_proc::snapshot(Duration::from_millis(250))?;
        let mut anchors = vec![self.root.clone()];
        anchors.extend(tracked.observed.values().cloned());
        let mut observed = BTreeMap::new();
        let mut walked = std::collections::HashSet::new();
        let mut unknown = false;
        for anchor in anchors {
            let current = term_platform::identity::process_identity(anchor.pid);
            if !current.as_ref().is_some_and(|id| id.same_process(&anchor)) {
                if current.is_none() && may_be_alive_unverified(anchor.pid) {
                    unknown = true;
                }
                continue;
            }
            if !snapshot.is_alive(&anchor) {
                unknown = true;
                continue;
            }
            if walked.contains(&anchor.pid) {
                continue;
            }
            for pid in snapshot.descendants(anchor.pid) {
                if !walked.insert(pid) {
                    continue;
                }
                if pid == self.root.pid {
                    continue;
                }
                let Some(snapshot_id) = snapshot.identity(pid) else {
                    unknown = true;
                    continue;
                };
                match term_platform::identity::process_identity(pid) {
                    Some(current) if current.same_process(&snapshot_id) => {
                        observed.insert(pid, current);
                    }
                    None if may_be_alive_unverified(pid) => {
                        unknown = true;
                    }
                    _ => {}
                }
            }
            if anchor.pid != self.root.pid {
                observed.insert(anchor.pid, anchor);
            }
        }
        let mut escaped = Vec::new();
        for identity in observed.values() {
            let Ok(pid) = i32::try_from(identity.pid) else {
                unknown = true;
                continue;
            };
            let sid = unsafe { libc::getsid(pid) };
            if sid < 0 {
                unknown = true;
            } else if sid != self.root.pid as i32 {
                escaped.push(identity.clone());
            }
        }
        let durable: Vec<_> = observed.values().cloned().collect();
        if !unknown && durable != tracked.persisted {
            if self
                .storage
                .set_reserved_descendants(&self.workload_id, durable.clone())
                .is_err()
            {
                unknown = true;
            } else {
                tracked.persisted = durable;
            }
        }
        if unknown {
            // A transiently unreadable anchor must remain available for a
            // later identity recheck; do not erase durable evidence either.
            for (pid, identity) in &tracked.observed {
                observed.entry(*pid).or_insert_with(|| identity.clone());
            }
        }
        tracked.observed = observed;
        let in_session = session_members_in_snapshot(&self.root, &snapshot)?;
        if unknown {
            None
        } else {
            Some(in_session.saturating_add(escaped.len()))
        }
    }

    #[cfg(not(unix))]
    pub(crate) fn refresh(&self) -> Option<usize> {
        None
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.refresh() == Some(0)
    }
}

impl term_pty::actor::DescendantWatch for ReservedSessionWatch {
    fn try_owned_alive(&self) -> Option<usize> {
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, value)) = *cache {
            if at.elapsed() < Duration::from_secs(1) {
                return Some(value.unwrap_or(1));
            }
        }
        let value = self.refresh();
        *cache = Some((Instant::now(), value));
        // The actor's final teardown maps unknown to zero, so preserve a
        // conservative nonzero count even on cancellation.
        Some(value.unwrap_or(1))
    }
}
