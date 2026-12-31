//! Daemon-wide shared state: workloads/sessions registries, connections
//! (event fan-out), queue, ledger, telemetry, and the revision counter.
//!
//! Locking discipline: every field has its own mutex; never hold two
//! registry locks while performing storage/platform calls. Cross-cutting
//! operations (launch, finalize) run on dedicated blocking threads.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use term_contracts::error::RpcError;
use term_contracts::ids::{
    ConnectionId, ProcessIdentity, RequestId, SessionId, ViewId, WorkloadId,
};
use term_contracts::intervention::{InterventionNotice, InterventionReport};
use term_contracts::launch::{ClaudeProvider, LaunchMode, LaunchPolicy, Priority};
use term_contracts::metrics::{HostSample, MetricQuality, PressureLevel, WorkloadUsage};
use term_contracts::rpc::RpcEventKind;
use term_contracts::snapshot::{Capabilities, QueueEntry, QueueReason, ReliefPolicy, ReliefState};
use term_contracts::state::{TerminalConnection, WorkloadState};
use term_contracts::workload::WorkloadDescriptor;
use term_core::reservation::{
    CallOutcome, HeapCounters, ReservationOptions, ResourceClass, ResourceLease, ResourceWaiter,
    UsageSample, COLD_CALL_BYTES,
};
use term_core::{
    Clock as _, CpuPressureTracker, MonotonicClock, PressureTracker, ReservationLedger,
    WorkloadQueue,
};
use term_platform::telemetry::TelemetrySampler;
use term_platform::{GroupHandle, ResourcePlatform};
use term_storage::Storage;
use tokio::sync::{mpsc, Notify};

use crate::auth::DataTokens;
use crate::config::DaemonConfig;
use crate::paths::Paths;
use crate::sessions::SessionEntry;

/// Connection role after hello.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnRole {
    Control,
    Data,
}

fn remote_origin_matches(origin: &crate::ipc::Origin, expected: Option<&iroh::EndpointId>) -> bool {
    match origin {
        crate::ipc::Origin::Local => false,
        crate::ipc::Origin::Remote { device_id } => {
            expected.is_none_or(|expected| expected == device_id)
        }
    }
}

/// [`ConnHandle::reserve_frame`]이 큐 칸을 주지 못한 이유 — 데이터 프레임(펌프) 전용.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameBackoff {
    /// 큐가 가득 찼다(연결은 살아 있다) — 보내는 쪽이 물러나 잠시 뒤 다시 시도한다.
    QueueFull,
    /// 연결이 이미 닫혀 있다 — 이 연결의 뷰는 정리 대상이다.
    Closed,
}

/// One live IPC connection: an outbound frame queue (encoded bytes) plus
/// routing metadata.
pub struct ConnHandle {
    pub conn_id: ConnectionId,
    pub role: ConnRole,
    pub origin: crate::ipc::Origin,
    /// For data connections: the control connection whose views this data
    /// connection serves.
    pub linked_control: Option<ConnectionId>,
    /// Bounded outbound FIFO (`limits.control_queue_entries`, defaults.json).
    /// Control producers `try_send`; a full control queue means the peer
    /// stopped draining. Data producers (session pumps) reserve a slot and
    /// back off on a full queue instead — see [`ConnHandle::reserve_frame`].
    pub tx: mpsc::Sender<Vec<u8>>,
    /// Latest-only copies of full-snapshot events (`queue.changed`,
    /// `resource.snapshot`), per-workload `workload.changed` and per-mission
    /// `mission.changed` frames.
    /// These events carry complete state that the UI reconciles via
    /// `revision` + snapshot, so an intermediate copy may be dropped when a
    /// newer one is pending — under a launch storm this keeps RPC responses
    /// from starving behind dozens of ~50 KiB queue frames.
    pub coalesced: std::sync::Mutex<CoalescedOut>,
    pub closed: std::sync::atomic::AtomicBool,
    /// Wakes the connection's writer loop when `closed` is set from outside
    /// it (control queue overflow, control teardown closing its data link);
    /// the writer races its socket writes against this, so teardown does
    /// not wait for a stalled peer.
    pub close_wake: Notify,
}

/// Pending latest-only outbound frames. `wake_pending` records whether a
/// WAKE sentinel for the current contents is queued; when a sentinel could
/// not be enqueued (full queue) the next coalesced send retries it instead
/// of leaving the newest frame stuck behind the cap. The workload map is
/// bounded by the workload registry (live + retained-finished ids only);
/// the mission map by the stored missions (one small hint frame per id).
#[derive(Default)]
pub struct CoalescedOut {
    /// Full-snapshot slots (event-kind discriminant).
    slots: HashMap<u8, Vec<u8>>,
    /// Latest `workload.changed` frame per workload id — every
    /// `agent_session.report` hook and telemetry tick re-broadcasts the
    /// full summary, so only the newest copy per workload needs to land.
    workloads: HashMap<String, (u64, Vec<u8>)>,
    /// Publication order within this batch, including replacements.
    workload_sequence: u64,
    /// Latest `mission.changed` hint per mission id. The hint carries only
    /// `latest_seq` (the UI re-syncs when it is newer), and the mission
    /// actor's first sweep announces every non-archived mission at once —
    /// FIFO frames would overflow the cap and close a fresh control link.
    missions: HashMap<String, Vec<u8>>,
    /// Latest `session.flow_blocked` per view id. The frame is a badge state
    /// (`blocked` on/off); a view whose reader lags crosses the credit line
    /// over and over, and FIFO copies of that filled the control queue and
    /// closed the connection — every pane then failed to attach.
    flows: HashMap<String, Vec<u8>>,
    wake_pending: bool,
}

impl ConnHandle {
    /// Sentinel waking the writer loop without carrying data.
    pub const WAKE: &'static [u8] = b"";

    /// Enqueue an order-sensitive frame. When a CONTROL queue sits at the
    /// `control_queue_entries` cap the peer is a slow reader: THIS
    /// connection only is closed (spec §3 violation semantics) and the
    /// caller sees `false`; daemon memory stays bounded to the cap.
    ///
    /// A data connection is never closed for a full queue (its budget is
    /// byte-based, 02-runner §2): the frame is refused (`false`) and the
    /// connection stays up. Data producers use [`ConnHandle::reserve_frame`].
    pub fn send(&self, frame: Vec<u8>) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        match self.tx.try_send(frame) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                if self.role == ConnRole::Control {
                    // 조용히 닫히면 앱에는 "세션에 연결하지 못했습니다"만 남는다 — 원인을 남긴다.
                    tracing::warn!(
                        conn = %self.conn_id,
                        "control queue full (peer not draining); closing the connection"
                    );
                    self.close();
                }
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        }
    }

    /// 순서 있는 데이터 프레임(세션 레코드) 한 칸을 예약한다 — 큐가 가득 차도
    /// 연결을 끊지 않는다. 저널 재생은 여러 세션의 펌프가 한 데이터 연결의
    /// 유한 큐(기본 128칸)를 나눠 쓰고 흐름 예산은 바이트 기준이므로(02-runner
    /// §2·§4), 순간적인 가득 참은 느린 독자가 아니라 역압이다: `QueueFull`이면
    /// 펌프가 커서를 그대로 두고 몇 ms 뒤 같은 레코드를 다시 시도한다. 가득 찬
    /// 큐에서 연결을 닫으면 한 pane의 재생이 같은 연결의 모든 pane 재생을
    /// 죽이고 → UI가 다시 붙어 모든 저널을 처음부터 재생하고 → 다시 가득 차는
    /// 순환이 된다(화면 깜빡임, "기록 재생 중…" 갇힘).
    ///
    /// 예약은 "여유 확인 + 넣기"를 한 단계로 만든다: 펌프는 칸을 확보한 뒤에만
    /// 흐름 원장에 기록하고 그 permit으로 보낸다. 그래서 같은 연결을 쓰는 여러
    /// 펌프가 동시에 경계에 닿아도 넘치지 않고, 원장이 커서보다 앞서지도 않는다.
    /// permit을 보내지 않고 버리면 칸이 돌아간다. 메모리는 큐 상한이 막는다.
    pub fn reserve_frame(&self) -> Result<mpsc::Permit<'_, Vec<u8>>, FrameBackoff> {
        if self.closed.load(Ordering::Acquire) {
            return Err(FrameBackoff::Closed);
        }
        self.tx.try_reserve().map_err(|error| match error {
            mpsc::error::TrySendError::Full(()) => FrameBackoff::QueueFull,
            mpsc::error::TrySendError::Closed(()) => FrameBackoff::Closed,
        })
    }

    /// Queue a full-snapshot event; at most one pending per `slot`
    /// (event-kind discriminant). Returns true when a frame is now pending.
    pub fn send_coalesced(&self, slot: u8, frame: Vec<u8>) -> bool {
        self.send_latest(|out| {
            out.slots.insert(slot, frame);
        })
    }

    /// Queue `workload.changed`; at most one pending per workload id —
    /// the summary fully describes one workload, so intermediates may drop
    /// while the newest copy survives.
    pub fn send_workload_changed(&self, workload_id: &str, frame: Vec<u8>) -> bool {
        self.send_latest(|out| {
            out.workload_sequence += 1;
            out.workloads
                .insert(workload_id.to_string(), (out.workload_sequence, frame));
        })
    }

    /// Queue `mission.changed`; at most one pending per mission id — the
    /// hint only says "re-sync if `latest_seq` is newer", so the newest
    /// copy per mission is all that needs to land.
    pub fn send_mission_changed(&self, mission_id: &str, frame: Vec<u8>) -> bool {
        self.send_latest(|out| {
            out.missions.insert(mission_id.to_string(), frame);
        })
    }

    /// Queue `session.flow_blocked`; at most one pending per view id — the
    /// newest badge state is all the UI needs.
    pub fn send_flow_blocked(&self, view_id: &str, frame: Vec<u8>) -> bool {
        self.send_latest(|out| {
            out.flows.insert(view_id.to_string(), frame);
        })
    }

    /// Insert one latest-only frame and make sure a WAKE sentinel covers it.
    fn send_latest(&self, insert: impl FnOnce(&mut CoalescedOut)) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        let mut pending = self.coalesced.lock().unwrap_or_else(|p| p.into_inner());
        insert(&mut pending);
        if pending.wake_pending {
            // A wake draining these contents is already queued.
            return true;
        }
        match self.tx.try_send(Self::WAKE.to_vec()) {
            Ok(()) => {
                pending.wake_pending = true;
                true
            }
            // Queue full: keep the latest copy coalesced (revision covers
            // the loss); the next coalesced send retries the wake.
            Err(_) => false,
        }
    }

    /// Mark the connection closed for producers and wake its writer loop,
    /// which tears the connection down even while blocked writing to a
    /// peer that stopped reading. Idempotent.
    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.close_wake.notify_one();
    }

    /// Take all pending coalesced frames, ordered for determinism (snapshot
    /// slots first, then workloads in publication order, then mission ids), and re-arm the
    /// wake sentinel.
    pub fn take_coalesced(&self) -> Vec<Vec<u8>> {
        let mut pending = self.coalesced.lock().unwrap_or_else(|p| p.into_inner());
        pending.wake_pending = false;
        let mut slots: Vec<(u8, Vec<u8>)> = pending.slots.drain().collect();
        slots.sort_by_key(|(slot, _)| *slot);
        let mut workloads: Vec<_> = pending
            .workloads
            .drain()
            .map(|(_, update)| update)
            .collect();
        workloads.sort_unstable_by_key(|(sequence, _)| *sequence);
        pending.workload_sequence = 0;
        let mut missions: Vec<(String, Vec<u8>)> = pending.missions.drain().collect();
        missions.sort_by(|(a, _), (b, _)| a.cmp(b));
        let mut flows: Vec<(String, Vec<u8>)> = pending.flows.drain().collect();
        flows.sort_by(|(a, _), (b, _)| a.cmp(b));
        slots
            .into_iter()
            .map(|(_, frame)| frame)
            .chain(workloads.into_iter().map(|(_, frame)| frame))
            .chain(missions.into_iter().map(|(_, frame)| frame))
            .chain(flows.into_iter().map(|(_, frame)| frame))
            .collect()
    }
}

