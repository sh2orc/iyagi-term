use super::*;
use iyagi_termd_lib::{
    agent_runtime::AdapterEvent,
    exec::{gated::GateConfig, ExecSupervisor},
};
use term_contracts::{metrics::PressureLevel, snapshot::QueueReason};
use term_core::{AdmissionConfig, AdmissionHost, AdmissionRequest};

fn previous_exec() -> (Rig, ExecRecord) {
    let instant = Instant::now();
    let rig = Rig::with_clock(
        false,
        &["status", "--porcelain"],
        true,
        Some(Arc::new(move || instant)),
    );
    let (mut exec, body) = prepared_exec(&rig);
    exec.launch_manifest_ref = rig
        .service
        .exec_persistence()
        .prepare(exec.clone(), &body)
        .unwrap();
    (rig, exec)
}
fn restarted(rig: &Rig) -> Arc<MissionService> {
    Arc::new(MissionService::new(
        rig.storage.clone(),
        ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions")),
    ))
}
fn host() -> AdmissionHost {
    AdmissionHost {
        total_bytes: 16 << 30,
        available_bytes: Some(14 << 30),
        sample_age_ms: 0,
        reconciliation_required: false,
        pressure: PressureLevel::Normal,
    }
}
fn supervisor(rig: &Rig, service: &Arc<MissionService>) -> ExecSupervisor {
    ExecSupervisor::persistent(
        AdmissionConfig {
            logical_cpus: 8,
            managed_concurrency: 1,
            telemetry_stale_ms: 3000,
            host_reserve_min_bytes: 2 << 30,
            host_reserve_percent: 15,
            managed_budget_percent: 50,
        },
        service.exec_persistence(),
        host(),
        GateConfig {
            helper_program: env!("CARGO_BIN_EXE_iyagi-termd").into(),
            directory: rig.dir.path().join("gates"),
            platform: Arc::from(term_platform::group::select_backend()),
            // 게이트 핸드셰이크 기한: 병렬 시험 폭풍에서 helper 기동이 밀려도
            // 실패가 아니라 느림으로만 보이게 넉넉히 잡는다.
            timeout: Duration::from_secs(15),
        },
    )
}
fn denial(supervisor: &ExecSupervisor, reason: QueueReason) {
    let result = supervisor.ledger().try_admit_and_reserve(
        &host(),
        &Id::generate(),
        AdmissionRequest {
            reservation_bytes: 1,
            cpu_slots: 1,
        },
    );
    assert!(
        matches!(result, Err(iyagi_termd_lib::exec::ExecError::AdmissionDenied { reason: actual }) if actual == reason)
    );
}
fn exit(rig: &Rig, mut exec: ExecRecord) -> ExecRecord {
    exec.state = ExecState::Exited;
    exec.ended_at = Some(term_storage::time::now_iso8601());
    rig.service.exec_persistence().update(exec.clone()).unwrap();
    exec
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
struct NativeChild(std::process::Child, Option<std::process::Child>);
#[cfg(any(target_os = "linux", target_os = "macos"))]
impl Drop for NativeChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        if let Some(guardian) = &mut self.1 {
            let _ = guardian.kill();
            let _ = guardian.wait();
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn previous_native_exec() -> Option<(Rig, ExecRecord, NativeChild)> {
    native_exec_started_at(None)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn native_exec_started_at(started: Option<String>) -> Option<(Rig, ExecRecord, NativeChild)> {
    native_exec_started_with(started, "/bin/sleep", &["60"])
}

/// A `Spawned` record of an earlier daemon whose root is `program args`.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn native_exec_started_with(
    started: Option<String>,
    program: &str,
    args: &[&str],
) -> Option<(Rig, ExecRecord, NativeChild)> {
    use term_contracts::{
        ids::{SessionId, WorkloadId},
        workload::{GroupKind, WorkloadDescriptor},
    };
    let platform = term_platform::group::select_backend();
    if cfg!(target_os = "linux")
        && platform.capabilities().memory_limit_kind.support
            != term_contracts::snapshot::LimitSupport::Supported
    {
        assert_ne!(
            std::env::var("IYAGI_CGROUP_REQUIRE_DELEGATION").as_deref(),
            Ok("1")
        );
        return None;
    }
    let at = Instant::now();
    let rig = Rig::with_clock(
        false,
        &["status", "--porcelain"],
        true,
        Some(Arc::new(move || at)),
    );
    let mut binding: Binding =
        serde_json::from_value(rig.storage.mission_bindings().unwrap().remove(0)).unwrap();
    binding.program = program.into();
    rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id":Id::generate(),"expected_revision":binding.revision,"binding":binding}),
    );
    let (mut exec, body) = prepared_exec(&rig);
    let mut manifest: Value = serde_json::from_slice(&body).unwrap();
    manifest["argv"] = json!(args);
    let body = serde_json::to_vec(&manifest).unwrap();
    exec.launch_manifest_ref.sha256 = format!("{:x}", Sha256::digest(&body));
    exec.launch_manifest_ref.bytes =
        term_contracts::ids::U64String::new(body.len() as u64).unwrap();
    exec.launch_manifest_ref = rig
        .service
        .exec_persistence()
        .prepare(exec.clone(), &body)
        .unwrap();
    let descriptor = WorkloadDescriptor {
        workload_id: WorkloadId::parse(exec.id.as_str()).unwrap(),
        session_id: SessionId::generate(),
        cwd: manifest["cwd"].as_str().unwrap().into(),
        program: program.into(),
        argv: args.iter().map(|arg| arg.to_string()).collect(),
        env_overrides: Default::default(),
        cols: 80,
        rows: 24,
        policy: exec.resource_policy.clone(),
    };
    #[cfg(target_os = "linux")]
    let (group, guardian) = (platform.create_group(&descriptor).unwrap(), None);
    #[cfg(target_os = "macos")]
    let (group, guardian) = {
        use std::os::unix::fs::DirBuilderExt;
        let directory = rig.dir.path().join("gates/observer");
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&directory)
            .unwrap();
        let endpoint = directory.join("g");
        let child = std::process::Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
            .args([
                "--exec-guardian",
                endpoint.to_str().unwrap(),
                exec.id.as_str(),
            ])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let identity = term_platform::process_identity(child.id()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let group = loop {
            if let Ok(group) = term_platform::group::macos_guardian::connect_group(
                &descriptor.workload_id,
                endpoint.to_str().unwrap(),
                &identity,
            ) {
                break group;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        };
        (group, Some(child))
    };
    let child = NativeChild(
        std::process::Command::new(program)
            .args(args)
            .current_dir(&descriptor.cwd)
            .spawn()
            .unwrap(),
        guardian,
    );
    exec.identity = Some(term_platform::process_identity(child.0.id()).unwrap());
    platform
        .attach_pid(&group, exec.identity.as_ref().unwrap())
        .unwrap();
    exec.group_kind = Some(match group.kind {
        GroupKind::Cgroup => ExecGroupKind::Cgroup,
        _ => ExecGroupKind::ObservedTree,
    });
    exec.group_reference = Some(group.reference.clone());
    exec.group_identity = platform.recovery_identity(&group).unwrap();
    assert!(exec.group_identity.is_some());
    exec.state = ExecState::Spawned;
    exec.started_at = Some(started.unwrap_or_else(term_storage::time::now_iso8601));
    rig.service.exec_persistence().update(exec.clone()).unwrap();
    // No old supervisor or native handle remains to observe/terminate this
    // child. The replacement must recover using only the persisted proof.
    drop(group);
    drop(platform);
    Some((rig, exec, child))
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn native_recovery_stops_only_after_cancel_and_retries_failed_exit_commit_before_releasing() {
    let Some((rig, exec, mut child)) = previous_native_exec() else {
        return;
    };
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    replacement.refresh_recovery().unwrap();
    assert!(replacement.reconcile_native_recovery().is_empty());
    assert!(child.0.try_wait().unwrap().is_none());
    assert_eq!(rig.snapshot().execs[0], exec);
    let old_run = rig.snapshot().runs[0].clone();
    assert_eq!(old_run.state, RunState::Unknown);
    rpc(
        &fresh,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,
        "expected_revision":rig.snapshot().mission.revision,"action":"cancel"}),
    );
    let db = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
    db.execute_batch("CREATE TRIGGER deny_recovered_exit BEFORE INSERT ON orch_events BEGIN SELECT RAISE(FAIL,'fixture recovery DB failure'); END;").unwrap();
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let errors = replacement.reconcile_native_recovery();
        if !errors.is_empty() {
            assert_eq!(errors[0].0, exec.id);
            break;
        }
        assert!(
            Instant::now() < deadline,
            "recovered process never terminated"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    child.0.wait().unwrap();
    assert_eq!(rig.snapshot().execs[0].state, ExecState::Spawned);
    assert!(Path::new(exec.group_reference.as_ref().unwrap()).exists());
    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    denial(&replacement, QueueReason::WaitConcurrency);
    assert!(rig.snapshot().runs[0].reconciliation_ref.is_none());
    // Simulate another restart during the failed commit: durable native
    // evidence, not the first recovery worker's in-memory handle, is enough.
    drop(replacement);
    let replacement = supervisor(&rig, &fresh);
    replacement.refresh_recovery().unwrap();
    db.execute_batch("DROP TRIGGER deny_recovered_exit")
        .unwrap();
    assert!(replacement.reconcile_native_recovery().is_empty());
    let ended = rig.snapshot().execs[0].clone();
    assert_eq!(ended.state, ExecState::Exited);
    assert_eq!(ended.owner_daemon_id, exec.owner_daemon_id);
    assert_eq!(ended.group_identity, exec.group_identity);
    assert!(ended.ended_at.is_some());
    assert!(ended.exit_code.is_none());
    assert_eq!(
        replacement.ledger().active_count(),
        1,
        "only a consistent DB refresh releases the reservation"
    );
    assert_eq!(replacement.refresh_recovery().unwrap(), 0);
    // The guardian acknowledges retirement before its observer thread joins
    // and its socket is removed. The acknowledgement is not a process wait.
    let cleanup_deadline = Instant::now() + Duration::from_secs(5);
    while Path::new(exec.group_reference.as_ref().unwrap()).exists() {
        assert!(
            Instant::now() < cleanup_deadline,
            "native evidence cleanup stalled"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!Path::new(exec.group_reference.as_ref().unwrap()).exists());
    let mut actor = MissionActor::new(
        fresh,
        rig.dir.path().join("missions"),
        Arc::new(|_| panic!("recovery must not rerun the provider")),
    );
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Cancelled);
    let mut expected = old_run;
    let observed = rig.snapshot().runs[0].active_time_ms.clone();
    assert!(observed > expected.active_time_ms);
    expected.active_time_ms = observed;
    expected.reconciliation_ref = rig.snapshot().runs[0].reconciliation_ref.clone();
    expected.reconciliation_kind = Some(ReconciliationKind::ExecExited);
    assert!(expected.reconciliation_ref.is_some());
    assert_eq!(rig.snapshot().runs[0], expected);
    assert!(Path::new(&rig.snapshot().workspaces[0].path).exists());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn native_recovery_never_signals_after_durable_ownership_changes() {
    let Some((rig, exec, mut child)) = previous_native_exec() else {
        return;
    };
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    replacement.refresh_recovery().unwrap();
    rpc(
        &fresh,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,
        "expected_revision":rig.snapshot().mission.revision,"action":"cancel"}),
    );
    // Corrupt the durable native identity after the initial reservation read.
    // The pre-signal store validation must reject the stale snapshot.
    let db = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
    db.execute("UPDATE orch_execs SET document_json=json_set(document_json,'$.group_reference','wrong-group') WHERE id=?1", [exec.id.as_str()]).unwrap();
    assert!(!replacement.reconcile_native_recovery().is_empty());
    assert!(child.0.try_wait().unwrap().is_none());
    assert!(replacement.refresh_recovery().is_err());
    denial(&replacement, QueueReason::WaitTelemetry);
    // Restore the record and let the normal authorized recovery clean up.
    db.execute(
        "UPDATE orch_execs SET document_json=?1 WHERE id=?2",
        [serde_json::to_string(&exec).unwrap(), exec.id.to_string()],
    )
    .unwrap();
    replacement.refresh_recovery().unwrap();
    let deadline = Instant::now() + Duration::from_secs(8);
    while rig.snapshot().execs[0].state != ExecState::Exited {
        assert!(replacement.reconcile_native_recovery().is_empty());
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(25));
    }
    child.0.wait().unwrap();
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn native_recovery_observes_exit_only_with_valid_manifest_and_keeps_retry_explicit() {
    let Some((rig, exec, mut child)) = previous_native_exec() else {
        return;
    };
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    replacement.refresh_recovery().unwrap();
    let id = exec.launch_manifest_ref.id.as_str();
    let body_path = rig
        .dir
        .path()
        .join("missions/artifacts")
        .join(&id[..2])
        .join(id);
    let original = std::fs::read(&body_path).unwrap();
    std::fs::write(&body_path, b"{}").unwrap();
    assert!(!replacement.reconcile_native_recovery().is_empty());
    assert!(child.0.try_wait().unwrap().is_none());
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    assert!(!replacement.reconcile_native_recovery().is_empty());
    assert_eq!(rig.snapshot().execs[0].state, ExecState::Spawned);
    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    std::fs::write(&body_path, original).unwrap();
    assert!(replacement.reconcile_native_recovery().is_empty());
    assert_eq!(rig.snapshot().execs[0].state, ExecState::Exited);
    assert_eq!(replacement.refresh_recovery().unwrap(), 0);
    assert_eq!(fresh.dispatch_tick().unwrap(), 0);
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.runs.len(), 1);
    assert_eq!(snapshot.runs[0].state, RunState::Unknown);
    assert!(snapshot.runs[0].reconciliation_ref.is_some());
    assert!(snapshot
        .decisions
        .iter()
        .any(|d| d.state == DecisionState::Open
            && d.options.iter().any(|o| o.id == "retry_reconciled_task")));
    assert!(Path::new(&snapshot.workspaces[0].path).exists());
}

