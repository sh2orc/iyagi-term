//! Daemon configuration: spec defaults + optional test overrides.
//!
//! Production values come from `term_contracts::defaults` (the typed mirror
//! of `docs/implementation/defaults.json`). Integration tests override a
//! small set (session limit, managed concurrency, idle-exit window,
//! admission thresholds) by pointing the `IYAGI_TEST_CONFIG` environment
//! variable at a JSON file:
//!
//! ```json
//! {"limits": {"sessions": 3, "managed_concurrency": 1},
//!  "timing_ms": {"idle_daemon_exit": 30000},
//!  "admission": {"critical_available_percent": 0}}
//! ```
//!
//! Overrides are folded into the effective `Defaults` copy so downstream
//! builders (`AdmissionConfig::from_defaults`, `QueueConfig::from_defaults`)
//! all see the same numbers.

use std::path::PathBuf;
use std::time::Duration;

use serde::Deserialize;
use term_contracts::defaults::{self, Defaults};

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    /// Effective spec defaults (overrides applied).
    pub defaults: Defaults,
    /// Scheduler pump cadence (implementation constant).
    pub scheduler_interval: Duration,
    /// Where the override file came from, if any (diagnostics only).
    pub override_source: Option<PathBuf>,
    /// O1 mission orchestration feature gate. Declaration (`Capabilities.
    /// mission_protocol`) follows this flag. On in every build profile since
    /// 2026-12-15: release builds serve AI missions as a preview, while the
    /// rest of the O18 release evidence stays open (IMPLEMENTATION_STATUS.md).
    /// `IYAGI_MISSION_PROTOCOL=0` turns it OFF in any profile (O1 ticket O01).
    pub missions_enabled: bool,
    /// 네트워크 끊김 자동 continue(auto_continue.rs): 세션 출력의 API 연결
    /// 오류 문구를 감지해 회복되면 `continue`를 보낸다. 사용자가 주문한
    /// 자동회복이라 기본값은 켬; IYAGI_TEST_CONFIG로 끌 수 있다.
    pub auto_continue: bool,
    /// 자동 continue의 인터넷 확인 주소. 테스트가 IYAGI_TEST_CONFIG로 로컬 서버를 가리켜 인터넷 없이
    /// 회복 시점을 정한다.
    pub auto_continue_probe_url: String,
    /// 연결당 미완료 `session.input` 완료 상한(ipc.rs). 종류별 독립 예산의
    /// 하나로, resize 예산과 함께 `limits.max_pending_*` 오버라이드로 낮춰
    /// 시험한다(기본 64).
    pub max_pending_inputs: usize,
    /// 연결당 미완료 `session.resize` 완료 상한(ipc.rs, 기본 64).
    pub max_pending_resizes: usize,
    /// retention 스윕 주기를 줄이는 시험 전용 레버(`timing_ms.retention_sweep`, 1초 이상). 릴리스 빌드는
    /// 이 값을 읽지 않는다. 없으면 제품 주기 그대로다(retention.rs: 시작 30초 뒤 처음, 그 뒤 1시간마다).
    pub retention_sweep: Option<Duration>,
}

const MAX_GUARD_CPU_CORES: u32 = 1024;

impl DaemonConfig {
    pub fn session_limit(&self) -> u32 {
        self.defaults.limits.sessions
    }
    pub fn managed_concurrency(&self) -> u32 {
        self.defaults.limits.managed_concurrency
    }
    pub fn journal_session_bytes(&self) -> u64 {
        self.defaults.limits.journal_session_bytes
    }
    pub fn journal_global_bytes(&self) -> u64 {
        self.defaults.limits.journal_global_bytes
    }
    /// defaults.json `journal_segment_bytes`(16 MiB): 롤링 저널 세그먼트
    /// 파일 크기의 상한(목표는 세션 상한/8, 이 값 이하).
    pub fn journal_segment_bytes(&self) -> u64 {
        self.defaults.limits.journal_segment_bytes.max(1)
    }
    /// defaults.json `journal_retention_days`(기본 7일) — 0도 최소 1일로
    /// 해석해 즉시 삭제 사이클을 만들지 않는다.
    pub fn journal_retention_days(&self) -> u32 {
        self.defaults.limits.journal_retention_days.max(1)
    }
    pub fn hello_timeout(&self) -> Duration {
        Duration::from_millis(self.defaults.timing_ms.hello_timeout.max(1))
    }
    pub fn rpc_timeout(&self) -> Duration {
        Duration::from_millis(self.defaults.timing_ms.rpc_timeout.max(1))
    }
    pub fn data_token_ttl(&self) -> Duration {
        Duration::from_millis(self.defaults.timing_ms.data_token_ttl.max(1))
    }
    pub fn gate_timeout(&self) -> Duration {
        Duration::from_millis(self.defaults.timing_ms.gate_timeout.max(1))
    }
    pub fn telemetry_interval(&self) -> Duration {
        Duration::from_millis(self.defaults.timing_ms.telemetry.max(1))
    }
    /// defaults.json `process_inventory`(2 s): 프로세스 트리 재열거 주기.
    /// 셸 세션 관측(08 §1)의 pid 공급자가 이 간격으로만 다시 훑는다.
    pub fn process_inventory_interval_ms(&self) -> u64 {
        self.defaults.timing_ms.process_inventory.max(1)
    }
    pub fn stop_grace(&self) -> Duration {
        Duration::from_millis(self.defaults.timing_ms.stop_grace.max(1))
    }
    pub fn idle_exit(&self) -> Duration {
        Duration::from_millis(self.defaults.timing_ms.idle_daemon_exit.max(1))
    }