/// In-memory workload registry entry. Sensitive argv/env live ONLY here
/// (spec §6: 원문 argv/env는 DB에 쓰지 않는다) — never persisted, never logged.
pub struct WorkloadEntry {
    pub workload_id: WorkloadId,
    pub session_id: SessionId,
    pub request_id: Option<RequestId>,
    pub mode: LaunchMode,
    /// Mirrored `WorkloadState`; storage remains the source of truth (the
    /// mirror is updated after each successful storage transition).
    pub state: WorkloadState,
    pub title: String,
    pub cwd: String,
    pub program: String,
    /// Effective policy at launch; updated in place by
    /// `workload.update_policy` (storage has no policy-update API — see
    /// done/I04 deviations: the runtime copy is authoritative).
    pub policy: LaunchPolicy,
    /// The policy as requested (launch or `workload.update_policy`). A
    /// managed request larger than this host can admit is fitted into
    /// `policy` (`orchestrator::fit_policy_to_host`); the scheduler re-fits
    /// from this on every pass, so a queued run starts with what the host can
    /// give once memory frees up instead of waiting for headroom a fixed
    /// launch-time value may never see.
    pub requested_policy: LaunchPolicy,
    /// Priority at launch; updated by `workload.reprioritize`.
    pub priority: Priority,
    pub max_duration: Option<std::time::Duration>,
    pub shell_deadline: Option<Instant>,
    /// Full launch descriptor for QUEUED managed workloads (queue input;
    /// taken when the scheduler starts the launch).
    pub descriptor: Option<WorkloadDescriptor>,
    pub queue_reason: Option<QueueReason>,
    /// Retry a failed durable interruption of an admitted, unstarted job.
    pub starting_recovery_at: Option<Instant>,
    pub cancel_requested: bool,
    pub root_exited: bool,
    pub exit_code: Option<i32>,
    pub last_error_code: Option<String>,
    pub missing_capabilities: Vec<String>,
    /// Live OS resource group (managed, while attached).
    pub group: Option<GroupHandle>,
    /// Session actor driver (set once the PTY exists).
    pub actor: Option<Arc<term_pty::actor::SessionActorHandle>>,
    /// True once the reservation was released (terminal or launch abort);
    /// release happens exactly once.
    pub reservation_released: bool,
    /// Managed workload holds a reservation from admission to terminal.
    pub reserved: bool,
    /// Target exit code reported through the launch gate (Windows helpers
    /// wait for the target; Unix helpers exec so the PTY child IS the target).
    pub gate_exit_code: Mutex<Option<i32>>,
    /// Attach state for the workload summary.
    pub connection: TerminalConnection,
    /// PTY 첫 자식(셸 모드에서는 셸) pid — 에이전트 트리 감시의 루트.
    /// 재사용 방어는 이 맨 pid만으로 안 된다: 관측·완화의 닻은
    /// [`DaemonState::shell_identity`]가 돌려주는 스폰 시점 신원이다(F1).
    pub shell_pid: Option<u32>,
    /// Non-secret effort forced for this Kimi handoff process.
    pub kimi_handoff_effort: Option<String>,
    /// 세션 안에서 관찰 중인 AI 코딩 에이전트(에이전트 감시 루프 소유).
    pub agent: Option<term_contracts::snapshot::AgentStatus>,
    /// 실행 명령만 보고 한 임시 식별 — 이어 받겠다고 적은 대화([`crate::agent_watch::stamp_shell_resume`]).
    /// 요약에 `launch_stamp`로 따로 싣는다: 데몬도 화면도 AI 터미널인지는 감시가 확인한 `agent`만 본다.
    pub launch_stamp: Option<term_contracts::snapshot::AgentStatus>,
    /// 이 셸에서 도는 무거운 빌드·시험(같은 루프가 [`crate::heavy_task`]로 정한다).
    pub heavy_task: Option<&'static str>,
    /// Set when the launch pipeline finished; guards a single terminal
    /// transition from racing paths.
    pub finalized: bool,
    /// 라우팅된 Claude pane의 provider 선택자(비밀 아님). 메모리에만 살고
    /// 엔트리와 함께 사라진다 — DB·스냅샷에는 쓰지 않는다. 관리 실행은
    /// 대기열에서 깨어날 때 이 값으로 `GateTarget.env_remove`를 다시 만들고
    /// 토큰을 저장소에서 다시 읽는다(`descriptor`에는 토큰이 없다).
    pub claude_provider: Option<ClaudeProvider>,
    /// 라우팅된 pane의 PTY 출력에서 provider 토큰을 지우는 redactor(저널
    /// 앞단, [`crate::sessions::RedactingJournal`]). 셸 모드는 런치 때, 관리
    /// 모드는 시작 시점에 다시 읽은 키로 넣는다(대기열에 있는 동안은
    /// `None`). 종료·실패·취소 전이에서 놓는다 — 토큰 사본을 종료된 엔트리가
    /// 붙들지 않게. `None`이면 출력은 손대지 않는다.
    pub redactor: Option<Arc<crate::connections::SecretRedactor>>,
}

/// 종료된 세션을 레지스트리에 더 붙들어 두는 개수. UI의 대기열 서랍은
/// 방금 끝난 실행에 "붙기"를 제공하므로 최근 세션은 재생 가능해야 하지만,
/// 그 밖의 세션은 회수한다 — `SessionEntry` 하나가 저널 오프셋 맵·흐름
/// 제어 상태·에폭을 데몬이 사는 내내 붙들고 있었다.
pub const FINALIZED_SESSIONS_RETAINED: usize = 32;

/// 종료된 워크로드를 레지스트리에 더 붙들어 두는 개수. 스냅샷은 매번
/// 레지스트리 전체를 직렬화하므로(01 §2, 64 KiB 프레임 예산) 무한히 쌓이면
/// `system.snapshot`이 영구히 BUSY가 된다. 이력 조회는 스토리지가 답한다.
pub const FINISHED_WORKLOADS_RETAINED: usize = 64;

/// The whole-daemon shared state.
/// 세션 상한 안의 실행 자리 하나([`DaemonState::reserve_launch_slot`]).
/// 드롭되면 자리를 돌려준다.
pub struct LaunchSlot<'a> {
    state: &'a DaemonState,
    /// 이 자리로 시작하는 실행이 등록할 id.
    pub workload_id: WorkloadId,
}

impl Drop for LaunchSlot<'_> {
    fn drop(&mut self) {
        self.state
            .launches_in_flight
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.workload_id);
    }
}

/// 한 컨트롤 연결(창)의 포커스 보고(`session.focus`, 08 §1).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FocusReport {
    /// 지금 입력을 받는 세션.
    pub focused: Option<SessionId>,
    /// 화면에 보이는 세션 전부(포커스 포함, 정렬·중복 제거). 구 앱은 비운다.
    pub visible: Vec<SessionId>,
}

/// Registered workloads that have not ended.
fn active_count(workloads: &HashMap<WorkloadId, Arc<Mutex<WorkloadEntry>>>) -> usize {
    workloads
        .values()
        .filter(|e| {
            let guard = e.lock().unwrap_or_else(|p| p.into_inner());
            !guard.state.is_terminal()
        })
        .count()
}

/// 세션 id 목록을 정렬하고 중복을 지운다.
fn sorted_unique(mut ids: Vec<SessionId>) -> Vec<SessionId> {
    ids.sort_by(|a, b| a.as_str().cmp(b.as_str()));
    ids.dedup_by(|a, b| a.as_str() == b.as_str());
    ids
}

/// 연결별 포커스 보고를 바꾼다. 포커스·보이는 목록이 모두 비면 보고를
/// 지운다. 실제로 바뀌었으면 true(보이는 목록의 순서는 따지지 않는다).
fn apply_focus_report(
    reports: &mut HashMap<ConnectionId, FocusReport>,
    conn: &ConnectionId,
    focused: Option<SessionId>,
    visible: Vec<SessionId>,
) -> bool {
    let next = FocusReport {
        focused,
        visible: sorted_unique(visible),
    };
    if next.focused.is_none() && next.visible.is_empty() {
        return reports.remove(conn).is_some();
    }
    let previous = reports.insert(conn.clone(), next.clone());
    previous.as_ref() != Some(&next)
}

/// 모든 보고의 포커스·보이는 세션 합집합(정렬·중복 제거).
fn exempt_from_reports(reports: &HashMap<ConnectionId, FocusReport>) -> Vec<SessionId> {
    sorted_unique(
        reports
            .values()
            .flat_map(|report| report.focused.iter().chain(report.visible.iter()).cloned())
            .collect(),
    )
}

/// 사라진 세션을 모든 보고에서 지운다. 바뀌었으면 true.
fn forget_session_in_reports(
    reports: &mut HashMap<ConnectionId, FocusReport>,
    session_id: &SessionId,
) -> bool {
    let mut changed = false;
    for report in reports.values_mut() {
        if report
            .focused
            .as_ref()
            .is_some_and(|id| id.as_str() == session_id.as_str())
        {
            report.focused = None;
            changed = true;
        }
        let before = report.visible.len();
        report
            .visible
            .retain(|id| id.as_str() != session_id.as_str());
        changed |= report.visible.len() != before;
    }
    reports.retain(|_, report| report.focused.is_some() || !report.visible.is_empty());
    changed
}

pub struct DaemonState {
    pub(crate) project_uploads: crate::terminal_project::Uploads,
    pub(crate) palette: crate::automation::palette::Previews,
    pub(crate) providers: crate::automation::providers::Store,
    pub(crate) ai_store: Mutex<Option<crate::automation::writer::AiStore>>,
    pub(crate) automation_monitor: crate::automation::diagnostics::Monitor,
    pub(crate) handoffs: Mutex<crate::handoff_rules::Store>,
    pub daemon_id: String,
    pub config: DaemonConfig,
    pub paths: Paths,
    pub storage: Arc<Storage>,
    /// O1 mission orchestration service (None while the feature gate is off).
    pub missions: Option<Arc<crate::mission::MissionService>>,
    pub platform: Arc<dyn ResourcePlatform>,
    pub caps: Mutex<Capabilities>,
    pub boot_id_reliable: bool,
    /// Host logical CPU count (admission `C = max(1, cpus/2)`).
    pub logical_cpus: u32,

