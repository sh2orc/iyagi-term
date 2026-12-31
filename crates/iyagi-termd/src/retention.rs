//! Journal retention release loop (SOTA_GAP_REVIEW W1-2, 최소 버전).
//!
//! 전역 저널 예산(2 GiB, `GlobalJournalBudget`)이 종료된 세션의 저널을
//! 영구히 점유하던 결함의 마감: `journal_retention_days`(기본 7일)보다
//! 오래 마지막으로 쓰인 저널 중 다음 조건을 모두 만족하는 것을 골라
//! 파일을 삭제하고 예산을 방출한다.
//!
//! - 소유 워크로드가 종료 상태(SUCCEEDED/FAILED/CANCELLED/INTERRUPTED)
//! - `pinned = 0` (사용자 고정 저널은 절대 지우지 않는다)
//! - actor가 아직 살아 있거나 뷰가 붙어 있는 세션이 아님(재생/재연결 중
//!   삭제 금지). 예전에는 "레지스트리에 있으면 무조건 건너뜀"이었는데,
//!   레지스트리가 삭제 경로 없이 자라기만 하던 시절 이 조건은 데몬 자신의
//!   세션 전부를 영구히 제외시켜 전역 예산이 한 번도 방출되지 않았다.
//!
//! 삭제 판정은 파일의 **마지막 쓰기 시각**(mtime)을 기준으로 한다 —
//! 세션 생성 시각이 아니라 실제 출력이 멈춘 시각이 보존 기간의 기준이다.
//! DB 행이 없거나 이미 'deleted'로 닫힌 세션의 남은 파일(고아 런)은 어떤
//! RPC로도 닿을 수 없으므로 같은 기준으로 지운다.
//!
//! **공간 압력.** 기동 시 전역 예산은 디스크에 남은 저널 바이트로 시드된다.
//! 이전 세대 데몬은 매번 0에서 시작해 상한을 넘겨 쌓았을 수 있으므로, 시드된
//! 예산이 처음부터 상한에 닿으면 새 저널의 헤더조차 예약되지 않아 모든 세션
//! 시작이 실패한다. 그래서 사용량이 높은 수위(상한의 90%)를 넘으면 보존
//! 기간과 무관하게 가장 오래된 것부터(고아 런 먼저, 그다음 종료·비고정·
//! 비활성 세션) 지워 낮은 수위(80%)까지 내린다. 세션을 받기 전 기동 경로에서
//! 한 번, 이후 이 스레드가 1분마다 확인한다.
//!
//! **방출 단위.** 예산 방출은 항상 이번에 실제로 지운 파일의 디스크
//! 바이트다. 시드는 파일 크기를 세고 writer는 쓴 만큼 예약하므로, DB의
//! `journal_bytes`(마지막 동기화 값)를 방출하면 단위가 섞여 예산이 조용히
//! 어긋난다. 이미 없는 파일에 대한 방출은 0이다.
//!
//! 디스크 여유 협상·정책 UI는 Wave 2가 맡는다.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use term_contracts::ids::SessionId;
use term_contracts::intervention::{InterventionKind, InterventionReport};
use term_contracts::metrics::{DiskSample, HostSample, MetricQuality};
use term_storage::SessionRecord;

use crate::governance_ledger::GovernanceLedger;
use crate::sessions::JournalInner;
use crate::state::DaemonState;

/// 스윕 주기(1시간)와 시작 지연(30초 — 시작 직후 다른 초기화와 경합하지
/// 않게 한다).
const TICK: Duration = Duration::from_secs(60 * 60);
const INITIAL_DELAY: Duration = Duration::from_secs(30);
/// 스윕 사이의 공간 압력 확인 주기. 수위 아래면 잠금 한 번으로 끝난다.
const PRESSURE_CHECK: Duration = Duration::from_secs(60);
/// 고정·활성 저널뿐이라 수위 아래로 내리지 못한 뒤의 재확인 주기. 그사이
/// 끝난 세션이 축출 대상이 될 수 있으므로 다음 스윕(1시간)까지 기다리지
/// 않는다 — 기다리면 그동안 새 저널 헤더 예약이 모두 JOURNAL_LIMIT로
/// 실패한다. 매분이 아니라 몇 분 간격인 것은 실패 경고 로그를 줄이기 위해서다.
const PRESSURE_STUCK_RECHECK: Duration = Duration::from_secs(5 * 60);
/// 전역 예산 사용량이 상한의 이 비율(%)을 넘으면 공간 압력 축출을 시작한다.
const PRESSURE_HIGH_PERCENT: u64 = 90;
/// 축출은 이 비율(%)까지 내린다 — 수위 바로 아래에서 멈춰 매분 다시 넘는
/// 진동을 막고, 새 세션이 쓸 여유를 남긴다.
const PRESSURE_LOW_PERCENT: u64 = 80;
/// 데이터 볼륨의 실제 남은 바이트 하한. 이보다 적으면 정기 스윕과 무관하게
/// 즉시 정리를 돈다(전체 다운 사고의 실제 방아쇠였던 디스크 가득 참 대응).
const DISK_HEADROOM_FLOOR_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// 바닥 아래가 이어지는 동안의 상기 경고 간격. 확인은 매분이지만 경고는
/// 진입·회복 때와 이 간격마다만 남긴다(매분 같은 경고가 하루 수백 줄 쌓였다).
const HEADROOM_REMIND_EVERY: Duration = Duration::from_secs(60 * 60);
/// 바닥 아래가 점검 이만큼 이어져야 사용자에게 알린다. 첫 점검이 정리를 돌리므로, 그걸로
/// 풀리거나 빌드가 잠깐 스친 하락은 조용히 지나간다.
const DISK_LOW_CONFIRM_CHECKS: u32 = 2;
/// 여유가 점검 이만큼(약 10분) 이어져야 다음 하락을 새로 알린다. 빌드가 바닥을 오르내리는
/// 동안 같은 알림이 쌓이지 않게 한다.
const DISK_LOW_REARM_CHECKS: u32 = 10;

/// Supervised loop body (`supervisor::spawn_supervised`).
pub fn run(state: Arc<DaemonState>) {
    // 종료 신호 수신기는 루프 밖에서 한 번만 만든다(재시작마다 새로 만든다).
    let shutdown = state.shutdown.subscribe();
    let mut notices = FailureNotices::default();
    crate::terminal_project::expire_deleted(&state);
    // 시험은 스윕을 기다리지 않게 주기를 줄인다(config.rs `retention_sweep`). 없으면 제품 주기 그대로다.
    let tick = state.config.retention_sweep.unwrap_or(TICK);
    std::thread::sleep(INITIAL_DELAY.min(tick));
    while !*shutdown.borrow() {
        sweep(&state);
        // 고정·활성 저널뿐이라 수위 아래로 내리지 못했으면 재확인 간격만
        // 늘린다(매분 같은 열거와 경고를 반복하지 않게). 멈추지는 않는다:
        // 그사이 끝난 세션은 축출 대상이 된다.
        let mut pressure_stuck = !relieve_space_pressure(&state);
        // 종료 신호를 TICK 전에 반응할 수 있게 1초씩 잘게 잔다.
        for second in 1..=tick.as_secs() {
            if *shutdown.borrow() {
                return;
            }
            std::thread::sleep(Duration::from_secs(1));
            if second.is_multiple_of(60) {
                crate::terminal_project::expire_deleted(&state);
            }
            let every = if pressure_stuck {
                PRESSURE_STUCK_RECHECK
            } else {
                PRESSURE_CHECK
            };
            if second.is_multiple_of(every.as_secs()) && second < tick.as_secs() {
                pressure_stuck = !check(&state, &mut notices);
            }
        }
    }
}

/// 스윕 사이의 정기 점검 — 루프가 [`PRESSURE_CHECK`](풀리지 않으면
/// [`PRESSURE_STUCK_RECHECK`])마다 돌리는 몸통 그대로. 공간 압력을 풀었는가를
/// 돌려준다(못 풀었으면 루프가 재확인 간격을 바꾼다).
pub(crate) fn check(state: &Arc<DaemonState>, notices: &mut FailureNotices) -> bool {
    let relieved = relieve_space_pressure(state);
    relieve_disk_headroom(state);
    report_disk_low(state, &mut notices.disk_low);
    report_journal_failures(state, &mut notices.journal);
    report_ledger_failure(state, &mut notices.ledger);
    relieved
}

/// 한 번의 정리 사이클. 개별 항목 실패는 건너뛰고 계속한다 — retention는
/// 스스로 데몬을 멈추지 않는다.
fn sweep(state: &Arc<DaemonState>) {
    sweep_journals(state);
    // A summary lives as long as the output it describes.
    state
        .summary
        .retain_sessions(|id| !output_is_gone(state, id));
    // lifecycle_events도 같은 틱에 정리한다(W2): 최근 5,000건만 유지.
    if let Err(error) = state.storage.prune_lifecycle_events(LIFECYCLE_KEEP_RECENT) {
        tracing::warn!(%error, "lifecycle_events prune failed");
    }
    // 에이전트 세션 목록도 같은 틱에 정리한다(02 §8).
    match state
        .storage
        .prune_agent_sessions(AGENT_SESSION_MAX_AGE_DAYS, AGENT_SESSION_KEEP_AT_MOST)
    {
        Ok(0) => {}
        Ok(pruned) => tracing::info!(pruned, "agent sessions pruned"),
        Err(error) => tracing::warn!(%error, "agent_sessions prune failed"),
    }
    prune_orchestration(state);
    // 쉬고 있는 세션의 닫힌 세그먼트를 gzip으로 바꾼다(디스크 ~6배).
    compress_idle_segments(state);
    // 종료된 미션의 오래된 작업공간을 같은 조건으로 자동 정리한다.
    if let Some(missions) = &state.missions {
        missions.sweep_stale_workspaces(WORKSPACE_IDLE);
        // 어떤 기록도 가리키지 않는 저장 사본과 중복 결과 참조도 같은 기한 뒤 지운다.
        match missions.sweep_leftovers(WORKSPACE_IDLE) {
            Ok(swept) if swept == Default::default() => {}
            Ok(swept) => tracing::info!(?swept, "mission leftovers removed"),
            Err(error) => tracing::warn!(%error, "mission leftovers sweep failed"),
        }
        // 끝난 AI 작업의 본문은 보존 기간 뒤 만료한다(01 §6).
        let cutoff = term_storage::time::iso8601_days_ago(MISSION_CONTENT_DAYS);
        match missions.expire_ended_content(&cutoff) {
            Ok((0, _)) => {}
            Ok((artifacts, bytes)) => {
                tracing::info!(artifacts, bytes, "ended missions' content expired")
            }
            Err(error) => tracing::warn!(%error, "ended missions' content expiry failed"),
        }
    }
    // 미션 진행 화면이 남긴 표시용 사본(`mission.activity` 창)도 지운다.
    if let Some(missions) = &state.missions {
        match missions.sweep_display_bodies() {
            Ok(0) => {}
            Ok(removed) => tracing::info!(removed, "mission display bodies removed"),
            Err(error) => tracing::warn!(%error, "mission display body sweep failed"),
        }
    }
}

fn sweep_journals(state: &DaemonState) {
    let days = state.config.journal_retention_days();
    let Some(cutoff) = SystemTime::now().checked_sub(Duration::from_secs(u64::from(days) * 86_400))
    else {
        return;
    };
    let candidates = match state.storage.terminal_unpinned_sessions() {
        Ok(list) => list,
        Err(error) => {
            tracing::warn!(%error, "journal retention query failed");
            return;
        }
    };
    // 저널 디렉터리는 스윕마다 한 번만 열거한다(세션마다 열거하면
    // O(세션 × 파일)이다).
    let Some(runs) = journal_runs(&state.paths.journals_dir(), None) else {
        return;
    };
    let mut removed = 0usize;
    let mut released = 0u64;
    for record in &candidates {
        let run = runs.get(record.id.as_str());
        if keep_for_retention(run, cutoff) {
            continue;
        }
        if let Some(bytes) = evict_session(state, record, run) {
            removed += 1;
            released += bytes;
        }
    }
    // 고아 런도 같은 보존 기간을 따른다.
    for (id, run) in orphan_runs(state, &runs, &candidates) {
        if !keep_for_retention(Some(run), cutoff) {
            removed += 1;
            released += evict_orphan(state, id, run);
        }
    }
    if removed > 0 {
        tracing::info!(
            removed,
            released_bytes = released,
            "journal retention sweep done"
        );
    }
}