    pub fn load() -> DaemonConfig {
        let defaults = defaults::load_spec_defaults().expect("spec defaults must be loadable");
        let mut config = DaemonConfig {
            defaults,
            scheduler_interval: Duration::from_millis(250),
            override_source: None,
            missions_enabled: missions_gate_default(),
            auto_continue: true,
            auto_continue_probe_url: crate::auto_continue::PROBE_URL.to_string(),
            max_pending_inputs: 64,
            max_pending_resizes: 64,
            retention_sweep: None,
        };
        if let Some(path) = std::env::var_os("IYAGI_TEST_CONFIG").map(PathBuf::from) {
            if let Ok(text) = std::fs::read_to_string(&path) {
                match serde_json::from_str::<OverrideFile>(&text) {
                    Ok(over) => {
                        over.apply_to(&mut config);
                        // Release builds honor this too (benchmarks, Windows
                        // CI), so a daemon under test limits must say so.
                        tracing::warn!(?path, "IYAGI_TEST_CONFIG overrides are active");
                        config.override_source = Some(path);
                    }
                    Err(e) => {
                        tracing::warn!(?path, error = %e, "ignored malformed IYAGI_TEST_CONFIG");
                    }
                }
            }
        }
        config
    }

    /// Admission config for this host's CPU count.
    pub fn admission_config(&self, logical_cpus: u32) -> term_core::AdmissionConfig {
        term_core::AdmissionConfig::from_defaults(&self.defaults, logical_cpus)
    }

    /// Queue config (capacity + aging).
    pub fn queue_config(&self) -> term_core::QueueConfig {
        term_core::QueueConfig::from_defaults(&self.defaults)
    }

    /// Pressure classifier config.
    pub fn pressure_config(&self) -> term_core::PressureConfig {
        term_core::PressureConfig::from_defaults(&self.defaults)
    }

    /// CPU saturation classifier config (spec `08-pressure-relief.md` §1).
    pub fn cpu_pressure_config(&self) -> term_core::CpuPressureConfig {
        term_core::CpuPressureConfig::from_defaults(&self.defaults)
    }

    /// Pressure-relief policy seed + release cadence (spec
    /// `08-pressure-relief.md` §2). The policy is only the *initial* value:
    /// `relief.set_policy` owns it from the first call on.
    pub fn relief_config(&self) -> ReliefConfig {
        ReliefConfig {
            policy: term_contracts::snapshot::ReliefPolicy {
                auto_yield: self.defaults.relief.auto_yield,
            },
            release_interval_ms: self.defaults.timing_ms.relief_release_interval.max(1),
        }
    }

    /// 08 §5: 가드 정책 초기값(명세 기본값 그대로).
    pub fn guard_policy(&self) -> term_contracts::snapshot::GuardPolicy {
        self.defaults.resource_guard.clone()
    }

