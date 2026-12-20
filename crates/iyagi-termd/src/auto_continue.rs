//! 네트워크 끊김 continue 안내: 세션 출력에서 API 연결 오류 문구를
//! 감지하면(`armed`) 30초마다 인터넷을 확인하고, 회복되면 그 AI CLI에
//! `continue`를 입력하라고 알린다(`fired` — 터미널에는 아무것도 치지 않는다).
//! 오류 한 번당 알림 한 번 — 같은 문구가 다시 출력되어야 다시 무장한다.
//!
//! 구성이 두 갈래다:
//! * **감지**(`scan_output`)는 actor 루프 스레드에서 `NotifySink::emit`이
//!   넘겨 주는 살아 있는 출력 청크로 굴러간다(저널 재생 경로는 sink를
//!   거치지 않아 재접속 재감지 오발이 없다). 롤링 테일로 청크 경계에
//!   걸린 문구도 잡는다(프론트 intervention 감지와 같은 관례).
//! * **회복 루프**(`run`)는 감독 스레드에서 무장 상태가 있을 때만 프로브한다.
//!   blocking reqwest 한 번(연결 상한이 DNS+TCP+TLS을 함께 유계로 묶는다).
//!
//! 사용자가 에러 뒤 직접 입력한 세션은 알리지 않고 걷는다(InputLog 비교).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use term_contracts::auto_continue::{AutoContinuePayload, AutoContinueState};
use term_contracts::ids::{SessionId, WorkloadId};
use term_contracts::rpc::RpcEventKind;

use crate::model_watch;
use crate::scheduled_commands::{actor_for, wall_now_ms};
use crate::sessions::SessionEntry;
use crate::state::DaemonState;

/// 감지 문구 — 괄호 안 오류 코드(ENOTFOUND/ECONNREFUSED/…) 변형 전부를
/// 덮는 안정 부분만 매칭한다. ANSI 이스케이프가 문구 사이에 끼면 v1은
/// 못 본다(프론트 intervention 감지와 같은 단순 매치 한계).
pub const PHRASE: &str = "Can't reach the API server";
/// 프로브 대상: 도달 자체가 "인터넷 됨"이다(HTTP 상태 코드는 무시한다 —
/// 4xx/5xx도 DNS·경로·TLS가 살아 있다는 뜻이다).
pub(crate) const PROBE_URL: &str = "https://api.anthropic.com";
/// 청크 경계에 걸린 문구를 위한 세션별 롤링 테일.
const TAIL_BYTES: usize = 512;
/// 프로브 주기(사용자 지정: 30초). 무장되는 즉시 즉시 1회 돈다.
const PROBE_INTERVAL: Duration = Duration::from_secs(30);
/// 프로브 하나의 상한(연결+읽기를 함께 묶는다).
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// 회복 루프 틱 — 무장·해제가 이 안에 반영된다.
const TICK: Duration = Duration::from_secs(1);
/// 프로브가 통한 뒤 이 시간 동안은 매 틱 다시 본다 — 사람이 막 치던 중이거나 다른
/// 자동 입력의 쉬는 시간이라 미룬 세션이 다음 프로브(30초)까지 기다리지 않게.
const RECOVERY_WINDOW: Duration = Duration::from_secs(10);

/// 세션별 감지 상태. `tail`은 문구를 못 찾은 청크도 이어 붙인다(경계 대응).
struct Detection {
    workload_id: WorkloadId,
    armed: bool,
    /// Distinguishes a replacement detection even when timestamps coincide.
    generation: u64,
    /// 감지 시각(데몬 단조 ms) — "사용자가 그 뒤에 입력했는가" 비교용.
    detected_at_mono: u64,
    /// 감지 시각(unix epoch ms) — 이벤트 페이로드용.
    detected_at_ms: u64,
    /// 오류를 낸 AI CLI(감지 때 그 터미널의 CLI) — `continue`는 이 CLI가 입력을 받고 있을 때만 친다.
    cli_pid: Option<u32>,
    tail: Vec<u8>,
}