/// 미션 오케스트레이션 테이블 정리: housekeeping 이벤트는 미션별 꼬리만,
/// dedupe 요청은 보존 기간만 남긴다. 개수가 많으면 한 번 VACUUM으로 파일
/// 크기까지 돌려준다(성공 1회).
fn prune_orchestration(state: &Arc<DaemonState>) {
    match state
        .storage
        .prune_mission_retention(MISSION_EVENT_TAIL, MISSION_REQUEST_MAX_AGE_DAYS)
    {
        Ok(pruned) => {
            let removed = pruned.housekeeping_events + pruned.requests;
            if removed > 0 {
                tracing::info!(
                    events = pruned.housekeeping_events,
                    requests = pruned.requests,
                    "orchestration retention prune done"
                );
            }
            if removed >= VACUUM_TRIGGER_ROWS && vacuum_once(state) {
                tracing::info!("orchestration tables vacuumed after heavy prune");
            }
        }
        Err(error) => tracing::warn!(%error, "orchestration retention prune failed"),
    }
}

/// 저널 경로에 맞는 가장 긴 마운트 경로를 고른다(경로 구성 요소 기준).
fn journal_disk_for_path<'a>(disks: &'a [DiskSample], target: &Path) -> Option<&'a DiskSample> {
    disks
        .iter()
        // An empty path is a prefix of every path, but identifies no volume.
        .filter(|disk| !disk.mount.is_empty() && target.starts_with(Path::new(&disk.mount)))
        .max_by_key(|disk| disk.mount.len())
}

/// An observed headroom check, not a disk reservation. The sampler exposes
/// refresh-attempt age, but its collector may not report refresh failures.
fn journal_disk_eligible(disks: &[DiskSample], target: &Path, disk_age_ms: Option<u64>) -> bool {
    let Some(age) = disk_age_ms else {
        return false;
    };
    if age >= term_platform::telemetry::DISK_CAPACITY_INTERVAL_MS {
        return false;
    }
    let Some(disk) = journal_disk_for_path(disks, target) else {
        return false;
    };
    if disks
        .iter()
        .filter(|candidate| candidate.mount == disk.mount)
        .count()
        != 1
    {
        return false;
    }
    if !matches!(
        disk.free_bytes.quality,
        MetricQuality::Measured | MetricQuality::Estimated
    ) || !matches!(
        disk.capacity_bytes.quality,
        MetricQuality::Measured | MetricQuality::Estimated
    ) {
        return false;
    }
    match (&disk.free_bytes.value, &disk.capacity_bytes.value) {
        (Some(free), Some(capacity)) => {
            capacity.get() > 0
                && free.get() <= capacity.get()
                && free.get() >= DISK_HEADROOM_FLOOR_BYTES
        }
        _ => false,
    }
}

pub(crate) fn placement_journal_disk_ready(state: &DaemonState) -> bool {
    placement_journal_disk_observation(state).is_some()
}

pub(crate) fn placement_journal_disk_observation(
    state: &DaemonState,
) -> Option<term_core::reservation::DiskObservation> {
    placement_journal_disk_observation_with_clock(state, || state.now_ms())
}

fn placement_journal_disk_observation_with_clock(
    state: &DaemonState,
    clock: impl FnOnce() -> u64,
) -> Option<term_core::reservation::DiskObservation> {
    let host = state.host.lock().unwrap_or_else(|p| p.into_inner());
    // A caller may wait for the sample mutex long enough for disk data to
    // expire. Calculate its age only after that wait has completed.
    let now = clock();
    let sample = host.0.as_ref()?;
    placement_journal_disk_from_sample(sample, host.1, now, &state.paths.journals_dir())
}

pub(crate) fn placement_journal_disk_from_sample(
    sample: &HostSample,
    sampled_at: u64,
    now: u64,
    journal_dir: &Path,
) -> Option<term_core::reservation::DiskObservation> {
    let age = now.checked_sub(sampled_at).and_then(|elapsed| {
        sample
            .disk_sample_age_ms
            .and_then(|disk_age| disk_age.checked_add(elapsed))
    });
    if !journal_disk_eligible(&sample.disks, journal_dir, age) {
        return None;
    }
    let disk = journal_disk_for_path(&sample.disks, journal_dir)?;
    Some(term_core::reservation::DiskObservation {
        mount: disk.mount.clone(),
        free_bytes: disk.free_bytes.value.as_ref()?.get(),
        floor_bytes: DISK_HEADROOM_FLOOR_BYTES,
    })
}

/// The matching mount, not the private journal directory, can be shared with clients.
pub(crate) fn journal_disk_mount(state: &DaemonState) -> Option<String> {
    let host = state.host.lock().unwrap_or_else(|p| p.into_inner());
    let sample = host.0.as_ref()?;
    journal_disk_for_path(&sample.disks, &state.paths.journals_dir()).map(|disk| disk.mount.clone())
}

fn disk_free_bytes(state: &DaemonState) -> Option<u64> {
    let host = state.host.lock().unwrap_or_else(|p| p.into_inner());
    let sample = host.0.as_ref()?;
    journal_disk_for_path(&sample.disks, &state.paths.journals_dir())
        .and_then(|disk| disk.free_bytes.value.as_ref().map(|v| v.get()))
}

/// `(free, floor)` when the disk holding `dir` is measured below the floor the
/// journals use. `None` also when it was not measured: a caller that only
/// avoids starting work on a full disk must not stall on a missing reading.
pub(crate) fn disk_headroom_short(state: &DaemonState, dir: &Path) -> Option<(u64, u64)> {
    let host = state.host.lock().unwrap_or_else(|p| p.into_inner());
    disk_short_in(&host.0.as_ref()?.disks, dir)
}

fn disk_short_in(disks: &[DiskSample], dir: &Path) -> Option<(u64, u64)> {
    let disk = journal_disk_for_path(disks, dir)?;
    let free = disk.free_bytes.value.as_ref()?.get();
    (free < DISK_HEADROOM_FLOOR_BYTES).then_some((free, DISK_HEADROOM_FLOOR_BYTES))
}

/// 실제 디스크 여유가 바닥 이하로 떨어지면 시간당 스윕을 기다리지 않고
/// 즉시 반응한다: 저널 연령 정리 + 오케스트레이션 정리를 돌린다. 경고는
/// 상태가 바뀔 때(바닥 아래로 진입·회복)와 [`HEADROOM_REMIND_EVERY`]마다만
/// 남긴다([`HeadroomAlarm`]). 살아 있는 세션은 절대 건드리지 않는다(삭제
/// 판정은 [`sweep`]의 규칙: 종료·비고정·비활성). 이 반응이 디스크를 다
/// 채우지는 못해도 증가를 멈추고 다음 스윕까지의 창을 벌어 준다.
pub(crate) fn relieve_disk_headroom(state: &Arc<DaemonState>) {
    let Some(free) = disk_free_bytes(state) else {
        return;
    };
    let below = free < DISK_HEADROOM_FLOOR_BYTES;
    let alarm = HEADROOM_ALARM
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .observe(below, std::time::Instant::now());
    match alarm {
        HeadroomLog::Enter => tracing::warn!(
            free_bytes = free,
            floor_bytes = DISK_HEADROOM_FLOOR_BYTES,
            "disk headroom below floor — running early retention passes until it recovers"
        ),
        HeadroomLog::Remind => tracing::warn!(
            free_bytes = free,
            floor_bytes = DISK_HEADROOM_FLOOR_BYTES,
            "disk headroom still below floor"
        ),
        HeadroomLog::Leave => tracing::info!(
            free_bytes = free,
            floor_bytes = DISK_HEADROOM_FLOOR_BYTES,
            "disk headroom back above floor"
        ),
        HeadroomLog::Quiet => {}
    }
    if !below {
        return;
    }
    sweep(state);
    prune_orchestration(state);
}

/// 저장 실패 알림의 회차 상태. 디스크가 가득 차면 열린 터미널마다 flush가 함께
/// 실패한다. 저마다 알리면 같은 알림이 열린 터미널 수만큼 쌓이므로 회차마다 한 번만
/// 알린다.
#[derive(Default)]
pub(crate) struct FailureNotice {
    /// 이 회차에 이미 알렸다.
    reported: bool,
}

impl FailureNotice {
    /// 이번 점검에서 알릴지 정한다. `failing`은 실패 중인 세션이 하나라도 있는가,
    /// `fresh`는 이번에 처음 실패한 세션이(알림 후보가) 있는가.
    fn decide(&mut self, failing: bool, fresh: bool) -> bool {
        if !failing {
            // 아무도 실패하고 있지 않다 — 회차가 끝났다. 다음 실패는 다시 알린다.
            self.reported = false;
            return false;
        }
        if !fresh || self.reported {
            return false;
        }
        self.reported = true;
        true
    }
}

/// 디스크 부족 알림의 회차 상태([`DISK_LOW_CONFIRM_CHECKS`], [`DISK_LOW_REARM_CHECKS`]).
#[derive(Default)]
pub(crate) struct DiskLowNotice {
    /// 연달아 바닥 아래였던 점검 수.
    below: u32,
    /// 연달아 바닥 위였던 점검 수.
    above: u32,
    /// 이 회차에 이미 알렸다.
    reported: bool,
}

impl DiskLowNotice {
    /// 점검 하나를 세고, 이번에 알릴지 돌려준다.
    fn observe(&mut self, below: bool) -> bool {
        if !below {
            self.below = 0;
            self.above = self.above.saturating_add(1);
            if self.above >= DISK_LOW_REARM_CHECKS {
                self.reported = false;
            }
            return false;
        }
        self.above = 0;
        self.below = self.below.saturating_add(1);
        if self.reported || self.below < DISK_LOW_CONFIRM_CHECKS {
            return false;
        }
        self.reported = true;
        true
    }
}

/// 유지보수 루프 하나(데몬 하나)가 들고 있는 회차 상태 — 저널과 감사 원장은 따로
/// 센다(원장은 가드가 움직일 때만 쓰여서 함께 실패하지 않을 수 있다). 루프의 소유로
/// 두었으므로 시험은 저마다 자기 상태로 돌린다.
#[derive(Default)]
pub(crate) struct FailureNotices {
    disk_low: DiskLowNotice,
    journal: FailureNotice,
    ledger: FailureNotice,
}

/// 디스크 여유가 바닥 아래로 이어지면 저장이 실패하기 전에 알린다. 실제 로그에서 저장
/// 실패 네 번 중 세 번은 바닥 아래로 내려간 지 한 시간이 넘은 뒤였다. 측정값이 없으면
/// 세지 않는다.
fn report_disk_low(state: &Arc<DaemonState>, notice: &mut DiskLowNotice) {
    let Some(free) = disk_free_bytes(state) else {
        return;
    };
    if !notice.observe(free < DISK_HEADROOM_FLOOR_BYTES) {
        return;
    }
    // 0.1 GiB 단위로 내림한다 — 반올림하면 1.96 GiB가 "2 GiB 아래(2.0 GiB)"가 된다.
    let tenths = free.saturating_mul(10) >> 30;
    let free_text = format!("{}.{} GiB", tenths / 10, tenths % 10);
    let report = storage_failure_report(StorageFailure::DiskLow, None, &free_text, unix_time_ms());
    post_failure_report(state, report, StorageFailure::DiskLow, &free_text);
}