/// A reboot of this machine ends an inherited execution together with the
/// guardian or cgroup that could have proved its exit, so a boot this machine
/// put on record and has since left is the proof. A boot id of another machine
/// (a shared or copied data directory), one nobody registered, and an
/// unreachable guardian in the current boot prove nothing: the process may
/// still be running.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn only_this_machines_reboot_closes_an_inherited_execution_whose_native_group_is_gone() {
    // `boot`: the boot the record was made in, and what the registry then holds
    // (`{machine}` = this machine; `None` = no registry). `None` = the current boot.
    let inherited = |boot: Option<(&str, Option<&str>)>| {
        let (rig, mut exec) = previous_exec();
        let registry = rig.dir.path().join("missions/host-boots");
        // Preparing the launch put this machine's current boot on record,
        // unless this platform cannot vouch for a boot at all.
        let recorded = std::fs::read_to_string(&registry).ok()?;
        let (machine, current) = recorded.trim_end().split_once('\t').unwrap();
        assert_eq!(current, term_platform::identity::boot_id());
        let mut root = term_platform::current_process_identity().unwrap();
        if let Some((boot, lines)) = boot {
            root.boot_id = boot.into();
            match lines {
                Some(lines) => {
                    std::fs::write(&registry, lines.replace("{machine}", machine)).unwrap()
                }
                None => std::fs::remove_file(&registry).unwrap(),
            }
        }
        // The guardian's private directory outlives it; its socket does not answer.
        use std::os::unix::fs::DirBuilderExt;
        let directory = rig.dir.path().join("observer");
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory)
            .unwrap();
        let endpoint = directory.join("g").to_str().unwrap().to_owned();
        exec.state = ExecState::Spawned;
        exec.identity = Some(root.clone());
        exec.group_kind = Some(ExecGroupKind::ObservedTree);
        exec.group_reference = Some(endpoint.clone());
        exec.group_identity = Some(
            term_contracts::workload::GroupRecoveryIdentity::MacosGuardian {
                guardian: root,
                endpoint,
            },
        );
        exec.started_at = Some(term_storage::time::now_iso8601());
        rig.service.exec_persistence().update(exec).unwrap();
        let fresh = restarted(&rig);
        fresh.recover_on_startup().unwrap();
        let replacement = supervisor(&rig, &fresh);
        assert_eq!(replacement.refresh_recovery().unwrap(), 1);
        Some((rig, fresh, replacement))
    };
    let Some(same_boot) = inherited(None) else {
        return;
    };
    for (rig, _fresh, replacement) in [
        same_boot,
        // Another machine's boot: the directory is shared with it or came from it.
        inherited(Some((
            "boot-elsewhere",
            Some("another-machine\tboot-elsewhere\n"),
        )))
        .unwrap(),
        // This machine is on record, but not for that boot.
        inherited(Some((
            "boot-unregistered",
            Some("{machine}\tsome-other-boot\n"),
        )))
        .unwrap(),
        // No registry: a record older than it, or copied without it.
        inherited(Some(("boot-unregistered", None))).unwrap(),
    ] {
        assert!(!replacement.reconcile_native_recovery().is_empty());
        assert_eq!(rig.snapshot().execs[0].state, ExecState::Spawned);
        assert_eq!(replacement.refresh_recovery().unwrap(), 1);
        denial(&replacement, QueueReason::WaitConcurrency);
    }

    let (rig, fresh, replacement) = inherited(Some((
        "boot-before-the-restart",
        Some("{machine}\tboot-before-the-restart\n"),
    )))
    .unwrap();
    let errors = replacement.reconcile_native_recovery();
    assert!(errors.is_empty(), "{errors:?}");
    assert_eq!(rig.snapshot().execs[0].state, ExecState::Exited);
    assert_eq!(replacement.refresh_recovery().unwrap(), 0);
    assert_eq!(replacement.ledger().active_count(), 0);
    assert_eq!(fresh.dispatch_tick().unwrap(), 0);
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.runs[0].state, RunState::Unknown);
    assert!(snapshot.runs[0].reconciliation_ref.is_some());
    assert!(snapshot
        .decisions
        .iter()
        .any(|d| d.state == DecisionState::Open
            && d.options.iter().any(|o| o.id == "retry_reconciled_task")));
}