static DETECTIONS: Mutex<Option<HashMap<SessionId, Detection>>> = Mutex::new(None);
static NEXT_DETECTION: AtomicU64 = AtomicU64::new(1);

fn detections() -> std::sync::MutexGuard<'static, Option<HashMap<SessionId, Detection>>> {
    DETECTIONS.lock().unwrap_or_else(|p| p.into_inner())
}

/// `NotifySink::emit`이 부르는 감지 입구(actor 루프 스레드 — 락 두 개와
/// 부분문자열 검색만 하고 끝낸다). 문구 hit이면 무장하고 이벤트를 흘린다.
pub fn scan_output(state: &DaemonState, session: &Arc<SessionEntry>, bytes: &[u8]) {
    if !state.config.auto_continue {
        return;
    }
    let mut armed_at: Option<(WorkloadId, u64)> = None;
    {
        let mut guard = detections();
        let map = guard.get_or_insert_with(HashMap::new);
        let entry = map
            .entry(session.session_id.clone())
            .or_insert_with(|| Detection {
                workload_id: session.workload_id.clone(),
                armed: false,
                generation: 0,
                detected_at_mono: 0,
                detected_at_ms: 0,
                cli_pid: None,
                tail: Vec::new(),
            });
        push_tail(&mut entry.tail, bytes);
        // 이미 무장했으면 중복 hit은 no-op — 오류 한 번당 continue 한 번.
        if !entry.armed && find_phrase(&entry.tail) {
            entry.armed = true;
            entry.generation = NEXT_DETECTION.fetch_add(1, Ordering::Relaxed);
            entry.detected_at_mono = state.now_ms();
            entry.detected_at_ms = wall_now_ms();
            // 감지 맵 → 워크로드 순서로만 잠근다(반대 순서로 잠그는 곳이 없다).
            entry.cli_pid = crate::automation::current_agent_pid(state, &entry.workload_id);
            armed_at = Some((entry.workload_id.clone(), entry.detected_at_ms));
        }
    }
    if let Some((workload_id, at_ms)) = armed_at {
        broadcast(
            state,
            &session.session_id,
            &workload_id,
            AutoContinueState::Armed,
            None,
            at_ms,
        );
    }
}

/// 청크를 테일에 이어 붙인다. 모든 세션의 모든 출력 청크가 지나는 길이라,
/// 창의 두 배를 넘을 때만 앞을 잘라 마지막 창만 남긴다 — 청크마다 정확히
/// 창 크기로 맞추면 매 청크마다 창 전체를 앞으로 옮겼다.
fn push_tail(tail: &mut Vec<u8>, bytes: &[u8]) {
    tail.extend_from_slice(bytes);
    if tail.len() > 2 * TAIL_BYTES {
        let overflow = tail.len() - TAIL_BYTES;
        tail.drain(..overflow);
    }
}

/// 테일 안에서 문구 찾기. ASCII 문구라 바이트 검색으로 족하다. 첫 바이트가
/// 같은 자리만 전체 비교를 한다.
fn find_phrase(tail: &[u8]) -> bool {
    let needle = PHRASE.as_bytes();
    tail.windows(needle.len())
        .any(|w| w[0] == needle[0] && w == needle)
}

/// 세션 종료 훅(orchestrator::finalize_session): 상태만 걷는다(방송 없음).
pub fn forget_session(session_id: &SessionId) {
    detections()
        .get_or_insert_with(HashMap::new)
        .remove(session_id);
}