    /// Globally increasing snapshot revision (starts at 1; every mutation
    /// bumps it; snapshots carry the current value).
    pub revision: AtomicU64,
    pub clock: MonotonicClock,

    /// Serializes direct admission with publication of a managed queue entry.
    pub(crate) admission_gate: Mutex<()>,
    pub queue: WorkloadQueue<MonotonicClock>,
    pub ledger: ReservationLedger,
    pub(crate) model_history: crate::model_history::Store,
    /// Optional GPU inventory provider. No platform provider is enabled by
    /// default; callers must supply verified, stable device identifiers.
    pub gpu_inventory: Mutex<Option<Arc<dyn GpuInventory>>>,
    pub telemetry: Mutex<TelemetrySampler>,
    pub pressure: Mutex<PressureTracker<MonotonicClock>>,
    /// CPU 포화도 히스테리시스(08 §1) — 메모리 압력과 같은 규칙, 다른 축.
    pub cpu_pressure: Mutex<CpuPressureTracker<MonotonicClock>>,
    /// Last host sample + the monotonic ms it was taken at.
    pub host: Mutex<(Option<HostSample>, u64)>,
    pub pressure_level: Mutex<PressureLevel>,
    /// Effective CPU saturation level (the tracker's output, cached for
    /// readers that must not take the tracker lock).
    pub cpu_pressure_level: Mutex<PressureLevel>,
    pub reconciliation_required: AtomicBool,
    /// 재조정이 필요하게 만든 생존 프로세스(관리 워크로드 소유)와 그 판정
    /// 시각. 텔레메트리 틱이 확인해 모두 사라지거나 유예가 지나면
    /// `reconciliation_required`를 끈다(예전에는 끄는 곳이 없어 데몬이 사는
    /// 내내 관리 실행이 WAIT_TELEMETRY에 머물렀다).
    pub reconciliation_survivors:
        Mutex<Option<(Instant, Vec<term_contracts::ids::ProcessIdentity>)>>,
    /// Reserved shell roots survive ordinary reconciliation grace periods.
    pub reconciliation_reserved_roots: Mutex<Vec<term_contracts::ids::ProcessIdentity>>,

    pub connections: Mutex<HashMap<ConnectionId, Arc<ConnHandle>>>,
    pub workloads: Mutex<HashMap<WorkloadId, Arc<Mutex<WorkloadEntry>>>>,
    pub sessions: Mutex<HashMap<SessionId, Arc<SessionEntry>>>,
    /// 최근 종료된 세션 id 링([`FINALIZED_SESSIONS_RETAINED`]개). 링에 있는
    /// 동안은 레지스트리에 남아 재attach·재생이 가능하고, 밀려나면
    /// [`DaemonState::retire_session_if_cold`]가 회수한다.
    pub finalized_sessions: Mutex<VecDeque<SessionId>>,
    /// 종료 상태에 도달한 워크로드 id 링([`FINISHED_WORKLOADS_RETAINED`]개).
    /// 이력의 진실 원본은 스토리지다 — 메모리 레지스트리는 살아 있는 것과
    /// "최근"만 담는다.
    pub finished_workloads: Mutex<VecDeque<WorkloadId>>,

    /// Daemon-wide journal byte budget (2 GiB default, shared by sessions).
    pub journal_budget: Arc<Mutex<term_pty::journal::GlobalJournalBudget>>,
    /// 최근 개입 신호 링(W1-5: `intervention.list`가 반환) + 멱등 판정.
    pub interventions: Mutex<InterventionRing>,
    /// 같은 체크아웃의 에이전트 터미널끼리 주고받는 파일 접촉·메시지([`crate::swarm`]).
    pub swarm: crate::swarm::Board,
    /// Daemon-wide raw/transport output budgets (8/24 MiB, shared by views).
    pub flow_budget: Arc<Mutex<term_pty::flow::GlobalOutputBudget>>,

    pub data_tokens: DataTokens,
    pub remote: crate::remote::RemoteService,
    pub uploads: crate::host::UploadStore,
    pub summary: Arc<crate::summary::SummaryService>,
    pub(crate) outlines: Arc<crate::automation::outline::Requests>,
    /// 로컬 관측 게이트웨이(루프백 프록시 + 토큰 장부). 수신은 별도
    /// 태스크(`gateway::serve`), 정책은 `gateway.set_policy`가 소유한다.
    pub gateway: Arc<crate::gateway::Gateway>,

    /// Cached per-workload usage from the telemetry loop.
    pub usage_cache: Mutex<HashMap<WorkloadId, WorkloadUsage>>,
    /// 컨트롤 연결이 지금 보고 있는 세션(`session.focus`, 08 §1). 연결 하나에
    /// 보고 하나(포커스 하나 + 보이는 세션들) — 연결이 닫히면
    /// [`DaemonState::remove_connection`]이 지운다.
    pub focused_sessions: Mutex<HashMap<ConnectionId, FocusReport>>,
    // An automation/settings page reports no visible terminals. Remember the
    // last real terminal until this window actually selects another one.
    pub last_terminal: Mutex<HashMap<ConnectionId, SessionId>>,
    /// 압력 완화(08 §2)의 결정 코어. 텔레메트리 틱과 `session.relief`가
    /// 공유하며, 락을 쥔 채로 플랫폼을 부르지 않는다(계획 → 락 해제 →
    /// 적용 → 락 → 기록).
    pub relief: Mutex<crate::relief::ReliefController>,
    /// 자원 가드(08 §5)의 결정 코어. 같은 규율로 공유된다.
    pub guard: Mutex<crate::guard::GuardController>,
    /// 이 호스트의 기본 가드 정책(기동 때 호스트 코어·메모리로 유도). 스냅샷이
    /// 설정 화면의 "기본값으로" 복원용으로 싣는다.
    pub guard_policy_default: term_contracts::snapshot::GuardPolicy,
    /// 크래시 안전 장부(가드·완화가 OS에 걸어 둔 조작).
    pub governance_ledger: crate::governance_ledger::GovernanceLedger,
    /// 종료 경로가 시작됐다 — 이미 계획된 자동 정지·양보도 적용하지 않는다.
    pub governance_closing: AtomicBool,
    /// 세션 상한을 통과해 시작하는 중인 실행([`LaunchSlot`]).
    pub launches_in_flight: Mutex<HashSet<WorkloadId>>,
    /// 직접 셸의 관측 멤버(루트 트리 + 부모가 바뀌어 트리 밖으로 나간 예전
    /// 멤버 + 워크로드 env 태그가 붙은 고아). 텔레메트리 스레드가 2초마다
    /// 갱신하고, 계량 공급자와 정지·양보 적용이 함께 읽는다.
    pub shell_members: Arc<Mutex<HashMap<WorkloadId, Vec<ProcessIdentity>>>>,
    /// `Capabilities.suspend_resume`이 Supported인가 — 데몬 기동에 한 번.
    pub suspend_resume_supported: bool,
    /// `Capabilities.scheduling_yield`가 Supported인가 — 데몬 기동에 한 번만
    /// 확인한다(틱마다 백엔드를 다시 탐지하지 않는다).
    pub scheduling_yield_supported: bool,

    /// The tokio runtime handle (blocking adapters + gate pipes need it on
    /// threads outside the async context).
    pub runtime: tokio::runtime::Handle,
    /// Shutdown signaling: `true` once shutdown was requested.
    pub shutdown: tokio::sync::watch::Sender<bool>,
    /// daemon.shutdown(stop_workloads=true) sets this before shutdown.
    pub stop_workloads_on_shutdown: AtomicBool,
    /// Whether the retention sweep already ran a successful VACUUM this
    /// daemon lifetime (the file rebuild is too expensive to repeat).
    pub db_vacuumed: AtomicBool,
    /// Last client/workload activity for the idle-exit policy.
    pub last_activity: Mutex<Instant>,
}

/// Supplies fresh device identifiers for cooperative GPU admission.
/// `None` means unavailable; an empty vector means no devices.
pub trait GpuInventory: Send + Sync {
    fn devices(&self) -> Option<Vec<String>>;

    /// Stop accepting queries and reap any owned probes before daemon exit.
    fn shutdown(&self) {}

    /// CUDA-visible device identifier for an admitted device.
    fn cuda_visible_device(&self, _device_id: &str) -> Option<String> {
        None
    }
}

/// Only this object owns capacity. Allocation tags can outlive it and
/// retain the detached counters, never the lease or its daemon.
pub(crate) struct ModelLease {
    lease: ResourceLease,
    heap: Arc<HeapCounters>,
    cpu_ns: AtomicU64,
    bytes: AtomicU64,
    unavailable: AtomicBool,
    polling: AtomicBool,
    failed: AtomicBool,
}

fn thread_cpu_ns() -> Option<u64> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let mut ts = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: ts points to a writable timespec for this synchronous call.
        if unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts) } == 0 {
            return (ts.tv_sec as u64)
                .checked_mul(1_000_000_000)?
                .checked_add(ts.tv_nsec as u64);
        }
    }
    None
}

impl ModelLease {
    pub(crate) fn new(lease: ResourceLease, rss: Option<u64>) -> Self {
        let heap = Arc::new(HeapCounters::default());
        lease.track_heap(heap.clone(), rss);
        Self {
            lease,
            heap,
            cpu_ns: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
            unavailable: AtomicBool::new(false),
            polling: AtomicBool::new(false),
            failed: AtomicBool::new(false),
        }
    }

    pub(crate) fn remaining(&self) -> Option<std::time::Duration> {
        let usage = self.lease.usage();
        usage
            .options
            .max_duration
            .map(|max| max.saturating_sub(usage.active_time))
    }

    pub(crate) fn outcome(&self, outcome: CallOutcome) {
        self.lease.call_outcome(outcome);
    }

    pub(crate) fn bind_proposal(&self, id: &str, session: Option<[u8; 16]>) {
        if let Some(session) = session {
            self.lease.bind_session(session);
        }
        self.lease
            .bind_proposal(crate::model_history::proposal_token(id));
    }

    pub(crate) fn backup(&self, backup: bool) {
        self.lease.mark_backup(backup);
    }

    pub(crate) fn model_cost(&self, micros: u64) {
        self.lease.model_cost(micros);
    }

    pub(crate) fn model_response(
        &self,
        revision: term_core::reservation::ModelRevision,
        streaming: bool,
    ) {
        self.lease.model_response(revision, streaming);
    }

    pub(crate) fn note_peer(&self, response: &reqwest::Response) {
        let external = response.url().scheme() == "https"
            && response
                .remote_addr()
                .is_some_and(|a| crate::model_history::capture::study::transport::external(a.ip()));
        self.lease.note_external_peer(external);
    }

    pub(crate) fn proof_allows_send(&self, retry: bool) -> bool {
        self.lease.proof_allows_send(retry)
    }

    pub(crate) fn refine_gateway(
        &self,
        state: &DaemonState,
        key: term_core::reservation::ModelKey,
        bytes: usize,
    ) -> bool {
        self.lease
            .revalidate_model(key, bytes as u64, || state.admission_host())
            .is_ok()
    }

