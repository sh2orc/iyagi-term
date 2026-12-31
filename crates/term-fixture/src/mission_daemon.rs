//! Test-only daemon executable. Never bundled: server evidence is limited to
//! the explicitly supplied deterministic protocol fixture, not any real CLI.
use clap::Parser;
use iyagi_termd_lib::{
    agent_runtime::{capability_evidence, fake::fake_binding, installation::ProbeFailure},
    mission::{artifacts::ArtifactStore, MissionService},
    Daemon,
};
use std::{path::PathBuf, sync::Arc};
use term_contracts::mission::types::{AuthRoute, Id, RuntimeKind};
use term_platform::telemetry::{
    CpuReading, DiskReading, InterfaceReading, MemoryReading, PlatformSource, ProcessReading,
    SysinfoSource, SystemClock, TelemetrySampler,
};

/// A pinned host has this many idle cores: half of them are CPU slots, and a 3-core
/// CI runner would have a single one.
const PINNED_CPUS: u32 = 12;

/// Host memory fixed by a test, on an idle CPU; disks, network and processes stay measured.
struct PinnedMemory {
    inner: SysinfoSource,
    memory: MemoryReading,
}

impl PlatformSource for PinnedMemory {
    fn refresh_host(&mut self) {
        self.inner.refresh_host();
    }
    fn refresh_disks(&mut self) -> bool {
        self.inner.refresh_disks()
    }
    fn refresh_networks(&mut self) {
        self.inner.refresh_networks();
    }
    fn refresh_processes(&mut self, pids: &[u32]) {
        self.inner.refresh_processes(pids);
    }
    fn read_memory(&self) -> MemoryReading {
        self.memory
    }
    fn read_cpu(&self) -> CpuReading {
        CpuReading {
            logical_count: PINNED_CPUS,
            cores_used: Some(0.0),
        }
    }
    fn read_disks(&self) -> Vec<DiskReading> {
        self.inner.read_disks()
    }
    fn read_interfaces(&self) -> Vec<InterfaceReading> {
        self.inner.read_interfaces()
    }
    fn read_process(&self, pid: u32) -> Option<ProcessReading> {
        self.inner.read_process(pid)
    }
}

#[derive(Parser)]
struct Cli {
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    protocol_fixture: Option<PathBuf>,
    #[arg(long, num_args = 2)]
    launch_helper: Option<Vec<String>>,
    #[arg(long, num_args = 2)]
    exec_guardian: Option<Vec<String>>,
    #[arg(long, num_args = 2)]
    integration_helper: Option<Vec<String>>,
}
fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();
    let cli = Cli::parse();
    if let Some(args) = cli.launch_helper {
        std::process::exit(iyagi_termd_lib::helper::run(&args[0], &args[1]));
    }
    if let Some(args) = cli.integration_helper {
        std::process::exit(iyagi_termd_lib::mission::integration_exec::helper(
            std::path::Path::new(&args[0]),
            &args[1],
        ));
    }
    if let Some(args) = cli.exec_guardian {
        #[cfg(target_os = "macos")]
        {
            let id = term_contracts::ids::WorkloadId::parse(&args[1]).unwrap();
            std::process::exit(
                if term_platform::group::macos_guardian::serve(&args[0], &id).is_ok() {
                    0
                } else {
                    7
                },
            );
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = args;
            std::process::exit(7);
        }
    }
    let fixture = cli
        .protocol_fixture
        .expect("explicit protocol fixture required");
    assert!(fixture.is_absolute() && fixture.is_file());
    let fixture = fixture.to_string_lossy().into_owned();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let daemon = Daemon::start_with_setup(
        cli.data_dir.expect("test data directory required"),
        runtime.handle().clone(),
        |state| install_mission_fixture(state, fixture),
    )
    .unwrap();
    let state = &daemon.state;
    // `<data_dir>/fixed-memory` holds "<total> <available>" in bytes: a test whose
    // subject is admission math must not depend on the machine it runs on.
    if let Ok(text) = std::fs::read_to_string(state.paths.root().join("fixed-memory")) {
        let bytes: Vec<u64> = text
            .split_whitespace()
            .map(|value| value.parse().expect("fixed memory bytes"))
            .collect();
        let source = PinnedMemory {
            inner: SysinfoSource::new(),
            memory: MemoryReading {
                total_bytes: bytes[0],
                available_bytes: bytes[1],
                used_bytes: bytes[0] - bytes[1],
                swap_used_bytes: 0,
            },
        };
        let mut sampler =
            TelemetrySampler::with_source(Arc::new(SystemClock::new()), Box::new(source));
        let now = state.now_ms();
        let sample = sampler.poll_host(now);
        *state.host.lock().unwrap() = (Some(sample), now);
        *state.telemetry.lock().unwrap() = sampler;
    }
    let code = runtime.block_on(daemon.run());
    runtime.shutdown_background();
    std::process::exit(code);
}

fn install_mission_fixture(state: &mut iyagi_termd_lib::state::DaemonState, fixture: String) {
    if state.paths.root().join("fixed-memory").exists() {
        let mut config = *state.ledger.config();
        config.logical_cpus = PINNED_CPUS;
        state.ledger.set_config(config);
    }
    let probe_program = fixture.clone();
    state.missions = Some(Arc::new(
        MissionService::new(
            state.storage.clone(),
            ArtifactStore::new(state.storage.clone(), state.paths.missions_dir()),
        )
        .with_daemon_id(Id::parse(&state.daemon_id).unwrap())
        .with_binding_evidence(
            move |program, kind| {
                if program == probe_program && kind == RuntimeKind::Codex {
                    Ok("protocol-fixture-v1".into())
                } else {
                    Err(ProbeFailure::NotFound)
                }
            },
            move |binding, _, version| {
                if binding.program == fixture
                    && binding.runtime == RuntimeKind::Codex
                    && binding.provider_id == "openai"
                    && binding.auth_route == AuthRoute::Subscription
                    && binding.credential_ref.is_none()
                    && binding.endpoint_ref.is_none()
                    && version == Some("protocol-fixture-v1")
                {
                    let mut caps = fake_binding().capabilities;
                    caps.steer.supported = true;
                    caps.steer.reason_code = None;
                    caps
                } else {
                    capability_evidence::unclaimed()
                }
            },
        ),
    ));
}
