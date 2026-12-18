//! NVIDIA CUDA inventory. Reservations are cooperative and do not isolate
//! devices from processes outside this daemon.

use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use crate::probe_child::ProbeChild;
use crate::state::GpuInventory;

const MAX_OUTPUT: u64 = 64 * 1024;
const QUERY_TIMEOUT: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(20);

pub struct NvidiaSmiInventory {
    executable: PathBuf,
    timeout: Duration,
    stopping: AtomicBool,
    queries: RwLock<()>,
}

impl NvidiaSmiInventory {
    pub fn new(executable: PathBuf) -> Self {
        Self {
            executable,
            timeout: QUERY_TIMEOUT,
            stopping: AtomicBool::new(false),
            queries: RwLock::new(()),
        }
    }

    fn query(&self) -> Option<String> {
        // Keep this guard until after ProbeChild has been dropped and reaped.
        let _query = self.queries.read().unwrap_or_else(|p| p.into_inner());
        if self.stopping.load(Ordering::Acquire) {
            return None;
        }

        let mut command = Command::new(&self.executable);
        command
            .args([
                "--query-gpu=uuid,mig.mode.current",
                "--format=csv,noheader,nounits",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = ProbeChild::spawn(&mut command).ok()?;
        let deadline = Instant::now() + self.timeout;
        let mut read_output = output_reader(child.take_stdout()?).ok()?;
        let mut output = None;
        let mut exited = false;
        while !self.stopping.load(Ordering::Acquire) && Instant::now() < deadline {
            if !exited && child.exited().ok()? {
                // A wrapper may have left a writer behind. Close the whole
                // group before draining the last bytes, even on success.
                if !child.finish().ok()?.success() {
                    return None;
                }
                exited = true;
            }
            if output.is_none() {
                if let Some(bytes) = read_output().ok()? {
                    if bytes.len() as u64 > MAX_OUTPUT {
                        return None;
                    }
                    output = Some(String::from_utf8(bytes).ok()?);
                }
            }
            // EOF alone is insufficient: the child can close stdout and hang.
            if exited && output.is_some() {
                return output;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            std::thread::sleep(POLL_INTERVAL.min(remaining));
        }
        None
    }
}

// Read at most one byte past the limit so an exact fit still requires EOF.
// A silent child or a descendant holding the pipe must not block cancellation.
#[cfg(unix)]
fn output_reader(stdout: ChildStdout) -> io::Result<impl FnMut() -> io::Result<Option<Vec<u8>>>> {
    use std::os::fd::AsRawFd;
    let fd = stdout.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut reader = stdout.take(MAX_OUTPUT + 1);
    let mut bytes = Vec::new();
    Ok(move || match reader.read_to_end(&mut bytes) {
        Ok(_) => Ok(Some(std::mem::take(&mut bytes))),
        Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(None),
        Err(e) => Err(e),
    })
}

#[cfg(not(unix))]
fn output_reader(stdout: ChildStdout) -> io::Result<impl FnMut() -> io::Result<Option<Vec<u8>>>> {
    use std::sync::mpsc::{sync_channel, TryRecvError};
    let (tx, rx) = sync_channel(1);
    std::thread::Builder::new().spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout.take(MAX_OUTPUT + 1).read_to_end(&mut bytes);
        let _ = tx.send(result.map(|_| bytes));
    })?;
    Ok(move || match rx.try_recv() {
        Ok(result) => result.map(Some),
        Err(TryRecvError::Empty) => Ok(None),
        Err(TryRecvError::Disconnected) => Err(io::ErrorKind::BrokenPipe.into()),
    })
}

fn valid_gpu_uuid(value: &str) -> bool {
    let Some(suffix) = value.strip_prefix("GPU-") else {
        return false;
    };
    uuid::Uuid::parse_str(suffix)
        .is_ok_and(|id| id.hyphenated().to_string() == suffix.to_ascii_lowercase())
}

impl GpuInventory for NvidiaSmiInventory {
    fn shutdown(&self) {
        self.stopping.store(true, Ordering::Release);
        // Readers are concurrent queries. Taking the write lock waits for
        // every in-flight child to be reaped, including one still spawning.
        drop(self.queries.write().unwrap_or_else(|p| p.into_inner()));
    }

    fn devices(&self) -> Option<Vec<String>> {
        let text = self.query()?;
        let mut devices = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for line in text.lines().filter(|line| !line.trim().is_empty()) {
            let (id, mode) = line.split_once(',')?;
            let id = id.trim();
            if !valid_gpu_uuid(id) {
                return None;
            }
            // UUID hex is case-insensitive. Use the same spelling for
            // inventory, the ledger, and CUDA_VISIBLE_DEVICES.
            let id = format!("GPU-{}", id[4..].to_ascii_lowercase());
            if !seen.insert(id.clone()) {
                return None;
            }
            match mode.trim() {
                "Disabled" | "N/A" | "[N/A]" => devices.push(id),
                // Physical GPU UUIDs do not identify individual MIG instances.
                "Enabled" => continue,
                _ => return None,
            }
        }
        Some(devices)
    }