    pub(crate) fn buffers(&self, bytes: usize) {
        self.bytes.store(bytes as u64, Ordering::Relaxed);
        self.publish();
    }

    fn publish(&self) {
        let resident_bytes = self.bytes.load(Ordering::Relaxed);
        let valid = !self.unavailable.load(Ordering::Relaxed);
        self.lease.record(valid.then(|| UsageSample {
            cpu_ms: self.cpu_ns.load(Ordering::Relaxed).div_ceil(1_000_000),
            resident_bytes,
        }));
    }

    pub(crate) fn discard_sample(&self) {
        self.failed.store(true, Ordering::Relaxed);
    }

    pub(crate) fn measure_result<T, E>(&self, f: impl FnOnce() -> Result<T, E>) -> Result<T, E> {
        let result = self.measure(f);
        if result.is_err() {
            self.discard_sample();
        }
        result
    }

    /// Never span an await with a thread counter. The relay measures
    /// each poll on whichever runtime worker is actually executing it.
    pub(crate) fn measure<T>(&self, f: impl FnOnce() -> T) -> T {
        let before = thread_cpu_ns();
        let output = crate::heap_accounting::scope(&self.heap, f);
        match before.and_then(|start| thread_cpu_ns()?.checked_sub(start)) {
            Some(ns) => {
                self.cpu_ns.fetch_add(ns, Ordering::Relaxed);
            }
            None => self.unavailable.store(true, Ordering::Relaxed),
        }
        self.publish();
        output
    }

    pub(crate) async fn drive<F: std::future::Future>(
        lease: Option<&Self>,
        future: F,
    ) -> F::Output {
        let Some(call) = lease else {
            return future.await;
        };
        let mut future = std::pin::pin!(future);
        call.polling.store(true, Ordering::Relaxed);
        let output = std::future::poll_fn(|cx| call.measure(|| future.as_mut().poll(cx))).await;
        call.polling.store(false, Ordering::Relaxed);
        output
    }
}

impl Drop for ModelLease {
    fn drop(&mut self) {
        // A cancelled or failed future can leave a partial sample. Never
        // learn from an unwinding stack or an unfinished timed-out request.
        if self.polling.load(Ordering::Relaxed) || std::thread::panicking() {
            self.outcome(CallOutcome::Cancelled);
        }
        if self.polling.load(Ordering::Relaxed)
            || self.failed.load(Ordering::Relaxed)
            || std::thread::panicking()
            || self.lease.usage().expired
        {
            self.lease.record(None);
        } else {
            self.lease.observe_rss(crate::heap_accounting::rss());
        }
    }
}