    /// 08 §5: 이 호스트의 가드 정책 초기값. 명세 기본값(6코어·4 GiB)은
    /// 호스트 크기와 무관한 절대값이라, 논리 코어가 6개 이하인 호스트에서는
    /// "6코어 초과" 독점이 불가능해 양보가 아예 걸리지 않았고 8 GiB 호스트의
    /// 4 GiB는 RAM의 절반이었다. CPU 독점 한도는 논리 코어의 절반(2~1024),
    /// 메모리 한도는 RAM의 1/4을 2~8 GiB로 자른다. 총량을 모르면 메모리
    /// 한도는 명세 기본값을 둔다.
    pub fn guard_policy_for_host(
        &self,
        logical_cpus: u32,
        total_bytes: Option<u64>,
    ) -> term_contracts::snapshot::GuardPolicy {
        const GIB: u64 = 1024 * 1024 * 1024;
        let mut policy = self.guard_policy();
        policy.cpu_cores_limit = (logical_cpus / 2).clamp(2, MAX_GUARD_CPU_CORES);
        if let Some(total) = total_bytes.filter(|total| *total > 0) {
            let limit = (total / 4).clamp(2 * GIB, 8 * GIB);
            if let Ok(limit) = term_contracts::ids::U64String::new(limit) {
                policy.rss_limit_bytes = limit;
            }
        }
        policy
    }
}

/// `guard.set_policy` 값 검사. 범위 밖 값은 거부한다 — 예를 들어 메모리
/// 한도 "0"은 압력 WARNING에서 비포커스 워크로드를 전부 얼린다.
pub fn validate_guard_policy(policy: &term_contracts::snapshot::GuardPolicy) -> Result<(), String> {
    const MIB: u64 = 1024 * 1024;
    const TIB: u64 = 1024 * 1024 * MIB;
    if !(1..=MAX_GUARD_CPU_CORES).contains(&policy.cpu_cores_limit) {
        return Err(format!(
            "cpu_cores_limit must be between 1 and {MAX_GUARD_CPU_CORES}"
        ));
    }
    if !(256 * MIB..=TIB).contains(&policy.rss_limit_bytes.get()) {
        return Err("rss_limit_bytes must be between 256 MiB and 1 TiB".to_string());
    }
    for (name, value) in [
        ("sustain_ms", policy.sustain_ms.get()),
        ("rss_sustain_ms", policy.rss_sustain_ms.get()),
    ] {
        if !(1_000..=600_000).contains(&value) {
            return Err(format!("{name} must be between 1000 and 600000"));
        }
    }
    Ok(())
}

/// Startup values of the relief controller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReliefConfig {
    pub policy: term_contracts::snapshot::ReliefPolicy,
    /// `timing_ms.relief_release_interval` — NORMAL 회복 뒤 한 번에 하나씩
    /// 복원하는 간격.
    pub release_interval_ms: u64,
}