/// 저널 flush가 실패하고 있는 세션을 사용자에게 알린다 — `intervention.reported`
/// (계약 그대로, 종류는 Notification). 그동안 앱이 다시 시작되면 최근 출력이 기록에서
/// 빠지는데, 지금까지는 로그만 남겼다. 디스크 실패 회차마다 한 번만(열린 터미널이
/// 여럿이고 실패가 이어져도 쌓지 않는다). 잠금은 겹치게 잡지 않는다 — 세션 표에서
/// 저널 핸들을 복사한 뒤 저널을 잡는다(`flush_now`의 대화형 경로와 같은 순서).
/// 감사 원장(가드·완화가 걸어 둔 자원 조작의 기록)의 쓰기가 실패하고 있으면 같은
/// 경로로 알린다 — 회차마다 한 번. 그동안 앱이 비정상 종료되면 마지막 조작이 다음
/// 시작 때 풀리지 않을 수 있다.
pub(crate) fn report_ledger_failure(state: &Arc<DaemonState>, notice: &mut FailureNotice) {
    let Some(reason) = ledger_failure_to_report(&state.governance_ledger, notice) else {
        return;
    };
    let report = storage_failure_report(StorageFailure::Ledger, None, &reason, unix_time_ms());
    post_failure_report(state, report, StorageFailure::Ledger, &reason);
}

/// 이번 점검에서 알릴 감사 원장의 쓰기 실패 사유 — 없으면 None.
pub(crate) fn ledger_failure_to_report(
    ledger: &GovernanceLedger,
    notice: &mut FailureNotice,
) -> Option<String> {
    let failing = ledger.is_write_failing();
    let fresh = ledger.take_unreported_write_failure();
    if notice.decide(failing, fresh.is_some()) {
        fresh
    } else {
        None
    }
}

/// 알림 링에 넣고 접속한 화면에 브로드캐스트한다(`DaemonState::report_intervention`).
fn post_failure_report(
    state: &Arc<DaemonState>,
    report: InterventionReport,
    kind: StorageFailure,
    reason: &str,
) {
    match state.report_intervention(report) {
        Ok(Some(_)) => tracing::info!(
            failure = kind.notification_type(),
            reason = %reason,
            "storage failure reported to the UI"
        ),
        // 같은 id가 이미 알림 링에 있다 — 중복으로 묵살된 것뿐이다.
        Ok(None) => {}
        Err(error) => tracing::warn!(%error, "storage failure report was rejected"),
    }
}

fn unix_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn report_journal_failures(state: &Arc<DaemonState>, notice: &mut FailureNotice) {
    let journals: Vec<(SessionId, Arc<Mutex<JournalInner>>)> = {
        let sessions = state.sessions.lock().unwrap_or_else(|p| p.into_inner());
        sessions
            .iter()
            .filter_map(|(id, entry)| {
                entry
                    .journal_inner
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clone()
                    .map(|inner| (id.clone(), inner))
            })
            .collect()
    };
    let Some((session_id, reason)) = journal_failure_to_report(&journals, notice) else {
        return;
    };
    let report = storage_failure_report(
        StorageFailure::Journal,
        Some(&session_id),
        &reason,
        unix_time_ms(),
    );
    post_failure_report(state, report, StorageFailure::Journal, &reason);
}

/// 이번 점검에서 알릴 실패 하나 — 처음 실패한 세션과 그 사유. 없으면 None.
/// 알림 후보는 모두 거둔다: 첫 번째 것만 알리고 같은 회차의 다른 세션 것은 버린다.
pub(crate) fn journal_failure_to_report(
    journals: &[(SessionId, Arc<Mutex<JournalInner>>)],
    notice: &mut FailureNotice,
) -> Option<(SessionId, String)> {
    let mut any_failing = false;
    let mut first_fresh: Option<(SessionId, String)> = None;
    for (session_id, inner) in journals {
        let (failing, fresh) = {
            let mut inner = inner.lock().unwrap_or_else(|p| p.into_inner());
            let failing = inner.is_flush_failing();
            let fresh = inner.take_unreported_flush_failure();
            (failing, fresh)
        };
        any_failing |= failing;
        if first_fresh.is_none() {
            if let Some(reason) = fresh {
                first_fresh = Some((session_id.clone(), reason));
            }
        }
    }
    if notice.decide(any_failing, first_fresh.is_some()) {
        first_fresh
    } else {
        None
    }
}

/// 저장 실패와 그 예고의 종류. 모두 같은 경로(`intervention.reported`, 종류 Notification)로
/// 가고 화면은 `notification_type`으로 가른다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StorageFailure {
    /// 터미널 기록(저널)의 flush — 처음 실패한 세션 하나에 연결한다.
    Journal,
    /// 자원 조작의 감사 원장 쓰기 — 세션이 없다.
    Ledger,
    /// 아직 실패 전이다: 디스크 여유가 바닥 아래로 이어진다. 세션이 없고, 사유 자리에
    /// 남은 크기를 싣는다.
    DiskLow,
}

impl StorageFailure {
    /// 알림 id의 머리 — 회차마다 시각을 붙여 구분한다(알림 링은 같은 id를 묵살한다).
    fn id_prefix(self) -> &'static str {
        match self {
            Self::Journal => "journal-flush-failed",
            Self::Ledger => "ledger-write-failed",
            Self::DiskLow => "disk-low",
        }
    }

    fn title(self) -> &'static str {
        match self {
            Self::Journal => "Terminal history is not being saved",
            Self::Ledger => "The resource ledger is not being saved",
            Self::DiskLow => "Free disk space is low",
        }
    }

    fn notification_type(self) -> &'static str {
        match self {
            Self::Journal => "journal_flush_failed",
            Self::Ledger => "ledger_write_failed",
            Self::DiskLow => "disk_low",
        }
    }
}

/// 저장 실패 알림 한 건. 문구는 받는 화면이 언어별로 다시 쓴다(`notification_type`으로
/// 가른다) — 여기 있는 영어는 그렇게 못 하는 옛 화면과 로그용이다.
pub(crate) fn storage_failure_report(
    kind: StorageFailure,
    session_id: Option<&SessionId>,
    reason: &str,
    now_ms: u64,
) -> InterventionReport {
    // 회차마다 다른 id — 알림 링은 같은 id를 중복으로 묵살한다.
    let report_id = match session_id {
        Some(session_id) => {
            format!("{}:{}:{now_ms}", kind.id_prefix(), session_id.as_str())
        }
        None => format!("{}:{now_ms}", kind.id_prefix()),
    };
    InterventionReport {
        report_id,
        kind: InterventionKind::Notification,
        title: kind.title().to_string(),
        // 사유만 싣는다(예: `disk full while writing journal …`) — 설명은 받는 화면이
        // 언어별로 붙인다. 옛 화면은 제목과 사유만 보여도 뜻이 통한다.
        detail: Some(bound_detail(reason)),
        session_hint: None,
        notification_type: Some(kind.notification_type().to_string()),
        source: "iyagi-termd".to_string(),
        pty_session_id: session_id.map(|session_id| session_id.to_string()),
        workload_id: None,
        ancestor_pids: Vec::new(),
    }
}

/// 알림 본문 한도(`InterventionReport::validate`의 2000바이트) 안에서 char 경계로
/// 자른다 — 거절당한 알림은 아무에게도 보이지 않는다.
fn bound_detail(text: &str) -> String {
    const MAX: usize = 1900;
    if text.len() <= MAX {
        return text.to_string();
    }
    let mut end = MAX;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

/// 디스크 여유 경고의 상태 기계. 확인(매분, 저널 열기 실패 때)마다 바닥
/// 아래인지 받아 무엇을 로그에 남길지 정한다. 데몬 하나에 디스크 하나라
/// 프로세스 전역 하나로 충분하다(로그 전용 상태).
#[derive(Debug)]
struct HeadroomAlarm {
    /// 바닥 아래로 들어간 뒤 마지막으로 경고한 시각. `None`이면 정상.
    warned_at: Option<std::time::Instant>,
}

/// [`HeadroomAlarm::observe`]가 고른 로그.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeadroomLog {
    /// 바닥 아래로 막 들어갔다.
    Enter,
    /// 바닥 아래가 상기 간격 이상 이어졌다.
    Remind,
    /// 바닥 위로 돌아왔다.
    Leave,
    /// 남길 것이 없다.
    Quiet,
}

static HEADROOM_ALARM: std::sync::Mutex<HeadroomAlarm> =
    std::sync::Mutex::new(HeadroomAlarm { warned_at: None });

impl HeadroomAlarm {
    fn observe(&mut self, below: bool, now: std::time::Instant) -> HeadroomLog {
        match (below, self.warned_at) {
            (true, None) => {
                self.warned_at = Some(now);
                HeadroomLog::Enter
            }
            (true, Some(at)) if now.saturating_duration_since(at) >= HEADROOM_REMIND_EVERY => {
                self.warned_at = Some(now);
                HeadroomLog::Remind
            }
            (false, Some(_)) => {
                self.warned_at = None;
                HeadroomLog::Leave
            }
            _ => HeadroomLog::Quiet,
        }
    }
}

/// 데몬 수명당 한 번의 VACUUM. 읽기 풀과의 경합으로 BUSY가 나면 실패로
/// 돌려주고 다음 스윕이 다시 시도한다(플래그는 성공 시에만 세운다).
fn vacuum_once(state: &DaemonState) -> bool {
    if state.db_vacuumed.swap(true, Ordering::SeqCst) {
        return false;
    }
    state.storage.vacuum().is_ok()
}

/// 공간 압력 축출(모듈 문서 참고). 전역 예산 사용량이 높은 수위를 넘으면
/// 보존 기간과 무관하게 가장 오래된 것부터 지워 낮은 수위까지 내린다. 고정
/// 저널과 살아 있거나 누군가 보고 있는 세션은 절대 지우지 않는다. 호출이
/// 끝났을 때 사용량이 높은 수위 이하면 true.
pub fn relieve_space_pressure(state: &DaemonState) -> bool {
    let (used, limit) = budget_usage(state);
    let high_water = watermark(limit, PRESSURE_HIGH_PERCENT);
    if used <= high_water {
        return true;
    }
    let low_water = watermark(limit, PRESSURE_LOW_PERCENT);
    let Some(runs) = journal_runs(&state.paths.journals_dir(), None) else {
        return false;
    };
    let candidates = match state.storage.terminal_unpinned_sessions() {
        Ok(list) => list,
        Err(error) => {
            // 고아 런은 행 조회로 따로 가려내므로 여전히 지울 수 있다.
            tracing::warn!(%error, "journal space pressure: candidate query failed");
            Vec::new()
        }
    };
    let mut victims = Vec::new();
    for (id, run) in orphan_runs(state, &runs, &candidates) {
        if run.readable {
            victims.push(Victim {
                last_write: run.last_write,
                target: VictimTarget::Orphan(id, run),
            });
        }
    }
    for record in &candidates {
        // 파일이 없는 세션은 공간을 돌려주지 않는다(회계 마감은 스윕 몫이다).
        // 메타데이터를 읽을 수 없는 런은 지우지 않는다(보수적).
        let Some(run) = runs.get(record.id.as_str()) else {
            continue;
        };
        if run.readable {
            victims.push(Victim {
                last_write: run.last_write,
                target: VictimTarget::Session(record, Some(run)),
            });
        }
    }
    sort_victims(&mut victims);
    let mut evicted = 0usize;
    let mut released = 0u64;
    for victim in &victims {
        if budget_usage(state).0 <= low_water {
            break;
        }
        let bytes = match victim.target {
            VictimTarget::Orphan(id, run) => Some(evict_orphan(state, id, run)),
            VictimTarget::Session(record, run) => evict_session(state, record, run),
        };
        if let Some(bytes) = bytes {
            evicted += 1;
            released += bytes;
        }
    }
    let (after, _) = budget_usage(state);
    tracing::info!(
        used_before = used,
        used_after = after,
        limit,
        evicted,
        released_bytes = released,
        "journal space pressure relief"
    );
    if after > high_water {
        tracing::warn!(
            used = after,
            limit,
            "journal budget stays above its high-water mark (pinned or live journals)"
        );
        return false;
    }
    true
}

/// 기동 시 전역 예산 시드: 이 모듈이 관리하는 저널 파일(`journal_runs`)의
/// 디스크 바이트 합. 시드와 방출이 같은 파일 집합, 같은 단위를 쓴다.
pub fn journal_bytes_on_disk(dir: &Path) -> u64 {
    let mut runs = BTreeMap::new();
    // Startup accounting can still count known bytes from a partial listing.
    let _ = collect_journal_runs(dir, None, &mut runs);
    runs.values().map(|run| run.bytes).sum()
}