/// Supervised loop body (`supervisor::spawn_supervised`).
pub fn run(state: Arc<DaemonState>) {
    // 종료 신호 수신기는 루프 밖에서 한 번만 만든다(재시작마다 새로 만든다).
    let shutdown = state.shutdown.subscribe();
    let mut next_probe_at: Option<Instant> = None;
    // 마지막으로 통한 프로브(시작 시각 — 데몬 단조 ms, 끝난 시각 — 창 계산용).
    let mut online: Option<(u64, Instant)> = None;
    while !*shutdown.borrow() {
        if state.config.auto_continue {
            let armed = armed_snapshot();
            if armed.is_empty() {
                // 무장 0으로 돌아오면 예약을 지운다 — 다음 무장은 즉시 프로브.
                next_probe_at = None;
                online = None;
            } else {
                let now = Instant::now();
                if next_probe_at.is_none_or(|at| now >= at) {
                    let started_mono = state.now_ms();
                    let ok = probe_network(&state.config.auto_continue_probe_url);
                    next_probe_at = Some(now + PROBE_INTERVAL);
                    if ok {
                        online = Some((started_mono, Instant::now()));
                    }
                }
                if let Some((verified_mono, at)) = online {
                    if at.elapsed() < RECOVERY_WINDOW {
                        recover_all(&state, &armed, verified_mono);
                    }
                }
            }
        }
        std::thread::sleep(TICK);
    }
}

/// 무장 항목: (세션, 워크로드, 감지 시각 mono, 감지 시각 ms, CLI pid, 세대).
type Armed = (SessionId, WorkloadId, u64, u64, Option<u32>, u64);

/// 무장 항목 스냅샷(회복 판정은 락 밖에서 한다).
fn armed_snapshot() -> Vec<Armed> {
    detections()
        .get_or_insert_with(HashMap::new)
        .iter()
        .filter(|(_, entry)| entry.armed)
        .map(|(session_id, entry)| {
            (
                session_id.clone(),
                entry.workload_id.clone(),
                entry.detected_at_mono,
                entry.detected_at_ms,
                entry.cli_pid,
                entry.generation,
            )
        })
        .collect()
}

/// 회복 판정(순수 — 단위 테스트가 조건표를 고정한다).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RecoveryAction {
    Fire,
    Disarm(&'static str),
}

fn decide(
    session_alive: bool,
    guard_suspended: bool,
    user_input_since_detection: bool,
) -> RecoveryAction {
    if !session_alive {
        return RecoveryAction::Disarm("session-gone");
    }
    // 08 §5: 가드로 정지 중인 세션에는 쓰지 않는다(dispatch의 session.input
    // 거부와 같은 근거). 멈춘 세션은 어차피 CLI도 멈춰 있다.
    if guard_suspended {
        return RecoveryAction::Disarm("guard-suspended");
    }
    // 사용자가 에러 뒤 직접 입력했다면 그 세션은 사용자가 다루고 있다.
    if user_input_since_detection {
        return RecoveryAction::Disarm("user-input");
    }
    RecoveryAction::Fire
}

/// 프로브 성공 뒤 무장 항목을 판정·실행한다. 프로브를 시작한 뒤에 본 오류는
/// 그 프로브가 회복을 증명하지 못한다 — 다음 프로브를 기다린다.
fn recover_all(state: &Arc<DaemonState>, armed: &[Armed], verified_mono: u64) {
    for (session_id, workload_id, detected_at_mono, detected_at_ms, cli_pid, generation) in armed {
        if *detected_at_mono > verified_mono {
            continue;
        }
        let session_alive = state
            .session(session_id)
            .is_some_and(|session| &session.workload_id == workload_id);
        let guard_suspended = state.guard_view(workload_id).0.is_suspended();
        let user_input_since =
            model_watch::last_input_ms(workload_id).is_some_and(|at| at > *detected_at_mono);
        match decide(session_alive, guard_suspended, user_input_since) {
            RecoveryAction::Disarm(reason) => {
                disarm(
                    state,
                    session_id,
                    workload_id,
                    reason,
                    *detected_at_ms,
                    *generation,
                );
            }
            RecoveryAction::Fire => fire(
                state,
                session_id,
                workload_id,
                *detected_at_ms,
                *cli_pid,
                *generation,
            ),
        }
    }
}