impl DaemonState {
    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::Acquire)
    }

    pub fn bump_revision(&self) -> u64 {
        self.revision.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn now_ms(&self) -> u64 {
        self.clock.now_ms()
    }

    pub fn touch_activity(&self) {
        *self.last_activity.lock().unwrap_or_else(|p| p.into_inner()) = Instant::now();
    }

    // -- connections ---------------------------------------------------------

    pub fn register_connection(&self, handle: Arc<ConnHandle>) {
        let remote =
            handle.role == ConnRole::Control && remote_origin_matches(&handle.origin, None);
        self.connections
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(handle.conn_id.clone(), Arc::clone(&handle));
        // attach가 데이터 연결보다 빨랐다면 대기 중인 펌프가 다음 재시도까지
        // 기다리지 않도록 한다. 뷰를 조회하기 전에 레지스트리 잠금을 놓는다.
        if let Some(control) = &handle.linked_control {
            let sessions: Vec<_> = self
                .sessions
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .values()
                .cloned()
                .collect();
            for session in sessions {
                if !Self::views_for_conn(&session, control).is_empty() {
                    session.wake();
                }
            }
        }
        if remote {
            self.notify_remote_changed();
        }
        self.touch_activity();
    }

    pub fn remove_connection(&self, conn_id: &ConnectionId) {
        self.outlines.disconnect(conn_id);
        self.summary.requests.disconnect(conn_id);
        let removed = self
            .connections
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(conn_id);
        if removed
            .is_some_and(|h| h.role == ConnRole::Control && remote_origin_matches(&h.origin, None))
        {
            self.notify_remote_changed();
        }
        if let Some(missions) = &self.missions {
            missions.drop_connection(conn_id);
        }
        // 닫힌 창은 아무것도 보고 있지 않다(08 §1): 그 연결의 포커스만
        // 지운다 — 다른 창의 포커스는 그대로다.
        self.last_terminal
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(conn_id);
        let had_focus = self
            .focused_sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(conn_id)
            .is_some();
        if had_focus {
            self.bump_revision();
        }
        self.touch_activity();
    }

    // -- focus (08 §1) ---------------------------------------------------

    /// 모든 컨트롤 연결의 포커스 합집합(정렬·중복 제거).
    pub fn focused_session_ids(&self) -> Vec<SessionId> {
        let ids = self
            .focused_sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .filter_map(|report| report.focused.clone())
            .collect();
        sorted_unique(ids)
    }

    /// 자동 완화·정지에서 빠지는 세션: 모든 연결의 포커스와 화면에 보이는
    /// 세션의 합집합(정렬·중복 제거). 2×2로 지켜보는 에이전트가 포커스
    /// 하나만 빼고 양보·정지되지 않게 한다.
    pub fn exempt_session_ids(&self) -> Vec<SessionId> {
        exempt_from_reports(
            &self
                .focused_sessions
                .lock()
                .unwrap_or_else(|p| p.into_inner()),
        )
    }

    /// 이 연결의 포커스만 세우거나(Some) 지운다(None) — 보이는 세션 목록은
    /// 비운다. 실제로 바뀌었으면 true.
    pub fn set_focused_session(&self, conn: &ConnectionId, session_id: Option<SessionId>) -> bool {
        self.set_focus(conn, session_id, Vec::new())
    }

    /// 이 연결의 포커스와 보이는 세션을 통째로 바꾼다. 둘 다 비면 보고를
    /// 지운다. 실제로 바뀌었으면 true(순서는 따지지 않는다).
    pub fn set_focus(
        &self,
        conn: &ConnectionId,
        focused: Option<SessionId>,
        visible: Vec<SessionId>,
    ) -> bool {
        if let Some(next) = &focused {
            let previous = self
                .last_terminal
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(conn.clone(), next.clone());
            if let Some(old) = previous.filter(|old| old != next) {
                if let Some(session) = self.session(&old) {
                    // A read-only observer switching tabs cannot stop the writer.
                    let owner = session
                        .owner_view
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .clone();
                    if owner.is_none_or(|id| Self::views_for_conn(&session, conn).contains(&id)) {
                        crate::automation::note_focus_left(&session);
                    }
                }
            }
        }
        let mut reports = self
            .focused_sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        apply_focus_report(&mut reports, conn, focused, visible)
    }

    /// 세션이 사라졌다(워크로드 종료/회수): 그 세션을 보고 있던 모든 연결의
    /// 포커스·보이는 목록에서 지운다 — 스냅샷이 죽은 세션을 포커스로
    /// 광고하면 안 된다.
    pub fn clear_focus_for_session(&self, session_id: &SessionId) {
        self.last_terminal
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, id| id != session_id);
        let mut reports = self
            .focused_sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let changed = forget_session_in_reports(&mut reports, session_id);
        drop(reports);
        if changed {
            self.bump_revision();
        }
    }

    // -- relief (08 §2) ---------------------------------------------------

    /// 스냅샷이 보고할 `(relief, protected)`.
    pub fn relief_view(&self, workload_id: &WorkloadId) -> (ReliefState, bool) {
        self.relief
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .view(workload_id)
    }

    /// 현재 완화 정책(`relief.set_policy`가 소유한다).
    pub fn relief_policy(&self) -> ReliefPolicy {
        self.relief
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .policy()
    }

    /// 현재 자원 가드 정책(`guard.set_policy`가 소유한다).
    pub fn guard_policy(&self) -> term_contracts::snapshot::GuardPolicy {
        self.guard
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .policy()
    }

    /// 08 §5: 가드 상태 보고용 `(guard, warning)`.
    pub fn guard_view(
        &self,
        workload_id: &WorkloadId,
    ) -> (
        term_contracts::snapshot::GuardState,
        Option<term_contracts::snapshot::GuardReason>,
    ) {
        self.guard
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .view(workload_id)
    }

    /// 지금 레지스트리에 살아 있는(종료 상태가 아닌) 워크로드 — 완화 정책의
    /// 입력. 여기서 빠진 워크로드의 기록은 컨트롤러가 스스로 버린다.
    pub fn live_workloads_for_relief(&self) -> Vec<crate::relief::LiveWorkload> {
        self.workloads
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .filter_map(|entry| {
                let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                (!guard.state.is_terminal()).then(|| crate::relief::LiveWorkload {
                    workload_id: guard.workload_id.clone(),
                    session_id: guard.session_id.clone(),
                    state: guard.state,
                    priority: guard.priority.0,
                    busy: guard
                        .agent
                        .as_ref()
                        .and_then(|agent| agent.session_status.as_deref())
                        .is_some_and(|status| status.eq_ignore_ascii_case("busy")),
                    // 귀속 코어는 텔레메트리 루프가 usage 캐시에서 채운다.
                    cpu_cores: None,
                })
            })
            .collect()
    }

    // -- events ---------------------------------------------------------------

    /// Broadcast a metadata event to ALL control connections
    /// (`workload.changed`, `queue.changed`, `resource.snapshot`,
    /// `session.exited`, ...). Encoded once. Full-snapshot events coalesce to
    /// the latest pending copy per connection (revision covers loss);
    /// `workload.changed` coalesces per workload id — `agent_session.report`
    /// hooks and telemetry ticks can re-broadcast one workload rapidly —
    /// and `mission.changed` per mission id (the mission actor's first
    /// sweep hints every non-archived mission in one burst).
    pub fn broadcast_control(&self, kind: RpcEventKind, payload: serde_json::Value) {
        // Peek the entity id before encoding consumes the payload; a
        // payload without one falls back to the FIFO path.
        let entity_key = coalesce_entity_field(kind)
            .and_then(|field| payload.get(field))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        let frame = match encode_event(kind, payload) {
            Ok(f) => f,
            Err(_) => return,
        };
        let slot = coalesce_slot(kind);
        let conns = self.connections.lock().unwrap_or_else(|p| p.into_inner());
        for handle in conns.values().filter(|h| h.role == ConnRole::Control) {
            match (&entity_key, slot) {
                (Some(id), _) if matches!(kind, RpcEventKind::MissionChanged) => {
                    handle.send_mission_changed(id, frame.clone());
                }
                (Some(id), _) if matches!(kind, RpcEventKind::SessionFlowBlocked) => {
                    handle.send_flow_blocked(id, frame.clone());
                }
                (Some(id), _) => {
                    handle.send_workload_changed(id, frame.clone());
                }
                (None, Some(slot)) => {
                    handle.send_coalesced(slot, frame.clone());
                }
                (None, None) => {
                    handle.send(frame.clone());
                }
            }
        }
    }

    /// Close every data connection serving `control`'s views. Without its
    /// control connection a data link carries nothing (views are keyed by
    /// the control id and its data token was single-use), and its writer
    /// may be blocked on a peer that stopped reading — a data queue never
    /// overflow-closes, so this is what tears such a link down.
    pub fn close_linked_data(&self, control: &ConnectionId) {
        let conns = self.connections.lock().unwrap_or_else(|p| p.into_inner());
        for handle in conns.values() {
            if handle.role == ConnRole::Data && handle.linked_control.as_ref() == Some(control) {
                handle.close();
            }
        }
    }

    /// Local settings clients re-read status. Never put an invitation on the event bus.
    pub(crate) fn notify_remote_changed(&self) {
        let Ok(frame) = encode_event(RpcEventKind::RemoteStateChanged, serde_json::json!({}))
        else {
            return;
        };
        let conns = self.connections.lock().unwrap_or_else(|p| p.into_inner());
        for handle in conns.values() {
            if handle.role == ConnRole::Control
                && matches!(&handle.origin, crate::ipc::Origin::Local)
            {
                handle.send_coalesced(3, frame.clone());
            }
        }
    }

    pub fn close_remote_connections(&self) {
        self.close_remote_matching(None);
    }

    pub fn close_remote_device(&self, device_id: &iroh::EndpointId) {
        self.close_remote_matching(Some(device_id));
    }

    fn close_remote_matching(&self, expected: Option<&iroh::EndpointId>) {
        let conns = self.connections.lock().unwrap_or_else(|p| p.into_inner());
        for handle in conns.values() {
            if remote_origin_matches(&handle.origin, expected) {
                handle.close();
            }
        }
    }

    pub fn connected_remote_devices(&self) -> Vec<String> {
        let conns = self.connections.lock().unwrap_or_else(|p| p.into_inner());
        let mut devices: Vec<String> = conns
            .values()
            .filter(|handle| handle.role == ConnRole::Control)
            .filter_map(|handle| match &handle.origin {
                crate::ipc::Origin::Local => None,
                crate::ipc::Origin::Remote { device_id } => Some(device_id.to_string()),
            })
            .collect();
        devices.sort();
        devices.dedup();
        devices
    }

    /// Data connection (if any) currently serving `control`'s views.
    pub fn data_conn_for(&self, control: &ConnectionId) -> Option<Arc<ConnHandle>> {
        let conns = self.connections.lock().unwrap_or_else(|p| p.into_inner());
        conns
            .values()
            .find(|h| h.role == ConnRole::Data && h.linked_control.as_ref() == Some(control))
            .cloned()
    }

    // -- workload / session registry ------------------------------------------

    pub fn workload_entry(&self, id: &WorkloadId) -> Option<Arc<Mutex<WorkloadEntry>>> {
        self.workloads
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(id)
            .cloned()
    }

    pub fn session(&self, id: &SessionId) -> Option<Arc<SessionEntry>> {
        self.sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(id)
            .cloned()
    }

    // -- bounded retention of finished work ------------------------------

    /// 세션 actor가 종료됐음을 기록한다. 보관 링이 상한을 넘으면 가장
    /// 오래된 세션을 레지스트리에서 회수한다 — 아직 뷰가 붙어 있으면
    /// (종료된 출력을 보고 있는 중) 마지막 detach가 회수를 맡는다.
    pub fn note_session_finalized(&self, session_id: &SessionId) {
        let evicted = {
            let mut ring = self
                .finalized_sessions
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            ring.retain(|id| id != session_id);
            ring.push_back(session_id.clone());
            let mut evicted = Vec::new();
            while ring.len() > FINALIZED_SESSIONS_RETAINED {
                if let Some(old) = ring.pop_front() {
                    evicted.push(old);
                }
            }
            evicted
        };
        for id in evicted {
            self.retire_session_if_cold(&id);
        }
    }

    /// 식은 세션(actor 종료 + 뷰 0 + 보관 링 밖)을 레지스트리에서 제거한다.
    /// actor가 아직 살아 있는 세션은 절대 제거하지 않는다. 제거했으면 true.
    ///
    /// 마지막 `Arc<SessionEntry>`가 사라지기 전에 펌프 정지 신호를 세우고
    /// 깨운다 — 펌프 스레드가 자기 Arc를 놓아야 항목이 실제로 해제된다.
    pub fn retire_session_if_cold(&self, session_id: &SessionId) -> bool {
        let retained = self
            .finalized_sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .any(|id| id == session_id);
        if retained {
            return false;
        }
        // 워크로드가 아직 종료 상태가 아니면(루트는 나갔지만 소유 자손이
        // 살아 RUNNING 유지, 02-runner §5) 세션도 회수하지 않는다 —
        // 스냅샷이 광고하는 session_id에 attach가 "session not found"로
        // 답해선 안 된다. 워크로드 종료 시 finish_workload가 다시 링에
        // 넣는다. 잠금 순서: workloads → (해제) → sessions.
        let workload_live = self.session(session_id).is_some_and(|entry| {
            self.workload_entry(&entry.workload_id).is_some_and(|w| {
                !w.lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .state
                    .is_terminal()
            })
        });
        if workload_live {
            return false;
        }
        let removed = {
            let mut registry = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let cold = registry.get(session_id).is_some_and(|entry| {
                entry.actor_finalized.load(Ordering::Acquire)
                    && entry
                        .views
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .is_empty()
            });
            if cold {
                registry.remove(session_id)
            } else {
                None
            }
        };
        match removed {
            Some(entry) => {
                entry.pump_stop.store(true, Ordering::Release);
                entry.wake();
                tracing::debug!(session = %session_id, "finished session retired from the registry");
                true
            }
            None => false,
        }
    }

    /// 세션을 보관 링에서도 지우고 회수한다 — retention이 저널 파일을
    /// 삭제한 뒤 죽은 항목에 attach되지 않게 한다.
    pub fn forget_session(&self, session_id: &SessionId) {
        self.finalized_sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|id| id != session_id);
        self.retire_session_if_cold(session_id);
    }

    /// 워크로드가 종료 상태에 도달했음을 기록한다. 링이 상한을 넘으면 가장
    /// 오래된 종료 워크로드를 레지스트리(+usage 캐시)에서 축출한다.
    /// 종료 상태가 아닌 항목은 절대 축출하지 않는다.
    pub fn note_workload_terminal(&self, workload_id: &WorkloadId) {
        let evicted = {
            let mut ring = self
                .finished_workloads
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            ring.retain(|id| id != workload_id);
            ring.push_back(workload_id.clone());
            let mut evicted = Vec::new();
            while ring.len() > FINISHED_WORKLOADS_RETAINED {
                if let Some(old) = ring.pop_front() {
                    evicted.push(old);
                }
            }
            evicted
        };
        // F1: 종료 워크로드의 셸 루트 신원도 이제 필요 없다 — 보관소가 살아
        // 있는 워크로드 수에 묶이게 종료 시점에 지운다(다른 락을 쥔 뒤가
        // 아니라 링 락을 놓은 지점에서 호출한다).
        self.forget_shell_identity(workload_id);
        // 게이트웨이 장부 항목도 같이 논다(토큰 무효화).
        self.gateway.forget_workload(workload_id);
        for id in evicted {
            let removed = {
                let mut registry = self.workloads.lock().unwrap_or_else(|p| p.into_inner());
                let terminal = registry.get(&id).is_some_and(|entry| {
                    entry
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .state
                        .is_terminal()
                });
                if terminal {
                    registry.remove(&id)
                } else {
                    None
                }
            };
            if removed.is_some() {
                self.usage_cache
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&id);
                tracing::debug!(workload = %id, "terminal workload evicted from the registry");
            }
        }
    }

    /// Update a workload's mirrored state (after the storage transition
    /// succeeded) and broadcast `workload.changed`.
    pub fn workload_state_changed(&self, id: &WorkloadId) {
        let summary = self.workload_summary(id);
        self.bump_revision();
        if let Some(summary) = summary {
            self.broadcast_control(
                RpcEventKind::WorkloadChanged,
                serde_json::to_value(&summary).unwrap_or(serde_json::Value::Null),
            );
        }
    }

    /// Build a summary for one workload (None when unknown).
    pub fn workload_summary(
        &self,
        id: &WorkloadId,
    ) -> Option<term_contracts::snapshot::WorkloadSummary> {
        let entry = self.workload_entry(id)?;
        let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        Some(self.summarize_locked(&guard))
    }

    /// Build a summary for a locked workload entry (no registry locks held).
    /// Terminal workloads omit `usage`: a 100-workload storm's snapshot with
    /// per-workload metrics blows the 64 KiB RPC frame (spec 01 §4: snapshot
    /// carries summaries only; 대형 목록은 프레임 안에 들어가게 잘라낸다).
    fn summarize_locked(&self, entry: &WorkloadEntry) -> term_contracts::snapshot::WorkloadSummary {
        let usage = if entry.state.is_terminal() {
            None
        } else {
            self.usage_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(&entry.workload_id)
                .cloned()
        };
        // B18: while the workload is still live, surface the actor's journal
        // stop reason (JOURNAL_LIMIT/DISK_FULL) even before the terminal
        // record persists it (02-runner §5: read 중지와 cap 이유 표시).
        // Lock order is one-way (workload entry -> actor status); the actor
        // never takes registry locks while holding its status lock.
        let live_journal_stop = entry
            .actor
            .as_ref()
            .and_then(|actor| actor.status().journal_error)
            .and_then(|error| crate::orchestrator::journal_error_code(&error).map(str::to_string));
        // 08 §2: 완화 상태는 컨트롤러가 진실 원본이다. 종료된 워크로드는
        // 프로세스가 이미 없으므로 계약 기본값(NONE/비보호)으로 보고한다.
        let (relief, protected) = if entry.state.is_terminal() {
            (ReliefState::None, false)
        } else {
            self.relief_view(&entry.workload_id)
        };
        // 08 §5: 가드 상태도 같은 규율. 종료 워크로드는 NONE/경고 없음.
        let (guard, guard_warning) = if entry.state.is_terminal() {
            (term_contracts::snapshot::GuardState::None, None)
        } else {
            self.guard_view(&entry.workload_id)
        };
        term_contracts::snapshot::WorkloadSummary {
            workload_id: entry.workload_id.clone(),
            session_id: Some(entry.session_id.clone()),
            mode: entry.mode,
            state: entry.state,
            priority: entry.priority,
            title: entry.title.clone(),
            cwd: entry.cwd.clone(),
            program: entry.program.clone(),
            reservation_bytes: entry.policy.reservation_bytes.clone(),
            cpu_slots: entry.policy.cpu_slots,
            enforcement: entry.policy.enforcement,
            reserved: Some(entry.reserved),
            root_exited: entry.root_exited,
            cancel_requested: entry.cancel_requested,
            exit_code: entry.exit_code,
            // A picked intent is no longer waiting for resources. Keep the
            // durable state intact until storage confirms interruption.
            last_error_code: if entry.state == WorkloadState::Queued
                && !entry.cancel_requested
                && entry.starting_recovery_at.is_some()
            {
                Some("STARTING_RECOVERY_PENDING".into())
            } else {
                entry.last_error_code.clone().or(live_journal_stop)
            },
            queue_reason: entry.queue_reason,
            connection: entry.connection,
            usage,
            agent: entry.agent.clone(),
            // 확인 전의 임시 식별은 `agent`와 따로 알린다 — 화면이 AI 터미널로 다루지 않고 "확인 중"으로
            // 표시하며, 새로고침한 화면이 제가 보낸 실행을 찾는다.
            launch_stamp: entry
                .launch_stamp
                .clone()
                .filter(|_| entry.agent.is_none() && !entry.state.is_terminal()),
            heavy_task: entry
                .heavy_task
                .filter(|_| !entry.state.is_terminal())
                .map(str::to_string),
            relief,
            protected,
            guard,
            guard_warning,
        }
    }

    /// Full snapshot assembly. `revision` is monotonic per mutation (the
    /// caller-facing monotonicity property: successive snapshots never go
    /// back while changes happen).
    pub fn build_snapshot(&self) -> term_contracts::snapshot::Snapshot {
        let host = self
            .host
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .0
            .clone()
            .unwrap_or_else(empty_host_sample);
        let caps = self.caps.lock().unwrap_or_else(|p| p.into_inner()).clone();

        let mut workloads: Vec<_> = {
            let registry = self.workloads.lock().unwrap_or_else(|p| p.into_inner());
            registry
                .values()
                .map(|e| {
                    let guard = e.lock().unwrap_or_else(|p| p.into_inner());
                    self.summarize_locked(&guard)
                })
                .collect()
        };
        let finished_order: HashMap<_, _> = self
            .finished_workloads
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .cloned()
            .enumerate()
            .map(|(index, id)| (id, index))
            .collect();
        let completion = |workload: &term_contracts::snapshot::WorkloadSummary| {
            // A newly finished workload may already be visible just before it enters the ring.
            workload.state.is_terminal().then(|| {
                finished_order
                    .get(&workload.workload_id)
                    .copied()
                    .unwrap_or(usize::MAX)
            })
        };
        workloads.sort_unstable_by(|a, b| {
            completion(a)
                .cmp(&completion(b))
                .then_with(|| a.workload_id.as_str().cmp(b.workload_id.as_str()))
        });
        let queue: Vec<QueueEntry> = self.queue.snapshot();

        term_contracts::snapshot::Snapshot {
            revision: self.revision(),
            host,
            workloads,
            queue,
            capabilities: caps,
            reconciliation_required: self.reconciliation_required.load(Ordering::Acquire),
            focused_session_ids: self.focused_session_ids(),
            relief_policy: self.relief_policy(),
            guard_policy: self.guard_policy(),
            guard_policy_default: Some(self.guard_policy_default.clone()),
        }
    }

    /// 세션 상한 안에서 실행 하나의 자리를 잡는다. 상한 검사와 등록 사이에
    /// 동시 실행이 끼어들어 둘 다 통과하지 않게 한다(예전에는 각자 센 뒤
    /// 각자 등록해 상한을 넘을 수 있었다). 슬롯의 id로 등록된 실행은 활성 수가
    /// 이미 세므로 시작하는 중이어도 더하지 않는다. 둘 다 세면 실행 하나가 두
    /// 자리를 차지해, 잇달아 여는 터미널이 자리가 남아 있어도 거절된다.
    pub fn reserve_launch_slot(&self) -> Option<LaunchSlot<'_>> {
        let workloads = self.workloads.lock().unwrap_or_else(|p| p.into_inner());
        let mut in_flight = self
            .launches_in_flight
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let unregistered = in_flight
            .iter()
            .filter(|id| !workloads.contains_key(*id))
            .count();
        if active_count(&workloads) + unregistered >= self.config.session_limit() as usize {
            return None;
        }
        let workload_id = WorkloadId::generate();
        in_flight.insert(workload_id.clone());
        Some(LaunchSlot {
            state: self,
            workload_id,
        })
    }

    /// Count of non-terminal workloads (idle exit).
    pub fn active_workload_count(&self) -> usize {
        active_count(&self.workloads.lock().unwrap_or_else(|p| p.into_inner()))
    }

    /// Broadcast `queue.changed` with the current queue snapshot.
    pub fn broadcast_queue_changed(&self) {
        let queue = self.queue.snapshot();
        self.bump_revision();
        let payload = serde_json::json!({
            "revision": self.revision(),
            "queue": queue,
        });
        self.broadcast_control(RpcEventKind::QueueChanged, payload);
    }

    pub(crate) fn acquire_call(
        &self,
        waiter: &mut ResourceWaiter,
        class: ResourceClass,
        model: Option<term_core::reservation::ModelKey>,
        max_duration: Option<std::time::Duration>,
    ) -> Result<ModelLease, String> {
        self.try_acquire_call(waiter, class, model, max_duration)
            .map_err(|reason| format!("model call deferred ({reason:?})"))
    }

    /// Same admission with the scheduler's own reason, for callers that must tell a
    /// temporary wait from a request that can never be scheduled.
    pub(crate) fn try_acquire_call(
        &self,
        waiter: &mut ResourceWaiter,
        class: ResourceClass,
        model: Option<term_core::reservation::ModelKey>,
        max_duration: Option<std::time::Duration>,
    ) -> Result<ModelLease, term_contracts::snapshot::QueueReason> {
        let priority = match class {
            ResourceClass::Summary => Priority(2),
            ResourceClass::Gateway => Priority(0),
            _ => Priority(1),
        };
        waiter.set_options(ReservationOptions {
            priority,
            max_duration,
            class,
        });
        let rss = crate::heap_accounting::rss();
        let admission = if let Some(key) = model {
            waiter.acquire_model(key, rss.is_some(), || self.admission_host())
        } else {
            // Gateway model selection happens after reading the body.
            let request = if class == ResourceClass::Gateway {
                term_core::AdmissionRequest {
                    reservation_bytes: COLD_CALL_BYTES,
                    cpu_slots: 1,
                }
            } else {
                let mut request = self.ledger.estimate(class);
                if rss.is_none() {
                    request.reservation_bytes = request.reservation_bytes.max(COLD_CALL_BYTES);
                }
                request
            };
            waiter.acquire(request, || self.admission_host())
        };
        let lease = admission?;
        if model.is_some() {
            lease.call_outcome(CallOutcome::NotSent);
        }
        Ok(ModelLease::new(lease, rss))
    }

    pub(crate) fn model_lease(&self) -> Result<ModelLease, String> {
        self.acquire_call(&mut self.ledger.waiter(), ResourceClass::Probe, None, None)
    }

    /// Current admission host facts from the live telemetry sample.
    pub fn admission_host(&self) -> term_core::AdmissionHost {
        let (sample, at) = self.host.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let now = self.now_ms();
        let pressure = *self
            .pressure_level
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let reconciliation = self.reconciliation_required.load(Ordering::Acquire);
        match sample {
            Some(host) => term_core::AdmissionHost {
                total_bytes: if matches!(
                    host.physical_total_bytes.quality,
                    MetricQuality::Measured | MetricQuality::Estimated
                ) {
                    host.total_bytes().unwrap_or(0)
                } else {
                    0
                },
                available_bytes: host.available_bytes(),
                sample_age_ms: now.saturating_sub(at),
                reconciliation_required: reconciliation,
                pressure,
            },
            // 표본이 없으면 총량과 가용량은 모두 미확인이다. 표본이 도착할
            // 때까지 관리 실행은 WAIT_TELEMETRY에서 기다린다.
            None => term_core::AdmissionHost {
                total_bytes: 0,
                available_bytes: None,
                sample_age_ms: now,
                reconciliation_required: reconciliation,
                pressure,
            },
        }
    }

    /// View ids of a session attached by one control connection.
    pub fn views_for_conn(session: &Arc<SessionEntry>, conn: &ConnectionId) -> Vec<ViewId> {
        session
            .views
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .filter(|(_, v)| &v.conn == conn)
            .map(|(id, _)| id.clone())
            .collect()
    }
}