/// lifecycle_events 유지 상한(W2).
const LIFECYCLE_KEEP_RECENT: i64 = 5_000;

/// 미션 housekeeping 이벤트(engine.time_checkpoint·engine.activity)를
/// 미션 head 기준 이만큼의 revision 안쪽(꼬리)만 남긴다. 그 밖의 오래된
/// housekeeping 행은 감사 가치가 없는 반복 갱신이라 매 스윕 지운다.
/// housekeeping이 아닌 이벤트는 개수·나이와 무관하게 절대 지우지 않는다.
/// 결정 대기 등으로 정체된 미션이 초당 한 번의 커밋을 무한히 쌓던 결함의
/// 저장층 마감(감쇠는 timing.rs의 IDLE_CHECKPOINT가 담당).
const MISSION_EVENT_TAIL: i64 = 200;

/// 미션 요청 멱등(dedupe) 행의 보존 기간(일). 이 창을 넘은 재생은 그냥
/// CAS 규칙 아래 재실행될 뿐이라 행은 죽은 무게다.
const MISSION_REQUEST_MAX_AGE_DAYS: u32 = 14;

/// 이보다 많은 행을 한 번의 정리에서 지웠으면(누적 기준) 파일 크기를
/// 되돌리기 위해 VACUUM을 한 번 시도한다. DELETE는 페이지를 재사용
/// 가능하게만 할 뿐 디스크를 돌려주지 않는다. VACUUM은 쓰기 연결을
/// 오래 잡으므로 데몬 수명당 성공 1회로 제한한다.
const VACUUM_TRIGGER_ROWS: u64 = 50_000;

/// 에이전트 세션 기록 보존 기간(일). 종료된 대화를 90일 뒤에 목록에서
/// 지운다 — 그보다 오래된 대화를 "이어서 열기"로 되살리는 일은 사실상
/// 없고, 그 기록은 에이전트 쪽에도 남아 있다(우리 행은 색인일 뿐이다).
/// 아직 살아 있는(ended_at IS NULL) 행은 나이와 무관하게 남는다.
const AGENT_SESSION_MAX_AGE_DAYS: u32 = 90;

/// 나이와 무관한 개수 상한. 목록은 한 화면에 쓰는 것이고 전체 응답은
/// 64 KiB 프레임 예산 안에 들어가야 하므로(01 §2), 무한히 쌓이게 두지
/// 않는다. `last_seen_at` 최신 1,000건만 남긴다. 밀려난 행이라도 **아직
/// 열려 있으면 지우지 않는다**(스토리지 `prune_agent_sessions` 참고).
const AGENT_SESSION_KEEP_AT_MOST: u32 = 1_000;

/// 이 세션을 스윕에서 건너뛸 것인가. `live`는 데몬 레지스트리에 항목이
/// 있을 때 `(actor 종료됨, 뷰가 붙어 있음)`이고, 없으면 `None`이다.
/// 건너뛰는 경우는 딱 둘 — actor가 아직 살아 있거나, 누군가 보고 있는 중.
fn skip_live_session(live: Option<(bool, bool)>) -> bool {
    match live {
        None => false,
        Some((actor_finalized, has_views)) => !actor_finalized || has_views,
    }
}

/// 닫힌 세그먼트를 gzip으로 바꾸는 기준: 마지막 쓰기 후 이 시간이 지났고
/// 세션에 writer도 뷰도 없어야 한다(2026-12-22 실측: 저널 디렉터리의 세그먼트는
/// gzip -6으로 4.7–24배, 전체로는 약 6배로 줄어든다).
const COMPRESS_IDLE: Duration = Duration::from_secs(60 * 60);
/// 종료된 미션의 작업공간을 자동 정리하는 기준(소유자 결정 2026-12-22).
/// 감시·삭제 조건은 수동 정리 버튼과 같다(`workspace_cleanup.rs`).
const WORKSPACE_IDLE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// 끝난 AI 작업의 본문 보존 기간. `docs/orchestration/defaults.json`의
/// `mission_content_retention_days`와 같다.
const MISSION_CONTENT_DAYS: u32 = 30;
/// 한 번의 스윕에서 압축에 들이는 원본 바이트 상한. 나머지는 다음 스윕이
/// 이어서 한다 — 스윕 스레드를 시간 단위로 오래 붙잡지 않기 위해서다.
const COMPRESS_BUDGET_BYTES: u64 = 256 * 1024 * 1024;

/// 세션별 닫힌 세그먼트 모음: 인덱스 → (원본 경로, gz 경로).
type CompressibleRun = std::collections::BTreeMap<u64, (Option<PathBuf>, Option<PathBuf>)>;

/// writer도 뷰도 없는 세션의 닫힌 세그먼트를 gzip으로 바꾸고, 줄어든 만큼
/// 저널 예산을 방출한다(예산은 논리 바이트, 디스크는 gz 크기 — 방출 합계는
/// writer가 예약한 바이트와 정확히 같아진다). 활성 파일은 건드리지 않는다.
/// 압축 도중 남은 `<seg>.gz.tmp`는 목록에 보이지 않으므로 여기서 치운다.
fn compress_idle_segments(state: &DaemonState) {
    let dir = state.paths.journals_dir();
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    // 세션별로 닫힌 세그먼트를 인덱스 → (원본, gz) 쌍으로 모은다. 활성
    // 파일(`<id>.mtj`)과 우리 모양이 아닌 이름은 건드리지 않는다.
    let mut runs: std::collections::BTreeMap<String, CompressibleRun> =
        std::collections::BTreeMap::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.ends_with(".gz.tmp") {
            let _ = std::fs::remove_file(entry.path());
            continue;
        }
        let mut suffix = name;
        let compressed = suffix.ends_with(".gz");
        if compressed {
            suffix = suffix.strip_suffix(".gz").unwrap_or(suffix);
        }
        let Some((id, index)) = suffix.split_once(".mtj.") else {
            continue;
        };
        let Ok(index) = index.parse::<u64>() else {
            continue;
        };
        // `run_session_id`와 같은 정규형 UUID 판정(접미사에 `.gz`가 붙어
        // 그 함수에 그대로 넘길 수는 없다).
        if !term_contracts::ids::SessionId::parse(id).is_ok_and(|c| c.as_str() == id)
            || !entry.file_type().is_ok_and(|kind| kind.is_file())
        {
            continue;
        }
        let slot = runs
            .entry(id.to_string())
            .or_default()
            .entry(index)
            .or_insert((None, None));
        if compressed {
            slot.1 = Some(entry.path());
        } else {
            slot.0 = Some(entry.path());
        }
    }
    let now = SystemTime::now();
    let mut spent = 0u64;
    let mut segments = 0usize;
    let mut freed = 0u64;
    for (id, files) in runs {
        if spent >= COMPRESS_BUDGET_BYTES {
            break;
        }
        let Ok(session_id) = term_contracts::ids::SessionId::parse(&id) else {
            continue;
        };
        // 이 데몬이 쓰고 있거나 누군가 재생 중인 세션은 건드리지 않는다.
        // 배달 pump는 seek로 세그먼트를 읽으므로 압축을 섞으면 안 된다.
        let live = state.session(&session_id).map(|session| {
            (
                session.actor_finalized.load(Ordering::Acquire),
                !session
                    .views
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .is_empty(),
            )
        });
        if skip_live_session(live) {
            continue;
        }
        for (index, (raw, gz)) in files {
            let Some(raw) = raw else {
                continue; // 이미 압축돼 있다(또는 원본만 없는 이상한 상태).
            };
            let idle = std::fs::metadata(&raw)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|at| now.duration_since(at).ok())
                .is_some_and(|age| age >= COMPRESS_IDLE);
            if !idle {
                continue;
            }
            if let Some(gz) = gz {
                // 압축은 끝났는데 원본 unlink 전에 죽었다: 원본이 이기므로
                // 남은 gz만 치운다(방출할 것도 없다).
                if std::fs::remove_file(&gz).is_ok() {
                    tracing::debug!(session = %id, index, "stale compressed segment removed");
                }
                continue;
            }
            if spent >= COMPRESS_BUDGET_BYTES {
                break;
            }
            spent += std::fs::metadata(&raw).map(|meta| meta.len()).unwrap_or(0);
            match term_pty::compress::compress_segment(&raw) {
                Ok((raw_len, gz_len)) => {
                    let saved = raw_len.saturating_sub(gz_len);
                    release_journal_bytes(state, saved);
                    segments += 1;
                    freed += saved;
                }
                Err(error) => {
                    tracing::warn!(path = %raw.display(), %error, "journal segment compress failed")
                }
            }
        }
    }
    if segments > 0 {
        tracing::info!(segments, freed_bytes = freed, "journal segments compressed");
    }
}

/// 보존 기간 때문에 이 런을 남겨야 하는가.
fn keep_for_retention(run: Option<&DiskRun>, cutoff: SystemTime) -> bool {
    match run {
        // 파일이 하나도 없다(외부 삭제 / 지난 스윕의 마킹 실패): 회계만 닫는다.
        None => false,
        // 메타데이터를 읽을 수 없으면 지우지 않는다(보수적).
        Some(run) if !run.readable => true,
        // 마지막 쓰기(런에서 가장 새 파일의 mtime)가 보존 기간 안이다.
        Some(run) => run.last_write.is_some_and(|time| time > cutoff),
    }
}

/// 세션 하나의 저널 런을 지우고 회계를 닫는다. 이번에 실제로 지운 파일의
/// 디스크 바이트를 방출하고, 런이 다 사라졌으면 그 값을 돌려준다. 살아
/// 있거나 누군가 보고 있거나 방금 다시 붙은 세션은 건드리지 않는다(`None`).
/// 일부 파일을 지우지 못하면 지운 만큼만 방출하고 행은 열어 둔다(`None`) —
/// 다음 스윕이 남은 파일을 다시 시도한다.
fn evict_session(
    state: &DaemonState,
    record: &SessionRecord,
    run: Option<&DiskRun>,
) -> Option<u64> {
    // 아직 살아 있는 actor의 세션이나 뷰가 붙어 있는 세션(재생·재연결
    // 중)은 절대 지우지 않는다. 종료했고 아무도 보고 있지 않은 세션은
    // 레지스트리에 남아 있어도 대상이다 — 그러지 않으면 데몬 자신의
    // 세션은 영원히 후보에서 빠지고 전역 예산이 방출되지 않는다.
    let live = state.session(&record.id).map(|session| {
        (
            session.actor_finalized.load(Ordering::Acquire),
            !session
                .views
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .is_empty(),
        )
    });
    if skip_live_session(live) {
        return None;
    }
    // 롤링 저널은 파일 여러 개(활성 + 닫힌 세그먼트)다 — 전부 지운다. 이번
    // 데몬이 돌린 세션(레지스트리에 있던 것)은 열거 뒤에도 회전했을 수 있어
    // 다시 열거하고, 이전 세대의 세션은 열거해 둔 목록을 그대로 쓴다. 그래도
    // 남은 파일은 행이 'deleted'로 닫힌 뒤 고아 런으로 정리된다.
    let files = match (live, run) {
        (Some(_), _) => {
            let id = record.id.as_str();
            match journal_runs(&state.paths.journals_dir(), Some(id))?.remove(id) {
                Some(run) if !run.readable => return None,
                Some(run) => run.files,
                None => Vec::new(),
            }
        }
        (None, Some(run)) => run.files.clone(),
        (None, None) => Vec::new(),
    };
    // 읽는 중에 다시 붙은 뷰가 있으면 파일을 남기고 다음 스윕에서 다시 본다.
    state.forget_session(&record.id);
    if state.session(&record.id).is_some() {
        return None;
    }
    let removal = remove_run_files(&files);
    // 디스크에서 사라진 바이트는 마킹 결과와 무관하게 지금 방출한다. 다음
    // 스윕은 그 파일을 찾지 못해 0을 방출하므로 같은 바이트가 두 번 나가지
    // 않는다(저널 하나당 정확히 한 번).
    release_journal_bytes(state, removal.bytes);
    if !removal.complete {
        return None;
    }
    // replay_status='deleted'로 닫아야 이 세션이 다음 스윕의 후보에서 빠진다.
    // 마킹이 실패하면 다음 스윕이 다시 시도한다 — 그때 방출할 바이트는 없다.
    if let Err(error) = state.storage.mark_journal_deleted(&record.id) {
        tracing::warn!(session = %record.id, %error, "journal retention: mark failed");
    }
    tracing::info!(
        session = %record.id,
        bytes = removal.bytes,
        files = files.len(),
        "journal released by retention"
    );
    Some(removal.bytes)
}