/// `continue`를 보내고 fired를 방송한다. 쓰기가 일시적으로 막힌 경우
/// (입력 큐가 참, PTY가 멈춰 있음)는 무장을 유지해 다음 프로브에 재시도한다
/// — 예약 명령의 재시도 분류와 같은 규칙.
fn fire(
    state: &Arc<DaemonState>,
    session_id: &SessionId,
    workload_id: &WorkloadId,
    detected_at_ms: u64,
    cli_pid: Option<u32>,
    generation: u64,
) {
    let Some(actor) = actor_for(state, workload_id) else {
        disarm(
            state,
            session_id,
            workload_id,
            "session-gone",
            detected_at_ms,
            generation,
        );
        return;
    };
    // 오류를 낸 AI CLI가 아직 그 터미널에서 입력을 받고 있을 때만 알린다 — 끝났거나(맨 셸) 멈춤·뒤로
    // 보냄이면 "continue를 입력하세요"는 셸에 칠 명령이 된다.
    if let Some(reason) = crate::automation::cli_input_block(state, &actor, workload_id, cli_pid) {
        disarm(
            state,
            session_id,
            workload_id,
            reason,
            detected_at_ms,
            generation,
        );
        return;
    }
    // `continue`는 치지 않는다: 어떤 검사를 해도 그 뒤 PTY에 쓰기까지·CLI가 읽기까지 사이에 CLI가 끝나면
    // 쓴 바이트를 남은 셸이 읽어 실행한다(터미널 입력을 그 CLI에만 줄 방법이 없다). 회복만 알리고 사람이 친다.
    finish(
        state,
        session_id,
        workload_id,
        AutoContinueState::Fired,
        None,
        wall_now_ms(),
        generation,
    );
}

/// 무장을 걷고 disarmed를 방송한다.
fn disarm(
    state: &DaemonState,
    session_id: &SessionId,
    workload_id: &WorkloadId,
    reason: &str,
    detected_at_ms: u64,
    generation: u64,
) {
    finish(
        state,
        session_id,
        workload_id,
        AutoContinueState::Disarmed,
        Some(reason),
        detected_at_ms,
        generation,
    );
}

/// 항목을 지우고(다음 오류 문구가 새 감지가 된다) 결과를 방송한다.
fn finish(
    state: &DaemonState,
    session_id: &SessionId,
    workload_id: &WorkloadId,
    new_state: AutoContinueState,
    reason: Option<&str>,
    at_ms: u64,
    generation: u64,
) {
    let removed = take_detection(
        detections().get_or_insert_with(HashMap::new),
        session_id,
        generation,
    );
    if removed {
        broadcast(state, session_id, workload_id, new_state, reason, at_ms);
    }
}

fn take_detection(
    map: &mut HashMap<SessionId, Detection>,
    session_id: &SessionId,
    generation: u64,
) -> bool {
    if !map
        .get(session_id)
        .is_some_and(|entry| entry.armed && entry.generation == generation)
    {
        return false;
    }
    map.remove(session_id);
    true
}

fn broadcast(
    state: &DaemonState,
    session_id: &SessionId,
    workload_id: &WorkloadId,
    new_state: AutoContinueState,
    reason: Option<&str>,
    at_ms: u64,
) {
    let payload = AutoContinuePayload {
        session_id: session_id.clone(),
        workload_id: workload_id.clone(),
        state: new_state,
        reason: reason.map(str::to_string),
        at_ms,
    };
    // 방송 실패(직렬화 불가·연결 없음)는 무해하다 — 상태 전이 자체가 진실이다.
    if let Ok(value) = serde_json::to_value(&payload) {
        state.broadcast_control(RpcEventKind::AutoContinueChanged, value);
    }
}