fn empty_host_sample() -> HostSample {
    use term_contracts::metrics::Metric;
    let unavailable =
        || Metric::<term_contracts::U64String>::unavailable("sysinfo", "no sample yet");
    HostSample {
        monotonic_ms: 0,
        physical_total_bytes: unavailable(),
        physical_available_bytes: unavailable(),
        physical_used_bytes: None,
        swap_used_bytes: unavailable(),
        pressure: PressureLevel::Normal,
        cpu_pressure: PressureLevel::Normal,
        cpu_cores_used: Metric::unavailable("sysinfo", "no sample yet"),
        logical_cpu_count: 0,
        disk_sample_age_ms: None,
        disks: Vec::new(),
        interfaces: Vec::new(),
    }
}

/// Encode one event frame.
pub fn encode_event(
    kind: RpcEventKind,
    payload: serde_json::Value,
) -> Result<Vec<u8>, term_contracts::rpc::FrameError> {
    term_contracts::rpc::encode_frame(&term_contracts::rpc::RpcEvent {
        v: term_contracts::rpc::PROTOCOL_VERSION,
        event: kind,
        payload,
    })
}

/// Full-snapshot events coalesce to one pending copy per connection; every
/// other event kind is order-sensitive and flows through the FIFO.
/// `workload.changed` and `mission.changed` coalesce per entity id instead
/// of by slot (see [`coalesce_entity_field`]).
fn coalesce_slot(kind: RpcEventKind) -> Option<u8> {
    match kind {
        RpcEventKind::QueueChanged => Some(1),
        RpcEventKind::ResourceSnapshot => Some(2),
        _ => None,
    }
}