#[derive(Debug, Default, Deserialize)]
struct OverrideFile {
    #[serde(default)]
    limits: LimitsOverride,
    #[serde(default)]
    timing_ms: TimingOverride,
    /// Admission-threshold overrides (test-only lever: acceptance suites
    /// must not depend on the host's transient memory pressure — the loaded
    /// developer machine may legitimately sit at CRITICAL pressure).
    #[serde(default)]
    admission: AdmissionOverride,
    /// CPU saturation thresholds (spec `08-pressure-relief.md` §1). Relief
    /// acceptance suites force a deterministic level instead of waiting for
    /// the host to really saturate.
    #[serde(default)]
    cpu_pressure: CpuPressureOverride,
    /// `relief.auto_yield` initial value (08 §2).
    #[serde(default)]
    relief: ReliefOverride,
    /// 자동 continue on/off(auto_continue.rs).
    #[serde(default)]
    auto_continue: Option<bool>,
    #[serde(default)]
    auto_continue_probe_url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct CpuPressureOverride {
    warning_used_percent: Option<u64>,
    critical_used_percent: Option<u64>,
    recovery_used_percent: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
struct ReliefOverride {
    auto_yield: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
struct AdmissionOverride {
    host_reserve_min_bytes: Option<u64>,
    host_reserve_percent: Option<u64>,
    managed_budget_percent: Option<u64>,
    critical_available_percent: Option<u64>,
    critical_available_bytes: Option<u64>,
    warning_available_percent: Option<u64>,
    recovery_available_percent: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
struct LimitsOverride {
    sessions: Option<u32>,
    managed_concurrency: Option<u32>,
    queued_workloads: Option<u32>,
    journal_session_bytes: Option<u64>,
    journal_global_bytes: Option<u64>,
    journal_segment_bytes: Option<u64>,
    /// 연결당 pending 완료 예산(ipc.rs) — 제품 기본(64)에서 낮추는 시험 전용
    /// 레버. `DaemonConfig`에만 산다(spec defaults 미러는 그대로).
    max_pending_inputs: Option<u32>,
    max_pending_resizes: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
struct TimingOverride {
    hello_timeout: Option<u64>,
    rpc_timeout: Option<u64>,
    data_token_ttl: Option<u64>,
    gate_timeout: Option<u64>,
    telemetry: Option<u64>,
    idle_daemon_exit: Option<u64>,
    stop_grace: Option<u64>,
    relief_release_interval: Option<u64>,
    /// retention 스윕 주기(retention.rs) — 제품 주기(1시간)를 줄이는 시험 전용 레버. 스윕이 무엇을
    /// 지울지는 바꾸지 않는다. `DaemonConfig`에만 산다.
    retention_sweep: Option<u64>,
}

impl OverrideFile {
    fn apply_to(&self, d: &mut DaemonConfig) {
        let defaults = &mut d.defaults;
        if let Some(v) = self.limits.sessions {
            defaults.limits.sessions = v.max(1);
        }
        if let Some(v) = self.limits.managed_concurrency {
            defaults.limits.managed_concurrency = v.max(1);
        }
        if let Some(v) = self.limits.queued_workloads {
            defaults.limits.queued_workloads = v.max(1);
        }
        if let Some(v) = self.limits.journal_session_bytes {
            defaults.limits.journal_session_bytes = v.max(1);
        }
        if let Some(v) = self.limits.journal_global_bytes {
            defaults.limits.journal_global_bytes = v.max(1);
        }
        if let Some(v) = self.limits.journal_segment_bytes {
            defaults.limits.journal_segment_bytes = v.max(1);
        }
        if let Some(v) = self.timing_ms.hello_timeout {
            defaults.timing_ms.hello_timeout = v.max(1);
        }
        if let Some(v) = self.timing_ms.rpc_timeout {
            defaults.timing_ms.rpc_timeout = v.max(1);
        }
        if let Some(v) = self.timing_ms.data_token_ttl {
            defaults.timing_ms.data_token_ttl = v.max(1);
        }
        if let Some(v) = self.timing_ms.gate_timeout {
            defaults.timing_ms.gate_timeout = v.max(1);
        }
        if let Some(v) = self.timing_ms.telemetry {
            defaults.timing_ms.telemetry = v.max(1);
        }
        if let Some(v) = self.timing_ms.idle_daemon_exit {
            defaults.timing_ms.idle_daemon_exit = v.max(1);
        }
        if let Some(v) = self.timing_ms.stop_grace {
            defaults.timing_ms.stop_grace = v.max(1);
        }
        if let Some(v) = self.admission.host_reserve_min_bytes {
            defaults.admission.host_reserve_min_bytes = v;
        }
        if let Some(v) = self.admission.host_reserve_percent {
            defaults.admission.host_reserve_percent = v;
        }
        if let Some(v) = self.admission.managed_budget_percent {
            defaults.admission.managed_budget_percent = v.min(100);
        }
        if let Some(v) = self.admission.critical_available_percent {
            defaults.admission.critical_available_percent = v;
        }
        if let Some(v) = self.admission.critical_available_bytes {
            defaults.admission.critical_available_bytes = v;
        }
        if let Some(v) = self.admission.warning_available_percent {
            defaults.admission.warning_available_percent = v;
        }
        if let Some(v) = self.admission.recovery_available_percent {
            defaults.admission.recovery_available_percent = v;
        }
        if let Some(v) = self.timing_ms.relief_release_interval {
            defaults.timing_ms.relief_release_interval = v.max(1);
        }
        if let Some(v) = self.cpu_pressure.warning_used_percent {
            defaults.cpu_pressure.warning_used_percent = v;
        }
        if let Some(v) = self.cpu_pressure.critical_used_percent {
            defaults.cpu_pressure.critical_used_percent = v;
        }
        if let Some(v) = self.cpu_pressure.recovery_used_percent {
            defaults.cpu_pressure.recovery_used_percent = v;
        }
        if let Some(v) = self.relief.auto_yield {
            defaults.relief.auto_yield = v;
        }
        if let Some(v) = self.auto_continue {
            d.auto_continue = v;
        }
        if let Some(url) = &self.auto_continue_probe_url {
            d.auto_continue_probe_url = url.clone();
        }
        if let Some(v) = self.limits.max_pending_inputs {
            d.max_pending_inputs = v.max(1) as usize;
        }
        if let Some(v) = self.limits.max_pending_resizes {
            d.max_pending_resizes = v.max(1) as usize;
        }
        d.retention_sweep = test_sweep(self.timing_ms.retention_sweep, cfg!(debug_assertions));
    }
}

/// 시험용 retention 스윕 주기. 릴리스 빌드(`dev_build`가 거짓)는 읽지 않는다: 운영 데몬의 정리 주기는
/// 환경 변수로 바뀌지 않는다. 스윕 루프는 1초씩 잔다: 그보다 짧은 주기는 쉬지 않고 도는 루프가 되므로
/// 1초로 올린다.
fn test_sweep(ms: Option<u64>, dev_build: bool) -> Option<Duration> {
    ms.filter(|_| dev_build)
        .map(|ms| Duration::from_millis(ms.max(1000)))
}

/// O1 feature gate (ticket O01): on in every build profile, so a release
/// daemon serves the mission engine as a preview. `IYAGI_MISSION_PROTOCOL=0`
/// forces the gate off (used to prove the off-state leaves R1 untouched).
fn missions_gate_default() -> bool {
    std::env::var_os("IYAGI_MISSION_PROTOCOL")
        .map(|v| v != "0")
        .unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// IYAGI_TEST_CONFIG is process-global; tests touching it must not race.
    static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// 완화 수용 시험은 호스트가 실제로 포화하기를 기다릴 수 없다:
    /// `cpu_pressure`·`relief` 덮어쓰기로 level과 정책을 결정적으로 만든다.
    #[test]
    fn relief_and_cpu_pressure_overrides_apply() {
        let _guard = ENV_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("relief.json");
        std::fs::write(
            &path,
            r#"{"cpu_pressure":{"warning_used_percent":0,"critical_used_percent":200},
                "relief":{"auto_yield":false},
                "timing_ms":{"relief_release_interval":250}}"#,
        )
        .expect("write");
        std::env::set_var("IYAGI_TEST_CONFIG", &path);
        let cfg = DaemonConfig::load();
        std::env::remove_var("IYAGI_TEST_CONFIG");

        let relief = cfg.relief_config();
        assert!(!relief.policy.auto_yield);
        assert_eq!(relief.release_interval_ms, 250);
        // 0% WARNING 선이면 어떤 사용률이든 WARNING 후보다(2-sample 악화는
        // tracker가 따로 요구한다).
        let cpu = cfg.cpu_pressure_config();
        assert_eq!(
            cpu.classify(0.0, 8),
            Some(term_contracts::metrics::PressureLevel::Warning)
        );
    }

    /// 시험은 retention 스윕을 기다리지 않게 주기를 줄인다. 설정이 없으면 제품 주기 그대로고, 1초 아래는
    /// 1초로 올린다. 릴리스 빌드는 설정이 있어도 제품 주기 그대로다.
    #[test]
    fn retention_sweep_override_never_applies_to_release_builds() {
        let _guard = ENV_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
        assert_eq!(DaemonConfig::load().retention_sweep, None);
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("sweep.json");
        std::fs::write(&path, r#"{"timing_ms":{"retention_sweep":250}}"#).expect("write");
        std::env::set_var("IYAGI_TEST_CONFIG", &path);
        let cfg = DaemonConfig::load();
        std::env::remove_var("IYAGI_TEST_CONFIG");
        let second = Some(Duration::from_secs(1));
        assert_eq!(test_sweep(Some(250), true), second);
        assert_eq!(test_sweep(Some(250), false), None);
        // 이 시험 자체의 빌드: 설정 파일은 읽혔고, 주기는 개발 빌드에서만 바뀐다.
        assert!(cfg.override_source.is_some());
        let expected = if cfg!(debug_assertions) { second } else { None };
        assert_eq!(cfg.retention_sweep, expected);
    }

    #[test]
    fn overrides_apply_when_env_points_at_file() {
        let _guard = ENV_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("cfg.json");
        std::fs::write(
            &path,
            r#"{"limits":{"sessions":3,"managed_concurrency":1},"timing_ms":{"idle_daemon_exit":50}}"#,
        )
        .expect("write");
        // Scoped env var (single-writer for IYAGI_TEST_CONFIG in this process).
        std::env::set_var("IYAGI_TEST_CONFIG", &path);
        let cfg = DaemonConfig::load();
        std::env::remove_var("IYAGI_TEST_CONFIG");
        assert_eq!(cfg.session_limit(), 3);
        assert_eq!(cfg.managed_concurrency(), 1);
        assert_eq!(cfg.idle_exit(), Duration::from_millis(50));
        assert!(cfg.override_source.is_some());
        // The effective defaults feed admission too.
        let admission = cfg.admission_config(8);
        assert_eq!(admission.managed_concurrency, 1);
    }

    #[test]
    fn admission_overrides_relax_pressure_and_reserve_gates() {
        let _guard = ENV_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("relaxed.json");
        std::fs::write(
            &path,
            r#"{"admission":{"critical_available_percent":0,"critical_available_bytes":0,
                "warning_available_percent":0,"recovery_available_percent":0,
                "host_reserve_min_bytes":1,"host_reserve_percent":0,
                "managed_budget_percent":100}}"#,
        )
        .expect("write");
        std::env::set_var("IYAGI_TEST_CONFIG", &path);
        let cfg = DaemonConfig::load();
        std::env::remove_var("IYAGI_TEST_CONFIG");
        let pressure = cfg.pressure_config();
        // Even a starved host (available < 1 GiB, < 10%) classifies Normal.
        assert_eq!(
            pressure.classify(64 << 30, 512 << 20),
            term_contracts::metrics::PressureLevel::Normal
        );
        assert!(pressure.recovery_satisfied(64 << 30, 1));
        // Budget: 100% of total; reserve floor 1 byte.
        let admission = cfg.admission_config(8);
        assert_eq!(admission.managed_budget_bytes(10 << 30), 10 << 30);
        assert_eq!(admission.host_reserve_bytes(10 << 30), 1);
    }

    #[test]
    fn guard_policy_scales_with_the_host() {
        let _guard = ENV_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
        let cfg = DaemonConfig::load();
        const GIB: u64 = 1024 * 1024 * 1024;
        // 10코어·24 GiB(M4): 독점 한도 5코어, 메모리 한도 6 GiB.
        let mac = cfg.guard_policy_for_host(10, Some(24 * GIB));
        assert_eq!(mac.cpu_cores_limit, 5);
        assert_eq!(mac.rss_limit_bytes.get(), 6 * GIB);
        // 작은 호스트: 2코어 하한, 2 GiB 하한(8 GiB의 절반이던 4 GiB 대신).
        let small = cfg.guard_policy_for_host(2, Some(8 * GIB));
        assert_eq!(small.cpu_cores_limit, 2);
        assert_eq!(small.rss_limit_bytes.get(), 2 * GIB);
        // 큰 호스트: 8 GiB 상한.
        let big = cfg.guard_policy_for_host(32, Some(128 * GIB));
        assert_eq!(big.cpu_cores_limit, 16);
        assert_eq!(big.rss_limit_bytes.get(), 8 * GIB);
        // 총량을 모르면 메모리 한도는 명세 기본값.
        let unknown = cfg.guard_policy_for_host(8, None);
        assert_eq!(unknown.rss_limit_bytes, cfg.guard_policy().rss_limit_bytes);
        // 나머지 필드는 명세 그대로.
        assert_eq!(mac.sustain_ms, cfg.guard_policy().sustain_ms);
        assert_eq!(mac.auto_suspend, cfg.guard_policy().auto_suspend);
    }

    #[test]
    fn guard_defaults_can_be_reapplied_on_large_hosts() {
        let _guard = ENV_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
        let cfg = DaemonConfig::load();
        for cpus in [2048, 2050, 4096] {
            let policy = cfg.guard_policy_for_host(cpus, None);
            validate_guard_policy(&policy).unwrap();
            assert_eq!(policy.cpu_cores_limit, 1024);
        }
    }

    #[test]
    fn guard_policy_validation_rejects_out_of_range_values() {
        use term_contracts::ids::U64String;
        let ok = term_contracts::snapshot::GuardPolicy::default();
        assert!(validate_guard_policy(&ok).is_ok());
        let mut zero_rss = ok.clone();
        zero_rss.rss_limit_bytes = U64String::new(0).unwrap();
        assert!(validate_guard_policy(&zero_rss).is_err());
        let mut zero_cpu = ok.clone();
        zero_cpu.cpu_cores_limit = 0;
        assert!(validate_guard_policy(&zero_cpu).is_err());
        let mut fast = ok.clone();
        fast.rss_sustain_ms = U64String::new(10).unwrap();
        assert!(validate_guard_policy(&fast).is_err());
        let mut slow = ok;
        slow.sustain_ms = U64String::new(3_600_000).unwrap();
        assert!(validate_guard_policy(&slow).is_err());
    }
}