/// 인터넷 확인: blocking GET 한 번. 연결 상한이 DNS+TCP+TLS을 함께 묶는다
/// (`agent_runtime/opencode/http.rs` 관례 — 감독 루프는 일반 스레드다).
fn probe_network(url: &str) -> bool {
    let Ok(client) = reqwest::blocking::Client::builder()
        .connect_timeout(PROBE_TIMEOUT)
        .timeout(PROBE_TIMEOUT)
        .build()
    else {
        return false;
    };
    // 응답 내용은 읽지 않는다 — `send()`가 돌아왔으면 도달한 것이다.
    client.get(url).send().is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_recovery_cannot_finish_a_replacement_detection() {
        let session_id = SessionId::generate();
        let old_workload = WorkloadId::generate();
        let new_workload = WorkloadId::generate();
        let old_generation = NEXT_DETECTION.fetch_add(1, Ordering::Relaxed);
        let new_generation = NEXT_DETECTION.fetch_add(1, Ordering::Relaxed);
        let detection = |workload_id, generation| Detection {
            workload_id,
            armed: true,
            generation,
            detected_at_mono: 100,
            detected_at_ms: 200,
            cli_pid: None,
            tail: Vec::new(),
        };
        let mut map =
            HashMap::from([(session_id.clone(), detection(old_workload, old_generation))]);
        // The old network probe is pending as its session is replaced. Even
        // identical timestamps must not identify the new workload as the old one.
        map.insert(
            session_id.clone(),
            detection(new_workload.clone(), new_generation),
        );
        assert!(!take_detection(&mut map, &session_id, old_generation));
        assert_eq!(map.get(&session_id).unwrap().workload_id, new_workload);
        assert!(take_detection(&mut map, &session_id, new_generation));
        assert!(!take_detection(&mut map, &session_id, new_generation));
    }

    #[test]
    fn phrase_is_found_across_chunk_boundaries_via_the_rolling_tail() {
        let mut tail = Vec::new();
        let phrase = b"... API Error: Can't reach the API server (ENOTFOUND) ...";
        let split = phrase.len() / 2;
        let mut hit = false;
        for chunk in [&phrase[..split], &phrase[split..]] {
            push_tail(&mut tail, chunk);
            hit = hit || find_phrase(&tail);
        }
        assert!(hit, "두 청크로 쪼개진 문구도 테일이 이어 붙인다");
        assert!(find_phrase(PHRASE.as_bytes()));
        assert!(!find_phrase(b"Can't reach the API serve"));
        assert!(!find_phrase(b"API Error: connection error (other)"));
        // The first byte alone matching is not a phrase.
        assert!(!find_phrase(b"... Can't reach the API serve ..."));
    }

    #[test]
    fn tail_compacts_to_the_last_window_only_past_twice_the_window() {
        let mut tail = vec![b'a'; TAIL_BYTES];
        push_tail(&mut tail, b"xyz");
        assert_eq!(tail.len(), TAIL_BYTES + 3, "no move under twice the window");
        push_tail(&mut tail, &vec![b'b'; TAIL_BYTES]);
        assert_eq!(tail.len(), TAIL_BYTES);
        assert!(tail.ends_with(&[b'b'; TAIL_BYTES][..]));
    }

    #[test]
    fn decide_table_covers_every_branch() {
        assert_eq!(
            decide(false, false, false),
            RecoveryAction::Disarm("session-gone")
        );
        assert_eq!(
            decide(true, true, false),
            RecoveryAction::Disarm("guard-suspended")
        );
        assert_eq!(
            decide(true, false, true),
            RecoveryAction::Disarm("user-input")
        );
        assert_eq!(decide(true, false, false), RecoveryAction::Fire);
        // 세션 없음이 최우선(나머지 조건을 볼 필요가 없다).
        assert_eq!(
            decide(false, true, true),
            RecoveryAction::Disarm("session-gone")
        );
    }
}
