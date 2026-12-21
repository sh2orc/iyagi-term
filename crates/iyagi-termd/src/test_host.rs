//! 테스트 전용 호스트 값 — 실제 기계가 정하면 안 되는 것.
//!
//! `Daemon::start`는 `available_parallelism()`로 코어 수를 읽고, 원장의 CPU 슬롯 수는
//! 그 절반이다(`AdmissionConfig::cpu_slot_capacity`). CI 러너는 코어가 3–4개라 슬롯이
//! 1–2개뿐이라, 개발 기계에서 쓴 시나리오가 거기서만 `WaitCpuSlots`로 거절됐다.
//! 텔레메트리 바퀴는 매초 실제 호스트의 메모리·압력으로 표본을 덮어쓰므로, 시험이 심은
//! 넉넉한 표본도 그 바퀴 때문에 작은·바쁜 러너에서는 한 번의 틱 뒤 사라졌다.

use std::time::Duration;

use crate::state::DaemonState;

/// 이 시나리오들을 쓴 개발 기계의 코어 수(슬롯 6개).
pub(crate) const TEST_LOGICAL_CPUS: u32 = 12;

/// 얼린 텔레메트리의 기준 시간(1시간): 바퀴의 쉬는 시간과 표본의 유효 시간.
const FROZEN_MS: u64 = 3_600_000;

/// 시작 직후 도는 첫 바퀴가 끝나길 기다리는 상한.
const FIRST_TICK_WAIT: Duration = Duration::from_secs(2);

/// 데몬의 입장 정책에서 코어 수만 [`TEST_LOGICAL_CPUS`]로 바꾼 것.
pub(crate) fn admission_config(state: &DaemonState) -> term_core::AdmissionConfig {
    term_core::AdmissionConfig {
        logical_cpus: TEST_LOGICAL_CPUS,
        ..*state.ledger.config()
    }
}

/// `Daemon::start_with_setup`의 설치 함수로 쓴다: 원장의 CPU 슬롯이
/// [`TEST_LOGICAL_CPUS`]기준이 된다. 원장을 새로 만들지 않는다 — 그러면 시작 때 원장에
/// 실린 배치 정책(`config/dispatch-slo.json`)과 모델 기록이 함께 사라진다.
/// 메모리 여유는 각 시험의 `roomy_host`가 정한다.
pub(crate) fn developer_machine(state: &mut DaemonState) {
    state.ledger.set_config(admission_config(state));
}

/// `Daemon::start_with_setup`의 설치 함수로 쓴다: 텔레메트리 바퀴가 시작 직후의 한 번
/// 뒤로는 실제 호스트를 다시 보지 않으니, 시험이 심은 표본·압력이 남는다. 표본 유효
/// 시간도 [`FROZEN_MS`]로 늘린다 — 다시 오지 않는 표본을 3초만에 오래된 것으로 보면
/// 안 된다. 감시 스레드는 떨어져 돌아서(조인하지 않는다) 긴 쉼이 시험 끝을 막지 않는다.
pub(crate) fn freeze_telemetry(state: &mut DaemonState) {
    state.config.defaults.timing_ms.telemetry = FROZEN_MS;
    let mut config = *state.ledger.config();
    config.telemetry_stale_ms = FROZEN_MS;
    state.ledger.set_config(config);
}

/// [`freeze_telemetry`] 뒤에, 표본을 심기 전에 부른다: 시작 직후 도는 첫 바퀴가
/// 표본을 한 번 덮어쓴다. 바퀴가 이미 끝났으면 [`FIRST_TICK_WAIT`]만큼만 기다린다.
pub(crate) fn after_first_telemetry_tick(state: &DaemonState) {
    let sampled_at = |state: &DaemonState| {
        state
            .host
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .1
    };
    let first = sampled_at(state);
    let deadline = std::time::Instant::now() + FIRST_TICK_WAIT;
    while sampled_at(state) == first && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
}