/// The launch gate stores `Spawned` before it releases the target, so an
/// inherited record that is still `Prepared` never ran anything: recovery
/// closes it itself, and the stored exit refuses the launcher's own `Spawned`
/// commit. A record that did start, with no group a later daemon could
/// observe, stays with the user.
#[test]
fn recovery_closes_an_inherited_execution_that_never_started_and_no_started_one() {
    let (rig, exec) = previous_exec();
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    // The second pass still sees the record as it was restored.
    for _ in 0..2 {
        let errors = replacement.reconcile_native_recovery();
        assert!(errors.is_empty(), "{errors:?}");
    }
    let ended = rig.snapshot().execs[0].clone();
    assert_eq!(ended.state, ExecState::Exited);
    assert!(ended.ended_at.is_some());
    assert!(ended.identity.is_none() && ended.exit_code.is_none());
    assert_eq!(ended.owner_daemon_id, exec.owner_daemon_id);
    assert!(rig
        .service
        .exec_persistence()
        .update(observed_spawn(exec))
        .is_err());
    assert_eq!(replacement.refresh_recovery().unwrap(), 0);
    assert_eq!(replacement.ledger().active_count(), 0);
    assert_eq!(fresh.dispatch_tick().unwrap(), 0);
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.runs[0].state, RunState::Unknown);
    assert_eq!(
        snapshot.runs[0].reconciliation_kind,
        Some(ReconciliationKind::ExecExited)
    );
    assert!(snapshot
        .decisions
        .iter()
        .any(|d| d.state == DecisionState::Open
            && d.options.iter().any(|o| o.id == "retry_reconciled_task")));

    let (rig, exec) = previous_exec();
    let spawned = observed_spawn(exec);
    rig.service
        .exec_persistence()
        .update(spawned.clone())
        .unwrap();
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    assert!(replacement.reconcile_native_recovery().is_empty());
    assert_eq!(rig.snapshot().execs[0], spawned);
    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    denial(&replacement, QueueReason::WaitConcurrency);
}