/// 고아 런(`orphan_runs`)의 파일을 지우고 실제로 지운 바이트를 방출한다.
fn evict_orphan(state: &DaemonState, id: &str, run: &DiskRun) -> u64 {
    let removal = remove_run_files(&run.files);
    release_journal_bytes(state, removal.bytes);
    tracing::info!(
        session = id,
        bytes = removal.bytes,
        complete = removal.complete,
        "orphan journal files removed"
    );
    removal.bytes
}

/// 디렉터리에는 있지만 되살릴 길이 없는 런: DB 행이 없거나, 행은 이미
/// 'deleted'로 닫혔는데 파일이 남은 세션. 어떤 RPC도 이 바이트에 닿지
/// 못하지만 기동 시드는 셌으므로, 지우지 않으면 예산을 영구히 점유한다.
/// 후보(`candidates`)나 레지스트리에 있는 세션, 고정된 행, 조회가 실패한
/// 런은 고아가 아니다. 세션 행은 발사 의도 트랜잭션에서 저널 파일보다 먼저
/// 만들어지고 지워지지 않으므로, 행이 없는 파일이 지금 쓰이는 저널일 수는
/// 없다.
fn orphan_runs<'a>(
    state: &DaemonState,
    runs: &'a BTreeMap<String, DiskRun>,
    candidates: &[SessionRecord],
) -> Vec<(&'a str, &'a DiskRun)> {
    let known: HashSet<&str> = candidates.iter().map(|r| r.id.as_str()).collect();
    let mut orphans = Vec::new();
    for (id, run) in runs {
        if known.contains(id.as_str()) {
            continue;
        }
        let Ok(session_id) = SessionId::parse(id) else {
            continue;
        };
        if output_is_gone(state, &session_id) {
            orphans.push((id.as_str(), run));
        }
    }
    orphans
}

/// 이 세션의 출력을 되살릴 길이 없는가: 레지스트리에 없고, DB 행이 없거나
/// 고정되지 않은 채 'deleted'로 닫혔다. 조회가 실패하면 남겨 둔다.
fn output_is_gone(state: &DaemonState, session_id: &SessionId) -> bool {
    if state.session(session_id).is_some() {
        return false;
    }
    match state.storage.session(session_id) {
        Ok(None) => true,
        Ok(Some(row)) => row.replay_status == "deleted" && !row.pinned,
        Err(_) => false,
    }
}

/// 전역 저널 예산의 (사용량, 상한).
fn budget_usage(state: &DaemonState) -> (u64, u64) {
    let budget = state
        .journal_budget
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    (budget.used(), budget.limit())
}

/// 실제로 지운 디스크 바이트를 전역 예산에 돌려준다.
fn release_journal_bytes(state: &DaemonState, bytes: u64) {
    if bytes == 0 {
        return;
    }
    state
        .journal_budget
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .release(bytes);
}

/// 상한의 `percent`%(넘침 없이 내림).
fn watermark(limit: u64, percent: u64) -> u64 {
    limit / 100 * percent + limit % 100 * percent / 100
}

/// 한 세션의 저널 런(활성 파일 + 닫힌 세그먼트)을 디렉터리 열거로 본 모습.
#[derive(Debug)]
struct DiskRun {
    files: Vec<PathBuf>,
    /// 열거 시점의 파일 크기 합.
    bytes: u64,
    /// 런에서 가장 최근의 mtime(마지막 쓰기).
    last_write: Option<SystemTime>,
    /// 모든 항목의 메타데이터를 읽었다. 아니면 지우지 않는다(보수적).
    readable: bool,
}

impl DiskRun {
    fn new() -> Self {
        Self {
            files: Vec::new(),
            bytes: 0,
            last_write: None,
            readable: true,
        }
    }
}

/// 평평한 저널 디렉터리를 세션 id별 런으로 묶는다. 데몬이 만드는 이름만
/// 센다(`run_session_id`) — 그 밖의 파일은 저널이 아니므로 시드에도 축출에도
/// 들어가지 않는다. 목록을 끝까지 읽은 경우에만 누락된 저널을 삭제로 판정한다.
fn journal_runs(dir: &Path, only_session: Option<&str>) -> Option<BTreeMap<String, DiskRun>> {
    let mut runs = BTreeMap::new();
    if let Err(error) = collect_journal_runs(dir, only_session, &mut runs) {
        tracing::warn!(%error, path = %dir.display(), "journal retention skipped an incomplete directory listing");
        return None;
    }
    Some(runs)
}

fn collect_journal_runs(
    dir: &Path,
    only_session: Option<&str>,
    runs: &mut BTreeMap<String, DiskRun>,
) -> std::io::Result<()> {
    let mut result = Ok(());
    for entry in std::fs::read_dir(dir)? {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                result = Err(error);
                continue;
            }
        };
        let file_name = entry.file_name();
        let Some(id) = file_name.to_str().and_then(run_session_id) else {
            continue;
        };
        if only_session.is_some_and(|selected| id != selected) {
            continue;
        }
        let meta = entry.metadata();
        if meta.as_ref().is_ok_and(|meta| !meta.is_file()) {
            continue;
        }
        let run = runs.entry(id.to_string()).or_insert_with(DiskRun::new);
        let Ok(meta) = meta else {
            run.readable = false;
            continue;
        };
        match meta.modified() {
            Ok(time) => run.last_write = run.last_write.max(Some(time)),
            Err(_) => run.readable = false,
        }
        run.files.push(entry.path());
        run.bytes += meta.len();
    }
    result
}

/// 저널 파일 이름 → 세션 id. `<id>.mtj`(활성 파일)나 `<id>.mtj.<k>`(닫힌
/// 세그먼트, k는 숫자만 — `x.mtj.bak`은 아니다)이고, `<id>`가 데몬이 만드는
/// 정규형 UUID v4일 때만 id를 돌려준다.
fn run_session_id(name: &str) -> Option<&str> {
    let id = match name.split_once(".mtj.") {
        Some((id, index)) if is_segment_index(index) => id,
        _ => name.strip_suffix(".mtj")?,
    };
    let canonical = SessionId::parse(id).ok()?;
    (canonical.as_str() == id).then_some(id)
}

fn is_segment_index(suffix: &str) -> bool {
    !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())
}

/// 저널 파일 삭제 결과.
#[derive(Debug)]
struct Removal {
    /// 이번 호출이 실제로 unlink한 파일들의 디스크 바이트.
    bytes: u64,
    /// 모든 파일이 사라졌다(지금 지웠거나 이미 없었다).
    complete: bool,
}

/// 파일을 하나씩 unlink하며 실제로 지운 바이트를 센다. 크기는 unlink 직전에
/// 잰다 — 예산은 디스크 바이트 단위다. 이미 없는 파일은 0이다(지운 쪽이 이미
/// 방출했다). 잴 수 없거나 일반 파일이 아니거나 지우지 못한 항목은 세지 않고
/// 미완료로 남긴다.
fn remove_run_files(files: &[PathBuf]) -> Removal {
    let mut removal = Removal {
        bytes: 0,
        complete: true,
    };
    for file in files {
        let len = match std::fs::symlink_metadata(file) {
            Ok(meta) if meta.is_file() => meta.len(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            _ => {
                removal.complete = false;
                continue;
            }
        };
        match std::fs::remove_file(file) {
            Ok(()) => removal.bytes += len,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                tracing::warn!(
                    path = %file.display(),
                    %error,
                    "journal retention: remove failed"
                );
                removal.complete = false;
            }
        }
    }
    removal
}

/// 공간 압력 축출 후보 하나.
struct Victim<'a> {
    last_write: Option<SystemTime>,
    target: VictimTarget<'a>,
}

#[derive(Clone, Copy)]
enum VictimTarget<'a> {
    /// 되살릴 길 없는 고아 런(`orphan_runs`).
    Orphan(&'a str, &'a DiskRun),
    /// 종료·비고정 세션. 살아 있는지는 지우기 직전에 다시 본다.
    Session(&'a SessionRecord, Option<&'a DiskRun>),
}