    fn cuda_visible_device(&self, device_id: &str) -> Option<String> {
        valid_gpu_uuid(device_id).then(|| format!("GPU-{}", device_id[4..].to_ascii_lowercase()))
    }
}

/// Search only standard Linux locations, never a caller-controlled PATH.
pub fn system_inventory() -> Option<Arc<dyn GpuInventory>> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    inventory_from_paths(&[
        Path::new("/usr/bin/nvidia-smi"),
        Path::new("/usr/local/bin/nvidia-smi"),
        Path::new("/usr/local/nvidia/bin/nvidia-smi"),
        Path::new("/bin/nvidia-smi"),
    ])
}

fn inventory_from_paths(paths: &[&Path]) -> Option<Arc<dyn GpuInventory>> {
    paths
        .iter()
        .copied()
        .find(|path| path.is_file())
        .map(|path| Arc::new(NvidiaSmiInventory::new(path.to_path_buf())) as Arc<dyn GpuInventory>)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn fake_smi(body: &str) -> (tempfile::TempDir, NvidiaSmiInventory) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nvidia-smi");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        (dir, NvidiaSmiInventory::new(path))
    }

    fn assert_smi_reaped(dir: &tempfile::TempDir) {
        let pid: libc::pid_t = std::fs::read_to_string(dir.path().join("nvidia-smi.pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(pid > 1);
        // Signal zero also detects a dead child that is still a zombie.
        assert_eq!(
            unsafe { libc::kill(pid, 0) },
            -1,
            "probe {pid} still exists"
        );
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
    }

    #[test]
    fn fake_smi_reports_uuid_and_excludes_mig() {
        let (_dir, inventory) = fake_smi("[ \"$1\" = '--query-gpu=uuid,mig.mode.current' ] && [ \"$2\" = '--format=csv,noheader,nounits' ] || exit 1\nprintf '%s\\n' 'GPU-8932f937-d72c-4106-c12f-20bd9faed9f6, Disabled' 'GPU-11111111-1111-1111-1111-111111111111, Enabled'");
        assert_eq!(
            inventory.devices(),
            Some(vec!["GPU-8932f937-d72c-4106-c12f-20bd9faed9f6".to_string()])
        );
        assert_eq!(
            inventory.cuda_visible_device("GPU-8932f937-d72c-4106-c12f-20bd9faed9f6"),
            Some("GPU-8932f937-d72c-4106-c12f-20bd9faed9f6".into())
        );
        assert_eq!(inventory.cuda_visible_device("0,1"), None);
    }

    #[test]
    fn uuid_case_changes_do_not_make_reserved_gpu_available_again() {
        use term_contracts::ids::WorkloadId;
        use term_contracts::metrics::PressureLevel;
        use term_core::reservation::GpuReservationError;
        use term_core::{AdmissionConfig, AdmissionHost, AdmissionRequest, ReservationLedger};

        let (_upper_dir, upper) =
            fake_smi("printf '%s\\n' 'GPU-8932F937-D72C-4106-C12F-20BD9FAED9F6, Disabled'");
        let (_lower_dir, lower) =
            fake_smi("printf '%s\\n' 'GPU-8932f937-d72c-4106-c12f-20bd9faed9f6, Disabled'");
        let config = AdmissionConfig::from_defaults(
            &term_contracts::defaults::load_spec_defaults().unwrap(),
            8,
        );
        let ledger = ReservationLedger::new(config);
        let host = AdmissionHost {
            total_bytes: 16 << 30,
            available_bytes: Some(12 << 30),
            sample_age_ms: 0,
            reconciliation_required: false,
            pressure: PressureLevel::Normal,
        };
        let request = AdmissionRequest {
            reservation_bytes: 1 << 20,
            cpu_slots: 1,
        };
        let mut first_bindings = std::collections::HashMap::new();
        let first = ledger
            .try_admit_and_reserve_gpu(&host, WorkloadId::generate(), request, || {
                crate::orchestrator::bound_gpu_inventory(&upper, &mut first_bindings)
            })
            .unwrap();
        let mut second_bindings = std::collections::HashMap::new();
        let availability = ledger
            .gpu_availability(|| {
                crate::orchestrator::bound_gpu_inventory(&lower, &mut second_bindings)
            })
            .unwrap();
        assert_eq!(availability.available, 0);
        assert_eq!(
            first_bindings.get(&first.device_id).map(String::as_str),
            Some("GPU-8932f937-d72c-4106-c12f-20bd9faed9f6")
        );
        let mut third_bindings = std::collections::HashMap::new();
        assert_eq!(
            ledger.try_admit_and_reserve_gpu(&host, WorkloadId::generate(), request, || {
                crate::orchestrator::bound_gpu_inventory(&lower, &mut third_bindings)
            }),
            Err(GpuReservationError::InsufficientDevices)
        );
        assert!(ledger.release(&first.reservation.workload_id));
        let mut recovered_bindings = std::collections::HashMap::new();
        let recovered = ledger
            .try_admit_and_reserve_gpu(&host, WorkloadId::generate(), request, || {
                crate::orchestrator::bound_gpu_inventory(&lower, &mut recovered_bindings)
            })
            .unwrap();
        assert_eq!(recovered.device_id, first.device_id);
        assert_eq!(
            recovered_bindings.get(&recovered.device_id),
            first_bindings.get(&first.device_id)
        );
        assert!(ledger.release(&recovered.reservation.workload_id));

        let (_duplicate_dir, duplicate) = fake_smi("printf '%s\\n' 'GPU-8932F937-D72C-4106-C12F-20BD9FAED9F6, Disabled' 'GPU-8932f937-d72c-4106-c12f-20bd9faed9f6, Disabled'");
        assert_eq!(duplicate.devices(), None);
    }

    #[test]
    fn default_provider_selection_uses_only_the_supplied_executable_paths() {
        let (dir, warm_up) =
            fake_smi("printf '%s\\n' 'GPU-8932f937-d72c-4106-c12f-20bd9faed9f6, Disabled'");
        assert!(warm_up.devices().is_some());
        let missing = dir.path().join("missing");
        assert!(inventory_from_paths(&[&missing]).is_none());
        let executable = dir.path().join("nvidia-smi");
        let provider = inventory_from_paths(&[&missing, &executable]).unwrap();
        assert_eq!(
            provider.devices(),
            Some(vec!["GPU-8932f937-d72c-4106-c12f-20bd9faed9f6".into()])
        );
    }

    #[test]
    fn real_nvidia_smi_inventory_is_used_when_driver_and_gpu_are_available() {
        let skip = |reason: &str| {
            assert!(
                std::env::var_os("IYAGI_REQUIRE_GPU").is_none(),
                "{reason}; IYAGI_REQUIRE_GPU=1"
            );
            eprintln!("SKIP real NVIDIA inventory: {reason}");
        };
        let Some(inventory) = system_inventory() else {
            skip("no nvidia-smi executable in the standard Linux locations");
            return;
        };
        let Some(devices) = inventory.devices() else {
            skip("nvidia-smi did not return a usable inventory");
            return;
        };
        if devices.is_empty() {
            skip("the NVIDIA driver reports no GPUs");
            return;
        }
        for device in devices {
            assert!(valid_gpu_uuid(&device), "invalid driver UUID: {device}");
            assert_eq!(
                inventory.cuda_visible_device(&device).as_deref(),
                Some(device.as_str())
            );
        }
    }

    #[test]
    fn fake_smi_empty_failure_and_invalid_output_are_distinct() {
        let (_dir, empty) = fake_smi("exit 0");
        assert_eq!(empty.devices(), Some(vec![]));
        let (_dir, failure) = fake_smi("exit 9");
        assert_eq!(failure.devices(), None);
        let (_dir, invalid) = fake_smi("printf '%s\\n' 'GPU-not-a-uuid, Disabled'");
        assert_eq!(invalid.devices(), None);
        let (_dir, unknown_mig) =
            fake_smi("printf '%s\\n' 'GPU-8932f937-d72c-4106-c12f-20bd9faed9f6, unknown'");
        assert_eq!(unknown_mig.devices(), None);
    }

    #[test]
    fn output_limit_accepts_exact_fit_and_rejects_a_single_extra_byte() {
        let (_dir, exact) = fake_smi(&format!("printf '%{MAX_OUTPUT}s' ''"));
        assert_eq!(exact.query().unwrap().len() as u64, MAX_OUTPUT);
        let (_dir, oversized) = fake_smi(&format!("printf '%{}s' ''", MAX_OUTPUT + 1));
        assert_eq!(oversized.devices(), None);
    }

    #[test]
    fn oversized_live_smi_is_reaped_before_timeout() {
        let (dir, mut inventory) = fake_smi(&format!(
            r#"trap '' TERM
echo $$ > "$0.pid"
printf '%{}s' ''
exec /bin/sleep 20"#,
            MAX_OUTPUT + 1
        ));
        inventory.timeout = Duration::from_secs(10);
        let started = Instant::now();
        assert_eq!(inventory.devices(), None);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_smi_reaped(&dir);
    }

    #[test]
    fn signalled_smi_is_reaped_and_its_valid_output_is_discarded() {
        let (dir, inventory) = fake_smi(
            r#"echo $$ > "$0.pid"
echo 'GPU-8932f937-d72c-4106-c12f-20bd9faed9f6, Disabled'
kill -TERM $$"#,
        );
        assert_eq!(inventory.devices(), None);
        assert_smi_reaped(&dir);
    }

    #[test]
    fn hung_smi_is_terminated_even_after_closing_stdout() {
        let (dir, inventory) = fake_smi(
            r#"trap '' TERM
echo $$ > "$0.pid"
exec 1>&-
exec /bin/sleep 10"#,
        );
        let started = Instant::now();
        assert_eq!(inventory.devices(), None);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_smi_reaped(&dir);
    }

    #[test]
    fn shutdown_prevents_late_queries_from_spawning() {
        let (dir, inventory) = fake_smi(r#"echo $$ > "$0.pid""#);
        inventory.shutdown();
        assert_eq!(inventory.devices(), None);
        assert!(!dir.path().join("nvidia-smi.pid").exists());
    }
}