/// Killing the daemon by name also kills its guardians (same binary), not the
/// processes they watched. Without the guardian no daemon can ever observe
/// that group again, so recovery hands the record to the user's exit
/// confirmation -- but only once the root is provably gone as well, and it
/// never closes the record or frees the reservation by itself.
#[cfg(target_os = "macos")]
#[test]
fn a_lost_guardian_opens_the_users_exit_confirmation_only_after_the_root_is_gone() {
    let Some((rig, exec, mut child)) = previous_native_exec() else {
        return;
    };
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    assert!(replacement.reconcile_native_recovery().is_empty());
    let run_id = rig.snapshot().runs[0].id.clone();
    let attest = || {
        fresh.handle(
            &rig.conn,
            "mission.run.attest_exited",
            &json!({"request_id":Id::generate(),"mission_id":rig.id,
                "expected_revision":rig.snapshot().mission.revision,
                "run_id":run_id,"attestation":"process_absent_confirmed"}),
        )
    };

    let guardian = child.1.as_mut().unwrap();
    guardian.kill().unwrap();
    guardian.wait().unwrap();
    assert!(!replacement.reconcile_native_recovery().is_empty());
    assert!(child.0.try_wait().unwrap().is_none());
    assert_eq!(rig.snapshot().execs[0], exec);
    assert!(attest().is_err());

    child.0.kill().unwrap();
    child.0.wait().unwrap();
    for _ in 0..2 {
        let errors = replacement.reconcile_native_recovery();
        assert!(errors.is_empty(), "{errors:?}");
    }
    let mut handed_over = exec.clone();
    handed_over.group_identity = None;
    assert_eq!(rig.snapshot().execs[0], handed_over);
    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    denial(&replacement, QueueReason::WaitConcurrency);
    assert!(rig.snapshot().runs[0].reconciliation_ref.is_none());

    attest().unwrap();
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.execs[0].state, ExecState::Exited);
    assert_eq!(
        snapshot.runs[0].reconciliation_kind,
        Some(ReconciliationKind::UserAttested)
    );
    assert_eq!(replacement.refresh_recovery().unwrap(), 0);
    assert_eq!(replacement.ledger().active_count(), 0);
}