/// Events that coalesce to the latest pending copy per entity id, and the
/// payload field carrying that id ([`ConnHandle::send_workload_changed`],
/// [`ConnHandle::send_mission_changed`]). A payload lacking the field
/// falls back to the FIFO path.
fn coalesce_entity_field(kind: RpcEventKind) -> Option<&'static str> {
    match kind {
        RpcEventKind::WorkloadChanged => Some("workload_id"),
        RpcEventKind::MissionChanged => Some("mission_id"),
        RpcEventKind::SessionFlowBlocked => Some("view_id"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call_ledger() -> ReservationLedger {
        ReservationLedger::new(term_core::AdmissionConfig {
            managed_concurrency: 2,
            logical_cpus: 8,
            telemetry_stale_ms: 3000,
            host_reserve_min_bytes: 1 << 30,
            host_reserve_percent: 15,
            managed_budget_percent: 50,
        })
    }

    fn reserve_call(
        ledger: &ReservationLedger,
        max_duration: Option<std::time::Duration>,
    ) -> ModelLease {
        let class = ResourceClass::Gateway;
        ModelLease::new(
            ledger
                .waiter()
                .with_options(ReservationOptions {
                    class,
                    max_duration,
                    ..Default::default()
                })
                .acquire(ledger.estimate(class), || term_core::AdmissionHost {
                    total_bytes: 16 << 30,
                    available_bytes: Some(12 << 30),
                    sample_age_ms: 0,
                    reconciliation_required: false,
                    pressure: PressureLevel::Normal,
                })
                .unwrap(),
            crate::heap_accounting::rss(),
        )
    }

    #[tokio::test]
    async fn heap_telemetry_failure_releases_on_success_error_abort_and_expiry() {
        use std::time::Duration;
        let ledger = call_ledger();
        let fail = |call: &ModelLease| {
            call.heap.invalidate();
            call.lease.observe_rss(crate::heap_accounting::read_rss(|| {
                panic!("RSS read failed")
            }));
        };
        for result in [Ok(()), Err("request failure")] {
            let call = reserve_call(&ledger, None);
            fail(&call);
            assert_eq!(call.measure_result(|| result), result);
            assert!(call.lease.usage().heap.unwrap().fallback);
            drop(call);
            assert_eq!(ledger.active_count(), 0);
        }
        let call = reserve_call(&ledger, None);
        fail(&call);
        let task = tokio::spawn(async move {
            ModelLease::drive(Some(&call), std::future::pending::<()>()).await;
        });
        tokio::task::yield_now().await;
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(ledger.active_count(), 0);

        let limit = Duration::from_millis(10);
        let call = reserve_call(&ledger, Some(limit));
        fail(&call);
        let timeout = tokio::time::timeout(
            limit,
            ModelLease::drive(Some(&call), std::future::pending::<()>()),
        )
        .await;
        assert!(timeout.is_err() && call.lease.usage().expired);
        drop(call);
        assert_eq!(ledger.active_count(), 0);
        assert_eq!(ledger.prediction_stats(ResourceClass::Gateway).samples, 0);
        assert_eq!(
            ledger.estimate(ResourceClass::Gateway).reservation_bytes,
            COLD_CALL_BYTES
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn transient_heap_peak_without_buffer_reports_drives_the_next_reservation() {
        let ledger = call_ledger();
        let call = reserve_call(&ledger, None);
        let block = call.measure(|| {
            let data = vec![17u8; 6 << 20];
            std::hint::black_box(&data);
            assert_eq!(
                call.lease.usage().heap.unwrap().current_bytes,
                Some(6 << 20)
            );
            data
        });
        drop(block);
        let usage = call.lease.usage().heap.unwrap();
        assert_eq!(usage.current_bytes, Some(0));
        assert!(usage.process_rss_bytes.is_some_and(|n| n > 0));
        drop(call);
        assert_eq!(
            ledger
                .prediction_stats(ResourceClass::Gateway)
                .last_observed_bytes,
            6 << 20
        );
        assert_eq!(
            ledger.estimate(ResourceClass::Gateway).reservation_bytes,
            (6 << 20) * 5 / 4
        );
        assert_eq!(ledger.active_count(), 0);
    }

    #[tokio::test]
    async fn simultaneous_calls_account_separately_and_abort_releases_only_its_owner() {
        let ledger = call_ledger();
        let class = ResourceClass::Gateway;
        let reserve = || reserve_call(&ledger, None);
        let first = reserve();
        let second = reserve();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let job = tokio::spawn(async move {
            ModelLease::drive(Some(&first), async {
                first.buffers(96 << 20);
                tx.send(()).unwrap();
                std::future::pending::<()>().await
            })
            .await;
        });
        rx.await.unwrap();
        ModelLease::drive(Some(&second), async {
            second.buffers(8 << 20);
            tokio::task::yield_now().await;
        })
        .await;
        assert_eq!(ledger.active_count(), 2);
        if thread_cpu_ns().is_some() {
            let mut sizes: Vec<_> = ledger
                .active_workloads()
                .iter()
                .map(|w| {
                    assert_eq!(w.resident_bytes, None, "shared RSS must not grant headroom");
                    w.reservation_bytes
                })
                .collect();
            sizes.sort_unstable();
            assert_eq!(sizes, [32 << 20, 96 << 20]);
        }
        job.abort();
        assert!(job.await.unwrap_err().is_cancelled());
        assert_eq!(ledger.active_count(), 1);
        assert_eq!(ledger.estimate(class).reservation_bytes, 32 << 20);
        drop(second);
        assert_eq!(ledger.active_count(), 0);
        if thread_cpu_ns().is_some() {
            assert_eq!(ledger.estimate(class).reservation_bytes, 10 << 20);
        }
    }

    #[test]
    fn revision_counter_is_monotonic() {
        let revision = AtomicU64::new(1);
        let a = revision.fetch_add(1, Ordering::AcqRel) + 1;
        let b = revision.fetch_add(1, Ordering::AcqRel) + 1;
        assert!(b > a);
    }

    #[test]
    fn remote_close_matching_never_selects_local_or_other_devices() {
        let device = iroh::SecretKey::generate().public();
        let other = iroh::SecretKey::generate().public();
        let remote = crate::ipc::Origin::Remote { device_id: device };
        assert!(!remote_origin_matches(&crate::ipc::Origin::Local, None));
        assert!(remote_origin_matches(&remote, None));
        assert!(remote_origin_matches(&remote, Some(&device)));
        assert!(!remote_origin_matches(&remote, Some(&other)));
    }

    fn test_handle(capacity: usize) -> (ConnHandle, mpsc::Receiver<Vec<u8>>) {
        let (tx, rx) = mpsc::channel::<Vec<u8>>(capacity);
        (
            ConnHandle {
                conn_id: ConnectionId::generate(),
                role: ConnRole::Control,
                origin: crate::ipc::Origin::Local,
                linked_control: None,
                tx,
                coalesced: std::sync::Mutex::new(CoalescedOut::default()),
                closed: std::sync::atomic::AtomicBool::new(false),
                close_wake: Notify::new(),
            },
            rx,
        )
    }

    /// At the FIFO cap the connection is a slow reader: the overflowing
    /// order-sensitive frame is refused and the connection closes for
    /// producers (this connection only).
    #[test]
    fn conn_queue_overflow_closes_only_that_connection() {
        let (handle, mut rx) = test_handle(2);
        assert!(handle.send(b"one".to_vec()));
        assert!(handle.send(b"two".to_vec()));
        assert!(!handle.send(b"three".to_vec()));
        assert!(handle.closed.load(Ordering::Acquire));
        assert!(!handle.send(b"four".to_vec()));
        assert!(!handle.send_coalesced(1, b"q".to_vec()));
        assert!(handle.take_coalesced().is_empty());
        // The queued FIFO frames are still drainable by the writer.
        assert_eq!(rx.try_recv().unwrap(), b"one".to_vec());
        assert_eq!(rx.try_recv().unwrap(), b"two".to_vec());
        assert!(rx.try_recv().is_err());
    }

    /// 데이터 프레임 예약(펌프)은 가득 찬 큐를 역압으로 다룬다 — 연결을
    /// 끊지 않는다. writer가 비우면 같은 프레임이 다시 들어간다(재생 재시작
    /// 순환의 원인이던 연결 종료를 없앤 것). 데이터 연결은 `send`로도
    /// 넘침 종료되지 않는다.
    #[test]
    fn data_frame_full_queue_is_backpressure_not_death() {
        let (mut handle, mut rx) = test_handle(1);
        handle.role = ConnRole::Data;
        let permit = handle.reserve_frame().expect("free slot");
        permit.send(b"one".to_vec());
        let refused = handle.reserve_frame().err();
        assert_eq!(refused, Some(FrameBackoff::QueueFull));
        assert!(!handle.send(b"two".to_vec()));
        // 연결은 살아 있다 — 닫힌 흔적도, 이후 전송 거부도 없다.
        assert!(!handle.closed.load(Ordering::Acquire));
        assert_eq!(rx.try_recv().unwrap(), b"one".to_vec());
        let permit = handle.reserve_frame().expect("slot drained");
        permit.send(b"two".to_vec());
        assert_eq!(rx.try_recv().unwrap(), b"two".to_vec());
    }

    /// 보내지 않고 버린 예약(흐름 회계가 거절한 레코드)은 칸을 돌려준다.
    #[test]
    fn unsent_data_reservation_returns_its_slot() {
        let (mut handle, mut rx) = test_handle(1);
        handle.role = ConnRole::Data;
        drop(handle.reserve_frame().expect("free slot"));
        let permit = handle.reserve_frame().expect("slot returned");
        permit.send(b"x".to_vec());
        assert_eq!(rx.try_recv().unwrap(), b"x".to_vec());
    }

    /// 이미 닫힌 연결에 대한 데이터 프레임 예약은 `Closed` — 펌프가 뷰를 정리한다.
    #[test]
    fn data_frame_on_closed_connection_reports_closed() {
        let (mut handle, _rx) = test_handle(2);
        handle.role = ConnRole::Data;
        handle.close();
        let refused = handle.reserve_frame().err();
        assert_eq!(refused, Some(FrameBackoff::Closed));
    }

    /// `mission.changed` keeps one pending hint per mission id (after the
    /// workload frames), so a sweep hinting hundreds of missions cannot
    /// overflow — and close — a control connection's queue.
    #[test]
    fn mission_hints_coalesce_per_id_without_overflow() {
        let (handle, mut rx) = test_handle(2);
        for round in 0..3u8 {
            for mission in 0..200 {
                let id = format!("m{mission:03}");
                let hint = round.to_string().into_bytes();
                assert!(handle.send_mission_changed(&id, hint));
            }
        }
        assert!(handle.send_workload_changed("w1", b"w".to_vec()));
        assert!(!handle.closed.load(Ordering::Acquire));
        // One wake covers every pending hint.
        assert_eq!(rx.try_recv().unwrap(), ConnHandle::WAKE.to_vec());
        assert!(rx.try_recv().is_err());
        let frames = handle.take_coalesced();
        assert_eq!(frames.len(), 201);
        assert_eq!(frames[0], b"w".to_vec());
        assert!(frames[1..].iter().all(|frame| frame.as_slice() == b"2"));
    }

    /// `session.flow_blocked` keeps the newest badge state per view: a view
    /// crossing its credit line over and over cannot fill — and close — the
    /// control queue.
    #[test]
    fn flow_blocked_coalesces_per_view_without_overflow() {
        let (handle, mut rx) = test_handle(2);
        for crossing in 0..500u32 {
            let state = if crossing % 2 == 0 { b"on" } else { b"of" };
            assert!(handle.send_flow_blocked("view-a", state.to_vec()));
            assert!(handle.send_flow_blocked("view-b", state.to_vec()));
        }
        assert!(!handle.closed.load(Ordering::Acquire));
        assert_eq!(rx.try_recv().unwrap(), ConnHandle::WAKE.to_vec());
        assert!(rx.try_recv().is_err());
        assert_eq!(
            handle.take_coalesced(),
            vec![b"of".to_vec(), b"of".to_vec()]
        );
        assert_eq!(
            coalesce_entity_field(RpcEventKind::SessionFlowBlocked),
            Some("view_id")
        );
    }

    /// A WAKE sentinel that could not be enqueued (full queue) is retried
    /// by the next coalesced send once the queue has room.
    #[test]
    fn coalesced_wake_retries_after_full_queue() {
        let (handle, mut rx) = test_handle(1);
        assert!(handle.send(b"fifo".to_vec()));
        assert!(!handle.send_coalesced(1, b"first".to_vec()));
        assert!(!handle.send_coalesced(1, b"second".to_vec()));
        assert_eq!(rx.try_recv().unwrap(), b"fifo".to_vec());
        // Room now: the newest copy wakes the writer without carrying data.
        assert!(handle.send_coalesced(1, b"third".to_vec()));
        assert_eq!(rx.try_recv().unwrap(), ConnHandle::WAKE.to_vec());
        assert!(rx.try_recv().is_err());
        assert_eq!(handle.take_coalesced(), vec![b"third".to_vec()]);
        assert!(handle.take_coalesced().is_empty());
    }

    /// When several jobs finish before the writer wakes, keep the last state
    /// of each job in the order those states were published.
    #[test]
    fn workload_frames_coalesce_per_id() {
        let (handle, _rx) = test_handle(4);
        assert!(handle.send_workload_changed("w1", b"running".to_vec()));
        assert!(handle.send_workload_changed("w2", b"finished first".to_vec()));
        assert!(handle.send_workload_changed("w1", b"finished last".to_vec()));
        assert_eq!(
            handle.take_coalesced(),
            vec![b"finished first".to_vec(), b"finished last".to_vec()]
        );
    }
}

/// 개입 신호 보관 링(W1-5). 최근 [`RETAINED`]개만 유지하고,
/// [`DEDUP_ENTRIES`]개의 report_id로 멱등 중복을 판정한다.
pub struct InterventionRing {
    recent: VecDeque<InterventionNotice>,
    seen: VecDeque<String>,
}

impl InterventionRing {
    pub fn new() -> Self {
        Self {
            recent: VecDeque::new(),
            seen: VecDeque::new(),
        }
    }

    /// 이미 본 report_id면 false(중복). 아니면 기록하고 true.
    pub fn insert(&mut self, report: InterventionNotice) -> bool {
        if self.seen.iter().any(|id| id == &report.report.report_id) {
            return false;
        }
        self.seen.push_back(report.report.report_id.clone());
        while self.seen.len() > term_contracts::intervention::limits::DEDUP_ENTRIES {
            self.seen.pop_front();
        }
        self.recent.push_back(report);
        while self.recent.len() > term_contracts::intervention::limits::RETAINED {
            self.recent.pop_front();
        }
        true
    }

    /// 최근 항목을 오래된 순으로 반환(스냅샷 복사).
    pub fn recent(&self) -> Vec<InterventionNotice> {
        self.recent.iter().cloned().collect()
    }
}

impl Default for InterventionRing {
    fn default() -> Self {
        Self::new()
    }
}

/// F1: 직접 셸 루트의 신원 보관소(pid + start token + boot id,
/// spec `01-contracts.md` §1). `WorkloadEntry`에 필드를 더하면
/// `lifecycle.rs`의 구조체 리터럴이 깨지므로(이번 라운드 소유권 밖)
/// 프로세스 전역 옆 맵에 둔다 — 데몬 프로세스 하나에 `DaemonState`도
/// 하나(lib.rs)이고 키는 UUID workload id라 우연한 충돌이 없다.
/// 관측(telemetry_loop)과 완화(relief)는 이 신원을 닻으로 셸 루트 pid의
/// 재사용을 검증한다. 해제는 종료 전이
/// [`DaemonState::note_workload_terminal`]이 맡는다(무한히 자라지 않는다).
#[derive(Default)]
struct ShellRootIdentities {
    roots: HashMap<WorkloadId, ProcessIdentity>,
}

impl ShellRootIdentities {
    fn record(&mut self, workload_id: &WorkloadId, identity: ProcessIdentity) {
        self.roots.insert(workload_id.clone(), identity);
    }

    fn get(&self, workload_id: &WorkloadId) -> Option<ProcessIdentity> {
        self.roots.get(workload_id).cloned()
    }

    fn forget(&mut self, workload_id: &WorkloadId) {
        self.roots.remove(workload_id);
    }
}

static SHELL_ROOT_IDENTITIES: Mutex<Option<ShellRootIdentities>> = Mutex::new(None);

impl DaemonState {
    /// 스폰 직후 셸 루트의 신원을 기록한다(orchestrator의 셸 런치 경로).
    pub fn record_shell_identity(&self, workload_id: &WorkloadId, identity: ProcessIdentity) {
        let mut roots = SHELL_ROOT_IDENTITIES
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        roots
            .get_or_insert_with(ShellRootIdentities::default)
            .record(workload_id, identity);
    }

    /// 기록된 셸 루트 신원. 없으면 그 셸은 관측·완화의 닻이 없는 것이다 —
    /// 맨 pid를 닻으로 대신 쓰면 안 된다(재사용, 01 §1).
    pub fn shell_identity(&self, workload_id: &WorkloadId) -> Option<ProcessIdentity> {
        let roots = SHELL_ROOT_IDENTITIES
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        roots.as_ref()?.get(workload_id)
    }

    /// 종료된 워크로드의 셸 루트 신원을 지운다.
    pub fn forget_shell_identity(&self, workload_id: &WorkloadId) {
        let mut roots = SHELL_ROOT_IDENTITIES
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(roots) = roots.as_mut() {
            roots.forget(workload_id);
        }
    }
}

#[cfg(test)]
mod shell_root_identity_tests {
    use super::*;

    fn identity(pid: u32, token: &str) -> ProcessIdentity {
        ProcessIdentity {
            pid,
            start_token: token.to_string(),
            boot_id: "test-boot".to_string(),
        }
    }

    #[test]
    fn shell_roots_record_lookup_and_forget() {
        let mut roots = ShellRootIdentities::default();
        let id = WorkloadId::generate();
        assert!(roots.get(&id).is_none(), "기록 전에는 없다");
        roots.record(&id, identity(4242, "t1"));
        assert_eq!(roots.get(&id), Some(identity(4242, "t1")));
        roots.forget(&id);
        assert!(roots.get(&id).is_none(), "해제 뒤에는 없다");
    }

    /// 같은 워크로드에 다시 기록하면 덮어쓴다 — 스폰은 한 번뿐이지만
    /// 멱등 재시도 경로가 생겨도 오래된 신원이 남지 않게 한다.
    #[test]
    fn recording_again_replaces_the_earlier_identity() {
        let mut roots = ShellRootIdentities::default();
        let id = WorkloadId::generate();
        roots.record(&id, identity(7, "old"));
        roots.record(&id, identity(9, "new"));
        assert_eq!(roots.get(&id), Some(identity(9, "new")));
    }
}

impl DaemonState {
    /// `intervention.report` 처리: 검증 → 멱등 삽입 → 이벤트 브로드캐스트.
    /// 반환값은 새로 등록된 알림(중복이면 None).
    pub fn report_intervention(
        &self,
        report: InterventionReport,
    ) -> Result<Option<InterventionNotice>, term_contracts::error::RpcError> {
        use term_contracts::error::ErrorCode;
        if let Err(reason) = report.validate() {
            return Err(RpcError::new(
                ErrorCode::InvalidArgument,
                reason.to_string(),
            ));
        }
        let notice = InterventionNotice {
            report,
            reported_at: now_iso8601_utc(),
        };
        let fresh = self
            .interventions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(notice.clone());
        if !fresh {
            return Ok(None);
        }
        self.broadcast_control(
            RpcEventKind::InterventionReported,
            serde_json::to_value(&notice).unwrap_or(serde_json::Value::Null),
        );
        self.touch_activity();
        Ok(Some(notice))
    }
}

/// 현재 시각의 ISO-8601 UTC 문자열(밀리초). 알림 타임스탬프 전용 —
/// 측정·계량에는 단조 시계를 따로 쓴다(01 §1).
fn now_iso8601_utc() -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    format_iso8601_utc(millis)
}

fn format_iso8601_utc(millis: u64) -> String {
    let secs = millis / 1_000;
    let ms = millis % 1_000;
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (hour, minute, second) = (rem / 3_600, (rem % 3_600) / 60, rem % 60);
    let (y, m, d) = civil_from_days(days as i64);
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z")
}

/// 1970-01-01부터의 일수 → (연, 월, 일). 축소 civil-from-days(Hinnant).
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

#[cfg(test)]
mod time_tests {
    use super::{format_iso8601_utc, now_iso8601_utc};

    /// 고정 epoch에 대한 회귀 값 — 윤년·자정 경계를 지나는 날도 포함.
    #[test]
    fn iso8601_matches_known_timestamps() {
        let now = now_iso8601_utc();
        assert_eq!(now.len(), 24, "{now}");
        assert!(now.ends_with('Z'));
        assert!(now.as_bytes().get(4) == Some(&b'-') && now.as_bytes().get(7) == Some(&b'-'));
        assert!(now.as_bytes().get(10) == Some(&b'T') && now.as_bytes().get(13) == Some(&b':'));
    }

    /// 알려진 epoch 값들 — 에포크·연말/연초·윤일(2024-02-29) 경계.
    #[test]
    fn formatter_matches_known_epoch_values() {
        assert_eq!(format_iso8601_utc(0), "1970-01-01T00:00:00.000Z");
        // 2023-12-31T23:59:59.999Z 직전 연도 경계.
        assert_eq!(
            format_iso8601_utc(1_704_067_199_999),
            "2023-12-31T23:59:59.999Z"
        );
        assert_eq!(
            format_iso8601_utc(1_704_067_200_000),
            "2024-01-01T00:00:00.000Z"
        );
        // 윤일.
        assert_eq!(
            format_iso8601_utc(1_709_164_800_000),
            "2024-02-29T00:00:00.000Z"
        );
        // 2026-09-08T00:00:00Z.
        assert_eq!(
            format_iso8601_utc(1_788_825_600_000),
            "2026-09-08T00:00:00.000Z"
        );
    }
}

#[cfg(test)]
mod focus_tests {
    use super::*;

    #[test]
    fn focus_reports_union_focused_and_visible_sessions() {
        let mut reports = HashMap::new();
        let (w1, w2) = (ConnectionId::generate(), ConnectionId::generate());
        let conn = |name: &str| if name == "w1" { w1.clone() } else { w2.clone() };
        let (a, b, c) = (
            SessionId::generate(),
            SessionId::generate(),
            SessionId::generate(),
        );
        // 창 1: a에 포커스, a·b가 보인다. 창 2: c만 보인다(포커스 없음).
        assert!(apply_focus_report(
            &mut reports,
            &conn("w1"),
            Some(a.clone()),
            vec![b.clone(), a.clone()]
        ));
        assert!(apply_focus_report(
            &mut reports,
            &conn("w2"),
            None,
            vec![c.clone()]
        ));
        let exempt = exempt_from_reports(&reports);
        assert_eq!(exempt.len(), 3);
        // 같은 보고(순서만 다름)는 변화가 아니다.
        assert!(!apply_focus_report(
            &mut reports,
            &conn("w1"),
            Some(a.clone()),
            vec![a.clone(), b.clone()]
        ));
        // 숨겨진 창은 모두 비운다 → 보고가 사라진다.
        assert!(apply_focus_report(
            &mut reports,
            &conn("w2"),
            None,
            Vec::new()
        ));
        assert!(!reports.contains_key(&conn("w2")));
        // 끝난 세션은 포커스·보이는 목록 양쪽에서 빠진다.
        assert!(forget_session_in_reports(&mut reports, &a));
        assert_eq!(exempt_from_reports(&reports), vec![b.clone()]);
        assert!(forget_session_in_reports(&mut reports, &b));
        assert!(reports.is_empty());
        assert!(!forget_session_in_reports(&mut reports, &c));
    }
}