/// 축출 순서: 고아 런 먼저(어떤 RPC도 닿지 못한다), 그다음 마지막 쓰기가
/// 오래된 순.
fn sort_victims(victims: &mut [Victim<'_>]) {
    victims.sort_by_key(|victim| {
        let session = matches!(victim.target, VictimTarget::Session(..));
        (session, victim.last_write)
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disk_sample_aging_during_host_lock_wait_cannot_reserve_combined_resources() {
        use std::sync::atomic::AtomicU64;
        use std::sync::mpsc;
        use term_contracts::ids::WorkloadId;
        use term_contracts::metrics::{Metric, PressureLevel};
        use term_contracts::U64String;
        use term_core::reservation::DiskPlacementError;
        use term_core::{AdmissionHost, AdmissionRequest};

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let mut sample = state.host.lock().unwrap().0.clone().unwrap();
        sample.disks = vec![DiskSample {
            mount: "/".into(),
            capacity_bytes: Metric::measured("test", U64String::new(20 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(10 << 30).unwrap()),
        }];
        sample.disk_sample_age_ms = Some(term_platform::telemetry::DISK_CAPACITY_INTERVAL_MS - 1);
        *state.host.lock().unwrap() = (Some(sample), 100);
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
        let id = WorkloadId::generate();
        let now = Arc::new(AtomicU64::new(100));
        let held = state.host.lock().unwrap();
        let (started_tx, started_rx) = mpsc::channel();
        let (clock_tx, clock_rx) = mpsc::channel();
        let worker_state = Arc::clone(&state);
        let worker_now = Arc::clone(&now);
        let worker_id = id.clone();
        let worker = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            worker_state.ledger.try_admit_and_reserve_disk_revalidated(
                &host,
                worker_id,
                request,
                1 << 30,
                || {
                    placement_journal_disk_observation_with_clock(&worker_state, || {
                        clock_tx.send(()).unwrap();
                        worker_now.load(Ordering::SeqCst)
                    })
                },
                Some(|| Some(vec!["mock-gpu".to_owned()])),
                || Some(host),
            )
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let clock_was_early = clock_rx.recv_timeout(Duration::from_millis(150)).is_ok();
        now.store(101, Ordering::SeqCst);
        drop(held);
        let result = worker.join().unwrap();
        assert!(
            !clock_was_early,
            "disk sample age must be read after the host lock"
        );
        assert_eq!(result, Err(DiskPlacementError::DiskUnavailable));
        assert!(!state.ledger.is_active(&id));
        assert_eq!(state.ledger.disk_for(&id), None);
        assert_eq!(state.ledger.gpu_device_for(&id), None);
        assert_eq!(
            state
                .ledger
                .gpu_availability(|| Some(vec!["mock-gpu".to_owned()]))
                .unwrap()
                .available,
            1
        );

        state
            .host
            .lock()
            .unwrap()
            .0
            .as_mut()
            .unwrap()
            .disk_sample_age_ms = Some(0);
        let recovered = state
            .ledger
            .try_admit_and_reserve_disk_revalidated(
                &host,
                id.clone(),
                request,
                1 << 30,
                || placement_journal_disk_observation_with_clock(&state, || 101),
                Some(|| Some(vec!["mock-gpu".to_owned()])),
                || Some(host),
            )
            .unwrap();
        assert_eq!(recovered.gpu_device.as_deref(), Some("mock-gpu"));
        assert!(state.ledger.release(&id));
    }

    #[cfg(unix)]
    #[test]
    fn failed_disk_refresh_cannot_admit_using_old_headroom() {
        use std::sync::atomic::{AtomicBool, AtomicU64};
        use term_platform::telemetry::{
            CpuReading, DiskReading, InterfaceReading, MemoryReading, PlatformSource,
            ProcessReading, TelemetrySampler,
        };

        struct Source(Arc<AtomicBool>, Arc<AtomicU64>);
        impl PlatformSource for Source {
            fn refresh_host(&mut self) {}
            fn refresh_disks(&mut self) -> bool {
                !self.0.load(Ordering::SeqCst)
            }
            fn refresh_networks(&mut self) {}
            fn refresh_processes(&mut self, _: &[u32]) {}
            fn read_memory(&self) -> MemoryReading {
                MemoryReading::default()
            }
            fn read_cpu(&self) -> CpuReading {
                CpuReading::default()
            }
            fn read_disks(&self) -> Vec<DiskReading> {
                vec![DiskReading {
                    mount: "/data".into(),
                    capacity_bytes: 20 << 30,
                    free_bytes: self.1.load(Ordering::SeqCst),
                }]
            }
            fn read_interfaces(&self) -> Vec<InterfaceReading> {
                Vec::new()
            }
            fn read_process(&self, _: u32) -> Option<ProcessReading> {
                None
            }
        }

        let failing = Arc::new(AtomicBool::new(false));
        let free = Arc::new(AtomicU64::new(10 << 30));
        let clock = Arc::new(term_core::MonotonicClock::new());
        let mut sampler = TelemetrySampler::with_source(
            clock,
            Box::new(Source(Arc::clone(&failing), Arc::clone(&free))),
        );
        let path = Path::new("/data/journals");
        let initial = sampler.poll_host(0);
        assert!(journal_disk_eligible(
            &initial.disks,
            path,
            initial.disk_sample_age_ms
        ));
        failing.store(true, Ordering::SeqCst);
        let failed = sampler.poll_host(10_000);
        assert!(!journal_disk_eligible(
            &failed.disks,
            path,
            failed.disk_sample_age_ms
        ));
        failing.store(false, Ordering::SeqCst);
        free.store(1 << 30, Ordering::SeqCst);
        let recovered_low = sampler.poll_host(20_000);
        assert!(!journal_disk_eligible(
            &recovered_low.disks,
            path,
            recovered_low.disk_sample_age_ms
        ));
        free.store(10 << 30, Ordering::SeqCst);
        let recovered = sampler.poll_host(30_000);
        assert!(journal_disk_eligible(
            &recovered.disks,
            path,
            recovered.disk_sample_age_ms
        ));
    }

    #[cfg(unix)]
    #[test]
    fn automatic_placement_requires_fresh_valid_journal_disk_headroom() {
        use term_contracts::metrics::Metric;
        use term_contracts::U64String;
        let disk = |mount: &str, free: u64| DiskSample {
            mount: mount.into(),
            capacity_bytes: Metric::measured("test", U64String::new(20 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(free).unwrap()),
        };
        let path = Path::new("/data/journals");
        let valid = vec![
            disk("/", 10 << 30),
            disk("/data", DISK_HEADROOM_FLOOR_BYTES),
        ];
        assert!(journal_disk_eligible(&valid, path, Some(9_999)));
        assert!(!journal_disk_eligible(&valid, path, None));
        assert!(!journal_disk_eligible(&valid, path, Some(10_000)));
        let low = vec![
            disk("/", 10 << 30),
            disk("/data", DISK_HEADROOM_FLOOR_BYTES - 1),
        ];
        assert!(!journal_disk_eligible(&low, path, Some(0)));
        let mut unavailable = valid.clone();
        unavailable[1].free_bytes = Metric::unavailable("test", "no reading");
        assert!(!journal_disk_eligible(&unavailable, path, Some(0)));
        let mut inconsistent = valid.clone();
        inconsistent[1].free_bytes = Metric::measured("test", U64String::new(21 << 30).unwrap());
        assert!(!journal_disk_eligible(&inconsistent, path, Some(0)));
        let duplicate = vec![disk("/data", 4 << 30), disk("/data", 4 << 30)];
        assert!(!journal_disk_eligible(&duplicate, path, Some(0)));
        let disks = [disk("", 10 << 30), disk("/", 10 << 30)];
        assert!(!journal_disk_eligible(&disks[..1], path, Some(0)));
        assert!(journal_disk_eligible(&disks, path, Some(0)));
        assert!(!journal_disk_eligible(
            &valid[1..],
            Path::new("/other"),
            Some(0)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn disk_short_reports_only_a_measured_reading_below_the_floor() {
        use term_contracts::metrics::Metric;
        use term_contracts::U64String;
        let disk = |free: u64| DiskSample {
            mount: "/".into(),
            capacity_bytes: Metric::measured("test", U64String::new(100 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(free).unwrap()),
        };
        let dir = Path::new("/data/missions");
        let floor = DISK_HEADROOM_FLOOR_BYTES;
        let short = disk_short_in(&[disk(floor - 1)], dir);
        assert_eq!(short, Some((floor - 1, floor)));
        assert_eq!(disk_short_in(&[disk(floor)], dir), None);
        let mut unknown = disk(0);
        unknown.free_bytes = Metric::unavailable("test", "no reading");
        assert_eq!(disk_short_in(&[unknown], dir), None);
        assert_eq!(disk_short_in(&[], dir), None);
    }

    #[cfg(unix)]
    #[test]
    fn journal_disk_uses_longest_path_component_mount() {
        use term_contracts::metrics::Metric;
        use term_contracts::U64String;
        let disk = |mount: &str| DiskSample {
            mount: mount.into(),
            capacity_bytes: Metric::measured("test", U64String::new(100).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(50).unwrap()),
        };
        let disks = vec![disk("/"), disk("/data"), disk("/data2")];
        assert_eq!(
            journal_disk_for_path(&disks, Path::new("/data/journals"))
                .unwrap()
                .mount,
            "/data"
        );
        assert_eq!(
            journal_disk_for_path(&disks, Path::new("/database/journals"))
                .unwrap()
                .mount,
            "/"
        );
        assert!(journal_disk_for_path(&disks[1..], Path::new("/other/journals")).is_none());
    }

    #[test]
    fn tick_constants_stay_sane() {
        // 시작 지연이 주기보다 길면 첫 스윕이 영영 미뤄진다.
        assert!(INITIAL_DELAY < TICK);
        assert!(TICK >= Duration::from_secs(60));
        // 공간 압력 확인은 스윕 사이에 여러 번 돈다. 막힌 뒤의 재확인도
        // 다음 스윕보다 먼저 온다.
        assert!(PRESSURE_CHECK < PRESSURE_STUCK_RECHECK);
        assert!(PRESSURE_STUCK_RECHECK < TICK);
        const { assert!(PRESSURE_LOW_PERCENT < PRESSURE_HIGH_PERCENT) };
        const { assert!(PRESSURE_HIGH_PERCENT < 100) };
    }

    /// 에이전트 세션 보존 상수는 계약 문서(02 §8)와 함께 움직인다.
    /// 나이 상한이 저널 보존 기본값(7일)보다 훨씬 길어야 한다 — 기록은
    /// 저널보다 가볍고(한 행), 복구 목록은 오래 남는 것이 쓸모 있다.
    #[test]
    fn agent_session_retention_constants_stay_sane() {
        assert_eq!(AGENT_SESSION_MAX_AGE_DAYS, 90);
        assert_eq!(AGENT_SESSION_KEEP_AT_MOST, 1_000);
        const { assert!(AGENT_SESSION_MAX_AGE_DAYS > 7) };
        // 개수 상한은 목록 응답 상한(200건)보다 넉넉해야 한다.
        use term_contracts::agent_session::limits;
        const { assert!(AGENT_SESSION_KEEP_AT_MOST > limits::LIST_MAX) };
    }

    /// 끝난 AI 작업의 본문은 문서에 적힌 기간이 지난 스윕에서만 만료한다(01 §6).
    #[test]
    fn sweep_expires_mission_content_after_the_documented_period() {
        use crate::mission::{artifacts::ArtifactStore, workflow::store_artifact};
        let defaults: serde_json::Value =
            serde_json::from_str(include_str!("../../../docs/orchestration/defaults.json"))
                .unwrap();
        let days = defaults["mission_content_retention_days"].as_i64().unwrap();
        assert_eq!(days, i64::from(MISSION_CONTENT_DAYS));

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let store = ArtifactStore::new(state.storage.clone(), state.paths.missions_dir());
        let db = rusqlite::Connection::open(state.paths.db()).unwrap();
        let now = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let ended_ago = |seconds: i64| {
            let id = term_contracts::mission::types::Id::generate();
            let ended = term_storage::time::iso8601_from_unix(now - seconds, 0);
            let mission = serde_json::json!({
                "id": id, "revision": "1", "state": "cancelled", "phase": "planning", "title": "ended",
                "repository_path": "/fixture", "repository_id": id, "base_oid": "a".repeat(40),
                "goal_ref": {"id": id, "sha256": "a".repeat(64), "bytes": "1", "media_type": "text/plain"},
                "requirements": [], "policy": {
                    "max_parallel_runs": 1, "max_attempts_per_task": 1, "max_repair_cycles": 0,
                    "max_automatic_starts": 1, "active_time_limit_ms": "1", "run_time_limit_ms": "1",
                    "max_cost_usd_micros": null, "unknown_cost": "allow_with_notice", "allow_network": false,
                    "allow_automatic_plan_apply": true, "allow_recovery_of_unsent": true,
                    "allowed_binding_ids": [], "allowed_roles": [], "allowed_verification_ids": [],
                    "require_independent_review": false, "require_enforced_verification": false
                }, "role_bindings": [], "plan_revision": 1, "candidate_id": null, "open_decision_count": 0,
                "active_time_ms": "0", "automatic_start_count": 0, "created_at": ended, "updated_at": ended,
                "archived_at": null, "accepted_at": null, "failure_code": null
            });
            db.execute(
                "INSERT INTO orch_missions VALUES (?1, 1, 1, 'cancelled', ?2, ?3, ?3, NULL)",
                rusqlite::params![id.as_str(), mission.to_string(), ended],
            )
            .unwrap();
            let body = store_artifact(&store, &id, "text/plain", b"report")
                .unwrap()
                .id;
            db.execute(
                "UPDATE orch_artifacts SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?1",
                [body.as_str()],
            )
            .unwrap();
            store.body_path(&body)
        };
        let period = days * 24 * 60 * 60;
        let (kept, due) = (ended_ago(period - 60), ended_ago(period + 60));
        // 이름 없는 본문을 지우는 7일 정리가 대신 지우지 않게 기록에 이름을 남긴다.
        for path in [&kept, &due] {
            let id = path.file_name().unwrap().to_str().unwrap();
            db.execute(
                "UPDATE orch_missions SET document_json = json_set(document_json, '$.goal_ref.id', ?1)
                 WHERE id = (SELECT mission_id FROM orch_artifacts WHERE id = ?1)",
                [id],
            )
            .unwrap();
        }
        sweep(&state);
        assert!(kept.is_file(), "a minute before the period ends");
        assert!(!due.exists(), "a minute after it");
    }

    /// L3: 종료됐고 뷰가 없는 세션은 레지스트리에 남아 있어도 스윕 대상이다.
    /// 예전 조건("레지스트리에 있으면 건너뜀")은 데몬 자신의 세션을 전부
    /// 제외시켜 전역 저널 예산(2 GiB)이 한 번도 방출되지 않게 만들었다.
    #[test]
    fn sweep_skips_only_live_or_watched_sessions() {
        // 레지스트리에 없다 — 이전 데몬이 남긴 저널: 대상.
        assert!(!skip_live_session(None));
        // 종료 + 뷰 없음: 대상(이것이 이번 수정의 핵심이다).
        assert!(!skip_live_session(Some((true, false))));
        // 종료했지만 누군가 재생 중: 건너뛴다.
        assert!(skip_live_session(Some((true, true))));
        // actor가 살아 있다: 뷰 유무와 무관하게 건너뛴다.
        assert!(skip_live_session(Some((false, false))));
        assert!(skip_live_session(Some((false, true))));
    }

    /// 디스크 여유 경고는 상태가 바뀔 때(진입·회복)와 시간당 한 번만 남는다
    /// — 매분 확인이 같은 경고를 하루 수백 줄 쌓던 회귀 시험.
    #[test]
    fn headroom_alarm_logs_transitions_and_hourly_reminders() {
        let start = std::time::Instant::now();
        let at = |secs: u64| start + Duration::from_secs(secs);
        let mut alarm = HeadroomAlarm { warned_at: None };
        assert_eq!(alarm.observe(false, at(0)), HeadroomLog::Quiet);
        assert_eq!(alarm.observe(true, at(60)), HeadroomLog::Enter);
        for minute in 2..60 {
            assert_eq!(
                alarm.observe(true, at(minute * 60)),
                HeadroomLog::Quiet,
                "minute {minute}"
            );
        }
        assert_eq!(alarm.observe(true, at(60 + 3_600)), HeadroomLog::Remind);
        assert_eq!(alarm.observe(true, at(120 + 3_600)), HeadroomLog::Quiet);
        assert_eq!(alarm.observe(false, at(180 + 3_600)), HeadroomLog::Leave);
        assert_eq!(alarm.observe(false, at(240 + 3_600)), HeadroomLog::Quiet);
        assert_eq!(
            alarm.observe(true, at(300 + 3_600)),
            HeadroomLog::Enter,
            "a new episode warns at once"
        );
    }

    /// 수위는 넘침 없이 상한의 비율로 내림한다.
    #[test]
    fn watermarks_are_percentages_of_the_limit() {
        assert_eq!(watermark(1000, 90), 900);
        assert_eq!(watermark(99, 90), 89);
        assert_eq!(watermark(2 << 30, 90), 1_932_735_283);
        assert!(watermark(u64::MAX, 90) < u64::MAX);
    }

    /// 보존 기간 판정: 파일이 없는 런은 회계만 닫으러 지나가고, 읽을 수
    /// 없는 런은 남기며, 나머지는 마지막 쓰기로 가른다.
    #[test]
    fn retention_keeps_recent_and_unreadable_runs() {
        let at = |secs| SystemTime::UNIX_EPOCH + Duration::from_secs(secs);
        let cutoff = at(1_000);
        let run = |last_write: SystemTime, readable: bool| DiskRun {
            files: Vec::new(),
            bytes: 0,
            last_write: Some(last_write),
            readable,
        };
        assert!(!keep_for_retention(None, cutoff));
        assert!(keep_for_retention(Some(&run(at(2_000), true)), cutoff));
        assert!(!keep_for_retention(Some(&run(at(500), true)), cutoff));
        assert!(keep_for_retention(Some(&run(at(500), false)), cutoff));
    }

    #[test]
    fn sweep_preserves_replay_after_the_journal_directory_returns() {
        use term_contracts::ids::{RequestId, U64String, WorkloadId};
        use term_contracts::launch::{Enforcement, LaunchMode, LaunchPolicy, Priority};
        use term_contracts::WorkloadState;
        use term_pty::journal::JournalWriter;
        use term_storage::{LaunchIntent, RequestMethod};

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let session = SessionId::generate();
        let workload = WorkloadId::generate();
        let path = state.paths.journal(session.as_str());
        state
            .storage
            .record_launch_intent(LaunchIntent {
                request_id: RequestId::generate(),
                method: RequestMethod::Launch,
                fingerprint: "0".repeat(64),
                title: "retained session".into(),
                task_id: None,
                attempt_id: None,
                attempt_ordinal: 1,
                workload_id: workload.clone(),
                session_id: session.clone(),
                mode: LaunchMode::Shell,
                priority: Priority(1),
                policy: LaunchPolicy {
                    reservation_bytes: U64String::new(1024).unwrap(),
                    cpu_slots: 1,
                    enforcement: Enforcement::Observe,
                    memory_max_bytes: None,
                    cpu_max_cores: None,
                    pids_max: None,
                },
                journal_relative_path: format!("journals/{session}.mtj"),
                journal_limit_bytes: 1 << 20,
                cols: 80,
                rows: 24,
            })
            .unwrap();
        let mut writer =
            JournalWriter::open(&path, uuid::Uuid::parse_str(session.as_str()).unwrap()).unwrap();
        writer.append_resize(80, 24).unwrap();
        let last_seq = writer.append_output(b"saved output").unwrap();
        writer.flush_now().unwrap();
        drop(writer);
        let bytes = std::fs::metadata(&path).unwrap().len();
        state
            .storage
            .update_session_progress(&session, last_seq, bytes)
            .unwrap();
        state
            .storage
            .mark_terminal(&workload, WorkloadState::Interrupted, None, None)
            .unwrap();

        let journals = state.paths.journals_dir();
        let offline = dir.path().join("offline-journals");
        std::fs::rename(&journals, &offline).unwrap();
        sweep(&state);
        std::fs::write(&journals, b"not a directory").unwrap();
        sweep(&state);
        std::fs::remove_file(&journals).unwrap();
        std::fs::rename(&offline, &journals).unwrap();
        let replay = crate::session_recovery::load(&state, &session)
            .expect("retained output must reopen after the directory returns");
        assert_eq!(replay.last_seq.load(Ordering::Acquire), last_seq);
        // Its summary is kept and removed together with that output.
        state
            .summary
            .set_enabled(&state, session.clone(), true)
            .unwrap();
        let summary = dir.path().join(format!("summaries/{session}.json"));
        sweep(&state);
        assert!(summary.is_file());
        assert_eq!(
            state
                .storage
                .session(&session)
                .unwrap()
                .unwrap()
                .journal_bytes,
            bytes
        );

        // A successful scan can still retire a genuinely missing journal.
        std::fs::remove_file(path).unwrap();
        sweep(&state);
        assert_eq!(
            state
                .storage
                .session(&session)
                .unwrap()
                .unwrap()
                .replay_status,
            "deleted"
        );
        assert!(!summary.exists());
        assert!(state.summary.list(&state, None).is_empty());
    }

    /// 종료된 세션의 닫힌 세그먼트는 스윕에서 gzip으로 바뀌고 줄어든 만큼
    /// 예산이 방출되며, 재생은 압축 뒤에도 같은 기록을 준다. 활성 파일과
    /// 방금 쓴 세그먼트는 그대로다.
    #[test]
    fn idle_closed_segments_compress_release_and_still_replay() {
        use term_pty::journal::{GlobalJournalBudget, JournalOptions, JournalWriter};
        use term_pty::segments::{list_closed_segments, JournalSet};

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let session = SessionId::generate();
        let base = state.paths.journal(session.as_str());
        let mut writer = JournalWriter::open_with(
            &base,
            uuid::Uuid::parse_str(session.as_str()).unwrap(),
            JournalOptions {
                session_limit: 32 * 1024,
                segment_cap: Some(16 * 1024 * 1024),
            },
            GlobalJournalBudget::shared(1 << 20),
        )
        .unwrap();
        writer.append_resize(80, 24).unwrap();
        let payload: Vec<u8> = "compression sweep payload line.\n".repeat(64).into_bytes();
        while writer.segment_snapshot().active_index < 2 {
            writer.append_output(&payload).unwrap();
        }
        writer.finalize().unwrap();
        drop(writer);
        let expected: Vec<u64> = JournalSet::open(&base)
            .unwrap()
            .replay(1, u64::MAX)
            .unwrap()
            .into_iter()
            .map(|record| record.seq)
            .collect();

        let closed = list_closed_segments(&base).unwrap();
        assert!(closed.len() >= 2, "several closed segments");
        let raw_total: u64 = closed
            .iter()
            .map(|(_, path)| std::fs::metadata(path).unwrap().len())
            .sum();
        // 방금 쓴 세그먼트는 나이 기준에 못 미친다.
        compress_idle_segments(&state);
        assert!(
            closed.iter().all(|(_, path)| path.is_file()),
            "fresh segments stay raw"
        );
        assert!(base.is_file(), "the active file is never compressed");
        // 한 시간 넘게 쉰 세그먼트만 바뀐다.
        let old = SystemTime::now() - Duration::from_secs(2 * COMPRESS_IDLE.as_secs());
        for (_, path) in &closed {
            std::fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        state.journal_budget.lock().unwrap().seed_used(raw_total);
        compress_idle_segments(&state);
        let mut gz_total = 0u64;
        for (_, path) in &closed {
            assert!(!path.is_file(), "raw segment replaced: {}", path.display());
            gz_total += std::fs::metadata(term_pty::compress::gz_variant(path))
                .unwrap()
                .len();
        }
        assert!(gz_total < raw_total, "gzip must be smaller");
        assert_eq!(
            state.journal_budget.lock().unwrap().used(),
            gz_total,
            "seeded raw bytes minus the shrunken release leave the gz size"
        );
        // 두 번째 패스는 이미 압축된 세그먼트를 그대로 둔다.
        compress_idle_segments(&state);
        assert_eq!(state.journal_budget.lock().unwrap().used(), gz_total);

        let replayed: Vec<u64> = JournalSet::open(&base)
            .unwrap()
            .replay(1, u64::MAX)
            .unwrap()
            .into_iter()
            .map(|record| record.seq)
            .collect();
        assert_eq!(replayed, expected);
    }

    /// 시드와 축출은 데몬이 만드는 저널 이름만 센다: 정규형 UUID v4의
    /// `<id>.mtj`와 숫자 접미사 `<id>.mtj.<k>`.
    #[test]
    fn run_session_id_accepts_only_daemon_journal_names() {
        let id = SessionId::generate();
        let id = id.as_str();
        assert_eq!(run_session_id(&format!("{id}.mtj")), Some(id));
        assert_eq!(run_session_id(&format!("{id}.mtj.12")), Some(id));
        assert_eq!(run_session_id(&format!("{id}.mtj.bak")), None);
        assert_eq!(run_session_id(&format!("{id}.mtj.")), None);
        let upper = format!("{}.mtj", id.to_uppercase());
        assert_eq!(run_session_id(&upper), None);
        assert_eq!(run_session_id("notes.mtj"), None);
        // UUID이지만 v4가 아니다.
        let not_v4 = "00000000-0000-1000-8000-000000000000.mtj";
        assert_eq!(run_session_id(not_v4), None);
    }

    /// 디렉터리 열거는 세션 id별로 런을 묶고, 저널이 아닌 이름과 일반 파일이
    /// 아닌 항목은 세지 않는다. 시드(`journal_bytes_on_disk`)도 같은 집합이다.
    #[test]
    fn journal_runs_group_daemon_files_by_session() {
        let dir = tempfile::tempdir().unwrap();
        let id = SessionId::generate();
        let base = dir.path().join(format!("{id}.mtj"));
        std::fs::write(&base, [0u8; 20]).unwrap();
        std::fs::write(term_pty::segments::segment_path(&base, 3), [0u8; 7]).unwrap();
        std::fs::write(dir.path().join(format!("{id}.mtj.bak")), [0u8; 100]).unwrap();
        std::fs::write(dir.path().join("notes.mtj"), [0u8; 100]).unwrap();
        let other = SessionId::generate();
        let not_a_file = dir.path().join(format!("{other}.mtj"));
        std::fs::create_dir(&not_a_file).unwrap();

        let runs = journal_runs(dir.path(), None).unwrap();
        assert_eq!(runs.len(), 1);
        let run = &runs[id.as_str()];
        assert_eq!(run.bytes, 27);
        assert_eq!(run.files.len(), 2);
        assert!(run.readable && run.last_write.is_some());
        assert_eq!(journal_bytes_on_disk(dir.path()), 27);
        assert_eq!(journal_bytes_on_disk(&dir.path().join("missing")), 0);
    }

    /// 방출은 이번에 실제로 지운 디스크 바이트다. 이미 없는 파일은 0이고,
    /// 일반 파일이 아닌 항목은 지우지도 세지도 않고 미완료로 남긴다.
    #[test]
    fn remove_run_files_counts_only_what_it_unlinked() {
        let dir = tempfile::tempdir().unwrap();
        let present = dir.path().join("a.mtj");
        std::fs::write(&present, [0u8; 64]).unwrap();
        let absent = dir.path().join("a.mtj.1");
        let removal = remove_run_files(&[present.clone(), absent]);
        assert_eq!((removal.bytes, removal.complete), (64, true));
        assert!(!present.exists());

        let not_a_file = dir.path().join("b.mtj");
        std::fs::create_dir(&not_a_file).unwrap();
        let removal = remove_run_files(std::slice::from_ref(&not_a_file));
        assert_eq!((removal.bytes, removal.complete), (0, false));
        assert!(not_a_file.exists());
    }

    /// 공간 압력 축출 순서: 고아 런 먼저, 그다음 마지막 쓰기가 오래된 세션.
    #[test]
    fn pressure_victims_go_orphans_first_then_oldest_write() {
        let at = |secs| Some(SystemTime::UNIX_EPOCH + Duration::from_secs(secs));
        let record = |id: SessionId| SessionRecord {
            id,
            workload_id: term_contracts::ids::WorkloadId::generate(),
            initial_cols: 80,
            initial_rows: 24,
            journal_relative_path: String::new(),
            journal_limit_bytes: 0,
            journal_bytes: 0,
            last_seq: 0,
            replay_status: "available".into(),
            pinned: false,
            created_at: String::new(),
        };
        let old = record(SessionId::generate());
        let new = record(SessionId::generate());
        let orphan = DiskRun::new();
        let mut victims = vec![
            Victim {
                last_write: at(300),
                target: VictimTarget::Session(&new, None),
            },
            Victim {
                last_write: at(100),
                target: VictimTarget::Session(&old, None),
            },
            Victim {
                last_write: at(900),
                target: VictimTarget::Orphan("orphan", &orphan),
            },
        ];
        sort_victims(&mut victims);
        let order: Vec<&str> = victims
            .iter()
            .map(|victim| match victim.target {
                VictimTarget::Orphan(id, _) => id,
                VictimTarget::Session(session, _) => session.id.as_str(),
            })
            .collect();
        assert_eq!(order, ["orphan", old.id.as_str(), new.id.as_str()]);
    }
}

#[cfg(test)]
mod storage_failure_report_tests {
    use super::{
        check, ledger_failure_to_report, storage_failure_report, FailureNotice, FailureNotices,
        StorageFailure, DISK_HEADROOM_FLOOR_BYTES,
    };
    use crate::governance_ledger::GovernanceLedger;
    use term_contracts::ids::{ProcessIdentity, SessionId, WorkloadId};
    use term_contracts::intervention::InterventionKind;

    fn identity(pid: u32) -> ProcessIdentity {
        ProcessIdentity {
            pid,
            start_token: format!("start-{pid}"),
            boot_id: "boot".to_string(),
        }
    }

    /// 디스크 가득 참 등으로 저널 쓰기가 실패 중인 세션은 사용자에게 알려야 한다.
    /// 계약을 바꾸지 않고 기존 개입 알림 경로에 얹었으므로 그 검증을 통과해야 하고,
    /// 회차마다 다른 id여야 한다(같으면 중복으로 묵살된다).
    #[test]
    fn journal_report_is_valid_and_unique_per_episode() {
        let session = SessionId::generate();
        let reason = "disk full while writing journal /Users/me/.local/share/Iyagi/x.mtj";
        let first = storage_failure_report(StorageFailure::Journal, Some(&session), reason, 1_000);
        let next = storage_failure_report(StorageFailure::Journal, Some(&session), reason, 61_000);
        assert!(first.validate().is_ok());
        assert_eq!(first.kind, InterventionKind::Notification);
        assert_eq!(
            first.notification_type.as_deref(),
            Some("journal_flush_failed")
        );
        assert_eq!(first.pty_session_id.as_deref(), Some(session.as_str()));
        assert!(first
            .detail
            .as_deref()
            .is_some_and(|detail| detail.contains("disk full")));
        assert_ne!(first.report_id, next.report_id);
    }

    /// 감사 원장 쓰기 실패 알림은 세션에 연결되지 않고 자기 종류로 찍힌다 — 저널
    /// 알림과 id·종류가 섞이지 않는다.
    #[test]
    fn ledger_report_is_valid_and_distinct_from_the_journal_one() {
        let first = storage_failure_report(StorageFailure::Ledger, None, "disk full", 1_000);
        let next = storage_failure_report(StorageFailure::Ledger, None, "disk full", 61_000);
        assert!(first.validate().is_ok());
        assert_eq!(first.kind, InterventionKind::Notification);
        assert_eq!(
            first.notification_type.as_deref(),
            Some("ledger_write_failed")
        );
        assert!(first.pty_session_id.is_none());
        assert_ne!(first.report_id, next.report_id);
        let journal = storage_failure_report(
            StorageFailure::Journal,
            Some(&SessionId::generate()),
            "disk full",
            1_000,
        );
        assert_eq!(
            journal.notification_type.as_deref(),
            Some("journal_flush_failed")
        );
        assert_ne!(journal.report_id, first.report_id);
    }

    /// 거절당한 알림은 아무에게도 보이지 않는다 — 긴 사유(경로 등)도 한도 안에
    /// 들어가고, 여러 바이트로 이루어진 글자는 char 경계에서 자른다.
    #[test]
    fn a_long_reason_stays_inside_the_contract_limit() {
        let report = storage_failure_report(
            StorageFailure::Journal,
            Some(&SessionId::generate()),
            &"가".repeat(3_000),
            2_000,
        );
        assert!(report.validate().is_ok(), "본문이 한도를 넘으면 거절된다");
    }

    /// 디스크가 가득 차면 열린 터미널마다 flush가 함께 실패한다 — 회차마다 한 번만
    /// 알리고, 모두 회복하면 다음 실패를 다시 알린다.
    #[test]
    fn one_notice_per_failure_episode() {
        let mut notice = FailureNotice::default();
        assert!(!notice.decide(false, false), "실패가 없으면 알리지 않는다");
        assert!(notice.decide(true, true), "회차의 첫 실패");
        // 같은 회차에 다른 터미널이 실패해도, 실패가 이어져도 다시 알리지 않는다.
        assert!(!notice.decide(true, true));
        assert!(!notice.decide(true, false));
        // 아직 실패 중이다 — 회차가 끝난 게 아니므로 그대로다.
        assert!(!notice.decide(true, true));
        assert!(!notice.decide(false, false), "모두 회복: 회차가 끝난다");
        assert!(notice.decide(true, true), "새 회차는 다시 알린다");
    }

    /// 정기 점검이 디스크 부족을 저장이 실패하기 전에 알린다: 잠깐 스친 하락은 조용하고,
    /// 이어지면 한 번만, 빌드가 바닥을 오르내려도 늘지 않고, 여유가 충분히 이어진 뒤의
    /// 하락은 다시 알린다. 바닥과 같은 값과 측정 실패는 부족이 아니다.
    #[test]
    fn the_maintenance_check_warns_once_while_disk_space_stays_low() {
        use term_contracts::metrics::{DiskSample, Metric};
        use term_contracts::U64String;

        let dir = tempfile::tempdir().expect("tempdir");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .expect("daemon start")
            .state;
        let mount = state.paths.journals_dir().to_string_lossy().into_owned();
        let mut notices = FailureNotices::default();
        // 점검 한 번. 지금까지 올라온 디스크 부족 알림의 사유(남은 크기)를 돌려준다.
        let mut checked = |free: Option<u64>| -> Vec<String> {
            state.host.lock().unwrap().0.as_mut().unwrap().disks = vec![DiskSample {
                mount: mount.clone(),
                capacity_bytes: Metric::measured("test", U64String::new(100 << 30).unwrap()),
                free_bytes: match free {
                    Some(bytes) => Metric::measured("test", U64String::new(bytes).unwrap()),
                    None => Metric::unavailable("test", "no reading"),
                },
            }];
            check(&state, &mut notices);
            let interventions = state.interventions.lock().unwrap();
            interventions
                .recent()
                .into_iter()
                .filter(|n| n.report.notification_type.as_deref() == Some("disk_low"))
                .map(|n| {
                    assert!(n.report.validate().is_ok());
                    assert!(n.report.pty_session_id.is_none());
                    n.report.detail.unwrap_or_default()
                })
                .collect()
        };
        const FLOOR: u64 = DISK_HEADROOM_FLOOR_BYTES;

        assert!(
            checked(Some(FLOOR)).is_empty(),
            "바닥과 같으면 부족이 아니다"
        );
        assert!(checked(Some(FLOOR)).is_empty());
        assert!(checked(Some(FLOOR - 1)).is_empty(), "첫 점검은 지켜본다");
        assert!(checked(Some(FLOOR)).is_empty(), "스친 하락은 조용하다");
        assert!(checked(Some(FLOOR - 1)).is_empty());
        assert!(checked(None).is_empty(), "측정하지 못한 점검은 세지 않는다");
        assert_eq!(checked(Some(FLOOR - 1)), ["1.9 GiB"], "이어지면 알린다");
        assert_eq!(checked(Some(1 << 29)).len(), 1, "더 줄어도 같은 회차다");

        // 여유가 9번 이어진 것으로는 회차가 끝나지 않는다.
        for _ in 0..9 {
            checked(Some(FLOOR));
        }
        checked(Some(1 << 29));
        assert_eq!(
            checked(Some(1 << 29)).len(),
            1,
            "오르내리는 동안은 쌓지 않는다"
        );
        for _ in 0..10 {
            checked(Some(FLOOR));
        }
        assert_eq!(checked(Some(1 << 29)).len(), 1);
        assert_eq!(checked(Some(1 << 29)), ["1.9 GiB", "0.5 GiB"], "새 회차");
    }

    /// 실제 원장 쓰기 실패가 저널과 같은 경로로 알림 한 건까지 이어지는지. 디스크를
    /// 채우는 대신 임시 파일 자리에 디렉터리를 둬서 쓰기가 실제로 실패하게 한다.
    #[test]
    fn a_real_ledger_write_failure_reaches_one_valid_notice_per_episode() {
        let mut notice = FailureNotice::default();
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("governance-ledger.json");
        let ledger = GovernanceLedger::new(path.clone());
        let workload = WorkloadId::generate();
        ledger.note_suspended(&workload, vec![identity(10)], None);
        assert!(
            ledger_failure_to_report(&ledger, &mut notice).is_none(),
            "정상 쓰기"
        );

        let blocked = path.with_extension("json.tmp");
        std::fs::create_dir(&blocked).expect("block the temp file");
        ledger.note_suspended(&workload, vec![identity(11)], None);
        assert!(ledger.is_write_failing());
        let reason =
            ledger_failure_to_report(&ledger, &mut notice).expect("첫 실패는 알림 건이 된다");
        assert!(!reason.is_empty());
        let notice_report = storage_failure_report(StorageFailure::Ledger, None, &reason, 1);
        assert!(
            notice_report.validate().is_ok(),
            "화면에 가는 알림은 계약을 통과해야 한다"
        );
        assert_eq!(
            notice_report.notification_type.as_deref(),
            Some("ledger_write_failed")
        );
        // 실패가 이어져도 다시 알리지 않는다.
        ledger.note_suspended(&workload, vec![identity(12)], None);
        assert!(ledger_failure_to_report(&ledger, &mut notice).is_none());

        // 쓰기가 도착하면 회차가 끝나고, 다음 실패는 다시 알린다.
        std::fs::remove_dir(&blocked).expect("unblock");
        ledger.note_resumed(&workload);
        assert!(!ledger.is_write_failing());
        assert!(ledger_failure_to_report(&ledger, &mut notice).is_none());
        std::fs::create_dir(&blocked).expect("block again");
        ledger.note_suspended(&workload, vec![identity(13)], None);
        assert!(
            ledger_failure_to_report(&ledger, &mut notice).is_some(),
            "새 회차는 다시 알림 건이 된다"
        );
        std::fs::remove_dir(&blocked).expect("unblock");
    }
}