/// Ends this test's own guardian or watched process on every exit from the test.
#[cfg(target_os = "macos")]
struct Own(std::process::Child);
#[cfg(target_os = "macos")]
impl Drop for Own {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
#[cfg(target_os = "macos")]
fn sleeper() -> Own {
    Own(std::process::Command::new("/bin/sleep")
        .arg("60")
        .spawn()
        .unwrap())
}

/// A real guardian for `exec_id` in the gate directory, as an earlier daemon
/// left it. `root`: the process it watches, and whether that process is ended
/// here so that the guardian reports "attached and empty".
#[cfg(target_os = "macos")]
fn left_guardian(rig: &Rig, name: &str, exec_id: &Id, root: Option<(&mut Own, bool)>) -> Own {
    use std::os::unix::fs::DirBuilderExt;
    let directory = rig.dir.path().join("gates").join(name);
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&directory)
        .unwrap();
    let endpoint = directory.join("g");
    let endpoint = endpoint.to_str().unwrap();
    let guardian = Own(
        std::process::Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
            .args(["--exec-guardian", endpoint, exec_id.as_str()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap(),
    );
    let identity = term_platform::process_identity(guardian.0.id()).unwrap();
    let workload = term_contracts::ids::WorkloadId::parse(exec_id.as_str()).unwrap();
    let platform = term_platform::group::select_backend();
    let deadline = Instant::now() + Duration::from_secs(10);
    let group = loop {
        if let Ok(group) =
            term_platform::group::macos_guardian::connect_group(&workload, endpoint, &identity)
        {
            break group;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    };
    if let Some((root, ends)) = root {
        platform
            .attach_pid(
                &group,
                &term_platform::process_identity(root.0.id()).unwrap(),
            )
            .unwrap();
        if ends {
            root.0.kill().unwrap();
            root.0.wait().unwrap();
            while !platform.is_empty(&group).unwrap() {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
    guardian
}

/// Whether the guardian ends within `wait`. Retired, it needs up to 250 ms.
#[cfg(target_os = "macos")]
fn leaves(guardian: &mut Own, wait: Duration) -> bool {
    let deadline = Instant::now() + wait;
    loop {
        if guardian.0.try_wait().unwrap().is_some() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
#[cfg(target_os = "macos")]
const SOON: Duration = Duration::from_secs(3);
#[cfg(target_os = "macos")]
const A_WHILE: Duration = Duration::from_millis(600);

/// A daemon that dies between attaching a launch helper and storing `Spawned`
/// leaves a guardian no record names; nothing but a daemon can end it. The
/// next daemon asks it to leave -- only if it was there when that daemon
/// started, the stored executions were read, its own execution is closed or
/// never started, and it says itself that its root was attached and its group
/// is empty. What comes next for the run is still the user's decision.
#[cfg(target_os = "macos")]
#[test]
fn a_restarted_daemon_retires_only_the_left_guardians_of_closed_executions() {
    let (rig, exec) = previous_exec();
    let mut helper = sleeper();
    let mut aborted = left_guardian(&rig, "o-aborted", &exec.id, Some((&mut helper, true)));
    let mut gone = sleeper();
    let mut unrecorded = left_guardian(
        &rig,
        "o-unrecorded",
        &Id::generate(),
        Some((&mut gone, true)),
    );
    let mut unattached = left_guardian(&rig, "o-unattached", &exec.id, None);

    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    let mut later = sleeper();
    let mut late = left_guardian(&rig, "o-late", &exec.id, Some((&mut later, true)));

    // The stored executions have not been read: none may be taken for closed.
    assert!(replacement.reconcile_native_recovery().is_empty());
    assert!(!leaves(&mut aborted, A_WHILE));
    let db = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
    db.execute_batch("ALTER TABLE orch_execs RENAME TO fixture_unavailable_execs;")
        .unwrap();
    assert!(replacement.refresh_recovery().is_err());
    assert!(replacement.reconcile_native_recovery().is_empty());
    assert!(!leaves(&mut aborted, A_WHILE));
    db.execute_batch("ALTER TABLE fixture_unavailable_execs RENAME TO orch_execs;")
        .unwrap();

    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    for _ in 0..3 {
        assert!(replacement.reconcile_native_recovery().is_empty());
    }
    assert!(leaves(&mut aborted, SOON));
    // Looked at now: with no root attached it ends by itself after 30 s.
    assert!(!leaves(&mut unattached, A_WHILE), "never said attached");
    // More passes than a left guardian is ever asked.
    for _ in 0..45 {
        let errors = replacement.reconcile_native_recovery();
        assert!(errors.is_empty(), "{errors:?}");
    }
    assert!(!leaves(&mut unrecorded, A_WHILE), "no record: not closed");
    assert!(!leaves(&mut late, A_WHILE), "appeared after the start");
    assert_eq!(rig.snapshot().execs[0].state, ExecState::Exited);
    assert_eq!(replacement.refresh_recovery().unwrap(), 0);
    assert_eq!(fresh.dispatch_tick().unwrap(), 0);
    let snapshot = rig.snapshot();
    assert_eq!(snapshot.runs.len(), 1);
    assert_eq!(snapshot.runs[0].state, RunState::Unknown);
    assert!(snapshot
        .decisions
        .iter()
        .any(|d| d.state == DecisionState::Open
            && d.options.iter().any(|o| o.id == "retry_reconciled_task")));

    // To the daemon after that one, the late guardian was there at the start
    // and its execution is stored as exited.
    let third = restarted(&rig);
    third.recover_on_startup().unwrap();
    let next = supervisor(&rig, &third);
    assert_eq!(next.refresh_recovery().unwrap(), 0);
    assert!(next.reconcile_native_recovery().is_empty());
    assert!(leaves(&mut late, SOON));
    assert!(!leaves(&mut unrecorded, A_WHILE));
}

/// The cleanup only ever asks a guardian to leave. One that still watches a
/// live process stays, and that process is not touched; once the process has
/// ended by itself the guardian is asked again. The guardian of an execution
/// whose record is open stays even when it reports an empty group: that
/// record's recovery, or the user's exit confirmation, still needs it.
#[cfg(target_os = "macos")]
#[test]
fn a_left_guardian_is_only_asked_to_leave_and_an_open_execution_keeps_its_own() {
    let (rig, exec) = previous_exec();
    let mut root = sleeper();
    let watched = term_platform::process_identity(root.0.id()).unwrap();
    let mut watching = left_guardian(&rig, "o-watching", &exec.id, Some((&mut root, false)));
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    for _ in 0..3 {
        assert!(replacement.reconcile_native_recovery().is_empty());
    }
    assert!(!leaves(&mut watching, A_WHILE));
    assert!(root.0.try_wait().unwrap().is_none());
    assert_eq!(term_platform::process_identity(root.0.id()), Some(watched));
    root.0.kill().unwrap();
    root.0.wait().unwrap();
    let deadline = Instant::now() + SOON;
    while !leaves(&mut watching, Duration::from_millis(100)) {
        assert!(
            Instant::now() < deadline,
            "asked again once its group is empty"
        );
        assert!(replacement.reconcile_native_recovery().is_empty());
    }

    let (rig, exec) = previous_exec();
    let spawned = observed_spawn(exec);
    rig.service
        .exec_persistence()
        .update(spawned.clone())
        .unwrap();
    let mut ended = sleeper();
    let mut needed = left_guardian(&rig, "o-open", &spawned.id, Some((&mut ended, true)));
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    for _ in 0..3 {
        assert!(replacement.reconcile_native_recovery().is_empty());
    }
    assert!(!leaves(&mut needed, A_WHILE));
    assert_eq!(rig.snapshot().execs[0], spawned);
}

/// A guardian whose socket is gone can never be asked anything again: the
/// Retire that would end it cannot arrive. Once its group is empty as well it
/// has nothing left to watch or to prove and leaves by itself -- the only way
/// out for one whose daemon lost the path (a deleted runtime directory, a
/// test's temp dir). While a process of its group lives it stays and that
/// process is not touched; one that never had a root keeps its own 30 s rule;
/// and one that can still be asked keeps its proof until it is asked to go.
#[cfg(target_os = "macos")]
#[test]
fn a_guardian_leaves_by_itself_only_when_unreachable_and_its_group_is_empty() {
    let (rig, _) = previous_exec();
    let socket = |name: &str| rig.dir.path().join("gates").join(name).join("g");
    let mut ended = [sleeper(), sleeper(), sleeper()];
    let [first, second, third] = &mut ended;
    let mut done = left_guardian(&rig, "o-done", &Id::generate(), Some((first, true)));
    let mut replaced = left_guardian(&rig, "o-replaced", &Id::generate(), Some((second, true)));
    let mut reachable = left_guardian(&rig, "o-reachable", &Id::generate(), Some((third, true)));
    let mut root = sleeper();
    let watched = term_platform::process_identity(root.0.id()).unwrap();
    let mut busy = left_guardian(&rig, "o-busy", &Id::generate(), Some((&mut root, false)));
    let mut unattached = left_guardian(&rig, "o-unattached", &Id::generate(), None);

    for name in ["o-done", "o-busy", "o-unattached"] {
        std::fs::remove_file(socket(name)).unwrap();
    }
    // Never absent, only no longer the guardian's: another file takes the name.
    let stranger = rig.dir.path().join("gates/o-replaced/stranger");
    std::fs::write(&stranger, b"not the guardian").unwrap();
    std::fs::rename(&stranger, socket("o-replaced")).unwrap();

    assert!(leaves(&mut done, SOON));
    assert!(leaves(&mut replaced, SOON));
    assert_eq!(
        std::fs::read(socket("o-replaced")).unwrap(),
        b"not the guardian",
        "a leaving guardian removes only its own socket"
    );
    assert!(!leaves(&mut busy, A_WHILE), "its group is alive");
    assert!(!leaves(&mut unattached, A_WHILE), "never had a root");
    assert!(!leaves(&mut reachable, A_WHILE), "can still be asked");

    assert!(root.0.try_wait().unwrap().is_none());
    assert_eq!(term_platform::process_identity(root.0.id()), Some(watched));
    root.0.kill().unwrap();
    root.0.wait().unwrap();
    assert!(leaves(&mut busy, SOON), "its group is empty now");

    let platform = term_platform::group::select_backend();
    let group =
        term_platform::group::macos_guardian::discover(socket("o-reachable").to_str().unwrap())
            .unwrap();
    assert!(platform.is_empty(&group).unwrap(), "the proof was kept");
    platform.retire_recovered_group(&group).unwrap();
    assert!(leaves(&mut reachable, SOON));
}

#[test]
fn persistent_reservations_restore_before_admission_and_release_only_after_stored_exit() {
    let (rig, exec) = previous_exec();
    let fresh = restarted(&rig);
    let supervisor = supervisor(&rig, &fresh);
    denial(&supervisor, QueueReason::WaitTelemetry);
    assert_eq!(supervisor.refresh_recovery().unwrap(), 1);
    assert_eq!(supervisor.ledger().active_count(), 1);
    assert!(!supervisor.ledger().release(&exec.id));
    for _ in 0..3 {
        assert_eq!(supervisor.refresh_recovery().unwrap(), 1);
    }
    denial(&supervisor, QueueReason::WaitConcurrency);
    let ended = exit(&rig, exec.clone());
    assert_eq!(
        fresh
            .exec_persistence()
            .recovery_records(std::slice::from_ref(&exec.id))
            .unwrap(),
        vec![ended]
    );
    assert_eq!(supervisor.refresh_recovery().unwrap(), 0);
    assert_eq!(supervisor.ledger().active_count(), 0);
    let slot = supervisor
        .ledger()
        .try_admit_and_reserve(
            &host(),
            &Id::generate(),
            AdmissionRequest {
                reservation_bytes: 1,
                cpu_slots: 1,
            },
        )
        .unwrap();
    assert!(supervisor.ledger().release(&slot.exec_id));
    assert!(supervisor.refresh_recovery().is_ok());
}

#[test]
fn recovery_query_ignores_current_owner_but_keeps_terminal_and_archived_mission_executions() {
    let (rig, mut exec) = previous_exec();
    assert!(rig
        .service
        .exec_persistence()
        .recovery_records(&[])
        .unwrap()
        .is_empty());
    let fresh = restarted(&rig);
    for state in [
        ExecState::Prepared,
        ExecState::Spawned,
        ExecState::Stopping,
        ExecState::Unknown,
    ] {
        exec.state = state;
        let mut snapshot = rig.snapshot();
        snapshot.mission.state = MissionState::Cancelled;
        snapshot.mission.archived_at = Some(term_storage::time::now_iso8601());
        let mut run = snapshot.runs[0].clone();
        run.state = RunState::Failed;
        workflow::commit_upserts(
            &rig.service,
            snapshot.mission,
            "fixture.ownership",
            "historical",
            MissionEventType::Changed,
            vec![
                Entity::Exec(Box::new(exec.clone())),
                Entity::Run(Box::new(run)),
            ],
        )
        .unwrap();
        assert_eq!(
            fresh.exec_persistence().recovery_records(&[]).unwrap(),
            vec![exec.clone()]
        );
    }
}

#[test]
fn missing_row_or_corrupt_link_does_not_free_a_restored_reservation_or_clear_the_gate() {
    for fault in ["delete", "run_link", "exec_columns", "resource_policy"] {
        let (rig, exec) = previous_exec();
        let fresh = restarted(&rig);
        let supervisor = supervisor(&rig, &fresh);
        supervisor.refresh_recovery().unwrap();
        let db = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
        match fault {
            "delete" => {
                db.execute("DELETE FROM orch_execs WHERE id=?1", [exec.id.as_str()])
                    .unwrap();
            }
            "run_link" => {
                db.execute("UPDATE orch_runs SET document_json=json_set(document_json,'$.exec_id',NULL) WHERE id=?1", [exec.run_id.as_str()]).unwrap();
            }
            "exec_columns" => {
                db.execute("UPDATE orch_execs SET document_json=json_set(document_json,'$.state','unknown') WHERE id=?1", [exec.id.as_str()]).unwrap();
            }
            "resource_policy" => {
                db.execute("UPDATE orch_execs SET document_json=json_set(document_json,'$.resource_policy.cpu_slots',99) WHERE id=?1", [exec.id.as_str()]).unwrap();
            }
            _ => unreachable!(),
        }
        assert!(supervisor.refresh_recovery().is_err(), "{fault}");
        assert!(supervisor.ledger().is_active(&exec.id));
        supervisor.update_host(host());
        assert!(!supervisor.ledger().recovery_ready());
        denial(&supervisor, QueueReason::WaitTelemetry);
    }
}

#[test]
fn recovery_query_failure_blocks_startup_and_successful_retry_reopens_admission() {
    let rig = Rig::new(false, &["status", "--porcelain"]);
    let fresh = restarted(&rig);
    let supervisor = supervisor(&rig, &fresh);
    let db = rusqlite::Connection::open(rig.dir.path().join("state.db")).unwrap();
    db.execute_batch("ALTER TABLE orch_execs RENAME TO fixture_unavailable_execs;")
        .unwrap();
    assert!(supervisor.refresh_recovery().is_err());
    denial(&supervisor, QueueReason::WaitTelemetry);
    db.execute_batch("ALTER TABLE fixture_unavailable_execs RENAME TO orch_execs;")
        .unwrap();
    assert_eq!(supervisor.refresh_recovery().unwrap(), 0);
    assert!(supervisor.ledger().recovery_ready());
}

#[test]
fn admission_recovery_hold_prevents_new_reservations_but_still_drains_cancellation() {
    let rig = Rig::new(false, &["status", "--porcelain"]);
    let adapter = scripted(FakeScript {
        steps: vec![
            FakeStep::Started {
                session_id: None,
                turn_id: None,
            },
            FakeStep::Approval {
                request_id: "hold".into(),
                question: "hold".into(),
            },
        ],
        ..Default::default()
    });
    let factory: AdapterFactory = Arc::new(move |_| Ok(adapter.clone()));
    let mut actor = rig.actor(factory);
    actor.set_dispatch_permitted(false);
    for _ in 0..3 {
        actor.tick().unwrap();
    }
    assert!(rig.snapshot().runs.is_empty());
    assert_eq!(rig.snapshot().mission.automatic_start_count, 0);
    actor.set_dispatch_permitted(true);
    rig.tick_until(&mut actor, |s| {
        s.runs.iter().any(|r| r.state == RunState::AwaitingInput)
    });
    actor.set_dispatch_permitted(false);
    rpc(
        &rig.service,
        &rig.conn,
        "mission.control",
        json!({"request_id":Id::generate(),"mission_id":rig.id,
        "expected_revision":rig.snapshot().mission.revision,"action":"cancel"}),
    );
    rig.tick_until(&mut actor, |s| s.mission.state == MissionState::Cancelled);
    assert_eq!(actor.live_count(), 0);
    assert_eq!(rig.snapshot().runs.len(), 1);
}

#[test]
fn native_identity_does_not_make_a_missing_adapter_an_absent_process() {
    let (rig, exec) = previous_exec();
    let spawned = observed_spawn(exec);
    rig.service
        .exec_persistence()
        .update(spawned.clone())
        .unwrap();
    let run = rig.snapshot().runs[0].clone();
    rig.service
        .apply_adapter_event(
            &rig.id,
            &AdapterEvent::Disconnected {
                run_id: run.id,
                fencing_token: run.fencing_token.get(),
            },
            None,
        )
        .unwrap();
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let supervisor = supervisor(&rig, &fresh);
    assert_eq!(supervisor.refresh_recovery().unwrap(), 1);
    assert_eq!(
        supervisor.inspect(&spawned.id),
        iyagi_termd_lib::exec::ExecProbe::Absent
    );
    assert!(supervisor.ledger().is_active(&spawned.id));
    assert!(rig.snapshot().runs[0].holds_execution_slot());
    assert!(rig.snapshot().runs[0].reconciliation_ref.is_none());
}

#[tokio::test]
async fn replacement_supervisor_accounts_for_a_real_surviving_native_process_until_cleanup_commits()
{
    use iyagi_termd_lib::exec::SpawnRequest;
    let rig = Rig::new(false, &["status", "--porcelain"]);
    let daemon = Path::new(env!("CARGO_BIN_EXE_iyagi-termd"));
    let fixture = daemon.parent().unwrap().join(if cfg!(windows) {
        "term-fixture.exe"
    } else {
        "term-fixture"
    });
    let mut binding: Binding =
        serde_json::from_value(rig.storage.mission_bindings().unwrap().remove(0)).unwrap();
    binding.program = fixture.to_string_lossy().into_owned();
    rpc(
        &rig.service,
        &rig.conn,
        "binding.save",
        json!({"request_id":Id::generate(),"expected_revision":binding.revision,"binding":binding}),
    );
    let (record, body) = prepared_exec(&rig);
    let manifest: Value = serde_json::from_slice(&body).unwrap();
    let original = supervisor(&rig, &rig.service);
    original.refresh_recovery().unwrap();
    let handle = original
        .spawn(SpawnRequest {
            exec_id: record.id.clone(),
            mission_id: rig.id.clone(),
            run_id: record.run_id.clone(),
            owner_daemon_id: record.owner_daemon_id,
            program: fixture,
            argv: vec![
                "flood".into(),
                "--bytes".into(),
                "0".into(),
                "--hold-ms".into(),
                "60000".into(),
            ],
            cwd: manifest["cwd"].as_str().unwrap().into(),
            env_overrides: Default::default(),
            env_clear: false,
            stdin: None,
            resource_policy: record.resource_policy,
            spool_bytes: 1024,
            redactor: None,
            sink: Arc::new(|_, _| {}),
            validate_path: None,
        })
        .await
        .unwrap();
    let identity = handle.identity().unwrap();
    assert!(term_platform::identity::process_identity(identity.pid)
        .is_some_and(|p| p.same_process(identity)));
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    assert_eq!(replacement.refresh_recovery().unwrap(), 1);
    denial(&replacement, QueueReason::WaitConcurrency);
    assert!(replacement.ledger().is_active(&record.id));
    assert_eq!(handle.inspect(), iyagi_termd_lib::exec::ExecProbe::Running);
    handle.stop(Duration::ZERO, Duration::ZERO).await.unwrap();
    assert_eq!(rig.snapshot().execs[0].state, ExecState::Exited);
    assert_eq!(replacement.refresh_recovery().unwrap(), 0);
    assert_eq!(original.ledger().active_count(), 0);
    assert_eq!(replacement.ledger().active_count(), 0);
    assert_eq!(fresh.dispatch_tick().unwrap(), 0);
    assert!(rig.snapshot().runs[0].reconciliation_ref.is_some());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn inherited_deadline_stops_a_verified_child_without_a_cancel_rpc() {
    let Some((rig, exec, mut child)) =
        native_exec_started_at(Some("2020-01-01T00:00:00.000Z".into()))
    else {
        return;
    };
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    replacement.refresh_recovery().unwrap();
    let usage = replacement.ledger().usage(&exec.id).unwrap();
    assert!(usage.expired && usage.active_time >= usage.options.max_duration.unwrap());
    denial(&replacement, QueueReason::WaitConcurrency);
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        assert!(replacement.reconcile_native_recovery().is_empty());
        let _ = child.0.try_wait().unwrap();
        if rig.snapshot().execs[0].state == ExecState::Exited {
            break;
        }
        assert!(
            Instant::now() < until,
            "expired recovered child remained live"
        );
        std::thread::sleep(Duration::from_millis(30));
    }
    child.0.wait().unwrap();
    assert_eq!(replacement.refresh_recovery().unwrap(), 0);
    assert_eq!(replacement.ledger().resources().active_count(), 0);
    let snapshot = rig.snapshot();
    assert!(snapshot.runs[0].active_time_ms >= snapshot.mission.policy.run_time_limit_ms);
}

/// Ends this test's leftover process on every exit from the test.
#[cfg(any(target_os = "linux", target_os = "macos"))]
struct Leftover(u32);
#[cfg(any(target_os = "linux", target_os = "macos"))]
impl Drop for Leftover {
    fn drop(&mut self) {
        unsafe {
            libc::kill(self.0 as libc::pid_t, libc::SIGKILL);
        }
    }
}

/// A daemon that dies mid-run leaves the agent's process tree to the next one.
/// Once that agent process has ended and only its descendants remain, nothing
/// of the run is working any more: the next daemon stops the leftovers as a
/// live one does at close instead of watching them until the run's time limit
/// while they hold the execution's reservation. Linux needs a delegated cgroup
/// subtree; without one the fixture returns early, like the other native tests.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_root_that_already_ended_leaves_only_leftovers_so_recovery_stops_them() {
    let Some((rig, _exec, mut root)) = native_exec_started_with(
        None,
        "/bin/sh",
        &["-c", "sleep 60 & echo $! > leftover.pid; sleep 1"],
    ) else {
        return;
    };
    // The provider process ends by itself; its child outlives it.
    root.0.wait().unwrap();
    let pid_file = Path::new(&rig.snapshot().workspaces[0].path).join("leftover.pid");
    let leftover = Leftover(
        std::fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap(),
    );
    assert!(term_platform::process_identity(leftover.0).is_some());
    let fresh = restarted(&rig);
    fresh.recover_on_startup().unwrap();
    let replacement = supervisor(&rig, &fresh);
    replacement.refresh_recovery().unwrap();
    assert_eq!(replacement.ledger().active_count(), 1);
    let until = Instant::now() + Duration::from_secs(10);
    while rig.snapshot().execs[0].state != ExecState::Exited {
        assert!(replacement.reconcile_native_recovery().is_empty());
        assert!(
            Instant::now() < until,
            "leftovers of an ended root kept its execution slot"
        );
        std::thread::sleep(Duration::from_millis(30));
    }
    assert!(rig.snapshot().execs[0].exit_code.is_none());
    assert_eq!(replacement.refresh_recovery().unwrap(), 0);
    assert_eq!(replacement.ledger().resources().active_count(), 0);
}
